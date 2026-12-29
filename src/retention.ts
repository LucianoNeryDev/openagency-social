import { and, eq, inArray, lt, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import { pacificDay } from './budget.js'
import { bulkLimits, raiseLimits, type Executor } from './db/client.js'
import { deleteExpiredDeliveries } from './webhooks.js'
import { learnedAnswersRetentionMs } from './answering/learning.js'
import { removeRunnerProfiles } from './erasure.js'
import { expireMentions } from './mentions.js'
import {
  attempts, brandDayRollups, channelMetricSamples, channels, conversations, directMessages, inboundDrafts, jobs, learnedAnswers, media, outgoingMessageCancellations, outgoingMessages, postMetricDays, postMetricSamples, postResponses, replies,
  replyCancellations, responseChecks, telegramComments, telegramPosts, whatsappLinkKeys,
} from './db/schema.js'

const dayMs = 86_400_000
export const postMetricSamplesRetentionMs = 120 * dayMs
export const postMetricDaysRetentionMs = 400 * dayMs
/** Daily rollups live as long as the day rows they are computed from. */
export const brandDayRollupsRetentionMs = 400 * dayMs
export const channelMetricSamplesRetentionMs = 400 * dayMs
/** Comments are third-party personal data: kept 180 days after the post's publishAt. The brand's replies go with them. */
export const responsesRetentionMs = 180 * dayMs
/** Request keys cancelled before they arrived: far longer than any submission is on its way. */
export const replyCancellationsRetentionMs = 30 * dayMs
/** Direct messages are third-party personal data too: kept 180 days after they were sent. */
export const messagesRetentionMs = 180 * dayMs
/** Engine decisions and drafts about inbound DMs and comments: as long as those. */
export const draftsRetentionMs = 180 * dayMs
/** A reply that retention settled stays this long, so the dashboard can read what became of it. */
export const settledReplyGraceMs = dayMs
/** How often the worker deletes what has expired. */
export const retentionIntervalMs = 60 * 60_000
/** Retention is stale when no pass has completed for this long (three passes) while the worker runs. */
export const retentionStaleAfterMs = 3 * retentionIntervalMs

/** How long uploaded media, settled jobs and their attempts, and engine events are kept (docs/deploy.md#retention). */
export interface RetentionSettings {
  /** Media whose posts are settled and published (or due) this many days ago. */
  mediaDays: number
  /** Media no post refers to, this many hours after the upload. */
  unusedMediaHours: number
  /** Published, failed and cancelled jobs, with their attempts, this many days after their publishAt. */
  jobsDays: number
  /** Engine events; never under 90 days (the database function refuses younger ones). */
  eventsDays: number
}
export const defaultRetention: RetentionSettings = { mediaDays: 30, unusedMediaHours: 7 * 24, jobsDays: 400, eventsDays: 400 }
export const minEventsRetentionDays = 90
/** Rows one statement deletes at most, so each stays well under the statement timeout. */
const purgeBatch = 1_000
/** Batches of one kind per pass at most; the next pass goes on. */
const maxBatches = 20
/** Media files deleted per pass at most: one transaction each, a video's chunks with it. */
const mediaPerPass = 50
const settledJobStates = ['published', 'failed', 'cancelled'] as const

/**
 * Media no queued, running or uncertain job (or photo message) refers to, and
 * no job published or message sent (or due) within `mediaDays`, once older than `unusedMediaHours`: a file no
 * post ever used goes after that, one used by a post `mediaDays` after it. One
 * the control plane keeps (`keepMedia`) stays until the time it said.
 * Each file is locked, checked again and deleted in its own transaction; a
 * submission locks the media it names, so it either sees the file gone or
 * keeps it.
 */
async function expireMedia(context: EngineContext, now: number, settings: RetentionSettings) {
  const uploadedBefore = new Date(now - settings.unusedMediaHours * 3_600_000)
  const usedSince = new Date(now - settings.mediaDays * dayMs)
  const unreferenced = sql`(${media.keptUntil} is null or ${media.keptUntil} < ${new Date(now)}) and not exists (select 1 from ${jobs} where ${jobs.organizationId} = ${media.organizationId}
    and jsonb_exists(${jobs.payload}->'mediaIds', ${media.id}::text)
    and (${jobs.state} not in ('published', 'failed', 'cancelled') or ${jobs.publishAt} >= ${usedSince}))
    and not exists (select 1 from ${outgoingMessages} where ${outgoingMessages.mediaId} = ${media.id}
    and (${outgoingMessages.state} in ('queued', 'sending', 'uncertain') or ${outgoingMessages.sendAt} >= ${usedSince}))`
  const candidates = await context.db.select({ id: media.id, organizationId: media.organizationId, sizeBytes: media.sizeBytes }).from(media)
    .where(and(lt(media.createdAt, uploadedBefore), unreferenced)).orderBy(media.createdAt).limit(mediaPerPass)
  let deleted = 0
  let bytes = 0
  for (const candidate of candidates) {
    const gone = await context.db.transaction(async transaction => {
      const [locked] = await transaction.select({ id: media.id }).from(media).where(eq(media.id, candidate.id)).for('update').limit(1)
      if (!locked) return false
      // A new statement sees a submission that committed while this one waited for the lock.
      const [still] = await transaction.select({ id: media.id }).from(media).where(and(eq(media.id, candidate.id), unreferenced)).limit(1)
      if (!still) return false
      await transaction.delete(media).where(eq(media.id, candidate.id))
      await recordEvent(transaction, { organizationId: candidate.organizationId, kind: 'media.expired', detail: { mediaId: candidate.id, sizeBytes: candidate.sizeBytes } })
      return true
    })
    if (gone) {
      deleted++
      bytes += candidate.sizeBytes
    }
  }
  return { media: deleted, mediaBytes: bytes }
}

/** Settled jobs whose publishAt is older than `jobsDays`, with their attempts; post metrics and the rest go by cascade. */
async function expireJobs(context: EngineContext, now: number, settings: RetentionSettings) {
  const before = new Date(now - settings.jobsDays * dayMs)
  let deleted = 0
  for (let batch = 0; batch < maxBatches; batch++) {
    // Oldest first, on the partial index `jobs_settled_publish`.
    const ids = (await context.db.select({ id: jobs.id }).from(jobs)
      .where(and(inArray(jobs.state, [...settledJobStates]), lt(jobs.publishAt, before), lt(jobs.updatedAt, before))).orderBy(jobs.publishAt).limit(purgeBatch)).map(row => row.id)
    if (!ids.length) break
    await context.db.transaction(async transaction => {
      await transaction.delete(attempts).where(inArray(attempts.jobId, ids))
      deleted += (await transaction.delete(jobs).where(inArray(jobs.id, ids)).returning({ id: jobs.id })).length
    })
    if (ids.length < purgeBatch) break
  }
  return deleted
}

/** Engine events older than `eventsDays`, through the database function the runtime role may call (the log is append-only for it). */
async function expireEvents(context: EngineContext, now: number, settings: RetentionSettings) {
  const before = new Date(now - Math.max(settings.eventsDays, minEventsRetentionDays) * dayMs)
  let deleted = 0
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await context.db.execute<{ deleted: number }>(sql`select public.purge_events(${before.toISOString()}::timestamptz, ${purgeBatch}) as deleted`)
    const count = Number(result.rows[0]?.deleted ?? 0)
    deleted += count
    if (count < purgeBatch) break
  }
  return deleted
}

/**
 * Deletes expired history and responses, and every response of a disabled
 * channel. Replies still open when their post expires are settled first and
 * kept a day, so the dashboard learns what became of them: a queued one
 * fails as `expired`, an uncertain one (or one a person said did not go out)
 * is no longer looked for. A reply being sent is left until it settles.
 * Safe to run at any time. The unbatched steps commit together; media, jobs
 * and events go in their own batches after them.
 */
export async function applyRetention(context: EngineContext) {
  const now = clock(context).getTime()
  // The unbatched deletes, in one transaction allowed bulk deletes' 5 minutes a statement (a backlog, a shortened
  // period). Its lock waits keep the default 5 s: expired rows are not contended, and the next pass runs within the hour.
  const { postSamples, metricDays, rollups, channelSamples, expired, disabled, expiredReplies, disabledReplies, conversationsExpired, mentionsExpired, webhookDeliveries, drafts, learned,
    learnedDisabled, sessionKeys, telegram } = await context.db.transaction(async transaction => {
    await raiseLimits(transaction, { statementMs: bulkLimits.statementMs })
    const postSamples = await transaction.delete(postMetricSamples)
      .where(lt(postMetricSamples.collectedAt, new Date(now - postMetricSamplesRetentionMs))).returning({ id: postMetricSamples.id })
    const metricDays = await transaction.delete(postMetricDays)
      .where(lt(postMetricDays.day, pacificDay(new Date(now - postMetricDaysRetentionMs)))).returning({ jobId: postMetricDays.jobId, day: postMetricDays.day })
    const rollups = await transaction.delete(brandDayRollups)
      .where(lt(brandDayRollups.day, pacificDay(new Date(now - brandDayRollupsRetentionMs)))).returning({ channelId: brandDayRollups.channelId, day: brandDayRollups.day })
    const channelSamples = await transaction.delete(channelMetricSamples)
      .where(lt(channelMetricSamples.collectedAt, new Date(now - channelMetricSamplesRetentionMs))).returning({ id: channelMetricSamples.id })
    const expiredJobs = transaction.select({ id: jobs.id }).from(jobs).where(lt(jobs.publishAt, new Date(now - responsesRetentionMs)))
    const disabledChannels = transaction.select({ id: channels.id }).from(channels).where(eq(channels.status, 'disabled'))
    // One delete per condition: each is a semi-join on an index (job, or channel), where an `or` of the two scans the table.
    const expired = await transaction.delete(postResponses).where(inArray(postResponses.jobId, expiredJobs)).returning({ id: postResponses.id })
    const disabled = await transaction.delete(postResponses).where(inArray(postResponses.channelId, disabledChannels)).returning({ id: postResponses.id })
    await transaction.delete(responseChecks).where(inArray(responseChecks.jobId, expiredJobs))
    await transaction.delete(responseChecks).where(inArray(responseChecks.channelId, disabledChannels))
    const at = clock(context)
    for (const expiring of [inArray(replies.jobId, expiredJobs), inArray(replies.channelId, disabledChannels)]) {
      const failed = await transaction.update(replies).set({ state: 'failed', errorCode: 'expired', settledAt: at, updatedAt: at })
        .where(and(expiring, eq(replies.state, 'queued'))).returning()
      // A person's "not sent" stays as they said it; an uncertain reply says why the looks stopped.
      const stopped = await transaction.update(replies).set({ reconciling: false, errorCode: sql`case when ${replies.state} = 'uncertain' then 'expired' else ${replies.errorCode} end`,
        updatedAt: at }).where(and(expiring, eq(replies.reconciling, true), inArray(replies.state, ['uncertain', 'failed']))).returning()
      for (const reply of [...failed, ...stopped]) {
        await recordEvent(transaction, { organizationId: reply.organizationId, kind: 'reply.expired', jobId: reply.jobId, channelId: reply.channelId,
          detail: { replyId: reply.replyId, state: reply.state } })
      }
    }
    const settled = (expiring: SQL) => and(expiring, notInArray(replies.state, ['queued', 'sending']), eq(replies.reconciling, false),
      lt(replies.updatedAt, new Date(now - settledReplyGraceMs)))
    const expiredReplies = await transaction.delete(replies).where(settled(inArray(replies.jobId, expiredJobs))).returning({ id: replies.id })
    const disabledReplies = await transaction.delete(replies).where(settled(inArray(replies.channelId, disabledChannels))).returning({ id: replies.id })
    await transaction.delete(replyCancellations).where(lt(replyCancellations.createdAt, new Date(now - replyCancellationsRetentionMs)))
    const conversationsExpired = await expireConversations(transaction, now)
    const mentionsExpired = await expireMentions(transaction, now)
    const telegram = await expireTelegram(transaction, now)
    const webhookDeliveries = await deleteExpiredDeliveries(transaction, at)
    // Decisions and drafts answer inbound rows: they go after as long, and with a disabled channel (the cascades cover the rest).
    const drafts = await transaction.delete(inboundDrafts).where(or(lt(inboundDrafts.createdAt, new Date(now - draftsRetentionMs)),
      inArray(inboundDrafts.channelId, disabledChannels))).returning({ id: inboundDrafts.id })
    // Learned answers keep a redacted inbound text: as long as the item it came from (inboundAt), and not past a disabled channel.
    const learned = await transaction.delete(learnedAnswers).where(lt(learnedAnswers.inboundAt, new Date(now - learnedAnswersRetentionMs))).returning({ id: learnedAnswers.id })
    const learnedDisabled = await transaction.delete(learnedAnswers).where(inArray(learnedAnswers.channelId, disabledChannels)).returning({ id: learnedAnswers.id })
    // A sealed linked-device session left by a disable whose unlink never ran (the engine stopped after the commit).
    const sessionKeys = await transaction.delete(whatsappLinkKeys).where(inArray(whatsappLinkKeys.channelId, disabledChannels))
      .returning({ channelId: whatsappLinkKeys.channelId })
    return { postSamples, metricDays, rollups, channelSamples, expired, disabled, expiredReplies, disabledReplies, conversationsExpired, mentionsExpired, webhookDeliveries, drafts, learned, learnedDisabled,
      sessionKeys, telegram }
  })
  const settings = { ...defaultRetention, ...context.retention }
  const mediaExpired = await expireMedia(context, now, settings)
  const jobsExpired = await expireJobs(context, now, settings)
  const eventsExpired = await expireEvents(context, now, settings)
  // Browser profiles of erased tenants the runner has not confirmed removing yet.
  const profiles = await removeRunnerProfiles(context)
  return { postMetricSamples: postSamples.length, postMetricDays: metricDays.length, brandDayRollups: rollups.length, channelMetricSamples: channelSamples.length, responses: expired.length + disabled.length,
    replies: expiredReplies.length + disabledReplies.length, ...conversationsExpired, mentions: mentionsExpired, webhookDeliveries, drafts: drafts.length,
    learnedAnswers: learned.length + learnedDisabled.length, whatsappLinkKeys: sessionKeys.length, telegram, ...mediaExpired, jobs: jobsExpired, events: eventsExpired,
    runnerProfiles: profiles.removed }
}

/** What is kept of Telegram channels (src/telegram-store.ts) goes once no comment is looked for under a post of that age. */
export const telegramRetentionMs = 90 * dayMs

async function expireTelegram(executor: Executor, now: number) {
  const before = new Date(now - telegramRetentionMs)
  const disabled = executor.select({ id: channels.id }).from(channels).where(eq(channels.status, 'disabled'))
  let deleted = 0
  for (const table of [telegramComments, telegramPosts]) {
    for (const expired of [lt(table.publishedAt, before), inArray(table.channelId, disabled)]) deleted += (await executor.delete(table).where(expired)).rowCount ?? 0
  }
  return deleted
}

/** What is kept of a Telegram channel goes when it is disconnected. */
export async function forgetTelegramChannel(executor: Executor, channelId: string) {
  await executor.delete(telegramComments).where(eq(telegramComments.channelId, channelId))
  await executor.delete(telegramPosts).where(eq(telegramPosts.channelId, channelId))
}

/** Outgoing messages that are settled and no longer looked for. Queued, sending and uncertain ones settle within a day of their send time. */
const settledOutgoing = and(notInArray(outgoingMessages.state, ['queued', 'sending', 'uncertain']), eq(outgoingMessages.reconciling, false))

/**
 * Direct messages: messages older than 180 days, settled outgoing
 * messages submitted before then, and conversations whose last message is
 * older, once nothing unsettled points at them; everything of a disabled
 * channel once its outgoing messages are settled. Tombstones go after 30 days.
 */
async function expireConversations(executor: Executor, now: number) {
  const disabledChannels = executor.select({ id: channels.id }).from(channels).where(eq(channels.status, 'disabled'))
  const horizon = new Date(now - messagesRetentionMs)
  const messages = await executor.delete(directMessages).where(lt(directMessages.sentAt, horizon)).returning({ id: directMessages.id })
  const outgoing = await executor.delete(outgoingMessages).where(and(settledOutgoing,
    or(lt(outgoingMessages.createdAt, horizon), inArray(outgoingMessages.channelId, disabledChannels)))).returning({ id: outgoingMessages.id })
  // What is left of a conversation's outgoing messages keeps it.
  const unsettled = executor.select({ id: outgoingMessages.conversationId }).from(outgoingMessages)
  const gone = await executor.delete(conversations).where(and(or(lt(conversations.lastMessageAt, horizon), inArray(conversations.channelId, disabledChannels)),
    notInArray(conversations.id, unsettled))).returning({ id: conversations.id })
  await executor.delete(outgoingMessageCancellations).where(lt(outgoingMessageCancellations.createdAt, new Date(now - replyCancellationsRetentionMs)))
  return { conversations: gone.length, directMessages: messages.length, outgoingMessages: outgoing.length }
}

/** Conversations of one channel, with their messages and outgoing messages (by cascade), removed when it is disabled. */
export async function forgetChannelConversations(executor: Executor, channelId: string) {
  await executor.delete(outgoingMessages).where(eq(outgoingMessages.channelId, channelId))
  await executor.delete(conversations).where(eq(conversations.channelId, channelId))
}

/** Responses, check state, replies, engine drafts and learned answers of one channel, removed when it is disabled. */
export async function forgetChannelResponses(executor: Executor, channelId: string) {
  await executor.delete(inboundDrafts).where(eq(inboundDrafts.channelId, channelId))
  await executor.delete(learnedAnswers).where(eq(learnedAnswers.channelId, channelId))
  await executor.delete(postResponses).where(eq(postResponses.channelId, channelId))
  await executor.delete(responseChecks).where(eq(responseChecks.channelId, channelId))
  await executor.delete(replies).where(eq(replies.channelId, channelId))
}

export type RetentionStatus = 'ok' | 'failing' | 'stale' | 'off'
export interface RetentionReport { retention: RetentionStatus, retentionLastSucceededAt: string | null }

/**
 * The retention pass's heartbeat, for readiness (`retention` in `/readyz`, docs/deploy.md#retention): `failing` when the
 * last pass failed, `stale` when no pass completed within `retentionStaleAfterMs` (counted from the worker's start), `off`
 * when this process runs no worker.
 */
export class RetentionHeartbeat {
  private startedAt: number | null = null
  private lastSucceededAt: Date | null = null
  private lastFailedAt: Date | null = null

  start(now = Date.now()) {
    this.startedAt = now
  }

  succeeded(now = new Date()) {
    this.lastSucceededAt = now
  }

  failed(now = new Date()) {
    this.lastFailedAt = now
  }

  report(now = Date.now()): RetentionReport {
    const since = Math.max(this.lastSucceededAt?.getTime() ?? 0, this.startedAt ?? 0)
    const status: RetentionStatus = this.startedAt === null ? 'off'
      : this.lastFailedAt && (!this.lastSucceededAt || this.lastFailedAt > this.lastSucceededAt) ? 'failing'
        : now - since > retentionStaleAfterMs ? 'stale' : 'ok'
    return { retention: status, retentionLastSucceededAt: this.lastSucceededAt?.toISOString() ?? null }
  }
}
