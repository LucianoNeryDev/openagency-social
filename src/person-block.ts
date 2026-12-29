import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { whileNothingLeaves } from './conversation-gate.js'
import { channels, conversations } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { log } from './log.js'
import { cancelForBlocked, safeErrorDetail, windowOpenAt } from './messages.js'
import { driverFor, failure, recordRefusal, refusal } from './moderation.js'
import { isSyntheticId } from './platforms/browser/protocol.js'
import { messageAvailability } from './reply-availability.js'

// Blocking the person of a conversation, as on the phone (docs/api.md#blocking-a-person):
// they can no longer write to the account, and nothing new leaves for them:
// what waited is cancelled for good, even if they are unblocked a moment later.
// What went out before can still be taken back (a message, a reaction).
// The platform keeps the list; the conversation only remembers what was done
// from here. A message they wrote later says they were unblocked elsewhere
// (`storeChange`, src/whatsapp.ts).

export const blockPersonSchema = z.strictObject({ blocked: z.boolean(), byUserId: dashboardIdentifier })

/** Blocks the person, or lets them write again. Asking twice asks the platform twice, which changes nothing there. */
export async function setPersonBlocked(context: EngineContext, organizationId: string, conversationId: string, input: z.infer<typeof blockPersonSchema>) {
  const [row] = await context.db.select({ conversation: conversations, channel: channels }).from(conversations).innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Conversation')
  const { conversation, channel } = row
  const availability = messageAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)
  const adapter = adapterFor(context, channel.platform)
  if (!availability.blocks || !adapter.blockPerson) throw conflict('not_supported', 'People cannot be blocked on this channel')
  const recipientExternalId = conversation.participantExternalId
  if (!recipientExternalId || isSyntheticId(conversation.externalId)) throw conflict('recipient_unknown', 'The platform did not say who is in this conversation')
  // Meta: "You can only block users that have messaged your business in the last 24 hours."
  if (input.blocked && adapter.messageRules?.(channel.kind)?.window !== false && !windowOpenAt(conversation.lastInboundAt, clock(context))) throw tooLate()

  // Two opposite requests at once could leave the conversation saying what the platform does not.
  const act = adapter.blockPerson.bind(adapter)
  return whileNothingLeaves(conversation.id, async () => {
    const driver = await driverFor(context, channel)
    const outcome = await act(driver.app, { channel: channelTarget(channel), token: driver.token, recipientExternalId, blocked: input.blocked })
    if (outcome.kind === 'failed') {
      await recordRefusal(context, channel, outcome)
      // The platform's words may say who the person is: they go to who asked, not here.
      log('warn', 'person not blocked', { channelId: channel.id, blocked: input.blocked, code: outcome.code, platformCode: outcome.platformCode })
      if (!input.blocked && !outcome.retryable && (outcome.code === 'outside_window' || outcome.code === 'rejected')) {
        throw conflict('unblock_refused', 'WhatsApp did not let this person be unblocked; it may refuse once they wrote more than 24 hours ago', { platformDetail: safeErrorDetail(outcome.detail) })
      }
      if (outcome.code === 'outside_window') throw tooLate()
      throw failure(outcome)
    }
    const now = clock(context)
    const blockedAt = input.blocked ? now : null
    await context.db.transaction(async transaction => {
      await transaction.update(conversations).set({ blockedAt, updatedAt: now }).where(eq(conversations.id, conversation.id))
      // IDs only: never who it is.
      await recordEvent(transaction, { organizationId, kind: input.blocked ? 'person.blocked' : 'person.unblocked', channelId: channel.id,
        detail: { conversationId: conversation.id, byUserId: input.byUserId } })
      if (input.blocked) await cancelForBlocked(transaction, conversation.id, now)
      await queueControlEvent(transaction, 'messages.changed', organizationId, now)
    })
    return { conversation: { id: conversation.id, blockedAt: blockedAt?.toISOString() ?? null } }
  })
}

const tooLate = () => conflict('outside_window', 'WhatsApp lets a business number block only a person who wrote in the last 24 hours')
