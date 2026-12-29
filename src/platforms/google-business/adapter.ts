import { z } from 'zod'
import type { ChannelKind } from '../../db/schema.js'
import { conflict, invalid } from '../../errors.js'
import { checkFormat, formatsOf } from '../formats.js'
import { pickPost } from '../post-match.js'
import {
  RateLimited, ReauthRequired, type ChannelCredential, type ChannelLimits, type ChannelTarget, type ConnectedAccount, type DeletePostInput, type DeletePostOutcome,
  type EditPostInput, type EditPostOutcome, type MediaInfo, type DeleteMentionAnswerInput, type DeleteReplyOutcome, type MentionAnswerInput, type MentionsResult, type PlatformAdapter, type PlatformMention,
  type PublishInput, type PublishOutcome, type ReconcileInput, type ReconcileOutcome, type ReplyOutcome, type ResolvedProviderApp,
} from '../types.js'
import { classifyWrite, GoogleBusinessClient, GoogleBusinessError, type GoogleBusinessOptions } from './client.js'

export const googleBusinessScope = 'https://www.googleapis.com/auth/business.manage'
export const defaultGoogleBusinessScopes = [googleBusinessScope]

/** What Google's own editor takes; its API pages name no limit. */
export const googlePostMaxLength = 1_500
/** Google's limit for an answer to a review, in UTF-8 bytes. */
export const googleReplyMaxBytes = 4_096
/** The longest review kept: the column's limit (src/db/schema.ts, `mentions_text_length`). */
const maxReviewLength = 5_000
const photo = { minBytes: 10_240, maxBytes: 5 * 1024 * 1024, minSide: 250 }
/** Reads at a connect stop here: more accounts or places than anybody can choose from. */
const maxPages = 10
const maxLocations = 500

const accounts = 'mybusinessaccountmanagement.googleapis.com'
const information = 'mybusinessbusinessinformation.googleapis.com'
/** Reviews and posts are still in version 4 alone (https://developers.google.com/my-business/content/overview, read 2026-12-27). */
const business = 'mybusiness.googleapis.com'

/** The button of a post: where it leads, or, for `call`, the business's own number. */
export const postButtons = ['book', 'order', 'shop', 'learn_more', 'sign_up', 'call'] as const
const settingsSchema = z.strictObject({
  format: z.enum(['update']).optional(),
  button: z.union([
    z.strictObject({ type: z.literal('call') }),
    z.strictObject({ type: z.enum(postButtons).exclude(['call']), url: z.url({ protocol: /^https?$/ }).max(2_000) }),
  ]).optional(),
})

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive(), refresh_token: z.string().min(1).optional(),
  scope: z.string().max(4_000).optional(), refresh_token_expires_in: z.number().int().positive().optional() })
const accountsSchema = z.object({ accounts: z.array(z.object({ name: z.string().regex(/^accounts\/[\w-]{1,100}$/) })).default([]), nextPageToken: z.string().optional() })
const locationSchema = z.object({
  name: z.string().regex(/^locations\/[\w-]{1,100}$/), title: z.string().max(1_000).optional(), storeCode: z.string().max(200).optional(),
  storefrontAddress: z.object({ addressLines: z.array(z.string()).optional(), locality: z.string().optional() }).optional(),
})
const locationsSchema = z.object({ locations: z.array(locationSchema).default([]), nextPageToken: z.string().optional() })

const stars: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 }
const reviewId = /^[\w-]{1,500}$/
const reviewReplySchema = z.object({ comment: z.string().optional(), updateTime: z.string().optional() })
const reviewSchema = z.object({
  reviewId: z.string().regex(reviewId), starRating: z.string().optional(), comment: z.string().optional(), createTime: z.iso.datetime({ offset: true }),
  reviewer: z.object({ displayName: z.string().optional(), isAnonymous: z.boolean().optional() }).optional(),
  reviewReply: reviewReplySchema.optional(), reviewReplyUrl: z.string().optional(),
})
const reviewsSchema = z.object({ reviews: z.array(z.unknown()).default([]) })

const postName = /^accounts\/[\w-]{1,100}\/locations\/[\w-]{1,100}\/localPosts\/[\w-]{1,200}$/
const postSchema = z.object({ name: z.string().regex(postName), summary: z.string().optional(), createTime: z.string().optional(), state: z.string().optional(), searchUrl: z.string().optional() })
const postsSchema = z.object({ localPosts: z.array(postSchema).default([]) })

const locationPath = (channel: ChannelTarget) => {
  if (!/^accounts\/[\w-]{1,100}\/locations\/[\w-]{1,100}$/.test(channel.externalId)) throw new Error('Not a Business Profile location')
  return `/v4/${channel.externalId}`
}
const googleUrl = (value: string | undefined) => {
  if (!value || !URL.canParse(value) || value.length > 2_000) return null
  const { protocol, hostname } = new URL(value)
  return protocol === 'https:' && /(^|\.)google\.com$/.test(hostname) ? value : null
}
const grantEnd = (seconds: number | undefined) => seconds ? new Date(Date.now() + seconds * 1000) : null
const scopesOf = (scope: string | undefined) => scope ? { grantedScopes: scope.split(' ').filter(Boolean) } : {}
const isImage = (file: { mimeType: string }) => ['image/jpeg', 'image/png'].includes(file.mimeType)

/** A read, with Google's refusals as the collectors know them. */
async function guardRead<T>(run: () => Promise<T>) {
  try {
    return await run()
  } catch (error) {
    if (error instanceof GoogleBusinessError && error.failure.kind === 'http') {
      if (error.failure.status === 401) throw new ReauthRequired('Google token expired or revoked')
      // The quota is the project's: 300 requests a minute, none until Google approves it.
      if (error.failure.status === 429) throw new RateLimited('Google asked to slow down', 'app')
    }
    throw error
  }
}

/**
 * A business's place on Google Search and Maps, through the Business Profile
 * APIs: posts ("updates"), and the reviews people leave, which are read with
 * the mentions and answered as one (src/mentions.ts). Google gives the APIs to
 * projects it approves, and without that refuses every request.
 *
 * Google's rules (https://developers.google.com/my-business/content/policies,
 * read 2026-12-27): what is read is kept 30 days at most, is not averaged or
 * mixed, and an answer goes out only with a person's word for that answer.
 */
export class GoogleBusinessAdapter implements PlatformAdapter {
  readonly platform = 'google_business' as const
  readonly choosesAccounts = true
  readonly refreshBeforeMs = 5 * 60_000
  private readonly client: GoogleBusinessClient

  constructor(private readonly options: GoogleBusinessOptions & { redirectUri?: string } = {}) {
    this.client = new GoogleBusinessClient(options)
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.redirectUri())
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', (app.settings.scopes ?? defaultGoogleBusinessScopes).join(' '))
    // A refresh token is only issued with offline access and fresh consent.
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
    url.searchParams.set('state', state)
    return url.href
  }

  /** Every place the person manages; which of them become channels is the engine's to ask (`choosesAccounts`). */
  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    const redirectUri = this.redirectUri()
    let token: z.infer<typeof tokenSchema>
    try {
      token = await this.token(app, { code, redirect_uri: redirectUri, grant_type: 'authorization_code' })
    } catch (error) {
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http' && error.failure.status < 500) throw invalid('invalid_state', 'Google refused the authorization code')
      throw error
    }
    if (!token.refresh_token) throw invalid('invalid_state', 'Google did not grant offline access; connect again')
    const tokenExpiresAt = new Date(Date.now() + token.expires_in * 1000)
    const found = await this.locations(token.access_token)
    return found.map(({ account, location }) => {
      const address = [...location.storefrontAddress?.addressLines ?? [], location.storefrontAddress?.locality].filter(Boolean).join(', ')
      return { kind: 'google_location' as const, externalId: `${account}/${location.name}`, name: location.title || 'Google', ...(address ? { detail: address.slice(0, 300) } : {}),
        parentExternalId: account, token: token.access_token, refreshToken: token.refresh_token!, tokenExpiresAt, ...scopesOf(token.scope),
        access: { expiresAt: grantEnd(token.refresh_token_expires_in), dataAccessExpiresAt: null } }
    })
  }

  /** One managed through several accounts is taken once, under the first of them, so that connecting again finds the same. */
  private async locations(token: string) {
    try {
      return await guardRead(async () => {
        const names: string[] = []
        for (let page = 0, pageToken: string | undefined = undefined; page < maxPages; page++) {
          const read: z.infer<typeof accountsSchema> = accountsSchema.parse(await this.client.request('GET', accounts, '/v1/accounts', { token,
            query: { pageSize: '20', ...(pageToken ? { pageToken } : {}) } }))
          names.push(...read.accounts.map(account => account.name))
          pageToken = read.nextPageToken
          if (!pageToken) break
        }
        const found = new Map<string, { account: string, location: z.infer<typeof locationSchema> }>()
        for (const account of names.sort()) {
          for (let page = 0, pageToken: string | undefined = undefined; page < maxPages && found.size < maxLocations; page++) {
            const read: z.infer<typeof locationsSchema> = locationsSchema.parse(await this.client.request('GET', information, `/v1/${account}/locations`, { token,
              query: { readMask: 'name,title,storeCode,storefrontAddress', pageSize: '100', ...(pageToken ? { pageToken } : {}) } }))
            for (const location of read.locations) if (!found.has(location.name)) found.set(location.name, { account, location })
            pageToken = read.nextPageToken
            if (!pageToken) break
          }
        }
        return [...found.values()].slice(0, maxLocations)
      })
    } catch (error) {
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http' && error.failure.status === 403) {
        throw conflict('platform_access_missing', `Google refused the Business Profile API: ${error.failure.message}`)
      }
      throw error
    }
  }

  private async token(app: ResolvedProviderApp, form: Record<string, string>) {
    return tokenSchema.parse(await this.client.request('POST', 'oauth2.googleapis.com', '/token', { form: { client_id: app.externalAppId, client_secret: app.secret, ...form } }))
  }

  async refreshCredential(app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential> {
    if (!credential.refreshToken) throw new ReauthRequired('No refresh token stored')
    try {
      const token = await this.token(app, { refresh_token: credential.refreshToken, grant_type: 'refresh_token' })
      return { accessToken: token.access_token, ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
        expiresAt: new Date(Date.now() + token.expires_in * 1000), ...scopesOf(token.scope),
        ...(token.refresh_token_expires_in ? { access: { expiresAt: grantEnd(token.refresh_token_expires_in), dataAccessExpiresAt: null } } : {}) }
    } catch (error) {
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http' && error.failure.reason === 'invalid_grant') throw new ReauthRequired('Google refused the refresh token')
      throw error
    }
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }) {
    const location = input.channel.externalId.slice(input.channel.externalId.indexOf('/locations/') + 1)
    await guardRead(() => this.client.request('GET', information, `/v1/${location}`, { token: input.token, query: { readMask: 'name' } }))
  }

  limits(): ChannelLimits {
    return { maxLength: googlePostMaxLength, maxMedia: 1, ...formatsOf('google_location') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[]) {
    if (kind !== 'google_location') throw invalid('unsupported_channel', 'Not a Google Business Profile')
    checkFormat(kind, settings)
    if (!settingsSchema.safeParse(settings).success) throw invalid('invalid_settings', 'Google takes a format and a button, with the address it leads to unless it calls')
    if (media.length > 1) throw invalid('too_many_media', 'A post on Google has one photo at most')
    for (const file of media) {
      if (!isImage(file)) throw invalid('unsupported_media', 'Google takes JPEG and PNG photos')
      if (file.sizeBytes < photo.minBytes || file.sizeBytes > photo.maxBytes) throw invalid('invalid_media_size', 'Google takes photos between 10 KB and 5 MB')
      if (file.width && file.height && Math.min(file.width, file.height) < photo.minSide) throw invalid('image_too_small', 'Google takes photos of at least 250 pixels a side')
    }
  }

  async publish(_app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    if (input.media.some(file => !file.publicUrl)) return { kind: 'failed', retryable: false, code: 'public_media_unavailable', detail: 'PUBLIC_MEDIA_URL is not configured' }
    const { button } = settingsSchema.parse(input.settings)
    await input.beforeVisible?.()
    try {
      const post = postSchema.parse(await this.client.request('POST', business, `${locationPath(input.channel)}/localPosts`, { token: input.token, json: {
        topicType: 'STANDARD', summary: input.content,
        ...(button ? { callToAction: { actionType: button.type.toUpperCase(), ...('url' in button ? { url: button.url } : {}) } } : {}),
        ...(input.media.length ? { media: input.media.map(file => ({ mediaFormat: 'PHOTO', sourceUrl: file.publicUrl })) } : {}) } }))
      // Google keeps the refused post for the owner to see, and shows it to nobody.
      if (post.state === 'REJECTED') return { kind: 'failed', retryable: false, code: 'rejected', detail: 'Google refused the post for its content' }
      return { kind: 'published', externalId: post.name, ...(this.address(post)) }
    } catch (error) {
      return classifyWrite(error, true)
    }
  }

  private address(post: z.infer<typeof postSchema>) {
    const url = googleUrl(post.searchUrl)
    return url ? { url } : {}
  }

  async reconcile(_app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    const { localPosts } = postsSchema.parse(await guardRead(() => this.client.request('GET', business, `${locationPath(input.channel)}/localPosts`, { token: input.token, query: { pageSize: '100' } })))
    return pickPost(localPosts.filter(post => post.state !== 'REJECTED').map(post => {
      const createdAt = Date.parse(post.createTime ?? '')
      return { id: post.name, text: post.summary ?? null, createdAt: Number.isNaN(createdAt) ? null : createdAt, ...this.address(post) }
    }), input)
  }

  postChangeRules(kind: ChannelKind) {
    return kind === 'google_location' ? { formats: ['update'], permission: googleBusinessScope } : null
  }

  deletePost(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    return this.change(input, path => this.client.request('DELETE', business, path, { token: input.token }))
  }

  checkPostEdit() {
    // The engine has checked the length (`limits`); Google has no other rule.
  }

  editPost(_app: ResolvedProviderApp | null, input: EditPostInput): Promise<EditPostOutcome> {
    return this.change(input, path => this.client.request('PATCH', business, path, { token: input.token, query: { updateMask: 'summary' }, json: { summary: input.content } }))
  }

  /** Doing either twice changes nothing, so a lost answer is a failure worth trying again. */
  private async change(input: DeletePostInput, run: (path: string) => Promise<unknown>): Promise<DeletePostOutcome> {
    const gone = { kind: 'failed' as const, retryable: false, code: 'post_gone', detail: 'Google does not find the post' }
    if (!postName.test(input.postExternalId)) return gone
    try {
      await run(`/v4/${input.postExternalId}`)
      return { kind: 'done' }
    } catch (error) {
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http' && error.failure.status === 404) return gone
      return this.refusal(error, 'not_allowed')
    }
  }

  /** A refused answer or change, in the words the other platforms' have; `forbidden` is a 403 that is not about the login's scope. */
  private refusal(error: unknown, forbidden: 'reply_not_allowed' | 'not_allowed') {
    const outcome = classifyWrite(error, false)
    if (outcome.kind !== 'failed') throw error
    if (outcome.code === 'permission_missing') return { ...outcome, code: 'missing_permission', permission: googleBusinessScope }
    if (outcome.code === 'auth') return { ...outcome, code: 'channel_inactive' }
    return error instanceof GoogleBusinessError && error.failure.kind === 'http' && error.failure.status === 403 ? { ...outcome, code: forbidden } : outcome
  }

  /** The 50 reviews written or changed last: Google's order when none is asked for. */
  async mentions(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }): Promise<MentionsResult> {
    try {
      const { reviews } = reviewsSchema.parse(await guardRead(() => this.client.request('GET', business, `${locationPath(input.channel)}/reviews`, { token: input.token,
        query: { pageSize: '50' } })))
      return { kind: 'ok', mentions: reviews.flatMap(review => this.review(review) ?? []) }
    } catch (error) {
      // A place that is not verified, or no longer this account's.
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http' && [403, 404].includes(error.failure.status)) {
        return { kind: 'unavailable', reason: `Google refused the reviews: ${error.failure.message}` }
      }
      throw error
    }
  }

  /** Null for one in a form this engine does not know: the others still show. */
  private review(value: unknown): PlatformMention | null {
    const parsed = reviewSchema.safeParse(value)
    if (!parsed.success) return null
    const { data } = parsed
    const answeredAt = data.reviewReply ? new Date(data.reviewReply.updateTime ?? data.createTime) : null
    return { externalId: data.reviewId, kind: 'review', authorName: data.reviewer?.isAnonymous ? null : data.reviewer?.displayName?.slice(0, 200) || null, authorHandle: null,
      text: Array.from(data.comment ?? '').slice(0, maxReviewLength).join(''), url: googleUrl(data.reviewReplyUrl), publishedAt: new Date(data.createTime),
      rating: stars[data.starRating ?? ''] ?? null, answeredAt: answeredAt && Number.isNaN(answeredAt.getTime()) ? new Date(data.createTime) : answeredAt }
  }

  mentionAnswerRules(kind: ChannelKind) {
    return kind === 'google_location' ? { permission: googleBusinessScope, maxLength: googleReplyMaxBytes, lengthUnit: 'bytes' as const } : null
  }

  /**
   * Google writes an answer over the one that is there, so the review is read
   * first: one already answered, on Google or from another tool, is left as it
   * is. After a write whose answer was lost it is read once more, to tell.
   */
  async answerMention(_app: ResolvedProviderApp | null, input: MentionAnswerInput): Promise<ReplyOutcome> {
    if (!reviewId.test(input.mentionExternalId)) return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'Not a review' }
    const path = `${locationPath(input.channel)}/reviews/${input.mentionExternalId}`
    const answered = async () => {
      const { reviewReply } = z.object({ reviewReply: reviewReplySchema.optional() }).parse(await this.client.request('GET', business, path, { token: input.token }))
      return reviewReply ?? null
    }
    try {
      if (await answered()) return { kind: 'failed', retryable: false, code: 'already_answered', detail: 'The review has an answer on Google' }
    } catch (error) {
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http' && error.failure.status === 404) {
        return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Google does not find the review' }
      }
      return this.refusal(error, 'reply_not_allowed')
    }
    const sent = { kind: 'sent' as const, externalId: `${input.mentionExternalId}/reply` }
    try {
      await this.client.request('PUT', business, `${path}/reply`, { token: input.token, json: { comment: input.text } })
      return sent
    } catch (error) {
      const outcome = classifyWrite(error, true)
      if (outcome.kind === 'failed') return this.refusal(error, 'reply_not_allowed')
      const there = await answered().catch(() => null)
      return there?.comment?.trim() === input.text ? sent : outcome
    }
  }

  /**
   * Takes the answer away. Google does not document what it says of a review
   * that has none, so the review is read first, and once more after an answer
   * that was lost.
   */
  async deleteMentionAnswer(_app: ResolvedProviderApp | null, input: DeleteMentionAnswerInput): Promise<DeleteReplyOutcome> {
    if (!reviewId.test(input.mentionExternalId)) return { kind: 'failed', retryable: false, code: 'not_supported', detail: 'Not a review' }
    const path = `${locationPath(input.channel)}/reviews/${input.mentionExternalId}`
    const answered = async () => Boolean(z.object({ reviewReply: reviewReplySchema.optional() }).parse(await this.client.request('GET', business, path, { token: input.token })).reviewReply)
    try {
      if (await answered()) await this.client.request('DELETE', business, `${path}/reply`, { token: input.token })
      return { kind: 'done' }
    } catch (error) {
      if (error instanceof GoogleBusinessError && error.failure.kind === 'http') {
        if (error.failure.status === 404) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Google does not find the review' }
      } else if (!await answered().catch(() => true)) {
        return { kind: 'done' }
      }
      return this.refusal(error, 'not_allowed')
    }
  }

  private redirectUri() {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'Google Business Profile login is not configured on this engine')
    return this.options.redirectUri
  }
}
