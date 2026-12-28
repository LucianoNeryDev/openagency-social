import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { finishConnect, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channels, events, jobs, providerApps, type ChannelKind } from '../src/db/schema.js'
import { postThreads, threadMaxTries, threadStaleMs, threadWindowMs } from '../src/jobs/thread-posts.js'
import { retryFollowUp } from '../src/jobs/follow-ups.js'
import { listJobs, reconcileJob, submitJobs } from '../src/jobs/service.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import type {
  ConnectedAccount, DeletePostInput, DeletePostOutcome, PlatformAdapter, PublishOutcome, ReconcileOutcome, ReplyOutcome, ThreadPostInput,
} from '../src/platforms/types.js'
import { deletePost, recordPostGone } from '../src/post-deletion.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

class FakeThreads implements PlatformAdapter {
  readonly platform = 'threads' as const
  accounts: ConnectedAccount[] = []
  outcomes: PublishOutcome[] = []
  reconcileOutcome: ReconcileOutcome = { kind: 'not_found' }
  written: ThreadPostInput[] = []
  answers: ReplyOutcome[] = []
  /** Runs inside a post's request, e.g. to start a second pass while it is out. */
  during: () => Promise<unknown> = async () => undefined
  deletions: DeletePostInput[] = []
  deletion: DeletePostOutcome = { kind: 'done' }
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 500, maxMedia: 10 } }
  validateSettings() {}
  async publish() { return this.outcomes.shift() ?? { kind: 'published' as const, externalId: '100' } }
  async reconcile() { return this.reconcileOutcome }
  async metrics() { return { values: {}, unavailable: [] } }
  replyRules() { return { permission: 'threads_manage_replies', maxLength: 500 } }
  async reply(): Promise<ReplyOutcome> { return { kind: 'sent', externalId: '1' } }
  async threadPost(_app: unknown, input: ThreadPostInput) {
    this.written.push(input)
    await this.during()
    return this.answers.shift() ?? { kind: 'sent' as const, externalId: `${100 + this.written.length}` }
  }
  postChangeRules() { return { formats: ['post', 'thread'], permission: 'threads_delete' } }
  async deletePost(_app: unknown, input: DeletePostInput) {
    this.deletions.push(input)
    return this.deletion
  }
}

describe.skipIf(!required)('threads written one post at a time, on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let adapter: FakeThreads
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values({ id: 'threads-agency', platform: 'threads', externalAppId: '444', ownerKind: 'agency', secretRef: 'threads-agency' })
  }, 300_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate control_events, attempts, jobs, events, oauth_states, channel_credentials, channels, publishing_controls, media cascade')
    adapter = new FakeThreads()
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['threads', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['threads-agency', 'agency-secret']]), now: () => now }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  async function connect(kind: ChannelKind = 'threads_profile', grantedScopes = ['threads_manage_replies', 'threads_delete']) {
    adapter.accounts = [{ kind, externalId: `${Math.floor(Math.random() * 1e9)}`, name: 'Bottega', token: 'token-secret', tokenExpiresAt: null, grantedScopes }]
    return (await finishConnect(context, org, (await startConnect(context, org, 'threads-agency')).state, 'code')).channels[0]!
  }

  const submit = async (channelId: string, settings: Record<string, unknown> = { format: 'thread' }) => (await submitJobs(context, { organizationId: org, postId: randomUUID(), revision: 1,
    approvedByUserId: 'user-1', approvedAt: now.toISOString(), publishAt: new Date(now.getTime() + 60 * 60_000).toISOString(), content: 'Uno\n---\nDue\n---\nTre', mediaIds: [],
    channels: [{ channelId, settings }] })).jobs[0]!.id

  async function published(settings?: Record<string, unknown>, kind?: ChannelKind) {
    const channel = await connect(kind)
    const id = await submit(channel.id, settings)
    advance(60 * 60_000)
    await executeClaimed(context, (await claimNext(context))!)
    return { id, channelId: channel.id }
  }

  const read = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!
  const thread = async (id: string) => (await read(id)).receipt!.thread
  const texts = () => adapter.written.map(post => [post.afterExternalId, post.text])

  it('writes the rest in order, each under the one before, and never again', async () => {
    const { id } = await published()
    expect(await thread(id)).toMatchObject({ state: 'pending', total: 3, externalIds: [], tries: 0 })
    expect(await postThreads(context)).toEqual({ posted: 2, finished: 1, failed: 0, retried: 0 })
    expect(texts()).toEqual([['100', 'Due'], ['101', 'Tre']])
    expect(await read(id)).toMatchObject({ state: 'published', receipt: { externalId: '100', thread: { state: 'posted', total: 3, externalIds: ['101', '102'] } } })
    const recorded = await db.select().from(events).where(and(eq(events.jobId, id), eq(events.kind, 'job.thread')))
    expect(recorded.map(event => event.detail)).toEqual([{ state: 'posted', posts: 3, total: 3 }])
    advance(60_000)
    expect(await postThreads(context)).toEqual({ posted: 0, finished: 0, failed: 0, retried: 0 })
    expect(adapter.written).toHaveLength(2)
  })

  it('labels each post of a thread made with AI, and no other', async () => {
    await published({ format: 'thread', aiGenerated: true })
    await postThreads(context)
    expect(adapter.written.map(post => post.aiGenerated)).toEqual([true, true])
    await published()
    await postThreads(context)
    expect(adapter.written.slice(2).map(post => 'aiGenerated' in post)).toEqual([false, false])
  })

  it('leaves alone a plain post, and a thread its channel publishes whole', async () => {
    const plain = await published({})
    expect((await read(plain.id)).receipt).not.toHaveProperty('thread')
    const whole = await published(undefined, 'threads_account')
    expect((await read(whole.id)).receipt).not.toHaveProperty('thread')
  })

  it('writes no post twice with two engines at it', async () => {
    const { id } = await published()
    adapter.during = async () => {
      adapter.during = async () => undefined
      await postThreads(context)
    }
    await postThreads(context)
    expect(texts()).toEqual([['100', 'Due'], ['101', 'Tre']])
    expect(await thread(id)).toMatchObject({ state: 'posted' })
  })

  it('writes nothing after a post that may be out', async () => {
    const { id } = await published()
    adapter.answers = [{ kind: 'sent', externalId: '101' }, { kind: 'uncertain', code: 'response_lost', detail: 'lost' }]
    expect(await postThreads(context)).toEqual({ posted: 1, finished: 0, failed: 1, retried: 0 })
    expect(await thread(id)).toMatchObject({ state: 'failed', code: 'uncertain', externalIds: ['101'] })
    advance(60 * 60_000)
    await postThreads(context)
    expect(adapter.written).toHaveLength(2)
  })

  it('ends a thread whose engine died mid-request', async () => {
    const { id } = await published()
    const { receipt } = await read(id)
    await db.update(jobs).set({ receipt: { ...receipt!, thread: { ...receipt!.thread!, state: 'sending', tries: 1, updatedAt: now.toISOString() } } }).where(eq(jobs.id, id))
    expect(await postThreads(context)).toMatchObject({ failed: 0 })
    advance(threadStaleMs + 1)
    expect(await postThreads(context)).toMatchObject({ posted: 0, failed: 1 })
    expect(await thread(id)).toMatchObject({ state: 'failed', code: 'uncertain' })
    expect(adapter.written).toHaveLength(0)
  })

  it('tries a post again only when it was refused before anything was made', async () => {
    const { id } = await published()
    // The first post may be too new for the platform to find.
    adapter.answers = [{ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'gone', platformCode: 100 }]
    expect(await postThreads(context)).toEqual({ posted: 0, finished: 0, failed: 0, retried: 1 })
    expect(await thread(id)).toMatchObject({ state: 'pending', code: 'comment_gone', tries: 1 })
    expect(await postThreads(context)).toMatchObject({ posted: 0 })
    advance(60_000)
    expect(await postThreads(context)).toMatchObject({ posted: 2, finished: 1 })
    expect(await thread(id)).not.toHaveProperty('code')

    const other = await published()
    adapter.answers = Array.from({ length: threadMaxTries }, () => ({ kind: 'failed' as const, retryable: true, code: 'rate_limited', detail: 'slow down' }))
    for (let tries = 1; tries <= threadMaxTries; tries++) {
      await postThreads(context)
      advance(10 * 60_000)
    }
    expect(await thread(other.id)).toMatchObject({ state: 'failed', code: 'rate_limited', tries: threadMaxTries, externalIds: [] })
    const refused = await published()
    adapter.answers = [{ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'token', reauth: true }]
    await postThreads(context)
    expect(await thread(refused.id)).toMatchObject({ state: 'failed', code: 'channel_inactive', tries: 1 })
    expect((await db.select().from(channels).where(eq(channels.id, refused.channelId)))[0]!.status).toBe('needs_reauth')
  })

  it('stops while publishing is paused and goes on afterwards, within a day', async () => {
    const { id } = await published()
    adapter.during = async () => { await setPublishing(context, org, true, []) }
    expect(await postThreads(context)).toMatchObject({ posted: 1, finished: 0 })
    adapter.during = async () => undefined
    expect(await postThreads(context)).toMatchObject({ posted: 0 })
    await setPublishing(context, org, false, [])
    expect(await postThreads(context)).toMatchObject({ posted: 1, finished: 1 })
    expect(await thread(id)).toMatchObject({ state: 'posted', externalIds: ['101', '102'] })

    const late = await published()
    await setPublishing(context, org, true, [])
    advance(threadWindowMs + 1)
    expect(await postThreads(context)).toMatchObject({ failed: 1 })
    expect(await thread(late.id)).toMatchObject({ state: 'failed', code: 'too_late' })
  })

  it('stops between two posts when the engine does, and the next one goes on', async () => {
    const { id } = await published()
    expect(await postThreads(context, () => adapter.written.length > 0)).toMatchObject({ posted: 1, finished: 0 })
    expect(await thread(id)).toMatchObject({ state: 'pending', externalIds: ['101'] })
    expect(await postThreads(context)).toMatchObject({ posted: 1, finished: 1 })
  })

  it('goes on with a thread whose first post was found again', async () => {
    adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'lost' }]
    const { id } = await published()
    expect(await postThreads(context)).toMatchObject({ posted: 0 })
    adapter.reconcileOutcome = { kind: 'published', externalId: '100' }
    await reconcileJob(context, org, id)
    expect(await postThreads(context)).toMatchObject({ posted: 2, finished: 1 })
  })

  it('deletes every post of it, and writes none afterwards', async () => {
    const { id } = await published()
    await postThreads(context, () => adapter.written.length > 0)
    await deletePost(context, id, { organizationId: org, byUserId: 'user-1' })
    expect(adapter.deletions).toMatchObject([{ postExternalId: '100', threadExternalIds: ['101'] }])
    expect(await thread(id)).toMatchObject({ state: 'failed', code: 'post_deleted' })
    expect(await postThreads(context)).toMatchObject({ posted: 0 })

    // Not while one is being written; and one found gone meanwhile ends the thread there.
    const busy = await published()
    adapter.during = async () => {
      await expect(deletePost(context, busy.id, { organizationId: org, byUserId: 'user-1' })).rejects.toMatchObject({ status: 409, code: 'thread_in_progress' })
      await recordPostGone(context, busy.id)
    }
    expect(await postThreads(context)).toMatchObject({ posted: 1, finished: 0, failed: 1 })
    expect(adapter.deletions).toHaveLength(1)
    expect(await thread(busy.id)).toMatchObject({ state: 'failed', code: 'post_deleted' })
  })

  it('goes on from where it stopped when a person asks, with a new day', async () => {
    const { id, channelId } = await published()
    adapter.answers = [{ kind: 'sent', externalId: '101' }, { kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'token', reauth: true }]
    await postThreads(context)
    const retry = () => retryFollowUp(context, id, { organizationId: org, approvedByUserId: 'user-2', approvedAt: now.toISOString() })
    await expect(retry()).rejects.toMatchObject({ status: 409, code: 'channel_inactive' })
    await db.update(channels).set({ status: 'active' }).where(eq(channels.id, channelId))
    advance(3 * threadWindowMs)
    await setPublishing(context, org, true, [])
    await expect(retry()).rejects.toMatchObject({ status: 409, code: 'paused' })
    await setPublishing(context, org, false, [])
    const other = { organizationId: `org-${randomUUID()}`, approvedByUserId: 'user-2', approvedAt: now.toISOString() }
    await expect(retryFollowUp(context, id, other)).rejects.toMatchObject({ status: 404 })

    const { job } = await retry()
    expect(job).toMatchObject({ followUpRetry: false, receipt: { thread: { state: 'pending', total: 3, externalIds: ['101'], tries: 0 } } })
    expect(job.receipt!.thread).not.toHaveProperty('code')
    // Asked twice, it is still one thread.
    await retry()
    expect(await postThreads(context)).toEqual({ posted: 1, finished: 1, failed: 0, retried: 0 })
    await retry()
    await postThreads(context)
    expect(texts()).toEqual([['100', 'Due'], ['101', 'Tre'], ['101', 'Tre']])
    expect(await thread(id)).toMatchObject({ state: 'posted', externalIds: ['101', '103'] })
    const recorded = await db.select().from(events).where(and(eq(events.jobId, id), eq(events.kind, 'job.follow_up_retried')))
    expect(recorded.map(event => event.detail)).toEqual([{ followUp: 'thread', code: 'channel_inactive', approvedByUserId: 'user-2' }])
  })

  it('is never asked for again when a post may be out, or its post is gone', async () => {
    const { id } = await published()
    const retry = (jobId: string) => retryFollowUp(context, jobId, { organizationId: org, approvedByUserId: 'user-2', approvedAt: now.toISOString() })
    adapter.answers = [{ kind: 'uncertain', code: 'response_lost', detail: 'lost' }]
    await postThreads(context)
    await expect(retry(id)).rejects.toMatchObject({ status: 409, code: 'follow_up_uncertain' })
    const gone = await published()
    adapter.answers = [{ kind: 'failed', retryable: false, code: 'rejected', detail: 'no' }]
    await postThreads(context)
    const offered = async (jobId: string) => (await listJobs(context, org, (await read(jobId)).postId)).jobs[0]!.followUpRetry
    expect([await offered(id), await offered(gone.id)]).toEqual([false, true])
    await recordPostGone(context, gone.id)
    expect(await offered(gone.id)).toBe(false)
    await expect(retry(gone.id)).rejects.toMatchObject({ status: 409, code: 'nothing_to_retry' })
    const plain = await published({})
    await expect(retry(plain.id)).rejects.toMatchObject({ status: 409, code: 'nothing_to_retry' })
    advance(60_000)
    await postThreads(context)
    expect(adapter.written).toHaveLength(2)
  })

  it('can go on when the platform refused to delete its post, but not while it is being deleted', async () => {
    const { id } = await published()
    const retry = () => retryFollowUp(context, id, { organizationId: org, approvedByUserId: 'user-2', approvedAt: now.toISOString() })
    await postThreads(context, () => adapter.written.length > 0)
    adapter.deletion = { kind: 'failed', retryable: false, code: 'platform_refused', detail: 'no' }
    await expect(deletePost(context, id, { organizationId: org, byUserId: 'user-1' })).rejects.toMatchObject({ code: 'platform_refused' })
    expect(await read(id)).toMatchObject({ deletedAt: null, receipt: { thread: { state: 'failed', code: 'stopped_to_delete', externalIds: ['101'] } } })
    await expect(retry()).rejects.toMatchObject({ status: 409, code: 'thread_in_progress' })
    advance(3 * 60_000)
    await retry()
    expect(await postThreads(context)).toMatchObject({ posted: 1, finished: 1 })
    expect(await thread(id)).toMatchObject({ state: 'posted', externalIds: ['101', '102'] })
  })

  it('is refused at submission without the permission to reply', async () => {
    const channel = await connect('threads_profile', ['threads_content_publish'])
    await expect(submit(channel.id)).rejects.toMatchObject({ status: 409, code: 'missing_permission', detail: { permission: 'threads_manage_replies' } })
    expect(await submit(channel.id, {})).toEqual(expect.any(String))
  })
})
