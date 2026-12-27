import { and, asc, eq, isNotNull, isNull, lt, or } from 'drizzle-orm'
import { recordAccess } from './access.js'
import { withinBudget, type CallBudget } from './budget.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { channels } from './db/schema.js'
import { EngineError } from './errors.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { RateLimited, ReauthRequired } from './platforms/types.js'
import { changeChannelStatus } from './webhooks.js'

/** Each connected channel's token is proved at most this often. */
export const tokenCheckEveryMs = 24 * 60 * 60_000
/** How often the worker looks for channels due a check. */
export const tokenCheckIntervalMs = 60 * 60_000
const perPass = 25
/** How long an account may stay out of its login's sight before the login counts as lost. */
export const outOfSightGraceMs = 3 * 24 * 60 * 60_000

type ChannelRow = typeof channels.$inferSelect

/**
 * Marks an active channel `needs_reauth` because the platform refused its
 * token, as publishing does: the control plane hears it (status webhook)
 * before a post is due, instead of when the post fails.
 */
export async function markNeedsReauth(context: EngineContext, channel: Pick<ChannelRow, 'id' | 'organizationId'>, reason: 'token_check_refused' | 'read_refused') {
  const now = clock(context)
  const changed = await context.db.transaction(async transaction => {
    const [current] = await transaction.select({ status: channels.status }).from(channels).where(eq(channels.id, channel.id)).for('update').limit(1)
    if (current?.status !== 'active') return false
    await changeChannelStatus(transaction, channel.id, 'needs_reauth', reason, now)
    await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'channel.needs_reauth', channelId: channel.id, detail: { reason } })
    await transaction.update(channels).set({ tokenCheckedAt: now }).where(eq(channels.id, channel.id))
    return true
  })
  if (changed) log('warn', 'channel needs a new login', { channelId: channel.id, reason })
  return changed
}

/**
 * A platform's definite refusal of the check's read: an HTTP 4xx it marks as
 * not transient (`failure`, as Meta's Graph client reports it), other than a
 * rate limit. Its status and codes, never its message; null for anything else.
 */
export function refusedRead(error: unknown): { status: number, code?: number, subcode?: number } | null {
  if (typeof error !== 'object' || error === null || error instanceof RateLimited) return null
  const failure = (error as { failure?: unknown }).failure
  if (typeof failure !== 'object' || failure === null) return null
  const { kind, status, code, subcode, transient } = failure as { kind?: unknown, status?: unknown, code?: unknown, subcode?: unknown, transient?: unknown }
  if (kind !== 'http' || transient !== false || typeof status !== 'number' || status < 400 || status >= 500 || status === 429) return null
  return { status, ...(typeof code === 'number' ? { code } : {}), ...(typeof subcode === 'number' ? { subcode } : {}) }
}

/**
 * Meta's answer to a login that no longer sees the account it was given for
 * (code 100, subcode 33, on the account's own ID): its permission or the
 * person's role on it is gone, and publishing gets the same answer. Not
 * WhatsApp: a number can be hidden from a login that may still send from it.
 */
function outOfSight(channel: Pick<ChannelRow, 'platform'>, refusal: { code?: number, subcode?: number }) {
  return channel.platform === 'meta' && refusal.code === 100 && refusal.subcode === 33
}

/** When the login last proved itself: its last check that passed, or since then the connection itself. */
function lastProved(channel: Pick<ChannelRow, 'accessCheckedAt' | 'updatedAt'>) {
  return Math.max(channel.accessCheckedAt?.getTime() ?? 0, channel.updatedAt.getTime())
}

/**
 * The daily token check: one cheap read per connected OAuth channel a day,
 * so a revoked or expired login is found before a post is due, and, on Meta
 * and WhatsApp, one `debug_token` for when the grant ends (src/access.ts),
 * both from the read budget of the channel's app. A refusal marks the channel
 * `needs_reauth`; a refresh token the platform refuses does the same on the
 * way (src/credentials.ts), and so does an account the login has not seen for
 * three days. Transient errors are tried again at the next pass.
 */
export async function checkDueTokens(context: EngineContext, budget?: CallBudget) {
  const now = clock(context)
  const due = await context.db.select().from(channels)
    .where(and(eq(channels.status, 'active'), isNotNull(channels.providerAppId), isNull(channels.browserAccountId),
      or(isNull(channels.tokenCheckedAt), lt(channels.tokenCheckedAt, new Date(now.getTime() - tokenCheckEveryMs))), await withinBudget(budget)))
    .orderBy(asc(channels.tokenCheckedAt)).limit(perPass)
  let valid = 0
  let refused = 0
  let failed = 0
  for (const channel of due) {
    const adapter = adapterFor(context, channel.platform)
    if (!adapter.checkCredential) {
      await context.db.update(channels).set({ tokenCheckedAt: now }).where(eq(channels.id, channel.id))
      continue
    }
    if (budget && (!(await budget.allows(channel)) || !budget.take(channel))) continue
    try {
      const driver = await channelDriver(context, context.db, channel)
      const expiry = await adapter.checkCredential(driver.app, { channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token: driver.token,
        ...(budget ? { spendCall: () => budget.spend(channel) } : {}) })
      // The grant works: its ends as the platform gave them, or, where it gives none, the ones already known, proved now.
      await context.db.transaction(async transaction => {
        const checkedAt = clock(context)
        await transaction.update(channels).set({ tokenCheckedAt: checkedAt }).where(eq(channels.id, channel.id))
        await recordAccess(transaction, channel.id, expiry ?? undefined, checkedAt)
      })
      valid++
    } catch (error) {
      if (error instanceof ReauthRequired) {
        await markNeedsReauth(context, channel, 'token_check_refused')
        refused++
      } else if (error instanceof EngineError && error.code === 'channel_inactive') {
        // The refresh token was refused on the way: the channel is already marked.
        refused++
      } else if (refusedRead(error)) {
        const refusal = refusedRead(error)!
        log('warn', 'token check refused the read', { channelId: channel.id, ...refusal })
        if (outOfSight(channel, refusal) && now.getTime() - lastProved(channel) >= outOfSightGraceMs) {
          await markNeedsReauth(context, channel, 'token_check_refused')
          refused++
          continue
        }
        // The platform answered and refused the read, not the login (Meta's code 100 on an account the token can no
        // longer see, for one): asking again each pass changes nothing, so it waits for the next daily check.
        await context.db.update(channels).set({ tokenCheckedAt: now }).where(eq(channels.id, channel.id))
        failed++
      } else {
        failed++
        if (!(error instanceof RateLimited)) log('warn', 'token check failed', { channelId: channel.id, ...errorFields(error) })
      }
    }
  }
  return { checked: valid + refused, valid, refused, failed }
}
