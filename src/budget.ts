import { sql } from 'drizzle-orm'
import type { Database } from './db/client.js'
import { errorFields, log } from './log.js'

/**
 * YouTube's 10,000 daily units belong to the Google project and are shared
 * with uploads (1,600 units each), so the engine's reads keep to this share.
 */
export const youtubeDailyReadUnits = 2_500

/**
 * Units a request to Google takes from the read share: 1 for each Data API
 * read (a GET under `/youtube/v3/`), as the collectors have always counted
 * it; 0 for the rest. Uploads, thumbnails and comment inserts draw on the
 * remainder of the project's quota, and the OAuth token endpoint has none.
 * They still pass through the reservation, so a reservation that fails
 * stops them too.
 */
export function youtubeReadUnits(method: string, url: URL) {
  return method === 'GET' && url.pathname.startsWith('/youtube/v3/') ? 1 : 0
}

/** `resetsAt`: the next Pacific midnight by the database's clock, when the share starts over. */
export type Reservation = { reserved: true } | { reserved: false, resetsAt: Date }
/** Reserves units before a request; the request is sent only on `reserved: true`, and not at all when this throws. */
export type ReserveUnits = (units: number) => Promise<Reservation>

/** The Pacific day (when Google resets the quota) of `at`, by default the database's own `now()`. */
const pacificDay = (at: Date | undefined) => sql`(coalesce(${at?.toISOString() ?? null}::timestamptz, now()) at time zone 'America/Los_Angeles')::date`

/**
 * YouTube's daily read share, counted in the database (`youtube_quota_days`,
 * one row per Pacific day) so that a restart cannot refill it. Every request
 * to Google reserves its units first (src/platforms/youtube/google.ts) and is
 * sent only once the reservation has committed. A reservation is not given
 * back when the request then fails: Google may have counted it.
 */
export class YoutubeReadShare {
  constructor(private readonly db: Database, readonly share = youtubeDailyReadUnits) {}

  /**
   * Adds `units` to today's count when they fit in the share, in one
   * conditional UPDATE; a request that would go past it is refused whole.
   * The day's row is inserted first if this is its first reservation. Both
   * statements run in one transaction, so they read the same `now()`, and
   * the day is the database's, never this process's clock. `at` stands in
   * for the database's clock in tests only.
   */
  async reserve(units: number, at?: Date): Promise<Reservation> {
    if (!Number.isInteger(units) || units < 0) throw new Error('YouTube units must be a whole number, 0 or more')
    const day = pacificDay(at)
    return this.db.transaction(async transaction => {
      await transaction.execute(sql`insert into youtube_quota_days (day) values (${day}) on conflict (day) do nothing`)
      // A request that takes no unit is never refused by the share, only by a failed statement.
      const result = await transaction.execute<{ reserved: boolean, resets_at: Date | string }>(sql`with today as (select ${day} as day),
        reserved as (update youtube_quota_days set units = youtube_quota_days.units + ${units} from today
          where youtube_quota_days.day = today.day and (${units}::integer = 0 or youtube_quota_days.units + ${units}::integer <= ${this.share}::integer)
          returning youtube_quota_days.day)
        select exists (select from reserved) as reserved, (today.day + 1)::timestamp at time zone 'America/Los_Angeles' as resets_at from today`)
      const row = result.rows[0]
      if (!row) throw new Error('The YouTube reservation returned no row')
      return row.reserved ? { reserved: true } : { reserved: false, resetsAt: new Date(row.resets_at) }
    })
  }

  /**
   * Whether a one-unit read still fits today. Readers use it to leave
   * YouTube out of a pass once the share is used up; only `reserve` lets a
   * request go. Unknown (the statement failed) counts as no.
   */
  async hasUnitLeft(): Promise<boolean> {
    try {
      const result = await this.db.execute<{ units: number }>(sql`select units from youtube_quota_days where day = ${pacificDay(undefined)}`)
      return (result.rows[0]?.units ?? 0) + 1 <= this.share
    } catch (error) {
      log('warn', 'youtube read share could not be read; youtube reads wait', errorFields(error))
      return false
    }
  }
}

/** A daily share a reader checks before it starts a read. */
export interface DailyShare {
  hasUnitLeft(): Promise<boolean>
}

/**
 * A token bucket for platform reads made by the collectors: about
 * `perMinute` calls a minute, with a short burst. One per worker process, in
 * memory. Platforms with a daily share (YouTube's, kept in the database)
 * are also checked against it before a read starts.
 */
export class CallBudget {
  private tokens: number
  private last: number

  constructor(private readonly perMinute = 60, private readonly burst = 10, private readonly now: () => number = Date.now,
    private readonly dailyShares: Readonly<Record<string, DailyShare>> = {}) {
    this.tokens = burst
    this.last = now()
  }

  /** False once the platform's daily share has no unit left: skip its channels until it resets. */
  async allows(platform: string) {
    const share = this.dailyShares[platform]
    return !share || share.hasUnitLeft()
  }

  /** The given platforms whose daily share has no unit left. */
  async usedUp<P extends string>(platforms: Iterable<P>) {
    const checked = await Promise.all([...platforms].map(async platform => ({ platform, allowed: await this.allows(platform) })))
    return checked.filter(entry => !entry.allowed).map(entry => entry.platform)
  }

  /** Spends one call if one is left in the minute bucket. */
  take() {
    this.refill()
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }

  /**
   * Spends one call for a request that is made anyway: a metrics read that
   * needs several requests finishes once started. The bucket may go into
   * debt, so the next `take` waits.
   */
  spend() {
    this.refill()
    this.tokens -= 1
  }

  private refill() {
    const now = this.now()
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) * this.perMinute / 60_000)
    this.last = now
  }
}
