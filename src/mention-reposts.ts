import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget, lockControls, readPublishing } from './channels.js'
import { recordEvent, type EngineContext } from './context.js'
import { TransientCredentialError } from './credentials.js'
import type { Executor } from './db/client.js'
import { channels, events, mentions, type MentionKind } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { advisoryLock, dashboardIdentifier } from './exactly-once.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { driverFor, failure, recordRefusal, refusal } from './moderation.js'
import type { ReplyOutcome } from './platforms/types.js'
import { mentionRepostAvailability, mentionRepostUndo } from './reply-availability.js'

// Reposting a post of somebody else's that names the account (docs/api.md,
// "Reposting a mention"): one press of a person's, carried out at once. As a
// mention's answer: no queue, never tried again by itself, and what became of
// it is in the event log, where it is accepted before the platform request.
// The mention itself is the request's key: it is reposted once, and after a
// repost that went out, or may have, there is no other, unless a person takes it back.

export const mentionRepostSchema = z.strictObject({ byUserId: dashboardIdentifier })

export type MentionRepostState = 'sending' | 'sent' | 'failed' | 'uncertain'
/** What became of a mention's repost: IDs and codes only. */
export interface MentionRepostView {
  state: MentionRepostState
  errorCode: string | null
  externalId: string | null
  byUserId: string
  acceptedAt: string
  settledAt: string | null
  /** When a person took it back from here: the mention can be reposted again. */
  undoneAt: string | null
  /** It can be taken back from here (`offered`). */
  undoable?: true
}

/** An accepted repost without an outcome after this long lost its engine midway: it may have gone out. */
const interruptedMs = 10 * 60_000

const prefix = 'mention_repost.'
const acceptedKind = `${prefix}accepted`
const settledKinds = ['sent', 'failed', 'uncertain'].map(state => `${prefix}${state}`)
const undoneKind = `${prefix}undone`
const acceptedDetail = z.object({ mentionId: z.string(), attemptId: z.string(), byUserId: z.string() })
const settledDetail = z.object({ attemptId: z.string(), code: z.string().optional(), externalId: z.string().optional() })
const undoneDetail = z.object({ attemptId: z.string() })

/** The newest repost of each of these mentions. */
export async function mentionReposts(executor: Executor, organizationId: string, mentionIds: string[]): Promise<Map<string, MentionRepostView>> {
  if (!mentionIds.length) return new Map()
  const rows = await executor.select({ kind: events.kind, detail: events.detail, createdAt: events.createdAt }).from(events)
    .where(and(eq(events.organizationId, organizationId), inArray(events.kind, [acceptedKind, ...settledKinds, undoneKind]), inArray(sql`${events.detail} ->> 'mentionId'`, mentionIds)))
    .orderBy(desc(events.id))
  const undone = new Map(rows.filter(row => row.kind === undoneKind).map(row => [undoneDetail.parse(row.detail).attemptId, row.createdAt]))
  const settled = new Map(rows.filter(row => row.kind !== acceptedKind && row.kind !== undoneKind).map(row => [settledDetail.parse(row.detail).attemptId, row]))
  const newest = new Map<string, MentionRepostView>()
  for (const row of rows) {
    if (row.kind !== acceptedKind) continue
    const { mentionId, attemptId, byUserId } = acceptedDetail.parse(row.detail)
    if (newest.has(mentionId)) continue
    const outcome = settled.get(attemptId)
    const detail = outcome ? settledDetail.parse(outcome.detail) : null
    // Event times are the database's, so this is the real clock.
    const interrupted = !outcome && Date.now() - row.createdAt.getTime() > interruptedMs
    newest.set(mentionId, { byUserId, state: outcome ? outcome.kind.slice(prefix.length) as MentionRepostState : interrupted ? 'uncertain' : 'sending',
      errorCode: interrupted ? 'interrupted' : detail?.code ?? null, externalId: detail?.externalId ?? null,
      acceptedAt: row.createdAt.toISOString(), settledAt: outcome?.createdAt.toISOString() ?? null,
      undoneAt: undone.get(attemptId)?.toISOString() ?? null })
  }
  return newest
}

/**
 * Reposts a mention of the tenant's as the account. Under the mention's lock:
 * a repost on its way, one that went out or may have is returned as it is;
 * one that failed or was taken back can be asked for again. The acceptance commits before the
 * platform request.
 */
export async function repostMention(context: EngineContext, organizationId: string, mentionId: string, input: z.infer<typeof mentionRepostSchema>): Promise<{ repost: MentionRepostView, created: boolean }> {
  const attemptId = randomUUID()
  type Accepted = { existing: MentionRepostView, channel: typeof channels.$inferSelect, mention: typeof mentions.$inferSelect } | { channel: typeof channels.$inferSelect, mention: typeof mentions.$inferSelect }
  const accepted = await context.db.transaction(async (transaction): Promise<Accepted> => {
    await advisoryLock(transaction, `mention-repost:${mentionId}`)
    const [found] = await transaction.select({ mention: mentions, channel: channels }).from(mentions).innerJoin(channels, eq(channels.id, mentions.channelId))
      .where(and(eq(mentions.id, mentionId), eq(mentions.organizationId, organizationId))).limit(1)
    if (!found) throw notFound('Mention')
    const existing = (await mentionReposts(transaction, organizationId, [mentionId])).get(mentionId)
    if (existing && existing.state !== 'failed' && !existing.undoneAt) return { existing, ...found }
    const { mention, channel } = found
    const availability = mentionRepostAvailability(context, channel, mention.kind)
    if (!availability.available) {
      if (availability.reason === 'missing_permission') {
        throw conflict('missing_permission', `Reposting needs the ${availability.permission} permission; connect the channel again`, { permission: availability.permission })
      }
      if (availability.reason === 'channel_inactive') throw conflict('channel_inactive', 'The channel needs to be reconnected')
      throw conflict('not_supported', 'This mention cannot be reposted from here')
    }
    await lockControls(transaction, organizationId)
    const controls = await readPublishing(transaction, organizationId)
    if (controls.paused || controls.pausedChannelIds.includes(channel.id)) throw conflict('paused', 'Publishing is paused')
    await recordEvent(transaction, { organizationId, kind: acceptedKind, channelId: channel.id, detail: { mentionId, attemptId, byUserId: input.byUserId } })
    return { channel, mention }
  })
  const { channel, mention } = accepted
  if ('existing' in accepted) return { repost: offered(context, channel, mention.kind, accepted.existing), created: false }

  let outcome: ReplyOutcome
  try {
    outcome = await sendAccepted(context, channel, mention)
  } catch (error) {
    // Unexpected failure inside the adapter: the repost may exist.
    log('error', 'mention repost threw', { channelId: channel.id, ...errorFields(error) })
    outcome = { kind: 'uncertain', code: 'internal', detail: 'Unexpected error during the repost' }
  }
  await recordEvent(context.db, { organizationId, kind: `${prefix}${outcome.kind}`, channelId: channel.id,
    detail: { mentionId, attemptId, ...(outcome.kind === 'sent' ? { externalId: outcome.externalId } : { code: outcome.code }) } })
  if (outcome.kind === 'failed') await recordRefusal(context, channel, outcome)
  log('info', 'mention repost finished', { channelId: channel.id, outcome: outcome.kind, ...(outcome.kind === 'sent' ? {} : { code: outcome.code }) })
  return { repost: offered(context, channel, mention.kind, (await mentionReposts(context.db, organizationId, [mentionId])).get(mentionId)!), created: true }
}

async function sendAccepted(context: EngineContext, channel: typeof channels.$inferSelect, mention: typeof mentions.$inferSelect): Promise<ReplyOutcome> {
  let driver
  try {
    driver = await channelDriver(context, context.db, channel)
  } catch (error) {
    if (error instanceof TransientCredentialError) return { kind: 'failed', retryable: true, code: 'token_refresh_failed', detail: error.message }
    return { kind: 'failed', retryable: false, code: 'channel_inactive', detail: error instanceof Error ? error.message : 'Channel unavailable' }
  }
  return context.adapters.get(channel.platform)!.repostMention!(driver.app, { channel: channelTarget(channel), token: driver.token, mentionExternalId: mention.externalId })
}

/** Whether this repost is one that can be taken back: it went out, and the platform said which it is. */
const undoable = (repost: MentionRepostView): repost is MentionRepostView & { externalId: string } =>
  repost.state === 'sent' && Boolean(repost.externalId) && !repost.undoneAt

/** The repost with whether it can be taken back from here now. */
export const offered = (context: EngineContext, channel: typeof channels.$inferSelect, mention: MentionKind, repost: MentionRepostView): MentionRepostView =>
  undoable(repost) && mentionRepostUndo(context, channel, mention).available ? { ...repost, undoable: true } : repost

/**
 * Takes back, on the platform, the repost of a mention sent from here: only
 * that one, by the ID it was given. It stays `sent`, with `undoneAt`, and the
 * mention can be reposted again.
 */
export async function undoMentionRepost(context: EngineContext, organizationId: string, mentionId: string, input: z.infer<typeof mentionRepostSchema>): Promise<{ repost: MentionRepostView }> {
  const [found] = await context.db.select({ mention: mentions, channel: channels }).from(mentions).innerJoin(channels, eq(channels.id, mentions.channelId))
    .where(and(eq(mentions.id, mentionId), eq(mentions.organizationId, organizationId))).limit(1)
  if (!found) throw notFound('Mention')
  const { mention, channel } = found
  const newest = async (executor: Executor) => (await mentionReposts(executor, organizationId, [mentionId])).get(mentionId)
  const repost = await newest(context.db)
  if (repost?.undoneAt) return { repost }
  if (repost?.state !== 'sent') throw conflict('not_sent', 'Only a repost that went out can be taken back', repost ? { state: repost.state } : undefined)
  if (!undoable(repost)) throw conflict('reply_unknown', 'The platform did not say which repost this is; take it back there')
  const availability = mentionRepostUndo(context, channel, mention.kind)
  if (!availability.available) throw refusal(availability.reason, availability.permission)

  const driver = await driverFor(context, channel)
  const outcome = await context.adapters.get(channel.platform)!.undoMentionRepost!(driver.app, { channel: channelTarget(channel), token: driver.token, repostExternalId: repost.externalId })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'mention repost not taken back', { channelId: channel.id, code: outcome.code })
    throw failure(outcome)
  }
  return context.db.transaction(async (transaction) => {
    await advisoryLock(transaction, `mention-repost:${mentionId}`)
    const stored = (await newest(transaction))!
    // Another request for the same repost was first, and the mention may have been reposted again since.
    if (stored.undoneAt || stored.externalId !== repost.externalId) return { repost: stored }
    await recordEvent(transaction, { organizationId, kind: undoneKind, channelId: channel.id, detail: { mentionId, attemptId: await attemptOf(transaction, organizationId, mentionId), byUserId: input.byUserId } })
    return { repost: (await newest(transaction))! }
  })
}

/** The newest repost's attempt, under the mention's lock. */
async function attemptOf(executor: Executor, organizationId: string, mentionId: string) {
  const [row] = await executor.select({ detail: events.detail }).from(events)
    .where(and(eq(events.organizationId, organizationId), eq(events.kind, acceptedKind), eq(sql`${events.detail} ->> 'mentionId'`, mentionId))).orderBy(desc(events.id)).limit(1)
  return acceptedDetail.parse(row!.detail).attemptId
}
