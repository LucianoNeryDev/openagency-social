import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { jobs } from './db/schema.js'
import { conflict } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { jobView } from './jobs/service.js'
import { log } from './log.js'
import { driverFor, takeYoutubeModeration } from './moderation.js'
import { assertChangeable, jobWithChannel, postRefusal } from './published-posts.js'

export const editPostSchema = z.strictObject({ organizationId: z.string().min(1).max(200), byUserId: dashboardIdentifier,
  content: z.string().trim().max(100_000), title: z.string().trim().min(1).max(400).optional() })

/**
 * Replaces on the platform the text of a post this engine published
 * (docs/api.md#editing-a-post): a person's decision, carried out at once.
 * What was approved and sent stays in the job's payload; `edit` holds what
 * the post says now, which the answers to its comments go by. The same text
 * twice is the same as once, so a lost answer is tried again, and a paused
 * tenant can still correct what is out.
 */
export async function editPost(context: EngineContext, jobId: string, input: z.infer<typeof editPostSchema>) {
  const row = await jobWithChannel(context, jobId, input.organizationId)
  const { job, channel } = row
  if (job.deletedAt) throw conflict('post_gone', 'The post was deleted')
  const postExternalId = assertChangeable(context, row, 'editPost')
  const adapter = adapterFor(context, channel.platform)
  const text = { content: input.content, ...(input.title === undefined ? {} : { title: input.title }) }
  adapter.checkPostEdit?.(channel.kind, text)

  const driver = await driverFor(context, channel)
  if (channel.platform === 'youtube') await takeYoutubeModeration(context, channel, 'job.edit_requested', { jobId: job.id })
  const outcome = await adapter.editPost!(driver.app, { channel: channelTarget(channel), token: driver.token, postExternalId, ...text })
  if (outcome.kind === 'failed') {
    log('warn', 'post not edited', { jobId: job.id, channelId: channel.id, code: outcome.code })
    throw postRefusal(outcome)
  }

  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [edited] = await transaction.update(jobs).set({ edit: { ...text, at: now.toISOString() }, updatedAt: now }).where(and(eq(jobs.id, job.id), isNull(jobs.deletedAt))).returning()
    // Deleted by another request meanwhile.
    if (!edited) throw conflict('post_gone', 'The post was deleted')
    // IDs only: never the text.
    await recordEvent(transaction, { organizationId: input.organizationId, kind: 'job.edited', jobId: job.id, channelId: channel.id,
      detail: { postId: job.postId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'jobs.changed', input.organizationId, now)
    return { job: jobView(edited) }
  })
}
