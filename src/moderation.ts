import { and, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { unlearnReply } from './answering/learning.js'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { TransientCredentialError } from './credentials.js'
import type { Transaction } from './db/client.js'
import { channels, events, jobs, postResponses, replies } from './db/schema.js'
import { conflict, databaseTroubleOf, EngineError, notFound } from './errors.js'
import { advisoryLock, dashboardIdentifier } from './exactly-once.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import type { DeleteReplyOutcome, HideCommentOutcome } from './platforms/types.js'
import { checkReplyLength, refuseRepeated, replyReconcileSkewMs, replyTextSchema, replyView } from './replies.js'
import { replyAvailability, replyDeletion, replyEditAvailability } from './reply-availability.js'
import { storedText } from './responses.js'
import { changeChannelStatus } from './webhooks.js'

// Hiding a comment (docs/api.md#hiding-a-comment) and deleting a reply sent
// from here (docs/api.md#deleting-a-reply), or changing its text
// (docs/api.md#editing-a-reply): a person's decision about what
// stands under the tenant's own post, carried out at once. Doing either twice
// changes nothing, so unlike a reply they need no request key and a lost
// answer is simply tried again. A paused tenant can still do both: a pause
// stops what goes out, not the clearing of abuse or of a mistake.

/**
 * On YouTube each one takes 50 units of the daily share that all the channels
 * of a Google project read their comments with (src/budget.ts), so a project
 * gets this many a Pacific day, with the replies and posts deleted and edited (src/published-posts.ts), whatever became of them.
 */
export const youtubeModerationsPerDay = 10
const moderationRequests = ['comment.hide_requested', 'reply.delete_requested', 'reply.edit_requested', 'job.delete_requested', 'job.edit_requested']

export const hideCommentSchema = z.strictObject({ hidden: z.boolean(), byUserId: dashboardIdentifier })
export const deleteReplySchema = z.strictObject({ byUserId: dashboardIdentifier })
export const editReplySchema = z.strictObject({ text: replyTextSchema, byUserId: dashboardIdentifier })

export async function setCommentHidden(context: EngineContext, organizationId: string, responseId: string, input: z.infer<typeof hideCommentSchema>) {
  const [row] = await context.db.select({ response: postResponses, channel: channels }).from(postResponses)
    .innerJoin(channels, eq(channels.id, postResponses.channelId))
    .where(and(eq(postResponses.id, responseId), eq(postResponses.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Comment')
  const { response, channel } = row
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.hideComment || adapter.moderates?.(channel.kind) === false) throw conflict('not_supported', 'Comments cannot be hidden on this platform')
  // Instagram always shows the owner's own comments, whatever is asked.
  if (response.fromChannel) throw conflict('own_comment', 'The account\'s own comment cannot be hidden')
  const availability = replyAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)

  const driver = await driverFor(context, channel)
  if (channel.platform === 'youtube' && channel.providerAppId) {
    await takeYoutubeModeration(context, channel, 'comment.hide_requested', { responseId: response.id, hidden: input.hidden })
  }
  const outcome = await adapter.hideComment(driver.app, { channel: channelTarget(channel), token: driver.token, commentExternalId: response.externalId, hidden: input.hidden })
  const now = clock(context)
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'comment not hidden', { channelId: channel.id, hidden: input.hidden, code: outcome.code })
    throw failure(outcome)
  }
  await context.db.transaction(async transaction => {
    await transaction.update(postResponses).set({ hiddenAt: input.hidden ? now : null, updatedAt: now }).where(eq(postResponses.id, response.id))
    // IDs only: never the comment's text or author.
    await recordEvent(transaction, { organizationId, kind: input.hidden ? 'comment.hidden' : 'comment.shown', jobId: response.jobId, channelId: channel.id,
      detail: { responseId: response.id, byUserId: input.byUserId } })
  })
  return { response: { id: response.id, hidden: input.hidden } }
}

/**
 * Deletes on the platform a reply this engine sent, known by its request key,
 * so nothing anyone else wrote can be named. The reply stays `sent`, with
 * `deletedAt`; the read-back response goes, and with it what the reply taught.
 * The comment is then unanswered, but gets no new automatic answer: it had
 * its decision (src/answering/pipeline.ts).
 */
export async function deleteSentReply(context: EngineContext, organizationId: string, requestKey: string, input: z.infer<typeof deleteReplySchema>) {
  const [row] = await context.db.select({ reply: replies, channel: channels, receipt: jobs.receipt }).from(replies)
    .innerJoin(channels, eq(channels.id, replies.channelId)).innerJoin(jobs, eq(jobs.id, replies.jobId))
    .where(and(eq(replies.requestKey, requestKey), eq(replies.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Reply')
  const { reply, channel, receipt } = row
  if (reply.deletedAt) return { reply: replyView(reply) }
  if (reply.state !== 'sent') throw conflict('not_sent', 'Only a sent reply can be deleted', { state: reply.state })
  if (reply.private) throw conflict('not_supported', 'A private reply is a direct message, which is not deleted here')
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.deleteReply || adapter.moderates?.(channel.kind) === false) throw conflict('not_supported', 'Replies cannot be deleted on this platform')
  // A person said it went out, and the platform never told which it is.
  if (!reply.platformReplyId) throw conflict('reply_unknown', 'The platform did not say which reply this is; delete it there')
  const availability = replyDeletion(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)

  const driver = await driverFor(context, channel)
  if (channel.platform === 'youtube' && channel.providerAppId) await takeYoutubeModeration(context, channel, 'reply.delete_requested', { replyId: reply.replyId })
  const target = { channel: channelTarget(channel), token: driver.token }
  let outcome: DeleteReplyOutcome = await adapter.deleteReply(driver.app, { ...target, replyExternalId: reply.platformReplyId })
  // Deleted already, on the platform or by a request whose answer was lost. The refusal alone does not prove it: the reply must be missing under the comment.
  if (outcome.kind === 'failed' && outcome.code === 'comment_gone' && receipt && adapter.findReply) {
    const others = await context.db.select({ id: replies.platformReplyId }).from(replies)
      .where(and(eq(replies.channelId, channel.id), ne(replies.id, reply.id), isNotNull(replies.platformReplyId), isNull(replies.deletedAt)))
    const look = await adapter.findReply(driver.app, { ...target, postExternalId: receipt.externalId, targetExternalId: reply.targetExternalId, text: reply.text,
      since: new Date((reply.attemptedAt ?? reply.createdAt).getTime() - replyReconcileSkewMs), excludeExternalIds: others.flatMap(other => other.id ? [other.id] : []) })
      .catch(() => null)
    if (look?.kind === 'not_found') outcome = { kind: 'done' }
  }
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'reply not deleted', { channelId: channel.id, replyId: reply.replyId, code: outcome.code })
    if (outcome.code === 'comment_gone') throw conflict('comment_gone', 'The platform does not find the reply; it may already be deleted')
    throw failure(outcome)
  }
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [deleted] = await transaction.update(replies).set({ deletedAt: now, updatedAt: now }).where(and(eq(replies.id, reply.id), isNull(replies.deletedAt))).returning()
    // Another request for the same reply was first.
    if (!deleted) {
      const [stored] = await transaction.select().from(replies).where(eq(replies.id, reply.id)).limit(1)
      if (!stored) throw notFound('Reply')
      return { reply: replyView(stored) }
    }
    await transaction.delete(postResponses).where(and(eq(postResponses.channelId, channel.id), eq(postResponses.externalId, reply.platformReplyId!)))
    await unlearnReply(transaction, reply)
    await recordEvent(transaction, { organizationId, kind: 'reply.deleted', jobId: reply.jobId, channelId: channel.id,
      detail: { replyId: reply.replyId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'replies.changed', organizationId, now)
    return { reply: replyView(deleted) }
  })
}

/**
 * Replaces on the platform the text of a reply this engine sent, known by
 * its request key. What was approved stays as the reply's text; the
 * read-back response says what stands there now. What the reply taught is
 * forgotten: it was not right. The same text twice is the same as once, so a
 * lost answer is tried again.
 */
export async function editSentReply(context: EngineContext, organizationId: string, requestKey: string, input: z.infer<typeof editReplySchema>) {
  const [row] = await context.db.select({ reply: replies, channel: channels, job: jobs }).from(replies)
    .innerJoin(channels, eq(channels.id, replies.channelId)).innerJoin(jobs, eq(jobs.id, replies.jobId))
    .where(and(eq(replies.requestKey, requestKey), eq(replies.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Reply')
  const { reply, channel, job } = row
  if (reply.deletedAt || job.deletedAt) throw conflict('comment_gone', 'The reply was deleted')
  if (reply.state !== 'sent') throw conflict('not_sent', 'Only a sent reply can be edited', { state: reply.state })
  if (reply.private) throw conflict('not_supported', 'A private reply is a direct message, which is not edited here')
  const adapter = adapterFor(context, channel.platform)
  const editing = replyEditAvailability(context, channel)
  if (!adapter.editReply || (!editing.available && editing.reason === 'not_supported')) throw conflict('not_supported', 'Replies cannot be edited on this platform')
  // A person said it went out, and the platform never told which it is.
  if (!reply.platformReplyId) throw conflict('reply_unknown', 'The platform did not say which reply this is; edit it there')
  if (!editing.available) throw refusal(editing.reason, editing.permission)
  checkReplyLength(adapter.replyRules!(channel.kind)!, input.text)
  await refuseRepeated(context.db, organizationId, channel.platform, input.text, reply.id)

  const driver = await driverFor(context, channel)
  if (channel.platform === 'youtube') await takeYoutubeModeration(context, channel, 'reply.edit_requested', { replyId: reply.replyId })
  const outcome = await adapter.editReply(driver.app, { channel: channelTarget(channel), token: driver.token, replyExternalId: reply.platformReplyId, text: input.text })
  if (outcome.kind === 'failed') {
    await recordRefusal(context, channel, outcome)
    log('warn', 'reply not edited', { channelId: channel.id, replyId: reply.replyId, code: outcome.code })
    if (outcome.code === 'comment_gone') throw conflict('comment_gone', 'The platform does not find the reply; it may have been deleted')
    throw failure(outcome)
  }
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [edited] = await transaction.update(replies).set({ updatedAt: now }).where(and(eq(replies.id, reply.id), isNull(replies.deletedAt))).returning()
    // Deleted by another request meanwhile.
    if (!edited) throw conflict('comment_gone', 'The reply was deleted')
    const [response] = await transaction.update(postResponses).set({ text: storedText(input.text), updatedAt: now })
      .where(and(eq(postResponses.channelId, channel.id), eq(postResponses.externalId, reply.platformReplyId!))).returning({ id: postResponses.id })
    await unlearnReply(transaction, reply)
    // IDs only: never the text.
    await recordEvent(transaction, { organizationId, kind: 'reply.edited', jobId: reply.jobId, channelId: channel.id,
      detail: { replyId: reply.replyId, byUserId: input.byUserId } })
    await queueControlEvent(transaction, 'replies.changed', organizationId, now)
    return { reply: replyView(edited, response?.id ?? null) }
  })
}

export async function driverFor(context: EngineContext, channel: typeof channels.$inferSelect) {
  try {
    return await channelDriver(context, context.db, channel)
  } catch (error) {
    if (error instanceof TransientCredentialError) throw tryAgain('The channel could not be reached')
    throw refusal('channel_inactive')
  }
}

/** What a refusal says about the channel itself: a permission its grant lacks, or a token to renew. */
export async function recordRefusal(context: EngineContext, channel: typeof channels.$inferSelect, outcome: Extract<HideCommentOutcome, { kind: 'failed' }>) {
  const now = clock(context)
  await context.db.transaction(async transaction => {
    if (outcome.permission) {
      await transaction.update(channels).set({ refusedScopes: sql`array(select distinct unnest(${channels.refusedScopes} || array[${outcome.permission}]::text[]))`,
        updatedAt: now }).where(eq(channels.id, channel.id))
    }
    if (outcome.reauth) {
      await changeChannelStatus(transaction, channel.id, 'needs_reauth', 'reply_refused', now)
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'channel.needs_reauth', channelId: channel.id, detail: { reason: 'reply_refused' } })
    }
  })
}

/** Counts the request before it is made, under the project's lock: two at once cannot both be the last. */
export async function takeYoutubeModeration(context: EngineContext, channel: typeof channels.$inferSelect, kind: string, detail: Record<string, unknown>) {
  await context.db.transaction(async transaction => {
    await advisoryLock(transaction, `hide-app:${channel.providerAppId}`)
    const pacificDay = (value: unknown) => sql`(${value} at time zone 'America/Los_Angeles')::date`
    const [today] = await transaction.select({ count: sql<number>`count(*)::int` }).from(channels)
      .innerJoin(events, and(eq(events.organizationId, channels.organizationId), eq(events.channelId, channels.id), inArray(events.kind, moderationRequests)))
      .where(and(eq(channels.providerAppId, channel.providerAppId!), gt(events.createdAt, sql`now() - interval '26 hours'`),
        // By the database's clock, as the share itself (src/budget.ts).
        sql`${pacificDay(events.createdAt)} = ${pacificDay(sql`now()`)}`))
    if (today!.count >= youtubeModerationsPerDay) throw dailyLimit()
    await recordEvent(transaction, { organizationId: channel.organizationId, kind, channelId: channel.id, detail })
  })
}

const dailyLimit = () => conflict('daily_limit', `YouTube takes ${youtubeModerationsPerDay} of these a day at most, within the day's quota`, { limit: youtubeModerationsPerDay })

export function refusal(reason: string, permission?: string) {
  if (reason === 'missing_permission') {
    return conflict('missing_permission', `This needs the ${permission} permission; connect the channel again`, permission ? { permission } : undefined)
  }
  if (reason === 'channel_inactive') return conflict('channel_inactive', 'The channel needs to be reconnected')
  return conflict('not_supported', 'This cannot be done on this channel')
}

/** How often what the platform did is written down before giving up: about three seconds, less often when the database takes long to refuse. */
const recordAttempts = 6
const recordForMs = 8_000

export const tryAgain = (message: string) => new EngineError(503, 'platform_unavailable', message, undefined, 60)

/**
 * A change to a direct message, or to who may write, that the platform got and never answered: it may stand there, so
 * the record says so and the caller is told apart from what did not happen (`detail.unconfirmed`). Asking again is safe.
 * The caller is told also when the record cannot be written.
 */
export async function unconfirmed(context: EngineContext, channel: typeof channels.$inferSelect, outcome: { code: string }, kind: string, detail: Record<string, string>) {
  log('warn', 'change not confirmed', { channelId: channel.id, kind, code: outcome.code })
  // IDs only: never the message's text or the person.
  try {
    await recordEvent(context.db, { organizationId: channel.organizationId, kind, channelId: channel.id, detail })
  } catch (error) {
    log('error', 'unconfirmed change not recorded', { channelId: channel.id, kind, ...errorFields(error) })
  }
  return new EngineError(503, 'platform_unavailable', 'The platform did not confirm it: it may have been done; asking again changes nothing twice', { unconfirmed: true }, 60)
}

/**
 * Records a change the platform confirmed, in one transaction. What was done stands whatever happens here: a record the
 * database gave up on (another transaction in the way, a lost connection) is written again, from the start. When none
 * goes through, the caller is told as for a change nobody confirmed: asking again settles it. An error of any other
 * kind would only come again, and is not hidden.
 */
export async function recordDone<T>(context: EngineContext, channel: typeof channels.$inferSelect, kind: string, detail: Record<string, string>, write: (transaction: Transaction) => Promise<T>): Promise<T> {
  const since = performance.now()
  for (let attempt = 1; ; attempt++) {
    try {
      return await context.db.transaction(write)
    } catch (error) {
      if (!databaseTroubleOf(error)) throw error
      log('warn', 'confirmed change not recorded', { channelId: channel.id, kind, attempt, ...errorFields(error) })
      if (attempt === recordAttempts || performance.now() - since > recordForMs) throw await unconfirmed(context, channel, { code: 'not_recorded' }, kind, detail)
      await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt))
    }
  }
}

export function failure(outcome: Extract<HideCommentOutcome, { kind: 'failed' }>) {
  if (outcome.permission || outcome.code === 'channel_inactive') return refusal(outcome.permission ? 'missing_permission' : 'channel_inactive', outcome.permission)
  if (outcome.code === 'comment_gone') return conflict('comment_gone', 'The comment is no longer on the platform')
  // The project's quota, or the engine's share of it, starts over at midnight Pacific.
  if (outcome.code === 'quota_exceeded' || outcome.heldBack) return dailyLimit()
  if (outcome.retryable) return tryAgain('The platform did not answer; try again')
  return conflict('platform_refused', 'The platform did not allow it')
}
