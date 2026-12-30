import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { recordAccess } from './access.js'
import { clock, recordEvent, type EngineContext } from './context.js'
import { openToken, sealToken } from './crypto/envelope.js'
import type { Executor } from './db/client.js'
import { channels, directMessages, outgoingMessages, whatsappLinkKeys } from './db/schema.js'
import { EngineError, notFound } from './errors.js'
import { errorFields, log } from './log.js'
import {
  linkedMessageId, linkedRecipientPattern, NumberRefusedError, WriteRefusedError, type BeforeWrite, type LinkAuthStore, type LinkCloseReason, type LinkedAccount, type LinkedChange, type LinkedMedia, type LinkedMessage, type LinkedReaction, type LinkedSocket,
  type LinkedStatus, type LinkedTransport, type LinkedUpload,
} from './platforms/whatsapp/linked.js'
import { byteLimit, exactLength } from './platforms/meta/media.js'
import { applyChanges, applyPersonReactions } from './message-changes.js'
import { settleRefused, windowEnded } from './messages.js'
import type { BlockPersonInput, BlockPersonOutcome, DeleteMessageInput, DeleteMessageOutcome, EditMessageInput, EditMessageOutcome, MediaDownloadInput, MediaDownloadResult, MessageReactionInput, MessageReactionOutcome, PersonAddressesInput, SendMessageInput, SendMessageOutcome } from './platforms/types.js'
import { changeChannelStatus, emitChannelStatus } from './webhooks.js'
import { conversationsWith } from './same-person.js'
import { applyStatuses, storeChange, storeOwnMessage } from './whatsapp.js'

// WhatsApp accounts linked by QR code or phone number (ADR 0007): the pairing a person
// watches, one live connection per linked channel, and what arrives on it.
// The engine runs once per database, so each session connects once.

type Channel = typeof channels.$inferSelect

/** How long a QR code can be scanned before the attempt is dropped. */
const defaultPairingMs = 3 * 60_000
/** A finished pairing can still be asked about for this long. */
const pairingMemoryMs = 10 * 60_000
const maxPendingPairings = 10
/** WhatsApp notifies the number a code is asked for: a tenant cannot have it done without end. */
const maxCodesPerHour = 10
const hourMs = 60 * 60_000
/** WhatsApp answers a request for a code within this long. */
const codeTimeoutMs = 20_000
const sendTimeoutMs = 30_000
const uploadTimeoutMs = 60_000
const downloadTimeoutMs = 5 * 60_000
/** The name, among the session's keys, of the secret that seals the references to received files. */
const mediaSecretName = 'media-secret'
const mediaKeyring = (secret: string) => ({ activeKeyId: mediaSecretName, keys: new Map([[mediaSecretName, Buffer.from(secret, 'base64')]]) })
/** A person is waiting for the answer to a reaction or a deletion. */
const reactTimeoutMs = 10_000
const maxBackoffMs = 5 * 60_000
/** A session that connected elsewhere is not fought for: it is tried again later. */
const replacedDelayMs = 5 * 60_000
/** Messages written this long before the link are the person's history, which the engine leaves alone. */
const historySlackMs = 60_000

/**
 * Has a transport write something to a person within `ms`. Once it is given up
 * on, or `mayLeave` says no, it can no longer be written, however long its
 * preparation still takes: who waits for it to be over (a block,
 * src/conversation-gate.ts) can go on. `rejected`: WhatsApp's server got it and
 * does not take it (`not_written` when only for now). `lost`: it was written, or may have been, and nobody said more.
 */
async function written(ms: number, write: (beforeWrite: BeforeWrite) => Promise<void>, mayLeave: () => boolean = () => true): Promise<{ kind: 'done' } | { kind: 'refused' | 'not_written' | 'rejected' | 'lost', detail: string }> {
  let state: 'refused' | 'not_written' | 'lost' = 'not_written'
  let over = false
  const beforeWrite = () => {
    if (over) throw new Error('Given up on before it was written')
    if (!mayLeave()) {
      state = 'refused'
      throw new Error('It may no longer leave')
    }
    state = 'lost'
  }
  try {
    await inTime(write(beforeWrite), ms)
    return { kind: 'done' }
  } catch (error) {
    over = true
    return { kind: error instanceof WriteRefusedError ? error.passing ? 'not_written' : 'rejected' : state, detail: error instanceof Error ? error.message : 'WhatsApp did not answer' }
  }
}

async function inTime<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('No answer from WhatsApp in time')), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

export type PairingState = 'starting' | 'qr' | 'code' | 'connected' | 'failed' | 'expired'
const waiting = (state: PairingState) => state === 'starting' || state === 'qr' || state === 'code'

/** With `phoneNumber` the owner types a code on that phone in place of scanning one: digits with the country code. */
export const pairingStartSchema = z.strictObject({ phoneNumber: z.string().regex(/^\+?[1-9]\d{7,14}$/).optional() })

export interface PairingView {
  id: string
  state: PairingState
  /** The text to draw as a QR code, while `state` is `qr`. It changes every few seconds. */
  qr: string | null
  /** The eight characters to type on the phone, while `state` is `code`. */
  code: string | null
  channelId: string | null
  error: 'number_linked_elsewhere' | 'number_refused' | 'connection_failed' | null
  expiresAt: string
}

export const keyContext = (channelId: string, name: string) => `whatsapp-link:${channelId}:${name}`

/**
 * A session's keys: in memory while the QR code waits to be scanned, then
 * sealed in the database under the channel it became. Writes run in order.
 */
export class SessionStore implements LinkAuthStore {
  private readonly cache = new Map<string, string | null>()
  private channelId: string | null
  private closed = false
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly context: EngineContext, channelId: string | null = null) {
    this.channelId = channelId
  }

  async get(name: string) {
    const cached = this.cache.get(name)
    if (cached !== undefined) return cached
    if (!this.channelId) return null
    const [row] = await this.context.db.select().from(whatsappLinkKeys)
      .where(and(eq(whatsappLinkKeys.channelId, this.channelId), eq(whatsappLinkKeys.name, name))).limit(1)
    const value = row ? openToken(this.context.keyring, row, keyContext(this.channelId, name)) : null
    // A write made while this read waited is newer.
    if (!this.cache.has(name)) this.cache.set(name, value)
    return this.cache.get(name)!
  }

  async set(entries: [string, string | null][]) {
    for (const [name, value] of entries) this.cache.set(name, value)
    await this.queue(async () => {
      if (this.channelId && !this.closed) await this.write(this.context.db, this.channelId, entries)
    })
  }

  /** Saves everything held in memory as the channel's session, replacing any earlier one. */
  async attach(executor: Executor, channelId: string) {
    await executor.delete(whatsappLinkKeys).where(eq(whatsappLinkKeys.channelId, channelId))
    await this.write(executor, channelId, [...this.cache])
  }

  /** After `attach` committed: later writes go to the database. */
  async attached(channelId: string) {
    this.channelId = channelId
    // Anything written while the transaction ran is saved again.
    await this.set([...this.cache])
  }

  /** No more writes; resolves once those under way finished. */
  async close() {
    this.closed = true
    await this.tail
  }

  private async queue(task: () => Promise<void>) {
    const run = this.tail.then(task)
    this.tail = run.catch(() => undefined)
    await run
  }

  private async write(executor: Executor, channelId: string, entries: [string, string | null][]) {
    for (const [name, value] of entries) {
      if (value === null) {
        await executor.delete(whatsappLinkKeys).where(and(eq(whatsappLinkKeys.channelId, channelId), eq(whatsappLinkKeys.name, name)))
        continue
      }
      const sealed = sealToken(this.context.keyring, value, keyContext(channelId, name))
      const values = { keyId: sealed.keyId, nonce: sealed.nonce, ciphertext: sealed.ciphertext, updatedAt: clock(this.context) }
      await executor.insert(whatsappLinkKeys).values({ channelId, name, ...values })
        .onConflictDoUpdate({ target: [whatsappLinkKeys.channelId, whatsappLinkKeys.name], set: values })
    }
  }
}

interface Connection {
  store: SessionStore
  channelId: string | null
  socket: LinkedSocket | null
  open: boolean
  stopped: boolean
  attempts: number
  /** Events of an earlier socket are ignored. */
  generation: number
  timer: NodeJS.Timeout | null
  /** What arrives is handled one at a time, in order. */
  work: Promise<unknown>
}

interface Pairing extends Omit<PairingView, 'expiresAt'> {
  organizationId: string
  /** The number a code is asked for, in digits; null with a QR code. */
  phone: string | null
  codeRequested: boolean
  expiresAt: Date
  connection: Connection
  timer: NodeJS.Timeout
}

export class WhatsAppLinks {
  private readonly pairings = new Map<string, Pairing>()
  private readonly connections = new Map<string, Connection>()
  /** When each tenant asked for a code, in the last hour. */
  private readonly codeRequests = new Map<string, number[]>()
  private stopped = false

  constructor(private readonly context: EngineContext, private readonly transport: LinkedTransport, private readonly options: { pairingMs?: number, sendMs?: number } = {}) {}

  /** Connects every linked channel; called once, when the engine starts. */
  async start() {
    const rows = await this.context.db.select({ id: channels.id }).from(channels)
      .where(and(eq(channels.kind, 'whatsapp_linked'), eq(channels.status, 'active')))
    for (const { id } of rows) {
      const connection = this.connection(new SessionStore(this.context, id), id)
      this.connections.set(id, connection)
      await this.connect(connection, null)
    }
  }

  async stop() {
    this.stopped = true
    for (const pairing of this.pairings.values()) clearTimeout(pairing.timer)
    const all = [...this.connections.values(), ...[...this.pairings.values()].map(pairing => pairing.connection)]
    this.pairings.clear()
    this.connections.clear()
    await Promise.all([...new Set(all)].map(async connection => {
      await this.drop(connection)
      await connection.work
      await connection.store.close()
    }))
  }

  /** Starts a new pairing, replacing the tenant's pending one: by QR code, or by a code typed on the phone with that number. */
  async startPairing(organizationId: string, input: z.infer<typeof pairingStartSchema> = {}): Promise<PairingView> {
    const phone = input.phoneNumber?.replace('+', '') ?? null
    if (phone) this.countCode(organizationId)
    for (const pairing of this.pairings.values()) {
      if (pairing.organizationId === organizationId && waiting(pairing.state)) await this.end(pairing, 'expired', null)
    }
    if ([...this.pairings.values()].filter(pairing => waiting(pairing.state)).length >= maxPendingPairings) {
      throw new EngineError(429, 'rate_limited', 'Too many WhatsApp links are waiting to be scanned; try again in a few minutes')
    }
    const lifetime = this.options.pairingMs ?? defaultPairingMs
    const connection = this.connection(new SessionStore(this.context), null)
    const pairing: Pairing = {
      id: randomUUID(), organizationId, phone, codeRequested: false, state: 'starting', qr: null, code: null, channelId: null, error: null,
      expiresAt: new Date(clock(this.context).getTime() + lifetime), connection,
      timer: setTimeout(() => void this.end(pairing, 'expired', null), lifetime),
    }
    pairing.timer.unref()
    this.pairings.set(pairing.id, pairing)
    await this.connect(connection, pairing)
    return view(pairing)
  }

  pairing(organizationId: string, id: string): PairingView {
    return view(this.find(organizationId, id))
  }

  async cancelPairing(organizationId: string, id: string) {
    const pairing = this.find(organizationId, id)
    if (waiting(pairing.state)) await this.end(pairing, 'expired', null)
    return { cancelled: true }
  }

  /** One text message, photo, video, sound or PDF from a linked account. */
  async send(input: SendMessageInput): Promise<SendMessageOutcome> {
    if (!linkedRecipientPattern.test(input.recipientExternalId)) {
      return { kind: 'failed', retryable: false, code: 'recipient_unknown', detail: 'Not a WhatsApp address' }
    }
    const connection = this.connections.get(input.channel.id)
    const socket = connection?.open ? connection.socket : null
    if (!socket) return { kind: 'failed', retryable: true, code: 'unreachable', detail: 'WhatsApp is not connected' }
    const messageId = linkedMessageId(input.outgoingId ?? randomUUID())
    let upload: LinkedUpload | null = null
    if (input.file) {
      try {
        upload = await inTime(socket.upload(input.file), uploadTimeoutMs)
      } catch (error) {
        // Nothing was sent yet: an upload alone reaches nobody.
        return { kind: 'failed', retryable: true, code: 'photo_upload_failed', detail: error instanceof Error ? error.message : 'Upload failed' }
      }
    }
    // An upload, and WhatsApp's own lookups after it, may take minutes: the window is looked at as the message is written.
    const outcome = await written(this.options.sendMs ?? sendTimeoutMs, beforeWrite => upload ? upload.deliver(input.recipientExternalId, messageId, beforeWrite)
      : socket.send(input.recipientExternalId, input.text, messageId, beforeWrite, input.quoted), () => input.windowOpen?.() !== false)
    if (outcome.kind === 'refused') return { kind: 'failed', retryable: false, code: 'outside_window', detail: windowEnded }
    if (outcome.kind === 'not_written') return { kind: 'failed', retryable: true, code: 'unreachable', detail: outcome.detail }
    if (outcome.kind === 'rejected') return { kind: 'failed', retryable: false, code: 'rejected', detail: outcome.detail }
    // It may have left: never sent again by itself.
    if (outcome.kind === 'lost') return { kind: 'uncertain', code: 'response_lost', detail: outcome.detail }
    if (input.readExternalIds?.length) await socket.markRead(input.recipientExternalId, input.readExternalIds).catch(() => undefined)
    return { kind: 'sent', externalId: messageId }
  }

  /** A linked account's reaction to a message. */
  async react(input: MessageReactionInput): Promise<MessageReactionOutcome> {
    return this.act(input, (socket, beforeWrite) => socket.react(input.recipientExternalId, input.messageExternalId, input.reaction, beforeWrite))
  }

  /** Deletes for everyone a message the linked account sent. */
  async revoke(input: DeleteMessageInput): Promise<DeleteMessageOutcome> {
    return this.act(input, (socket, beforeWrite) => socket.revoke(input.recipientExternalId, input.messageExternalId, beforeWrite))
  }

  /** Changes what a text the linked account sent says. */
  async edit(input: EditMessageInput): Promise<EditMessageOutcome> {
    return this.act(input, (socket, beforeWrite) => socket.edit(input.recipientExternalId, input.messageExternalId, input.text, beforeWrite))
  }

  /** Blocks a person on the linked account, or takes it back. */
  async block(input: BlockPersonInput): Promise<BlockPersonOutcome> {
    return this.act(input, (socket, beforeWrite) => socket.block(input.recipientExternalId, input.blocked, beforeWrite))
  }

  /** The person's other address, from WhatsApp's own list of who is who. Not connected, nothing can be done to them either. */
  async addresses(input: PersonAddressesInput): Promise<string[]> {
    const connection = this.connections.get(input.channel.id)
    if (!connection?.open || !connection.socket || !linkedRecipientPattern.test(input.recipientExternalId)) return []
    return inTime(connection.socket.addresses(input.recipientExternalId), reactTimeoutMs)
  }

  /** What changes nothing when done twice, so it can be asked again also when nobody knows whether it was done. */
  private async act(input: Pick<MessageReactionInput, 'channel' | 'recipientExternalId'>, action: (socket: LinkedSocket, beforeWrite: BeforeWrite) => Promise<void>): Promise<MessageReactionOutcome> {
    if (!linkedRecipientPattern.test(input.recipientExternalId)) {
      return { kind: 'failed', retryable: false, code: 'recipient_unknown', detail: 'Not a WhatsApp address' }
    }
    const connection = this.connections.get(input.channel.id)
    const socket = connection?.open ? connection.socket : null
    if (!socket) return { kind: 'failed', retryable: true, code: 'unreachable', detail: 'WhatsApp is not connected' }
    const outcome = await written(reactTimeoutMs, beforeWrite => action(socket, beforeWrite))
    if (outcome.kind === 'done') return outcome
    // Written, and nobody said more: it may stand.
    if (outcome.kind === 'lost') return { kind: 'uncertain', code: 'response_lost', detail: outcome.detail }
    const rejected = outcome.kind === 'rejected'
    return { kind: 'failed', retryable: !rejected, code: rejected ? 'rejected' : 'unreachable', detail: outcome.detail }
  }

  /** A message's file, read from WhatsApp on request: the engine keeps only where it is and its key, sealed. */
  async download(input: MediaDownloadInput): Promise<MediaDownloadResult> {
    const connection = this.connections.get(input.channel.id)
    const socket = connection?.open ? connection.socket : null
    if (!connection || !socket) throw new EngineError(503, 'platform_unavailable', 'WhatsApp is not connected; try again', undefined, 60)
    const media = await this.openMedia(connection.store, input.linkedMedia, input.messageExternalId)
    if (!media) return { kind: 'unavailable', reason: 'gone' }
    const sizeBytes = media.sizeBytes ?? null
    if (sizeBytes !== null && sizeBytes > input.maxBytes) return { kind: 'unavailable', reason: 'too_large' }
    let body
    try {
      body = await socket.download(media, AbortSignal.timeout(downloadTimeoutMs))
    } catch (error) {
      log('warn', 'whatsapp file not read', { channelId: input.channel.id, ...errorFields(error) })
      throw new EngineError(503, 'platform_unavailable', 'WhatsApp did not hand over the file; try again', undefined, 60)
    }
    if (!body) return { kind: 'unavailable', reason: 'gone' }
    return { kind: 'ok', mimeType: media.mimeType, sizeBytes, body: body.pipeThrough(sizeBytes === null ? byteLimit(input.maxBytes) : exactLength(sizeBytes)) }
  }

  /**
   * The reference to a message's file, sealed with a secret of the session's
   * own: it is kept with the session's keys, so it is sealed again with them
   * when the token key changes, and unlinking the account leaves nothing that
   * opens the files.
   */
  private async sealMedia(store: SessionStore, media: LinkedMedia, messageExternalId: string) {
    let secret = await store.get(mediaSecretName)
    if (!secret) {
      secret = randomBytes(32).toString('base64')
      await store.set([[mediaSecretName, secret]])
    }
    const sealed = sealToken(mediaKeyring(secret), JSON.stringify(media), `linked-media:${messageExternalId}`)
    return `${sealed.nonce.toString('base64')}.${sealed.ciphertext.toString('base64')}`
  }

  private async openMedia(store: SessionStore, sealed: string | undefined, messageExternalId: string | undefined): Promise<LinkedMedia | null> {
    const secret = await store.get(mediaSecretName)
    const [nonce, ciphertext] = sealed?.split('.') ?? []
    if (!secret || !nonce || !ciphertext || !messageExternalId) return null
    try {
      return JSON.parse(openToken(mediaKeyring(secret), { keyId: mediaSecretName, nonce: Buffer.from(nonce, 'base64'), ciphertext: Buffer.from(ciphertext, 'base64') },
        `linked-media:${messageExternalId}`)) as LinkedMedia
    } catch {
      // Sealed for a session that has since been linked again.
      return null
    }
  }

  /** A channel was disconnected or erased: the device is removed from the account and its session forgotten. */
  async unlink(channelId: string) {
    const connection = this.connections.get(channelId)
    this.connections.delete(channelId)
    if (connection) {
      connection.stopped = true
      await connection.store.close()
      await connection.socket?.logout().catch((error: unknown) => log('warn', 'whatsapp logout failed; remove the device on the phone', { channelId, ...errorFields(error) }))
      await this.drop(connection)
    }
    await this.context.db.delete(whatsappLinkKeys).where(eq(whatsappLinkKeys.channelId, channelId))
  }

  /** Resolves once everything received so far has been handled. */
  async idle() {
    await Promise.all([...this.connections.values(), ...[...this.pairings.values()].map(pairing => pairing.connection)].map(connection => connection.work))
  }

  private find(organizationId: string, id: string) {
    const pairing = this.pairings.get(id)
    if (!pairing || pairing.organizationId !== organizationId) throw notFound('WhatsApp link')
    return pairing
  }

  private connection(store: SessionStore, channelId: string | null): Connection {
    return { store, channelId, socket: null, open: false, stopped: false, attempts: 0, generation: 0, timer: null, work: Promise.resolve() }
  }

  private async connect(connection: Connection, pairing: Pairing | null) {
    if (this.stopped || connection.stopped) return
    const generation = ++connection.generation
    const current = () => connection.generation === generation && !connection.stopped && !this.stopped
    const then = (task: () => Promise<void>) => {
      if (!current()) return
      connection.work = connection.work.then(task).catch((error: unknown) => {
        log('error', 'whatsapp link event failed', { channelId: connection.channelId, ...errorFields(error) })
      })
    }
    try {
      const socket = await this.transport(connection.store, {
        qr: code => {
          if (!current() || !pairing || connection.channelId) return
          if (pairing.phone) then(() => this.askCode(connection, pairing, pairing.phone!))
          else Object.assign(pairing, { state: 'qr', qr: code })
        },
        open: account => then(() => this.opened(connection, pairing, account)),
        closed: reason => then(() => this.closed(connection, pairing, reason)),
        messages: found => then(() => this.received(connection, found)),
        statuses: found => then(() => this.reported(connection, found)),
        changes: found => then(() => this.changed(connection, found)),
        reactions: found => then(() => this.reacted(connection, found)),
      })
      if (!current()) {
        await socket.close().catch(() => undefined)
        return
      }
      connection.socket = socket
    } catch (error) {
      log('warn', 'whatsapp connection failed', { channelId: connection.channelId, ...errorFields(error) })
      if (connection.channelId) this.retry(connection, null, backoff(connection))
      else if (pairing) await this.end(pairing, 'failed', 'connection_failed')
    }
  }

  private countCode(organizationId: string) {
    const now = clock(this.context).getTime()
    for (const [id, times] of this.codeRequests) if (now - times.at(-1)! >= hourMs) this.codeRequests.delete(id)
    const recent = (this.codeRequests.get(organizationId) ?? []).filter(time => now - time < hourMs)
    if (recent.length >= maxCodesPerHour) throw new EngineError(429, 'rate_limited', 'Too many WhatsApp codes were asked for; try again in an hour')
    this.codeRequests.set(organizationId, [...recent, now])
  }

  /**
   * WhatsApp is ready to link once it gives a first QR code: the code to type
   * is asked for in its place, once. When its QR codes run out WhatsApp
   * closes the connection, which ends this pairing too.
   */
  private async askCode(connection: Connection, pairing: Pairing, phone: string) {
    if (pairing.codeRequested || !connection.socket) return
    pairing.codeRequested = true
    let code
    try {
      code = await inTime(connection.socket.requestCode(phone), codeTimeoutMs)
    } catch (error) {
      log('warn', 'whatsapp gave no code', errorFields(error))
      await this.end(pairing, 'failed', error instanceof NumberRefusedError ? 'number_refused' : 'connection_failed')
      return
    }
    if (pairing.state === 'starting') Object.assign(pairing, { state: 'code', code })
  }

  private retry(connection: Connection, pairing: Pairing | null, delayMs: number) {
    if (this.stopped || connection.stopped) return
    if (connection.timer) clearTimeout(connection.timer)
    connection.timer = setTimeout(() => void this.connect(connection, pairing), delayMs)
    connection.timer.unref()
  }

  private async closed(connection: Connection, pairing: Pairing | null, reason: LinkCloseReason) {
    connection.open = false
    connection.socket = null
    if (reason === 'restart') {
      this.retry(connection, pairing, 0)
      return
    }
    if (!connection.channelId) {
      // The QR codes or the time to type one ran out, or WhatsApp refused the attempt.
      const shown = pairing?.state === 'qr' || pairing?.state === 'code'
      if (pairing) await this.end(pairing, shown ? 'expired' : 'failed', shown ? null : 'connection_failed')
      return
    }
    const channelId = connection.channelId
    if (reason === 'logged_out') {
      connection.stopped = true
      this.connections.delete(channelId)
      await connection.store.close()
      await this.context.db.transaction(async transaction => {
        const [channel] = await transaction.select().from(channels).where(eq(channels.id, channelId)).for('update').limit(1)
        if (!channel || channel.status !== 'active') return
        await changeChannelStatus(transaction, channelId, 'needs_reauth', 'logged_out', clock(this.context))
        await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'channel.needs_reauth', channelId, detail: { reason: 'logged_out' } })
        await transaction.delete(whatsappLinkKeys).where(eq(whatsappLinkKeys.channelId, channelId))
      })
      log('warn', 'whatsapp device was removed; scan a new QR code', { channelId })
      return
    }
    this.retry(connection, null, reason === 'replaced' ? replacedDelayMs : backoff(connection))
  }

  private async opened(connection: Connection, pairing: Pairing | null, account: LinkedAccount) {
    connection.attempts = 0
    if (connection.channelId) {
      connection.open = true
      log('info', 'whatsapp connected', { channelId: connection.channelId })
      return
    }
    if (!pairing) return
    const channelId = await this.createChannel(pairing.organizationId, connection.store, account)
    if (!channelId) {
      await connection.socket?.logout().catch(() => undefined)
      await this.end(pairing, 'failed', 'number_linked_elsewhere')
      return
    }
    const previous = this.connections.get(channelId)
    if (previous) await this.drop(previous)
    await connection.store.attached(channelId)
    connection.channelId = channelId
    connection.open = true
    this.connections.set(channelId, connection)
    clearTimeout(pairing.timer)
    Object.assign(pairing, { state: 'connected', qr: null, code: null, channelId })
    setTimeout(() => this.pairings.delete(pairing.id), pairingMemoryMs).unref()
    log('info', 'whatsapp linked', { channelId })
  }

  /** The tenant's channel for the account, new or linked again; null when another tenant has it linked. */
  private async createChannel(organizationId: string, store: SessionStore, account: LinkedAccount) {
    const name = (account.name ? `${account.name} (+${account.phone})` : `+${account.phone}`).slice(0, 200)
    return this.context.db.transaction(async transaction => {
      const now = clock(this.context)
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`whatsapp-link:${account.phone}`}, 0))`)
      const [elsewhere] = await transaction.select({ id: channels.id }).from(channels).where(and(eq(channels.kind, 'whatsapp_linked'),
        eq(channels.externalId, account.phone), ne(channels.status, 'disabled'), ne(channels.organizationId, organizationId))).limit(1)
      if (elsewhere) return null
      const [existing] = await transaction.select().from(channels).where(and(eq(channels.kind, 'whatsapp_linked'),
        eq(channels.externalId, account.phone), eq(channels.organizationId, organizationId)))
        .orderBy(sql`${channels.status} = 'disabled'`).limit(1).for('update')
      const [channel] = existing
        ? await transaction.update(channels).set({ name, status: 'active', refusedScopes: [], updatedAt: now,
          // Linked again after a disconnect: what came in between is history.
          ...(existing.status === 'disabled' ? { createdAt: now } : {}) }).where(eq(channels.id, existing.id)).returning()
        : await transaction.insert(channels).values({ organizationId, platform: 'whatsapp', kind: 'whatsapp_linked', externalId: account.phone, name,
          createdAt: now, updatedAt: now }).returning()
      await emitChannelStatus(transaction, channel!, existing?.status ?? null, existing ? 'reconnected' : 'connected', now)
      // A linked device has no expiry date to watch.
      await recordAccess(transaction, channel!.id, { expiresAt: null, dataAccessExpiresAt: null }, now)
      await store.attach(transaction, channel!.id)
      await recordEvent(transaction, { organizationId, kind: 'channel.whatsapp_linked', channelId: channel!.id })
      return channel!.id
    })
  }

  private async channelOf(connection: Connection): Promise<Channel | null> {
    if (!connection.channelId) return null
    const [channel] = await this.context.db.select().from(channels).where(eq(channels.id, connection.channelId)).limit(1)
    return channel?.status === 'active' ? channel : null
  }

  private async received(connection: Connection, found: LinkedMessage[]) {
    const channel = await this.channelOf(connection)
    if (!channel) return
    const recent: LinkedMessage[] = []
    // Copies last: what each is a copy of is then known.
    for (const { media, copyOf, ...message } of [...found.filter(message => !message.copyOf), ...found.filter(message => message.copyOf)]) {
      if (message.sentAt.getTime() < channel.createdAt.getTime() - historySlackMs) continue
      if (copyOf && await this.isCopy(channel.id, message, copyOf, recent)) continue
      recent.push({ ...message, ...(media ? { linkedMedia: await this.sealMedia(connection.store, media, message.externalId) } : {}) })
    }
    const inbound = recent.filter(message => !message.fromMe)
    if (inbound.length) {
      await storeChange(this.context, channel, { businessAccountId: '', phoneNumberId: channel.externalId, messages: inbound, statuses: [] })
    }
    for (const message of recent.filter(message => message.fromMe)) await storeOwnMessage(this.context, channel, message)
  }

  /**
   * Whether `message` can be left out as a copy of `original`. Its sender wrote
   * that mark, so it counts only when nothing is lost: the other is there (stored,
   * or in `recent`), with the same person, by the same side, a photo or video as this
   * one, and this one has no words of its own.
   */
  private async isCopy(channelId: string, message: LinkedMessage, original: string, recent: LinkedMessage[]) {
    const kind = message.attachments[0]?.type
    if (message.attachments.length !== 1 || (kind !== 'image' && kind !== 'video')) return false
    const same = (other: { text: string, attachments: { type: string }[] }) => other.attachments[0]?.type === kind && (!message.text || message.text === other.text)
    const { userId, phone } = message.customer
    const arrived = recent.find(({ externalId, fromMe, customer }) => externalId === original && fromMe === message.fromMe
      && ((userId !== null && customer.userId === userId) || (phone !== null && customer.phone === phone)))
    if (arrived) return same(arrived)
    const theirs = await conversationsWith(this.context.db, channelId, message.customer)
    if (!theirs.length) return false
    const [stored] = await this.context.db.select({ text: directMessages.text, attachments: directMessages.attachments }).from(directMessages)
      .where(and(eq(directMessages.channelId, channelId), eq(directMessages.externalId, original), inArray(directMessages.conversationId, theirs),
        eq(directMessages.direction, message.fromMe ? 'out' : 'in'))).limit(1)
    return stored ? same(stored) : false
  }

  private async reported(connection: Connection, found: LinkedStatus[]) {
    const channel = await this.channelOf(connection)
    if (!channel) return
    // What the person's phone says can come before the send is recorded, or tell the fate of one that is uncertain.
    const open = await this.context.db.select({ id: outgoingMessages.id, state: outgoingMessages.state }).from(outgoingMessages)
      .where(and(eq(outgoingMessages.channelId, channel.id), inArray(outgoingMessages.state, ['sending', 'uncertain']), isNull(outgoingMessages.platformMessageId)))
    const byMessage = new Map(open.map(message => [linkedMessageId(message.id), message]))
    // A linked account hears `failed` only from WhatsApp's server, which did not take the message: never that it went out.
    // Of one being sent it is the answer that send waits for; of one given up on it settles what became of it.
    const refused = found.flatMap(status => status.status === 'failed' ? byMessage.get(status.externalId) ?? [] : [])
    const told = found.filter(status => status.status !== 'failed' || !byMessage.has(status.externalId))
    await applyStatuses(this.context, channel, told.map(status => ({ ...status, outgoingId: byMessage.get(status.externalId)?.id ?? null,
      errorCode: status.status === 'failed' ? 'delivery_failed' : null })))
    for (const message of refused) if (message.state === 'uncertain') await settleRefused(this.context, message.id)
  }

  private async changed(connection: Connection, found: LinkedChange[]) {
    const channel = await this.channelOf(connection)
    if (channel) await applyChanges(this.context, channel, found)
  }

  private async reacted(connection: Connection, found: LinkedReaction[]) {
    const channel = await this.channelOf(connection)
    if (channel) await applyPersonReactions(this.context, channel, found)
  }

  private async drop(connection: Connection) {
    connection.stopped = true
    connection.open = false
    if (connection.timer) clearTimeout(connection.timer)
    const socket = connection.socket
    connection.socket = null
    await socket?.close().catch(() => undefined)
  }

  private async end(pairing: Pairing, state: 'failed' | 'expired', error: PairingView['error']) {
    if (!waiting(pairing.state)) return
    clearTimeout(pairing.timer)
    Object.assign(pairing, { state, qr: null, code: null, error })
    setTimeout(() => this.pairings.delete(pairing.id), pairingMemoryMs).unref()
    await this.drop(pairing.connection)
  }
}

function backoff(connection: Connection) {
  return Math.min(maxBackoffMs, 2_000 * 2 ** Math.min(connection.attempts++, 10))
}

function view(pairing: Pairing): PairingView {
  return { id: pairing.id, state: pairing.state, qr: pairing.qr, code: pairing.code, channelId: pairing.channelId, error: pairing.error, expiresAt: pairing.expiresAt.toISOString() }
}
