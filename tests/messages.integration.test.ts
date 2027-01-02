import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { toNodeHandler } from 'h3/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { disableChannel, finishConnect, listChannels, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { enableControlEvents } from '../src/control-events.js'
import {
  collectDueConversations, listConversationMessages, listConversations, notifyMeta, requestConversationSync,
} from '../src/conversations.js'
import type { Database } from '../src/db/client.js'
import {
  browserAccounts, channels, controlEvents, conversationChecks, conversations, directMessages, events, media, outgoingMessageCancellations, outgoingMessages, providerApps, webhookDeliveries,
} from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import {
  cancelMessage, claimNextMessage, executeMessage, listOutgoingMessages, messageDigest, messageReconcileDelaysMs, messageRequestKey, messageSubmissionSchema, reconcileDueMessages,
  resolveMessage, runMessages, submitMessage, sweepMessages, type MessageSubmission,
} from '../src/messages.js'
import { publicMediaKey, storeMedia } from '../src/media.js'
import { messagesFailing } from '../src/messages-failing.js'
import { pickOwnReply } from '../src/platforms/reply-match.js'
import {
  RateLimited, type ConnectedAccount, type ConversationMessagesInput, type ConversationsResult, type FindMessageInput, type MediaDownloadInput, type MessageReactionInput, type MessageReactionOutcome, type PlatformAdapter,
  type PlatformConversation, type PlatformMessage, type SendMessageInput, type SendMessageOutcome,
} from '../src/platforms/types.js'
import { signedByInstagramApp } from '../src/meta-signature.js'
import { setMessageReaction } from '../src/reactions.js'
import { applyRetention } from '../src/retention.js'
import { createWebhook } from '../src/webhooks.js'
import { readAttachment } from '../src/whatsapp.js'
import { postgresFixture } from './fixtures/postgres.js'
import { mp4 } from './fixtures/mp4.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const person = '24000000000000001'

/** A fake Messenger: it holds conversations, takes messages and lists them back, like the Graph API does. */
class FakeMessenger implements PlatformAdapter {
  readonly platform = 'meta' as const
  accounts: ConnectedAccount[] = []
  threads: Array<{ conversation: PlatformConversation, messages: PlatformMessage[] }> = []
  sendCalls: SendMessageInput[] = []
  findCalls: FindMessageInput[] = []
  readCalls: ConversationMessagesInput[] = []
  listCalls = 0
  sendWith?: (input: SendMessageInput) => Promise<SendMessageOutcome>
  listWith?: () => Promise<ConversationsResult>
  private next = 0

  constructor(private readonly now: () => Date) {}
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() {}
  async publish() { return { kind: 'published' as const, externalId: 'post-1' } }
  async reconcile() { return { kind: 'not_found' as const } }
  // Replies are here only so a refused reply permission can be told apart from a messaging one.
  replyRules() { return { permission: 'pages_manage_engagement', maxLength: 50 } }
  async reply() { return { kind: 'sent' as const, externalId: 'reply-1' } }
  messageRules(kind: string) { return kind === 'facebook_page' ? { platform: 'messenger' as const, permission: 'pages_messaging', maxLength: 50, unit: 'characters' as const,
    photo: { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 1_000 }, reactions: true as const, ...(this.quotes ? { quotes: true as const } : {}) } : null }
  quotes = true

  /** The person writes in their conversation (the first one by default). */
  inbound(text: string, conversation = 't_1') {
    const at = this.now()
    let thread = this.threads.find(value => value.conversation.externalId === conversation)
    if (!thread) {
      thread = { conversation: { externalId: conversation, updatedAt: at, participant: { externalId: person, name: 'Mario Rossi', username: null } }, messages: [] }
      this.threads.push(thread)
    }
    thread.messages.push({ externalId: `m_${++this.next}`, fromChannel: false, text, attachments: [], sentAt: at })
    thread.conversation.updatedAt = at
  }
  /** Meta stores the brand's message; its answer may still be lost on the way back. */
  create(text: string, conversation = 't_1', attachments: PlatformMessage['attachments'] = []) {
    const thread = this.threads.find(value => value.conversation.externalId === conversation)!
    const message = { externalId: `m_${++this.next}`, fromChannel: true, text, attachments, sentAt: this.now() }
    thread.messages.push(message)
    thread.conversation.updatedAt = this.now()
    return message
  }
  async conversations(): Promise<ConversationsResult> {
    this.listCalls++
    if (this.listWith) return this.listWith()
    return { kind: 'ok', conversations: this.threads.map(thread => ({ ...thread.conversation })) }
  }
  async conversationMessages(_app: unknown, input: ConversationMessagesInput) {
    this.readCalls.push(input)
    const thread = this.threads.find(value => value.conversation.externalId === input.conversationExternalId)
    return [...thread?.messages ?? []].reverse().slice(0, 20)
  }
  async sendMessage(_app: unknown, input: SendMessageInput): Promise<SendMessageOutcome> {
    this.sendCalls.push(input)
    if (this.sendWith) return this.sendWith(input)
    return { kind: 'sent', externalId: this.create(input.text, 't_1', input.photoUrl ? [{ type: 'image' }] : []).externalId }
  }
  reactionCalls: MessageReactionInput[] = []
  reactWith: () => Promise<MessageReactionOutcome> = async () => ({ kind: 'done' })
  async reactToMessage(_app: unknown, input: MessageReactionInput) { this.reactionCalls.push(input); return this.reactWith() }
  async findMessage(_app: unknown, input: FindMessageInput) {
    this.findCalls.push(input)
    const messages = (await this.conversationMessages(null, input)).filter(message => !input.file || message.attachments.some(value => value.type === 'image'))
    return pickOwnReply(messages.map(message => ({ id: message.externalId, text: message.text, createdAt: message.sentAt.getTime(), own: message.fromChannel })), input)
  }
}

describe.skipIf(!required)('direct messages on PostgreSQL 17', { timeout: 60_000 }, () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let meta: FakeMessenger
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values({ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' })
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate post_imports, telegram_comments, telegram_posts, brand_day_rollups, mentions, mention_checks, learned_answers, inbound_drafts, control_events, answering_settings, outgoing_message_cancellations, outgoing_messages, direct_messages, conversations, conversation_checks, channel_activity, webhook_deliveries, webhooks, replies, reply_cancellations, post_metric_days, post_metric_samples, channel_metric_samples, channel_metrics, post_responses, response_checks, post_metrics, attempts, jobs, events, media_chunks, media, oauth_states, channel_credentials, whatsapp_link_keys, channels, publishing_controls, browser_pacing, browser_accounts')
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    meta = new FakeMessenger(() => now)
    context = { db, adapters: new Map([['meta', meta]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret']]), now: () => now }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  async function connect(options: { organizationId?: string, grantedScopes?: string[], externalId?: string } = {}) {
    meta.accounts = [{ kind: 'facebook_page', externalId: options.externalId ?? String(Date.now()) + String(Math.floor(Math.random() * 1e6)), name: 'Bottega',
      token: 'token-secret', tokenExpiresAt: null, ...(options.grantedScopes ? { grantedScopes: options.grantedScopes } : {}) }]
    const organizationId = options.organizationId ?? org
    const { state } = await startConnect(context, organizationId, 'meta-agency')
    return (await finishConnect(context, organizationId, state, 'code')).channels[0]!
  }

  /** A connected Page with one conversation in which Mario has just written, synced. */
  async function conversationWithInbound(options: Parameters<typeof connect>[0] = {}) {
    const channel = await connect(options)
    meta.inbound('Siete aperti domenica?')
    advance(10_000)
    await collectDueConversations(context)
    const { conversations: [conversation] } = await listConversations(context, options.organizationId ?? org, { limit: 10 })
    return { channel, conversation: conversation! }
  }

  function messageFor(conversationId: string, options: { messageId?: string, revision?: number, text?: string, organizationId?: string, sendAt?: Date } = {}): MessageSubmission {
    const messageId = options.messageId ?? randomUUID()
    const revision = options.revision ?? 1
    const text = options.text ?? 'Sì, dalle 10 alle 13!'
    const digest = messageDigest({ conversationId, text })
    return { requestKey: messageRequestKey(options.organizationId ?? org, messageId, revision, digest), messageId, revision, digest, conversationId, text,
      approvedByUserId: 'user-1', approvedAt: now.toISOString(), sendAt: (options.sendAt ?? new Date(now.getTime() + minute)).toISOString() }
  }

  /** The tenant's PNG of this many bytes, sent as a photo. */
  async function photoFor(conversationId: string, options: { bytes?: number, organizationId?: string } = {}) {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc((options.bytes ?? 100) - 8)])
    const file = await storeMedia(context, options.organizationId ?? org, 'menu.png', 'image/png', png)
    const digest = messageDigest({ conversationId, text: '', mediaId: file.id })
    const base = messageFor(conversationId)
    return { ...base, digest, requestKey: messageRequestKey(org, base.messageId, 1, digest), text: '', mediaId: file.id }
  }
  const publicMedia = () => ({ baseUrl: 'https://dash-api.example.com/api/social/media', key: publicMediaKey('s'.repeat(48)), lifetimeMs: hour })

  const outgoing = async (requestKey: string) => (await db.select().from(outgoingMessages).where(eq(outgoingMessages.requestKey, requestKey)))[0]
  const deliveries = async () => (await db.select().from(webhookDeliveries)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map(row => row.payload)

  /** Runs every look an uncertain message gets, moving the clock to each. */
  async function reconcileAll(id: string) {
    for (let round = 0; round < 20; round++) {
      await reconcileDueMessages(context)
      const [row] = await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, id))
      if (!row!.reconciling) return row!
      if (row!.notBefore.getTime() > now.getTime()) now = row!.notBefore
    }
    throw new Error('still reconciling')
  }

  it('stores the history a channel already had without telling webhooks', async () => {
    meta.inbound('Messaggio di ieri')
    advance(minute)
    const channel = await connect()
    await createWebhook(context, org, { url: 'https://hooks.example.com/x', eventTypes: ['message.received'], channelIds: null, description: null })
    advance(10_000)
    await collectDueConversations(context)
    expect((await db.select().from(directMessages)).map(row => row.text)).toEqual(['Messaggio di ieri'])
    expect(await deliveries()).toEqual([])

    advance(minute)
    meta.inbound('Siete aperti domenica?')
    await requestConversationSync(context, org, channel.id)
    await collectDueConversations(context)
    expect((await deliveries()).map(payload => payload.data.text)).toEqual(['Siete aperti domenica?'])
  })

  it('opens a received file through its message, by its place in it, for its own tenant only', async () => {
    await connect()
    meta.inbound('Questa?')
    meta.threads[0]!.messages[0]!.attachments = [{ type: 'share' }, { type: 'image', name: 'torta.jpg', mediaId: 'message' }]
    advance(10_000)
    await collectDueConversations(context)
    const [stored] = await db.select().from(directMessages)
    const asked: MediaDownloadInput[] = []
    ;(meta as PlatformAdapter).downloadMedia = async (_app, input) => {
      asked.push(input)
      return { kind: 'ok', mimeType: 'image/jpeg', sizeBytes: 4, body: new Response('jpeg').body! }
    }
    expect(await readAttachment(context, org, stored!.conversationId, stored!.id, 1)).toMatchObject({ mimeType: 'image/jpeg', name: 'torta.jpg' })
    expect(asked).toEqual([expect.objectContaining({ mediaId: 'message', messageExternalId: 'm_1', index: 1 })])
    await expect(readAttachment(context, org, stored!.conversationId, stored!.id, 0)).rejects.toMatchObject({ code: 'not_found' })
    await expect(readAttachment(context, 'another-org', stored!.conversationId, stored!.id, 1)).rejects.toMatchObject({ code: 'not_found' })
    expect(asked).toHaveLength(1)
  })

  it('stores a new message once, tells webhooks once, and reads a conversation again only when it moved', async () => {
    const channel = await connect()
    expect(await db.select().from(conversationChecks)).toMatchObject([{ channelId: channel.id, nextCheckAt: now }])
    await createWebhook(context, org, { url: 'https://hooks.example.com/x', eventTypes: ['message.received'], channelIds: null, description: null })
    meta.inbound('Siete aperti domenica?')
    advance(10_000)
    expect(await collectDueConversations(context)).toEqual({ synced: 1, failed: 0 })
    const [conversation] = await db.select().from(conversations)
    expect(conversation).toMatchObject({ channelId: channel.id, platform: 'messenger', externalId: 't_1', participantExternalId: person, participantName: 'Mario Rossi',
      lastInboundAt: new Date('2030-01-01T10:00:00Z'), lastMessageAt: new Date('2030-01-01T10:00:00Z') })
    const [message] = await db.select().from(directMessages)
    expect(message).toMatchObject({ conversationId: conversation!.id, externalId: 'm_1', direction: 'in', text: 'Siete aperti domenica?', attachments: [] })
    expect(await deliveries()).toEqual([{ type: 'message.received', timestamp: now.toISOString(), data: { organizationId: org, channelId: channel.id,
      conversationId: conversation!.id, messageId: message!.id, platform: 'messenger', participant: { name: 'Mario Rossi', username: null },
      text: 'Siete aperti domenica?', attachments: [], sentAt: '2030-01-01T10:00:00.000Z' } }])

    // Asked for again at once: at most one sync a minute.
    expect(await requestConversationSync(context, org)).toEqual({ channelIds: [channel.id] })
    expect(await collectDueConversations(context)).toEqual({ synced: 0, failed: 0 })
    advance(minute)
    expect(await collectDueConversations(context)).toEqual({ synced: 1, failed: 0 })
    // Nothing moved: the conversation's messages are not read again.
    expect(meta.readCalls).toHaveLength(1)
    expect(meta.listCalls).toBe(2)

    meta.inbound('E a che ora?')
    advance(minute)
    // A Meta notification makes the Page due, whatever tenant it belongs to.
    expect(await notifyMeta(context, [{ object: 'page', id: channel.externalId }, { object: 'instagram', id: '999' }])).toEqual({ channelIds: [channel.id], jobIds: [] })
    await collectDueConversations(context)
    expect(meta.readCalls).toHaveLength(2)
    expect((await db.select().from(directMessages)).map(row => row.externalId).sort()).toEqual(['m_1', 'm_2'])
    expect((await deliveries()).map(event => event.data.text)).toEqual(['Siete aperti domenica?', 'E a che ora?'])
    // The fallback cadence is 30 minutes.
    const [check] = await db.select().from(conversationChecks)
    expect(check!.nextCheckAt.getTime() - now.getTime()).toBe(30 * minute)
  })

  it('follows the person\'s reaction to a stored message, reading its conversation again when Meta names it', async () => {
    const { channel, conversation } = await conversationWithInbound()
    const [stored] = meta.threads[0]!.messages
    const read = async () => (await listConversationMessages(context, org, conversation.id, { limit: 10 })).messages[0]!
    const sync = async (reactedTo: string[]) => {
      advance(minute)
      expect(await notifyMeta(context, [{ object: 'page', id: channel.externalId, ...(reactedTo.length ? { reactedTo } : {}) }])).toEqual({ channelIds: [channel.id], jobIds: [] })
      await collectDueConversations(context)
      return (await read()).personReaction
    }
    enableControlEvents(true)
    onTestFinished(() => enableControlEvents(false))
    const told = async () => (await db.select().from(controlEvents)).filter(event => event.type === 'messages.changed').map(event => event.generation)
    stored!.personReaction = '❤️'
    // The conversation did not move, and nothing says to read it.
    expect(await sync([])).toBeUndefined()
    expect(await told()).toEqual([])
    expect(await sync([stored!.externalId])).toBe('❤️')
    expect(await told()).toEqual([1])
    // Read again and unchanged: nobody is told.
    expect(await sync([stored!.externalId])).toBe('❤️')
    expect(await told()).toEqual([1])
    expect((await listConversations(context, org, { limit: 10 })).conversations[0]!.lastMessage).toMatchObject({ personReaction: '❤️' })
    // A message by an ID that is not stored: the newest conversation is read.
    stored!.personReaction = '👍'
    expect(await sync(['m_unknown'])).toBe('👍')
    // What the platform does not say changes nothing, and none takes it away.
    delete stored!.personReaction
    expect(await sync([stored!.externalId])).toBe('👍')
    stored!.personReaction = null
    expect(await sync([stored!.externalId])).toBeUndefined()
    expect((await db.select().from(directMessages))).toHaveLength(1)
  })

  it('says whether an Instagram login app registered here signed a notification', async () => {
    await db.insert(providerApps).values({ id: 'instagram-own', platform: 'instagram', externalAppId: '222', ownerKind: 'agency', secretRef: 'instagram-own' }).onConflictDoNothing()
    const signing: EngineContext = { ...context, providerSecrets: new Map([['meta-agency', 'agency-secret'], ['instagram-own', 'instagram-secret']]) }
    const body = Buffer.from('{"object":"instagram","entry":[]}')
    const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
    expect(await signedByInstagramApp(signing, body, sign('instagram-secret'))).toBe(true)
    for (const signature of [sign('agency-secret'), sign('x'), 'sha256=', undefined]) expect(await signedByInstagramApp(signing, body, signature)).toBe(false)
    // Registered, but its secret is not on this engine.
    expect(await signedByInstagramApp(context, body, sign(''))).toBe(false)
    await db.delete(providerApps).where(eq(providerApps.id, 'instagram-own'))
  })

  it('backs a rate-limited channel off 15 minutes, doubling, and holds the backoff against requests', async () => {
    const channel = await connect()
    meta.listWith = async () => { throw new RateLimited('limited') }
    expect(await collectDueConversations(context)).toEqual({ synced: 0, failed: 1 })
    let [check] = await db.select().from(conversationChecks)
    expect(check).toMatchObject({ rateLimitCount: 1, backoffUntil: new Date(now.getTime() + 15 * minute) })
    advance(2 * minute)
    await requestConversationSync(context, org, channel.id)
    expect(await collectDueConversations(context)).toEqual({ synced: 0, failed: 0 })
    advance(13 * minute)
    await collectDueConversations(context)
    ;[check] = await db.select().from(conversationChecks)
    expect(check).toMatchObject({ rateLimitCount: 2, backoffUntil: new Date(now.getTime() + 30 * minute) })
    meta.listWith = undefined
    advance(30 * minute)
    expect(await collectDueConversations(context)).toEqual({ synced: 1, failed: 0 })
    ;[check] = await db.select().from(conversationChecks)
    expect(check).toMatchObject({ rateLimitCount: 0, backoffUntil: null, failureCount: 0 })
    await expect(requestConversationSync(context, 'other-org', channel.id)).rejects.toMatchObject({ status: 404 })
  })

  it('says of a channel whose messages are not being read that they fail, and no longer once they are', async () => {
    const failing = async () => (await listChannels(context, org)).map(channel => channel.messagesFailing)
    const { channel } = await conversationWithInbound()
    expect(await failing()).toEqual([undefined])
    // One or two failures are asked again within minutes.
    meta.listWith = async () => { throw new Error('HTTP 500') }
    for (const told of [undefined, undefined, true]) {
      advance(6 * hour)
      await collectDueConversations(context)
      expect(await failing()).toEqual([told])
    }
    // A platform that says it lists none is told at once.
    meta.listWith = async () => ({ kind: 'unavailable', reason: 'No access to messages' })
    advance(24 * hour)
    await collectDueConversations(context)
    expect(await failing()).toEqual([true])
    meta.listWith = undefined
    advance(48 * hour)
    await collectDueConversations(context)
    expect(await failing()).toEqual([undefined])
    // A site whose page changed is told at once, a runner that was away only the second time. The account is not read here: only the check's state counts.
    const [account] = await db.insert(browserAccounts).values({ organizationId: org, platform: 'tiktok', handle: 'bottega', ephemeralPublicKey: Buffer.from('a'), nonce: Buffer.from('b'), ciphertext: Buffer.from('c') }).returning()
    await db.update(conversationChecks).set({ failureCount: 1, lastError: 'layout_changed: The inbox did not open' })
    expect([...await messagesFailing(context, [channel.id])]).toEqual([])
    await db.update(channels).set({ providerAppId: null, browserAccountId: account!.id })
    expect([...await messagesFailing(context, [channel.id])]).toEqual([channel.id])
    for (const [failureCount, told] of [[1, []], [2, [channel.id]]] as const) {
      await db.update(conversationChecks).set({ failureCount, lastError: 'runner_busy: Runner action still queued' })
      expect([...await messagesFailing(context, [channel.id])]).toEqual(told)
    }
    await db.update(channels).set({ status: 'needs_reauth' })
    expect([...await messagesFailing(context, [channel.id])]).toEqual([])
  })

  it('sends a photo once by a signed link, and stores no link', async () => {
    const { channel, conversation } = await conversationWithInbound()
    // Without a public address the platform could not fetch it.
    const input = await photoFor(conversation.id)
    expect((await listChannels(context, org))[0]!.messages).toEqual({ available: true, maxLength: 50, reactions: expect.any(Array), quotes: true })
    await expect(submitMessage(context, org, input)).rejects.toMatchObject({ code: 'photo_not_supported' })
    context.publicMedia = publicMedia()
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ available: true, photo: { maxBytes: 1_000 } })
    expect(await submitMessage(context, org, input)).toMatchObject({ created: true, message: { state: 'queued', mediaId: input.mediaId } })
    expect(await submitMessage(context, org, input)).toMatchObject({ created: false })
    advance(minute)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(await runMessages(context)).toMatchObject({ sent: 0 })
    expect(meta.sendCalls).toHaveLength(1)
    const url = new URL(meta.sendCalls[0]!.photoUrl!)
    expect(url.pathname).toBe(`/api/social/media/${org}/${input.mediaId}`)
    expect(url.searchParams.get('signature')).toBeTruthy()
    expect(meta.sendCalls[0]).toMatchObject({ text: '', recipientExternalId: person })
    expect(await outgoing(input.requestKey)).toMatchObject({ state: 'sent', text: '', mediaId: input.mediaId, channelId: channel.id })
    expect(JSON.stringify(await db.select().from(events))).not.toContain('signature')
  })

  it('sends a video as a photo, and refuses one the platform would not take', async () => {
    context.publicMedia = publicMedia()
    const taken = meta.messageRules('facebook_page')!
    meta.messageRules = () => ({ ...taken, video: { mimeTypes: ['video/mp4'], maxBytes: 2_000, videoCodecs: ['avc1'], audioCodecs: ['mp4a'] } })
    const { conversation } = await conversationWithInbound()
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ photo: { maxBytes: 1_000 }, video: { mimeTypes: ['video/mp4'], maxBytes: 2_000 } })
    const video = async (over: Partial<typeof media.$inferInsert>, bytes = 1_500) => {
      const input = await photoFor(conversation.id, { bytes })
      await db.update(media).set({ mimeType: 'video/mp4', videoCodec: 'avc1', audioCodec: 'mp4a', ...over }).where(eq(media.id, input.mediaId))
      return input
    }
    await expect(submitMessage(context, org, await video({}, 2_001))).rejects.toMatchObject({ code: 'video_too_large', detail: { maxBytes: 2_000 } })
    await expect(submitMessage(context, org, await video({ videoCodec: 'hvc1' }))).rejects.toMatchObject({ code: 'unsupported_codec' })
    await expect(submitMessage(context, org, await video({ audioCodec: 'opus' }))).rejects.toMatchObject({ code: 'unsupported_codec' })
    expect(await db.select().from(outgoingMessages)).toEqual([])
    // Larger than a photo may be, and without sound.
    const input = await video({ audioCodec: null })
    await submitMessage(context, org, input)
    advance(minute)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(meta.sendCalls).toHaveLength(1)
    expect(meta.sendCalls[0]).not.toHaveProperty('photoUrl')
    expect(new URL(meta.sendCalls[0]!.videoUrl!).pathname).toBe(`/api/social/media/${org}/${input.mediaId}`)
  })

  it('sends a PDF with its name, where the platform takes one', async () => {
    context.publicMedia = publicMedia()
    const taken = meta.messageRules('facebook_page')!
    const { conversation } = await conversationWithInbound()
    const pdf = async (name: string, bytes = 1_500) => {
      const file = await storeMedia(context, org, name, 'application/pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(bytes - 9)]))
      const digest = messageDigest({ conversationId: conversation.id, text: '', mediaId: file.id })
      const base = messageFor(conversation.id)
      return { ...base, digest, requestKey: messageRequestKey(org, base.messageId, 1, digest), text: '', mediaId: file.id }
    }
    await expect(submitMessage(context, org, await pdf('listino.pdf'))).rejects.toMatchObject({ code: 'document_not_supported' })
    meta.messageRules = () => ({ ...taken, document: { mimeTypes: ['application/pdf'], maxBytes: 2_000 } })
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ document: { mimeTypes: ['application/pdf'], maxBytes: 2_000 } })
    await expect(submitMessage(context, org, await pdf('listino.pdf', 2_001))).rejects.toMatchObject({ code: 'document_too_large', detail: { maxBytes: 2_000 } })
    // Its ending is what some apps open it by.
    const input = await pdf('Listino 2027')
    await submitMessage(context, org, input)
    advance(minute)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(meta.sendCalls).toHaveLength(1)
    expect(meta.sendCalls[0]).not.toHaveProperty('photoUrl')
    expect(meta.sendCalls[0]!.document!.name).toBe('Listino 2027.pdf')
    expect(new URL(meta.sendCalls[0]!.document!.url).pathname).toBe(`/api/social/media/${org}/${input.mediaId}`)
  })

  it('sends a sound, where the platform takes one', async () => {
    context.publicMedia = publicMedia()
    const taken = meta.messageRules('facebook_page')!
    const { conversation } = await conversationWithInbound()
    const sound = async (mdatBytes = 64) => {
      const file = await storeMedia(context, org, 'Nota.m4a', 'audio/mp4', mp4({ videoCodec: null, brand: 'M4A ', mdatBytes }))
      const digest = messageDigest({ conversationId: conversation.id, text: '', mediaId: file.id })
      const base = messageFor(conversation.id)
      return { ...base, digest, requestKey: messageRequestKey(org, base.messageId, 1, digest), text: '', mediaId: file.id }
    }
    await expect(submitMessage(context, org, await sound())).rejects.toMatchObject({ code: 'audio_not_supported' })
    meta.messageRules = () => ({ ...taken, audio: { mimeTypes: ['audio/mp4'], maxBytes: 2_000 } })
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ audio: { mimeTypes: ['audio/mp4'], maxBytes: 2_000 } })
    await expect(submitMessage(context, org, await sound(2_000))).rejects.toMatchObject({ code: 'audio_too_large', detail: { maxBytes: 2_000 } })
    const input = await sound()
    await submitMessage(context, org, input)
    advance(minute)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(meta.sendCalls).toHaveLength(1)
    expect(meta.sendCalls[0]).not.toHaveProperty('photoUrl')
    expect(new URL(meta.sendCalls[0]!.audioUrl!).pathname).toBe(`/api/social/media/${org}/${input.mediaId}`)
  })

  it('lets a slow photo or video hold up no other chat, and no text of its own overtake it', async () => {
    context.publicMedia = publicMedia()
    await connect()
    meta.inbound('Avete il menu?')
    meta.inbound('Siete aperti?', 't_2')
    advance(10_000)
    await collectDueConversations(context)
    const { conversations: listed } = await listConversations(context, org, { limit: 10 })
    const rows = await db.select().from(conversations)
    const [own, other] = ['t_1', 't_2'].map(id => listed.find(value => value.id === rows.find(row => row.externalId === id)!.id)!.id)
    await submitMessage(context, org, await photoFor(own!))
    advance(1)
    await submitMessage(context, org, messageFor(own!, { text: 'Eccolo' }))
    advance(1)
    await submitMessage(context, org, messageFor(other!, { text: 'Sì' }))
    let finish = () => {}
    const slow = new Promise<void>(resolve => { finish = resolve })
    let sent = 0
    meta.sendWith = async (input) => {
      if (input.photoUrl) await slow
      return { kind: 'sent', externalId: `m_sent_${++sent}` }
    }
    advance(minute)
    // Due and not yet on its way, it already holds back the text of its own chat.
    expect(await runMessages(context, undefined, 'texts')).toMatchObject({ sent: 1 })
    expect(meta.sendCalls.map(call => call.text)).toEqual(['Sì'])
    const files = runMessages(context, undefined, 'files')
    await expect.poll(() => meta.sendCalls.length).toBe(2)
    expect(await runMessages(context, undefined, 'texts')).toMatchObject({ sent: 0 })
    finish()
    expect(await files).toMatchObject({ sent: 1 })
    expect(await runMessages(context, undefined, 'texts')).toMatchObject({ sent: 1 })
    expect(meta.sendCalls.map(call => call.text)).toEqual(['Sì', '', 'Eccolo'])
  })

  it('refuses a photo of another tenant, too large or that is a video where none is taken, and stores nothing', async () => {
    context.publicMedia = publicMedia()
    const { conversation } = await conversationWithInbound()
    await expect(submitMessage(context, org, await photoFor(conversation.id, { bytes: 1_001 }))).rejects.toMatchObject({ code: 'photo_too_large', detail: { maxBytes: 1_000 } })
    await expect(submitMessage(context, org, await photoFor(conversation.id, { organizationId: 'org-other' }))).rejects.toMatchObject({ status: 404 })
    const video = await photoFor(conversation.id)
    await db.update(media).set({ mimeType: 'video/mp4' }).where(eq(media.id, video.mediaId))
    await expect(submitMessage(context, org, video)).rejects.toMatchObject({ code: 'video_not_supported' })
    // The digest names the file: another one under the same key is refused.
    const photo = await photoFor(conversation.id)
    await expect(submitMessage(context, org, { ...photo, mediaId: (await photoFor(conversation.id)).mediaId })).rejects.toMatchObject({ code: 'digest_mismatch' })
    expect(await db.select().from(outgoingMessages)).toEqual([])
  })

  it('never settles an uncertain photo by itself: a photo in the conversation is for a person to recognise', async () => {
    context.publicMedia = publicMedia()
    const { conversation } = await conversationWithInbound()
    const input = await photoFor(conversation.id)
    const { message } = await submitMessage(context, org, input)
    meta.sendWith = async () => ({ kind: 'uncertain', code: 'response_lost', detail: 'lost' })
    advance(minute)
    await runMessages(context)
    // Someone at the brand sent a photo from the phone in the same minutes.
    meta.create('', 't_1', [{ type: 'image' }])
    expect(await reconcileAll(message.id!)).toMatchObject({ state: 'uncertain', errorCode: 'ambiguous', reconciling: false, platformMessageId: null })
    expect(meta.findCalls[0]).toMatchObject({ file: true })
    expect(meta.sendCalls).toHaveLength(1)
    expect(await resolveMessage(context, org, input.requestKey, 'sent')).toMatchObject({ message: { state: 'sent' } })
  })

  it('keeps the file of a photo until it is long sent, and a missing file sends nothing', async () => {
    context.publicMedia = publicMedia()
    const { conversation } = await conversationWithInbound()
    const input = await photoFor(conversation.id)
    const { message } = await submitMessage(context, org, input)
    await db.update(media).set({ createdAt: new Date(now.getTime() - 60 * day) })
    const files = async () => (await db.select({ id: media.id }).from(media)).length
    await applyRetention(context)
    expect(await files()).toBe(1)
    advance(minute)
    await runMessages(context)
    advance(29 * day)
    await applyRetention(context)
    expect(await files()).toBe(1)
    advance(2 * day)
    await applyRetention(context)
    expect(await files()).toBe(0)
    expect(await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, message.id!))).toMatchObject([{ state: 'sent', mediaId: input.mediaId }])

    meta.inbound('Mi mandi il menu?')
    advance(2 * minute)
    await requestConversationSync(context, org)
    await collectDueConversations(context)
    const gone = await photoFor(conversation.id)
    await submitMessage(context, org, gone)
    await db.delete(media).where(eq(media.id, gone.mediaId))
    advance(minute)
    await runMessages(context)
    expect(await outgoing(gone.requestKey)).toMatchObject({ state: 'failed', errorCode: 'photo_gone' })
    expect(meta.sendCalls).toHaveLength(1)
  })

  it('sends a message once at sendAt, tells webhooks, and links it when the sync reads it back', async () => {
    const { channel, conversation } = await conversationWithInbound()
    await createWebhook(context, org, { url: 'https://hooks.example.com/x', eventTypes: ['message.sent', 'message.failed'], channelIds: null, description: null })
    const input = messageFor(conversation.id)
    const first = await submitMessage(context, org, input)
    expect(first).toMatchObject({ created: true, message: { state: 'queued', conversationId: conversation.id, channelId: channel.id, messageId: input.messageId } })
    expect(await claimNextMessage(context)).toBeNull()
    advance(minute)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(await runMessages(context)).toMatchObject({ sent: 0 })
    expect(meta.sendCalls).toEqual([expect.objectContaining({ recipientExternalId: person, text: 'Sì, dalle 10 alle 13!' })])
    expect(await outgoing(input.requestKey)).toMatchObject({ state: 'sent', platformMessageId: 'm_2', settledBy: 'worker', attemptCount: 1 })
    expect(await deliveries()).toEqual([{ type: 'message.sent', timestamp: now.toISOString(), data: { organizationId: org, messageId: input.messageId,
      revision: 1, requestKey: input.requestKey, conversationId: conversation.id, channelId: channel.id, platform: 'messenger', platformMessageId: 'm_2',
      errorCode: null, settledBy: 'worker' } }])
    // The conversation is read again within a minute, and the sent message links back.
    const [check] = await db.select().from(conversationChecks)
    expect(check!.nextCheckAt.getTime()).toBeLessThanOrEqual(now.getTime() + minute)
    advance(minute)
    await collectDueConversations(context)
    const { messages } = await listConversationMessages(context, org, conversation.id, { limit: 20 })
    expect(messages).toEqual([
      expect.objectContaining({ direction: 'out', text: 'Sì, dalle 10 alle 13!', outgoingKey: input.requestKey }),
      expect.not.objectContaining({ outgoingKey: expect.anything() }),
    ])
    const [listed] = await listOutgoingMessages(context, org, { conversationId: conversation.id, limit: 10 })
    expect(listed).toMatchObject({ state: 'sent', directMessageId: messages[0]!.id })
    const { conversations: [inbox] } = await listConversations(context, org, { limit: 10 })
    expect(inbox).toMatchObject({ lastMessage: { direction: 'out', text: 'Sì, dalle 10 alle 13!' }, lastInboundAt: '2030-01-01T10:00:00.000Z',
      windowOpenUntil: '2030-01-02T10:00:00.000Z' })
    // A sent message's key returns it, never a new send.
    expect(await submitMessage(context, org, input)).toMatchObject({ created: false, message: { state: 'sent' } })
    expect(meta.sendCalls).toHaveLength(1)
  })

  it('refuses a message outside the 24-hour window, at submission and at the claim', async () => {
    const { conversation } = await conversationWithInbound()
    advance(25 * hour)
    await expect(submitMessage(context, org, messageFor(conversation.id))).rejects.toMatchObject({ status: 409, code: 'outside_window',
      detail: { windowOpenUntil: '2030-01-02T10:00:00.000Z' } })
    // The window still covers sendAt, but closes before the worker gets to it.
    await db.update(conversations).set({ lastInboundAt: new Date(now.getTime() - day + 90_000) }).where(eq(conversations.id, conversation.id))
    const input = messageFor(conversation.id)
    await submitMessage(context, org, input)
    advance(2 * minute)
    await runMessages(context)
    expect(await outgoing(input.requestKey)).toMatchObject({ state: 'failed', errorCode: 'outside_window', attemptCount: 0 })
    expect(meta.sendCalls).toEqual([])
  })

  it('accepts each request key once, refuses other fields for it and another key for the revision, and honours tombstones', async () => {
    const { conversation } = await conversationWithInbound()
    const input = messageFor(conversation.id)
    const first = await submitMessage(context, org, input)
    expect(await submitMessage(context, org, input)).toEqual({ created: false, message: first.message })
    await expect(submitMessage(context, org, { ...input, sendAt: new Date(now.getTime() + 2 * minute).toISOString() })).rejects.toMatchObject({ code: 'revision_conflict' })
    await expect(submitMessage(context, org, messageFor(conversation.id, { messageId: input.messageId, text: 'Altro testo' }))).rejects.toMatchObject({ code: 'revision_conflict' })
    await expect(submitMessage(context, org, { ...input, digest: '0'.repeat(64) })).rejects.toMatchObject({ status: 400, code: 'digest_mismatch' })
    await expect(submitMessage(context, org, { ...input, requestKey: 'f'.repeat(64) })).rejects.toMatchObject({ status: 400, code: 'request_key_mismatch' })
    const twice = messageFor(conversation.id)
    const results = await Promise.all([submitMessage(context, org, twice), submitMessage(context, org, twice)])
    expect(results.filter(result => result.created)).toHaveLength(1)

    const cancelled = messageFor(conversation.id)
    expect((await cancelMessage(context, org, cancelled.requestKey)).message).toMatchObject({ id: null, state: 'cancelled', errorCode: 'cancelled_before_submit' })
    expect(await submitMessage(context, org, cancelled)).toMatchObject({ created: false, message: { state: 'cancelled', messageId: cancelled.messageId } })
    await expect(cancelMessage(context, 'other-org', cancelled.requestKey)).rejects.toMatchObject({ status: 404 })
    expect(await outgoing(cancelled.requestKey)).toBeUndefined()

    await expect(submitMessage(context, org, messageFor(conversation.id, { text: 'x'.repeat(51) }))).rejects.toMatchObject({ status: 400, code: 'text_too_long' })
    await expect(submitMessage(context, org, messageFor(randomUUID()))).rejects.toMatchObject({ status: 404 })
    await expect(submitMessage(context, 'other-org', messageFor(conversation.id, { organizationId: 'other-org' }))).rejects.toMatchObject({ status: 404 })
    await expect(submitMessage(context, org, messageFor(conversation.id, { sendAt: new Date(now.getTime() + 2 * hour) }))).rejects.toMatchObject({ code: 'invalid_send_at' })
    const late = messageFor(conversation.id, { sendAt: new Date(now.getTime() - 10 * minute) })
    await expect(submitMessage(context, org, { ...late, approvedAt: new Date(now.getTime() - 11 * minute).toISOString() })).rejects.toMatchObject({ code: 'too_late' })
  })

  it('makes a lost answer uncertain, never resends it, and settles it when a look finds it', async () => {
    const { conversation } = await conversationWithInbound()
    meta.sendWith = async input => {
      meta.create(input.text)
      return { kind: 'uncertain', code: 'response_lost', detail: 'timeout' }
    }
    const input = messageFor(conversation.id)
    await submitMessage(context, org, input)
    advance(minute)
    await runMessages(context)
    expect(await outgoing(input.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'response_lost', reconciling: true })
    expect(await submitMessage(context, org, input)).toMatchObject({ created: false, message: { state: 'uncertain' } })
    await expect(resolveMessage(context, org, input.requestKey, 'not_sent')).rejects.toMatchObject({ code: 'still_checking' })
    advance(minute)
    await runMessages(context)
    expect(meta.sendCalls).toHaveLength(1)
    expect(meta.findCalls[0]).toMatchObject({ conversationExternalId: 't_1', text: input.text })
    expect(await outgoing(input.requestKey)).toMatchObject({ state: 'sent', platformMessageId: 'm_2', settledBy: 'reconcile', reconciling: false })

    // A worker that died after the claim: uncertain after the lease, looked for a day, never resent, then a person decides.
    meta.sendWith = undefined
    const lost = messageFor(conversation.id, { text: 'A presto!' })
    await submitMessage(context, org, lost)
    advance(minute)
    const claimed = (await claimNextMessage(context))!
    advance(6 * minute)
    expect(await sweepMessages(context)).toEqual([claimed.id])
    expect(await executeMessage(context, claimed)).toMatchObject({ kind: 'failed', code: 'claim_lost' })
    const settled = await reconcileAll(claimed.id)
    expect(settled).toMatchObject({ state: 'uncertain', errorCode: 'abandoned', reconciling: false })
    expect(meta.findCalls).toHaveLength(1 + messageReconcileDelaysMs.length)
    expect(meta.sendCalls).toHaveLength(1)
    expect((await resolveMessage(context, org, lost.requestKey, 'not_sent')).message).toMatchObject({ state: 'failed', errorCode: 'resolved_not_sent' })
    await expect(resolveMessage(context, org, lost.requestKey, 'sent')).rejects.toMatchObject({ code: 'not_uncertain' })
  })

  it('lets exactly one of a cancel and a claim win', async () => {
    const { conversation } = await conversationWithInbound()
    let cancelled = 0
    let sent = 0
    for (let round = 0; round < 8; round++) {
      const { message } = await submitMessage(context, org, messageFor(conversation.id, { text: `Grazie ${round}` }))
      advance(minute)
      const [cancel, claim] = await Promise.allSettled([cancelMessage(context, org, message.requestKey), claimNextMessage(context)])
      const claimed = claim.status === 'fulfilled' ? claim.value : null
      if (cancel.status === 'fulfilled') {
        expect(cancel.value.message).toMatchObject({ state: 'cancelled', errorCode: 'cancelled' })
        expect(claimed).toBeNull()
        cancelled++
      } else {
        expect(cancel.reason).toMatchObject({ code: 'too_late', detail: { state: 'sending' } })
        expect(claimed).not.toBeNull()
        await executeMessage(context, claimed!)
        sent++
      }
    }
    expect(cancelled + sent).toBe(8)
    expect(meta.sendCalls).toHaveLength(sent)
  })

  it('never sends for a paused tenant or channel, and keeps each channel to 60 an hour', async () => {
    const { channel, conversation } = await conversationWithInbound()
    const queued = await submitMessage(context, org, messageFor(conversation.id))
    await setPublishing(context, org, false, [channel.id])
    await expect(submitMessage(context, org, messageFor(conversation.id))).rejects.toMatchObject({ code: 'paused' })
    advance(minute)
    await runMessages(context)
    expect(await outgoing(queued.message.requestKey)).toMatchObject({ state: 'cancelled', errorCode: 'paused' })
    await setPublishing(context, org, false, [])
    for (let index = 0; index < 59; index++) await submitMessage(context, org, messageFor(conversation.id, { text: `Ciao ${index}` }))
    // The cancelled one does not count: 59 more fill the hour.
    await submitMessage(context, org, messageFor(conversation.id))
    await expect(submitMessage(context, org, messageFor(conversation.id))).rejects.toMatchObject({ code: 'rate_limited', detail: { limit: 60 } })
    expect(meta.sendCalls).toEqual([])
  })

  it('sends a text as the answer to one message, and only as that', async () => {
    const { conversation } = await conversationWithInbound()
    const other = await conversationWithInbound({ organizationId: 'org-other' })
    const read = async () => (await listConversationMessages(context, org, conversation.id, { limit: 10 })).messages
    const [asked] = await read()
    const quoting = (replyToId: string, text?: string) => {
      const base = messageFor(conversation.id, text ? { text } : {})
      const digest = messageDigest({ conversationId: conversation.id, text: base.text, replyToId })
      return { ...base, replyToId, digest, requestKey: messageRequestKey(org, base.messageId, 1, digest) }
    }
    const input = quoting(asked!.id)
    // The digest binds the quoted message.
    await expect(submitMessage(context, org, { ...input, replyToId: randomUUID() })).rejects.toMatchObject({ code: 'digest_mismatch' })
    await expect(submitMessage(context, org, messageSubmissionSchema.parse(quoting(randomUUID())))).rejects.toMatchObject({ status: 409, code: 'quote_gone' })
    const [foreign] = (await listConversationMessages(context, 'org-other', other.conversation.id, { limit: 10 })).messages
    await expect(submitMessage(context, org, quoting(foreign!.id))).rejects.toMatchObject({ code: 'quote_gone' })
    expect(messageSubmissionSchema.safeParse({ ...input, text: '', mediaId: randomUUID() }).success).toBe(false)
    expect(messageSubmissionSchema.safeParse({ ...input, approvedVia: 'automation', draftId: randomUUID() }).success).toBe(false)
    meta.quotes = false
    await expect(submitMessage(context, org, input)).rejects.toMatchObject({ code: 'quote_not_supported' })
    meta.quotes = true

    expect((await submitMessage(context, org, input)).message).toMatchObject({ state: 'queued', replyToId: asked!.id })
    expect((await submitMessage(context, org, input)).created).toBe(false)
    advance(minute)
    await runMessages(context)
    expect(meta.sendCalls.at(-1)).toMatchObject({ text: input.text, quoted: { externalId: 'm_1', fromChannel: false, text: 'Siete aperti domenica?', attachmentType: null } })
    // Meta's reads do not say what a message answers: what was sent from here is remembered.
    await requestConversationSync(context, org)
    await collectDueConversations(context)
    expect((await read()).map(value => value.replyTo)).toEqual([{ id: asked!.id, direction: 'in', text: 'Siete aperti domenica?', attachmentType: null }, undefined, undefined])

    // Gone between the approval and the send: the text does not go out without it.
    const calls = meta.sendCalls.length
    const late = quoting(asked!.id, 'Certo')
    await submitMessage(context, org, late)
    await db.update(directMessages).set({ deletedAt: now, text: '' }).where(eq(directMessages.id, asked!.id))
    advance(minute)
    await runMessages(context)
    expect(await outgoing(late.requestKey)).toMatchObject({ state: 'failed', errorCode: 'quote_gone' })
    expect(meta.sendCalls).toHaveLength(calls)
    expect((await read())[0]!.replyTo).toBeNull()
  })

  it('reacts to what the person wrote within their window, and keeps the reaction through later reads', async () => {
    const { conversation } = await conversationWithInbound()
    expect((await listChannels(context, org))[0]).toMatchObject({ messages: { reactions: ['❤️', '👍', '😂', '😮', '😢', '🙏'] } })
    const read = async () => (await listConversationMessages(context, org, conversation.id, { limit: 10 })).messages
    const [message] = await read()
    expect(message).not.toHaveProperty('reaction')
    const react = (reaction: '❤️' | '👍' | null, messageId = message!.id, organizationId = org) =>
      setMessageReaction(context, organizationId, conversation.id, messageId, { reaction, byUserId: 'user-1' })
    expect(await react('❤️')).toEqual({ message: { id: message!.id, reaction: '❤️' } })
    expect(meta.reactionCalls).toMatchObject([{ recipientExternalId: person, messageExternalId: 'm_1', reaction: '❤️', token: 'token-secret' }])
    await expect(react('👍', message!.id, 'other-org')).rejects.toMatchObject({ status: 404 })

    // Read again after more was written, by both: it stays, and the account's own message takes none.
    const input = messageFor(conversation.id)
    await submitMessage(context, org, input)
    advance(minute)
    await runMessages(context)
    await requestConversationSync(context, org)
    await collectDueConversations(context)
    expect((await read()).map(value => [value.direction, value.reaction])).toEqual([['out', undefined], ['in', '❤️']])
    await expect(react('👍', (await read())[0]!.id)).rejects.toMatchObject({ code: 'own_message' })

    meta.reactWith = async () => ({ kind: 'failed', retryable: true, code: 'platform_error', detail: 'lost' })
    await expect(react('👍')).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    expect((await read())[1]).toMatchObject({ reaction: '❤️' })
    meta.reactWith = async () => ({ kind: 'done' })
    await setPublishing(context, org, true, [])
    await expect(react('👍')).rejects.toMatchObject({ status: 409, code: 'paused' })
    await setPublishing(context, org, false, [])
    advance(day)
    await expect(react('👍')).rejects.toMatchObject({ status: 409, code: 'outside_window' })
    expect(meta.reactionCalls).toHaveLength(2)
    expect(await react(null)).toEqual({ message: { id: message!.id, reaction: null } })
    expect((await read())[1]).not.toHaveProperty('reaction')
    const logged = (await db.select().from(events)).filter(event => event.kind.includes('reacted'))
    expect(logged.map(event => event.kind).sort()).toEqual(['message.reacted', 'message.unreacted'])
    expect(JSON.stringify(logged)).not.toContain('domenica')
  })

  it('tells messages availability from the grant and from refused sends, apart from replies', async () => {
    const externalId = `page-${randomUUID()}`
    const { conversation } = await conversationWithInbound({ grantedScopes: ['pages_manage_posts', 'pages_manage_engagement'], externalId })
    expect((await listChannels(context, org))[0]).toMatchObject({ replies: { available: true }, messages: { available: false, reason: 'missing_permission',
      permission: 'pages_messaging' } })
    await expect(submitMessage(context, org, messageFor(conversation.id))).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'pages_messaging' } })
    await connect({ externalId })
    expect((await listChannels(context, org))[0]).toMatchObject({ messages: { available: true, maxLength: 50 } })
    meta.sendWith = async () => ({ kind: 'failed', retryable: false, code: 'missing_permission', detail: 'code 10', permission: 'pages_messaging' })
    const input = messageFor(conversation.id)
    await submitMessage(context, org, input)
    advance(minute)
    await runMessages(context)
    expect(await outgoing(input.requestKey)).toMatchObject({ state: 'failed', errorCode: 'missing_permission', permission: 'pages_messaging' })
    // A refused messaging permission does not take replies away.
    expect((await listChannels(context, org))[0]).toMatchObject({ replies: { available: true }, messages: { available: false, permission: 'pages_messaging' } })
  })

  it('deletes conversations after 180 days and with a disabled channel, which waits for unsettled messages', async () => {
    const { channel, conversation } = await conversationWithInbound()
    const queued = await submitMessage(context, org, messageFor(conversation.id))
    await expect(disableChannel(context, org, channel.id)).rejects.toMatchObject({ code: 'channel_busy' })
    await cancelMessage(context, org, queued.message.requestKey)
    await cancelMessage(context, org, messageFor(conversation.id).requestKey)
    // The fake keeps one thread for both Pages: the second reads Mario's two messages.
    const other = await conversationWithInbound()
    advance(181 * day)
    expect(await applyRetention(context)).toMatchObject({ conversations: 2, directMessages: 3, outgoingMessages: 1 })
    expect(await db.select().from(outgoingMessageCancellations)).toEqual([])
    expect(await db.select().from(conversations)).toEqual([])

    meta.inbound('Ciao di nuovo')
    await requestConversationSync(context, org)
    await collectDueConversations(context)
    expect(await db.select().from(conversations)).toHaveLength(2)
    await disableChannel(context, org, other.channel.id)
    expect((await db.select().from(conversations)).map(row => row.channelId)).toEqual([channel.id])
    expect((await db.select().from(channels).where(eq(channels.id, other.channel.id)))[0]!.status).toBe('disabled')
  })

  it('serves the contract over HTTP and keeps tenants apart', async () => {
    const { channel, conversation } = await conversationWithInbound()
    const token = 's'.repeat(48)
    const server = createServer(toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = async (path: string, init: RequestInit = {}) => {
      const result = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })
      return { status: result.status, body: await result.json() as Record<string, unknown> }
    }
    try {
      expect((await call(`/v1/tenants/${org}/channels`)).body).toMatchObject({ channels: [{ id: channel.id, messages: { available: true, maxLength: 50 } }] })
      expect(await call(`/v1/tenants/${org}/conversations?limit=1`)).toMatchObject({ status: 200, body: { conversations: [{ id: conversation.id,
        participant: { name: 'Mario Rossi', username: null }, lastMessage: { direction: 'in' } }], next: expect.any(String) } })
      const page = await call(`/v1/tenants/${org}/conversations?limit=1&after=${(await call(`/v1/tenants/${org}/conversations?limit=1`)).body.next as string}`)
      expect(page).toEqual({ status: 200, body: { conversations: [], next: null } })
      expect(await call(`/v1/tenants/other-org/conversations`)).toEqual({ status: 200, body: { conversations: [], next: null } })
      expect(await call(`/v1/tenants/${org}/conversations/${conversation.id}/messages`)).toMatchObject({ status: 200, body: { messages: [{ direction: 'in' }], next: null } })
      expect((await call(`/v1/tenants/other-org/conversations/${conversation.id}/messages`)).status).toBe(404)
      advance(minute)
      expect(await call(`/v1/tenants/${org}/conversations/sync`, { method: 'POST', body: JSON.stringify({ channelId: channel.id }) }))
        .toEqual({ status: 200, body: { channelIds: [channel.id] } })
      expect(await call('/v1/meta/notifications', { method: 'POST', body: JSON.stringify({ objects: [{ object: 'page', id: channel.externalId }] }) }))
        .toMatchObject({ status: 200 })
      expect((await call('/v1/meta/notifications', { method: 'POST', body: JSON.stringify({ objects: [{ object: 'page', id: 'x', text: 'hi' }] }) })).status).toBe(400)

      const input = messageFor(conversation.id)
      expect(await call(`/v1/tenants/${org}/messages`, { method: 'POST', body: JSON.stringify(input) }))
        .toMatchObject({ status: 201, body: { message: { requestKey: input.requestKey, state: 'queued' } } })
      expect((await call(`/v1/tenants/${org}/messages`, { method: 'POST', body: JSON.stringify(input) })).status).toBe(200)
      expect(await call(`/v1/tenants/${org}/messages?conversationId=${conversation.id}&state=queued`))
        .toMatchObject({ status: 200, body: { messages: [{ requestKey: input.requestKey }] } })
      expect(await call(`/v1/tenants/other-org/messages`)).toEqual({ status: 200, body: { messages: [] } })
      // By request key, comma-separated or repeated; a key cancelled before it arrived comes back as cancelled.
      const early = messageFor(conversation.id)
      await cancelMessage(context, org, early.requestKey)
      const byKey = await call(`/v1/tenants/${org}/messages?requestKeys=${input.requestKey}&requestKeys=${early.requestKey}`)
      expect((byKey.body.messages as Array<Record<string, unknown>>).map(row => [row.requestKey, row.state, row.url]).sort())
        .toEqual([[input.requestKey, 'queued', null], [early.requestKey, 'cancelled', null]].sort())
      expect(await call(`/v1/tenants/${org}/messages?requestKeys=${early.requestKey},${input.requestKey}`)).toMatchObject({ body: { messages: [{}, {}] } })
      expect((await call(`/v1/tenants/${org}/messages?requestKeys=nope`)).status).toBe(400)
      expect(await call(`/v1/tenants/${org}/conversations/${conversation.id}`)).toEqual({ status: 200, body: { conversation } })
      expect((await call(`/v1/tenants/other-org/conversations/${conversation.id}`)).status).toBe(404)
      expect((await call(`/v1/tenants/other-org/messages/${input.requestKey}/cancel`, { method: 'POST' })).status).toBe(404)
      expect(await call(`/v1/tenants/${org}/messages/${input.requestKey}/resolve`, { method: 'POST', body: JSON.stringify({ outcome: 'sent' }) }))
        .toMatchObject({ status: 409, body: { error: 'not_uncertain' } })
      expect(await call(`/v1/tenants/${org}/messages/${input.requestKey}/cancel`, { method: 'POST' })).toMatchObject({ status: 200, body: { message: { state: 'cancelled' } } })
      expect((await call(`/v1/tenants/${org}/messages`, { method: 'POST', body: JSON.stringify({ ...input, extra: true }) })).status).toBe(400)
      expect(await db.select().from(events).where(eq(events.kind, 'message.cancelled'))).toHaveLength(1)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
