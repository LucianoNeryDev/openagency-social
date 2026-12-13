import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { toNodeListener } from 'h3'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CallBudget, YoutubeReadShare, youtubeDailyReadUnits, type ReserveUnits } from '../src/budget.js'
import { importChannel, startConnect } from '../src/channels.js'
import { resolveProviderApp, type EngineContext } from '../src/context.js'
import { channelAccessToken, readCredential } from '../src/credentials.js'
import * as schema from '../src/db/schema.js'
import { channels, providerApps } from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { RateLimited } from '../src/platforms/types.js'
import { nextPacificMidnight, YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { GoogleError, type Stopwatch } from '../src/platforms/youtube/google.js'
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

  /**
   * A YouTube adapter on the given reservation whose fetch records every
   * request it is asked to send, then answers it, or throws what `fail` gives.
   */
  function adapterOn(reserve: ReserveUnits, options: { stopwatch?: Stopwatch, fail?: () => unknown } = {}) {
    const sent: string[] = []
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      const failure = options.fail?.()
      if (failure) throw failure
      const url = new URL(String(input))
      if (url.pathname.startsWith('/upload/')) return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x' } })
      return new Response(JSON.stringify({ items: [{ id: 'vid00000001', statistics: { viewCount: '1' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    return { sent, adapter: new YoutubeAdapter({ fetch: fetcher, reserve, ...(options.stopwatch ? { stopwatch: options.stopwatch } : {}) }) }
  }
  const metricsRead = (adapter: YoutubeAdapter) => adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
  /** What undici throws when the request fails with `code` (its cause). */
  const fetchFailed = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })

  it('reserves up to the share exactly, refuses the next unit, and never sends part of a request', async () => {
    const share = new YoutubeReadShare(fixture.db)
    expect(share.share).toBe(2_500)
    // Noon: twelve hours of the day left by the database's clock, which the request checks again as it starts.
    expect(await share.reserve(youtubeDailyReadUnits - 2, noon)).toMatchObject({ reserved: true, resetsAt: midnight, dayEndsInMs: 12 * 3_600_000 })
    // Three units would go past the share: refused whole, nothing added.
    expect(await share.reserve(3, noon)).toEqual({ reserved: false, resetsAt: midnight })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_498 }])
    expect(await share.reserve(1, noon)).toMatchObject({ reserved: true })
    expect(await share.reserve(1, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }])
    expect(await share.reserve(1, noon)).toEqual({ reserved: false, resetsAt: midnight })
    // A request that takes no unit (an upload, the token endpoint) still goes.
    expect(await share.reserve(0, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }])
    await expect(share.reserve(-1, noon)).rejects.toThrow('whole number')
    await expect(share.reserve(0.5, noon)).rejects.toThrow('whole number')
  })

  it('keeps the count across a restart: a new process on the same database still refuses', async () => {
    const before = new YoutubeReadShare(fixture.db)
    expect(await before.reserve(youtubeDailyReadUnits)).toMatchObject({ reserved: true })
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
    expect(await share.reserve(youtubeDailyReadUnits, noon)).toMatchObject({ reserved: true })
    // One millisecond before midnight in Los Angeles: still the full day (and past its cut-off).
    expect(await share.reserve(1, new Date('2026-12-14T07:59:59.999Z'))).toEqual({ reserved: false, resetsAt: midnight })
    expect(await share.reserve(1, midnight)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }, { day: '2026-12-14', units: 1 }])
    // Daylight saving time: midnight PDT is 07:00 UTC.
    expect(await share.reserve(1, new Date('2026-07-01T06:57:59Z'))).toMatchObject({ reserved: true })
    expect(await share.reserve(1, new Date('2026-07-01T07:00:00Z'))).toMatchObject({ reserved: true })
    expect((await days()).slice(0, 2)).toEqual([{ day: '2026-06-30', units: 1 }, { day: '2026-07-01', units: 1 }])
    const summer = new YoutubeReadShare(fixture.db, 1)
    expect(await summer.reserve(1, new Date('2026-07-01T12:00:00Z'))).toEqual({ reserved: false, resetsAt: new Date('2026-07-02T07:00:00Z') })
  })

  it('refuses every reservation that takes units in the last two minutes of the Pacific day, until midnight', async () => {
    const share = new YoutubeReadShare(fixture.db)
    // 23:50:00 and 23:58:30 in Los Angeles on 13 December 2026 (PST, UTC-8).
    const tenToMidnight = new Date('2026-12-14T07:50:00Z')
    const ninetySecondsToMidnight = new Date('2026-12-14T07:58:30Z')
    expect(await share.reserve(1, tenToMidnight)).toMatchObject({ reserved: true })
    expect(await share.reserve(1, ninetySecondsToMidnight)).toEqual({ reserved: false, resetsAt: midnight })
    // The share has 2,499 units left; only the hour refuses them. A reply's 50 neither.
    expect(await share.reserve(50, ninetySecondsToMidnight)).toEqual({ reserved: false, resetsAt: midnight })
    // The cut-off starts at 23:58:00 exactly.
    expect(await share.reserve(1, new Date('2026-12-14T07:58:00Z'))).toMatchObject({ reserved: true })
    expect(await share.reserve(1, new Date('2026-12-14T07:58:00.001Z'))).toEqual({ reserved: false, resetsAt: midnight })
    // Readers leave YouTube out meanwhile, and a check says the same.
    expect(await share.check(1, ninetySecondsToMidnight)).toEqual({ reserved: false, resetsAt: midnight })
    expect(await share.hasUnitLeft(ninetySecondsToMidnight)).toBe(false)
    expect(await share.hasUnitLeft(tenToMidnight)).toBe(true)
    // A request that takes no unit (the token endpoint, an upload's chunks) adds nothing to either day, so it still goes.
    expect(await share.reserve(0, ninetySecondsToMidnight)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2 }])
    // Midnight opens the next day.
    expect(await share.reserve(1, midnight)).toMatchObject({ reserved: true })
    // Summer time (PDT): the cut-off is at 06:58 UTC, and the refusal lasts until 07:00.
    expect(await share.reserve(1, new Date('2026-07-01T06:58:30Z'))).toEqual({ reserved: false, resetsAt: new Date('2026-07-01T07:00:00Z') })
  })

  it('checks without spending', async () => {
    const share = new YoutubeReadShare(fixture.db, 60)
    expect(await share.check(50, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([])
    expect(await share.reserve(20, noon)).toMatchObject({ reserved: true })
    expect(await share.check(50, noon)).toEqual({ reserved: false, resetsAt: midnight })
    expect(await share.check(40, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 20 }])
    // The adapter's form of the share: a check never spends.
    const reserve = share.reserver()
    expect(await reserve(40, { check: true })).toMatchObject({ reserved: true })
    expect((await days())[0]!.units).toBe(20)
  })

  it('renews two grants at once on a pool of two connections, one token request per grant', async () => {
    // Before, each renewal held a connection (and the credential row) across its token request, whose reservation then waited for a third.
    const pool = new pg.Pool({ connectionString: fixture.runtimeUrl, max: 2, connectionTimeoutMillis: 3_000 })
    try {
      const db = drizzle(pool, { schema })
      const tokenRequests: string[] = []
      const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
        const url = new URL(String(input))
        if (url.hostname !== 'oauth2.googleapis.com') throw new Error(`Unexpected request ${url.href}`)
        const refreshToken = new URLSearchParams(String(init?.body)).get('refresh_token')!
        tokenRequests.push(refreshToken)
        // Long enough for both renewals to be in flight together.
        await new Promise(resolve => setTimeout(resolve, 300))
        return new Response(JSON.stringify({ access_token: `ya29.new-${refreshToken}`, expires_in: 3599, scope: 'https://www.googleapis.com/auth/youtube.readonly' }),
          { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch
      const context: EngineContext = { db, keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
        adapters: new Map([['youtube', new YoutubeAdapter({ fetch: fetcher, reserve: new YoutubeReadShare(db).reserver() })]]),
        providerSecrets: new Map([['google-pool', 'google-secret']]) }
      await fixture.db.insert(providerApps).values({ id: 'google-pool', platform: 'youtube', externalAppId: '123-pool.apps.googleusercontent.com', ownerKind: 'agency',
        secretRef: 'google-pool' }).onConflictDoNothing()
      const organizationId = `org-${randomUUID()}`
      const ids: Record<string, string> = {}
      for (const name of ['a', 'b']) {
        ids[name] = (await importChannel(context, { organizationId, providerAppId: 'google-pool', kind: 'youtube_channel', externalId: `UC${name}${randomUUID()}`.slice(0, 24),
          name, credential: { accessToken: `old-${name}`, refreshToken: `refresh-${name}`, expiresAt: new Date(Date.now() + 60_000) } })).channelId
      }
      const rows = new Map((await db.select().from(channels).where(inArray(channels.id, Object.values(ids)))).map(row => [row.name, row]))
      const app = await resolveProviderApp(context, db, 'google-pool')
      // Both grants at once, and the first one twice: its second caller waits for the same renewal.
      const tokens = await Promise.all([rows.get('a')!, rows.get('b')!, rows.get('a')!].map(row => channelAccessToken(context, row, app)))
      expect(tokens).toEqual(['ya29.new-refresh-a', 'ya29.new-refresh-b', 'ya29.new-refresh-a'])
      expect(tokenRequests.sort()).toEqual(['refresh-a', 'refresh-b'])
      expect(await readCredential(context, db, ids.a!)).toMatchObject({ accessToken: 'ya29.new-refresh-a', refreshToken: 'refresh-a' })
      expect(await readCredential(context, db, ids.b!)).toMatchObject({ accessToken: 'ya29.new-refresh-b', refreshToken: 'refresh-b' })
      // Renewed: a later call sends nothing.
      expect(await channelAccessToken(context, rows.get('b')!, app)).toBe('ya29.new-refresh-b')
      expect(tokenRequests).toHaveLength(2)
    } finally {
      await pool.end()
    }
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
      await fixture.migrator.query(`grant select, insert, update on youtube_quota_days to ${runtimeRole}`)
    }
  })

  it('sends a read only after its unit is in the database, and an upload even when the read share is used up', async () => {
    const share = new YoutubeReadShare(fixture.db)
    const { adapter, sent } = adapterOn(units => share.reserve(units))
    expect(await adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' })).toMatchObject({ values: { views: 1 } })
    expect(sent).toEqual(['GET /youtube/v3/videos'])
    expect((await days())[0]!.units).toBe(1)
    expect(await share.reserve(youtubeDailyReadUnits - 1)).toMatchObject({ reserved: true })
    await expect(adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' })).rejects.toBeInstanceOf(RateLimited)
    expect(sent).toEqual(['GET /youtube/v3/videos'])
    // Opening an upload session takes no read unit.
    const video = mediaFile('m1', 'ep19.mp4', 'video/mp4', Buffer.from('ftypisom-video-bytes'))
    await adapter.publish(null, { attemptId: 'a1', channel, token: 'ya29.access', content: 'desc', media: [video], settings: { title: 'Ep. 19' } })
    expect(sent[1]).toBe('POST /upload/youtube/v3/videos')
  })

  it('refuses to send a request reserved before the cut-off once the process resumes inside it or after midnight, and gives its unit back', async () => {
    const share = new YoutubeReadShare(fixture.db)
    // 23:57:59 in Los Angeles: 121 s left, one more than the cut-off, so the reservation commits.
    const reservedAt = new Date('2026-12-14T07:57:59Z')
    expect(await share.check(1, reservedAt)).toMatchObject({ reserved: true, dayEndsInMs: 121_000 })
    /** A read whose process stops for `pause` ms once its reservation has committed (a long GC pause, a frozen container), then goes on to send. */
    const pausedRead = async (pause: number) => {
      let elapsed = 0
      const stopwatch: Stopwatch = () => {
        const start = elapsed
        return () => elapsed - start
      }
      const { adapter, sent } = adapterOn(async units => {
        const reservation = await share.reserve(units, reservedAt)
        elapsed += pause
        return reservation
      }, { stopwatch })
      return { outcome: await metricsRead(adapter), sent }
    }
    // Resumed at 00:00:04, the next Pacific day: before, it was sent and Google counted it on the 14th while this count had it on the 13th.
    // Resumed at 23:58:01, 119 s before midnight, it could still be in flight at midnight. Both refused as a used-up share is, nothing sent.
    for (const pause of [125_000, 2_000]) {
      const late = await pausedRead(pause)
      expect(late.outcome, String(pause)).toBeInstanceOf(RateLimited)
      expect(late.outcome, String(pause)).toMatchObject({ scope: 'app', until: midnight })
      expect(late.sent, String(pause)).toEqual([])
      // The unit is back on the day it was counted on.
      expect(await days(), String(pause)).toEqual([{ day: '2026-12-13', units: 0 }])
    }
    // Sent at once, the same reservation goes: 121 s left as the request starts, which gives up 30 s later at most.
    const prompt = await pausedRead(0)
    expect(prompt.outcome).toMatchObject({ values: { views: 1 } })
    expect(prompt.sent).toEqual(['GET /youtube/v3/videos'])
    expect(await days()).toEqual([{ day: '2026-12-13', units: 1 }])
  })

  it('gives a unit back when its request never reached Google, and keeps it when the request may have', async () => {
    const share = new YoutubeReadShare(fixture.db)
    const reserve: ReserveUnits = units => share.reserve(units, noon)
    // The DNS lookup failed, or the connection was refused: not a byte of the request was written.
    for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
      const { adapter, sent } = adapterOn(reserve, { fail: () => fetchFailed(code) })
      expect(await metricsRead(adapter), code).toMatchObject({ failure: { kind: 'unreachable' } })
      expect(sent, code).toEqual(['GET /youtube/v3/videos'])
      expect(await days(), code).toEqual([{ day: '2026-12-13', units: 0 }])
    }
    // A timeout after the request was handed to the connection: Google may have counted it, so the unit stays spent.
    const timedOut = adapterOn(reserve, { fail: () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) })
    expect(await metricsRead(timedOut.adapter)).toMatchObject({ failure: { kind: 'lost' } })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 1 }])
    // So does a reset once the request was written.
    const reset = adapterOn(reserve, { fail: () => fetchFailed('ECONNRESET') })
    expect(await metricsRead(reset.adapter)).toMatchObject({ failure: { kind: 'lost' } })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2 }])
  })

  it('gives each reservation back once at most, and never takes a day below zero', async () => {
    const share = new YoutubeReadShare(fixture.db)
    const first = await share.reserve(5, noon)
    const second = await share.reserve(3, noon)
    if (!first.reserved || !second.reserved) throw new Error('Both reservations should commit')
    // The day still counts enough for a second refund of the same 3 units: only the reservation's own once stops it.
    expect(await second.refund()).toBe(true)
    expect(await second.refund()).toBe(false)
    expect(await days()).toEqual([{ day: '2026-12-13', units: 5 }])
    // A count lowered below the reservation's units (by hand) is left alone rather than taken below zero.
    await fixture.migrator.query('update youtube_quota_days set units = 2')
    expect(await first.refund()).toBe(false)
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2 }])
    // A check spent nothing, so it gives nothing back.
    const checked = await share.check(1, noon)
    expect(checked.reserved && await checked.refund()).toBe(false)
  })

  describe('connecting a channel', () => {
    const serviceToken = 'engine-token'
    const redirectUri = 'https://dash-api.example.com/api/social/connect/youtube/callback'
    const providerAppId = 'google-connect'
    const lookup = '/youtube/v3/channels'

    /**
     * An engine with the real share and a Google whose token endpoint grants
     * a token and whose channel lookup answers `lookupReply`; `onToken` runs
     * once the code exchange is in flight. Returns what was sent, and a
     * `finish` that goes through the HTTP route.
     */
    async function engine(options: { lookupReply?: () => Response, onToken?: () => Promise<void> } = {}) {
      const sent: string[] = []
      const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
        const url = new URL(String(input))
        sent.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        if (url.hostname === 'oauth2.googleapis.com') {
          await options.onToken?.()
          return Response.json({ access_token: 'ya29.connect', expires_in: 3599, refresh_token: '1//connect', scope: 'https://www.googleapis.com/auth/youtube.readonly' })
        }
        return options.lookupReply?.() ?? Response.json({ items: [{ id: `UC${randomUUID().replaceAll('-', '').slice(0, 22)}`, snippet: { title: 'Canale' } }] })
      }) as typeof fetch
      const context: EngineContext = { db: fixture.db, keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
        adapters: new Map([['youtube', new YoutubeAdapter({ redirectUri, fetch: fetcher, reserve: new YoutubeReadShare(fixture.db).reserver() })]]),
        providerSecrets: new Map([[providerAppId, 'google-secret']]) }
      await fixture.db.insert(providerApps).values({ id: providerAppId, platform: 'youtube', externalAppId: '123-connect.apps.googleusercontent.com', ownerKind: 'agency',
        secretRef: providerAppId }).onConflictDoNothing()
      const organizationId = `org-${randomUUID()}`
      const server = createServer(toNodeListener(createEngineApp(context, serviceToken)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const finish = async (state: string) => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/connect/finish`, { method: 'POST',
          headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ organizationId, state, code: '4/one-time-code' }) })
        return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() as Record<string, unknown> }
      }
      const start = async () => (await startConnect(context, organizationId, providerAppId)).state
      const stored = async () => fixture.db.select().from(channels).where(eq(channels.organizationId, organizationId))
      return { sent, finish, start, stored, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
    }

    it('asks for a new authorization, with Retry-After until the Pacific midnight, when the share refuses the channel lookup', async () => {
      // The day's share is used up by real reservations, in the database the engine reads.
      const share = new YoutubeReadShare(fixture.db)
      expect(await share.reserve(youtubeDailyReadUnits)).toMatchObject({ reserved: true })
      const { sent, finish, start, stored, close } = await engine()
      try {
        const state = await start()
        const refused = await finish(state)
        expect(refused).toMatchObject({ status: 429, body: { error: 'rate_limited', message: expect.stringContaining('nothing was saved. Start the connection again after'),
          detail: { restart: true, until: expect.any(String) } } })
        // The code was exchanged (the token endpoint takes no unit); the lookup that needed one was never sent.
        expect(sent).toEqual(['POST /token'])
        const until = Date.parse((refused.body.detail as { until: string }).until)
        expect(until).toBe(nextPacificMidnight(new Date()).getTime())
        expect(Math.abs(Number(refused.retryAfter) - (until - Date.now()) / 1000)).toBeLessThan(30)
        expect(await stored()).toEqual([])
        // The same callback cannot succeed again: its state is spent, as the answer says.
        expect(await finish(state)).toMatchObject({ status: 400, body: { error: 'invalid_state' } })
        expect(sent).toEqual(['POST /token'])
      } finally {
        await close()
      }
    })

    it('answers Google\'s own quota refusal of the lookup with the same restart', async () => {
      const { sent, finish, start, stored, close } = await engine({ lookupReply: () => Response.json({ error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.',
        errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 }) })
      try {
        const refused = await finish(await start())
        expect(refused).toMatchObject({ status: 429, body: { error: 'rate_limited', detail: { restart: true } } })
        expect(Number(refused.retryAfter)).toBeGreaterThan(0)
        expect(Date.parse((refused.body.detail as { until: string }).until)).toBe(nextPacificMidnight(new Date()).getTime())
        expect(sent).toEqual(['POST /token', `GET ${lookup}`])
        expect(await stored()).toEqual([])
      } finally {
        await close()
      }
    })

    it('says to start again, and that nothing was saved, when the lookup\'s reservation fails after the code was spent', async () => {
      // The database refuses the reservation of the lookup, once the code exchange is in flight.
      const { sent, finish, start, stored, close } = await engine({ onToken: async () => {
        await fixture.migrator.query(`revoke update on youtube_quota_days from ${runtimeRole}`)
      } })
      try {
        const state = await start()
        const failed = await finish(state)
        expect(failed).toMatchObject({ status: 409, retryAfter: null, body: { error: 'connect_not_saved', message: expect.stringContaining('nothing was saved; start the connection again'),
          detail: { restart: true } } })
        expect(sent).toEqual(['POST /token'])
        expect(await stored()).toEqual([])
      } finally {
        await fixture.migrator.query(`grant update on youtube_quota_days to ${runtimeRole}`)
        await close()
      }
      // A new authorization connects.
      const again = await engine()
      try {
        expect(await again.finish(await again.start())).toMatchObject({ status: 200, body: { channels: [{ platform: 'youtube', status: 'active' }] } })
      } finally {
        await again.close()
      }
    })
  })
})
