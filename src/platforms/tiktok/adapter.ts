import { z } from 'zod'
import type { ChannelKind, ChannelMetricName, MetricName } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import { clipText } from '../activity.js'
import {
  PostGone, RateLimited, ReauthRequired, type AccountActivityInput, type AccountActivityResult, type AccountMetricsInput, type AccountMetricsResult,
  type ChannelCredential, type ChannelLimits, type ChannelTarget, type ConnectedAccount, type MetricsInput, type MetricsResult,
  type PlatformAdapter, type PlatformPost, type PublishOutcome, type ReconcileOutcome, type ReadPermissions, type ResolvedProviderApp, type ResponsesResult,
} from '../types.js'
import { apiError, oauthError, TikTokClient, TikTokError, type TikTokOptions } from './client.js'

/** Login Kit scopes: basic profile for the account's name, statistics for followers, and the account's videos. */
export const defaultTikTokScopes = ['user.info.basic', 'user.info.stats', 'video.list']

/** The channel kind of an account connected through the Display API (`tiktok_account` is the browser runner's). */
export const tiktokDisplayKind: ChannelKind = 'tiktok_display'

const maxLength = 2_200
// Read-only channel: it publishes nothing, so a post queued to it may carry no media.
const maxMedia = 0
const maxVideoPages = 25
/** TikTok's Display API returns at most 20 videos a page. */
export const videosPerPage = 20

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive(), refresh_token: z.string().min(1).optional(),
  refresh_expires_in: z.number().int().nonnegative().optional(), open_id: z.string().min(1).max(200), scope: z.string().max(2_000).optional() })
const userSchema = z.object({ open_id: z.string().min(1).max(200), display_name: z.string().max(1_000).nullish(), username: z.string().max(500).nullish(),
  avatar_url: z.string().max(2_000).nullish(), follower_count: z.number().int().nonnegative().nullish(), following_count: z.number().int().nonnegative().nullish(),
  likes_count: z.number().int().nonnegative().nullish(), video_count: z.number().int().nonnegative().nullish() })
const userInfoSchema = z.object({ data: z.object({ user: userSchema }), error: z.object({ code: z.string(), message: z.string().optional() }).optional() })
const videoSchema = z.object({ id: z.string().min(1).max(100), title: z.string().max(5_000).nullish(), video_description: z.string().max(10_000).nullish(),
  share_url: z.string().max(2_000).nullish(), create_time: z.number().int().nonnegative().nullish(),
  view_count: z.number().int().nonnegative().nullish(), like_count: z.number().int().nonnegative().nullish(),
  comment_count: z.number().int().nonnegative().nullish(), share_count: z.number().int().nonnegative().nullish() })
const videoListSchema = z.object({ data: z.object({ videos: z.array(videoSchema), cursor: z.number().int().nonnegative().nullish(), has_more: z.boolean().optional() }),
  error: z.object({ code: z.string(), message: z.string().optional() }).optional() })
const videoQuerySchema = z.object({ data: z.object({ videos: z.array(videoSchema) }), error: z.object({ code: z.string(), message: z.string().optional() }).optional() })

const reauthCodes = new Set(['access_token_invalid', 'token_expired', 'invalid_grant'])
const rateLimitCodes = new Set(['rate_limit_exceeded', 'rate_limit', 'too_many_requests'])

/** TikTok's refusals as the collectors know them: no token, too fast, or anything else. */
function refused(code: string, message: string): never {
  if (reauthCodes.has(code)) throw new ReauthRequired(`TikTok refused the token: ${message || code}`)
  if (rateLimitCodes.has(code)) throw new RateLimited(`TikTok asked to slow down: ${message || code}`, 'app')
  throw new Error(`TikTok error ${code}${message ? `: ${message}` : ''}`)
}

function mapError(error: unknown): never {
  if (error instanceof TikTokError && error.failure.kind === 'http') {
    const { status, code, message } = error.failure
    if (status === 401 || (code && reauthCodes.has(code))) throw new ReauthRequired(`TikTok refused the token: ${message || code}`)
    if (status === 429 || (code && rateLimitCodes.has(code))) throw new RateLimited(`TikTok asked to slow down: ${message || code}`, 'app')
  }
  throw error
}

const httpsUrl = (value: string | null | undefined) => value && value.startsWith('https://') ? value : null

/**
 * A TikTok account's numbers and videos through TikTok's official Display API
 * (Login Kit OAuth: `user.info.stats` and `video.list`, plus `user.info.basic`
 * for the name). Read-only: posts are published from the browser channel.
 * TikTok keeps no watch time or day history there and gives 20 videos a page,
 * so the engine's own snapshots are the history. Videos TikTok did not see the
 * engine post are read only with `OUTSIDE_POSTS=true` (off by default).
 * https://developers.tiktok.com/docs/en/tiktok-api-v2-video-list (read 2026-12-27)
 */
export class TikTokAdapter implements PlatformAdapter {
  readonly platform = 'tiktok' as const
  private readonly client: TikTokClient
  readonly refreshBeforeMs = 10 * 60_000

  constructor(private readonly options: TikTokOptions & { redirectUri?: string } = {}) {
    this.client = new TikTokClient(options)
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    const url = new URL('https://www.tiktok.com/v2/auth/authorize/')
    url.searchParams.set('client_key', app.externalAppId)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('redirect_uri', this.redirectUri())
    url.searchParams.set('state', state)
    url.searchParams.set('scope', (app.settings.scopes ?? defaultTikTokScopes).join(','))
    return url.href
  }

  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    let token: z.infer<typeof tokenSchema>
    try {
      const payload: unknown = await this.client.request('POST', '/v2/oauth/token/', { form: {
        client_key: app.externalAppId, client_secret: app.secret, code, grant_type: 'authorization_code', redirect_uri: this.redirectUri() } })
      const parsed = tokenSchema.safeParse(payload)
      if (!parsed.success) {
        // A login refusal carried in a 200 answer (`{ error: 'invalid_grant' }`) is still an invalid state.
        const said = oauthError(payload)
        if (said) throw invalid('invalid_state', 'TikTok refused the authorization code')
        throw new Error('TikTok answered the login with no token')
      }
      token = parsed.data
    } catch (error) {
      if (error instanceof TikTokError && error.failure.kind === 'http' && error.failure.status < 500) {
        throw invalid('invalid_state', 'TikTok refused the authorization code')
      }
      throw error
    }
    // `username` needs the `user.info.profile` scope, which this app does not ask for: the display name only.
    const user = await this.readUser(token.access_token, 'open_id,display_name,avatar_url').catch((error: unknown) => mapError(error))
    const expiresAt = new Date(Date.now() + token.expires_in * 1000)
    const scopes = token.scope?.split(',').map(scope => scope.trim()).filter(Boolean)
    const externalId = user.open_id || token.open_id
    return [{ kind: tiktokDisplayKind, externalId, name: user.display_name || 'TikTok', token: token.access_token,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}), tokenExpiresAt: expiresAt,
      access: { expiresAt, dataAccessExpiresAt: null }, ...(scopes?.length ? { grantedScopes: scopes } : {}) }]
  }

  /**
   * TikTok's token grant lasts 2 hours (`expires_in` 7200) and its refresh
   * token 180 days (`refresh_expires_in` 15552000): https://developers.tiktok.com/docs/en/display-api-get-started
   * (read 2026-12-27). Only `invalid_grant` means the grant died and needs a new
   * login; a wrong secret or a TikTok outage must keep the account connected.
   */
  async refreshCredential(app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential> {
    if (!credential.refreshToken) throw new ReauthRequired('The TikTok grant has no refresh token')
    let payload: unknown
    try {
      payload = await this.client.request('POST', '/v2/oauth/token/', { form: {
        client_key: app.externalAppId, client_secret: app.secret, grant_type: 'refresh_token', refresh_token: credential.refreshToken } })
    } catch (error) {
      if (error instanceof TikTokError && error.failure.kind === 'http' && error.failure.code === 'invalid_grant') {
        throw new ReauthRequired(`TikTok refused the refresh token: ${error.failure.message}`)
      }
      throw error
    }
    const parsed = tokenSchema.safeParse(payload)
    if (!parsed.success) {
      const refusedAnswer = oauthError(payload)
      if (refusedAnswer?.code === 'invalid_grant') throw new ReauthRequired(`TikTok refused the refresh token: ${refusedAnswer.message || refusedAnswer.code}`)
      throw new Error('TikTok answered the refresh with no token')
    }
    const token = parsed.data
    const expiresAt = new Date(Date.now() + token.expires_in * 1000)
    const scopes = token.scope?.split(',').map(scope => scope.trim()).filter(Boolean)
    const refreshToken = token.refresh_token ?? credential.refreshToken
    return { accessToken: token.access_token, ...(refreshToken ? { refreshToken } : {}),
      expiresAt, access: { expiresAt, dataAccessExpiresAt: null }, ...(scopes?.length ? { grantedScopes: scopes } : {}) }
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string, spendCall?: () => void }) {
    await this.readUser(input.token, 'open_id').catch((error: unknown) => mapError(error))
  }

  private async readUser(token: string, fields: string) {
    const payload = await this.client.request('GET', '/v2/user/info/', { token, query: { fields } })
    const error = apiError(payload)
    if (error) refused(error.code, error.message)
    return userInfoSchema.parse(payload).data.user
  }

  async accountMetrics(_app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    const user = await this.readUser(input.token, 'open_id,follower_count,following_count,video_count').catch((error: unknown) => mapError(error))
    const values: Partial<Record<ChannelMetricName, number>> = {}
    if (user.follower_count != null) values.followers = user.follower_count
    if (user.following_count != null) values.following = user.following_count
    if (user.video_count != null) values.posts = user.video_count
    const unavailable: ChannelMetricName[] = []
    if (values.followers === undefined) unavailable.push('followers')
    if (values.following === undefined) unavailable.push('following')
    if (values.posts === undefined) unavailable.push('posts')
    // The Display API gives no account-wide views or reach.
    unavailable.push('views', 'reach', 'profileViews', 'totalViews')
    return { values, unavailable }
  }

  readPermissions(): ReadPermissions {
    return { statistics: ['user.info.stats', 'video.list'] }
  }

  /** The video's own numbers, read by ID; the engine's snapshots keep their history. */
  async metrics(_app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    const fields = 'id,view_count,like_count,comment_count,share_count'
    const payload = await this.client.request('POST', '/v2/video/query/', { token: input.token, query: { fields },
      json: { filters: { video_ids: [input.externalId] } } }).catch((error: unknown) => mapError(error))
    const error = apiError(payload)
    if (error) {
      if (error.code === 'video_not_found' || error.code === 'video_id_not_found') throw new PostGone(`TikTok does not find the video: ${error.message}`)
      refused(error.code, error.message)
    }
    const video = videoQuerySchema.parse(payload).data.videos.find(item => item.id === input.externalId)
    if (!video) throw new PostGone('TikTok does not find the video')
    const values: Partial<Record<MetricName, number>> = {}
    if (video.view_count != null) values.views = video.view_count
    if (video.like_count != null) values.likes = video.like_count
    if (video.comment_count != null) values.comments = video.comment_count
    if (video.share_count != null) values.shares = video.share_count
    const unavailable = (['views', 'likes', 'comments', 'shares'] satisfies MetricName[]).filter(name => !(name in values))
    return { values, unavailable }
  }

  /** Every page of `/v2/video/list/` (20 a page), newest first. Each request after the first spends a call. */
  private async listVideos(token: string, spendCall?: () => void) {
    const videos: PlatformPost[] = []
    let cursor: number | undefined
    const fields = 'id,title,video_description,share_url,create_time'
    for (let page = 0; page < maxVideoPages; page++) {
      // The account's own info was the read already paid for; every page spends a call.
      spendCall?.()
      const payload = await this.client.request('POST', '/v2/video/list/', { token, query: { fields },
        json: { max_count: videosPerPage, ...(cursor === undefined ? {} : { cursor }) } })
      const error = apiError(payload)
      if (error) refused(error.code, error.message)
      const parsed = videoListSchema.parse(payload)
      for (const video of parsed.data.videos) {
        const createdAt = video.create_time ? new Date(video.create_time * 1000) : null
        videos.push({ externalId: video.id, type: 'video', text: clipText(video.title || video.video_description || null),
          url: httpsUrl(video.share_url), publishedAt: createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : null })
      }
      if (!parsed.data.has_more || parsed.data.cursor === undefined || parsed.data.cursor === null) break
      cursor = parsed.data.cursor
    }
    return videos
  }

  async accountActivity(_app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    const user = await this.readUser(input.token, 'open_id,display_name,avatar_url').catch((error: unknown) => mapError(error))
    const posts = await this.listVideos(input.token, input.spendCall).catch((error: unknown) => mapError(error))
    return {
      profile: { name: user.display_name ?? null, username: null, description: null, website: null, category: null,
        pictureUrl: httpsUrl(user.avatar_url) },
      posts,
    }
  }

  limits(): ChannelLimits {
    return { maxLength, maxMedia }
  }

  /** A read-only channel: a post queued to it is refused now, as WhatsApp's adapter does, not when it is due. */
  validateSettings(kind: ChannelKind) {
    if (kind !== tiktokDisplayKind) throw invalid('unsupported_channel', 'Not a TikTok Display API channel')
    throw invalid('unsupported_channel', 'A TikTok statistics channel (Display API) does not publish: post from the TikTok browser channel')
  }

  /** Posts come from the TikTok browser channel (`tiktok_account`); this one reads the account's numbers. */
  async publish(): Promise<PublishOutcome> {
    return { kind: 'failed', retryable: false, code: 'unsupported_channel',
      detail: 'A TikTok statistics channel (Display API) does not publish: post from the TikTok browser channel' }
  }

  async reconcile(): Promise<ReconcileOutcome> {
    return { kind: 'ambiguous', detail: 'TikTok Display API channels do not publish' }
  }

  async responses(): Promise<ResponsesResult> {
    return { kind: 'unavailable', reason: 'TikTok Display API reads numbers and videos; comments are read from the TikTok browser channel' }
  }

  private redirectUri() {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'TikTok login is not configured on this engine')
    return this.options.redirectUri
  }
}

/** TikTok through both ways in: `tiktok_display` over the Display API, `tiktok_account` in the browser. */
export function withBrowser(api: TikTokAdapter, browser: PlatformAdapter): PlatformAdapter {
  const of = (kind: ChannelKind): PlatformAdapter => kind === tiktokDisplayKind ? api : browser
  return {
    platform: 'tiktok',
    authorizeUrl: (app, state) => api.authorizeUrl(app, state),
    finishConnect: (app, code) => api.finishConnect(app, code),
    checkCredential: (app, input) => api.checkCredential(app, input),
    refreshCredential: (app, credential) => api.refreshCredential(app, credential),
    limits: kind => of(kind).limits(kind),
    validateSettings: (kind, ...rest) => of(kind).validateSettings(kind, ...rest),
    publish: (app, input) => of(input.channel.kind).publish(app, input),
    reconcile: (app, input) => of(input.channel.kind).reconcile(app, input),
    metrics: (app, input) => api.metrics!(app, input),
    accountMetrics: (app, input) => api.accountMetrics!(app, input),
    accountActivity: (app, input) => of(input.channel.kind).accountActivity!(app, input),
    responses: (app, input) => of(input.channel.kind) === api ? api.responses!() : browser.responses!(app, input),
    replyRules: kind => browser.replyRules ? browser.replyRules(kind) : null,
    reply: (app, input) => browser.reply!(app, input),
    findReply: (app, input) => browser.findReply!(app, input),
    messageRules: kind => browser.messageRules ? browser.messageRules(kind) : null,
    conversations: (app, input) => browser.conversations!(app, input),
    conversationMessages: (app, input) => browser.conversationMessages!(app, input),
    sendMessage: (app, input) => browser.sendMessage!(app, input),
    findMessage: (app, input) => browser.findMessage!(app, input),
  }
}
