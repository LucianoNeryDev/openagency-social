import { and, eq } from 'drizzle-orm'
import { changeablePosts, type PostChange } from './changeable-posts.js'
import { adapterFor, type EngineContext } from './context.js'
import { channels, jobs } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { failure, refusal } from './moderation.js'
import { formatOf } from './platforms/formats.js'
import type { HideCommentOutcome } from './platforms/types.js'
import { permissionName } from './reply-availability.js'

// What deleting a published post and editing it share. A post is named by its
// job, so nothing published elsewhere can be.

export async function jobWithChannel(context: EngineContext, jobId: string, organizationId: string) {
  const [row] = await context.db.select({ job: jobs, channel: channels }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .where(and(eq(jobs.organizationId, organizationId), eq(jobs.id, jobId))).limit(1)
  if (!row) throw notFound('Job')
  return row
}

/** Refuses a post this engine did not publish, a format the platform does not change, and a channel that cannot now. Returns the post's ID there. */
export function assertChangeable(context: EngineContext, { job, channel }: Awaited<ReturnType<typeof jobWithChannel>>, change: PostChange) {
  if (job.origin !== 'engine' || job.state !== 'published' || !job.receipt) throw conflict('not_published', 'Only a post published from here can be changed', { state: job.state })
  const adapter = adapterFor(context, channel.platform)
  const rules = adapter[change] && channel.providerAppId ? adapter.postChangeRules?.(channel.kind) : null
  if (!rules || !rules.formats.includes(formatOf(job.payload.settings) ?? rules.formats[0]!)) throw notSupported()
  if (!changeablePosts(context, channel, change)) throw refusal(channel.status === 'active' ? 'missing_permission' : 'channel_inactive', permissionName(rules.permission))
  return job.receipt.externalId
}

const notSupported = () => conflict('not_supported', 'This post cannot be changed from here')

export function postRefusal(outcome: Extract<HideCommentOutcome, { kind: 'failed' }>) {
  if (outcome.code === 'post_gone') return conflict('post_gone', 'The platform does not find the post; it may already be deleted')
  if (outcome.code === 'not_supported') return notSupported()
  return failure(outcome.permission ? { ...outcome, permission: permissionName(outcome.permission) } : outcome)
}
