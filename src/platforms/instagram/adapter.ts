import { z } from 'zod'
import type { ChannelKind } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import { GraphClient, GraphError, spendAfterFirst, type GraphCall, type GraphOptions } from '../meta/graph.js'
import { instagramActivity, instagramHistory } from '../meta/activity.js'
import { InstagramPublisher, maxCarouselItems, maxCollaborators, maxUserTags, validateInstagram, type ContainerPoll } from '../meta/instagram.js'
import { formatsOf } from '../formats.js'
import { guardRateLimit, watchUsage } from '../meta/classify.js'
import { instagramAccountMetrics, instagramAudience, instagramMediaMetrics, instagramMediaTotals, instagramStoryMetrics, orGone } from '../meta/metrics.js'
import { downloadAttachment, findDirectMessage, metaMessageAudio, metaMessageDocument, metaMessagePhoto, metaMessageVideo, privateReplyDays, reactToDirectMessage, readConversationMessages, readConversations, sendDirectMessage, sendPrivateReply } from '../meta/messages.js'
import { deleteReply, hideComment, instagramCommentsOpen, instagramFindReply, instagramReply, setInstagramCommentsOpen } from '../meta/replies.js'
import { instagramResponses } from '../meta/responses.js'
import {
  ReauthRequired, type AccountActivityInput, type AccountActivityResult, type PostHistoryInput, type PostHistoryResult, type PostTotals, type PostTotalsInput, type AccountMetricsInput, type AccountMetricsResult, type ChannelCredential, type ChannelLimits, type ConnectedAccount,
  type ConversationMessagesInput, type ConversationsInput, type ConversationsResult, type DeleteReplyInput, type DeleteReplyOutcome, type FindMessageInput, type FindReplyInput, type FindReplyOutcome, type FirstCommentInput, type HideCommentInput, type HideCommentOutcome,
  type MediaInfo, type MediaDownloadInput, type MediaDownloadResult, type MessageReactionInput, type MessageReactionOutcome, type MessageRules, type PlatformAdapter, type PlatformMessage, type MetricsInput, type MetricsResult, type PublishInput,
  type PrivateReplyInput, type PublishOutcome, type ReconcileInput, type ReconcileOutcome, type ReplyInput, type ReplyOutcome, type ReadPermissions, type ResolvedProviderApp, type ResponsesInput,
  type ResponsesResult, type SendMessageInput, type SendMessageOutcome, type ChannelTarget, type CommentsOpenOutcome, type DeletePostInput, type SetCommentsOpenInput,
} from '../types.js'

export const defaultInstagramScopes = ['instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_insights',
  'instagram_business_manage_comments', 'instagram_business_manage_messages']

/** Granted permissions: a comma-separated string in the reference, an array in some answers. */
const permissionsSchema = z.union([z.string().max(2_000).transform(value => value.split(',').map(scope => scope.trim()).filter(Boolean)),
  z.array(z.string().max(100)).max(100)]).optional()
const shortTokenFields = z.object({ access_token: z.string().min(1), user_id: z.union([z.string(), z.number()]).optional(), permissions: permissionsSchema })
/** The reference wraps the code exchange's answer in `data`; the token endpoint has also answered without it. */
const shortTokenSchema = z.union([shortTokenFields, z.object({ data: z.array(shortTokenFields).min(1).max(1) }).transform(value => value.data[0]!)])
const longTokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive() })
const meSchema = z.object({ user_id: z.union([z.string(), z.number()]).transform(String), username: z.string().max(100).optional() })

/** Direct messages with Instagram's own login: at most 1,000 UTF-8 bytes of text. */
const instagramMessageRules: MessageRules = { platform: 'instagram', permission: 'instagram_business_manage_messages', maxLength: 1_000, unit: 'bytes',
  photo: metaMessagePhoto, video: metaMessageVideo, audio: metaMessageAudio, document: metaMessageDocument, reactions: true, quotes: true, privateReplyDays }

const messagesScope = 'instagram_business_manage_messages'
const commentsScope = 'instagram_business_manage_comments'
/** What the app hears of an account, with the permission each needs. */
const webhookFields = [['messages', messagesScope], ['message_echoes', messagesScope], ['message_reactions', messagesScope], ['messaging_postbacks', messagesScope],
  ['comments', commentsScope]] as const

/** Long-lived tokens last 60 days; renew them with plenty of margin. */
const refreshBeforeMs = 10 * 86_400_000

/**
 * Instagram professional accounts connected with Instagram's own login,
 * without a Facebook Page. Publishing is the same container flow as for
 * Page-linked accounts, on graph.instagram.com and with a 60-day token that
 * is renewed before it lapses.
 */
export class InstagramLoginAdapter implements PlatformAdapter {
  readonly platform = 'instagram' as const
  readonly refreshBeforeMs = refreshBeforeMs
  readonly keepAlive = true
  private readonly graph: GraphClient
  private readonly publisher: InstagramPublisher
  private readonly fetcher: typeof fetch

  constructor(private readonly options: GraphOptions & { redirectUri?: string, containerPoll?: ContainerPoll }) {
    this.graph = new GraphClient({ ...options, host: 'graph.instagram.com' })
    this.fetcher = options.fetch ?? fetch
    const poll = options.containerPoll
    this.publisher = new InstagramPublisher(this.graph, poll ? { image: poll, video: poll } : {})
  }

  authorizeUrl(app: ResolvedProviderApp, state: string) {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'Instagram login is not configured on this engine')
    const url = new URL('https://www.instagram.com/oauth/authorize')
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.options.redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', (app.settings.scopes ?? defaultInstagramScopes).join(','))
    url.searchParams.set('state', state)
    return url.href
  }

  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    if (!this.options.redirectUri) throw invalid('unsupported_channel', 'Instagram login is not configured on this engine')
    // The code exchange lives on api.instagram.com, outside the Graph host.
    const response = await this.fetcher('https://api.instagram.com/oauth/access_token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      body: new URLSearchParams({ client_id: app.externalAppId, client_secret: app.secret, grant_type: 'authorization_code',
        redirect_uri: this.options.redirectUri, code }),
    })
    if (!response.ok) throw invalid('invalid_state', 'Instagram refused the authorization code')
    const short = shortTokenSchema.parse(await response.json())
    const long = longTokenSchema.parse(await this.graph.request('GET', '/access_token', { unversioned: true,
      query: { grant_type: 'ig_exchange_token', client_secret: app.secret, access_token: short.access_token },
    }))
    const me = meSchema.parse(await this.graph.request('GET', '/me', { token: long.access_token, query: { fields: 'user_id,username' } }))
    await this.subscribe(me.user_id, { token: long.access_token }, short.permissions)
    return [{ kind: 'instagram_account', externalId: me.user_id, name: me.username ? `@${me.username}` : 'Instagram',
      token: long.access_token, tokenExpiresAt: new Date(Date.now() + long.expires_in * 1000), ...(short.permissions ? { grantedScopes: short.permissions } : {}),
      // The 60-day token is renewed by the engine itself (keepAlive), and Instagram's login has no data access period.
      access: { expiresAt: null, dataAccessExpiresAt: null } }]
  }

  async refreshCredential(_app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential> {
    try {
      const renewed = longTokenSchema.parse(await this.graph.request('GET', '/refresh_access_token', { unversioned: true,
        query: { grant_type: 'ig_refresh_token', access_token: credential.accessToken },
      }))
      return { accessToken: renewed.access_token, expiresAt: new Date(Date.now() + renewed.expires_in * 1000) }
    } catch (error) {
      // 190: the token expired or was revoked; only a new login brings it back.
      if (error instanceof GraphError && error.failure.kind === 'http' && error.failure.code === 190) throw new ReauthRequired('Instagram token expired or revoked')
      throw error
    }
  }

  limits(): ChannelLimits {
    return { maxLength: 2_200, maxMedia: maxCarouselItems, maxCollaborators, maxUserTags, takesTrial: true, showsAudience: true, labels: ['aiGenerated'], describesPhotos: true, ...formatsOf('instagram_account') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[]) {
    if (kind !== 'instagram_account') throw invalid('unsupported_channel', 'Not an Instagram channel')
    validateInstagram(settings, media)
  }

  async publish(_app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    return this.publisher.publish({ token: input.token }, input)
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string, spendCall?: () => void }) {
    const call = { token: input.token, ...spendAfterFirst(input.spendCall) }
    await guardRateLimit(() => this.graph.request('GET', '/me', { ...call, query: { fields: 'id' } }))
    // Every day: accounts connected before this get it too, and Meta drops an account whose notifications were not taken for a while.
    await this.subscribe(input.channel.externalId, call)
  }

  /**
   * Instagram sends an account's webhooks (messages, comments) only once the
   * account subscribes the app
   * (https://developers.facebook.com/documentation/instagram-platform/webhooks/setup).
   * The same request again changes nothing. Best effort: a refusal leaves the
   * account connected, and the scheduled reads still find messages and comments.
   */
  private async subscribe(accountId: string, call: Pick<GraphCall, 'token' | 'onRequest'>, scopes?: string[]) {
    const granted = webhookFields.filter(([, scope]) => !scopes || scopes.includes(scope)).map(([field]) => field as string)
    // One field the app or the account may not have refuses them all: then the ones that matter, then either alone.
    const tries = [granted, ...[['messages', 'comments'], ['messages'], ['comments']].map(fields => fields.filter(field => granted.includes(field)))]
      .filter((fields, index, all) => fields.length && all.findIndex(other => other.join() === fields.join()) === index)
    for (const fields of tries) {
      try {
        await this.graph.request('POST', `/${accountId}/subscribed_apps`, { ...call, form: { subscribed_fields: fields.join(',') } })
        return
      } catch (error) {
        const failure = error instanceof GraphError && error.failure.kind === 'http' ? error.failure : null
        if (!failure || failure.transient || failure.code === 190) return
      }
    }
  }

  async publishingQuota(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }) {
    return this.publisher.quota({ token: input.token }, input.channel.externalId)
  }

  async reconcile(_app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    return this.publisher.reconcile({ token: input.token }, input)
  }

  readPermissions(): ReadPermissions {
    return { statistics: ['instagram_business_manage_insights'], comments: ['instagram_business_manage_comments'] }
  }

  async metrics(_app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    const call = { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }
    if (input.format === 'story') return guardRateLimit(() => instagramStoryMetrics(this.graph, call, input.externalId, input.publishedAt))
    return guardRateLimit(() => orGone(this.graph, call, `/${input.channel.externalId}/media`, input.externalId,
      () => instagramMediaMetrics(this.graph, call, input.externalId, input.format)))
  }

  async accountMetrics(_app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    return guardRateLimit(() => instagramAccountMetrics(this.graph, { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }, input.channel.externalId,
      input.now ?? new Date()))
  }

  async audience(_app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>) {
    return guardRateLimit(() => instagramAudience(this.graph, { token: input.token }, input.channel.externalId, 'instagram_business_manage_insights'))
  }

  async accountActivity(_app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    return guardRateLimit(() => instagramActivity(this.graph, { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }, input.channel.externalId, { login: true }))
  }

  async postHistory(_app: ResolvedProviderApp | null, input: PostHistoryInput): Promise<PostHistoryResult> {
    return guardRateLimit(() => instagramHistory(this.graph, { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }, input.channel.externalId, input.cursor))
  }

  readonly totalsPerRead = 1

  async postTotals(_app: ResolvedProviderApp | null, input: PostTotalsInput): Promise<PostTotals[]> {
    return guardRateLimit(() => instagramMediaTotals(this.graph, { token: input.token, ...spendAfterFirst(input.spendCall), ...watchUsage(input.slowDown) }, input.channel.externalId, input.externalIds[0]!))
  }

  async responses(_app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult> {
    return guardRateLimit(() => instagramResponses(this.graph, { token: input.token, ...watchUsage(input.slowDown) }, input, 'instagram_business_manage_comments'))
  }

  replyRules(kind: ChannelKind) {
    // Instagram does not document a comment's maximum length; 2,200 is the caption's.
    return kind === 'instagram_account' ? { permission: 'instagram_business_manage_comments', maxLength: 2_200 } : null
  }

  async reply(_app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome> {
    return instagramReply(this.graph, { token: input.token }, input, 'instagram_business_manage_comments')
  }

  async hideComment(_app: ResolvedProviderApp | null, input: HideCommentInput): Promise<HideCommentOutcome> {
    return hideComment(this.graph, { token: input.token }, input, 'instagram_business_manage_comments')
  }

  async commentsOpen(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<CommentsOpenOutcome> {
    return instagramCommentsOpen(this.graph, { token: input.token }, input, 'instagram_business_manage_comments')
  }

  async setCommentsOpen(_app: ResolvedProviderApp | null, input: SetCommentsOpenInput): Promise<HideCommentOutcome> {
    return setInstagramCommentsOpen(this.graph, { token: input.token }, input, 'instagram_business_manage_comments')
  }

  async deleteReply(_app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome> {
    return deleteReply(this.graph, { token: input.token }, input, 'instagram_business_manage_comments')
  }

  /** A first comment as the account: `POST /{ig-media-id}/comments` with `instagram_business_manage_comments`. */
  async firstComment(_app: ResolvedProviderApp | null, input: FirstCommentInput): Promise<ReplyOutcome> {
    return this.publisher.comment({ token: input.token }, input, 'instagram_business_manage_comments')
  }

  async findReply(_app: ResolvedProviderApp | null, input: FindReplyInput): Promise<FindReplyOutcome> {
    return guardRateLimit(() => instagramFindReply(this.graph, { token: input.token }, input))
  }

  messageRules(kind: ChannelKind) {
    return kind === 'instagram_account' ? instagramMessageRules : null
  }

  async conversations(_app: ResolvedProviderApp | null, input: ConversationsInput): Promise<ConversationsResult> {
    return guardRateLimit(() => readConversations(this.graph, { token: input.token },
      { path: '/me/conversations', platform: 'instagram', channel: input.channel, permission: instagramMessageRules.permission }))
  }

  async conversationMessages(_app: ResolvedProviderApp | null, input: ConversationMessagesInput): Promise<PlatformMessage[]> {
    return guardRateLimit(() => readConversationMessages(this.graph, { token: input.token }, input))
  }

  async sendMessage(_app: ResolvedProviderApp | null, input: SendMessageInput): Promise<SendMessageOutcome> {
    return sendDirectMessage(this.graph, { token: input.token },
      { path: '/me/messages', recipientExternalId: input.recipientExternalId, text: input.text, photoUrl: input.photoUrl, videoUrl: input.videoUrl, audioUrl: input.audioUrl, document: input.document, quotedExternalId: input.quoted?.externalId,
        permission: instagramMessageRules.permission })
  }

  async replyPrivately(_app: ResolvedProviderApp | null, input: PrivateReplyInput): Promise<ReplyOutcome> {
    return sendPrivateReply(this.graph, { token: input.token }, { ...input, path: '/me/messages', permission: instagramMessageRules.permission })
  }

  async reactToMessage(_app: ResolvedProviderApp | null, input: MessageReactionInput): Promise<MessageReactionOutcome> {
    return reactToDirectMessage(this.graph, { token: input.token }, { ...input, path: '/me/messages', permission: instagramMessageRules.permission })
  }

  async downloadMedia(_app: ResolvedProviderApp | null, input: MediaDownloadInput): Promise<MediaDownloadResult> {
    return downloadAttachment(this.graph, { token: input.token }, this.fetcher, input)
  }

  async findMessage(_app: ResolvedProviderApp | null, input: FindMessageInput): Promise<FindReplyOutcome> {
    return guardRateLimit(() => findDirectMessage(this.graph, { token: input.token }, input))
  }
}
