import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, not, or, sql } from 'drizzle-orm'
import { accessUsable } from './access.js'
import { browserDailyReads, jittered, recordBrowserProblem, spaceBrowserReads, takeBrowserRead } from './browser-pacing.js'
import { collectChannelActivity } from './channel-activity.js'
import { readsOutsidePosts } from './outside-posts.js'
import { channelTarget } from './channels.js'
import { clock, type EngineContext } from './context.js'
import { storeConversation } from './conversations.js'
import {
  browserAccounts, browserPacing, channelActivity, channelMetrics, channels, conversationChecks, conversations, directMessages, jobs, responseChecks,
} from './db/schema.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { sitePageErrors } from './messages-failing.js'
import { addressLookDue, unknownAddress } from './post-addresses.js'
import { notPaused } from './pause.js'
import { normalizeReplyText } from './platforms/reply-match.js'
import { BrowserBlocked, type PlatformConversation, type PlatformMessage } from './platforms/types.js'
import { storeResponses } from './responses.js'
import { watchedEventTypes } from './webhooks.js'

// Reading browser accounts: comments on the engine's own posts, direct
// message conversations and, while a webhook watches or a post's address is
// still unknown (./post-addresses.ts), the account's page.
// One read at a time across the engine, never while a browser post is due,
// each counted against its account (./browser-pacing.ts). What is read is
// untrusted: this module stores it and holds no sending code.

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

export const browserReadsIntervalMs = 15_000
/** Comments are read on posts this young; then what was read stays. */
export const browserCommentsWindowMs = 30 * dayMs
export const browserConversationsIntervalMs = 3 * hourMs
export const browserActivityIntervalMs = 12 * hourMs
/** A read the site's page no longer allows is tried again this much later. */
const unreadableRetryMs = dayMs
const failedRetryMs = 4 * hourMs
/** Conversations opened in one sync; the rest wait for the next. */
export const threadsPerSync = 3
/** Stored messages a page is matched against. */
const matchedHistory = 60
/** A conversation the page would not let be read waits this long, so the others get their turn. */
const unreadableThreadMs = dayMs
/** What stops the whole account or the runner; anything else is about one conversation. */
const accountWide = ['challenge', 'signed_out', 'rate_limited', 'runner_outdated', 'browser_failed', 'runner_unreachable', 'runner_busy', 'runner_lost', 'missing_account']
// Per process: after a restart each is tried once more.
const unreadableThreads = new WeakMap<EngineContext, Map<string, number>>()
/** History the site dates nowhere is filed before the channel was first watched, so nothing answers it. */
const historyAgeMs = dayMs

/** Under a day old every 4 h, under a week every 12 h, then every 2 days until day 30. */
export function browserCommentInterval(publishedAt: Date, now: Date) {
  const age = now.getTime() - publishedAt.getTime()
  return age < dayMs ? 4 * hourMs : age < 7 * dayMs ? 12 * hourMs : 48 * hourMs
}

type Channel = typeof channels.$inferSelect
type Account = { id: string, organizationId: string }

interface Due {
  at: number
  run(): Promise<void>
}

/** A browser post being published, or due within two minutes: the runner is left to it. */
async function publishingDue(context: EngineContext) {
  const soon = new Date(clock(context).getTime() + 2 * minuteMs)
  const [job] = await context.db.select({ id: jobs.id }).from(jobs)
    .where(and(eq(jobs.lane, 'browser'), or(eq(jobs.state, 'running'), and(eq(jobs.state, 'queued'), lte(jobs.notBefore, soon))))).limit(1)
  return Boolean(job)
}

/** Makes at most one read, on the account that has waited longest and has something due. */
export async function collectBrowserReads(context: EngineContext) {
  const limit = browserDailyReads(context)
  if (!context.runner || limit < 1 || await publishingDue(context)) return { read: 0 }
  const now = clock(context)
  const today = now.toISOString().slice(0, 10)
  const candidates = await context.db.select({ channel: channels, account: browserAccounts }).from(channels)
    .innerJoin(browserAccounts, eq(browserAccounts.id, channels.browserAccountId))
    .leftJoin(browserPacing, eq(browserPacing.browserAccountId, browserAccounts.id))
    .leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id))
    .where(and(eq(channels.status, 'active'), eq(browserAccounts.status, 'active'), accessUsable(now), notPaused(now),
      or(isNull(browserPacing.blockedUntil), lte(browserPacing.blockedUntil, now)),
      or(isNull(browserPacing.nextReadAt), lte(browserPacing.nextReadAt, now)),
      sql`coalesce(${browserPacing.day} <> ${today}::date or ${browserPacing.reads} < ${limit}, true)`))
    .orderBy(sql`${browserPacing.nextReadAt} asc nulls first`, asc(channels.id)).limit(50)

  for (const { channel, account } of candidates) {
    const due = await dueReads(context, channel, account)
    const next = due.sort((a, b) => a.at - b.at)[0]
    if (!next || !await takeBrowserRead(context, account)) continue
    try {
      await next.run()
    } catch (error) {
      if (error instanceof BrowserBlocked) await recordBrowserProblem(context, channel, error.code)
      log('warn', 'browser read failed', { channelId: channel.id, ...errorFields(error) })
    }
    await spaceBrowserReads(context, account.id)
    return { read: 1 }
  }
  return { read: 0 }
}

/** What the channel has waiting, each with since when. */
async function dueReads(context: EngineContext, channel: Channel, account: Account): Promise<Due[]> {
  const adapter = context.adapters.get(channel.platform)
  if (!adapter) return []
  const due: Due[] = []
  const now = clock(context)

  if (adapter.conversations && adapter.messageRules?.(channel.kind)) {
    await context.db.insert(conversationChecks).values({ channelId: channel.id, organizationId: channel.organizationId, nextCheckAt: now, createdAt: now, updatedAt: now })
      .onConflictDoNothing()
    const [check] = await context.db.select().from(conversationChecks).where(eq(conversationChecks.channelId, channel.id)).limit(1)
    if (check && check.nextCheckAt <= now) due.push({ at: check.nextCheckAt.getTime(), run: () => syncConversations(context, channel, account, check) })
  }

  if (adapter.responses) {
    const [post] = await context.db.select({ job: jobs, check: responseChecks }).from(jobs)
      .leftJoin(responseChecks, eq(responseChecks.jobId, jobs.id))
      .where(and(eq(jobs.channelId, channel.id), eq(jobs.state, 'published'), isNull(jobs.deletedAt), isNotNull(jobs.receipt),
        gt(jobs.publishAt, new Date(now.getTime() - browserCommentsWindowMs)), or(isNull(responseChecks.jobId), lte(responseChecks.nextCheckAt, now)),
        // Without the site's own ID there is no page to open.
        not(unknownAddress)))
      // Never read: newest first; then the longest overdue.
      .orderBy(sql`${responseChecks.nextCheckAt} asc nulls first`, desc(jobs.publishAt)).limit(1)
    if (post) due.push({ at: (post.check?.nextCheckAt ?? post.job.publishAt).getTime(), run: () => readComments(context, channel, post.job, post.check) })
  }

  const watching = await watchedEventTypes(context.db, channel.organizationId, channel.id)
  const profile = watching.has('channel.profile.changed')
  const posts = watching.has('channel.post.created')
  if (adapter.accountActivity) {
    const [activity] = await context.db.select().from(channelActivity).where(eq(channelActivity.channelId, channel.id)).limit(1)
    const watched = profile || posts || readsOutsidePosts(context, channel)
    // A row without `checkedAt` or a failure is of a read for a post's address only: nothing is remembered yet.
    const watchedAt = !watched ? Infinity : activity && (activity.checkedAt || activity.failureCount) ? activity.updatedAt.getTime() + browserActivityIntervalMs : now.getTime()
    const at = Math.min(watchedAt, await addressLookDue(context.db, channel, activity?.updatedAt ?? null, now) ?? Infinity)
    if (at <= now.getTime()) due.push({ at, run: async () => { await collectChannelActivity(context, channel, { profile, posts }) } })
  }
  return due
}

async function readComments(context: EngineContext, channel: Channel, job: typeof jobs.$inferSelect, check: typeof responseChecks.$inferSelect | null) {
  const base = { jobId: job.id, organizationId: job.organizationId, channelId: channel.id }
  const save = async (values: Partial<typeof responseChecks.$inferInsert> & { nextCheckAt: Date }) => {
    const set = { ...values, updatedAt: clock(context) }
    await context.db.insert(responseChecks).values({ ...base, ...set }).onConflictDoUpdate({ target: responseChecks.jobId, set })
  }
  const later = (ms: number) => new Date(clock(context).getTime() + jittered(ms))
  try {
    const { app, token, browserAccount } = await channelDriver(context, context.db, channel)
    const result = await context.adapters.get(channel.platform)!.responses!(app,
      { channel: channelTarget(channel), token, ...(browserAccount ? { browserAccount } : {}), externalId: job.receipt!.externalId })
    if (result.kind === 'unavailable') {
      await save({ state: 'unavailable', reason: result.reason.slice(0, 500), checkedAt: clock(context), failureCount: 0, lastError: null, nextCheckAt: later(unreadableRetryMs) })
      return
    }
    await storeResponses(context, { id: job.id, organizationId: job.organizationId, postId: job.postId, channelId: channel.id, platform: channel.platform },
      result.responses, clock(context), { history: job.origin === 'platform' && !check?.checkedAt })
    await save({ state: 'ok', reason: null, checkedAt: clock(context), failureCount: 0, lastError: null,
      nextCheckAt: later(browserCommentInterval(job.publishAt, clock(context))) })
  } catch (error) {
    const unreadable = error instanceof BrowserBlocked && ['layout_changed', 'unsupported'].includes(error.code)
    await save({ state: unreadable ? 'unavailable' : 'failing',
      reason: unreadable ? 'No comment could be read and the site does not say there are none: its page is not the one the engine knows.' : 'Reading the comments failed; the engine is retrying.',
      failureCount: (check?.failureCount ?? 0) + 1, lastError: (error instanceof Error ? error.message : 'Reading failed').slice(0, 500),
      nextCheckAt: later(unreadable ? unreadableRetryMs : failedRetryMs) })
    throw error
  }
}

/** The list's snippet of a conversation's newest message, without the "You:" a site puts before one's own. */
export function previewMatches(preview: string | null | undefined, stored: string) {
  const shown = normalizeReplyText(preview ?? '').replace(/^(tu|you|hai inviato|you sent)\s*:\s*/i, '').replace(/(…|\.\.\.)$/, '').trim()
  return Boolean(shown) && normalizeReplyText(stored).startsWith(shown)
}

async function syncConversations(context: EngineContext, channel: Channel, account: Account, check: typeof conversationChecks.$inferSelect) {
  const adapter = context.adapters.get(channel.platform)!
  const rules = adapter.messageRules!(channel.kind)!
  const save = (values: Partial<typeof conversationChecks.$inferInsert> & { nextCheckAt: Date }) => context.db.update(conversationChecks)
    .set({ ...values, updatedAt: clock(context) }).where(eq(conversationChecks.channelId, channel.id))
  try {
    const { app, token, browserAccount } = await channelDriver(context, context.db, channel)
    const input = { channel: channelTarget(channel), token, ...(browserAccount ? { browserAccount } : {}) }
    const listed = await adapter.conversations!(app, input)
    if (listed.kind === 'unavailable') {
      await save({ failureCount: check.failureCount + 1, lastError: `unsupported: ${listed.reason}`.slice(0, 500), nextCheckAt: new Date(clock(context).getTime() + jittered(unreadableRetryMs)) })
      return
    }
    const stored = await storedNewest(context, channel.id, listed.conversations.map(conversation => conversation.externalId))
    const changed = listed.conversations.filter(conversation => {
      const newest = stored.get(conversation.externalId)
      return conversation.unread || newest === undefined || newest === null || !previewMatches(conversation.preview, newest)
    })
    const failed = unreadableThreads.get(context) ?? new Map<string, number>()
    unreadableThreads.set(context, failed)
    const key = (externalId: string) => `${channel.id} ${externalId}`
    const due = changed.filter(conversation => (failed.get(key(conversation.externalId)) ?? 0) <= clock(context).getTime())
    let pending = due.length > threadsPerSync
    let read = 0
    let unread: BrowserBlocked | null = null
    for (const conversation of due.slice(0, threadsPerSync)) {
      if (!await takeBrowserRead(context, account)) {
        pending = true
        break
      }
      let page: PlatformMessage[]
      try {
        page = await adapter.conversationMessages!(app, { ...input, conversationExternalId: conversation.externalId })
      } catch (error) {
        if (!(error instanceof BrowserBlocked) || accountWide.includes(error.code)) throw error
        unread = error
        failed.set(key(conversation.externalId), clock(context).getTime() + unreadableThreadMs)
        log('warn', 'conversation read failed', { channelId: channel.id, ...errorFields(error) })
        continue
      }
      read++
      // The first sync of a channel is its history: nothing in it is news.
      await storeBrowserThread(context, channel, rules.platform, conversation, page, check, check.checkedAt === null)
    }
    // None could be read: that is the site's page, not one conversation.
    if (unread && !read) throw unread
    const now = clock(context)
    await save({ checkedAt: now, failureCount: 0, rateLimitCount: 0, backoffUntil: null, lastError: unread ? unread.message.slice(0, 500) : null,
      nextCheckAt: new Date(now.getTime() + jittered(pending ? 30 * minuteMs : browserConversationsIntervalMs)) })
  } catch (error) {
    const unreadable = error instanceof BrowserBlocked && sitePageErrors.some(code => code === error.code)
    const said = error instanceof Error ? error.message : 'Reading failed'
    // The code goes first: `messagesFailing` tells the site's page from a runner that was away.
    await save({ failureCount: check.failureCount + 1, lastError: (error instanceof BrowserBlocked ? `${error.code}: ${said}` : said).slice(0, 500),
      nextCheckAt: new Date(clock(context).getTime() + jittered(unreadable ? unreadableRetryMs : failedRetryMs)) })
    throw error
  }
}

/** The newest stored message's text of each listed conversation; null for one stored without any. */
async function storedNewest(context: EngineContext, channelId: string, externalIds: string[]) {
  const newest = new Map<string, string | null>()
  if (!externalIds.length) return newest
  const rows = await context.db.select({ id: conversations.id, externalId: conversations.externalId }).from(conversations)
    .where(and(eq(conversations.channelId, channelId), inArray(conversations.externalId, externalIds)))
  if (!rows.length) return newest
  const messages = await context.db.selectDistinctOn([directMessages.conversationId], { conversationId: directMessages.conversationId, text: directMessages.text })
    .from(directMessages).where(inArray(directMessages.conversationId, rows.map(row => row.id)))
    .orderBy(directMessages.conversationId, desc(directMessages.sentAt), desc(directMessages.id))
  const text = new Map(messages.map(message => [message.conversationId, message.text]))
  for (const row of rows) newest.set(row.externalId, text.get(row.id) ?? null)
  return newest
}

interface Known { externalId: string, direction: 'in' | 'out', text: string }

/** IDs the engine made up for messages the site shows without one, and for sends it gave no ID. */
const madeUp = (id: string) => !id || id.startsWith('m_') || id.startsWith('sent:')

/**
 * Which of a page's messages (oldest first) are already stored (oldest
 * first): the longest run in common, in order, preferring the page's earliest
 * match so that a repeated "ok" counts as the new one.
 */
export function matchStored(stored: Known[], page: PlatformMessage[]) {
  const same = (known: Known, message: PlatformMessage) => !madeUp(known.externalId) && message.externalId
    ? known.externalId === message.externalId
    : known.direction === (message.fromChannel ? 'out' : 'in') && normalizeReplyText(known.text) === normalizeReplyText(message.text)
  const length = Array.from({ length: stored.length + 1 }, () => new Array<number>(page.length + 1).fill(0))
  for (let i = stored.length - 1; i >= 0; i--) {
    for (let j = page.length - 1; j >= 0; j--) {
      length[i]![j] = same(stored[i]!, page[j]!) ? length[i + 1]![j + 1]! + 1 : Math.max(length[i + 1]![j]!, length[i]![j + 1]!)
    }
  }
  const matched = new Set<number>()
  for (let i = 0, j = 0; i < stored.length && j < page.length;) {
    if (same(stored[i]!, page[j]!) && length[i]![j] === length[i + 1]![j + 1]! + 1) {
      matched.add(j)
      i++
      j++
    } else if (length[i + 1]![j]! >= length[i]![j + 1]!) i++
    else j++
  }
  return matched
}

/**
 * Stores what a conversation's page shows that is not stored yet. Sites often
 * date messages nowhere, so what is new is told by its place after the last
 * stored message; history is filed in the past and never announced.
 */
async function storeBrowserThread(context: EngineContext, channel: Channel, platform: Parameters<typeof storeConversation>[2], conversation: PlatformConversation,
  newestFirst: PlatformMessage[], check: typeof conversationChecks.$inferSelect, firstSync: boolean) {
  const page = [...newestFirst].reverse()
  const [existing] = await context.db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.channelId, channel.id), eq(conversations.externalId, conversation.externalId))).limit(1)
  const stored = existing ? (await context.db.select({ externalId: directMessages.externalId, direction: directMessages.direction, text: directMessages.text })
    .from(directMessages).where(eq(directMessages.conversationId, existing.id))
    .orderBy(desc(directMessages.sentAt), desc(directMessages.id)).limit(matchedHistory)).reverse() : []
  const matched = matchStored(stored, page)
  // Where the new messages start: after the last stored one; with none in common, after the account's own last word.
  const lastMatched = Math.max(-1, ...matched)
  const lastOwn = page.map(message => message.fromChannel).lastIndexOf(true)
  const firstNew = matched.size ? lastMatched + 1
    : stored.length || (conversation.unread && !firstSync) ? lastOwn + 1 : page.length

  const now = clock(context).getTime()
  const past = Math.min(now, check.createdAt.getTime()) - historyAgeMs
  const messages = page.flatMap((message, index): PlatformMessage[] => {
    if (matched.has(index)) return []
    const isNew = index >= firstNew
    // With stored messages, older ones scrolled into view are not kept: their place cannot be told.
    if (!isNew && stored.length) return []
    const sentAt = message.untimed ? new Date((isNew ? now - page.length : past) + index) : message.sentAt
    return [{ ...message, externalId: message.externalId || `m_${randomUUID()}`, sentAt }]
  })
  if (!messages.length && existing) return
  const updatedAt = new Date(Math.max(past, ...messages.map(message => message.sentAt.getTime())))
  await storeConversation(context, channel, platform, { ...conversation, updatedAt }, messages, clock(context),
    firstSync ? new Date(now + dayMs) : check.createdAt)
}
