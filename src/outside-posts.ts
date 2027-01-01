import { and, desc, eq, gt, gte, inArray, lt, or, sql, type SQLWrapper } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import { channels, jobs, postMetrics, replies } from './db/schema.js'
import { jobLane, payloadHash } from './jobs/service.js'
import { splitThread } from './platforms/formats.js'
import { showsCaption, unknownAddress } from './post-addresses.js'
import type { PlatformPost } from './platforms/types.js'
import { decodeCursor, encodeCursor } from './responses.js'

// Posts made outside the engine, on the platform's own app or website
// (docs/api.md, "Posts made elsewhere"). Each becomes a job that is already
// published (`origin: 'platform'`), so its comments are read and answered as
// any post's. Nothing here publishes: such a job is never queued, takes no
// place in a publishing limit, and no AI answers on it.

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

/** Older posts are only imported with their totals (src/post-history.ts): their comments have mostly come. */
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
 * too old (with `older`, only the ones too old). A Page's video is listed under its post's ID while the engine keeps
 * the video's: without a link that names it, one of the engine's own could not
 * be told apart.
 */
export function eligible(platform: string, post: PlatformPost, now: Date, older = false) {
  if (!post.publishedAt || (post.privacy && post.privacy !== 'public')) return false
  if (platform === 'meta' && !post.videoId && /^\d+_\d+$/.test(post.externalId) && ['video', 'reel', 'other'].includes(post.type)) return false
  const age = now.getTime() - post.publishedAt.getTime()
  return older ? age >= outsidePostWindowMs : age >= outsidePostSettleMs && age < outsidePostWindowMs
}

/**
 * What the engine wrote on the account beside the posts whose IDs it keeps: the
 * posts of a thread (the receipt is its first), and the comment under its own
 * post. The X and Threads websites list both among the account's posts, and no
 * platform's API is taken at its word that it does not.
 */
async function alsoWritten(executor: Executor, sameAccount: SQLWrapper, since: Date) {
  const rows = await executor.select({ publishAt: jobs.publishAt, payload: jobs.payload }).from(jobs)
    .where(and(inArray(jobs.channelId, sameAccount), eq(jobs.origin, 'engine'), eq(jobs.state, 'published'),
      gt(jobs.publishAt, since),
      or(sql`${jobs.payload}->'settings'->>'format' = 'thread'`, sql`${jobs.payload}->'settings' ? 'firstComment'`)))
  return rows.map(({ publishAt, payload: { content, settings } }) => ({ publishAt, texts: [
    ...settings.format === 'thread' ? splitThread(content) : [], ...typeof settings.firstComment === 'string' ? [settings.firstComment] : []] }))
}

/** The videos and reels the engine published on the Page, for when a link names one by another ID than Meta's answer gave. */
async function ownVideos(executor: Executor, sameAccount: SQLWrapper, since: Date) {
  return executor.select({ publishAt: jobs.publishAt, content: sql<string>`${jobs.payload}->>'content'` }).from(jobs)
    .where(and(inArray(jobs.channelId, sameAccount), eq(jobs.origin, 'engine'), eq(jobs.state, 'published'),
      gt(jobs.publishAt, since), sql`${jobs.payload}->'settings'->>'format' in ('video', 'reel')`))
}

/**
 * Takes the posts of one read of the account that the engine did not make.
 * One of the engine's own whose fate or platform ID it does not know (a
 * publish under way or uncertain, or an ID the website never gave) keeps every
 * post it could be from being taken. With `older` it takes the posts past the
 * window instead, for their totals only.
 */
export async function takeOutsidePosts(executor: Executor, channel: typeof channels.$inferSelect, posts: PlatformPost[], now: Date, older = false) {
  const candidates = posts.filter(post => eligible(channel.platform, post, now, older))
  if (!candidates.length) return 0
  // None of the engine's own published before this can be one of them.
  const since = new Date(Math.min(...candidates.map(post => post.publishedAt!.getTime())) - unknownIdWindowMs)
  // The same account may be connected twice (an Instagram account through its Page and through its own login).
  const sameAccount = executor.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.organizationId, channel.organizationId), eq(channels.kind, channel.kind), eq(channels.externalId, channel.externalId)))
  const externalId = sql<string | null>`${jobs.receipt}->>'externalId'`
  const known = await executor.select({ externalId, state: jobs.state, publishAt: jobs.publishAt }).from(jobs)
    .where(and(eq(jobs.organizationId, channel.organizationId), inArray(jobs.channelId, sameAccount),
      or(inArray(externalId, candidates.flatMap(post => post.videoId ? [post.externalId, post.videoId] : [post.externalId])),
        inArray(jobs.state, ['running', 'uncertain']), and(eq(jobs.state, 'queued'), gt(jobs.attemptCount, 0)),
        and(eq(jobs.state, 'published'), unknownAddress, gt(jobs.publishAt, since)))))
  const ids = new Set(known.map(job => job.externalId))
  const unknown = known.filter(job => job.state !== 'published' || job.externalId?.startsWith('runner:'))
  const couldBeOurs = (at: Date) => unknown.some(job => at.getTime() >= job.publishAt.getTime() - clockSlackMs
    && (job.state !== 'published' || at.getTime() < job.publishAt.getTime() + unknownIdWindowMs))
  const answers = new Set((await executor.select({ id: replies.platformReplyId }).from(replies)
    .where(and(inArray(replies.channelId, sameAccount), inArray(replies.platformReplyId, candidates.map(post => post.externalId))))).map(row => row.id))
  const written = await alsoWritten(executor, sameAccount, since)
  const partOfOurs = (post: PlatformPost) => written.some(({ publishAt, texts }) => {
    const after = post.publishedAt!.getTime() - publishAt.getTime()
    return after >= -clockSlackMs && after < unknownIdWindowMs && texts.some(text => showsCaption(post.text, text))
  })
  const videos = candidates.some(post => post.videoId) ? await ownVideos(executor, sameAccount, since) : []
  /** In the day after a video of the engine's with the same caption, or with none to compare. */
  const ownVideo = (post: PlatformPost) => Boolean(post.videoId) && (ids.has(post.videoId!) || videos.some(({ publishAt, content }) => {
    const after = post.publishedAt!.getTime() - publishAt.getTime()
    return after >= -clockSlackMs && after < unknownIdWindowMs && (!content.trim() || !post.text?.trim() || showsCaption(post.text, content))
  }))
  const taken = candidates.filter(post => !ids.has(post.externalId) && !ownVideo(post) && !answers.has(post.externalId) && !couldBeOurs(post.publishedAt!) && !partOfOurs(post))
  if (!taken.length) return 0
  const rows = await executor.insert(jobs).values([...new Map(taken.map(post => [post.externalId, post])).values()].map(post => {
    const content = post.text ?? ''
    const publishAt = post.publishedAt!
    return { organizationId: channel.organizationId, postId: outsidePostId(post.externalId), revision: 1, channelId: channel.id, origin: 'platform' as const,
      lane: jobLane(channel, false), state: 'published' as const, totalsOnly: older, publishAt, notBefore: publishAt,
      // Nobody approved it here.
      payload: { content, mediaIds: [], settings: {}, approvedByUserId: '', approvedAt: publishAt.toISOString() },
      payloadHash: payloadHash({ content, mediaIds: [], publishAt: publishAt.toISOString(), settings: {} }),
      receipt: { externalId: post.externalId, ...(post.url ? { url: post.url } : {}), settledBy: 'worker' as const }, createdAt: now, updatedAt: now }
  })).onConflictDoNothing().returning({ id: jobs.id })
  // An import says once, at its end, what it brought.
  if (rows.length && !older) await recordEvent(executor, { organizationId: channel.organizationId, kind: 'outside_posts.taken', channelId: channel.id, detail: { count: rows.length } })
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

/**
 * The tenant's posts made elsewhere since a time, however old, a page at a
 * time and newest first, each with its latest totals (null until the first
 * read). `next` is the `before` of the page after, null on the last.
 */
export async function listOutsidePostsSince(context: EngineContext, organizationId: string, query: { since: string, before?: string | undefined, limit: number }) {
  const before = query.before ? decodeCursor(query.before) : null
  const rows = await context.db.select({ job: jobs, platform: channels.platform, totals: postMetrics }).from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .leftJoin(postMetrics, eq(postMetrics.jobId, jobs.id))
    .where(and(eq(jobs.organizationId, organizationId), eq(jobs.origin, 'platform'), gte(jobs.publishAt, new Date(query.since)),
      before ? or(lt(jobs.publishAt, before.firstSeenAt), and(eq(jobs.publishAt, before.firstSeenAt), lt(jobs.id, before.id))) : undefined))
    .orderBy(desc(jobs.publishAt), desc(jobs.id)).limit(query.limit + 1)
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return { posts: page.map(({ job, platform, totals }) => ({ jobId: job.id, postId: job.postId, channelId: job.channelId, platform,
    externalId: job.receipt!.externalId, url: job.receipt!.url ?? null, text: job.payload.content, publishedAt: job.publishAt.toISOString(), foundAt: job.createdAt.toISOString(),
    imported: job.totalsOnly, metrics: totals?.collectedAt ? { values: totals.values, unavailable: totals.unavailable, collectedAt: totals.collectedAt.toISOString() } : null })),
  next: rows.length > query.limit && last ? encodeCursor(last.job.publishAt, last.job.id) : null }
}
