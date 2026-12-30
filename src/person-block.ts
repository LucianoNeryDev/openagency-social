import { and, eq, inArray } from 'drizzle-orm'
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
import { driverFor, failure, recordDone, recordRefusal, refusal, unconfirmed } from './moderation.js'
import { isSyntheticId } from './platforms/browser/protocol.js'
import { messageAvailability } from './reply-availability.js'
import { holdAddresses, holdPerson, keepAddresses, samePerson } from './same-person.js'

// Blocking the person of a conversation, as on the phone (docs/api.md#blocking-a-person):
// they can no longer write to the account, and nothing new leaves for them:
// what waited is cancelled for good, even if they are unblocked a moment later.
// What went out before can still be taken back (a message, a reaction).
// Somebody with two conversations on the channel, under their number and under
// WhatsApp's private ID, is blocked in both.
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
  let others: string[]
  try {
    others = await adapter.personAddresses?.({ channel: channelTarget(channel), recipientExternalId }) ?? []
  } catch (error) {
    throw failure({ kind: 'failed', retryable: true, code: 'response_lost', detail: error instanceof Error ? error.message : 'No answer' })
  }
  const addresses = [conversation.externalId, recipientExternalId, ...others]
  const known = await samePerson(context.db, channel.id, addresses)
  const windowed = adapter.messageRules?.(channel.kind)?.window !== false
  // Meta: "You can only block users that have messaged your business in the last 24 hours."
  if (input.blocked && windowed && !known.some(row => windowOpenAt(row.lastInboundAt, clock(context)))) throw tooLate()

  // Two opposite requests at once could leave the conversation saying what the platform does not.
  const act = adapter.blockPerson.bind(adapter)
  const held = (await samePerson(context.db, channel.id, addresses)).map(row => row.id)
  const { added, ...done } = await whileNothingLeaves(held, async () => {
    const driver = await driverFor(context, channel)
    const outcome = await act(driver.app, { channel: channelTarget(channel), token: driver.token, recipientExternalId, blocked: input.blocked })
    if (outcome.kind === 'failed') {
      await recordRefusal(context, channel, outcome)
      // The platform's words may say who the person is: they go to who asked, not here.
      log('warn', 'person not blocked', { channelId: channel.id, blocked: input.blocked, code: outcome.code, platformCode: outcome.platformCode })
      if (!input.blocked && windowed && !outcome.retryable && (outcome.code === 'outside_window' || outcome.code === 'rejected')) {
        throw conflict('unblock_refused', 'WhatsApp did not let this person be unblocked; it may refuse once they wrote more than 24 hours ago', { platformDetail: safeErrorDetail(outcome.detail) })
      }
      if (outcome.code === 'outside_window') throw tooLate()
      throw failure(outcome)
    }
    const unsure = [input.blocked ? 'person.block_unconfirmed' : 'person.unblock_unconfirmed', { conversationId: conversation.id, byUserId: input.byUserId }] as const
    if (outcome.kind === 'uncertain') throw await unconfirmed(context, channel, outcome, ...unsure)
    const now = clock(context)
    const blockedAt = input.blocked ? now : null
    return recordDone(context, channel, ...unsure, async transaction => {
      // Read again once held: what was adding one has finished by then, and what comes after sees the block.
      await holdAddresses(transaction, channel.id, addresses)
      await holdPerson(transaction, channel.id, addresses)
      const rows = await samePerson(transaction, channel.id, addresses)
      const theirs = rows.map(row => row.id)
      // What WhatsApp's list said stays known: a later message under any of them still finds them all.
      for (const row of rows) await keepAddresses(transaction, row, [recipientExternalId, ...others])
      // The platform has done it: every one of theirs says so now, also one a message added meanwhile.
      await transaction.update(conversations).set({ blockedAt, updatedAt: now }).where(inArray(conversations.id, theirs))
      // IDs only: never who it is.
      await recordEvent(transaction, { organizationId, kind: input.blocked ? 'person.blocked' : 'person.unblocked', channelId: channel.id,
        detail: { conversationId: conversation.id, byUserId: input.byUserId } })
      if (input.blocked) await cancelForBlocked(transaction, theirs, now)
      await queueControlEvent(transaction, 'messages.changed', organizationId, now)
      return { conversation: { id: conversation.id, blockedAt: blockedAt?.toISOString() ?? null }, added: theirs.filter(id => !held.includes(id)) }
    })
  })
  // One added meanwhile was not held: what had already looked there and is on its way is over before this answers, or
  // takes its time. Either way the block stands.
  if (input.blocked && added.length) await whileNothingLeaves(added, async () => undefined).catch(() => log('warn', 'something was on its way to a person as they were blocked', { channelId: channel.id }))
  return done
}

const tooLate = () => conflict('outside_window', 'WhatsApp lets a business number block only a person who wrote in the last 24 hours')
