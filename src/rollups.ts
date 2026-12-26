import { and, asc, eq, gte, sql } from 'drizzle-orm'
import { pacificDay } from './budget.js'
import { clock, type EngineContext } from './context.js'
import { brandDayRollups, channelMetricSamples, postMetricDays, postMetricSamples, type DayMetricValues, type MetricValues } from './db/schema.js'

/** How often the worker recomputes the rollups. */
export const rollupsIntervalMs = 60 * 60_000
/** Rollups are kept as long as the metric history they come from (src/retention.ts). */
export const rollupsWindowDays = 400

const dayMs = 86_400_000

/** One input day row of the platform's own day numbers. */
export interface RollupDayRow {
  jobId: string
  organizationId: string
  channelId: string
  day: string
  values: DayMetricValues
}

/** One post metrics reading: cumulative numbers of one job at one instant. */
export interface RollupSample {
  jobId: string
  organizationId: string
  channelId: string
  collectedAt: Date
  values: MetricValues
}

/** One account reading: follower count at one instant. */
export interface RollupFollowerSample {
  organizationId: string
  channelId: string
  collectedAt: Date
  followers: number
}

/** A stored rollup: one channel and day. Null means no data, never zero. */
export interface BrandDayRollup {
  organizationId: string
  channelId: string
  day: string
  views: number | null
  engagements: number | null
  followers: number | null
}

/** A day's views: YouTube/X day rows call them views or impressions. */
function dayViews(values: DayMetricValues) {
  const counts = [values.views, values.impressions].filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return counts.length ? Math.max(...counts) : undefined
}

/** A day's engagements from the day-number names the platform gave (replies = comments, reposts = shares). */
function dayEngagements(values: DayMetricValues) {
  const names = ['likes', 'comments', 'replies', 'shares', 'reposts', 'quotes', 'bookmarks'] as const
  const counts = names.map(name => values[name]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return counts.length ? counts.reduce((sum, value) => sum + value, 0) : undefined
}

/** Cumulative engagements of a post sample: likes, comments, shares and saves. */
function sampleEngagements(values: MetricValues) {
  const names = ['likes', 'comments', 'shares', 'saves'] as const
  const counts = names.map(name => values[name]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return counts.length ? counts.reduce((sum, value) => sum + value, 0) : undefined
}

/**
 * Builds the per-channel daily rollups from stored metric rows. Day rows win:
 * a job and day with platform day numbers is never also counted from its
 * cumulative samples. For jobs the platform gives no day numbers for (for
 * example Instagram), the growth of the daily latest sample over the previous
 * day's latest sample is used, so the first day a job is seen adds nothing it
 * cannot split by day. Followers are the latest count read that day.
 */
export function computeBrandDayRollups(input: { dayRows: RollupDayRow[], samples: RollupSample[], followerSamples: RollupFollowerSample[] }): BrandDayRollup[] {
  const rows = new Map<string, BrandDayRollup>()
  const row = (organizationId: string, channelId: string, day: string) => {
    const key = `${channelId}|${day}`
    let value = rows.get(key)
    if (!value) {
      value = { organizationId, channelId, day, views: null, engagements: null, followers: null }
      rows.set(key, value)
    }
    return value
  }
  const add = (target: BrandDayRollup, field: 'views' | 'engagements', value: number | undefined) => {
    if (value === undefined) return
    target[field] = (target[field] ?? 0) + value
  }

  const dayKeys = new Set<string>()
  for (const value of input.dayRows) {
    dayKeys.add(`${value.jobId}|${value.day}`)
    const target = row(value.organizationId, value.channelId, value.day)
    add(target, 'views', dayViews(value.values))
    add(target, 'engagements', dayEngagements(value.values))
  }

  // Latest sample of each job for each Pacific day, oldest day first.
  const byJob = new Map<string, Array<{ day: string, sample: RollupSample }>>()
  for (const sample of input.samples) {
    const day = pacificDay(sample.collectedAt)
    const entry = { day, sample }
    const list = byJob.get(sample.jobId) ?? []
    // Samples arrive ordered by collectedAt, so the last one seen for a day is the latest.
    list.push(entry)
    byJob.set(sample.jobId, list)
  }
  for (const list of byJob.values()) {
    const latest = new Map<string, RollupSample>()
    for (const { day, sample } of list) latest.set(day, sample)
    const days = [...latest.keys()].sort()
    let previous: RollupSample | undefined
    for (const day of days) {
      const sample = latest.get(day)!
      if (!dayKeys.has(`${sample.jobId}|${day}`) && previous) {
        const target = row(sample.organizationId, sample.channelId, day)
        const views = sample.values.views !== undefined && previous.values.views !== undefined ? Math.max(0, sample.values.views - previous.values.views) : undefined
        const engagements = sample.values.likes !== undefined || sample.values.comments !== undefined || sample.values.shares !== undefined || sample.values.saves !== undefined
          ? (sampleEngagements(sample.values) !== undefined && sampleEngagements(previous.values) !== undefined
            ? Math.max(0, sampleEngagements(sample.values)! - sampleEngagements(previous.values)!) : undefined)
          : undefined
        add(target, 'views', views)
        add(target, 'engagements', engagements)
      }
      previous = sample
    }
  }

  // The latest follower count read each channel and day.
  const followers = new Map<string, { value: number, at: number }>()
  for (const sample of input.followerSamples) {
    const day = pacificDay(sample.collectedAt)
    const key = `${sample.channelId}|${day}`
    const seen = followers.get(key)
    if (!seen || sample.collectedAt.getTime() >= seen.at) {
      followers.set(key, { value: sample.followers, at: sample.collectedAt.getTime() })
      const target = row(sample.organizationId, sample.channelId, day)
      target.followers = sample.followers
    }
  }

  return [...rows.values()].sort((left, right) => left.channelId.localeCompare(right.channelId) || left.day.localeCompare(right.day))
}

/**
 * Recomputes and stores the daily rollups of every channel from the stored
 * metric rows of the last `days` days (up to 400), filling history on the
 * first run. Upserts each channel and day, so a re-run gives the same rows.
 */
export async function rollUpBrandDays(context: EngineContext, options: { days?: number } = {}) {
  const now = clock(context)
  const days = Math.max(1, Math.min(options.days ?? rollupsWindowDays, rollupsWindowDays))
  const sinceDay = pacificDay(new Date(now.getTime() - (days - 1) * dayMs))
  const sinceAt = new Date(now.getTime() - (days + 1) * dayMs)
  const [dayRows, samples, channelSamples] = await Promise.all([
    context.db.select({ jobId: postMetricDays.jobId, organizationId: postMetricDays.organizationId, channelId: postMetricDays.channelId,
      day: postMetricDays.day, values: postMetricDays.values }).from(postMetricDays).where(gte(postMetricDays.day, sinceDay)),
    context.db.select({ jobId: postMetricSamples.jobId, organizationId: postMetricSamples.organizationId, channelId: postMetricSamples.channelId,
      collectedAt: postMetricSamples.collectedAt, values: postMetricSamples.values }).from(postMetricSamples)
      .where(gte(postMetricSamples.collectedAt, sinceAt)).orderBy(asc(postMetricSamples.collectedAt), asc(postMetricSamples.id)),
    context.db.select({ organizationId: channelMetricSamples.organizationId, channelId: channelMetricSamples.channelId,
      collectedAt: channelMetricSamples.collectedAt, values: channelMetricSamples.values }).from(channelMetricSamples)
      .where(gte(channelMetricSamples.collectedAt, sinceAt)).orderBy(asc(channelMetricSamples.collectedAt), asc(channelMetricSamples.id)),
  ])
  const followerSamples = channelSamples.flatMap(sample => typeof sample.values.followers === 'number'
    ? [{ organizationId: sample.organizationId, channelId: sample.channelId, collectedAt: sample.collectedAt, followers: sample.values.followers }] : [])
  const rollups = computeBrandDayRollups({ dayRows, samples, followerSamples })
  if (!rollups.length) return { rows: 0 }
  const collectedAt = now
  const chunkSize = 1000
  for (let start = 0; start < rollups.length; start += chunkSize) {
    await context.db.insert(brandDayRollups).values(rollups.slice(start, start + chunkSize).map(value => ({ ...value, collectedAt })))
      .onConflictDoUpdate({ target: [brandDayRollups.channelId, brandDayRollups.day],
        set: { organizationId: sql`excluded.organization_id`, views: sql`excluded.views`, engagements: sql`excluded.engagements`,
          followers: sql`excluded.followers`, collectedAt: sql`excluded.collected_at` } })
  }
  return { rows: rollups.length }
}

/**
 * Stored rollups of the tenant's channels for the last `days` days (1-400,
 * today included), oldest first.
 */
export async function readRollups(context: EngineContext, organizationId: string, days: number, channelIds?: string[]) {
  const since = pacificDay(new Date(clock(context).getTime() - (days - 1) * dayMs))
  const rows = await context.db.select().from(brandDayRollups)
    .where(and(eq(brandDayRollups.organizationId, organizationId), gte(brandDayRollups.day, since)))
    .orderBy(asc(brandDayRollups.day))
  const allowed = channelIds?.length ? new Set(channelIds) : null
  return rows.filter(row => !allowed || allowed.has(row.channelId))
    .map(row => ({ channelId: row.channelId, day: row.day, views: row.views, engagements: row.engagements, followers: row.followers }))
}
