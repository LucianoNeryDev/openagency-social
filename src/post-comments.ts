import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, recordEvent, type EngineContext } from './context.js'
import { conflict } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { log } from './log.js'
import { driverFor, recordRefusal, refusal } from './moderation.js'
import { formatOf } from './platforms/formats.js'
import { replyAudiences, type HideCommentOutcome } from './platforms/types.js'
import { jobWithChannel, postRefusal } from './published-posts.js'
import { replyAvailability } from './reply-availability.js'

const tenant = z.string().min(1).max(200)
export const readPostCommentsSchema = z.strictObject({ organizationId: tenant })
export const setPostCommentsSchema = z.strictObject({ organizationId: tenant, byUserId: dashboardIdentifier, open: z.boolean() })

// Whether people can comment on a published post (docs/api.md#comments-on-or-off):
// a person's decision, carried out at once. The platform holds the answer and
// it can be changed there too, so it is read each time and never stored.

async function commentedPost(context: EngineContext, jobId: string, organizationId: string) {
  const { job, channel } = await jobWithChannel(context, jobId, organizationId)
  if (job.deletedAt) throw conflict('post_gone', 'The post was deleted')
  if (job.origin !== 'engine' || job.state !== 'published' || !job.receipt) throw conflict('not_published', 'Only a post published from here can be changed', { state: job.state })
  const adapter = adapterFor(context, channel.platform)
  // Nobody comments on a story: it is answered with a message.
  if (!adapter.commentsOpen || !adapter.setCommentsOpen || adapter.switchesComments?.(channel.kind) === false || formatOf(job.payload.settings) === 'story') throw refusal('not_supported')
  const availability = replyAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)
  const driver = await driverFor(context, channel)
  return { job, channel, adapter, driver, target: { channel: channelTarget(channel), token: driver.token, postExternalId: job.receipt.externalId } }
}

async function refused(context: EngineContext, channel: Awaited<ReturnType<typeof commentedPost>>['channel'], outcome: Extract<HideCommentOutcome, { kind: 'failed' }>) {
  await recordRefusal(context, channel, outcome)
  log('warn', 'comments of a post not switched or read', { channelId: channel.id, code: outcome.code })
  return postRefusal(outcome)
}

export async function readPostComments(context: EngineContext, jobId: string, input: z.infer<typeof readPostCommentsSchema>) {
  const { channel, adapter, driver, target } = await commentedPost(context, jobId, input.organizationId)
  const outcome = await adapter.commentsOpen!(driver.app, target)
  if (outcome.kind === 'failed') throw await refused(context, channel, outcome)
  return { comments: { open: outcome.open } }
}

export async function setPostComments(context: EngineContext, jobId: string, input: z.infer<typeof setPostCommentsSchema>) {
  const { job, channel, adapter, driver, target } = await commentedPost(context, jobId, input.organizationId)
  const audience = replyAudiences.find(value => value === job.payload.settings.replyAudience)
  const outcome = await adapter.setCommentsOpen!(driver.app, { ...target, open: input.open, ...(audience ? { replyAudience: audience } : {}) })
  if (outcome.kind === 'failed') throw await refused(context, channel, outcome)
  await recordEvent(context.db, { organizationId: input.organizationId, kind: input.open ? 'job.comments_opened' : 'job.comments_closed', jobId: job.id, channelId: channel.id,
    detail: { postId: job.postId, byUserId: input.byUserId } })
  return { comments: { open: input.open } }
}
