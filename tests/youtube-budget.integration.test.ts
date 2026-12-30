import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { toNodeHandler } from 'h3/node'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CallBudget, YoutubeReadShare, youtubeDailyReadUnits, type ReserveUnits } from '../src/budget.js'
import { importChannel, startConnect, storeConnectedAccount } from '../src/channels.js'
import { resolveProviderApp, type EngineContext } from '../src/context.js'
import { channelAccessToken, readCredential } from '../src/credentials.js'
import * as schema from '../src/db/schema.js'
import { channels, jobs, providerApps } from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { submitJobs } from '../src/jobs/service.js'
import { claimNext, executeClaimed, lastStartMs } from '../src/jobs/worker.js'
import { storeMedia } from '../src/media.js'
import { RateLimited } from '../src/platforms/types.js'
import { defaultYoutubeScopes, YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { GoogleError, type Stopwatch } from '../src/platforms/youtube/google.js'
import { mediaFile } from './fixtures/media.js'
import { mp4 } from './fixtures/mp4.js'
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
    await fixture.migrator.query('truncate youtube_app_quota_days')
  })

  const days = async () => (await fixture.migrator.query<{ day: string, units: number }>(`select to_char(day, 'YYYY-MM-DD') as day, units from youtube_app_quota_days order by day`)).rows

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
    // A refusal says how long the day has left by the database's clock too: a held-back post waits by it (src/budget.ts `shareRetryAt`).
    expect(await share.reserve(3, noon)).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 12 * 3_600_000 })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_498 }])
    expect(await share.reserve(1, noon)).toMatchObject({ reserved: true })
    expect(await share.reserve(1, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }])
    expect(await share.reserve(1, noon)).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 12 * 3_600_000 })
    // A request that takes no unit (an upload, the token endpoint) still goes.
    expect(await share.reserve(0, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }])
    await expect(share.reserve(-1, noon)).rejects.toThrow('whole number')
    await expect(share.reserve(0.5, noon)).rejects.toThrow('whole number')
  })

  it('counts each provider app on its own: one used up refuses only its own requests, and its rows go with it', async () => {
    await fixture.db.insert(providerApps).values([
      { id: 'google-one', platform: 'youtube', externalAppId: 'share-one', ownerKind: 'agency', secretRef: 'google-one' },
      { id: 'google-two', platform: 'youtube', externalAppId: 'share-two', ownerKind: 'agency', secretRef: 'google-two' },
    ])
    try {
      const share = new YoutubeReadShare(fixture.db)
      expect(await share.usedUp()).toEqual([])
      expect(await share.forApp('google-one').reserve(youtubeDailyReadUnits)).toMatchObject({ reserved: true })
      expect(await share.usedUp()).toEqual(['google-one'])
      expect([await share.hasUnitLeft('google-one'), await share.hasUnitLeft('google-two'), await share.hasUnitLeft(null)]).toEqual([false, true, true])
      // Through the adapter, as the engine sends: the app the request is made for decides.
      const { adapter, sent } = adapterOn(share.reserver())
      const read = (id: string) => adapter.metrics({ id, platform: 'youtube', externalAppId: id, secret: 'fictional', settings: {} },
        { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
      expect(await read('google-one')).toBeInstanceOf(RateLimited)
      expect(sent).toEqual([])
      expect(await read('google-two')).toMatchObject({ values: { views: 1 } })
      expect(sent).toEqual(['GET /youtube/v3/videos'])
      const counts = async () => (await fixture.migrator.query('select provider_app_id as app, units from youtube_app_quota_days order by 1')).rows
      expect(await counts()).toEqual([{ app: 'google-one', units: 2_500 }, { app: 'google-two', units: 1 }])
      // Its own count is given back, not another app's.
      const reserved = await share.forApp('google-two').reserve(5)
      expect(reserved.reserved && await reserved.refund()).toBe(true)
      expect(await counts()).toEqual([{ app: 'google-one', units: 2_500 }, { app: 'google-two', units: 1 }])
      // Requests without an app share one count, which is not an app's to leave out.
      expect(await share.reserve(youtubeDailyReadUnits)).toMatchObject({ reserved: true })
      expect(await share.reserve(1)).toMatchObject({ reserved: false })
      expect(await share.usedUp()).toEqual(['google-one'])
      // Past the cut-off no app reads.
      expect(await share.usedUp(new Date('2026-12-14T07:58:30Z'))).toBe('all')
      await fixture.db.delete(providerApps).where(eq(providerApps.id, 'google-one'))
      expect(await counts()).toEqual([{ app: 'google-two', units: 1 }, { app: null, units: 2_500 }])
    } finally {
      await fixture.migrator.query("delete from provider_apps where id in ('google-one', 'google-two')")
    }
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
      expect(await new CallBudget(60, 10, Date.now, { youtube: after }).allows({ platform: 'youtube', providerAppId: null })).toBe(false)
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
    expect(await share.reserve(1, new Date('2026-12-14T07:59:59.999Z'))).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 1 })
    expect(await share.reserve(1, midnight)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2_500 }, { day: '2026-12-14', units: 1 }])
    // Daylight saving time: midnight PDT is 07:00 UTC.
    expect(await share.reserve(1, new Date('2026-07-01T06:57:59Z'))).toMatchObject({ reserved: true })
    expect(await share.reserve(1, new Date('2026-07-01T07:00:00Z'))).toMatchObject({ reserved: true })
    expect((await days()).slice(0, 2)).toEqual([{ day: '2026-06-30', units: 1 }, { day: '2026-07-01', units: 1 }])
    const summer = new YoutubeReadShare(fixture.db, 1)
    expect(await summer.reserve(1, new Date('2026-07-01T12:00:00Z'))).toEqual({ reserved: false, resetsAt: new Date('2026-07-02T07:00:00Z'), dayEndsInMs: 19 * 3_600_000 })
  })

  it('refuses every reservation that takes units in the last two minutes of the Pacific day, until midnight', async () => {
    const share = new YoutubeReadShare(fixture.db)
    // 23:50:00 and 23:58:30 in Los Angeles on 13 December 2026 (PST, UTC-8).
    const tenToMidnight = new Date('2026-12-14T07:50:00Z')
    const ninetySecondsToMidnight = new Date('2026-12-14T07:58:30Z')
    expect(await share.reserve(1, tenToMidnight)).toMatchObject({ reserved: true })
    expect(await share.reserve(1, ninetySecondsToMidnight)).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 90_000 })
    // The share has 2,499 units left; only the hour refuses them. A reply's 50 neither.
    expect(await share.reserve(50, ninetySecondsToMidnight)).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 90_000 })
    // The cut-off starts at 23:58:00 exactly.
    expect(await share.reserve(1, new Date('2026-12-14T07:58:00Z'))).toMatchObject({ reserved: true })
    expect(await share.reserve(1, new Date('2026-12-14T07:58:00.001Z'))).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 119_999 })
    // Readers leave YouTube out meanwhile, and a check says the same.
    expect(await share.check(1, ninetySecondsToMidnight)).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 90_000 })
    expect(await share.hasUnitLeft(null, ninetySecondsToMidnight)).toBe(false)
    expect(await share.hasUnitLeft(null, tenToMidnight)).toBe(true)
    // A request that takes no unit (the token endpoint, an upload's chunks) adds nothing to either day, so it still goes.
    expect(await share.reserve(0, ninetySecondsToMidnight)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 2 }])
    // Midnight opens the next day.
    expect(await share.reserve(1, midnight)).toMatchObject({ reserved: true })
    // Summer time (PDT): the cut-off is at 06:58 UTC, and the refusal lasts until 07:00.
    expect(await share.reserve(1, new Date('2026-07-01T06:58:30Z'))).toEqual({ reserved: false, resetsAt: new Date('2026-07-01T07:00:00Z'), dayEndsInMs: 90_000 })
  })

  it('checks without spending', async () => {
    const share = new YoutubeReadShare(fixture.db, 60)
    expect(await share.check(50, noon)).toMatchObject({ reserved: true })
    expect(await days()).toEqual([])
    expect(await share.reserve(20, noon)).toMatchObject({ reserved: true })
    expect(await share.check(50, noon)).toEqual({ reserved: false, resetsAt: midnight, dayEndsInMs: 12 * 3_600_000 })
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

  it('runs a reconnect and a refused renewal of the same grant at once on a pool of two, in one lock order, and the reconnect stands', async () => {
    // Before, a refused renewal locked the credential row and then the channel's, a reconnect the channel's and then the credential: each could
    // hold the row the other waited for, and PostgreSQL aborted one of them. Both now take the channel row first (src/credentials.ts).
    const pool = new pg.Pool({ connectionString: fixture.runtimeUrl, max: 2, connectionTimeoutMillis: 3_000 })
    try {
      const db = drizzle(pool, { schema })
      let tokenAsked!: () => void
      const asked = new Promise<void>(resolve => { tokenAsked = resolve })
      let refuse!: () => void
      const refused = new Promise<void>(resolve => { refuse = resolve })
      const fetcher = (async (input: URL | string | Request) => {
        const url = new URL(String(input))
        if (url.hostname !== 'oauth2.googleapis.com') throw new Error(`Unexpected request ${url.href}`)
        tokenAsked()
        await refused
        // Google refuses the old refresh token, which would mark the channel for a new login.
        return Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 })
      }) as typeof fetch
      const context: EngineContext = { db, keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
        adapters: new Map([['youtube', new YoutubeAdapter({ fetch: fetcher, reserve: new YoutubeReadShare(db).reserver() })]]),
        providerSecrets: new Map([['google-locks', 'google-secret']]) }
      await fixture.db.insert(providerApps).values({ id: 'google-locks', platform: 'youtube', externalAppId: '123-locks.apps.googleusercontent.com', ownerKind: 'agency',
        secretRef: 'google-locks' }).onConflictDoNothing()
      const organizationId = `org-${randomUUID()}`
      const externalId = `UC${randomUUID().replaceAll('-', '').slice(0, 22)}`
      const { channelId } = await importChannel(context, { organizationId, providerAppId: 'google-locks', kind: 'youtube_channel', externalId, name: 'Canale',
        credential: { accessToken: 'ya29.old', refreshToken: '1//old', expiresAt: new Date(Date.now() + 60_000) } })
      const [row] = await db.select().from(channels).where(eq(channels.id, channelId))
      const app = await resolveProviderApp(context, db, 'google-locks')
      const settle = <T>(promise: Promise<T>) => promise.then(value => ({ value }), (error: unknown) => ({ error }))
      const renewal = settle(channelAccessToken(context, row!, app))
      await asked
      const reconnect = settle(db.transaction(async transaction => {
        // The reconnect has the channel row (storeConnectedAccount takes it first)...
        await transaction.select({ id: channels.id }).from(channels).where(eq(channels.id, channelId)).for('update')
        // ...when Google refuses the old grant: the refusal's transaction starts on the pool's other connection and waits for a row lock.
        refuse()
        const deadline = Date.now() + 10_000
        const waiting = async () => {
          // A transaction reads the sessions' activity once and keeps it: read it afresh each time.
          await transaction.execute(sql`select pg_stat_clear_snapshot()`)
          return (await transaction.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`)).rows[0]!.waiting
        }
        while (await waiting() === 0) {
          if (Date.now() > deadline) throw new Error('The refusal never waited for a lock')
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        // Only now does the reconnect write the credential: in the old order the refusal held that row already.
        return storeConnectedAccount(context, transaction, organizationId, 'google-locks', 'youtube', { kind: 'youtube_channel', externalId, name: 'Canale',
          token: 'ya29.reconnected', refreshToken: '1//reconnected', tokenExpiresAt: new Date(Date.now() + 3_600_000) }, 'channel.connected')
      }))
      const [renewed, reconnected] = await Promise.all([renewal, reconnect])
      expect(reconnected).toEqual({ value: channelId })
      // The refusal was of the old grant: the renewal answers with the reconnect's, which stays, and so does the channel's status.
      expect(renewed).toEqual({ value: 'ya29.reconnected' })
      expect(await readCredential(context, db, channelId)).toMatchObject({ accessToken: 'ya29.reconnected', refreshToken: '1//reconnected' })
      expect((await db.select().from(channels).where(eq(channels.id, channelId)))[0]).toMatchObject({ status: 'active' })
    } finally {
      await pool.end()
    }
  }, 30_000)

  it('queues a post the spent share holds back for a reset inside its window, without counting the try; fails one whose window ends first; Google\'s refusal counts', async () => {
    // 22:25 in Los Angeles on 13 December 2026, by the engine's clock and the database's.
    let at = new Date('2026-12-14T06:25:00Z')
    // The held post goes at 23:30, half an hour before the share starts over; the early one at 22:30, so its last start (23:29) comes before midnight.
    const publishAt = new Date('2026-12-14T07:30:00Z')
    const earlyAt = new Date('2026-12-14T06:30:00Z')
    const share = new YoutubeReadShare(fixture.db)
    expect(await share.reserve(youtubeDailyReadUnits, at)).toMatchObject({ reserved: true })
    const sent: string[] = []
    let answer = () => Response.json({ error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 })
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      return answer()
    }) as typeof fetch
    const reserve: ReserveUnits = (units, check) => check?.check ? share.check(units, at) : share.reserve(units, at)
    const context: EngineContext = { db: fixture.db, keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      adapters: new Map([['youtube', new YoutubeAdapter({ fetch: fetcher, reserve })]]), providerSecrets: new Map([['google-jobs', 'google-secret']]), now: () => at }
    await fixture.db.insert(providerApps).values({ id: 'google-jobs', platform: 'youtube', externalAppId: '123-jobs.apps.googleusercontent.com', ownerKind: 'agency',
      secretRef: 'google-jobs' }).onConflictDoNothing()
    const organizationId = `org-${randomUUID()}`
    const { channelId } = await importChannel(context, { organizationId, providerAppId: 'google-jobs', kind: 'youtube_channel',
      externalId: `UC${randomUUID().replaceAll('-', '').slice(0, 22)}`, name: 'Canale', credential: { accessToken: 'ya29.access', refreshToken: '1//refresh', expiresAt: null } })
    const video = await storeMedia(context, organizationId, 'ep19.mp4', 'video/mp4', mp4())
    const cover = await storeMedia(context, organizationId, 'cover.png', 'image/png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(32)]))
    const submit = async (mediaIds: string[], when: Date) => (await submitJobs(context, { organizationId, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1',
      approvedAt: at.toISOString(), publishAt: when.toISOString(), content: 'Episodio 19', mediaIds,
      channels: [{ channelId, settings: { title: 'Episodio 19' } }] })).jobs[0]!.id
    const run = async () => {
      const claimed = await claimNext(context)
      return claimed ? executeClaimed(context, claimed) : null
    }
    const job = async (id: string) => (await fixture.db.select().from(jobs).where(eq(jobs.id, id)))[0]!

    // The share starts over only after the early post's last start: never queued past its deadline, it fails now, and the try counts.
    const early = await submit([video.id, cover.id], earlyAt)
    at = earlyAt
    expect(await run()).toMatchObject({ kind: 'failed', code: 'rate_limited', heldBack: true, retryAt: midnight })
    expect(sent).toEqual([])
    expect(await job(early)).toMatchObject({ state: 'failed', attemptCount: 1, lastError: 'rate_limited' })

    // The thumbnail's 50 units do not fit: nothing is sent, the job waits for midnight, inside its window, and its try is given back.
    at = new Date('2026-12-14T07:25:00Z')
    const held = await submit([video.id, cover.id], publishAt)
    at = publishAt
    expect(await run()).toMatchObject({ kind: 'failed', code: 'rate_limited', heldBack: true, retryAt: midnight })
    expect(sent).toEqual([])
    expect(await job(held)).toMatchObject({ state: 'queued', attemptCount: 0, notBefore: midnight, lastError: 'rate_limited' })
    // Google's own quota refusal of a sent request counts as a try, and the usual backoff follows.
    const refusedByGoogle = await submit([video.id], new Date(at.getTime() + 5 * 60_000))
    at = new Date(at.getTime() + 5 * 60_000)
    const outcome = await run()
    expect(outcome).toMatchObject({ kind: 'failed', code: 'rate_limited' })
    expect(outcome).not.toHaveProperty('heldBack')
    expect(sent).toEqual(['POST /upload/youtube/v3/videos'])
    expect(await job(refusedByGoogle)).toMatchObject({ state: 'queued', attemptCount: 1, notBefore: new Date(at.getTime() + 60_000) })
    // The held job is not due before midnight: five refusals in a row cannot use up its tries before the share starts over.
    expect(await claimNext(context)).toBeNull()
    await fixture.db.update(jobs).set({ state: 'cancelled' }).where(eq(jobs.id, refusedByGoogle))

    // At the held job's last start the next day's share is spent too, until the next midnight: the refusal counts and the job ends now.
    at = new Date(publishAt.getTime() + lastStartMs)
    expect(await share.reserve(youtubeDailyReadUnits, at)).toMatchObject({ reserved: true })
    answer = () => { throw new Error('Nothing should be sent') }
    expect(await run()).toMatchObject({ kind: 'failed', code: 'rate_limited', heldBack: true })
    expect(await job(held)).toMatchObject({ state: 'failed', attemptCount: 1, lastError: 'rate_limited' })
    expect(await claimNext(context)).toBeNull()
  })

  it('never lets concurrent reservations pass the share', async () => {
    const share = new YoutubeReadShare(fixture.db, 10)
    const results = await Promise.all(Array.from({ length: 25 }, () => share.reserve(1, noon)))
    expect(results.filter(result => result.reserved)).toHaveLength(10)
    expect(await days()).toEqual([{ day: '2026-12-13', units: 10 }])
  })

  it('refuses every request when the reservation statement fails, and sends nothing', async () => {
    const share = new YoutubeReadShare(fixture.db)
    await fixture.migrator.query(`revoke all on youtube_app_quota_days from ${runtimeRole}`)
    try {
      await expect(share.reserve(1)).rejects.toThrow()
      await expect(share.reserve(0)).rejects.toThrow()
      // The count is unknown: readers leave YouTube out.
      expect(await share.hasUnitLeft()).toBe(false)
      expect(await share.usedUp()).toBe('all')
      const { adapter, sent } = adapterOn(units => share.reserve(units))
      const read = await adapter.metrics(null, { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
      expect(read).toBeInstanceOf(GoogleError)
      expect(read).toMatchObject({ failure: { kind: 'unreachable' } })
      const video = mediaFile('m1', 'ep19.mp4', 'video/mp4', Buffer.from('ftypisom-video-bytes'))
      expect(await adapter.publish(null, { attemptId: 'a1', channel, token: 'ya29.access', content: 'desc', media: [video], settings: { title: 'Ep. 19' } }))
        .toMatchObject({ kind: 'failed', retryable: true, code: 'unreachable' })
      expect(sent).toEqual([])
    } finally {
      await fixture.migrator.query(`grant select, insert, update, delete on youtube_app_quota_days to ${runtimeRole}`)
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

  it('keeps a read\'s unit after any network failure, since Google may have counted it', async () => {
    const share = new YoutubeReadShare(fixture.db)
    const reserve: ReserveUnits = units => share.reserve(units, noon)
    // A failed DNS lookup or a refused connection can be the replay's, after the first send reached Google.
    for (const [index, code] of ['ENOTFOUND', 'ECONNREFUSED'].entries()) {
      const { adapter, sent } = adapterOn(reserve, { fail: () => fetchFailed(code) })
      expect(await metricsRead(adapter), code).toMatchObject({ failure: { kind: 'unreachable' } })
      expect(sent, code).toEqual(['GET /youtube/v3/videos'])
      expect(await days(), code).toEqual([{ day: '2026-12-13', units: index + 1 }])
    }
    // A timeout after the request was handed to the connection: Google may have counted it, so the unit stays spent.
    const timedOut = adapterOn(reserve, { fail: () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) })
    expect(await metricsRead(timedOut.adapter)).toMatchObject({ failure: { kind: 'lost' } })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 3 }])
    // So does a reset once the request was written.
    const reset = adapterOn(reserve, { fail: () => fetchFailed('ECONNRESET') })
    expect(await metricsRead(reset.adapter)).toMatchObject({ failure: { kind: 'lost' } })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 4 }])
  })

  it('keeps the units of a write and a read after a refused connection: the write is uncertain, the read is tried again', async () => {
    const share = new YoutubeReadShare(fixture.db)
    const reserve: ReserveUnits = units => share.reserve(units, noon)
    const { adapter, sent } = adapterOn(reserve, { fail: () => fetchFailed('ECONNREFUSED') })
    expect(await adapter.reply(null, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!' }))
      .toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 50 }])
    expect(await metricsRead(adapter)).toMatchObject({ failure: { kind: 'unreachable' } })
    expect(await days()).toEqual([{ day: '2026-12-13', units: 51 }])
    // The next try is sent and reserves its own unit.
    expect(await metricsRead(adapter)).toMatchObject({ failure: { kind: 'unreachable' } })
    expect(sent).toEqual(['POST /youtube/v3/comments', 'GET /youtube/v3/videos', 'GET /youtube/v3/videos'])
    expect(await days()).toEqual([{ day: '2026-12-13', units: 52 }])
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
    await fixture.migrator.query('update youtube_app_quota_days set units = 2')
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
    async function engine(options: { lookupReply?: () => Response, onToken?: () => Promise<void>, at?: Date, now?: Date, stopwatch?: Stopwatch } = {}) {
      const sent: string[] = []
      const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
        const url = new URL(String(input))
        sent.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        if (url.hostname === 'oauth2.googleapis.com') {
          await options.onToken?.()
          return Response.json({ access_token: 'ya29.connect', expires_in: 3599, refresh_token: '1//connect', scope: defaultYoutubeScopes.join(' ') })
        }
        return options.lookupReply?.() ?? Response.json({ items: [{ id: `UC${randomUUID().replaceAll('-', '').slice(0, 22)}`, snippet: { title: 'Canale' } }] })
      }) as typeof fetch
      // `at`: the engine's clock and the share's (the database's) both stand at it, unless `now` sets the engine's apart.
      const share = new YoutubeReadShare(fixture.db)
      const at = options.at
      const now = options.now ?? at
      const reserve: ReserveUnits = at ? (units, check) => check?.check ? share.check(units, at) : share.reserve(units, at) : share.reserver()
      const context: EngineContext = { db: fixture.db, keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
        adapters: new Map([['youtube', new YoutubeAdapter({ redirectUri, fetch: fetcher, reserve, ...(options.stopwatch ? { stopwatch: options.stopwatch } : {}) })]]),
        providerSecrets: new Map([[providerAppId, 'google-secret']]), ...(now ? { now: () => now } : {}) }
      await fixture.db.insert(providerApps).values({ id: providerAppId, platform: 'youtube', externalAppId: '123-connect.apps.googleusercontent.com', ownerKind: 'agency',
        secretRef: providerAppId }).onConflictDoNothing()
      const organizationId = `org-${randomUUID()}`
      const server = createServer(toNodeHandler(createEngineApp(context, serviceToken)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const finish = async (state: string) => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/connect/finish`, { method: 'POST',
          headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ organizationId, state, code: '4/one-time-code' }) })
        return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() as Record<string, unknown> }
      }
      const start = async () => (await startConnect(context, organizationId, providerAppId)).state
      const stored = async () => fixture.db.select().from(channels).where(eq(channels.organizationId, organizationId))
      return { sent, finish, start, stored, context, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
    }
    /** When today's share starts over, by the database's clock. */
    const resetsAt = async () => (await new YoutubeReadShare(fixture.db).check(0)).resetsAt.getTime()

    it('asks for a new authorization, with Retry-After until the Pacific midnight, when the share refuses the channel lookup', async () => {
      const { sent, finish, start, stored, close } = await engine()
      // The day's share of the connecting app is used up by real reservations, in the database the engine reads.
      const share = new YoutubeReadShare(fixture.db).forApp(providerAppId)
      expect(await share.reserve(youtubeDailyReadUnits)).toMatchObject({ reserved: true })
      try {
        const state = await start()
        const refused = await finish(state)
        expect(refused).toMatchObject({ status: 429, body: { error: 'rate_limited', message: expect.stringContaining('nothing was saved. Start the connection again after'),
          detail: { restart: true, until: expect.any(String) } } })
        // The code was exchanged (the token endpoint takes no unit); the lookup that needed one was never sent.
        expect(sent).toEqual(['POST /token'])
        const until = Date.parse((refused.body.detail as { until: string }).until)
        expect(until).toBe(await resetsAt())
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
        expect(Date.parse((refused.body.detail as { until: string }).until)).toBe(await resetsAt())
        expect(sent).toEqual(['POST /token', `GET ${lookup}`])
        expect(await stored()).toEqual([])
      } finally {
        await close()
      }
    })

    it('waits for the Pacific midnight the database names on the days the clocks change, not 24 hours after the last one', async () => {
      const quota = () => Response.json({ error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.',
        errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 })
      // 00:30 PDT on 1 November 2026, the day the clocks go back (25 hours): midnight is 00:00 PST on the 2nd, 24.5 hours on.
      // 00:30 PST on 8 March 2026, the day they go forward (23 hours): midnight is 00:00 PDT on the 9th, 22.5 hours on.
      for (const [at, midnight, seconds] of [['2026-11-01T07:30:00.000Z', '2026-11-02T08:00:00.000Z', 88_200], ['2026-03-08T08:30:00.000Z', '2026-03-09T07:00:00.000Z', 81_000]] as const) {
        const { finish, start, stored, close } = await engine({ lookupReply: quota, at: new Date(at) })
        try {
          const refused = await finish(await start())
          expect(refused, at).toMatchObject({ status: 429, retryAfter: String(seconds), body: { error: 'rate_limited', detail: { restart: true, until: midnight } } })
          expect(await stored(), at).toEqual([])
        } finally {
          await close()
        }
      }
    })

    it('answers Retry-After 1 when the lookup was reserved before the Pacific midnight and refused after it, and the exact seconds while it is ahead', async () => {
      // Reserved at 23:57:00 in Los Angeles by the database's clock (180 s left, past the cut-off's 120), then the process stalls before the send.
      const reservedAt = new Date('2026-12-14T07:57:00Z')
      for (const [stalledMs, engineNow, retryAfter] of [[200_000, '2026-12-14T08:00:20Z', '1'], [90_000, '2026-12-14T07:58:30Z', '90']] as const) {
        const { sent, finish, start, stored, close } = await engine({ at: reservedAt, now: new Date(engineNow), stopwatch: () => () => stalledMs })
        try {
          const refused = await finish(await start())
          expect(refused, engineNow).toMatchObject({ status: 429, retryAfter, body: { error: 'rate_limited', detail: { restart: true } } })
          // Resumed after midnight, the share has started over: no end ahead to name. Before it, the end is the database's midnight.
          if (retryAfter === '1') expect(refused.body.detail, engineNow).not.toHaveProperty('until')
          else expect(refused.body.detail, engineNow).toMatchObject({ until: midnight.toISOString() })
          expect(sent, engineNow).toEqual(['POST /token'])
          expect(await stored(), engineNow).toEqual([])
        } finally {
          await close()
        }
      }
    })

    it('says to start again, and that nothing was saved, when the provider app\'s configuration went away after the start', async () => {
      const { sent, finish, start, stored, context, close } = await engine()
      try {
        const state = await start()
        // The secret was removed from the engine's configuration between the authorization and its callback.
        context.providerSecrets.delete(providerAppId)
        const failed = await finish(state)
        expect(failed).toMatchObject({ status: 503, body: { error: 'provider_secret_missing', message: expect.stringContaining('Nothing was saved; start the connection again'),
          detail: { restart: true } } })
        expect(sent).toEqual([])
        expect(await stored()).toEqual([])
        // Its state is spent, as the answer says.
        context.providerSecrets.set(providerAppId, 'google-secret')
        expect(await finish(state)).toMatchObject({ status: 400, body: { error: 'invalid_state' } })
      } finally {
        await close()
      }
    })

    it('answers an empty list that says nothing was saved when the Google account has no YouTube channel', async () => {
      const { sent, finish, start, stored, close } = await engine({ lookupReply: () => Response.json({ kind: 'youtube#channelListResponse', pageInfo: { totalResults: 0 } }) })
      try {
        const state = await start()
        // The same answer as every platform's: 200, no channel, saved: false. The state and the code are spent all the same.
        expect(await finish(state)).toEqual({ status: 200, retryAfter: null, body: { channels: [], saved: false } })
        expect(sent).toEqual(['POST /token', `GET ${lookup}`])
        expect(await stored()).toEqual([])
        expect(await finish(state)).toMatchObject({ status: 400, body: { error: 'invalid_state' } })
      } finally {
        await close()
      }
    })

    it('says to start again, and that nothing was saved, when the lookup\'s reservation fails after the code was spent', async () => {
      // The database refuses the reservation of the lookup, once the code exchange is in flight.
      const { sent, finish, start, stored, close } = await engine({ onToken: async () => {
        await fixture.migrator.query(`revoke update on youtube_app_quota_days from ${runtimeRole}`)
      } })
      try {
        const state = await start()
        const failed = await finish(state)
        expect(failed).toMatchObject({ status: 409, retryAfter: null, body: { error: 'connect_not_saved', message: expect.stringContaining('nothing was saved; start the connection again'),
          detail: { restart: true } } })
        expect(sent).toEqual(['POST /token'])
        expect(await stored()).toEqual([])
      } finally {
        await fixture.migrator.query(`grant update on youtube_app_quota_days to ${runtimeRole}`)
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
