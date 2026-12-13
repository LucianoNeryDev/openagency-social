import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CallBudget, YoutubeReadShare, youtubeDailyReadUnits, type ReserveUnits } from '../src/budget.js'
import * as schema from '../src/db/schema.js'
import { RateLimited } from '../src/platforms/types.js'
import { YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { GoogleError } from '../src/platforms/youtube/google.js'
import { mediaFile } from './fixtures/media.js'
import { postgresFixture, runtimeRole } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

// Noon on 13 December 2026 in Los Angeles (PST, UTC-8): its Pacific day ends at 08:00 UTC on the 14th.
const noon = new Date('2026-12-13T20:00:00Z')
const midnight = new Date('2026-12-14T08:00:00Z')
const channel = { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }

describe.skipIf(!required)('YouTube daily read share on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>

  beforeAll(async () => {
    fixture = await postgresFixture()
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)
  beforeEach(async () => {
    await fixture.migrator.query('truncate youtube_quota_days')
  })

  const days = async () => (await fixture.migrator.query<{ day: string, units: number }>(`select to_char(day, 'YYYY-MM-DD') as day, units from youtube_quota_days order by day`)).rows

  /** A YouTube adapter on the given reservation whose fetch records every request it is asked to send. */
  function adapterOn(reserve: ReserveUnits) {
    const sent: string[] = []
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      const url = new URL(String(input))
      if (url.pathname.startsWith('/upload/')) return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x' } })
      return new Response(JSON.stringify({ items: [{ id: 'vid00000001', statistics: { viewCount: '1' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    return { sent, adapter: new YoutubeAdapter({ fetch: fetcher, reserve }) }
  }

  it('reserves up to the share exactly, refuses the next unit, and never sends part of a request', async () => {
    const share = new YoutubeReadShare(fixture.db)
    expect(share.share).toBe(2_500)
    expect(await share.reserve(youtubeDailyReadUnits - 2, noon)).toEqual({ reserved: true })
    // Three units would go past the share: refused whole, nothing added.
    expect(await share.reserve(3, noon)).toEqual({ reserved: false, resetsAt: midnight })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_498 }])
    expect(await share.reserve(1, noon)).toEqual({ reserved: true })
    expect(await share.reserve(1, noon)).toEqual({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }])
    expect(await share.reserve(1, noon)).toEqual({ reserved: false, resetsAt: midnight })
    // A request that takes no unit (an upload, the token endpoint) still goes.
    expect(await share.reserve(0, noon)).toEqual({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }])
    await expect(share.reserve(-1, noon)).rejects.toThrow('whole number')
    await expect(share.reserve(0.5, noon)).rejects.toThrow('whole number')
  })

  it('keeps the count across a restart: a new process on the same database still refuses', async () => {
    const before = new YoutubeReadShare(fixture.db)
    expect(await before.reserve(youtubeDailyReadUnits)).toEqual({ reserved: true })
    expect(await before.hasUnitLeft()).toBe(false)
    // New process state: a pool, a drizzle instance and budget objects of its own.
    const pool = new pg.Pool({ connectionString: fixture.runtimeUrl, max: 2 })
    try {
      const after = new YoutubeReadShare(drizzle(pool, { schema }))
      expect(await after.reserve(1)).toMatchObject({ reserved: false })
      expect(await after.hasUnitLeft()).toBe(false)
      expect(await new CallBudget(60, 10, Date.now, { youtube: after }).allows('youtube')).toBe(false)
      // And nothing is sent: a read through a new adapter is refused before its request.
      const { adapter, sent } = adapterOn(units => after.reserve(units))
      const refused = await adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(RateLimited)
      expect(refused).toMatchObject({ scope: 'app' })
      expect((refused as RateLimited).until!.getTime()).toBeGreaterThan(Date.now())
      expect(sent).toEqual([])
    } finally {
      await pool.end()
    }
  })

  it('starts a new day at midnight Pacific time, by the timestamp the database is given', async () => {
    const share = new YoutubeReadShare(fixture.db)
    expect(await share.reserve(youtubeDailyReadUnits, noon)).toEqual({ reserved: true })
    // One millisecond before midnight in Los Angeles: still the full day.
    expect(await share.reserve(1, new Date('2026-12-14T07:59:59.999Z'))).toEqual({ reserved: false, resetsAt: midnight })
    expect(await share.reserve(1, midnight)).toEqual({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }, { day: '2026-12-14', units: 1 }])
    // Daylight saving time: midnight PDT is 07:00 UTC.
    expect(await share.reserve(1, new Date('2026-07-01T06:59:59Z'))).toEqual({ reserved: true })
    expect(await share.reserve(1, new Date('2026-07-01T07:00:00Z'))).toEqual({ reserved: true })
    expect((await days()).slice(0, 2)).toEqual([{ day: '2026-06-30', units: 1 }, { day: '2026-07-01', units: 1 }])
    const summer = new YoutubeReadShare(fixture.db, 1)
    expect(await summer.reserve(1, new Date('2026-07-01T12:00:00Z'))).toEqual({ reserved: false, resetsAt: new Date('2026-07-02T07:00:00Z') })
  })

  it('never lets concurrent reservations pass the share', async () => {
    const share = new YoutubeReadShare(fixture.db, 10)
    const results = await Promise.all(Array.from({ length: 25 }, () => share.reserve(1, noon)))
    expect(results.filter(result => result.reserved)).toHaveLength(10)
    expect(await days()).toEqual([{ day: '2026-12-13', units: 10 }])
  })

  it('refuses every request when the reservation statement fails, and sends nothing', async () => {
    const share = new YoutubeReadShare(fixture.db)
    await fixture.migrator.query(`revoke all on youtube_quota_days from ${runtimeRole}`)
    try {
      await expect(share.reserve(1)).rejects.toThrow()
      await expect(share.reserve(0)).rejects.toThrow()
      // The count is unknown: readers leave YouTube out.
      expect(await share.hasUnitLeft()).toBe(false)
      const { adapter, sent } = adapterOn(units => share.reserve(units))
      const read = await adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
      expect(read).toBeInstanceOf(GoogleError)
      expect(read).toMatchObject({ failure: { kind: 'unreachable' } })
      const video = mediaFile('m1', 'ep19.mp4', 'video/mp4', Buffer.from('ftypisom-video-bytes'))
      expect(await adapter.publish(null, { attemptId: 'a1', channel, token: 'ya29.access', content: 'desc', media: [video], settings: { title: 'Ep. 19' } }))
        .toMatchObject({ kind: 'failed', retryable: true, code: 'unreachable' })
      expect(sent).toEqual([])
    } finally {
      await fixture.migrator.query(`grant select, insert, update, delete on youtube_quota_days to ${runtimeRole}`)
    }
  })

  it('sends a read only after its unit is in the database, and an upload even when the read share is used up', async () => {
    const share = new YoutubeReadShare(fixture.db)
    const { adapter, sent } = adapterOn(units => share.reserve(units))
    expect(await adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' })).toMatchObject({ values: { views: 1 } })
    expect(sent).toEqual(['GET /youtube/v3/videos'])
    expect((await days())[0]!.units).toBe(1)
    expect(await share.reserve(youtubeDailyReadUnits - 1)).toEqual({ reserved: true })
    await expect(adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' })).rejects.toBeInstanceOf(RateLimited)
    expect(sent).toEqual(['GET /youtube/v3/videos'])
    // Opening an upload session takes no read unit.
    const video = mediaFile('m1', 'ep19.mp4', 'video/mp4', Buffer.from('ftypisom-video-bytes'))
    await adapter.publish(null, { attemptId: 'a1', channel, token: 'ya29.access', content: 'desc', media: [video], settings: { title: 'Ep. 19' } })
    expect(sent[1]).toBe('POST /upload/youtube/v3/videos')
  })
})
