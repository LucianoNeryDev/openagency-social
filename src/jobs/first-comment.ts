import { and, asc, eq, inArray, or, sql } from 'drizzle-orm'
import { accessState } from '../access.js'
import { readPublishing } from '../channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from '../context.js'
import { queueControlEvent } from '../control-events.js'
import type { Executor } from '../db/client.js'
import { channels, jobs, media, publishingControls, type FirstCommentReceipt, type JobPayload } from '../db/schema.js'
import { sendRetryDelayMs } from '../exactly-once.js'
import { errorFields, log } from '../log.js'
import { formatOf } from '../platforms/formats.js'
import type { ReplyOutcome } from '../platforms/types.js'
import { changeChannelStatus } from '../webhooks.js'
import { channelDriver } from './driver.js'

// A post's first comment (`settings.firstComment`, docs/api.md#first-comment):
// written as the account right after the post is published, at most once.
// It lives on the job's receipt and never changes the job: a comment that
// fails leaves the post published and is not retried with it.
//
// At most once: the worker claims a pending comment (`sending`) in a
// committed update before its one request, so neither a second pass, a
// second engine nor a retry of the job can send it again. A request that got
// no answer, or a claim whose engine died, settles as `failed` with
// `uncertain` and is never sent again (so is any network failure of the
// request: a write to Meta). Only a refusal the platform answered before
// anything was created (a rate limit) is tried again, up to three tries
// within the day.
//
// A video (a reel, a Facebook video, a carousel holding one) is still being
// processed by Meta right after publishing and refuses comments until then:
// its comment waits two minutes, and for its first quarter hour a refusal
// that reads as "not ready" (Graph code 100, or a permission error naming no
// permission) is tried again within the same three tries.

/** How often the worker looks for first comments to post. */
export const firstCommentIntervalMs = 30_000
/** A first comment not posted within a day of the post's time is given up (`too_late`). */
export const firstCommentWindowMs = 24 * 60 * 60_000
/** A claim older than this ended without an answer: its engine stopped or died mid-request. */
export const firstCommentStaleMs = 10 * 60_000
export const firstCommentMaxTries = 3
/** A video's comment waits this long after publishing, while Meta processes the video. */
export const firstCommentVideoDelayMs = 2 * 60_000
/** For this long after publishing a video, a "not ready" refusal is tried again. */
export const firstCommentVideoProcessingMs = 15 * 60_000
const videoFormats = new Set(['video', 'reel'])
/** Formats that hold no video, whatever their media: a feed post, a Facebook post. */
const stillFormats = new Set(['feed', 'post'])
const batchSize = 10
/** Published jobs looked at: a week back, past the window, so late ones still settle as `too_late`. */
const lookBackMs = 7 * 24 * 60 * 60_000

export function firstCommentText(payload: Pick<JobPayload, 'settings'>) {
  const value = payload.settings.firstComment
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * What a receipt holds about the first comment when its job becomes
 * published (by the worker, reconcile or a person): `pending`, or `failed`
 * with `too_late` when the post's time is more than a day ago. Undefined
 * when the job asked for none.
 */
export async function firstCommentOnPublish(executor: Executor, job: { organizationId: string, payload: JobPayload, publishAt: Date }, now: Date): Promise<FirstCommentReceipt | undefined> {
  if (!firstCommentText(job.payload)) return undefined
  const updatedAt = now.toISOString()
  if (now.getTime() - job.publishAt.getTime() > firstCommentWindowMs) return { state: 'failed', code: 'too_late', tries: 0, updatedAt }
  if (!await holdsVideo(executor, job.organizationId, job.payload)) return { state: 'pending', tries: 0, updatedAt }
  return { state: 'pending', tries: 0, updatedAt, notBefore: new Date(now.getTime() + firstCommentVideoDelayMs).toISOString(),
    processingUntil: new Date(now.getTime() + firstCommentVideoProcessingMs).toISOString() }
}

/** Whether the post publishes a video: by its format, or (a carousel, an inferred format) by its media. */
async function holdsVideo(executor: Executor, organizationId: string, payload: JobPayload) {
  const format = formatOf(payload.settings)
  if (format && videoFormats.has(format)) return true
  if ((format && stillFormats.has(format)) || !payload.mediaIds.length) return false
  const files = await executor.select({ mimeType: media.mimeType }).from(media)
    .where(and(eq(media.organizationId, organizationId), inArray(media.id, payload.mediaIds)))
  return files.some(file => file.mimeType.startsWith('video/'))
}

export type FirstCommentsResult = {
  posted: number
  failed: number
  retried: number
}

const commentState = sql<string | null>`${jobs.receipt}->'firstComment'->>'state'`
const commentUpdatedAt = sql`(${jobs.receipt}->'firstComment'->>'updatedAt')::timestamptz`
/** A comment's day counts from its post's time, or from when a person asked to try it again. */
const commentSince = sql`greatest(${jobs.publishAt}, (${jobs.receipt}->'firstComment'->>'retriedAt')::timestamptz)`
const commentNotBefore = sql`coalesce((${jobs.receipt}->'firstComment'->>'notBefore')::timestamptz, '-infinity'::timestamptz)`

/**
 * One pass: settles claims that outlived any request as `uncertain`, then
 * posts the due first comments one after another. Comments are writes on
 * the account, not reads: they do not spend the read budget.
 */
export async function postFirstComments(context: EngineContext): Promise<FirstCommentsResult> {
  const result: FirstCommentsResult = { posted: 0, failed: 0, retried: 0 }
  const now = clock(context)
  const lookBack = new Date(now.getTime() - lookBackMs).toISOString()
  const recent = and(eq(jobs.state, 'published'), sql`${commentSince} > ${lookBack}::timestamptz`)
  const staleBefore = new Date(now.getTime() - firstCommentStaleMs).toISOString()
  const stale = await context.db.select({ id: jobs.id }).from(jobs)
    .where(and(recent, sql`${commentState} = 'sending'`, sql`${commentUpdatedAt} < ${staleBefore}::timestamptz`))
    .limit(batchSize)
  for (const row of stale) {
    // It may have reached the platform: never sent again.
    if (await settle(context, row.id, 'sending', comment => ({ ...comment, state: 'failed', code: 'uncertain' }))) result.failed++
  }
  // A first comment past the week's lookback is never picked by the queries above: a
  // pause or an outage held it back, so it is given up `too_late` (a dead claim
  // `uncertain`) instead of staying pending or sending forever.
  const old = and(eq(jobs.state, 'published'), sql`${commentSince} <= ${lookBack}::timestamptz`)
  const abandoned = await context.db.select({ id: jobs.id, state: commentState }).from(jobs)
    .where(and(old, or(sql`${commentState} = 'pending'`,
      and(sql`${commentState} = 'sending'`, sql`${commentUpdatedAt} < ${staleBefore}::timestamptz`))))
    .orderBy(asc(jobs.publishAt)).limit(batchSize)
  for (const row of abandoned) {
    const from = row.state === 'sending' ? 'sending' : 'pending'
    const code = from === 'sending' ? 'uncertain' : 'too_late'
    if (await settle(context, row.id, from, comment => ({ ...comment, state: 'failed', code }))) result.failed++
  }
  // A paused tenant or channel holds its comments back, so they must not take a
  // batch slot: only comments past the day's window are still looked at (to settle
  // them `too_late`). A tenant with no controls row is not paused.
  const dueCutoff = new Date(now.getTime() - firstCommentWindowMs).toISOString()
  const running = sql`coalesce(${publishingControls.paused}, false) = false
    and not (${channels.id}::text = any(coalesce(${publishingControls.pausedChannelIds}, '{}'::text[])))`
  const due = await context.db.select({ job: jobs, channel: channels }).from(jobs)
    .innerJoin(channels, eq(channels.id, jobs.channelId))
    .leftJoin(publishingControls, eq(publishingControls.organizationId, jobs.organizationId))
    .where(and(recent, sql`${commentState} = 'pending'`, sql`${commentNotBefore} <= ${now.toISOString()}::timestamptz`,
      or(sql`${commentSince} <= ${dueCutoff}::timestamptz`, running)))
    .orderBy(asc(jobs.publishAt)).limit(batchSize)
  for (const { job, channel } of due) {
    try {
      const settled = await postOne(context, job, channel)
      if (settled?.state === 'posted') result.posted++
      else if (settled?.state === 'failed') result.failed++
      else if (settled?.state === 'pending') result.retried++
    } catch (error) {
      log('error', 'first comment pass failed for a job', { jobId: job.id, ...errorFields(error) })
    }
  }
  return result
}

async function postOne(context: EngineContext, job: typeof jobs.$inferSelect, channel: typeof channels.$inferSelect) {
  const now = clock(context)
  const since = Math.max(job.publishAt.getTime(), Date.parse(job.receipt?.firstComment?.retriedAt ?? '') || 0)
  const late = now.getTime() - since > firstCommentWindowMs
  const text = firstCommentText(job.payload)
  if (!late) {
    // A pause holds the comment back, within its day: it is a write on the account like the post.
    const controls = await readPublishing(context.db, job.organizationId)
    if (controls.paused || controls.pausedChannelIds.includes(channel.id)) return null
  }
  const refused = late ? 'too_late' : !text || !job.receipt ? 'invalid_settings'
    : channel.status !== 'active' || accessState(channel, now) === 'expired' ? 'channel_inactive' : null
  if (refused) return settle(context, job.id, 'pending', comment => ({ ...comment, state: 'failed', code: refused }))

  // The claim commits before the request: from here the comment is never sent twice.
  const claimed = await settle(context, job.id, 'pending', comment => ({ state: 'sending', tries: comment.tries + 1, updatedAt: now.toISOString(),
    ...kept(comment) }))
  if (!claimed) return null
  let prepared
  try {
    prepared = { adapter: adapterFor(context, channel.platform), driver: await channelDriver(context, context.db, channel) }
  } catch (error) {
    // Nothing was sent: a token that could not be renewed now may renew later.
    log('warn', 'first comment not prepared', { jobId: job.id, ...errorFields(error) })
    return finish(context, job.id, claimed, { kind: 'failed', retryable: true, code: 'preparation_failed', detail: 'The channel could not be prepared' })
  }
  let outcome: ReplyOutcome
  try {
    outcome = prepared.adapter.firstComment
      ? await prepared.adapter.firstComment(prepared.driver.app, {
        channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token: prepared.driver.token,
        postExternalId: job.receipt!.externalId, text, ...(formatOf(job.payload.settings) ? { format: formatOf(job.payload.settings)! } : {}),
      })
      : { kind: 'failed', retryable: false, code: 'not_supported', detail: `${channel.kind} takes no first comment` }
  } catch (error) {
    log('error', 'first comment threw', { jobId: job.id, ...errorFields(error) })
    outcome = { kind: 'uncertain', code: 'internal', detail: 'Unexpected error while commenting' }
  }
  return finish(context, job.id, claimed, outcome)
}

/** What stays on a comment through its tries. */
const kept = (comment: FirstCommentReceipt) => ({ ...(comment.processingUntil ? { processingUntil: comment.processingUntil } : {}), ...(comment.retriedAt ? { retriedAt: comment.retriedAt } : {}) })

function finish(context: EngineContext, jobId: string, claimed: FirstCommentReceipt, outcome: ReplyOutcome) {
  const now = clock(context)
  const updatedAt = now.toISOString()
  // A video Meta is still processing refuses the comment as if it did not exist, or without saying which permission.
  const notReady = outcome.kind === 'failed' && !outcome.reauth && !outcome.permission && claimed.processingUntil !== undefined
    && now.getTime() < Date.parse(claimed.processingUntil) && (outcome.platformCode === 100 || outcome.code === 'reply_not_allowed')
  return settle(context, jobId, 'sending', () => {
    if (outcome.kind === 'sent') return { state: 'posted', externalId: outcome.externalId, tries: claimed.tries, updatedAt, ...kept(claimed) }
    if (outcome.kind === 'uncertain') return { state: 'failed', code: 'uncertain', tries: claimed.tries, updatedAt, ...kept(claimed) }
    if ((outcome.retryable || notReady) && claimed.tries < firstCommentMaxTries) {
      return { state: 'pending', code: outcome.code, tries: claimed.tries, updatedAt, ...kept(claimed),
        notBefore: new Date(now.getTime() + (notReady ? firstCommentVideoDelayMs : sendRetryDelayMs(claimed.tries))).toISOString() }
    }
    return { state: 'failed', code: outcome.code, tries: claimed.tries, updatedAt, ...kept(claimed) }
  }, outcome.kind === 'failed' && outcome.reauth ? async (transaction, job) => {
    // The platform refused the token: the channel needs a new login, as when a reply is refused (src/replies.ts).
    await changeChannelStatus(transaction, job.channelId, 'needs_reauth', 'first_comment_refused', now)
    await recordEvent(transaction, { organizationId: job.organizationId, kind: 'channel.needs_reauth', channelId: job.channelId, detail: { reason: 'first_comment_refused' } })
  } : undefined)
}

/**
 * Changes a published job's first comment from `from`, under the job's row
 * lock; null when it is no longer in that state (another pass took it). A
 * settled comment is recorded (`job.first_comment`) and Portal hears
 * `jobs.changed`.
 */
async function settle(context: EngineContext, jobId: string, from: FirstCommentReceipt['state'],
  change: (comment: FirstCommentReceipt) => FirstCommentReceipt,
  also?: (transaction: Executor, job: typeof jobs.$inferSelect) => Promise<void>): Promise<FirstCommentReceipt | null> {
  return context.db.transaction(async transaction => {
    const now = clock(context)
    const [job] = await transaction.select().from(jobs).where(eq(jobs.id, jobId)).for('update').limit(1)
    const current = job?.receipt?.firstComment
    if (!job || job.state !== 'published' || !job.receipt || current?.state !== from) return null
    const next = { ...change(current), updatedAt: now.toISOString() }
    await transaction.update(jobs).set({ receipt: { ...job.receipt, firstComment: next }, updatedAt: now }).where(eq(jobs.id, jobId))
    await also?.(transaction, job)
    if (next.state === 'posted' || next.state === 'failed') {
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.first_comment', jobId, channelId: job.channelId,
        detail: { state: next.state, ...(next.code ? { code: next.code } : {}) } })
      await queueControlEvent(transaction, 'jobs.changed', job.organizationId, now)
      log(next.state === 'posted' ? 'info' : 'warn', 'first comment settled', { jobId, state: next.state, ...(next.code ? { code: next.code } : {}) })
    }
    return next
  })
}
