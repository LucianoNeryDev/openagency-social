import { and, asc, eq, gte, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { channels, jobs, postMetricDays, postMetricSamples, postMetrics, postResponses } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { jobView } from './jobs/service.js'
import { stopThread, threadStoppedToDelete } from './jobs/thread-posts.js'
import { log } from './log.js'
import { driverFor, takeYoutubeModeration } from './moderation.js'
import { assertChangeable, jobWithChannel, postRefusal } from './published-posts.js'

export const deletePostSchema = z.strictObject({ organizationId: z.string().min(1).max(200), byUserId: dashboardIdentifier })

/**
 * Deletes on the platform a post this engine published, for good
 * (docs/api.md#deleting-a-post): a person's decision, carried out at once.
 * It is named by its job, so nothing published elsewhere can be. The job
 * stays `published`, with `deletedAt` and the numbers read so far; its
 * comments went with the post, so what was read of them goes too. Twice is
 * the same as once, so a lost answer is tried again, and a paused tenant can
 * still delete.
 */
export async function deletePost(context: EngineContext, jobId: string, input: z.infer<typeof deletePostSchema>) {
  const row = await jobWithChannel(context, jobId, input.organizationId)
  const { job, channel } = row
  if (job.deletedAt) return { job: jobView(job) }
  const postExternalId = assertChangeable(context, row, 'deletePost')

  const driver = await driverFor(context, channel)
  if (channel.platform === 'youtube') await takeYoutubeModeration(context, channel, 'job.delete_requested', { jobId: job.id })
  // A thread still being written stops first, so that no post of it follows the deletion.
  const threadExternalIds = await stopThread(context, job.id)
  if (!threadExternalIds) throw conflict('thread_in_progress', 'A post of the thread is being written right now; try again in a minute')
  const outcome = await adapterFor(context, channel.platform).deletePost!(driver.app, { channel: channelTarget(channel), token: driver.token, postExternalId,
    ...(threadExternalIds.length ? { threadExternalIds } : {}) })
  if (outcome.kind === 'failed') {
    log('warn', 'post not deleted', { jobId: job.id, channelId: channel.id, code: outcome.code })
    throw postRefusal(outcome)
  }

  const deleted = await settleDeleted(context, job.id, { byUserId: input.byUserId })
  if (!deleted) throw notFound('Job')
  return { job: jobView(deleted) }
}

/**
 * A published post the platform no longer has, though nobody asked for it
 * here: its owner deleted it on the platform, or the platform took it down
 * (`collectDueMetrics`). Recorded as a deletion, so nothing reads or offers
 * to change it any more.
 */
export async function recordPostGone(context: EngineContext, jobId: string) {
  return settleDeleted(context, jobId, { automatic: true })
}

/** Records once that a job's post is deleted: its waiting first comment and the rest of its thread have nowhere to go, and what was read of its comments goes. */
async function settleDeleted(context: EngineContext, jobId: string, by: { byUserId: string } | { automatic: true }) {
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [current] = await transaction.select().from(jobs).where(eq(jobs.id, jobId)).for('update').limit(1)
    // Another request for the same post was first.
    if (!current || current.deletedAt) return current ?? null
    // Only what this engine published, as `jobs_deleted` has it.
    if (current.state !== 'published' || current.origin !== 'engine') return null
    const waiting = current.receipt?.firstComment?.state === 'pending' ? current.receipt.firstComment : null
    const rest = current.receipt?.thread
    const thread = rest?.state === 'pending' || rest?.code === threadStoppedToDelete ? rest : null
    const stopped = { state: 'failed' as const, code: 'post_deleted', updatedAt: now.toISOString() }
    const receipt = current.receipt && { ...current.receipt, ...(waiting ? { firstComment: { ...waiting, ...stopped } } : {}), ...(thread ? { thread: { ...thread, ...stopped } } : {}) }
    const [deleted] = await transaction.update(jobs).set({ deletedAt: now, receipt, updatedAt: now }).where(and(eq(jobs.id, jobId), isNull(jobs.deletedAt))).returning()
    await transaction.delete(postResponses).where(eq(postResponses.jobId, jobId))
    // A deleted YouTube video's numbers came from the API and go with it (docs/youtube-api-compliance.md);
    // other platforms keep what was read, as before.
    const [channel] = await transaction.select({ platform: channels.platform }).from(channels).where(eq(channels.id, current.channelId)).limit(1)
    if (channel?.platform === 'youtube') {
      await transaction.delete(postMetrics).where(eq(postMetrics.jobId, jobId))
      await transaction.delete(postMetricSamples).where(eq(postMetricSamples.jobId, jobId))
      await transaction.delete(postMetricDays).where(eq(postMetricDays.jobId, jobId))
    }
    await recordEvent(transaction, { organizationId: current.organizationId, kind: 'job.deleted', jobId, channelId: current.channelId, detail: { postId: current.postId, ...by } })
    await queueControlEvent(transaction, 'jobs.changed', current.organizationId, now)
    return deleted!
  })
}

/** How many deletions one read lists. */
const deletedPostsLimit = 500

/** The tenant's posts deleted since a time, by a person here or on the platform, oldest first (docs/api.md#deleting-a-post). */
export async function listDeletedPosts(context: EngineContext, organizationId: string, since: Date) {
  const rows = await context.db.select({ jobId: jobs.id, postId: jobs.postId, channelId: jobs.channelId, deletedAt: jobs.deletedAt }).from(jobs)
    .where(and(eq(jobs.organizationId, organizationId), gte(jobs.deletedAt, since))).orderBy(asc(jobs.deletedAt), asc(jobs.id)).limit(deletedPostsLimit)
  return { posts: rows.map(row => ({ ...row, deletedAt: row.deletedAt!.toISOString() })) }
}
