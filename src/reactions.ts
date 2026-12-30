import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget, readPublishing } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { whileReachable } from './conversation-gate.js'
import { windowOpenUntil } from './conversations.js'
import { channels, conversations, directMessages, postResponses } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { log } from './log.js'
import { personBlocked, windowOpenAt } from './messages.js'
import { driverFor, failure, recordDone, recordRefusal, refusal, unconfirmed } from './moderation.js'
import { messageReactions } from './platforms/types.js'
import { likeAvailability, messageAvailability } from './reply-availability.js'

// Liking a comment (docs/api.md#liking-a-comment) and reacting to a message
// (docs/api.md#reacting-to-a-message): one tap of a person's, carried out at
// once. Like hiding, doing either twice changes nothing, so they need no
// request key and a lost answer is simply tried again. They do reach someone,
// so a pause stops them; taking one back is always allowed.

export const likeCommentSchema = z.strictObject({ liked: z.boolean(), byUserId: dashboardIdentifier })
export const messageReactionSchema = z.strictObject({ reaction: z.enum(messageReactions).nullable(), byUserId: dashboardIdentifier })

async function refuseWhilePaused(context: EngineContext, organizationId: string, channelId: string) {
  const controls = await readPublishing(context.db, organizationId)
  if (controls.paused || controls.pausedChannelIds.includes(channelId)) throw conflict('paused', 'Publishing is paused')
}

export async function setCommentLiked(context: EngineContext, organizationId: string, responseId: string, input: z.infer<typeof likeCommentSchema>) {
  const [row] = await context.db.select({ response: postResponses, channel: channels }).from(postResponses)
    .innerJoin(channels, eq(channels.id, postResponses.channelId))
    .where(and(eq(postResponses.id, responseId), eq(postResponses.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Comment')
  const { response, channel } = row
  const adapter = adapterFor(context, channel.platform)
  const availability = likeAvailability(context, channel)
  if (!adapter.likeComment || (!availability.available && availability.reason === 'not_supported')) throw conflict('not_supported', 'Comments cannot be liked on this platform')
  if (response.fromChannel) throw conflict('own_comment', 'This is the account\'s own comment')
  if (!availability.available) throw refusal(availability.reason, availability.permission)
  if (input.liked) await refuseWhilePaused(context, organizationId, channel.id)

  const driver = await driverFor(context, channel)
  const outcome = await adapter.likeComment(driver.app, { channel: channelTarget(channel), token: driver.token, commentExternalId: response.externalId, liked: input.liked })
  const now = clock(context)
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'comment not liked', { channelId: channel.id, liked: input.liked, code: outcome.code })
    throw failure(outcome)
  }
  await context.db.transaction(async transaction => {
    await transaction.update(postResponses).set({ likedAt: input.liked ? now : null, updatedAt: now }).where(eq(postResponses.id, response.id))
    // IDs only: never the comment's text or author.
    await recordEvent(transaction, { organizationId, kind: input.liked ? 'comment.liked' : 'comment.unliked', jobId: response.jobId, channelId: channel.id,
      detail: { responseId: response.id, byUserId: input.byUserId } })
  })
  return { response: { id: response.id, liked: input.liked } }
}

/** Not while the person is being blocked: a reaction reaches them too. */
export async function setMessageReaction(context: EngineContext, organizationId: string, conversationId: string, messageId: string,
  input: z.infer<typeof messageReactionSchema>) {
  return whileReachable(conversationId, () => react(context, organizationId, conversationId, messageId, input))
}

async function react(context: EngineContext, organizationId: string, conversationId: string, messageId: string, input: z.infer<typeof messageReactionSchema>) {
  const [row] = await context.db.select({ message: directMessages, conversation: conversations, channel: channels }).from(directMessages)
    .innerJoin(conversations, eq(conversations.id, directMessages.conversationId))
    .innerJoin(channels, eq(channels.id, directMessages.channelId))
    .where(and(eq(directMessages.id, messageId), eq(directMessages.conversationId, conversationId), eq(directMessages.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Message')
  const { message, conversation, channel } = row
  const availability = messageAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)
  const adapter = adapterFor(context, channel.platform)
  if (!availability.reactions || !adapter.reactToMessage) throw conflict('not_supported', 'Messages cannot be reacted to on this channel')
  if (message.direction !== 'in') throw conflict('own_message', 'This is the account\'s own message')
  if (!conversation.participantExternalId) throw conflict('recipient_unknown', 'The platform did not say who is in this conversation')
  const now = clock(context)
  if (input.reaction) {
    await refuseWhilePaused(context, organizationId, channel.id)
    if (conversation.blockedAt) throw personBlocked()
    if (adapter.messageRules?.(channel.kind)?.window !== false && !windowOpenAt(conversation.lastInboundAt, now)) {
      throw conflict('outside_window', 'The person last wrote more than 24 hours ago', { windowOpenUntil: windowOpenUntil(conversation.lastInboundAt)?.toISOString() ?? null })
    }
  }

  const driver = await driverFor(context, channel)
  const outcome = await adapter.reactToMessage(driver.app, { channel: channelTarget(channel), token: driver.token,
    recipientExternalId: conversation.participantExternalId, messageExternalId: message.externalId, reaction: input.reaction })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'message reaction refused', { channelId: channel.id, code: outcome.code })
    if (outcome.code === 'outside_window') throw conflict('outside_window', 'The person last wrote more than 24 hours ago')
    if (outcome.code === 'recipient_unavailable') throw conflict('recipient_unavailable', 'The person cannot be reached')
    throw failure(outcome)
  }
  const unsure = [input.reaction ? 'message.reaction_unconfirmed' : 'message.unreaction_unconfirmed', { directMessageId: message.id, conversationId, byUserId: input.byUserId }] as const
  if (outcome.kind === 'uncertain') throw await unconfirmed(context, channel, outcome, ...unsure)
  await recordDone(context, channel, ...unsure, async transaction => {
    await transaction.update(directMessages).set({ reaction: input.reaction }).where(eq(directMessages.id, message.id))
    // IDs only: never the message's text or the person.
    await recordEvent(transaction, { organizationId, kind: input.reaction ? 'message.reacted' : 'message.unreacted', channelId: channel.id,
      detail: { directMessageId: message.id, conversationId, byUserId: input.byUserId } })
  })
  return { message: { id: message.id, reaction: input.reaction } }
}
