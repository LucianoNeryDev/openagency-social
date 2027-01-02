import { and, asc, eq, gte, lte, sql } from 'drizzle-orm'
import { pacificDay } from './budget.js'
import { clock, type EngineContext } from './context.js'
import { brandDayRollups, channelMetricSamples, channels, postMetricDays, postMetricSamples, type DayMetricValues, type MetricValues } from './db/schema.js'
import { postMetricSamplesRetentionMs } from './retention.js'

/** How often the worker recomputes the rollups. */
export const rollupsIntervalMs = 60 * 60_000
/** Rollups are kept as long as the metric history they come from (src/retention.ts). */
export const rollupsWindowDays = 400

const dayMs = 86_400_000

/** One input day row of the platform's own day numbers (or an X daily snapshot). */
export interface RollupDayRow {
  jobId: string
  organizationId: string
  channelId: string
  day: string
  values: DayMetricValues
  /** The channel's platform, when known: X day rows are cumulative snapshots, not daily numbers. */
  platform?: string
  /** When the row was read: X snapshots are dated by the Pacific day they were actually read. */
  collectedAt?: Date
}

/** One post metrics reading: cumulative numbers of one job at one instant. */
export interface RollupSample {
  jobId: string
  organizationId: string
  channelId: string
  collectedAt: Date
  values: MetricValues
  platform?: string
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

/** Whether a field's totals have all the inputs they need (false when a needed baseline is missing). */
export interface RollupFieldCompleteness {
  views: boolean
  engagements: boolean
}

/** The computed rows plus, per channel and day, whether each total is complete. */
export interface RollupComputation {
  rows: BrandDayRollup[]
  complete: Map<string, RollupFieldCompleteness>
}

const keyOf = (channelId: string, day: string) => `${channelId}|${day}`

/** A calendar day YYYY-MM-DD moved by `offset` days without using wall-clock arithmetic across DST. */
export function shiftDay(day: string, offset: number) {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

/** The Pacific today and the first day of a `days`-day window ending today, bounded to 1-400 days and to calendar dates (no DST drift). */
export function rollupDaysWindow(now: Date, days: number) {
  const today = pacificDay(now)
  const bounded = Math.max(1, Math.min(days, rollupsWindowDays))
  return { today, since: shiftDay(today, -(bounded - 1)) }
}

/** Whole calendar days from `from` to `to` (positive when `to` is later). */
function calendarDayDiff(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs)
}

function isSnapshotPlatform(platform?: string) {
  return platform?.toLowerCase() === 'x'
}

/**
 * YouTube API Data allows no derived metric (DP §III.E.4.h; docs/youtube-api-compliance.md):
 * likes + comments + shares is our own sum, not a YouTube number, so YouTube channels
 * keep a null engagements total while views (raw) and followers stay.
 */
function isYoutubePlatform(platform?: string) {
  return platform?.toLowerCase() === 'youtube'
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

interface SnapshotObservation {
  day: string
  /** Reading time in ms, so the latest reading of a post and Pacific day wins. */
  at: number
  organizationId: string
  channelId: string
  views?: number
  engagements?: number
}

/**
 * Builds the per-channel daily rollups from stored metric rows.
 *
 * Genuine platform day rows (YouTube Analytics) are daily numbers and are
 * summed for their channel and day; a job and day with such a row is never
 * also counted from its cumulative samples. Instagram-like jobs use the
 * growth between consecutive daily latest samples over the previous
 * calendar day's latest sample; a missing adjacent day leaves that day's
 * totals unknown rather than carrying growth across a gap. The first day a
 * job is seen adds nothing it cannot split by day.
 *
 * X's day rows are snapshots of cumulative post numbers, not daily activity:
 * each X post's consecutive Pacific-day readings (day row, or sample when
 * no day row exists that day; the latest reading of the day wins, and the
 * Pacific date of the reading places both legacy UTC-keyed rows and new
 * Pacific-keyed rows) are turned into per-post growth for views and
 * engagements. A snapshot without the previous calendar day's reading has an
 * unknown baseline and stays null.
 *
 * `retainedSinceDay` is the Pacific day whose post samples retention may
 * already have deleted (partly on the day, wholly before it). An unknown
 * baseline there may be retention loss, so that field is marked incomplete
 * and a rerun never overwrites a total stored while the baseline was still
 * kept; a first observation or an ordinary gap inside the fully retained
 * window contributes nothing and never marks the day incomplete.
 *
 * Followers are the latest count read that day. Missing inputs leave a field
 * unknown instead of failing or writing a misleading partial sum.
 */
export function computeBrandDayRollupsDetailed(input: { dayRows: RollupDayRow[], samples: RollupSample[],
  followerSamples: RollupFollowerSample[], retainedSinceDay?: string }): RollupComputation {
  const rows = new Map<string, BrandDayRollup>()
  const incomplete = new Map<string, { views: boolean, engagements: boolean }>()
  const row = (organizationId: string, channelId: string, day: string) => {
    const key = keyOf(channelId, day)
    let value = rows.get(key)
    if (!value) {
      value = { organizationId, channelId, day, views: null, engagements: null, followers: null }
      rows.set(key, value)
    }
    if (!incomplete.has(key)) incomplete.set(key, { views: false, engagements: false })
    return value
  }
  const markIncomplete = (channelId: string, day: string, field: 'views' | 'engagements') => {
    const key = keyOf(channelId, day)
    const flags = incomplete.get(key) ?? { views: false, engagements: false }
    flags[field] = true
    incomplete.set(key, flags)
  }
  const add = (target: BrandDayRollup, field: 'views' | 'engagements', value: number | undefined) => {
    if (value === undefined) return
    target[field] = (target[field] ?? 0) + value
  }
  // A baseline on or before the day post samples expire may have been deleted by retention:
  // losing it can lower a total that was already stored, so the day is incomplete and the
  // stored total stays. A first observation or an ordinary gap inside the fully retained window
  // contributes nothing and always will, so it never marks the day incomplete.
  const baselineCouldHaveExpired = (day: string) => input.retainedSinceDay !== undefined && shiftDay(day, -1) <= input.retainedSinceDay
  const noteUnknown = (channelId: string, day: string, field: 'views' | 'engagements') => {
    if (baselineCouldHaveExpired(day)) markIncomplete(channelId, day, field)
  }

  const jobPlatform = new Map<string, string | undefined>()
  for (const value of input.dayRows) if (!jobPlatform.has(value.jobId) && value.platform) jobPlatform.set(value.jobId, value.platform)
  for (const sample of input.samples) if (!jobPlatform.has(sample.jobId) && sample.platform) jobPlatform.set(sample.jobId, sample.platform)

  // Genuine daily day rows (every platform but X) are additive.
  const dayKeys = new Set<string>()
  for (const value of input.dayRows) {
    const platform = value.platform ?? jobPlatform.get(value.jobId)
    if (isSnapshotPlatform(platform)) continue
    dayKeys.add(`${value.jobId}|${value.day}`)
    const target = row(value.organizationId, value.channelId, value.day)
    add(target, 'views', dayViews(value.values))
    if (!isYoutubePlatform(platform)) add(target, 'engagements', dayEngagements(value.values))
  }

  // Latest sample of each job for each Pacific day (samples hold cumulative numbers).
  const sampleDays = new Map<string, Map<string, RollupSample>>()
  for (const sample of input.samples) {
    const day = pacificDay(sample.collectedAt)
    let byDay = sampleDays.get(sample.jobId)
    if (!byDay) { byDay = new Map(); sampleDays.set(sample.jobId, byDay) }
    const seen = byDay.get(day)
    if (!seen || sample.collectedAt.getTime() >= seen.collectedAt.getTime()) byDay.set(day, sample)
  }

  // X: one observation per post and Pacific day: the latest reading of that day. Legacy X day
  // rows were keyed by the UTC date they were read, so the Pacific date of the reading
  // (collectedAt) is what places them on the same day as their sample and the rollup.
  const snapshotJobs = new Map<string, Map<string, SnapshotObservation>>()
  const observe = (jobId: string, observation: SnapshotObservation) => {
    let byDay = snapshotJobs.get(jobId)
    if (!byDay) { byDay = new Map(); snapshotJobs.set(jobId, byDay) }
    const existing = byDay.get(observation.day)
    if (!existing) { byDay.set(observation.day, { ...observation }); return }
    if (observation.at > existing.at) {
      if (observation.views !== undefined) existing.views = observation.views
      if (observation.engagements !== undefined) existing.engagements = observation.engagements
      existing.organizationId = observation.organizationId
      existing.channelId = observation.channelId
      existing.at = observation.at
    } else {
      // A tie keeps the day row's numbers: it counts quotes, which the post samples do not.
      // An older or equally recent reading only fills fields the kept observation is missing.
      if (existing.views === undefined && observation.views !== undefined) existing.views = observation.views
      if (existing.engagements === undefined && observation.engagements !== undefined) existing.engagements = observation.engagements
    }
  }
  for (const value of input.dayRows) {
    if (!isSnapshotPlatform(value.platform ?? jobPlatform.get(value.jobId))) continue
    const day = value.collectedAt ? pacificDay(value.collectedAt) : value.day
    const observation: SnapshotObservation = { day, at: value.collectedAt?.getTime() ?? 0, organizationId: value.organizationId, channelId: value.channelId,
      ...(dayViews(value.values) !== undefined ? { views: dayViews(value.values) } : {}),
      ...(dayEngagements(value.values) !== undefined ? { engagements: dayEngagements(value.values) } : {}) }
    observe(value.jobId, observation)
  }
  for (const [jobId, byDay] of sampleDays) {
    if (!isSnapshotPlatform(jobPlatform.get(jobId))) continue
    for (const [day, sample] of byDay) {
      const engagements = sampleEngagements(sample.values)
      observe(jobId, { day, at: sample.collectedAt.getTime(), organizationId: sample.organizationId, channelId: sample.channelId,
        ...(sample.values.views !== undefined ? { views: sample.values.views } : {}),
        ...(engagements !== undefined ? { engagements } : {}) })
    }
  }

  // Consecutive calendar-day observations give X post growth; an unknown baseline stays unknown.
  for (const byDay of snapshotJobs.values()) {
    const days = [...byDay.keys()].sort()
    let previous: SnapshotObservation | undefined
    for (const day of days) {
      const observation = byDay.get(day)!
      const target = row(observation.organizationId, observation.channelId, day)
      const adjacent = previous && calendarDayDiff(previous.day, day) === 1
      if (observation.views !== undefined) {
        if (adjacent && previous!.views !== undefined) add(target, 'views', Math.max(0, observation.views - previous!.views))
        else noteUnknown(observation.channelId, day, 'views')
      }
      if (observation.engagements !== undefined) {
        if (adjacent && previous!.engagements !== undefined) add(target, 'engagements', Math.max(0, observation.engagements - previous!.engagements))
        else noteUnknown(observation.channelId, day, 'engagements')
      }
      previous = observation
    }
  }

  // Other platforms: growth between adjacent calendar-day daily latest samples.
  for (const [jobId, byDay] of sampleDays) {
    if (isSnapshotPlatform(jobPlatform.get(jobId))) continue
    const youtube = isYoutubePlatform(jobPlatform.get(jobId))
    const days = [...byDay.keys()].sort()
    let previous: { day: string, sample: RollupSample } | undefined
    for (const day of days) {
      const sample = byDay.get(day)!
      if (!dayKeys.has(`${jobId}|${day}`)) {
        const currentViews = sample.values.views
        const currentEngagements = youtube ? undefined : sampleEngagements(sample.values)
        if (previous && calendarDayDiff(previous.day, day) === 1) {
          if (currentViews !== undefined) {
            if (previous.sample.values.views !== undefined) {
              const target = row(sample.organizationId, sample.channelId, day)
              add(target, 'views', Math.max(0, currentViews - previous.sample.values.views))
            } else noteUnknown(sample.channelId, day, 'views')
          }
          if (currentEngagements !== undefined) {
            const before = sampleEngagements(previous.sample.values)
            if (before !== undefined) {
              const target = row(sample.organizationId, sample.channelId, day)
              add(target, 'engagements', Math.max(0, currentEngagements - before))
            } else noteUnknown(sample.channelId, day, 'engagements')
          }
        } else {
          // First observed day (contributes nothing and never will), or a gap: growth cannot be split by day here.
          if (previous) row(sample.organizationId, sample.channelId, day)
          if (currentViews !== undefined) noteUnknown(sample.channelId, day, 'views')
          if (currentEngagements !== undefined) noteUnknown(sample.channelId, day, 'engagements')
        }
      }
      previous = { day, sample }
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

  const complete = new Map<string, RollupFieldCompleteness>()
  for (const [key, flags] of incomplete) complete.set(key, { views: !flags.views, engagements: !flags.engagements })
  const sorted = [...rows.values()].sort((left, right) => left.channelId.localeCompare(right.channelId) || left.day.localeCompare(right.day))
  return { rows: sorted, complete }
}

/** The rollups alone, for callers that do not merge with stored history. */
export function computeBrandDayRollups(input: { dayRows: RollupDayRow[], samples: RollupSample[], followerSamples: RollupFollowerSample[] }): BrandDayRollup[] {
  return computeBrandDayRollupsDetailed(input).rows
}

/**
 * Merges a recomputed rollup with the stored one (E191 second review): only
 * a complete total replaces a stored one; a null or partial recomputation
 * keeps the finalized stored value; followers keep their last known count;
 * days older than the sample retention window keep their stored totals even
 * if the remaining inputs look complete. Returns the row to store.
 */
export function mergeBrandDayRollup(existing: BrandDayRollup | undefined, candidate: BrandDayRollup,
  completeness: RollupFieldCompleteness | undefined, options: { finalized?: boolean } = {}): BrandDayRollup {
  const complete = completeness ?? { views: true, engagements: true }
  const keep = (field: 'views' | 'engagements', isComplete: boolean) => {
    const previous = existing?.[field] ?? null
    const next = candidate[field]
    if (previous !== null && (options.finalized || next === null || !isComplete)) return previous
    return next
  }
  return {
    ...candidate,
    views: keep('views', complete.views),
    engagements: keep('engagements', complete.engagements),
    followers: candidate.followers ?? existing?.followers ?? null,
  }
}

/**
 * Recomputes and stores the daily rollups of every channel from the stored
 * metric rows of the last `days` days (up to 400), filling history on the
 * first run. The day before the window is read only as a baseline for the
 * first day's growth and never written. A re-run merges with the stored rows
 * so expired samples or missing baselines cannot erase finalized history.
 */
export async function rollUpBrandDays(context: EngineContext, options: { days?: number } = {}) {
  const now = clock(context)
  const { today, since: sinceDay } = rollupDaysWindow(now, options.days ?? rollupsWindowDays)
  const lookbackDay = shiftDay(sinceDay, -1)
  const lookbackAt = new Date(`${lookbackDay}T00:00:00Z`)
  // A legacy X day row is keyed by the UTC date it was read, one day after its Pacific date
  // early in the UTC day: the upper bound reaches one day past today, and the Pacific date of
  // each reading (collectedAt) decides its day.
  const dayQueryEnd = shiftDay(today, 1)
  const [dayRows, samples, channelSamples, channelRows] = await Promise.all([
    context.db.select({ jobId: postMetricDays.jobId, organizationId: postMetricDays.organizationId, channelId: postMetricDays.channelId,
      day: postMetricDays.day, values: postMetricDays.values, collectedAt: postMetricDays.collectedAt }).from(postMetricDays)
      .where(and(gte(postMetricDays.day, lookbackDay), lte(postMetricDays.day, dayQueryEnd))),
    context.db.select({ jobId: postMetricSamples.jobId, organizationId: postMetricSamples.organizationId, channelId: postMetricSamples.channelId,
      collectedAt: postMetricSamples.collectedAt, values: postMetricSamples.values }).from(postMetricSamples)
      .where(and(gte(postMetricSamples.collectedAt, lookbackAt), lte(postMetricSamples.collectedAt, now)))
      .orderBy(asc(postMetricSamples.collectedAt), asc(postMetricSamples.id)),
    context.db.select({ organizationId: channelMetricSamples.organizationId, channelId: channelMetricSamples.channelId,
      collectedAt: channelMetricSamples.collectedAt, values: channelMetricSamples.values }).from(channelMetricSamples)
      .where(and(gte(channelMetricSamples.collectedAt, lookbackAt), lte(channelMetricSamples.collectedAt, now)))
      .orderBy(asc(channelMetricSamples.collectedAt), asc(channelMetricSamples.id)),
    context.db.select({ id: channels.id, platform: channels.platform }).from(channels),
  ])
  const platformOf = new Map(channelRows.map(channel => [channel.id, channel.platform]))
  const followerSamples = channelSamples.flatMap(sample => typeof sample.values.followers === 'number'
    ? [{ organizationId: sample.organizationId, channelId: sample.channelId, collectedAt: sample.collectedAt, followers: sample.values.followers }] : [])
  // The Pacific day whose post samples retention may already have deleted (partly on the day
  // itself, wholly before it): its totals are finalized history and missing baselines from it
  // are retention loss, never a first observation or a gap.
  const samplesCutoffDay = pacificDay(new Date(now.getTime() - postMetricSamplesRetentionMs))
  const computed = computeBrandDayRollupsDetailed({
    dayRows: dayRows.map(value => ({ ...value, platform: platformOf.get(value.channelId) })),
    samples: samples.map(value => ({ ...value, platform: platformOf.get(value.channelId) })),
    followerSamples,
    retainedSinceDay: samplesCutoffDay,
  })
  // Lookback rows are read as baselines only, never written as rollups.
  const candidates = computed.rows.filter(value => value.day >= sinceDay && value.day <= today)
  if (!candidates.length) return { rows: 0 }
  const existingRows = await context.db.select().from(brandDayRollups)
    .where(and(gte(brandDayRollups.day, sinceDay), lte(brandDayRollups.day, today)))
  const existing = new Map(existingRows.map(value => [keyOf(value.channelId, value.day), value]))
  // From the day the retention cutoff enters, the day's totals are finalized history.
  const merged = candidates.map((candidate) => {
    const key = keyOf(candidate.channelId, candidate.day)
    const value = mergeBrandDayRollup(existing.get(key), candidate, computed.complete.get(key), { finalized: candidate.day <= samplesCutoffDay })
    // A YouTube engagement total stored before the raw-data rule goes with the next recomputation.
    return isYoutubePlatform(platformOf.get(candidate.channelId)) ? { ...value, engagements: null } : value
  })
  const collectedAt = now
  const chunkSize = 1000
  for (let start = 0; start < merged.length; start += chunkSize) {
    await context.db.insert(brandDayRollups).values(merged.slice(start, start + chunkSize).map(value => ({ ...value, collectedAt })))
      .onConflictDoUpdate({ target: [brandDayRollups.channelId, brandDayRollups.day],
        set: { organizationId: sql`excluded.organization_id`, views: sql`excluded.views`, engagements: sql`excluded.engagements`,
          followers: sql`excluded.followers`, collectedAt: sql`excluded.collected_at` } })
  }
  return { rows: merged.length }
}

/**
 * Stored rollups of the tenant's channels for the last `days` days (1-400,
 * today included, bounded to today), oldest first.
 */
export async function readRollups(context: EngineContext, organizationId: string, days: number, channelIds?: string[]) {
  const { today, since } = rollupDaysWindow(clock(context), days)
  const rows = await context.db.select().from(brandDayRollups)
    .where(and(eq(brandDayRollups.organizationId, organizationId), gte(brandDayRollups.day, since), lte(brandDayRollups.day, today)))
    .orderBy(asc(brandDayRollups.day))
  const allowed = channelIds?.length ? new Set(channelIds) : null
  return rows.filter(row => !allowed || allowed.has(row.channelId))
    .map(row => ({ channelId: row.channelId, day: row.day, views: row.views, engagements: row.engagements, followers: row.followers }))
}
