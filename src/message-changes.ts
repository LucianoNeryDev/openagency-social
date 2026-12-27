import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { unlearnMessage } from './answering/learning.js'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { channels, conversations, directMessages, outgoingMessages } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { log } from './log.js'
import { driverFor, failure, recordRefusal, refusal } from './moderation.js'
import type { LinkedChange, LinkedReaction } from './platforms/whatsapp/linked.js'
import { messageAvailability } from './reply-availability.js'
import { findConversation } from './whatsapp.js'

// A message that changed after it was stored: its writer edited or deleted it
// on a linked WhatsApp account, or a person here deletes one the account sent
// (docs/api.md#deleting-a-message). What was deleted is not kept.

export const deleteMessageSchema = z.strictObject({ byUserId: dashboardIdentifier })

/** WhatsApp takes a message back for about two days; later it would stay on the other phone without a word. */
export const deleteMessageWindowMs = 48 * 3_600_000

const gone = { text: '', attachments: [], linkedMedia: null, personReaction: null }

/**
 * Edits and deletions WhatsApp reports. Each names a message by ID, which its
 * sender chose: it counts only for a message of the same person's
 * conversation, written by the same side. An automatic answer to what it said
 * before is then refused (src/answering/drafts.ts).
 */
export async function applyChanges(context: EngineContext, channel: typeof channels.$inferSelect, changes: LinkedChange[]) {
  let changed = 0
  for (const change of changes) {
    changed += await context.db.transaction(async transaction => {
      const conversation = await findConversation(transaction, channel.id, change.customer)
      if (!conversation) return 0
      const now = clock(context)
      const [message] = await transaction.update(directMessages)
        .set(change.text === null ? { ...gone, reaction: null, deletedAt: now } : { text: change.text, editedAt: now })
        .where(and(eq(directMessages.channelId, channel.id), eq(directMessages.externalId, change.externalId), eq(directMessages.conversationId, conversation.id),
          eq(directMessages.direction, change.fromMe ? 'out' : 'in'), isNull(directMessages.deletedAt))).returning({ id: directMessages.id })
      if (!message) return 0
      // IDs only: never what it said.
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: change.text === null ? 'message.deleted_on_platform' : 'message.edited_on_platform',
        channelId: channel.id, detail: { directMessageId: message.id, conversationId: conversation.id, direction: change.fromMe ? 'out' : 'in' } })
      await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
      return 1
    })
  }
  return changed
}

/** The emoji people put on messages of a linked account, or took away: only on a message of the same person's conversation. */
export async function applyPersonReactions(context: EngineContext, channel: typeof channels.$inferSelect, reactions: LinkedReaction[]) {
  for (const reaction of reactions) {
    await context.db.transaction(async transaction => {
      const conversation = await findConversation(transaction, channel.id, reaction.customer)
      if (!conversation) return
      const [message] = await transaction.update(directMessages).set({ personReaction: reaction.emoji })
        .where(and(eq(directMessages.channelId, channel.id), eq(directMessages.externalId, reaction.externalId), eq(directMessages.conversationId, conversation.id),
          isNull(directMessages.deletedAt), sql`${directMessages.personReaction} is distinct from ${reaction.emoji}`)).returning({ id: directMessages.id })
      if (message) await queueControlEvent(transaction, 'messages.changed', channel.organizationId, clock(context))
    })
  }
}

/** Deletes for everyone a message the account sent, from here or from the phone. Asking twice changes nothing. */
export async function deleteSentMessage(context: EngineContext, organizationId: string, conversationId: string, messageId: string, input: z.infer<typeof deleteMessageSchema>) {
  const [row] = await context.db.select({ message: directMessages, conversation: conversations, channel: channels }).from(directMessages)
    .innerJoin(conversations, eq(conversations.id, directMessages.conversationId))
    .innerJoin(channels, eq(channels.id, directMessages.channelId))
    .where(and(eq(directMessages.id, messageId), eq(directMessages.conversationId, conversationId), eq(directMessages.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Message')
  const { message, conversation, channel } = row
  const view = (deletedAt: Date) => ({ message: { id: message.id, deletedAt: deletedAt.toISOString() } })
  if (message.direction !== 'out') throw conflict('not_own_message', 'Only a message the account sent can be deleted')
  if (message.deletedAt) return view(message.deletedAt)
  const availability = messageAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)
  const adapter = adapterFor(context, channel.platform)
  if (!availability.deletes || !adapter.deleteMessage) throw conflict('not_supported', 'Messages cannot be deleted on this channel')
  if (!conversation.participantExternalId) throw conflict('recipient_unknown', 'The platform did not say who is in this conversation')
  if (clock(context).getTime() - message.sentAt.getTime() >= deleteMessageWindowMs) throw conflict('too_late', 'A message can be deleted for everyone for two days')

  const driver = await driverFor(context, channel)
  const outcome = await adapter.deleteMessage(driver.app, { channel: channelTarget(channel), token: driver.token,
    recipientExternalId: conversation.participantExternalId, messageExternalId: message.externalId })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'message not deleted', { channelId: channel.id, code: outcome.code })
    throw failure(outcome)
  }
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [deleted] = await transaction.update(directMessages).set({ ...gone, deletedAt: now })
      .where(and(eq(directMessages.id, message.id), isNull(directMessages.deletedAt))).returning({ id: directMessages.id })
    // Another request for the same message was first.
    if (!deleted) return view(now)
    const [sent] = await transaction.select().from(outgoingMessages)
      .where(and(eq(outgoingMessages.channelId, channel.id), eq(outgoingMessages.platformMessageId, message.externalId))).limit(1)
    if (sent) await unlearnMessage(transaction, sent)
    await recordEvent(transaction, { organizationId, kind: 'message.deleted', channelId: channel.id,
      detail: { directMessageId: message.id, conversationId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'messages.changed', organizationId, now)
    return view(now)
  })
}
