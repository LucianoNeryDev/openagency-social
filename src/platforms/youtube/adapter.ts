import { z } from 'zod'
import type { ChannelKind, ChannelMetricName, ChannelMetricValues, DayMetricName, DayMetricValues, MetricName, MetricValues } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import { checkFormat, formatOf, formatsOf } from '../formats.js'
import { mediaFileBytes } from '../../media.js'
import {
  AttemptClosedError, HistoryCursorExpired, historyPageSize, PostGone, postLabels, RateLimited, ReauthRequired, type AccountActivityInput, type AccountActivityResult, type AccountMetricsInput, type AccountMetricsResult, type ChannelProfile, type ChannelTarget,
  type AudienceGroup, type AudiencePart, type PlatformAudience, type PlatformPost, type ChannelCredential, type ChannelLimits, type ConnectedAccount,
  type CommentInput, type CommentOutcome, type DeletePostInput, type DeletePostOutcome, type PostChangeRules, type EditPostInput, type EditPostOutcome, type DeleteReplyInput, type DeleteReplyOutcome, type EditReplyInput, type EditReplyOutcome, type FindReplyInput, type FindReplyOutcome, type HideCommentInput, type HideCommentOutcome, type MediaFile, type MediaInfo, type MetricsInput, type MetricsResult, type PlatformAdapter, type PlatformResponse,
  type PublishInput, type PublishOutcome, type ReconcileInput, type ReconcileOutcome, type ReplyInput, type ReplyOutcome, type ReadPermissions, type ResolvedProviderApp,
  type PostHistoryInput, type PostHistoryResult, type PostTotals, type PostTotalsInput, type ResponsesInput, type ResponsesResult,
} from '../types.js'
import { pickOwnReply, type ReplyCandidate } from '../reply-match.js'
import { pacificDay, youtubeWriteUnits, type ReserveUnits } from '../../budget.js'
import { log } from '../../log.js'
import { GoogleClient, GoogleError, type Stopwatch } from './google.js'
import { checkVideo, h264, hevc, type VideoRules } from '../video.js'
import { activityPostsPerRead, clipText } from '../activity.js'

/** `youtube.force-ssl` lets the channel reply to comments. */
export const youtubeReplyScope = 'https://www.googleapis.com/auth/youtube.force-ssl'
/**
 * YouTube Analytics reports (`reports.query`) need both `youtube.readonly` and
 * `yt-analytics.readonly`; the Data API scopes alone are refused with
 * `insufficientPermissions` (https://developers.google.com/youtube/analytics/reference/reports/query,
 * read 2026-12-27). Not one of `neededScopes`: a channel connected without it still uploads and posts.
 */
export const youtubeAnalyticsScope = 'https://www.googleapis.com/auth/yt-analytics.readonly'
export const defaultYoutubeScopes = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly', youtubeAnalyticsScope, youtubeReplyScope]

const googleScope = (name: string) => `https://www.googleapis.com/auth/${name}`
/**
 * What a channel cannot do without: publish videos and read itself, each with
 * any of the scopes Google takes for `videos.insert` and `channels.list`
 * (https://developers.google.com/youtube/v3/docs/videos/insert, read 2026-12-27).
 */
const neededScopes = [
  ['youtube.upload', 'youtube.force-ssl', 'youtube', 'youtubepartner'],
  ['youtube.readonly', 'youtube.force-ssl', 'youtube', 'youtubepartner'],
].map(names => names.map(googleScope))

const api = 'https://www.googleapis.com/youtube/v3'
/** YouTube Analytics reports: complete days only, in the Pacific day the quota resets on. */
const analyticsApi = 'https://youtubeanalytics.googleapis.com/v2/reports'
const tokenUrl = 'https://oauth2.googleapis.com/token'
const uploadUrl = 'https://www.googleapis.com/upload/youtube/v3/videos'
/**
 * YouTube takes uploads up to 256 GB or 12 hours (https://support.google.com/youtube/answer/71673;
 * the engine stores at most 1 GB) and recommends H.264 in MP4
 * (https://support.google.com/youtube/answer/1722171, read 2026-11-26). Any
 * common codec is processed: H.264, HEVC, AV1, VP9 and VP8, MPEG-4 Part 2 and
 * ProRes; the sound track is not checked. A square or vertical video up to
 * three minutes becomes a Short (https://support.google.com/youtube/answer/15424877);
 * a longer one is an ordinary video. Channels that are not verified are held
 * to 15 minutes, which the API does not tell before the upload.
 */
export const youtubeVideoRules: VideoRules = {
  platform: 'YouTube', maxBytes: 256 * 1024 ** 3, maxMs: 12 * 3_600_000,
  videoCodecs: new Set([...h264, ...hevc, 'av01', 'vp09', 'vp08', 'mp4v', 'apch', 'apcn', 'apcs', 'apco', 'ap4h', 'ap4x']),
}
/**
 * A Short is a square or vertical video up to three minutes
 * (https://support.google.com/youtube/answer/15424877, read 2026-12-14);
 * YouTube itself decides from the video, which is uploaded the same way.
 */
export const shortMaxMs = 180_000
/** YouTube rejects angle brackets in titles and descriptions. */
const plain = (value: string) => !/[<>]/.test(value)
/** The length of a video's tags as YouTube counts it: the commas between them, and quotation marks around one with a space. */
const tagsLength = (tags: string[]) => tags.reduce((total, tag) => total + tag.length + (/\s/.test(tag) ? 2 : 0), Math.max(0, tags.length - 1))

function checkDescription(content: string) {
  if (!plain(content) || Buffer.byteLength(content) > 5_000) throw invalid('content_too_long', 'YouTube descriptions are up to 5,000 bytes, without < or >')
}

export const youtubeSettingsSchema = z.strictObject({
  // `short` asks for a Short: the video must be vertical or square and at most three minutes. `video` (or none) takes any video.
  format: z.enum(['video', 'short']).optional(),
  title: z.string().trim().min(1).max(400).refine(title => Array.from(title).length <= 100, 'title too long').refine(plain, 'no angle brackets'),
  privacy: z.enum(['public', 'unlisted', 'private']).default('public'),
  madeForKids: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(100).refine(plain)).max(30).refine(tags => tagsLength(tags) <= 500, 'tags too long').default([]),
  // YouTube's video category, for example 20 (Gaming) or 1 (Film & Animation).
  categoryId: z.string().regex(/^\d{1,3}$/).optional(),
  // Altered or synthetic content that looks realistic. `aiGenerated` is its name on every platform (docs/api.md#ai-and-paid-partnership-labels).
  containsSyntheticMedia: z.boolean().optional(),
  aiGenerated: z.boolean().optional(),
  // Paid for by a brand: YouTube's "Includes paid promotion".
  paidPartnership: z.boolean().optional(),
  // Whether YouTube tells the channel's subscribers about the new video; left out, it does.
  notifySubscribers: z.boolean().optional(),
})

// `scope`: the granted scopes, space-delimited, in the code exchange and in renewals.
// `refresh_token_expires_in`: Google sets it when the refresh token itself ends (time-based access); absent, it does not end by time.
const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive(), refresh_token: z.string().min(1).optional(),
  scope: z.string().max(4_000).optional(), refresh_token_expires_in: z.number().int().positive().optional() })
const refreshTokenEnd = (seconds: number | undefined) => seconds ? new Date(Date.now() + seconds * 1000) : null
const scopesOf = (scope: string | undefined) => scope === undefined ? {} : { grantedScopes: scope.split(' ').filter(Boolean) }
const channelListSchema = z.object({ items: z.array(z.object({
  id: z.string().regex(/^UC[\w-]{22}$/),
  snippet: z.object({ title: z.string().max(1000) }).optional(),
  contentDetails: z.object({ relatedPlaylists: z.object({ uploads: z.string() }) }).optional(),
})).max(50).default([]) })
const videoSchema = z.object({ id: z.string().regex(/^[\w-]{6,20}$/) })
// The Data API returns counts as decimal strings; hidden counts are omitted.
const statisticSchema = z.string().regex(/^\d{1,15}$/).transform(Number).optional()
const statisticsSchema = z.object({ items: z.array(z.object({ id: z.string(), statistics: z.object({
  viewCount: statisticSchema, likeCount: statisticSchema, commentCount: statisticSchema,
}).optional() })).max(1) })
/** As many videos as were asked for; the ones that are gone are left out. */
const videoTotalsSchema = z.object({ items: z.array(z.object({ id: z.string(),
  snippet: z.object({ title: z.string().optional().nullable() }).optional(),
  status: z.object({ privacyStatus: z.enum(['public', 'unlisted', 'private']).optional() }).optional(),
  statistics: z.object({ viewCount: statisticSchema, likeCount: statisticSchema, commentCount: statisticSchema }).optional(),
})).max(historyPageSize).default([]) })
const channelStatisticsSchema = z.object({ items: z.array(z.object({ statistics: z.object({
  viewCount: statisticSchema, subscriberCount: statisticSchema, hiddenSubscriberCount: z.boolean().optional(), videoCount: statisticSchema,
}).optional() })).max(1).default([]) })
const optionalText = z.string().optional().nullable()
/** A video's snippet with everything an update of it can write (`editPost`); what else it says is left out. */
const videoSnippetSchema = z.object({ items: z.array(z.object({ id: z.string(), snippet: z.object({
  channelId: z.string(), title: z.string(), categoryId: z.string(), tags: z.array(z.string()).optional(),
  defaultLanguage: z.string().optional(), defaultAudioLanguage: z.string().optional(),
}) })).max(50) })
const thumbnailSchema = z.object({ url: optionalText }).optional()
const channelProfileSchema = z.object({ items: z.array(z.object({
  snippet: z.object({ title: optionalText, description: optionalText, customUrl: optionalText,
    thumbnails: z.object({ high: thumbnailSchema, medium: thumbnailSchema, default: thumbnailSchema }).optional() }).optional(),
  contentDetails: z.object({ relatedPlaylists: z.object({ uploads: optionalText }).optional() }).optional(),
})).max(1).default([]) })
const uploadsSchema = z.object({ nextPageToken: z.string().max(1_000).optional(), items: z.array(z.object({
  snippet: z.object({ title: optionalText, publishedAt: optionalText }).optional(),
  contentDetails: z.object({ videoId: z.string().min(1).max(100), videoPublishedAt: optionalText }),
  status: z.object({ privacyStatus: z.enum(['public', 'unlisted', 'private']).optional() }).optional(),
})).default([]) })
const commentSnippetSchema = z.object({
  authorDisplayName: z.string().optional(),
  // Only compared with the channel's own ID; never stored.
  authorChannelId: z.object({ value: z.string().max(200).optional() }).optional(),
  textDisplay: z.string().optional(),
  // Returned only to the comment's author.
  textOriginal: z.string().optional(),
  likeCount: z.number().int().nonnegative().optional(),
  publishedAt: z.string().max(40),
})
const commentSchema = z.object({ id: z.string().min(1).max(200), snippet: commentSnippetSchema })
const commentThreadsSchema = z.object({
  nextPageToken: z.string().max(1_000).optional(),
  items: z.array(z.object({
    // `canReply` sits on the thread's snippet (CommentThread.snippet), not on the comment itself.
    snippet: z.object({ topLevelComment: commentSchema, totalReplyCount: z.number().int().nonnegative().optional(), canReply: z.boolean().optional() }),
    replies: z.object({ comments: z.array(commentSchema.extend({ snippet: commentSnippetSchema.extend({ parentId: z.string().max(200).optional() }) })).max(100) }).optional(),
  })).max(100).default([]),
})
const repliesSchema = z.object({ nextPageToken: z.string().max(1_000).optional(), items: z.array(commentSchema).max(100).default([]) })
const playlistSchema = z.object({ items: z.array(z.object({ snippet: z.object({
  title: z.string(), publishedAt: z.string().optional(), resourceId: z.object({ videoId: z.string() }),
}) })).max(50).default([]) })
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
// Analytics columns are named: the rows are read by header name, never by position. `rows` is absent when there are none.
const analyticsSchema = z.object({
  columnHeaders: z.array(z.object({ name: z.string().min(1).max(100) })).max(20),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))).max(400).default([]),
})
/** The Analytics metric column, the day metric it becomes, and what one unit is worth in seconds (estimatedMinutesWatched is minutes). */
const analyticsMetrics: Record<string, { metric: DayMetricName, seconds?: number }> = {
  views: { metric: 'views' }, likes: { metric: 'likes' }, comments: { metric: 'comments' }, shares: { metric: 'shares' },
  estimatedMinutesWatched: { metric: 'watchTimeSeconds', seconds: 60 }, averageViewDuration: { metric: 'avgViewDurationSeconds' },
  // The share of each video people watched on average (0-100) and the subscribers it brought.
  averageViewPercentage: { metric: 'averageViewPercentage' }, subscribersGained: { metric: 'subscribersGained' },
}

/** How far back who watched the channel is read. */
const audienceDays = 90

/** Refuses a video YouTube would not make a Short: wider than tall, or longer than three minutes. What the file does not say is let through. */
function checkShort(video: MediaInfo) {
  if (video.width && video.height && video.width > video.height) throw invalid('aspect_ratio', 'A YouTube Short is vertical or square')
  if (video.durationMs != null && video.durationMs > shortMaxMs) throw invalid('video_too_long', 'A YouTube Short is at most three minutes long', { maxMs: shortMaxMs })
}

/** Thumbnails.set takes images up to 2 MB. */
const maxThumbnailBytes = 2 * 1024 * 1024
/** About 300 comments per read: three pages of 100 threads, with the replies YouTube includes. */
const commentPages = 3
const maxResponsesPerRead = 300
/** Retry, rather than fail, when the project's daily quota or rate runs out. */
const rateReasons = new Set(['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded'])
/** The grant itself is refused: a new login is needed. Other 403s are about this one action or channel. */
const authReasons = new Set(['authError'])
const permissionReasons = new Set(['insufficientPermissions', 'forbidden', 'youtubeSignupRequired'])

/**
 * YouTube channels through the Data API v3: one MP4 per post, uploaded in a
 * resumable session. Only the upload's last request creates the video, so
 * only it can be uncertain; and the session itself says whether it finished.
 */
export class YoutubeAdapter implements PlatformAdapter {
  readonly platform = 'youtube' as const
  // Google access tokens last an hour.
  readonly refreshBeforeMs = 10 * 60_000
  private readonly google: GoogleClient

  /** `reserve`: YouTube's daily read share (src/budget.ts); only the upload-status probe is sent without it. `stopwatch`: in tests only. */
  constructor(private readonly options: { redirectUri?: string, fetch?: typeof fetch, uploadTimeoutMs?: number, reserve: ReserveUnits, stopwatch?: Stopwatch }) {
    this.google = new GoogleClient(options)
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'YouTube login is not configured on this engine')
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.options.redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', (app.settings.scopes ?? defaultYoutubeScopes).join(' '))
    // A refresh token is only issued with offline access and fresh consent.
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
    url.searchParams.set('include_granted_scopes', 'true')
    url.searchParams.set('state', state)
    return url.href
  }

  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'YouTube login is not configured on this engine')
    const token = tokenSchema.parse((await this.google.request('POST', tokenUrl, { app, form: {
      code, client_id: app.externalAppId, client_secret: app.secret, redirect_uri: this.options.redirectUri, grant_type: 'authorization_code',
    } })).payload)
    if (!token.refresh_token) throw invalid('invalid_state', 'Google did not grant offline access; connect again')
    // The person approves each permission on its own (https://developers.google.com/identity/protocols/oauth2/resources/granular-permissions)
    // and Google comes back all the same. Without these the channel could not be found, or would connect and refuse every post.
    // A provider app that asks for less on purpose misses nothing.
    const asked = app.settings.scopes ?? defaultYoutubeScopes
    const granted = token.scope?.split(' ')
    const has = (scopes: string[], accepted: string[]) => accepted.some(scope => scopes.includes(scope))
    if (granted && neededScopes.some(accepted => has(asked, accepted) && !has(granted, accepted))) {
      throw invalid('missing_permission', 'Google was not given every permission asked for; connect again and approve them all')
    }
    // Google's own quota refusal is a limit like the share's (src/channels.ts answers both with a restart).
    const { items } = channelListSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/channels`, { app, token: token.access_token,
      query: { part: 'snippet', mine: 'true', maxResults: '50' } }).catch((error: unknown) => {
      // A Google account that has no YouTube channel: nothing to connect, not a refused login.
      if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.reason === 'youtubeSignupRequired') return { payload: { items: [] } }
      throw error
    }))).payload)
    const expiresAt = new Date(Date.now() + token.expires_in * 1000)
    return items.map(item => ({ kind: 'youtube_channel' as const, externalId: item.id, name: item.snippet?.title ?? item.id,
      token: token.access_token, refreshToken: token.refresh_token, tokenExpiresAt: expiresAt, ...scopesOf(token.scope),
      access: { expiresAt: refreshTokenEnd(token.refresh_token_expires_in), dataAccessExpiresAt: null } }))
  }

  /**
   * Revokes the grant at Google (https://oauth2.googleapis.com/revoke, docs:
   * https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke):
   * the refresh token when there is one, so the access token goes with it.
   * Google asks for `token` alone in the form body; the app is passed only for
   * the quota row (0 units), so a missing app secret never stops a revocation.
   * A token Google already forgot (invalid_token) counts as revoked; any other
   * failure is thrown for the caller to log.
   */
  async revoke(app: ResolvedProviderApp | null, credential: ChannelCredential): Promise<void> {
    const token = credential.refreshToken ?? credential.accessToken
    try {
      await this.google.request('POST', 'https://oauth2.googleapis.com/revoke', { app, form: { token } })
    } catch (error) {
      if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.reason === 'invalid_token') return
      throw error
    }
  }

  async refreshCredential(app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential> {
    if (!credential.refreshToken) throw new ReauthRequired('No refresh token stored')
    try {
      const token = tokenSchema.parse((await this.google.request('POST', tokenUrl, { app, form: {
        client_id: app.externalAppId, client_secret: app.secret, refresh_token: credential.refreshToken, grant_type: 'refresh_token',
      } })).payload)
      return { accessToken: token.access_token, ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
        expiresAt: new Date(Date.now() + token.expires_in * 1000), ...scopesOf(token.scope),
        // Only a renewal that says when the refresh token ends changes what is known; otherwise the connect's answer stands.
        ...(token.refresh_token_expires_in ? { access: { expiresAt: refreshTokenEnd(token.refresh_token_expires_in), dataAccessExpiresAt: null } } : {}) }
    } catch (error) {
      if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.reason === 'invalid_grant') throw new ReauthRequired('Google refused the refresh token')
      throw error
    }
  }

  limits(): ChannelLimits {
    // The description, in UTF-8 bytes as the Data API counts it; a thumbnail may follow the video.
    return { maxLength: 5_000, maxMedia: 2, lengthUnit: 'bytes', titleMaxLength: 100, showsAudience: true, choosesNotification: true, labels: postLabels, ...formatsOf('youtube_channel') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
    if (kind !== 'youtube_channel') throw invalid('unsupported_channel', 'Not a YouTube channel')
    checkFormat(kind, settings)
    if (!youtubeSettingsSchema.safeParse(settings).success) throw invalid('invalid_settings', 'YouTube needs a title of up to 100 characters, without < or >')
    if (!media.length || media[0]!.mimeType !== 'video/mp4' || media.length > 2 || (media[1] && media[1].mimeType === 'video/mp4')) {
      throw invalid('unsupported_media', 'A YouTube post is one MP4 video, optionally followed by a JPEG or PNG thumbnail')
    }
    checkVideo(media[0]!, youtubeVideoRules)
    if (formatOf(settings) === 'short') checkShort(media[0]!)
    if (media[1] && media[1].sizeBytes > maxThumbnailBytes) throw invalid('unsupported_media', 'YouTube thumbnails may be up to 2 MB')
    if (content !== undefined) checkDescription(content)
  }

  async publish(app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    const settings = youtubeSettingsSchema.parse(input.settings)
    const [video, thumbnail] = input.media
    if (!video || video.mimeType !== 'video/mp4') return { kind: 'failed', retryable: false, code: 'media_required', detail: 'YouTube posts need one MP4 video' }
    // The thumbnail is charged to the daily share (thumbnails.set, 50 units): a post whose thumbnail the share cannot take now waits, before anything is sent.
    if (thumbnail) {
      try {
        await this.google.checkShare(app, youtubeWriteUnits, 'the thumbnail')
      } catch (error) {
        return classify(error, false)
      }
    }

    const synthetic = settings.aiGenerated || settings.containsSyntheticMedia
    // Opening the session creates nothing.
    let session: string
    try {
      const opened = await this.google.request('POST', uploadUrl, {
        app, token: input.token, query: { uploadType: 'resumable', part: settings.paidPartnership ? 'snippet,status,paidProductPlacementDetails' : 'snippet,status',
          ...(settings.notifySubscribers === false ? { notifySubscribers: 'false' } : {}) },
        headers: { 'X-Upload-Content-Type': video.mimeType, 'X-Upload-Content-Length': String(video.sizeBytes) },
        json: {
          snippet: { title: settings.title, description: input.content, ...(settings.tags.length ? { tags: settings.tags } : {}),
            ...(settings.categoryId ? { categoryId: settings.categoryId } : {}) },
          status: { privacyStatus: settings.privacy, selfDeclaredMadeForKids: settings.madeForKids,
            ...(synthetic === undefined ? {} : { containsSyntheticMedia: synthetic }) },
          ...(settings.paidPartnership ? { paidProductPlacementDetails: { hasPaidProductPlacement: true } } : {}),
        },
      })
      const location = opened.headers.get('location')
      if (!location) return { kind: 'failed', retryable: true, code: 'no_upload_session', detail: 'YouTube returned no upload session' }
      session = location
    } catch (error) {
      return classify(error, false)
    }

    let created: z.infer<typeof videoSchema>
    try {
      // One request per stored chunk, so a long video stays out of memory.
      let sent = 0
      let last: unknown
      for await (const chunk of video.chunks()) {
        // Stays inside the sweeper's window: each chunk times out first.
        await input.heartbeat?.()
        // The last chunk completes the upload, and that creates the video.
        if (sent + chunk.length >= video.sizeBytes) await input.beforeVisible?.()
        const reply = await this.google.request('PUT', session, { app, token: input.token, bytes: { data: chunk, type: video.mimeType }, accept: [308],
          headers: { 'Content-Range': `bytes ${sent}-${sent + chunk.length - 1}/${video.sizeBytes}` }, timeoutMs: this.options.uploadTimeoutMs ?? 8 * 60_000 })
        sent += chunk.length
        if (reply.status === 308 && reply.headers.get('range') !== `bytes=0-${sent - 1}`) throw new GoogleError({ kind: 'lost' }, 'YouTube did not keep the whole chunk')
        last = reply.payload
      }
      created = videoSchema.parse(last)
    } catch (error) {
      if (error instanceof AttemptClosedError) throw error
      if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.status < 500) return classify(error, false)
      // The session knows whether the upload completed.
      const settled = await this.sessionState(session, input.token, video)
      if (settled) return settled
      return classify(error, true)
    }

    await this.setThumbnail(app, created.id, thumbnail, input.token)
    return { kind: 'published', externalId: created.id, url: `https://youtu.be/${created.id}` }
  }

  /** Reads an upload session after a lost response: a finished video, a definite non-upload, or null when unknown. */
  private async sessionState(session: string, token: string, video: MediaFile): Promise<PublishOutcome | null> {
    try {
      const status = await this.google.probeUpload(session, token, video.sizeBytes)
      if (status.status === 308) return { kind: 'failed', retryable: true, code: 'upload_incomplete', detail: 'The upload did not finish; nothing was published' }
      const parsed = videoSchema.safeParse(status.payload)
      return parsed.success ? { kind: 'published', externalId: parsed.data.id, url: `https://youtu.be/${parsed.data.id}` } : null
    } catch {
      return null
    }
  }

  /**
   * Best effort: custom thumbnails need a verified channel, and the video
   * exists either way. Its 50 units are reserved as it is sent; the share
   * was checked before the upload, so it is refused here only when the
   * share ran out (or the day closed) during the upload.
   */
  private async setThumbnail(app: ResolvedProviderApp | null, videoId: string, thumbnail: MediaFile | undefined, token: string) {
    if (!thumbnail) return
    await mediaFileBytes(thumbnail).then(data => this.google.request('POST', 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set', {
      app, token, query: { videoId }, bytes: { data, type: thumbnail.mimeType },
    })).catch((error: unknown) => {
      if (error instanceof RateLimited) log('warn', 'youtube thumbnail not set: the daily share refused it after the upload', { videoId })
    })
  }

  async checkCredential(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }) {
    await guardQuota(() => this.google.request('GET', `${api}/channels`, { app, token: input.token, query: { part: 'id', id: input.channel.externalId } }))
  }

  async reconcile(app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    const settings = youtubeSettingsSchema.parse(input.settings)
    const { items } = channelListSchema.parse((await this.google.request('GET', `${api}/channels`, { app, token: input.token,
      query: { part: 'contentDetails', id: input.channel.externalId } })).payload)
    const uploads = items[0]?.contentDetails?.relatedPlaylists.uploads
    if (!uploads) return { kind: 'ambiguous', detail: 'The channel has no uploads playlist' }
    const recent = playlistSchema.parse((await this.google.request('GET', `${api}/playlistItems`, { app, token: input.token,
      query: { part: 'snippet', playlistId: uploads, maxResults: '50' } })).payload)
    const matches = recent.items.map(item => item.snippet).filter(item => item.title === settings.title
      && !input.excludeExternalIds.includes(item.resourceId.videoId)
      && (item.publishedAt === undefined || Date.parse(item.publishedAt) >= input.since.getTime()))
    if (matches.length === 1) return { kind: 'published', externalId: matches[0]!.resourceId.videoId, url: `https://youtu.be/${matches[0]!.resourceId.videoId}` }
    if (matches.length === 0) return { kind: 'not_found' }
    return { kind: 'ambiguous', detail: `${matches.length} videos match the title` }
  }

  /** Counts and comments come with `youtube.readonly`, which no channel is connected without; the days and the audience do not. */
  readPermissions(): ReadPermissions {
    return { statistics: [youtubeAnalyticsScope] }
  }

  /** View, like and comment counts from the Data API; `youtube.readonly` is enough. The Analytics day rows are read after, and never fail these. */
  async metrics(app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    const { items } = statisticsSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/videos`, { app, token: input.token,
      query: { part: 'statistics', id: input.externalId } }))).payload)
    const statistics = items[0]?.statistics
    // Its owner is told of a private, unlisted or blocked video too: an empty list means there is none.
    if (!items.length) throw new PostGone('Video not found')
    if (!statistics) throw new Error('Video statistics missing')
    const { values, unavailable } = videoCounts(statistics)
    const days = await this.dayMetrics(app, input)
    return days === undefined ? { values, unavailable } : { values, unavailable, days }
  }

  /**
   * The video's complete day rows since `input.dayFrom`, up to yesterday
   * (today's row is partial and is read once the day is over).
   * Needs the `yt-analytics.readonly` grant beside `youtube.readonly`; a
   * refusal (400 or 403: insufficientPermissions, accessNotConfigured, its quota)
   * returns undefined instead of failing the Data API values, and the next
   * read retries. Google adds a row only for days that had activity, and
   * the rows are read by header name, never by position.
   */
  private async dayMetrics(app: ResolvedProviderApp | null, input: MetricsInput): Promise<Array<{ day: string, values: DayMetricValues }> | undefined> {
    if (!input.dayFrom) return undefined
    const today = pacificDay(new Date())
    try {
      const { columnHeaders, rows } = analyticsSchema.parse((await this.google.request('GET', analyticsApi, { app, token: input.token, query: {
        ids: 'channel==MINE', startDate: input.dayFrom, endDate: today, dimensions: 'day', filters: `video==${input.externalId}`,
        metrics: 'views,likes,comments,shares,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained',
      } })).payload)
      const columns = columnHeaders.map(header => header.name)
      const days: Array<{ day: string, values: DayMetricValues }> = []
      for (const row of rows) {
        const day = row[columns.indexOf('day')]
        if (typeof day !== 'string' || !daySchema.safeParse(day).success || day >= today) continue
        const values: DayMetricValues = {}
        for (const [column, { metric, seconds }] of Object.entries(analyticsMetrics)) {
          const value = row[columns.indexOf(column)]
          if (typeof value !== 'number' || !Number.isFinite(value)) continue
          values[metric] = seconds ? value * seconds : value
        }
        days.push({ day, values })
      }
      return days
    } catch (error) {
      log('warn', 'youtube analytics read failed; daily numbers not stored', {
        videoId: input.externalId, error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /** Subscribers, total views and video count of the channel. A hidden subscriber count is unavailable. */
  async accountMetrics(app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    const { items } = channelStatisticsSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/channels`, { app, token: input.token,
      query: { part: 'statistics', id: input.channel.externalId } }))).payload)
    const statistics = items[0]?.statistics
    if (!statistics) throw new Error('Channel not found')
    const values: ChannelMetricValues = {}
    const unavailable: ChannelMetricName[] = []
    const followers = statistics.hiddenSubscriberCount ? undefined : statistics.subscriberCount
    for (const [name, value] of [['followers', followers], ['totalViews', statistics.viewCount], ['posts', statistics.videoCount]] as const) {
      if (value === undefined) unavailable.push(name)
      else values[name] = value
    }
    return { values, unavailable }
  }

  /**
   * Who watched the channel's videos in the last 90 days, from YouTube
   * Analytics (https://developers.google.com/youtube/analytics/channel_reports,
   * read 2026-12-27): `viewerPercentage` by age and by gender, each asked alone
   * so that no percentages are added up here, and views by country. Its city
   * report is left out: the page does not say whether a city is a name or an
   * ID. No row is an empty report, so a null part.
   */
  async audience(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }): Promise<PlatformAudience | { refused: string | null }> {
    const endDate = pacificDay(new Date())
    const startDate = new Date(Date.parse(endDate) - audienceDays * 86_400_000).toISOString().slice(0, 10)
    const read = async (dimensions: string, metrics: string, unit: AudiencePart['unit'], keyOf: (value: string) => string): Promise<AudiencePart | null> => {
      const { columnHeaders, rows } = analyticsSchema.parse((await guardQuota(() => this.google.request('GET', analyticsApi, { app, token: input.token,
        query: { ids: 'channel==MINE', startDate, endDate, dimensions, metrics } }))).payload)
      const columns = columnHeaders.map(header => header.name)
      const groups = rows.flatMap((row): AudienceGroup[] => {
        const key = row[columns.indexOf(dimensions)], value = row[columns.indexOf(metrics)]
        return typeof key === 'string' && key && typeof value === 'number' && value > 0 ? [{ key: keyOf(key).slice(0, 200), value }] : []
      })
      return groups.length ? { unit, groups: groups.sort((a, b) => dimensions === 'ageGroup' ? Number.parseInt(a.key, 10) - Number.parseInt(b.key, 10) : b.value - a.value) } : null
    }
    try {
      const [ages, genders, countries] = await Promise.all([
        read('ageGroup', 'viewerPercentage', 'percent', value => value.replace(/^age/, '').replace(/-$/, '+')),
        read('gender', 'viewerPercentage', 'percent', value => value === 'female' || value === 'male' ? value : 'other'),
        read('country', 'views', 'views', value => value),
      ])
      return { of: 'viewers', days: audienceDays, ages, genders, countries, cities: null }
    } catch (error) {
      if (!(error instanceof GoogleError) || error.failure.kind !== 'http' || error.failure.status !== 403) throw error
      // Another 403 is the project's: the YouTube Analytics API is not enabled in it.
      return { refused: error.failure.reason === 'insufficientPermissions' ? youtubeAnalyticsScope : null }
    }
  }

  /**
   * Title, description, handle and picture of the channel, then its newest
   * uploads (the uploads playlist lists private and scheduled videos to the
   * owner, so an upload shows before it goes public). Two requests, a quota
   * unit each; a search would cost a hundred.
   */
  async accountActivity(app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    const { items: [item] } = channelProfileSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/channels`, { app, token: input.token,
      query: { part: 'snippet,contentDetails', id: input.channel.externalId } }))).payload)
    if (!item) throw new Error('Channel not found')
    const snippet = item.snippet
    const thumbnails = snippet?.thumbnails
    const profile: ChannelProfile = { name: snippet?.title ?? null, username: snippet?.customUrl ?? null, description: snippet?.description ?? null,
      website: null, category: null, pictureUrl: thumbnails?.high?.url ?? thumbnails?.medium?.url ?? thumbnails?.default?.url ?? null }
    const uploads = item.contentDetails?.relatedPlaylists?.uploads
    if (!uploads) return { profile, posts: [] }
    input.spendCall?.()
    const result = uploadsSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/playlistItems`, { app, token: input.token,
      query: { part: 'snippet,contentDetails,status', playlistId: uploads, maxResults: String(activityPostsPerRead) } }))).payload)
    return { profile, posts: result.items.map(uploadedVideo) }
  }

  /**
   * One page of the uploads playlist. A unit a page, and one more on the first
   * for the playlist's ID, which the cursor then carries.
   */
  async postHistory(app: ResolvedProviderApp | null, input: PostHistoryInput): Promise<PostHistoryResult> {
    const from = input.cursor === undefined ? undefined : historyCursorSchema.parse(JSON.parse(input.cursor))
    let uploads = from?.playlist
    if (!uploads) {
      const { items: [item] } = channelListSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/channels`, { app, token: input.token,
        query: { part: 'contentDetails', id: input.channel.externalId } }))).payload)
      if (!item) throw new Error('Channel not found')
      uploads = item.contentDetails?.relatedPlaylists.uploads
      if (!uploads) return { posts: [], next: null }
      input.spendCall?.()
    }
    const playlist = uploads
    try {
      const page = uploadsSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/playlistItems`, { app, token: input.token,
        query: { part: 'snippet,contentDetails,status', playlistId: playlist, maxResults: String(historyPageSize), ...(from ? { pageToken: from.page } : {}) } }))).payload)
      return { posts: page.items.map(uploadedVideo), next: page.nextPageToken ? JSON.stringify({ playlist, page: page.nextPageToken }) : null }
    } catch (error) {
      if (!(error instanceof GoogleError) || error.failure.kind !== 'http') throw error
      if (from && error.failure.reason === 'invalidPageToken') throw new HistoryCursorExpired(error.message)
      // A channel that never uploaded has the playlist's ID, but no playlist.
      if (!from && error.failure.reason === 'playlistNotFound') return { posts: [], next: null }
      throw error
    }
  }

  readonly totalsPerRead = historyPageSize

  /** Title, privacy and counts of up to fifty videos, for one unit. */
  async postTotals(app: ResolvedProviderApp | null, input: PostTotalsInput): Promise<PostTotals[]> {
    const { items } = videoTotalsSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/videos`, { app, token: input.token,
      query: { part: 'snippet,statistics,status', id: input.externalIds.join(',') } }))).payload)
    return items.map(item => ({ externalId: item.id, ...videoCounts(item.statistics ?? {}), text: clipText(item.snippet?.title),
      ...(item.status?.privacyStatus ? { privacy: item.status.privacyStatus } : {}) }))
  }

  /**
   * Newest comment threads with the replies YouTube includes (a few per
   * thread). `youtube.readonly` is enough; comments turned off or a removed
   * video are unavailable.
   */
  async responses(app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult> {
    const responses: PlatformResponse[] = []
    let pageToken: string | undefined
    for (let page = 0; page < commentPages; page++) {
      let result: z.infer<typeof commentThreadsSchema>
      try {
        result = commentThreadsSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/commentThreads`, { app, token: input.token, query: {
          part: 'snippet,replies', videoId: input.externalId, order: 'time', maxResults: '100', textFormat: 'plainText', ...(pageToken ? { pageToken } : {}),
        } }))).payload)
      } catch (error) {
        // A later page refused for the quota (the read share used up, or Google's own limit): keep what was read, and the channel pauses after it is stored.
        if (page > 0 && error instanceof RateLimited) {
          input.slowDown?.(error)
          break
        }
        const reason = page === 0 ? commentsRefusal(error) : null
        if (reason) return { kind: 'unavailable', reason }
        throw error
      }
      for (const thread of result.items) {
        const top = thread.snippet.topLevelComment
        const entries = [{ comment: top, parent: null, replyCount: thread.snippet.totalReplyCount ?? null, canReply: thread.snippet.canReply },
          ...(thread.replies?.comments ?? []).map(reply => ({ comment: reply, parent: top.id, replyCount: null, canReply: undefined as boolean | undefined }))]
        for (const { comment, parent, replyCount, canReply } of entries) {
          const publishedAt = Date.parse(comment.snippet.publishedAt)
          if (Number.isNaN(publishedAt)) continue
          responses.push({ externalId: comment.id, parentExternalId: parent, authorName: comment.snippet.authorDisplayName ?? null, authorHandle: null,
            text: comment.snippet.textDisplay ?? '', likeCount: comment.snippet.likeCount ?? null, replyCount, publishedAt: new Date(publishedAt),
            url: commentUrl(input.externalId, comment.id), fromChannel: comment.snippet.authorChannelId?.value === input.channel.externalId,
            ...(canReply === undefined ? {} : { canReply }) })
        }
      }
      pageToken = result.nextPageToken
      if (!pageToken || responses.length >= maxResponsesPerRead || !(input.morePages?.() ?? true)) break
    }
    return { kind: 'ok', responses: responses.slice(0, maxResponsesPerRead) }
  }

  replyRules(kind: ChannelKind) {
    // YouTube names `commentTextTooLong` without a number; 10,000 is the comment box's limit.
    return kind === 'youtube_channel' ? { permission: youtubeReplyScope, maxLength: 10_000 } : null
  }

  /**
   * `comments.insert` with the top-level comment as `parentId`: 50 units of the daily share, reserved before it is sent, and sent only
   * while the reply's deadline has not passed (`deadlineInMs`).
   */
  async reply(app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome> {
    let created: z.infer<typeof commentSchema>
    try {
      created = commentSchema.parse((await this.google.request('POST', `${api}/comments`, { app, token: input.token, query: { part: 'snippet' },
        json: { snippet: { parentId: input.targetExternalId, textOriginal: input.text } }, ...(input.deadlineInMs ? { deadlineInMs: input.deadlineInMs } : {}) })).payload)
    } catch (error) {
      return classifyReply(error)
    }
    return { kind: 'sent', externalId: created.id, url: commentUrl(input.postExternalId, created.id) }
  }

  /**
   * `comments.setModerationStatus`: 50 units, reserved like a reply's. Hidden is `heldForReview`, which takes the comment off the video
   * and leaves it to be shown again; never `rejected`, which YouTube does not let anyone take back.
   */
  async hideComment(app: ResolvedProviderApp | null, input: HideCommentInput): Promise<HideCommentOutcome> {
    try {
      await this.google.request('POST', `${api}/comments/setModerationStatus`, { app, token: input.token,
        query: { id: input.commentExternalId, moderationStatus: input.hidden ? 'heldForReview' : 'published' } })
    } catch (error) {
      return switchRefusal(error)
    }
    return { kind: 'done' }
  }

  postChangeRules(): PostChangeRules {
    return { formats: ['video', 'short'], permission: youtubeReplyScope }
  }

  /** `videos.delete`: 50 units, reserved like a reply's. */
  async deletePost(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    try {
      await this.google.request('DELETE', `${api}/videos`, { app, token: input.token, query: { id: input.postExternalId } })
    } catch (error) {
      // YouTube has a reason of its own for a video that is not there, apart from one that is not the channel's.
      if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.reason === 'videoNotFound') return { kind: 'done' }
      return switchRefusal(error)
    }
    return { kind: 'done' }
  }

  checkPostEdit(_kind: ChannelKind, text: { content: string, title?: string }) {
    if (text.title !== undefined && !youtubeSettingsSchema.shape.title.safeParse(text.title).success) throw invalid('invalid_settings', 'YouTube needs a title of up to 100 characters, without < or >')
    checkDescription(text.content)
  }

  /**
   * `videos.update` of the snippet, 50 units, after `videos.list` (1 unit): YouTube clears what an update leaves out, so the tags,
   * category and languages the video has now are sent back with the new title and description.
   */
  async editPost(app: ResolvedProviderApp | null, input: EditPostInput): Promise<EditPostOutcome> {
    try {
      const { items } = videoSnippetSchema.parse((await this.google.request('GET', `${api}/videos`, { app, token: input.token, query: { part: 'snippet', id: input.postExternalId } })).payload)
      const video = items.find(item => item.id === input.postExternalId)
      if (!video) return { kind: 'failed', retryable: false, code: 'post_gone', detail: 'The channel does not find the video' }
      const { channelId, ...snippet } = video.snippet
      if (channelId !== input.channel.externalId) return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'The video is not the channel\'s' }
      await this.google.request('PUT', `${api}/videos`, { app, token: input.token, query: { part: 'snippet' },
        json: { id: video.id, snippet: { ...snippet, title: input.title ?? snippet.title, description: input.content } } })
    } catch (error) {
      if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.reason === 'videoNotFound') return { kind: 'failed', retryable: false, code: 'post_gone', detail: error.message }
      return switchRefusal(error)
    }
    return { kind: 'done' }
  }

  /** `comments.delete`: 50 units, reserved like a reply's. YouTube takes it only from the comment's author. */
  async deleteReply(app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome> {
    try {
      await this.google.request('DELETE', `${api}/comments`, { app, token: input.token, query: { id: input.replyExternalId } })
    } catch (error) {
      const outcome = switchRefusal(error)
      // One reason for a comment that is not there and for one that is not the channel's.
      return error instanceof GoogleError && error.failure.kind === 'http' && error.failure.reason === 'processingFailure' && !outcome.retryable
        ? { ...outcome, code: 'comment_gone' } : outcome
    }
    return { kind: 'done' }
  }

  /**
   * `comments.update` of the text: 50 units, reserved like a reply's
   * (https://developers.google.com/youtube/v3/docs/comments/update, read 2026-12-29).
   */
  async editReply(app: ResolvedProviderApp | null, input: EditReplyInput): Promise<EditReplyOutcome> {
    try {
      await this.google.request('PUT', `${api}/comments`, { app, token: input.token, query: { part: 'snippet' },
        json: { id: input.replyExternalId, snippet: { textOriginal: input.text } } })
    } catch (error) {
      return switchRefusal(error)
    }
    return { kind: 'done' }
  }

  /**
   * An approved comment on a video the channel does not own (src/engagement.ts). First `videos.list` (1 unit) reads when the video was
   * published: gone, private or published before `publishedAfter` sends nothing (`video_gone`, `target_too_old`). Then one write of 50
   * units, reserved before it is sent like a reply's: `commentThreads.insert` for a new top-level comment, or `comments.insert` under the
   * comment a link's `lc=` names. Both need `youtube.force-ssl`, the reply permission.
   */
  async comment(app: ResolvedProviderApp | null, input: CommentInput): Promise<CommentOutcome> {
    let published: z.infer<typeof videoPublishedSchema>
    try {
      published = videoPublishedSchema.parse((await this.google.request('GET', `${api}/videos`, { app, token: input.token,
        query: { part: 'snippet', id: input.videoExternalId, fields: 'items(id,snippet(publishedAt))' } })).payload)
    } catch (error) {
      return readRefusal(error)
    }
    const video = published.items.find(item => item.id === input.videoExternalId)
    if (!video) return { kind: 'failed', retryable: false, code: 'video_gone', detail: 'The video was removed, is private or the channel cannot see it' }
    const publishedAt = Date.parse(video.snippet.publishedAt)
    if (Number.isNaN(publishedAt) || publishedAt < input.publishedAfter.getTime()) {
      return { kind: 'failed', retryable: false, code: 'target_too_old', detail: `The video was published at ${video.snippet.publishedAt}` }
    }
    let created: string
    try {
      if (input.parentExternalId) {
        created = commentSchema.parse((await this.google.request('POST', `${api}/comments`, { app, token: input.token, query: { part: 'snippet' },
          json: { snippet: { parentId: input.parentExternalId, textOriginal: input.text } } })).payload).id
      } else {
        created = createdThreadSchema.parse((await this.google.request('POST', `${api}/commentThreads`, { app, token: input.token, query: { part: 'snippet' },
          json: { snippet: { videoId: input.videoExternalId, topLevelComment: { snippet: { textOriginal: input.text } } } } })).payload).snippet.topLevelComment.id
      }
    } catch (error) {
      return classifyComment(error)
    }
    return { kind: 'sent', externalId: created, url: commentUrl(input.videoExternalId, created) }
  }

  /** The channel's replies under a comment (`comments.list`, 1 unit a page), for an uncertain send. */
  async findReply(app: ResolvedProviderApp | null, input: FindReplyInput): Promise<FindReplyOutcome> {
    const candidates: ReplyCandidate[] = []
    let pageToken: string | undefined
    for (let page = 0; page < commentPages; page++) {
      if (page > 0) input.spendCall?.()
      const result = repliesSchema.parse((await guardQuota(() => this.google.request('GET', `${api}/comments`, { app, token: input.token, query: {
        part: 'snippet', parentId: input.targetExternalId, maxResults: '100', textFormat: 'plainText', ...(pageToken ? { pageToken } : {}),
      } }))).payload)
      for (const comment of result.items) {
        const published = Date.parse(comment.snippet.publishedAt)
        candidates.push({ id: comment.id, text: comment.snippet.textOriginal ?? comment.snippet.textDisplay ?? '', createdAt: Number.isNaN(published) ? null : published,
          own: comment.snippet.authorChannelId?.value === input.channel.externalId, url: commentUrl(input.postExternalId, comment.id) })
      }
      pageToken = result.nextPageToken
      if (!pageToken) break
    }
    return pickOwnReply(candidates, input)
  }
}

const commentUrl = (videoId: string, commentId: string) => `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&lc=${encodeURIComponent(commentId)}`

const videoPublishedSchema = z.object({ items: z.array(z.object({ id: z.string(), snippet: z.object({ publishedAt: z.string().max(40) }) })).max(1).default([]) })
const createdThreadSchema = z.object({ snippet: z.object({ topLevelComment: z.object({ id: z.string().min(1).max(200) }) }) })

/** A comment on someone else's video: a reply's refusals, with the video's own reasons named apart so a person reads which it was. */
const commentRefusals: Record<string, string> = { commentsDisabled: 'comments_disabled', videoNotFound: 'video_gone' }

function classifyComment(error: unknown): CommentOutcome {
  const outcome = classifyReply(error)
  const reason = error instanceof GoogleError && error.failure.kind === 'http' ? error.failure.reason : undefined
  const named = reason ? commentRefusals[reason] : undefined
  return outcome.kind === 'failed' && named ? { ...outcome, code: named } : outcome
}

/** The read before a comment failed: nothing was written, so it is never uncertain. */
function readRefusal(error: unknown): CommentOutcome {
  const outcome = classifyComment(error)
  return outcome.kind === 'uncertain' ? { kind: 'failed', retryable: true, code: 'platform_error', detail: outcome.detail } : outcome
}

const replyRefusals: Record<string, string> = {
  parentCommentNotFound: 'comment_gone', commentNotFound: 'comment_gone', videoNotFound: 'comment_gone',
  commentTextTooLong: 'text_too_long',
  operationNotSupported: 'reply_not_allowed', parentCommentIsPrivate: 'reply_not_allowed', commentsDisabled: 'reply_not_allowed',
}

/**
 * Refused by the daily share before it was sent (src/platforms/youtube/google.ts): nothing reached YouTube. A post waits for the share to
 * start over, by the database's clock (`retryInMs`; src/jobs/worker.ts); a reply counts it as a try like any other (src/replies.ts).
 */
function heldBack(error: RateLimited) {
  return { kind: 'failed' as const, retryable: true, code: 'rate_limited', detail: error.message, heldBack: true, ...(error.until ? { retryAt: error.until } : {}),
    ...(error.untilInMs !== undefined ? { retryInMs: error.untilInMs } : {}) }
}

/** A refused reply is definite; only a request that may have arrived without a readable answer is uncertain. */
function classifyReply(error: unknown): ReplyOutcome {
  if (error instanceof RateLimited) return heldBack(error)
  if (!(error instanceof GoogleError)) return { kind: 'uncertain', code: 'unexpected_response', detail: 'Unreadable success response' }
  const failure = error.failure
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'late') return { kind: 'failed', retryable: false, code: 'too_late', detail: error.message }
  if (failure.kind === 'lost') return { kind: 'uncertain', code: 'response_lost', detail: error.message }
  const detail = `HTTP ${failure.status}${failure.reason ? ` ${failure.reason}` : ''}: ${failure.message}`
  // YouTube may have taken the reply before it failed, whatever reason the answer names: decided before any reason is read.
  if (failure.status >= 500) return { kind: 'uncertain', code: 'platform_error', detail }
  // The project's daily quota is gone until midnight Pacific: retrying within the hour cannot help.
  if (failure.reason === 'quotaExceeded' || failure.reason === 'dailyLimitExceeded') return { kind: 'failed', retryable: false, code: 'quota_exceeded', detail }
  if (failure.status === 429 || (failure.reason && rateReasons.has(failure.reason))) return { kind: 'failed', retryable: true, code: 'rate_limited', detail }
  if (failure.status === 401 || failure.reason === 'authError') return { kind: 'failed', retryable: false, code: 'channel_inactive', detail, reauth: true }
  // Only a refusal that names the grant's scopes marks the channel; `forbidden` is about this comment or video.
  if (failure.status === 403 && failure.reason === 'insufficientPermissions') {
    return { kind: 'failed', retryable: false, code: 'missing_permission', detail, permission: youtubeReplyScope }
  }
  if (failure.status === 403 && failure.reason === 'forbidden') return { kind: 'failed', retryable: false, code: 'reply_not_allowed', detail }
  const refusal = failure.reason ? replyRefusals[failure.reason] : undefined
  if (refusal) return { kind: 'failed', retryable: false, code: refusal, detail }
  if (failure.status === 404) return { kind: 'failed', retryable: false, code: 'comment_gone', detail }
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}

/** A refused request that can be made twice with the same end: one that may have been carried out is a failure to try again. */
function switchRefusal(error: unknown): Extract<HideCommentOutcome, { kind: 'failed' }> {
  const outcome = classifyReply(error)
  if (outcome.kind === 'failed') return outcome.code === 'reply_not_allowed' || outcome.code === 'rejected' ? { ...outcome, code: 'not_allowed' } : outcome
  return { kind: 'failed', retryable: true, code: 'platform_error', detail: outcome.kind === 'uncertain' ? outcome.detail : 'Unexpected answer' }
}

const historyCursorSchema = z.object({ playlist: z.string().min(1), page: z.string().min(1) })

function uploadedVideo(upload: z.infer<typeof uploadsSchema>['items'][number]): PlatformPost {
  const published = upload.contentDetails.videoPublishedAt ?? upload.snippet?.publishedAt
  return { externalId: upload.contentDetails.videoId, type: 'video', text: clipText(upload.snippet?.title), url: `https://www.youtube.com/watch?v=${upload.contentDetails.videoId}`,
    publishedAt: published && !Number.isNaN(Date.parse(published)) ? new Date(published) : null,
    ...(upload.status?.privacyStatus ? { privacy: upload.status.privacyStatus } : {}) }
}

/** Google leaves out a count the channel hides. */
function videoCounts(statistics: { viewCount?: number | undefined, likeCount?: number | undefined, commentCount?: number | undefined }) {
  const values: MetricValues = {}
  const unavailable: MetricName[] = []
  for (const [name, value] of [['views', statistics.viewCount], ['likes', statistics.likeCount], ['comments', statistics.commentCount]] as const) {
    if (value === undefined) unavailable.push(name)
    else values[name] = value
  }
  return { values, unavailable }
}

/** Quota and rate errors pause reads on the channel instead of counting as failures; a refused token (401) needs a new login. */
async function guardQuota<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof GoogleError && error.failure.kind === 'http' && error.failure.status === 401) throw new ReauthRequired(error.message)
    if (error instanceof GoogleError && error.failure.kind === 'http' && (error.failure.status === 429 || (error.failure.reason && rateReasons.has(error.failure.reason)))) {
      // The daily quota belongs to the Google project and resets at midnight Pacific time: the end of the request's reservation's day, by the
      // database's clock and time zone rules (src/budget.ts), so a 23- or 25-hour day ends when it does.
      if (error.failure.reason === 'quotaExceeded' || error.failure.reason === 'dailyLimitExceeded') {
        throw new RateLimited(error.message, 'app', error.resetsAt)
      }
      throw new RateLimited(error.message)
    }
    throw error
  }
}

function commentsRefusal(error: unknown): string | null {
  if (!(error instanceof GoogleError) || error.failure.kind !== 'http') return null
  const reason = error.failure.reason
  if (reason === 'commentsDisabled') return 'Comments are turned off for this video.'
  if (reason === 'videoNotFound' || error.failure.status === 404) return 'The video was removed or the channel can no longer see it.'
  if (reason === 'insufficientPermissions' || reason === 'forbidden') return 'Reading comments needs the youtube.readonly scope; connect the channel again to grant it.'
  return null
}

/** `sent` is true for the request that creates the video. */
function classify(error: unknown, sent: boolean): PublishOutcome {
  if (error instanceof RateLimited) return heldBack(error)
  if (!(error instanceof GoogleError)) {
    return sent ? { kind: 'uncertain', code: 'unexpected_response', detail: 'Unreadable success response' }
      : { kind: 'failed', retryable: true, code: 'unexpected_response', detail: 'Unreadable response before upload' }
  }
  const failure = error.failure
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'late') return { kind: 'failed', retryable: false, code: 'too_late', detail: error.message }
  if (failure.kind === 'lost') {
    return sent ? { kind: 'uncertain', code: 'response_lost', detail: error.message } : { kind: 'failed', retryable: true, code: 'response_lost', detail: error.message }
  }
  const detail = `HTTP ${failure.status}${failure.reason ? ` ${failure.reason}` : ''}: ${failure.message}`
  if (failure.status === 401 || (failure.status === 403 && failure.reason && authReasons.has(failure.reason))) {
    return { kind: 'failed', retryable: false, code: 'auth', detail, reauth: true }
  }
  if (failure.status === 403 && failure.reason && permissionReasons.has(failure.reason)) return { kind: 'failed', retryable: false, code: 'permission_missing', detail }
  // Before the rate reasons: a 5xx that names one is still no proof that the video was not created.
  if (sent && failure.status >= 500) return { kind: 'uncertain', code: 'platform_error', detail }
  if (failure.status === 429 || (failure.reason && rateReasons.has(failure.reason))) return { kind: 'failed', retryable: true, code: 'rate_limited', detail }
  if (failure.status >= 500) return { kind: 'failed', retryable: true, code: 'platform_error', detail }
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}
