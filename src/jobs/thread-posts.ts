import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { accessState } from '../access.js'
import { readPublishing } from '../channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from '../context.js'
import { queueControlEvent } from '../control-events.js'
import type { Executor } from '../db/client.js'
import { channels, jobs, publishingControls, type JobPayload, type ThreadReceipt } from '../db/schema.js'
import { sendRetryDelayMs } from '../exactly-once.js'
import { errorFields, log } from '../log.js'
import { formatOf, oneByOneThreads, splitThread } from '../platforms/formats.js'
import type { ReplyOutcome } from '../platforms/types.js'
import { changeChannelStatus } from '../webhooks.js'
import { channelDriver } from './driver.js'

// The posts of a thread after its first, where the platform takes a thread
// only one post at a time (Threads' API; docs/api.md#post-formats). The job
// publishes the first post like any other; the rest are kept on its receipt
// (`thread`) and written here in order, each as a reply to the one before.
//
// At most once, as a first comment (./first-comment.ts): each post is claimed
// (`sending`) in a committed update before its request. One that got no
// answer, or whose engine died, ends the thread as `failed` with `uncertain`:
// what would follow it is not known, so nothing more is written. A refusal
// ends it too, once its tries are used. The posts already out stay, and the
// receipt says how many they are.

/** How often the worker looks for threads to go on with. */
export const threadIntervalMs = 10_000
/** A thread not finished within a day of the post's time is given up (`too_late`). */
export const threadWindowMs = 24 * 60 * 60_000
/** A claim older than this ended without an answer: its engine stopped or died mid-request. */
export const threadStaleMs = 10 * 60_000
/** Tries of one post of the thread. */
export const threadMaxTries = 3
const batchSize = 10

/** What a receipt holds about the rest of its thread when its job becomes published; undefined when there is none to write. */
export async function threadOnPublish(executor: Executor, job: { channelId: string, payload: JobPayload, publishAt: Date }, now: Date): Promise<ThreadReceipt | undefined> {
  if (formatOf(job.payload.settings) !== 'thread') return undefined
  const [channel] = await executor.select({ kind: channels.kind }).from(channels).where(eq(channels.id, job.channelId)).limit(1)
  if (!channel || !oneByOneThreads.has(channel.kind)) return undefined
  const thread = { total: splitThread(job.payload.content).length, externalIds: [], tries: 0, updatedAt: now.toISOString() }
  if (now.getTime() - job.publishAt.getTime() > threadWindowMs) return { ...thread, state: 'failed', code: 'too_late' }
  return { ...thread, state: 'pending' }
}

export type ThreadsResult = {
  /** Posts written. */
  posted: number
  /** Threads written to the end. */
  finished: number
  failed: number
  retried: number
}

const threadState = sql<string | null>`${jobs.receipt}->'thread'->>'state'`
const threadUpdatedAt = sql`(${jobs.receipt}->'thread'->>'updatedAt')::timestamptz`
/** A thread's day counts from its post's time, or from when a person asked to go on with it. */
const threadSince = sql`greatest(${jobs.publishAt}, (${jobs.receipt}->'thread'->>'retriedAt')::timestamptz)`
const threadNotBefore = sql`coalesce((${jobs.receipt}->'thread'->>'notBefore')::timestamptz, '-infinity'::timestamptz)`

/**
 * One pass: ends the threads whose claim outlived any request (`uncertain`)
 * or whose day is over (`too_late`), then goes on with the due ones, each
 * until it is finished, fails or has to wait. `stopping` is asked between two
 * posts: the next engine takes the thread from there.
 */
export async function postThreads(context: EngineContext, stopping: () => boolean = () => false): Promise<ThreadsResult> {
  const result: ThreadsResult = { posted: 0, finished: 0, failed: 0, retried: 0 }
  const now = clock(context)
  const published = eq(jobs.state, 'published')
  const staleBefore = new Date(now.getTime() - threadStaleMs).toISOString()
  const tooLate = new Date(now.getTime() - threadWindowMs).toISOString()
  const stale = await context.db.select({ id: jobs.id }).from(jobs)
    .where(and(published, sql`${threadState} = 'sending'`, sql`${threadUpdatedAt} < ${staleBefore}::timestamptz`)).limit(batchSize)
  for (const { id } of stale) {
    // It may have reached the platform: never sent again, and nothing after it.
    if (await settle(context, id, 'sending', thread => ({ ...thread, state: 'failed', code: 'uncertain' }))) result.failed++
  }
  const late = await context.db.select({ id: jobs.id }).from(jobs)
    .where(and(published, sql`${threadState} = 'pending'`, sql`${threadSince} <= ${tooLate}::timestamptz`)).orderBy(asc(jobs.publishAt)).limit(batchSize)
  for (const { id } of late) {
    if (await settle(context, id, 'pending', thread => ({ ...thread, state: 'failed', code: 'too_late' }))) result.failed++
  }
  // A paused tenant or channel holds its threads back, and must not take a place among those that can go on.
  const running = sql`coalesce(${publishingControls.paused}, false) = false
    and not (${jobs.channelId}::text = any(coalesce(${publishingControls.pausedChannelIds}, '{}'::text[])))`
  const due = await context.db.select({ id: jobs.id }).from(jobs)
    .leftJoin(publishingControls, eq(publishingControls.organizationId, jobs.organizationId))
    .where(and(published, isNull(jobs.deletedAt), sql`${threadState} = 'pending'`, sql`${threadNotBefore} <= ${now.toISOString()}::timestamptz`, sql`${threadSince} > ${tooLate}::timestamptz`, running))
    .orderBy(asc(jobs.publishAt)).limit(batchSize)
  for (const { id } of due) {
    try {
      while (!stopping()) {
        const step = await postNext(context, id)
        if (!step) break
        if (step.posted) result.posted++
        if (step.state === 'posted') result.finished++
        else if (step.state === 'failed') result.failed++
        else if (!step.posted) result.retried++
        if (step.state !== 'pending' || !step.posted) break
      }
    } catch (error) {
      log('error', 'thread pass failed for a job', { jobId: id, ...errorFields(error) })
    }
  }
  return result
}

/** Writes the thread's next post; null when there is nothing to do now. */
async function postNext(context: EngineContext, jobId: string): Promise<{ state: ThreadReceipt['state'], posted: boolean } | null> {
  const now = clock(context)
  // Read again for every post: a pause, a deletion or a lost login in the middle of a thread stops it.
  const [row] = await context.db.select({ job: jobs, channel: channels }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId)).where(eq(jobs.id, jobId)).limit(1)
  const receipt = row?.job.receipt
  if (!row || !receipt || receipt.thread?.state !== 'pending') return null
  const { job, channel } = row
  const controls = await readPublishing(context.db, job.organizationId)
  if (controls.paused || controls.pausedChannelIds.includes(channel.id)) return null

  const text = splitThread(job.payload.content)[receipt.thread.externalIds.length + 1]
  const refused = job.deletedAt ? 'post_deleted' : !text ? 'invalid_thread'
    : channel.status !== 'active' || accessState(channel, now) === 'expired' ? 'channel_inactive' : null
  if (refused) {
    const failed = await settle(context, jobId, 'pending', thread => ({ ...thread, state: 'failed', code: refused }))
    return failed && { state: failed.state, posted: false }
  }

  // The claim commits before the request: from here this post is never written twice.
  const claimed = await settle(context, jobId, 'pending', ({ total, externalIds, tries, updatedAt, retriedAt }) => ({ state: 'sending', total, externalIds, tries: tries + 1, updatedAt, ...(retriedAt ? { retriedAt } : {}) }))
  if (!claimed) return null
  let prepared
  try {
    prepared = { adapter: adapterFor(context, channel.platform), driver: await channelDriver(context, context.db, channel) }
  } catch (error) {
    // Nothing was sent: a token that could not be renewed now may renew later.
    log('warn', 'thread post not prepared', { jobId, ...errorFields(error) })
    return finish(context, jobId, { kind: 'failed', retryable: true, code: 'preparation_failed', detail: 'The channel could not be prepared' })
  }
  let outcome: ReplyOutcome
  try {
    outcome = prepared.adapter.threadPost
      ? await prepared.adapter.threadPost(prepared.driver.app, { channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token: prepared.driver.token,
        afterExternalId: claimed.externalIds.at(-1) ?? receipt.externalId, text: text!, ...(job.payload.settings.aiGenerated === true ? { aiGenerated: true } : {}) })
      : { kind: 'failed', retryable: false, code: 'not_supported', detail: `${channel.kind} takes no thread one post at a time` }
  } catch (error) {
    log('error', 'thread post threw', { jobId, ...errorFields(error) })
    outcome = { kind: 'uncertain', code: 'internal', detail: 'Unexpected error while writing a post of the thread' }
  }
  return finish(context, jobId, outcome)
}

async function finish(context: EngineContext, jobId: string, outcome: ReplyOutcome) {
  const now = clock(context)
  if (outcome.kind !== 'sent') log('warn', 'thread post not written', { jobId, outcome: outcome.kind, code: outcome.code, detail: outcome.detail.slice(0, 500) })
  const settled = await settle(context, jobId, 'sending', (thread, deleted) => {
    if (outcome.kind === 'sent') {
      const externalIds = [...thread.externalIds, outcome.externalId]
      if (externalIds.length + 1 >= thread.total) return { ...thread, state: 'posted', externalIds, tries: 0 }
      return deleted ? { ...thread, state: 'failed', code: 'post_deleted', externalIds } : { ...thread, state: 'pending', externalIds, tries: 0 }
    }
    if (outcome.kind === 'uncertain') return { ...thread, state: 'failed', code: 'uncertain' }
    // Refused before anything was made. The post before may be too new for the platform to find it: that is tried again too.
    const tooNew = outcome.code === 'comment_gone'
    if ((outcome.retryable || tooNew) && thread.tries < threadMaxTries && !deleted) {
      return { ...thread, state: 'pending', code: outcome.code, notBefore: new Date(now.getTime() + sendRetryDelayMs(thread.tries)).toISOString() }
    }
    return { ...thread, state: 'failed', code: tooNew ? 'post_gone' : outcome.code }
  }, outcome.kind === 'failed' && outcome.reauth ? async (transaction, job) => {
    // The platform refused the token: the channel needs a new login, as when a reply is refused (src/replies.ts).
    await changeChannelStatus(transaction, job.channelId, 'needs_reauth', 'thread_refused', now)
    await recordEvent(transaction, { organizationId: job.organizationId, kind: 'channel.needs_reauth', channelId: job.channelId, detail: { reason: 'thread_refused' } })
  } : undefined)
  return settled && { state: settled.state, posted: outcome.kind === 'sent' }
}

/** Why a thread stopped whose post was about to be deleted: `post_deleted` once it is, or it can go on when the platform refused. */
export const threadStoppedToDelete = 'stopped_to_delete'

/**
 * Stops a thread that still has posts to write, before its post is deleted.
 * Gives the posts written after the first (none for any other post); null
 * when one is being written right now.
 */
export async function stopThread(context: EngineContext, jobId: string) {
  await settle(context, jobId, 'pending', thread => ({ ...thread, state: 'failed', code: threadStoppedToDelete }))
  const [job] = await context.db.select({ receipt: jobs.receipt }).from(jobs).where(eq(jobs.id, jobId)).limit(1)
  const thread = job?.receipt?.thread
  return thread?.state === 'sending' ? null : thread?.externalIds ?? []
}

/**
 * Changes the rest of a published job's thread from `from`, under the job's
 * row lock; null when it is no longer in that state (another pass took it).
 * A thread that ended is recorded (`job.thread`) and Portal hears `jobs.changed`.
 */
async function settle(context: EngineContext, jobId: string, from: ThreadReceipt['state'], change: (thread: ThreadReceipt, deleted: boolean) => ThreadReceipt,
  also?: (transaction: Executor, job: typeof jobs.$inferSelect) => Promise<void>): Promise<ThreadReceipt | null> {
  return context.db.transaction(async transaction => {
    const now = clock(context)
    const [job] = await transaction.select().from(jobs).where(eq(jobs.id, jobId)).for('update').limit(1)
    const current = job?.receipt?.thread
    if (!job || job.state !== 'published' || !job.receipt || current?.state !== from) return null
    const next = { ...change(current, Boolean(job.deletedAt)), updatedAt: now.toISOString() }
    await transaction.update(jobs).set({ receipt: { ...job.receipt, thread: next }, updatedAt: now }).where(eq(jobs.id, jobId))
    await also?.(transaction, job)
    if (next.state === 'posted' || next.state === 'failed') {
      const detail = { state: next.state, posts: next.externalIds.length + 1, total: next.total, ...(next.code ? { code: next.code } : {}) }
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.thread', jobId, channelId: job.channelId, detail })
      await queueControlEvent(transaction, 'jobs.changed', job.organizationId, now)
      log(next.state === 'posted' ? 'info' : 'warn', 'thread settled', { jobId, ...detail })
    }
    return next
  })
}
