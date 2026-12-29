import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget, lockControls, readPublishing } from './channels.js'
import { recordEvent, type EngineContext } from './context.js'
import { TransientCredentialError } from './credentials.js'
import type { Executor } from './db/client.js'
import { channels, events, mentions } from './db/schema.js'
import { conflict, EngineError, invalid, notFound } from './errors.js'
import { advisoryLock, dashboardIdentifier, hex64, sha256Json } from './exactly-once.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { driverFor, failure, recordRefusal, refusal } from './moderation.js'
import type { ReplyOutcome } from './platforms/types.js'
import { mentionAnswerAvailability, mentionAnswerDeletion } from './reply-availability.js'
import { fitsLength } from './text-length.js'

// Answers to posts of others that name the account (docs/api.md, "Answering a
// mention"): what a person wrote, sent at once under the mention. As an
// engagement comment: no queue, never retried, and what became of it is in the
// event log, where it is accepted before the platform request. A mention is
// answered once: after an answer that went out, or may have, there is no other,
// unless a person deletes it.

export const mentionAnswerSchema = z.strictObject({
  requestKey: hex64,
  /** The control plane's ID of this answer. */
  answerId: dashboardIdentifier,
  digest: hex64,
  // Already trimmed by the control plane: the digest covers the exact text.
  text: z.string().min(1).max(10_000).refine(value => value.trim() === value, 'must be trimmed'),
  approvedByUserId: dashboardIdentifier,
  approvedAt: z.iso.datetime({ offset: true }),
})
export type MentionAnswerSubmission = z.infer<typeof mentionAnswerSchema>

/** The person who deletes an answer. */
export const deleteMentionAnswerSchema = z.strictObject({ byUserId: dashboardIdentifier })

export const mentionAnswerDigest = (mentionId: string, text: string) => sha256Json(['social-mention-answer-v1', mentionId, text])
export const mentionAnswerRequestKey = (organizationId: string, answerId: string, digest: string) => sha256Json(['social-mention-answer-send-v1', organizationId, answerId, digest])

export type MentionAnswerState = 'sending' | 'sent' | 'failed' | 'uncertain'
/** What became of a mention's answer: IDs and codes only, never the text. */
export interface MentionAnswerView {
  answerId: string
  requestKey: string
  state: MentionAnswerState
  errorCode: string | null
  externalId: string | null
  url: string | null
  approvedByUserId: string
  acceptedAt: string
  settledAt: string | null
  /** When a person deleted it from here: the mention can be answered again. */
  deletedAt: string | null
}

/** An accepted answer without an outcome after this long lost its engine midway: it may have gone out. */
const interruptedMs = 10 * 60_000

const prefix = 'mention_answer.'
const acceptedKind = `${prefix}accepted`
const deletedKind = `${prefix}deleted`
const settledKinds = ['sent', 'failed', 'uncertain'].map(state => `${prefix}${state}`)
const acceptedDetail = z.object({ mentionId: z.string(), requestKey: z.string(), answerId: z.string(), approvedByUserId: z.string() })
const deletedDetail = z.object({ requestKey: z.string() })
const settledDetail = z.object({ requestKey: z.string(), code: z.string().optional(), externalId: z.string().optional(), url: z.string().optional() })

/** Every answer to these mentions, newest first. */
async function storedAnswers(executor: Executor, organizationId: string, mentionIds: string[]) {
  if (!mentionIds.length) return []
  const rows = await executor.select({ kind: events.kind, detail: events.detail, createdAt: events.createdAt }).from(events)
    .where(and(eq(events.organizationId, organizationId), inArray(events.kind, [acceptedKind, ...settledKinds, deletedKind]), inArray(sql`${events.detail} ->> 'mentionId'`, mentionIds)))
    .orderBy(desc(events.id))
  const settled = new Map(rows.filter(row => settledKinds.includes(row.kind)).map(row => [settledDetail.parse(row.detail).requestKey, row]))
  const deleted = new Map(rows.filter(row => row.kind === deletedKind).map(row => [deletedDetail.parse(row.detail).requestKey, row.createdAt]))
  return rows.filter(row => row.kind === acceptedKind).map((row) => {
    const { mentionId, ...accepted } = acceptedDetail.parse(row.detail)
    const outcome = settled.get(accepted.requestKey)
    const detail = outcome ? settledDetail.parse(outcome.detail) : null
    // Event times are the database's, so this is the real clock.
    const interrupted = !outcome && Date.now() - row.createdAt.getTime() > interruptedMs
    const view: MentionAnswerView = { ...accepted, state: outcome ? outcome.kind.slice(prefix.length) as MentionAnswerState : interrupted ? 'uncertain' : 'sending',
      errorCode: interrupted ? 'interrupted' : detail?.code ?? null,
      externalId: detail?.externalId ?? null, url: detail?.url ?? null, acceptedAt: row.createdAt.toISOString(), settledAt: outcome?.createdAt.toISOString() ?? null,
      deletedAt: deleted.get(accepted.requestKey)?.toISOString() ?? null }
    return { mentionId, view }
  })
}

/** The answer to show with each mention: its newest. */
export async function mentionAnswers(executor: Executor, organizationId: string, mentionIds: string[]) {
  return new Map((await storedAnswers(executor, organizationId, mentionIds)).reverse().map(({ mentionId, view }) => [mentionId, view]))
}

/**
 * Sends one answer a person wrote to a mention of the tenant's. Under the
 * mention's lock: a known request key returns what became of it, any other is
 * refused while an answer is on its way, went out or may have. The acceptance
 * commits before the platform request.
 */
export async function answerMention(context: EngineContext, organizationId: string, mentionId: string, input: MentionAnswerSubmission): Promise<{ answer: MentionAnswerView, created: boolean }> {
  const digest = mentionAnswerDigest(mentionId, input.text)
  if (digest !== input.digest) throw invalid('digest_mismatch', 'The text does not match the approved digest')
  if (mentionAnswerRequestKey(organizationId, input.answerId, digest) !== input.requestKey) throw invalid('request_key_mismatch', 'Unexpected request key')

  type Accepted = { existing: MentionAnswerView } | { channel: typeof channels.$inferSelect, mention: typeof mentions.$inferSelect }
  const accepted = await context.db.transaction(async (transaction): Promise<Accepted> => {
    await advisoryLock(transaction, `mention-answer:${mentionId}`)
    const [found] = await transaction.select({ mention: mentions, channel: channels }).from(mentions).innerJoin(channels, eq(channels.id, mentions.channelId))
      .where(and(eq(mentions.id, mentionId), eq(mentions.organizationId, organizationId))).limit(1)
    if (!found) throw notFound('Mention')
    const answers = (await storedAnswers(transaction, organizationId, [mentionId])).map(({ view }) => view)
    const existing = answers.find(answer => answer.requestKey === input.requestKey)
    if (existing) return { existing }
    if (answers.some(answer => answer.state !== 'failed' && !answer.deletedAt)) throw conflict('already_answered', 'This mention already has an answer')
    const { mention, channel } = found
    if (mention.answeredAt) throw conflict('already_answered', 'This mention was answered on the platform')
    const availability = mentionAnswerAvailability(context, channel, mention.kind)
    if (!availability.available) {
      if (availability.reason === 'missing_permission') {
        throw conflict('missing_permission', `Answering needs the ${availability.permission} permission; connect the channel again`, { permission: availability.permission })
      }
      if (availability.reason === 'channel_inactive') throw conflict('channel_inactive', 'The channel needs to be reconnected')
      throw conflict('not_supported', 'This mention cannot be answered from here')
    }
    const unit = context.adapters.get(channel.platform)?.mentionAnswerRules?.(channel.kind, mention.kind)?.lengthUnit ?? 'characters'
    if (!fitsLength(input.text, availability.maxLength, unit)) {
      throw new EngineError(400, 'text_too_long', `Answers on this channel are at most ${availability.maxLength} ${unit === 'bytes' ? 'bytes' : 'characters'}`, { maxLength: availability.maxLength, unit })
    }
    await lockControls(transaction, organizationId)
    const controls = await readPublishing(transaction, organizationId)
    if (controls.paused || controls.pausedChannelIds.includes(channel.id)) throw conflict('paused', 'Publishing is paused')
    await recordEvent(transaction, { organizationId, kind: acceptedKind, channelId: channel.id,
      detail: { mentionId, requestKey: input.requestKey, answerId: input.answerId, approvedByUserId: input.approvedByUserId } })
    return { channel, mention }
  })
  if ('existing' in accepted) return { answer: accepted.existing, created: false }

  const { channel, mention } = accepted
  let outcome: ReplyOutcome
  try {
    outcome = await sendAccepted(context, channel, mention, input.text)
  } catch (error) {
    // Unexpected failure inside the adapter: the answer may exist.
    log('error', 'mention answer send threw', { channelId: channel.id, ...errorFields(error) })
    outcome = { kind: 'uncertain', code: 'internal', detail: 'Unexpected error during the answer' }
  }
  await recordEvent(context.db, { organizationId, kind: `${prefix}${outcome.kind}`, channelId: channel.id, detail: { mentionId, requestKey: input.requestKey,
    ...(outcome.kind === 'sent' ? { externalId: outcome.externalId, ...(outcome.url ? { url: outcome.url } : {}) } : { code: outcome.code }) } })
  if (outcome.kind === 'failed') await recordRefusal(context, channel, outcome)
  log('info', 'mention answer finished', { channelId: channel.id, outcome: outcome.kind, ...(outcome.kind === 'sent' ? {} : { code: outcome.code }) })
  const stored = (await storedAnswers(context.db, organizationId, [mentionId])).find(({ view }) => view.requestKey === input.requestKey)
  return { answer: stored!.view, created: true }
}

async function sendAccepted(context: EngineContext, channel: typeof channels.$inferSelect, mention: typeof mentions.$inferSelect, text: string): Promise<ReplyOutcome> {
  let driver
  try {
    driver = await channelDriver(context, context.db, channel)
  } catch (error) {
    if (error instanceof TransientCredentialError) return { kind: 'failed', retryable: true, code: 'token_refresh_failed', detail: error.message }
    return { kind: 'failed', retryable: false, code: 'channel_inactive', detail: error instanceof Error ? error.message : 'Channel unavailable' }
  }
  return context.adapters.get(channel.platform)!.answerMention!(driver.app, { channel: channelTarget(channel), token: driver.token, mentionExternalId: mention.externalId, text })
}

/** An answer that is on the platform, as far as is known, and which one it is. */
export const deletable = (answer: MentionAnswerView | undefined): answer is MentionAnswerView & { externalId: string } =>
  answer?.state === 'sent' && Boolean(answer.externalId) && !answer.deletedAt

/**
 * Deletes on the platform the answer this engine sent to a mention: nothing
 * anyone else wrote can be named. It stays `sent`, with `deletedAt`, and the
 * mention can be answered again. Asked again, it changes nothing.
 */
export async function deleteMentionAnswer(context: EngineContext, organizationId: string, mentionId: string, input: z.infer<typeof deleteMentionAnswerSchema>): Promise<{ answer: MentionAnswerView }> {
  const [found] = await context.db.select({ mention: mentions, channel: channels }).from(mentions).innerJoin(channels, eq(channels.id, mentions.channelId))
    .where(and(eq(mentions.id, mentionId), eq(mentions.organizationId, organizationId))).limit(1)
  if (!found) throw notFound('Mention')
  const { mention, channel } = found
  const newest = async (executor: Executor) => (await mentionAnswers(executor, organizationId, [mentionId])).get(mentionId)
  const answer = await newest(context.db)
  if (answer?.deletedAt) return { answer }
  if (answer?.state !== 'sent') throw conflict('not_sent', 'Only a sent answer can be deleted', answer ? { state: answer.state } : undefined)
  if (!deletable(answer)) throw conflict('reply_unknown', 'The platform did not say which answer this is; delete it there')
  const availability = mentionAnswerDeletion(context, channel, mention.kind)
  if (!availability.available) throw refusal(availability.reason, availability.permission)

  const driver = await driverFor(context, channel)
  const outcome = await context.adapters.get(channel.platform)!.deleteMentionAnswer!(driver.app,
    { channel: channelTarget(channel), token: driver.token, mentionExternalId: mention.externalId, answerExternalId: answer.externalId })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'mention answer not deleted', { channelId: channel.id, code: outcome.code })
    if (outcome.code === 'comment_gone') throw conflict('comment_gone', 'The platform does not find the answer; it may already be deleted')
    throw failure(outcome)
  }
  return context.db.transaction(async (transaction) => {
    await advisoryLock(transaction, `mention-answer:${mentionId}`)
    const stored = (await storedAnswers(transaction, organizationId, [mentionId])).find(({ view }) => view.requestKey === answer.requestKey)!.view
    // Another request for the same answer was first.
    if (stored.deletedAt) return { answer: stored }
    await recordEvent(transaction, { organizationId, kind: deletedKind, channelId: channel.id, detail: { mentionId, requestKey: answer.requestKey, byUserId: input.byUserId } })
    // Google's own word that the review is answered, until it is read again.
    await transaction.update(mentions).set({ answeredAt: null }).where(eq(mentions.id, mentionId))
    return { answer: (await newest(transaction))! }
  })
}
