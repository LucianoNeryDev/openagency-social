import type { Executor } from '../db/client.js'
import type { JobPayload, JobReceipt } from '../db/schema.js'
import { firstCommentOnPublish } from './first-comment.js'
import { threadOnPublish } from './thread-posts.js'

/** What is still to be written after a job's post is out, for its receipt: its first comment, or the rest of its thread. */
export async function followUpsOnPublish(executor: Executor, job: { organizationId: string, channelId: string, payload: JobPayload, publishAt: Date }, now: Date): Promise<Pick<JobReceipt, 'firstComment' | 'thread'>> {
  const firstComment = await firstCommentOnPublish(executor, job, now)
  const thread = await threadOnPublish(executor, job, now)
  return { ...(firstComment ? { firstComment } : {}), ...(thread ? { thread } : {}) }
}
