import { and, eq, isNotNull, lt } from 'drizzle-orm'
import { z } from 'zod'
import { recordAccess } from './access.js'
import { adapterFor, clock, recordEvent, resolveProviderApp, type EngineContext } from './context.js'
import { channelTokenContext, openToken, sealToken } from './crypto/envelope.js'
import type { Executor } from './db/client.js'
import { channelCredentials, channels } from './db/schema.js'
import { EngineError } from './errors.js'
import { errorFields, log } from './log.js'
import { ReauthRequired, type ChannelCredential, type ResolvedProviderApp } from './platforms/types.js'
import { changeChannelStatus } from './webhooks.js'

/** Default refresh margin when an adapter names none. */
const defaultRefreshBeforeMs = 5 * 60_000
const envelopeSchema = z.object({ v: z.literal(1), accessToken: z.string().min(1), refreshToken: z.string().min(1).optional() })

/**
 * Plaintext stored for a grant. A bare access token (every channel stored
 * before refresh tokens existed) still reads back as one.
 */
export function encodeCredential(credential: Pick<ChannelCredential, 'accessToken' | 'refreshToken'>) {
  if (!credential.refreshToken) return credential.accessToken
  return JSON.stringify({ v: 1, accessToken: credential.accessToken, refreshToken: credential.refreshToken })
}

export function decodeCredential(plaintext: string, expiresAt: Date | null): ChannelCredential {
  if (plaintext.startsWith('{"v":1')) {
    const value = envelopeSchema.parse(JSON.parse(plaintext))
    return { accessToken: value.accessToken, ...(value.refreshToken ? { refreshToken: value.refreshToken } : {}), expiresAt }
  }
  return { accessToken: plaintext, expiresAt }
}

/** Seals and stores a channel's grant, replacing any previous one. */
export async function storeCredential(context: EngineContext, executor: Executor, channelId: string, credential: ChannelCredential) {
  const sealed = sealToken(context.keyring, encodeCredential(credential), channelTokenContext(channelId))
  const values = { keyId: sealed.keyId, nonce: sealed.nonce, ciphertext: sealed.ciphertext, expiresAt: credential.expiresAt, refreshedAt: clock(context) }
  await executor.insert(channelCredentials).values({ channelId, ...values })
    .onConflictDoUpdate({ target: channelCredentials.channelId, set: values })
}

export async function readCredential(context: EngineContext, executor: Executor, channelId: string, lock = false): Promise<ChannelCredential> {
  return (await readSealedCredential(context, executor, channelId, lock)).credential
}

/** The credential and its seal's nonce, which changes with every write: a later write can tell whether the row is still the one it read. */
async function readSealedCredential(context: EngineContext, executor: Executor, channelId: string, lock = false) {
  const query = executor.select().from(channelCredentials).where(eq(channelCredentials.channelId, channelId)).limit(1)
  const [row] = lock ? await query.for('update') : await query
  if (!row) throw new EngineError(409, 'channel_inactive', 'Channel has no credential')
  return { credential: decodeCredential(openToken(context.keyring, row, channelTokenContext(channelId)), row.expiresAt), nonce: row.nonce }
}

/**
 * Lock order for a grant, the same everywhere: the channel row first, then
 * its credential row. A connect or reconnect (src/channels.ts
 * `storeConnectedAccount`, `importChannel`) locks the channel and then
 * writes the credential; a renewal and a refused renewal lock the channel
 * here before the credential they compare, and only then mark the channel
 * (src/webhooks.ts `changeChannelStatus`). Taken the other way round, a
 * reconnect and a refused renewal could each hold the row the other waits
 * for, and PostgreSQL would abort one of them, the reconnect perhaps.
 */
async function lockChannelCredential(context: EngineContext, transaction: Executor, channelId: string) {
  await transaction.select({ id: channels.id }).from(channels).where(eq(channels.id, channelId)).for('update')
  return readSealedCredential(context, transaction, channelId, true)
}

/** A refresh failed for a reason that may pass; the job can be tried again. */
export class TransientCredentialError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransientCredentialError'
  }
}

/**
 * The channel's access token, renewed first when it is about to expire. One
 * renewal of a grant runs at a time (see `refreshChannel`).
 */
export async function channelAccessToken(context: EngineContext, channel: typeof channels.$inferSelect, app: ResolvedProviderApp) {
  const adapter = adapterFor(context, channel.platform)
  const current = await readCredential(context, context.db, channel.id)
  if (!adapter.refreshCredential || !needsRefresh(current, adapter.refreshBeforeMs ?? defaultRefreshBeforeMs, clock(context))) return current.accessToken
  return (await refreshChannel(context, channel, app, adapter.refreshBeforeMs ?? defaultRefreshBeforeMs)).accessToken
}

function needsRefresh(credential: ChannelCredential, beforeMs: number, now: Date) {
  return credential.expiresAt !== null && credential.expiresAt.getTime() - now.getTime() < beforeMs
}

/**
 * Renewals in flight, by database (one engine per database, src/db/engine-lock.ts)
 * and channel: a second caller for the same grant waits for the first
 * one's answer instead of sending its own.
 */
const renewals = new WeakMap<object, Map<string, Promise<ChannelCredential>>>()

/**
 * Renews a grant, one renewal per grant at a time. No database connection
 * is held while the platform is asked: the stored grant is read and that
 * statement is over before the request, and the new one is written in a
 * short transaction afterwards. The request itself may need a connection
 * (YouTube's reservation, src/budget.ts), so holding one across it could
 * take the whole pool.
 */
function refreshChannel(context: EngineContext, channel: typeof channels.$inferSelect, app: ResolvedProviderApp, beforeMs: number) {
  const running = renewals.get(context.db) ?? new Map<string, Promise<ChannelCredential>>()
  renewals.set(context.db, running)
  const inFlight = running.get(channel.id)
  if (inFlight) return inFlight
  const renewal = renewChannel(context, channel, app, beforeMs).finally(() => running.delete(channel.id))
  running.set(channel.id, renewal)
  return renewal
}

async function renewChannel(context: EngineContext, channel: typeof channels.$inferSelect, app: ResolvedProviderApp, beforeMs: number): Promise<ChannelCredential> {
  const adapter = adapterFor(context, channel.platform)
  let read: Awaited<ReturnType<typeof readSealedCredential>> | undefined
  try {
    read = await readSealedCredential(context, context.db, channel.id)
    // Renewed meanwhile (the caller read it before an earlier renewal finished).
    if (!needsRefresh(read.credential, beforeMs, clock(context))) return read.credential
    const renewed = await adapter.refreshCredential!(app, read.credential)
    const next = { ...renewed, refreshToken: renewed.refreshToken ?? read.credential.refreshToken }
    const seen = read
    return await context.db.transaction(async transaction => {
      const stored = await lockChannelCredential(context, transaction, channel.id)
      // Written meanwhile (a reconnect): that grant is newer than the one renewed here, so it stays.
      if (!stored.nonce.equals(seen.nonce)) return stored.credential
      await storeCredential(context, transaction, channel.id, next)
      // A renewal that names the granted scopes (Google's) keeps the channel's list current.
      if (renewed.grantedScopes) {
        await transaction.update(channels).set({ grantedScopes: renewed.grantedScopes, updatedAt: clock(context) }).where(eq(channels.id, channel.id))
      }
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'channel.token_refreshed', channelId: channel.id,
        detail: { expiresAt: next.expiresAt?.toISOString() ?? null } })
      // A renewal that says when the grant ends (Google's refresh_token_expires_in) keeps the channel's access current.
      if (renewed.access) await recordAccess(transaction, channel.id, renewed.access, clock(context))
      return next
    })
  } catch (error) {
    // Only the platform's refusal of the grant read here can mark the channel.
    if (!(error instanceof ReauthRequired) || !read) {
      throw new TransientCredentialError(error instanceof Error ? error.message : 'Token refresh failed')
    }
    const refused = read
    const newer = await context.db.transaction(async transaction => {
      // The channel row before the credential row (`lockChannelCredential`), as a reconnect takes them: changeChannelStatus below locks the channel again.
      const stored = await lockChannelCredential(context, transaction, channel.id)
      // Written meanwhile (a reconnect), as on success: the platform refused the old grant, not the channel's current one, which stays, and so does the channel's status.
      if (!stored.nonce.equals(refused.nonce)) return stored.credential
      await changeChannelStatus(transaction, channel.id, 'needs_reauth', 'refresh_refused', clock(context))
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'channel.needs_reauth', channelId: channel.id, detail: { reason: 'refresh_refused' } })
      return null
    })
    if (newer) return newer
    throw new EngineError(409, 'channel_inactive', 'The channel needs to be reconnected')
  }
}

/**
 * Renews keep-alive grants that will lapse within their adapter's margin,
 * whether or not anything is due on the channel.
 */
export async function refreshIdleCredentials(context: EngineContext) {
  const now = clock(context)
  let renewed = 0
  for (const [platform, adapter] of context.adapters) {
    if (!adapter.keepAlive || !adapter.refreshCredential) continue
    const beforeMs = adapter.refreshBeforeMs ?? defaultRefreshBeforeMs
    const due = await context.db.select({ channel: channels }).from(channels)
      .innerJoin(channelCredentials, eq(channelCredentials.channelId, channels.id))
      .where(and(eq(channels.platform, platform), eq(channels.status, 'active'), isNotNull(channels.providerAppId),
        lt(channelCredentials.expiresAt, new Date(now.getTime() + beforeMs))))
      .limit(50)
    for (const { channel } of due) {
      try {
        await refreshChannel(context, channel, await resolveProviderApp(context, context.db, channel.providerAppId!), beforeMs)
        renewed++
      } catch (error) {
        log('warn', 'idle token refresh failed', { channelId: channel.id, ...errorFields(error) })
      }
    }
  }
  return renewed
}
