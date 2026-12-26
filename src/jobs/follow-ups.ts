import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { accessState } from '../access.js'
import { lockControls, readPublishing } from '../channels.js'
import { clock, recordEvent, type EngineContext } from '../context.js'
import { queueControlEvent } from '../control-events.js'
import type { Executor } from '../db/client.js'
import { channels, jobs, type JobPayload, type JobReceipt } from '../db/schema.js'
import { conflict, notFound } from '../errors.js'
import { firstCommentOnPublish } from './first-comment.js'
import { jobView } from './service.js'
import { threadOnPublish, threadStoppedToDelete } from './thread-posts.js'

/** What is still to be written after a job's post is out, for its receipt: its first comment, or the rest of its thread. */
export async function followUpsOnPublish(executor: Executor, job: { organizationId: string, channelId: string, payload: JobPayload, publishAt: Date }, now: Date): Promise<Pick<JobReceipt, 'firstComment' | 'thread'>> {
  const firstComment = await firstCommentOnPublish(executor, job, now)
  const thread = await threadOnPublish(executor, job, now)
  return { ...(firstComment ? { firstComment } : {}), ...(thread ? { thread } : {}) }
}

/** Failures after which asking again is wrong (`uncertain`: it may be out) or pointless. */
const finalCodes = new Set(['uncertain', 'post_deleted', 'post_gone', 'comment_gone', 'not_supported', 'invalid_settings', 'invalid_thread'])

/** The follow-up of a published post a person may ask for again: one that failed for sure, on a post still there. */
export function retryableFollowUp(job: Pick<typeof jobs.$inferSelect, 'state' | 'deletedAt' | 'receipt'>): 'firstComment' | 'thread' | null {
  if (job.state !== 'published' || job.deletedAt || !job.receipt) return null
  const { firstComment, thread } = job.receipt
  // Without a code nobody knows why it failed.
  const again = (value: { state: string, code?: string } | undefined) => value?.state === 'failed' && value.code !== undefined && !finalCodes.has(value.code)
  return again(thread) ? 'thread' : again(firstComment) ? 'firstComment' : null
}

/** How long a deletion may take: until then a thread stopped for it does not go on. */
const deletionMs = 2 * 60_000

export const retryFollowUpSchema = z.strictObject({
  organizationId: z.string().min(1).max(200),
  approvedByUserId: z.string().min(1).max(200),
  approvedAt: z.iso.datetime({ offset: true }),
})

/**
 * Asks again, for a person, for the first comment that failed or the rest of
 * the thread that stopped (docs/api.md#trying-a-follow-up-again). The worker
 * then writes the approved text as it did the first time, with a new day and
 * new tries. One already waiting, on its way or out is left as it is, so a
 * lost answer is simply asked again.
 */
export async function retryFollowUp(context: EngineContext, jobId: string, input: z.infer<typeof retryFollowUpSchema>) {
  return context.db.transaction(async transaction => {
    const now = clock(context)
    // Controls first, as retryJob does.
    await lockControls(transaction, input.organizationId)
    const [job] = await transaction.select().from(jobs).where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.id, jobId))).for('update').limit(1)
    if (!job) throw notFound('Job')
    const current = job.receipt?.thread ?? job.receipt?.firstComment
    if (job.state === 'published' && !job.deletedAt && current && current.state !== 'failed') return { job: jobView(job) }
    const followUp = retryableFollowUp(job)
    if (!followUp) {
      throw current?.code === 'uncertain' ? conflict('follow_up_uncertain', 'It may already be on the platform: look there first')
        : conflict('nothing_to_retry', 'This post has nothing that can be tried again')
    }
    if (current?.code === threadStoppedToDelete && now.getTime() - Date.parse(current.updatedAt) < deletionMs) {
      throw conflict('thread_in_progress', 'Its post is being deleted right now; look again in two minutes')
    }
    const controls = await readPublishing(transaction, input.organizationId)
    if (controls.paused || controls.pausedChannelIds.includes(job.channelId)) throw conflict('paused', 'Publishing is paused')
    const [channel] = await transaction.select().from(channels).where(eq(channels.id, job.channelId)).limit(1)
    if (channel?.status !== 'active' || accessState(channel, now) === 'expired') throw conflict('channel_inactive', 'The channel needs to be reconnected')

    const { firstComment, thread } = job.receipt!
    const again = { state: 'pending' as const, tries: 0, retriedAt: now.toISOString(), updatedAt: now.toISOString() }
    const receipt: JobReceipt = { ...job.receipt!, ...(followUp === 'thread' ? { thread: { total: thread!.total, externalIds: thread!.externalIds, ...again } } : { firstComment: again }) }
    const [updated] = await transaction.update(jobs).set({ receipt, updatedAt: now }).where(eq(jobs.id, job.id)).returning()
    await recordEvent(transaction, { organizationId: input.organizationId, kind: 'job.follow_up_retried', jobId: job.id, channelId: job.channelId,
      detail: { followUp, code: (followUp === 'thread' ? thread : firstComment)!.code, approvedByUserId: input.approvedByUserId } })
    await queueControlEvent(transaction, 'jobs.changed', input.organizationId, now)
    return { job: jobView(updated!) }
  })
}
