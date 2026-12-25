import { and, desc, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import { channels, jobs } from './db/schema.js'
import { jobLane, payloadHash } from './jobs/service.js'
import { unknownAddress } from './post-addresses.js'
import type { PlatformPost } from './platforms/types.js'

// Posts made outside the engine, on the platform's own app or website
// (docs/api.md, "Posts made elsewhere"). Each becomes a job that is already
// published (`origin: 'platform'`), so its comments are read and answered as
// any post's. Nothing here publishes: such a job is never queued, takes no
// place in a publishing limit, and no AI answers on it.

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

/** Older posts are left alone: their comments have mostly come. */
export const outsidePostWindowMs = 30 * dayMs
/** A post this new may be one the engine is still recording. */
export const outsidePostSettleMs = 15 * minuteMs
/** A post the engine made may be dated a little before its job's time. */
const clockSlackMs = hourMs
/** How long after its time a post whose platform ID the engine never learned may still have come out. */
const unknownIdWindowMs = dayMs
export const maxOutsidePosts = 200

/** The job's post ID: one per platform post, so a post is taken once per channel. */
export const outsidePostId = (externalId: string) => `platform:${externalId}`

/** Whether the engine reads posts made elsewhere on this channel's platform. */
export function readsOutsidePosts(context: EngineContext, channel: Pick<typeof channels.$inferSelect, 'platform'>) {
  const adapter = context.adapters.get(channel.platform)
  return Boolean(context.outsidePosts && adapter?.accountActivity && adapter.responses)
}

/**
 * Whether a listed post can be taken at all: dated, public, neither too new nor
 * too old. A Facebook video is listed under its post's ID while the engine
 * keeps the video's, so one of its own could not be told apart.
 */
export function eligible(platform: string, post: PlatformPost, now: Date) {
  if (!post.publishedAt || (post.privacy && post.privacy !== 'public')) return false
  if (platform === 'meta' && /^\d+_\d+$/.test(post.externalId) && ['video', 'reel', 'other'].includes(post.type)) return false
  const age = now.getTime() - post.publishedAt.getTime()
  return age >= outsidePostSettleMs && age < outsidePostWindowMs
}

/**
 * Takes the posts of one read of the account that the engine did not make.
 * One of the engine's own whose fate or platform ID it does not know (a
 * publish under way or uncertain, or an ID the website never gave) keeps every
 * post it could be from being taken.
 */
export async function takeOutsidePosts(executor: Executor, channel: typeof channels.$inferSelect, posts: PlatformPost[], now: Date) {
  const candidates = posts.filter(post => eligible(channel.platform, post, now))
  if (!candidates.length) return 0
  // The same account may be connected twice (an Instagram account through its Page and through its own login).
  const sameAccount = executor.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.organizationId, channel.organizationId), eq(channels.kind, channel.kind), eq(channels.externalId, channel.externalId)))
  const externalId = sql<string | null>`${jobs.receipt}->>'externalId'`
  const known = await executor.select({ externalId, state: jobs.state, publishAt: jobs.publishAt }).from(jobs)
    .where(and(eq(jobs.organizationId, channel.organizationId), inArray(jobs.channelId, sameAccount),
      or(inArray(externalId, candidates.map(post => post.externalId)),
        inArray(jobs.state, ['running', 'uncertain']), and(eq(jobs.state, 'queued'), gt(jobs.attemptCount, 0)),
        and(eq(jobs.state, 'published'), unknownAddress, gt(jobs.publishAt, new Date(now.getTime() - outsidePostWindowMs - unknownIdWindowMs))))))
  const ids = new Set(known.map(job => job.externalId))
  const unknown = known.filter(job => job.state !== 'published' || job.externalId?.startsWith('runner:'))
  const couldBeOurs = (at: Date) => unknown.some(job => at.getTime() >= job.publishAt.getTime() - clockSlackMs
    && (job.state !== 'published' || at.getTime() < job.publishAt.getTime() + unknownIdWindowMs))
  const taken = candidates.filter(post => !ids.has(post.externalId) && !couldBeOurs(post.publishedAt!))
  if (!taken.length) return 0
  const rows = await executor.insert(jobs).values([...new Map(taken.map(post => [post.externalId, post])).values()].map(post => {
    const content = post.text ?? ''
    const publishAt = post.publishedAt!
    return { organizationId: channel.organizationId, postId: outsidePostId(post.externalId), revision: 1, channelId: channel.id, origin: 'platform' as const,
      lane: jobLane(channel, false), state: 'published' as const, publishAt, notBefore: publishAt,
      // Nobody approved it here.
      payload: { content, mediaIds: [], settings: {}, approvedByUserId: '', approvedAt: publishAt.toISOString() },
      payloadHash: payloadHash({ content, mediaIds: [], publishAt: publishAt.toISOString(), settings: {} }),
      receipt: { externalId: post.externalId, ...(post.url ? { url: post.url } : {}), settledBy: 'worker' as const }, createdAt: now, updatedAt: now }
  })).onConflictDoNothing().returning({ id: jobs.id })
  if (rows.length) await recordEvent(executor, { organizationId: channel.organizationId, kind: 'outside_posts.taken', channelId: channel.id, detail: { count: rows.length } })
  return rows.length
}

/**
 * The tenant's posts made elsewhere, newest first, as the comments name them
 * (`jobId`). `foundAt`: when the engine took the post; comments written before
 * that were there already.
 */
export async function listOutsidePosts(context: EngineContext, organizationId: string) {
  const rows = await context.db.select({ job: jobs, platform: channels.platform }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .where(and(eq(jobs.organizationId, organizationId), eq(jobs.origin, 'platform'), gt(jobs.publishAt, new Date(clock(context).getTime() - 90 * dayMs))))
    .orderBy(desc(jobs.publishAt), desc(jobs.id)).limit(maxOutsidePosts)
  return { posts: rows.map(({ job, platform }) => ({ jobId: job.id, postId: job.postId, channelId: job.channelId, platform,
    externalId: job.receipt!.externalId, url: job.receipt!.url ?? null, text: job.payload.content, publishedAt: job.publishAt.toISOString(), foundAt: job.createdAt.toISOString() })) }
}
