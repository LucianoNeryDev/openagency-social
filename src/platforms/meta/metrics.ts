import { z } from 'zod'
import type { ChannelMetricName, ChannelMetricValues, MetricName, MetricValues } from '../../db/schema.js'
import { PostGone, type AccountMetricsResult, type AudiencePart, type MetricsResult, type PlatformAudience, type PostTotals } from '../types.js'
import { GraphError, type GraphCall, type GraphClient } from './graph.js'

const count = z.number().int().nonnegative()
const insightsSchema = z.object({
  data: z.array(z.object({
    name: z.string(),
    values: z.array(z.object({ value: z.unknown(), end_time: z.string().optional() })).max(100).optional(),
    total_value: z.object({ value: z.unknown() }).optional(),
  })).max(50),
})
const facebookPostSchema = z.object({
  reactions: z.object({ summary: z.object({ total_count: count }) }).optional(),
  comments: z.object({ summary: z.object({ total_count: count }) }).optional(),
  // Absent until the post is shared once.
  shares: z.object({ count }).optional(),
})
const instagramMediaSchema = z.object({ like_count: count.optional(), comments_count: count.optional(), media_type: z.string().optional().catch(undefined) })
const facebookPageSchema = z.object({ followers_count: count.optional(), fan_count: count.optional() })
const instagramUserSchema = z.object({ followers_count: count.optional(), follows_count: count.optional(), media_count: count.optional() })

type InsightEntry = z.infer<typeof insightsSchema>['data'][number]
interface InsightsOptions {
  query?: Record<string, string>
  /** The insights edge: `insights`, or `video_insights` for a Page's video. */
  edge?: string
  /** Which value of a metric to keep; by default its total, or its first value. */
  pick?: (entry: InsightEntry) => unknown
}
const dayMs = 86_400_000

/** Permission refused (10, 200-299) or a metric this post does not support (100). */
function refused(error: unknown) {
  if (!(error instanceof GraphError) || error.failure.kind !== 'http') return false
  const code = error.failure.code ?? 0
  return code === 10 || code === 100 || (code >= 200 && code <= 299)
}

function readInsights<N extends string>(payload: unknown, names: Record<string, N>, pick?: InsightsOptions['pick']) {
  const values: Partial<Record<N, number>> = {}
  for (const entry of insightsSchema.parse(payload).data) {
    const name = names[entry.name]
    const value = count.safeParse(pick ? pick(entry) : entry.total_value?.value ?? entry.values?.[0]?.value)
    if (name && value.success) values[name] = value.data
  }
  return values
}

/**
 * Asks for every metric at once; when Meta refuses the set, asks for each
 * one alone, so a single unsupported metric does not hide the others.
 */
async function insights<N extends string>(graph: GraphClient, call: GraphCall, id: string, names: Record<string, N>, options: InsightsOptions = {}) {
  const request = (metrics: string[]) => graph.request('GET', `/${id}/${options.edge ?? 'insights'}`, { ...call, query: { ...options.query, metric: metrics.join(',') } })
  // Without the insights permission, Pages answer 200 with no data rather than an error.
  const missing = (values: Partial<Record<N, number>>) => Object.values(names).filter(name => values[name] === undefined)
  try {
    const values = readInsights(await request(Object.keys(names)), names, options.pick)
    return { values, unavailable: missing(values) }
  } catch (error) {
    if (!refused(error)) throw error
  }
  const values: Partial<Record<N, number>> = {}
  const unavailable: N[] = []
  for (const [metric, name] of Object.entries(names)) {
    try {
      Object.assign(values, readInsights(await request([metric]), names, options.pick))
    } catch (error) {
      if (!refused(error)) throw error
    }
    if (values[name] === undefined) unavailable.push(name)
  }
  return { values, unavailable }
}

const recentPostsSchema = z.object({ data: z.array(z.object({ id: z.string() })) })

/**
 * Graph answers the same (code 100, subcode 33) for a post that is gone and
 * for one the token may not see. So `read` finding none says the post is
 * gone only when the account's own recent posts (`edge`) can be read and it
 * is not among them.
 */
export async function orGone<T>(graph: GraphClient, call: GraphCall, edge: string, postId: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (!(error instanceof GraphError) || error.failure.kind !== 'http' || error.failure.code !== 100 || error.failure.subcode !== 33) throw error
    const recent = await graph.request('GET', edge, { ...call, query: { fields: 'id', limit: '100' } }).then(payload => recentPostsSchema.parse(payload).data, () => null)
    if (!recent || recent.some(post => post.id === postId)) throw error
    throw new PostGone('Post not found on the account')
  }
}

const facebookCounts = {
  likes: 'reactions.summary(total_count).limit(0)', comments: 'comments.summary(total_count).limit(0)', shares: 'shares',
} as const
type FacebookCount = keyof typeof facebookCounts

/** Permission refused: not a post that is gone (100), nor any other failure. */
const denied = (error: unknown) => refused(error) && error instanceof GraphError && error.failure.kind === 'http' && error.failure.code !== 100

/**
 * What people did with a post or a video of a Page. Graph refuses the whole
 * request when the token may not see one field, so each is then asked for
 * alone: those it may see are read and the others are unavailable. Refused
 * them all, the read goes on to the views and reach, which another
 * permission gives; `refusal` says why, for a read that finds nothing at all.
 */
async function facebookCountsOf(graph: GraphClient, call: GraphCall, id: string, names: FacebookCount[]) {
  const read = async (wanted: FacebookCount[]) => {
    const post = facebookPostSchema.parse(await graph.request('GET', `/${id}`, { ...call, query: { fields: wanted.map(name => facebookCounts[name]).join(',') } }))
    const counts = { likes: post.reactions?.summary.total_count ?? 0, comments: post.comments?.summary.total_count ?? 0, shares: post.shares?.count ?? 0 }
    return Object.fromEntries(wanted.map(name => [name, counts[name]])) as MetricValues
  }
  try {
    return { values: await read(names), unavailable: [] as FacebookCount[], refusal: null }
  } catch (error) {
    if (!denied(error)) throw error
    const values: MetricValues = {}
    const unavailable: FacebookCount[] = []
    for (const name of names) {
      try { Object.assign(values, await read([name])) } catch (cause) {
        if (!denied(cause)) throw cause
        unavailable.push(name)
      }
    }
    return { values, unavailable, refusal: unavailable.length === names.length ? error : null }
  }
}

/** Reactions, comments and shares need `pages_read_engagement`; views and reach need `read_insights`. */
export async function facebookPostMetrics(graph: GraphClient, call: GraphCall, postId: string): Promise<MetricsResult> {
  const counted = await facebookCountsOf(graph, call, postId, ['likes', 'comments', 'shares'])
  const viewed = await insights(graph, call, postId, { post_media_view: 'views', post_total_media_view_unique: 'reach' })
  if (counted.refusal && !Object.keys(viewed.values).length) throw counted.refusal
  return { values: { ...counted.values, ...viewed.values }, unavailable: [...counted.unavailable, ...viewed.unavailable] }
}

/**
 * Like and comment counts come with basic access; views, reach, shares and
 * saves need the insights permission (`instagram_manage_insights`, or
 * `instagram_business_manage_insights` with Instagram's own login).
 * `total_interactions` keeps the count for every media type. A feed post
 * (one image or a carousel) also reports the profile visits and the follows
 * it brought, which Meta gives for posts and stories, not for reels
 * (https://developers.facebook.com/docs/instagram-platform/reference/instagram-media/insights,
 * read 2026-12-24); a story is not asked for them. A reel also reports its watch time and average watch time; Meta's reference names no
 * unit for them, so the values are assumed to be milliseconds (unverified:
 * no live Graph call has confirmed the unit yet). A post without a `format`
 * is told apart by its `media_type`: every single video the engine publishes
 * is a reel. (`media_product_type` says it outright, but Meta documents it
 * for the Page-linked login only.) One whose type is not known is asked for
 * neither set, since a refused name costs a request for each of the others.
 */
export async function instagramMediaMetrics(graph: GraphClient, call: GraphCall, mediaId: string, format?: string): Promise<MetricsResult> {
  const media = instagramMediaSchema.parse(await graph.request('GET', `/${mediaId}`, { ...call, query: { fields: 'like_count,comments_count,media_type' } }))
  const kind = format ?? (media.media_type === 'VIDEO' ? 'reel' : ['IMAGE', 'CAROUSEL_ALBUM'].includes(media.media_type ?? '') ? 'feed' : undefined)
  const names: Record<string, MetricName> = {
    views: 'views', reach: 'reach', likes: 'likes', comments: 'comments', shares: 'shares', saved: 'saves',
    ...(kind === 'reel' ? { ig_reels_avg_watch_time: 'igReelsAvgWatchTimeMs', ig_reels_video_view_total_time: 'igReelsVideoViewTotalTimeMs' } : {}),
    total_interactions: 'totalInteractions',
    ...(kind === 'feed' || kind === 'carousel' ? { profile_visits: 'profileVisits', follows: 'follows' } : {}),
  }
  const measured = await insights(graph, call, mediaId, names)
  const values: MetricValues = { ...measured.values }
  // Owners can hide like counts; Meta then omits the field.
  if (media.like_count !== undefined) values.likes = media.like_count
  if (media.comments_count !== undefined) values.comments = media.comments_count
  // A metric the insights edge omits is not unavailable when the media node gave it.
  const unavailable = [...measured.unavailable.filter(name => values[name] === undefined), ...(media.like_count === undefined && values.likes === undefined ? ['likes' as const] : [])]
  return { values, unavailable }
}

/**
 * The totals of an older post or reel, in two requests. A refused set of
 * insights is not asked for one by one, as `instagramMediaMetrics` does: a
 * whole account is read this way, and a post from before the account was
 * professional has no insights at all. Its likes and comments stay.
 */
export async function instagramMediaTotals(graph: GraphClient, call: GraphCall, userId: string, mediaId: string): Promise<PostTotals[]> {
  const names = { views: 'views', reach: 'reach', likes: 'likes', comments: 'comments', shares: 'shares', saved: 'saves', total_interactions: 'totalInteractions' } as const
  try {
    const media = await orGone(graph, call, `/${userId}/media`, mediaId, async () =>
      instagramMediaSchema.parse(await graph.request('GET', `/${mediaId}`, { ...call, query: { fields: 'like_count,comments_count' } })))
    const values: MetricValues = {}
    try {
      Object.assign(values, readInsights(await graph.request('GET', `/${mediaId}/insights`, { ...call, query: { metric: Object.keys(names).join(',') } }), names))
    } catch (error) {
      if (!refused(error)) throw error
    }
    if (media.like_count !== undefined) values.likes = media.like_count
    if (media.comments_count !== undefined) values.comments = media.comments_count
    return [{ externalId: mediaId, values, unavailable: Object.values(names).filter(name => values[name] === undefined) }]
  } catch (error) {
    if (error instanceof PostGone) return []
    throw error
  }
}

/** Instagram keeps a story's numbers for 24 hours after it is posted ("Story media metrics are only available for 24 hours", ig-media/insights). */
export const storyMetricsMs = 24 * 60 * 60_000
const allMetrics = (names: MetricName[]) => ({ values: {}, unavailable: names, final: true })

/**
 * A story's views, reach, shares and total interactions, while Instagram
 * keeps them (24 hours,
 * https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/insights,
 * read 2026-12-14). A story has no likes, comments, saves or watch time.
 * After the day, or once Graph says the story is gone (code 100, subcode
 * 33), the read is final: the numbers read so far stay. A bare code 100
 * within the day is a failed read, counted like any other; without the
 * insights permission the numbers are unavailable.
 */
export async function instagramStoryMetrics(graph: GraphClient, call: GraphCall, mediaId: string, publishedAt: Date | undefined, now = new Date()): Promise<MetricsResult> {
  const unread: MetricName[] = ['views', 'reach', 'shares', 'likes', 'comments', 'saves', 'totalInteractions']
  const pastDay = () => publishedAt !== undefined && now.getTime() - publishedAt.getTime() >= storyMetricsMs
  if (pastDay()) return allMetrics(unread)
  const names = { views: 'views', reach: 'reach', shares: 'shares', total_interactions: 'totalInteractions' } as const
  try {
    // One request, not the per-metric fallback: a story takes all three, and a refusal here is about the story.
    const values = readInsights(await graph.request('GET', `/${mediaId}/insights`, { ...call, query: { metric: Object.keys(names).join(',') } }), names)
    const missing = Object.values(names).filter(name => values[name] === undefined)
    return { values, unavailable: [...missing, 'likes', 'comments', 'saves'] }
  } catch (error) {
    if (error instanceof GraphError && error.failure.kind === 'http') {
      const code = error.failure.code ?? 0
      // Gone from the API (deleted, or past its day): nothing more to read. A bare code 100 within the day is a failed read.
      if (code === 100 && (error.failure.subcode === 33 || pastDay())) return allMetrics(unread)
      // Without the insights permission the numbers are unavailable, as for any post.
      if (code === 10 || (code >= 200 && code <= 299)) return { values: {}, unavailable: unread }
    }
    throw error
  }
}

/**
 * A Page video's or reel's reactions and comments (the Video node's edges;
 * it has no `shares` field), and its views and reach from `video_insights`
 * (`total_video_views` and `total_video_impressions_unique`; a reel's
 * `blue_reels_play_count` and `post_impressions_unique`), which need
 * `read_insights` and are unavailable without it.
 */
export async function facebookVideoMetrics(graph: GraphClient, call: GraphCall, videoId: string, reel: boolean): Promise<MetricsResult> {
  const counted = await facebookCountsOf(graph, call, videoId, ['likes', 'comments'])
  const viewed = await insights(graph, call, videoId, reel ? { blue_reels_play_count: 'views', post_impressions_unique: 'reach' }
    : { total_video_views: 'views', total_video_impressions_unique: 'reach' }, { edge: 'video_insights' })
  if (counted.refusal && !Object.keys(viewed.values).length) throw counted.refusal
  return { values: { ...counted.values, ...viewed.values }, unavailable: [...counted.unavailable, ...viewed.unavailable, 'shares'] }
}

/** A Page story's numbers are not read: the engine asks for none, and the read is final at once. */
export function facebookStoryMetrics(): MetricsResult {
  return allMetrics(['views', 'reach', 'likes', 'comments', 'shares', 'saves'])
}

/** The value of the latest day that ended by `now`. Page insights answer `period=day` with the last few days. */
function lastFullDay(now: Date) {
  return (entry: InsightEntry) => entry.values
    ?.filter(value => value.end_time !== undefined && Date.parse(value.end_time) <= now.getTime())
    .sort((a, b) => Date.parse(b.end_time!) - Date.parse(a.end_time!))[0]?.value
}

/**
 * Followers come with `pages_read_engagement` (`fan_count`, Page likes, when
 * Meta omits `followers_count`). Views, reach and Page views of the last full
 * day need `read_insights`; Meta retires Page metrics often, so a refused or
 * empty metric is reported unavailable rather than failing the read.
 */
export async function facebookPageMetrics(graph: GraphClient, call: GraphCall, pageId: string, now: Date): Promise<AccountMetricsResult> {
  const page = facebookPageSchema.parse(await graph.request('GET', `/${pageId}`, { ...call, query: { fields: 'followers_count,fan_count' } }))
  const day = await insights(graph, call, pageId, { page_media_view: 'views', page_total_media_view_unique: 'reach', page_views_total: 'profileViews' },
    { query: { period: 'day' }, pick: lastFullDay(now) })
  const values: ChannelMetricValues = { ...day.values }
  const followers = page.followers_count ?? page.fan_count
  if (followers !== undefined) values.followers = followers
  return { values, unavailable: [...(followers === undefined ? ['followers' as const] : []), ...day.unavailable] }
}

/**
 * Follower, following and media counts come with basic access. Reach, views
 * and profile views of the last full UTC day need the insights permission
 * (`instagram_manage_insights`, or `instagram_business_manage_insights` with
 * Instagram's own login).
 */
export async function instagramAccountMetrics(graph: GraphClient, call: GraphCall, userId: string, now: Date): Promise<AccountMetricsResult> {
  const user = instagramUserSchema.parse(await graph.request('GET', `/${userId}`, { ...call, query: { fields: 'followers_count,follows_count,media_count' } }))
  const until = Math.floor(now.getTime() / dayMs) * dayMs
  const day = await insights(graph, call, userId, { reach: 'reach', views: 'views', profile_views: 'profileViews' }, { query: {
    period: 'day', metric_type: 'total_value', since: String((until - dayMs) / 1000), until: String(until / 1000),
  } })
  const values: ChannelMetricValues = { ...day.values }
  const unavailable: ChannelMetricName[] = [...day.unavailable]
  for (const [name, value] of [['followers', user.followers_count], ['following', user.follows_count], ['posts', user.media_count]] as const) {
    if (value === undefined) unavailable.push(name)
    else values[name] = value
  }
  return { values, unavailable }
}

const demographicsSchema = z.object({ data: z.array(z.object({ total_value: z.object({ breakdowns: z.array(z.object({
  dimension_keys: z.array(z.string()),
  results: z.array(z.object({ dimension_values: z.array(z.string()), value: count })).default([]),
})).default([]) }).optional() })) })
/** Instagram says `F`, `M` and `U`; Threads does not document its words, so only the first letter counts. */
const genderNames: Record<string, string> = { f: 'female', m: 'male' }
const genderName = (value: string) => genderNames[value.charAt(0).toLowerCase()] ?? 'other'
type Breakdown = 'age' | 'gender' | 'country' | 'city'

/**
 * Who follows an Instagram account
 * (https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights,
 * read 2026-12-27): `follower_demographics`, one request per breakdown, since
 * the page does not say they combine. Meta names at most 45 groups of each,
 * up to 48 hours old, and none under 100 followers: an empty answer, so a null
 * part. When followers are online is left out: the page says neither the time
 * zone of the hours nor their shape.
 */
export function instagramAudience(graph: GraphClient, call: GraphCall, userId: string, permission: string) {
  return followerAudience(breakdown => graph.request('GET', `/${userId}/insights`, { ...call,
    query: { metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown } }), permission)
}

/** Meta's `follower_demographics` in the engine's terms, for the networks that give it. */
export async function followerAudience(ask: (breakdown: Breakdown) => Promise<unknown>, permission: string): Promise<PlatformAudience | { refused: string }> {
  const read = async (breakdown: Breakdown): Promise<AudiencePart | null | 'refused'> => {
    try {
      const { data } = demographicsSchema.parse(await ask(breakdown))
      const groups = (data[0]?.total_value?.breakdowns ?? []).flatMap(({ dimension_keys: keys, results }) => results.flatMap(({ dimension_values: values, value }) => {
        const key = values[keys.indexOf(breakdown)]?.trim().slice(0, 200)
        return key && value > 0 ? [{ key: breakdown === 'gender' ? genderName(key) : key, value }] : []
      }))
      if (!groups.length) return null
      return { unit: 'people', groups: groups.sort((a, b) => breakdown === 'age' ? Number.parseInt(a.key, 10) - Number.parseInt(b.key, 10) : b.value - a.value) }
    } catch (error) {
      if (!refused(error)) throw error
      // 100: not for this account; the rest: the permission.
      return error instanceof GraphError && error.failure.kind === 'http' && error.failure.code === 100 ? null : 'refused'
    }
  }
  const parts = await Promise.all((['age', 'gender', 'country', 'city'] as const).map(read))
  if (parts.includes('refused')) return { refused: permission }
  const [ages, genders, countries, cities] = parts as Array<AudiencePart | null>
  return { of: 'followers', days: null, ages: ages!, genders: genders!, countries: countries!, cities: cities! }
}
