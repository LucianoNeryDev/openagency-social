import { z } from 'zod'
import type { ChannelKind } from '../../db/schema.js'
import { redactText } from '../../crypto/redact.js'
import { EngineError, invalid } from '../../errors.js'
import { guardRateLimit, rateLimited } from '../meta/classify.js'
import { appSecretProof, GraphClient, GraphError, spendAfterFirst, type GraphCall, type GraphOptions } from '../meta/graph.js'
import { byteLimit } from '../meta/media.js'
import { reactionRefusal } from '../meta/messages.js'
import { readTokenExpiry, tokenExpiry, tokenExpiryFields } from '../meta/token-expiry.js'
import { h264 } from '../video.js'
import type {
  ChannelLimits, ChannelTarget, ConnectedAccount, FindReplyOutcome, BlockPersonInput, BlockPersonOutcome, DeleteMessageInput, DeleteMessageOutcome, EditMessageInput, EditMessageOutcome, MediaDownloadInput, MediaDownloadResult, MessageReactionInput, MessageReactionOutcome, PersonAddressesInput, MessageRules, MessageVideoRules, PlatformAdapter,
  PublishOutcome, ReconcileOutcome, ResolvedProviderApp, SendMessageInput, SendMessageOutcome,
} from '../types.js'
import { bsuidPattern, waIdPattern, whatsappErrorCode } from './webhook.js'

// WhatsApp Business Platform (Cloud API). A channel is one business phone
// number (`whatsapp_number`, its phone number ID), in a WhatsApp Business
// Account (WABA) kept as the channel's parent. Numbers take direct messages
// only: inbound messages and the statuses of sent ones arrive by webhook
// (src/whatsapp.ts); nothing is published to them.

export const whatsappMessagingScope = 'whatsapp_business_messaging'
export const defaultWhatsAppScopes = ['whatsapp_business_management', whatsappMessagingScope]

/** WhatsApp's longest text message. */
export const whatsappTextLimit = 4_096

const whatsappTextRules: MessageRules = {
  platform: 'whatsapp', permission: whatsappMessagingScope, maxLength: whatsappTextLimit, unit: 'characters', inbound: 'webhook',
}
/** Photos up to 5 MB, WhatsApp's limit. */
const whatsappPhoto = { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 }
/** Videos up to 16 MB, H.264 with AAC sound or none: WhatsApp reports any other as failed after taking the message. */
const whatsappVideo: MessageVideoRules = { mimeTypes: ['video/mp4'], maxBytes: 16 * 1024 * 1024, videoCodecs: h264, audioCodecs: ['mp4a'] }
/** WhatsApp takes a document of up to 100 MB; what is stored ends before (src/media.ts). */
const whatsappDocument = { mimeTypes: ['application/pdf'], maxBytes: 25 * 1024 * 1024 }
/** An M4A plays in the chat as a sound; the round voice message would have to be Opus in an Ogg file. */
const whatsappAudio = { mimeTypes: ['audio/mp4'], maxBytes: 16 * 1024 * 1024 }
const whatsappMessageRules: MessageRules = { ...whatsappTextRules, photo: whatsappPhoto, video: whatsappVideo, audio: whatsappAudio, document: whatsappDocument, reactions: true, blocks: true, quotes: true }

/** A linked account holds no permissions: the linked device can message or it is gone. */
// A person answers from a linked account at any time, as on the phone: the 24 hours are the Cloud API's (docs/adr/0007).
const linkedMessageRules: MessageRules = { ...whatsappTextRules, permission: 'linked_device', window: false, automaticWindow: true, photo: whatsappPhoto, video: whatsappVideo, audio: whatsappAudio, document: whatsappDocument, fileBytes: true, quotes: true }

/** WhatsApp lets a message be edited for 15 minutes; later the other phone would keep the first text without a word. */
const linkedEditMinutes = 15

/** Business accounts and numbers read per connect. */
const maxBusinessAccounts = 20
const maxNumbersPerAccount = 100

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().optional() })
const debugTokenSchema = z.object({ data: z.object({
  ...tokenExpiryFields,
  scopes: z.array(z.string().max(100)).max(200).optional(),
  granular_scopes: z.array(z.object({ scope: z.string(), target_ids: z.array(z.string().regex(/^\d+$/)).max(1000).optional() })).max(100).optional(),
}) })
const numberSchema = z.object({
  id: z.string().regex(/^\d{1,30}$/),
  display_phone_number: z.string().max(40).optional(),
  verified_name: z.string().max(500).optional(),
})
const numbersSchema = z.object({ data: z.array(numberSchema).max(maxNumbersPerAccount) })
const sentSchema = z.object({ messages: z.array(z.object({ id: z.string().min(1).max(400) })).min(1) })
/** Meta takes many people at once and says of each how it went. */
const blockedPersonSchema = z.object({ input: z.string().max(200).optional(), wa_id: z.string().max(200).optional(), user_id: z.string().max(200).optional() })
const blockedSchema = z.object({ block_users: z.object({ added_users: z.array(blockedPersonSchema).max(10).optional(), removed_users: z.array(blockedPersonSchema).max(10).optional(), failed_users: z.array(blockedPersonSchema.extend({
  errors: z.array(z.object({ code: z.number().optional(), message: z.string().max(1_000).optional() })).max(20).optional(),
})).max(10).optional() }).optional() })
const mediaInfoSchema = z.object({ url: z.url(), mime_type: z.string().max(200).optional(), file_size: z.union([z.number(), z.string()]).optional() })

/** Meta serves media from its CDN; the token goes to nothing else. */
const mediaHosts = /(^|\.)(fbsbx\.com|facebook\.com|whatsapp\.net|fbcdn\.net)$/

/** A number's channel name: its verified business name and number, as WhatsApp shows them. */
export function numberName(value: z.infer<typeof numberSchema>) {
  const name = value.verified_name?.trim()
  const phone = value.display_phone_number?.trim()
  if (name && phone) return `${name} (${phone})`.slice(0, 200)
  return (name || phone || `WhatsApp ${value.id}`).slice(0, 200)
}

/**
 * Classifies a failed send. Only a request that may have reached Meta
 * without a readable answer is uncertain; a refusal is definite. 131047 is
 * the closed 24-hour window (a template is needed), 131026 a person who
 * cannot be reached, 130429 and 131056 throughput and pair rate limits
 * (tried again), 131048 the spam rate limit (not tried again).
 */
export function classifyWhatsAppSend(error: unknown): SendMessageOutcome {
  if (!(error instanceof GraphError)) return { kind: 'uncertain', code: 'unexpected_response', detail: 'Unreadable success response' }
  const failure = error.failure
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'late') return { kind: 'failed', retryable: false, code: 'too_late', detail: error.message }
  if (failure.kind === 'lost') return { kind: 'uncertain', code: 'response_lost', detail: error.message }
  const code = failure.code ?? 0
  // Meta's codes first: they are what its documentation and support go by.
  const detail = `Meta ${code}${failure.subcode ? `/${failure.subcode}` : ''} (HTTP ${failure.status}): ${failure.message}`
  if (code === 190 || code === 102) return { kind: 'failed', retryable: false, code: 'channel_inactive', detail, reauth: true }
  if (code === 131005 || ((code === 10 || (code >= 200 && code <= 299)) && failure.message.includes(whatsappMessagingScope))) {
    return { kind: 'failed', retryable: false, code: 'missing_permission', detail, permission: whatsappMessagingScope }
  }
  if (code === 130429 || code === 131056 || rateLimited(error)) return { kind: 'failed', retryable: true, code: 'rate_limited', detail }
  if ([131047, 131026, 131021, 131049, 131050, 130472, 131048, 133010, 131031, 368, 131042].includes(code)) {
    return { kind: 'failed', retryable: false, code: whatsappErrorCode(code), detail }
  }
  if (code === 131000 || failure.transient || failure.status >= 500) return { kind: 'uncertain', code: 'platform_error', detail }
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}

/** Who a message goes to: the phone number when the engine knows it (it takes precedence at Meta), else the business-scoped user ID. */
export function recipientField(recipient: string): { to: string } | { recipient: string } | null {
  if (waIdPattern.test(recipient)) return { to: recipient }
  if (bsuidPattern.test(recipient)) return { recipient }
  return null
}

export class WhatsAppAdapter implements PlatformAdapter {
  readonly platform = 'whatsapp' as const
  private readonly graph: GraphClient
  private readonly fetcher: typeof fetch

  /** `sendLinked`, `reactLinked`, `deleteLinked`, `editLinked`, `blockLinked`, `addressesLinked` and `downloadLinked` act from an account linked by QR code (src/whatsapp-links.ts), which has no provider app. */
  constructor(private readonly options: GraphOptions & {
    redirectUri: string
    sendLinked?: (input: SendMessageInput) => Promise<SendMessageOutcome>
    reactLinked?: (input: MessageReactionInput) => Promise<MessageReactionOutcome>
    deleteLinked?: (input: DeleteMessageInput) => Promise<DeleteMessageOutcome>
    editLinked?: (input: EditMessageInput) => Promise<EditMessageOutcome>
    blockLinked?: (input: BlockPersonInput) => Promise<BlockPersonOutcome>
    addressesLinked?: (input: PersonAddressesInput) => Promise<string[]>
    downloadLinked?: (input: MediaDownloadInput) => Promise<MediaDownloadResult>
  }) {
    this.graph = new GraphClient(options)
    this.fetcher = options.fetch ?? fetch
  }

  /** Facebook Login for Business, with the provider app's configuration (a system-user token that does not expire) or the WhatsApp scopes. */
  authorizeUrl(app: ResolvedProviderApp, state: string) {
    const url = new URL(`https://www.facebook.com/${this.options.version}/dialog/oauth`)
    url.searchParams.set('client_id', app.externalAppId)
    url.searchParams.set('redirect_uri', this.options.redirectUri)
    url.searchParams.set('state', state)
    url.searchParams.set('response_type', 'code')
    if (app.settings.configId) url.searchParams.set('config_id', app.settings.configId)
    else url.searchParams.set('scope', (app.settings.scopes ?? defaultWhatsAppScopes).join(','))
    return url.href
  }

  /**
   * Exchanges the code, reads which business accounts the grant covers
   * (`whatsapp_business_management` targets), and makes each of their phone
   * numbers a channel, after subscribing the app to each account. The Login
   * for Business configuration must issue a user access token: one that
   * issues a system-user token offers no WhatsApp account to pick, and the
   * targets come back empty. A short-lived user token is exchanged for a
   * long-lived one (about 60 days). No account granted, an account without
   * numbers, or a refused subscription fails the connect with a code that
   * says which (no message would ever arrive otherwise).
   */
  async finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]> {
    const appCall: GraphCall = { appSecret: app.secret }
    let token = tokenSchema.parse(await this.graph.request('GET', '/oauth/access_token', { ...appCall, query: {
      client_id: app.externalAppId, client_secret: app.secret, redirect_uri: this.options.redirectUri, code,
    } }))
    if (token.expires_in !== undefined && token.expires_in < 86_400) {
      token = tokenSchema.parse(await this.graph.request('GET', '/oauth/access_token', { ...appCall, query: {
        grant_type: 'fb_exchange_token', client_id: app.externalAppId, client_secret: app.secret, fb_exchange_token: token.access_token,
      } }))
    }
    const debug = await this.debugToken(app, token.access_token)
    const businessAccounts = debug?.granular_scopes?.find(scope => scope.scope === 'whatsapp_business_management')?.target_ids ?? []
    if (!businessAccounts.length) {
      throw new EngineError(400, 'no_whatsapp_account', 'The grant covers no WhatsApp Business Account: the Login for Business configuration must issue a user access '
        + 'token with whatsapp_business_management and whatsapp_business_messaging, and the person must pick a WhatsApp account and number in the dialog')
    }
    const expiresAt = token.expires_in ? new Date(Date.now() + token.expires_in * 1_000) : null
    // The user token lasts about 60 days and is not renewed: debug_token says when it and its data access end.
    const access = debug ? { ...tokenExpiry(debug), ...(debug.expires_at === undefined ? { expiresAt } : {}) } : undefined
    const accounts: ConnectedAccount[] = []
    for (const businessAccountId of [...new Set(businessAccounts)].slice(0, maxBusinessAccounts)) {
      const numbers = numbersSchema.parse(await this.graph.request('GET', `/${businessAccountId}/phone_numbers`, { token: token.access_token, appSecret: app.secret,
        query: { fields: 'id,display_phone_number,verified_name', limit: String(maxNumbersPerAccount) } }))
      if (!numbers.data.length) continue
      await this.subscribe(app, token.access_token, businessAccountId).catch((error: unknown) => {
        throw new EngineError(409, 'whatsapp_subscription_failed', 'Meta refused to subscribe the app to the WhatsApp Business Account\'s webhooks; no message would arrive',
          { businessAccountId, ...graphCodes(error) })
      })
      for (const value of numbers.data) {
        accounts.push({ kind: 'whatsapp_number', externalId: value.id, name: numberName(value), token: token.access_token, tokenExpiresAt: expiresAt,
          parentExternalId: businessAccountId, ...(debug?.scopes ? { grantedScopes: debug.scopes } : {}), ...(access ? { access } : {}) })
      }
    }
    if (!accounts.length) throw new EngineError(400, 'no_whatsapp_number', 'The granted WhatsApp Business Accounts have no phone number')
    return accounts
  }

  /**
   * The operator's path: a token they hold (a system user's, with the
   * WhatsApp permissions on the business account), the business account and
   * the phone number. The number must belong to that account; the app is
   * subscribed to the account's webhooks, and a refusal fails the connect,
   * since no message would ever arrive.
   */
  async connectNumber(app: ResolvedProviderApp, input: { token: string, businessAccountId: string, phoneNumberId: string }): Promise<ConnectedAccount> {
    const call = { token: input.token, appSecret: app.secret }
    const numbers = numbersSchema.parse(await this.graph.request('GET', `/${input.businessAccountId}/phone_numbers`, { ...call,
      query: { fields: 'id,display_phone_number,verified_name', limit: String(maxNumbersPerAccount) } }))
    const number = numbers.data.find(value => value.id === input.phoneNumberId)
    if (!number) throw invalid('number_not_in_account', 'The phone number is not in this WhatsApp Business Account, or the token cannot see it')
    await this.subscribe(app, input.token, input.businessAccountId).catch((error: unknown) => {
      throw new EngineError(409, 'whatsapp_subscription_failed', 'Meta refused to subscribe the app to the WhatsApp Business Account\'s webhooks; no message would arrive',
        { businessAccountId: input.businessAccountId, ...graphCodes(error) })
    })
    const debug = await this.debugToken(app, input.token)
    return { kind: 'whatsapp_number', externalId: number.id, name: numberName(number), token: input.token, tokenExpiresAt: null,
      parentExternalId: input.businessAccountId, ...(debug?.scopes ? { grantedScopes: debug.scopes } : {}), ...(debug ? { access: tokenExpiry(debug) } : {}) }
  }

  /** Subscribes the app to the business account's webhooks (`messages`), so its numbers' messages and statuses reach the control plane. */
  private async subscribe(app: ResolvedProviderApp, token: string, businessAccountId: string) {
    await this.graph.request('POST', `/${businessAccountId}/subscribed_apps`, { token, appSecret: app.secret })
  }

  /** The grant's scopes and targets; null when Meta does not say. */
  private async debugToken(app: ResolvedProviderApp, token: string) {
    try {
      return debugTokenSchema.parse(await this.graph.request('GET', '/debug_token', { token: `${app.externalAppId}|${app.secret}`, query: { input_token: token } })).data
    } catch {
      return null
    }
  }

  limits(): ChannelLimits {
    return { maxLength: whatsappTextLimit, maxMedia: 0 }
  }

  validateSettings() {
    throw invalid('unsupported_channel', 'WhatsApp numbers take direct messages only; nothing is published to them')
  }

  async publish(): Promise<PublishOutcome> {
    return { kind: 'failed', retryable: false, code: 'unsupported_channel', detail: 'WhatsApp numbers take direct messages only' }
  }

  /** Reads the number with the channel's token, then asks `debug_token` when the token and its data access end (a second call). */
  async checkCredential(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string, spendCall?: () => void }) {
    if (!app) throw new Error('WhatsApp numbers need their provider app')
    const spend = spendAfterFirst(input.spendCall)
    await guardRateLimit(() => this.graph.request('GET', `/${input.channel.externalId}`, { token: input.token, appSecret: app.secret, query: { fields: 'id' }, ...spend }))
    return readTokenExpiry(this.graph, app, input.token, spend)
  }

  async reconcile(): Promise<ReconcileOutcome> {
    return { kind: 'not_found' }
  }

  messageRules(kind: ChannelKind): MessageRules | null {
    if (kind === 'whatsapp_linked') {
      return this.options.sendLinked ? { ...linkedMessageRules, ...(this.options.reactLinked ? { reactions: true } : {}), ...(this.options.deleteLinked ? { deletes: true } : {}), ...(this.options.editLinked ? { editMinutes: linkedEditMinutes } : {}), ...(this.options.blockLinked ? { blocks: true } : {}) } : null
    }
    return kind === 'whatsapp_number' ? whatsappMessageRules : null
  }

  /**
   * One text message (`context` names the one it quotes), photo, video, sound or PDF inside the
   * person's 24-hour window: `POST /{phone-number-id}/messages`, tagged with the engine's outgoing ID
   * (`biz_opaque_callback_data`), which every status report of it echoes.
   * Once Meta accepted it, the person's last message is marked as read; that
   * second request never changes the outcome. Meta fetches a file after it
   * accepted the message; one it could not fetch comes back as a failed status.
   */
  async sendMessage(app: ResolvedProviderApp | null, input: SendMessageInput): Promise<SendMessageOutcome> {
    if (input.channel.kind === 'whatsapp_linked' && this.options.sendLinked) return this.options.sendLinked(input)
    if (!app || input.channel.kind !== 'whatsapp_number') return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    const recipient = recipientField(input.recipientExternalId)
    if (!recipient) return { kind: 'failed', retryable: false, code: 'recipient_unknown', detail: 'Not a WhatsApp user ID' }
    const path = `/${input.channel.externalId}/messages`
    const call = { token: input.token, appSecret: app.secret }
    let sent: z.infer<typeof sentSchema>
    try {
      sent = sentSchema.parse(await this.graph.request('POST', path, { ...call, json: {
        messaging_product: 'whatsapp', recipient_type: 'individual', ...recipient,
        ...(input.photoUrl ? { type: 'image', image: { link: input.photoUrl } } : input.videoUrl ? { type: 'video', video: { link: input.videoUrl } }
          : input.audioUrl ? { type: 'audio', audio: { link: input.audioUrl } } : input.document ? { type: 'document', document: { link: input.document.url, filename: input.document.name } } : { type: 'text', text: { body: input.text, preview_url: false } }),
        ...(input.quoted ? { context: { message_id: input.quoted.externalId } } : {}),
        ...(input.outgoingId ? { biz_opaque_callback_data: input.outgoingId } : {}),
      } }))
    } catch (error) {
      return classifyWhatsAppSend(error)
    }
    // Marking one marks those before it too.
    const newest = input.readExternalIds?.[0]
    if (newest) {
      await this.graph.request('POST', path, { ...call, json: { messaging_product: 'whatsapp', status: 'read', message_id: newest } }).catch(() => undefined)
    }
    return { kind: 'sent', externalId: sent.messages[0]!.id }
  }

  /**
   * A reaction is a message of its own to WhatsApp, inside the same 24 hours;
   * an empty emoji takes it away
   * (https://developers.facebook.com/docs/whatsapp/cloud-api/messages/reaction-messages).
   */
  async reactToMessage(app: ResolvedProviderApp | null, input: MessageReactionInput): Promise<MessageReactionOutcome> {
    if (input.channel.kind === 'whatsapp_linked' && this.options.reactLinked) return this.options.reactLinked(input)
    const recipient = recipientField(input.recipientExternalId)
    if (!app || input.channel.kind !== 'whatsapp_number' || !recipient) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    try {
      sentSchema.parse(await this.graph.request('POST', `/${input.channel.externalId}/messages`, { token: input.token, appSecret: app.secret, json: {
        messaging_product: 'whatsapp', recipient_type: 'individual', ...recipient, type: 'reaction',
        reaction: { message_id: input.messageExternalId, emoji: input.reaction ?? '' },
      } }))
    } catch (error) {
      return reactionRefusal(classifyWhatsAppSend(error))
    }
    return { kind: 'done' }
  }

  /**
   * WhatsApp has no API to read a conversation back. An uncertain send is
   * settled by its status reports instead (they carry the engine's outgoing
   * ID); until one arrives, every look finds nothing.
   */
  async findMessage(): Promise<FindReplyOutcome> {
    return { kind: 'not_found' }
  }

  /** Linked accounts only: the Cloud API cannot take a message back. */
  async deleteMessage(_app: ResolvedProviderApp | null, input: DeleteMessageInput): Promise<DeleteMessageOutcome> {
    if (input.channel.kind === 'whatsapp_linked' && this.options.deleteLinked) return this.options.deleteLinked(input)
    return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
  }

  /** Linked accounts only: the Cloud API cannot change a message. */
  async editMessage(_app: ResolvedProviderApp | null, input: EditMessageInput): Promise<EditMessageOutcome> {
    if (input.channel.kind === 'whatsapp_linked' && this.options.editLinked) return this.options.editLinked(input)
    return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
  }

  /**
   * `POST` and `DELETE /{phone-number-id}/block_users`
   * (https://developers.facebook.com/documentation/business-messaging/whatsapp/block-users,
   * read 2026-12-29): only a person who wrote in the last 24 hours can be blocked,
   * and Meta's own example refuses an unblock for the same reason (131047).
   * Done only when the answer names the person asked about. A refusal says why
   * for each person in `block_users.failed_users`, beside a general `error`
   * (139100); the page gives no HTTP status, so both are read with any. An
   * answer that says neither, a lost one and one that cannot be read leave it
   * uncertain: the person may be blocked.
   */
  async blockPerson(app: ResolvedProviderApp | null, input: BlockPersonInput): Promise<BlockPersonOutcome> {
    if (input.channel.kind === 'whatsapp_linked' && this.options.blockLinked) return this.options.blockLinked(input)
    const recipient = recipientField(input.recipientExternalId)
    if (!app || input.channel.kind !== 'whatsapp_number' || !recipient) return { kind: 'failed', retryable: false, code: 'not_supported', detail: input.channel.kind }
    const secrets = [input.token, app.secret, appSecretProof(input.token, app.secret)]
    const asked = 'to' in recipient ? recipient.to : recipient.recipient
    const names = (person: z.infer<typeof blockedPersonSchema>) => [person.wa_id, person.user_id, person.input?.replace(/^\+/, '')].includes(asked)
    /** What the answer says of this person; null when it says nothing. */
    const told = (result: z.infer<typeof blockedSchema>['block_users']): BlockPersonOutcome | null => {
      const byName = result?.failed_users?.find(names)
      if (!byName && (input.blocked ? result?.added_users : result?.removed_users)?.some(names)) return { kind: 'done' }
      // Only one person is asked about: an entry that names nobody is about them, unless another names them.
      const failed = byName ?? result?.failed_users?.find(person => !(person.input ?? person.wa_id ?? person.user_id))
      if (!failed) return null
      const { code = 0, message = '' } = failed.errors?.[0] ?? {}
      // Meta's own words, without what the request carried.
      const detail = redactText(`Meta ${code}: ${message}`, secrets).slice(0, 500)
      if (code === 131047) return { kind: 'failed', retryable: false, code: 'outside_window', platformCode: code, detail }
      return { kind: 'failed', retryable: [130429, 131000, 139103].includes(code), code: 'rejected', platformCode: code, detail }
    }
    let errorBody: unknown
    try {
      const { block_users: result } = blockedSchema.parse(await this.graph.request(input.blocked ? 'POST' : 'DELETE', `/${input.channel.externalId}/block_users`, { token: input.token, appSecret: app.secret,
        onErrorBody: (payload) => { errorBody = payload },
        json: { messaging_product: 'whatsapp', block_users: ['to' in recipient ? { user: recipient.to } : { user_id: recipient.recipient }] } }))
      return told(result) ?? { kind: 'uncertain', code: 'unconfirmed', detail: 'Meta did not say that it was done' }
    } catch (error) {
      const said = told(blockedSchema.safeParse(errorBody).data?.block_users)
      if (said?.kind === 'done') return { kind: 'uncertain', code: 'unconfirmed', detail: 'Meta answered with an error, and that it was done' }
      return said ?? reactionRefusal(classifyWhatsAppSend(error))
    }
  }

  /** A linked account's own list of who is who; Meta tells it with each message, which the conversation keeps. */
  async personAddresses(input: PersonAddressesInput): Promise<string[]> {
    return input.channel.kind === 'whatsapp_linked' && this.options.addressesLinked ? this.options.addressesLinked(input) : []
  }

  /** `GET /{media-id}` for a short-lived URL, then the bytes from Meta's CDN with the same token. */
  async downloadMedia(app: ResolvedProviderApp | null, input: MediaDownloadInput): Promise<MediaDownloadResult> {
    if (input.channel.kind === 'whatsapp_linked' && this.options.downloadLinked) return this.options.downloadLinked(input)
    if (!app || !/^\d{1,40}$/.test(input.mediaId)) return { kind: 'unavailable', reason: 'gone' }
    let info: z.infer<typeof mediaInfoSchema>
    try {
      info = mediaInfoSchema.parse(await this.graph.request('GET', `/${input.mediaId}`, { token: input.token, appSecret: app.secret,
        query: { phone_number_id: input.channel.externalId } }))
    } catch (error) {
      if (error instanceof GraphError && error.failure.kind === 'http') {
        const code = error.failure.code ?? 0
        if (code === 10 || code === 190 || code === 131005 || (code >= 200 && code <= 299)) return { kind: 'unavailable', reason: 'refused' }
        if (error.failure.status === 404 || code === 100) return { kind: 'unavailable', reason: 'gone' }
      }
      throw error
    }
    const declared = info.file_size === undefined ? null : Number(info.file_size)
    if (declared !== null && Number.isFinite(declared) && declared > input.maxBytes) return { kind: 'unavailable', reason: 'too_large' }
    const url = new URL(info.url)
    if (url.protocol !== 'https:' || !mediaHosts.test(url.hostname)) throw new Error('Unexpected media host')
    const response = await this.fetcher(url, { headers: { Authorization: `Bearer ${input.token}` }, redirect: 'error', signal: AbortSignal.timeout(60_000) })
    if (response.status === 404 || response.status === 410) return { kind: 'unavailable', reason: 'gone' }
    if (!response.ok || !response.body) throw new Error(`Media download returned ${response.status}`)
    const length = Number(response.headers.get('content-length') ?? NaN)
    if (Number.isFinite(length) && length > input.maxBytes) {
      await response.body.cancel()
      return { kind: 'unavailable', reason: 'too_large' }
    }
    const mimeType = (info.mime_type ?? response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim()
    return { kind: 'ok', mimeType, sizeBytes: Number.isFinite(length) ? length : declared, body: response.body.pipeThrough(byteLimit(input.maxBytes)) }
  }
}

/** Meta's error code and subcode of a failed Graph request, for an error detail; nothing else of it. */
function graphCodes(error: unknown): { metaCode?: number, metaSubcode?: number } {
  if (!(error instanceof GraphError) || error.failure.kind !== 'http') return {}
  return { ...(error.failure.code !== undefined ? { metaCode: error.failure.code } : {}), ...(error.failure.subcode !== undefined ? { metaSubcode: error.failure.subcode } : {}) }
}
