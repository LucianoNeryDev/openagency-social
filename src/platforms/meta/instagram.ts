import { z } from 'zod'
import { invalid } from '../../errors.js'
import { checkFormat, firstCommentSchema, formatOf } from '../formats.js'
import { instagramComment } from './replies.js'
import type { FirstCommentInput, MediaFile, MediaInfo, PublishingQuota, PublishInput, PublishOutcome, ReconcileInput, ReconcileOutcome, ReplyOutcome } from '../types.js'
import { pollAttachment, pollProblem, pollSchema } from '../poll.js'
import { checkVideo, h264, hevc, type VideoRules } from '../video.js'
import { classify } from './classify.js'
import { pickPost, pickStory } from '../post-match.js'
import { GraphError, graphTime, type GraphCall, type GraphClient } from './graph.js'

const createdSchema = z.object({ id: z.string().regex(/^[\d_]+$/) })
const containerStatusSchema = z.object({ status_code: z.string().optional(), status: z.string().optional() })
const permalinkSchema = z.object({ permalink: z.string().optional() })
const mediaListSchema = z.object({
  data: z.array(z.object({ id: z.string(), caption: z.string().optional(), timestamp: z.string().optional(), permalink: z.string().optional() })).max(100),
})

const quotaSchema = z.object({ data: z.array(z.object({
  quota_usage: z.number().int().nonnegative(),
  config: z.object({ quota_total: z.number().int().positive(), quota_duration: z.number().int().positive().optional() }).optional(),
})).max(10) })

/**
 * Instagram's content publishing limit: API-published posts per account in
 * a moving 24 hours, a carousel counting as one ("Rate Limit",
 * https://developers.facebook.com/docs/instagram-platform/content-publishing#rate-limit,
 * read 2026-12-08: 100). The endpoint's reference
 * (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit)
 * still shows 50 in its example; the check right before a publish reads the
 * account's own figure (`config.quota_total`) from that endpoint.
 */
export const instagramPostsPerWindow = 100
export const instagramLimitWindowMs = 24 * 60 * 60_000
export const instagramLimitCode = 'instagram_publishing_limit'

/**
 * Accounts invited to a feed post, carousel or reel as its co-authors
 * (`collaborators`, https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media,
 * read 2026-12-26: up to 3 usernames, never on a story). Instagram asks each
 * one, and shows the post on their profile once they accept.
 */
export const maxCollaborators = 3
const collaboratorsSchema = z.array(z.string().regex(/^[A-Za-z0-9._]{1,30}$/)).min(1).max(maxCollaborators)
  .refine(names => new Set(names.map(name => name.toLowerCase())).size === names.length, 'the same account twice').optional()

/**
 * People tagged in a photo, a reel or a story (`user_tags`, same reference,
 * read 2026-12-26): public usernames, on a photo with the point it shows
 * (`x` from the left and `y` from the top, 0 to 1), which the reference
 * requires there and does not take on a reel. It says nothing of a carousel's
 * items, so a carousel takes none. It gives no maximum: 20 is what the app
 * allows on a post, and Instagram has the last word.
 */
export const maxUserTags = 20
const tagPoint = z.number().min(0).max(1)
const userTagsSchema = z.array(z.strictObject({ username: z.string().regex(/^[A-Za-z0-9._]{1,30}$/), x: tagPoint.optional(), y: tagPoint.optional() })).min(1).max(maxUserTags)
  .refine(tags => new Set(tags.map(tag => tag.username.toLowerCase())).size === tags.length, 'the same account twice').optional()

/**
 * The place a post says it is at (`location_id`, same reference): a Facebook
 * Page with an address. Photos, carousels as a whole and reels take one;
 * a story does not. The reference names it for accounts linked to a Page
 * only, so Instagram's own login takes none. `name` is what the approver
 * read; Instagram is sent the ID alone.
 */
const locationSchema = z.strictObject({ id: z.string().regex(/^\d{1,30}$/), name: z.string().trim().min(1).max(200) }).optional()

/**
 * Music or an original sound of Instagram's own library under a reel
 * (`audio_configuration`, https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api,
 * read 2026-12-27): its ID, and how loud it and the video's own sound are, 1
 * to 100. Only what Instagram authorised for other apps is there, and only
 * for accounts linked to a Page. `title` and `artist` are what the approver
 * read; Instagram is sent the rest.
 */
const volume = z.number().int().min(1).max(100).optional()
const musicSchema = z.strictObject({ id: z.string().regex(/^\d{1,30}$/), title: z.string().trim().min(1).max(300), artist: z.string().trim().min(1).max(300).optional(),
  musicVolume: volume, videoVolume: volume }).optional()

/**
 * A reel shown to people who do not follow the account first (`trial_params`,
 * https://developers.facebook.com/docs/instagram-platform/content-publishing,
 * read 2026-12-27): shared with followers later by hand in the app, or by
 * Instagram when it does well.
 */
export const trialReels = ['manual', 'performance'] as const
const trialStrategies: Record<typeof trialReels[number], string> = { manual: 'MANUAL', performance: 'SS_PERFORMANCE' }

/**
 * Instagram settings, for every format. Which ones a format takes is checked
 * by `validateInstagram`: image posts take `format`, `firstComment`,
 * `collaborators`, `location` and the two labels, a single photo also `userTags`, reels all of them with
 * `shareToFeed`, `thumbOffsetMs`, `music` and `trial`, stories only `format` and `userTags`.
 */
const instagramSettingsSchema = z.strictObject({
  format: z.enum(['feed', 'carousel', 'reel', 'story']).optional(),
  // Also show the reel in the profile grid (Instagram's default).
  shareToFeed: z.boolean().optional(),
  // Cover frame, when no cover image is attached.
  thumbOffsetMs: z.number().int().min(0).max(15 * 60_000).optional(),
  firstComment: firstCommentSchema,
  collaborators: collaboratorsSchema,
  userTags: userTagsSchema,
  location: locationSchema,
  music: musicSchema,
  trial: z.enum(trialReels).optional(),
  // Labels Instagram shows on the post: made with AI (`is_ai_generated`), and paid for by a brand (`is_paid_partnership`).
  aiGenerated: z.boolean().optional(),
  paidPartnership: z.boolean().optional(),
  // The caption is its question, and people have three days to vote. "The serialized value must be 200 characters or fewer."
  poll: pollSchema.refine(answers => pollAttachment(answers).length <= 200).optional(),
})
type InstagramSettings = z.infer<typeof instagramSettingsSchema>
export type InstagramFormat = NonNullable<InstagramSettings['format']>
const formatSettings: Record<InstagramFormat, ReadonlySet<string>> = {
  feed: new Set(['format', 'firstComment', 'collaborators', 'userTags', 'location', 'aiGenerated', 'paidPartnership', 'poll']),
  carousel: new Set(['format', 'firstComment', 'collaborators', 'location', 'aiGenerated', 'paidPartnership', 'poll']),
  reel: new Set(['format', 'shareToFeed', 'thumbOffsetMs', 'firstComment', 'collaborators', 'userTags', 'location', 'music', 'trial', 'aiGenerated', 'paidPartnership', 'poll']),
  story: new Set(['format', 'userTags']),
}

/** Instagram's limits for API-published feed images. */
const maxImageBytes = 8 * 1024 * 1024
const imageRatio = { min: 4 / 5, max: 1.91 }
/** Instagram takes 10 items in a carousel through the API (the engine's contract with Portal; the reference now says 20). */
export const maxCarouselItems = 10
/**
 * Reels through the Content Publishing API: MP4 or MOV, H.264 or HEVC video,
 * AAC audio, 3 seconds to 15 minutes, at most 300 MB ("Reel specifications",
 * https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media#reel-specifications,
 * read 2026-11-26). The same page asks for at most 1920 columns, 23 to 60 FPS
 * and recommends 9:16; those are left to Instagram.
 */
export const reelRules: VideoRules = {
  platform: 'Instagram', maxBytes: 300 * 1024 * 1024, minMs: 3_000, maxMs: 15 * 60_000,
  videoCodecs: new Set([...h264, ...hevc]), audioCodecs: new Set(['mp4a']),
}
/**
 * A story's video, and a video inside a carousel: H.264 or HEVC with AAC, 3
 * to 60 seconds, at most 100 MB, as the media reference's video and story
 * specifications have asked (the pages read 2026-12-14 no longer restate
 * them; Instagram has the last word after processing).
 */
export const storyVideoRules: VideoRules = { ...reelRules, maxBytes: 100 * 1024 * 1024, maxMs: 60_000 }
export const carouselVideoRules: VideoRules = storyVideoRules

export interface ContainerPoll {
  intervalMs: number
  attempts: number
}
/** Images are ready in seconds; a reel's video takes minutes to process. */
export const defaultImagePoll: ContainerPoll = { intervalMs: 3_000, attempts: 20 }
export const defaultVideoPoll: ContainerPoll = { intervalMs: 5_000, attempts: 120 }

const isVideo = (file: { mimeType: string }) => file.mimeType === 'video/mp4'

/**
 * Instagram could not fetch a file from its URL (2207052), timed out doing so
 * (2207003) or found it expired (2207020): nothing was created, and a later
 * try with a fresh signed URL usually works.
 */
const downloadSubcodes = new Set([2207003, 2207020, 2207052])
const downloadFailed = (error: unknown) => error instanceof GraphError && error.failure.kind === 'http' && downloadSubcodes.has(error.failure.subcode ?? 0)

/** The format a post without `format` has always had: a reel when it has a video, a carousel for several images, else a feed image. */
export function inferInstagramFormat(media: ReadonlyArray<{ mimeType: string }>): InstagramFormat {
  if (media.some(isVideo)) return 'reel'
  return media.length > 1 ? 'carousel' : 'feed'
}

/** The format of a job's settings, or the inferred one. Null when the settings are not Instagram's. */
export function instagramFormat(settings: Record<string, unknown>, media: ReadonlyArray<{ mimeType: string }>): InstagramFormat | null {
  const parsed = instagramSettingsSchema.safeParse(settings)
  return parsed.success ? parsed.data.format ?? inferInstagramFormat(media) : null
}

function checkImage(file: MediaInfo, ratio: boolean) {
  if (file.mimeType !== 'image/jpeg' || file.sizeBytes > maxImageBytes) throw invalid('unsupported_media', 'Instagram accepts JPEG images up to 8 MB')
  if (!ratio) return
  if (!file.width || !file.height) throw invalid('unsupported_media', 'Upload the image again so its size can be checked')
  const value = file.width / file.height
  if (value < imageRatio.min - 0.005 || value > imageRatio.max + 0.005) throw invalid('aspect_ratio', 'Instagram images must be between 4:5 and 1.91:1')
}

/**
 * A post's `format` (docs/api.md#post-formats): `feed` is one JPEG image,
 * `carousel` 2 to 10 JPEG images and MP4 videos in any order, `reel` one MP4
 * video optionally followed by a JPEG cover, `story` one JPEG image or one
 * MP4 video (its text is not published). Without one, 1 to 10 JPEG images
 * (several make a carousel) or a reel, as always. `linkedToPage`: the account
 * is connected through its Facebook Page, which a `location`, `music`,
 * `paidPartnership` and a `poll` need.
 */
export function validateInstagram(settings: Record<string, unknown>, media: MediaInfo[], { linkedToPage = false, content }: { linkedToPage?: boolean, content?: string | undefined } = {}) {
  checkFormat('instagram_account', settings)
  if (!linkedToPage) {
    const needs = Object.entries({ location: 'A location', music: 'Music', paidPartnership: 'The paid partnership label', poll: 'A poll' }).find(([key]) => settings[key] !== undefined)
    if (needs) throw invalid('invalid_settings', `${needs[1]} needs an Instagram account linked to a Facebook Page`)
  }
  if (!media.length) throw invalid('media_required', 'Instagram posts need at least one image or a video')
  const parsed = instagramSettingsSchema.safeParse(settings)
  const format = parsed.data?.format ?? inferInstagramFormat(media)
  const allowed = formatSettings[format]
  if (!parsed.success && allowed.has('collaborators') && parsed.error.issues.some(issue => issue.path[0] === 'collaborators')) {
    throw invalid('invalid_settings', `collaborators is 1 to ${maxCollaborators} different Instagram usernames, without @`)
  }
  if (!parsed.success && allowed.has('userTags') && parsed.error.issues.some(issue => issue.path[0] === 'userTags')) {
    throw invalid('invalid_settings', `userTags is 1 to ${maxUserTags} different Instagram accounts: {username, x, y}, the username without @`)
  }
  if (!parsed.success && allowed.has('location') && parsed.error.issues.some(issue => issue.path[0] === 'location')) {
    throw invalid('invalid_settings', 'location is a Facebook Page with an address: {id, name}')
  }
  if (!parsed.success && allowed.has('music') && parsed.error.issues.some(issue => issue.path[0] === 'music')) {
    throw invalid('invalid_settings', 'music is a track of Instagram\'s library: {id, title, artist, musicVolume, videoVolume}, the volumes from 1 to 100')
  }
  if (!parsed.success && allowed.has('poll') && parsed.error.issues.some(issue => issue.path[0] === 'poll')) throw invalid('invalid_settings', pollProblem)
  if (!parsed.success || Object.keys(settings).some(key => !allowed.has(key))) {
    if (format === 'reel') throw invalid('invalid_settings', 'Instagram reels take only format, shareToFeed, thumbOffsetMs, firstComment, collaborators, userTags, location, music, trial, aiGenerated, paidPartnership and poll')
    if (format === 'story') throw invalid('invalid_settings', 'Instagram stories take only format and userTags')
    throw invalid('invalid_settings', 'Instagram image posts take no channel settings but format, firstComment, collaborators, location, aiGenerated, paidPartnership and poll, and userTags on a single photo')
  }
  if (parsed.data.poll && content !== undefined && !content.trim()) throw invalid('invalid_settings', 'A poll needs the caption it asks with')
  const tags = parsed.data.userTags ?? []
  if (format === 'feed' && tags.some(tag => tag.x === undefined || tag.y === undefined)) throw invalid('invalid_settings', 'People tagged in an Instagram photo need x and y')
  if (format !== 'feed' && tags.some(tag => tag.x !== undefined || tag.y !== undefined)) throw invalid('invalid_settings', 'People tagged in an Instagram reel or story take no x and y')
  switch (format) {
    case 'reel':
      if (!isVideo(media[0]!) || media.length > 2 || (media[1] && media[1].mimeType !== 'image/jpeg')) {
        throw invalid('unsupported_media', 'An Instagram reel is one MP4 video, optionally followed by one JPEG cover')
      }
      checkVideo(media[0]!, reelRules)
      if (media[1]) checkImage(media[1], false)
      return
    case 'story':
      if (media.length !== 1) throw invalid('unsupported_media', 'An Instagram story is one JPEG image or one MP4 video')
      if (isVideo(media[0]!)) checkVideo(media[0]!, storyVideoRules)
      else checkImage(media[0]!, false)
      return
    case 'feed':
      if (media.length !== 1 || isVideo(media[0]!)) throw invalid('unsupported_media', 'An Instagram feed post is one JPEG image; use carousel for several, reel for a video')
      break
    case 'carousel':
      if (media.length < 2 || media.length > maxCarouselItems) throw invalid('unsupported_media', `An Instagram carousel has 2 to ${maxCarouselItems} images and videos`)
      break
  }
  for (const file of media) {
    // Videos mix with images only in an explicit carousel; without a format a video makes a reel, above.
    if (isVideo(file)) checkVideo(file, carouselVideoRules)
    else checkImage(file, true)
  }
}

/**
 * Container publishing, shared by Instagram accounts linked to a Facebook
 * Page and Instagram's own login. Instagram fetches each file from its URL
 * into a container; only `media_publish` makes anything visible, so only it
 * can be uncertain.
 */
export class InstagramPublisher {
  constructor(private readonly graph: GraphClient, private readonly polls: { image?: ContainerPoll, video?: ContainerPoll } = {}) {}

  /** `GET /{ig-user-id}/content_publishing_limit`: what the account published in the window, and its limit. Null when the read fails. */
  async quota(call: GraphCall, user: string): Promise<PublishingQuota | null> {
    try {
      const entry = quotaSchema.parse(await this.graph.request('GET', `/${user}/content_publishing_limit`, { ...call, query: { fields: 'quota_usage,config' } })).data[0]
      if (!entry) return null
      return { used: entry.quota_usage, total: entry.config?.quota_total ?? instagramPostsPerWindow,
        windowSeconds: entry.config?.quota_duration ?? instagramLimitWindowMs / 1000, code: instagramLimitCode }
    } catch {
      return null
    }
  }

  async publish(call: GraphCall, input: PublishInput): Promise<PublishOutcome> {
    const user = input.channel.externalId
    if (!input.media.length) return { kind: 'failed', retryable: false, code: 'media_required', detail: 'Instagram posts need an image or a video' }
    if (input.media.some(file => !file.publicUrl)) return { kind: 'failed', retryable: false, code: 'public_media_unavailable', detail: 'PUBLIC_MEDIA_URL is not configured' }
    const parsed = instagramSettingsSchema.safeParse(input.settings)
    if (!parsed.success) return { kind: 'failed', retryable: false, code: 'invalid_settings', detail: 'Invalid Instagram settings' }
    const settings = parsed.data
    const format = settings.format ?? inferInstagramFormat(input.media)
    const poll = input.media.some(isVideo) ? this.polls.video ?? defaultVideoPoll : this.polls.image ?? defaultImagePoll
    const container = async (form: Record<string, string>) =>
      createdSchema.parse(await this.graph.request('POST', `/${user}/media`, { ...call, timeoutMs: this.graph.timeouts.upload, form })).id

    // Photos in the feed and in carousels only: stories, reels and videos take none.
    const described = (file: MediaFile): Record<string, string> => file.description ? { alt_text: file.description } : {}
    // On the container that is published, never on a carousel's items. A name Instagram refuses fails here, with nothing visible yet.
    const invited: Record<string, string> = settings.collaborators ? { collaborators: JSON.stringify(settings.collaborators) } : {}
    const tagged: Record<string, string> = settings.userTags ? { user_tags: JSON.stringify(settings.userTags) } : {}
    const located: Record<string, string> = settings.location ? { location_id: settings.location.id } : {}
    // On the container that is published too: Instagram refuses the AI label on a carousel's items.
    const labelled: Record<string, string> = { ...(settings.aiGenerated ? { is_ai_generated: 'true' } : {}), ...(settings.paidPartnership ? { is_paid_partnership: 'true' } : {}) }
    // Refused on a carousel's items, as the label is.
    const asked: Record<string, string> = settings.poll ? { poll_attachment: pollAttachment(settings.poll) } : {}
    const { music } = settings
    let containerId: string
    try {
      if (format === 'reel') {
        const cover = input.media[1]?.publicUrl
        containerId = await container({
          media_type: 'REELS', video_url: input.media[0]!.publicUrl!, caption: input.content,
          share_to_feed: String(settings.shareToFeed ?? true),
          ...(cover ? { cover_url: cover } : settings.thumbOffsetMs === undefined ? {} : { thumb_offset: String(settings.thumbOffsetMs) }), ...invited, ...tagged, ...located, ...labelled, ...asked,
          ...(music ? { audio_configuration: JSON.stringify({ audio_id: music.id, audio_volume: music.musicVolume ?? 100, video_volume: music.videoVolume ?? 100 }) } : {}),
          ...(settings.trial ? { trial_params: JSON.stringify({ graduation_strategy: trialStrategies[settings.trial] }) } : {}),
        })
      } else if (format === 'story') {
        // A story publishes no caption.
        const file = input.media[0]!
        containerId = await container({ media_type: 'STORIES', ...(isVideo(file) ? { video_url: file.publicUrl! } : { image_url: file.publicUrl! }), ...tagged })
      } else if (format === 'feed') {
        containerId = await container({ image_url: input.media[0]!.publicUrl!, caption: input.content, ...described(input.media[0]!), ...invited, ...tagged, ...located, ...labelled, ...asked })
      } else {
        // Each item is its own container; videos are VIDEO items, never reels (reels cannot be in a carousel).
        const children: string[] = []
        for (const file of input.media) {
          children.push(await container(isVideo(file) ? { media_type: 'VIDEO', video_url: file.publicUrl!, is_carousel_item: 'true' }
            : { image_url: file.publicUrl!, is_carousel_item: 'true', ...described(file) }))
          await input.heartbeat?.()
        }
        for (const child of children) {
          const ready = await this.waitForContainer(call, child, poll, input.heartbeat)
          if (ready) return ready
        }
        containerId = await container({ media_type: 'CAROUSEL', children: children.join(','), caption: input.content, ...invited, ...located, ...labelled, ...asked })
      }
      const ready = await this.waitForContainer(call, containerId, poll, input.heartbeat)
      if (ready) return ready
    } catch (error) {
      if (downloadFailed(error)) return { kind: 'failed', retryable: true, code: 'media_download_failed', detail: error instanceof Error ? error.message.slice(0, 500) : 'Media download failed' }
      return classify(error, false)
    }

    let published: z.infer<typeof createdSchema>
    await input.beforeVisible?.()
    try {
      published = createdSchema.parse(await this.graph.request('POST', `/${user}/media_publish`, { ...call, timeoutMs: this.graph.timeouts.publish,
        form: { creation_id: containerId } }))
    } catch (error) {
      return classify(error, true)
    }
    // The post exists; a missing permalink only loses the link in the receipt.
    const url = await this.graph.request('GET', `/${published.id}`, { ...call, query: { fields: 'permalink' } })
      .then(value => permalinkSchema.parse(value).permalink).catch(() => undefined)
    return { kind: 'published', externalId: published.id, ...(url ? { url } : {}) }
  }

  /** Resolves to null when the container is ready, or to the failure that ends the attempt. */
  private async waitForContainer(call: GraphCall, id: string, poll: ContainerPoll, heartbeat?: () => Promise<void>): Promise<PublishOutcome | null> {
    for (let attempt = 0; attempt < poll.attempts; attempt++) {
      const status = containerStatusSchema.parse(await this.graph.request('GET', `/${id}`, { ...call, query: { fields: 'status_code,status' } }))
      if (status.status_code === 'FINISHED') return null
      if (status.status_code === 'ERROR' && /\b220(7003|7020|7052)\b/.test(status.status ?? '')) {
        return { kind: 'failed', retryable: true, code: 'media_download_failed', detail: `ERROR: ${status.status}`.slice(0, 500) }
      }
      if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') {
        return { kind: 'failed', retryable: false, code: 'container_error', detail: `${status.status_code}: ${status.status ?? 'no detail'}`.slice(0, 500) }
      }
      // Video processing outlasts the sweeper's window without a heartbeat.
      await heartbeat?.()
      await new Promise(resolve => setTimeout(resolve, poll.intervalMs))
    }
    return { kind: 'failed', retryable: true, code: 'container_timeout', detail: `Container ${id} was not ready in time` }
  }

  /**
   * Finds an uncertain post among the account's media by its caption; a story
   * among the account's live stories (`/{ig-user-id}/stories`, the last 24
   * hours), where nothing is published but the media, by its time
   * (`pickStory`).
   */
  async reconcile(call: GraphCall, input: ReconcileInput): Promise<ReconcileOutcome> {
    const story = formatOf(input.settings) === 'story'
    const result = mediaListSchema.parse(await this.graph.request('GET', `/${input.channel.externalId}/${story ? 'stories' : 'media'}`, {
      ...call, query: { fields: 'id,caption,timestamp,permalink', limit: '50' },
    }))
    const candidates = result.data.map(post => ({ id: post.id, text: story ? null : post.caption ?? null, createdAt: graphTime(post.timestamp),
      ...(post.permalink ? { url: post.permalink } : {}) }))
    return story ? pickStory(candidates, input) : pickPost(candidates, input)
  }

  /** A first comment on the account's own post: `POST /{ig-media-id}/comments`. */
  async comment(call: GraphCall, input: FirstCommentInput, permission: string): Promise<ReplyOutcome> {
    return instagramComment(this.graph, call, { mediaId: input.postExternalId, text: input.text }, permission)
  }
}
