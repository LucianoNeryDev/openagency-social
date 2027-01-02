import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm'
import { accessState, refreshAccessStates } from '../access.js'
import { lockControls, readPublishing } from '../channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from '../context.js'
import { attempts, channels, jobLanes, jobs, oauthStates, type AttemptUpload, type JobLane, type JobState } from '../db/schema.js'
import { channelDriver } from './driver.js'
import { refreshIdleCredentials, TransientCredentialError } from '../credentials.js'
import { EngineError } from '../errors.js'
import { errorFields, log } from '../log.js'
import { loadMedia, publicMediaUrl } from '../media.js'
import { CallBudget, maxShareDeferrals, shareRetryAt, YoutubeReadShare } from '../budget.js'
import { collectDueChannelMetrics } from '../channel-metrics.js'
import { collectXDayMetrics } from '../x-metrics.js'
import { collectDueMetrics, metricsIntervalMs } from '../metrics.js'
import { historyIntervalMs, refreshPostTotals, runPostImports } from '../post-history.js'
import { collectDueResponses, responsesIntervalMs } from '../responses.js'
import { collectDueMentions, mentionsIntervalMs } from '../mentions.js'
import { repliesIntervalMs, runReplies, sweepReplies } from '../replies.js'
import { browserReadsIntervalMs, collectBrowserReads } from '../browser-reads.js'
import { browserSendsIntervalMs } from '../browser-pacing.js'
import { collectDueConversations, conversationsIntervalMs } from '../conversations.js'
import { messagesIntervalMs, runMessages, sweepMessages } from '../messages.js'
import { applyRetention, retentionIntervalMs, RetentionHeartbeat, type RetentionReport } from '../retention.js'
import { rollUpBrandDays, rollupsIntervalMs } from '../rollups.js'
import { checkDueTokens, tokenCheckIntervalMs } from '../token-check.js'
import { answeringIntervalMs, runAnswering } from '../answering/pipeline.js'
import { AttemptClosedError, type PublishOutcome } from '../platforms/types.js'
import { pausedUntil } from '../pause.js'
import { changeChannelStatus, deliverDueWebhooks, emitJobOutcome, webhooksIntervalMs } from '../webhooks.js'
import { autoReconcileIntervalMs, autoReconcileJobs } from './auto-reconcile.js'
import { firstCommentIntervalMs, postFirstComments } from './first-comment.js'
import { followUpsOnPublish } from './follow-ups.js'
import { postThreads, threadIntervalMs } from './thread-posts.js'

export const maxAttempts = 5
/** A job later than this after publishAt is not started any more. */
export const maxLatenessMs = 60 * 60_000
/**
 * The latest a job is scheduled to start, after publishAt: a minute inside
 * the lateness limit, so a claim a poll later still finds it in time.
 */
export const lastStartMs = maxLatenessMs - 60_000
/** An attempt still open this long after its start or last heartbeat is treated as lost. */
export const abandonedAfterMs = 10 * 60_000
/** A queued job this long past its time has not started: readiness reports publishing as late. */
export const lateStartMs = 15 * 60_000
/** How often idle keep-alive grants are checked. */
export const idleRefreshIntervalMs = 60 * 60_000

export interface ClaimedJob {
  jobId: string
  attemptId: string
  organizationId: string
  lane?: JobLane
}

export interface LaneSlots {
  /** Standard posts: photos, text, links. */
  standard: number
  video: number
  browser: number
}

/**
 * Claims one due job. Pause and channel state are re-checked under the same
 * lock that pause updates take, and the claim commits before any platform
 * call, so a crash leaves an open attempt for the sweeper.
 */
export async function claimNext(context: EngineContext, lanes: readonly JobLane[] = jobLanes): Promise<ClaimedJob | null> {
  if (!lanes.length) return null
  for (let skipped = 0; skipped < 50; skipped++) {
    const result = await context.db.transaction(async transaction => {
      const now = clock(context)
      const [job] = await transaction.select().from(jobs)
        .where(and(eq(jobs.state, 'queued'), lte(jobs.notBefore, now), inArray(jobs.lane, [...lanes])))
        .orderBy(asc(jobs.notBefore)).limit(1).for('update', { skipLocked: true })
      if (!job) return null
      await lockControls(transaction, job.organizationId)
      const controls = await readPublishing(transaction, job.organizationId)
      const [channel] = await transaction.select().from(channels).where(eq(channels.id, job.channelId)).limit(1)
      const reason = controls.paused || controls.pausedChannelIds.includes(job.channelId) ? 'paused'
        : channel?.status !== 'active' ? 'channel_inactive'
          // Access the platform ended fails at once, with its own code, instead of the platform's refusal.
          : accessState(channel, now) === 'expired' ? 'channel_access_expired'
            : now.getTime() - job.publishAt.getTime() > maxLatenessMs ? 'too_late' : null
      if (reason) {
        const state: JobState = reason === 'paused' ? 'cancelled' : 'failed'
        log(reason === 'paused' ? 'info' : 'warn', 'job not started', { jobId: job.id, channelId: job.channelId, reason })
        const [updated] = await transaction.update(jobs).set({ state, lastError: reason,
          ...(state === 'failed' ? { failureCode: reason, failedAt: now } : {}), updatedAt: now }).where(eq(jobs.id, job.id)).returning()
        await recordEvent(transaction, { organizationId: job.organizationId, kind: `job.${state}`, jobId: job.id, channelId: job.channelId, detail: { reason } })
        await emitJobOutcome(transaction, updated!, now)
        return 'skipped' as const
      }
      // A rate limit the readers set (on the channel or its whole app) holds the job back until it ends,
      // unless that would make the job too late: then it is tried now.
      const limitedUntil = await pausedUntil(transaction, job.channelId, now)
      if (limitedUntil && limitedUntil.getTime() <= job.publishAt.getTime() + lastStartMs) {
        log('info', 'job held back by a rate limit', { jobId: job.id, channelId: job.channelId, until: limitedUntil.toISOString() })
        await transaction.update(jobs).set({ notBefore: limitedUntil, updatedAt: now }).where(eq(jobs.id, job.id))
        await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.deferred', jobId: job.id, channelId: job.channelId,
          detail: { reason: 'rate_limited', until: limitedUntil.toISOString() } })
        return 'skipped' as const
      }
      const [attempt] = await transaction.insert(attempts).values({ jobId: job.id, startedAt: now }).returning({ id: attempts.id })
      await transaction.update(jobs).set({ state: 'running', attemptCount: job.attemptCount + 1, updatedAt: now }).where(eq(jobs.id, job.id))
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.running', jobId: job.id, channelId: job.channelId, detail: { attempt: job.attemptCount + 1 } })
      return { jobId: job.id, attemptId: attempt!.id, organizationId: job.organizationId, lane: job.lane }
    })
    if (result !== 'skipped') return result
  }
  return null
}

/** Not a platform outcome: the attempt was closed before its visible request, and its job is queued again. */
export const interrupted = { kind: 'failed', retryable: true, code: 'interrupted', detail: 'Stopped before the post was sent' } as const

export async function executeClaimed(context: EngineContext, claimed: ClaimedJob): Promise<PublishOutcome> {
  let outcome: PublishOutcome
  try {
    outcome = await publishClaimed(context, claimed)
  } catch (error) {
    if (error instanceof AttemptClosedError) return interrupted
    // Unexpected failure inside the adapter: the post may exist.
    log('error', 'publish threw', { jobId: claimed.jobId, ...errorFields(error) })
    outcome = { kind: 'uncertain', code: 'internal', detail: 'Unexpected error during publish' }
  }
  await settleAttempt(context, claimed, outcome)
  return outcome
}

async function publishClaimed(context: EngineContext, claimed: ClaimedJob): Promise<PublishOutcome> {
  const [job] = await context.db.select().from(jobs).where(eq(jobs.id, claimed.jobId)).limit(1)
  const [channel] = job ? await context.db.select().from(channels).where(eq(channels.id, job.channelId)).limit(1) : []
  if (!job || !channel) return { kind: 'failed', retryable: false, code: 'missing', detail: 'Job or channel missing' }
  // Nothing has been sent yet, so preparation failures are definite.
  let prepared
  let adapter
  try {
    // A platform this engine does not run (a browser channel without RUNNER_URL) is a definite failure, not an uncertain one.
    adapter = adapterFor(context, channel.platform)
    const driver = await channelDriver(context, context.db, channel)
    const now = clock(context)
    const files = (await loadMedia(context.db, job.organizationId, job.payload.mediaIds)).map(file => ({ ...file,
      ...(job.payload.mediaDescriptions?.[file.id] ? { description: job.payload.mediaDescriptions[file.id] } : {}),
      ...(context.publicMedia ? { publicUrl: publicMediaUrl(context.publicMedia, job.organizationId, file.id, now) } : {}) }))
    prepared = { ...driver, files }
  } catch (error) {
    log('error', 'job preparation failed', { jobId: job.id, ...errorFields(error) })
    // A token refresh that failed on the network can be tried again.
    if (error instanceof TransientCredentialError) return { kind: 'failed', retryable: true, code: 'token_refresh_failed', detail: error.message }
    if (error instanceof EngineError && error.code === 'platform_unavailable') return { kind: 'failed', retryable: false, code: 'platform_unavailable', detail: error.message }
    return { kind: 'failed', retryable: false, code: 'preparation_failed', detail: error instanceof Error ? error.message : 'Preparation failed' }
  }
  // The platform's own count of the account's recent posts (Instagram's publishing limit): one read, and a full account fails before anything is sent.
  const quota = adapter.publishingQuota ? await adapter.publishingQuota(prepared.app, { channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token: prepared.token }).catch(() => null) : null
  if (quota && quota.used >= quota.total) {
    return { kind: 'failed', retryable: false, code: quota.code,
      detail: `The account published ${quota.used} of its ${quota.total} posts in the last ${Math.round(quota.windowSeconds / 3600)} hours` }
  }
  // Only an optimisation: without them the files are uploaded again.
  const uploads = await earlierUploads(context, job.id, claimed.attemptId).catch(() => [])
  return adapter.publish(prepared.app, {
    attemptId: claimed.attemptId, channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token: prepared.token,
    ...(prepared.browserAccount ? { browserAccount: prepared.browserAccount } : {}),
    content: job.payload.content, media: prepared.files, settings: job.payload.settings,
    ...(uploads.length ? { uploads } : {}),
    recordUpload: upload => recordUpload(context, claimed.attemptId, upload),
    heartbeat: async () => { await context.db.update(attempts).set({ heartbeatAt: clock(context) }).where(eq(attempts.id, claimed.attemptId)) },
    beforeVisible: () => markSent(context, claimed.attemptId),
  })
}

/** What the job's earlier attempts uploaded: the newest upload of each file. */
async function earlierUploads(context: EngineContext, jobId: string, attemptId: string) {
  const rows = await context.db.select({ uploads: attempts.uploads }).from(attempts)
    .where(and(eq(attempts.jobId, jobId), ne(attempts.id, attemptId), isNotNull(attempts.uploads))).orderBy(desc(attempts.startedAt))
  const newest = new Map<string, AttemptUpload>()
  for (const row of rows) for (const upload of [...row.uploads ?? []].reverse()) if (!newest.has(upload.mediaId)) newest.set(upload.mediaId, upload)
  return [...newest.values()]
}

/** Keeps an upload on the attempt for later ones. Best effort: a failure only means a retry uploads the file again. */
async function recordUpload(context: EngineContext, attemptId: string, upload: AttemptUpload) {
  try {
    await context.db.update(attempts).set({ uploads: sql`coalesce(${attempts.uploads}, '[]'::jsonb) || ${JSON.stringify([upload])}::jsonb` })
      .where(eq(attempts.id, attemptId))
  } catch (error) {
    log('warn', 'upload not kept for retries', { attemptId, ...errorFields(error) })
  }
}

/**
 * Records that the visible request is about to go out, unless the attempt was
 * closed meanwhile (by a stopping engine that queued the job again): then
 * nothing may be sent. The row lock orders this against requeueUnsent.
 */
export async function markSent(context: EngineContext, attemptId: string) {
  const now = clock(context)
  const marked = await context.db.update(attempts).set({ sentAt: now, heartbeatAt: now })
    .where(and(eq(attempts.id, attemptId), isNull(attempts.finishedAt))).returning({ id: attempts.id })
  if (!marked.length) throw new AttemptClosedError()
}

/**
 * Closes open attempts that never sent their visible request and queues their
 * jobs again at once: nothing reached the platform. The interrupted attempt
 * does not count against the job's tries. Returns the requeued job IDs.
 */
export async function requeueUnsent(context: EngineContext, attemptIds: string[], reason: 'interrupted' | 'abandoned') {
  if (!attemptIds.length) return []
  return context.db.transaction(async transaction => {
    const now = clock(context)
    const closed = await transaction.update(attempts).set({ finishedAt: now, outcome: 'failed_retryable', errorCode: reason, detail: 'Stopped before the post was sent' })
      .where(and(inArray(attempts.id, attemptIds), isNull(attempts.finishedAt), isNull(attempts.sentAt))).returning({ jobId: attempts.jobId })
    if (!closed.length) return []
    const requeued = await transaction.update(jobs).set({ state: 'queued', notBefore: now, lastError: reason, updatedAt: now,
      attemptCount: sql`greatest(${jobs.attemptCount} - 1, 0)` })
      .where(and(inArray(jobs.id, closed.map(row => row.jobId)), eq(jobs.state, 'running'))).returning()
    for (const job of requeued) {
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.requeued', jobId: job.id, channelId: job.channelId, detail: { reason } })
      await emitJobOutcome(transaction, job, now)
    }
    return requeued.map(job => job.id)
  })
}

export function retryDelayMs(attemptCount: number) {
  return Math.min(60_000 * 2 ** Math.max(0, attemptCount - 1), 15 * 60_000)
}

/**
 * When a retryable failure is tried again: when the platform said its rate
 * limit lifts, or after the backoff; never past the job's last start inside
 * the lateness limit, where it gets one last try instead of failing too late.
 */
export function retryAt(job: { publishAt: Date, attemptCount: number }, outcome: { retryAt?: Date }, now: Date) {
  const wanted = outcome.retryAt?.getTime() ?? now.getTime() + retryDelayMs(job.attemptCount)
  return new Date(Math.max(now.getTime(), Math.min(wanted, job.publishAt.getTime() + lastStartMs)))
}

export async function settleAttempt(context: EngineContext, claimed: ClaimedJob, outcome: PublishOutcome) {
  await context.db.transaction(async transaction => {
    const now = clock(context)
    const [job] = await transaction.select().from(jobs).where(eq(jobs.id, claimed.jobId)).for('update').limit(1)
    if (!job) return
    const attemptOutcome = outcome.kind === 'published' ? 'succeeded' as const : outcome.kind === 'uncertain' ? 'uncertain' as const
      : outcome.retryable ? 'failed_retryable' as const : 'failed_final' as const
    await transaction.update(attempts).set({ finishedAt: now, outcome: attemptOutcome,
      errorCode: outcome.kind === 'published' ? null : outcome.code, detail: outcome.kind === 'published' ? null : outcome.detail.slice(0, 2_000) })
      .where(and(eq(attempts.id, claimed.attemptId), isNull(attempts.finishedAt)))

    // The sweeper may have marked a slow attempt uncertain. A confirmed
    // result still settles it; anything else leaves it for reconcile.
    if (job.state !== 'running' && !(job.state === 'uncertain' && outcome.kind === 'published')) {
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.late_outcome', jobId: job.id, detail: { outcome: outcome.kind } })
      return
    }
    let values: Partial<typeof jobs.$inferInsert>
    if (outcome.kind === 'published') {
      values = { state: 'published', receipt: { externalId: outcome.externalId, url: outcome.url, settledBy: 'worker', ...await followUpsOnPublish(transaction, job, now) },
        lastError: null, failureCode: null, failedAt: null }
    } else if (outcome.kind === 'uncertain') {
      values = { state: 'uncertain', lastError: outcome.code }
    } else if (outcome.retryable && outcome.heldBack) {
      // Held back by this engine's own budget, nothing sent: the try is given back, as an interrupted one is, and the job waits for the share
      // (`shareRetryAt`, by the database's clock), a wait counted apart. After `maxShareDeferrals` waits, or when the next try would come after
      // its last start, it is never queued again: the refusal counts and the job ends now.
      const at = shareRetryAt(outcome.retryInMs, now)
      values = job.shareDeferrals >= maxShareDeferrals ? { state: 'failed', lastError: `retries_exhausted:${outcome.code}`, failureCode: outcome.code, failedAt: now }
        : at.getTime() > job.publishAt.getTime() + lastStartMs ? { state: 'failed', lastError: outcome.code, failureCode: outcome.code, failedAt: now }
          : { state: 'queued', notBefore: at, lastError: outcome.code, failureCode: null, failedAt: null, attemptCount: Math.max(job.attemptCount - 1, 0), shareDeferrals: job.shareDeferrals + 1 }
    } else if (outcome.retryable && job.attemptCount < maxAttempts) {
      values = { state: 'queued', notBefore: retryAt(job, outcome, now), lastError: outcome.code, failureCode: null, failedAt: null }
    } else {
      values = { state: 'failed', lastError: outcome.retryable ? `retries_exhausted:${outcome.code}` : outcome.code, failureCode: outcome.code, failedAt: now }
    }
    const [updated] = await transaction.update(jobs).set({ ...values, updatedAt: now }).where(eq(jobs.id, job.id)).returning()
    await emitJobOutcome(transaction, updated!, now)
    if (outcome.kind === 'failed' && outcome.reauth) {
      await changeChannelStatus(transaction, job.channelId, 'needs_reauth', 'publish_refused', now)
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'channel.needs_reauth', channelId: job.channelId })
    }
    await recordEvent(transaction, { organizationId: job.organizationId, kind: `job.${values.state}`, jobId: job.id, channelId: job.channelId,
      detail: outcome.kind === 'published' ? { externalId: outcome.externalId } : { code: outcome.code } })
  })
}

/**
 * Settles attempts that outlived any request timeout (their engine died):
 * one that never sent its visible request is queued again, one that did
 * turns its job uncertain.
 */
export async function sweep(context: EngineContext) {
  const now = clock(context)
  const cutoff = new Date(now.getTime() - abandonedAfterMs)
  const lost = and(isNull(attempts.finishedAt), lt(sql`coalesce(${attempts.heartbeatAt}, ${attempts.startedAt})`, cutoff), eq(jobs.state, 'running'))
  const unsent = await context.db.select({ attemptId: attempts.id }).from(attempts).innerJoin(jobs, eq(jobs.id, attempts.jobId))
    .where(and(lost, isNull(attempts.sentAt)))
  const requeued = await requeueUnsent(context, unsent.map(row => row.attemptId), 'abandoned')
  if (requeued.length) log('warn', 'attempts abandoned before sending, queued again', { jobIds: requeued })
  const swept = await context.db.transaction(async transaction => {
    const open = await transaction.select({ attemptId: attempts.id, jobId: attempts.jobId }).from(attempts)
      .innerJoin(jobs, eq(jobs.id, attempts.jobId))
      .where(and(lost, isNotNull(attempts.sentAt)))
      .for('update', { of: jobs, skipLocked: true })
    if (!open.length) return []
    await transaction.update(attempts).set({ finishedAt: now, outcome: 'uncertain', errorCode: 'abandoned' })
      .where(inArray(attempts.id, open.map(row => row.attemptId)))
    const updated = await transaction.update(jobs).set({ state: 'uncertain', lastError: 'abandoned', updatedAt: now })
      .where(inArray(jobs.id, open.map(row => row.jobId))).returning()
    for (const job of updated) {
      await recordEvent(transaction, { organizationId: job.organizationId, kind: 'job.uncertain', jobId: job.id, channelId: job.channelId, detail: { reason: 'abandoned' } })
      await emitJobOutcome(transaction, job, now)
    }
    return updated.map(job => job.id)
  })
  await context.db.delete(oauthStates).where(lt(oauthStates.expiresAt, new Date(now.getTime() - 86_400_000)))
  return swept
}

export interface WorkerHealth {
  enabled: boolean
  /** When the last tick finished; null before the first. */
  lastTickAt: Date | null
  pollMs: number
  /** The hourly retention pass's heartbeat. */
  retention?: RetentionReport
}

export class Worker {
  private timer: NodeJS.Timeout | undefined
  // Publish tasks in flight, with the attempt each one holds.
  private readonly running = new Map<Promise<unknown>, ClaimedJob>()
  private lastTickAt: Date | null = null
  private enabled = false
  private stopping = false
  private ticking = false
  private lastIdleRefresh = 0
  private lastMetrics = 0
  private lastXMetricsDay = ''
  private xMetrics: Promise<void> | undefined
  private lastResponses = 0
  private lastMentions = 0
  private lastReplies = 0
  private lastConversations = 0
  private lastMessages = 0
  private lastMessageFiles = 0
  private lastRetention = 0
  private lastWebhooks = 0
  private lastAnswering = 0
  private lastTokenCheck = 0
  private lastReconcile = 0
  private lastFirstComments = 0
  private lastThreads = 0
  private lastBrowser = 0
  private lastBrowserSends = 0
  // Collectors run beside publishing, never in its way: one pass of each at a time, outside the job slots.
  private metrics: Promise<void> | undefined
  private responses: Promise<void> | undefined
  private mentions: Promise<void> | undefined
  // Approved comment replies: sent one after another, outside the job slots.
  private replies: Promise<void> | undefined
  // Direct messages: conversations are read by one pass, and sent by another that never reads them.
  private conversations: Promise<void> | undefined
  private messages: Promise<void> | undefined
  // Their photos and videos apart: Meta reads a whole video before it answers, and no other chat waits for that.
  private messageFiles: Promise<void> | undefined
  private retention: Promise<void> | undefined
  private rollups: Promise<void> | undefined
  private lastRollups = 0
  // Older posts: their import, then the totals it is owed. One pass at a time, from the read budget of the channel's app.
  private history: Promise<void> | undefined
  private lastHistory = 0
  private readonly retentionHeartbeat = new RetentionHeartbeat()
  // Webhook deliveries: a few requests at once, outside the job slots.
  private webhooks: Promise<void> | undefined
  // AI answers: decides and drafts what the readers stored, after they committed. Holds no reading or sending code.
  private answering: Promise<void> | undefined
  // The daily token check: one cheap read per channel, from the read budget of the channel's app.
  private tokenCheck: Promise<void> | undefined
  // Uncertain publish jobs: read the platform once the propagation window has passed, from the read budget of the channel's app.
  private reconcile: Promise<void> | undefined
  // First comments on published posts: one after another, outside the job slots.
  private firstComments: Promise<void> | undefined
  // The rest of the threads a platform takes one post at a time: one after another, outside the job slots.
  private threads: Promise<void> | undefined
  /** Browser sends and reads, one after another: the runner does one thing at a time. */
  private browser: Promise<void> | undefined
  // Post, account and comment reads take about 60 platform calls a minute of each provider app; each request spends one.
  // An app's YouTube channels are left out of a pass once its daily read share (in the database) has no unit left.
  private readonly budget: CallBudget

  constructor(private readonly context: EngineContext, private readonly options: { concurrency: number, pollMs: number, slots?: Partial<LaneSlots> }) {
    this.budget = new CallBudget(60, 10, Date.now, { youtube: new YoutubeReadShare(context.db) })
  }

  /** Slots per lane: standard posts take `concurrency`, videos and browser jobs one each unless set. */
  private slots(): LaneSlots {
    return { standard: this.options.concurrency, video: 1, browser: 1, ...this.options.slots }
  }

  private freeLanes(): JobLane[] {
    const slots = this.slots()
    const busy = new Map<JobLane, number>()
    for (const claimed of this.running.values()) busy.set(claimed.lane ?? 'standard', (busy.get(claimed.lane ?? 'standard') ?? 0) + 1)
    return jobLanes.filter(lane => (busy.get(lane) ?? 0) < slots[lane])
  }

  start() {
    this.enabled = true
    this.retentionHeartbeat.start()
    this.timer = setInterval(() => void this.tick(), this.options.pollMs)
    void this.tick()
  }

  health(): WorkerHealth {
    return { enabled: this.enabled, lastTickAt: this.lastTickAt, pollMs: this.options.pollMs, retention: this.retentionHeartbeat.report() }
  }

  /**
   * Stops claiming, then gives work in flight up to `graceMs` to finish. Half
   * way, attempts that have not sent their visible request are closed and
   * their jobs queued again (the next engine starts them at once); attempts
   * that did send get the rest of the grace. Whatever is still open after it
   * is left to the next engine's sweeper (uncertain, then reconcile).
   */
  async stop(graceMs = 25_000) {
    this.stopping = true
    clearInterval(this.timer)
    const background = [this.metrics, this.xMetrics, this.responses, this.mentions, this.replies, this.conversations, this.messages, this.messageFiles, this.retention, this.webhooks, this.answering, this.tokenCheck, this.reconcile,
      this.firstComments, this.threads, this.browser, this.history]
    const settled = (ms: number) => Promise.race([
      Promise.allSettled([...this.running.keys(), ...background]).then(() => true),
      new Promise<false>(resolve => setTimeout(() => resolve(false), ms).unref()),
    ])
    if (await settled(graceMs / 2)) return
    const open = [...this.running.values()].map(claimed => claimed.attemptId)
    const requeued = await requeueUnsent(this.context, open, 'interrupted').catch(error => {
      log('error', 'requeue on shutdown failed', errorFields(error))
      return []
    })
    if (requeued.length) log('info', 'jobs queued again on shutdown, nothing was sent', { jobIds: requeued })
    if (await settled(graceMs / 2)) return
    if (this.running.size) log('warn', 'shutdown grace over with attempts still open', { jobIds: [...this.running.values()].map(claimed => claimed.jobId) })
  }

  /** Approved replies and messages of browser channels first, then at most one read of a site. */
  private async browserPass(send: boolean) {
    if (send) {
      const replies = await runReplies(this.context, undefined, 'browser')
      if (replies.sent || replies.reconciled.checked) log('info', 'browser replies processed', replies)
      const messages = await runMessages(this.context, undefined, 'browser')
      if (messages.sent || messages.reconciled.checked) log('info', 'browser messages processed', messages)
      if (this.stopping) return
    }
    await collectBrowserReads(this.context)
  }

  async tick() {
    if (this.ticking || this.stopping) return
    this.ticking = true
    try {
      const swept = await sweep(this.context)
      if (swept.length) log('error', 'attempts abandoned after sending, jobs uncertain', { jobIds: swept })
      const sweptReplies = await sweepReplies(this.context)
      if (sweptReplies.length) log('warn', 'reply attempts abandoned', { replyIds: sweptReplies })
      const sweptMessages = await sweepMessages(this.context)
      if (sweptMessages.length) log('warn', 'message attempts abandoned', { outgoingMessageIds: sweptMessages })
      if (Date.now() - this.lastIdleRefresh >= idleRefreshIntervalMs) {
        this.lastIdleRefresh = Date.now()
        const renewed = await refreshIdleCredentials(this.context)
        if (renewed) log('info', 'idle tokens refreshed', { count: renewed })
      }
      if (!this.metrics && Date.now() - this.lastMetrics >= metricsIntervalMs) {
        this.lastMetrics = Date.now()
        this.metrics = collectDueMetrics(this.context, undefined, this.budget)
          .then(result => { if (result.collected || result.failed) log('info', 'metrics collected', result) })
          .catch(error => log('error', 'metrics pass failed', errorFields(error)))
          .then(() => collectDueChannelMetrics(this.context, this.budget))
          .then(result => { if (result && (result.collected || result.failed)) log('info', 'channel metrics collected', result) })
          .catch(error => log('error', 'channel metrics pass failed', errorFields(error)))
          .finally(() => { this.metrics = undefined })
      }
      const today = clock(this.context).toISOString().slice(0, 10)
      if (!this.xMetrics && this.lastXMetricsDay !== today) {
        this.lastXMetricsDay = today
        this.xMetrics = collectXDayMetrics(this.context)
          .then(result => { if (!result.skipped) log('info', 'x metrics collected', { ...result }) })
          .catch(error => log('error', 'x metrics pass failed', errorFields(error)))
          .finally(() => { this.xMetrics = undefined })
      }
      if (!this.responses && Date.now() - this.lastResponses >= responsesIntervalMs) {
        this.lastResponses = Date.now()
        this.responses = collectDueResponses(this.context, this.budget)
          .then(result => { if (result.failed) log('info', 'responses checked', result) })
          .catch(error => log('error', 'responses pass failed', errorFields(error)))
          .finally(() => { this.responses = undefined })
      }
      if (!this.mentions && Date.now() - this.lastMentions >= mentionsIntervalMs) {
        this.lastMentions = Date.now()
        this.mentions = collectDueMentions(this.context, this.budget)
          .then(result => { if (result.failed) log('info', 'mentions read', result) })
          .catch(error => log('error', 'mentions pass failed', errorFields(error)))
          .finally(() => { this.mentions = undefined })
      }
      if (!this.replies && Date.now() - this.lastReplies >= repliesIntervalMs) {
        this.lastReplies = Date.now()
        this.replies = runReplies(this.context, this.budget)
          .then(result => { if (result.sent || result.reconciled.checked) log('info', 'replies processed', result) })
          .catch(error => log('error', 'replies pass failed', errorFields(error)))
          .finally(() => { this.replies = undefined })
      }
      if (!this.conversations && Date.now() - this.lastConversations >= conversationsIntervalMs) {
        this.lastConversations = Date.now()
        this.conversations = collectDueConversations(this.context, this.budget)
          .then(result => { if (result.failed) log('info', 'conversations synced', result) })
          .catch(error => log('error', 'conversations pass failed', errorFields(error)))
          .finally(() => { this.conversations = undefined })
      }
      if (!this.messages && Date.now() - this.lastMessages >= messagesIntervalMs) {
        this.lastMessages = Date.now()
        this.messages = runMessages(this.context, this.budget, 'texts')
          .then(result => { if (result.sent || result.reconciled.checked) log('info', 'messages processed', result) })
          .catch(error => log('error', 'messages pass failed', errorFields(error)))
          .finally(() => { this.messages = undefined })
      }
      if (!this.messageFiles && Date.now() - this.lastMessageFiles >= messagesIntervalMs) {
        this.lastMessageFiles = Date.now()
        this.messageFiles = runMessages(this.context, this.budget, 'files')
          .then(result => { if (result.sent || result.reconciled.checked) log('info', 'message files processed', result) })
          .catch(error => log('error', 'message files pass failed', errorFields(error)))
          .finally(() => { this.messageFiles = undefined })
      }
      if (!this.browser && Date.now() - this.lastBrowser >= browserReadsIntervalMs) {
        this.lastBrowser = Date.now()
        const send = Date.now() - this.lastBrowserSends >= browserSendsIntervalMs
        if (send) this.lastBrowserSends = Date.now()
        this.browser = this.browserPass(send)
          .catch(error => log('error', 'browser pass failed', errorFields(error)))
          .finally(() => { this.browser = undefined })
      }
      if (!this.webhooks && Date.now() - this.lastWebhooks >= webhooksIntervalMs) {
        this.lastWebhooks = Date.now()
        this.webhooks = deliverDueWebhooks(this.context)
          .then(result => { if (result.failed) log('info', 'webhooks delivered', result) })
          .catch(error => log('error', 'webhooks pass failed', errorFields(error)))
          .finally(() => { this.webhooks = undefined })
      }
      if (!this.answering && Date.now() - this.lastAnswering >= answeringIntervalMs) {
        this.lastAnswering = Date.now()
        this.answering = runAnswering(this.context)
          .then(result => { if (result.drafted || result.failed) log('info', 'inbound items decided', result) })
          .catch(error => log('error', 'answering pass failed', errorFields(error)))
          .finally(() => { this.answering = undefined })
      }
      if (!this.tokenCheck && Date.now() - this.lastTokenCheck >= tokenCheckIntervalMs) {
        this.lastTokenCheck = Date.now()
        this.tokenCheck = checkDueTokens(this.context, this.budget)
          .then(result => { if (result.refused || result.failed) log('info', 'tokens checked', result) })
          .catch(error => log('error', 'token check pass failed', errorFields(error)))
          // Access moves to expiring and expired with the clock alone: a database-only pass after the check.
          .then(() => refreshAccessStates(this.context))
          .then(result => { if (result.changed) log('info', 'access states changed', result) })
          .catch(error => log('error', 'access state pass failed', errorFields(error)))
          .finally(() => { this.tokenCheck = undefined })
      }
      if (!this.reconcile && Date.now() - this.lastReconcile >= autoReconcileIntervalMs) {
        this.lastReconcile = Date.now()
        this.reconcile = autoReconcileJobs(this.context, this.budget)
          .then(result => { if (result.checked) log('info', 'uncertain jobs reconciled', result) })
          .catch(error => log('error', 'reconcile pass failed', errorFields(error)))
          .finally(() => { this.reconcile = undefined })
      }
      if (!this.firstComments && Date.now() - this.lastFirstComments >= firstCommentIntervalMs) {
        this.lastFirstComments = Date.now()
        this.firstComments = postFirstComments(this.context)
          .then(result => { if (result.posted || result.failed || result.retried) log('info', 'first comments processed', result) })
          .catch(error => log('error', 'first comments pass failed', errorFields(error)))
          .finally(() => { this.firstComments = undefined })
      }
      if (!this.threads && Date.now() - this.lastThreads >= threadIntervalMs) {
        this.lastThreads = Date.now()
        this.threads = postThreads(this.context, () => this.stopping)
          .then(result => { if (result.posted || result.failed || result.retried) log('info', 'threads processed', result) })
          .catch(error => log('error', 'threads pass failed', errorFields(error)))
          .finally(() => { this.threads = undefined })
      }
      if (!this.rollups && Date.now() - this.lastRollups >= rollupsIntervalMs) {
        this.lastRollups = Date.now()
        this.rollups = rollUpBrandDays(this.context)
          .then(result => { if (result.rows) log('info', 'brand day rollups stored', result) })
          .catch(error => log('error', 'rollups pass failed', errorFields(error)))
          .finally(() => { this.rollups = undefined })
      }
      if (!this.history && Date.now() - this.lastHistory >= historyIntervalMs) {
        this.lastHistory = Date.now()
        this.history = runPostImports(this.context, this.budget)
          .then(result => { if (result.added || result.failed) log('info', 'older posts imported', result) })
          .catch(error => log('error', 'post import pass failed', errorFields(error)))
          .then(() => refreshPostTotals(this.context, this.budget))
          .then(result => { if (result.read || result.removed || result.failed) log('info', 'post totals read', result) })
          .catch(error => log('error', 'post totals pass failed', errorFields(error)))
          .finally(() => { this.history = undefined })
      }
      if (!this.retention && Date.now() - this.lastRetention >= retentionIntervalMs) {
        this.lastRetention = Date.now()
        // In the background: a slow or failing sweep must not hold back job claims.
        this.retention = applyRetention(this.context)
          .then(deleted => {
            this.retentionHeartbeat.succeeded()
            if (Object.values(deleted).some(Boolean)) log('info', 'expired data deleted', deleted)
          })
          .catch(error => {
            this.retentionHeartbeat.failed()
            log('error', 'retention pass failed', errorFields(error))
          })
          .finally(() => { this.retention = undefined })
      }
      while (!this.stopping) {
        const lanes = this.freeLanes()
        if (!lanes.length) break
        const claimed = await claimNext(this.context, lanes)
        if (!claimed) break
        const task = executeClaimed(this.context, claimed)
          .then(outcome => log(outcome.kind === 'published' || outcome === interrupted ? 'info' : outcome.kind === 'uncertain' ? 'error' : 'warn',
            'job attempt finished', { jobId: claimed.jobId, outcome: outcome.kind, ...(outcome.kind === 'published' ? {} : { code: outcome.code }) }))
          .catch(error => log('error', 'job settle failed', { jobId: claimed.jobId, ...errorFields(error) }))
          .finally(() => this.running.delete(task))
        this.running.set(task, claimed)
      }
      this.lastTickAt = new Date()
    } catch (error) {
      log('error', 'worker tick failed', errorFields(error))
    } finally {
      this.ticking = false
    }
  }
}
