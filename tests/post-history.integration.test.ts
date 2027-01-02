import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CallBudget, YoutubeReadShare } from '../src/budget.js'
import { disableChannel, finishConnect, startConnect } from '../src/channels.js'
import { sqlStateOf } from '../src/errors.js'
import { eraseTenant } from '../src/erasure.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { attempts, brandDayRollups, channelActivity, channelMetricSamples, channelMetrics, channels, events, jobs, postImports, postMetricDays, postMetricSamples, postMetrics, providerApps, type ChannelKind, type JobPayload } from '../src/db/schema.js'
import { collectDueMetrics, readMetrics } from '../src/metrics.js'
import { listOutsidePosts, listOutsidePostsSince } from '../src/outside-posts.js'
import { recordPostGone } from '../src/post-deletion.js'
import {
  HistoryCursorExpired, RateLimited, ReauthRequired, type ConnectedAccount, type PlatformAdapter, type PlatformPost, type PostHistoryInput, type PostTotals, type PostTotalsInput,
} from '../src/platforms/types.js'
import { importAgainAfterMs, listPostImports, maxImportedPosts, maxImportFailures, refreshPostTotals, restartPostImport, runPostImports, spareYoutubeUnits } from '../src/post-history.js'
import { collectDueResponses, readResponses } from '../src/responses.js'
import { applyRetention } from '../src/retention.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const day = 24 * 60 * 60_000

/** An account with a history: pages of fifty by number, totals for every post it still has. */
class FakeAdapter implements PlatformAdapter {
  accounts: ConnectedAccount[] = []
  history: PlatformPost[] = []
  gone = new Set<string>()
  views = 100
  pages: number[] = []
  reads: string[][] = []
  commentReads = 0
  fail: Error | null = null
  revoked: Array<{ app: unknown, credential: unknown }> = []
  revokeFails = false
  constructor(readonly platform: 'youtube' | 'instagram', readonly totalsPerRead: number) {}
  async revoke(app: unknown, credential: unknown) {
    if (this.revokeFails) throw new Error('revoke unreachable')
    this.revoked.push({ app, credential })
  }
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() { /* any */ }
  async publish() { return { kind: 'published' as const, externalId: 'ours' } }
  async reconcile() { return { kind: 'not_found' as const } }
  async metrics() { return { values: { views: 1 }, unavailable: [] } }
  async responses() {
    this.commentReads++
    return { kind: 'ok' as const, responses: [] }
  }
  async postHistory(_app: unknown, input: PostHistoryInput) {
    if (this.fail) throw this.fail
    const page = Number(input.cursor ?? 0)
    this.pages.push(page)
    return { posts: this.history.slice(page * 50, page * 50 + 50), next: this.history.length > page * 50 + 50 ? String(page + 1) : null }
  }
  async postTotals(_app: unknown, input: PostTotalsInput): Promise<PostTotals[]> {
    if (this.fail) throw this.fail
    this.reads.push(input.externalIds)
    return input.externalIds.filter(id => !this.gone.has(id)).map(externalId => ({ externalId, values: { views: this.views, likes: 7 }, unavailable: ['comments' as const],
      ...(this.platform === 'youtube' ? { text: this.history.find(post => post.externalId === externalId)?.text ?? null, privacy: this.history.find(post => post.externalId === externalId)?.privacy ?? 'public' } : {}) }))
  }
}

describe.skipIf(!required)('older posts of a connected account', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let youtube: FakeAdapter
  let instagram: FakeAdapter
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values([{ id: 'google-agency', platform: 'youtube', externalAppId: '111', ownerKind: 'agency', secretRef: 'google-agency' },
      { id: 'instagram-agency', platform: 'instagram', externalAppId: '222', ownerKind: 'agency', secretRef: 'instagram-agency' }])
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)
  beforeEach(async () => {
    await fixture.migrator.query('truncate jobs, channels, channel_metrics, events cascade')
    youtube = new FakeAdapter('youtube', 50)
    instagram = new FakeAdapter('instagram', 1)
    now = new Date('2030-01-10T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['youtube', youtube], ['instagram', instagram]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['google-agency', 'secret'], ['instagram-agency', 'secret']]), now: () => now, outsidePosts: true }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }
  const ago = (ms: number) => new Date(now.getTime() - ms)
  const post = (externalId: string, publishedAt: Date | null, values: Partial<PlatformPost> = {}): PlatformPost =>
    ({ externalId, type: 'video', text: `Titolo ${externalId}`, url: `https://example.test/${externalId}`, publishedAt, ...values })
  /** Posts a day apart, the newest `from` days old. */
  const posts = (count: number, from = 31) => Array.from({ length: count }, (_, index) => post(`v${index}`, ago((from + index) * day)))
  async function connect(kind: Extract<ChannelKind, 'youtube_channel' | 'instagram_account'> = 'youtube_channel', externalId = `account-${randomUUID()}`, organizationId = org) {
    const [adapter, app] = kind === 'youtube_channel' ? [youtube, 'google-agency'] as const : [instagram, 'instagram-agency'] as const
    adapter.accounts = [{ kind, externalId, name: 'Bottega', token: 'token', tokenExpiresAt: null }]
    const { state } = await startConnect(context, organizationId, app)
    return (await finishConnect(context, organizationId, state, 'code')).channels[0]!
  }
  /** Passes until nothing is under way. */
  async function importAll(budget?: CallBudget) {
    for (let pass = 0; pass < 20; pass++) {
      await runPostImports(context, budget)
      if (!(await db.select().from(postImports)).some(run => run.state === 'queued' || run.state === 'running')) return
    }
    throw new Error('The import did not end')
  }
  const importOf = async (channelId: string) => (await listPostImports(context, org)).imports.find(item => item.channelId === channelId)!
  const stored = () => db.select().from(jobs).orderBy(jobs.publishAt)
  const metricsOf = async (jobId: string) => (await db.select().from(postMetrics).where(eq(postMetrics.jobId, jobId)))[0]
  async function published(channelId: string, publishAt: Date, externalId: string, payload: Partial<JobPayload> = {}) {
    const [job] = await db.insert(jobs).values({ organizationId: org, postId: randomUUID(), revision: 1, channelId, state: 'published', publishAt, notBefore: publishAt, payloadHash: 'hash',
      payload: { content: 'Descrizione', mediaIds: [randomUUID()], settings: {}, approvedByUserId: 'user-1', approvedAt: publishAt.toISOString(), ...payload },
      receipt: { externalId, url: `https://example.test/${externalId}`, settledBy: 'worker' }, createdAt: publishAt, updatedAt: publishAt }).returning()
    return job!
  }

  it('imports a whole history page by page, with the totals, and shows it among the posts made elsewhere', async () => {
    const channel = await connect()
    youtube.history = posts(214)
    expect(await importOf(channel.id)).toMatchObject({ state: 'queued', posts: 0 })
    await importAll()
    expect(youtube.pages).toEqual([0, 1, 2, 3, 4])
    expect(await importOf(channel.id)).toMatchObject({ state: 'done', posts: 214, listed: 214, added: 214, capped: false, finishedAt: now.toISOString(), error: null })
    expect(await refreshPostTotals(context)).toEqual({ read: 214, removed: 0, failed: 0 })
    expect(youtube.reads.map(ids => ids.length)).toEqual([50, 50, 50, 50, 14])
    const first = await listOutsidePostsSince(context, org, { since: ago(3_650 * day).toISOString(), limit: 200 })
    const rest = await listOutsidePostsSince(context, org, { since: ago(3_650 * day).toISOString(), limit: 200, before: first.next! })
    expect([first.posts.length, rest.posts.length, rest.next]).toEqual([200, 14, null])
    expect(new Set([...first.posts, ...rest.posts].map(item => item.externalId)).size).toBe(214)
    expect(first.posts[0]).toMatchObject({ externalId: 'v0', text: 'Titolo v0', imported: true, metrics: { values: { views: 100, likes: 7 }, unavailable: ['comments'] } })
    expect((await readMetrics(context, org, [rest.posts[0]!.jobId]))[0]).toMatchObject({ values: { views: 100, likes: 7 } })
    // The list without a time is as it was: 90 days.
    expect((await listOutsidePosts(context, org)).posts).toHaveLength(59)
    expect((await db.select().from(events).where(eq(events.kind, 'posts.imported'))).map(event => event.detail)).toEqual([{ listed: 214, added: 214, capped: false }])
  })

  it('leaves out private and undated posts, and takes the newest as the hourly read does', async () => {
    await connect()
    youtube.history = [post('new', ago(2 * day)), post('unlisted', ago(50 * day), { privacy: 'unlisted' }), post('undated', null), post('old', ago(60 * day), { privacy: 'public' })]
    await importAll()
    expect((await stored()).map(job => [job.receipt!.externalId, job.totalsOnly])).toEqual([['old', true], ['new', false]])
  })

  it('reads no comments of an imported post, and not its numbers one by one', async () => {
    const channel = await connect()
    youtube.history = [post('old', ago(40 * day))]
    await importAll()
    expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 0 })
    expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 0 })
    expect(youtube.commentReads).toBe(0)
    const [job] = await stored()
    expect((await readResponses(context, org, { jobIds: [job!.id], limit: 10 })).status).toMatchObject([{ jobId: job!.id, state: 'not_supported' }])
    expect(channel.id).toBe(job!.channelId)
  })

  it('stops at the cap and says so', async () => {
    const channel = await connect()
    youtube.history = posts(maxImportedPosts + 30)
    await importAll()
    expect(youtube.pages).toHaveLength(maxImportedPosts / 50)
    expect(await importOf(channel.id)).toMatchObject({ state: 'done', posts: maxImportedPosts, listed: maxImportedPosts, capped: true })
  })

  it('adds only what is missing on a second run, which a person asks for', async () => {
    const channel = await connect()
    await published(channel.id, ago(45 * day), 'ours')
    youtube.history = [...posts(60), post('ours', ago(45 * day))]
    await importAll()
    await refreshPostTotals(context)
    expect(await importOf(channel.id)).toMatchObject({ posts: 60, added: 60, listed: 61 })
    await expect(restartPostImport(context, org, channel.id)).rejects.toMatchObject({ status: 429, code: 'import_too_soon', retryAfterSeconds: importAgainAfterMs / 1000 })

    advance(importAgainAfterMs)
    const [lost] = await db.delete(jobs).where(and(eq(jobs.origin, 'platform'), eq(jobs.postId, 'platform:v7'))).returning()
    youtube.history.push(post('older', ago(400 * day)))
    youtube.reads = []
    expect((await restartPostImport(context, org, channel.id)).import).toMatchObject({ state: 'queued', posts: 59, added: 0 })
    // Asked twice, it is one run.
    expect((await restartPostImport(context, org, channel.id)).import).toMatchObject({ state: 'queued' })
    await importAll()
    await refreshPostTotals(context)
    expect(await importOf(channel.id)).toMatchObject({ posts: 61, added: 2, listed: 62 })
    expect(youtube.reads.flat().sort()).toEqual(['older', lost!.receipt!.externalId])
  })

  it('keeps tenants apart, even with the same account', async () => {
    const first = await connect('youtube_channel', 'UC-same')
    youtube.history = posts(3)
    await importAll()
    const other = `org-${randomUUID()}`
    const theirs = await connect('youtube_channel', 'UC-same', other)
    await importAll()
    expect((await listPostImports(context, other)).imports).toMatchObject([{ channelId: theirs.id, posts: 3 }])
    const since = ago(3_650 * day).toISOString()
    const mine = (await listOutsidePostsSince(context, org, { since, limit: 100 })).posts
    expect(new Set(mine.map(item => item.channelId))).toEqual(new Set([first.id]))
    expect(await readMetrics(context, other, mine.map(item => item.jobId))).toEqual([])
    await expect(restartPostImport(context, other, first.id)).rejects.toMatchObject({ status: 404 })
  })

  it('goes on after a stop where it was, starts over on an expired cursor and gives up after repeated failures', async () => {
    const channel = await connect()
    youtube.history = posts(230)
    await runPostImports(context)
    expect(youtube.pages).toEqual([0, 1, 2, 3])
    expect(await importOf(channel.id)).toMatchObject({ state: 'running', posts: 200 })
    youtube.fail = new HistoryCursorExpired('old cursor')
    await runPostImports(context)
    youtube.fail = null
    await importAll()
    expect(youtube.pages).toEqual([0, 1, 2, 3, 0, 1, 2, 3, 4])
    expect(await importOf(channel.id)).toMatchObject({ state: 'done', posts: 230, listed: 230 })

    advance(importAgainAfterMs)
    await restartPostImport(context, org, channel.id)
    youtube.fail = new Error('HTTP 500')
    for (let failure = 0; failure < maxImportFailures; failure++) {
      expect(await runPostImports(context)).toMatchObject({ failed: 1 })
      // Not before its delay.
      expect(await runPostImports(context)).toMatchObject({ failed: 0 })
      advance(day)
    }
    expect(await importOf(channel.id)).toMatchObject({ state: 'failed', posts: 230, error: 'HTTP 500' })
    youtube.fail = null
    expect((await restartPostImport(context, org, channel.id)).import.state).toBe('queued')
  })

  it('waits for a rate limit and for a new login without failing', async () => {
    const channel = await connect()
    youtube.history = posts(2)
    youtube.fail = new RateLimited('quota', 'app', new Date(now.getTime() + 2 * day))
    await runPostImports(context)
    youtube.fail = null
    expect(await runPostImports(context)).toEqual({ pages: 0, added: 0, failed: 0 })
    advance(2 * day)
    youtube.fail = new ReauthRequired('revoked')
    await runPostImports(context)
    expect(await importOf(channel.id)).toMatchObject({ state: 'queued', error: null })
    await expect(restartPostImport(context, org, channel.id)).rejects.toMatchObject({ code: 'channel_inactive' })
    youtube.fail = null
    await db.update(channels).set({ status: 'active' })
    await importAll()
    expect(await importOf(channel.id)).toMatchObject({ state: 'done', posts: 2 })
  })

  it('leaves the day\'s YouTube units that the other readers need', async () => {
    await connect()
    youtube.history = posts(2)
    const budgetWith = (share: number) => new CallBudget(1_000, 1_000, Date.now, { youtube: new YoutubeReadShare(db, share) })
    expect(await runPostImports(context, budgetWith(spareYoutubeUnits))).toMatchObject({ pages: 0 })
    expect(await runPostImports(context, budgetWith(spareYoutubeUnits + 1))).toMatchObject({ pages: 1, added: 2 })
    expect(await refreshPostTotals(context, budgetWith(spareYoutubeUnits))).toMatchObject({ read: 0 })
  })

  it('does nothing while the engine reads no posts made elsewhere', async () => {
    const channel = await connect()
    youtube.history = posts(2)
    context.outsidePosts = false
    expect(await runPostImports(context)).toEqual({ pages: 0, added: 0, failed: 0 })
    expect(await listPostImports(context, org)).toEqual({ imports: [] })
    await expect(restartPostImport(context, org, channel.id)).rejects.toMatchObject({ code: 'not_supported' })
  })

  it('confirms every video well within 30 days, with its title and numbers, and removes one that stays missing', async () => {
    await connect()
    youtube.history = [post('stays', ago(50 * day)), post('goes', ago(60 * day)), post('hides', ago(70 * day))]
    await importAll()
    await refreshPostTotals(context)
    youtube.views = 250
    youtube.history[0]!.text = 'Titolo cambiato'
    youtube.history[2]!.privacy = 'private'
    youtube.gone.add('goes')
    advance(6 * day)
    expect(await refreshPostTotals(context)).toEqual({ read: 0, removed: 0, failed: 0 })
    advance(day)
    expect(await refreshPostTotals(context)).toEqual({ read: 1, removed: 0, failed: 0 })
    // Missing once proves nothing: it is looked for again a day later.
    expect(await stored()).toHaveLength(3)
    advance(day)
    expect(await refreshPostTotals(context)).toEqual({ read: 0, removed: 2, failed: 0 })
    const [left] = await stored()
    expect(left).toMatchObject({ receipt: { externalId: 'stays' }, payload: { content: 'Titolo cambiato' } })
    expect(await metricsOf(left!.id)).toMatchObject({ values: { views: 250, likes: 7 } })
  })

  it('reads on the videos it published once their daily reads end, and records one that is gone', async () => {
    const channel = await connect()
    youtube.history = []
    const kept = await published(channel.id, ago(120 * day), 'kept')
    const gone = await published(channel.id, ago(130 * day), 'gone')
    await published(channel.id, ago(20 * day), 'young')
    youtube.gone.add('gone')
    await refreshPostTotals(context)
    advance(day)
    await refreshPostTotals(context)
    expect(youtube.reads).toEqual([['gone', 'kept'], ['gone']])
    expect((await metricsOf(kept.id))?.values).toEqual({ views: 100, likes: 7 })
    expect((await db.select().from(jobs).where(eq(jobs.id, gone.id)))[0]!.deletedAt).toEqual(now)
  })

  it('keeps a post\'s totals past the 120-day readings and the 400-day job, and nothing else of the job', async () => {
    const channel = await connect()
    const account = await connect('instagram_account')
    const video = await published(channel.id, ago(390 * day), 'video', { settings: { title: 'Il nostro video', privacy: 'public' } })
    const photo = await published(account.id, ago(390 * day), 'photo', { content: 'La nostra foto' })
    const unread = await published(account.id, ago(390 * day), 'unread')
    for (const job of [video, photo]) {
      await db.insert(postMetrics).values({ jobId: job.id, organizationId: org, channelId: job.channelId, values: { views: 42 }, collectedAt: now, nextCollectAt: now })
      await db.insert(postMetricSamples).values({ jobId: job.id, organizationId: org, channelId: job.channelId, values: { views: 42 }, collectedAt: ago(121 * day) })
      await db.insert(attempts).values({ jobId: job.id, startedAt: job.publishAt, finishedAt: job.publishAt, outcome: 'succeeded' })
    }
    advance(11 * day)
    expect(await applyRetention(context)).toMatchObject({ postMetricSamples: 2, jobs: 1, jobsReduced: 2, postTotals: 0 })
    expect((await stored()).map(job => job.id)).not.toContain(unread.id)
    expect(await db.select().from(postMetricSamples)).toEqual([])
    expect(await db.select().from(attempts)).toEqual([])
    const [row] = await db.select().from(jobs).where(eq(jobs.id, video.id))
    expect(row).toMatchObject({ totalsOnly: true, origin: 'engine', publishAt: video.publishAt, receipt: { externalId: 'video', url: 'https://example.test/video', settledBy: 'worker' },
      payload: { content: 'Il nostro video', mediaIds: [], settings: {}, approvedByUserId: '' } })
    expect((await readMetrics(context, org, [video.id, photo.id])).map(item => item.values)).toEqual([{ views: 42 }, { views: 42 }])

    // Years on, still read and still there; the import does not take the engine's own post for another's.
    youtube.history = [post('video', video.publishAt, { text: 'Il nostro video' })]
    await importAll()
    for (let week = 0; week < 8; week++) {
      await refreshPostTotals(context)
      expect(await applyRetention(context)).toMatchObject({ jobs: 0, jobsReduced: 0, postTotals: 0 })
      advance(7 * day)
    }
    expect(await stored()).toHaveLength(2)
    expect((await readMetrics(context, org, [video.id]))[0]!.values).toEqual({ views: 100, likes: 7 })
  })

  it('deletes YouTube totals nobody could confirm for 30 days, and imports them again once it can', async () => {
    const channel = await connect()
    youtube.history = posts(3)
    await importAll()
    await refreshPostTotals(context)
    await db.update(channels).set({ status: 'needs_reauth' })
    advance(29 * day)
    expect(await applyRetention(context)).toMatchObject({ postTotals: 0 })
    advance(2 * day)
    expect(await applyRetention(context)).toMatchObject({ postTotals: 3 })
    expect(await stored()).toEqual([])
    await db.update(channels).set({ status: 'active' })
    await importAll()
    expect(await importOf(channel.id)).toMatchObject({ state: 'done', posts: 3 })
  })

  it('forgets the older posts of a channel that is disconnected, and keeps none of its jobs past retention', async () => {
    const channel = await connect()
    youtube.history = posts(3)
    await importAll()
    await refreshPostTotals(context)
    await disableChannel(context, org, channel.id)
    expect(await stored()).toEqual([])
    expect(await db.select().from(postImports)).toEqual([])
    // YouTube's API rules: disconnect revokes the token at once (DP §III.D.4).
    expect(youtube.revoked).toEqual([{ app: expect.objectContaining({ id: 'google-agency' }), credential: expect.objectContaining({ accessToken: 'token' }) }])
    const job = await published(channel.id, ago(401 * day), 'ours')
    await db.insert(postMetrics).values({ jobId: job.id, organizationId: org, channelId: channel.id, values: { views: 42 }, collectedAt: now, nextCollectAt: now })
    expect(await applyRetention(context)).toMatchObject({ jobs: 1, jobsReduced: 0 })
  })

  it('disconnects even when Google cannot revoke the token, and records the failure', async () => {
    const channel = await connect()
    youtube.revokeFails = true
    await expect(disableChannel(context, org, channel.id)).resolves.toEqual({ disabled: true })
    expect(youtube.revoked).toEqual([])
    expect((await db.select().from(events)).filter(event => event.kind === 'channel.revoke_failed')).toHaveLength(1)
    // The credential is gone all the same.
    expect((await db.select().from(channels).where(eq(channels.id, channel.id)))[0]!.status).toBe('disabled')
  })

  it('purges what YouTube gave of a disconnected channel by the next retention pass, keeping the posts', async () => {
    const channel = await connect()
    const job = await published(channel.id, ago(40 * day), 'ours')
    await db.insert(postMetrics).values({ jobId: job.id, organizationId: org, channelId: channel.id, values: { views: 10 }, collectedAt: now, nextCollectAt: now })
    await db.insert(postMetricSamples).values({ jobId: job.id, organizationId: org, channelId: channel.id, values: { views: 10 }, collectedAt: now })
    await db.insert(postMetricDays).values({ jobId: job.id, organizationId: org, channelId: channel.id, day: '2030-01-01', values: { views: 3 }, collectedAt: now })
    await db.insert(brandDayRollups).values({ organizationId: org, channelId: channel.id, day: '2030-01-01', views: 3, followers: 2, collectedAt: now })
    await db.insert(channelMetrics).values({ channelId: channel.id, organizationId: org, values: { followers: 2 }, collectedAt: now, nextCollectAt: now })
    await db.insert(channelMetricSamples).values({ channelId: channel.id, organizationId: org, values: { followers: 2 }, collectedAt: now })
    await db.insert(channelActivity).values({ channelId: channel.id, organizationId: org, profile: { name: 'Bottega' }, checkedAt: now })
    // An outside post taken from the platform (origin platform, recent and not totals-only): its title and
    // numbers came from the API too, so the unanswered job goes, while the engine-published post stays.
    const [outside] = await db.insert(jobs).values({ organizationId: org, postId: randomUUID(), revision: 1, channelId: channel.id, origin: 'platform',
      state: 'published', totalsOnly: false, publishAt: ago(10 * day), notBefore: ago(10 * day), payloadHash: 'hash',
      payload: { content: 'Fatto altrove', mediaIds: [], settings: {}, approvedByUserId: '', approvedAt: ago(10 * day).toISOString() },
      receipt: { externalId: 'elsewhere', settledBy: 'worker' }, createdAt: ago(10 * day), updatedAt: ago(10 * day) }).returning()
    await db.insert(postMetrics).values({ jobId: outside!.id, organizationId: org, channelId: channel.id, values: { views: 5 }, collectedAt: now, nextCollectAt: now })
    await disableChannel(context, org, channel.id)
    // YouTube's API rules (DP §III.E.4.g): everything the API gave goes within 7 days; the post itself stays.
    expect(await applyRetention(context)).toMatchObject({ youtubePurged: 7 })
    expect(await db.select().from(postMetrics)).toEqual([])
    expect(await db.select().from(postMetricSamples)).toEqual([])
    expect(await db.select().from(postMetricDays)).toEqual([])
    expect(await db.select().from(brandDayRollups)).toEqual([])
    expect(await db.select().from(channelMetrics)).toEqual([])
    expect(await db.select().from(channelMetricSamples)).toEqual([])
    expect(await db.select().from(channelActivity)).toEqual([])
    expect((await stored()).map(row => row.id)).toEqual([job.id])
  })

  it('drops a YouTube video\'s readings when the platform confirms it is deleted, keeping another platform\'s', async () => {
    const channel = await connect()
    const account = await connect('instagram_account')
    const video = await published(channel.id, ago(2 * day), 'ours')
    const photo = await published(account.id, ago(2 * day), 'photo')
    for (const row of [video, photo]) {
      await db.insert(postMetrics).values({ jobId: row.id, organizationId: org, channelId: row.channelId, values: { views: 10 }, collectedAt: now, nextCollectAt: now })
      await db.insert(postMetricSamples).values({ jobId: row.id, organizationId: org, channelId: row.channelId, values: { views: 10 }, collectedAt: now })
      await db.insert(postMetricDays).values({ jobId: row.id, organizationId: org, channelId: row.channelId, day: '2030-01-01', values: { views: 3 }, collectedAt: now })
    }
    expect(await recordPostGone(context, video.id)).toMatchObject({ id: video.id, deletedAt: expect.any(Date) })
    expect(await db.select().from(postMetrics).where(eq(postMetrics.jobId, video.id))).toEqual([])
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.jobId, video.id))).toEqual([])
    expect(await db.select().from(postMetricDays).where(eq(postMetricDays.jobId, video.id))).toEqual([])
    expect(await db.select().from(postMetrics).where(eq(postMetrics.jobId, photo.id))).toHaveLength(1)
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.jobId, photo.id))).toHaveLength(1)
    expect(await db.select().from(postMetricDays).where(eq(postMetricDays.jobId, photo.id))).toHaveLength(1)
  })

  it('purges YouTube readings nobody confirmed for 30 days after the grant is refused, and keeps Instagram ones', async () => {
    const channel = await connect()
    const account = await connect('instagram_account')
    const job = await published(channel.id, ago(40 * day), 'ours')
    const photo = await published(account.id, ago(40 * day), 'photo')
    for (const row of [job, photo]) await db.insert(postMetrics).values({ jobId: row.id, organizationId: org, channelId: row.channelId, values: { views: 10 }, collectedAt: now, nextCollectAt: now })
    await db.insert(channelMetrics).values({ channelId: channel.id, organizationId: org, values: { followers: 2 }, collectedAt: now, nextCollectAt: now })
    await db.insert(brandDayRollups).values({ organizationId: org, channelId: channel.id, day: '2030-01-01', views: 3, followers: 2, collectedAt: now })
    await db.insert(channelActivity).values({ channelId: channel.id, organizationId: org, profile: { name: 'Bottega' }, checkedAt: now })
    await db.update(channels).set({ status: 'needs_reauth' })
    advance(29 * day)
    expect(await applyRetention(context)).toMatchObject({ youtubePurged: 0 })
    expect(await db.select().from(postMetrics)).toHaveLength(2)
    advance(2 * day)
    expect(await applyRetention(context)).toMatchObject({ youtubePurged: 4 })
    expect((await db.select().from(postMetrics)).map(row => row.jobId)).toEqual([photo.id])
    expect(await db.select().from(brandDayRollups)).toEqual([])
    expect(await db.select().from(channelMetrics)).toEqual([])
    expect(await db.select().from(channelActivity)).toEqual([])
  })

  it('revokes the grant even when the provider app secret is missing', async () => {
    const channel = await connect()
    await expect(disableChannel({ ...context, providerSecrets: new Map() }, org, channel.id)).resolves.toEqual({ disabled: true })
    expect(youtube.revoked).toEqual([{ app: null, credential: expect.objectContaining({ accessToken: 'token' }) }])
  })

  it('revokes the YouTube grant when a tenant is erased, before its rows are gone', async () => {
    await connect()
    youtube.history = posts(1)
    await importAll()
    await refreshPostTotals(context)
    await expect(eraseTenant(context, org)).resolves.toMatchObject({ organizationId: org })
    expect(youtube.revoked).toEqual([{ app: expect.objectContaining({ id: 'google-agency' }), credential: expect.objectContaining({ accessToken: 'token' }) }])
    expect(await db.select().from(channels)).toEqual([])
  })

  it('disconnects a channel whose platform adapter is not loaded', async () => {
    const channel = await connect()
    await expect(disableChannel({ ...context, adapters: new Map() }, org, channel.id)).resolves.toEqual({ disabled: true })
    expect((await db.select().from(channels).where(eq(channels.id, channel.id)))[0]!.status).toBe('disabled')
  })

  it('rolls the disconnect back when reading the grant fails in the database, instead of hiding the error', async () => {
    const channel = await connect()
    await fixture.migrator.query('REVOKE SELECT ON provider_apps FROM social_runtime')
    try {
      const failure = await disableChannel(context, org, channel.id).then(() => null, (error: unknown) => error)
      expect(sqlStateOf(failure)).toBe('42501')
      expect((await db.select().from(channels).where(eq(channels.id, channel.id)))[0]!.status).toBe('active')
    } finally {
      await fixture.migrator.query('GRANT SELECT ON provider_apps TO social_runtime')
    }
  })

  it('reads an Instagram history one post at a time, a few a pass, then monthly', async () => {
    const account = await connect('instagram_account')
    instagram.history = posts(25)
    await importAll()
    expect(await refreshPostTotals(context)).toEqual({ read: 10, removed: 0, failed: 0 })
    await refreshPostTotals(context)
    await refreshPostTotals(context)
    expect(instagram.reads).toHaveLength(25)
    expect(new Set(instagram.reads.flat()).size).toBe(25)
    advance(29 * day)
    expect(await refreshPostTotals(context)).toMatchObject({ read: 0 })
    advance(day)
    expect(await refreshPostTotals(context)).toMatchObject({ read: 10 })
    expect(await importOf(account.id)).toMatchObject({ state: 'done', posts: 25 })
  })
})
