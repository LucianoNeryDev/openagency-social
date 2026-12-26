import { and, eq, gt, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import { browserAccounts, browserPacing, channels, type BrowserProblem } from './db/schema.js'
import { log } from './log.js'
import { changeChannelStatus } from './webhooks.js'

// How gently a browser account is used beyond publishing. Reading a site
// through a browser is slow and gets accounts restricted, so every read is
// counted against a daily budget, spaced out, and stopped by anything the
// site does to push back. Holds no sending and no reading code.

export const defaultBrowserDailyReads = 30
const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs
/** Between two reads of one account: this much, plus up to as much again. */
export const browserReadGapMs = 10 * minuteMs
export const maxBrowserBlockMs = 7 * dayMs
/** Approved replies and messages of one browser channel, each: far under what an official API would take. */
/** How often the worker sends an approved browser reply and message. */
export const browserSendsIntervalMs = 60_000
export const browserSendsPerHour = 6
export const browserSendsPerDay = 30

/** `value`, give or take: never the same clockwork interval. */
export const jittered = (value: number, random = Math.random()) => Math.round(value * (0.8 + random * 0.5))

const day = (at: Date) => at.toISOString().slice(0, 10)
const unblocked = (now: Date) => or(isNull(browserPacing.blockedUntil), lte(browserPacing.blockedUntil, now))

export const browserDailyReads = (context: EngineContext) => context.browserDailyReads ?? defaultBrowserDailyReads

/** Spends one of the account's reads of the day; false when it is used up or the account is being left alone. */
export async function takeBrowserRead(context: EngineContext, account: { id: string, organizationId: string }) {
  const limit = browserDailyReads(context)
  if (limit < 1) return false
  const now = clock(context)
  const rows = await context.db.insert(browserPacing).values({ browserAccountId: account.id, organizationId: account.organizationId, day: day(now), reads: 1, updatedAt: now })
    .onConflictDoUpdate({ target: browserPacing.browserAccountId,
      set: { day: day(now), reads: sql`case when ${browserPacing.day} = ${day(now)}::date then ${browserPacing.reads} + 1 else 1 end`, updatedAt: now },
      setWhere: and(unblocked(now), or(ne(browserPacing.day, day(now)), lt(browserPacing.reads, limit))) })
    .returning({ reads: browserPacing.reads })
  return rows.length > 0
}

/** Whether a look at the site for an uncertain send may spend a read now. */
export async function takeBrowserLook(context: EngineContext, channel: { organizationId: string, browserAccountId: string | null }) {
  if (!channel.browserAccountId) return true
  if (await browserAccountBlocked(context.db, channel.browserAccountId, clock(context))) return false
  return takeBrowserRead(context, { id: channel.browserAccountId, organizationId: channel.organizationId })
}

/** The account's next read waits 10 to 20 minutes. */
export async function spaceBrowserReads(context: EngineContext, accountId: string) {
  const now = clock(context)
  await context.db.update(browserPacing).set({ nextReadAt: new Date(now.getTime() + browserReadGapMs * (1 + Math.random())), updatedAt: now })
    .where(eq(browserPacing.browserAccountId, accountId))
}

/** The problem an account is being left alone for right now, or null. */
export async function browserAccountBlocked(executor: Executor, accountId: string, now: Date) {
  const [row] = await executor.select({ problem: browserPacing.problem }).from(browserPacing)
    .where(and(eq(browserPacing.browserAccountId, accountId), gt(browserPacing.blockedUntil, now))).limit(1)
  return row ? row.problem ?? 'challenge' : null
}

/**
 * What a site's pushing back costs the account: a check or a rate limit
 * leaves it alone for a day or half a day, doubling with each one in a row to a
 * week; a sign-out asks for a new login; a runner too old for the request, or
 * unable to open the account's browser, is tried again in six hours. Other
 * failures cost nothing here.
 */
export async function recordBrowserProblem(context: EngineContext, channel: { id: string, organizationId: string, browserAccountId: string | null }, code: string) {
  const accountId = channel.browserAccountId
  if (!accountId || !['challenge', 'signed_out', 'rate_limited', 'runner_outdated', 'browser_failed'].includes(code)) return
  const problem = code as BrowserProblem
  const now = clock(context)
  const base = problem === 'challenge' ? dayMs : problem === 'rate_limited' ? 12 * hourMs : problem === 'signed_out' ? dayMs : 6 * hourMs
  const escalates = problem === 'challenge' || problem === 'rate_limited'
  await context.db.transaction(async transaction => {
    const [row] = await transaction.select().from(browserPacing).where(eq(browserPacing.browserAccountId, accountId)).for('update').limit(1)
    const count = (row?.blockedCount ?? 0) + (escalates ? 1 : 0)
    let until = new Date(now.getTime() + Math.min(base * 2 ** Math.max(0, escalates ? count - 1 : 0), maxBrowserBlockMs))
    // A rate limit still running stays one, whatever else the site says meanwhile: signing in must not end it.
    const limited = row?.problem === 'rate_limited' && row.blockedUntil && row.blockedUntil > now ? row.blockedUntil : null
    if (limited && limited > until) until = limited
    const values = { blockedUntil: until, blockedCount: count, problem: limited ? 'rate_limited' as const : problem, problemAt: now, updatedAt: now }
    await transaction.insert(browserPacing).values({ browserAccountId: accountId, organizationId: channel.organizationId, day: day(now), ...values })
      .onConflictDoUpdate({ target: browserPacing.browserAccountId, set: values })
    if (problem === 'signed_out') {
      await transaction.update(browserAccounts).set({ status: 'needs_login', updatedAt: now }).where(eq(browserAccounts.id, accountId))
      const linked = await transaction.select({ id: channels.id }).from(channels)
        .where(and(eq(channels.browserAccountId, accountId), eq(channels.status, 'active')))
      for (const one of linked) await changeChannelStatus(transaction, one.id, 'needs_reauth', 'logged_out', now)
    }
    await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'browser_account.blocked', channelId: channel.id,
      detail: { browserAccountId: accountId, problem, until: until.toISOString() } })
  })
  log('warn', 'browser account left alone', { channelId: channel.id, problem })
}

/**
 * A sign-in that worked: whatever the site asked for has been answered. A rate
 * limit asks for time, not for a person, so it runs its course.
 */
export async function clearBrowserProblem(executor: Executor, accountId: string, now: Date) {
  await executor.update(browserPacing).set({ blockedUntil: null, blockedCount: 0, problem: null, problemAt: null, nextReadAt: null, updatedAt: now })
    .where(and(eq(browserPacing.browserAccountId, accountId),
      or(isNull(browserPacing.problem), ne(browserPacing.problem, 'rate_limited'), lte(browserPacing.blockedUntil, now))))
}
