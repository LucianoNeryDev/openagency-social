import { z } from 'zod'
import type { ChannelKind } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import type { LinkPreviewReader } from '../../link-preview.js'
import { mediaFileBytes } from '../../media.js'
import { checkFormat, formatsOf } from '../formats.js'
import { linksIn } from '../links.js'
import {
  RateLimited, ReauthRequired, type AccountActivityInput, type AccountActivityResult, type ChannelLimits, type ChannelTarget, type ConnectedAccount,
  type DeletePostInput, type DeletePostOutcome, type EditPostInput, type EditPostOutcome, type MediaFile, type MediaInfo, type PlatformAdapter,
  type PublishInput, type PublishOutcome, type ReconcileOutcome, type ResolvedProviderApp, type ResponsesResult,
} from '../types.js'
import { checkVideo, h264, type VideoRules } from '../video.js'
import { classifyPublish, defaultLinkedInVersion, LinkedInClient, LinkedInError, type LinkedInOptions } from './client.js'

const postPermission = 'w_member_social'
/** What LinkedIn's two self-serve products give: the member's ID and name, and posting as them. */
export const defaultLinkedInScopes = ['openid', 'profile', postPermission]

export const linkedinMaxLength = 3_000
const maxImages = 20
const maxImagePixels = 36_152_320
export const linkedinVideoRules: VideoRules = {
  platform: 'LinkedIn', maxBytes: 500 * 1024 * 1024, minMs: 3_000, maxMs: 30 * 60_000, videoCodecs: new Set(h264), audioCodecs: new Set(['mp4a']),
}

const settingsSchema = z.strictObject({ format: z.enum(['post']).optional() })
const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive(), scope: z.string().max(2_000).optional() })
/** `sub` is the member's ID for this app, the one of `urn:li:person:{id}`. */
const memberSchema = z.object({ sub: z.string().regex(/^[\w-]{1,100}$/), name: z.string().max(1_000).nullish(), picture: z.string().max(2_000).nullish() })
const imageUploadSchema = z.object({ value: z.object({ uploadUrl: z.string(), image: z.string().regex(/^urn:li:image:[\w-]+$/) }) })
const videoUploadSchema = z.object({ value: z.object({
  video: z.string().regex(/^urn:li:video:[\w-]+$/), uploadToken: z.string().nullish(),
  uploadInstructions: z.array(z.object({ uploadUrl: z.string(), firstByte: z.number().int().nonnegative(), lastByte: z.number().int().nonnegative() })).min(1).max(1_000),
}) })
const videoStatusSchema = z.object({ status: z.string() })
const postUrn = /^urn:li:(share|ugcPost):\d{1,30}$/

const isVideo = (file: { mimeType: string }) => file.mimeType === 'video/mp4'
const personUrn = (channel: ChannelTarget) => `urn:li:person:${channel.externalId}`
const postPath = (urn: string) => `/rest/posts/${encodeURIComponent(urn)}`
const postUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`

/**
 * A text in LinkedIn's "little text": its reserved characters are escaped, or
 * the post is cut off or refused. A `#` that starts a hashtag stays, so it
 * becomes one. (community-management/shares/little-text-format)
 */
export function littleText(text: string) {
  return text.replace(/[|{}@[\]()<>\\*_~]|#(?![\p{L}\p{N}])/gu, '\\$&')
}

/** The file cut where LinkedIn asks, whatever the size of the stored chunks: at most one part and one chunk in memory. */
async function* parts(file: MediaFile, sizes: number[]) {
  const chunks = file.chunks()[Symbol.asyncIterator]()
  let held: Buffer = Buffer.alloc(0)
  for (const size of sizes) {
    const pieces = [held]
    let length = held.length
    while (length < size) {
      const next = await chunks.next()
      if (next.done) throw new Error('The file is shorter than its size')
      pieces.push(next.value)
      length += next.value.length
    }
    const joined = Buffer.concat(pieces)
    held = joined.subarray(size)
    yield joined.subarray(0, size)
  }
}

/**
 * A member's own LinkedIn profile, posted to with LinkedIn's API instead of
 * the browser runner (`linkedin_profile`). Any app gets "Share on LinkedIn"
 * and "Sign In with LinkedIn": they post, edit and delete, and read nothing
 * but the member's name. Comments, numbers and messages are for partners
 * LinkedIn approves, so for those the profile is connected in the browser.
 * The token lasts 60 days and cannot be renewed: the member signs in again.
 * https://learn.microsoft.com/linkedin/marketing/community-management/shares/posts-api (read 2026-12-26)
 */
export class LinkedInAdapter implements PlatformAdapter {
  readonly platform = 'linkedin' as const
  private readonly client: LinkedInClient

  constructor(private readonly options: Omit<LinkedInOptions, 'version'> & { version?: string, redirectUri?: string, videoPoll?: { intervalMs: number, attempts: number },
    /** Reads the page a post links to; without it a link gets no card. */
    linkPreview?: LinkPreviewReader }) {
    this.client = new LinkedInClient({ ...options, version: options.version ?? defaultLinkedInVersion })
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    const url = new URL('https://www.linkedin.com/oauth/v2/authorization')
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.redirectUri())
    url.searchParams.set('state', state)
    url.searchParams.set('scope', (app.settings.scopes ?? defaultLinkedInScopes).join(' '))
    return url.href
  }

  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    const redirectUri = this.redirectUri()
    let token: z.infer<typeof tokenSchema>
    try {
      token = tokenSchema.parse((await this.client.request('POST', 'www.linkedin.com', '/oauth/v2/accessToken', { form: {
        grant_type: 'authorization_code', code, client_id: app.externalAppId, client_secret: app.secret, redirect_uri: redirectUri } })).payload)
    } catch (error) {
      if (error instanceof LinkedInError && error.failure.kind === 'http' && error.failure.status < 500) throw invalid('invalid_state', 'LinkedIn refused the authorization code')
      throw error
    }
    const member = await this.member(token.access_token)
    const expiresAt = new Date(Date.now() + token.expires_in * 1000)
    const scopes = token.scope?.split(/[\s,]+/).filter(Boolean)
    return [{ kind: 'linkedin_member', externalId: member.sub, name: member.name || 'LinkedIn', token: token.access_token, tokenExpiresAt: expiresAt,
      access: { expiresAt, dataAccessExpiresAt: null }, ...(scopes?.length ? { grantedScopes: scopes } : {}) }]
  }

  private async member(token: string) {
    return memberSchema.parse((await this.client.request('GET', 'api.linkedin.com', '/v2/userinfo', { token })).payload)
  }

  /** The one read there is, with LinkedIn's refusals as the collectors know them. */
  private async readMember(token: string) {
    try {
      return await this.member(token)
    } catch (error) {
      if (error instanceof LinkedInError && error.failure.kind === 'http') {
        if (error.failure.status === 401) throw new ReauthRequired('LinkedIn token expired or revoked')
        if (error.failure.status === 429) throw new RateLimited('LinkedIn asked to slow down')
      }
      throw error
    }
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { token: string }) {
    await this.readMember(input.token)
  }

  /** The profile's name and picture; its posts are not given to this kind of app. */
  async accountActivity(_app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    const member = await this.readMember(input.token)
    return { profile: { name: member.name ?? null, username: null, description: null, website: null, category: null,
      pictureUrl: member.picture?.startsWith('https://') ? member.picture : null }, posts: [] }
  }

  limits(): ChannelLimits {
    return { maxLength: linkedinMaxLength, maxMedia: maxImages, describesPhotos: true, ...formatsOf('linkedin_member') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[]) {
    if (kind !== 'linkedin_member') throw invalid('unsupported_channel', 'Not a LinkedIn profile of the API')
    checkFormat(kind, settings)
    if (!settingsSchema.safeParse(settings).success) throw invalid('invalid_settings', 'LinkedIn takes no channel settings but format')
    if (media.length > maxImages) throw invalid('too_many_media', `LinkedIn takes at most ${maxImages} images`)
    if (media.some(isVideo) && media.length > 1) throw invalid('unsupported_media', 'A LinkedIn post has images or one video, not both')
    for (const file of media) {
      if (isVideo(file)) checkVideo(file, linkedinVideoRules)
      else if (!['image/jpeg', 'image/png'].includes(file.mimeType)) throw invalid('unsupported_media', 'LinkedIn takes JPEG and PNG images and MP4 videos')
      else if ((file.width ?? 0) * (file.height ?? 0) >= maxImagePixels) throw invalid('image_too_large', 'LinkedIn takes images of fewer than 36,152,320 pixels')
    }
  }

  async publish(_app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    // An account of the browser's, on an engine whose runner is gone.
    if (input.channel.kind !== 'linkedin_member') return { kind: 'failed', retryable: false, code: 'platform_unavailable', detail: 'LinkedIn in the browser needs RUNNER_URL' }
    let content: Record<string, unknown> | undefined
    try {
      const media: Array<{ id: string, altText?: string }> = []
      for (const file of input.media) {
        const made = isVideo(file) ? await this.uploadVideo(input, file) : await this.uploadImage(input, file)
        if (typeof made !== 'string') return made
        media.push({ id: made, ...(file.description && !isVideo(file) ? { altText: file.description } : {}) })
        await input.heartbeat?.()
      }
      if (media.length === 1) content = { media: media[0] }
      else if (media.length) content = { multiImage: { images: media } }
      else content = await this.article(input)
    } catch (error) {
      return classifyPublish(error, false)
    }

    await input.beforeVisible?.()
    const outcome = await this.create(input, content)
    // The card is the engine's addition: a post LinkedIn refuses with one, and so did not make, goes out as it was written.
    return content && 'article' in content && outcome.kind === 'failed' && outcome.code === 'rejected' ? this.create(input) : outcome
  }

  private async create(input: PublishInput, content?: object): Promise<PublishOutcome> {
    try {
      const { headers } = await this.client.request('POST', 'api.linkedin.com', '/rest/posts', { token: input.token, json: {
        author: personUrn(input.channel), commentary: littleText(input.content), visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        ...(content ? { content } : {}), lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false } })
      const urn = headers.get('x-restli-id') ?? ''
      if (!postUrn.test(urn)) return { kind: 'uncertain', code: 'unexpected_response', detail: 'LinkedIn took the post without giving its ID' }
      return { kind: 'published', externalId: urn, url: postUrl(urn) }
    } catch (error) {
      return classifyPublish(error, true)
    }
  }

  /**
   * The card of the post's first link. LinkedIn reads no page for a post made
   * through its API and shows a bare address; the engine reads it instead. A
   * page that says nothing of itself leaves the post as it is.
   */
  private async article(input: PublishInput) {
    const [link] = linksIn(input.content)
    const page = link && await this.options.linkPreview?.(link.uri)
    if (!page) return undefined
    const { image } = page
    let thumbnail: string | undefined
    if (image && image.width * image.height < maxImagePixels) {
      try {
        thumbnail = await this.upload(input, image.bytes)
      } catch (error) {
        // One the post itself would meet too is met before it.
        if (error instanceof LinkedInError && error.failure.kind === 'http' && [401, 403, 429].includes(error.failure.status)) throw error
      }
    }
    return { article: { source: link.uri, title: page.title, ...(page.description ? { description: page.description } : {}), ...(thumbnail ? { thumbnail } : {}) } }
  }

  private async uploadImage(input: PublishInput, file: MediaFile) {
    return this.upload(input, await mediaFileBytes(file))
  }

  private async upload(input: PublishInput, bytes: Buffer) {
    const { value } = imageUploadSchema.parse((await this.client.request('POST', 'api.linkedin.com', '/rest/images?action=initializeUpload', { token: input.token,
      json: { initializeUploadRequest: { owner: personUrn(input.channel) } } })).payload)
    await this.client.upload(value.uploadUrl, bytes, input.token)
    return value.image
  }

  private async uploadVideo(input: PublishInput, file: MediaFile): Promise<string | PublishOutcome> {
    const { value } = videoUploadSchema.parse((await this.client.request('POST', 'api.linkedin.com', '/rest/videos?action=initializeUpload', { token: input.token,
      json: { initializeUploadRequest: { owner: personUrn(input.channel), fileSizeBytes: file.sizeBytes, uploadCaptions: false, uploadThumbnail: false } } })).payload)
    const steps = value.uploadInstructions
    // The parts must be the whole file, in order.
    if (steps.some((step, index) => step.firstByte !== (index ? steps[index - 1]!.lastByte + 1 : 0) || step.lastByte < step.firstByte)
      || steps.at(-1)!.lastByte !== file.sizeBytes - 1) return { kind: 'failed', retryable: true, code: 'unexpected_response', detail: 'LinkedIn asked for parts that are not the file' }
    const uploadedPartIds: string[] = []
    for await (const part of parts(file, steps.map(step => step.lastByte - step.firstByte + 1))) {
      await input.heartbeat?.()
      const { headers } = await this.client.upload(steps[uploadedPartIds.length]!.uploadUrl, part)
      const etag = headers.get('etag')?.replace(/^"(.*)"$/, '$1')
      if (!etag) return { kind: 'failed', retryable: true, code: 'unexpected_response', detail: 'LinkedIn did not confirm a part of the video' }
      uploadedPartIds.push(etag)
    }
    await this.client.request('POST', 'api.linkedin.com', '/rest/videos?action=finalizeUpload', { token: input.token,
      json: { finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken ?? '', uploadedPartIds } } })
    return await this.waitForVideo(input, value.video) ?? value.video
  }

  /**
   * Null when the video is ready, or when this app may not ask: LinkedIn does
   * not say that it may, and finishes the video under the post otherwise.
   */
  private async waitForVideo(input: PublishInput, video: string): Promise<PublishOutcome | null> {
    const poll = this.options.videoPoll ?? { intervalMs: 5_000, attempts: 120 }
    for (let attempt = 0; attempt < poll.attempts; attempt++) {
      let status: string
      try {
        ({ status } = videoStatusSchema.parse((await this.client.request('GET', 'api.linkedin.com', `/rest/videos/${encodeURIComponent(video)}`, { token: input.token })).payload))
      } catch (error) {
        if (error instanceof LinkedInError && error.failure.kind === 'http' && [403, 404].includes(error.failure.status)) return null
        throw error
      }
      if (status === 'AVAILABLE') return null
      if (status === 'PROCESSING_FAILED') return { kind: 'failed', retryable: false, code: 'media_processing_failed', detail: 'LinkedIn could not process the video' }
      await input.heartbeat?.()
      await new Promise(resolve => setTimeout(resolve, poll.intervalMs))
    }
    return { kind: 'failed', retryable: true, code: 'media_processing_timeout', detail: 'LinkedIn did not finish the video in time' }
  }

  /** The app cannot list the member's posts, so an answer that was lost is a person's to settle. */
  async reconcile(): Promise<ReconcileOutcome> {
    return { kind: 'ambiguous', detail: 'LinkedIn does not let this app read the profile\'s posts: look at the profile' }
  }

  async responses(): Promise<ResponsesResult> {
    return { kind: 'unavailable', reason: 'LinkedIn gives comments to approved partners only: connect the profile in the browser to read and answer them' }
  }

  postChangeRules(kind: ChannelKind) {
    return kind === 'linkedin_member' ? { formats: ['post'], permission: postPermission } : null
  }

  /** LinkedIn answers a post that is already gone as a deletion too. */
  deletePost(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    return this.change(() => this.client.request('DELETE', 'api.linkedin.com', postPath(input.postExternalId), { token: input.token }))
  }

  checkPostEdit() {
    // The engine has checked the length (`limits`); LinkedIn has no other rule.
  }

  editPost(_app: ResolvedProviderApp | null, input: EditPostInput): Promise<EditPostOutcome> {
    return this.change(() => this.client.request('POST', 'api.linkedin.com', postPath(input.postExternalId), { token: input.token, restMethod: 'PARTIAL_UPDATE',
      json: { patch: { $set: { commentary: littleText(input.content) } } } }))
  }

  /** Doing either twice changes nothing, so a lost answer is a failure worth trying again. */
  private async change(run: () => Promise<unknown>): Promise<DeletePostOutcome> {
    try {
      await run()
      return { kind: 'done' }
    } catch (error) {
      if (error instanceof LinkedInError && error.failure.kind === 'http' && error.failure.status === 404) {
        return { kind: 'failed', retryable: false, code: 'post_gone', detail: 'LinkedIn does not find the post' }
      }
      const outcome = classifyPublish(error, false)
      if (outcome.kind !== 'failed') throw error
      const { retryable, code, detail, reauth } = outcome
      return { kind: 'failed', retryable, code, detail, ...(reauth ? { reauth } : {}), ...(code === 'permission_missing' ? { permission: postPermission } : {}) }
    }
  }

  private redirectUri() {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'LinkedIn login is not configured on this engine')
    return this.options.redirectUri
  }
}

/** LinkedIn through both ways in: a `linkedin_member` over the API, the other kinds in the browser. */
export function withBrowser(api: LinkedInAdapter, browser: PlatformAdapter): PlatformAdapter {
  const of = (kind: ChannelKind): PlatformAdapter => kind === 'linkedin_member' ? api : browser
  return {
    platform: 'linkedin',
    authorizeUrl: (app, state) => api.authorizeUrl(app, state),
    finishConnect: (app, code) => api.finishConnect(app, code),
    checkCredential: (app, input) => api.checkCredential(app, input),
    limits: kind => of(kind).limits(kind),
    validateSettings: (kind, ...rest) => of(kind).validateSettings(kind, ...rest),
    publish: (app, input) => of(input.channel.kind).publish(app, input),
    reconcile: (app, input) => of(input.channel.kind).reconcile(app, input),
    accountActivity: (app, input) => of(input.channel.kind).accountActivity!(app, input),
    responses: (app, input) => of(input.channel.kind).responses!(app, input),
    postChangeRules: kind => api.postChangeRules(kind),
    deletePost: (app, input) => api.deletePost(app, input),
    checkPostEdit: () => api.checkPostEdit(),
    editPost: (app, input) => api.editPost(app, input),
    // The browser's own: it knows its kinds, and has none of these for a `linkedin_member`.
    replyRules: kind => browser.replyRules!(kind),
    reply: (app, input) => browser.reply!(app, input),
    findReply: (app, input) => browser.findReply!(app, input),
    firstComment: async (app, input) => await (of(input.channel.kind).firstComment?.(app, input))
      ?? { kind: 'failed', retryable: false, code: 'not_supported', detail: 'This channel takes no first comment' },
    messageRules: kind => browser.messageRules!(kind),
    conversations: (app, input) => browser.conversations!(app, input),
    conversationMessages: (app, input) => browser.conversationMessages!(app, input),
    sendMessage: (app, input) => browser.sendMessage!(app, input),
    findMessage: (app, input) => browser.findMessage!(app, input),
  }
}
