import { z } from 'zod'
import type { ChannelKind, MentionKind } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import { textLength } from '../../text-length.js'
import { mediaFileBytes, maxVideoBytes } from '../../media.js'
import { checkFormat, firstCommentSchema, formatOf, formatsOf } from '../formats.js'
import { checkVideo, h264, hevc, type VideoRules } from '../video.js'
import type {
  AccountActivityInput, AccountActivityResult, PostHistoryInput, PostHistoryResult, PostTotals, PostTotalsInput, AccountMetricsInput, AccountMetricsResult, AudioInput, AudioTrack, ChannelLimits, ChannelTarget, ConnectedAccount, ConversationMessagesInput, ConversationsInput, FirstCommentInput, HideCommentInput, HideCommentOutcome, LikeCommentInput, LikeCommentOutcome,
  MediaDownloadInput, MediaDownloadResult, MessageReactionInput, MessageReactionOutcome,
  ConversationsResult, FindMessageInput, DeletePostInput, DeletePostOutcome, PostChangeRules, EditPostInput, EditPostOutcome, DeleteReplyInput, DeleteReplyOutcome, EditReplyInput, EditReplyOutcome, FindReplyInput, FindReplyOutcome, MediaInfo, MentionAnswerInput, MentionPlace, MentionsResult, PlatformMention, MessageRules, Place, PlaceInput, PrivateReplyInput, MetricsInput, MetricsResult, PlatformAdapter, PlatformAudience, AnswerInviteInput, CollaborationInvites, PlatformMessage,
  PublishInput, PublishOutcome, ReconcileInput, ReconcileOutcome, ReplyInput, ReplyOutcome, ReplyRules, ReplyTargetInput, ReplyTargetOutcome, ReadPermissions, ResolvedProviderApp,
  ResponsesInput, ResponsesResult, SendMessageInput, SendMessageOutcome, CollaboratorsOutcome, CommentsOpenOutcome, SetCommentsOpenInput,
} from '../types.js'
import { postLabels } from '../types.js'
import { classify, guardRateLimit, watchUsage } from './classify.js'
import { pickPost, pickStory, type PostCandidate } from '../post-match.js'
import { GraphClient, graphTime, spendAfterFirst, type GraphCall, type GraphOptions } from './graph.js'
import { facebookActivity, instagramActivity, instagramHistory } from './activity.js'
import { pollRules } from '../poll.js'
import { InstagramPublisher, maxCarouselItems, maxCollaborators, maxUserTags, validateInstagram, type ContainerPoll } from './instagram.js'
import { answerInstagramInvite, instagramCollaborators, instagramInvites } from './invites.js'
import { answerInstagramMention, facebookTags, instagramMention, instagramTags } from './mentions.js'
import { downloadAttachment, findDirectMessage, metaMessageAudio, metaMessageDocument, metaMessagePhoto, metaMessageVideo, privateReplyDays, reactToDirectMessage, readConversationMessages, readConversations, sendDirectMessage, sendPrivateReply } from './messages.js'
import { facebookPageMetrics, facebookPostMetrics, facebookStoryMetrics, facebookVideoMetrics, instagramAccountMetrics, instagramAudience, instagramMediaMetrics, instagramMediaTotals, instagramStoryMetrics, orGone } from './metrics.js'
import { deletePagePost, deleteReply, editFacebookReply, editPagePost, facebookFindReply, facebookReply, facebookThreadTop, hideComment, instagramCommentsOpen, instagramFindReply, instagramReply, likeComment, likeInstagramComment, setInstagramCommentsOpen } from './replies.js'
import { facebookResponses, instagramResponses } from './responses.js'
import { readTokenExpiry, tokenExpiry, tokenExpiryFields } from './token-expiry.js'

export { classify } from './classify.js'

export const defaultMetaScopes = ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_engagement',
  'read_insights', 'business_management', 'instagram_basic', 'instagram_content_publish', 'instagram_manage_comments', 'instagram_manage_insights']

/** Liking on Instagram; not among the defaults, since Meta refuses the whole login of an app that does not have it (docs/platform-access.md). */
const instagramLikePermission = 'instagram_manage_engagement'

/** Replying needs these, per channel kind. Facebook's limit is not documented by Meta; 8,000 is the comment box's. */
const metaReplyRules: Partial<Record<ChannelKind, ReplyRules>> = {
  // Facebook threads nest deeper than one level: a thread's top may be older than the stored responses.
  facebook_page: { permission: 'pages_manage_engagement', maxLength: 8_000, deepThreads: true },
  instagram_account: { permission: 'instagram_manage_comments', maxLength: 2_200 },
}

/**
 * Direct messages. Messenger's text limit is not documented; the
 * engine allows 2,000 characters. Instagram's is 1,000 UTF-8 bytes.
 */
const metaMessageRules: Partial<Record<ChannelKind, MessageRules>> = {
  facebook_page: { platform: 'messenger', permission: 'pages_messaging', maxLength: 2_000, unit: 'characters', photo: metaMessagePhoto, video: metaMessageVideo, audio: metaMessageAudio, document: metaMessageDocument, reactions: true, quotes: true, privateReplyDays },
  instagram_account: { platform: 'instagram', permission: 'instagram_manage_messages', maxLength: 1_000, unit: 'bytes', photo: metaMessagePhoto, video: metaMessageVideo, audio: metaMessageAudio, document: metaMessageDocument, reactions: true, quotes: true, privateReplyDays },
}

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().optional() })
const pagesSchema = z.object({
  data: z.array(z.object({
    id: z.string().regex(/^\d+$/),
    name: z.string().max(1000),
    access_token: z.string().min(1).optional(),
    tasks: z.array(z.string()).optional(),
    instagram_business_account: z.object({ id: z.string().regex(/^\d+$/), username: z.string().max(100).optional() }).optional(),
  })).max(100),
  paging: z.object({ cursors: z.object({ after: z.string().optional() }).optional(), next: z.string().optional() }).optional(),
})
const pageSchema = z.object({
  id: z.string().regex(/^\d+$/),
  name: z.string().max(1000),
  access_token: z.string().min(1).optional(),
  instagram_business_account: z.object({ id: z.string().regex(/^\d+$/), username: z.string().max(100).optional() }).optional(),
})
const placeSchema = z.object({ id: z.string().regex(/^\d+$/), name: z.string().min(1).max(1000),
  location: z.object({ street: z.string().optional(), city: z.string().optional(), latitude: z.number().optional(), longitude: z.number().optional() }).optional().catch(undefined) })
const audioListSchema = z.object({ data: z.array(z.unknown()) })
const audioText = z.string().trim().nullish().catch(null)
const audioSchema = z.object({ audio_id: z.string().regex(/^\d{1,30}$/), title: z.string().trim().min(1), display_artist: audioText, ig_username: audioText,
  duration_in_ms: z.number().int().nonnegative().nullish().catch(null), download_url: audioText, on_platform_audio_preview_link: audioText })
const maxAudioTracks = 50
const httpsUrl = (value: string | null | undefined) => value && URL.canParse(value) && new URL(value).protocol === 'https:' ? value : null
/** The apps a Page is subscribed to, and to what. */
const subscribedAppsSchema = z.object({ data: z.array(z.object({ id: z.string(), subscribed_fields: z.array(z.string()).default([]) })) })
const debugTokenSchema = z.object({ data: z.object({
  ...tokenExpiryFields,
  scopes: z.array(z.string().max(100)).max(200).optional(),
  granular_scopes: z.array(z.object({ scope: z.string(), target_ids: z.array(z.string().regex(/^\d+$/)).max(1000).optional() })).max(100).optional(),
}) })
const createdSchema = z.object({ id: z.string().regex(/^[\d_]+$/) })
const feedSchema = z.object({
  data: z.array(z.object({ id: z.string(), message: z.string().optional(), created_time: z.string().optional(), permalink_url: z.string().optional(),
    is_hidden: z.boolean().optional() })).max(100),
})
const facebookSettingsSchema = z.strictObject({
  format: z.enum(['post', 'video', 'reel', 'story']).optional(),
  // Creates a hidden Page post. Used for end-to-end tests on real Pages.
  unpublished: z.boolean().optional(),
  // Shared link with Facebook's preview card. Not combinable with photos.
  link: z.url({ protocol: /^https$/ }).max(2_000).optional(),
  // A Page video's title.
  title: z.string().trim().min(1).max(255).optional(),
  firstComment: firstCommentSchema,
  // Shown as made with AI. Meta's pages give the label to reels alone when a post is made.
  aiGenerated: z.boolean().optional(),
})
type FacebookFormat = NonNullable<z.infer<typeof facebookSettingsSchema>['format']>
const facebookFormatSettings: Record<FacebookFormat, ReadonlySet<string>> = {
  post: new Set(['format', 'unpublished', 'link', 'firstComment']),
  video: new Set(['format', 'title', 'firstComment']),
  reel: new Set(['format', 'firstComment', 'aiGenerated']),
  story: new Set(['format']),
}
const startSchema = z.object({ video_id: z.string().regex(/^\d+$/), upload_url: z.string().max(2_000).optional() })
const finishSchema = z.object({ success: z.boolean().optional(), post_id: z.string().regex(/^[\d_]+$/).optional() })
const videoListSchema = z.object({
  data: z.array(z.object({ id: z.string(), description: z.string().optional(), created_time: z.string().optional(), permalink_url: z.string().optional() })).max(100),
})
const storyListSchema = z.object({
  data: z.array(z.object({ post_id: z.string(), creation_time: z.union([z.string(), z.number()]).optional(), url: z.string().optional() })).max(100),
})
const facebookVideoCodecs = new Set([...h264, ...hevc, 'av01', 'vp09'])
/**
 * A Page video: any common codec, up to the engine's 1 GB (Meta's guides set
 * no smaller limit, https://developers.facebook.com/docs/video-api/guides/publishing,
 * read 2026-12-14).
 */
export const facebookVideoRules: VideoRules = { platform: 'Facebook', maxBytes: maxVideoBytes, minMs: 1_000, maxMs: 240 * 60_000, videoCodecs: facebookVideoCodecs }
/**
 * A Reel: 3 to 90 seconds, vertical (9:16 recommended, at least 540x960);
 * a video story at most 60 seconds
 * (https://developers.facebook.com/docs/video-api/guides/reels-publishing, read 2026-12-14).
 */
export const facebookReelRules: VideoRules = { ...facebookVideoRules, minMs: 3_000, maxMs: 90_000 }
export const facebookVideoStoryRules: VideoRules = { ...facebookReelRules, maxMs: 60_000 }
/** A Page story's photo: JPEG or PNG up to 10 MB (Page Stories API, https://developers.facebook.com/docs/page-stories-api). */
const maxStoryPhotoBytes = 10 * 1024 * 1024

/**
 * How long an unpublished Page photo is used again by a retry. Meta keeps
 * unpublished photos about 24 hours
 * (https://developers.facebook.com/docs/graph-api/reference/page/photos/);
 * retries end within the hour, and each kept photo is read before it is used.
 */
export const photoReuseMs = 6 * 3_600_000

export class MetaAdapter implements PlatformAdapter {
  readonly platform = 'meta' as const
  private readonly graph: GraphClient
  private readonly instagram: InstagramPublisher

  constructor(private readonly options: GraphOptions & { redirectUri: string, containerPoll?: ContainerPoll }) {
    this.graph = new GraphClient(options)
    const poll = options.containerPoll
    this.instagram = new InstagramPublisher(this.graph, poll ? { image: poll, video: poll } : {})
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    const url = new URL(`https://www.facebook.com/${this.options.version}/dialog/oauth`)
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.options.redirectUri)
    url.searchParams.set('state', state)
    url.searchParams.set('response_type', 'code')
    if (app.settings.configId) url.searchParams.set('config_id', app.settings.configId)
    else url.searchParams.set('scope', (app.settings.scopes ?? defaultMetaScopes).join(','))
    return url.href
  }

  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    const short = tokenSchema.parse(await this.graph.request('GET', '/oauth/access_token', { appSecret: app.secret, query: {
      client_id: app.externalAppId, client_secret: app.secret, redirect_uri: this.options.redirectUri, code,
    } }))
    const long = tokenSchema.parse(await this.graph.request('GET', '/oauth/access_token', { appSecret: app.secret, query: {
      grant_type: 'fb_exchange_token', client_id: app.externalAppId, client_secret: app.secret, fb_exchange_token: short.access_token,
    } }))
    const accounts: ConnectedAccount[] = []
    let after: string | undefined
    for (let page = 0; page < 10; page++) {
      const result = pagesSchema.parse(await this.graph.request('GET', '/me/accounts', { token: long.access_token, appSecret: app.secret, query: {
        fields: 'id,name,access_token,tasks,instagram_business_account{id,username}', limit: '100', ...(after ? { after } : {}),
      } }))
      for (const value of result.data) {
        // Page tokens derived from a long-lived user token do not expire.
        if (value.access_token && value.tasks?.includes('CREATE_CONTENT')) pushPage(accounts, value, value.access_token)
      }
      after = result.paging?.next ? result.paging.cursors?.after : undefined
      if (!after) break
    }
    // Login for Business may leave /me/accounts empty, for example once a Page
    // belongs to a business portfolio. The grant still names the Pages the
    // user chose for publishing; read those directly.
    const listed = new Set(accounts.filter(account => account.kind === 'facebook_page').map(account => account.externalId))
    const debug = debugTokenSchema.parse(await this.graph.request('GET', '/debug_token', {
      token: `${app.externalAppId}|${app.secret}`, query: { input_token: long.access_token },
    }))
    const granted = debug.data.granular_scopes?.find(scope => scope.scope === 'pages_manage_posts')?.target_ids ?? []
    for (const id of granted.filter(value => !listed.has(value)).slice(0, 100)) {
      const value = pageSchema.parse(await this.graph.request('GET', `/${id}`, { token: long.access_token, appSecret: app.secret, query: {
        fields: 'id,name,access_token,instagram_business_account{id,username}',
      } }))
      if (value.access_token) pushPage(accounts, value, value.access_token)
    }
    // Page tokens carry the user's grant: its scopes, narrowed per account where Meta names the targets,
    // and its data access, which ends with the user's; a Page token from a long-lived user token does not expire itself.
    const access = tokenExpiry(debug.data, { tokenExpires: false })
    const scoped = accounts.map(account => ({ ...account, access, ...(debug.data.scopes ? { grantedScopes: accountScopes(debug.data, account) } : {}) }))
    await this.subscribe(app, scoped)
    return scoped
  }

  /**
   * Meta sends a Page's webhooks (messages, and what happens on its posts)
   * only once the Page subscribes the app; its linked Instagram account's
   * come with it. Best effort: a refusal leaves the connect intact, and the
   * scheduled reads still find messages and comments.
   */
  private async subscribe(app: ResolvedProviderApp, accounts: ConnectedAccount[]) {
    const pages = accounts.filter(account => account.kind === 'facebook_page')
    for (const page of pages) {
      const linked = accounts.filter(account => account.kind === 'instagram_account' && account.token === page.token)
      const granted = (scopes: Set<string>) => [page, ...linked].some(account => account.grantedScopes?.some(scope => scopes.has(scope)))
      const messages = granted(messagingScopes) ? messagingFields : []
      const fields = [...messages, ...(granted(commentScopes) ? [commentField] : [])]
      const ask = (wanted: string[]) => this.graph.request('POST', `/${page.externalId}/subscribed_apps`, { token: page.token, appSecret: app.secret, form: { subscribed_fields: wanted.join(',') } })
      if (!fields.length) continue
      // Refused as a whole: messages alone may still be allowed.
      await ask(fields).catch(() => messages.length && fields.length > messages.length ? ask(messages) : undefined).catch(() => undefined)
    }
  }

  /**
   * A Page connected before comments, or reactions to messages, were asked for
   * gets them added to what it has, with the daily token check. A Page that
   * subscribes to nothing is left so, and one without messages gets no reactions.
   */
  private async subscribeToMore(app: ResolvedProviderApp, pageId: string, call: Pick<GraphCall, 'token' | 'appSecret' | 'onRequest'>) {
    const { data } = subscribedAppsSchema.parse(await this.graph.request('GET', `/${pageId}/subscribed_apps`, { ...call, query: { fields: 'id,subscribed_fields' } }))
    const fields = data.find(entry => entry.id === app.externalAppId)?.subscribed_fields
    if (!fields?.length) return
    const missing = [commentField, ...(fields.includes('messages') ? [reactionField] : [])].filter(field => !fields.includes(field))
    const ask = (more: string[]) => this.graph.request('POST', `/${pageId}/subscribed_apps`, { ...call, form: { subscribed_fields: [...fields, ...more].join(',') } })
    // Refused together, one of them may still be allowed.
    if (missing.length) await ask(missing).catch(async (error: unknown) => {
      if (missing.length === 1) throw error
      await ask([commentField]).catch(() => ask([reactionField]))
    })
  }

  limits(kind: ChannelKind): ChannelLimits {
    if (kind === 'facebook_page') return { maxLength: 63_206, maxMedia: 10, titleMaxLength: 255, describesPhotos: true, labels: ['aiGenerated'], ...formatsOf(kind) }
    return { maxLength: 2_200, maxMedia: maxCarouselItems, maxCollaborators, tellsCollaborators: true, maxUserTags, takesLocation: true, takesMusic: true, showsAudience: true, takesInvites: true, takesTrial: true, labels: postLabels, poll: pollRules, describesPhotos: true, ...formatsOf('instagram_account') }
  }

  /** The Page an Instagram account is linked to, when it has an address on the map: `me` with its Page token (`messagingNode`). */
  async place(app: ResolvedProviderApp | null, input: PlaceInput): Promise<Place | null> {
    if (!app || input.channel.kind !== 'instagram_account') return null
    const page = placeSchema.parse(await guardRateLimit(() => this.graph.request('GET', '/me', { token: input.token, appSecret: app.secret, query: { fields: 'id,name,location' } })))
    const { location } = page
    if (location?.latitude === undefined || location.longitude === undefined) return null
    return { id: page.id, name: page.name, address: [location.street, location.city].flatMap(part => part?.trim() || []).join(', ') || null }
  }

  /** `GET /ig_audio`: tracks Instagram lets other apps use, or the popular ones without `query`. The page names no paging: the first answer is all there is. */
  async audio(app: ResolvedProviderApp | null, input: AudioInput): Promise<AudioTrack[]> {
    if (!app || input.channel.kind !== 'instagram_account') return []
    const found = audioListSchema.parse(await guardRateLimit(() => this.graph.request('GET', '/ig_audio', { token: input.token, appSecret: app.secret,
      query: { audio_type: input.kind, user_id: input.channel.externalId, ...(input.query ? { search_query: input.query } : {}) } })))
    return found.data.flatMap((entry) => {
      // One track out of shape does not hide the others.
      const track = audioSchema.safeParse(entry)
      if (!track.success) return []
      const { audio_id: id, title, display_artist: artist, ig_username: maker, duration_in_ms: durationMs, download_url: preview, on_platform_audio_preview_link: page } = track.data
      return [{ id, title: title.slice(0, 300), artist: artist?.slice(0, 300) || (maker ? `@${maker}` : null), durationMs: durationMs ?? null, previewUrl: httpsUrl(preview), url: httpsUrl(page) }]
    }).slice(0, maxAudioTracks)
  }

  /**
   * A Page's `format` (docs/api.md#post-formats): `post` (the default) is
   * text, a link or up to 10 photos; `video` one MP4 with an optional
   * `title`; `reel` one vertical MP4 of 3 to 90 seconds; `story` one JPEG or
   * PNG photo, or one MP4 of 3 to 60 seconds, without text.
   */
  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
    if (kind === 'instagram_account') return validateInstagram(settings, media, { linkedToPage: true, content })
    if (kind !== 'facebook_page') throw invalid('unsupported_channel', 'Publishing to this channel kind is not supported yet')
    checkFormat(kind, settings)
    const parsed = facebookSettingsSchema.safeParse(settings)
    const format = parsed.data?.format ?? 'post'
    if (!parsed.success || Object.keys(settings).some(key => !facebookFormatSettings[format].has(key))) {
      throw invalid('invalid_settings', format === 'post' ? 'Invalid Facebook Page settings' : `Invalid Facebook Page ${format} settings`)
    }
    const video = media[0]?.mimeType === 'video/mp4' ? media[0] : undefined
    switch (format) {
      case 'post':
        if (media.some(file => !file.mimeType.startsWith('image/'))) throw invalid('unsupported_media', 'Facebook posts take JPEG or PNG images')
        if (parsed.data.link && media.length > 0) throw invalid('invalid_settings', 'A Facebook post has either a link or images, not both')
        return
      case 'video':
        if (media.length !== 1 || !video) throw invalid('unsupported_media', 'A Facebook video is one MP4')
        checkVideo(video, facebookVideoRules)
        return
      case 'reel':
        if (media.length !== 1 || !video) throw invalid('unsupported_media', 'A Facebook reel is one MP4')
        checkVideo(video, facebookReelRules)
        if (video.width && video.height && video.width >= video.height) throw invalid('aspect_ratio', 'A Facebook reel is vertical (9:16)')
        return
      case 'story':
        if (media.length !== 1) throw invalid('unsupported_media', 'A Facebook story is one photo or one MP4')
        if (video) checkVideo(video, facebookVideoStoryRules)
        else if (!['image/jpeg', 'image/png'].includes(media[0]!.mimeType) || media[0]!.sizeBytes > maxStoryPhotoBytes) {
          throw invalid('unsupported_media', 'A Facebook story photo is a JPEG or PNG up to 10 MB')
        }
    }
  }

  async publish(app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    if (!app) return { kind: 'failed', retryable: false, code: 'missing_provider_app', detail: 'Meta channels need their provider app' }
    if (input.channel.kind === 'instagram_account') return this.instagram.publish({ token: input.token, appSecret: app.secret }, input)
    if (input.channel.kind !== 'facebook_page') return { kind: 'failed', retryable: false, code: 'unsupported_channel', detail: input.channel.kind }
    const parsed = facebookSettingsSchema.safeParse(input.settings)
    if (!parsed.success) return { kind: 'failed', retryable: false, code: 'invalid_settings', detail: 'Invalid Facebook Page settings' }
    const settings = parsed.data
    const page = input.channel.externalId
    const call = { token: input.token, appSecret: app.secret }
    const format = settings.format ?? 'post'
    if (format === 'video') return this.publishVideo(call, input, settings.title)
    if (format === 'reel') return this.publishVideoPhases(call, input, 'video_reels')
    if (format === 'story' && input.media[0]?.mimeType === 'video/mp4') return this.publishVideoPhases(call, input, 'video_stories')

    // Photos are uploaded unpublished first; they are not visible on their
    // own, so a failure here is not a publish and can be retried. A retry
    // uses again the photos an earlier attempt uploaded, while they last.
    const now = Date.now()
    const kept = new Map((input.uploads ?? []).filter(upload => now - Date.parse(upload.uploadedAt) < photoReuseMs).map(upload => [upload.mediaId, upload.externalId]))
    const photoIds: string[] = []
    for (const file of input.media) {
      const previous = kept.get(file.id)
      if (previous && await this.photoExists(call, previous)) {
        photoIds.push(previous)
        continue
      }
      try {
        const created = createdSchema.parse(await this.graph.request('POST', `/${page}/photos`, { ...call, timeoutMs: this.graph.timeouts.upload, form: {
          published: 'false', source: new Blob([new Uint8Array(await mediaFileBytes(file))], { type: file.mimeType }),
          ...(file.description ? { alt_text_custom: file.description } : {}),
        } }))
        photoIds.push(created.id)
        await input.recordUpload?.({ mediaId: file.id, externalId: created.id, uploadedAt: new Date().toISOString() })
      } catch (error) {
        return classify(error, false)
      }
      await input.heartbeat?.()
    }

    if (format === 'story') {
      // `/{page-id}/photo_stories` with the unpublished photo: no text.
      if (photoIds.length !== 1) return { kind: 'failed', retryable: false, code: 'media_required', detail: 'A Facebook story needs one photo or video' }
      let story: z.infer<typeof finishSchema>
      await input.beforeVisible?.()
      try {
        story = finishSchema.parse(await this.graph.request('POST', `/${page}/photo_stories`, { ...call, timeoutMs: this.graph.timeouts.publish,
          form: { photo_id: photoIds[0]! } }))
      } catch (error) {
        return classify(error, true)
      }
      return storyOutcome(story)
    }

    const form: Record<string, string> = { message: input.content }
    photoIds.forEach((id, index) => { form[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id }) })
    if (settings.link && !photoIds.length) form.link = settings.link
    if (settings.unpublished) form.published = 'false'
    let created: z.infer<typeof createdSchema>
    await input.beforeVisible?.()
    try {
      created = createdSchema.parse(await this.graph.request('POST', `/${page}/feed`, { ...call, timeoutMs: this.graph.timeouts.publish, form }))
    } catch (error) {
      return classify(error, true)
    }
    return { kind: 'published', externalId: created.id, url: `https://www.facebook.com/${created.id}` }
  }

  /**
   * A Page video: `POST /{page-id}/videos` with `file_url` (Meta fetches the
   * file from the engine's signed URL), the content as its description and
   * an optional title. That one request publishes it, so it is the visible one.
   */
  private async publishVideo(call: { token: string, appSecret: string }, input: PublishInput, title: string | undefined): Promise<PublishOutcome> {
    const video = input.media[0]
    if (!video || video.mimeType !== 'video/mp4' || input.media.length !== 1) return { kind: 'failed', retryable: false, code: 'media_required', detail: 'A Facebook video is one MP4' }
    if (!video.publicUrl) return { kind: 'failed', retryable: false, code: 'public_media_unavailable', detail: 'PUBLIC_MEDIA_URL is not configured' }
    let created: z.infer<typeof createdSchema>
    await input.beforeVisible?.()
    try {
      created = createdSchema.parse(await this.graph.request('POST', `/${input.channel.externalId}/videos`, { ...call, timeoutMs: this.graph.timeouts.upload,
        form: { file_url: video.publicUrl, description: input.content, ...(title ? { title } : {}) } }))
    } catch (error) {
      return classify(error, true)
    }
    return { kind: 'published', externalId: created.id, url: `https://www.facebook.com/${input.channel.externalId}/videos/${created.id}` }
  }

  /**
   * A Reel (`video_reels`) or a video story (`video_stories`) in three
   * phases: `start` reserves a video ID, the upload host fetches the file
   * from the engine's signed URL (`file_url`), and `finish` publishes it.
   * Only `finish` makes anything visible; an unfinished video is never shown
   * and expires. A Reel's description is the content; a story has no text.
   */
  private async publishVideoPhases(call: { token: string, appSecret: string }, input: PublishInput, edge: 'video_reels' | 'video_stories'): Promise<PublishOutcome> {
    const video = input.media[0]
    const page = input.channel.externalId
    if (!video || video.mimeType !== 'video/mp4' || input.media.length !== 1) return { kind: 'failed', retryable: false, code: 'media_required', detail: 'A Facebook reel or video story is one MP4' }
    if (!video.publicUrl) return { kind: 'failed', retryable: false, code: 'public_media_unavailable', detail: 'PUBLIC_MEDIA_URL is not configured' }
    let videoId: string
    try {
      const started = startSchema.parse(await this.graph.request('POST', `/${page}/${edge}`, { ...call, form: { upload_phase: 'start' } }))
      videoId = started.video_id
      const uploaded = z.object({ success: z.boolean().optional() }).parse(await this.graph.request('POST', ruploadPath(started, this.options.version), {
        ...call, timeoutMs: this.graph.timeouts.upload, rupload: { file_url: video.publicUrl } }))
      if (uploaded.success === false) return { kind: 'failed', retryable: true, code: 'upload_failed', detail: 'Facebook did not take the video from its URL' }
    } catch (error) {
      return classify(error, false)
    }
    await input.heartbeat?.()

    let finished: z.infer<typeof finishSchema>
    await input.beforeVisible?.()
    try {
      finished = finishSchema.parse(await this.graph.request('POST', `/${page}/${edge}`, { ...call, timeoutMs: this.graph.timeouts.publish, form: edge === 'video_reels'
        ? { upload_phase: 'finish', video_id: videoId, video_state: 'PUBLISHED', description: input.content, ...(input.settings.aiGenerated === true ? { is_ai_generated: 'true' } : {}) }
        : { upload_phase: 'finish', video_id: videoId } }))
    } catch (error) {
      return classify(error, true)
    }
    if (edge === 'video_stories') return storyOutcome(finished)
    if (finished.success === false) return { kind: 'failed', retryable: false, code: 'rejected', detail: 'Facebook did not publish the reel' }
    return { kind: 'published', externalId: videoId, url: `https://www.facebook.com/reel/${videoId}` }
  }

  /** Whether an unpublished photo an earlier attempt uploaded can still be attached. Any doubt uploads it again. */
  private async photoExists(call: { token: string, appSecret: string }, id: string) {
    if (!/^\d+$/.test(id)) return false
    return this.graph.request('GET', `/${id}`, { ...call, query: { fields: 'id' } })
      .then(value => createdSchema.safeParse(value).data?.id === id, () => false)
  }

  /** Reads the Page or Instagram account with the channel's token, then asks `debug_token` when its grant ends (a second call). */
  async checkCredential(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string, spendCall?: () => void }) {
    if (!app) throw new Error('Meta channels need their provider app')
    const spend = spendAfterFirst(input.spendCall)
    await guardRateLimit(() => this.graph.request('GET', `/${input.channel.externalId}`, { token: input.token, appSecret: app.secret,
      query: { fields: 'id' }, ...spend }))
    if (input.channel.kind === 'facebook_page') await this.subscribeToMore(app, input.channel.externalId, { token: input.token, appSecret: app.secret, ...spend }).catch(() => undefined)
    return readTokenExpiry(this.graph, app, input.token, spend)
  }

  async publishingQuota(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }) {
    if (!app || input.channel.kind !== 'instagram_account') return null
    return this.instagram.quota({ token: input.token, appSecret: app.secret }, input.channel.externalId)
  }

  async reconcile(app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    if (!app) throw new Error('Meta channels need their provider app')
    if (input.channel.kind === 'instagram_account') return this.instagram.reconcile({ token: input.token, appSecret: app.secret }, input)
    const call = { token: input.token, appSecret: app.secret }
    const since = String(Math.floor(input.since.getTime() / 1000))
    const format = formatOf(input.settings)
    if (format === 'video' || format === 'reel') {
      // A Page's uploaded videos and its reels are listed apart from its posts, with the content as their description.
      const listed = videoListSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/${format === 'reel' ? 'video_reels' : 'videos'}`, {
        ...call, query: { fields: 'id,description,created_time,permalink_url', since, limit: '100' },
      }))
      return pickPost(listed.data.map(video => ({ id: video.id, text: video.description ?? null, createdAt: graphTime(video.created_time),
        ...(video.permalink_url ? { url: absoluteFacebookUrl(video.permalink_url) } : {}) })), input)
    }
    if (format === 'story') {
      // A story has no text: told apart by its time (pickStory).
      const listed = storyListSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/stories`, { ...call, query: { since, limit: '100' } }))
      return pickStory(listed.data.map(story => ({ id: story.post_id, text: null, createdAt: storyTime(story.creation_time),
        ...(story.url?.startsWith('https://') ? { url: story.url } : {}) })), input)
    }
    const candidates = (posts: z.infer<typeof feedSchema>['data']): PostCandidate[] => posts.map(post => ({ id: post.id, text: post.message ?? null,
      createdAt: graphTime(post.created_time), ...(post.permalink_url ? { url: post.permalink_url } : {}) }))
    const published = feedSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/published_posts`, {
      ...call, query: { fields: 'id,message,created_time,permalink_url', since, limit: '100' },
    }))
    const found = pickPost(candidates(published.data), input)
    if (found.kind !== 'not_found') return found
    // A post the Page hid, or one made with `unpublished`, is not among the published posts; the feed lists it with include_hidden.
    const feed = feedSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/feed`, {
      ...call, query: { fields: 'id,message,created_time,permalink_url,is_hidden', since, limit: '100', include_hidden: 'true' },
    }))
    const known = new Set(published.data.map(post => post.id))
    return pickPost(candidates([...published.data, ...feed.data.filter(post => !known.has(post.id))]), input)
  }

  async metrics(app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    if (!app) throw new Error('Meta channels need their provider app')
    const call = { token: input.token, appSecret: app.secret, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    if (input.channel.kind === 'instagram_account') {
      if (input.format === 'story') return guardRateLimit(() => instagramStoryMetrics(this.graph, call, input.externalId, input.publishedAt))
      return guardRateLimit(() => orGone(this.graph, call, `/${input.channel.externalId}/media`, input.externalId,
        () => instagramMediaMetrics(this.graph, call, input.externalId, input.format)))
    }
    if (input.format === 'story') return facebookStoryMetrics()
    if (input.format === 'video' || input.format === 'reel') return guardRateLimit(() => facebookVideoMetrics(this.graph, call, input.externalId, input.format === 'reel'))
    // A post of the Page's names it in its ID, as `published_posts` lists it.
    if (!input.externalId.startsWith(`${input.channel.externalId}_`)) return guardRateLimit(() => facebookPostMetrics(this.graph, call, input.externalId))
    return guardRateLimit(() => orGone(this.graph, call, `/${input.channel.externalId}/published_posts`, input.externalId,
      () => facebookPostMetrics(this.graph, call, input.externalId)))
  }

  async accountMetrics(app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    if (!app) throw new Error('Meta channels need their provider app')
    const call = { token: input.token, appSecret: app.secret, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    const now = input.now ?? new Date()
    if (input.channel.kind === 'instagram_account') return guardRateLimit(() => instagramAccountMetrics(this.graph, call, input.channel.externalId, now))
    return guardRateLimit(() => facebookPageMetrics(this.graph, call, input.channel.externalId, now))
  }

  async audience(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>): Promise<PlatformAudience | { refused: string | null }> {
    if (!app || input.channel.kind !== 'instagram_account') return { refused: null }
    return guardRateLimit(() => instagramAudience(this.graph, { token: input.token, appSecret: app.secret }, input.channel.externalId, 'instagram_manage_insights'))
  }

  async collaborationInvites(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>): Promise<CollaborationInvites | { refused: string | null }> {
    if (!app || input.channel.kind !== 'instagram_account') return { refused: null }
    return guardRateLimit(() => instagramInvites(this.graph, { token: input.token, appSecret: app.secret }, input.channel.externalId, 'instagram_basic'))
  }

  async collaborators(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<CollaboratorsOutcome> {
    if (!app || input.channel.kind !== 'instagram_account') return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return instagramCollaborators(this.graph, { token: input.token, appSecret: app.secret }, input, 'pages_read_engagement')
  }

  async answerCollaborationInvite(app: ResolvedProviderApp | null, input: AnswerInviteInput): Promise<HideCommentOutcome> {
    if (!app || input.channel.kind !== 'instagram_account') return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'Only Instagram accounts are invited' }
    return answerInstagramInvite(this.graph, { token: input.token, appSecret: app.secret }, input, 'instagram_basic')
  }

  async accountActivity(app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    if (!app) throw new Error('Meta channels need their provider app')
    const call = { token: input.token, appSecret: app.secret, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    if (input.channel.kind === 'instagram_account') return guardRateLimit(() => instagramActivity(this.graph, call, input.channel.externalId, { login: false }))
    return guardRateLimit(() => facebookActivity(this.graph, call, input.channel.externalId))
  }

  /** Instagram accounts only: the older posts of a Page are not imported. */
  async postHistory(app: ResolvedProviderApp | null, input: PostHistoryInput): Promise<PostHistoryResult> {
    if (!app || input.channel.kind !== 'instagram_account') throw new Error('Only Instagram accounts list their older posts')
    const call = { token: input.token, appSecret: app.secret, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    return guardRateLimit(() => instagramHistory(this.graph, call, input.channel.externalId, input.cursor))
  }

  readonly totalsPerRead = 1

  async postTotals(app: ResolvedProviderApp | null, input: PostTotalsInput): Promise<PostTotals[]> {
    if (!app || input.channel.kind !== 'instagram_account') throw new Error('Only Instagram accounts have their older posts read')
    const call = { token: input.token, appSecret: app.secret, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    return guardRateLimit(() => instagramMediaTotals(this.graph, call, input.channel.externalId, input.externalIds[0]!))
  }

  async mentions(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token' | 'slowDown'>): Promise<MentionsResult> {
    if (!app) throw new Error('Meta channels need their provider app')
    const call = { token: input.token, appSecret: app.secret, ...watchUsage(input.slowDown) }
    return guardRateLimit(() => (input.channel.kind === 'instagram_account' ? instagramTags : facebookTags)(this.graph, call, input.channel.externalId))
  }

  async mention(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token' | 'slowDown'> & { place: MentionPlace }): Promise<PlatformMention | null> {
    if (!app) throw new Error('Meta channels need their provider app')
    if (input.channel.kind !== 'instagram_account') return null
    return guardRateLimit(() => instagramMention(this.graph, { token: input.token, appSecret: app.secret, ...watchUsage(input.slowDown) }, input.channel, input.place))
  }

  /** Meta takes an answer where the account is named with an @, not under a photo it is tagged in. */
  mentionAnswerRules(kind: ChannelKind, mention: MentionKind) {
    return kind === 'instagram_account' && mention === 'mention' ? this.replyRules(kind) : null
  }

  async answerMention(app: ResolvedProviderApp | null, input: MentionAnswerInput): Promise<ReplyOutcome> {
    if (!app) return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'Meta channels need their provider app' }
    return answerInstagramMention(this.graph, { token: input.token, appSecret: app.secret }, input, 'instagram_manage_comments')
  }

  async responses(app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult> {
    if (!app) throw new Error('Meta channels need their provider app')
    const call = { token: input.token, appSecret: app.secret, ...watchUsage(input.slowDown) }
    if (input.channel.kind === 'instagram_account') return guardRateLimit(() => instagramResponses(this.graph, call, input, 'instagram_manage_comments'))
    return guardRateLimit(() => facebookResponses(this.graph, call, input))
  }

  replyRules(kind: ChannelKind) {
    return metaReplyRules[kind] ?? null
  }

  async hideComment(app: ResolvedProviderApp | null, input: HideCommentInput): Promise<HideCommentOutcome> {
    const rules = metaReplyRules[input.channel.kind]
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return hideComment(this.graph, { token: input.token, appSecret: app.secret }, input, rules.permission)
  }

  /** Meta documents no such switch for a Page's posts. */
  switchesComments(kind: ChannelKind) {
    return kind === 'instagram_account'
  }

  async commentsOpen(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<CommentsOpenOutcome> {
    if (!app || !this.switchesComments(input.channel.kind)) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return instagramCommentsOpen(this.graph, { token: input.token, appSecret: app.secret }, input, metaReplyRules.instagram_account!.permission)
  }

  async setCommentsOpen(app: ResolvedProviderApp | null, input: SetCommentsOpenInput): Promise<HideCommentOutcome> {
    if (!app || !this.switchesComments(input.channel.kind)) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return setInstagramCommentsOpen(this.graph, { token: input.token, appSecret: app.secret }, input, metaReplyRules.instagram_account!.permission)
  }

  likesComments(kind: ChannelKind) {
    return kind === 'facebook_page' || kind === 'instagram_account'
  }

  readPermissions(kind: ChannelKind): ReadPermissions {
    return kind === 'instagram_account' ? { statistics: ['instagram_manage_insights'], comments: ['instagram_manage_comments'] }
      : { statistics: ['pages_read_engagement', 'read_insights'], comments: ['pages_read_engagement', 'pages_read_user_content'] }
  }

  likePermission(kind: ChannelKind) {
    return kind === 'instagram_account' ? instagramLikePermission : null
  }

  async likeComment(app: ResolvedProviderApp | null, input: LikeCommentInput): Promise<LikeCommentOutcome> {
    const rules = metaReplyRules[input.channel.kind]
    if (!app || !rules || !this.likesComments(input.channel.kind)) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    const call = { token: input.token, appSecret: app.secret }
    return input.channel.kind === 'instagram_account' ? likeInstagramComment(this.graph, call, input, instagramLikePermission) : likeComment(this.graph, call, input, rules.permission)
  }

  async deleteReply(app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome> {
    const rules = metaReplyRules[input.channel.kind]
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return deleteReply(this.graph, { token: input.token, appSecret: app.secret }, input, rules.permission)
  }

  editsReplies(kind: ChannelKind) {
    return kind === 'facebook_page'
  }

  async editReply(app: ResolvedProviderApp | null, input: EditReplyInput): Promise<EditReplyOutcome> {
    if (!app || !this.editsReplies(input.channel.kind)) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return editFacebookReply(this.graph, { token: input.token, appSecret: app.secret }, input, metaReplyRules.facebook_page!.permission)
  }

  /** A Page's posts only: Meta documents neither the deletion nor the editing of its videos, reels and stories; on Instagram a deletion takes a permission the engine does not ask for, and a caption cannot be changed. */
  postChangeRules(kind: ChannelKind): PostChangeRules | null {
    return kind === 'facebook_page' ? { formats: ['post'], permission: 'pages_manage_posts' } : null
  }

  async deletePost(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    const rules = this.pagePostRules(input)
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return deletePagePost(this.graph, { token: input.token, appSecret: app.secret }, input, rules.permission)
  }

  checkPostEdit(kind: ChannelKind, text: { content: string, title?: string }) {
    if (text.title !== undefined) throw invalid('invalid_settings', 'A Facebook post has no title')
    if (!text.content) throw invalid('content_required', 'A Facebook post needs text')
    const { maxLength } = this.limits(kind)
    const length = textLength(text.content, 'characters')
    if (length > maxLength) throw invalid('content_too_long', 'Content is too long for a Facebook post', { length, maxLength, lengthUnit: 'characters' })
  }

  /** `POST /{page-post-id}` with the new `message`; Meta takes it only from the app that made the post. */
  async editPost(app: ResolvedProviderApp | null, input: EditPostInput): Promise<EditPostOutcome> {
    const rules = this.pagePostRules(input)
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return editPagePost(this.graph, { token: input.token, appSecret: app.secret }, input, rules.permission)
  }

  /** The rules for a Page's own post: its ID names its Page, any other object's does not. */
  private pagePostRules(input: DeletePostInput) {
    return input.postExternalId.startsWith(`${input.channel.externalId}_`) ? this.postChangeRules(input.channel.kind) : null
  }

  /** A first comment as the Page (`POST /{post-or-video-id}/comments`, `pages_manage_engagement`) or the Instagram account. */
  async firstComment(app: ResolvedProviderApp | null, input: FirstCommentInput): Promise<ReplyOutcome> {
    if (!app) return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'Meta channels need their provider app' }
    const call = { token: input.token, appSecret: app.secret }
    if (input.channel.kind === 'instagram_account') return this.instagram.comment(call, input, 'instagram_manage_comments')
    if (input.channel.kind !== 'facebook_page') return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return facebookReply(this.graph, call, { channel: input.channel, token: input.token, postExternalId: input.postExternalId,
      targetExternalId: input.postExternalId, text: input.text })
  }

  async reply(app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome> {
    if (!app) return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'Meta channels need their provider app' }
    const call = { token: input.token, appSecret: app.secret }
    if (input.channel.kind === 'instagram_account') return instagramReply(this.graph, call, input, 'instagram_manage_comments')
    if (input.channel.kind !== 'facebook_page') return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return facebookReply(this.graph, call, input)
  }

  async findReply(app: ResolvedProviderApp | null, input: FindReplyInput): Promise<FindReplyOutcome> {
    if (!app) throw new Error('Meta channels need their provider app')
    const call = { token: input.token, appSecret: app.secret }
    if (input.channel.kind === 'instagram_account') return guardRateLimit(() => instagramFindReply(this.graph, call, input))
    return guardRateLimit(() => facebookFindReply(this.graph, call, input))
  }

  async replyTarget(app: ResolvedProviderApp | null, input: ReplyTargetInput): Promise<ReplyTargetOutcome> {
    if (!app || input.channel.kind !== 'facebook_page') return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return facebookThreadTop(this.graph, { token: input.token, appSecret: app.secret }, input)
  }

  messageRules(kind: ChannelKind) {
    return metaMessageRules[kind] ?? null
  }

  async conversations(app: ResolvedProviderApp | null, input: ConversationsInput): Promise<ConversationsResult> {
    const rules = this.messageRules(input.channel.kind)
    if (!app || !rules) throw new Error('Messages are not read on this channel')
    return guardRateLimit(() => readConversations(this.graph, { token: input.token, appSecret: app.secret },
      { path: `/${messagingNode(input.channel)}/conversations`, platform: rules.platform, channel: input.channel, permission: rules.permission }))
  }

  async conversationMessages(app: ResolvedProviderApp | null, input: ConversationMessagesInput): Promise<PlatformMessage[]> {
    if (!app) throw new Error('Meta channels need their provider app')
    return guardRateLimit(() => readConversationMessages(this.graph, { token: input.token, appSecret: app.secret }, input))
  }

  async sendMessage(app: ResolvedProviderApp | null, input: SendMessageInput): Promise<SendMessageOutcome> {
    const rules = this.messageRules(input.channel.kind)
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return sendDirectMessage(this.graph, { token: input.token, appSecret: app.secret },
      { path: `/${messagingNode(input.channel)}/messages`, recipientExternalId: input.recipientExternalId, text: input.text, photoUrl: input.photoUrl, videoUrl: input.videoUrl, audioUrl: input.audioUrl, document: input.document, quotedExternalId: input.quoted?.externalId,
        permission: rules.permission })
  }

  async replyPrivately(app: ResolvedProviderApp | null, input: PrivateReplyInput): Promise<ReplyOutcome> {
    const rules = this.messageRules(input.channel.kind)
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return sendPrivateReply(this.graph, { token: input.token, appSecret: app.secret }, { ...input, path: `/${messagingNode(input.channel)}/messages`, permission: rules.permission })
  }

  async reactToMessage(app: ResolvedProviderApp | null, input: MessageReactionInput): Promise<MessageReactionOutcome> {
    const rules = this.messageRules(input.channel.kind)
    if (!app || !rules) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    return reactToDirectMessage(this.graph, { token: input.token, appSecret: app.secret },
      { ...input, path: `/${messagingNode(input.channel)}/messages`, permission: rules.permission })
  }

  async downloadMedia(app: ResolvedProviderApp | null, input: MediaDownloadInput): Promise<MediaDownloadResult> {
    if (!app) throw new Error('Meta channels need their provider app')
    return downloadAttachment(this.graph, { token: input.token, appSecret: app.secret }, this.options.fetch ?? fetch, input)
  }

  async findMessage(app: ResolvedProviderApp | null, input: FindMessageInput): Promise<FindReplyOutcome> {
    if (!app) throw new Error('Meta channels need their provider app')
    return guardRateLimit(() => findDirectMessage(this.graph, { token: input.token, appSecret: app.secret }, input))
  }
}

/** The upload host's path for a video: the one Meta returned when it is on that host, or its documented form. */
function ruploadPath(started: z.infer<typeof startSchema>, version: string) {
  try {
    const url = new URL(started.upload_url ?? '')
    if (url.protocol === 'https:' && url.hostname === 'rupload.facebook.com' && /^\/[A-Za-z0-9_/.-]+$/.test(url.pathname)) return url.pathname
  } catch {
    // Falls back below.
  }
  return `/video-upload/${version}/${started.video_id}`
}

/** A published story: its post ID, or a refusal Meta answered with `success: false`. */
/**
 * A story's publishing answer: only an explicit `success: false` says
 * nothing was published. Any other answer without a post ID may have
 * published it, so it is left to reconcile.
 */
function storyOutcome(result: z.infer<typeof finishSchema>): PublishOutcome {
  if (result.post_id) return { kind: 'published', externalId: result.post_id }
  if (result.success === false) return { kind: 'failed', retryable: false, code: 'rejected', detail: 'Facebook did not publish the story' }
  return { kind: 'uncertain', code: 'missing_post_id', detail: 'Facebook answered the story without its post ID' }
}

/** A story's `creation_time`: Unix seconds, as a number or a string, or a Graph time. */
function storyTime(value: string | number | undefined) {
  if (typeof value === 'number') return value * 1000
  if (value && /^\d+$/.test(value)) return Number(value) * 1000
  return graphTime(value)
}

/** A video's `permalink_url` is a path on facebook.com. */
function absoluteFacebookUrl(value: string) {
  return value.startsWith('/') ? `https://www.facebook.com${value}` : value
}

/**
 * The Graph node that holds a channel's conversations: the Page itself, or
 * for a Page-linked Instagram account the Page its token belongs to (`me`
 * with a Page token is the Page; the channel stores only the Instagram ID).
 */
function messagingNode(channel: { kind: ChannelKind, externalId: string }) {
  return channel.kind === 'facebook_page' ? channel.externalId : 'me'
}

/**
 * The scopes of a user grant that hold for one Page or Instagram account. A
 * Page permission whose granular entry names Pages holds only for those.
 * Instagram permissions are not narrowed: which IDs Meta lists for them is
 * not documented.
 */
const messagingScopes = new Set(['pages_messaging', 'instagram_manage_messages'])
const reactionField = 'message_reactions'
const messagingFields = ['messages', 'message_echoes', 'messaging_postbacks', reactionField]
/** What reading comments needs, on a Page and on its Instagram account. */
const commentScopes = new Set(['pages_read_engagement', 'pages_read_user_content', 'instagram_manage_comments'])
/** A Page's posts, their comments included. */
const commentField = 'feed'

export function accountScopes(grant: z.infer<typeof debugTokenSchema>['data'], account: Pick<ConnectedAccount, 'kind' | 'externalId'>) {
  return (grant.scopes ?? []).filter(scope => {
    const targets = grant.granular_scopes?.find(entry => entry.scope === scope)?.target_ids
    return account.kind !== 'facebook_page' || !scope.startsWith('pages_') || !targets?.length || targets.includes(account.externalId)
  })
}

/** Adds a Page and, when one is linked, its Instagram professional account, which is published to with the Page token. */
function pushPage(accounts: ConnectedAccount[], page: z.infer<typeof pageSchema>, token: string) {
  accounts.push({ kind: 'facebook_page', externalId: page.id, name: page.name, token, tokenExpiresAt: null })
  const instagram = page.instagram_business_account
  if (instagram) {
    accounts.push({ kind: 'instagram_account', externalId: instagram.id, name: instagram.username ? `@${instagram.username}` : `${page.name} (Instagram)`,
      token, tokenExpiresAt: null })
  }
}
