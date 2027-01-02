import { and, isNotNull, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { Database } from './db/client.js'
import { channels, type Platform } from './db/schema.js'
import { errorFields, log } from './log.js'

/**
 * The engine's share of a Google project's 10,000 daily YouTube Data API
 * units, for each provider app: the app's reads, comment replies and
 * thumbnails keep to it, and the rest of its project's units stay free. Two
 * provider apps of one Google project would each take a share of the same
 * 10,000.
 */
export const youtubeDailyReadUnits = 2_500

/**
 * Google counts a request on the Pacific day it arrives, so one counted on
 * one day and sent after midnight lands on the next, which this count would
 * not know. Two guards, both this many seconds before the day ends: no
 * reservation that takes units is made after it (by the database's clock),
 * and a request whose units are reserved is not started after it either
 * (src/platforms/youtube/google.ts checks, just before it sends, how much of
 * the day the reservation said was left, less the time since). A request
 * started before it gives up 30 s later at most (`googleTimeoutMs`), so it is
 * over at least 90 s before midnight by the database's clock: those 90 s are
 * the room for the database's clock and Google's to differ.
 */
export const youtubeCutoffSeconds = 120

/**
 * What a request to Google costs (https://developers.google.com/youtube/v3/determine_quota_cost,
 * read 2026-12-13). `share` requests take `units` from the engine's daily
 * share; `upload` is `videos.insert`, which since June 2026 has a bucket of
 * its own at Google (100 calls a day, 1 unit a call; before, about 1,600 of
 * the 10,000), so it takes nothing from the share; `none` is outside the
 * Data API quota (the OAuth token endpoint).
 */
export type YoutubeCost = { method: string, bucket: 'share' | 'upload' | 'none', units: number }

/** Units a Data API write costs: `comments.insert`, `commentThreads.insert`, `thumbnails.set`, and any other write. */
export const youtubeWriteUnits = 50

export function youtubeCost(method: string, url: URL): YoutubeCost {
  const path = url.pathname
  if (url.hostname === 'oauth2.googleapis.com') return { method: 'oauth2.token', bucket: 'none', units: 0 }
  // YouTube Analytics has its own quota: nothing from the Data API share, and no reservation.
  if (url.hostname === 'youtubeanalytics.googleapis.com') return { method: 'youtubeanalytics.reports', bucket: 'none', units: 0 }
  if (path === '/upload/youtube/v3/videos') {
    // The POST opens the upload session, which is the insert; the PUTs that carry its bytes and ask its state belong to it.
    return method === 'POST' ? { method: 'videos.insert', bucket: 'upload', units: 1 } : { method: 'videos.insert (session)', bucket: 'upload', units: 0 }
  }
  const resource = path.replace(/^\/(upload\/)?youtube\/v3\//, '')
  if (resource === path) return { method: `unknown ${path}`, bucket: 'none', units: 0 }
  if (method === 'GET') return { method: `${resource}.list`, bucket: 'share', units: 1 }
  if (resource === 'thumbnails/set') return { method: 'thumbnails.set', bucket: 'share', units: youtubeWriteUnits }
  if (method === 'POST' && (resource === 'comments' || resource === 'commentThreads')) return { method: `${resource}.insert`, bucket: 'share', units: youtubeWriteUnits }
  // Any other Data API write (none is sent today): Google's usual write cost, so nothing goes uncounted.
  return { method: `${method} ${resource}`, bucket: 'share', units: youtubeWriteUnits }
}

const pacificDayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })

/** The Pacific day (YYYY-MM-DD) `at` falls on: the day YouTube counts its quota on and reports Analytics days for. */
export function pacificDay(at: Date) {
  return pacificDayFormat.format(at)
}

/** Units a request to Google takes from the engine's daily share: 1 for each read, 50 for a reply or a thumbnail, 0 for uploads and the token endpoint. */
export function youtubeShareUnits(method: string, url: URL) {
  const cost = youtubeCost(method, url)
  return cost.bucket === 'share' ? cost.units : 0
}

/**
 * `resetsAt`: the next Pacific midnight by the database's clock, when the
 * share starts over; `dayEndsInMs`: how long its day had left by that clock
 * when the reservation was made (on a refusal, when known). A granted
 * reservation gives its units back with `refund` (once; later calls do
 * nothing) for a request that was never made (refused before the send).
 */
export type Reservation =
  | { reserved: true, resetsAt: Date, dayEndsInMs: number, refund: () => Promise<boolean> }
  | { reserved: false, resetsAt: Date, dayEndsInMs?: number }
/**
 * Reserves units before a request; the request is sent only on `reserved:
 * true`, and not at all when this throws. With `check`, nothing is spent:
 * the answer is whether the units would be reserved now. `app` is the
 * provider app whose share they come from; requests without one share one.
 */
export type ReserveUnits = (units: number, options?: { check?: boolean, app?: string | null }) => Promise<Reservation>

type ReservationRow = { reserved: boolean, day: string, resets_at: Date | string, ms_left: number | string }

/**
 * The database's clock (`now()`, the transaction's start) or, in tests only,
 * the given time; the Pacific day it falls on; when that day ends, and how
 * many milliseconds that is from the clock; and whether that is less than the
 * cut-off.
 */
const pacificClock = (at: Date | undefined) => sql`clock as (select coalesce(${at?.toISOString() ?? null}::timestamptz, now()) as at),
  today as (select (clock.at at time zone 'America/Los_Angeles')::date as day, clock.at from clock),
  ends as (select today.day, today.at, (today.day + 1)::timestamp at time zone 'America/Los_Angeles' as resets_at from today),
  span as (select ends.day, ends.resets_at, (extract(epoch from ends.resets_at - ends.at) * 1000)::float8 as ms_left,
    ends.resets_at - ends.at < make_interval(secs => ${youtubeCutoffSeconds}) as closing from ends)`

/**
 * YouTube's daily read share of one provider app, counted in the database
 * (`youtube_app_quota_days`, one row per app and Pacific day) so that a
 * restart cannot refill it and one app cannot use up another's. `app` is null
 * for requests without a provider app, which share one count. Every request
 * to Google reserves its units first (src/platforms/youtube/google.ts) and is
 * sent only once the reservation has committed (the upload-status probe, which
 * takes none, makes no reservation). A reservation is given back
 * only when no request was made (refused before the send); once it is made,
 * every failure keeps it, a read's too, since Google may have counted it: a
 * replay can hide a sent request.
 */
export class YoutubeReadShare {
  constructor(private readonly db: Database, readonly share = youtubeDailyReadUnits, readonly app: string | null = null) {}

  /** The same share for another provider app. */
  forApp(app: string | null) {
    return app === this.app ? this : new YoutubeReadShare(this.db, this.share, app)
  }

  /**
   * Adds `units` to today's count when they fit in the share, in one
   * conditional UPDATE; a request that would go past it is refused whole.
   * In the last `youtubeCutoffSeconds` of the Pacific day every request that
   * takes units is refused until midnight, whatever is left. The day's row
   * is inserted first if this is its first reservation. Both statements run
   * in one transaction, so they read the same `now()`, and the day and the
   * cut-off are the database's, never this process's clock. `at` stands in
   * for the database's clock in tests only.
   */
  async reserve(units: number, at?: Date): Promise<Reservation> {
    wholeUnits(units)
    const row = await this.db.transaction(async transaction => {
      await transaction.execute(sql`with ${pacificClock(at)} insert into youtube_app_quota_days (provider_app_id, day) select ${this.app}::text, day from today on conflict (provider_app_id, day) do nothing`)
      // A request that takes no unit is never refused by the share or the cut-off, only by a failed statement.
      const result = await transaction.execute<ReservationRow>(sql`with ${pacificClock(at)},
        reserved as (update youtube_app_quota_days as counted set units = counted.units + ${units} from span
          where counted.day = span.day and counted.provider_app_id is not distinct from ${this.app}::text
            and (${units}::integer = 0 or (not span.closing and counted.units + ${units}::integer <= ${this.share}::integer))
          returning counted.day)
        select exists (select from reserved) as reserved, span.day::text as day, span.resets_at, span.ms_left from span`)
      return result.rows[0]
    })
    return reservation(row, () => this.refunder(row!.day, units))
  }

  /**
   * Gives `units` back to `day`, once: the first call takes them off the
   * day's count, later ones do nothing. The update only applies while the
   * day still counts at least `units`, so the count never goes below zero.
   * Returns whether it gave them back.
   */
  private refunder(day: string, units: number) {
    let used = false
    return async () => {
      if (used || units === 0) return false
      used = true
      const result = await this.db.execute(sql`update youtube_app_quota_days set units = units - ${units}::integer
        where day = ${day}::date and provider_app_id is not distinct from ${this.app}::text and units >= ${units}::integer`)
      return result.rowCount === 1
    }
  }

  /** Whether `reserve(units)` would commit now, without spending anything. */
  async check(units: number, at?: Date): Promise<Reservation> {
    wholeUnits(units)
    const result = await this.db.execute<ReservationRow>(sql`with ${pacificClock(at)}
      select (${units}::integer = 0 or (not span.closing and coalesce((select units from youtube_app_quota_days where day = span.day and provider_app_id is not distinct from ${this.app}::text), 0) + ${units}::integer <= ${this.share}::integer)) as reserved,
        span.day::text as day, span.resets_at, span.ms_left from span`)
    // Nothing was spent, so there is nothing to give back.
    return reservation(result.rows[0], () => async () => false)
  }

  /** The share as the adapter takes it: `reserve`, or `check` when asked. */
  reserver(): ReserveUnits {
    return (units, options) => {
      const share = this.forApp(options?.app ?? null)
      return options?.check ? share.check(units) : share.reserve(units)
    }
  }

  /**
   * Whether a one-unit read of `app` still fits now (not past the cut-off
   * either), with `spare` units left over for others. Readers use it to leave the app's channels out once its share is
   * used up; only `reserve` lets a request go. Unknown (the statement failed)
   * counts as no.
   */
  async hasUnitLeft(app = this.app, at?: Date, spare = 0): Promise<boolean> {
    try {
      return (await this.forApp(app).check(1 + spare, at)).reserved
    } catch (error) {
      log('warn', 'youtube read share could not be read; youtube reads wait', errorFields(error))
      return false
    }
  }

  /**
   * The provider apps whose share has no unit left today, for a pass to leave
   * out; `all` past the cut-off, and when the statement failed. The count of
   * requests without an app is not an app's, so it is not listed.
   */
  async usedUp(at?: Date): Promise<string[] | 'all'> {
    try {
      const result = await this.db.execute<{ closing: boolean, app: string | null }>(sql`with ${pacificClock(at)}
        select span.closing, counted.provider_app_id as app from span
        left join youtube_app_quota_days counted on counted.day = span.day and counted.units >= ${this.share}::integer`)
      if (!result.rows.length || result.rows.some(row => row.closing)) return 'all'
      return result.rows.flatMap(row => row.app === null ? [] : [row.app])
    } catch (error) {
      log('warn', 'youtube read share could not be read; youtube reads wait', errorFields(error))
      return 'all'
    }
  }
}

function wholeUnits(units: number) {
  if (!Number.isInteger(units) || units < 0) throw new Error('YouTube units must be a whole number, 0 or more')
}

function reservation(row: ReservationRow | undefined, refund: () => () => Promise<boolean>): Reservation {
  if (!row) throw new Error('The YouTube reservation returned no row')
  const resetsAt = new Date(row.resets_at)
  const dayEndsInMs = Number(row.ms_left)
  return row.reserved ? { reserved: true, resetsAt, dayEndsInMs, refund: refund() } : { reserved: false, resetsAt, dayEndsInMs }
}

/** How long after a held-back try the share is asked again when the database says it has already started over, and the least a held-back try waits. */
export const shareRetryDelayMs = 60_000
/** The most times a post waits for the share (`shareRetryAt`); these waits are counted apart from its attempts (src/jobs/worker.ts). */
export const maxShareDeferrals = 10

/**
 * When a post this engine's own budget held back (`heldBack`: nothing was
 * sent) is tried again. The database's clock decides, never this process's
 * time of day: `resetsInMs` is how long the share had left until it starts
 * over by that clock when it refused. While that is ahead, the try waits that
 * long on this process's clock (at least `shareRetryDelayMs`), so the next
 * one reaches the database after its reset whatever the two clocks say. When
 * the database says the reset has passed and the share refused all the same,
 * or did not say (`undefined`), it comes `shareRetryDelayMs` later. Every
 * wait counts toward the post's `maxShareDeferrals`, so no refusal repeats
 * without end, one whose duration went stale across midnight included. A
 * reply does not wait: the refusal counts as one of its tries (src/replies.ts).
 */
export function shareRetryAt(resetsInMs: number | undefined, now: Date) {
  return new Date(now.getTime() + Math.max(resetsInMs ?? 0, shareRetryDelayMs))
}

/** A platform's daily share, counted per provider app, that a reader checks before it starts a read. */
export interface DailyShare {
  /** `spare`: units that must stay for other readers. */
  hasUnitLeft(app: string | null, at?: Date, spare?: number): Promise<boolean>
  /** The provider apps with no unit left today; `all` when no app may read now. */
  usedUp(): Promise<string[] | 'all'>
}

/** The channel a read is for, as far as the budget needs it. */
export interface BudgetChannel {
  platform: string
  providerAppId: string | null
}

/**
 * A token bucket for platform reads made by the collectors, for each
 * provider app: about `perMinute` calls a minute, with a short burst, so one
 * busy app does not use up another's reads. Channels without an app (browser
 * accounts, linked WhatsApp numbers) share one. In memory, one set per worker
 * process. Platforms with a daily share (YouTube's, kept in the database)
 * are also checked against it before a read starts.
 */
export class CallBudget {
  private readonly buckets = new Map<string | null, { tokens: number, last: number }>()

  constructor(private readonly perMinute = 60, private readonly burst = 10, private readonly now: () => number = Date.now,
    private readonly dailyShares: Readonly<Record<string, DailyShare>> = {}) {}

  /** False once the daily share of the channel's app has no unit left (or, for work that can wait, none beyond `spare`): skip its channels until it resets. */
  async allows(channel: BudgetChannel, spare = 0) {
    const share = this.dailyShares[channel.platform]
    return !share || share.hasUnitLeft(channel.providerAppId, undefined, spare)
  }

  /**
   * The provider apps that cannot start a read now (`null`: the channels
   * without one), out of calls this minute or of their platform's daily
   * share, and the platforms none of whose apps can.
   */
  async leftOut() {
    const apps = new Set<string | null>()
    const platforms: string[] = []
    for (const app of this.buckets.keys()) if (this.bucket(app).tokens < 1) apps.add(app)
    for (const [platform, share] of Object.entries(this.dailyShares)) {
      const usedUp = await share.usedUp()
      if (usedUp === 'all') platforms.push(platform)
      else for (const app of usedUp) apps.add(app)
    }
    return { apps: [...apps], platforms }
  }

  /** Spends one call of the channel's app if one is left in its minute bucket. */
  take(channel: Pick<BudgetChannel, 'providerAppId'>) {
    const bucket = this.bucket(channel.providerAppId)
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  /**
   * Spends one call for a request that is made anyway: a metrics read that
   * needs several requests finishes once started. The bucket may go into
   * debt, so the next `take` waits.
   */
  spend(channel: Pick<BudgetChannel, 'providerAppId'>) {
    this.bucket(channel.providerAppId).tokens -= 1
  }

  /** The app's bucket, filled up to now; a new app starts with a full burst. */
  private bucket(app: string | null) {
    const now = this.now()
    let bucket = this.buckets.get(app)
    if (!bucket) this.buckets.set(app, bucket = { tokens: this.burst, last: now })
    bucket.tokens = Math.min(this.burst, bucket.tokens + (now - bucket.last) * this.perMinute / 60_000)
    bucket.last = now
    return bucket
  }
}

/**
 * The channels a pass may read now, for its query: those of an app that is
 * out of calls or of its daily share are left out, so that its due work does
 * not fill the batch and hold up the others'. Undefined when none is.
 */
export async function withinBudget(budget: CallBudget | undefined): Promise<SQL | undefined> {
  if (!budget) return undefined
  const { apps, platforms } = await budget.leftOut()
  const named = apps.filter(app => app !== null)
  return and(
    platforms.length ? notInArray(channels.platform, platforms as Platform[]) : undefined,
    named.length ? or(isNull(channels.providerAppId), notInArray(channels.providerAppId, named)) : undefined,
    apps.includes(null) ? isNotNull(channels.providerAppId) : undefined)
}
