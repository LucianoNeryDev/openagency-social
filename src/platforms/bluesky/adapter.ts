import { z } from 'zod'
import type { ChannelKind, MetricName } from '../../db/schema.js'
import { EngineError, invalid } from '../../errors.js'
import { activityPostsPerRead, clipText } from '../activity.js'
import { checkFormat, firstCommentSchema, formatOf, formatsOf, splitThread, threadParts } from '../formats.js'
import { mediaFileBytes } from '../../media.js'
import { reactionRefusal } from '../meta/messages.js'
import { pickPost } from '../post-match.js'
import { pickOwnReply, type ReplyCandidate } from '../reply-match.js'
import { checkVideo, h264, hevc, type VideoRules } from '../video.js'
import {
  emojiOf, messageReactions, PostGone, ReauthRequired, replyAudiences, type AccessExpiry, type AccountActivityInput, type AccountActivityResult, type AccountMetricsInput, type AccountMetricsResult,
  type ChannelCredential, type ChannelLimits, type ChannelTarget, type CommentsOpenOutcome, type ConnectedAccount, type ConversationMessagesInput, type ConversationsInput,
  type ConversationsResult, type DeletePostInput, type DeletePostOutcome, type DeleteReplyInput, type DeleteReplyOutcome, type FindMessageInput,
  type FindReplyInput, type FindReplyOutcome, type FirstCommentInput, type HideCommentInput, type HideCommentOutcome, type LikeCommentInput, type LikeCommentOutcome, type MediaFile,
  type MediaInfo, type DeleteMentionAnswerInput, type MentionAnswerInput, type MentionRepostInput, type MentionsResult, type MessageReactionInput, type MessageReactionOutcome, type MessageRules, type MetricsInput, type MetricsResult, type PlatformAdapter, type PlatformMessage, type PlatformPostType,
  type PlatformResponse, type PublishInput, type PublishOutcome, type ReconcileInput, type ReconcileOutcome, type ReplyAudience, type ReplyInput, type ReplyOutcome,
  type ResolvedProviderApp, type ResponsesInput, type ResponsesResult, type SendMessageInput, type SendMessageOutcome, type SetCommentsOpenInput,
  type UndoMentionRepostInput,
} from '../types.js'
import { linkCard } from './card.js'
import { BlueskyClient, BlueskyError, classify, guardRead, scopeRefused, sessionEnded, type BlueskyOptions, type Refusal } from './client.js'
import { facetsOf, mentionedHandles, type Facet } from './facets.js'
import { contentId, keyAfter, recordKeys } from './records.js'

// Bluesky's API is open to every account: no app to register, no review and
// no price. An account is connected with an app password, which its owner
// makes in Bluesky's settings and can revoke there. Limits below are those of
// the published lexicons (@atproto/api 0.34.3, read 2026-12-26).

/** What a session may do, as its token names it: any app password's, and the direct messages an app password only has when its owner allowed them. */
const postScope = 'com.atproto.appPass'
const messageScope = 'com.atproto.appPassPrivileged'

/** 300 graphemes. The engine counts code points, which are never fewer, so nothing it lets through is refused. */
export const blueskyMaxLength = 300
const messageMaxLength = 1_000
const maxImages = 4
const maxImageBytes = 2_000_000
/** The lexicon says nothing of a video's length; Bluesky's video service refuses one that is too long before the post is made. */
const videoRules: VideoRules = { platform: 'Bluesky', maxBytes: 300_000_000, maxMs: 10 * 60_000, videoCodecs: new Set([...h264, ...hevc]) }
const postCollection = 'app.bsky.feed.post'
const likeCollection = 'app.bsky.feed.like'
const repostCollection = 'app.bsky.feed.repost'
/** Who can reply to a post is a record of its own, under the post's own key. */
const gateCollection = 'app.bsky.feed.threadgate'
/** Its rules; an empty list lets nobody reply but the account itself. */
const gateRules: Record<ReplyAudience, readonly string[]> = { mentioned: ['mentionRule'], following: ['followingRule'], followers: ['followerRule'], nobody: [] }
const gateAllow = (audience: ReplyAudience) => gateRules[audience].map(rule => ({ $type: `${gateCollection}#${rule}` }))

/** Read whole and written back whole, so what it says besides stays: `allow` absent lets everybody reply, and must stay absent. */
const gateSchema = z.object({ cid: z.string().min(1).max(200), value: z.looseObject({ hiddenReplies: z.array(z.string().max(8_192)).optional(), allow: z.array(z.unknown()).optional() }) })
type Gate = z.infer<typeof gateSchema>['value']
/** What the lexicon takes for a thread (read 2026-12-28). */
const maxHiddenReplies = 300
/** Tries when the record changes between the read and the write, as when its owner hides another in Bluesky's app. */
const gateTries = 3
/** How long a card's picture, a megabyte at most, may take to upload: past it the card goes without. */
const cardPictureTimeMs = 30_000
/** The most a card can take: its page and picture ten seconds each (`linkCard`), then the upload. */
const cardTimeMs = 60_000
const closed = (gate: Gate | undefined) => gate?.allow?.length === 0
const postGone = { kind: 'failed' as const, retryable: false, code: 'post_gone', detail: 'The post is no longer on Bluesky' }

/** Access tokens last about two hours; the session behind them ends after some weeks without a renewal. */
const refreshBeforeMs = 15 * 60_000
const maxResponsesPerRead = 300
/** Pages of the account's own posts read when looking for an uncertain reply. */
const findPages = 5
const messagesPerRead = 20
const conversationsPerRead = 25

const settingsSchema = z.strictObject({ format: z.enum(['post', 'thread']).optional(), firstComment: firstCommentSchema, replyAudience: z.enum(replyAudiences).optional() })
const did = z.string().max(2_048).regex(/^did:[a-z]+:[\w.:%-]+$/)
const optionalText = z.string().optional().nullable()
const count = z.number().int().nonnegative().optional()
const sessionSchema = z.object({ accessJwt: z.string().min(1).max(10_000), refreshJwt: z.string().min(1).max(10_000), handle: z.string().min(1).max(253), did })
const claimsSchema = z.object({ scope: z.string().max(200).optional(), exp: z.number().positive().optional() })
const strongRef = z.object({ uri: z.string().max(8_192), cid: z.string().min(1).max(200) })
const recordSchema = z.object({ text: optionalText, createdAt: optionalText, reply: z.object({ root: strongRef, parent: strongRef }).optional(), embed: z.object({ $type: z.string().optional() }).optional() })
const likesSchema = z.object({ records: z.array(z.object({ uri: z.string().max(8_192), value: z.object({ subject: z.object({ uri: z.string() }).optional().catch(undefined) }) })) })
const recordsSchema = z.object({ cursor: z.string().max(1_000).optional(), records: z.array(strongRef.extend({ value: recordSchema })).max(100) })
const postViewSchema = strongRef.extend({
  author: z.object({ did, handle: optionalText, displayName: optionalText }),
  record: recordSchema, indexedAt: optionalText, embed: z.object({ $type: z.string().optional() }).optional(),
  replyCount: count, repostCount: count, likeCount: count, quoteCount: count, bookmarkCount: count,
  viewer: z.object({ like: z.string().max(8_192).optional(), repost: z.string().max(8_192).optional(), replyDisabled: z.boolean().optional() }).optional(),
})
type PostView = z.infer<typeof postViewSchema>
const postsSchema = z.object({ posts: z.array(postViewSchema).max(25) })
const feedSchema = z.object({ feed: z.array(z.object({ post: postViewSchema, reason: z.unknown().optional() })).max(100) })
/** A thread's nodes are read one at a time: one that is gone or blocked has no `post`. */
const nodeSchema = z.object({ post: postViewSchema.optional().catch(undefined), replies: z.array(z.unknown()).optional() })
/** Newest first; what the account itself did is not among them. */
const notificationsSchema = z.object({ notifications: z.array(postViewSchema.extend({ reason: z.string(), record: z.unknown() })).max(100) })
const mentionReasons = ['mention', 'quote'] as const
const profileSchema = z.object({ handle: z.string(), displayName: optionalText, description: optionalText, website: optionalText, avatar: optionalText,
  followersCount: count, followsCount: count, postsCount: count })
const blobSchema = z.looseObject({ $type: z.literal('blob') })
const jobSchema = z.object({ jobId: z.string().min(1).max(500).optional(), state: z.string().optional(), blob: blobSchema.optional(), error: optionalText, message: optionalText, failureCode: optionalText })
const chatMessageSchema = z.object({ $type: z.string().optional(), id: z.string().min(1).max(400), text: z.string().optional(), sentAt: z.string().max(40),
  sender: z.object({ did: z.string() }).optional(), embed: z.unknown().optional(),
  // The whole earlier message, or what is left of one that was deleted.
  replyTo: z.object({ id: z.string().min(1).max(400) }).optional().catch(undefined),
  reactions: z.array(z.object({ value: z.string().max(64), sender: z.object({ did: z.string() }) })).max(1_000).optional().catch(undefined) })
const reactedSchema = z.object({ message: z.object({ reactions: z.array(z.object({ value: z.string().max(64), sender: z.object({ did: z.string() }) })).max(1_000).default([]) }) })
/** An emoji without the mark that asks for its coloured form, which some apps leave out. */
const plainEmoji = (value: string) => value.replaceAll('\uFE0F', '')
const conversationSchema = z.object({
  id: z.string().min(1).max(400), kind: z.object({ $type: z.string().optional() }).optional(), lastMessage: z.object({ sentAt: z.string().max(40).optional() }).optional(),
  lastReaction: z.object({ reaction: z.object({ createdAt: z.string().max(40) }) }).optional().catch(undefined),
  members: z.array(z.object({ did, handle: optionalText, displayName: optionalText })).max(100),
})

const isVideo = (file: { mimeType: string }) => file.mimeType === 'video/mp4'
const clip = (value: string | null | undefined, length: number) => value ? Array.from(value).slice(0, length).join('') : null
const httpsUrl = (value: string | null | undefined) => value?.startsWith('https://') && value.length <= 2_000 ? value : null
const date = (value: string | null | undefined) => {
  const time = value ? Date.parse(value) : NaN
  return Number.isNaN(time) ? null : new Date(time)
}

/** A post's address split: whose it is and its key. Null for anything but a post. */
function postAddress(uri: string) {
  const match = /^at:\/\/(did:[a-z]+:[\w.:%-]+)\/app\.bsky\.feed\.post\/([\w.~:-]{1,512})$/.exec(uri)
  return match ? { repo: match[1]!, rkey: match[2]! } : null
}

/** A repost's address split, as `postAddress`. */
function repostAddress(uri: string) {
  const match = /^at:\/\/(did:[a-z]+:[\w.:%-]+)\/app\.bsky\.feed\.repost\/([\w.~:-]{1,512})$/.exec(uri)
  return match ? { repo: match[1]!, rkey: match[2]! } : null
}

/** Its page on the web. */
function postUrl(uri: string) {
  const address = postAddress(uri)
  return address ? `https://bsky.app/profile/${address.repo}/post/${address.rkey}` : undefined
}

/** When a post was made: its writer names the time, so never later than Bluesky first saw it. */
function madeAt(post: PostView) {
  const [said, seen] = [date(post.record.createdAt), date(post.indexedAt)]
  return said && seen ? new Date(Math.min(said.getTime(), seen.getTime())) : said ?? seen
}

/** What a session's token says of itself. Read, not verified: it came from Bluesky over TLS, and Bluesky checks it on every request. */
function claims(token: string): z.infer<typeof claimsSchema> {
  try {
    return claimsSchema.parse(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')))
  } catch {
    return {}
  }
}

const tokenEnd = (token: string) => {
  const { exp } = claims(token)
  // Unknown: renewed soon rather than used past its end.
  return new Date(exp ? exp * 1000 : Date.now() + 60 * 60_000)
}

/** The engine renews the session by itself for as long as it runs, so it has no end to announce. */
const noEnd: AccessExpiry = { expiresAt: null, dataAccessExpiresAt: null }

/** How an app password looks (`xxxx-xxxx-xxxx-xxxx`). The account's own password is refused before it leaves the engine. */
export const appPasswordPattern = /^[a-z0-9]{4}(?:-[a-z0-9]{4}){3}$/i

/** Bluesky accounts over the AT Protocol, on Bluesky's own servers. */
export class BlueskyAdapter implements PlatformAdapter {
  readonly platform = 'bluesky' as const
  readonly refreshBeforeMs = refreshBeforeMs
  readonly keepAlive = true
  private readonly client: BlueskyClient

  constructor(private readonly options: BlueskyOptions & { videoPoll?: { intervalMs: number, attempts: number } } = {}) {
    this.client = new BlueskyClient(options)
  }

  authorizeUrl(): string {
    throw invalid('unsupported_channel', 'Bluesky accounts are connected with an app password')
  }

  async finishConnect(): Promise<ConnectedAccount[]> {
    throw invalid('unsupported_channel', 'Bluesky accounts are connected with an app password')
  }

  /**
   * Signs in once with an app password and keeps the session, never the
   * password. Bluesky allows ten sign-ins a day per account, so nothing else
   * here signs in: the session is renewed instead.
   */
  async connectAccount(input: { identifier: string, appPassword: string }): Promise<ConnectedAccount> {
    let session: z.infer<typeof sessionSchema>
    try {
      session = sessionSchema.parse(await this.client.procedure('com.atproto.server.createSession', { json: { identifier: input.identifier, password: input.appPassword }, secrets: [input.appPassword] }))
    } catch (error) {
      const failure = error instanceof BlueskyError && error.failure.kind === 'http' ? error.failure : null
      if (failure?.status === 429) throw new EngineError(429, 'rate_limited', 'Bluesky takes no more sign-ins of this account for now', failure.until ? { until: failure.until.toISOString() } : undefined)
      if (failure?.error === 'AccountTakedown') throw invalid('account_unavailable', 'Bluesky has suspended this account')
      if (failure && failure.status < 500) throw invalid('login_refused', 'Bluesky refused the account name or the app password')
      throw new EngineError(503, 'platform_unavailable', 'Bluesky did not answer; try again')
    }
    const { scope } = claims(session.accessJwt)
    if (scope && scope !== postScope && scope !== messageScope) {
      await this.client.procedure('com.atproto.server.deleteSession', { token: session.refreshJwt }).catch(() => undefined)
      throw invalid('app_password_required', 'Use an app password made in Bluesky\'s settings, not the account\'s own password')
    }
    return { kind: 'bluesky_account', externalId: session.did, name: `@${session.handle}`, token: session.accessJwt, refreshToken: session.refreshJwt,
      tokenExpiresAt: tokenEnd(session.accessJwt), grantedScopes: scope === messageScope ? [postScope, messageScope] : [postScope], access: noEnd }
  }

  async refreshCredential(_app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential> {
    if (!credential.refreshToken) throw new ReauthRequired('The channel holds no Bluesky session')
    try {
      const session = sessionSchema.parse(await this.client.procedure('com.atproto.server.refreshSession', { token: credential.refreshToken }))
      return { accessToken: session.accessJwt, refreshToken: session.refreshJwt, expiresAt: tokenEnd(session.accessJwt), access: noEnd }
    } catch (error) {
      // Here an expired token is the session's own: nothing renews it.
      if (sessionEnded(error) || (error instanceof BlueskyError && error.failure.kind === 'http' && error.failure.error === 'ExpiredToken')) {
        throw new ReauthRequired('The Bluesky session ended or its app password was revoked')
      }
      throw error
    }
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { token: string }): Promise<AccessExpiry> {
    await guardRead(() => this.client.query('com.atproto.server.getSession', { token: input.token }))
    return noEnd
  }

  limits(): ChannelLimits {
    return { maxLength: blueskyMaxLength, maxMedia: maxImages, firstCommentMaxLength: blueskyMaxLength, describesPhotos: true, replyAudiences, ...formatsOf('bluesky_account') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
    if (kind !== 'bluesky_account') throw invalid('unsupported_channel', 'Not a Bluesky account')
    checkFormat(kind, settings)
    const parsed = settingsSchema.safeParse(settings)
    if (!parsed.success) throw invalid('invalid_settings', `Bluesky takes no channel settings but format, firstComment and replyAudience (${replyAudiences.join(', ')})`)
    const thread = parsed.data.format === 'thread'
    if (thread && parsed.data.firstComment) throw invalid('invalid_settings', 'A thread takes no first comment')
    const parts = thread && content !== undefined ? splitThread(content) : null
    if (parts && (parts.length < threadParts.min || parts.length > threadParts.max)) {
      throw invalid('invalid_thread', `A Bluesky thread has ${threadParts.min} to ${threadParts.max} posts, separated by lines holding only ---`, { parts: parts.length })
    }
    for (const [index, text] of (parts ?? [content, parsed.data.firstComment]).entries()) {
      const length = Array.from(text ?? '').length
      if (length > blueskyMaxLength) {
        throw invalid('content_too_long', `${parts ? `Post ${index + 1} of the thread` : 'The text'} is too long for Bluesky`, { ...(parts ? { part: index + 1 } : {}), length, maxLength: blueskyMaxLength })
      }
    }
    if (media.some(isVideo)) {
      if (media.length > 1) throw invalid('mixed_media', 'A Bluesky post takes one video, or up to four images')
      checkVideo(media[0]!, videoRules)
      return
    }
    if (media.length > maxImages) throw invalid('too_many_media', `Bluesky takes at most ${maxImages} images`)
    if (media.some(file => !['image/jpeg', 'image/png'].includes(file.mimeType) || file.sizeBytes > maxImageBytes)) {
      throw invalid('unsupported_media', 'Bluesky takes JPEG or PNG images up to 2 MB and MP4 videos')
    }
  }

  async publish(_app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    const thread = formatOf(input.settings) === 'thread'
    const { replyAudience } = input.settings as z.infer<typeof settingsSchema>
    const records: Array<Record<string, unknown>> = []
    try {
      const uploaded = await this.embed(input)
      if ('refused' in uploaded) return uploaded.refused
      const madeAt = Date.now()
      for (const [index, text] of (thread ? splitThread(input.content) : [input.content]).entries()) {
        const record = await this.post(input.token, text, { madeAt: madeAt + index })
        // Photos and the video go with the first; each is made a moment after the one before, so they stay in order.
        records.push({ ...record, ...(index || !uploaded.embed ? await this.card(input.token, record.facets ?? []) : uploaded) })
        await input.heartbeat?.()
      }
    } catch (error) {
      return classify(error, false)
    }
    await input.beforeVisible?.()
    try {
      const uri = thread || replyAudience ? await this.createTogether(input.token, input.channel, records, replyAudience) : (await this.create(input.token, input.channel, postCollection, records[0]!)).uri
      return { kind: 'published', externalId: uri, url: postUrl(uri)! }
    } catch (error) {
      return classify(error, true)
    }
  }

  /**
   * A thread's posts, written in one request that Bluesky takes whole or not
   * at all, so a thread is never left half published. Each names the first
   * and the one before it by address and content, worked out here. Who can
   * reply goes in the same request, so a post is never open to all meanwhile.
   */
  private async createTogether(token: string, channel: ChannelTarget, records: Array<Record<string, unknown>>, audience?: ReplyAudience) {
    const keys = recordKeys(records.length)
    let root: z.infer<typeof strongRef> | undefined
    let parent: z.infer<typeof strongRef> | undefined
    const writes: Array<Record<string, unknown>> = records.map((record, index) => {
      const value = root && parent ? { ...record, reply: { root, parent } } : record
      parent = { uri: `at://${channel.externalId}/${postCollection}/${keys[index]}`, cid: contentId(value) }
      root ??= parent
      return { $type: 'com.atproto.repo.applyWrites#create', collection: postCollection, rkey: keys[index], value }
    })
    if (audience) {
      writes.push({ $type: 'com.atproto.repo.applyWrites#create', collection: gateCollection, rkey: keys[0],
        value: { $type: gateCollection, post: root!.uri, allow: gateAllow(audience), createdAt: records[0]!.createdAt } })
    }
    await this.client.procedure('com.atproto.repo.applyWrites', { token, json: { repo: channel.externalId, writes } })
    return root!.uri
  }

  /** A post's text with its links, hashtags and mentions marked. A mentioned handle nobody has stays plain text; a lookup that fails stops the post, unsent. */
  private async post(token: string, text: string, { deadlineInMs, madeAt = Date.now() }: { deadlineInMs?: () => number, madeAt?: number } = {}) {
    const dids = new Map<string, string>()
    for (const handle of mentionedHandles(text).slice(0, 10)) {
      try {
        dids.set(handle, z.object({ did }).parse(await this.client.query('com.atproto.identity.resolveHandle', { token, query: { handle }, deadlineInMs })).did)
      } catch (error) {
        if (!(error instanceof BlueskyError) || error.failure.kind !== 'http' || error.failure.status !== 400 || error.failure.error === 'ExpiredToken' || sessionEnded(error)) throw error
      }
    }
    const facets = facetsOf(text, dids)
    return { $type: postCollection, text, ...(facets.length ? { facets } : {}), createdAt: new Date(madeAt).toISOString() }
  }

  private async create(token: string, channel: ChannelTarget, collection: string, record: Record<string, unknown>, deadlineInMs?: () => number) {
    const created = strongRef.parse(await this.client.procedure('com.atproto.repo.createRecord', { token, deadlineInMs, json: { repo: channel.externalId, collection, record } }))
    if (collection === postCollection && !postAddress(created.uri)) throw new Error('Unexpected post address')
    return created
  }

  /** The files, uploaded: nothing is visible until a post names them. Or why they cannot be. */
  private async embed(input: PublishInput): Promise<{ embed?: Record<string, unknown> } | { refused: Refusal }> {
    if (!input.media.length) return {}
    const ratio = (file: MediaFile) => file.width && file.height ? { aspectRatio: { width: file.width, height: file.height } } : {}
    const [first] = input.media
    if (isVideo(first!)) {
      const uploaded = await this.uploadVideo(input, first!)
      return 'refused' in uploaded ? uploaded : { embed: { $type: 'app.bsky.embed.video', video: uploaded.blob, ...ratio(first!) } }
    }
    const images: unknown[] = []
    for (const file of input.media) {
      const bytes = await mediaFileBytes(file)
      const { blob } = z.object({ blob: blobSchema }).parse(await this.client.procedure('com.atproto.repo.uploadBlob', { token: input.token,
        file: { mimeType: file.mimeType, sizeBytes: bytes.length, chunks: async function* () { yield bytes } } }))
      images.push({ image: blob, alt: file.description ?? '', ...ratio(file) })
      await input.heartbeat?.()
    }
    return { embed: { $type: 'app.bsky.embed.images', images } }
  }

  /** The preview card of the first link of a post or a comment; none rather than one that fails for it. */
  private async card(token: string, facets: Facet[]): Promise<{ embed?: Record<string, unknown> }> {
    const link = facets.flatMap(facet => facet.features).find(feature => feature.$type === 'app.bsky.richtext.facet#link')
    const card = link && await linkCard(this.options.fetch ?? fetch, link.uri)
    if (!card) return {}
    const { image, ...external } = card
    let thumb: unknown
    if (image) {
      try {
        thumb = z.object({ blob: blobSchema }).parse(await this.client.procedure('com.atproto.repo.uploadBlob', { token, deadlineInMs: () => cardPictureTimeMs,
          file: { mimeType: image.mimeType, sizeBytes: image.bytes.length, chunks: async function* () { yield image.bytes } } })).blob
      } catch (error) {
        // A session to renew or a limit reached would stop the post too: better before it than at it.
        if (error instanceof BlueskyError && error.failure.kind === 'http' && (error.failure.error === 'ExpiredToken' || error.failure.status === 429 || sessionEnded(error))) throw error
      }
    }
    return { embed: { $type: 'app.bsky.embed.external', external: { ...external, ...(thumb ? { thumb } : {}) } } }
  }

  /**
   * Bluesky's video service takes the file, encodes it and stores it on the
   * account's server, for which it gets a token of its own, good for that
   * and for half an hour.
   */
  private async uploadVideo(input: PublishInput, file: MediaFile): Promise<{ blob: z.infer<typeof blobSchema> } | { refused: Refusal }> {
    const refused = (retryable: boolean, code: string, detail: string) => ({ refused: { kind: 'failed' as const, retryable, code, detail } })
    const { didDoc } = z.object({ didDoc: z.object({ service: z.array(z.object({ id: z.string(), serviceEndpoint: z.unknown() })) }).optional() })
      .parse(await this.client.query('com.atproto.server.getSession', { token: input.token }))
    const server = didDoc?.service.find(service => service.id.endsWith('#atproto_pds'))?.serviceEndpoint
    if (typeof server !== 'string' || !URL.canParse(server)) return refused(true, 'unexpected_response', 'Bluesky did not say which server holds the account')
    const { token } = z.object({ token: z.string().min(1) }).parse(await this.client.query('com.atproto.server.getServiceAuth', { token: input.token,
      query: { aud: `did:web:${new URL(server).host}`, lxm: 'com.atproto.repo.uploadBlob', exp: String(Math.floor(Date.now() / 1000) + 30 * 60) } }))
    // The answer is the job, or holds it; the same file sent again names the job it already has (`already_exists`).
    const jobOf = (payload: unknown) => jobSchema.parse((payload as { jobStatus?: unknown } | null)?.jobStatus ?? payload)
    const beat = setInterval(() => void input.heartbeat?.().catch(() => undefined), 30_000)
    let job: z.infer<typeof jobSchema>
    try {
      job = jobOf(await this.client.procedure('app.bsky.video.uploadVideo', { service: 'video', token, query: { did: input.channel.externalId, name: `${file.id}.mp4` },
        file: { mimeType: 'video/mp4', sizeBytes: file.sizeBytes, chunks: file.chunks } }))
    } catch (error) {
      return { refused: videoRefusal(error) }
    } finally {
      clearInterval(beat)
    }
    const poll = this.options.videoPoll ?? { intervalMs: 3_000, attempts: 300 }
    for (let attempt = 0; attempt < poll.attempts; attempt++) {
      if (job.blob) return { blob: job.blob }
      if (job.state === 'JOB_STATE_FAILED') {
        const detail = `${job.failureCode ?? job.error ?? 'failed'}: ${job.message ?? 'no detail'}`.slice(0, 500)
        return refused(['generic_failure', 'pds_upload_failure'].includes(job.failureCode ?? ''), 'media_processing_failed', detail)
      }
      if (!job.jobId) return refused(true, 'unexpected_response', 'Bluesky did not name the video\'s job')
      await input.heartbeat?.()
      await new Promise(resolve => setTimeout(resolve, poll.intervalMs))
      try {
        job = { jobId: job.jobId, ...jobOf(await this.client.query('app.bsky.video.getJobStatus', { service: 'video', token, query: { jobId: job.jobId } })) }
      } catch (error) {
        return { refused: videoRefusal(error) }
      }
    }
    return refused(true, 'media_processing_timeout', 'Bluesky did not finish the video in time')
  }

  /** The account's own records, read from its server: a post is there as soon as it is made. */
  private async ownPosts(token: string, channel: ChannelTarget, cursor?: string) {
    return recordsSchema.parse(await this.client.query('com.atproto.repo.listRecords', { token, query: { repo: channel.externalId, collection: postCollection, limit: '100', ...(cursor ? { cursor } : {}) } }))
  }

  async reconcile(_app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    const { records } = await guardRead(() => this.ownPosts(input.token, input.channel))
    // A thread is found by its first post: the others are replies to it.
    const content = formatOf(input.settings) === 'thread' ? splitThread(input.content)[0] ?? '' : input.content
    return pickPost(records.filter(record => !record.value.reply).map(record => {
      const url = postUrl(record.uri)
      return { id: record.uri, text: record.value.text ?? null, createdAt: date(record.value.createdAt)?.getTime() ?? null, ...(url ? { url } : {}) }
    }), { ...input, content })
  }

  private async posts(token: string, uris: string[], deadlineInMs?: () => number) {
    return postsSchema.parse(await this.client.query('app.bsky.feed.getPosts', { token, query: { uris }, deadlineInMs })).posts
  }

  /** Bluesky counts no views. */
  async metrics(_app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    return guardRead(async () => {
      const [post] = await this.posts(input.token, [input.externalId])
      if (!post) {
        const address = postAddress(input.externalId)
        input.spendCall?.()
        if (address && !await this.own(input.token, input.channel, address.rkey)) throw new PostGone('The post is no longer on Bluesky')
        throw new Error('Bluesky did not return the post')
      }
      const { likeCount: likes, replyCount: comments, repostCount: reposts, quoteCount: quotes, bookmarkCount: saves } = post
      const shares = reposts === undefined && quotes === undefined ? undefined : (reposts ?? 0) + (quotes ?? 0)
      const values = Object.fromEntries(Object.entries({ likes, comments, shares, saves }).filter(([, value]) => value !== undefined))
      return { values, unavailable: (['views', 'likes', 'comments', 'shares', 'saves'] satisfies MetricName[]).filter(name => !(name in values)) }
    })
  }

  /** One of the account's own posts on its server; null when it is not there. */
  private async own(token: string, channel: ChannelTarget, rkey: string, deadlineInMs?: () => number) {
    try {
      return strongRef.extend({ value: recordSchema }).parse(await this.client.query('com.atproto.repo.getRecord', { token, deadlineInMs, query: { repo: channel.externalId, collection: postCollection, rkey } }))
    } catch (error) {
      if (error instanceof BlueskyError && error.failure.kind === 'http' && error.failure.error === 'RecordNotFound') return null
      throw error
    }
  }

  private async profile(token: string, channel: ChannelTarget) {
    return profileSchema.parse(await this.client.query('app.bsky.actor.getProfile', { token, query: { actor: channel.externalId } }))
  }

  async accountMetrics(_app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    const { followersCount: followers, followsCount: following, postsCount: posts } = await guardRead(() => this.profile(input.token, input.channel))
    const values = Object.fromEntries(Object.entries({ followers, following, posts }).filter(([, value]) => value !== undefined))
    return { values, unavailable: ['views', ...(followers === undefined ? ['followers' as const] : [])] }
  }

  async accountActivity(_app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    return guardRead(async () => {
      const me = await this.profile(input.token, input.channel)
      input.spendCall?.()
      const { feed } = feedSchema.parse(await this.client.query('app.bsky.feed.getAuthorFeed', { token: input.token,
        query: { actor: input.channel.externalId, filter: 'posts_no_replies', limit: String(activityPostsPerRead) } }))
      return {
        profile: { name: me.displayName || null, username: me.handle, description: me.description || null, website: httpsUrl(me.website), category: null, pictureUrl: httpsUrl(me.avatar) },
        // A repost is someone else's post, or an old one of its own.
        posts: feed.filter(entry => !entry.reason && entry.post.author.did === input.channel.externalId).map(({ post }) => ({ externalId: post.uri,
          type: postTypes[post.embed?.$type ?? ''] ?? (post.embed ? 'other' : 'text'), text: clipText(post.record.text), url: postUrl(post.uri) ?? null, publishedAt: madeAt(post) })),
      }
    })
  }

  /** From the account's own notifications; asking does not mark them as seen. */
  async mentions(_app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>): Promise<MentionsResult> {
    const { notifications } = notificationsSchema.parse(await guardRead(() => this.client.query('app.bsky.notification.listNotifications', { token: input.token,
      query: { reasons: [...mentionReasons], limit: '50' } })))
    return { kind: 'ok', mentions: notifications.flatMap((entry) => {
      const kind = mentionReasons.find(reason => reason === entry.reason)
      const record = recordSchema.safeParse(entry.record)
      const publishedAt = record.success ? madeAt({ ...entry, record: record.data }) : null
      return kind && record.success && publishedAt && entry.author.did !== input.channel.externalId ? [{ externalId: entry.uri, kind, authorName: clip(entry.author.displayName, 200),
        authorHandle: entry.author.handle ?? null, text: clip(record.data.text, 5_000) ?? '', url: postUrl(entry.uri) ?? null, publishedAt }] : []
    }) }
  }

  /** Any post that takes replies can be answered, whoever wrote it. */
  mentionAnswerRules(kind: ChannelKind) {
    return this.replyRules(kind)
  }

  async answerMention(_app: ResolvedProviderApp | null, input: MentionAnswerInput): Promise<ReplyOutcome> {
    return this.answer(input.token, input.channel, input.mentionExternalId, input.text)
  }

  async deleteMentionAnswer(_app: ResolvedProviderApp | null, input: DeleteMentionAnswerInput): Promise<DeleteReplyOutcome> {
    return this.removePost(input.token, input.channel, input.answerExternalId, 'comment_gone')
  }

  mentionRepostPermission(kind: ChannelKind) {
    return this.replyRules(kind)?.permission ?? null
  }

  /** Bluesky says whether the account reposted it already, from here or anywhere: that one stands, if it is still there. */
  async repostMention(_app: ResolvedProviderApp | null, input: MentionRepostInput): Promise<ReplyOutcome> {
    let post
    try {
      [post] = await this.posts(input.token, [input.mentionExternalId])
      const already = post?.viewer?.repost
      if (already && await this.stands(input.token, input.channel, repostCollection, already)) return { kind: 'sent', externalId: already }
    } catch (error) {
      return refusedReply(classify(error, false))
    }
    if (!post) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Bluesky no longer has this post' }
    try {
      const { uri } = await this.create(input.token, input.channel, repostCollection, { $type: repostCollection, subject: { uri: post.uri, cid: post.cid }, createdAt: new Date().toISOString() })
      return { kind: 'sent', externalId: uri }
    } catch (error) {
      return refusedReply(classify(error, true))
    }
  }

  /** What Bluesky says of a post can still name a repost or like just taken back: the account's own records know. */
  private async stands(token: string, channel: ChannelTarget, collection: string, uri: string) {
    try {
      await this.client.query('com.atproto.repo.getRecord', { token, query: { repo: channel.externalId, collection, rkey: uri.split('/').at(-1)! } })
      return true
    } catch (error) {
      if (error instanceof BlueskyError && error.failure.kind === 'http' && error.failure.error === 'RecordNotFound') return false
      throw error
    }
  }

  /** The repost is the account's own record: deleting it leaves the post alone, and one already gone succeeds too. */
  async undoMentionRepost(_app: ResolvedProviderApp | null, input: UndoMentionRepostInput): Promise<DeleteReplyOutcome> {
    const address = repostAddress(input.repostExternalId)
    if (!address || address.repo !== input.channel.externalId) return { kind: 'failed', retryable: false, code: 'rejected', detail: 'Not a repost of this account' }
    try {
      await this.remove(input.token, input.channel, repostCollection, address.rkey)
      return { kind: 'done' }
    } catch (error) {
      return refusedReply(classify(error, false)) as DeleteReplyOutcome
    }
  }

  async responses(_app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult> {
    let thread: unknown
    try {
      thread = z.object({ thread: z.unknown() }).parse(await guardRead(() => this.client.query('app.bsky.feed.getPostThread', { token: input.token,
        query: { uri: input.externalId, depth: '20', parentHeight: '0' } }))).thread
    } catch (error) {
      if (error instanceof BlueskyError && error.failure.kind === 'http' && error.failure.error === 'NotFound') return { kind: 'unavailable', reason: 'Bluesky does not find this post.' }
      throw error
    }
    const responses: PlatformResponse[] = []
    const nodes = [...nodeSchema.parse(thread).replies ?? []]
    while (nodes.length) {
      const node = nodeSchema.safeParse(nodes.pop())
      if (!node.success) continue
      nodes.push(...node.data.replies ?? [])
      const { post } = node.data
      const publishedAt = post && madeAt(post)
      if (!post || !publishedAt) continue
      const parent = post.record.reply?.parent.uri
      responses.push({ externalId: post.uri, parentExternalId: parent && parent !== input.externalId ? parent : null, authorName: clip(post.author.displayName, 200),
        authorHandle: post.author.handle ?? null, text: post.record.text ?? '', likeCount: post.likeCount ?? null, replyCount: post.replyCount ?? null, publishedAt,
        url: postUrl(post.uri) ?? null, fromChannel: post.author.did === input.channel.externalId })
    }
    responses.sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
    return { kind: 'ok', responses: responses.slice(0, maxResponsesPerRead) }
  }

  replyRules(kind: ChannelKind) {
    return kind === 'bluesky_account' ? { permission: postScope, maxLength: blueskyMaxLength, exactTarget: true } : null
  }

  async reply(_app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome> {
    return this.answer(input.token, input.channel, input.targetExternalId, input.text, input.deadlineInMs)
  }

  async firstComment(_app: ResolvedProviderApp | null, input: FirstCommentInput): Promise<ReplyOutcome> {
    return this.answer(input.token, input.channel, input.postExternalId, input.text)
  }

  /** A post that names the one it answers and the thread's first, each by address and content: read first, so only the last request can leave a doubt. */
  private async answer(token: string, channel: ChannelTarget, target: string, text: string, deadlineInMs?: () => number): Promise<ReplyOutcome> {
    let record: Record<string, unknown>
    try {
      const parent = await this.answered(token, channel, target, deadlineInMs)
      if ('kind' in parent) return parent
      const comment = await this.post(token, text, { deadlineInMs })
      // Its card takes seconds, a minute at the very worst: without that long left the comment goes without one.
      const card = (deadlineInMs?.() ?? Infinity) > cardTimeMs ? await this.card(token, comment.facets ?? []) : {}
      record = { ...comment, ...card, reply: { root: parent.root, parent: { uri: parent.uri, cid: parent.cid } } }
    } catch (error) {
      return refusedReply(classify(error, false))
    }
    try {
      const { uri } = await this.create(token, channel, postCollection, record, deadlineInMs)
      return { kind: 'sent', externalId: uri, url: postUrl(uri)! }
    } catch (error) {
      return refusedReply(classify(error, true))
    }
  }

  private async answered(token: string, channel: ChannelTarget, target: string, deadlineInMs?: () => number): Promise<{ uri: string, cid: string, root: z.infer<typeof strongRef> } | Refusal> {
    const address = postAddress(target)
    const gone: Refusal = { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Bluesky no longer has the post this answers' }
    if (!address) return gone
    // The account's own post is on its server at once, and in Bluesky's index a little later.
    if (address.repo === channel.externalId) {
      const post = await this.own(token, channel, address.rkey, deadlineInMs)
      return post ? { uri: post.uri, cid: post.cid, root: post.value.reply?.root ?? { uri: post.uri, cid: post.cid } } : gone
    }
    const [post] = await this.posts(token, [target], deadlineInMs)
    if (!post) return gone
    if (post.viewer?.replyDisabled) return { kind: 'failed', retryable: false, code: 'reply_not_allowed', detail: 'The thread does not take replies from this account' }
    return { uri: post.uri, cid: post.cid, root: post.record.reply?.root ?? { uri: post.uri, cid: post.cid } }
  }

  async findReply(_app: ResolvedProviderApp | null, input: FindReplyInput): Promise<FindReplyOutcome> {
    return guardRead(async () => {
      const candidates: ReplyCandidate[] = []
      let cursor: string | undefined
      for (let page = 0; page < findPages; page++) {
        if (page > 0) input.spendCall?.()
        const read = await this.ownPosts(input.token, input.channel, cursor)
        for (const { uri, value } of read.records) {
          if (value.reply?.parent.uri !== input.targetExternalId) continue
          const url = postUrl(uri)
          candidates.push({ id: uri, text: value.text ?? '', createdAt: date(value.createdAt)?.getTime() ?? null, own: true, ...(url ? { url } : {}) })
        }
        cursor = read.cursor
        // Newest first: past the attempt there is nothing left to find.
        const last = date(read.records.at(-1)?.value.createdAt)
        if (!cursor || !read.records.length || (last && last < input.since)) return pickOwnReply(candidates, input)
      }
      const found = pickOwnReply(candidates, input)
      return found.kind === 'not_found' ? { kind: 'ambiguous', detail: 'The account wrote too many newer posts to read them all' } : found
    })
  }

  /**
   * "Hide reply for everyone": the reply's address goes in the thread's own
   * record of who can reply, or comes out of it. Bluesky then keeps the reply
   * behind "Show hidden replies"; nothing is deleted.
   */
  async hideComment(_app: ResolvedProviderApp | null, input: HideCommentInput): Promise<HideCommentOutcome> {
    const { token, channel, commentExternalId: comment } = input
    const refused = (code: string, detail: string): HideCommentOutcome => ({ kind: 'failed', retryable: false, code, detail })
    try {
      const [post] = await this.posts(token, [comment])
      if (!post) return refused('comment_gone', 'Bluesky no longer has this comment')
      const root = post.record.reply?.root.uri
      const address = root ? postAddress(root) : null
      if (address?.repo !== channel.externalId) return refused('rejected', 'The thread is not this account\'s')
      return await this.changeGate(token, channel, address.rkey, gate => {
        const hidden = gate.hiddenReplies ?? []
        if (hidden.includes(comment) === input.hidden) return null
        if (input.hidden && hidden.length >= maxHiddenReplies) return refused('rejected', `Bluesky hides at most ${maxHiddenReplies} replies of a thread`)
        return { gate: { ...gate, hiddenReplies: input.hidden ? [...hidden, comment] : hidden.filter(uri => uri !== comment) } }
      })
    } catch (error) {
      return refusedReply(classify(error, false)) as HideCommentOutcome
    }
  }

  /** Whether anybody but the account can reply to a post. */
  async commentsOpen(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<CommentsOpenOutcome> {
    const { token, channel } = input
    const rkey = postAddress(input.postExternalId)?.rkey
    try {
      if (!rkey || !await this.own(token, channel, rkey)) return postGone
      return { kind: 'ok', open: !closed((await this.gate(token, channel, rkey))?.value) }
    } catch (error) {
      return refusedReply(classify(error, false)) as Extract<HideCommentOutcome, { kind: 'failed' }>
    }
  }

  /** Closed, nobody can reply but the account; the replies that are there stay. One that is open already keeps its rules, whoever set them. */
  async setCommentsOpen(_app: ResolvedProviderApp | null, input: SetCommentsOpenInput): Promise<HideCommentOutcome> {
    const { token, channel, open, replyAudience: audience } = input
    const rkey = postAddress(input.postExternalId)?.rkey
    try {
      if (!rkey || !await this.own(token, channel, rkey)) return postGone
      return await this.changeGate(token, channel, rkey, gate => {
        if (closed(gate) !== open) return null
        if (!open) return { gate: { ...gate, allow: [] } }
        const next = { ...gate }
        // Everybody is the record without its rules: an empty list is nobody.
        delete next.allow
        return { gate: audience && audience !== 'nobody' ? { ...next, allow: gateAllow(audience) } : next }
      })
    } catch (error) {
      return refusedReply(classify(error, false)) as HideCommentOutcome
    }
  }

  /**
   * Writes the thread's record as `change` gives it from what is there now;
   * null when it is so already. `swapRecord` lets it only over the record just
   * read or, when null, only where there is none: another change meanwhile
   * is read and kept.
   */
  private async changeGate(token: string, channel: ChannelTarget, rkey: string, change: (gate: Gate) => { gate: Gate } | HideCommentOutcome | null): Promise<HideCommentOutcome> {
    for (let tries = 0; tries < gateTries; tries++) {
      const there = await this.gate(token, channel, rkey)
      const next = change(there?.value ?? { $type: gateCollection, post: `at://${channel.externalId}/${postCollection}/${rkey}`, createdAt: new Date().toISOString() })
      if (!next) return { kind: 'done' }
      if ('kind' in next) return next
      try {
        await this.client.procedure('com.atproto.repo.putRecord', { token, json: { repo: channel.externalId, collection: gateCollection, rkey, record: next.gate, swapRecord: there?.cid ?? null } })
        return { kind: 'done' }
      } catch (error) {
        if (!(error instanceof BlueskyError) || error.failure.kind !== 'http' || error.failure.error !== 'InvalidSwap') throw error
      }
    }
    return { kind: 'failed', retryable: true, code: 'conflict', detail: 'The thread\'s settings kept changing' }
  }

  /** Who can reply to a thread of the account, and what is hidden in it; null when nothing was ever set. */
  private async gate(token: string, channel: ChannelTarget, rkey: string) {
    try {
      return gateSchema.parse(await this.client.query('com.atproto.repo.getRecord', { token, query: { repo: channel.externalId, collection: gateCollection, rkey } }))
    } catch (error) {
      if (error instanceof BlueskyError && error.failure.kind === 'http' && error.failure.error === 'RecordNotFound') return null
      throw error
    }
  }

  likesComments(kind: ChannelKind) {
    return kind === 'bluesky_account'
  }

  async likeComment(_app: ResolvedProviderApp | null, input: LikeCommentInput): Promise<LikeCommentOutcome> {
    try {
      const [post] = await this.posts(input.token, [input.commentExternalId])
      if (!post) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Bluesky no longer has this comment' }
      // What Bluesky says of the post is a moment behind a like just given or taken back; the account's own records are not.
      const { records } = likesSchema.parse(await this.client.query('com.atproto.repo.listRecords', { token: input.token, query: { repo: input.channel.externalId, collection: likeCollection, limit: '100' } }))
      const likes = new Set(records.filter(record => record.value.subject?.uri === post.uri).map(record => record.uri))
      const named = post.viewer?.like
      if (input.liked) {
        if (likes.size || (named && await this.stands(input.token, input.channel, likeCollection, named))) return { kind: 'done' }
        await this.create(input.token, input.channel, likeCollection, { $type: likeCollection, subject: { uri: post.uri, cid: post.cid }, createdAt: new Date().toISOString() })
        return { kind: 'done' }
      }
      // An older one is not among the newest hundred; deleting one already gone succeeds.
      for (const uri of named ? likes.add(named) : likes) await this.remove(input.token, input.channel, likeCollection, uri.split('/').at(-1)!)
      return { kind: 'done' }
    } catch (error) {
      return refusedReply(classify(error, false)) as HideCommentOutcome
    }
  }

  private remove(token: string, channel: ChannelTarget, collection: string, rkey: string) {
    return this.client.procedure('com.atproto.repo.deleteRecord', { token, json: { repo: channel.externalId, collection, rkey } })
  }

  /** Deleting a post that is already gone succeeds on Bluesky too. */
  private async removePost(token: string, channel: ChannelTarget, uri: string, gone: string): Promise<HideCommentOutcome> {
    const address = postAddress(uri)
    if (!address || address.repo !== channel.externalId) return { kind: 'failed', retryable: false, code: gone, detail: 'Not a post of this account' }
    try {
      await this.remove(token, channel, postCollection, address.rkey)
      return { kind: 'done' }
    } catch (error) {
      return refusedReply(classify(error, false)) as HideCommentOutcome
    }
  }

  async deleteReply(_app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome> {
    return this.removePost(input.token, input.channel, input.replyExternalId, 'comment_gone')
  }

  postChangeRules(kind: ChannelKind) {
    return kind === 'bluesky_account' ? { formats: ['post', 'thread'], permission: postScope } : null
  }

  async deletePost(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    const { token, channel, postExternalId: root } = input
    const key = postAddress(root)?.rkey
    const next = key && keyAfter(key, 1)
    try {
      // The rest of a thread goes first, its last post before the others: stopped halfway, trying again finds what is left.
      const rest: string[] = []
      for (let step = 1; next && step < threadParts.max; step++) {
        const post = await this.own(token, channel, keyAfter(key, step)!)
        if (post?.value.reply?.root.uri !== root) break
        rest.push(keyAfter(key, step)!)
      }
      for (const rkey of rest.reverse()) await this.remove(token, channel, postCollection, rkey)
    } catch (error) {
      return refusedReply(classify(error, false)) as HideCommentOutcome
    }
    return this.removePost(token, channel, root, 'post_gone')
  }

  /** Bluesky has no answering window. A message may be deleted only from the account's own view, so none is deleted here. */
  messageRules(kind: ChannelKind): MessageRules | null {
    return kind === 'bluesky_account' ? { platform: 'bluesky', permission: messageScope, maxLength: messageMaxLength, unit: 'characters', window: false, reactions: true, quotes: true } : null
  }

  /** Conversations with one person, message requests included. */
  async conversations(_app: ResolvedProviderApp | null, input: ConversationsInput): Promise<ConversationsResult> {
    const refused = { kind: 'unavailable' as const, reason: 'This app password does not allow direct messages. Make one in Bluesky with "Allow access to your direct messages" on, then connect the account again.' }
    if (claims(input.token).scope === postScope) return refused
    let read: { convos: Array<z.infer<typeof conversationSchema>> }
    try {
      read = z.object({ convos: z.array(conversationSchema).max(100) }).parse(await guardRead(() => this.client.query('chat.bsky.convo.listConvos', { token: input.token, service: 'chat',
        query: { limit: String(conversationsPerRead), kind: 'direct' } })))
    } catch (error) {
      if (scopeRefused(error)) return refused
      throw error
    }
    return { kind: 'ok', conversations: read.convos.flatMap(conversation => {
      const messagedAt = date(conversation.lastMessage?.sentAt)
      const reactedAt = date(conversation.lastReaction?.reaction.createdAt)
      const updatedAt = messagedAt && reactedAt && reactedAt > messagedAt ? reactedAt : messagedAt
      const others = conversation.members.filter(member => member.did !== input.channel.externalId)
      if (!updatedAt || others.length > 1 || conversation.kind?.$type?.endsWith('#groupConvo')) return []
      const [other] = others
      return [{ externalId: conversation.id, updatedAt, participant: other ? { externalId: other.did, name: clip(other.displayName, 200), username: clip(other.handle, 200) } : null }]
    }).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()) }
  }

  async conversationMessages(_app: ResolvedProviderApp | null, input: ConversationMessagesInput): Promise<PlatformMessage[]> {
    const { messages } = z.object({ messages: z.array(z.unknown()).max(100) }).parse(await guardRead(() => this.client.query('chat.bsky.convo.getMessages', { token: input.token, service: 'chat',
      query: { convoId: input.conversationExternalId, limit: String(messagesPerRead) } })))
    return messages.flatMap(value => {
      // A deleted message has no text, a system message no sender.
      const message = chatMessageSchema.safeParse(value)
      if (!message.success || message.data.text === undefined || !message.data.sender) return []
      const { id, text, sentAt: said, sender, embed, replyTo, reactions } = message.data
      const sentAt = date(said)
      return sentAt ? [{ externalId: id, fromChannel: sender.did === input.channel.externalId, text: clip(text, 5_000) ?? '', attachments: embed ? [{ type: 'share' }] : [], sentAt, ...(replyTo ? { replyToExternalId: replyTo.id } : {}),
        // Of several, the one put last.
        personReaction: emojiOf(reactions?.findLast(reaction => reaction.sender.did !== input.channel.externalId)?.value) }] : []
    })
  }

  async sendMessage(_app: ResolvedProviderApp | null, input: SendMessageInput): Promise<SendMessageOutcome> {
    const call = { token: input.token, service: 'chat' as const, deadlineInMs: input.deadlineInMs }
    let convoId: string
    try {
      // Always the same conversation for the same two people.
      convoId = z.object({ convo: z.object({ id: z.string().min(1) }) }).parse(await this.client.query('chat.bsky.convo.getConvoForMembers', { ...call, query: { members: [input.recipientExternalId] } })).convo.id
    } catch (error) {
      return refusedMessage(error, false)
    }
    const facets = facetsOf(input.text)
    try {
      const { id } = z.object({ id: z.string().min(1).max(400) }).parse(await this.client.procedure('chat.bsky.convo.sendMessage', { ...call,
        json: { convoId, message: { text: input.text, ...(facets.length ? { facets } : {}), ...(input.quoted ? { replyTo: { messageId: input.quoted.externalId } } : {}) } } }))
      return { kind: 'sent', externalId: id }
    } catch (error) {
      return refusedMessage(error, true)
    }
  }

  /**
   * Bluesky keeps several reactions of one person on a message, the engine one:
   * the others it offers are taken away first. Each answer shows the message's
   * reactions, and each request may be repeated.
   */
  async reactToMessage(_app: ResolvedProviderApp | null, input: MessageReactionInput): Promise<MessageReactionOutcome> {
    const call = { token: input.token, service: 'chat' as const }
    // Whether a real change was asked for, and whether one is known to have happened.
    let asked = false
    let changed = false
    try {
      const { convo } = z.object({ convo: z.object({ id: z.string().min(1) }) }).parse(await this.client.query('chat.bsky.convo.getConvoForMembers', { ...call, query: { members: [input.recipientExternalId] } }))
      const ask = async (action: 'addReaction' | 'removeReaction', value: string) => reactedSchema.parse(await this.client.procedure(`chat.bsky.convo.${action}`, { ...call,
        json: { convoId: convo.id, messageId: input.messageExternalId, value } })).message.reactions
      const wanted = input.reaction && plainEmoji(input.reaction)
      const offered = messageReactions.map(plainEmoji)
      // Any other one: when it was not there nothing changes, and the answer says which are.
      const there = await ask('removeReaction', messageReactions.find(value => value !== input.reaction)!)
      // Taken away as it is written there: a heart has two spellings. One put in Bluesky's app that is not offered here stays.
      const mine = there.filter(reaction => reaction.sender.did === input.channel.externalId && offered.includes(plainEmoji(reaction.value))).map(reaction => reaction.value)
      const change = async (...what: Parameters<typeof ask>) => {
        asked = true
        await ask(...what)
        changed = true
      }
      for (const value of mine) if (plainEmoji(value) !== wanted) await change('removeReaction', value)
      if (input.reaction && !mine.some(value => plainEmoji(value) === wanted)) await change('addReaction', input.reaction)
      return { kind: 'done' }
    } catch (error) {
      const outcome = reactionRefusal(refusedMessage(error, asked))
      // The one before is gone and the new one is not there yet: not a reaction that merely failed.
      return changed && outcome.kind === 'failed' && outcome.retryable ? { kind: 'uncertain', code: outcome.code, detail: outcome.detail } : outcome
    }
  }

  async findMessage(app: ResolvedProviderApp | null, input: FindMessageInput): Promise<FindReplyOutcome> {
    const messages = await this.conversationMessages(app, input)
    return pickOwnReply(messages.map(message => ({ id: message.externalId, text: message.text, createdAt: message.sentAt.getTime(), own: message.fromChannel })), input)
  }
}

const postTypes: Record<string, PlatformPostType> = {
  'app.bsky.embed.images#view': 'image', 'app.bsky.embed.video#view': 'video', 'app.bsky.embed.external#view': 'link',
}

/** The video service holds a token of its own: what it refuses says nothing about the account's session. */
function videoRefusal(error: unknown): Refusal {
  const { reauth, ...refusal } = classify(error, false) as Refusal
  return reauth ? { ...refusal, retryable: true, code: 'video_service_refused' } : refusal
}

/** Replies name a session that ended as the other platforms' replies do. */
function refusedReply(outcome: ReturnType<typeof classify>): ReplyOutcome {
  return outcome.kind === 'failed' && outcome.code === 'auth' ? { ...outcome, code: 'channel_inactive' } : outcome
}

const unreachablePeople = new Set(['AccountSuspended', 'BlockedActor', 'BlockedSubject', 'MessagesDisabled', 'NotFollowedBySender', 'RecipientNotFound'])

function refusedMessage(error: unknown, creates: boolean): SendMessageOutcome {
  if (error instanceof BlueskyError && error.failure.kind === 'http') {
    const detail = `HTTP ${error.failure.status} ${error.failure.error}: ${error.failure.message}`
    if (scopeRefused(error)) return { kind: 'failed', retryable: false, code: 'missing_permission', detail, permission: messageScope }
    if (unreachablePeople.has(error.failure.error)) return { kind: 'failed', retryable: false, code: 'recipient_unavailable', detail }
    if (error.failure.error === 'ConvoLocked') return { kind: 'failed', retryable: false, code: 'message_not_allowed', detail }
  }
  const outcome = refusedReply(classify(error, creates))
  return outcome.kind === 'sent' ? { kind: 'sent', externalId: outcome.externalId } : outcome
}
