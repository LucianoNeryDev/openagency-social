import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget, listChannels, storeConnectedAccount } from './channels.js'
import { adapterFor, clock, recordEvent, resolveProviderApp, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import type { Executor, Transaction } from './db/client.js'
import { channels, conversations, directMessages, outgoingMessages, providerApps, type DeliveryStatus } from './db/schema.js'
import { EngineError, notFound } from './errors.js'
import { channelDriver } from './jobs/driver.js'
import { log } from './log.js'
import { cancelForBlocked } from './messages.js'
import type { WhatsAppAdapter } from './platforms/whatsapp/adapter.js'
import {
  parseWhatsAppNotification, verifyWhatsAppSignature, type WhatsAppChange, type WhatsAppCustomer, type WhatsAppInbound, type WhatsAppStatus,
} from './platforms/whatsapp/webhook.js'
import { messagesRetentionMs } from './retention.js'
import { addressesOf, holdAddresses, holdPerson, samePerson } from './same-person.js'
import { emitWebhookEvents } from './webhooks.js'

// WhatsApp, inbound side (ADR 0006). The control plane's public Meta webhook
// receiver forwards a WhatsApp notification as it came, with Meta's
// signature; the engine checks that signature with the secret of the app
// each named number was connected through, then stores the messages and
// applies the statuses. Like the conversation sync, this module stores
// untrusted content and holds no sending code.

type Channel = typeof channels.$inferSelect

const blockMarginMs = 60_000

export interface WhatsAppNotificationResult {
  /** Inbound messages stored for the first time. */
  stored: number
  /** Status reports that changed an outgoing message. */
  statuses: number
  /** Changes for numbers no active channel holds, or whose signature did not match the channel's app. */
  ignored: number
}

/**
 * One forwarded notification. Unknown numbers, a signature that does not
 * match a channel's app, and items that do not parse are ignored (counted):
 * Meta must not retry them. Only a failure to store throws, so the control
 * plane answers Meta with an error and Meta delivers the notification again;
 * storing is idempotent on the message ID.
 */
export async function receiveWhatsAppNotification(context: EngineContext, body: Buffer, signature: string | undefined): Promise<WhatsAppNotificationResult> {
  let payload: unknown
  try { payload = JSON.parse(body.toString('utf8')) } catch { return { stored: 0, statuses: 0, ignored: 1 } }
  const changes = parseWhatsAppNotification(payload)
  const result: WhatsAppNotificationResult = { stored: 0, statuses: 0, ignored: 0 }
  if (!changes.length) return result
  const numbers = [...new Set(changes.map(change => change.phoneNumberId))]
  const rows = await context.db.select({ channel: channels, secretRef: providerApps.secretRef }).from(channels)
    .innerJoin(providerApps, eq(providerApps.id, channels.providerAppId))
    .where(and(eq(channels.platform, 'whatsapp'), eq(channels.kind, 'whatsapp_number'), eq(channels.status, 'active'), inArray(channels.externalId, numbers)))
  // A signature is checked once per secret, and a channel counts only when its own app signed the body.
  const verified = new Map<string, boolean>()
  const signedBy = (secretRef: string) => {
    if (!verified.has(secretRef)) verified.set(secretRef, verifyWhatsAppSignature(context.providerSecrets.get(secretRef) ?? '', body, signature))
    return verified.get(secretRef)!
  }
  for (const change of changes) {
    const targets = rows.filter(row => row.channel.externalId === change.phoneNumberId
      && (row.channel.parentExternalId === null || row.channel.parentExternalId === change.businessAccountId))
    const trusted = targets.filter(row => signedBy(row.secretRef)).map(row => row.channel)
    if (!trusted.length) {
      result.ignored++
      if (targets.length) log('warn', 'whatsapp notification signature does not match the channel app', { channelIds: targets.map(row => row.channel.id) })
      continue
    }
    for (const channel of trusted) {
      result.stored += await storeChange(context, channel, change)
      result.statuses += await applyStatuses(context, channel, change.statuses)
    }
  }
  return result
}

/** The stored conversation with this person, also under an address only an earlier message named with the one it has. */
export async function findConversation(executor: Executor, channelId: string, customer: WhatsAppCustomer) {
  // The one kept under the address that decides is the answer whatever else is known: the usual case, by the index.
  const [own] = await executor.select().from(conversations).where(and(eq(conversations.channelId, channelId), eq(conversations.externalId, (customer.userId ?? customer.phone)!))).limit(1)
  return own ?? conversationOf(await samePerson(executor, channelId, [customer.userId, customer.phone]), customer)
}

/**
 * Which of a person's conversations is meant: the one kept under their
 * business-scoped user ID, else one that knows that ID, else the one kept
 * under their phone number (the key before Meta gave an ID). One that only
 * knows the phone number counts when the message names no ID: numbers change
 * hands, and with an ID of its own it may be somebody else. For a block the
 * two still count as one person (`bringTogether`): it is asked for by number.
 */
function conversationOf<Row extends typeof conversations.$inferSelect>(rows: Row[], { userId, phone }: WhatsAppCustomer): Row | null {
  const newestFirst = [...rows].sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0) || a.id.localeCompare(b.id))
  const under = (address: string | null) => address ? newestFirst.find(row => row.externalId === address) : undefined
  const knowing = (address: string | null) => {
    const those = address ? newestFirst.filter(row => addressesOf(row).includes(address)) : []
    return those.find(row => row.externalId === phone) ?? those[0]
  }
  return under(userId) ?? knowing(userId) ?? under(phone) ?? (userId ? undefined : knowing(phone)) ?? null
}

/**
 * Stores a change's inbound messages, per person in one transaction:
 * the conversation (keyed by the person's business-scoped user ID, or phone
 * number), then each message once (keyed by its `wamid`). The person's newest
 * message moves the 24-hour window. Webhooks hear of each message the first
 * time it is stored, oldest first.
 */
export async function storeChange(context: EngineContext, channel: Channel, change: WhatsAppChange) {
  const now = clock(context)
  // Telegram's bots are told of messages in the same way (src/telegram-updates.ts).
  const platform = channel.platform === 'telegram' ? 'telegram' as const : 'whatsapp' as const
  const horizon = now.getTime() - messagesRetentionMs
  const byPerson = new Map<string, WhatsAppInbound[]>()
  for (const message of change.messages) {
    // A message past retention was deleted, or soon will be: it is not stored again.
    if (message.sentAt.getTime() < horizon) continue
    const key = message.customer.userId ?? message.customer.phone!
    byPerson.set(key, [...byPerson.get(key) ?? [], message])
  }
  let stored = 0
  for (const messages of byPerson.values()) {
    stored += await context.db.transaction(async transaction => {
      const customer = mergedCustomer(messages)
      const newest = new Date(Math.max(...messages.map(message => message.sentAt.getTime())))
      const named = [customer.userId, customer.phone].filter((address): address is string => Boolean(address))
      await holdAddresses(transaction, channel.id, named)
      const theirs = await holdPerson(transaction, channel.id, named)
      const existing = conversationOf(theirs, customer)
      // Blocked in one of them is blocked in all, also in one that only this message shows to be theirs.
      const blockedSince = theirs.reduce<Date | null>((latest, { blockedAt }) => blockedAt && (!latest || blockedAt > latest) ? blockedAt : latest, null)
      // Told again, under another of their addresses, of messages it has: no conversation is made for nothing.
      if (!existing && await allStored(transaction, channel.id, messages)) {
        if (await bringTogether(transaction, theirs, { named, blockedAt: blockedSince }, now)) await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
        return 0
      }
      const participant = {
        // The phone number is what a send addresses first; the user ID when Meta gives no number.
        ...(customer.phone || customer.userId ? { participantExternalId: customer.phone ?? customer.userId } : {}),
        ...(customer.name ? { participantName: customer.name } : {}),
        ...(customer.username ? { participantUsername: customer.username } : {}),
      }
      const [conversation] = existing
        ? await transaction.update(conversations).set({ ...participant, updatedTime: sql`greatest(${conversations.updatedTime}, ${newest}::timestamptz)`, updatedAt: now })
          .where(eq(conversations.id, existing.id)).returning()
        : await transaction.insert(conversations).values({ organizationId: channel.organizationId, channelId: channel.id, platform,
          externalId: customer.userId ?? customer.phone!, participantExternalId: customer.phone ?? customer.userId, participantName: customer.name,
          participantUsername: customer.username, updatedTime: newest, lastInboundAt: null, lastMessageAt: newest, createdAt: now, updatedAt: now,
          // Theirs from the start, whatever becomes of the messages below.
          blockedAt: blockedSince })
          .onConflictDoUpdate({ target: [conversations.channelId, conversations.externalId], set: { updatedAt: now } }).returning()
      const inserted = await transaction.insert(directMessages).values(messages.map(message => ({ organizationId: channel.organizationId, channelId: channel.id,
        conversationId: conversation!.id, externalId: message.externalId, direction: 'in' as const, text: message.text, attachments: message.attachments, linkedMedia: message.linkedMedia ?? null,
        replyToExternalId: message.replyToExternalId ?? null, sentAt: message.sentAt, firstSeenAt: now })))
        .onConflictDoNothing({ target: [directMessages.channelId, directMessages.externalId] }).returning()
      const latest = inserted.length ? new Date(Math.max(...inserted.map(message => message.sentAt.getTime()))) : null
      // Whoever is blocked cannot write: they were unblocked on the phone, or in WhatsApp's own tools.
      // A minute's margin: WhatsApp's clock is not ours, and one written just before the block can come just after it.
      const blockedAt = blockedSince && (!latest || blockedSince.getTime() + blockMarginMs >= latest.getTime()) ? blockedSince : null
      const moved = await bringTogether(transaction, existing ? theirs : [conversation!, ...theirs], { named, blockedAt }, now)
      if (!latest) {
        if (moved) await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
        return 0
      }
      const [updated] = await transaction.update(conversations).set({
        lastInboundAt: sql`greatest(${conversations.lastInboundAt}, ${latest}::timestamptz)`,
        lastMessageAt: sql`greatest(${conversations.lastMessageAt}, ${latest}::timestamptz)`, updatedAt: now,
      }).where(eq(conversations.id, conversation!.id)).returning()
      const received = [...inserted].sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
      await emitWebhookEvents(transaction, { organizationId: channel.organizationId, type: 'message.received', channelId: channel.id, occurredAt: now,
        items: received.map(message => ({ channelId: channel.id, conversationId: updated!.id, messageId: message.id, platform,
          participant: { name: updated!.participantName, username: updated!.participantUsername }, text: message.text, attachments: message.attachments,
          sentAt: message.sentAt.toISOString() })) })
      // A linked account's messages, and a bot's, come to the engine alone: the dashboard is told to read them (Cloud API notifications pass through it).
      if (channel.kind !== 'whatsapp_number') await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
      return inserted.length
    })
  }
  return stored
}

/**
 * Makes the person's conversations agree: each keeps for good the addresses it
 * had and those the message named together, so that a later message under any
 * one of them, or a block, finds them all, whatever became of the address it
 * is answered at (`participantExternalId`, always the newest message's); and
 * each is blocked or not as the others. What waited in one that is blocked only now is cancelled for good
 * with it, as when the block itself reaches it. True when a block came or went.
 */
async function bringTogether(transaction: Transaction, theirs: (typeof conversations.$inferSelect)[], says: { named: string[], blockedAt: Date | null }, now: Date) {
  for (const row of theirs) {
    const kept = [row.externalId, ...row.personAddresses ?? []]
    const all = [...new Set([...addressesOf(row), ...says.named])].sort()
    if (all.every(address => kept.includes(address))) continue
    await transaction.update(conversations).set({ personAddresses: all }).where(eq(conversations.id, row.id))
  }
  const moved = theirs.filter(row => row.blockedAt?.getTime() !== says.blockedAt?.getTime())
  if (!moved.length) return false
  await transaction.update(conversations).set({ blockedAt: says.blockedAt, updatedAt: now }).where(inArray(conversations.id, moved.map(row => row.id)))
  if (says.blockedAt) await cancelForBlocked(transaction, moved.map(row => row.id), now)
  return true
}

async function allStored(executor: Executor, channelId: string, messages: WhatsAppInbound[]) {
  const ids = [...new Set(messages.map(message => message.externalId))]
  const rows = await executor.select({ id: directMessages.id }).from(directMessages).where(and(eq(directMessages.channelId, channelId), inArray(directMessages.externalId, ids)))
  return rows.length === ids.length
}

/**
 * A message written outside the engine, on the phone of a linked account or by
 * another administrator of a Telegram channel, in a conversation the engine
 * holds: the thread shows it, and the answering step sees that a person answered.
 */
export async function storeOwnMessage(context: EngineContext, channel: Channel, message: WhatsAppInbound) {
  await context.db.transaction(async transaction => {
    const now = clock(context)
    const conversation = await findConversation(transaction, channel.id, message.customer)
    if (!conversation) return
    const inserted = await transaction.insert(directMessages).values({ organizationId: channel.organizationId, channelId: channel.id,
      conversationId: conversation.id, externalId: message.externalId, direction: 'out', text: message.text, attachments: message.attachments,
      linkedMedia: message.linkedMedia ?? null, replyToExternalId: message.replyToExternalId ?? null, sentAt: message.sentAt, firstSeenAt: now })
      .onConflictDoNothing({ target: [directMessages.channelId, directMessages.externalId] }).returning({ id: directMessages.id })
    if (!inserted.length) return
    await transaction.update(conversations).set({ lastMessageAt: sql`greatest(${conversations.lastMessageAt}, ${message.sentAt}::timestamptz)`, updatedAt: now })
      .where(eq(conversations.id, conversation.id))
    await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
  })
}

/** The person as the newest of their messages names them; an older message fills what it leaves out. */
function mergedCustomer(messages: WhatsAppInbound[]): WhatsAppCustomer {
  const ordered = [...messages].sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime()).map(message => message.customer)
  const first = <K extends keyof WhatsAppCustomer>(key: K) => ordered.find(customer => customer[key])?.[key] ?? null
  return { userId: first('userId'), phone: first('phone'), name: first('name'), username: first('username') }
}

const deliveryRank: Record<DeliveryStatus, number> = { sent: 1, delivered: 2, read: 3, failed: 4 }

/**
 * Status reports of the channel's own messages. Each names the message by
 * the engine's outgoing ID (echoed from the send) or its `wamid`. Statuses
 * only move forward (sent, delivered, read; failed after any). A report for
 * a message whose send is still open or uncertain records the `wamid`, and
 * the reconciliation settles an uncertain one at its next look, at once.
 */
export async function applyStatuses(context: EngineContext, channel: Channel, statuses: WhatsAppStatus[]) {
  let changed = 0
  for (const status of [...statuses].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    changed += await context.db.transaction(async transaction => {
      const now = clock(context)
      const [message] = await transaction.select().from(outgoingMessages).where(and(eq(outgoingMessages.channelId, channel.id),
        status.outgoingId ? eq(outgoingMessages.id, status.outgoingId) : eq(outgoingMessages.platformMessageId, status.externalId))).for('update').limit(1)
      if (!message || (message.platformMessageId && message.platformMessageId !== status.externalId)) return 0
      const forward = !message.deliveryStatus || deliveryRank[status.status] > deliveryRank[message.deliveryStatus]
      const unsettled = message.state === 'sending' || message.state === 'uncertain' || message.reconciling
      if (!forward && (!unsettled || message.reportedMessageId)) return 0
      await transaction.update(outgoingMessages).set({
        ...(forward ? { deliveryStatus: status.status, deliveryErrorCode: status.errorCode, deliveryUpdatedAt: status.at } : {}),
        ...(unsettled && !message.platformMessageId ? { reportedMessageId: status.externalId } : {}),
        // An uncertain send is looked for again now: the report is its match.
        ...(message.reconciling ? { notBefore: now } : {}),
        updatedAt: now,
      }).where(eq(outgoingMessages.id, message.id))
      if (forward && status.status === 'failed') {
        await recordEvent(transaction, { organizationId: message.organizationId, kind: 'message.delivery_failed', channelId: channel.id,
          detail: { code: status.errorCode } })
      }
      await queueControlEvent(transaction, 'messages.changed', message.organizationId, now)
      return 1
    })
  }
  return changed
}

export const whatsappConnectSchema = z.strictObject({
  providerAppId: z.string().regex(/^[a-z0-9-]{3,64}$/),
  businessAccountId: z.string().regex(/^\d{1,30}$/),
  phoneNumberId: z.string().regex(/^\d{1,30}$/),
  token: z.string().min(20).max(4_000).refine(value => !/\s/.test(value), 'must not contain whitespace'),
})

/**
 * The manual connect: an operator's token for one number of a business
 * account. The token is checked against Meta (the number must be in the
 * account) and the app subscribed before anything is stored; it is then
 * sealed like any channel credential and never returned.
 */
export async function connectWhatsAppNumber(context: EngineContext, organizationId: string, input: z.infer<typeof whatsappConnectSchema>) {
  const app = await resolveProviderApp(context, context.db, input.providerAppId)
  if (app.ownerKind === 'tenant' && app.ownerOrganizationId !== organizationId) throw notFound('Provider app')
  if (app.platform !== 'whatsapp') throw new EngineError(400, 'unsupported_channel', 'The provider app is not a WhatsApp app')
  const adapter = adapterFor(context, 'whatsapp') as Partial<WhatsAppAdapter>
  if (!adapter.connectNumber) throw new EngineError(503, 'platform_unavailable', 'WhatsApp is not configured')
  const account = await adapter.connectNumber(app, input)
  const channelId = await context.db.transaction(transaction => storeConnectedAccount(context, transaction, organizationId, app.id, 'whatsapp', account,
    'channel.whatsapp_connected'))
  return { channels: await listChannels(context, organizationId, [channelId]) }
}

/** Larger attachments are not passed on. */
export const maxAttachmentBytes = 100 * 1024 * 1024

/**
 * The bytes of an attachment that kept a media ID (WhatsApp, Messenger, Instagram), read
 * from the platform on request: the engine never stores them.
 */
export async function readAttachment(context: EngineContext, organizationId: string, conversationId: string, messageId: string, index: number) {
  const [row] = await context.db.select({ message: directMessages, channel: channels }).from(directMessages)
    .innerJoin(channels, eq(channels.id, directMessages.channelId))
    .where(and(eq(directMessages.organizationId, organizationId), eq(directMessages.conversationId, conversationId), eq(directMessages.id, messageId))).limit(1)
  const attachment = row?.message.attachments[index]
  if (!row || !attachment?.mediaId) throw notFound('Attachment')
  const adapter = adapterFor(context, row.channel.platform)
  if (!adapter.downloadMedia) throw notFound('Attachment')
  const driver = await channelDriver(context, context.db, row.channel)
  const result = await adapter.downloadMedia(driver.app, { channel: channelTarget(row.channel), token: driver.token, mediaId: attachment.mediaId, index,
    ...(row.message.linkedMedia ? { linkedMedia: row.message.linkedMedia } : {}), messageExternalId: row.message.externalId,
    maxBytes: maxAttachmentBytes })
  if (result.kind === 'unavailable') {
    if (result.reason === 'too_large') throw new EngineError(413, 'too_large', 'The attachment is larger than 100 MB')
    if (result.reason === 'refused') throw new EngineError(409, 'missing_permission', 'The platform refused the download; connect the channel again')
    throw new EngineError(410, 'media_gone', 'The platform no longer has this attachment')
  }
  return { ...result, name: attachment.name ?? null }
}
