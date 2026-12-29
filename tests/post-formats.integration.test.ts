import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq, like } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { finishConnect, listChannels, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channels, events, jobs, postMetrics, providerApps } from '../src/db/schema.js'
import { firstCommentMaxTries, firstCommentStaleMs, firstCommentVideoDelayMs, firstCommentVideoProcessingMs, postFirstComments } from '../src/jobs/first-comment.js'
import { retryFollowUp } from '../src/jobs/follow-ups.js'
import { reconcileJob, resolveJob, submitJobs, type SubmitInput } from '../src/jobs/service.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { storeMedia } from '../src/media.js'
import { collectDueMetrics, metricsWindowMs } from '../src/metrics.js'
import { channelAudience } from '../src/audience.js'
import { channelAudio } from '../src/audio.js'
import { answerInvite, listInvites } from '../src/collaboration-invites.js'
import { readCollaborators } from '../src/collaborators.js'
import { channelPlace } from '../src/places.js'
import type {
  AnswerInviteInput, AudioInput, AudioTrack, CollaborationInvites, CollaboratorsOutcome, ConnectedAccount, DeletePostInput, FirstCommentInput, HideCommentOutcome, MetricsInput, MetricsResult, Place, PlaceInput, PlatformAdapter, PlatformAudience, PublishOutcome, ReconcileOutcome, ReplyOutcome,
} from '../src/platforms/types.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

class FakeAdapter implements PlatformAdapter {
  readonly platform = 'meta' as const
  accounts: ConnectedAccount[] = []
  outcomes: PublishOutcome[] = []
  reconcileOutcome: ReconcileOutcome = { kind: 'not_found' }
  comments: FirstCommentInput[] = []
  commentOutcomes: ReplyOutcome[] = []
  /** Runs inside the comment request, e.g. to start a second pass while the first is out. */
  duringComment: () => Promise<void> = async () => undefined
  metricsResults: MetricsResult[] = []
  metricsCalls: MetricsInput[] = []
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() {}
  async publish() { return this.outcomes.shift() ?? { kind: 'published' as const, externalId: `post-${randomUUID()}` } }
  async reconcile() { return this.reconcileOutcome }
  async metrics(_app: unknown, input: MetricsInput) {
    this.metricsCalls.push(input)
    return this.metricsResults.shift() ?? { values: {}, unavailable: [] }
  }
  async firstComment(_app: unknown, input: FirstCommentInput) {
    this.comments.push(input)
    await this.duringComment()
    return this.commentOutcomes.shift() ?? { kind: 'sent' as const, externalId: `comment-${this.comments.length}` }
  }
}

describe.skipIf(!required)('post formats on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let adapter: FakeAdapter
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values({ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' })
  }, 300_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate control_events, post_metric_samples, post_metrics, attempts, jobs, events, oauth_states, channel_credentials, channels, publishing_controls, media cascade')
    adapter = new FakeAdapter()
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['meta', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret']]), now: () => now }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  async function connect() {
    adapter.accounts = [{ kind: 'facebook_page', externalId: `page-${randomUUID()}`, name: 'Bottega', token: 'token-secret', tokenExpiresAt: null }]
    const { state } = await startConnect(context, org, 'meta-agency')
    return (await finishConnect(context, org, state, 'code')).channels[0]!
  }

  function submission(channelId: string, settings: Record<string, unknown>, overrides: Partial<SubmitInput> = {}): SubmitInput {
    return { organizationId: org, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + 60 * 60_000).toISOString(), content: 'Ciao Brescia', mediaIds: [],
      channels: [{ channelId, settings }], ...overrides }
  }

  /** Submits a post with a first comment and publishes it (or leaves it as the publish outcome says). */
  async function published(settings: Record<string, unknown> = { firstComment: 'Primo commento' }, mediaIds: string[] = []) {
    const channel = await connect()
    const [job] = (await submitJobs(context, submission(channel.id, settings, { mediaIds }))).jobs
    advance(60 * 60_000)
    const claimed = await claimNext(context)
    await executeClaimed(context, claimed!)
    return job!.id
  }

  const read = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!

  it('reads the account\'s own place each time it is asked, for its own tenant, and stores nothing', async () => {
    const channel = await connect()
    await expect(channelPlace(context, org, channel.id)).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    const place = { id: '101', name: 'Bottega', address: 'Via Roma 1, Reggio Emilia' }
    const asked: PlaceInput[] = []
    let answer = async (): Promise<Place | null> => place
    Object.assign(adapter, { limits: () => ({ maxLength: 100, maxMedia: 2, takesLocation: true as const }),
      place: async (_app: unknown, input: PlaceInput) => { asked.push(input); return answer() } })
    expect((await listChannels(context, org))[0]).toMatchObject({ takesLocation: true })
    expect(await channelPlace(context, org, channel.id)).toEqual({ place })
    expect(asked[0]).toMatchObject({ token: 'token-secret', channel: { kind: 'facebook_page' } })
    answer = async () => null
    expect(await channelPlace(context, org, channel.id)).toEqual({ place: null })
    answer = async () => { throw new Error('boom') }
    await expect(channelPlace(context, org, channel.id)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    await expect(channelPlace(context, 'org-other', channel.id)).rejects.toMatchObject({ status: 404 })
    await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel.id))
    await expect(channelPlace(context, org, channel.id)).rejects.toMatchObject({ status: 409, code: 'channel_inactive' })
    expect(asked).toHaveLength(3)
  })

  it('searches the platform\'s tracks for its own tenant, and stores nothing', async () => {
    const channel = await connect()
    const search = (organizationId = org) => channelAudio(context, organizationId, channel.id, { q: 'estate', kind: 'music' })
    await expect(search()).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    const track = { id: '7', title: 'Estate', artist: 'Anna', durationMs: 1000, previewUrl: null, url: null }
    const asked: AudioInput[] = []
    let answer = async (): Promise<AudioTrack[]> => [track]
    Object.assign(adapter, { limits: () => ({ maxLength: 100, maxMedia: 2, takesMusic: true as const, takesTrial: true as const, labels: ['aiGenerated'] }),
      audio: async (_app: unknown, input: AudioInput) => { asked.push(input); return answer() } })
    expect((await listChannels(context, org))[0]).toMatchObject({ takesMusic: true, takesTrial: true, labels: ['aiGenerated'] })
    expect(await search()).toEqual({ tracks: [track] })
    expect(asked[0]).toMatchObject({ token: 'token-secret', kind: 'music', query: 'estate' })
    answer = async () => { throw new Error('boom') }
    await expect(search()).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    await expect(search('org-other')).rejects.toMatchObject({ status: 404 })
    await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel.id))
    await expect(search()).rejects.toMatchObject({ status: 409, code: 'channel_inactive' })
    expect(asked).toHaveLength(2)
  })

  it('reads who follows a channel for its own tenant, and says why it cannot', async () => {
    const channel = await connect()
    const read = (organizationId = org) => channelAudience(context, organizationId, channel.id)
    await expect(read()).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    const audience: PlatformAudience = { of: 'followers', days: null, ages: { unit: 'people', groups: [{ key: '18-24', value: 3 }] }, genders: null, countries: null, cities: null }
    let answer = async (): Promise<PlatformAudience | { refused: string | null }> => audience
    Object.assign(adapter, { limits: () => ({ maxLength: 100, maxMedia: 2, showsAudience: true as const }), audience: () => answer() })
    expect((await listChannels(context, org))[0]).toMatchObject({ showsAudience: true })
    expect(await read()).toEqual({ audience })
    answer = async () => ({ refused: 'instagram_manage_insights' })
    await expect(read()).rejects.toMatchObject({ status: 409, code: 'missing_permission', detail: { permission: 'instagram_manage_insights' } })
    answer = async () => ({ refused: null })
    await expect(read()).rejects.toMatchObject({ status: 409, code: 'platform_refused' })
    answer = async () => { throw new Error('boom') }
    await expect(read()).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    await expect(read('org-other')).rejects.toMatchObject({ status: 404 })
    await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel.id))
    await expect(read()).rejects.toMatchObject({ status: 409, code: 'channel_inactive' })
  })

  it('lists and answers invitations to be co-author for its own tenant, and accepts none while paused', async () => {
    const channel = await connect()
    const answer = (accept: boolean, organizationId = org) => answerInvite(context, organizationId, channel.id, '900', { accept, byUserId: 'user-1' })
    await expect(listInvites(context, org, channel.id)).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    await expect(answer(true)).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    const invites = [{ mediaExternalId: '900', authorHandle: 'anna', text: 'Insieme', media: null }]
    let read = async (): Promise<CollaborationInvites | { refused: string | null }> => ({ invites, more: false })
    let outcome: HideCommentOutcome = { kind: 'done' }
    const asked: AnswerInviteInput[] = []
    Object.assign(adapter, { limits: () => ({ maxLength: 100, maxMedia: 2, takesInvites: true as const }), collaborationInvites: () => read(),
      answerCollaborationInvite: async (_app: unknown, input: AnswerInviteInput) => { asked.push(input); return outcome } })
    expect((await listChannels(context, org))[0]).toMatchObject({ takesInvites: true })
    expect(await listInvites(context, org, channel.id)).toEqual({ invites, more: false })
    await setPublishing(context, org, true, [])
    await expect(answer(true)).rejects.toMatchObject({ status: 409, code: 'paused' })
    expect(await answer(false)).toEqual({ invite: { mediaExternalId: '900', accepted: false } })
    await setPublishing(context, org, false, [])
    expect(await answer(true)).toEqual({ invite: { mediaExternalId: '900', accepted: true } })
    expect(asked).toMatchObject([{ token: 'token-secret', mediaExternalId: '900', accept: false }, { accept: true }])
    const log = await db.select({ kind: events.kind, detail: events.detail }).from(events).where(like(events.kind, 'collaboration_invite.%')).orderBy(events.id)
    expect(log).toEqual(['declined', 'accepted'].map(kind => ({ kind: `collaboration_invite.${kind}`, detail: { mediaExternalId: '900', byUserId: 'user-1' } })))

    outcome = { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Gone' }
    await expect(answer(true)).rejects.toMatchObject({ status: 409, code: 'invite_gone' })
    outcome = { kind: 'failed', retryable: true, code: 'platform_error', detail: 'Lost' }
    await expect(answer(true)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    read = async () => ({ refused: 'instagram_basic' })
    await expect(listInvites(context, org, channel.id)).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'instagram_basic' } })
    read = async () => { throw new Error('boom') }
    await expect(listInvites(context, org, channel.id)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    await expect(answer(true, 'org-other')).rejects.toMatchObject({ status: 404 })
    await expect(listInvites(context, 'org-other', channel.id)).rejects.toMatchObject({ status: 404 })
    await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel.id))
    await expect(answer(false)).rejects.toMatchObject({ status: 409, code: 'channel_inactive' })
  })

  it('says which of the co-authors a post invited accepted, for its own tenant', async () => {
    const id = await published({ collaborators: ['Anna', 'bruno', 'carla'] })
    const ask = (jobId = id, organizationId = org) => readCollaborators(context, jobId, { organizationId })
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    let outcome: CollaboratorsOutcome = { kind: 'ok', collaborators: [{ username: 'anna', status: 'accepted' }, { username: 'bruno', status: 'pending' }, { username: 'dario', status: 'accepted' }] }
    const asked: DeletePostInput[] = []
    Object.assign(adapter, { limits: () => ({ maxLength: 100, maxMedia: 2, maxCollaborators: 3, tellsCollaborators: true as const }), collaborators: async (_app: unknown, input: DeletePostInput) => { asked.push(input); return outcome } })
    expect((await listChannels(context, org))[0]).toMatchObject({ tellsCollaborators: true })
    // Only those this post invited, as they were written; one the platform leaves out is not called a refusal.
    expect(await ask()).toEqual({ collaborators: [{ username: 'Anna', status: 'accepted' }, { username: 'bruno', status: 'pending' }, { username: 'carla', status: 'unlisted' }] })
    expect(asked).toMatchObject([{ token: 'token-secret', postExternalId: (await read(id)).receipt!.externalId }])
    outcome = { kind: 'failed', retryable: false, code: 'post_gone', detail: 'Gone' }
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'post_gone' })
    outcome = { kind: 'failed', retryable: true, code: 'platform_error', detail: 'Lost' }
    await expect(ask()).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    // A permission this read alone misses does not stop the rest of what the channel does.
    outcome = { kind: 'failed', retryable: false, code: 'missing_permission', permission: 'pages_read_engagement', detail: 'No' }
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'missing_permission' })
    expect((await db.select({ status: channels.status, refused: channels.refusedScopes }).from(channels).where(eq(channels.organizationId, org)))[0]).toEqual({ status: 'active', refused: [] })
    await expect(ask(id, 'org-other')).rejects.toMatchObject({ status: 404 })
    await expect(ask(await published({}))).rejects.toMatchObject({ status: 409, code: 'not_supported' })
    await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.organizationId, org))
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'channel_inactive' })
    await db.update(jobs).set({ deletedAt: now }).where(eq(jobs.id, id))
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'post_gone' })
  })

  it('posts the first comment once, after the post, and never again', async () => {
    const id = await published()
    expect((await read(id)).receipt?.firstComment).toMatchObject({ state: 'pending', tries: 0 })
    expect(adapter.comments).toHaveLength(0)

    expect(await postFirstComments(context)).toEqual({ posted: 1, failed: 0, retried: 0 })
    const job = await read(id)
    expect(job.state).toBe('published')
    expect(adapter.comments).toEqual([expect.objectContaining({ postExternalId: job.receipt!.externalId, text: 'Primo commento' })])
    expect(job.receipt!.firstComment).toMatchObject({ state: 'posted', externalId: 'comment-1', tries: 1 })
    const recorded = await db.select().from(events).where(and(eq(events.jobId, id), eq(events.kind, 'job.first_comment')))
    expect(recorded.map(event => event.detail)).toEqual([{ state: 'posted' }])

    advance(60_000)
    expect(await postFirstComments(context)).toEqual({ posted: 0, failed: 0, retried: 0 })
    expect(adapter.comments).toHaveLength(1)
  })

  it('sends a comment once when two passes run at the same time', async () => {
    await published()
    let second: Promise<unknown> | undefined
    adapter.duringComment = async () => {
      adapter.duringComment = async () => undefined
      second = postFirstComments(context)
      await second
    }
    await postFirstComments(context)
    await second
    expect(adapter.comments).toHaveLength(1)
  })

  it('posts nothing for a job without a first comment', async () => {
    const id = await published({})
    expect((await read(id)).receipt).not.toHaveProperty('firstComment')
    await postFirstComments(context)
    expect(adapter.comments).toHaveLength(0)
  })

  it('never sends an uncertain comment again, and settles a claim whose engine died as uncertain', async () => {
    const id = await published()
    adapter.commentOutcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'lost' }]
    expect(await postFirstComments(context)).toMatchObject({ failed: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'uncertain' })
    advance(60 * 60_000)
    await postFirstComments(context)
    expect(adapter.comments).toHaveLength(1)

    // A claim left `sending` (the engine stopped mid-request) is never sent again.
    const other = await published()
    const job = await read(other)
    await db.update(jobs).set({ receipt: { ...job.receipt!, firstComment: { state: 'sending', tries: 1, updatedAt: now.toISOString() } } }).where(eq(jobs.id, other))
    await postFirstComments(context)
    expect((await read(other)).receipt!.firstComment!.state).toBe('sending')
    advance(firstCommentStaleMs + 1)
    expect(await postFirstComments(context)).toMatchObject({ failed: 1 })
    expect((await read(other)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'uncertain' })
    expect(adapter.comments).toHaveLength(1)
  })

  it('tries again a comment that never reached the platform, three times at most, and leaves the post published', async () => {
    const id = await published()
    const limited = { kind: 'failed' as const, retryable: true, code: 'rate_limited', detail: 'slow down' }
    adapter.commentOutcomes = [limited, limited, limited]
    expect(await postFirstComments(context)).toMatchObject({ retried: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'pending', code: 'rate_limited', tries: 1 })
    // Not before its backoff.
    await postFirstComments(context)
    expect(adapter.comments).toHaveLength(1)
    for (let tries = 2; tries <= firstCommentMaxTries; tries++) {
      advance(10 * 60_000)
      await postFirstComments(context)
      expect(adapter.comments).toHaveLength(tries)
    }
    const job = await read(id)
    expect(job.state).toBe('published')
    expect(job.receipt!.firstComment).toMatchObject({ state: 'failed', code: 'rate_limited', tries: 3 })
  })

  it('fails a refused comment without touching the post', async () => {
    const id = await published()
    adapter.commentOutcomes = [{ kind: 'failed', retryable: false, code: 'missing_permission', detail: 'no', permission: 'pages_manage_engagement' }]
    await postFirstComments(context)
    const job = await read(id)
    expect(job.state).toBe('published')
    expect(job.lastError).toBeNull()
    expect(job.receipt!.firstComment).toMatchObject({ state: 'failed', code: 'missing_permission' })
  })

  it('holds the comment while publishing is paused, and gives it up after a day', async () => {
    const id = await published()
    const job = await read(id)
    await fixture.migrator.query('insert into publishing_controls (organization_id, paused) values ($1, true)', [job.organizationId])
    await postFirstComments(context)
    expect((await read(id)).receipt!.firstComment!.state).toBe('pending')
    advance(25 * 60 * 60_000)
    await postFirstComments(context)
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'too_late' })
    expect(adapter.comments).toHaveLength(0)
  })

  it('keeps a paused channel\'s due comments out of the batch, so an active one is posted', async () => {
    const paused = await connect()
    await setPublishing(context, org, false, [], 100)
    const pausedIds: string[] = []
    for (let i = 0; i < 10; i++) {
      const [job] = (await submitJobs(context, submission(paused.id, { firstComment: 'Primo commento' }))).jobs
      pausedIds.push(job!.id)
    }
    advance(60 * 60_000)
    for (let i = 0; i < 10; i++) await executeClaimed(context, (await claimNext(context))!)
    await setPublishing(context, org, false, [paused.id], 100)
    const activeId = await published()
    expect(adapter.comments).toHaveLength(0)
    expect(await postFirstComments(context)).toMatchObject({ posted: 1 })
    expect(adapter.comments).toHaveLength(1)
    expect((await read(activeId)).receipt!.firstComment!.state).toBe('posted')
    for (const id of pausedIds) expect((await read(id)).receipt!.firstComment!.state).toBe('pending')
  })

  it('gives up a first comment held past the week\'s lookback', async () => {
    const id = await published()
    await setPublishing(context, org, true, [])
    advance(8 * 24 * 60 * 60_000)
    expect(await postFirstComments(context)).toMatchObject({ posted: 0, failed: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'too_late' })
    expect(adapter.comments).toHaveLength(0)
  })

  it('posts a failed comment when a person asks again, even weeks later, and gives that up after a day too', async () => {
    const id = await published()
    await setPublishing(context, org, true, [])
    advance(20 * 24 * 60 * 60_000)
    await postFirstComments(context)
    await setPublishing(context, org, false, [])
    const retry = () => retryFollowUp(context, id, { organizationId: org, approvedByUserId: 'user-2', approvedAt: now.toISOString() })
    await retry()
    await setPublishing(context, org, true, [])
    advance(25 * 60 * 60_000)
    expect(await postFirstComments(context)).toMatchObject({ posted: 0, failed: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'too_late' })
    await setPublishing(context, org, false, [])
    expect(await retry()).toMatchObject({ job: { followUpRetry: false } })
    // A refusal that may pass keeps the new day through its tries.
    adapter.commentOutcomes = [{ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'slow down' }]
    expect(await postFirstComments(context)).toMatchObject({ retried: 1 })
    advance(10 * 60_000)
    expect(await postFirstComments(context)).toMatchObject({ posted: 1 })
    await retry()
    await postFirstComments(context)
    expect(adapter.comments).toHaveLength(2)
  })

  it('settles a stale sending claim past the week\'s lookback as uncertain', async () => {
    const id = await published()
    const job = await read(id)
    const old = new Date(now.getTime() - 8 * 24 * 60 * 60_000)
    await db.update(jobs).set({ publishAt: old,
      receipt: { ...job.receipt!, firstComment: { state: 'sending', tries: 1, updatedAt: old.toISOString() } } }).where(eq(jobs.id, id))
    expect(await postFirstComments(context)).toMatchObject({ posted: 0, failed: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'uncertain' })
    expect(adapter.comments).toHaveLength(0)
  })

  it('asks for the comment when reconcile finds the post, and gives it up when a person settles it days later', async () => {
    adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'lost' }]
    const id = await published()
    expect((await read(id)).state).toBe('uncertain')
    adapter.reconcileOutcome = { kind: 'published', externalId: 'found-1' }
    advance(20 * 60_000)
    await reconcileJob(context, org, id)
    expect((await read(id)).receipt).toMatchObject({ externalId: 'found-1', settledBy: 'reconcile', firstComment: { state: 'pending' } })
    await postFirstComments(context)
    expect(adapter.comments.map(comment => comment.postExternalId)).toEqual(['found-1'])

    adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'lost' }]
    const late = await published()
    advance(2 * 24 * 60 * 60_000)
    await resolveJob(context, late, { organizationId: org, outcome: 'published', externalId: 'by-hand', resolvedByUserId: 'user-1' })
    expect((await read(late)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'too_late' })
  })

  it('takes a story without text, needs text elsewhere, and checks a thread per post', async () => {
    const channel = await connect()
    await expect(submitJobs(context, submission(channel.id, { format: 'story' }, { content: '' }))).resolves.toMatchObject({ created: true })
    await expect(submitJobs(context, submission(channel.id, {}, { content: '' }))).rejects.toMatchObject({ code: 'content_required' })
    // The fake kind's whole-text limit is 100; a thread's posts are the adapter's to check.
    await expect(submitJobs(context, submission(channel.id, {}, { content: 'x'.repeat(150) }))).rejects.toMatchObject({ code: 'content_too_long' })
    await expect(submitJobs(context, submission(channel.id, { format: 'thread' }, { content: `${'x'.repeat(90)}\n---\n${'y'.repeat(90)}` })))
      .resolves.toMatchObject({ created: true })
  })

  it('keeps a story\'s numbers once the platform reports nothing more, and stops reading it', async () => {
    const id = await published({ format: 'story' })
    adapter.metricsResults = [{ values: { views: 40, reach: 30 }, unavailable: ['likes'] }]
    await collectDueMetrics(context)
    expect(adapter.metricsCalls[0]).toMatchObject({ format: 'story', publishedAt: (await read(id)).publishAt })
    advance(2 * 60 * 60_000)
    adapter.metricsResults = [{ values: {}, unavailable: ['views', 'reach', 'likes', 'shares'], final: true }]
    await collectDueMetrics(context)
    const [row] = await db.select().from(postMetrics).where(eq(postMetrics.jobId, id))
    expect(row!.values).toEqual({ views: 40, reach: 30 })
    expect(row!.unavailable).toEqual(['likes', 'shares'])
    expect(row!.nextCollectAt.getTime()).toBe((await read(id)).publishAt.getTime() + metricsWindowMs)
    advance(24 * 60 * 60_000)
    await collectDueMetrics(context)
    expect(adapter.metricsCalls).toHaveLength(2)
  })

  it('marks the channel for a new login when the platform refuses its token, and fails the comment', async () => {
    const id = await published()
    adapter.commentOutcomes = [{ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'HTTP 401 code 190', reauth: true, platformCode: 190 }]
    expect(await postFirstComments(context)).toMatchObject({ failed: 1 })
    const job = await read(id)
    expect(job.state).toBe('published')
    expect(job.receipt!.firstComment).toMatchObject({ state: 'failed', code: 'channel_inactive' })
    const [channel] = await db.select().from(channels).where(eq(channels.id, job.channelId))
    expect(channel!.status).toBe('needs_reauth')
    const flagged = await db.select().from(events).where(and(eq(events.channelId, job.channelId), eq(events.kind, 'channel.needs_reauth')))
    expect(flagged.map(event => event.detail)).toEqual([{ reason: 'first_comment_refused' }])
  })

  it('waits for a video to be processed, and tries a "not ready" refusal again only while it may still be processing', async () => {
    const id = await published({ format: 'reel', firstComment: 'Primo commento' })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'pending',
      notBefore: new Date(now.getTime() + firstCommentVideoDelayMs).toISOString(), processingUntil: new Date(now.getTime() + firstCommentVideoProcessingMs).toISOString() })
    await postFirstComments(context)
    expect(adapter.comments).toHaveLength(0)

    // Meta answers code 100 while it processes the video: tried again, within the same three tries.
    const notReady = { kind: 'failed' as const, retryable: false, code: 'rejected', detail: 'HTTP 400 code 100', platformCode: 100 }
    adapter.commentOutcomes = [notReady]
    advance(firstCommentVideoDelayMs)
    expect(await postFirstComments(context)).toMatchObject({ retried: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'pending', code: 'rejected', tries: 1 })
    advance(firstCommentVideoDelayMs)
    expect(await postFirstComments(context)).toMatchObject({ posted: 1 })
    expect((await read(id)).receipt!.firstComment).toMatchObject({ state: 'posted', tries: 2 })

    // Past the processing window the same refusal is final.
    const late = await published({ format: 'video', firstComment: 'Primo commento' })
    advance(firstCommentVideoProcessingMs + 1)
    adapter.commentOutcomes = [notReady]
    expect(await postFirstComments(context)).toMatchObject({ failed: 1 })
    expect((await read(late)).receipt!.firstComment).toMatchObject({ state: 'failed', code: 'rejected', tries: 1 })
  })

  it('waits for a carousel that holds a video, and not for one of images or a post without format', async () => {
    const clip = await storeMedia(context, org, 'clip.mp4', 'video/mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), randomBytes(64)]))
    const photo = await storeMedia(context, org, 'a.png', 'image/png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(32)]))
    const mixed = await published({ format: 'carousel', firstComment: 'Primo' }, [photo.id, clip.id])
    expect((await read(mixed)).receipt!.firstComment).toHaveProperty('processingUntil')
    const images = await published({ format: 'carousel', firstComment: 'Primo' }, [photo.id, photo.id])
    expect((await read(images)).receipt!.firstComment).not.toHaveProperty('notBefore')
    // Without a format, an MP4 is published as a video (an Instagram reel).
    const inferred = await published({ firstComment: 'Primo' }, [clip.id])
    expect((await read(inferred)).receipt!.firstComment).toHaveProperty('notBefore')
  })
})
