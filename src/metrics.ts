import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte, not, or, sql } from 'drizzle-orm'
import { accessUsable } from './access.js'
import { pacificDay, withinBudget, type CallBudget } from './budget.js'
import { clock, type EngineContext } from './context.js'
import { channelMetrics, channels, jobs, postMetrics, postMetricDays, postMetricSamples, type Platform } from './db/schema.js'
import type { Transaction } from './db/client.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { notPaused, pauseForRateLimit, SlowDown } from './pause.js'
import { PostGone, RateLimited, ReauthRequired, type MetricsResult } from './platforms/types.js'
import { emitWebhookEvents, metricChanges, watchedPostMetricsIntervalMs, watchedPostMetricsWindowMs, webhookWatches } from './webhooks.js'
import { markNeedsReauth } from './token-check.js'
import { formatOf } from './platforms/formats.js'
import { recordPostGone } from './post-deletion.js'

/** Posts older than this are no longer refreshed here; their last numbers stay (a YouTube video's are read on by src/post-history.ts). */
export const metricsWindowMs = 90 * 86_400_000
/** How often the worker looks for due posts, and how many it reads per pass. */
export const metricsIntervalMs = 5 * 60_000
export const metricsBatchSize = 20

const hourMs = 60 * 60_000

/** Reads in a row that find no post before it counts as deleted, if its numbers were ever read: with the retry delays, over seven hours. */
export const goneReads = 4

/** Hourly for two days, every six hours until day 14, then daily: numbers move fastest right after publishing. */
export function nextCollection(publishedAt: Date, now: Date) {
  const age = now.getTime() - publishedAt.getTime()
  const interval = age < 2 * 24 * hourMs ? hourMs : age < 14 * 24 * hourMs ? 6 * hourMs : 24 * hourMs
  return new Date(now.getTime() + interval)
}

/** With a webhook watching the channel's post metrics, a post's first two days are read every 15 minutes. */
export function nextWatchedCollection(publishedAt: Date, now: Date) {
  const regular = nextCollection(publishedAt, now)
  if (now.getTime() - publishedAt.getTime() >= watchedPostMetricsWindowMs) return regular
  return new Date(Math.min(regular.getTime(), now.getTime() + watchedPostMetricsIntervalMs))
}

export function metricsRetryDelayMs(failureCount: number) {
  return Math.min(hourMs * 2 ** Math.max(0, failureCount - 1), 24 * hourMs)
}

/** The calendar day after `day` (YYYY-MM-DD). */
export function nextDay(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

/**
 * Reads the numbers of published posts that are due, one at a time. A
 * failure only delays that post; it never touches the job or the channel.
 * A read starts when the budget of the channel's app has a call left; each of its further
 * requests (up to five on Meta) spends one more.
 */
export async function collectDueMetrics(context: EngineContext, limit = metricsBatchSize, budget?: CallBudget) {
  const platforms = [...context.adapters].filter(([, adapter]) => adapter.metrics).map(([platform]) => platform) as Platform[]
  if (!platforms.length) return { collected: 0, failed: 0 }
  const now = clock(context)
  // The last day row each job holds, so the next Analytics read starts after it.
  const lastDays = context.db.select({ jobId: postMetricDays.jobId,
    day: sql<string | null>`to_char(max(${postMetricDays.day}), 'YYYY-MM-DD')`.as('day') })
    .from(postMetricDays).groupBy(postMetricDays.jobId).as('last_days')
  // Older posts kept for their totals are read many at once (src/post-history.ts).
  const due = await context.db.select({ job: jobs, channel: channels, failureCount: postMetrics.failureCount, lastError: postMetrics.lastError, previous: postMetrics.values,
    previousAt: postMetrics.collectedAt, lastDay: lastDays.day }).from(jobs)
    .innerJoin(channels, eq(channels.id, jobs.channelId))
    .leftJoin(postMetrics, eq(postMetrics.jobId, jobs.id))
    .leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id))
    .leftJoin(lastDays, eq(lastDays.jobId, jobs.id))
    .where(and(eq(jobs.state, 'published'), not(jobs.totalsOnly), isNull(jobs.deletedAt), isNotNull(jobs.receipt), gt(jobs.publishAt, new Date(now.getTime() - metricsWindowMs)),
      eq(channels.status, 'active'), inArray(channels.platform, platforms), isNotNull(channels.providerAppId), accessUsable(now),
      or(isNull(postMetrics.jobId), lte(postMetrics.nextCollectAt, now)), notPaused(now), await withinBudget(budget)))
    .orderBy(asc(sql`coalesce(${postMetrics.nextCollectAt}, ${jobs.publishAt})`))
    .limit(limit)

  let collected = 0
  let failed = 0
  for (const { job, channel, failureCount, lastError, previous, previousAt, lastDay } of due) {
    if (budget && (!(await budget.allows(channel)) || !budget.take(channel))) continue
    const base = { jobId: job.id, organizationId: job.organizationId, channelId: channel.id }
    try {
      const { app, token } = await channelDriver(context, context.db, channel)
      const slowDown = new SlowDown()
      const result = await context.adapters.get(channel.platform)!.metrics!(app, {
        channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token, externalId: job.receipt!.externalId,
        spendCall: () => budget?.spend(channel), slowDown: slowDown.note, publishedAt: job.publishAt,
        dayFrom: lastDay ? nextDay(lastDay) : pacificDay(job.publishAt),
        ...(formatOf(job.payload.settings) ? { format: formatOf(job.payload.settings)! } : {}),
        ...(Array.isArray(job.payload.settings?.poll) ? { poll: true } : {}),
      })
      const finished = clock(context)
      if (result.final) {
        // The platform reports nothing more (a story after its day): the numbers read so far stay, and the post is not read again.
        const kept = (previousAt ? previous ?? {} : {}) as Record<string, number>
        const values = { values: kept, unavailable: result.unavailable.filter(name => kept[name] === undefined), collectedAt: previousAt ?? finished,
          nextCollectAt: new Date(job.publishAt.getTime() + metricsWindowMs), failureCount: 0, lastError: null, updatedAt: finished }
        await context.db.transaction(async transaction => {
          await transaction.insert(postMetrics).values({ ...base, ...values }).onConflictDoUpdate({ target: postMetrics.jobId, set: values })
          await storeMetricDays(transaction, base, result.days, finished)
        })
        collected++
        continue
      }
      await context.db.transaction(async transaction => {
        const watched = await webhookWatches(transaction, job.organizationId, channel.id, 'post.metrics.changed')
        const values = { values: result.values, unavailable: [...new Set(result.unavailable)], collectedAt: finished,
          ...(result.poll ? { poll: { ...result.poll, readAt: finished.toISOString() } } : {}),
          nextCollectAt: (watched ? nextWatchedCollection : nextCollection)(job.publishAt, finished), failureCount: 0, lastError: null, updatedAt: finished }
        await transaction.insert(postMetrics).values({ ...base, ...values }).onConflictDoUpdate({ target: postMetrics.jobId, set: values })
        await transaction.insert(postMetricSamples).values({ ...base, collectedAt: finished, values: result.values })
        await storeMetricDays(transaction, base, result.days, finished)
        const before = previousAt ? (previous ?? {}) as Record<string, number> : null
        const { changed, changes } = metricChanges(before, result.values as Record<string, number>)
        if (watched && changed) {
          await emitWebhookEvents(transaction, { organizationId: job.organizationId, type: 'post.metrics.changed', channelId: channel.id, occurredAt: finished,
            items: [{ jobId: job.id, postId: job.postId, revision: job.revision, channelId: channel.id, platform: channel.platform, kind: channel.kind,
              externalId: job.receipt!.externalId, url: job.receipt!.url ?? null, values: result.values, previous: before, changes,
              unavailable: values.unavailable, collectedAt: finished.toISOString() }] })
        }
      })
      // The read worked, but the platform's usage says to slow down: the channel waits before Meta starts refusing.
      await slowDown.apply(context.db, channel, finished)
      if (result.loginEnded) await markNeedsReauth(context, channel, 'read_refused')
      collected++
    } catch (error) {
      if (error instanceof RateLimited) {
        // Not the post's fault: the whole channel waits, and this post is read after the pause.
        const until = await pauseForRateLimit(context.db, channel, error, clock(context))
        await context.db.insert(postMetrics).values({ ...base, nextCollectAt: until }).onConflictDoUpdate({ target: postMetrics.jobId, set: { nextCollectAt: until } })
        failed++
        continue
      }
      if (error instanceof ReauthRequired) await markNeedsReauth(context, channel, 'read_refused')
      // Counted apart from other failures: only an unbroken run of reads that find no post says it is gone.
      const gone = error instanceof PostGone
      const failures = gone && lastError !== error.message ? 1 : (failureCount ?? 0) + 1
      const finished = clock(context)
      const values = { nextCollectAt: new Date(finished.getTime() + metricsRetryDelayMs(failures)), failureCount: failures,
        lastError: (error instanceof Error ? error.message : 'Metrics collection failed').slice(0, 500), updatedAt: finished }
      await context.db.insert(postMetrics).values({ ...base, ...values }).onConflictDoUpdate({ target: postMetrics.jobId, set: values })
      log('warn', 'metrics collection failed', { jobId: job.id, failures, ...errorFields(error) })
      if (gone && previousAt && failures >= goneReads && await recordPostGone(context, job.id)) log('info', 'post gone from the platform', { jobId: job.id, channelId: channel.id })
      failed++
    }
  }
  return { collected, failed }
}

/** Collected numbers of the given jobs. Jobs never read successfully are left out. */
export async function readMetrics(context: EngineContext, organizationId: string, jobIds: string[]) {
  if (!jobIds.length) return []
  const rows = await context.db.select().from(postMetrics)
    .where(and(eq(postMetrics.organizationId, organizationId), inArray(postMetrics.jobId, jobIds), isNotNull(postMetrics.collectedAt)))
  return rows.map(row => ({ jobId: row.jobId, channelId: row.channelId, values: row.values, unavailable: row.unavailable,
    ...(row.poll ? { poll: row.poll } : {}), collectedAt: row.collectedAt!.toISOString() }))
}

/** Samples of each job, oldest first; jobs of other tenants are left out. */
export async function readMetricHistory(context: EngineContext, organizationId: string, jobIds: string[]) {
  if (!jobIds.length) return []
  const owned = await context.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.organizationId, organizationId), inArray(jobs.id, jobIds)))
  const ids = new Set(owned.map(job => job.id))
  const samples = ids.size ? await context.db.select().from(postMetricSamples)
    .where(and(eq(postMetricSamples.organizationId, organizationId), inArray(postMetricSamples.jobId, [...ids])))
    .orderBy(asc(postMetricSamples.collectedAt), asc(postMetricSamples.id)) : []
  return [...new Set(jobIds)].filter(id => ids.has(id)).map(jobId => ({ jobId,
    samples: samples.filter(sample => sample.jobId === jobId).map(sample => ({ collectedAt: sample.collectedAt.toISOString(), values: sample.values })) }))
}

/** Stores the platform's day rows of one read; a day read again replaces its values. */
async function storeMetricDays(transaction: Transaction, base: { jobId: string, organizationId: string, channelId: string },
  days: MetricsResult['days'], collectedAt: Date) {
  if (!days?.length) return
  await transaction.insert(postMetricDays).values(days.map(({ day, values }) => ({ ...base, day, values, collectedAt })))
    .onConflictDoUpdate({ target: [postMetricDays.jobId, postMetricDays.day],
      set: { values: sql`excluded.values`, collectedAt: sql`excluded.collected_at` } })
}

/**
 * Day rows of the given jobs for the last `days` days (1-90, today
 * included), oldest first; jobs of other tenants are left out.
 */
export async function readMetricDays(context: EngineContext, organizationId: string, jobIds: string[], days: number) {
  if (!jobIds.length) return []
  const owned = await context.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.organizationId, organizationId), inArray(jobs.id, jobIds)))
  const ids = new Set(owned.map(job => job.id))
  const since = pacificDay(new Date(clock(context).getTime() - (days - 1) * 86_400_000))
  const rows = ids.size ? await context.db.select().from(postMetricDays)
    .where(and(eq(postMetricDays.organizationId, organizationId), inArray(postMetricDays.jobId, [...ids]), gte(postMetricDays.day, since)))
    .orderBy(asc(postMetricDays.day)) : []
  return [...new Set(jobIds)].filter(id => ids.has(id)).map(jobId => ({ jobId,
    days: rows.filter(row => row.jobId === jobId).map(row => ({ day: row.day, values: row.values, collectedAt: row.collectedAt.toISOString() })) }))
}
