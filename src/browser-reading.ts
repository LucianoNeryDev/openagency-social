import { and, count, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm'
import { browserCommentsWindowMs } from './browser-reads.js'
import { browserDailyReads } from './browser-pacing.js'
import { clock, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import { browserAccounts, browserPacing, channels, conversationChecks, jobs, responseChecks } from './db/schema.js'

// Whether browser accounts are being read, for whoever looks after them: a
// site that changed its page fails reads one post and one conversation list
// at a time, and nothing else says so. Counts and times only, never content.

export interface BrowserReading {
  readsToday: number
  readsPerDay: number
  /** The account's pacing lets nothing be read before this; null when it may be read now. */
  nextReadAt: Date | null
  /** Its posts of the last 30 days whose comments were tried, how many failed last time, and the last read of the others. */
  comments: { posts: number, failing: number, checkedAt: Date | null }
  /** Null where the site's messages are not read (X). `failing`: the last sync read none. */
  messages: { failing: boolean, checkedAt: Date | null } | null
}

const failingComments = inArray(responseChecks.state, ['unavailable', 'failing'])
const recentPosts = (now: Date) => gt(jobs.publishAt, new Date(now.getTime() - browserCommentsWindowMs))
const latest = (times: Array<Date | null>) => times.reduce((newest, at) => at && (!newest || at > newest) ? at : newest, null)

/** The reading of each of an organization's browser accounts, by account ID. */
export async function browserReading(context: EngineContext, organizationId: string): Promise<Map<string, BrowserReading>> {
  const now = clock(context)
  const accounts = await context.db.select({ id: browserAccounts.id, pacing: browserPacing }).from(browserAccounts)
    .leftJoin(browserPacing, eq(browserPacing.browserAccountId, browserAccounts.id)).where(eq(browserAccounts.organizationId, organizationId))
  const linked = await context.db.select({ accountId: channels.browserAccountId, platform: channels.platform, kind: channels.kind, check: conversationChecks })
    .from(channels).leftJoin(conversationChecks, eq(conversationChecks.channelId, channels.id))
    .where(and(eq(channels.organizationId, organizationId), isNotNull(channels.browserAccountId)))
  const comments = await context.db.select({ accountId: channels.browserAccountId, posts: count(),
    failing: sql<number>`count(*) filter (where ${failingComments})`.mapWith(Number), checkedAt: sql<string | Date | null>`max(${responseChecks.checkedAt}) filter (where ${eq(responseChecks.state, 'ok')})` })
    .from(responseChecks).innerJoin(jobs, eq(jobs.id, responseChecks.jobId)).innerJoin(channels, eq(channels.id, responseChecks.channelId))
    .where(and(eq(channels.organizationId, organizationId), isNotNull(channels.browserAccountId), inArray(responseChecks.state, ['ok', 'unavailable', 'failing']), recentPosts(now)))
    .groupBy(channels.browserAccountId)

  return new Map(accounts.map(({ id, pacing }) => {
    const read = comments.find(row => row.accountId === id)
    const messaging = linked.filter(row => row.accountId === id && context.adapters.get(row.platform)?.messageRules?.(row.kind))
    return [id, {
      readsToday: pacing?.day === now.toISOString().slice(0, 10) ? pacing.reads : 0,
      readsPerDay: browserDailyReads(context),
      nextReadAt: latest([pacing?.nextReadAt ?? null, pacing?.blockedUntil ?? null].filter(at => at !== null && at > now)),
      comments: { posts: read?.posts ?? 0, failing: read?.failing ?? 0, checkedAt: read?.checkedAt ? new Date(read.checkedAt) : null },
      messages: messaging.length
        ? { failing: messaging.some(row => (row.check?.failureCount ?? 0) > 0), checkedAt: latest(messaging.map(row => row.check?.checkedAt ?? null)) }
        : null,
    }]
  }))
}

/** Posts waiting to go out on each of an organization's browser accounts, by account ID: whoever hears that an account is stuck learns what is about to miss its time. */
export async function browserScheduledPosts(executor: Executor, organizationId: string): Promise<Map<string, { posts: number, nextAt: Date }>> {
  const rows = await executor.select({ accountId: channels.browserAccountId, posts: count(), nextAt: sql<string | Date>`min(${jobs.publishAt})` }).from(jobs)
    .innerJoin(channels, eq(channels.id, jobs.channelId))
    .where(and(eq(channels.organizationId, organizationId), isNotNull(channels.browserAccountId), eq(jobs.state, 'queued'))).groupBy(channels.browserAccountId)
  return new Map(rows.map(row => [row.accountId!, { posts: row.posts, nextAt: new Date(row.nextAt) }]))
}

/** For the engine's metrics, by platform: accounts a site or an old runner has left alone, and active channels whose last reads failed. */
export async function browserReadingCounts(executor: Executor, now: Date) {
  const blocked = await executor.select({ platform: browserAccounts.platform, value: count() }).from(browserAccounts)
    .innerJoin(browserPacing, eq(browserPacing.browserAccountId, browserAccounts.id)).where(gt(browserPacing.blockedUntil, now)).groupBy(browserAccounts.platform)
  const active = and(isNotNull(channels.browserAccountId), eq(channels.status, 'active'))
  const comments = await executor.select({ platform: channels.platform, value: sql<number>`count(distinct ${channels.id})`.mapWith(Number) }).from(responseChecks)
    .innerJoin(jobs, eq(jobs.id, responseChecks.jobId)).innerJoin(channels, eq(channels.id, responseChecks.channelId))
    .where(and(active, failingComments, recentPosts(now))).groupBy(channels.platform)
  const messages = await executor.select({ platform: channels.platform, value: count() }).from(conversationChecks)
    .innerJoin(channels, eq(channels.id, conversationChecks.channelId)).where(and(active, gt(conversationChecks.failureCount, 0))).groupBy(channels.platform)
  const byPlatform = (rows: Array<{ platform: string, value: number }>) => new Map(rows.map(row => [row.platform, row.value]))
  return { blocked: byPlatform(blocked), comments: byPlatform(comments), messages: byPlatform(messages) }
}
