import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { clearBrowserProblem } from './browser-pacing.js'
import { clock, recordEvent, type EngineContext } from './context.js'
import { sealSecret } from './crypto/sealed.js'
import type { Executor } from './db/client.js'
import { browserAccounts, browserPacing, browserPlatforms, channels } from './db/schema.js'
import { conflict, EngineError, notFound } from './errors.js'
import { browserChannelKind } from './platforms/browser/rules.js'
import { changeChannelStatus } from './webhooks.js'

/** What a browser account's sealed secret holds. Only the runner ever reads it. */
export const accountSecretSchema = z.strictObject({
  // Both or neither: without them a person signs the account in on the runner's screen.
  username: z.string().min(1).max(200).optional(),
  password: z.string().min(1).max(500).optional(),
  // Base32 TOTP seed, so the runner can answer two-factor prompts itself.
  totp: z.string().regex(/^[A-Z2-7]{16,128}=*$/).optional(),
}).refine(secret => (secret.username === undefined) === (secret.password === undefined), 'username and password go together')
export type AccountSecret = z.infer<typeof accountSecretSchema>

export const accountInputSchema = z.object({
  organizationId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/),
  platform: z.enum(browserPlatforms),
  handle: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/),
})

/**
 * Seals and stores a login. Replacing it keeps the account ID, so channels
 * pointing at the account keep working, and asks for a fresh browser login.
 */
export async function putBrowserAccount(executor: Executor, runnerPublicKey: string, input: z.infer<typeof accountInputSchema>, secret: AccountSecret) {
  const [existing] = await executor.select({ id: browserAccounts.id }).from(browserAccounts).where(and(eq(browserAccounts.organizationId, input.organizationId),
    eq(browserAccounts.platform, input.platform), eq(browserAccounts.handle, input.handle))).limit(1)
  const id = existing?.id ?? randomUUID()
  const sealed = sealSecret(runnerPublicKey, id, JSON.stringify(accountSecretSchema.parse(secret)))
  await storeBrowserAccount(executor, id, input, sealed, Boolean(existing))
  return { id, created: !existing }
}

async function storeBrowserAccount(executor: Executor, id: string, input: z.infer<typeof accountInputSchema>,
  sealed: { ephemeralPublicKey: Buffer, nonce: Buffer, ciphertext: Buffer }, replacing: boolean) {
  const values = { ephemeralPublicKey: sealed.ephemeralPublicKey, nonce: sealed.nonce, ciphertext: sealed.ciphertext, status: 'needs_login' as const, updatedAt: new Date() }
  await executor.insert(browserAccounts).values({ id, ...input, ...values })
    .onConflictDoUpdate({ target: [browserAccounts.organizationId, browserAccounts.platform, browserAccounts.handle], set: values })
  await recordEvent(executor, { organizationId: input.organizationId, kind: replacing ? 'browser_account.replaced' : 'browser_account.created',
    detail: { browserAccountId: id, platform: input.platform, handle: input.handle } })
}

/** `problem` is what the site or the runner last refused; reads and sends wait until `blockedUntil`. */
export async function listBrowserAccounts(executor: Executor, organizationId: string) {
  return executor.select({ id: browserAccounts.id, platform: browserAccounts.platform, handle: browserAccounts.handle,
    status: browserAccounts.status, updatedAt: browserAccounts.updatedAt, problem: browserPacing.problem, blockedUntil: browserPacing.blockedUntil }).from(browserAccounts)
    .leftJoin(browserPacing, eq(browserPacing.browserAccountId, browserAccounts.id))
    .where(eq(browserAccounts.organizationId, organizationId)).orderBy(browserAccounts.platform, browserAccounts.handle)
}

export function runnerAccount(account: typeof browserAccounts.$inferSelect) {
  return { id: account.id, platform: account.platform, handle: account.handle, sealed: {
    ephemeralPublicKey: account.ephemeralPublicKey.toString('base64'), nonce: account.nonce.toString('base64'), ciphertext: account.ciphertext.toString('base64') } }
}

async function ownedAccount(executor: Executor, organizationId: string, accountId: string) {
  const [account] = await executor.select().from(browserAccounts)
    .where(and(eq(browserAccounts.organizationId, organizationId), eq(browserAccounts.id, accountId))).limit(1)
  if (!account) throw notFound('Browser account')
  return account
}

function runnerFor(context: EngineContext) {
  if (!context.runner) throw new EngineError(503, 'runner_unavailable', 'The browser runner is not configured')
  return context.runner
}

/** Asks the runner to sign the account in; a person finishes any checkpoint on noVNC. */
export async function startBrowserLogin(context: EngineContext, organizationId: string, accountId: string) {
  const account = await ownedAccount(context.db, organizationId, accountId)
  const action = await runnerFor(context).submit({ actionId: `login-${account.id}-${clock(context).getTime()}`, kind: 'login', account: runnerAccount(account), content: '', media: [] })
  await recordEvent(context.db, { organizationId, kind: 'browser_account.login_requested', detail: { browserAccountId: account.id, runnerActionId: action.id } })
  return { runnerActionId: action.id, state: action.state }
}

/** Reads a login action; success activates the account and the channel it backs. */
export async function checkBrowserLogin(context: EngineContext, organizationId: string, accountId: string, runnerActionId: string) {
  const account = await ownedAccount(context.db, organizationId, accountId)
  const action = await runnerFor(context).get(runnerActionId)
  if (action.accountId !== account.id || action.kind !== 'login') throw notFound('Login')
  // A finished sign-in ends the wait after a challenge or a refusal.
  if (action.state === 'succeeded') await clearBrowserProblem(context.db, account.id, clock(context))
  if (action.state === 'succeeded' && account.status !== 'active') {
    await context.db.transaction(async (transaction) => {
      await transaction.update(browserAccounts).set({ status: 'active', updatedAt: clock(context) }).where(eq(browserAccounts.id, account.id))
      const linked = await transaction.select({ id: channels.id }).from(channels).where(eq(channels.browserAccountId, account.id))
      for (const channel of linked) await changeChannelStatus(transaction, channel.id, 'active', 'logged_in', clock(context))
      await recordEvent(transaction, { organizationId, kind: 'browser_account.logged_in', detail: { browserAccountId: account.id, runnerActionId } })
    })
  }
  return { runnerActionId: action.id, state: action.state, takeover: action.takeover, error: action.error }
}

export const linkOptionsSchema = z.object({
  // A LinkedIn Page the account administers: its numeric company ID.
  page: z.string().regex(/^\d{1,20}$/).optional(),
  name: z.string().trim().min(1).max(200).optional(),
})

/**
 * Creates the channel a browser account publishes through. A LinkedIn
 * account publishes to its member profile, or to `page` when given.
 */
export async function linkBrowserChannel(executor: Executor, organizationId: string, accountId: string, options: z.infer<typeof linkOptionsSchema> = {}) {
  const account = await ownedAccount(executor, organizationId, accountId)
  const { page, name } = linkOptionsSchema.parse(options)
  const [channel] = await executor.insert(channels).values({
    organizationId, browserAccountId: account.id, platform: account.platform, kind: browserChannelKind(account.platform, page),
    externalId: page ?? account.handle, name: name ?? (page ? `LinkedIn Page ${page}` : `@${account.handle}`), status: account.status === 'active' ? 'active' : 'needs_reauth',
  }).onConflictDoNothing().returning({ id: channels.id })
  if (channel) await recordEvent(executor, { organizationId, kind: 'channel.connected', channelId: channel.id, detail: { browserAccountId: account.id } })
  const [existing] = await executor.select({ id: channels.id }).from(channels).where(eq(channels.browserAccountId, account.id)).limit(1)
  return { channelId: existing!.id, created: Boolean(channel) }
}

/** The runner's public key, to seal a login with, and where a person reaches its screen. */
export async function browserRunnerInfo(context: EngineContext) {
  try {
    return await runnerFor(context).info()
  } catch (error) {
    if (error instanceof EngineError) throw error
    throw new EngineError(503, 'runner_unavailable', 'The browser runner does not answer')
  }
}

export const accountSlotSchema = accountInputSchema.pick({ platform: true, handle: true })

/**
 * The ID a login for this handle must be sealed to: the account's own, or a
 * fresh one. A sealed login only opens under the ID it was sealed to.
 */
export async function browserAccountSlot(context: EngineContext, organizationId: string, input: z.infer<typeof accountSlotSchema>) {
  const { publicKey } = await browserRunnerInfo(context)
  const [existing] = await context.db.select({ id: browserAccounts.id }).from(browserAccounts).where(and(eq(browserAccounts.organizationId, organizationId),
    eq(browserAccounts.platform, input.platform), eq(browserAccounts.handle, input.handle))).limit(1)
  return { accountId: existing?.id ?? randomUUID(), exists: Boolean(existing), publicKey }
}

const sealedField = (bytes: number | { max: number }) => z.base64().transform(value => Buffer.from(value, 'base64'))
  .refine(value => typeof bytes === 'number' ? value.length === bytes : value.length > 0 && value.length <= bytes.max, 'wrong length')

export const accountConnectSchema = z.strictObject({
  accountId: z.uuid(),
  platform: z.enum(browserPlatforms),
  handle: accountInputSchema.shape.handle,
  // As linkOptionsSchema.
  page: linkOptionsSchema.shape.page,
  name: linkOptionsSchema.shape.name,
  // The login sealed to the runner's key by whoever typed it (src/crypto/sealed.ts), so it never passes through here
  // in the clear. Left out: a person signs the account in on the runner's screen.
  sealed: z.strictObject({ ephemeralPublicKey: sealedField(32), nonce: sealedField(12), ciphertext: sealedField({ max: 8192 }) }).optional(),
})

/** Adds a browser account or replaces its login, and makes the channel it backs. */
export async function connectBrowserAccount(context: EngineContext, organizationId: string, input: z.infer<typeof accountConnectSchema>) {
  const { publicKey } = await browserRunnerInfo(context)
  return context.db.transaction(async (transaction) => {
    const [existing] = await transaction.select({ id: browserAccounts.id }).from(browserAccounts).where(and(eq(browserAccounts.organizationId, organizationId),
      eq(browserAccounts.platform, input.platform), eq(browserAccounts.handle, input.handle))).for('update').limit(1)
    const [taken] = await transaction.select({ id: browserAccounts.id }).from(browserAccounts).where(eq(browserAccounts.id, input.accountId)).limit(1)
    if (existing ? existing.id !== input.accountId : taken) throw conflict('account_changed', 'Start again: the account ID is not the one for this handle')
    // Without a new login an existing account keeps the one it has.
    if (!existing || input.sealed) {
      await storeBrowserAccount(transaction, input.accountId, { organizationId, platform: input.platform, handle: input.handle },
        input.sealed ?? sealSecret(publicKey, input.accountId, '{}'), Boolean(existing))
    }
    const channel = await linkBrowserChannel(transaction, organizationId, input.accountId, { page: input.page, name: input.name })
    return { accountId: input.accountId, channelId: channel.channelId, created: !existing }
  })
}
