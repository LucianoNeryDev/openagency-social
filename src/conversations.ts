import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import { accessUsable } from './access.js'
import { withinBudget, type CallBudget } from './budget.js'
import { channelTarget } from './channels.js'
import { clock, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import type { Executor } from './db/client.js'
import {
  channelKinds, channels, conversationChecks, conversations, directMessages, outgoingMessages, type MessagingPlatform,
} from './db/schema.js'
import { notFound } from './errors.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { isSyntheticId } from './platforms/browser/protocol.js'
import { notifyMentions } from './mentions.js'
import { RateLimited, ReauthRequired, type MentionPlace, type PlatformAdapter, type PlatformConversation, type PlatformMessage } from './platforms/types.js'
import { decodeCursor, encodeCursor, notifyComments, responseRetryDelayMs } from './responses.js'
import { messagesRetentionMs } from './retention.js'
import { contains, personWords, phoneDigits } from './search.js'
import { emitWebhookEvents } from './webhooks.js'
import { markNeedsReauth } from './token-check.js'

// Direct messages, read side. The content read here is untrusted:
// this module stores it and makes channels due, and holds no sending code.

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

/** How often the worker looks for due syncs, and how many channels it syncs per pass. */
export const conversationsIntervalMs = 15_000
const syncsPerPass = 5
/** Fallback cadence when no notification arrives. */
export const conversationSyncIntervalMs = 30 * minuteMs
/** At most one sync a minute per channel, however often it is asked for. */
export const minSyncGapMs = minuteMs
/** A claimed sync whose worker died is taken again after this. */
const syncLeaseMs = 5 * minuteMs
/** A refused read (a missing permission, messaging turned off) is tried again once a day. */
export const unavailableSyncRetryMs = dayMs
/** The person's last message opens a 24-hour window for answering. */
export const answerWindowMs = 24 * hourMs
/** How much of a quoted message comes with the one that quotes it. */
const maxQuotedLength = 300

/** 15 minutes after a rate limit, doubling with each one in a row, to at most 4 hours. */
export function conversationBackoffMs(rateLimitCount: number) {
  return Math.min(15 * minuteMs * 2 ** Math.max(0, rateLimitCount - 1), 4 * hourMs)
}

/** Until when the channel may answer, from the person's newest stored message; null when they never wrote. */
export function windowOpenUntil(lastInboundAt: Date | null) {
  return lastInboundAt ? new Date(lastInboundAt.getTime() + answerWindowMs) : null
}

/**
 * Channels the configured adapters read conversations on: active channels of a
 * kind with message rules that are read, not only notified (WhatsApp). Browser
 * channels are among them; this module's collector leaves them to the browser
 * reader (./browser-reads.ts), which has its own pace.
 */
function messagingChannels(context: EngineContext): SQL | null {
  const read = (rules: ReturnType<NonNullable<PlatformAdapter['messageRules']>>) => Boolean(rules && rules.inbound !== 'webhook')
  const pairs = [...context.adapters].flatMap(([platform, adapter]) => adapter.conversations && adapter.messageRules
    ? channelKinds.filter(kind => read(adapter.messageRules!(kind))).map(kind => and(eq(channels.platform, platform), eq(channels.kind, kind))!) : [])
  return pairs.length ? and(eq(channels.status, 'active'), or(isNotNull(channels.providerAppId), isNotNull(channels.browserAccountId)), or(...pairs))! : null
}

/** Creates the missing checks of channels that can message, due at once. Channels connected before direct messages existed get theirs here. */
async function ensureChecks(context: EngineContext, scope?: SQL) {
  const messaging = messagingChannels(context)
  if (!messaging) return
  const now = clock(context)
  const missing = await context.db.select({ id: channels.id, organizationId: channels.organizationId }).from(channels)
    .leftJoin(conversationChecks, eq(conversationChecks.channelId, channels.id))
    .where(and(messaging, isNull(conversationChecks.channelId), scope)).limit(500)
  if (!missing.length) return
  await context.db.insert(conversationChecks).values(missing.map(row => ({ channelId: row.id, organizationId: row.organizationId, nextCheckAt: now, createdAt: now, updatedAt: now })))
    .onConflictDoNothing()
}

/** Brings checks forward to now, but never within a minute of their last sync. Returns the channels made due. */
async function makeDue(executor: Executor, scope: SQL, now: Date) {
  const rows = await executor.update(conversationChecks).set({ updatedAt: now,
    nextCheckAt: sql`least(${conversationChecks.nextCheckAt}, greatest(${now}::timestamptz, coalesce(${conversationChecks.checkedAt} + ${`${minSyncGapMs} milliseconds`}::interval, ${now}::timestamptz)))` })
    .where(scope).returning({ channelId: conversationChecks.channelId })
  return rows.map(row => row.channelId)
}

/** The dashboard asks for a sync of the tenant's channels, or of one. */
export async function requestConversationSync(context: EngineContext, organizationId: string, channelId?: string) {
  if (channelId) {
    const [channel] = await context.db.select({ id: channels.id }).from(channels)
      .where(and(eq(channels.organizationId, organizationId), eq(channels.id, channelId))).limit(1)
    if (!channel) throw notFound('Channel')
  }
  await ensureChecks(context, and(eq(channels.organizationId, organizationId), channelId ? eq(channels.id, channelId) : undefined))
  const channelIds = await makeDue(context.db, and(eq(conversationChecks.organizationId, organizationId),
    channelId ? eq(conversationChecks.channelId, channelId) : undefined)!, clock(context))
  return { channelIds }
}

/**
 * Meta's webhook told the dashboard that something changed on these Pages
 * or Instagram accounts; the dashboard forwards only their IDs. Nothing in
 * the notification is trusted: the matching channels are read again, or, for
 * an object that names `posts`, the comments of those posts. `reactedTo`
 * names messages somebody reacted to: Meta does not say that a reaction moves
 * a conversation's `updated_time`, so theirs are read whatever it says.
 * `mentionedIn` names what somebody named an Instagram account in: read last,
 * since one that cannot be read now fails the request (`notifyMentions`).
 */
export async function notifyMeta(context: EngineContext, objects: Array<{ object: 'page' | 'instagram', id: string, posts?: string[] | undefined, reactedTo?: string[] | undefined, mentionedIn?: MentionPlace[] | undefined }>) {
  const jobIds: string[] = []
  for (const { posts, ...object } of objects) if (posts) jobIds.push(...await notifyComments(context, metaChannels([object])!, posts))
  const channelIds = await notifyMessages(context, objects.filter(value => !value.posts && !value.mentionedIn))
  await notifyMentions(context, objects.flatMap(({ id, mentionedIn }) => mentionedIn ? [{ id, mentionedIn }] : []))
  return { channelIds, jobIds }
}

async function notifyMessages(context: EngineContext, objects: Array<{ object: 'page' | 'instagram', id: string, reactedTo?: string[] | undefined }>) {
  const matching = metaChannels(objects)
  if (!matching) return []
  await ensureChecks(context, matching)
  for (const { reactedTo, ...object } of objects) if (reactedTo?.length) await readAgain(context, metaChannels([object])!, reactedTo)
  const ids = context.db.select({ id: channels.id }).from(channels).where(matching)
  return makeDue(context.db, inArray(conversationChecks.channelId, ids), clock(context))
}

/**
 * Has the next sync read the conversations of these messages, or the channel's
 * newest one when none of them is stored under the ID Meta gave.
 */
async function readAgain(context: EngineContext, channel: SQL, messageIds: string[]) {
  const rows = await context.db.select({ id: channels.id }).from(channels).where(channel)
  for (const { id } of rows) {
    const named = await context.db.selectDistinct({ id: directMessages.conversationId }).from(directMessages)
      .where(and(eq(directMessages.channelId, id), inArray(directMessages.externalId, messageIds)))
    const found = named.length ? named : await context.db.select({ id: conversations.id }).from(conversations)
      .where(eq(conversations.channelId, id)).orderBy(desc(conversations.lastMessageAt)).limit(1)
    if (found.length) await context.db.update(conversations).set({ updatedTime: new Date(0) }).where(inArray(conversations.id, found.map(row => row.id)))
  }
}

/** The channels Meta's objects are; undefined for none. */
function metaChannels(objects: Array<{ object: 'page' | 'instagram', id: string }>) {
  const pages = objects.filter(value => value.object === 'page').map(value => value.id)
  const accounts = objects.filter(value => value.object === 'instagram').map(value => value.id)
  return or(
    pages.length ? and(eq(channels.platform, 'meta'), eq(channels.kind, 'facebook_page'), inArray(channels.externalId, pages)) : undefined,
    accounts.length ? and(inArray(channels.platform, ['meta', 'instagram']), eq(channels.kind, 'instagram_account'), inArray(channels.externalId, accounts)) : undefined)
}

type Channel = typeof channels.$inferSelect

const latest = (dates: Date[]) => dates.length ? new Date(Math.max(...dates.map(value => value.getTime()))) : null

/**
 * Stores one conversation and its messages in one transaction. A message
 * stored once stays as it was, but for the emoji the person has put on it
 * since. Webhooks hear of each
 * inbound message the first time it is stored, oldest first, when it was sent
 * after `announceSince`: a channel's history, read on its first syncs, is not
 * announced, so an auto-responder only sees new messages.
 */
export async function storeConversation(context: EngineContext, channel: Channel, platform: MessagingPlatform, conversation: PlatformConversation,
  messages: PlatformMessage[], now: Date, announceSince: Date) {
  // A message past retention was deleted, or soon will be: it is not stored (and announced) again.
  const horizon = now.getTime() - messagesRetentionMs
  const unique = [...new Map(messages.filter(message => message.sentAt.getTime() >= horizon).map(message => [message.externalId, message])).values()]
  const lastInbound = latest(unique.filter(message => !message.fromChannel).map(message => message.sentAt))
  const lastMessage = latest(unique.map(message => message.sentAt)) ?? conversation.updatedAt
  const participant = conversation.participant
  const keep = (column: string) => sql`case when excluded.participant_external_id is not null then excluded.${sql.identifier(column)}
    else ${sql.identifier('conversations')}.${sql.identifier(column)} end`
  await context.db.transaction(async transaction => {
    const [stored] = await transaction.insert(conversations).values({ organizationId: channel.organizationId, channelId: channel.id, platform,
      externalId: conversation.externalId, participantExternalId: participant?.externalId ?? null, participantName: participant?.name ?? null,
      participantUsername: participant?.username ?? null, updatedTime: conversation.updatedAt, lastInboundAt: lastInbound, lastMessageAt: lastMessage,
      createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: [conversations.channelId, conversations.externalId], set: {
        participantExternalId: keep('participant_external_id'), participantName: keep('participant_name'), participantUsername: keep('participant_username'),
        updatedTime: sql`excluded.updated_time`,
        // `greatest` skips nulls: a page without the person's messages keeps the stored time.
        lastInboundAt: sql`greatest(${conversations.lastInboundAt}, excluded.last_inbound_at)`,
        lastMessageAt: sql`greatest(${conversations.lastMessageAt}, excluded.last_message_at)`, updatedAt: now,
      } }).returning()
    if (!unique.length) return
    // Only the rows stored for the first time come back.
    const inserted = await transaction.insert(directMessages).values(unique.map(message => ({ organizationId: channel.organizationId, channelId: channel.id,
      conversationId: stored!.id, externalId: message.externalId, direction: message.fromChannel ? 'out' as const : 'in' as const, text: message.text,
      attachments: message.attachments, replyToExternalId: message.replyToExternalId ?? null, personReaction: message.personReaction ?? null,
      sentAt: message.sentAt, firstSeenAt: now })))
      .onConflictDoNothing({ target: [directMessages.channelId, directMessages.externalId] }).returning()
    await updateReactions(transaction, channel, unique, new Set(inserted.map(row => row.externalId)), now)
    const received = inserted.filter(row => row.direction === 'in' && row.sentAt >= announceSince).sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
    await emitWebhookEvents(transaction, { organizationId: channel.organizationId, type: 'message.received', channelId: channel.id, occurredAt: now,
      items: received.map(message => ({ channelId: channel.id, conversationId: stored!.id, messageId: message.id, platform,
        participant: { name: stored!.participantName, username: stored!.participantUsername }, text: message.text, attachments: message.attachments,
        sentAt: message.sentAt.toISOString() })) })
  })
}

/** Brings the person's reactions on messages already stored up to date, where the platform said what they are. */
async function updateReactions(transaction: Executor, channel: Channel, messages: PlatformMessage[], isNew: Set<string>, now: Date) {
  const said = new Map(messages.filter(message => message.personReaction !== undefined && !isNew.has(message.externalId)).map(message => [message.externalId, message.personReaction ?? null]))
  if (!said.size) return
  const known = await transaction.select({ id: directMessages.id, externalId: directMessages.externalId, reaction: directMessages.personReaction }).from(directMessages)
    .where(and(eq(directMessages.channelId, channel.id), inArray(directMessages.externalId, [...said.keys()]), isNull(directMessages.deletedAt)))
  const moved = known.filter(row => row.reaction !== said.get(row.externalId))
  for (const row of moved) await transaction.update(directMessages).set({ personReaction: said.get(row.externalId)! }).where(eq(directMessages.id, row.id))
  if (moved.length) await queueControlEvent(transaction, 'messages.changed', channel.organizationId, now)
}

type SyncResult = { kind: 'ok', pending: boolean } | { kind: 'unavailable', reason: string }

/**
 * One sync: the newest page of conversations, then the messages of each
 * whose `updated_time` moved since it was stored. Each request spends one
 * call from the budget; conversations the budget leaves out are read on a
 * sync a minute later (`pending`), and are not marked as read meanwhile.
 */
async function syncChannel(context: EngineContext, channel: Channel, announceSince: Date, budget?: CallBudget): Promise<SyncResult> {
  const adapter = context.adapters.get(channel.platform)
  const rules = adapter?.messageRules?.(channel.kind)
  if (!adapter?.conversations || !adapter.conversationMessages || !rules) return { kind: 'unavailable', reason: 'Messages are not read on this channel.' }
  const { app, token } = await channelDriver(context, context.db, channel)
  const target = channelTarget(channel)
  const listed = await adapter.conversations(app, { channel: target, token })
  if (listed.kind === 'unavailable') return listed
  const ids = listed.conversations.map(conversation => conversation.externalId)
  const stored = ids.length ? await context.db.select({ externalId: conversations.externalId, updatedTime: conversations.updatedTime }).from(conversations)
    .where(and(eq(conversations.channelId, channel.id), inArray(conversations.externalId, ids))) : []
  const known = new Map(stored.map(row => [row.externalId, row.updatedTime.getTime()]))
  let pending = false
  for (const conversation of listed.conversations) {
    const before = known.get(conversation.externalId)
    if (before !== undefined && before >= conversation.updatedAt.getTime()) continue
    if (budget && !budget.take(channel)) {
      pending = true
      break
    }
    let messages: PlatformMessage[]
    try {
      messages = await adapter.conversationMessages(app, { channel: target, token, conversationExternalId: conversation.externalId })
    } catch (error) {
      if (error instanceof RateLimited || error instanceof ReauthRequired) throw error
      // One conversation that cannot be read does not hold up the others; it is tried on the next sync.
      log('warn', 'conversation read failed', { channelId: channel.id, ...errorFields(error) })
      continue
    }
    await storeConversation(context, channel, rules.platform, conversation, messages, clock(context), announceSince)
  }
  return { kind: 'ok', pending }
}

/**
 * Syncs due channels, one after another: each claimed under `FOR UPDATE SKIP
 * LOCKED` with a lease, so two workers never read the same channel at once.
 * Spends from the call budget of the channel's app; a channel the budget cannot pay
 * for is released for the next pass.
 */
export async function collectDueConversations(context: EngineContext, budget?: CallBudget, limit = syncsPerPass) {
  const messaging = messagingChannels(context)
  if (!messaging) return { synced: 0, failed: 0 }
  await ensureChecks(context)
  const now = clock(context)
  const leaseEnd = new Date(now.getTime() + syncLeaseMs)
  const readable = await withinBudget(budget)
  const claimed = await context.db.transaction(async transaction => {
    const rows = await transaction.select({ check: conversationChecks, channel: channels }).from(conversationChecks)
      .innerJoin(channels, eq(channels.id, conversationChecks.channelId))
      .where(and(lte(conversationChecks.nextCheckAt, now), or(isNull(conversationChecks.backoffUntil), lte(conversationChecks.backoffUntil, now)), messaging, isNull(channels.browserAccountId),
        accessUsable(now), readable))
      .orderBy(asc(conversationChecks.nextCheckAt)).limit(limit).for('update', { of: conversationChecks, skipLocked: true })
    if (rows.length) {
      await transaction.update(conversationChecks).set({ checkedAt: now, nextCheckAt: leaseEnd, updatedAt: now })
        .where(inArray(conversationChecks.channelId, rows.map(row => row.check.channelId)))
    }
    return rows
  })

  let synced = 0
  let failed = 0
  for (const { check, channel } of claimed) {
    const save = (values: Partial<typeof conversationChecks.$inferInsert> & { nextCheckAt: Date }) => context.db.update(conversationChecks)
      // A sync asked for while this one ran keeps its earlier time.
      .set({ ...values, updatedAt: clock(context), nextCheckAt: sql`least(${values.nextCheckAt}::timestamptz,
        case when ${conversationChecks.nextCheckAt} < ${leaseEnd}::timestamptz then ${conversationChecks.nextCheckAt} end)` })
      .where(eq(conversationChecks.channelId, channel.id))
    if (budget && (!(await budget.allows(channel)) || !budget.take(channel))) {
      // Not paid for: released as it was, for the next pass.
      await context.db.update(conversationChecks).set({ checkedAt: check.checkedAt, nextCheckAt: check.nextCheckAt, updatedAt: clock(context) })
        .where(eq(conversationChecks.channelId, channel.id))
      continue
    }
    try {
      const result = await syncChannel(context, channel, check.createdAt, budget)
      const finished = clock(context)
      if (result.kind === 'unavailable') {
        await save({ failureCount: 0, rateLimitCount: 0, backoffUntil: null, lastError: result.reason.slice(0, 500),
          nextCheckAt: new Date(finished.getTime() + unavailableSyncRetryMs) })
      } else {
        await save({ failureCount: 0, rateLimitCount: 0, backoffUntil: null, lastError: null,
          nextCheckAt: new Date(finished.getTime() + (result.pending ? minSyncGapMs : conversationSyncIntervalMs)) })
      }
      synced++
    } catch (error) {
      const finished = clock(context)
      failed++
      if (error instanceof RateLimited) {
        const count = check.rateLimitCount + 1
        const until = new Date(finished.getTime() + conversationBackoffMs(count))
        // The backoff holds even against a sync asked for meanwhile.
        await context.db.update(conversationChecks).set({ rateLimitCount: count, backoffUntil: until, nextCheckAt: until, lastError: error.message.slice(0, 500),
          updatedAt: finished }).where(eq(conversationChecks.channelId, channel.id))
        log('warn', 'conversations rate limited', { channelId: channel.id, until: until.toISOString() })
        continue
      }
      if (error instanceof ReauthRequired) await markNeedsReauth(context, channel, 'read_refused')
      const failures = check.failureCount + 1
      await save({ failureCount: failures, lastError: (error instanceof Error ? error.message : 'Reading conversations failed').slice(0, 500),
        nextCheckAt: new Date(finished.getTime() + responseRetryDelayMs(failures)) })
      log('warn', 'conversations sync failed', { channelId: channel.id, failures, ...errorFields(error) })
    }
  }
  return { synced, failed }
}

/**
 * The tenant's conversations, newest first by their last message; `after`
 * continues from the previous page. `lastMessage` is the newest stored one.
 * `search` keeps those with the words in the person's name, username or phone
 * number, or in a message, whose newest one is then `match`.
 */
export async function listConversations(context: EngineContext, organizationId: string, options: { channelId?: string, search?: string, after?: string, limit: number }) {
  const after = options.after ? decodeCursor(options.after) : null
  const { search } = options
  const phone = search ? phoneDigits(search) : null
  const written = search ? and(isNull(directMessages.deletedAt), contains(directMessages.text, search)) : undefined
  const found = await context.db.select({ row: conversations, kind: channels.kind }).from(conversations).innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(and(eq(conversations.organizationId, organizationId), options.channelId ? eq(conversations.channelId, options.channelId) : undefined,
      search ? or(contains(conversations.participantName, personWords(search)), contains(conversations.participantUsername, personWords(search)),
        phone ? and(eq(conversations.platform, 'whatsapp'), contains(conversations.participantExternalId, phone)) : undefined,
        exists(context.db.select({ one: sql`1` }).from(directMessages).where(and(eq(directMessages.conversationId, conversations.id), written)))) : undefined,
      after ? sql`(${conversations.lastMessageAt}, ${conversations.id}) < (${after.firstSeenAt}, ${after.id})` : undefined))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id)).limit(options.limit)
  const rows = found.map(({ row }) => row)
  const newest = rows.length ? await context.db.selectDistinctOn([directMessages.conversationId], {
    conversationId: directMessages.conversationId, direction: directMessages.direction, text: directMessages.text, sentAt: directMessages.sentAt,
    deletedAt: directMessages.deletedAt, personReaction: directMessages.personReaction,
  }).from(directMessages).where(inArray(directMessages.conversationId, rows.map(row => row.id)))
    .orderBy(directMessages.conversationId, desc(directMessages.sentAt), desc(directMessages.id)) : []
  const last = new Map(newest.map(row => [row.conversationId, row]))
  // The newest message with the words, when it was not the person's name that had them.
  const matching = search && rows.length ? await context.db.selectDistinctOn([directMessages.conversationId], {
    conversationId: directMessages.conversationId, id: directMessages.id, direction: directMessages.direction, text: directMessages.text, sentAt: directMessages.sentAt,
  }).from(directMessages).where(and(inArray(directMessages.conversationId, rows.map(row => row.id)), written))
    .orderBy(directMessages.conversationId, desc(directMessages.sentAt), desc(directMessages.id)) : []
  const match = new Map(matching.map(({ conversationId, sentAt, ...message }) => [conversationId, { ...message, sentAt: sentAt.toISOString() }]))
  const end = rows.at(-1)
  return {
    conversations: found.map(({ row, kind }) => ({ ...conversationView(row, kind, last.get(row.id) ?? null), ...(search ? { match: match.get(row.id) ?? null } : {}) })),
    ...(search ? { search } : {}),
    next: end && rows.length === options.limit ? encodeCursor(end.lastMessageAt, end.id) : null,
  }
}

/** One of the tenant's conversations, as the list shows it: the dashboard reads its window before submitting. */
export async function getConversation(context: EngineContext, organizationId: string, conversationId: string) {
  const [found] = await context.db.select({ row: conversations, kind: channels.kind }).from(conversations).innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(and(eq(conversations.organizationId, organizationId), eq(conversations.id, conversationId))).limit(1)
  if (!found) throw notFound('Conversation')
  const { row, kind } = found
  const [message] = await context.db.select({ direction: directMessages.direction, text: directMessages.text, sentAt: directMessages.sentAt, deletedAt: directMessages.deletedAt,
    personReaction: directMessages.personReaction }).from(directMessages)
    .where(eq(directMessages.conversationId, row.id)).orderBy(desc(directMessages.sentAt), desc(directMessages.id)).limit(1)
  return { conversation: conversationView(row, kind, message ?? null) }
}

/** A WhatsApp participant's phone number, as `+<digits>`, when Meta gave it; null elsewhere. */
export function participantPhone(row: Pick<typeof conversations.$inferSelect, 'platform' | 'participantExternalId'>) {
  return row.platform === 'whatsapp' && row.participantExternalId && /^\d{5,20}$/.test(row.participantExternalId) ? `+${row.participantExternalId}` : null
}

function conversationView(row: typeof conversations.$inferSelect, kind: typeof channels.$inferSelect['kind'], message: Pick<typeof directMessages.$inferSelect, 'direction' | 'text' | 'sentAt' | 'deletedAt' | 'personReaction'> | null) {
  const phone = participantPhone(row)
  // Only Meta's APIs have a 24-hour answering window: a linked WhatsApp account answers as the phone does.
  const window = ['messenger', 'instagram', 'whatsapp'].includes(row.platform) && kind !== 'whatsapp_linked'
  return { id: row.id, channelId: row.channelId, platform: row.platform,
    participant: { name: row.participantName, username: row.participantUsername, ...(phone ? { phone } : {}) },
    lastMessageAt: row.lastMessageAt.toISOString(), lastInboundAt: row.lastInboundAt?.toISOString() ?? null,
    windowOpenUntil: window ? windowOpenUntil(row.lastInboundAt)?.toISOString() ?? null : null, ...(window ? {} : { window: false as const }),
    ...(row.blockedAt ? { blockedAt: row.blockedAt.toISOString() } : {}),
    // Known only by a display name (the site gives nothing that identifies the person): read, never answered.
    ...(isSyntheticId(row.externalId) ? { sendable: false as const } : {}),
    lastMessage: message ? { direction: message.direction, text: message.text, sentAt: message.sentAt.toISOString(),
      ...(message.personReaction ? { personReaction: message.personReaction } : {}), ...(message.deletedAt ? { deletedAt: message.deletedAt.toISOString() } : {}) } : null }
}

/** The message another one quotes, short; null for one that is not stored (any more). */
function quotedView(message: typeof directMessages.$inferSelect | undefined) {
  return message && !message.deletedAt ? { id: message.id, direction: message.direction, text: Array.from(message.text).slice(0, maxQuotedLength).join(''),
    attachmentType: message.attachments[0]?.type ?? null } : null
}

/** One conversation's stored messages, newest first; `before` continues from the previous page. `outgoingKey` names the engine's send. */
export async function listConversationMessages(context: EngineContext, organizationId: string, conversationId: string, options: { before?: string, limit: number }) {
  const [conversation] = await context.db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.organizationId, organizationId), eq(conversations.id, conversationId))).limit(1)
  if (!conversation) throw notFound('Conversation')
  const before = options.before ? decodeCursor(options.before) : null
  const outgoingKey = sql<string | null>`(select ${outgoingMessages.requestKey} from ${outgoingMessages}
    where ${outgoingMessages.channelId} = ${directMessages.channelId} and ${outgoingMessages.platformMessageId} = ${directMessages.externalId} limit 1)`
  // What the engine sent as a quote and what the platform said: Meta's reads name no quoted message.
  const quotedId = sql<string | null>`coalesce(${directMessages.replyToExternalId}, (select ${outgoingMessages.replyToExternalId} from ${outgoingMessages}
    where ${outgoingMessages.channelId} = ${directMessages.channelId} and ${outgoingMessages.platformMessageId} = ${directMessages.externalId} limit 1))`
  const rows = await context.db.select({ message: directMessages, outgoingKey, quotedId }).from(directMessages)
    .where(and(eq(directMessages.conversationId, conversationId),
      before ? sql`(${directMessages.sentAt}, ${directMessages.id}) < (${before.firstSeenAt}, ${before.id})` : undefined))
    .orderBy(desc(directMessages.sentAt), desc(directMessages.id)).limit(options.limit)
  const quotedIds = [...new Set(rows.map(row => row.quotedId).filter(id => id !== null))]
  const quoted = new Map((quotedIds.length ? await context.db.select().from(directMessages)
    .where(and(eq(directMessages.conversationId, conversationId), inArray(directMessages.externalId, quotedIds))) : []).map(message => [message.externalId, message]))
  const end = rows.at(-1)
  return {
    messages: rows.map(({ message, outgoingKey, quotedId }) => ({ id: message.id, direction: message.direction, text: message.text, attachments: message.attachments,
      sentAt: message.sentAt.toISOString(), ...(outgoingKey ? { outgoingKey } : {}), ...(message.reaction ? { reaction: message.reaction } : {}), ...(message.personReaction ? { personReaction: message.personReaction } : {}),
      ...(message.editedAt ? { editedAt: message.editedAt.toISOString() } : {}), ...(message.deletedAt ? { deletedAt: message.deletedAt.toISOString() } : {}),
      ...(quotedId ? { replyTo: quotedView(quoted.get(quotedId)) } : {}) })),
    next: end && rows.length === options.limit ? encodeCursor(end.message.sentAt, end.message.id) : null,
  }
}
