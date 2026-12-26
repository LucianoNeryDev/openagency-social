import { randomBytes, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { commentCandidates } from '../src/answering/pipeline.js'
import { collectDueChannelMetrics } from '../src/channel-metrics.js'
import { collectDueMetrics, readMetrics } from '../src/metrics.js'
import { finishConnect, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channelMetrics, channels, events, jobs, postResponses, providerApps, replies, webhookDeliveries } from '../src/db/schema.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { reconcileJob, submitJobs } from '../src/jobs/service.js'
import { eligible, listOutsidePosts, takeOutsidePosts } from '../src/outside-posts.js'
import type { ConnectedAccount, PlatformAdapter, PlatformPost, PlatformResponse, PublishOutcome, ReconcileOutcome, ReplyInput } from '../src/platforms/types.js'
import { claimNextReply, executeReply, replyRequestKey, settleReply, submitReply } from '../src/replies.js'
import { replyDigest } from '../src/digests.js'
import { collectDueResponses } from '../src/responses.js'
import { createWebhook } from '../src/webhooks.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

class FakeAdapter implements PlatformAdapter {
  readonly platform = 'meta' as const
  accounts: ConnectedAccount[] = []
  posts: PlatformPost[] = []
  comments: PlatformResponse[] = []
  outcome: PublishOutcome = { kind: 'published', externalId: 'ours-1' }
  reconcileOutcome: ReconcileOutcome = { kind: 'not_found' }
  replied: ReplyInput[] = []
  activityReads = 0
  metricsRead: string[] = []
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() { /* any */ }
  async publish() { return this.outcome }
  async reconcile() { return this.reconcileOutcome }
  async accountMetrics() { return { values: { followers: 1 }, unavailable: [] } }
  async metrics(_app: unknown, input: { externalId: string }) {
    this.metricsRead.push(input.externalId)
    return { values: { views: 120, likes: 7 }, unavailable: [] }
  }
  async accountActivity() {
    this.activityReads++
    return { profile: { name: 'Bottega', username: 'bottega', description: null, website: null, category: null, pictureUrl: null }, posts: this.posts }
  }
  async responses() { return { kind: 'ok' as const, responses: this.comments } }
  replyRules() { return { permission: 'instagram_manage_comments', maxLength: 500 } }
  async reply(_app: unknown, input: ReplyInput) {
    this.replied.push(input)
    return { kind: 'sent' as const, externalId: 'our-answer' }
  }
}

const post = (externalId: string, publishedAt: Date | null, values: Partial<PlatformPost> = {}): PlatformPost =>
  ({ externalId, type: 'image', text: `Didascalia ${externalId}`, url: `https://www.instagram.com/p/${externalId}/`, publishedAt, ...values })
const comment = (externalId: string, publishedAt: Date): PlatformResponse => ({ externalId, parentExternalId: null, authorName: null, authorHandle: 'anna', text: 'Siete aperti?',
  likeCount: 0, replyCount: 0, publishedAt, url: null, fromChannel: false })

describe('which listed posts can be taken', () => {
  const now = new Date('2030-01-01T10:00:00Z')
  const at = (ms: number) => new Date(now.getTime() - ms)
  it('takes a dated, public post between a quarter of an hour and thirty days old', () => {
    expect(eligible('youtube', post('a', at(hour)), now)).toBe(true)
    expect(eligible('youtube', post('a', at(hour), { privacy: 'public' }), now)).toBe(true)
    for (const no of [post('a', null), post('a', at(5 * minute)), post('a', at(31 * day)), post('a', at(hour), { privacy: 'private' }), post('a', at(hour), { privacy: 'unlisted' })]) {
      expect(eligible('youtube', no, now)).toBe(false)
    }
  })
  it('leaves a Page\'s video whose link does not name it: its post\'s ID is not the one the engine keeps', () => {
    expect(eligible('meta', post('12_34', at(hour), { type: 'video' }), now)).toBe(false)
    expect(eligible('meta', post('12_34', at(hour), { type: 'video', videoId: '56' }), now)).toBe(true)
    expect(eligible('meta', post('12_34', at(hour), { type: 'text' }), now)).toBe(true)
    // An Instagram reel has one ID.
    expect(eligible('meta', post('1789', at(hour), { type: 'reel' }), now)).toBe(true)
  })
})

describe.skipIf(!required)('posts made outside the engine', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let adapter: FakeAdapter
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values([{ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' },
      { id: 'instagram-agency', platform: 'instagram', externalAppId: '222', ownerKind: 'agency', secretRef: 'instagram-agency' }])
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)
  beforeEach(async () => {
    await fixture.migrator.query('truncate jobs, channels, channel_metrics, events cascade')
    adapter = new FakeAdapter()
    now = new Date('2030-01-10T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['meta', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret']]), now: () => now, outsidePosts: true }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }
  const ago = (ms: number) => new Date(now.getTime() - ms)
  async function connect(externalId = `ig-${randomUUID()}`) {
    adapter.accounts = [{ kind: 'instagram_account', externalId, name: '@bottega', token: 'token', tokenExpiresAt: null }]
    const { state } = await startConnect(context, org, 'meta-agency')
    return (await finishConnect(context, org, state, 'code')).channels[0]!
  }
  async function readAccount() {
    await db.update(channelMetrics).set({ nextCollectAt: now })
    return collectDueChannelMetrics(context)
  }
  const outside = () => db.select().from(jobs).where(eq(jobs.origin, 'platform'))
  const submit = (channelId: string, at = new Date(now.getTime() + 5 * minute)) => submitJobs(context, { organizationId: org, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
    publishAt: at.toISOString(), content: 'Ciao', mediaIds: [], channels: [{ channelId, settings: {} }] })
  const publish = async () => {
    advance(5 * minute)
    return executeClaimed(context, (await claimNext(context))!)
  }

  it('does nothing unless it is turned on', async () => {
    context.outsidePosts = false
    await connect()
    adapter.posts = [post('p1', ago(day))]
    await readAccount()
    expect(adapter.activityReads).toBe(0)
    expect(await outside()).toHaveLength(0)
  })

  it('takes each post once, lists it, and reads its comments', async () => {
    const channel = await connect()
    adapter.posts = [post('p1', ago(day)), post('old', ago(40 * day))]
    await readAccount()
    await readAccount()
    expect(await outside()).toHaveLength(1)
    const { posts } = await listOutsidePosts(context, org)
    expect(posts).toEqual([expect.objectContaining({ channelId: channel.id, platform: 'meta', externalId: 'p1', postId: 'platform:p1', text: 'Didascalia p1',
      url: 'https://www.instagram.com/p/p1/', publishedAt: ago(day).toISOString(), foundAt: now.toISOString() })])
    expect((await listOutsidePosts(context, 'another-org')).posts).toEqual([])
    adapter.comments = [comment('c1', ago(hour))]
    expect(await collectDueResponses(context)).toMatchObject({ checked: 1 })
    expect(await db.select().from(postResponses)).toEqual([expect.objectContaining({ externalId: 'c1', jobId: posts[0]!.jobId })])
  })

  it('reads the numbers of a post made elsewhere like any published post', async () => {
    await connect()
    adapter.posts = [post('p1', ago(day))]
    await readAccount()
    const [job] = await outside()
    await collectDueMetrics(context)
    expect(adapter.metricsRead).toEqual(['p1'])
    const metrics = await readMetrics(context, org, [job!.id])
    expect(metrics).toEqual([expect.objectContaining({ jobId: job!.id, values: { views: 120, likes: 7 } })])
  })

  it('tells a webhook the comments that come later, never those already there', async () => {
    await connect()
    await createWebhook(context, org, { url: 'https://hooks.example.test/in', eventTypes: ['comment.created'] } as Parameters<typeof createWebhook>[2])
    adapter.posts = [post('p1', ago(day))]
    await readAccount()
    adapter.comments = [comment('c1', ago(hour))]
    await collectDueResponses(context)
    expect(await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.organizationId, org))).toHaveLength(0)
    advance(2 * hour)
    adapter.comments = [comment('c2', ago(minute)), ...adapter.comments]
    await collectDueResponses(context)
    const deliveries = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.organizationId, org))
    expect(deliveries).toHaveLength(1)
    expect(JSON.stringify(deliveries[0])).toContain('c2')
    expect(JSON.stringify(deliveries[0])).not.toContain('"c1"')
  })

  it('never takes a post of its own, known, under way, uncertain, or with an ID it never learned', async () => {
    const channel = await connect()
    await submit(channel.id)
    await publish()
    advance(hour)
    adapter.posts = [post('ours-1', ago(hour))]
    await readAccount()
    expect(await outside()).toHaveLength(0)

    // Uncertain: the post is there, and could be ours.
    await submit(channel.id)
    adapter.outcome = { kind: 'uncertain', detail: 'timeout' } as PublishOutcome
    await publish()
    const [uncertain] = await db.select().from(jobs).where(eq(jobs.state, 'uncertain'))
    adapter.posts = [post('ours-2', now), post('before', ago(5 * hour))]
    advance(30 * minute)
    await readAccount()
    expect((await outside()).map(job => job.receipt!.externalId)).toEqual(['before'])
    // Reconciling still finds it: nothing was taken in between.
    adapter.reconcileOutcome = { kind: 'published', externalId: 'ours-2' }
    expect((await reconcileJob(context, org, uncertain!.id)).result).toBe('published')
    await readAccount()
    expect(await outside()).toHaveLength(1)

    // A website that never said the post's ID.
    await submit(channel.id)
    adapter.outcome = { kind: 'published', externalId: 'runner:42' }
    await publish()
    adapter.posts = [post('unknown', now)]
    advance(30 * minute)
    await readAccount()
    expect(await outside()).toHaveLength(1)
  })

  it('never takes the rest of its own thread, or the comment under its own post', async () => {
    const channel = await connect()
    await submit(channel.id)
    await publish()
    const [job] = await db.select().from(jobs)
    const write = (settings: Record<string, unknown>, content: string) =>
      db.update(jobs).set({ payload: { ...job!.payload, content, settings } }).where(eq(jobs.id, job!.id))
    adapter.posts = [post('ours-1', now, { text: 'Il pane di oggi' }), post('part-2', now, { text: 'E domani la focaccia' }),
      post('note', now, { text: 'Il link: https://example.com' }), post('phone', now, { text: 'Scritto dal telefono' })]
    advance(hour)
    await write({ format: 'thread' }, 'Il pane di oggi\n---\nE domani la focaccia')
    await db.insert(replies).values({ requestKey: 'a'.repeat(64), organizationId: org, channelId: channel.id, jobId: job!.id, replyId: 'r1', revision: 1, digest: 'b'.repeat(64),
      parentExternalId: 'c1', targetExternalId: 'c1', text: 'Il link: https://example.com', approvedByUserId: 'user-1', approvedAt: now, sendAt: now, notBefore: now, state: 'sent', platformReplyId: 'note' } as never)
    await readAccount()
    expect((await outside()).map(row => row.receipt!.externalId)).toEqual(['phone'])
    // Without the reply's receipt, the first comment is known by its text; a later post with the same words is a person's.
    await db.delete(replies)
    await db.delete(jobs).where(eq(jobs.origin, 'platform'))
    await write({ firstComment: 'Il link: https://example.com' }, 'Il pane di oggi')
    adapter.posts = [adapter.posts[0]!, adapter.posts[2]!]
    await readAccount()
    expect(await outside()).toHaveLength(0)
    advance(3 * day)
    adapter.posts = [post('again', ago(hour), { text: 'Il link: https://example.com' })]
    await readAccount()
    expect((await outside()).map(row => row.receipt!.externalId)).toEqual(['again'])
  })

  it('takes a Page\'s own videos and never one the engine published', async () => {
    const channel = await connect()
    adapter.outcome = { kind: 'published', externalId: '900' }
    await submit(channel.id)
    await publish()
    const [job] = await db.select().from(jobs)
    const publishedVideo = (content: string) => db.update(jobs).set({ payload: { ...job!.payload, content, settings: { format: 'video' } } }).where(eq(jobs.id, job!.id))
    await publishedVideo('La ricetta')
    const video = (id: string, videoId: string, text: string | null, at = now) => post(`12_${id}`, at, { type: 'video', videoId, text })
    // Known by the video's ID, whatever the text; by its caption when the link names another ID.
    adapter.posts = [video('1', '900', 'Testo cambiato'), video('2', '901', 'La ricetta'), video('3', '902', null), video('4', '903', 'Girato dal telefono')]
    advance(hour)
    await readAccount()
    expect((await outside()).map(row => row.receipt!.externalId)).toEqual(['12_4'])
    // Without a caption of its own to compare, a video of the same day could be it; one of days later is not.
    await db.delete(jobs).where(eq(jobs.origin, 'platform'))
    await publishedVideo('')
    advance(3 * day)
    adapter.posts = [video('5', '904', 'Stesso giorno', job!.publishAt), video('6', '905', 'Dopo', ago(hour))]
    await readAccount()
    expect((await outside()).map(row => row.receipt!.externalId)).toEqual(['12_6'])
  })

  it('takes a post once for an account connected twice', async () => {
    await connect('ig-same')
    adapter.posts = [post('p1', ago(day))]
    await readAccount()
    // The same Instagram account, through its own login.
    const [second] = await db.insert(channels).values({ organizationId: org, platform: 'instagram', kind: 'instagram_account', externalId: 'ig-same', name: '@bottega',
      providerAppId: 'instagram-agency' }).returning()
    expect(await db.transaction(transaction => takeOutsidePosts(transaction, second!, [post('p1', ago(day)), post('p2', ago(day))], now))).toBe(1)
    expect((await outside()).map(job => job.receipt!.externalId).sort()).toEqual(['p1', 'p2'])
  })

  it('takes no place in the daily limit, gets no AI draft, and is answered once a person approves it', async () => {
    const channel = await connect()
    await setPublishing(context, org, false, [], 1, 'Europe/Rome')
    adapter.posts = [post('p1', ago(hour))]
    await readAccount()
    await expect(submit(channel.id)).resolves.toMatchObject({ created: true })

    adapter.comments = [comment('c1', ago(minute))]
    await collectDueResponses(context)
    expect(await commentCandidates(context, { organizationId: org } as Parameters<typeof commentCandidates>[1], now, 10)).toEqual([])

    const [job] = await outside()
    const text = 'Sì, fino alle 19.'
    const digest = replyDigest({ jobId: job!.id, parentExternalId: 'c1', text })
    const replyId = randomUUID()
    await submitReply(context, org, { requestKey: replyRequestKey(org, replyId, 1, digest), replyId, revision: 1, digest, jobId: job!.id, parentExternalId: 'c1', text,
      approvedByUserId: 'user-1', approvedAt: now.toISOString(), sendAt: now.toISOString() } as Parameters<typeof submitReply>[2])
    const claimed = (await claimNextReply(context))!
    await settleReply(context, claimed, await executeReply(context, claimed))
    expect(adapter.replied).toEqual([expect.objectContaining({ postExternalId: 'p1', targetExternalId: 'c1', text })])
    expect(await db.select().from(events).where(eq(events.kind, 'outside_posts.taken'))).toHaveLength(1)
  })
})
