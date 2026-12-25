import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { jobs, postResponses } from './db/schema.js'
import { notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { jobView } from './jobs/service.js'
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
  const outcome = await adapterFor(context, channel.platform).deletePost!(driver.app, { channel: channelTarget(channel), token: driver.token, postExternalId })
  if (outcome.kind === 'failed') {
    log('warn', 'post not deleted', { jobId: job.id, channelId: channel.id, code: outcome.code })
    throw postRefusal(outcome)
  }

  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [current] = await transaction.select().from(jobs).where(eq(jobs.id, job.id)).for('update').limit(1)
    if (!current) throw notFound('Job')
    // Another request for the same post was first.
    if (current.deletedAt) return { job: jobView(current) }
    // A first comment still waiting has nowhere to go.
    const waiting = current.receipt?.firstComment?.state === 'pending' ? current.receipt.firstComment : null
    const receipt = waiting ? { ...current.receipt!, firstComment: { ...waiting, state: 'failed' as const, code: 'post_deleted', updatedAt: now.toISOString() } } : current.receipt
    const [deleted] = await transaction.update(jobs).set({ deletedAt: now, receipt, updatedAt: now }).where(and(eq(jobs.id, job.id), isNull(jobs.deletedAt))).returning()
    await transaction.delete(postResponses).where(eq(postResponses.jobId, job.id))
    await recordEvent(transaction, { organizationId: input.organizationId, kind: 'job.deleted', jobId: job.id, channelId: channel.id,
      detail: { postId: job.postId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'jobs.changed', input.organizationId, now)
    return { job: jobView(deleted!) }
  })
}
