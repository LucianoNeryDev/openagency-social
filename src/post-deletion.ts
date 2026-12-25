import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { channels, jobs, postResponses } from './db/schema.js'
import { deletablePosts } from './deletable-posts.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { jobView } from './jobs/service.js'
import { log } from './log.js'
import { driverFor, failure, refusal, takeYoutubeModeration } from './moderation.js'
import { formatOf } from './platforms/formats.js'
import { permissionName } from './reply-availability.js'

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
  const [row] = await context.db.select({ job: jobs, channel: channels }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.id, jobId))).limit(1)
  if (!row) throw notFound('Job')
  const { job, channel } = row
  if (job.deletedAt) return { job: jobView(job) }
  if (job.origin !== 'engine' || job.state !== 'published' || !job.receipt) throw conflict('not_published', 'Only a post published from here can be deleted', { state: job.state })
  const adapter = adapterFor(context, channel.platform)
  const rules = adapter.deletePost && channel.providerAppId ? adapter.deletePostRules?.(channel.kind) : null
  if (!adapter.deletePost || !rules || !rules.formats.includes(formatOf(job.payload.settings) ?? rules.formats[0]!)) {
    throw conflict('not_supported', 'This post cannot be deleted from here')
  }
  if (!deletablePosts(context, channel)) throw refusal(channel.status === 'active' ? 'missing_permission' : 'channel_inactive', permissionName(rules.permission))

  const driver = await driverFor(context, channel)
  if (channel.platform === 'youtube') await takeYoutubeModeration(context, channel, 'job.delete_requested', { jobId: job.id })
  const outcome = await adapter.deletePost(driver.app, { channel: channelTarget(channel), token: driver.token, postExternalId: job.receipt.externalId })
  if (outcome.kind === 'failed') {
    log('warn', 'post not deleted', { jobId: job.id, channelId: channel.id, code: outcome.code })
    if (outcome.code === 'post_gone') throw conflict('post_gone', 'The platform does not find the post; it may already be deleted')
    if (outcome.code === 'not_supported') throw conflict('not_supported', 'This post cannot be deleted from here')
    throw failure(outcome.permission ? { ...outcome, permission: permissionName(outcome.permission) } : outcome)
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
