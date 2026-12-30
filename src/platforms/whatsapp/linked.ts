import { createHash } from 'node:crypto'
import type { DeliveryStatus } from '../../db/schema.js'
import type { MessageFile, QuotedMessage } from '../types.js'
import type { WhatsAppInbound } from './webhook.js'

// A WhatsApp account linked as a companion device, the way WhatsApp Web is
// (ADR 0007). These are the types between the engine (src/whatsapp-links.ts)
// and the library that speaks the protocol (./baileys.ts); tests use their
// own transport.

/** The session's identity and Signal keys, as strings by name. `null` removes one. */
export interface LinkAuthStore {
  get(name: string): Promise<string | null>
  set(entries: [name: string, value: string | null][]): Promise<void>
}

export interface LinkedAccount {
  /** The account's phone number, digits only. */
  phone: string
  name: string | null
}

/** Where a message's file is on WhatsApp's servers, encrypted, and the key that opens it. */
export interface LinkedMedia {
  type: 'image' | 'video' | 'audio' | 'document' | 'sticker'
  directPath: string
  /** Base64. */
  mediaKey: string
  mimeType: string
  /** Of a video or a voice message, as its sender wrote it: a player reads those in parts, which takes their length. */
  sizeBytes?: number
}

/** The `mediaId` of an attachment whose reference is the message's `linkedMedia`. */
export const linkedMediaId = 'linked'

/**
 * One message of a one-to-one chat. For `fromMe` (written on the phone or
 * another linked device) `customer` is the person it went to. `copyOf`: the
 * message whose photo or video this is again, in high definition say.
 */
export type LinkedMessage = WhatsAppInbound & { fromMe: boolean, media?: LinkedMedia, copyOf?: string }

/** An edit (`text`) or a deletion (`text` null) of an earlier message, by whoever wrote it. */
export type LinkedChange = Pick<LinkedMessage, 'customer' | 'fromMe' | 'externalId'> & { text: string | null }

/** The emoji the person put on a message of the chat, whoever wrote it; null when they took it away. */
export type LinkedReaction = Pick<LinkedMessage, 'customer' | 'externalId'> & { emoji: string | null }

export interface LinkedStatus {
  externalId: string
  status: DeliveryStatus
  at: Date
}

/**
 * Why a connection ended. `restart`: WhatsApp asks to connect again at once
 * (it does right after a QR code is scanned). `logged_out`: the device was
 * removed; only a new QR code brings it back. `replaced`: the same session
 * connected elsewhere. `lost`: anything that may pass.
 */
export type LinkCloseReason = 'restart' | 'logged_out' | 'replaced' | 'lost'

export interface LinkedEvents {
  qr(code: string): void
  open(account: LinkedAccount): void
  closed(reason: LinkCloseReason): void
  messages(messages: LinkedMessage[]): void
  statuses(statuses: LinkedStatus[]): void
  changes(changes: LinkedChange[]): void
  reactions(reactions: LinkedReaction[]): void
}

/**
 * Called in the instant before something is written to the person, with nothing
 * awaited in between; it throws when that may no longer happen, and then
 * nothing is written. What was given up on while it was still being prepared
 * can so never leave later.
 */
export type BeforeWrite = () => void

/**
 * WhatsApp's server answered that it does not take what was written: it reached nobody, and the library does not try it
 * again. `passing`: it had trouble of its own, so asking again may work.
 */
export class WriteRefusedError extends Error {
  constructor(message: string, readonly passing = false) { super(message) }
}

/** An uploaded photo or video, ready to go out once. */
export interface LinkedUpload {
  /** As `send`: resolves once WhatsApp's server took the message. */
  deliver(recipient: string, messageId: string, beforeWrite: BeforeWrite): Promise<void>
}

export interface LinkedSocket {
  /**
   * `recipient`: a phone number in digits, or an `…@lid` address; `quoted`: the message it answers.
   * Resolves once WhatsApp's server took the message, and rejects with `WriteRefusedError` when it says
   * that it does not; so do `react`, `revoke` and `edit`. Any other error after `beforeWrite` leaves it open.
   */
  send(recipient: string, text: string, messageId: string, beforeWrite: BeforeWrite, quoted?: QuotedMessage): Promise<void>
  /** Uploads a photo, video, sound or PDF to WhatsApp, encrypted; nobody sees it until `deliver` sends it. */
  upload(file: MessageFile): Promise<LinkedUpload>
  /** The file, decrypted as it is read; null when WhatsApp no longer has it. */
  download(media: LinkedMedia, signal: AbortSignal): Promise<ReadableStream<Uint8Array> | null>
  /** Each message is named: marking one leaves those before it unread. Whether the person is told is the account's own setting. */
  markRead(recipient: string, messageIds: readonly string[]): Promise<void>
  /** Puts an emoji on a message the person sent, in place of an earlier one; null takes it away. */
  react(recipient: string, messageId: string, emoji: string | null, beforeWrite: BeforeWrite): Promise<void>
  /** Deletes for everyone a message the account sent. */
  revoke(recipient: string, messageId: string, beforeWrite: BeforeWrite): Promise<void>
  /** Changes what a text the account sent says, on the person's phone too. */
  edit(recipient: string, messageId: string, text: string, beforeWrite: BeforeWrite): Promise<void>
  /** The person's other address, as `recipient` is written; none when WhatsApp does not say. */
  addresses(recipient: string): Promise<string[]>
  /** Blocks the person, or lets them write to the account again: the account's own list, as on the phone. */
  block(recipient: string, blocked: boolean, beforeWrite: BeforeWrite): Promise<void>
  /**
   * The eight characters the account's owner types on the phone in place of
   * scanning a QR code; WhatsApp also notifies that phone. Only before the
   * account is linked, once a QR code was given. Rejects with
   * `NumberRefusedError` when WhatsApp does not take the number.
   */
  requestCode(phone: string): Promise<string>
  /** Removes this device from the account. */
  logout(): Promise<void>
  /** Ends the connection and keeps the session. */
  close(): Promise<void>
}

/** WhatsApp gives no code for the number: it is wrong, or has no account. */
export class NumberRefusedError extends Error {}

export type LinkedTransport = (store: LinkAuthStore, events: LinkedEvents) => Promise<LinkedSocket>

/** What a recipient looks like: a phone number, or WhatsApp's private ID for a person who hides it. */
export const linkedRecipientPattern = /^(?:\d{5,20}|\d{5,30}@lid)$/

/** The message ID a send carries: derived from the engine's outgoing message, in the shape WhatsApp Web uses. */
export function linkedMessageId(outgoingId: string) {
  return `3EB0${createHash('sha256').update(outgoingId).digest('hex').slice(0, 18).toUpperCase()}`
}
