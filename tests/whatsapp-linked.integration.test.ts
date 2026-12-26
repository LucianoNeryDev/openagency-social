import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionModel } from '../src/answering/decision.js'
import type { DraftModel } from '../src/answering/drafting.js'
import { checkAutomation, recheckAutomation } from '../src/answering/drafts.js'
import { runAnswering } from '../src/answering/pipeline.js'
import { putAnswering } from '../src/answering/settings.js'
import { disableChannel, listChannels } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { enableControlEvents } from '../src/control-events.js'
import { listConversationMessages, listConversations } from '../src/conversations.js'
import type { Database } from '../src/db/client.js'
import { channels, controlEvents, directMessages, inboundDrafts, outgoingMessages, whatsappLinkKeys } from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { storeMedia } from '../src/media.js'
import { messageDigest, messageRequestKey, runMessages, submitMessage, type MessageSubmission } from '../src/messages.js'
import { WhatsAppAdapter } from '../src/platforms/whatsapp/adapter.js'
import { linkedMessageId, type LinkAuthStore, type LinkedEvents, type LinkedMedia, type LinkedMessage, type LinkedTransport } from '../src/platforms/whatsapp/linked.js'
import { readAttachment } from '../src/whatsapp.js'
import { WhatsAppLinks } from '../src/whatsapp-links.js'
import { setMessageReaction } from '../src/reactions.js'
import { applyRetention } from '../src/retention.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const own = '393200000001'
const phone = '393401234567'
/** A PNG as far as its header says: one pixel. */
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('0000000100000001', 'hex'), Buffer.alloc(80)])

interface FakeSocket {
  store: LinkAuthStore
  events: LinkedEvents
  sent: Array<{ recipient: string, text: string, id: string }>
  reads: string[]
  photos: Array<{ recipient: string, id: string, mimeType: string, bytes: Buffer, width: number | null, height: number | null }>
  uploadFails: boolean
  /** What WhatsApp answers for a file: its bytes, null when it is gone, or an error. */
  file: Buffer | null | Error
  downloads: LinkedMedia[]
  reactions: Array<{ recipient: string, id: string, emoji: string | null }>
  loggedOut: boolean
  closed: boolean
  sendFails: boolean
}

function fakeTransport() {
  const sockets: FakeSocket[] = []
  const transport: LinkedTransport = async (store, events) => {
    const socket: FakeSocket = { store, events, sent: [], reads: [], photos: [], uploadFails: false, file: null, downloads: [], reactions: [], loggedOut: false, closed: false, sendFails: false }
    sockets.push(socket)
    return {
      async send(recipient, text, id) {
        if (socket.sendFails) throw new Error('connection closed')
        socket.sent.push({ recipient, text, id })
      },
      async upload(photo) {
        if (socket.uploadFails) throw new Error('media host unreachable')
        return { async deliver(recipient, id) {
          if (socket.sendFails) throw new Error('connection closed')
          socket.photos.push({ recipient, id, ...photo })
        } }
      },
      async download(media) {
        socket.downloads.push(media)
        if (socket.file instanceof Error) throw socket.file
        return socket.file && new Blob([new Uint8Array(socket.file)]).stream()
      },
      async markRead(_recipient, id) { socket.reads.push(id) },
      async react(recipient, id, emoji) {
        if (socket.sendFails) throw new Error('connection closed')
        socket.reactions.push({ recipient, id, emoji })
      },
      async logout() { socket.loggedOut = true },
      async close() { socket.closed = true },
    }
  }
  return { sockets, transport, last: () => sockets.at(-1)! }
}

describe.skipIf(!required)('WhatsApp linked by QR code, on PostgreSQL 17', { timeout: 60_000 }, () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let links: WhatsAppLinks
  let fake: ReturnType<typeof fakeTransport>
  let now: Date
  let org: string
  let count = 0

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate learned_answers, inbound_drafts, control_events, answering_settings, outgoing_message_cancellations, outgoing_messages, direct_messages, conversations, conversation_checks, webhook_deliveries, webhooks, events, whatsapp_link_keys, channels, publishing_controls cascade')
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    fake = fakeTransport()
    context = { db, providerSecrets: new Map(), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, now: () => now,
      adapters: new Map([['whatsapp', new WhatsAppAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/cb',
        sendLinked: input => links.send(input), reactLinked: input => links.react(input), downloadLinked: input => links.download(input) })]]) }
    links = new WhatsAppLinks(context, fake.transport)
    context.whatsappLinks = links
    enableControlEvents(true)
  })
  afterEach(async () => { await links.stop() })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  /** The QR code is shown, scanned, WhatsApp asks for a restart, and the second connection opens. */
  async function link(organizationId = org) {
    const pairing = await links.startPairing(organizationId)
    const first = fake.last()
    first.events.qr('2@qr-code')
    await first.store.set([['creds', 'secret-identity']])
    first.events.closed('restart')
    await vi.waitFor(() => expect(fake.last()).not.toBe(first))
    const second = fake.last()
    expect(await second.store.get('creds')).toBe('secret-identity')
    second.events.open({ phone: own, name: 'Bottega' })
    await vi.waitFor(() => expect(links.pairing(organizationId, pairing.id).state).not.toBe('qr'))
    await links.idle()
    return { pairing: links.pairing(organizationId, pairing.id), socket: second }
  }

  function message(text: string, options: Partial<LinkedMessage> = {}): LinkedMessage {
    return { externalId: `IN${++count}`, fromMe: false, sentAt: now, text, attachments: [],
      customer: { userId: '99887766554433@lid', phone, name: 'Mario Rossi', username: null }, ...options }
  }
  async function deliver(socket: FakeSocket, ...found: LinkedMessage[]) {
    socket.events.messages(found)
    await links.idle()
  }
  function submission(conversationId: string, text = 'Sì, fino alle 19.'): MessageSubmission {
    const messageId = randomUUID()
    const digest = messageDigest({ conversationId, text })
    return { requestKey: messageRequestKey(org, messageId, 1, digest), messageId, revision: 1, digest, conversationId, text,
      approvedByUserId: 'user-1', approvedAt: now.toISOString(), sendAt: now.toISOString() }
  }

  it('shows a QR code, and on scan makes a channel with its session sealed', async () => {
    const started = await links.startPairing(org)
    expect(started).toMatchObject({ state: 'starting', qr: null, channelId: null })
    fake.last().events.qr('2@first')
    expect(links.pairing(org, started.id)).toMatchObject({ state: 'qr', qr: '2@first' })
    expect(() => links.pairing('someone-else', started.id)).toThrow('WhatsApp link')
    await links.cancelPairing(org, started.id)

    const { pairing } = await link()
    expect(pairing).toMatchObject({ state: 'connected', qr: null, channelId: expect.any(String) })
    expect(await listChannels(context, org)).toMatchObject([{ id: pairing.channelId, platform: 'whatsapp', kind: 'whatsapp_linked', externalId: own,
      name: `Bottega (+${own})`, status: 'active', messages: { available: true, maxLength: 4_096 }, replies: { available: false } }])
    const keys = await db.select().from(whatsappLinkKeys)
    expect(keys.map(key => key.name)).toContain('creds')
    expect(keys.some(key => key.ciphertext.includes(Buffer.from('secret-identity')))).toBe(false)
  })

  it('stores what people write, not their history, and sends the approved answer once', async () => {
    const { socket } = await link()
    await deliver(socket, message('Di ieri', { sentAt: new Date(now.getTime() - 3_600_000) }), message('Siete aperti domenica?'))
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect(conversation).toMatchObject({ platform: 'whatsapp', participant: { name: 'Mario Rossi', phone: `+${phone}` }, lastMessage: { text: 'Siete aperti domenica?' } })
    expect(await db.select().from(directMessages)).toHaveLength(1)
    expect((await db.select().from(controlEvents)).map(event => event.type)).toContain('messages.changed')

    const { message: queued } = await submitMessage(context, org, submission(conversation!.id))
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(socket.sent).toEqual([{ recipient: phone, text: 'Sì, fino alle 19.', id: linkedMessageId(queued.id!) }])
    expect(socket.reads).toHaveLength(1)
    socket.events.statuses([{ externalId: linkedMessageId(queued.id!), status: 'read', at: now }])
    await links.idle()
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'sent', deliveryStatus: 'read' })
    const { messages } = await listConversationMessages(context, org, conversation!.id, { limit: 10 })
    expect(messages.map(item => item.direction).sort()).toEqual(['in', 'out'])
  })

  it('sends a photo as its bytes, tries a failed upload again, and never a lost send', async () => {
    const { socket } = await link()
    await deliver(socket, message('Mi mandi il menù?'))
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    // No public address is needed: WhatsApp gets the file itself.
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ photo: { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 } })
    expect((await listChannels(context, org))[0]!.messages).not.toHaveProperty('photoBytes')
    const file = await storeMedia(context, org, 'menu.png', 'image/png', png)
    const photo = () => {
      const base = submission(conversation!.id)
      const digest = messageDigest({ conversationId: conversation!.id, text: '', mediaId: file.id })
      return { ...base, digest, requestKey: messageRequestKey(org, base.messageId, 1, digest), text: '', mediaId: file.id }
    }

    socket.uploadFails = true
    const { message: queued } = await submitMessage(context, org, photo())
    await runMessages(context)
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'queued', errorCode: 'photo_upload_failed' })
    socket.uploadFails = false
    advance(10 * 60_000)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(socket.photos).toEqual([{ recipient: phone, id: linkedMessageId(queued.id!), mimeType: 'image/png', bytes: png, width: 1, height: 1 }])
    expect(socket.sent).toEqual([])
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages[0]).toMatchObject({ direction: 'out', attachments: [{ type: 'image' }] })

    socket.sendFails = true
    const { message: lost } = await submitMessage(context, org, photo())
    await runMessages(context)
    expect((await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, lost.id!)))[0]).toMatchObject({ state: 'uncertain', errorCode: 'response_lost' })
  })

  it('reads a received file from WhatsApp on request, and keeps its key sealed', async () => {
    const { socket, pairing } = await link()
    const media: LinkedMedia = { type: 'document', directPath: '/v/t62/listino', mediaKey: Buffer.alloc(32, 7).toString('base64'), mimeType: 'application/pdf' }
    await deliver(socket, message('', { attachments: [{ type: 'file', name: 'listino.pdf', mediaId: 'linked', mimeType: 'application/pdf' }], media }))
    const [stored] = await db.select().from(directMessages)
    expect(stored!.linkedMedia).toBeTruthy()
    for (const secret of [media.directPath, media.mediaKey]) expect(JSON.stringify(stored)).not.toContain(secret)
    // What the dashboard reads names the file and nothing that opens it.
    const { messages } = await listConversationMessages(context, org, stored!.conversationId, { limit: 10 })
    expect(messages[0]!.attachments).toEqual([{ type: 'file', name: 'listino.pdf', mediaId: 'linked', mimeType: 'application/pdf' }])
    expect(JSON.stringify(messages)).not.toContain(stored!.linkedMedia!)

    const read = (organizationId = org) => readAttachment(context, organizationId, stored!.conversationId, stored!.id, 0)
    socket.file = Buffer.from('%PDF-1.7')
    const file = await read()
    expect(file).toMatchObject({ mimeType: 'application/pdf', name: 'listino.pdf', sizeBytes: null })
    expect(await new Response(file.body).text()).toBe('%PDF-1.7')
    expect(socket.downloads).toEqual([media])
    await expect(read('someone-else')).rejects.toMatchObject({ status: 404 })

    socket.file = null
    await expect(read()).rejects.toMatchObject({ status: 410, code: 'media_gone' })
    socket.file = new Error('socket hang up')
    await expect(read()).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    // Copied onto another message, the reference does not open.
    await db.update(directMessages).set({ externalId: 'OTHER' }).where(eq(directMessages.id, stored!.id))
    await expect(read()).rejects.toMatchObject({ status: 410 })
    await db.update(directMessages).set({ externalId: stored!.externalId }).where(eq(directMessages.id, stored!.id))

    // Unlinked and linked again: the old session's secret is gone, and with it what it opened.
    await links.unlink(pairing.channelId!)
    const again = await link()
    again.socket.file = Buffer.from('%PDF-1.7')
    await expect(read()).rejects.toMatchObject({ status: 410 })
  })

  it('never sends twice a message whose fate is unknown', async () => {
    const { socket } = await link()
    await deliver(socket, message('Ciao'))
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    socket.sendFails = true
    await submitMessage(context, org, submission(conversation!.id))
    await runMessages(context)
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'uncertain', errorCode: 'response_lost' })
  })

  it('reacts to what the person wrote, and takes the reaction away', async () => {
    const { socket } = await link()
    const received = message('Grazie mille!')
    await deliver(socket, received)
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    const [stored] = await db.select().from(directMessages)
    const react = (reaction: '👍' | null) => setMessageReaction(context, org, conversation!.id, stored!.id, { reaction, byUserId: 'user-1' })
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ reactions: expect.arrayContaining(['👍']) })

    expect(await react('👍')).toEqual({ message: { id: stored!.id, reaction: '👍' } })
    expect(await react(null)).toEqual({ message: { id: stored!.id, reaction: null } })
    expect(socket.reactions).toEqual([{ recipient: phone, id: received.externalId, emoji: '👍' }, { recipient: phone, id: received.externalId, emoji: null }])

    socket.sendFails = true
    await expect(react('👍')).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    socket.events.closed('lost')
    await links.idle()
    await expect(react('👍')).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    expect((await db.select().from(directMessages))[0]!.reaction).toBeNull()
  })

  it('holds back the automatic answer once the person replied from their phone', async () => {
    const { socket } = await link()
    const decisionModel: DecisionModel = { async decide() { return { model: 'd1.1-test', answer: { choice: 'full', probabilities: { full: 0.98, draft: 0.01, none: 0.01 },
      confidence: 0.98 }, risk: { choice: 'low', probabilities: { low: 0.97, medium: 0.02, high: 0.01 }, confidence: 0.97 }, cost: 0 } } }
    const draftModel: DraftModel = { async draft() {
      return { model: 'claude-haiku-5-5', output: { needsReply: true, reply: 'Sì, fino alle 19.', language: 'it', summary: 'Orari.', flags: [] } }
    } }
    context.decisionModel = decisionModel
    context.draftModel = draftModel
    await putAnswering(context, org, { version: 1, settings: { enabled: true, drafts: true, kinds: { messages: true, comments: false }, decisionModel: 'd1.1',
      decisionPrompt: 'Answer opening hours.', decisionThreshold: 0.9, noneThreshold: 0.8, riskThreshold: 30, replyModel: 'haiku', voice: '', replyContext: '',
      delaySeconds: 60, cases: [], learning: true, learningSimilarity: 0.85, allowedLinkDomains: [], allowedPhoneNumbers: [] }, context: [] })
    advance(1_000)
    await deliver(socket, message('Siete aperti domenica?'))
    expect(await runAnswering(context)).toEqual({ drafted: 1, failed: 0 })
    const [draft] = await db.select().from(inboundDrafts)
    expect(draft).toMatchObject({ outcome: 'auto' })
    const send = { kind: 'message' as const, conversationId: draft!.conversationId!, draftId: draft!.id, revision: 1, digest: draft!.draftDigest!,
      sendAt: new Date(now.getTime() + 61_000) }
    await db.transaction(transaction => checkAutomation(transaction, org, send))

    advance(5_000)
    await deliver(socket, message('Rispondo io!', { fromMe: true }))
    await expect(db.transaction(transaction => checkAutomation(transaction, org, send))).rejects.toMatchObject({ code: 'guard_superseded' })
    expect(await db.transaction(transaction => recheckAutomation(transaction, org, draft!.id, 'message', now))).toBe('guard_superseded')
  })

  it('connects again after a restart of the engine, with the stored session', async () => {
    const { pairing } = await link()
    await links.stop()
    links = new WhatsAppLinks(context, fake.transport)
    context.whatsappLinks = links
    await links.start()
    expect(await fake.last().store.get('creds')).toBe('secret-identity')
    fake.last().events.open({ phone: own, name: 'Bottega' })
    await links.idle()
    expect(await links.send({ channel: { id: pairing.channelId!, kind: 'whatsapp_linked', externalId: own }, token: '', recipientExternalId: phone, text: 'Ciao',
      outgoingId: randomUUID() })).toMatchObject({ kind: 'sent' })
  })

  it('asks for a new QR code once the phone removes the device', async () => {
    const { pairing, socket } = await link()
    socket.events.closed('logged_out')
    await links.idle()
    await vi.waitFor(async () => expect((await db.select().from(channels))[0]!.status).toBe('needs_reauth'))
    expect(await db.select().from(whatsappLinkKeys)).toEqual([])
    expect(await links.send({ channel: { id: pairing.channelId!, kind: 'whatsapp_linked', externalId: own }, token: '', recipientExternalId: phone, text: 'Ciao' }))
      .toMatchObject({ kind: 'failed', retryable: true, code: 'unreachable' })
    // Scanning again brings the same channel back.
    const again = await link()
    expect(again.pairing.channelId).toBe(pairing.channelId)
    expect((await db.select().from(channels))[0]!.status).toBe('active')
  })

  it('refuses a number another organization has linked', async () => {
    await link()
    const { pairing, socket } = await link('another-org')
    expect(pairing).toMatchObject({ state: 'failed', error: 'number_linked_elsewhere' })
    expect(socket.loggedOut).toBe(true)
    expect(await db.select().from(channels)).toHaveLength(1)
  })

  it('removes the device and its session when the channel is disconnected', async () => {
    const { pairing, socket } = await link()
    expect(await disableChannel(context, org, pairing.channelId!)).toEqual({ disabled: true })
    expect(socket.loggedOut).toBe(true)
    expect(await db.select().from(whatsappLinkKeys)).toEqual([])
    expect((await db.select().from(channels).where(eq(channels.id, pairing.channelId!)))[0]!.status).toBe('disabled')
  })

  it('deletes the sealed session with the disable, even when the engine stops before the device is logged out', async () => {
    const { pairing } = await link()
    // The process ends between the disable's commit and the unlink after it: nothing runs the unlink.
    context.whatsappLinks = undefined
    expect(await disableChannel(context, org, pairing.channelId!)).toEqual({ disabled: true })
    expect(await db.select().from(whatsappLinkKeys)).toEqual([])
  })

  it('retention deletes a session a disabled channel still holds', async () => {
    const { pairing } = await link()
    // A channel disabled by an engine that stopped before its unlink, before the disable deleted the session itself.
    await db.update(channels).set({ status: 'disabled' }).where(eq(channels.id, pairing.channelId!))
    await links.stop()
    const left = (await db.select().from(whatsappLinkKeys)).length
    expect(left).toBeGreaterThan(0)
    expect(await applyRetention(context)).toMatchObject({ whatsappLinkKeys: left })
    expect(await db.select().from(whatsappLinkKeys)).toEqual([])
  })

  it('serves the pairing over HTTP', async () => {
    const token = 's'.repeat(48)
    const server = createServer(toNodeListener(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tenants/${org}/whatsapp/links`
    const headers = { authorization: `Bearer ${token}` }
    try {
      expect((await fetch(url, { method: 'POST' })).status).toBe(401)
      const created = await fetch(url, { method: 'POST', headers })
      expect(created.status).toBe(201)
      const { link: started } = await created.json() as { link: { id: string } }
      fake.last().events.qr('2@http')
      expect(await (await fetch(`${url}/${started.id}`, { headers })).json()).toMatchObject({ link: { state: 'qr', qr: '2@http' } })
      expect(await (await fetch(`${url}/${started.id}`, { method: 'DELETE', headers })).json()).toEqual({ cancelled: true })
      expect((await fetch(`${url}/${randomUUID()}`, { headers })).status).toBe(404)
    } finally {
      server.close()
    }
  })
})
