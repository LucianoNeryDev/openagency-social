import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { accessUsable } from './access.js'
import { readAnswering } from './answering/settings.js'
import { withinBudget, type CallBudget } from './budget.js'
import { channelTarget } from './channels.js'
import { clock, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import { channelMetrics, channels, mentionChecks, mentions } from './db/schema.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { deletable, mentionAnswers } from './mention-answers.js'
import { mentionReposts, offered } from './mention-reposts.js'
import { metricsRetryDelayMs } from './metrics.js'
import { notPaused, pauseForRateLimit, SlowDown } from './pause.js'
import { EngineError } from './errors.js'
import { GraphError } from './platforms/meta/graph.js'
import { RateLimited, ReauthRequired, type MentionPlace, type PlatformMention } from './platforms/types.js'
import { mentionAnswerAvailability, mentionAnswerDeletion, mentionRepostAvailability } from './reply-availability.js'
import { decodeCursor, encodeCursor } from './responses.js'
import { markNeedsReauth } from './token-check.js'

// Posts of others that tag, mention or quote the account, and reviews of a
// business (docs/api.md, "Mentions"). The content is untrusted and is stored as text, and nothing here
// writes to a platform: answers are in mention-answers.ts, reposts in
// mention-reposts.ts.

const dayMs = 86_400_000

/** How often the worker looks for channels that are due, and how many it reads per pass. */
export const mentionsIntervalMs = 60_000
const readsPerPass = 5
/** One request per channel each time. */
export const mentionReadIntervalMs = 60 * 60_000
/** A refused read (a missing permission) is tried again once a day. */
export const unavailableMentionRetryMs = dayMs
/** Third-party personal data, kept as long as comments: 180 days after the post came out. */
export const mentionsRetentionMs = 180 * dayMs
/** Google lets a review be kept 30 days from when it was read: one no longer among those read every hour goes a day before. */
export const reviewsUnreadMs = 29 * dayMs

/** Stores one read; what is stored already takes the newest text and address. Returns how many are new. */
export async function storeMentions(executor: Executor, channel: { id: string, organizationId: string }, found: PlatformMention[], now: Date) {
  const horizon = now.getTime() - mentionsRetentionMs
  // One past retention would be deleted and stored again on every read.
  const unique = [...new Map(found.filter(mention => mention.publishedAt.getTime() >= horizon).map(mention => [mention.externalId, mention])).values()]
  if (!unique.length) return 0
  const rows = await executor.insert(mentions).values(unique.map(mention => ({ organizationId: channel.organizationId, channelId: channel.id, ...mention, firstSeenAt: now, updatedAt: now })))
    .onConflictDoUpdate({ target: [mentions.channelId, mentions.externalId], set: {
      // A post can both tag the account and name it: it stays the one that can be answered, with the link only the other read gives.
      kind: sql`case when ${mentions.kind} = 'mention' then ${mentions.kind} else excluded.kind end`, authorName: sql`coalesce(excluded.author_name, ${mentions.authorName})`,
      authorHandle: sql`coalesce(excluded.author_handle, ${mentions.authorHandle})`, text: sql`excluded.text`, url: sql`coalesce(excluded.url, ${mentions.url})`,
      rating: sql`excluded.rating`, answeredAt: sql`excluded.answered_at`, updatedAt: now,
    } }).returning({ firstSeenAt: mentions.firstSeenAt })
  return rows.filter(row => row.firstSeenAt.getTime() === now.getTime()).length
}

/**
 * Reads the mentions of the active channels that are due, one at a time, on
 * the platforms whose adapter reads them. Each read is one request, paid from
 * the call budget of the channel's app. A failure is recorded on the
 * channel's check and never touches the channel; a rate limit pauses it as
 * the other reads do.
 */
export async function collectDueMentions(context: EngineContext, budget?: CallBudget, limit = readsPerPass) {
  const platforms = [...context.adapters].filter(([, adapter]) => adapter.mentions).map(([platform]) => platform)
  if (!platforms.length) return { read: 0, failed: 0 }
  const now = clock(context)
  const due = await context.db.select({ channel: channels, failureCount: mentionChecks.failureCount }).from(channels)
    .leftJoin(mentionChecks, eq(mentionChecks.channelId, channels.id))
    .leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id))
    .where(and(eq(channels.status, 'active'), inArray(channels.platform, platforms), isNotNull(channels.providerAppId), accessUsable(now),
      or(isNull(mentionChecks.channelId), lte(mentionChecks.nextCheckAt, now)), notPaused(now), await withinBudget(budget)))
    .orderBy(asc(sql`coalesce(${mentionChecks.nextCheckAt}, ${channels.createdAt})`)).limit(limit)

  let read = 0
  let failed = 0
  for (const { channel, failureCount } of due) {
    if (budget && (!(await budget.allows(channel)) || !budget.take(channel))) continue
    const save = (executor: Executor, values: Omit<typeof mentionChecks.$inferInsert, 'channelId' | 'organizationId'>) => executor.insert(mentionChecks)
      .values({ channelId: channel.id, organizationId: channel.organizationId, ...values }).onConflictDoUpdate({ target: mentionChecks.channelId, set: values })
    try {
      const { app, token } = await channelDriver(context, context.db, channel)
      const slowDown = new SlowDown()
      const result = await context.adapters.get(channel.platform)!.mentions!(app, { channel: channelTarget(channel), token, slowDown: slowDown.note })
      const finished = clock(context)
      if (result.kind === 'unavailable') {
        await save(context.db, { state: 'unavailable', reason: result.reason.slice(0, 500), nextCheckAt: new Date(finished.getTime() + unavailableMentionRetryMs), failureCount: 0,
          lastError: null, updatedAt: finished })
      } else {
        await context.db.transaction(async transaction => {
          await storeMentions(transaction, channel, result.mentions, finished)
          await save(transaction, { state: 'ok', reason: null, nextCheckAt: new Date(finished.getTime() + mentionReadIntervalMs), failureCount: 0, lastError: null,
            checkedAt: finished, updatedAt: finished })
        })
      }
      await slowDown.apply(context.db, channel, finished)
      read++
    } catch (error) {
      failed++
      const finished = clock(context)
      if (error instanceof RateLimited) {
        const until = await pauseForRateLimit(context.db, channel, error, finished)
        log('warn', 'channel rate limited', { channelId: channel.id, scope: error.scope, until: until.toISOString() })
        continue
      }
      if (error instanceof ReauthRequired) await markNeedsReauth(context, channel, 'read_refused')
      const failures = (failureCount ?? 0) + 1
      await save(context.db, { state: 'failing', reason: null, nextCheckAt: new Date(finished.getTime() + metricsRetryDelayMs(failures)), failureCount: failures,
        lastError: (error instanceof Error ? error.message : 'Reading mentions failed').slice(0, 500), updatedAt: finished })
      log('warn', 'mentions read failed', { channelId: channel.id, failures, ...errorFields(error) })
    }
  }
  return { read, failed }
}

/** Mentions read for one notification at once; a longer one is told again, and those already stored are not read twice. */
const readsPerNotification = 20

/**
 * Meta told the dashboard that somebody named these Instagram accounts, in a
 * caption or a comment. It tells once, in no list to read later, so one that
 * cannot be read now is a 503: the dashboard passes it to Meta, which tells it
 * again. What Meta will not show, however often it is asked, is dropped.
 */
export async function notifyMentions(context: EngineContext, objects: Array<{ id: string, mentionedIn: MentionPlace[] }>) {
  let left = readsPerNotification
  let again = false
  for (const { id, mentionedIn } of objects) {
    const rows = await context.db.select({ channel: channels, pausedUntil: channelMetrics.pausedUntil }).from(channels).leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id))
      .where(and(eq(channels.platform, 'meta'), eq(channels.kind, 'instagram_account'), eq(channels.externalId, id), eq(channels.status, 'active'), isNotNull(channels.providerAppId)))
    for (const { channel, pausedUntil } of rows) {
      const adapter = context.adapters.get(channel.platform)
      if (!adapter?.mention) continue
      const known = new Set((await context.db.select({ externalId: mentions.externalId }).from(mentions).where(and(eq(mentions.channelId, channel.id), eq(mentions.kind, 'mention'),
        inArray(mentions.externalId, mentionedIn.map(mentionId))))).map(row => row.externalId))
      const places = mentionedIn.filter(place => !known.has(mentionId(place)))
      if (!places.length) continue
      if (pausedUntil && pausedUntil > clock(context)) {
        again = true
        continue
      }
      const slowDown = new SlowDown()
      try {
        const { app, token } = await channelDriver(context, context.db, channel)
        for (const place of places) {
          if (left-- <= 0) {
            again = true
            break
          }
          try {
            const found = await adapter.mention(app, { channel: channelTarget(channel), token, slowDown: slowDown.note, place })
            if (found) await storeMentions(context.db, channel, [found], clock(context))
          } catch (error) {
            if (error instanceof RateLimited || error instanceof ReauthRequired) throw error
            const passing = passes(error)
            again ||= passing
            log('warn', 'mention not read', { channelId: channel.id, again: passing, ...errorFields(error) })
          }
        }
        await slowDown.apply(context.db, channel, clock(context))
      } catch (error) {
        if (error instanceof ReauthRequired) {
          await markNeedsReauth(context, channel, 'read_refused')
          continue
        }
        again = true
        if (error instanceof RateLimited) await pauseForRateLimit(context.db, channel, error, clock(context))
        else log('warn', 'mentions not read', { channelId: channel.id, ...errorFields(error) })
      }
    }
  }
  if (again) throw new EngineError(503, 'platform_unavailable', 'Some mentions could not be read now; tell again later')
}

/** As the adapter names a stored one. */
const mentionId = (place: MentionPlace) => place.commentId ? `${place.mediaId}_${place.commentId}` : place.mediaId
/** Whether a failed read may work later: no answer, or one Meta says is passing. */
const passes = (error: unknown) => error instanceof GraphError && (error.failure.kind !== 'http' || error.failure.transient || error.failure.status >= 500)

/**
 * The tenant's mentions, newest first by when they came out; `after`
 * continues from the previous page. `channels` says how reading goes on each
 * channel that is read, so an empty list can be told from one nobody may read.
 */
export async function listMentions(context: EngineContext, organizationId: string, options: { channelId?: string | undefined, after?: string | undefined, limit: number }) {
  const after = options.after ? decodeCursor(options.after) : null
  const rows = await context.db.select({ mention: mentions, channel: channels }).from(mentions).innerJoin(channels, eq(channels.id, mentions.channelId))
    .where(and(eq(mentions.organizationId, organizationId), options.channelId ? eq(mentions.channelId, options.channelId) : undefined,
      after ? sql`(${mentions.publishedAt}, ${mentions.id}) < (${after.firstSeenAt}, ${after.id})` : undefined))
    .orderBy(desc(mentions.publishedAt), desc(mentions.id)).limit(options.limit)
  const checks = await context.db.select({ check: mentionChecks }).from(mentionChecks).innerJoin(channels, eq(channels.id, mentionChecks.channelId))
    .where(and(eq(mentionChecks.organizationId, organizationId), eq(channels.status, 'active'), options.channelId ? eq(mentionChecks.channelId, options.channelId) : undefined))
    .orderBy(mentionChecks.channelId)
  const ids = rows.map(row => row.mention.id)
  const [answers, reposts] = [await mentionAnswers(context.db, organizationId, ids), await mentionReposts(context.db, organizationId, ids)]
  const end = rows.at(-1)?.mention
  return {
    mentions: rows.map(({ mention, channel }) => ({ id: mention.id, channelId: mention.channelId, platform: channel.platform, kind: mention.kind, externalId: mention.externalId,
      author: { name: mention.authorName, handle: mention.authorHandle }, text: mention.text, url: mention.url,
      rating: mention.rating, answeredAt: mention.answeredAt?.toISOString() ?? null,
      publishedAt: mention.publishedAt.toISOString(), firstSeenAt: mention.firstSeenAt.toISOString(),
      answers: mentionAnswerAvailability(context, channel, mention.kind), answer: answers.get(mention.id) ?? null,
      ...(deletable(answers.get(mention.id)) && mentionAnswerDeletion(context, channel, mention.kind).available ? { deletesAnswer: true as const } : {}),
      reposts: mentionRepostAvailability(context, channel, mention.kind), repost: (repost => repost ? offered(context, channel, mention.kind, repost) : null)(reposts.get(mention.id)) })),
    channels: checks.map(({ check }) => ({ channelId: check.channelId, state: check.state, reason: check.reason, checkedAt: check.checkedAt?.toISOString() ?? null })),
    next: end && rows.length === options.limit ? encodeCursor(end.publishedAt, end.id) : null,
    // Whether an answer can be drafted on request, as reviseDraft decides it (src/answering/revise.ts).
    drafts: context.draftModel !== undefined && await readAnswering(context.db, organizationId) !== null,
  }
}

/** Mentions past retention, reviews not read again for too long, and those of disabled channels. */
export async function expireMentions(executor: Executor, now: number) {
  const disabled = executor.select({ id: channels.id }).from(channels).where(eq(channels.status, 'disabled'))
  const old = await executor.delete(mentions).where(lt(mentions.publishedAt, new Date(now - mentionsRetentionMs))).returning({ id: mentions.id })
  const unread = await executor.delete(mentions).where(and(eq(mentions.kind, 'review'), lt(mentions.updatedAt, new Date(now - reviewsUnreadMs)))).returning({ id: mentions.id })
  const left = await executor.delete(mentions).where(inArray(mentions.channelId, disabled)).returning({ id: mentions.id })
  return old.length + unread.length + left.length
}

/** Mentions of one channel and how reading them went, removed when it is disabled. */
export async function forgetChannelMentions(executor: Executor, channelId: string) {
  await executor.delete(mentions).where(eq(mentions.channelId, channelId))
  await executor.delete(mentionChecks).where(eq(mentionChecks.channelId, channelId))
}
