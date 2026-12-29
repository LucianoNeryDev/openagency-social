import { z } from 'zod'
import type { ChannelKind, MetricName } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import { activityPostsPerRead, clipText } from '../activity.js'
import { checkFormat, firstCommentSchema, formatOf, formatsOf, splitThread, threadParts } from '../formats.js'
import { classify, guardRateLimit, rateLimited, tokenInvalid, watchUsage } from '../meta/classify.js'
import { GraphClient, GraphError, graphTime, spendAfterFirst, type GraphCall, type GraphOptions } from '../meta/graph.js'
import type { ContainerPoll } from '../meta/instagram.js'
import { linksIn } from '../links.js'
import { pollAttachment, pollProblem, pollResultFields, pollResults, pollRules, pollSchema } from '../poll.js'
import { threadsLength } from './length.js'
import { followerAudience, orGone } from '../meta/metrics.js'
import { tokenExpiry, tokenExpiryFields } from '../meta/token-expiry.js'
import { mentionsOrRefused } from '../meta/mentions.js'
import { classifyReply, postMissing, switched } from '../meta/replies.js'
import { maxResponsesPerRead, refusal } from '../meta/responses.js'
import { pickPost } from '../post-match.js'
import { pickOwnReply, type ReplyCandidate } from '../reply-match.js'
import { checkVideo, h264, hevc, type VideoRules } from '../video.js'
import {
  ReauthRequired, type AccountActivityInput, type AccountActivityResult, type AccountMetricsInput, type AccountMetricsResult, type ChannelCredential,
  type ChannelLimits, type ChannelTarget, type ConnectedAccount, type DeletePostInput, type DeletePostOutcome, type DeleteReplyInput, type DeleteReplyOutcome,
  type FindReplyInput, type FindReplyOutcome, type FirstCommentInput, type HideCommentInput, type HideCommentOutcome, type MediaFile, type MediaInfo,
  type DeleteMentionAnswerInput, type MentionAnswerInput, type MentionRepostInput, type MentionsResult, type MetricsInput, type MetricsResult, type PlatformAdapter, type PlatformPostType, type PlatformResponse, type PublishingQuota, type PublishInput,
  type PublishOutcome, type ReconcileInput, type ReconcileOutcome, type ReplyAudience, type ReplyInput, type ReplyOutcome, type ReadPermissions, type ResolvedProviderApp, type ResponsesInput,
  type ResponsesResult, type ThreadPostInput,
} from '../types.js'

/** Every feature's permission: Threads grants no more later without a new login (get-access-tokens-and-permissions). */
export const defaultThreadsScopes = ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies', 'threads_manage_insights',
  'threads_delete', 'threads_manage_mentions']
const publishPermission = 'threads_content_publish'
const replyPermission = 'threads_manage_replies'
const deletePermission = 'threads_delete'
const mentionsPermission = 'threads_manage_mentions'
const insightsPermission = 'threads_manage_insights'
const readRepliesPermission = 'threads_read_replies'
/** Newest posts asked for per read; Threads gives at most 100. */
const mentionsPerRead = '50'

/** "500 characters, with emojis being counted as the number of UTF-8 bytes they use" (threads/overview, read 2026-12-26). */
export const threadsMaxLength = 500
/** "All unique URLs found in the text field are counted as links", `www.example.com` too; more fail the post (threads/posts, read 2026-12-28). */
const maxLinks = 5
/** Threads takes 20; ten is what the engine's other carousels and the browser channel take. */
const maxCarouselItems = 10
const maxImageBytes = 8 * 1024 * 1024
/** Width to height, either way. */
const maxImageRatio = 10
export const threadsVideoRules: VideoRules = {
  platform: 'Threads', maxBytes: 1024 * 1024 * 1024, maxMs: 5 * 60_000, videoCodecs: new Set([...h264, ...hevc]), audioCodecs: new Set(['mp4a']),
}
export const threadsLimitCode = 'threads_publishing_limit'
/** Long-lived tokens last 60 days; renew them with plenty of margin. */
const refreshBeforeMs = 10 * 86_400_000
const dayMs = 86_400_000

/**
 * `reply_control` (threads/reply-management, read 2026-12-26). Its
 * `parent_post_author_only` is for replies, and nothing closes a post to all.
 */
const replyControls = { mentioned: 'mentioned_only', following: 'accounts_you_follow', followers: 'followers_only' } as const satisfies Partial<Record<ReplyAudience, string>>
type ThreadsAudience = keyof typeof replyControls
const audiences = Object.keys(replyControls) as [ThreadsAudience, ...ThreadsAudience[]]
/** `topic_tag`: 1 to 50 characters without a period or an ampersand (threads/posts, read 2026-12-26). */
const topicMaxLength = 50
const topicSchema = z.string().trim().min(1).refine(topic => Array.from(topic).length <= topicMaxLength && !/[.&\p{Cc}]/u.test(topic))
const settingsSchema = z.strictObject({ format: z.enum(['post', 'thread']).optional(), firstComment: firstCommentSchema, replyAudience: z.enum(audiences).optional(), topic: topicSchema.optional(),
  poll: pollSchema.optional(), aiGenerated: z.boolean().optional() })
/** `is_made_with_ai`, on the container that is published: on a carousel's item it is an error (threads/reference/publishing, read 2026-12-28). */
const madeWithAi = { is_made_with_ai: 'true' }
const id = z.string().regex(/^\d{1,40}$/)
const tokenSchema = z.object({ access_token: z.string().min(1) })
const longTokenSchema = tokenSchema.extend({ expires_in: z.number().int().positive() })
const grantSchema = z.object({ data: z.object({ ...tokenExpiryFields, scopes: z.array(z.string().max(100)).max(100).optional() }) })
const createdSchema = z.object({ id })
const statusSchema = z.object({ status: z.string().optional(), error_message: z.string().optional() })
const optionalText = z.string().optional().nullable()
const profileSchema = z.object({ id, username: optionalText, name: optionalText, threads_biography: optionalText, threads_profile_picture_url: optionalText })
const paging = z.object({ cursors: z.object({ after: z.string().max(1_000).optional() }).optional(), next: z.string().optional() }).optional()
const postSchema = z.object({ id, text: optionalText, timestamp: optionalText, permalink: optionalText, media_type: optionalText })
const postsSchema = z.object({ data: z.array(postSchema).max(100) })
const mentionsSchema = z.object({ data: z.array(postSchema.extend({ username: optionalText })).max(100) })
const repliesSchema = z.object({
  data: z.array(z.object({
    id, text: optionalText, username: optionalText, timestamp: z.string().max(40).optional(), permalink: optionalText,
    is_reply_owned_by_me: z.boolean().optional(), replied_to: z.object({ id }).optional(),
  })).max(100),
  paging,
})
const quotaSchema = z.object({ data: z.array(z.object({
  quota_usage: z.number().int().nonnegative(),
  config: z.object({ quota_total: z.number().int().positive(), quota_duration: z.number().int().positive() }).optional(),
})).max(10) })
const insightsSchema = z.object({ data: z.array(z.object({
  name: z.string(),
  values: z.array(z.object({ value: z.unknown(), end_time: z.string().optional() })).max(100).optional(),
  total_value: z.object({ value: z.unknown() }).optional(),
})).max(50) })
const count = z.number().int().nonnegative()

/** `limit` is not documented for replies, so a page may hold fewer than the 100 asked for. */
const replyPages = 6
const findPages = 10

const textPoll: ContainerPoll = { intervalMs: 2_000, attempts: 30 }
const imagePoll: ContainerPoll = { intervalMs: 3_000, attempts: 20 }
const videoPoll: ContainerPoll = { intervalMs: 5_000, attempts: 120 }

const isVideo = (file: { mimeType: string }) => file.mimeType === 'video/mp4'
const httpsUrl = (value: string | null | undefined) => value?.startsWith('https://') && value.length <= 2_000 ? value : undefined
const date = (value: string | null | undefined) => {
  const time = graphTime(value ?? undefined)
  return time === null ? null : new Date(time)
}

/**
 * Threads profiles connected with Threads' own login (graph.threads.com),
 * beside the accounts the browser runner drives (`withBrowser`). Posting is
 * the container flow Instagram has: only `threads_publish` makes anything
 * visible, so only it can be uncertain. The API has no direct messages and
 * no likes. https://developers.facebook.com/docs/threads (read 2026-12-26)
 */
export class ThreadsAdapter implements PlatformAdapter {
  readonly platform = 'threads' as const
  readonly refreshBeforeMs = refreshBeforeMs
  readonly keepAlive = true
  private readonly graph: GraphClient

  constructor(private readonly options: Omit<GraphOptions, 'version' | 'host'> & { redirectUri?: string, containerPoll?: ContainerPoll }) {
    this.graph = new GraphClient({ ...options, version: 'v1.0', host: 'graph.threads.com' })
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    const url = new URL('https://threads.com/oauth/authorize')
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.redirectUri())
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', (app.settings.scopes ?? defaultThreadsScopes).join(','))
    url.searchParams.set('state', state)
    return url.href
  }

  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    const redirectUri = this.redirectUri()
    let short: z.infer<typeof tokenSchema>
    try {
      short = tokenSchema.parse(await this.graph.request('POST', '/oauth/access_token', { unversioned: true,
        form: { client_id: app.externalAppId, client_secret: app.secret, grant_type: 'authorization_code', redirect_uri: redirectUri, code } }))
    } catch (error) {
      if (error instanceof GraphError && error.failure.kind === 'http' && error.failure.status < 500) throw invalid('invalid_state', 'Threads refused the authorization code')
      throw error
    }
    const long = longTokenSchema.parse(await this.graph.request('GET', '/access_token', { unversioned: true,
      query: { grant_type: 'th_exchange_token', client_secret: app.secret, access_token: short.access_token } }))
    const me = profileSchema.parse(await this.graph.request('GET', '/me', { token: long.access_token, query: { fields: 'id,username' } }))
    return [{ kind: 'threads_profile', externalId: me.id, name: me.username ? `@${me.username}` : 'Threads', token: long.access_token,
      tokenExpiresAt: new Date(Date.now() + long.expires_in * 1000), ...await this.grant({ token: long.access_token }) }]
  }

  async refreshCredential(_app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential> {
    try {
      const renewed = longTokenSchema.parse(await this.graph.request('GET', '/refresh_access_token', { unversioned: true,
        query: { grant_type: 'th_refresh_token', access_token: credential.accessToken } }))
      return { accessToken: renewed.access_token, expiresAt: new Date(Date.now() + renewed.expires_in * 1000) }
    } catch (error) {
      if (error instanceof GraphError && error.failure.kind === 'http' && error.failure.code === 190) throw new ReauthRequired('Threads token expired or revoked')
      throw error
    }
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string, spendCall?: () => void }) {
    const call = { token: input.token, ...spendAfterFirst(input.spendCall) }
    await guardRateLimit(() => this.graph.request('GET', '/me', { ...call, query: { fields: 'id' } }))
    return (await this.grant(call)).access
  }

  /**
   * What the token may do and when that ends, as `debug_token` says; nothing
   * when it does not answer. The engine renews the 60-day token itself, and
   * with it the 90 days its permissions last, but Threads extends those only
   * for a public profile: a private one has to connect again.
   */
  private async grant(call: GraphCall): Promise<Pick<ConnectedAccount, 'access' | 'grantedScopes'>> {
    try {
      const { data } = grantSchema.parse(await this.graph.request('GET', '/debug_token', { ...call, query: { input_token: call.token! } }))
      return { access: tokenExpiry(data, { tokenExpires: false }), ...(data.scopes ? { grantedScopes: data.scopes } : {}) }
    } catch {
      return {}
    }
  }

  limits(): ChannelLimits {
    return { maxLength: threadsMaxLength, maxMedia: maxCarouselItems, firstCommentMaxLength: threadsMaxLength, describesPhotos: true, replyAudiences: audiences, topicMaxLength, poll: pollRules, labels: ['aiGenerated'], showsAudience: true, ...formatsOf('threads_profile') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
    if (kind !== 'threads_profile') throw invalid('unsupported_channel', 'Not a Threads profile')
    checkFormat(kind, settings)
    const parsed = settingsSchema.safeParse(settings)
    if (!parsed.success) {
      const wrong = parsed.error.issues.map(issue => issue.path[0])
      if (wrong.includes('topic')) throw invalid('invalid_settings', `topic is 1 to ${topicMaxLength} characters without a period or an ampersand`)
      if (wrong.includes('replyAudience')) throw invalid('invalid_settings', `replyAudience is one of ${audiences.join(', ')} on Threads`)
      if (wrong.includes('poll')) throw invalid('invalid_settings', pollProblem)
      throw invalid('invalid_settings', 'Threads takes no channel settings but format, firstComment, replyAudience, topic, poll and aiGenerated')
    }
    const thread = parsed.data.format === 'thread'
    if (parsed.data.poll) {
      if (thread) throw invalid('invalid_settings', 'A thread takes no poll')
      if (media.length) throw invalid('invalid_settings', 'A post with a poll takes no images or videos')
      if (content !== undefined && !content.trim()) throw invalid('invalid_settings', 'A poll needs the text it asks with')
    }
    if (thread && parsed.data.firstComment) throw invalid('invalid_settings', 'A thread takes no first comment')
    const parts = thread && content !== undefined ? splitThread(content) : null
    if (parts && (parts.length < threadParts.min || parts.length > threadParts.max)) {
      throw invalid('invalid_thread', `A Threads thread has ${threadParts.min} to ${threadParts.max} posts, separated by lines holding only ---`, { parts: parts.length })
    }
    for (const [index, text] of (parts ?? [content, parsed.data.firstComment]).entries()) {
      const length = threadsLength(text ?? '')
      if (length > threadsMaxLength) {
        throw invalid('content_too_long', `${parts ? `Post ${index + 1} of the thread` : 'The text'} is too long for Threads, which counts an emoji as several characters`,
          { ...(parts ? { part: index + 1 } : {}), length, maxLength: threadsMaxLength })
      }
      // The page does not say whether replies have the limit too: a thread that stops halfway is worse than one refused.
      const links = new Set(linksIn(text ?? '').map(({ uri }) => uri.replace(/\/$/, ''))).size
      if (links > maxLinks) {
        throw invalid('too_many_links', `${parts ? `Post ${index + 1} of the thread` : index ? 'The first comment' : 'The text'} has ${links} links; Threads takes ${maxLinks}`,
          { ...(parts ? { part: index + 1 } : {}), links, maxLinks })
      }
    }
    if (media.length > maxCarouselItems) throw invalid('too_many_media', `Threads takes at most ${maxCarouselItems} images and videos`)
    for (const file of media) {
      if (isVideo(file)) {
        checkVideo(file, threadsVideoRules)
        continue
      }
      if (!['image/jpeg', 'image/png'].includes(file.mimeType) || file.sizeBytes > maxImageBytes) {
        throw invalid('unsupported_media', 'Threads takes JPEG or PNG images up to 8 MB and MP4 videos')
      }
      if (file.width && file.height && Math.max(file.width / file.height, file.height / file.width) > maxImageRatio) {
        throw invalid('aspect_ratio', 'Threads images can be at most ten times as wide as they are high, or the other way round')
      }
    }
  }

  async publish(_app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    // An account of the browser's, on an engine whose runner is gone.
    if (input.channel.kind !== 'threads_profile') return { kind: 'failed', retryable: false, code: 'platform_unavailable', detail: 'Threads in the browser needs RUNNER_URL' }
    if (input.media.some(file => !file.publicUrl)) return { kind: 'failed', retryable: false, code: 'public_media_unavailable', detail: 'PUBLIC_MEDIA_URL is not configured' }
    const call = { token: input.token }
    const user = input.channel.externalId
    let container: string
    try {
      const made = await this.postContainer(call, user, input)
      if (typeof made !== 'string') return made
      container = made
    } catch (error) {
      return classify(error, false)
    }

    let published: z.infer<typeof createdSchema>
    await input.beforeVisible?.()
    try {
      published = createdSchema.parse(await this.graph.request('POST', `/${user}/threads_publish`, { ...call, timeoutMs: this.graph.timeouts.publish, form: { creation_id: container } }))
    } catch (error) {
      return classify(error, true)
    }
    const url = await this.permalink(call, published.id)
    return { kind: 'published', externalId: published.id, ...(url ? { url } : {}) }
  }

  /** The container that holds the whole post, ready to be published; or why it cannot be. Nothing is visible yet. */
  private async postContainer(call: GraphCall, user: string, input: PublishInput): Promise<string | PublishOutcome> {
    // Of a thread only its first post, with the media: the rest follow one at a time (src/jobs/thread-posts.ts).
    const content = firstPost(input)
    const text: Record<string, string> = content ? { text: content } : {}
    const source = (file: MediaFile): Record<string, string> => isVideo(file) ? { media_type: 'VIDEO', video_url: file.publicUrl! } : { media_type: 'IMAGE', image_url: file.publicUrl!, ...(file.description ? { alt_text: file.description } : {}) }
    const poll = this.options.containerPoll ?? (input.media.some(isVideo) ? videoPoll : input.media.length ? imagePoll : textPoll)
    let form: Record<string, string>
    if (input.media.length > 1) {
      const children: string[] = []
      for (const file of input.media) {
        children.push(await this.create(call, user, { ...source(file), is_carousel_item: 'true' }))
        await input.heartbeat?.()
      }
      for (const child of children) {
        const failed = await this.waitFor(call, child, poll, input.heartbeat)
        if (failed) return failed
      }
      form = { media_type: 'CAROUSEL', children: children.join(','), ...text }
    } else {
      form = { ...(input.media[0] ? source(input.media[0]) : { media_type: 'TEXT' }), ...text }
    }
    // On the container that is published, never on a carousel's items: what Threads refuses fails here, with nothing visible yet.
    const { replyAudience, topic, poll: answers, aiGenerated } = settingsSchema.parse(input.settings)
    const container = await this.create(call, user, { ...form, ...(replyAudience ? { reply_control: replyControls[replyAudience] } : {}), ...(topic ? { topic_tag: topic } : {}),
      ...(answers ? { poll_attachment: pollAttachment(answers) } : {}), ...(aiGenerated ? madeWithAi : {}) })
    return await this.waitFor(call, container, poll, input.heartbeat) ?? container
  }

  private async create(call: GraphCall, user: string, form: Record<string, string>) {
    return createdSchema.parse(await this.graph.request('POST', `/${user}/threads`, { ...call, timeoutMs: this.graph.timeouts.upload, form })).id
  }

  /** Resolves to null when the container is ready, or to the failure that ends the attempt. */
  private async waitFor(call: GraphCall, container: string, poll: ContainerPoll, heartbeat?: () => Promise<void>) {
    for (let attempt = 0; attempt < poll.attempts; attempt++) {
      const { status, error_message: reason } = statusSchema.parse(await this.graph.request('GET', `/${container}`, { ...call, query: { fields: 'status,error_message' } }))
      if (status === 'FINISHED') return null
      if (status === 'ERROR' || status === 'EXPIRED') {
        const download = reason?.includes('FAILED_DOWNLOADING') ?? false
        return { kind: 'failed' as const, retryable: download, code: download ? 'media_download_failed' : 'container_error', detail: `${status}: ${reason ?? 'no detail'}`.slice(0, 500) }
      }
      await heartbeat?.()
      await new Promise(resolve => setTimeout(resolve, poll.intervalMs))
    }
    return { kind: 'failed' as const, retryable: true, code: 'container_timeout', detail: `Container ${container} was not ready in time` }
  }

  /** The post exists; a missing address only loses the link. */
  private permalink(call: GraphCall, post: string) {
    return this.graph.request('GET', `/${post}`, { ...call, query: { fields: 'permalink' } })
      .then(value => httpsUrl(z.object({ permalink: optionalText }).parse(value).permalink)).catch(() => undefined)
  }

  /** `GET /{user}/threads_publishing_limit`: 250 posts in a moving day, a carousel counting as one. Null when the read fails. */
  async publishingQuota(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }): Promise<PublishingQuota | null> {
    try {
      const entry = quotaSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/threads_publishing_limit`,
        { token: input.token, query: { fields: 'quota_usage,config' } })).data[0]
      return entry?.config ? { used: entry.quota_usage, total: entry.config.quota_total, windowSeconds: entry.config.quota_duration, code: threadsLimitCode } : null
    } catch {
      return null
    }
  }

  async reconcile(_app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    const { data } = await this.posts({ token: input.token }, input.channel.externalId, 50)
    return pickPost(data.map(post => {
      const url = httpsUrl(post.permalink)
      return { id: post.id, text: post.text ?? null, createdAt: graphTime(post.timestamp ?? undefined), ...(url ? { url } : {}) }
    }), { ...input, content: firstPost(input) })
  }

  private async posts(call: GraphCall, user: string, limit: number) {
    return postsSchema.parse(await this.graph.request('GET', `/${user}/threads`, { ...call, query: { fields: 'id,text,timestamp,permalink,media_type', limit: String(limit) } }))
  }

  readPermissions(): ReadPermissions {
    return { statistics: [insightsPermission], comments: [readRepliesPermission] }
  }

  /** Reposts and quotes are the shares; Threads' own `shares` is still in development. */
  async metrics(_app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    const call = { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    return guardRateLimit(() => orGone(this.graph, call, `/${input.channel.externalId}/threads`, input.externalId, async () => {
      const read = await this.insights(call, `/${input.externalId}/insights`, { metric: 'views,likes,replies,reposts,quotes' })
      const { views, likes, replies: comments, reposts, quotes } = read
      const shares = reposts === undefined && quotes === undefined ? undefined : (reposts ?? 0) + (quotes ?? 0)
      const values = Object.fromEntries(Object.entries({ views, likes, comments, shares }).filter(([, value]) => value !== undefined))
      const numbers = { values, unavailable: (['views', 'likes', 'comments', 'shares'] satisfies MetricName[]).filter(name => !(name in values)) }
      const poll = input.poll ? await this.pollResults(call, input.externalId) : null
      if (poll === 'login_ended') return { ...numbers, loginEnded: true }
      return { ...numbers, ...(poll ? { poll } : {}) }
    }))
  }

  /** How the post's poll goes. A refusal only loses the results, the login's own too: the numbers are read already. */
  private async pollResults(call: GraphCall, post: string) {
    try {
      return pollResults(await this.graph.request('GET', `/${post}`, { ...call, query: { fields: `id,${pollResultFields}` } }))
    } catch (error) {
      if (rateLimited(error)) throw error
      return tokenInvalid(error) ? 'login_ended' : null
    }
  }

  /** Followers, and the views of the last full day. */
  async accountMetrics(_app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    const call = { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    const path = `/${input.channel.externalId}/threads_insights`
    const now = input.now ?? new Date()
    const until = Math.floor(now.getTime() / dayMs) * dayMs
    return guardRateLimit(async () => {
      const { followers_count: followers } = await this.insights(call, path, { metric: 'followers_count' })
      const { views } = await this.insights(call, path, { metric: 'views', since: String((until - dayMs) / 1000), until: String(until / 1000) }, now)
      return { values: { ...(followers === undefined ? {} : { followers }), ...(views === undefined ? {} : { views }) },
        unavailable: [...(followers === undefined ? ['followers' as const] : []), ...(views === undefined ? ['views' as const] : [])] }
    })
  }

  /**
   * Who follows the profile: `follower_demographics`, one breakdown per request,
   * none under 100 followers (threads/insights, read 2026-12-28). The page
   * shows no answer; it is read as Instagram's, which has the same metric.
   */
  async audience(_app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>) {
    return guardRateLimit(() => followerAudience(breakdown => this.graph.request('GET', `/${input.channel.externalId}/threads_insights`,
      { token: input.token, query: { metric: 'follower_demographics', breakdown } }), insightsPermission))
  }

  /** The numbers Threads gives, by its own names; none without `threads_manage_insights`. Of a series, the newest day that ended by `now`. */
  private async insights(call: GraphCall, path: string, query: Record<string, string>, now?: Date): Promise<Record<string, number | undefined>> {
    let payload: unknown
    try {
      payload = await this.graph.request('GET', path, { ...call, query })
    } catch (error) {
      const code = error instanceof GraphError && error.failure.kind === 'http' ? error.failure.code ?? 0 : 0
      if (code === 10 || (code >= 200 && code <= 299)) return {}
      throw error
    }
    return Object.fromEntries(insightsSchema.parse(payload).data.flatMap(entry => {
      const days = now && entry.values?.filter(value => (graphTime(value.end_time) ?? Infinity) <= now.getTime())
        .sort((a, b) => graphTime(b.end_time)! - graphTime(a.end_time)!)
      const value = count.safeParse(entry.total_value?.value ?? (days ?? entry.values)?.[0]?.value)
      return value.success ? [[entry.name, value.data]] : []
    }))
  }

  async accountActivity(_app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    const call = { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    return guardRateLimit(async () => {
      const me = profileSchema.parse(await this.graph.request('GET', '/me', { ...call, query: { fields: 'id,username,name,threads_biography,threads_profile_picture_url' } }))
      const { data } = await this.posts(call, input.channel.externalId, activityPostsPerRead)
      return {
        profile: { name: me.name ?? null, username: me.username ?? null, description: me.threads_biography ?? null, website: null, category: null,
          pictureUrl: me.threads_profile_picture_url ?? null },
        // A repost is someone else's post.
        posts: data.filter(post => post.media_type !== 'REPOST_FACADE').map(post => ({ externalId: post.id, type: postTypes[post.media_type ?? ''] ?? 'other',
          text: clipText(post.text), url: httpsUrl(post.permalink) ?? null, publishedAt: date(post.timestamp) })),
      }
    })
  }

  /** Every reply under the post, at any depth, newest first (`/conversation`). */
  /**
   * Public posts and replies of others that name the profile with an @
   * (https://developers.facebook.com/docs/threads/threads-mentions, read
   * 2026-12-28). Until Meta has approved the permission, only those written by
   * the app's own testers. A post of a private profile is left out.
   */
  async mentions(_app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token' | 'slowDown'>): Promise<MentionsResult> {
    const call = { token: input.token, ...watchUsage(input.slowDown) }
    return guardRateLimit(() => mentionsOrRefused(mentionsPermission, async () => mentionsSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/mentions`,
      { ...call, query: { fields: 'id,text,username,permalink,timestamp,media_type', limit: mentionsPerRead } })).data.flatMap((post) => {
      const publishedAt = date(post.timestamp)
      const own = input.channel.handle !== undefined && post.username?.toLowerCase() === input.channel.handle.toLowerCase()
      // A repost names nobody anew.
      return publishedAt && !own && post.media_type !== 'REPOST_FACADE' ? [{ externalId: post.id, kind: 'mention' as const, authorName: null, authorHandle: clipText(post.username) || null,
        text: clipText(post.text) ?? '', url: httpsUrl(post.permalink) ?? null, publishedAt }] : []
    })))
  }

  /**
   * Answering a post of somebody else's needs `threads_manage_mentions` beside
   * the reply permission
   * (https://developers.facebook.com/docs/threads/retrieve-and-manage-replies/create-replies);
   * a profile without it has no mentions to answer.
   */
  mentionAnswerRules(kind: ChannelKind) {
    return this.replyRules(kind)
  }

  async answerMention(_app: ResolvedProviderApp | null, input: MentionAnswerInput): Promise<ReplyOutcome> {
    return this.answer({ token: input.token }, input.channel.externalId, input.mentionExternalId, input.text)
  }

  /** One already gone, deleted on Threads or by a request whose answer was lost, counts as deleted. */
  async deleteMentionAnswer(app: ResolvedProviderApp | null, input: DeleteMentionAnswerInput): Promise<DeleteReplyOutcome> {
    const outcome = await this.deleteReply(app, { channel: input.channel, token: input.token, replyExternalId: input.answerExternalId })
    if (outcome.kind !== 'failed' || outcome.code !== 'comment_gone') return outcome
    return await this.missing(input, input.answerExternalId) ? { kind: 'done' } : outcome
  }

  private missing(input: { channel: ChannelTarget, token: string }, postExternalId: string) {
    return postMissing(this.graph, { token: input.token }, `/${input.channel.externalId}/threads`, postExternalId, defaultThreadsScopes[0]!)
  }

  mentionRepostPermission(kind: ChannelKind) {
    return kind === 'threads_profile' ? publishPermission : null
  }

  /**
   * `POST /{threads-media-id}/repost` answers with the repost's own ID. The
   * page (https://developers.facebook.com/docs/threads/posts/reposts, read
   * 2026-12-29) names no way to take one back, nor what a second one does.
   */
  async repostMention(_app: ResolvedProviderApp | null, input: MentionRepostInput): Promise<ReplyOutcome> {
    try {
      const { id: externalId } = createdSchema.parse(await this.graph.request('POST', `/${input.mentionExternalId}/repost`, { token: input.token }))
      return { kind: 'sent', externalId }
    } catch (error) {
      return classifyReply(error, publishPermission)
    }
  }

  private async conversation(call: GraphCall, post: string, after: string | undefined) {
    const page = repliesSchema.parse(await this.graph.request('GET', `/${post}/conversation`, { ...call, query: {
      fields: 'id,text,username,permalink,timestamp,is_reply_owned_by_me,replied_to', reverse: 'true', limit: '100', ...(after ? { after } : {}) } }))
    return { replies: page.data, after: page.paging?.next ? page.paging.cursors?.after : undefined }
  }

  async responses(_app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult> {
    const call = { token: input.token, ...watchUsage(input.slowDown) }
    return guardRateLimit(async () => {
      const responses: PlatformResponse[] = []
      let after: string | undefined
      for (let page = 0; page < replyPages; page++) {
        let read: Awaited<ReturnType<ThreadsAdapter['conversation']>>
        try {
          read = await this.conversation(call, input.externalId, after)
        } catch (error) {
          const reason = refusal(error, readRepliesPermission)
          if (reason && page === 0) return { kind: 'unavailable', reason }
          throw error
        }
        for (const reply of read.replies) {
          const publishedAt = date(reply.timestamp)
          if (!publishedAt) continue
          const parent = reply.replied_to?.id
          responses.push({ externalId: reply.id, parentExternalId: parent && parent !== input.externalId ? parent : null, authorName: null, authorHandle: reply.username ?? null,
            text: reply.text ?? '', likeCount: null, replyCount: null, publishedAt, url: httpsUrl(reply.permalink) ?? null, fromChannel: reply.is_reply_owned_by_me ?? false })
        }
        after = read.after
        if (!after || responses.length >= maxResponsesPerRead || !(input.morePages?.() ?? true)) break
      }
      return { kind: 'ok', responses }
    })
  }

  replyRules(kind: ChannelKind) {
    // A reply goes under the very reply it answers, at any depth.
    return kind === 'threads_profile' ? { permission: replyPermission, maxLength: threadsMaxLength, exactTarget: true } : null
  }

  async reply(_app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome> {
    return this.answer({ token: input.token, ...(input.deadlineInMs ? { deadlineInMs: input.deadlineInMs } : {}) }, input.channel.externalId, input.targetExternalId, input.text)
  }

  async firstComment(_app: ResolvedProviderApp | null, input: FirstCommentInput): Promise<ReplyOutcome> {
    return this.answer({ token: input.token }, input.channel.externalId, input.postExternalId, input.text)
  }

  /** The next post of a thread: the profile's own reply to the one before it. */
  async threadPost(_app: ResolvedProviderApp | null, input: ThreadPostInput): Promise<ReplyOutcome> {
    return this.answer({ token: input.token }, input.channel.externalId, input.afterExternalId, input.text, input.aiGenerated ? madeWithAi : {})
  }

  /** A text post with `reply_to_id`: made unseen first, so every failure before `threads_publish` is a definite one. */
  private async answer(call: GraphCall, user: string, target: string, text: string, extra: Record<string, string> = {}): Promise<ReplyOutcome> {
    let container: string
    try {
      container = await this.create(call, user, { media_type: 'TEXT', text, reply_to_id: target, ...extra })
      const failed = await this.waitFor(call, container, this.options.containerPoll ?? textPoll)
      if (failed) return failed
    } catch (error) {
      const outcome = classifyReply(error, replyPermission)
      return outcome.kind === 'uncertain' ? { ...outcome, kind: 'failed', retryable: true } : outcome
    }
    try {
      const { id: externalId } = createdSchema.parse(await this.graph.request('POST', `/${user}/threads_publish`, { ...call, form: { creation_id: container } }))
      return { kind: 'sent', externalId }
    } catch (error) {
      return classifyReply(error, replyPermission)
    }
  }

  async findReply(_app: ResolvedProviderApp | null, input: FindReplyInput): Promise<FindReplyOutcome> {
    return guardRateLimit(async () => {
      const candidates: ReplyCandidate[] = []
      let after: string | undefined
      for (let page = 0; page < findPages; page++) {
        if (page > 0) input.spendCall?.()
        const read = await this.conversation({ token: input.token }, input.postExternalId, after)
        const times = read.replies.map(reply => graphTime(reply.timestamp))
        read.replies.forEach((reply, index) => {
          const url = httpsUrl(reply.permalink)
          if (reply.replied_to?.id === input.targetExternalId) {
            candidates.push({ id: reply.id, text: reply.text ?? '', createdAt: times[index]!, own: reply.is_reply_owned_by_me ?? false, ...(url ? { url } : {}) })
          }
        })
        after = read.after
        // Newest first: past the attempt there is nothing left to find.
        if (!after || times.some(time => time !== null && time < input.since.getTime())) return pickOwnReply(candidates, input)
      }
      const found = pickOwnReply(candidates, input)
      return found.kind === 'not_found' ? { kind: 'ambiguous', detail: 'The post has too many newer replies to read them all' } : found
    })
  }

  /** Threads hides a reply to the post, with everything under it; not one further down. */
  async hideComment(_app: ResolvedProviderApp | null, input: HideCommentInput): Promise<HideCommentOutcome> {
    return switched(replyPermission, () => this.graph.request('POST', `/${input.commentExternalId}/manage_reply`, { token: input.token, form: { hide: String(input.hidden) } }))
  }

  deletePermission(kind: ChannelKind) {
    return kind === 'threads_profile' ? deletePermission : null
  }

  async deleteReply(_app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome> {
    return switched(deletePermission, () => this.graph.request('DELETE', `/${input.replyExternalId}`, { token: input.token }))
  }

  postChangeRules(kind: ChannelKind) {
    return kind === 'threads_profile' ? { formats: ['post', 'thread'], permission: deletePermission } : null
  }

  async deletePost(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    // The rest of a thread goes first, its last post before the others: stopped halfway, trying again goes on with what is left.
    for (const post of [...input.threadExternalIds ?? []].reverse()) {
      const outcome = await switched(deletePermission, () => this.graph.request('DELETE', `/${post}`, { token: input.token }))
      if (outcome.kind === 'failed' && outcome.code !== 'comment_gone') return outcome
    }
    const outcome = await switched(deletePermission, () => this.graph.request('DELETE', `/${input.postExternalId}`, { token: input.token }))
    if (outcome.kind !== 'failed' || outcome.code !== 'comment_gone') return outcome
    return await this.missing(input, input.postExternalId) ? { kind: 'done' } : { ...outcome, code: 'post_gone' }
  }

  private redirectUri() {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'Threads login is not configured on this engine')
    return this.options.redirectUri
  }
}

/** What the job's own post says: its text, or the first post of its thread. */
const firstPost = (input: { content: string, settings: Record<string, unknown> }) => formatOf(input.settings) === 'thread' ? splitThread(input.content)[0] ?? '' : input.content

const postTypes: Record<string, PlatformPostType> = { TEXT_POST: 'text', IMAGE: 'image', VIDEO: 'video', CAROUSEL_ALBUM: 'carousel' }

/**
 * Threads through both ways in: a `threads_profile` over the API, a
 * `threads_account` in the browser. What only the API has (`moderates`,
 * `postChangeRules`) is refused for the others.
 */
export function withBrowser(api: ThreadsAdapter, browser: PlatformAdapter): PlatformAdapter {
  const of = (kind: ChannelKind): PlatformAdapter => kind === 'threads_profile' ? api : browser
  return {
    platform: 'threads', refreshBeforeMs: api.refreshBeforeMs, keepAlive: api.keepAlive,
    authorizeUrl: (app, state) => api.authorizeUrl(app, state),
    finishConnect: (app, code) => api.finishConnect(app, code),
    refreshCredential: (app, credential) => api.refreshCredential(app, credential),
    checkCredential: (app, input) => api.checkCredential(app, input),
    limits: kind => of(kind).limits(kind),
    validateSettings: (kind, ...rest) => of(kind).validateSettings(kind, ...rest),
    publish: (app, input) => of(input.channel.kind).publish(app, input),
    publishingQuota: async (app, input) => await of(input.channel.kind).publishingQuota?.(app, input) ?? null,
    reconcile: (app, input) => of(input.channel.kind).reconcile(app, input),
    metrics: (app, input) => api.metrics(app, input),
    accountMetrics: (app, input) => api.accountMetrics(app, input),
    // Only a profile says `showsAudience`.
    audience: (app, input) => api.audience(app, input),
    accountActivity: (app, input) => of(input.channel.kind).accountActivity!(app, input),
    // Only a profile with a provider app is read (src/mentions.ts).
    mentions: (app, input) => api.mentions(app, input),
    mentionAnswerRules: kind => api.mentionAnswerRules(kind),
    answerMention: (app, input) => api.answerMention(app, input),
    deleteMentionAnswer: (app, input) => api.deleteMentionAnswer(app, input),
    mentionRepostPermission: kind => api.mentionRepostPermission(kind),
    repostMention: (app, input) => api.repostMention(app, input),
    responses: (app, input) => of(input.channel.kind).responses!(app, input),
    replyRules: kind => of(kind).replyRules!(kind),
    reply: (app, input) => of(input.channel.kind).reply!(app, input),
    findReply: (app, input) => of(input.channel.kind).findReply!(app, input),
    firstComment: async (app, input) => await of(input.channel.kind).firstComment?.(app, input)
      ?? { kind: 'failed', retryable: false, code: 'not_supported', detail: 'This channel takes no first comment' },
    threadPost: async (app, input) => input.channel.kind === 'threads_profile' ? api.threadPost(app, input)
      : { kind: 'failed', retryable: false, code: 'not_supported', detail: 'The browser writes a whole thread at once' },
    moderates: kind => kind === 'threads_profile',
    hideComment: (app, input) => api.hideComment(app, input),
    deletePermission: kind => api.deletePermission(kind),
    deleteReply: (app, input) => api.deleteReply(app, input),
    postChangeRules: kind => api.postChangeRules(kind),
    deletePost: (app, input) => api.deletePost(app, input),
    messageRules: kind => browser.messageRules!(kind),
    conversations: (app, input) => browser.conversations!(app, input),
    conversationMessages: (app, input) => browser.conversationMessages!(app, input),
    sendMessage: (app, input) => browser.sendMessage!(app, input),
    findMessage: (app, input) => browser.findMessage!(app, input),
  }
}
