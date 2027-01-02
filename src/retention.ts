import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, not, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import { pacificDay } from './budget.js'
import { bulkLimits, raiseLimits, type Executor } from './db/client.js'
import { deleteExpiredDeliveries } from './webhooks.js'
import { learnedAnswersRetentionMs } from './answering/learning.js'
import { removeRunnerProfiles } from './erasure.js'
import { expireMentions } from './mentions.js'
import {
  attempts, brandDayRollups, channelActivity, channelMetricSamples, channelMetrics, channels, conversations, directMessages, inboundDrafts, jobs, learnedAnswers, media, outgoingMessageCancellations, outgoingMessages, postImports, postMetricDays, postMetrics, postMetricSamples, postResponses, replies,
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

/**
 * YouTube lets a video's statistics be kept past 30 days only while, every 30
 * days, the channel's authorization and the video are confirmed
 * (https://developers.google.com/youtube/terms/developer-policies, III.E.4):
 * totals nobody confirmed for this long are deleted.
 */
export const unconfirmedTotalsMs = 30 * dayMs

/** The kinds whose posts are kept with their totals once their job expires (src/post-history.ts). */
const keptKinds = ['youtube_channel', 'instagram_account'] as const

/**
 * Settled jobs whose publishAt is older than `jobsDays`, with their attempts;
 * post metrics and the rest go by cascade. Of a post still out on a YouTube
 * channel or an Instagram account that is connected, the post and its totals
 * stay: who approved it, its media, settings and attempts go.
 */
async function expireJobs(context: EngineContext, now: number, settings: RetentionSettings) {
  const before = new Date(now - settings.jobsDays * dayMs)
  let deleted = 0
  let kept = 0
  const keeps = (executor: Executor, ids: string[]) => executor.select({ id: jobs.id }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .innerJoin(postMetrics, eq(postMetrics.jobId, jobs.id))
    .where(and(inArray(jobs.id, ids), eq(jobs.state, 'published'), isNull(jobs.deletedAt), isNotNull(jobs.receipt), ne(channels.status, 'disabled'), inArray(channels.kind, [...keptKinds]),
      isNotNull(postMetrics.collectedAt), or(ne(channels.kind, 'youtube_channel'), gt(postMetrics.collectedAt, new Date(now - unconfirmedTotalsMs)))))
  for (let batch = 0; batch < maxBatches; batch++) {
    // Oldest first, on the partial index `jobs_settled_publish`.
    const ids = (await context.db.select({ id: jobs.id }).from(jobs)
      .where(and(inArray(jobs.state, [...settledJobStates]), not(jobs.totalsOnly), lt(jobs.publishAt, before), lt(jobs.updatedAt, before))).orderBy(jobs.publishAt).limit(purgeBatch)).map(row => row.id)
    if (!ids.length) break
    await context.db.transaction(async transaction => {
      await transaction.delete(attempts).where(inArray(attempts.jobId, ids))
      const keep = (await keeps(transaction, ids)).map(row => row.id)
      if (keep.length) {
        kept += (await transaction.update(jobs).set({ totalsOnly: true, edit: null, lastError: null, updatedAt: new Date(now),
          // The title of a video, or the caption, as `clipText` cuts it; the format says which posts are stories.
          payload: sql`jsonb_strip_nulls(jsonb_build_object('content', left(coalesce(${jobs.edit}->>'title', ${jobs.payload}->'settings'->>'title', ${jobs.edit}->>'content', ${jobs.payload}->>'content', ''), 500),
            'mediaIds', '[]'::jsonb, 'settings', jsonb_build_object('format', ${jobs.payload}->'settings'->'format'), 'approvedByUserId', '', 'approvedAt', ${jobs.payload}->'approvedAt'))`,
          receipt: sql`jsonb_strip_nulls(jsonb_build_object('externalId', ${jobs.receipt}->'externalId', 'url', ${jobs.receipt}->'url', 'settledBy', ${jobs.receipt}->'settledBy'))` })
          .where(inArray(jobs.id, keep)).returning({ id: jobs.id })).length
      }
      const rest = ids.filter(id => !keep.includes(id))
      if (rest.length) deleted += (await transaction.delete(jobs).where(inArray(jobs.id, rest)).returning({ id: jobs.id })).length
    })
    if (ids.length < purgeBatch) break
  }
  return { deleted, kept }
}

/**
 * Posts kept for their totals go once their post was deleted, and a YouTube
 * channel's once they went unconfirmed for 30 days. The channel's import goes
 * with those, so that a channel connected again is imported anew.
 */
async function expireTotals(executor: Executor, now: number) {
  const unconfirmed = new Date(now - unconfirmedTotalsMs)
  const youtube = executor.select({ id: channels.id }).from(channels).where(eq(channels.kind, 'youtube_channel'))
  const confirmed = executor.select({ one: sql`1` }).from(postMetrics).where(and(eq(postMetrics.jobId, jobs.id), isNotNull(postMetrics.collectedAt), sql`${postMetrics.collectedAt} >= ${unconfirmed}`))
  const stale = await executor.delete(jobs).where(and(jobs.totalsOnly, unanswered(executor), inArray(jobs.channelId, youtube), lt(jobs.createdAt, unconfirmed), notExists(confirmed)))
    .returning({ channelId: jobs.channelId })
  if (stale.length) await executor.delete(postImports).where(inArray(postImports.channelId, [...new Set(stale.map(row => row.channelId))]))
  const gone = await executor.delete(jobs).where(and(jobs.totalsOnly, unanswered(executor), isNotNull(jobs.deletedAt))).returning({ id: jobs.id })
  return stale.length + gone.length
}

/** No reply refers to the post (none outlives its 180 days). */
const unanswered = (executor: Executor) => notExists(executor.select({ one: sql`1` }).from(replies).where(eq(replies.jobId, jobs.id)))

/**
 * YouTube API Data goes when its authorization does (docs/youtube-api-compliance.md):
 * everything the API gave of a disconnected channel (numbers, history, rollups,
 * account reads, activity) by the next hourly pass (DP §III.E.4.g, well under
 * 7 days), and the same rows of a channel whose authorization nobody confirmed
 * for 30 days (DP §III.E.4.b-d): a grant refused at Google (`needs_reauth`)
 * whose readings have not succeeded since. Posts, their titles and receipts stay.
 */
async function expireYoutube(executor: Executor, now: number) {
  const confirmedSince = new Date(now - unconfirmedTotalsMs)
  const postRead = executor.select({ one: sql`1` }).from(postMetrics)
    .where(and(eq(postMetrics.channelId, channels.id), gt(postMetrics.collectedAt, confirmedSince)))
  const channelRead = executor.select({ one: sql`1` }).from(channelMetrics)
    .where(and(eq(channelMetrics.channelId, channels.id), gt(channelMetrics.collectedAt, confirmedSince)))
  const gone = await executor.select({ id: channels.id }).from(channels).where(and(eq(channels.platform, 'youtube'),
    or(eq(channels.status, 'disabled'), and(eq(channels.status, 'needs_reauth'), notExists(postRead), notExists(channelRead)))))
  if (!gone.length) return 0
  const ids = gone.map(row => row.id)
  // Posts this engine did not publish (outside posts taken from the platform) and that nobody
  // answered go too: their titles and numbers came from the API. Engine-published posts stay.
  await executor.delete(jobs).where(and(inArray(jobs.channelId, ids), eq(jobs.origin, 'platform'), unanswered(executor)))
  const purged = [
    await executor.delete(postMetrics).where(inArray(postMetrics.channelId, ids)).returning({ jobId: postMetrics.jobId }),
    await executor.delete(postMetricSamples).where(inArray(postMetricSamples.channelId, ids)).returning({ id: postMetricSamples.id }),
    await executor.delete(postMetricDays).where(inArray(postMetricDays.channelId, ids)).returning({ jobId: postMetricDays.jobId }),
    await executor.delete(brandDayRollups).where(inArray(brandDayRollups.channelId, ids)).returning({ channelId: brandDayRollups.channelId }),
    await executor.delete(channelMetrics).where(inArray(channelMetrics.channelId, ids)).returning({ channelId: channelMetrics.channelId }),
    await executor.delete(channelMetricSamples).where(inArray(channelMetricSamples.channelId, ids)).returning({ id: channelMetricSamples.id }),
    await executor.delete(channelActivity).where(inArray(channelActivity.channelId, ids)).returning({ channelId: channelActivity.channelId }),
  ]
  return purged.reduce((sum, rows) => sum + rows.length, 0)
}

/** The posts a channel has only for their totals, and its import, removed when it is disabled. */
export async function forgetChannelTotals(executor: Executor, channelId: string) {
  await executor.delete(postImports).where(eq(postImports.channelId, channelId))
  await executor.delete(jobs).where(and(eq(jobs.channelId, channelId), jobs.totalsOnly, unanswered(executor)))
}

/**
 * Removes a post that is gone from the platform and that the engine did not
 * publish, or keeps for its totals only, with everything read of it. False
 * while a reply under it has not settled.
 */
export async function removePost(context: EngineContext, jobId: string) {
  return context.db.transaction(async transaction => {
    await transaction.delete(replies).where(and(eq(replies.jobId, jobId), notInArray(replies.state, ['queued', 'sending']), eq(replies.reconciling, false)))
    const [removed] = await transaction.delete(jobs).where(and(eq(jobs.id, jobId), unanswered(transaction))).returning()
    if (!removed) return false
    await recordEvent(transaction, { organizationId: removed.organizationId, kind: 'outside_posts.removed', channelId: removed.channelId, detail: { count: 1 } })
    return true
  })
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
    learnedDisabled, sessionKeys, telegram, totals, youtubePurged } = await context.db.transaction(async transaction => {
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
    const totals = await expireTotals(transaction, now)
    const youtubePurged = await expireYoutube(transaction, now)
    return { postSamples, metricDays, rollups, channelSamples, expired, disabled, expiredReplies, disabledReplies, conversationsExpired, mentionsExpired, webhookDeliveries, drafts, learned, learnedDisabled,
      sessionKeys, telegram, totals, youtubePurged }
  })
  const settings = { ...defaultRetention, ...context.retention }
  const mediaExpired = await expireMedia(context, now, settings)
  const { deleted: jobsExpired, kept: jobsReduced } = await expireJobs(context, now, settings)
  const eventsExpired = await expireEvents(context, now, settings)
  // Browser profiles of erased tenants the runner has not confirmed removing yet.
  const profiles = await removeRunnerProfiles(context)
  return { postMetricSamples: postSamples.length, postMetricDays: metricDays.length, brandDayRollups: rollups.length, channelMetricSamples: channelSamples.length, responses: expired.length + disabled.length,
    replies: expiredReplies.length + disabledReplies.length, ...conversationsExpired, mentions: mentionsExpired, webhookDeliveries, drafts: drafts.length,
    learnedAnswers: learned.length + learnedDisabled.length, whatsappLinkKeys: sessionKeys.length, telegram, ...mediaExpired, jobs: jobsExpired, jobsReduced, postTotals: totals, youtubePurged,
    events: eventsExpired, runnerProfiles: profiles.removed }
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
