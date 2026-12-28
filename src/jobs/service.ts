import { createHash } from 'node:crypto'
import { z } from 'zod'
import { and, asc, desc, eq, gt, inArray, ne, notInArray, sql } from 'drizzle-orm'
import { accessEndsAt, accessState } from '../access.js'
import { lockControls, readPublishing } from '../channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from '../context.js'
import { emitJobOutcome } from '../webhooks.js'
import { channelDriver } from './driver.js'
import { attempts, channels, jobs, type JobLane, type JobPayload } from '../db/schema.js'
import { conflict, EngineError, invalid, notFound } from '../errors.js'
import { audioType, documentType, loadMediaInfo } from '../media.js'
import type { MediaInfo } from '../platforms/types.js'
import { refusal } from '../moderation.js'
import { replyAvailability } from '../reply-availability.js'
import type { Executor } from '../db/client.js'
import { lastStartMs } from './worker.js'
import { textLength } from '../text-length.js'
import { formatOf, oneByOneThreads, textRule } from '../platforms/formats.js'
import { checkInstagramLimit } from './publishing-limit.js'
import { followUpsOnPublish, retryableFollowUp } from './follow-ups.js'

/** Facebook formats that publish an MP4 by URL. */
const facebookVideoFormats = new Set(['video', 'reel', 'story'])

export const minimumLeadMs = 5 * 60_000
/** Reconcile may only conclude "not published" after this long. */
export const propagationWindowMs = 15 * 60_000

export interface SubmitInput {
  organizationId: string
  postId: string
  revision: number
  approvedByUserId: string
  approvedAt: string
  publishAt: string
  content: string
  mediaIds: string[]
  mediaDescriptions?: Record<string, string> | undefined
  /** `content` replaces the post's content on that channel only. */
  channels: Array<{ channelId: string, settings: Record<string, unknown>, content?: string | undefined }>
}

/** The text a channel publishes: its own caption, or the post's. */
export function channelContent(input: Pick<SubmitInput, 'content'>, target: SubmitInput['channels'][number]) {
  return target.content ?? input.content
}

type JobRow = typeof jobs.$inferSelect

export function jobView(job: JobRow) {
  return { id: job.id, postId: job.postId, revision: job.revision, channelId: job.channelId, state: job.state,
    publishAt: job.publishAt.toISOString(), attemptCount: job.attemptCount, receipt: job.receipt,
    lastError: job.lastError, failureCode: job.failureCode, failedAt: job.failedAt ? job.failedAt.toISOString() : null,
    followUpRetry: retryableFollowUp(job) !== null, deletedAt: job.deletedAt?.toISOString() ?? null, editedAt: job.edit?.at ?? null,
    updatedAt: job.updatedAt.toISOString() }
}

/** The descriptions as a payload and its hash hold them: left out when there are none, as in every job from before them. */
function described(input: Pick<SubmitInput, 'mediaDescriptions'>) {
  return Object.keys(input.mediaDescriptions ?? {}).length ? { mediaDescriptions: input.mediaDescriptions! } : {}
}

export function payloadHash(value: { content: string, mediaIds: string[], mediaDescriptions?: Record<string, string>, publishAt: string, settings: Record<string, unknown> }) {
  return createHash('sha256').update(canonicalJson({ ...value, publishAt: new Date(value.publishAt).toISOString() })).digest('hex')
}

/** Runs a channel's own checks of a post; what they refuse names the channel, as one post goes to many. */
function forChannel(channelId: string, check: () => void) {
  try {
    check()
  } catch (error) {
    if (error instanceof EngineError) throw new EngineError(error.status, error.code, error.message, { channelId, ...error.detail })
    throw error
  }
}

/** What a channel publishes of a post, before anyone approved it. */
export type PostToCheck = Pick<SubmitInput, 'organizationId' | 'content' | 'mediaIds' | 'channels'>

/** Refuses a post its channel would not take as it is written: its settings, text, photos and video. */
function checkPost(context: EngineContext, channel: typeof channels.$inferSelect, target: SubmitInput['channels'][number], input: Pick<SubmitInput, 'content' | 'mediaIds'>, mediaInfo: MediaInfo[]) {
  if (mediaInfo.some(file => file.mimeType === documentType || file.mimeType === audioType)) throw invalid('unsupported_media', 'A post takes photos and videos; a PDF or a sound can only be sent in a message', { channelId: channel.id })
  // Instagram, Threads, Google, the browser runner and Facebook's video formats fetch media from PUBLIC_MEDIA_URL: refused now rather than failing when due.
  const fetched = channel.kind === 'instagram_account' || channel.platform === 'instagram' || channel.kind === 'threads_profile' || channel.kind === 'google_location' || channel.browserAccountId
    || (channel.kind === 'facebook_page' && facebookVideoFormats.has(formatOf(target.settings) ?? '') && mediaInfo.some(file => file.mimeType === 'video/mp4'))
  if (input.mediaIds.length && !context.publicMedia && fetched) {
    throw invalid('public_media_unavailable', `${channel.name} needs PUBLIC_MEDIA_URL to post media`, { channelId: channel.id })
  }
  const adapter = adapterFor(context, channel.platform)
  // A thread written one post at a time answers itself: without that permission only its first post would come out.
  if (formatOf(target.settings) === 'thread' && oneByOneThreads.has(channel.kind)) {
    const replying = replyAvailability(context, channel)
    if (!replying.available) throw refusal(replying.reason, replying.permission)
  }
  const content = channelContent(input, target)
  forChannel(channel.id, () => adapter.validateSettings(channel.kind, target.settings, mediaInfo, content))
  const limits = adapter.limits(channel.kind)
  const unit = limits.lengthUnit ?? 'characters'
  // A story publishes no text; a thread's posts are each checked by the adapter.
  const rule = textRule(target.settings)
  if (rule !== 'none' && !content) throw invalid('content_required', `${channel.name} needs text`, { channelId: channel.id })
  const length = textLength(content, unit)
  if (rule === 'whole' && length > limits.maxLength) {
    throw invalid('content_too_long', `Content is too long for ${channel.name}`, { channelId: channel.id, length, maxLength: limits.maxLength, lengthUnit: unit })
  }
  if (input.mediaIds.length > limits.maxMedia) throw invalid('too_many_media', `Too many images for ${channel.name}`, { channelId: channel.id })
}

/**
 * What each channel would refuse of a post as it is written, for whoever is
 * still writing it: nothing is created and nothing is asked of a platform.
 * What changes by itself until the post is sent (a pause, an expired login,
 * the day's limits, the time) is only checked by `submitJobs`.
 */
export async function checkPostForChannels(context: EngineContext, input: PostToCheck) {
  const channelIds = input.channels.map(channel => channel.channelId)
  if (new Set(channelIds).size !== channelIds.length) throw invalid('duplicate_channel', 'Each channel may appear once')
  const rows = await context.db.select().from(channels)
    .where(and(eq(channels.organizationId, input.organizationId), inArray(channels.id, channelIds)))
  if (rows.length !== channelIds.length) throw notFound('Channel')
  const mediaInfo = await loadMediaInfo(context.db, input.organizationId, input.mediaIds)
  return { refusals: input.channels.flatMap((target) => {
    try {
      checkPost(context, rows.find(row => row.id === target.channelId)!, target, input, mediaInfo)
      return []
    } catch (error) {
      if (!(error instanceof EngineError) || error.status >= 500) throw error
      return [{ channelId: target.channelId, error: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) }]
    }
  }) }
}

export async function submitJobs(context: EngineContext, input: SubmitInput) {
  const channelIds = input.channels.map(channel => channel.channelId)
  if (new Set(channelIds).size !== channelIds.length) throw invalid('duplicate_channel', 'Each channel may appear once')
  return context.db.transaction(async transaction => {
    await lockControls(transaction, input.organizationId)
    const hashes = new Map(input.channels.map(channel => [channel.channelId, payloadHash({ content: channelContent(input, channel), mediaIds: input.mediaIds, ...described(input), publishAt: input.publishAt, settings: channel.settings })]))
    const existing = await transaction.select().from(jobs)
      .where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.postId, input.postId), eq(jobs.revision, input.revision)))
    if (existing.length) {
      const identical = existing.length === channelIds.length && existing.every(job => hashes.get(job.channelId) === job.payloadHash)
      if (!identical) throw conflict('revision_conflict', 'This revision was already submitted with different content or channels')
      return { jobs: existing.map(jobView), created: false }
    }

    const now = clock(context)
    const publishAt = new Date(input.publishAt)
    if (publishAt.getTime() < now.getTime() + minimumLeadMs) throw invalid('publish_at_too_soon', 'publishAt must be at least five minutes ahead')
    const controls = await readPublishing(transaction, input.organizationId)
    if (controls.paused || channelIds.some(id => controls.pausedChannelIds.includes(id))) throw conflict('paused', 'Publishing is paused')
    const rows = await transaction.select().from(channels)
      .where(and(eq(channels.organizationId, input.organizationId), inArray(channels.id, channelIds)))
    if (rows.length !== channelIds.length) throw notFound('Channel')
    const mediaInfo = await loadMediaInfo(transaction, input.organizationId, input.mediaIds)
    for (const target of input.channels) {
      const channel = rows.find(row => row.id === target.channelId)!
      if (channel.status !== 'active') throw conflict('channel_inactive', `Channel ${channel.name} needs to be reconnected`)
      if (accessState(channel, now) === 'expired') {
        throw conflict('channel_access_expired', `The platform's access for ${channel.name} has run out: connect it again`,
          { channelId: channel.id, expiredAt: accessEndsAt(channel)!.toISOString() })
      }
      checkPost(context, channel, target, input, mediaInfo)
    }
    // Counted under the tenant lock, so concurrent submissions cannot both pass.
    const counts = await transaction.select({ channelId: jobs.channelId, count: sql<number>`count(*)::int` }).from(jobs)
      .where(and(eq(jobs.organizationId, input.organizationId), inArray(jobs.channelId, channelIds),
        notInArray(jobs.state, ['cancelled', 'failed']), eq(jobs.origin, 'engine'), sameDay(publishAt, controls.timeZone)))
      .groupBy(jobs.channelId)
    const full = counts.find(row => row.count >= controls.maxPostsPerChannelPerDay)
    if (full) throw conflict('daily_limit', `Daily limit of ${controls.maxPostsPerChannelPerDay} posts reached for a channel`, { channelId: full.channelId })
    for (const channel of rows) await checkInstagramLimit(transaction, input.organizationId, channel, publishAt)

    const video = mediaInfo.some(file => file.mimeType.startsWith('video/'))
    const created = await transaction.insert(jobs).values(input.channels.map(target => {
      const channel = rows.find(row => row.id === target.channelId)!
      const payload: JobPayload = { content: channelContent(input, target), mediaIds: input.mediaIds, ...described(input), settings: target.settings,
        approvedByUserId: input.approvedByUserId, approvedAt: input.approvedAt }
      return { organizationId: input.organizationId, postId: input.postId, revision: input.revision, channelId: target.channelId,
        lane: jobLane(channel, video), payload, payloadHash: hashes.get(target.channelId)!, publishAt, notBefore: publishAt }
    })).returning()
    for (const job of created) {
      await recordEvent(transaction, { organizationId: input.organizationId, kind: 'job.queued', jobId: job.id, channelId: job.channelId,
        detail: { postId: job.postId, revision: job.revision, approvedByUserId: input.approvedByUserId,
          ...(input.channels.find(target => target.channelId === job.channelId)?.content === undefined ? {} : { ownContent: true }) } })
    }
    return { jobs: created.map(jobView), created: true }
  })
}

/** Jobs due on the same calendar day as `instant` in the tenant's time zone, for the daily limit. */
function sameDay(instant: Date, timeZone: string) {
  return sql`(${jobs.publishAt} at time zone ${timeZone}::text)::date = (${instant.toISOString()}::timestamptz at time zone ${timeZone}::text)::date`
}

export async function cancelJobs(context: EngineContext, organizationId: string, postId: string, revision: number) {
  return context.db.transaction(async transaction => {
    const rows = await transaction.select().from(jobs)
      .where(and(eq(jobs.organizationId, organizationId), eq(jobs.postId, postId), eq(jobs.revision, revision))).for('update')
    if (!rows.length) throw notFound('Jobs')
    const results = []
    for (const job of rows) {
      if (job.state === 'queued') {
        const now = clock(context)
        const [updated] = await transaction.update(jobs).set({ state: 'cancelled', lastError: 'cancelled', updatedAt: now }).where(eq(jobs.id, job.id)).returning()
        await recordEvent(transaction, { organizationId, kind: 'job.cancelled', jobId: job.id, channelId: job.channelId })
        await emitJobOutcome(transaction, updated!, now)
        results.push({ jobId: job.id, channelId: job.channelId, state: 'cancelled' as const, result: 'cancelled' as const })
      } else {
        results.push({ jobId: job.id, channelId: job.channelId, state: job.state, result: job.state === 'cancelled' ? 'cancelled' as const : 'too_late' as const })
      }
    }
    return { jobs: results }
  })
}

/** Why a job was not brought back by `restoreJobs`; `restored` when it was. */
export type RestoreResult = 'restored' | 'too_late' | 'paused' | 'channel_inactive' | 'channel_access_expired' | 'daily_limit' | 'not_cancelled_by_pause'

/**
 * Brings back the jobs of a revision that a pause cancelled when they came
 * due (`lastError` `paused`), once publishing is no longer paused for their
 * channel: each is queued again to start now (or at publishAt, if still
 * ahead), if it can still start within the lateness limit and its channel's
 * daily limit has room. Every job of the revision gets a result; jobs a
 * person cancelled, or in any other state, are `not_cancelled_by_pause`.
 */
export async function restoreJobs(context: EngineContext, organizationId: string, postId: string, revision: number) {
  return context.db.transaction(async transaction => {
    await lockControls(transaction, organizationId)
    const rows = await transaction.select().from(jobs)
      .where(and(eq(jobs.organizationId, organizationId), eq(jobs.postId, postId), eq(jobs.revision, revision))).orderBy(jobs.channelId).for('update')
    if (!rows.length) throw notFound('Jobs')
    const controls = await readPublishing(transaction, organizationId)
    const now = clock(context)
    const results: Array<{ jobId: string, channelId: string, state: JobRow['state'], result: RestoreResult }> = []
    for (const job of rows) {
      const result = await restorable(transaction, job, controls, now)
      if (result !== 'restored') {
        results.push({ jobId: job.id, channelId: job.channelId, state: job.state, result })
        continue
      }
      const notBefore = new Date(Math.max(now.getTime(), job.publishAt.getTime()))
      const [updated] = await transaction.update(jobs).set({ state: 'queued', notBefore, lastError: null, failureCode: null, failedAt: null, updatedAt: now }).where(eq(jobs.id, job.id)).returning()
      await recordEvent(transaction, { organizationId, kind: 'job.restored', jobId: job.id, channelId: job.channelId })
      await emitJobOutcome(transaction, updated!, now)
      results.push({ jobId: job.id, channelId: job.channelId, state: 'queued', result })
    }
    return { jobs: results }
  })
}

async function restorable(transaction: Executor, job: JobRow, controls: Awaited<ReturnType<typeof readPublishing>>, now: Date): Promise<RestoreResult> {
  if (job.state !== 'cancelled' || job.lastError !== 'paused') return 'not_cancelled_by_pause'
  if (controls.paused || controls.pausedChannelIds.includes(job.channelId)) return 'paused'
  if (now.getTime() - job.publishAt.getTime() > lastStartMs) return 'too_late'
  const [channel] = await transaction.select().from(channels).where(eq(channels.id, job.channelId)).limit(1)
  if (channel?.status !== 'active') return 'channel_inactive'
  if (accessState(channel, now) === 'expired') return 'channel_access_expired'
  // Cancelled jobs do not count toward the daily limit, so one brought back must fit again.
  const [count] = await transaction.select({ count: sql<number>`count(*)::int` }).from(jobs)
    .where(and(eq(jobs.organizationId, job.organizationId), eq(jobs.channelId, job.channelId), notInArray(jobs.state, ['cancelled', 'failed']), eq(jobs.origin, 'engine'),
      sameDay(job.publishAt, controls.timeZone)))
  if ((count?.count ?? 0) >= controls.maxPostsPerChannelPerDay) return 'daily_limit'
  return 'restored'
}

export async function listJobs(context: EngineContext, organizationId: string, postId: string) {
  const rows = await context.db.select().from(jobs).where(and(eq(jobs.organizationId, organizationId), eq(jobs.postId, postId)))
    .orderBy(desc(jobs.revision), jobs.channelId)
  return { jobs: rows.map(jobView) }
}

/** One delivery attempt as the timeline shows it: when it started, ended and was sent, how it went and why it failed. */
export function attemptView(attempt: typeof attempts.$inferSelect) {
  return { id: attempt.id, jobId: attempt.jobId, startedAt: attempt.startedAt.toISOString(), finishedAt: attempt.finishedAt?.toISOString() ?? null,
    sentAt: attempt.sentAt?.toISOString() ?? null, outcome: attempt.outcome ?? null, errorCode: attempt.errorCode ?? null, detail: attempt.detail ?? null }
}

/**
 * The delivery timeline of up to 20 jobs of one organization, oldest attempt
 * first, with each job's current state and last failure. Unknown or other
 * tenants' IDs are left out.
 */
export async function listJobAttempts(context: EngineContext, organizationId: string, jobIds: string[]) {
  const wanted = [...new Set(jobIds)]
  const rows = await context.db.select().from(jobs).where(and(eq(jobs.organizationId, organizationId), inArray(jobs.id, wanted)))
  if (!rows.length) return { jobs: [] }
  const attemptRows = await context.db.select().from(attempts).where(inArray(attempts.jobId, rows.map(row => row.id)))
    .orderBy(asc(attempts.startedAt), asc(attempts.id))
  return { jobs: rows.map(job => ({ id: job.id, channelId: job.channelId, state: job.state, attemptCount: job.attemptCount,
    lastError: job.lastError, failureCode: job.failureCode, failedAt: job.failedAt?.toISOString() ?? null,
    attempts: attemptRows.filter(attempt => attempt.jobId === job.id).map(attemptView) })) }
}

/** Operator action: read the platform and settle an uncertain job. */
export async function reconcileJob(context: EngineContext, organizationId: string, jobId: string, options: { automatic?: boolean } = {}) {
  const [job] = await context.db.select().from(jobs).where(and(eq(jobs.organizationId, organizationId), eq(jobs.id, jobId))).limit(1)
  if (!job) throw notFound('Job')
  if (job.state !== 'uncertain') throw conflict('not_uncertain', 'Only uncertain jobs can be reconciled')
  const [attempt] = await context.db.select().from(attempts).where(eq(attempts.jobId, job.id)).orderBy(desc(attempts.startedAt)).limit(1)
  const [channel] = await context.db.select().from(channels).where(eq(channels.id, job.channelId)).limit(1)
  if (!attempt || !channel) throw notFound('Attempt')
  const driver = await channelDriver(context, context.db, channel)
  const others = await context.db.select({ receipt: jobs.receipt }).from(jobs)
    .where(and(eq(jobs.channelId, channel.id), eq(jobs.state, 'published'), ne(jobs.id, job.id)))
  const outcome = await adapterFor(context, channel.platform).reconcile(driver.app, {
    attemptId: attempt.id, channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token: driver.token, content: job.payload.content, settings: job.payload.settings,
    since: new Date(attempt.startedAt.getTime() - 60_000),
    excludeExternalIds: others.flatMap(row => row.receipt ? [row.receipt.externalId] : []),
  })
  const now = clock(context)
  if (outcome.kind === 'ambiguous') return { job: jobView(job), result: 'ambiguous', detail: outcome.detail }
  if (outcome.kind === 'not_found' && now.getTime() - attempt.startedAt.getTime() < propagationWindowMs) {
    return { job: jobView(job), result: 'too_early', detail: 'Try again after the propagation window' }
  }
  return context.db.transaction(async transaction => {
    const followUps = await followUpsOnPublish(transaction, job, now)
    const values = outcome.kind === 'published'
      ? { state: 'published' as const, receipt: { externalId: outcome.externalId, url: outcome.url, settledBy: 'reconcile' as const,
        ...followUps }, lastError: null, failureCode: null, failedAt: null }
      : { state: 'failed' as const, lastError: 'not_found_on_platform', failureCode: 'not_found_on_platform', failedAt: now }
    const [updated] = await transaction.update(jobs).set({ ...values, updatedAt: now })
      .where(and(eq(jobs.id, job.id), eq(jobs.state, 'uncertain'))).returning()
    if (!updated) throw conflict('not_uncertain', 'The job changed while reconciling')
    await recordEvent(transaction, { organizationId, kind: `job.reconciled.${updated.state}`, jobId: job.id, channelId: job.channelId,
      ...(options.automatic ? { detail: { automatic: true } } : {}) })
    await emitJobOutcome(transaction, updated, now)
    return { job: jobView(updated), result: updated.state }
  })
}

export const resolveJobSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ organizationId: z.string().min(1).max(200), outcome: z.literal('published'), externalId: z.string().min(1).max(200),
    url: z.url({ protocol: /^https$/ }).max(2_000).optional(), resolvedByUserId: z.string().min(1).max(200) }),
  z.strictObject({ organizationId: z.string().min(1).max(200), outcome: z.literal('not_published'), resolvedByUserId: z.string().min(1).max(200) }),
])

/**
 * A person settles an uncertain job, as for replies and messages, when
 * reconcile cannot (two posts share a caption, the platform hides the post,
 * or the person simply looked). `published` takes the post's platform ID, so
 * metrics and replies keep working; `not_published` fails the job, and the
 * post can be submitted again as a new revision. Recorded with who decided.
 */
export async function resolveJob(context: EngineContext, jobId: string, input: z.infer<typeof resolveJobSchema>) {
  return context.db.transaction(async transaction => {
    const now = clock(context)
    const [job] = await transaction.select().from(jobs).where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.id, jobId))).for('update').limit(1)
    if (!job) throw notFound('Job')
    if (job.state !== 'uncertain') throw conflict('not_uncertain', 'Only an uncertain job can be resolved', { state: job.state })
    if (input.outcome === 'published') {
      const [taken] = await transaction.select({ id: jobs.id }).from(jobs)
        .where(and(eq(jobs.channelId, job.channelId), eq(jobs.state, 'published'), ne(jobs.id, job.id), sql`${jobs.receipt}->>'externalId' = ${input.externalId}`)).limit(1)
      if (taken) throw conflict('receipt_taken', 'Another post of this channel already has that platform ID')
    }
    const followUps = await followUpsOnPublish(transaction, job, now)
    const values = input.outcome === 'published'
      ? { state: 'published' as const, receipt: { externalId: input.externalId, ...(input.url ? { url: input.url } : {}), settledBy: 'operator' as const,
        ...followUps }, lastError: null, failureCode: null, failedAt: null }
      : { state: 'failed' as const, lastError: 'resolved_not_published', failureCode: 'resolved_not_published', failedAt: now }
    const [updated] = await transaction.update(jobs).set({ ...values, updatedAt: now }).where(eq(jobs.id, job.id)).returning()
    await recordEvent(transaction, { organizationId: input.organizationId, kind: 'job.resolved', jobId: job.id, channelId: job.channelId,
      detail: { outcome: input.outcome, resolvedByUserId: input.resolvedByUserId } })
    await emitJobOutcome(transaction, updated!, now)
    return { job: jobView(updated!) }
  })
}

export const retryJobSchema = z.strictObject({
  organizationId: z.string().min(1).max(200),
  approvedByUserId: z.string().min(1).max(200),
  approvedAt: z.iso.datetime({ offset: true }),
  // The time to send it at; default: its own time, or five minutes from now when that has passed.
  publishAt: z.iso.datetime({ offset: true }).optional(),
})

/**
 * Sends one failed job again after a person's approval, through the same
 * checks as a new submission (publishing not paused, channel active and not
 * expired, daily limit and Instagram's limit with room). A job already
 * waiting to be sent (queued, running or uncertain) is refused: a retry must
 * never double a post.
 */
export async function retryJob(context: EngineContext, jobId: string, input: z.infer<typeof retryJobSchema>) {
  return context.db.transaction(async transaction => {
    const now = clock(context)
    // Controls first, as restoreJobs and eraseTenant do: they take the controls lock before locking or deleting jobs rows.
    await lockControls(transaction, input.organizationId)
    // Read without a row lock first: a queued job may be mid-claim, and only a failed row is ours to lock below.
    const [job] = await transaction.select().from(jobs)
      .where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.id, jobId))).limit(1)
    if (!job) throw notFound('Job')
    if (job.state === 'queued' || job.state === 'running' || job.state === 'uncertain') {
      throw conflict('retry_pending', 'This post is already waiting to be sent: wait for its result before trying again')
    }
    if (job.state === 'published') throw conflict('already_published', 'This post was already published')
    if (job.state !== 'failed') throw conflict('not_failed', 'Only a failed post can be sent again')
    // Lock only the failed row now: only retryJob moves failed -> queued (under the controls lock), and claimNext locks queued rows only.
    const [locked] = await transaction.select().from(jobs)
      .where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.id, jobId), eq(jobs.state, 'failed'))).for('update').limit(1)
    if (!locked) throw conflict('not_failed', 'Only a failed post can be sent again')
    // What a later revision replaced is not sent any more, whatever became of that one; submitJobs holds the controls lock too, so none can slip in.
    const [newer] = await transaction.select({ revision: jobs.revision }).from(jobs)
      .where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.postId, locked.postId), eq(jobs.channelId, locked.channelId), gt(jobs.revision, locked.revision)))
      .orderBy(desc(jobs.revision)).limit(1)
    if (newer) throw conflict('newer_revision', 'A later version of this post was submitted to this channel', { revision: newer.revision })
    const controls = await readPublishing(transaction, input.organizationId)
    if (controls.paused || controls.pausedChannelIds.includes(locked.channelId)) throw conflict('paused', 'Publishing is paused')
    const [channel] = await transaction.select().from(channels)
      .where(and(eq(channels.organizationId, input.organizationId), eq(channels.id, locked.channelId))).limit(1)
    if (!channel) throw notFound('Channel')
    if (channel.status !== 'active') throw conflict('channel_inactive', `Channel ${channel.name} needs to be reconnected`)
    if (accessState(channel, now) === 'expired') {
      throw conflict('channel_access_expired', `The platform's access for ${channel.name} has run out: connect it again`,
        { channelId: channel.id, expiredAt: accessEndsAt(channel)!.toISOString() })
    }
    // The media a failed job named may have expired since (30 days): locked FOR SHARE while checked, refused when gone.
    const mediaInfo = await loadMediaInfo(transaction, input.organizationId, locked.payload.mediaIds)
    const fetched = channel.kind === 'instagram_account' || channel.platform === 'instagram' || channel.kind === 'threads_profile' || channel.kind === 'google_location' || channel.browserAccountId
      || (channel.kind === 'facebook_page' && facebookVideoFormats.has(formatOf(locked.payload.settings) ?? '') && mediaInfo.some(file => file.mimeType === 'video/mp4'))
    if (locked.payload.mediaIds.length && !context.publicMedia && fetched) {
      throw invalid('public_media_unavailable', `${channel.name} needs PUBLIC_MEDIA_URL to post media`)
    }
    const earliest = now.getTime() + minimumLeadMs
    if (input.publishAt && Date.parse(input.publishAt) < earliest) throw invalid('publish_at_too_soon', 'publishAt must be at least five minutes ahead')
    const publishAt = input.publishAt ? new Date(input.publishAt) : new Date(Math.max(locked.publishAt.getTime(), earliest))
    const [count] = await transaction.select({ count: sql<number>`count(*)::int` }).from(jobs)
      .where(and(eq(jobs.organizationId, input.organizationId), eq(jobs.channelId, locked.channelId), ne(jobs.id, locked.id),
        notInArray(jobs.state, ['cancelled', 'failed']), eq(jobs.origin, 'engine'), sameDay(publishAt, controls.timeZone)))
    if ((count?.count ?? 0) >= controls.maxPostsPerChannelPerDay) {
      throw conflict('daily_limit', `Daily limit of ${controls.maxPostsPerChannelPerDay} posts reached for a channel`, { channelId: locked.channelId })
    }
    await checkInstagramLimit(transaction, input.organizationId, channel, publishAt)
    const payload: JobPayload = { ...locked.payload, approvedByUserId: input.approvedByUserId, approvedAt: input.approvedAt }
    const [updated] = await transaction.update(jobs).set({ state: 'queued', publishAt, notBefore: publishAt, attemptCount: 0, shareDeferrals: 0,
      autoReconcileCount: 0, autoReconcileAt: null, lastError: null, failureCode: null, failedAt: null, payload, updatedAt: now })
      .where(and(eq(jobs.id, locked.id), eq(jobs.state, 'failed'))).returning()
    if (!updated) throw conflict('not_failed', 'Only a failed post can be sent again')
    await recordEvent(transaction, { organizationId: input.organizationId, kind: 'job.retried', jobId: locked.id, channelId: locked.channelId,
      detail: { postId: locked.postId, revision: locked.revision, approvedByUserId: input.approvedByUserId, publishAt: publishAt.toISOString() } })
    await emitJobOutcome(transaction, updated, now)
    return { job: jobView(updated) }
  })
}

/** Browser channels drive a website for minutes; videos upload and process for minutes: each has its own slots. */
export function jobLane(channel: { browserAccountId: string | null }, video: boolean): JobLane {
  return channel.browserAccountId ? 'browser' : video ? 'video' : 'standard'
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
