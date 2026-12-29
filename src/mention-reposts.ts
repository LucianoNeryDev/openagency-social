import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget, lockControls, readPublishing } from './channels.js'
import { recordEvent, type EngineContext } from './context.js'
import { TransientCredentialError } from './credentials.js'
import type { Executor } from './db/client.js'
import { channels, events, mentions } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { advisoryLock, dashboardIdentifier } from './exactly-once.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { recordRefusal } from './moderation.js'
import type { ReplyOutcome } from './platforms/types.js'
import { mentionRepostAvailability } from './reply-availability.js'

// Reposting a post of somebody else's that names the account (docs/api.md,
// "Reposting a mention"): one press of a person's, carried out at once. As a
// mention's answer: no queue, never tried again by itself, and what became of
// it is in the event log, where it is accepted before the platform request.
// The mention itself is the request's key: it is reposted once, and after a
// repost that went out, or may have, there is no other.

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
}

/** An accepted repost without an outcome after this long lost its engine midway: it may have gone out. */
const interruptedMs = 10 * 60_000

const prefix = 'mention_repost.'
const acceptedKind = `${prefix}accepted`
const settledKinds = ['sent', 'failed', 'uncertain'].map(state => `${prefix}${state}`)
const acceptedDetail = z.object({ mentionId: z.string(), attemptId: z.string(), byUserId: z.string() })
const settledDetail = z.object({ attemptId: z.string(), code: z.string().optional(), externalId: z.string().optional() })

/** The newest repost of each of these mentions. */
export async function mentionReposts(executor: Executor, organizationId: string, mentionIds: string[]): Promise<Map<string, MentionRepostView>> {
  if (!mentionIds.length) return new Map()
  const rows = await executor.select({ kind: events.kind, detail: events.detail, createdAt: events.createdAt }).from(events)
    .where(and(eq(events.organizationId, organizationId), inArray(events.kind, [acceptedKind, ...settledKinds]), inArray(sql`${events.detail} ->> 'mentionId'`, mentionIds)))
    .orderBy(desc(events.id))
  const settled = new Map(rows.filter(row => row.kind !== acceptedKind).map(row => [settledDetail.parse(row.detail).attemptId, row]))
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
      acceptedAt: row.createdAt.toISOString(), settledAt: outcome?.createdAt.toISOString() ?? null })
  }
  return newest
}

/**
 * Reposts a mention of the tenant's as the account. Under the mention's lock:
 * a repost on its way, one that went out or may have is returned as it is;
 * one that failed can be asked for again. The acceptance commits before the
 * platform request.
 */
export async function repostMention(context: EngineContext, organizationId: string, mentionId: string, input: z.infer<typeof mentionRepostSchema>): Promise<{ repost: MentionRepostView, created: boolean }> {
  const attemptId = randomUUID()
  type Accepted = { existing: MentionRepostView } | { channel: typeof channels.$inferSelect, mention: typeof mentions.$inferSelect }
  const accepted = await context.db.transaction(async (transaction): Promise<Accepted> => {
    await advisoryLock(transaction, `mention-repost:${mentionId}`)
    const [found] = await transaction.select({ mention: mentions, channel: channels }).from(mentions).innerJoin(channels, eq(channels.id, mentions.channelId))
      .where(and(eq(mentions.id, mentionId), eq(mentions.organizationId, organizationId))).limit(1)
    if (!found) throw notFound('Mention')
    const existing = (await mentionReposts(transaction, organizationId, [mentionId])).get(mentionId)
    if (existing && existing.state !== 'failed') return { existing }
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
  if ('existing' in accepted) return { repost: accepted.existing, created: false }

  const { channel, mention } = accepted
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
  return { repost: (await mentionReposts(context.db, organizationId, [mentionId])).get(mentionId)!, created: true }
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
