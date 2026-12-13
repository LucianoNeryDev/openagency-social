import { and, asc, eq, lt, lte, notInArray, or, isNull, sql } from 'drizzle-orm'
import type { CallBudget } from '../budget.js'
import { clock, recordEvent, type EngineContext } from '../context.js'
import { attempts, channels, jobs, type Platform } from '../db/schema.js'
import { EngineError } from '../errors.js'
import { errorFields, log } from '../log.js'
import { rateLimitPauseMs } from '../pause.js'
import { RateLimited } from '../platforms/types.js'
import { propagationWindowMs, reconcileJob } from './service.js'

/** How often the worker looks for uncertain jobs to reconcile. */
export const autoReconcileIntervalMs = 60_000
/** Uncertain jobs reconciled in one pass at most. */
export const autoReconcileBatch = 10
/**
 * Delays before the next look after each automatic one: a look that could
 * not decide (ambiguous, or the platform could not be read) is tried again
 * 15 minutes, 1, 6 and 24 hours later, then left to a person.
 */
export const autoReconcileDelaysMs = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000]
export const maxAutoReconciles = autoReconcileDelaysMs.length + 1

export type AutoReconcileResult = {
  checked: number
  published: number
  failed: number
  undecided: number
}

/**
 * Reconciles uncertain publish jobs as `POST /v1/jobs/:id/reconcile` does,
 * once the propagation window after their last attempt has passed. What the
 * platform answers clearly settles the job (`published` with a reconcile
 * receipt, or `failed` with `not_found_on_platform`) with the same events and
 * outcome; an ambiguous answer or a failed read leaves the job uncertain for
 * a later look and, after the last one, for a person. Each look is taken
 * before the platform is read, so a crash cannot repeat it at once, and
 * costs one call of the shared read budget. A read the platform's limit
 * refuses (YouTube's daily read share included) is not a look: it is given
 * back and the job waits until the limit ends. A platform whose daily share
 * is used up is left out of the query, so its jobs do not fill the batch
 * and hold up other platforms' due jobs.
 */
export async function autoReconcileJobs(context: EngineContext, budget?: CallBudget): Promise<AutoReconcileResult> {
  const now = clock(context)
  const result: AutoReconcileResult = { checked: 0, published: 0, failed: 0, undecided: 0 }
  const lastAttempt = sql<Date>`(select max(${attempts.startedAt}) from ${attempts} where ${attempts.jobId} = ${jobs.id})`
  const spent = (budget ? await budget.spentShares() : []) as Platform[]
  const due = await context.db.select({ id: jobs.id, organizationId: jobs.organizationId, channelId: jobs.channelId, count: jobs.autoReconcileCount,
    platform: channels.platform })
    .from(jobs).innerJoin(channels, eq(channels.id, jobs.channelId))
    .where(and(eq(jobs.state, 'uncertain'), lt(jobs.autoReconcileCount, maxAutoReconciles),
      or(isNull(jobs.autoReconcileAt), lte(jobs.autoReconcileAt, now)),
      sql`${lastAttempt} <= ${new Date(now.getTime() - propagationWindowMs)}`,
      spent.length ? notInArray(channels.platform, spent) : undefined))
    .orderBy(asc(jobs.updatedAt)).limit(autoReconcileBatch)
  for (const job of due) {
    // The share may run out during the pass.
    if (budget && !(await budget.allows(job.platform))) continue
    if (budget && !budget.take()) break
    const count = job.count + 1
    const next = count < maxAutoReconciles ? new Date(now.getTime() + autoReconcileDelaysMs[count - 1]!) : null
    // The look is counted before the read: another engine's pass, or this one after a crash, waits for the next time.
    const [taken] = await context.db.update(jobs).set({ autoReconcileCount: count, autoReconcileAt: next })
      .where(and(eq(jobs.id, job.id), eq(jobs.state, 'uncertain'), eq(jobs.autoReconcileCount, job.count))).returning({ id: jobs.id })
    if (!taken) continue
    let outcome: string
    let detail: string | undefined
    try {
      const reconciled = await reconcileJob(context, job.organizationId, job.id, { automatic: true })
      outcome = reconciled.result
      detail = 'detail' in reconciled ? reconciled.detail : undefined
    } catch (error) {
      // The job settled meanwhile (a person, the API): nothing to do.
      if (error instanceof EngineError && error.code === 'not_uncertain') {
        result.checked++
        continue
      }
      if (error instanceof RateLimited) {
        const until = error.until && error.until.getTime() > now.getTime() ? error.until : new Date(now.getTime() + rateLimitPauseMs)
        await context.db.update(jobs).set({ autoReconcileCount: job.count, autoReconcileAt: until })
          .where(and(eq(jobs.id, job.id), eq(jobs.state, 'uncertain'), eq(jobs.autoReconcileCount, count)))
        log('warn', 'automatic reconcile waits for the platform\'s limit', { jobId: job.id, scope: error.scope, until: until.toISOString() })
        continue
      }
      log('warn', 'automatic reconcile could not read the platform', { jobId: job.id, ...errorFields(error) })
      outcome = 'error'
      detail = error instanceof Error ? error.message.slice(0, 300) : undefined
    }
    result.checked++
    if (outcome === 'published') result.published++
    else if (outcome === 'failed') result.failed++
    else {
      result.undecided++
      await recordEvent(context.db, { organizationId: job.organizationId, kind: 'job.reconcile_undecided', jobId: job.id, channelId: job.channelId,
        detail: { result: outcome, look: count, nextLookAt: next?.toISOString() ?? null, ...(detail ? { detail } : {}) } })
    }
  }
  return result
}
