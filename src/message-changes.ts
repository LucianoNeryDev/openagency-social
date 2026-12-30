import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { unlearnMessage } from './answering/learning.js'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import type { Transaction } from './db/client.js'
import { queueControlEvent } from './control-events.js'
import { whileReachable } from './conversation-gate.js'
import { channels, conversations, directMessages, outgoingMessages } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { log } from './log.js'
import { checkMessageLength, messageTextSchema, personBlocked } from './messages.js'
import { driverFor, failure, recordDone, recordRefusal, refusal, tryAgain, unconfirmed } from './moderation.js'
import type { PlatformAdapter } from './platforms/types.js'
import type { LinkedChange, LinkedReaction } from './platforms/whatsapp/linked.js'
import { messageAvailability } from './reply-availability.js'
import { samePerson } from './same-person.js'

// A message that changed after it was stored: its writer edited or deleted it
// on a linked WhatsApp account, or a person here deletes or corrects one the account
// sent (docs/api.md#deleting-a-message). What was deleted is not kept.

export const deleteMessageSchema = z.strictObject({ byUserId: dashboardIdentifier })
export const editMessageSchema = z.strictObject({ text: messageTextSchema.min(1), byUserId: dashboardIdentifier })

/** WhatsApp takes a message back for about two days; later it would stay on the other phone without a word. */
export const deleteMessageWindowMs = 48 * 3_600_000

const gone = { text: '', attachments: [], linkedMedia: null, personReaction: null }

/**
 * Edits and deletions WhatsApp reports. Each names a message by ID, which its
 * sender chose: it counts only for a message in a conversation of the same
 * person (they can have two, `samePerson`), written by the same side. An automatic answer to what it said
 * before is then refused (src/answering/drafts.ts).
 */
export async function applyChanges(context: EngineContext, channel: typeof channels.$inferSelect, changes: LinkedChange[]) {
  let changed = 0
  for (const change of changes) {
    changed += await context.db.transaction(async transaction => {
      const theirs = await samePerson(transaction, channel.id, [change.customer.userId, change.customer.phone])
      if (!theirs.length) return 0
      const now = clock(context)
      const [message] = await transaction.update(directMessages)
        .set(change.text === null ? { ...gone, reaction: null, deletedAt: now } : { text: change.text, editedAt: now })
        .where(and(eq(directMessages.channelId, channel.id), eq(directMessages.externalId, change.externalId), inArray(directMessages.conversationId, theirs.map(row => row.id)),
          eq(directMessages.direction, change.fromMe ? 'out' : 'in'), isNull(directMessages.deletedAt),
          // Told twice of one edit: nothing changed the second time.
          change.text === null ? undefined : ne(directMessages.text, change.text))).returning({ id: directMessages.id, conversationId: directMessages.conversationId })
      if (!message) return 0
      // IDs only: never what it said.
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: change.text === null ? 'message.deleted_on_platform' : 'message.edited_on_platform',
        channelId: channel.id, detail: { directMessageId: message.id, conversationId: message.conversationId, direction: change.fromMe ? 'out' : 'in' } })
      await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
      return 1
    })
  }
  return changed
}

/** The emoji people put on messages of a linked account, or took away: only on a message in a conversation of the same person. */
export async function applyPersonReactions(context: EngineContext, channel: typeof channels.$inferSelect, reactions: LinkedReaction[]) {
  for (const reaction of reactions) {
    await context.db.transaction(async transaction => {
      const theirs = await samePerson(transaction, channel.id, [reaction.customer.userId, reaction.customer.phone])
      if (!theirs.length) return
      const [message] = await transaction.update(directMessages).set({ personReaction: reaction.emoji })
        .where(and(eq(directMessages.channelId, channel.id), eq(directMessages.externalId, reaction.externalId), inArray(directMessages.conversationId, theirs.map(row => row.id)),
          isNull(directMessages.deletedAt), sql`${directMessages.personReaction} is distinct from ${reaction.emoji}`)).returning({ id: directMessages.id })
      if (message) await queueControlEvent(transaction, 'messages.changed', channel.organizationId, clock(context))
    })
  }
}

/** A message the account sent in the conversation, from here or from the phone. */
async function sentMessage(context: EngineContext, organizationId: string, conversationId: string, messageId: string) {
  const [row] = await context.db.select({ message: directMessages, conversation: conversations, channel: channels }).from(directMessages)
    .innerJoin(conversations, eq(conversations.id, directMessages.conversationId))
    .innerJoin(channels, eq(channels.id, directMessages.channelId))
    .where(and(eq(directMessages.id, messageId), eq(directMessages.conversationId, conversationId), eq(directMessages.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Message')
  if (row.message.direction !== 'out') throw conflict('not_own_message', 'Only a message the account sent can be changed')
  return row
}

/** Where the message went, and what the channel can do with one now. */
function reachable(context: EngineContext, { channel, conversation }: Pick<Awaited<ReturnType<typeof sentMessage>>, 'channel' | 'conversation'>) {
  const availability = messageAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)
  if (!conversation.participantExternalId) throw conflict('recipient_unknown', 'The platform did not say who is in this conversation')
  return { availability, recipientExternalId: conversation.participantExternalId }
}

/** Forgets what a message taught the assistant; one written on the phone taught nothing. */
async function forgetTaught(transaction: Transaction, message: typeof directMessages.$inferSelect) {
  const [sent] = await transaction.select().from(outgoingMessages)
    .where(and(eq(outgoingMessages.channelId, message.channelId), eq(outgoingMessages.platformMessageId, message.externalId))).limit(1)
  if (sent) await unlearnMessage(transaction, sent)
}

/** Deletes for everyone a message the account sent. Asking twice changes nothing. */
export async function deleteSentMessage(context: EngineContext, organizationId: string, conversationId: string, messageId: string, input: z.infer<typeof deleteMessageSchema>) {
  const row = await sentMessage(context, organizationId, conversationId, messageId)
  const { message, channel } = row
  const view = (deletedAt: Date) => ({ message: { id: message.id, deletedAt: deletedAt.toISOString() } })
  if (message.deletedAt) return view(message.deletedAt)
  const { availability, recipientExternalId } = reachable(context, row)
  const adapter = adapterFor(context, channel.platform)
  if (!availability.deletes || !adapter.deleteMessage) throw conflict('not_supported', 'Messages cannot be deleted on this channel')
  if (clock(context).getTime() - message.sentAt.getTime() >= deleteMessageWindowMs) throw conflict('too_late', 'A message can be deleted for everyone for two days')

  const driver = await driverFor(context, channel)
  const outcome = await adapter.deleteMessage(driver.app, { channel: channelTarget(channel), token: driver.token,
    recipientExternalId, messageExternalId: message.externalId })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'message not deleted', { channelId: channel.id, code: outcome.code })
    throw failure(outcome)
  }
  const unsure = ['message.deletion_unconfirmed', { directMessageId: message.id, conversationId, byUserId: input.byUserId }] as const
  if (outcome.kind === 'uncertain') throw await unconfirmed(context, channel, outcome, ...unsure)
  const now = clock(context)
  return recordDone(context, channel, ...unsure, async transaction => {
    const [deleted] = await transaction.update(directMessages).set({ ...gone, deletedAt: now })
      .where(and(eq(directMessages.id, message.id), isNull(directMessages.deletedAt))).returning({ id: directMessages.id })
    // Another request for the same message was first.
    if (!deleted) return view(now)
    await forgetTaught(transaction, message)
    await recordEvent(transaction, { organizationId, kind: 'message.deleted', channelId: channel.id,
      detail: { directMessageId: message.id, conversationId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'messages.changed', organizationId, now)
    return view(now)
  })
}

/** The messages being corrected now. The engine runs once per database. */
const correcting = new Set<string>()

/**
 * Changes the text of a message the account sent, on the person's side too.
 * What was approved stays as the outgoing message's text; the conversation
 * says what stands there now. What the answer taught is forgotten: it was not
 * right. The same text twice is the same as once, so a lost answer is tried again.
 */
export async function editSentMessage(context: EngineContext, organizationId: string, conversationId: string, messageId: string, input: z.infer<typeof editMessageSchema>) {
  // Not while the person is being blocked: a correction reaches them too.
  return whileReachable(conversationId, () => edit(context, organizationId, conversationId, messageId, input))
}

async function edit(context: EngineContext, organizationId: string, conversationId: string, messageId: string, input: z.infer<typeof editMessageSchema>) {
  const row = await sentMessage(context, organizationId, conversationId, messageId)
  const { message, channel } = row
  if (message.deletedAt) throw conflict('message_gone', 'The message was deleted')
  const { availability, recipientExternalId } = reachable(context, row)
  const adapter = adapterFor(context, channel.platform)
  if (!availability.editMinutes || !adapter.editMessage) throw conflict('not_supported', 'Messages cannot be changed on this channel')
  if (row.conversation.blockedAt) throw personBlocked()
  if (message.attachments.length) throw conflict('not_text', 'Only a text can be changed, not a photo or another file')
  if (clock(context).getTime() - message.sentAt.getTime() >= availability.editMinutes * 60_000) {
    throw conflict('too_late', `A message on this channel can be changed for ${availability.editMinutes} minutes`)
  }
  checkMessageLength(adapter.messageRules!(channel.kind)!, input.text)

  // Two at once could reach the platform in one order and be stored in the other.
  if (correcting.has(message.id)) throw tryAgain('The message is being changed; try again')
  correcting.add(message.id)
  try {
    return await correct(context, row, { editMessage: adapter.editMessage.bind(adapter), recipientExternalId }, input)
  } finally {
    correcting.delete(message.id)
  }
}

async function correct(context: EngineContext, { message, channel }: Awaited<ReturnType<typeof sentMessage>>, to: { editMessage: NonNullable<PlatformAdapter['editMessage']>, recipientExternalId: string }, input: z.infer<typeof editMessageSchema>) {
  const driver = await driverFor(context, channel)
  const outcome = await to.editMessage(driver.app, { channel: channelTarget(channel), token: driver.token, recipientExternalId: to.recipientExternalId, messageExternalId: message.externalId, text: input.text })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'message not edited', { channelId: channel.id, code: outcome.code })
    if (outcome.code === 'message_gone') throw conflict('message_gone', 'The platform does not find the message; it may have been deleted')
    throw failure(outcome)
  }
  const unsure = ['message.edit_unconfirmed', { directMessageId: message.id, conversationId: message.conversationId, byUserId: input.byUserId }] as const
  if (outcome.kind === 'uncertain') throw await unconfirmed(context, channel, outcome, ...unsure)
  const now = clock(context)
  return recordDone(context, channel, ...unsure, async transaction => {
    const [edited] = await transaction.update(directMessages).set({ text: input.text, editedAt: now })
      .where(and(eq(directMessages.id, message.id), isNull(directMessages.deletedAt))).returning({ id: directMessages.id })
    // Deleted by another request meanwhile.
    if (!edited) throw conflict('message_gone', 'The message was deleted')
    await forgetTaught(transaction, message)
    // IDs only: never what it said.
    await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'message.edited', channelId: channel.id, detail: { directMessageId: message.id, conversationId: message.conversationId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
    return { message: { id: message.id, text: input.text, editedAt: now.toISOString() } }
  })
}
