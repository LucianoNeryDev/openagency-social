import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { accessState } from '../access.js'
import { readPublishing } from '../channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from '../context.js'
import { queueControlEvent } from '../control-events.js'
import { channels, jobs, type FirstCommentReceipt, type JobPayload } from '../db/schema.js'
import { sendRetryDelayMs } from '../exactly-once.js'
import { errorFields, log } from '../log.js'
import { formatOf } from '../platforms/formats.js'
import type { ReplyOutcome } from '../platforms/types.js'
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
// `uncertain` and is never sent again. Only a refusal the platform answered
// before anything was created (a rate limit, an unreachable host) is tried
// again, up to three tries within the day.

/** How often the worker looks for first comments to post. */
export const firstCommentIntervalMs = 30_000
/** A first comment not posted within a day of the post's time is given up (`too_late`). */
export const firstCommentWindowMs = 24 * 60 * 60_000
/** A claim older than this ended without an answer: its engine stopped or died mid-request. */
export const firstCommentStaleMs = 10 * 60_000
export const firstCommentMaxTries = 3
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
export function firstCommentOnPublish(payload: Pick<JobPayload, 'settings'>, publishAt: Date, now: Date): FirstCommentReceipt | undefined {
  if (!firstCommentText(payload)) return undefined
  const updatedAt = now.toISOString()
  if (now.getTime() - publishAt.getTime() > firstCommentWindowMs) return { state: 'failed', code: 'too_late', tries: 0, updatedAt }
  return { state: 'pending', tries: 0, updatedAt }
}

export type FirstCommentsResult = {
  posted: number
  failed: number
  retried: number
}

const commentState = sql<string | null>`${jobs.receipt}->'firstComment'->>'state'`
const commentUpdatedAt = sql`(${jobs.receipt}->'firstComment'->>'updatedAt')::timestamptz`
const commentNotBefore = sql`coalesce((${jobs.receipt}->'firstComment'->>'notBefore')::timestamptz, '-infinity'::timestamptz)`

/**
 * One pass: settles claims that outlived any request as `uncertain`, then
 * posts the due first comments one after another. Comments are writes on
 * the account, not reads: they do not spend the read budget.
 */
export async function postFirstComments(context: EngineContext): Promise<FirstCommentsResult> {
  const result: FirstCommentsResult = { posted: 0, failed: 0, retried: 0 }
  const now = clock(context)
  const recent = and(eq(jobs.state, 'published'), gt(jobs.publishAt, new Date(now.getTime() - lookBackMs)))
  const stale = await context.db.select({ id: jobs.id }).from(jobs)
    .where(and(recent, sql`${commentState} = 'sending'`, sql`${commentUpdatedAt} < ${new Date(now.getTime() - firstCommentStaleMs).toISOString()}::timestamptz`))
    .limit(batchSize)
  for (const row of stale) {
    // It may have reached the platform: never sent again.
    if (await settle(context, row.id, 'sending', comment => ({ ...comment, state: 'failed', code: 'uncertain' }))) result.failed++
  }
  const due = await context.db.select({ job: jobs, channel: channels }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .where(and(recent, sql`${commentState} = 'pending'`, sql`${commentNotBefore} <= ${now.toISOString()}::timestamptz`))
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
  const late = now.getTime() - job.publishAt.getTime() > firstCommentWindowMs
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
  const claimed = await settle(context, job.id, 'pending', comment => ({ state: 'sending', tries: comment.tries + 1, updatedAt: now.toISOString() }))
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

function finish(context: EngineContext, jobId: string, claimed: FirstCommentReceipt, outcome: ReplyOutcome) {
  const now = clock(context)
  const updatedAt = now.toISOString()
  return settle(context, jobId, 'sending', () => {
    if (outcome.kind === 'sent') return { state: 'posted', externalId: outcome.externalId, tries: claimed.tries, updatedAt }
    if (outcome.kind === 'uncertain') return { state: 'failed', code: 'uncertain', tries: claimed.tries, updatedAt }
    if (outcome.retryable && claimed.tries < firstCommentMaxTries) {
      return { state: 'pending', code: outcome.code, tries: claimed.tries, updatedAt,
        notBefore: new Date(now.getTime() + sendRetryDelayMs(claimed.tries)).toISOString() }
    }
    return { state: 'failed', code: outcome.code, tries: claimed.tries, updatedAt }
  })
}

/**
 * Changes a published job's first comment from `from`, under the job's row
 * lock; null when it is no longer in that state (another pass took it). A
 * settled comment is recorded (`job.first_comment`) and Portal hears
 * `jobs.changed`.
 */
async function settle(context: EngineContext, jobId: string, from: FirstCommentReceipt['state'],
  change: (comment: FirstCommentReceipt) => FirstCommentReceipt): Promise<FirstCommentReceipt | null> {
  return context.db.transaction(async transaction => {
    const now = clock(context)
    const [job] = await transaction.select().from(jobs).where(eq(jobs.id, jobId)).for('update').limit(1)
    const current = job?.receipt?.firstComment
    if (!job || job.state !== 'published' || !job.receipt || current?.state !== from) return null
    const next = { ...change(current), updatedAt: now.toISOString() }
    await transaction.update(jobs).set({ receipt: { ...job.receipt, firstComment: next }, updatedAt: now }).where(eq(jobs.id, jobId))
    if (next.state === 'posted' || next.state === 'failed') {
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.first_comment', jobId, channelId: job.channelId,
        detail: { state: next.state, ...(next.code ? { code: next.code } : {}) } })
      await queueControlEvent(transaction, 'jobs.changed', job.organizationId, now)
      log(next.state === 'posted' ? 'info' : 'warn', 'first comment settled', { jobId, state: next.state, ...(next.code ? { code: next.code } : {}) })
    }
    return next
  })
}
