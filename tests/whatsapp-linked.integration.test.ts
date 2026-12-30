import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { desc, eq, sql } from 'drizzle-orm'
import { toNodeHandler } from 'h3/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionModel } from '../src/answering/decision.js'
import type { DraftModel } from '../src/answering/drafting.js'
import { checkAutomation, recheckAutomation } from '../src/answering/drafts.js'
import { runAnswering } from '../src/answering/pipeline.js'
import { putAnswering } from '../src/answering/settings.js'
import { disableChannel, listChannels } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { enableControlEvents } from '../src/control-events.js'
import { getConversation, listConversationMessages, listConversations } from '../src/conversations.js'
import type { Database } from '../src/db/client.js'
import { channels, controlEvents, conversations, directMessages, events, inboundDrafts, learnedAnswers, outgoingMessages, whatsappLinkKeys, media as mediaTable } from '../src/db/schema.js'
import { deleteSentMessage, editSentMessage } from '../src/message-changes.js'
import { setPersonBlocked } from '../src/person-block.js'
import { createEngineApp } from '../src/http/app.js'
import { storeMedia } from '../src/media.js'
import type { QuotedMessage } from '../src/platforms/types.js'
import { claimNextMessage, executeMessage, messageDigest, messageRequestKey, reconcileDueMessages, runMessages, submitMessage, sweepMessages, type MessageSubmission } from '../src/messages.js'
import { WhatsAppAdapter } from '../src/platforms/whatsapp/adapter.js'
import { linkedMessageId, NumberRefusedError, WriteRefusedError, type LinkAuthStore, type LinkedChange, type LinkedEvents, type LinkedMedia, type LinkedMessage, type LinkedTransport } from '../src/platforms/whatsapp/linked.js'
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
  sent: Array<{ recipient: string, text: string, id: string, quoted?: QuotedMessage }>
  reads: string[]
  photos: Array<{ recipient: string, id: string, mimeType: string, bytes: Buffer, width: number | null, height: number | null }>
  uploadFails: boolean
  /** How many uploads began, and what they wait for. */
  uploads: number
  uploading: Promise<void> | null
  /** What WhatsApp answers for a file: its bytes, null when it is gone, or an error. */
  file: Buffer | null | Error
  downloads: LinkedMedia[]
  reactions: Array<{ recipient: string, id: string, emoji: string | null }>
  revoked: Array<{ recipient: string, id: string }>
  blocked: Array<{ recipient: string, blocked: boolean }>
  edited: Array<{ recipient: string, id: string, text: string }>
  /** An edit WhatsApp has taken is answered once this settles. */
  answered: Promise<void> | null
  /** What is written to a person is first prepared (their devices, their keys) until this settles. */
  preparing: Promise<void> | null
  /** A message WhatsApp has taken is answered once this settles. */
  sending: Promise<void> | null
  /** WhatsApp's server answers that it does not take what is written. */
  refuses: boolean | 'for now'
  /** The person's addresses, as WhatsApp knows them. */
  addresses: string[]
  loggedOut: boolean
  closed: boolean
  sendFails: boolean
  codesFor: string[]
  /** What WhatsApp answers when a code is asked for. */
  code: string | Error
}

function fakeTransport() {
  const sockets: FakeSocket[] = []
  const transport: LinkedTransport = async (store, events) => {
    const socket: FakeSocket = { store, events, sent: [], reads: [], photos: [], uploadFails: false, uploads: 0, uploading: null, file: null, downloads: [], reactions: [], revoked: [], blocked: [], edited: [], answered: null, preparing: null, sending: null, refuses: false, addresses: [], loggedOut: false, closed: false, sendFails: false, codesFor: [], code: 'ABCD2345' }
    sockets.push(socket)
    return {
      async send(recipient, text, id, beforeWrite, quoted) {
        await socket.preparing
        beforeWrite()
        if (socket.sendFails) throw new Error('connection closed')
        if (socket.refuses) throw new WriteRefusedError('WhatsApp answered 463')
        socket.sent.push({ recipient, text, id, ...(quoted ? { quoted } : {}) })
        await socket.sending
      },
      async upload(photo) {
        if (socket.uploadFails) throw new Error('media host unreachable')
        socket.uploads++
        await socket.uploading
        return { async deliver(recipient, id, beforeWrite) {
          await socket.preparing
          beforeWrite()
          if (socket.sendFails) throw new Error('connection closed')
          socket.photos.push({ recipient, id, ...photo })
        } }
      },
      async download(media) {
        socket.downloads.push(media)
        if (socket.file instanceof Error) throw socket.file
        return socket.file && new Blob([new Uint8Array(socket.file)]).stream()
      },
      async markRead(_recipient, ids) { socket.reads.push(...ids) },
      async react(recipient, id, emoji, beforeWrite) {
        await socket.preparing
        beforeWrite()
        if (socket.sendFails) throw new Error('connection closed')
        socket.reactions.push({ recipient, id, emoji })
      },
      async revoke(recipient, id, beforeWrite) {
        beforeWrite()
        if (socket.sendFails) throw new Error('connection closed')
        socket.revoked.push({ recipient, id })
      },
      async edit(recipient, id, text, beforeWrite) {
        await socket.preparing
        beforeWrite()
        if (socket.sendFails) throw new Error('connection closed')
        if (socket.refuses) throw new WriteRefusedError('WhatsApp answered 479')
        socket.edited.push({ recipient, id, text })
        await socket.answered
      },
      async addresses(recipient) { return socket.addresses.includes(recipient) ? socket.addresses.filter(value => value !== recipient) : [] },
      async block(recipient, blocked, beforeWrite) {
        await socket.preparing
        beforeWrite()
        if (socket.sendFails) throw new Error('connection closed')
        if (socket.refuses) throw new WriteRefusedError('WhatsApp refused it (403)', socket.refuses === 'for now')
        socket.blocked.push({ recipient, blocked })
        await socket.answered
      },
      async requestCode(number) {
        socket.codesFor.push(number)
        if (socket.code instanceof Error) throw socket.code
        return socket.code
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
        sendLinked: input => links.send(input), reactLinked: input => links.react(input), deleteLinked: input => links.revoke(input), editLinked: input => links.edit(input), blockLinked: input => links.block(input), addressesLinked: input => links.addresses(input), downloadLinked: input => links.download(input) })]]) }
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

  /** What was written and never answered, as the record keeps it. */
  const doubts = async () => (await db.select({ kind: events.kind }).from(events)).map(event => event.kind).filter(kind => kind.endsWith('_unconfirmed')).sort()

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

  it('gives a code to type for a phone number, asked for once, and links the same way', async () => {
    const started = await links.startPairing(org, { phoneNumber: `+${own}` })
    expect(started).toMatchObject({ state: 'starting', qr: null, code: null })
    const first = fake.last()
    expect(first.codesFor).toEqual([])
    first.events.qr('2@first')
    first.events.qr('2@second')
    await links.idle()
    expect(first.codesFor).toEqual([own])
    expect(links.pairing(org, started.id)).toMatchObject({ state: 'code', qr: null, code: 'ABCD2345' })
    await first.store.set([['creds', 'secret-identity']])
    first.events.closed('restart')
    await vi.waitFor(() => expect(fake.last()).not.toBe(first))
    fake.last().events.open({ phone: own, name: 'Bottega' })
    await vi.waitFor(() => expect(links.pairing(org, started.id).state).toBe('connected'))
    expect(links.pairing(org, started.id)).toMatchObject({ code: null, channelId: expect.any(String), error: null })
    expect(await listChannels(context, org)).toMatchObject([{ kind: 'whatsapp_linked', externalId: own }])
  })

  it('says whether WhatsApp refused the number or did not answer, and when the code ran out', async () => {
    const outcome = async (code: string | Error, after?: (socket: FakeSocket) => void) => {
      const { id } = await links.startPairing(org, { phoneNumber: own })
      const socket = fake.last()
      socket.code = code
      socket.events.qr('2@first')
      await links.idle()
      after?.(socket)
      await vi.waitFor(() => expect(['failed', 'expired']).toContain(links.pairing(org, id).state))
      // One WhatsApp closed is not closed again.
      expect(socket.closed).toBe(!after)
      return links.pairing(org, id)
    }
    expect(await outcome(new NumberRefusedError('WhatsApp answered 400'))).toMatchObject({ state: 'failed', error: 'number_refused', code: null })
    expect(await outcome(new Error('Connection Closed'))).toMatchObject({ state: 'failed', error: 'connection_failed' })
    expect(await outcome('ABCD2345', socket => socket.events.closed('lost'))).toMatchObject({ state: 'expired', error: null, code: null })
  })

  it('asks for 10 codes an hour for one tenant, and QR codes are not counted', async () => {
    for (let request = 0; request < 10; request++) await links.startPairing(org, { phoneNumber: own })
    await expect(links.startPairing(org, { phoneNumber: own })).rejects.toMatchObject({ status: 429, code: 'rate_limited' })
    expect(await links.startPairing(org)).toMatchObject({ state: 'starting' })
    expect(await links.startPairing('someone-else', { phoneNumber: own })).toMatchObject({ state: 'starting' })
    advance(60 * 60_000)
    expect(await links.startPairing(org, { phoneNumber: own })).toMatchObject({ state: 'starting' })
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

  it('stores a photo sent in high definition once, and its copy when the first never came', async () => {
    const { socket } = await link()
    const photo = (options: Partial<LinkedMessage>) => message('', { attachments: [{ type: 'image' }], ...options })
    const ids = async () => (await db.select({ id: directMessages.externalId }).from(directMessages)).map(row => row.id).sort()
    await deliver(socket, photo({ externalId: 'A1' }))
    await deliver(socket, photo({ externalId: 'A2', copyOf: 'A1' }))
    // Both at once, and one whose first copy could not be read.
    await deliver(socket, photo({ externalId: 'B1' }), photo({ externalId: 'B2', copyOf: 'B1' }), photo({ externalId: 'C2', copyOf: 'C1' }))
    // One sent from the phone.
    await deliver(socket, photo({ externalId: 'D1', fromMe: true }), photo({ externalId: 'D2', copyOf: 'D1', fromMe: true }))
    expect(await ids()).toEqual(['A1', 'B1', 'C2', 'D1'])
  })

  it('stores a message that only says it is a copy: its sender wrote that', async () => {
    const { socket } = await link()
    const photo = (options: Partial<LinkedMessage>, text = '') => message(text, { attachments: [{ type: 'image' }], ...options })
    const other = { userId: null, phone: '393339998877', name: 'Ada', username: null }
    const [channel] = await db.select().from(channels)
    await deliver(socket, photo({ externalId: 'A1' }), message('Ciao', { externalId: 'T1' }), photo({ externalId: 'O1', fromMe: true }))
    const claims = (run: string) => [
      photo({ externalId: `self${run}`, copyOf: `self${run}` }),
      message('Vorrei ordinare', { externalId: `text${run}`, copyOf: 'A1' }),
      photo({ externalId: `caption${run}`, copyOf: 'A1' }, 'Due di queste'),
      photo({ externalId: `kind${run}`, copyOf: 'T1' }),
      photo({ externalId: `video${run}`, copyOf: 'A1', attachments: [{ type: 'video' }] }),
      photo({ externalId: `side${run}`, copyOf: 'O1' }),
      photo({ externalId: `chat${run}`, copyOf: 'A1', customer: other }),
    ]
    // Against what is stored, and against what arrives with them.
    await deliver(socket, ...claims('1'))
    await deliver(socket, photo({ externalId: 'old', sentAt: new Date(channel!.createdAt.getTime() - 3_600_000) }), photo({ externalId: 'late', copyOf: 'old' }),
      photo({ externalId: 'B1' }), ...claims('2').map(claim => claim.copyOf === 'A1' ? { ...claim, copyOf: 'B1' } : claim),
      // Two that name each other: one of them stays.
      photo({ externalId: 'X1', copyOf: 'X2' }), photo({ externalId: 'X2', copyOf: 'X1' }))
    const ids = (await db.select({ id: directMessages.externalId }).from(directMessages)).map(row => row.id).sort()
    expect(ids).toEqual(['A1', 'B1', 'O1', 'T1', 'X1', 'late', ...[...claims('1'), ...claims('2')].map(claim => claim.externalId)].sort())
  })

  it('marks as read every message an answer is about, and none again that an earlier one answered', async () => {
    const { socket } = await link()
    /** The person writes `texts`, a minute apart. */
    const writes = async (...texts: string[]) => {
      const written = texts.map((text) => { advance(60_000); return message(text) })
      await deliver(socket, ...written)
      return written.map(value => value.externalId).reverse()
    }
    const answers = async () => {
      advance(60_000)
      const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
      socket.reads.length = 0
      await submitMessage(context, org, submission(conversation!.id))
      expect(await runMessages(context)).toMatchObject({ sent: 1 })
      return [...socket.reads]
    }
    const first = await writes('Buongiorno', 'Siete aperti domenica?', 'E lunedì?')
    expect(first).toHaveLength(3)
    expect(await answers()).toEqual(first)
    const second = await writes('Grazie', 'Prenoto per due')
    expect(await answers()).toEqual(second)
    // Nothing new was written: the newest again, which changes nothing.
    expect(await answers()).toEqual(second.slice(0, 1))
  })

  it('sends a photo as its bytes, tries a failed upload again, and never a lost send', async () => {
    const { socket } = await link()
    await deliver(socket, message('Mi mandi il menù?'))
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    // No public address is needed: WhatsApp gets the file itself.
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ photo: { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 } })
    expect((await listChannels(context, org))[0]!.messages).not.toHaveProperty('fileBytes')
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
    expect(socket.photos).toEqual([{ recipient: phone, id: linkedMessageId(queued.id!), name: 'menu.png', mimeType: 'image/png', bytes: png, width: 1, height: 1 }])
    expect(socket.sent).toEqual([])
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages[0]).toMatchObject({ direction: 'out', attachments: [{ type: 'image' }] })

    // A video goes the same way.
    await db.update(mediaTable).set({ mimeType: 'video/mp4' }).where(eq(mediaTable.id, file.id))
    await submitMessage(context, org, photo())
    advance(60_000)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(socket.photos[1]).toMatchObject({ recipient: phone, mimeType: 'video/mp4', bytes: png })
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages[0]).toMatchObject({ direction: 'out', attachments: [{ type: 'video' }] })

    // So does a PDF, with the name the person sees.
    await db.update(mediaTable).set({ mimeType: 'application/pdf', name: 'menu.pdf' }).where(eq(mediaTable.id, file.id))
    await submitMessage(context, org, photo())
    advance(60_000)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(socket.photos[2]).toMatchObject({ recipient: phone, mimeType: 'application/pdf', name: 'menu.pdf', bytes: png })
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages[0]).toMatchObject({ direction: 'out', attachments: [{ type: 'file', name: 'menu.pdf' }] })

    // And a sound.
    await db.update(mediaTable).set({ mimeType: 'audio/mp4', name: 'nota.m4a' }).where(eq(mediaTable.id, file.id))
    await submitMessage(context, org, photo())
    advance(60_000)
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(socket.photos[3]).toMatchObject({ recipient: phone, mimeType: 'audio/mp4', bytes: png })
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages[0]).toMatchObject({ direction: 'out', attachments: [{ type: 'audio' }] })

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

  it('says how long a received video is, and hands over no other length', async () => {
    const { socket } = await link()
    const media: LinkedMedia = { type: 'video', directPath: '/v/t62/clip', mediaKey: Buffer.alloc(32, 7).toString('base64'), mimeType: 'video/mp4', sizeBytes: 8 }
    await deliver(socket, message('', { attachments: [{ type: 'video', mediaId: 'linked', mimeType: 'video/mp4' }], media }))
    const [stored] = await db.select().from(directMessages)
    const read = async () => {
      const file = await readAttachment(context, org, stored!.conversationId, stored!.id, 0)
      return { sizeBytes: file.sizeBytes, text: await new Response(file.body).text() }
    }
    socket.file = Buffer.from('ftypmp42')
    expect(await read()).toEqual({ sizeBytes: 8, text: 'ftypmp42' })
    for (const wrong of ['ftypmp4', 'ftypmp42!']) {
      socket.file = Buffer.from(wrong)
      await expect(read()).rejects.toThrow('than announced')
    }
  })

  it('answers whoever wrote days ago, as the phone does', async () => {
    const { socket } = await link()
    await deliver(socket, message('Mi fate sapere per giovedì?'))
    const [stored] = await db.select().from(directMessages)
    advance(3 * 86_400_000)
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect(conversation).toMatchObject({ window: false, windowOpenUntil: null, lastInboundAt: stored!.sentAt.toISOString() })
    expect((await getConversation(context, org, conversation!.id)).conversation).toEqual(conversation)
    await submitMessage(context, org, submission(conversation!.id, 'Certo, giovedì va bene'))
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
    expect(await setMessageReaction(context, org, conversation!.id, stored!.id, { reaction: '👍', byUserId: 'user-1' })).toMatchObject({ message: { reaction: '👍' } })
    expect(await setPersonBlocked(context, org, conversation!.id, { blocked: true, byUserId: 'user-1' })).toMatchObject({ conversation: { blockedAt: now.toISOString() } })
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

  it('answers one message, and shows which one each side answered', async () => {
    const { socket } = await link()
    const photo = message('Questo c’è?', { attachments: [{ type: 'image' }] })
    await deliver(socket, photo)
    await deliver(socket, message('E la domenica?'))
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    const read = async () => (await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages
    const asked = (await read()).find(value => value.text === 'Questo c’è?')!
    expect(asked).not.toHaveProperty('replyTo')
    const base = submission(conversation!.id)
    const digest = messageDigest({ conversationId: conversation!.id, text: base.text, replyToId: asked.id })
    await submitMessage(context, org, { ...base, replyToId: asked.id, digest, requestKey: messageRequestKey(org, base.messageId, base.revision, digest) })
    await runMessages(context)
    expect(socket.sent).toMatchObject([{ recipient: phone, text: base.text, quoted: { externalId: photo.externalId, fromChannel: false, text: 'Questo c’è?', attachmentType: 'image' } }])
    const quote = { id: asked.id, direction: 'in', text: 'Questo c’è?', attachmentType: 'image' }
    expect((await read()).find(value => value.direction === 'out')).toMatchObject({ text: base.text, replyTo: quote })

    // The person answers that one in turn, then a message the engine never had.
    await deliver(socket, message('Perfetto', { replyToExternalId: socket.sent[0]!.id }))
    await deliver(socket, message('E questo?', { replyToExternalId: 'BEFORE-LINKING' }))
    const messages = await read()
    expect(messages.find(value => value.text === 'Perfetto')).toMatchObject({ replyTo: { direction: 'out', text: base.text, attachmentType: null } })
    expect(messages.find(value => value.text === 'E questo?')).toMatchObject({ replyTo: null })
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

    // Written, and nobody answered: it may be there, which is not the same as not connected.
    socket.sendFails = true
    await expect(react('👍')).rejects.toMatchObject({ status: 503, code: 'platform_unavailable', detail: { unconfirmed: true } })
    await expect(react(null)).rejects.toMatchObject({ status: 503, detail: { unconfirmed: true } })
    expect(await doubts()).toEqual(['message.reaction_unconfirmed', 'message.unreaction_unconfirmed'])
    socket.events.closed('lost')
    await links.idle()
    await expect(react('👍')).rejects.toMatchObject({ status: 503, code: 'platform_unavailable', detail: undefined })
    expect(await doubts()).toHaveLength(2)
    expect((await db.select().from(directMessages))[0]!.reaction).toBeNull()
  })

  const change = (of: LinkedMessage, text: string | null, options: Partial<LinkedChange> = {}): LinkedChange =>
    ({ externalId: of.externalId, fromMe: of.fromMe, customer: of.customer, text, ...options })
  async function alter(socket: FakeSocket, ...found: LinkedChange[]) {
    socket.events.changes(found)
    await links.idle()
  }

  it('follows an edit and a deletion, by whoever wrote the message only', async () => {
    const { socket } = await link()
    const received = message('Vengo alle 5', { attachments: [{ type: 'image' }] })
    const other = { userId: '11223344556677@lid', phone: '393409999999', name: 'Luca', username: null }
    await deliver(socket, received, message('Ciao', { customer: other }))
    const stored = async () => (await db.select().from(directMessages).where(eq(directMessages.externalId, received.externalId)))[0]!

    // Someone else, or the other side, naming its ID.
    await alter(socket, change(received, null, { customer: other }), change(received, 'x', { customer: other }), change(received, null, { fromMe: true }),
      change(received, null, { externalId: 'UNKNOWN' }))
    expect(await stored()).toMatchObject({ text: 'Vengo alle 5', editedAt: null, deletedAt: null })

    await alter(socket, change(received, 'Vengo alle 6'))
    expect(await stored()).toMatchObject({ text: 'Vengo alle 6', attachments: [{ type: 'image' }], editedAt: now, deletedAt: null })
    const read = async () => (await listConversationMessages(context, org, (await stored()).conversationId, { limit: 10 })).messages[0]!
    expect(await read()).toMatchObject({ text: 'Vengo alle 6', editedAt: now.toISOString() })

    await alter(socket, change(received, null))
    expect(await stored()).toMatchObject({ text: '', attachments: [], linkedMedia: null, deletedAt: now })
    expect(await read()).toMatchObject({ text: '', deletedAt: now.toISOString() })
    const { conversations: list } = await listConversations(context, org, { limit: 10 })
    const { conversationId } = await stored()
    expect(list.find(item => item.id === conversationId)?.lastMessage).toMatchObject({ text: '', deletedAt: now.toISOString() })
    // Nothing brings it back.
    await alter(socket, change(received, 'Di nuovo'))
    expect((await stored()).text).toBe('')
    expect(JSON.stringify(await db.select().from(events))).not.toContain('Vengo')
  })

  it('keeps what the person reacted with, on their own chat\'s messages only', async () => {
    const { socket } = await link()
    const theirs = message('Vengo alle 5')
    advance(1_000)
    const mine = message('Ti aspettiamo', { fromMe: true })
    const other = { userId: '11223344556677@lid', phone: '393409999999', name: 'Luca', username: null }
    await deliver(socket, theirs, message('Ciao', { customer: other }))
    await deliver(socket, mine)
    const react = async (externalId: string, emoji: string | null, customer = theirs.customer) => {
      socket.events.reactions([{ externalId, emoji, customer }])
      await links.idle()
      return (await db.select().from(directMessages).where(eq(directMessages.externalId, mine.externalId)))[0]!.personReaction
    }
    expect(await react(mine.externalId, '❤️', other)).toBeNull()
    expect(await react(mine.externalId, '❤️')).toBe('❤️')
    const { conversations: list } = await listConversations(context, org, { limit: 10 })
    expect(list.map(item => item.lastMessage?.personReaction)).toContain('❤️')
    expect(await react(mine.externalId, null)).toBeNull()
    await react(theirs.externalId, '👍')
    await alter(socket, change(theirs, null))
    expect((await db.select().from(directMessages).where(eq(directMessages.externalId, theirs.externalId)))[0]).toMatchObject({ personReaction: null, deletedAt: now })
  })

  it('deletes for everyone what the account sent, for two days', async () => {
    const { socket } = await link()
    await answering()
    const received = message('Quanto costa?')
    await deliver(socket, received)
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ deletes: true })
    const { message: queued } = await submitMessage(context, org, submission(conversation!.id, '10 euro'))
    await runMessages(context)
    const byExternal = async (id: string) => (await db.select().from(directMessages).where(eq(directMessages.externalId, id)))[0]!
    const id = linkedMessageId(queued.id!)
    const sent = await byExternal(id)
    const remove = (messageId: string) => deleteSentMessage(context, org, conversation!.id, messageId, { byUserId: 'user-1' })

    await expect(remove((await byExternal(received.externalId)).id)).rejects.toMatchObject({ status: 409, code: 'not_own_message' })
    await expect(deleteSentMessage(context, 'someone-else', conversation!.id, sent.id, { byUserId: 'user-1' })).rejects.toMatchObject({ status: 404 })
    socket.sendFails = true
    await expect(remove(sent.id)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable', detail: { unconfirmed: true } })
    expect(await doubts()).toEqual(['message.deletion_unconfirmed'])
    expect((await byExternal(id)).deletedAt).toBeNull()
    socket.sendFails = false

    expect(await db.select().from(learnedAnswers)).toHaveLength(1)
    const deletedAt = now.toISOString()
    expect(await remove(sent.id)).toEqual({ message: { id: sent.id, deletedAt: now.toISOString() } })
    expect(socket.revoked).toEqual([{ recipient: phone, id }])
    expect(await byExternal(id)).toMatchObject({ text: '', deletedAt: now })
    expect(await db.select().from(learnedAnswers)).toEqual([])
    // Asking again changes nothing, and asks WhatsApp nothing.
    advance(1_000)
    expect(await remove(sent.id)).toEqual({ message: { id: sent.id, deletedAt } })
    expect(socket.revoked).toHaveLength(1)

    await deliver(socket, message('Dal telefono', { fromMe: true, externalId: 'PHONE' }))
    advance(48 * 3_600_000)
    await expect(remove((await byExternal('PHONE')).id)).rejects.toMatchObject({ status: 409, code: 'too_late' })
  })

  it('corrects a text the account sent, for a quarter of an hour', async () => {
    const { socket } = await link()
    await answering()
    const received = message('Quanto costa?')
    await deliver(socket, received)
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ editMinutes: 15 })
    const { message: queued } = await submitMessage(context, org, submission(conversation!.id, '10 euro'))
    await runMessages(context)
    const byExternal = async (id: string) => (await db.select().from(directMessages).where(eq(directMessages.externalId, id)))[0]!
    const id = linkedMessageId(queued.id!)
    const sent = await byExternal(id)
    const correct = (messageId: string, text = '12 euro') => editSentMessage(context, org, conversation!.id, messageId, { text, byUserId: 'user-1' })

    await expect(correct((await byExternal(received.externalId)).id)).rejects.toMatchObject({ status: 409, code: 'not_own_message' })
    await expect(editSentMessage(context, 'someone-else', conversation!.id, sent.id, { text: 'x', byUserId: 'user-1' })).rejects.toMatchObject({ status: 404 })
    await expect(correct(sent.id, 'x'.repeat(4_097))).rejects.toMatchObject({ status: 400, code: 'text_too_long' })
    socket.sendFails = true
    await expect(correct(sent.id)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable', detail: { unconfirmed: true } })
    expect(await doubts()).toEqual(['message.edit_unconfirmed'])
    expect(await byExternal(id)).toMatchObject({ text: '10 euro', editedAt: null })
    expect(await db.select().from(learnedAnswers)).toHaveLength(1)
    socket.sendFails = false

    advance(60_000)
    const editedAt = now
    expect(await correct(sent.id)).toEqual({ message: { id: sent.id, text: '12 euro', editedAt: editedAt.toISOString() } })
    expect(socket.edited).toEqual([{ recipient: phone, id, text: '12 euro' }])
    expect(await byExternal(id)).toMatchObject({ text: '12 euro', editedAt })
    // What was approved stays on record; what it taught does not.
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'sent', text: '10 euro' })
    expect(await db.select().from(learnedAnswers)).toEqual([])
    // Told of the same text again: nothing changed on the phone.
    advance(1_000)
    await alter(socket, { ...change(received, '12 euro'), externalId: id, fromMe: true })
    expect((await byExternal(id)).editedAt).toEqual(editedAt)
    const kinds = (await db.select({ kind: events.kind }).from(events)).map(event => event.kind)
    expect(kinds).toContain('message.edited')
    expect(kinds).not.toContain('message.edited_on_platform')

    // A second one meanwhile is told to try again, so what is stored is what the person reads.
    let answer = () => {}
    socket.answered = new Promise<void>(resolve => { answer = resolve })
    const first = correct(sent.id, '13 euro')
    await vi.waitFor(() => expect(socket.edited).toHaveLength(2))
    await expect(correct(sent.id, '14 euro')).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    answer()
    await first
    expect((await byExternal(id)).text).toBe('13 euro')

    // A photo's words, one deleted since, and one sent a quarter of an hour ago.
    await deliver(socket, message('Eccolo', { fromMe: true, externalId: 'PHOTO', attachments: [{ type: 'image' }] }), message('Dal telefono', { fromMe: true, externalId: 'PHONE' }))
    await expect(correct((await byExternal('PHOTO')).id)).rejects.toMatchObject({ status: 409, code: 'not_text' })
    const fromPhone = (await byExternal('PHONE')).id
    await correct(fromPhone, 'Corretto')
    advance(15 * 60_000)
    await expect(correct(fromPhone)).rejects.toMatchObject({ status: 409, code: 'too_late' })
    await deleteSentMessage(context, org, conversation!.id, fromPhone, { byUserId: 'user-1' })
    await expect(correct(fromPhone)).rejects.toMatchObject({ status: 409, code: 'message_gone' })
    expect(socket.edited.map(edit => edit.text)).toEqual(['12 euro', '13 euro', 'Corretto'])
  })

  it('blocks a person, sends them nothing meanwhile, and hears from them once they are unblocked', async () => {
    const { socket } = await link()
    await deliver(socket, message('Compra follower!'))
    const conversation = async () => (await listConversations(context, org, { limit: 10 })).conversations[0]!
    const { id } = await conversation()
    expect((await listChannels(context, org))[0]!.messages).toMatchObject({ blocks: true })
    const block = (blocked = true, organizationId = org) => setPersonBlocked(context, organizationId, id, { blocked, byUserId: 'user-1' })
    await expect(block(true, 'someone-else')).rejects.toMatchObject({ status: 404 })
    socket.sendFails = true
    await expect(block()).rejects.toMatchObject({ status: 503, code: 'platform_unavailable', detail: { unconfirmed: true } })
    expect(await doubts()).toEqual(['person.block_unconfirmed'])
    expect(await conversation()).not.toHaveProperty('blockedAt')
    socket.sendFails = false

    await submitMessage(context, org, submission(id, 'Non ci interessa'))
    await runMessages(context)
    const stored = async (direction: 'in' | 'out') => (await db.select().from(directMessages).where(eq(directMessages.direction, direction)))[0]!
    const [received, sent] = [await stored('in'), await stored('out')]

    // One already on its way when they are blocked does not leave.
    const { message: queued } = await submitMessage(context, org, submission(id, 'No, grazie'))
    advance(1_000)
    const blockedAt = now.toISOString()
    let answer = () => {}
    socket.answered = new Promise<void>(resolve => { answer = resolve })
    const first = block()
    await vi.waitFor(() => expect(socket.blocked).toHaveLength(1))
    await expect(block(false)).rejects.toMatchObject({ status: 503 })
    answer()
    expect(await first).toEqual({ conversation: { id, blockedAt } })
    expect(socket.blocked).toEqual([{ recipient: phone, blocked: true }])
    expect(await conversation()).toMatchObject({ blockedAt })
    // Cancelled by the block itself, not only when its turn comes.
    expect((await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, queued.id!)))[0]).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
    await runMessages(context)
    expect(socket.sent).toHaveLength(1)
    await expect(submitMessage(context, org, submission(id, 'Ancora no'))).rejects.toMatchObject({ status: 409, code: 'person_blocked' })

    // What went out before can be taken back; nothing new leaves.
    const react = (reaction: '❤️' | null) => setMessageReaction(context, org, id, received.id, { reaction, byUserId: 'user-1' })
    await expect(react('❤️')).rejects.toMatchObject({ status: 409, code: 'person_blocked' })
    expect(await react(null)).toMatchObject({ message: { reaction: null } })
    await expect(editSentMessage(context, org, id, sent.id, { text: 'Anzi, no', byUserId: 'user-1' })).rejects.toMatchObject({ status: 409, code: 'person_blocked' })
    expect(socket.edited).toEqual([])
    expect(await deleteSentMessage(context, org, id, sent.id, { byUserId: 'user-1' })).toMatchObject({ message: { deletedAt: expect.any(String) } })

    // Told late of what they wrote before, or by a clock a little ahead of ours: still blocked. Written since: they were unblocked on the phone.
    for (const [text, after] of [['Prima del blocco', -60_000], ['Quasi insieme', 5_000]] as const) {
      await deliver(socket, message(text, { sentAt: new Date(now.getTime() + after) }))
      expect(await conversation()).toMatchObject({ blockedAt })
    }
    advance(61_000)
    await deliver(socket, message('Rieccomi'))
    expect(await conversation()).not.toHaveProperty('blockedAt')

    await block()
    expect(await block(false)).toEqual({ conversation: { id, blockedAt: null } })
    expect(await conversation()).not.toHaveProperty('blockedAt')
    const kinds = (await db.select({ kind: events.kind }).from(events)).map(event => event.kind).filter(kind => /^person\.(un)?blocked$/.test(kind))
    expect(kinds.sort()).toEqual(['person.blocked', 'person.blocked', 'person.unblocked'])
  })

  it('lets nothing leave for a person blocked meanwhile, even when they are unblocked at once', async () => {
    const { socket } = await link()
    await deliver(socket, message('Compra follower!'))
    const { id } = (await listConversations(context, org, { limit: 10 })).conversations[0]!
    const block = (blocked = true) => setPersonBlocked(context, org, id, { blocked, byUserId: 'user-1' })
    const stateOf = async (outgoing: string) => (await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, outgoing)))[0]!
    const queue = async (text: string) => (await submitMessage(context, org, submission(id, text))).message.id!

    // Waiting for its time.
    const waiting = await queue('Più tardi')
    await block()
    await block(false)
    advance(1_000)
    await runMessages(context)
    expect(await stateOf(waiting)).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })

    // Claimed, and not yet handed to WhatsApp.
    const claimedId = await queue('Subito')
    const claimed = (await claimNextMessage(context))!
    await block()
    expect(await executeMessage(context, claimed)).toMatchObject({ kind: 'failed', code: 'person_blocked' })
    expect(await stateOf(claimedId)).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked', settledAt: expect.any(Date) })
    expect(socket.sent).toEqual([])
    await block(false)

    // The same, unblocked again before the claim is carried out.
    const markedId = await queue('Un attimo')
    const marked = (await claimNextMessage(context))!
    await block()
    await block(false)
    expect(await stateOf(markedId)).toMatchObject({ state: 'sending' })
    expect(await executeMessage(context, marked)).toMatchObject({ kind: 'failed', code: 'person_blocked' })
    expect(await stateOf(markedId)).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
    expect(socket.sent).toEqual([])

    // A claim whose worker vanished may have reached them: it stays uncertain, block or not.
    const lostId = await queue('Perso')
    await claimNextMessage(context)
    await block()
    await block(false)
    advance(24 * 60 * 60_000)
    await sweepMessages(context)
    expect(await stateOf(lostId)).toMatchObject({ state: 'uncertain', errorCode: 'abandoned' })

    // Already with WhatsApp: the block waits for it, and what is written or tapped meanwhile finds the person blocked.
    await queue('In viaggio')
    let answer = () => {}
    socket.sending = new Promise<void>((resolve) => { answer = resolve })
    const sending = runMessages(context)
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1))
    const asked = socket.blocked.length
    const blocking = block()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(socket.blocked).toHaveLength(asked)
    const [received] = await db.select().from(directMessages).where(eq(directMessages.direction, 'in'))
    const late = [submitMessage(context, org, submission(id, 'Ancora')), setMessageReaction(context, org, id, received!.id, { reaction: '👍', byUserId: 'user-1' })]
    const refused = Promise.all(late.map(request => expect(request).rejects.toMatchObject({ status: 409, code: 'person_blocked' })))
    answer()
    expect(await sending).toMatchObject({ sent: 1 })
    expect(await blocking).toMatchObject({ conversation: { blockedAt: expect.any(String) } })
    await refused
    expect(socket.reactions).toEqual([])
  })

  it('blocks somebody in both of their conversations, under their number and under the private ID', async () => {
    const { socket } = await link()
    const lid = '99887766554433@lid'
    const named = (customer: Partial<LinkedMessage['customer']>) => ({ customer: { userId: null, phone: null, name: 'Mario Rossi', username: null, ...customer } })
    await deliver(socket, message('Dal numero', named({ phone })))
    await deliver(socket, message('Dal profilo', named({ userId: lid })))
    await deliver(socket, message('Un altro', named({ phone: '393339998877' })))
    const all = await db.select().from(conversations)
    const idOf = (externalId: string) => all.find(row => row.externalId === externalId)!.id
    const [older, newer, stranger] = [idOf(phone), idOf(lid), idOf('393339998877')]
    const block = (id: string, blocked: boolean) => setPersonBlocked(context, org, id, { blocked, byUserId: 'user-1' })
    const marks = async () => Object.fromEntries((await db.select().from(conversations)).map(row => [row.id, Boolean(row.blockedAt)]))
    const stateOf = async (outgoing: string) => (await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, outgoing)))[0]!
    const queue = async (id: string, text: string) => (await submitMessage(context, org, submission(id, text))).message.id!

    // Only WhatsApp knows so far that the two are one person's.
    socket.addresses = [phone, lid]
    const waiting = await queue(older, 'Più tardi')
    await block(newer, true)
    expect(await marks()).toEqual({ [older]: true, [newer]: true, [stranger]: false })
    await expect(submitMessage(context, org, submission(older, 'Ancora'))).rejects.toMatchObject({ code: 'person_blocked' })
    await block(newer, false)
    expect(await marks()).toEqual({ [older]: false, [newer]: false, [stranger]: false })
    advance(1_000)
    await runMessages(context)
    expect(await stateOf(waiting)).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })

    // From here on a message has said so too.
    socket.addresses = []
    advance(1_000)
    await deliver(socket, message('Con tutti e due', named({ userId: lid, phone })))
    const claimedId = await queue(older, 'Subito')
    const claimed = (await claimNextMessage(context))!
    await block(newer, true)
    await block(newer, false)
    expect(await executeMessage(context, claimed)).toMatchObject({ kind: 'failed', code: 'person_blocked' })
    expect(await stateOf(claimedId)).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
    expect(socket.sent).toEqual([])

    // What is already leaving from the one holds back a block asked for in the other.
    const leaving = await queue(older, 'In viaggio')
    let answer = () => {}
    socket.sending = new Promise<void>((resolve) => { answer = resolve })
    const sending = runMessages(context)
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1))
    const asked = socket.blocked.length
    const blocking = block(newer, true)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(socket.blocked).toHaveLength(asked)
    answer()
    await Promise.all([sending, blocking])
    expect(await stateOf(leaving)).toMatchObject({ state: 'sent' })
    expect(await marks()).toEqual({ [older]: true, [newer]: true, [stranger]: false })

    // They write again: unblocked on the phone, in both.
    advance(120_000)
    await deliver(socket, message('Rieccomi', named({ phone })))
    expect(await marks()).toEqual({ [older]: false, [newer]: false, [stranger]: false })
  })

  it('blocks the conversation a message adds while the person is being blocked', async () => {
    const { socket } = await link()
    const lid = '99887766554433@lid'
    socket.addresses = [phone, lid]
    const named = (customer: Partial<LinkedMessage['customer']>) => ({ customer: { userId: null, phone: null, name: 'Mario Rossi', username: null, ...customer } })
    await deliver(socket, message('Dal numero', named({ phone })))
    const [first] = await db.select().from(conversations)
    let go = () => {}
    socket.preparing = new Promise<void>((resolve) => { go = resolve })
    const blocking = setPersonBlocked(context, org, first!.id, { blocked: true, byUserId: 'user-1' })
    await new Promise(resolve => setTimeout(resolve, 50))
    await deliver(socket, message('Dal profilo', named({ userId: lid })))
    const second = (await db.select().from(conversations)).find(row => row.externalId === lid)!
    const { message: waiting } = await submitMessage(context, org, submission(second.id, 'Più tardi'))
    go()
    await blocking
    // WhatsApp is asked once: what it did stands for both.
    expect(socket.blocked).toHaveLength(1)
    expect((await db.select().from(conversations)).map(row => Boolean(row.blockedAt))).toEqual([true, true])
    expect((await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, waiting.id!)))[0]).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
  })

  describe('somebody only WhatsApp knows by both addresses', () => {
    const lid = '99887766554433@lid'
    const named = (customer: Partial<LinkedMessage['customer']>) => ({ customer: { userId: null, phone: null, name: 'Mario Rossi', username: null, ...customer } })
    const marks = async () => Object.fromEntries((await db.select().from(conversations)).map(row => [row.externalId, Boolean(row.blockedAt)]))
    const block = async (externalId: string, blocked = true) => setPersonBlocked(context, org,
      (await db.select().from(conversations).where(eq(conversations.externalId, externalId)))[0]!.id, { blocked, byUserId: 'user-1' })
    /** Another transaction holds a table, so whatever writes to it next waits there with all it did before. */
    async function holding(table: string, run: (waiting: (count: number) => Promise<unknown>) => Promise<void>) {
      const client = await fixture.migrator.connect()
      try {
        await client.query('begin')
        await client.query(`lock table ${table} in share mode`)
        await run(count => vi.waitFor(async () => {
          expect((await fixture.migrator.query('select 1 from pg_locks where not granted')).rowCount).toBe(count)
        }, { timeout: 5_000 }))
      } finally {
        await client.query('rollback')
        client.release()
      }
    }

    it('stays blocked, in one conversation, when a message under the other address comes after the block\'s last look', async () => {
      const { socket } = await link()
      socket.addresses = [phone, lid]
      await deliver(socket, message('Dal numero', named({ phone })))
      const running: Promise<unknown>[] = []
      await holding('events', async waiting => {
        running.push(block(phone))
        // It looked, marked what there was, and now waits to write the record.
        await waiting(1)
        running.push(deliver(socket, message('Dal profilo', named({ userId: lid }))))
        await waiting(2)
      })
      await Promise.all(running)
      expect(await marks()).toEqual({ [phone]: true })
      expect(await db.select().from(directMessages)).toHaveLength(2)
    })

    it('is blocked also in a conversation that a message is just adding', async () => {
      const { socket } = await link()
      socket.addresses = [phone, lid]
      await deliver(socket, message('Dal numero', named({ phone })))
      const running: Promise<unknown>[] = []
      await holding('direct_messages', async waiting => {
        running.push(deliver(socket, message('Dal profilo', named({ userId: lid }))))
        await waiting(1)
        running.push(block(phone))
        await waiting(2)
      })
      await Promise.all(running)
      expect(await marks()).toEqual({ [phone]: true, [lid]: true })
      expect(socket.blocked).toHaveLength(1)
    })

    it('stays blocked when WhatsApp goes away right after it did it, and waits for what was leaving where it did not look', async () => {
      const { socket } = await link()
      socket.addresses = [phone, lid]
      await deliver(socket, message('Dal numero', named({ phone })))
      let done = () => {}
      socket.answered = new Promise<void>((resolve) => { done = resolve })
      const blocking = block(phone)
      await vi.waitFor(() => expect(socket.blocked).toHaveLength(1))
      // WhatsApp did it and has not answered yet, as a message adds the other conversation and an answer to it leaves.
      await deliver(socket, message('Dal profilo', named({ userId: lid })))
      const added = (await db.select().from(conversations).where(eq(conversations.externalId, lid)))[0]!
      const { message: leaving } = await submitMessage(context, org, submission(added.id, 'Eccomi'))
      const { message: later } = await submitMessage(context, org, { ...submission(added.id, 'E poi'), sendAt: new Date(now.getTime() + 60_000).toISOString() })
      let answer = () => {}
      socket.sending = new Promise<void>((resolve) => { answer = resolve })
      const sending = runMessages(context)
      await vi.waitFor(() => expect(socket.sent).toHaveLength(1))
      socket.sendFails = true
      done()
      await vi.waitFor(async () => expect(await marks()).toEqual({ [phone]: true, [lid]: true }))
      let answered = false
      void blocking.then(() => { answered = true })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(answered).toBe(false)
      answer()
      await sending
      expect(await blocking).toEqual({ conversation: { id: expect.any(String), blockedAt: now.toISOString() } })
      const states = Object.fromEntries((await db.select().from(outgoingMessages)).map(row => [row.id, row.state]))
      expect(states).toEqual({ [leaving.id!]: 'sent', [later.id!]: 'cancelled' })
    })

    it('is blocked everywhere while an answer that just left from another conversation is being recorded', async () => {
      const { socket } = await link()
      socket.addresses = [phone, lid]
      await deliver(socket, message('Dal numero', named({ phone })))
      const id = (await db.select().from(conversations))[0]!.id
      let done = () => {}
      socket.answered = new Promise<void>((resolve) => { done = resolve })
      const blocking = setPersonBlocked(context, org, id, { blocked: true, byUserId: 'user-1' })
      await vi.waitFor(() => expect(socket.blocked).toHaveLength(1))
      await deliver(socket, message('Dal profilo', named({ userId: lid })))
      const added = (await db.select().from(conversations).where(eq(conversations.externalId, lid)))[0]!
      const { message: leaving } = await submitMessage(context, org, submission(added.id, 'Eccomi'))
      const said = vi.spyOn(process.stdout, 'write')
      try {
        const running: Promise<unknown>[] = [blocking]
        await holding('direct_messages', async waiting => {
          // It left, and its record waits half-way: the message is settled, its copy in the conversation is not there yet.
          running.push(runMessages(context))
          await waiting(1)
          done()
          await waiting(2)
        })
        await Promise.all(running)
        // Neither was in the other's way: nothing had to be written twice.
        expect(said.mock.calls.map(([line]) => String(line)).filter(line => line.includes('not recorded') || line.includes('40P01'))).toEqual([])
      } finally {
        said.mockRestore()
      }
      expect(await marks()).toEqual({ [phone]: true, [lid]: true })
      expect((await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, leaving.id!)))[0]).toMatchObject({ state: 'sent' })
    })

    it('stays blocked as WhatsApp did it, whatever keeps the database from writing it down at first', async () => {
      const { socket } = await link()
      await deliver(socket, message('Dal numero', named({ phone })))
      const { id } = (await db.select().from(conversations))[0]!
      const { message: later } = await submitMessage(context, org, { ...submission(id, 'E poi'), sendAt: new Date(now.getTime() + 60_000).toISOString() })
      const other = await fixture.migrator.connect()
      let blocking: Promise<unknown>
      try {
        // Somebody holds the message and then wants the conversation: PostgreSQL ends whoever began to wait first, the block.
        await other.query('begin')
        await other.query('select 1 from outgoing_messages where id = $1 for update', [later.id])
        blocking = block(phone)
        await vi.waitFor(async () => expect((await fixture.migrator.query('select 1 from pg_locks where not granted')).rowCount).toBe(1), { timeout: 5_000 })
        await other.query('update conversations set updated_at = updated_at where id = $1', [id])
        await other.query('commit')
      } finally {
        await other.query('rollback')
        other.release()
      }
      expect(await blocking).toMatchObject({ conversation: { blockedAt: now.toISOString() } })
      expect(socket.blocked).toHaveLength(1)
      expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
      expect((await db.select().from(events)).filter(event => event.kind === 'person.blocked')).toHaveLength(1)
      expect(await doubts()).toEqual([])
      // It never can: what stands on WhatsApp is not told as something that did not happen.
      const broken = vi.spyOn(db, 'transaction').mockRejectedValue(new Error('Connection terminated'))
      const unsure = { status: 503, code: 'platform_unavailable', detail: { unconfirmed: true } }
      try {
        await expect(block(phone, false)).rejects.toMatchObject(unsure)
        expect(await doubts()).toEqual(['person.unblock_unconfirmed'])
        // Not even that it is not known can be written down.
        const mute = vi.spyOn(db, 'insert').mockImplementation(() => { throw new Error('Connection terminated') })
        try {
          await expect(block(phone, false)).rejects.toMatchObject(unsure)
        } finally {
          mute.mockRestore()
        }
      } finally {
        broken.mockRestore()
      }
      expect(await doubts()).toEqual(['person.unblock_unconfirmed'])
      expect(await marks()).toEqual({ [phone]: true })
    })

    it.each([['an answer', false], ['an automatic draft', true]])('is waited for by %s before that one holds up anybody else', async (_name, automatic) => {
      const { socket } = await link()
      if (automatic) await answering()
      advance(1_000)
      await deliver(socket, message('Dal numero', named({ phone })))
      const { id } = (await db.select().from(conversations))[0]!
      const blocker = await fixture.migrator.connect()
      let writing: Promise<unknown>
      try {
        await blocker.query('begin')
        await blocker.query('select 1 from conversations where id = $1 for update', [id])
        writing = automatic ? runAnswering(context) : submitMessage(context, org, submission(id, 'Eccomi'))
        await vi.waitFor(async () => expect((await fixture.migrator.query('select 1 from pg_locks where not granted')).rowCount).toBe(1), { timeout: 5_000 })
        // What waits to leave is claimed under the tenant's controls, and a block waits for that claim: whoever holds the controls must not wait for the block.
        for (const lock of [`controls:${org}`, `answering:${org}`]) {
          expect((await blocker.query('select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as free', [lock])).rows).toEqual([{ free: true }])
        }
      } finally {
        await blocker.query('rollback')
        blocker.release()
      }
      expect(await writing).toMatchObject(automatic ? { drafted: 1, failed: 0 } : { created: true })
    })

    it.each([['one it does not have', false], ['one it has', true]])('gets nothing that waited where only a late message, %s, shows it is them', async (_name, again) => {
      const { socket } = await link()
      const first = message('Dal profilo', named({ userId: lid }))
      await deliver(socket, message('Dal numero', named({ phone })), first)
      const other = (await db.select().from(conversations).where(eq(conversations.externalId, lid)))[0]!
      const { message: waiting } = await submitMessage(context, org, { ...submission(other.id, 'Eccomi'), sendAt: new Date(now.getTime() + 60_000).toISOString() })
      // WhatsApp's list does not say it either.
      await block(phone)
      expect(await marks()).toEqual({ [phone]: true, [lid]: false })
      const both = named({ userId: lid, phone })
      await deliver(socket, again ? { ...first, ...both } : message('Prima', { ...both, sentAt: new Date(now.getTime() - 1_000) }))
      expect(await marks()).toEqual({ [phone]: true, [lid]: true })
      await block(phone, false)
      expect(await marks()).toEqual({ [phone]: false, [lid]: false })
      advance(60_000)
      await runMessages(context)
      expect(socket.sent).toEqual([])
      expect((await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, waiting.id!)))[0]).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
    })

    it('edits, deletes and reacts under either address, whichever conversation holds the message', async () => {
      const { socket } = await link()
      const theirs = message('Vengo alle 5', named({ phone }))
      const gone = message('Anzi no', named({ phone }))
      const stored = async (of: LinkedMessage) => (await db.select().from(directMessages).where(eq(directMessages.externalId, of.externalId)))[0]!
      await deliver(socket, theirs, gone, message('Dal profilo', named({ userId: lid })))
      const mine = message('Ti aspettiamo', { ...named({ phone }), fromMe: true })
      await deliver(socket, mine)
      const under = named({ userId: lid })
      // Nothing has said yet that the two are one person.
      await alter(socket, change(theirs, 'Falso', under), change(gone, null, under))
      expect(await stored(theirs)).toMatchObject({ text: 'Vengo alle 5' })
      expect(await stored(gone)).toMatchObject({ deletedAt: null })
      advance(1_000)
      await deliver(socket, message('Con tutti e due', named({ userId: lid, phone })))
      // Somebody else with the number now: not theirs to change, whatever ID they name.
      const anna = named({ userId: '11223344556677@lid', phone })
      await deliver(socket, message('Sono Anna', anna))
      await alter(socket, change(theirs, 'Falso', anna), change(gone, null, anna))
      socket.events.reactions([{ externalId: mine.externalId, emoji: '😂', ...anna }])
      await links.idle()
      expect(await stored(theirs)).toMatchObject({ text: 'Vengo alle 5' })
      expect(await stored(gone)).toMatchObject({ deletedAt: null })
      expect(await stored(mine)).toMatchObject({ personReaction: null })
      await alter(socket, change(theirs, 'Vengo alle 6', under), change(gone, null, under))
      expect(await stored(theirs)).toMatchObject({ text: 'Vengo alle 6', editedAt: now })
      expect(await stored(gone)).toMatchObject({ text: '', deletedAt: now })
      socket.events.reactions([{ externalId: mine.externalId, emoji: '❤️', ...under }])
      await links.idle()
      expect(await stored(mine)).toMatchObject({ personReaction: '❤️' })
      const conversationIds = (await db.select().from(events)).filter(event => event.kind.endsWith('_on_platform')).map(event => (event.detail as { conversationId: string }).conversationId)
      expect(conversationIds).toEqual(Array(2).fill((await stored(theirs)).conversationId))
    })

    it('gets the answer written on the phone, not who had the number before', async () => {
      const { socket } = await link()
      const other = '11223344556677@lid'
      for (const [text, customer] of [['Mario', { phone }], ['Mario', { userId: lid, phone }], ['Anna', { userId: other, phone }]] as const) {
        advance(1_000)
        await deliver(socket, message(text, named(customer)))
      }
      advance(1_000)
      await deliver(socket, message('Rispondo io', { ...named({ phone }), fromMe: true }))
      const anna = (await db.select().from(conversations).where(eq(conversations.externalId, other)))[0]!
      const [answer] = await db.select().from(directMessages).where(eq(directMessages.direction, 'out'))
      expect(answer).toMatchObject({ text: 'Rispondo io', conversationId: anna.id })
    })

    it('is found under each address once one message named both', async () => {
      const { socket } = await link()
      for (const [text, customer] of [['Dal numero', { phone }], ['Dal profilo', { userId: lid }], ['Con tutti e due', { userId: lid, phone }]] as const) await deliver(socket, message(text, named(customer)))
      expect(await marks()).toEqual({ [phone]: false, [lid]: false })
      await block(phone)
      expect(await marks()).toEqual({ [phone]: true, [lid]: true })
    })

    it('stays blocked, without a second conversation, when a message it has is told again under the other address', async () => {
      const { socket } = await link()
      socket.addresses = [phone, lid]
      const first = message('Dal numero', named({ phone }))
      await deliver(socket, first)
      await block(phone)
      await deliver(socket, { ...first, ...named({ userId: lid }) })
      expect(await marks()).toEqual({ [phone]: true })
      // One it does not have, written before the block, comes to the same one: the block made both addresses known.
      await deliver(socket, { ...first, ...named({ userId: lid }) }, message('Prima', { ...named({ userId: lid }), sentAt: new Date(now.getTime() - 1_000) }))
      expect(await marks()).toEqual({ [phone]: true })
      expect(await db.select().from(directMessages)).toHaveLength(2)
    })

    it('is told apart, refused by WhatsApp, from what nobody answered', async () => {
      const { socket } = await link()
      await deliver(socket, message('Dal numero', named({ phone })))
      socket.refuses = true
      for (const blocked of [true, false]) await expect(block(phone, blocked)).rejects.toMatchObject({ status: 409, code: 'platform_refused' })
      socket.refuses = 'for now'
      await expect(block(phone)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable', detail: undefined })
      expect(await doubts()).toEqual([])
      expect(await marks()).toEqual({ [phone]: false })
    })

    it.each([['their number', { phone }], ['the private ID', { userId: lid }]])('is unblocked in both when they write again under %s alone', async (_name, customer) => {
      const { socket } = await link()
      await deliver(socket, message('Dal numero', named({ phone })), message('Dal profilo', named({ userId: lid })))
      socket.addresses = [phone, lid]
      await block(phone)
      expect(await marks()).toEqual({ [phone]: true, [lid]: true })
      // Told late of something older, under one address: both stay.
      socket.addresses = []
      await deliver(socket, message('Prima', { ...named(customer), sentAt: new Date(now.getTime() - 60_000) }))
      expect(await marks()).toEqual({ [phone]: true, [lid]: true })
      advance(120_000)
      await deliver(socket, message('Rieccomi', named(customer)))
      expect(await marks()).toEqual({ [phone]: false, [lid]: false })
    })
  })

  it('counts a message as sent once WhatsApp took it, and as refused when it says so', async () => {
    links = new WhatsAppLinks(context, fake.transport, { sendMs: 200 })
    context.whatsappLinks = links
    const { socket } = await link()
    await deliver(socket, message('Siete aperti?'))
    const { id } = (await listConversations(context, org, { limit: 10 })).conversations[0]!
    const send = async (text: string) => {
      advance(1_000)
      const { message: queued } = await submitMessage(context, org, submission(id, text))
      return { id: queued.id!, run: runMessages(context) }
    }
    const stateOf = async (outgoing: string) => (await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, outgoing)))[0]!

    socket.refuses = true
    const refused = await send('No')
    await refused.run
    expect(await stateOf(refused.id)).toMatchObject({ state: 'failed', errorCode: 'rejected' })
    socket.refuses = false

    // The person's phone has it before the send is recorded.
    let answer = () => {}
    socket.sending = new Promise<void>((resolve) => { answer = resolve })
    const early = await send('Sì')
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1))
    expect(await stateOf(early.id)).toMatchObject({ state: 'sending' })
    socket.events.statuses([{ externalId: linkedMessageId(early.id), status: 'delivered', at: now }])
    await links.idle()
    answer()
    await early.run
    expect(await stateOf(early.id)).toMatchObject({ state: 'sent', deliveryStatus: 'delivered' })

    // No answer, and then the person's phone says that it came.
    socket.sending = new Promise<void>(() => {})
    const lost = await send('Fino alle 19')
    await lost.run
    expect(await stateOf(lost.id)).toMatchObject({ state: 'uncertain', errorCode: 'response_lost' })
    socket.events.statuses([{ externalId: linkedMessageId(lost.id), status: 'read', at: now }])
    await links.idle()
    await reconcileDueMessages(context)
    expect(await stateOf(lost.id)).toMatchObject({ state: 'sent', platformMessageId: linkedMessageId(lost.id), deliveryStatus: 'read' })
    expect(socket.sent).toHaveLength(2)

    // No answer, and then WhatsApp's server says that it never took it: that is no proof that it went out.
    const late = await send('Forse')
    await late.run
    expect(await stateOf(late.id)).toMatchObject({ state: 'uncertain', errorCode: 'response_lost' })
    const refusal = { externalId: linkedMessageId(late.id), status: 'failed' as const, at: now }
    socket.events.statuses([refusal])
    await links.idle()
    const settled = { state: 'failed', errorCode: 'rejected', deliveryStatus: null, reportedMessageId: null, reconciling: false, settledAt: now }
    expect(await stateOf(late.id)).toMatchObject(settled)
    // Told twice, looked for, and run again: nothing more happens.
    socket.events.statuses([refusal])
    await links.idle()
    await reconcileDueMessages(context)
    advance(60 * 60_000)
    await runMessages(context)
    expect(await stateOf(late.id)).toMatchObject({ ...settled, settledAt: expect.any(Date) })
    expect((await db.select().from(events)).filter(event => event.kind === 'message.failed' && (event.detail as { late?: boolean }).late)).toHaveLength(1)
    expect(socket.sent).toHaveLength(3)

    // The person's phone has it already: a refusal told beside it changes nothing.
    const arrived = await send('Eccoci')
    await arrived.run
    socket.events.statuses([{ externalId: linkedMessageId(arrived.id), status: 'failed', at: now }, { externalId: linkedMessageId(arrived.id), status: 'delivered', at: now }])
    await links.idle()
    await reconcileDueMessages(context)
    expect(await stateOf(arrived.id)).toMatchObject({ state: 'sent', deliveryStatus: 'delivered' })
  })

  it('never writes later what it gave up on before it was written', async () => {
    links = new WhatsAppLinks(context, fake.transport, { sendMs: 200 })
    context.whatsappLinks = links
    const { socket } = await link()
    await deliver(socket, message('Compra follower!'))
    const { id } = (await listConversations(context, org, { limit: 10 })).conversations[0]!
    const block = (blocked: boolean) => setPersonBlocked(context, org, id, { blocked, byUserId: 'user-1' })
    const outgoing = async () => (await db.select().from(outgoingMessages).orderBy(desc(outgoingMessages.createdAt)))[0]!

    let prepared = () => {}
    socket.preparing = new Promise<void>((resolve) => { prepared = resolve })
    await submitMessage(context, org, submission(id, 'Lenta'))
    await runMessages(context)
    // Nobody has it: it is tried again, unless they are blocked first.
    expect(await outgoing()).toMatchObject({ state: 'queued', errorCode: 'unreachable' })
    const slow = socket.preparing
    socket.preparing = null
    await block(true)
    await block(false)
    expect(await outgoing()).toMatchObject({ state: 'cancelled', errorCode: 'person_blocked' })
    prepared()
    await slow
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(socket.sent).toEqual([])

    // Written, and never answered: it may have reached them.
    advance(1_000)
    socket.sending = new Promise<void>(() => {})
    await submitMessage(context, org, submission(id, 'Partita'))
    await runMessages(context)
    expect(await outgoing()).toMatchObject({ state: 'uncertain', errorCode: 'response_lost' })
    expect(socket.sent).toHaveLength(1)
  })

  it.each([
    ['edited', 'Siete aperti lunedì?'],
    ['deleted', null],
  ])('holds back the automatic answer to a message %s since', async (_name, text) => {
    const { socket } = await link()
    const { received, draft, send } = await answered(socket)
    advance(5_000)
    await alter(socket, change(received, text))
    await expect(db.transaction(transaction => checkAutomation(transaction, org, send))).rejects.toMatchObject({ code: 'guard_superseded' })
    expect(await db.transaction(transaction => recheckAutomation(transaction, org, draft.id, 'message', now))).toBe('guard_superseded')
    expect(await runAnswering(context)).toEqual({ drafted: 0, failed: 0 })
  })

  it('answers what a message says once edited, and nothing once deleted, when that happens while it is being answered', async () => {
    const { socket } = await link()
    const received = message('Siete aperti domenica?')
    const { draftModel } = await answering()
    let during: string | null = 'Siete aperti lunedì?'
    const asked: string[] = []
    context.draftModel = { async draft(...input) {
      asked.push(JSON.stringify(input[0]))
      if (asked.length < 3) await alter(socket, change(received, during))
      return draftModel.draft(...input)
    } }
    advance(1_000)
    await deliver(socket, received)
    await runAnswering(context)
    expect(await db.select().from(inboundDrafts)).toEqual([])
    during = null
    await runAnswering(context)
    expect(asked[1]).toContain('lunedì')
    expect(await db.select().from(inboundDrafts)).toEqual([])
    await runAnswering(context)
    expect(asked).toHaveLength(2)
  })

  /** Answering on, with models that clear every message. */
  async function answering() {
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
    return { draftModel }
  }

  /** A message with an automatic answer ready to go out. */
  async function answered(socket: FakeSocket) {
    await answering()
    advance(1_000)
    const received = message('Siete aperti domenica?')
    await deliver(socket, received)
    expect(await runAnswering(context)).toEqual({ drafted: 1, failed: 0 })
    const [draft] = await db.select().from(inboundDrafts)
    expect(draft).toMatchObject({ outcome: 'auto' })
    const send = { kind: 'message' as const, conversationId: draft!.conversationId!, draftId: draft!.id, revision: 1, digest: draft!.draftDigest!,
      sendAt: new Date(now.getTime() + 61_000) }
    await db.transaction(transaction => checkAutomation(transaction, org, send))
    return { received, draft: draft!, send }
  }

  it('holds back the automatic answer once the person replied from their phone', async () => {
    const { socket } = await link()
    const { draft, send } = await answered(socket)
    advance(5_000)
    await deliver(socket, message('Rispondo io!', { fromMe: true }))
    await expect(db.transaction(transaction => checkAutomation(transaction, org, send))).rejects.toMatchObject({ code: 'guard_superseded' })
    expect(await db.transaction(transaction => recheckAutomation(transaction, org, draft.id, 'message', now))).toBe('guard_superseded')
  })

  it('sends no automatic answer whose 24 hours end between the claim and the request', async () => {
    const { socket } = await link()
    const { draft, send } = await answered(socket)
    advance(61_000)
    const answer = { ...submission(send.conversationId, draft.draftText!), sendAt: send.sendAt.toISOString() }
    const { message: queued } = await submitMessage(context, org, { ...answer, approvedVia: 'automation', draftId: draft.id })
    advance(1_000)
    // One second is left at the claim.
    await db.update(conversations).set({ lastInboundAt: new Date(now.getTime() - 24 * 60 * 60_000 + 1_000) }).where(eq(conversations.id, send.conversationId))
    const claimed = (await claimNextMessage(context))!
    expect(claimed.id).toBe(queued.id)
    advance(2_000)
    expect(await executeMessage(context, claimed)).toMatchObject({ kind: 'failed', code: 'outside_window' })
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'failed', errorCode: 'outside_window' })
    expect(socket.sent).toEqual([])
    // A person may still answer then.
    await submitMessage(context, org, submission(send.conversationId, 'Rispondo io.'))
    expect(await runMessages(context)).toMatchObject({ sent: 1 })
  })

  it('sends no automatic answer whose 24 hours end while its claim is renewed', async () => {
    const { socket } = await link()
    const { draft, send } = await answered(socket)
    advance(61_000)
    const answer = { ...submission(send.conversationId, draft.draftText!), sendAt: send.sendAt.toISOString() }
    const { message: queued } = await submitMessage(context, org, { ...answer, approvedVia: 'automation', draftId: draft.id })
    advance(1_000)
    await db.update(conversations).set({ lastInboundAt: new Date(now.getTime() - 24 * 60 * 60_000 + 1_000) }).where(eq(conversations.id, send.conversationId))
    const claimed = (await claimNextMessage(context))!
    // Another transaction holds the row; the clock runs on meanwhile.
    let sending: ReturnType<typeof executeMessage>
    await db.transaction(async transaction => {
      await transaction.select().from(outgoingMessages).where(eq(outgoingMessages.id, queued.id!)).for('update')
      sending = executeMessage(context, claimed)
      await vi.waitFor(async () => {
        const waiting = await db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
        expect(waiting.rows[0]!.count).toBeGreaterThan(0)
      })
      advance(2_000)
    })
    expect(await sending!).toMatchObject({ kind: 'failed', code: 'outside_window' })
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'failed', errorCode: 'outside_window' })
    expect(socket.sent).toEqual([])
  })

  it('sends no automatic answer whose 24 hours end while WhatsApp prepares it', async () => {
    const { socket } = await link()
    const { draft, send } = await answered(socket)
    advance(61_000)
    const answer = { ...submission(send.conversationId, draft.draftText!), sendAt: send.sendAt.toISOString() }
    await submitMessage(context, org, { ...answer, approvedVia: 'automation', draftId: draft.id })
    advance(1_000)
    await db.update(conversations).set({ lastInboundAt: new Date(now.getTime() - 24 * 60 * 60_000 + 1_000) }).where(eq(conversations.id, send.conversationId))
    let prepared = () => {}
    let asked = false
    const preparing = new Promise<void>((resolve) => { prepared = resolve })
    socket.preparing = { then: (...args: Parameters<Promise<void>['then']>) => { asked = true; return preparing.then(...args) } } as Promise<void>
    const sending = runMessages(context)
    await vi.waitFor(() => expect(asked).toBe(true))
    advance(2_000)
    prepared()
    await sending
    expect((await db.select().from(outgoingMessages))[0]).toMatchObject({ state: 'failed', errorCode: 'outside_window' })
    expect(socket.sent).toEqual([])
  })

  it('looks at the 24 hours once more after a file is uploaded', async () => {
    const { socket } = await link()
    const { id } = (await listChannels(context, org))[0]!
    const file = { name: 'menu.png', mimeType: 'image/png', bytes: png, width: 1, height: 1 }
    let open = true
    let uploaded = () => {}
    socket.uploading = new Promise<void>((resolve) => { uploaded = resolve })
    const send = () => links.send({ channel: { id, kind: 'whatsapp_linked', externalId: own }, token: '', recipientExternalId: phone, text: '', file, windowOpen: () => open })
    const sending = send()
    await vi.waitFor(() => expect(socket.uploads).toBe(1))
    open = false
    uploaded()
    expect(await sending).toMatchObject({ kind: 'failed', retryable: false, code: 'outside_window' })
    expect(socket.photos).toEqual([])
    open = true
    expect(await send()).toMatchObject({ kind: 'sent' })
    expect(socket.photos).toHaveLength(1)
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
    const server = createServer(toNodeHandler(createEngineApp(context, token)))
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

      const start = (body: unknown) => fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      expect((await start({})).status).toBe(201)
      for (const wrong of [{ phoneNumber: '0039 320' }, { phoneNumber: 'mario' }, { phoneNumber: own, extra: 1 }]) expect((await start(wrong)).status).toBe(400)
      const { link: typed } = await (await start({ phoneNumber: `+${own}` })).json() as { link: { id: string } }
      fake.last().events.qr('2@http')
      await links.idle()
      expect(await (await fetch(`${url}/${typed.id}`, { headers })).json()).toMatchObject({ link: { state: 'code', qr: null, code: 'ABCD2345' } })
    } finally {
      server.close()
    }
  })
})
