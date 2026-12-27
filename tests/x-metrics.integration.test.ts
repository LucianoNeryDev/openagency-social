import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { browserAccounts, channelMetricSamples, channelMetrics, channels, jobs, postMetricDays, postMetricSamples, postMetrics } from '../src/db/schema.js'
import { readChannelMetrics } from '../src/channel-metrics.js'
import { collectXDayMetrics } from '../src/x-metrics.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const bytes = () => randomBytes(16)
const hex = (value: string) => Buffer.from(value).toString('hex').slice(0, 64)

describe.skipIf(!required)('X daily owned reads on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let dir: string
  let tokenFile: string
  let now = new Date('2030-01-02T03:00:00Z')
  let context: EngineContext

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    dir = await mkdtemp(join(tmpdir(), 'x-metrics-it-'))
    tokenFile = join(dir, 'x-tokens.json')
  }, 180_000)
  afterAll(async () => {
    await fixture?.cleanup()
    await rm(dir, { recursive: true, force: true })
  }, 60_000)

  const writeTokens = (tokens: Record<string, unknown>) => writeFile(tokenFile, JSON.stringify({ accounts: { LucianoNeryDev: tokens } }), { mode: 0o600 })

  beforeEach(async () => {
    now = new Date('2030-01-02T03:00:00Z')
    context = { db, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, providerSecrets: new Map(),
      now: () => now, xMetrics: { tokenFile } }
    // Each test sees only the X channels it seeds: the reader reads every active X channel in the database.
    await db.delete(postMetricDays)
    await db.delete(postMetricSamples)
    await db.delete(postMetrics)
    await db.delete(channelMetrics)
    await db.delete(channelMetricSamples)
    await db.delete(jobs)
    await db.delete(channels)
    await db.delete(browserAccounts)
    await writeTokens({ userId: '4242', accessToken: 'tok-1' })
  })

  async function seed(org: string) {
    const [account] = await db.insert(browserAccounts).values({ organizationId: org, platform: 'x', handle: 'LucianoNeryDev',
      ephemeralPublicKey: bytes(), nonce: bytes(), ciphertext: bytes(), status: 'active' }).returning()
    const [channel] = await db.insert(channels).values({ organizationId: org, browserAccountId: account!.id, platform: 'x', kind: 'x_account',
      externalId: 'LucianoNeryDev', name: '@LucianoNeryDev' }).returning()
    const job = async (postId: string, externalId: string, publishAt: Date) => (await db.insert(jobs).values({ organizationId: org, postId, revision: 1,
      channelId: channel!.id, payload: { content: 'Ciao', mediaIds: [], settings: {}, approvedByUserId: 'u1', approvedAt: now.toISOString() },
      payloadHash: hex(postId), publishAt, notBefore: publishAt, state: 'published', receipt: { externalId, settledBy: 'worker' } }).returning())[0]!
    const first = await job('post-1', '1800000000000000001', new Date('2029-12-20T10:00:00Z'))
    const second = await job('post-2', '1800000000000000002', new Date('2029-12-28T10:00:00Z'))
    const orphan = await job('post-3', '1800000000000000999', new Date('2029-12-29T10:00:00Z'))
    return { channel: channel!, first, second, orphan }
  }

  const tweets = (day: number) => ({
    data: [
      { id: '1800000000000000001', created_at: '2029-12-20T10:00:00Z', public_metrics: { retweet_count: 4, reply_count: 1, like_count: 12 + day, quote_count: 1, bookmark_count: 2 },
        organic_metrics: { impression_count: 1000 + day, url_link_clicks: 5 } },
      { id: '1800000000000000002', created_at: '2029-12-28T10:00:00Z', public_metrics: { retweet_count: 0, reply_count: 0, like_count: 3, quote_count: 0, bookmark_count: 0 },
        organic_metrics: { impression_count: 300 + day, url_link_clicks: 1 } },
      { id: '1800000000000000003', created_at: '2029-12-29T10:00:00Z', public_metrics: { like_count: 99 } },
    ],
    meta: { result_count: 3 },
  })
  const user = { data: { id: '4242', public_metrics: { followers_count: 321, following_count: 17, tweet_count: 45 } } }
  function fakeFetch(calls: Array<{ url: string, auth: string }>) {
    return (async (input: URL | string | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({ url: url.toString(), auth: String((init?.headers as Record<string, string>).authorization) })
      if (url.pathname.endsWith('/users/4242/tweets')) return new Response(JSON.stringify(tweets(0)), { status: 200 })
      if (url.pathname.endsWith('/users/4242')) return new Response(JSON.stringify(user), { status: 200 })
      throw new Error(`Unexpected call ${url}`)
    }) as typeof fetch
  }

  it('writes one day row per own post per Pacific day (even before Pacific midnight), replaces a same-day rerun and adds a new day row', async () => {
    const { channel, first, second, orphan } = await seed('org-x')
    const calls: Array<{ url: string, auth: string }> = []
    const result = await collectXDayMetrics(context, { fetcher: fakeFetch(calls) })
    expect(result).toMatchObject({ accounts: 1, posts: 2, rows: 2, failed: 0 })
    expect(calls.map(call => call.auth)).toEqual(['Bearer tok-1', 'Bearer tok-1'])

    const rows = await db.select().from(postMetricDays).where(eq(postMetricDays.channelId, channel.id))
    expect(rows).toHaveLength(2)
    expect(rows.find(row => row.jobId === first.id)).toMatchObject({ day: '2030-01-01',
      values: { impressions: 1000, likes: 12, replies: 1, reposts: 4, quotes: 1, bookmarks: 2, urlClicks: 5 } })
    expect(rows.find(row => row.jobId === second.id)?.values).toMatchObject({ impressions: 300, likes: 3, urlClicks: 1 })
    expect(rows.some(row => row.jobId === orphan.id)).toBe(false)
    const latestPost = await db.select().from(postMetrics).where(eq(postMetrics.jobId, first.id))
    expect(latestPost[0]?.values).toEqual({ views: 1000, likes: 12, comments: 1, shares: 4, saves: 2 })
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.channelId, channel.id))).toHaveLength(2)

    // A rerun the same day changes nothing: still one row per job and day.
    const again = await collectXDayMetrics(context, { fetcher: fakeFetch([]) })
    expect(again).toMatchObject({ posts: 2, rows: 2, failed: 0 })
    expect(await db.select().from(postMetricDays).where(eq(postMetricDays.channelId, channel.id))).toHaveLength(2)
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.channelId, channel.id))).toHaveLength(2)

    // The next Pacific day keeps the old rows and adds today's snapshot.
    now = new Date('2030-01-03T03:00:00Z')
    await collectXDayMetrics(context, { fetcher: fakeFetch([]) })
    expect(await db.select().from(postMetricDays).where(and(eq(postMetricDays.channelId, channel.id), eq(postMetricDays.day, '2030-01-02')))).toHaveLength(2)
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.channelId, channel.id))).toHaveLength(4)

    const latest = await db.select().from(channelMetrics).where(eq(channelMetrics.channelId, channel.id))
    expect(latest[0]?.values).toEqual({ followers: 321, following: 17, posts: 45 })
    expect(latest[0]?.unavailable).toEqual(['views', 'reach', 'profileViews', 'totalViews'])
    expect(await db.select().from(channelMetricSamples).where(eq(channelMetricSamples.channelId, channel.id))).toHaveLength(3)
  })

  it('reports the X channel as supported for account numbers once the reader is configured', async () => {
    const { channel } = await seed('org-x-supported')
    await collectXDayMetrics(context, { fetcher: fakeFetch([]) })
    const metrics = await readChannelMetrics(context, 'org-x-supported', [channel.id], 31)
    expect(metrics[0]).toMatchObject({ channelId: channel.id, supported: true })
    expect(metrics[0]?.latest).toMatchObject({ values: { followers: 321, following: 17, posts: 45 } })
    const withoutReader = await readChannelMetrics({ ...context, xMetrics: undefined }, 'org-x-supported', [channel.id], 31)
    expect(withoutReader[0]?.supported).toBe(false)
  })

  it('refreshes an expired token, writes it back to the token file and uses it for the read', async () => {
    const { channel } = await seed('org-x-refresh')
    await writeFile(tokenFile, JSON.stringify({ clientId: 'client-1', accounts: { lucianonerydev: {
      userId: '4242', accessToken: 'old', refreshToken: 'refresh-1', expiresAt: '2030-01-02T00:00:00Z' } } }), { mode: 0o600 })
    const calls: Array<{ url: string, auth: string }> = []
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({ url: url.toString(), auth: String((init?.headers as Record<string, string>).authorization ?? '') })
      if (url.pathname.endsWith('/oauth2/token')) {
        expect(String(init?.body)).toContain('grant_type=refresh_token')
        expect(String(init?.body)).toContain('client_id=client-1')
        return new Response(JSON.stringify({ access_token: 'tok-2', refresh_token: 'refresh-2', expires_in: 7200 }), { status: 200 })
      }
      return fakeFetch([])(input, init)
    }) as typeof fetch
    const result = await collectXDayMetrics(context, { fetcher })
    expect(result).toMatchObject({ accounts: 1, failed: 0 })
    expect(calls[0]?.url).toMatch(/\/oauth2\/token$/)
    expect(calls[1]?.auth).toBe('Bearer tok-2')
    expect(calls[2]?.auth).toBe('Bearer tok-2')
    const saved = JSON.parse(await readFile(tokenFile, 'utf8')) as { accounts: Record<string, { accessToken: string, refreshToken?: string }> }
    expect(saved.accounts.lucianonerydev).toMatchObject({ accessToken: 'tok-2', refreshToken: 'refresh-2' })
    expect(await db.select().from(postMetricDays).where(eq(postMetricDays.channelId, channel.id))).toHaveLength(2)
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.channelId, channel.id))).toHaveLength(2)
  })

  it('writes a refreshed token back before reading posts and refreshes an unreadable expiry', async () => {
    await seed('org-x-immediate')
    await writeFile(tokenFile, JSON.stringify({ clientId: 'client-1', accounts: { lucianonerydev: {
      userId: '4242', accessToken: 'old', refreshToken: 'refresh-1', expiresAt: 'not-a-date' } } }), { mode: 0o600 })
    const seen: Array<{ auth: string, saved: string }> = []
    let tokenCalls = 0
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/oauth2/token')) {
        tokenCalls++
        return new Response(JSON.stringify({ access_token: 'tok-2', refresh_token: 'refresh-2', expires_in: 7200 }), { status: 200 })
      }
      seen.push({ auth: String((init?.headers as Record<string, string>).authorization ?? ''), saved: await readFile(tokenFile, 'utf8') })
      return fakeFetch([])(input, init)
    }) as typeof fetch
    expect(await collectXDayMetrics(context, { fetcher })).toMatchObject({ accounts: 1, failed: 0 })
    expect(tokenCalls).toBe(1)
    expect(seen.length).toBeGreaterThan(0)
    for (const call of seen) {
      expect(call.auth).toBe('Bearer tok-2')
      expect((JSON.parse(call.saved) as { accounts: Record<string, { refreshToken?: string }> }).accounts.lucianonerydev).toMatchObject({ accessToken: 'tok-2', refreshToken: 'refresh-2' })
    }
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600)
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp') || name.endsWith('.lock'))).toEqual([])
  })

  it('refreshes a shared account once when two passes run at the same time', async () => {
    await seed('org-x-race-a')
    await seed('org-x-race-b')
    await writeFile(tokenFile, JSON.stringify({ clientId: 'client-1', accounts: { lucianonerydev: {
      userId: '4242', accessToken: 'old', refreshToken: 'refresh-1', expiresAt: '2030-01-02T00:00:00Z' } } }), { mode: 0o600 })
    let tokenCalls = 0
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/oauth2/token')) {
        tokenCalls++
        await new Promise(resolve => setTimeout(resolve, 50))
        return new Response(JSON.stringify({ access_token: 'tok-2', refresh_token: 'refresh-2', expires_in: 7200 }), { status: 200 })
      }
      return fakeFetch([])(input, init)
    }) as typeof fetch
    const [first, second] = await Promise.all([collectXDayMetrics(context, { fetcher }), collectXDayMetrics(context, { fetcher })])
    expect(first).toMatchObject({ failed: 0 })
    expect(second).toMatchObject({ failed: 0 })
    expect(tokenCalls).toBe(1)
    expect((await readdir(dir)).filter(name => name.endsWith('.lock'))).toEqual([])
  })

  it('refreshes and retries once when X refuses an unexpired token with 401', async () => {
    await seed('org-x-401')
    await writeFile(tokenFile, JSON.stringify({ clientId: 'client-1', accounts: { lucianonerydev: {
      userId: '4242', accessToken: 'tok-1', refreshToken: 'refresh-1' } } }), { mode: 0o600 })
    let tokenCalls = 0
    const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/oauth2/token')) {
        tokenCalls++
        return new Response(JSON.stringify({ access_token: 'tok-2', refresh_token: 'refresh-2', expires_in: 7200 }), { status: 200 })
      }
      if (String((init?.headers as Record<string, string>).authorization) === 'Bearer tok-1') return new Response(JSON.stringify({ title: 'Unauthorized' }), { status: 401 })
      return fakeFetch([])(input, init)
    }) as typeof fetch
    expect(await collectXDayMetrics(context, { fetcher })).toMatchObject({ accounts: 1, failed: 0 })
    expect(tokenCalls).toBe(1)
    const saved = JSON.parse(await readFile(tokenFile, 'utf8')) as { accounts: Record<string, { accessToken: string }> }
    expect(saved.accounts.lucianonerydev?.accessToken).toBe('tok-2')
  })

  it('skips an account whose token is refused and still records the failure', async () => {
    await seed('org-x-refused')
    const fetcher = (async () => new Response(JSON.stringify({ title: 'Unauthorized' }), { status: 401 })) as typeof fetch
    const result = await collectXDayMetrics(context, { fetcher })
    expect(result).toMatchObject({ accounts: 0, failed: 1 })
  })
})
