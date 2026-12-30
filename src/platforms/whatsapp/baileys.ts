import { Readable } from 'node:stream'
import makeWASocket, {
  BufferJSON, DisconnectReason, downloadContentFromMessage, generateMessageIDV2, generateWAMessage, getContentType, initAuthCreds, isJidGroup, isJidNewsletter, isLidUser, isPnUser, jidDecode, jidNormalizedUser,
  makeCacheableSignalKeyStore, normalizeMessageContent, prepareWAMessageMedia, proto, toNumber, WAMessageStatus, WAMessageStubType, type AuthenticationCreds, type SignalDataSet,
  type AnyMessageContent, type BinaryNode, type SignalDataTypeMap, type SignalKeyStore, type WAMessage, type WASocket,
} from 'baileys'
import type { DeliveryStatus, MessageAttachment } from '../../db/schema.js'
import { errorFields, log } from '../../log.js'
import { contactsAttachment, placeAttachment, vcardPhones } from '../message-labels.js'
import { emojiOf, type MessageFile, type QuotedMessage } from '../types.js'
import { linkedMediaId, NumberRefusedError, WriteRefusedError, type BeforeWrite, type LinkAuthStore, type LinkCloseReason, type LinkedChange, type LinkedMedia, type LinkedMessage, type LinkedReaction, type LinkedStatus, type LinkedTransport } from './linked.js'

// The linked-device protocol, through Baileys. It is not an official WhatsApp
// API (ADR 0007). Everything received here is untrusted third-party content.

const maxTextLength = 5_000
/** Longer than anything waits for a message to be taken (src/whatsapp-links.ts), its preparation included: only so that nothing listens for ever. */
const answerTimeoutMs = 5 * 60_000
const maxNameLength = 200
/** Sent texts kept so WhatsApp can ask for one again when the other phone could not decrypt it. */
const maxRemembered = 200

/** A file as Baileys takes it. A sound goes as one, not as a voice message (`ptt`), which WhatsApp's apps expect in Opus. */
function uploadContent({ bytes, mimeType, name }: MessageFile) {
  if (mimeType === 'application/pdf') return { document: bytes, fileName: name }
  if (mimeType.startsWith('audio/')) return { audio: bytes }
  return mimeType.startsWith('video/') ? { video: bytes } : { image: bytes }
}

/** Baileys logs keys and message contents at its lower levels: none of it is kept. */
const quiet = {
  level: 'silent',
  child: () => quiet,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const encode = (value: unknown) => JSON.stringify(value, BufferJSON.replacer)
const decode = (value: string): unknown => JSON.parse(value, BufferJSON.reviver)

async function authState(store: LinkAuthStore) {
  const saved = await store.get('creds')
  const creds = saved ? decode(saved) as AuthenticationCreds : initAuthCreds()
  const keys: SignalKeyStore = {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const found: Record<string, SignalDataTypeMap[T]> = {}
      for (const id of ids) {
        const raw = await store.get(`${type}:${id}`)
        if (!raw) continue
        const value = decode(raw)
        found[id] = (type === 'app-state-sync-key'
          ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>) : value) as SignalDataTypeMap[T]
      }
      return found
    },
    async set(data: SignalDataSet) {
      await store.set(Object.entries(data).flatMap(([type, values]) => Object.entries(values ?? {})
        .map(([id, value]): [string, string | null] => [`${type}:${id}`, value ? encode(value) : null])))
    },
  }
  return { creds, keys, saveCreds: () => store.set([['creds', encode(creds)]]) }
}

const clip = (value: string, length: number) => Array.from(value).slice(0, length).join('').trim()

interface MediaFields { directPath?: string | null, mediaKey?: Uint8Array | null, mimetype?: string | null, fileLength?: Parameters<typeof toNumber>[0] }

/** Where a file is and the key that opens it, as the sender's phone wrote them; null for one that cannot be read. */
function mediaReference(type: LinkedMedia['type'], fields: MediaFields): LinkedMedia | null {
  const { directPath, mediaKey } = fields
  // Written by the sender: plain ASCII without what JSON escapes, so the sealed reference always fits its column.
  if (!directPath || !/^\/[!#-[\]-~]{1,1999}$/.test(directPath) || mediaKey?.length !== 32) return null
  const mimeType = /^[\w.+-]{1,100}\/[\w.+-]{1,100}(?=;|$)/.exec(fields.mimetype ?? '')?.[0] ?? 'application/octet-stream'
  const sizeBytes = (type === 'video' || type === 'audio') && fields.fileLength ? toNumber(fields.fileLength) : 0
  return { type, directPath, mediaKey: Buffer.from(mediaKey).toString('base64'), mimeType, ...(Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? { sizeBytes } : {}) }
}

/** Whether the sender let it be opened once: only their kind is shown, as WhatsApp's own linked devices do. */
function viewOnce(message: WAMessage['message']) {
  const content = normalizeMessageContent(message)
  return Boolean(message?.viewOnceMessage || message?.viewOnceMessageV2 || message?.viewOnceMessageV2Extension
    || message?.ephemeralMessage?.message?.viewOnceMessage || message?.ephemeralMessage?.message?.viewOnceMessageV2
    || content?.imageMessage?.viewOnce || content?.videoMessage?.viewOnce || content?.audioMessage?.viewOnce)
}

const { AssociationType } = proto.MessageAssociation
/** The same photo or video again, larger or in another format: WhatsApp's apps show one of the two. */
const copies: ReadonlySet<number> = new Set([AssociationType.HD_IMAGE_DUAL_UPLOAD, AssociationType.HD_VIDEO_DUAL_UPLOAD, AssociationType.HEVC_VIDEO_DUAL_UPLOAD, AssociationType.AV1_VIDEO_DUAL_UPLOAD,
  AssociationType.STREAMED_HD_VIDEO_DUAL_UPLOAD, AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD, AssociationType.ORIGINAL_VIDEO_DUAL_UPLOAD, AssociationType.ORIGINAL_IMAGE_DUAL_UPLOAD])

/** The ID of the photo or video this is a copy of; none for a message of its own. The mark is beside the photo, or on what wraps it. */
function copiedId(message: WAMessage['message']) {
  const association = normalizeMessageContent(message)?.messageContextInfo?.messageAssociation ?? message?.messageContextInfo?.messageAssociation
  return association?.associationType && copies.has(association.associationType) ? association.parentMessageKey?.id || null : null
}

/** A message that says nothing by itself: a reaction, a vote, a key exchange, the heading of an album (its photos follow, each a message) or a pinned message. */
const silent = (content: proto.IMessage) => Boolean(content.protocolMessage || content.reactionMessage || content.encReactionMessage || content.pollUpdateMessage
  || content.albumMessage || content.pinInChatMessage || content.keepInChatMessage)

/** A poll, an event or an invitation to a group: only its words are read, and it is answered on the phone. */
function namedKind(content: proto.IMessage): MessageAttachment | null {
  const poll = content.pollCreationMessage ?? content.pollCreationMessageV2 ?? content.pollCreationMessageV3
  const named = (type: string, name: string | null | undefined) => ({ type, ...(name?.trim() ? { name: clip(name, maxNameLength) } : {}) })
  if (poll) {
    const options = (poll.options ?? []).map(option => option.optionName?.trim()).filter(Boolean).join(' / ')
    return named('poll', [poll.name, options && `(${options})`].filter(Boolean).join(' '))
  }
  if (content.eventMessage) return named('event', content.eventMessage.name)
  if (content.groupInviteMessage) return named('group_invite', content.groupInviteMessage.groupName)
  return null
}

/** The text and the kinds of anything else in a message; null for what is not a message to the person (reactions, edits, key exchanges). */
export function messageContent(message: WAMessage['message']): { text: string, attachments: MessageAttachment[], media?: LinkedMedia } | null {
  const content = normalizeMessageContent(message)
  if (!content || silent(content)) return null
  const text = content.conversation ?? content.extendedTextMessage?.text ?? content.imageMessage?.caption ?? content.videoMessage?.caption
    ?? content.documentMessage?.caption ?? ''
  const attachments: MessageAttachment[] = []
  const readable = !viewOnce(message)
  let media: LinkedMedia | undefined
  // A message carries one file at most.
  const attach = (type: string, kind: LinkedMedia['type'], fields: MediaFields, name?: string | null) => {
    const found = readable && !media ? mediaReference(kind, fields) : null
    if (found) media = found
    attachments.push({ type, ...(name ? { name: clip(name, maxNameLength) } : {}), ...(found ? { mediaId: linkedMediaId, mimeType: found.mimeType } : {}) })
  }
  if (content.imageMessage) attach('image', 'image', content.imageMessage)
  if (content.videoMessage) attach('video', 'video', content.videoMessage)
  else if (content.ptvMessage) attach('video', 'video', content.ptvMessage)
  if (content.audioMessage) attach('audio', 'audio', content.audioMessage)
  if (content.documentMessage) attach('file', 'document', content.documentMessage, content.documentMessage.fileName)
  if (content.stickerMessage) attach('sticker', 'sticker', content.stickerMessage)
  // A live location says where the person was when they began to share it.
  const place = content.locationMessage ?? content.liveLocationMessage
  if (place) attachments.push(placeAttachment({ ...'name' in place ? { name: place.name, address: place.address } : {}, latitude: place.degreesLatitude, longitude: place.degreesLongitude }))
  const contacts = content.contactMessage ? [content.contactMessage] : content.contactsArrayMessage?.contacts
  if (contacts) attachments.push(contactsAttachment(contacts.map(contact => ({ name: contact.displayName, phones: vcardPhones(contact.vcard) }))))
  // An animated sticker is no picture a page can show: its kind only.
  if (content.lottieStickerMessage) attachments.push({ type: 'sticker' })
  const other = namedKind(content)
  if (other) attachments.push(other)
  // Anything unrecognised is shown as such, and flags the message for a person.
  if (!text && !attachments.length) attachments.push({ type: 'unsupported' })
  return { text: clip(text, maxTextLength), attachments, ...(media ? { media } : {}) }
}

/** Who a one-to-one chat is with; null for groups, statuses, channels and the account's chat with itself. */
function chatWith({ remoteJid, remoteJidAlt }: WAMessage['key'], ownUsers: ReadonlySet<string>) {
  if (!remoteJid) return null
  const addresses = [remoteJid, remoteJidAlt].filter((value): value is string => Boolean(value)).map(value => jidNormalizedUser(value))
  const phoneAddress = addresses.find(value => isPnUser(value))
  const privateAddress = addresses.find(value => isLidUser(value))
  if (!isPnUser(remoteJid) && !isLidUser(remoteJid)) return null
  if (addresses.some(value => ownUsers.has(jidDecode(value)?.user ?? ''))) return null
  return { userId: privateAddress ?? null, phone: phoneAddress ? jidDecode(phoneAddress)?.user ?? null : null }
}

const captioned = new Set(['image', 'video', 'file'])

/** An edit or a deletion of an earlier message, which arrives as an update of it; null for any other update. */
export function linkedChange({ key, update }: { key: WAMessage['key'], update: Partial<WAMessage> }, ownUsers: ReadonlySet<string>): LinkedChange | null {
  const customer = key.id ? chatWith(key, ownUsers) : null
  if (!customer) return null
  const change = { externalId: key.id!, fromMe: Boolean(key.fromMe), customer: { ...customer, name: null, username: null } }
  if (update.messageStubType === WAMessageStubType.REVOKE) return { ...change, text: null }
  // Only the words of a message can be edited: a photo's caption, never the photo.
  const content = update.message?.editedMessage ? messageContent(update.message) : null
  return content?.attachments.every(item => captioned.has(item.type)) ? { ...change, text: content.text } : null
}

/** A reaction of the person's to a message; null for one of the account's own. An empty text is how WhatsApp takes one away. */
export function linkedReaction({ key, reaction }: { key: WAMessage['key'], reaction: proto.IReaction }, ownUsers: ReadonlySet<string>): LinkedReaction | null {
  // `key` is the message's, `reaction.key` that of the reaction itself: who sent it, and in which chat.
  const customer = key.id && reaction.key && !reaction.key.fromMe ? chatWith(reaction.key, ownUsers) : null
  if (!customer) return null
  const emoji = emojiOf(reaction.text)
  return emoji || !reaction.text ? { externalId: key.id!, customer: { ...customer, name: null, username: null }, emoji } : null
}

/** The message an answer quotes, as WhatsApp's own apps carry it along: its words, or the kind of its file with the caption. */
export function quotedContent({ text, attachmentType }: Pick<QuotedMessage, 'text' | 'attachmentType'>): proto.IMessage {
  const caption = text ? { caption: text } : {}
  switch (attachmentType) {
    case 'image': return { imageMessage: caption }
    case 'video': return { videoMessage: caption }
    case 'file': return { documentMessage: caption }
    case 'audio': return { audioMessage: {} }
    case 'sticker': return { stickerMessage: {} }
    default: return { conversation: text }
  }
}

/** The ID of the message this one answers; none for an answer to a status, which is no message of the chat. */
function quotedId(message: WAMessage['message']) {
  const content = normalizeMessageContent(message)
  const type = getContentType(content)
  const part = type ? content?.[type] : null
  const context = part && typeof part === 'object' && 'contextInfo' in part ? part.contextInfo : null
  const id = context?.stanzaId
  return id && id.length <= 400 && context.remoteJid !== 'status@broadcast' ? id : null
}

/** A message of a one-to-one chat; null for the others. */
export function linkedMessage(message: WAMessage, ownUsers: ReadonlySet<string>): LinkedMessage | null {
  const { id, fromMe } = message.key
  const chat = chatWith(message.key, ownUsers)
  const content = id && chat ? messageContent(message.message) : null
  if (!id || !chat || !content) return null
  const seconds = toNumber(message.messageTimestamp)
  const quoted = quotedId(message.message)
  const copyOf = copiedId(message.message)
  return {
    externalId: id, fromMe: Boolean(fromMe), sentAt: seconds ? new Date(seconds * 1_000) : new Date(), ...content, ...(quoted ? { replyToExternalId: quoted } : {}), ...(copyOf ? { copyOf } : {}),
    customer: { ...chat, name: !fromMe && message.pushName ? clip(message.pushName, maxNameLength) : null, username: null },
  }
}

function deliveryStatus(status: number): DeliveryStatus | null {
  if (status === WAMessageStatus.ERROR) return 'failed'
  if (status === WAMessageStatus.SERVER_ACK) return 'sent'
  if (status === WAMessageStatus.DELIVERY_ACK) return 'delivered'
  if (status === WAMessageStatus.READ || status === WAMessageStatus.PLAYED) return 'read'
  return null
}

function closeReason(error: unknown): LinkCloseReason {
  const status = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
  if (status === DisconnectReason.restartRequired) return 'restart'
  if (status === DisconnectReason.loggedOut || status === DisconnectReason.forbidden || status === DisconnectReason.multideviceMismatch) return 'logged_out'
  if (status === DisconnectReason.connectionReplaced) return 'replaced'
  return 'lost'
}

const address = (recipient: string) => recipient.includes('@') ? recipient : `${recipient}@s.whatsapp.net`

/**
 * Sends to a person, with `beforeWrite` called as Baileys puts the finished
 * message on the wire. Before that it looks up the person's devices and keys,
 * which can take as long as WhatsApp does. The extra parts of a message are
 * the only thing of ours it reads after its last wait: none is given, and
 * their being read is the moment (tests/whatsapp-write.test.ts holds the
 * library to it). `socket.sendMessage` does not take them, so the message is
 * made here as it does.
 *
 * The library is done once the message is on the wire; this waits until
 * WhatsApp's server says that it took it. `edit`: the mark of a correction
 * (1) or of a deletion (7), whose answer the library itself never waits for.
 */
export async function relay(socket: Pick<WASocket, 'relayMessage' | 'ws'>, jid: string, message: proto.IMessage, messageId: string, beforeWrite: BeforeWrite, edit?: '1' | '7') {
  const answer = serverAnswer(socket, messageId)
  const moment = { length: 1, [Symbol.iterator]() {
    beforeWrite()
    return [][Symbol.iterator]()
  } } as unknown as BinaryNode[]
  try {
    await socket.relayMessage(jid, message, { messageId, additionalNodes: moment, ...(edit ? { additionalAttributes: { edit } } : {}) })
    await answer.taken
  } finally {
    answer.forget()
  }
}

/** Only WhatsApp's own number for a refusal is repeated: whatever else it wrote there may name somebody, and this is logged. */
const refusedBy = (code: string) => /^\d{1,5}$/.test(code) ? `WhatsApp refused it (${code})` : 'WhatsApp refused it'

/**
 * Blocks or unblocks. The library throws the same kind of error for a refusal of the server's as for a lost
 * connection: only a refusal carries the server's number as its `data`. Its words may name somebody and are dropped.
 */
export async function changeBlock(socket: Pick<WASocket, 'updateBlockStatus'>, jid: string, action: 'block' | 'unblock') {
  try {
    await socket.updateBlockStatus(jid, action)
  } catch (error) {
    const code = (error as { data?: unknown } | undefined)?.data
    if (typeof code === 'number') throw new WriteRefusedError(refusedBy(String(code)), code === 429 || code >= 500)
    throw error
  }
}

/** What WhatsApp's server says of a message, listened for from before it is written. */
function serverAnswer({ ws }: Pick<WASocket, 'ws'>, messageId: string) {
  const event = 'CB:ack,class:message'
  let forget = () => {}
  const taken = new Promise<void>((resolve, reject) => {
    const answered = ({ attrs }: BinaryNode) => {
      if (attrs.id !== messageId) return
      if (attrs.error) reject(new WriteRefusedError(refusedBy(attrs.error)))
      else resolve()
    }
    const closed = () => reject(new Error('The connection ended before WhatsApp answered'))
    const timer = setTimeout(() => reject(new Error('No answer from WhatsApp')), answerTimeoutMs)
    timer.unref()
    ws.on(event, answered)
    ws.on('close', closed)
    forget = () => {
      clearTimeout(timer)
      ws.off(event, answered)
      ws.off('close', closed)
    }
  })
  // Nobody waits for it when the message is not written after all.
  taken.catch(() => undefined)
  return { taken, forget }
}

export const baileysTransport: LinkedTransport = async (store, events) => {
  const { creds, keys, saveCreds } = await authState(store)
  const sent = new Map<string, proto.IMessage>()
  const socket = makeWASocket({
    auth: { creds, keys: makeCacheableSignalKeyStore(keys, quiet) },
    logger: quiet,
    // The phone keeps ringing: the linked device never shows the account as online.
    markOnlineOnConnect: false,
    // Past chats are never asked for: only messages from now on are handled.
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    emitOwnEvents: false,
    shouldIgnoreJid: jid => Boolean(isJidGroup(jid) || isJidNewsletter(jid) || jid.endsWith('@broadcast')),
    getMessage: async key => key.id ? sent.get(key.id) : undefined,
  })
  const ownUsers = () => new Set([socket.user?.id, (socket.user as { lid?: string } | undefined)?.lid]
    .map(value => jidDecode(value)?.user).filter((value): value is string => Boolean(value)))
  socket.ev.on('creds.update', () => void saveCreds().catch((error: unknown) => log('error', 'whatsapp session not saved', errorFields(error))))
  socket.ev.on('connection.update', update => {
    if (update.qr) events.qr(update.qr)
    if (update.connection === 'open') {
      const phone = jidDecode(socket.user?.id)?.user
      if (phone) events.open({ phone, name: socket.user?.name ?? null })
    }
    if (update.connection === 'close') events.closed(closeReason(update.lastDisconnect?.error))
  })
  socket.ev.on('messages.upsert', ({ messages }) => {
    const own = ownUsers()
    const found = messages.map(message => linkedMessage(message, own)).filter((value): value is LinkedMessage => value !== null)
    if (found.length) events.messages(found)
  })
  socket.ev.on('messages.reaction', updates => {
    const own = ownUsers()
    const reactions = updates.map(item => linkedReaction(item, own)).filter((value): value is LinkedReaction => value !== null)
    if (reactions.length) events.reactions(reactions)
  })
  socket.ev.on('messages.update', updates => {
    const statuses: LinkedStatus[] = []
    const own = ownUsers()
    const changes = updates.map(item => linkedChange(item, own)).filter((value): value is LinkedChange => value !== null)
    if (changes.length) events.changes(changes)
    for (const { key, update } of updates) {
      const status = key.fromMe && key.id && typeof update.status === 'number' ? deliveryStatus(update.status) : null
      if (status) statuses.push({ externalId: key.id!, status, at: new Date() })
    }
    if (statuses.length) events.statuses(statuses)
  })
  const remember = (messageId: string, message: proto.IMessage) => {
    sent.set(messageId, message)
    if (sent.size > maxRemembered) sent.delete(sent.keys().next().value!)
  }
  /** Sends it, and keeps it for a device that missed it and asks again: a text with its quote, a correction as the message of its own that it is. */
  const write = (jid: string, message: proto.IMessage, messageId: string, beforeWrite: BeforeWrite, edit?: '1' | '7') => relay(socket, jid, message, messageId, () => {
    beforeWrite()
    remember(messageId, message)
  }, edit)
  /** The message as `socket.sendMessage` makes it. Links have no preview either way: that takes `link-preview-js`, which the engine does not install. */
  const made = async (jid: string, content: AnyMessageContent, options: { messageId?: string, quoted?: WAMessage } = {}) => {
    const { key, message } = await generateWAMessage(jid, content, { userJid: creds.me!.id, logger: quiet, upload: socket.waUploadToServer, messageId: generateMessageIDV2(socket.user?.id), ...options })
    return { id: key.id!, message: message! }
  }
  const otherAddress = (jid: string) => {
    const { lidMapping } = socket.signalRepository
    return isLidUser(jid) ? lidMapping.getPNForLID(jid) : lidMapping.getLIDForPN(jid)
  }
  return {
    async send(recipient, text, messageId, beforeWrite, quoted) {
      const jid = address(recipient)
      const { message } = await made(jid, { text }, { messageId, ...(quoted ? { quoted: { key: { remoteJid: jid, id: quoted.externalId, fromMe: quoted.fromChannel }, message: quotedContent(quoted) } } : {}) })
      await write(jid, message, messageId, beforeWrite)
    },
    async upload(file) {
      const message = await prepareWAMessageMedia({ ...uploadContent(file), mimetype: file.mimeType,
        ...(file.width && file.height ? { width: file.width, height: file.height } : {}) }, { upload: socket.waUploadToServer, logger: quiet })
      return {
        async deliver(recipient, messageId, beforeWrite) {
          await write(address(recipient), message, messageId, beforeWrite)
        },
      }
    },
    async download(media, signal) {
      try {
        // Baileys reads from WhatsApp's own media hosts only, whatever the sender wrote.
        const stream = await downloadContentFromMessage({ directPath: media.directPath, mediaKey: Buffer.from(media.mediaKey, 'base64') }, media.type, { options: { signal } })
        return Readable.toWeb(stream) as ReadableStream<Uint8Array>
      } catch (error) {
        const status = (error as { output?: { statusCode?: number } }).output?.statusCode
        if (status === 403 || status === 404 || status === 410) return null
        throw error
      }
    },
    async markRead(recipient, messageIds) {
      await socket.readMessages(messageIds.map(id => ({ remoteJid: address(recipient), id, fromMe: false })))
    },
    async react(recipient, messageId, emoji, beforeWrite) {
      const jid = address(recipient)
      // An empty text is how WhatsApp takes a reaction away.
      const { id, message } = await made(jid, { react: { text: emoji ?? '', key: { remoteJid: jid, id: messageId, fromMe: false } } })
      await relay(socket, jid, message, id, beforeWrite)
    },
    async revoke(recipient, messageId, beforeWrite) {
      const jid = address(recipient)
      const { id, message } = await made(jid, { delete: { remoteJid: jid, id: messageId, fromMe: true } })
      await write(jid, message, id, beforeWrite, '7')
    },
    async edit(recipient, messageId, text, beforeWrite) {
      const jid = address(recipient)
      const { id, message } = await made(jid, { text, edit: { remoteJid: jid, id: messageId, fromMe: true } })
      await write(jid, message, id, beforeWrite, '1')
    },
    async addresses(recipient) {
      const other = jidDecode(await otherAddress(address(recipient)) ?? undefined)
      return other ? [other.server === 's.whatsapp.net' ? other.user : `${other.user}@lid`] : []
    },
    async block(recipient, blocked, beforeWrite) {
      const jid = address(recipient)
      // The library asks for the person's other address first: asked for here, it is at hand when the request is made.
      const other = await otherAddress(jid)
      if (!other && (blocked || !isLidUser(jid))) throw new Error('WhatsApp gave no other address for this person')
      beforeWrite()
      await changeBlock(socket, jid, blocked ? 'block' : 'unblock')
    },
    async requestCode(phone) {
      try {
        return await socket.requestPairingCode(phone)
      } catch (error) {
        const status = (error as { data?: unknown }).data
        // 429 is about how often codes are asked for, not about the number.
        if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) throw new NumberRefusedError(`WhatsApp answered ${status}`)
        throw error
      }
    },
    async logout() {
      await socket.logout()
    },
    async close() {
      await socket.end(undefined)
    },
  }
}
