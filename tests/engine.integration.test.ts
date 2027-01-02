import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectChoice, disableChannel, finishConnect, importChannel, listChannels, setPublishing, startConnect } from '../src/channels.js'
import { channelAccessToken, readCredential, refreshIdleCredentials } from '../src/credentials.js'
import { resolveProviderApp, type EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channelActivity, webhookDeliveries, webhooks, type WebhookEventType, attempts, browserAccounts, channelCredentials, channelMetrics, channelMetricSamples, channels, controlEvents, events, jobs, media, mediaChunks, postMetrics, postMetricDays, postMetricSamples,
  postResponses, providerApps, responseChecks } from '../src/db/schema.js'
import * as schema from '../src/db/schema.js'
import { cancelJobs, checkPostForChannels, listJobAttempts, listJobs, payloadHash, reconcileJob, resolveJob, restoreJobs, retryJob, submitJobs, type SubmitInput } from '../src/jobs/service.js'
import { autoReconcileJobs, maxAutoReconciles } from '../src/jobs/auto-reconcile.js'
import { claimNext, executeClaimed, interrupted, lastStartMs, markSent, maxAttempts, requeueUnsent, settleAttempt, sweep, Worker } from '../src/jobs/worker.js'
import { enableControlEvents } from '../src/control-events.js'
import { pauseForRateLimit } from '../src/pause.js'
import { EngineError } from '../src/errors.js'
import { publishingHealth } from '../src/jobs/health.js'
import { AttemptClosedError, PostGone } from '../src/platforms/types.js'
import { checkVideo } from '../src/platforms/video.js'
import { keepMedia, listMedia, maxAudioBytes, maxDocumentBytes, maxImageBytes, mediaChunkBytes, mediaFileBytes, mediaSignature, publicMediaKey, readMedia, sniffMedia, storeMedia } from '../src/media.js'
import { collectDueMetrics, nextDay, readMetricDays, readMetricHistory, readMetrics } from '../src/metrics.js'
import { listDeletedPosts } from '../src/post-deletion.js'
import {
  RateLimited, ReauthRequired, type AccountActivityInput, type AccountActivityResult, type AccountMetricsInput, type AccountMetricsResult, type ChannelCredential, type ConnectedAccount, type MediaInfo, type MetricsInput,
  type MetricsResult, type PlatformAdapter, type PlatformResponse, type PublishInput, type PublishOutcome, type ReconcileOutcome, type ResponsesInput, type ResponsesResult,
} from '../src/platforms/types.js'
import { CallBudget, maxShareDeferrals, pacificDay, shareRetryDelayMs } from '../src/budget.js'
import { collectDueChannelMetrics, readChannelMetrics } from '../src/channel-metrics.js'
import { createEngineApp, submitSchema } from '../src/http/app.js'
import { collectDueResponses, readResponses, watchResponses } from '../src/responses.js'
import { notifyMeta } from '../src/conversations.js'
import { checkDueTokens } from '../src/token-check.js'
import { applyRetention } from '../src/retention.js'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from 'h3/node'
import { openSecret, runnerKeyPair } from '../src/crypto/sealed.js'
import { checkBrowserLogin, linkBrowserChannel, listBrowserAccounts, putBrowserAccount } from '../src/vault.js'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { GoogleBusinessAdapter } from '../src/platforms/google-business/adapter.js'
import { LinkedInAdapter, withBrowser as linkedInWithBrowser } from '../src/platforms/linkedin/adapter.js'
import { ThreadsAdapter, withBrowser } from '../src/platforms/threads/adapter.js'
import { postgresFixture } from './fixtures/postgres.js'
import { mov, movPlace, mp4 } from './fixtures/mp4.js'
import { createWebhook, deleteWebhook, deliverDueWebhooks, deliveryRetryDelaysMs, listDeliveries, listWebhooks, maxDeliveryAttempts, redeliver,
  rotateWebhookSecret, testWebhook, updateWebhook } from '../src/webhooks.js'
import { signWebhook, type WebhookRequest, type WebhookResult } from '../src/webhook-sender.js'
import { createHmac } from 'node:crypto'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(32)])

class FakeAdapter implements PlatformAdapter {
  readonly platform = 'meta' as const
  accounts: ConnectedAccount[] = []
  outcomes: PublishOutcome[] = []
  published: PublishInput[] = []
  reconcileOutcome: ReconcileOutcome = { kind: 'not_found' }
  validated: MediaInfo[][] = []
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  /** Thrown by `finishConnect` instead of answering, e.g. a platform limit that refused the channel lookup. */
  connectError: Error | undefined
  async finishConnect() {
    if (this.connectError) throw this.connectError
    return this.accounts
  }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings(_kind: unknown, settings: Record<string, unknown>, media: MediaInfo[]) {
    if ('bad' in settings) throw new Error('bad settings')
    this.validated.push(media)
  }
  /** Runs before the visible request, e.g. to hold the publish while a test stops the worker. */
  beforeVisible: (input: PublishInput) => Promise<void> = async () => undefined
  async publish(_app: unknown, input: PublishInput) {
    this.published.push(input)
    await this.beforeVisible(input)
    await input.beforeVisible?.()
    return this.outcomes.shift() ?? { kind: 'published' as const, externalId: `post-${this.published.length}` }
  }
  /** Thrown by `reconcile` instead of answering, e.g. a platform limit that refused the read. */
  reconcileError: Error | undefined
  async reconcile() {
    if (this.reconcileError) throw this.reconcileError
    return this.reconcileOutcome
  }
  metricsCalls: MetricsInput[] = []
  metricsWith: (input: MetricsInput) => Promise<MetricsResult> = async () => ({ values: { likes: 3, comments: 1, views: 40 }, unavailable: ['reach'] })
  async metrics(_app: unknown, input: MetricsInput) {
    this.metricsCalls.push(input)
    return this.metricsWith(input)
  }
  accountCalls: AccountMetricsInput[] = []
  accountWith: (input: AccountMetricsInput) => Promise<AccountMetricsResult> = async () => ({ values: { followers: 120, views: 40 }, unavailable: ['reach'] })
  async accountMetrics(_app: unknown, input: AccountMetricsInput) {
    this.accountCalls.push(input)
    return this.accountWith(input)
  }
  responseCalls: ResponsesInput[] = []
  responsesWith: (input: ResponsesInput) => Promise<ResponsesResult> = async () => ({ kind: 'ok', responses: [] })
  async responses(_app: unknown, input: ResponsesInput) {
    this.responseCalls.push(input)
    return this.responsesWith(input)
  }
  activityCalls: AccountActivityInput[] = []
  activityWith: (input: AccountActivityInput) => Promise<AccountActivityResult> = async () => ({ profile: { name: 'Bottega', username: 'bottega', description: null,
    website: null, category: null, pictureUrl: null }, posts: [] })
  async accountActivity(_app: unknown, input: AccountActivityInput) {
    this.activityCalls.push(input)
    return this.activityWith(input)
  }
  checks: string[] = []
  checkWith: () => Promise<void> = async () => undefined
  async checkCredential(_app: unknown, input: { channel: { id: string }, token: string }) {
    this.checks.push(input.channel.id)
    return this.checkWith()
  }
  keepAlive = false
  refreshes: ChannelCredential[] = []
  refreshWith: () => Promise<ChannelCredential> = async () => ({ accessToken: `renewed-${this.refreshes.length}`, expiresAt: new Date('2030-01-01T12:00:00Z') })
  async refreshCredential(_app: unknown, credential: ChannelCredential) {
    this.refreshes.push(credential)
    return this.refreshWith()
  }
}

describe.skipIf(!required)('engine on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let adapter: FakeAdapter
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values([
      { id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' },
      { id: 'meta-tenant', platform: 'meta', externalAppId: '222', ownerKind: 'tenant', ownerOrganizationId: 'tenant-owner', secretRef: 'meta-tenant' },
    ])
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    // Every test starts with no jobs, so the clock can restart each time.
    await fixture.migrator.query('truncate post_imports, telegram_comments, telegram_posts, brand_day_rollups, mentions, mention_checks, learned_answers, inbound_drafts, control_events, answering_settings, outgoing_message_cancellations, outgoing_messages, direct_messages, conversations, conversation_checks, channel_activity, webhook_deliveries, webhooks, replies, reply_cancellations, post_metric_days, post_metric_samples, channel_metric_samples, channel_metrics, post_responses, response_checks, post_metrics, attempts, jobs, events, media_chunks, media, oauth_states, channel_credentials, whatsapp_link_keys, channels, publishing_controls, browser_pacing, browser_accounts')
    adapter = new FakeAdapter()
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['meta', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret'], ['meta-tenant', 'tenant-secret']]), now: () => now }
  })

  async function connect(names = ['Bottega']) {
    adapter.accounts = names.map(name => ({ kind: 'facebook_page', externalId: `${name}-${randomUUID()}`, name, token: `token-${name}-secret`, tokenExpiresAt: null }))
    const { state } = await startConnect(context, org, 'meta-agency')
    return (await finishConnect(context, org, state, 'code')).channels
  }

  function submission(channelIds: string[], overrides: Partial<SubmitInput> = {}): SubmitInput {
    return { organizationId: org, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + 60 * 60_000).toISOString(), content: 'Ciao Brescia', mediaIds: [],
      channels: channelIds.map(channelId => ({ channelId, settings: {} })), ...overrides }
  }

  async function runDue() {
    const claimed = await claimNext(context)
    return claimed ? executeClaimed(context, claimed) : null
  }

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  it('applies migrations with separate roles and keeps the event log append-only', async () => {
    await expect(fixture.runtime.query('update events set kind = kind')).rejects.toThrow(/permission denied/)
    await expect(fixture.runtime.query('delete from events')).rejects.toThrow(/permission denied/)
    await expect(fixture.runtime.query('create table intruder (id int)')).rejects.toThrow(/permission denied/)
  })

  describe('connect', () => {
    it('stores channels with encrypted tokens and never returns them', async () => {
      const connected = await connect()
      expect(connected).toHaveLength(1)
      expect(JSON.stringify(connected)).not.toContain('secret')
      const [credential] = await db.select().from(channelCredentials).where(eq(channelCredentials.channelId, connected[0]!.id))
      expect(credential!.ciphertext.includes(Buffer.from('token-Bottega-secret'))).toBe(false)
    })

    it('uses each state once, only for its tenant and before expiry', async () => {
      adapter.accounts = [{ kind: 'facebook_page', externalId: `Bottega-${randomUUID()}`, name: 'Bottega', token: 'token-Bottega-secret', tokenExpiresAt: null }]
      const first = await startConnect(context, org, 'meta-agency')
      await expect(finishConnect(context, 'other-org', first.state, 'code')).rejects.toMatchObject({ code: 'invalid_state' })
      await finishConnect(context, org, first.state, 'code')
      await expect(finishConnect(context, org, first.state, 'code')).rejects.toMatchObject({ code: 'invalid_state' })
      const second = await startConnect(context, org, 'meta-agency')
      advance(11 * 60_000)
      await expect(finishConnect(context, org, second.state, 'code')).rejects.toMatchObject({ code: 'invalid_state' })
    })

    it('asks for a new authorization, saying nothing was saved, when the connect fails after the state and code were spent', async () => {
      // YouTube's daily share refusing the lookup goes through the real share in tests/youtube-budget.integration.test.ts; here, any platform's limit and any other failure.
      const token = 'engine-token'
      const server = createServer(toNodeHandler(createEngineApp(context, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const finish = async (state: string) => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/connect/finish`, { method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ organizationId: org, state, code: 'code' }) })
        return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() as Record<string, unknown> }
      }
      try {
        // A limit that names its end: Retry-After until then.
        const until = new Date(now.getTime() + 2 * 60 * 60_000)
        adapter.connectError = new RateLimited('used up', 'app', until)
        const first = await startConnect(context, org, 'meta-agency')
        const limited = await finish(first.state)
        expect(limited).toMatchObject({ status: 429, body: { error: 'rate_limited', message: expect.stringContaining(`nothing was saved. Start the connection again after ${until.toISOString()}`),
          detail: { restart: true, until: until.toISOString() } } })
        expect(limited.retryAfter).toBe('7200')
        // The same callback cannot work again: its state is spent, as the answer said.
        adapter.connectError = undefined
        expect(await finish(first.state)).toMatchObject({ status: 400, body: { error: 'invalid_state' } })

        // A limit whose end passed while the request waited has started over: start again at once.
        adapter.connectError = new RateLimited('used up', 'app', new Date(now.getTime() - 20_000))
        const passed = await finish((await startConnect(context, org, 'meta-agency')).state)
        expect(passed).toMatchObject({ status: 429, retryAfter: '1', body: { error: 'rate_limited', detail: { restart: true } } })
        expect(passed.body.detail).not.toHaveProperty('until')

        // A limit with no end: the usual hour.
        adapter.connectError = new RateLimited('slow down')
        expect(await finish((await startConnect(context, org, 'meta-agency')).state)).toMatchObject({ status: 429, retryAfter: '3600',
          body: { error: 'rate_limited', detail: { restart: true } } })

        // Anything else after the state was spent (the platform unreachable, a database outage): a 4xx that says to start again, never a bare 500.
        adapter.connectError = new Error('connect ECONNRESET')
        expect(await finish((await startConnect(context, org, 'meta-agency')).state)).toMatchObject({ status: 409, retryAfter: null,
          body: { error: 'connect_not_saved', message: expect.stringContaining('nothing was saved; start the connection again'), detail: { restart: true } } })
        // An engine refusal keeps its status, code and detail, and says to start again too.
        adapter.connectError = new EngineError(400, 'no_whatsapp_account', 'No WhatsApp Business account was granted', { hint: 'login' })
        expect(await finish((await startConnect(context, org, 'meta-agency')).state)).toMatchObject({ status: 400, body: { error: 'no_whatsapp_account',
          message: 'No WhatsApp Business account was granted. Nothing was saved; start the connection again', detail: { hint: 'login', restart: true } } })
        // A grant that names no channel stores nothing: a 200 with an empty list and saved: false. Its state is spent all the same.
        adapter.connectError = undefined
        adapter.accounts = []
        const empty = (await startConnect(context, org, 'meta-agency')).state
        expect(await finish(empty)).toEqual({ status: 200, retryAfter: null, body: { channels: [], saved: false } })
        expect(await listChannels(context, org)).toEqual([])
        expect(await finish(empty)).toMatchObject({ status: 400, body: { error: 'invalid_state' } })

        // A new authorization connects once the platform allows it.
        adapter.connectError = undefined
        adapter.accounts = [{ kind: 'facebook_page', externalId: `Bottega-${randomUUID()}`, name: 'Bottega', token: 'token-Bottega-secret', tokenExpiresAt: null }]
        expect(await finish((await startConnect(context, org, 'meta-agency')).state)).toMatchObject({ status: 200, body: { channels: [{ name: 'Bottega' }], saved: true } })
      } finally {
        server.close()
      }
    })

    it('says the connection was saved, and to reload the list rather than start again, when its channels cannot be read back after the commit', async () => {
      // The database connection drops once the channels have committed: the read that lists them fails.
      let committed = false
      const dropping = new Proxy(db, { get(target, property) {
        if (property === 'transaction') {
          return async (...args: unknown[]) => {
            const result: unknown = await Reflect.apply(target.transaction, target, args)
            committed = true
            return result
          }
        }
        if (property === 'select' && committed) return () => { throw new Error('Connection terminated unexpectedly') }
        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      } })
      const token = 'engine-token'
      const server = createServer(toNodeHandler(createEngineApp({ ...context, db: dropping }, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        adapter.accounts = [{ kind: 'facebook_page', externalId: `Bottega-${randomUUID()}`, name: 'Bottega', token: 'token-Bottega-secret', tokenExpiresAt: null }]
        const { state } = await startConnect(context, org, 'meta-agency')
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/connect/finish`, { method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ organizationId: org, state, code: 'code' }) })
        expect(committed).toBe(true)
        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBeNull()
        expect(await response.json()).toEqual({ error: 'connect_saved_reload',
          message: 'The connection was saved, but its channels could not be read back; reload the channel list', detail: { saved: true, restart: false } })
        // The connection stands: reloading the list shows the channel, active, with its grant, and no new authorization is needed.
        const [channel] = await listChannels(context, org)
        expect(channel).toMatchObject({ name: 'Bottega', status: 'active' })
        expect(await readCredential(context, db, channel!.id)).toMatchObject({ accessToken: 'token-Bottega-secret' })
        expect(await db.select().from(schema.oauthStates).where(eq(schema.oauthStates.organizationId, org))).toHaveLength(1)
      } finally {
        server.close()
      }
    })

    it('says the connection may be saved, and to reload the list before connecting again, when its commit gets no answer', async () => {
      // The server commits, and the answer to COMMIT is lost: the transaction's promise rejects after every statement ran.
      let commits = 0
      const lost = new Proxy(db, { get(target, property) {
        if (property === 'transaction') {
          return async (...args: unknown[]) => {
            await Reflect.apply(target.transaction, target, args)
            commits++
            throw new Error('Connection terminated unexpectedly')
          }
        }
        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      } })
      const token = 'engine-token'
      const server = createServer(toNodeHandler(createEngineApp({ ...context, db: lost }, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        adapter.accounts = [{ kind: 'facebook_page', externalId: `Bottega-${randomUUID()}`, name: 'Bottega', token: 'token-Bottega-secret', tokenExpiresAt: null }]
        const { state } = await startConnect(context, org, 'meta-agency')
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/connect/finish`, { method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ organizationId: org, state, code: 'code' }) })
        expect(commits).toBe(1)
        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBeNull()
        // Never "nothing was saved, start again": the outcome is unknown.
        expect(await response.json()).toEqual({ error: 'connect_saved_reload',
          message: 'The connection may have been saved, but its commit got no answer; reload the channel list before connecting again',
          detail: { saved: 'unknown', restart: false } })
        // Here it was saved: the reloaded list shows the channel, with its grant.
        const [channel] = await listChannels(context, org)
        expect(channel).toMatchObject({ name: 'Bottega', status: 'active' })
        expect(await readCredential(context, db, channel!.id)).toMatchObject({ accessToken: 'token-Bottega-secret' })
      } finally {
        server.close()
      }
    })

    it('hides tenant-owned apps from other tenants', async () => {
      await expect(startConnect(context, org, 'meta-tenant')).rejects.toMatchObject({ code: 'not_found' })
    })

    it('reactivates and updates a channel on reconnect', async () => {
      const [channel] = await connect()
      await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel!.id))
      adapter.accounts = [{ ...adapter.accounts[0]!, name: 'Studio Esempio', token: 'fresh-token' }]
      const { state } = await startConnect(context, org, 'meta-agency')
      const [again] = (await finishConnect(context, org, state, 'code')).channels
      expect(again).toMatchObject({ id: channel!.id, name: 'Studio Esempio', status: 'active' })
    })
  })

  describe('submit', () => {
    it('creates one queued job per channel and is idempotent', async () => {
      const ids = (await connect(['A', 'B'])).map(channel => channel.id)
      const input = submission(ids)
      const first = await submitJobs(context, input)
      expect(first.created).toBe(true)
      expect(first.jobs.map(job => job.state)).toEqual(['queued', 'queued'])
      const again = await submitJobs(context, input)
      expect(again.created).toBe(false)
      expect(again.jobs.map(job => job.id).sort()).toEqual(first.jobs.map(job => job.id).sort())
      await expect(submitJobs(context, { ...input, content: 'Changed' })).rejects.toMatchObject({ code: 'revision_conflict' })
      await expect(submitJobs(context, { ...input, channels: input.channels.slice(0, 1) })).rejects.toMatchObject({ code: 'revision_conflict' })
    })

    it('hands each photo over with its description, which the check hash covers', async () => {
      const [channel] = await connect(['A'])
      const photo = await storeMedia(context, org, 'a.png', 'image/png', png)
      const input = submission([channel!.id], { mediaIds: [photo.id], mediaDescriptions: { [photo.id]: 'Il banco del pane' } })
      const { jobs: [job] } = await submitJobs(context, input)
      const [row] = await context.db.select().from(jobs).where(eq(jobs.id, job!.id))
      expect(row!.payload.mediaDescriptions).toEqual({ [photo.id]: 'Il banco del pane' })
      expect((await submitJobs(context, input)).created).toBe(false)
      await expect(submitJobs(context, { ...input, mediaDescriptions: { [photo.id]: 'Altro' } })).rejects.toMatchObject({ code: 'revision_conflict' })
      advance(60 * 60_000)
      await runDue()
      expect(adapter.published[0]!.media[0]!.description).toBe('Il banco del pane')
      // None is the same as before descriptions were there.
      const plain = submission([channel!.id], { postId: 'plain', mediaIds: [photo.id] })
      await submitJobs(context, plain)
      expect((await submitJobs(context, { ...plain, mediaDescriptions: {} })).created).toBe(false)
      expect(submitSchema.safeParse(input).success).toBe(true)
      expect(submitSchema.safeParse({ ...input, mediaDescriptions: { [randomUUID()]: 'Altro' } }).success).toBe(false)
    })

    it('publishes the content a channel was given instead of the post content', async () => {
      const [a, b] = (await connect(['A', 'B'])).map(channel => channel.id)
      const input = submission([a!, b!], { channels: [{ channelId: a!, settings: {} }, { channelId: b!, settings: {}, content: 'Solo per B' }] })
      const created = await submitJobs(context, input)
      const rows = await context.db.select().from(jobs).where(inArray(jobs.id, created.jobs.map(job => job.id)))
      expect(rows.find(row => row.channelId === a)!.payload.content).toBe('Ciao Brescia')
      expect(rows.find(row => row.channelId === b)!.payload.content).toBe('Solo per B')
      // The check hash covers each channel's own text.
      expect(rows.find(row => row.channelId === a)!.payloadHash)
        .toBe(payloadHash({ content: 'Ciao Brescia', mediaIds: [], publishAt: input.publishAt, settings: {} }))
      expect(rows.find(row => row.channelId === b)!.payloadHash)
        .toBe(payloadHash({ content: 'Solo per B', mediaIds: [], publishAt: input.publishAt, settings: {} }))
      expect((await submitJobs(context, input)).created).toBe(false)
      await expect(submitJobs(context, { ...input, channels: [input.channels[0]!, { channelId: b!, settings: {}, content: 'Altro' }] }))
        .rejects.toMatchObject({ code: 'revision_conflict' })
      await expect(submitJobs(context, { ...input, channels: [input.channels[0]!, { channelId: b!, settings: {} }] }))
        .rejects.toMatchObject({ code: 'revision_conflict' })
      // Only the channel's own text is held to its limit.
      await expect(submitJobs(context, submission([a!], { channels: [{ channelId: a!, settings: {}, content: 'x'.repeat(101) }] })))
        .rejects.toMatchObject({ code: 'content_too_long', detail: { channelId: a, length: 101, maxLength: 100, lengthUnit: 'characters' } })
      // What the platform's own checks refuse names the channel too, and nothing is created on either.
      const refusal = vi.spyOn(adapter, 'validateSettings').mockImplementationOnce(() => undefined).mockImplementationOnce(() => checkVideo({ id: randomUUID(), mimeType: 'video/mp4', sizeBytes: 1, width: null, height: null, durationMs: 61_000 },
        { platform: 'Fake', maxBytes: 10, maxMs: 60_000, videoCodecs: new Set() }))
      const both = submission([a!, b!])
      await expect(submitJobs(context, both)).rejects.toMatchObject({ status: 400, code: 'video_too_long', detail: { channelId: expect.any(String) as string, maxMs: 60_000 } })
      refusal.mockRestore()
      expect(await db.select().from(jobs).where(eq(jobs.postId, both.postId))).toHaveLength(0)
      // The same is told while the post is being written, for every channel, and creates nothing.
      const written = { organizationId: both.organizationId, content: 'x'.repeat(101), mediaIds: [], channels: [{ channelId: a!, settings: {} }, { channelId: b!, settings: {}, content: 'corto' }] }
      expect(await checkPostForChannels(context, written)).toEqual({ refusals: [{ channelId: a, error: 'content_too_long', message: expect.any(String) as string,
        detail: { channelId: a, length: 101, maxLength: 100, lengthUnit: 'characters' } }] })
      expect(await checkPostForChannels(context, { ...written, content: 'corto' })).toEqual({ refusals: [] })
      await setPublishing(context, both.organizationId, true, [])
      expect(await checkPostForChannels(context, { ...written, content: '' })).toMatchObject({ refusals: [{ channelId: a, error: 'content_required' }] })
      await setPublishing(context, both.organizationId, false, [])
      await expect(checkPostForChannels(context, { ...written, organizationId: 'someone-else' })).rejects.toMatchObject({ status: 404 })
      await expect(checkPostForChannels(context, { ...written, mediaIds: [randomUUID()] })).rejects.toMatchObject({ status: 404 })
      const long = submission([a!, b!], { content: 'x'.repeat(101), channels: [{ channelId: a!, settings: {}, content: 'corto' }, { channelId: b!, settings: {}, content: 'corto' }] })
      expect((await submitJobs(context, long)).created).toBe(true)
      advance(60 * 60_000)
      for (let index = 0; index < 4; index++) await runDue()
      expect(adapter.published.map(item => item.content).sort()).toEqual(['Ciao Brescia', 'Solo per B', 'corto', 'corto'])
    })

    it('returns the existing jobs for a resubmission even after publishAt has passed', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(2 * 60 * 60_000)
      expect((await submitJobs(context, input)).created).toBe(false)
    })

    it('rejects foreign channels, paused tenants, short lead times and invalid content', async () => {
      const [channel] = await connect()
      const foreign = await submitJobs(context, submission([channel!.id], { organizationId: 'someone-else' })).catch(error => error)
      expect(foreign).toMatchObject({ code: 'not_found' })
      await expect(submitJobs(context, submission([channel!.id], { publishAt: new Date(now.getTime() + 60_000).toISOString() }))).rejects.toMatchObject({ code: 'publish_at_too_soon' })
      await expect(submitJobs(context, submission([channel!.id], { content: 'x'.repeat(101) }))).rejects.toMatchObject({ code: 'content_too_long' })
      await expect(submitJobs(context, submission([channel!.id], { mediaIds: [randomUUID()] }))).rejects.toMatchObject({ code: 'not_found' })
      await setPublishing(context, org, false, [channel!.id])
      await expect(submitJobs(context, submission([channel!.id]))).rejects.toMatchObject({ code: 'paused' })
      await setPublishing(context, org, true, [])
      await expect(submitJobs(context, submission([channel!.id]))).rejects.toMatchObject({ code: 'paused' })
    })

    it('enforces the daily limit per channel, ignoring cancelled jobs', async () => {
      const [channel] = await connect()
      await setPublishing(context, org, false, [], 2)
      const first = submission([channel!.id])
      await submitJobs(context, first)
      await submitJobs(context, submission([channel!.id]))
      await expect(submitJobs(context, submission([channel!.id]))).rejects.toMatchObject({ code: 'daily_limit' })
      await cancelJobs(context, org, first.postId, 1)
      await submitJobs(context, submission([channel!.id]))
      // Another day has its own budget.
      await submitJobs(context, submission([channel!.id], { publishAt: new Date(now.getTime() + 26 * 60 * 60_000).toISOString() }))
    })

    // 04:30Z is 05:30 on 2 January in Rome and 23:30 on 1 January in New York.
    it.each([
      // zone set, then whether the second post falls on the first one's day
      { timeZone: undefined, at2330Z: false, at0530Z: true },
      { timeZone: 'Europe/Rome', at2330Z: false, at0530Z: true },
      { timeZone: 'America/New_York', at2330Z: true, at0530Z: false },
    ])('counts the daily limit on the day of $timeZone', async ({ timeZone, at2330Z, at0530Z }) => {
      const [channel] = await connect()
      expect(await setPublishing(context, org, false, [], 1, timeZone)).toMatchObject({ timeZone: timeZone ?? 'Europe/Rome' })
      const at = (publishAt: string) => submitJobs(context, submission([channel!.id], { publishAt }))
      for (const [first, second, sameDay] of [['2030-01-01T22:30:00Z', '2030-01-01T23:30:00Z', at2330Z], ['2030-01-05T04:30:00Z', '2030-01-05T05:30:00Z', at0530Z]] as const) {
        await at(first)
        if (sameDay) await expect(at(second)).rejects.toMatchObject({ code: 'daily_limit' })
        else await expect(at(second)).resolves.toMatchObject({ created: true })
      }
    })

    // The clocks change inside these days, so they last 23 or 25 hours.
    it.each([
      { timeZone: 'Europe/Rome', start: '2030-03-30T23:00:00Z', end: '2030-03-31T22:00:00Z', hours: 23 },
      { timeZone: 'Europe/Rome', start: '2030-10-26T22:00:00Z', end: '2030-10-27T23:00:00Z', hours: 25 },
      { timeZone: 'America/New_York', start: '2030-03-10T05:00:00Z', end: '2030-03-11T04:00:00Z', hours: 23 },
    ])('counts a $hours-hour day in $timeZone from midnight to midnight', async ({ timeZone, start, end, hours }) => {
      expect((Date.parse(end) - Date.parse(start)) / 3_600_000).toBe(hours)
      const [channel] = await connect()
      await setPublishing(context, org, false, [], 1, timeZone)
      const at = (ms: number) => submitJobs(context, submission([channel!.id], { publishAt: new Date(ms).toISOString() }))
      await at(Date.parse(start))
      await expect(at(Date.parse(end) - 60_000)).rejects.toMatchObject({ code: 'daily_limit' })
      await expect(at(Date.parse(start) - 60_000)).resolves.toMatchObject({ created: true })
      await expect(at(Date.parse(end))).resolves.toMatchObject({ created: true })
    })

    it('keeps the stored time zone when none is sent and refuses names that are not IANA zones', async () => {
      await setPublishing(context, org, false, [], 3, 'America/New_York')
      expect(await setPublishing(context, org, true, [])).toMatchObject({ maxPostsPerChannelPerDay: 3, timeZone: 'America/New_York' })
      for (const timeZone of ['Europe/Brescia', '+01:00', 'europe/rome', 'localtime']) {
        await expect(setPublishing(context, org, false, [], 3, timeZone)).rejects.toMatchObject({ status: 400, code: 'invalid_time_zone' })
      }
      expect(await setPublishing(context, org, false, [])).toMatchObject({ timeZone: 'America/New_York' })

      const token = 'engine-token'
      const server = createServer(toNodeHandler(createEngineApp(context, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const put = async (body: Record<string, unknown>) => {
        const result = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tenants/${org}/publishing`,
          { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
        return { status: result.status, body: await result.json() as Record<string, unknown> }
      }
      try {
        expect(await put({ paused: false, pausedChannelIds: [], timeZone: 'Asia/Tokyo' })).toMatchObject({ status: 200, body: { timeZone: 'Asia/Tokyo' } })
        expect(await put({ paused: false, pausedChannelIds: [], timeZone: 'Mars/Olympus' })).toMatchObject({ status: 400, body: { error: 'invalid_time_zone' } })
      } finally {
        server.close()
      }
    })

    it('refuses a new time zone while a job is unsettled, and takes other changes', async () => {
      const [channel] = await connect()
      expect(await setPublishing(context, org, false, [], 1, 'Europe/Rome')).toMatchObject({ timeZone: 'Europe/Rome' })
      // Both fit in Rome, on two days; in New York they would share 1 January.
      const inputs = ['2030-01-01T22:30:00Z', '2030-01-01T23:30:00Z'].map(publishAt => submission([channel!.id], { publishAt }))
      for (const input of inputs) await submitJobs(context, input)

      const refused = { status: 409, code: 'time_zone_has_queued_jobs' }
      await expect(setPublishing(context, org, true, [], 5, 'America/New_York')).rejects.toMatchObject(refused)
      expect(await setPublishing(context, org, false, [], 1, 'Europe/Rome')).toMatchObject({ timeZone: 'Europe/Rome' })
      expect(await setPublishing(context, org, true, [], 2)).toMatchObject({ paused: true, maxPostsPerChannelPerDay: 2, timeZone: 'Europe/Rome' })
      for (const state of ['running', 'uncertain'] as const) {
        await context.db.update(jobs).set({ state }).where(eq(jobs.organizationId, org))
        await expect(setPublishing(context, org, false, [], 2, 'America/New_York')).rejects.toMatchObject(refused)
      }
      expect(await setPublishing(context, org, false, [])).toMatchObject({ timeZone: 'Europe/Rome' })

      await context.db.update(jobs).set({ state: 'queued' }).where(eq(jobs.organizationId, org))
      for (const input of inputs) await cancelJobs(context, org, input.postId, 1)
      expect(await setPublishing(context, org, false, [], 2, 'America/New_York')).toMatchObject({ timeZone: 'America/New_York' })
    })

    it('refuses media owned by another tenant', async () => {
      const [channel] = await connect()
      const foreign = await storeMedia(context, 'another-org', 'a.png', 'image/png', png)
      await expect(submitJobs(context, submission([channel!.id], { mediaIds: [foreign.id] }))).rejects.toMatchObject({ code: 'not_found' })
    })
  })

  describe('media', () => {
    const mp4Head = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')])
    async function* pieces(...values: Buffer[]) { yield* values }

    it('leaves the files the control plane still needs, until the time it said', async () => {
      const day = 86_400_000
      const later = (days: number) => new Date(now.getTime() + days * day)
      const file = async () => {
        const stored = await storeMedia(context, org, 'a.png', 'image/png', png)
        await db.update(media).set({ createdAt: later(-40) }).where(eq(media.id, stored.id))
        return stored.id
      }
      const [draft, forgotten] = [await file(), await file()]
      const gone = randomUUID()
      expect(await keepMedia(context, org, [draft, draft, gone], later(7))).toEqual({ missing: [gone] })
      // An earlier date does not shorten it, and another tenant cannot touch it.
      await keepMedia(context, org, [draft], later(1))
      expect(await keepMedia(context, 'another-org', [forgotten], later(7))).toEqual({ missing: [forgotten] })
      for (const until of [now, later(32)]) await expect(keepMedia(context, org, [draft], until)).rejects.toMatchObject({ status: 400, code: 'invalid_until' })
      expect((await listMedia(db, org, [forgotten, gone, draft])).media.map(file => file.id)).toEqual([forgotten, draft])
      expect(await listMedia(db, 'another-org', [draft])).toEqual({ media: [] })
      expect(await applyRetention({ ...context, now: () => later(6) })).toMatchObject({ media: 1 })
      expect(await listMedia(db, org, [forgotten, draft])).toEqual({ media: [{ id: draft, name: 'a.png', mimeType: 'image/png', sizeBytes: png.length, width: null, height: null, durationMs: null }] })
      expect((await db.select({ id: media.id }).from(media)).map(row => row.id)).toEqual([draft])
      expect(await applyRetention({ ...context, now: () => later(8) })).toMatchObject({ media: 1 })
      expect(await db.select().from(media)).toEqual([])
    })

    it('deletes media no open or recent job names, keeps the rest, and caps what a tenant stores', async () => {
      const [channel] = await connect()
      const day = 86_400_000
      const store = async (ageMs: number) => {
        const stored = await storeMedia(context, org, 'a.png', 'image/png', png)
        await db.update(media).set({ createdAt: new Date(now.getTime() - ageMs) }).where(eq(media.id, stored.id))
        return stored.id
      }
      const unused = await store(8 * day)
      const fresh = await store(1 * day)
      const queued = await store(60 * day)
      const settled = await store(60 * day)
      const recent = await store(60 * day)
      for (const [id, state, publishedAgo] of [[queued, 'queued', 0], [settled, 'published', 31 * day], [recent, 'published', 10 * day]] as const) {
        await db.insert(jobs).values({ organizationId: org, postId: randomUUID(), revision: 1, channelId: channel!.id, payload: { content: 'x', mediaIds: [id],
          settings: {}, approvedByUserId: 'u1', approvedAt: now.toISOString() }, payloadHash: 'h', publishAt: new Date(now.getTime() - publishedAgo),
          notBefore: now, state })
      }
      // Another tenant's job naming the file does not keep it.
      await db.insert(jobs).values({ organizationId: 'another-org', postId: randomUUID(), revision: 1, channelId: channel!.id, payload: { content: 'x',
        mediaIds: [unused], settings: {}, approvedByUserId: 'u1', approvedAt: now.toISOString() }, payloadHash: 'h', publishAt: now, notBefore: now, state: 'queued' })
      expect(await applyRetention(context)).toMatchObject({ media: 2, mediaBytes: 2 * png.length })
      expect((await db.select({ id: media.id }).from(media)).map(row => row.id).sort()).toEqual([fresh, queued, recent].sort())
      expect(await db.select().from(events).where(eq(events.kind, 'media.expired'))).toHaveLength(2)
      await expect(readMedia(db, org, settled)).rejects.toMatchObject({ status: 404 })

      // Old settled jobs go with their attempts; open ones and younger ones stay.
      const [old] = await db.insert(jobs).values({ organizationId: org, postId: randomUUID(), revision: 1, channelId: channel!.id, payload: { content: 'x',
        mediaIds: [], settings: {}, approvedByUserId: 'u1', approvedAt: now.toISOString() }, payloadHash: 'h', publishAt: new Date(now.getTime() - 401 * day),
        notBefore: now, state: 'published', updatedAt: new Date(now.getTime() - 401 * day) }).returning()
      await db.insert(attempts).values({ jobId: old!.id, startedAt: new Date(now.getTime() - 401 * day), outcome: 'succeeded' })
      expect(await applyRetention(context)).toMatchObject({ jobs: 1 })
      expect(await db.select().from(jobs).where(eq(jobs.id, old!.id))).toEqual([])
      expect(await db.select().from(attempts).where(eq(attempts.jobId, old!.id))).toEqual([])

      // Events go through the database function, by the database's clock, never under 90 days.
      const real = { ...context, now: () => new Date() }
      const at = (days: number) => new Date(Date.now() - days * day)
      await db.insert(events).values([{ organizationId: org, kind: 'test.old', createdAt: at(401) }, { organizationId: org, kind: 'test.kept', createdAt: at(60) }])
      expect(await applyRetention({ ...real, retention: { eventsDays: 400 } })).toMatchObject({ events: 1 })
      expect((await db.select().from(events).where(eq(events.organizationId, org))).map(row => row.kind)).toContain('test.kept')
      expect((await fixture.runtime.query('select public.purge_events(now(), 1000) as deleted')).rows[0]).toEqual({ deleted: 0 })
      expect((await db.select().from(events).where(eq(events.kind, 'test.kept')))).toHaveLength(1)

      // The quota: what the tenant stores now, and the upload as it arrives.
      const quota = { ...context, mediaQuotaBytes: 3 * png.length + 10 }
      await expect(storeMedia(quota, org, 'b.png', 'image/png', png)).rejects.toMatchObject({ status: 413, code: 'storage_quota_exceeded',
        detail: { usedBytes: 3 * png.length, quotaBytes: 3 * png.length + 10 } })
      await expect(storeMedia({ ...context, mediaQuotaBytes: 3 * png.length }, org, 'c.png', 'image/png', png)).rejects.toMatchObject({ code: 'storage_quota_exceeded' })
      expect(await storeMedia({ ...context, mediaQuotaBytes: 0 }, org, 'd.png', 'image/png', png)).toMatchObject({ sizeBytes: png.length })
    })

    it('stores a video larger than a chunk and reads the same bytes back, in chunks', async () => {
      const whole = Buffer.concat([mp4Head, randomBytes(mediaChunkBytes * 2 + 5)])
      const stored = await storeMedia(context, org, 'long.mp4', 'video/mp4', pieces(whole.subarray(0, 100), whole.subarray(100, mediaChunkBytes + 7), whole.subarray(mediaChunkBytes + 7)))
      expect(stored).toMatchObject({ mimeType: 'video/mp4', sizeBytes: whole.length })
      const file = await readMedia(db, org, stored.id)
      const sizes: number[] = []
      for await (const chunk of file.chunks()) sizes.push(chunk.length)
      expect(sizes).toEqual([mediaChunkBytes, mediaChunkBytes, whole.length - mediaChunkBytes * 2])
      expect((await mediaFileBytes(file)).equals(whole)).toBe(true)
      const [row] = await db.select({ data: media.data, sha256: media.sha256 }).from(media).where(eq(media.id, stored.id))
      expect(row).toEqual({ data: null, sha256: createHash('sha256').update(whole).digest('hex') })
    })

    it('serves the part of a video a player asks for, across stored chunks too', async () => {
      const whole = Buffer.concat([mp4Head, randomBytes(mediaChunkBytes + 1_000)])
      const video = await storeMedia(context, org, 'long.mp4', 'video/mp4', pieces(whole))
      // Rows of before chunks hold the bytes themselves.
      const [old] = await db.insert(media).values({ organizationId: org, name: 'old.png', mimeType: 'image/png', sizeBytes: 10, sha256: 'x', data: Buffer.from('0123456789') }).returning({ id: media.id })
      const token = 'engine-token'
      const server = createServer(toNodeHandler(createEngineApp(context, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const read = async (id: string, range?: string) => {
          const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tenants/${org}/media/${id}`,
            { headers: { authorization: `Bearer ${token}`, ...(range ? { range } : {}) } })
          return { status: response.status, range: response.headers.get('content-range'), length: response.headers.get('content-length'), accept: response.headers.get('accept-ranges'), saved: response.headers.get('content-disposition'), type: response.headers.get('content-type'), body: Buffer.from(await response.arrayBuffer()) }
        }
        const pdf = await storeMedia(context, org, 'Menù.pdf', 'application/pdf', Buffer.from('%PDF-1.7'))
        // Saved under its own name, never opened as a page.
        expect(await read(pdf.id)).toMatchObject({ status: 200, type: 'application/pdf', saved: "attachment; filename=\"document.pdf\"; filename*=UTF-8''Men%C3%B9.pdf" })
        expect((await read(video.id, 'bytes=0-1')).saved).toBeNull()
        const size = whole.length
        for (const [start, end] of [[0, 1], [mediaChunkBytes - 3, mediaChunkBytes + 4], [mediaChunkBytes, mediaChunkBytes], [size - 20, size - 1]] as const) {
          const part = await read(video.id, `bytes=${start}-${end}`)
          expect(part).toMatchObject({ status: 206, range: `bytes ${start}-${end}/${size}`, length: String(end - start + 1), accept: 'bytes' })
          expect(part.body.equals(whole.subarray(start, end + 1))).toBe(true)
        }
        const rest = await read(video.id, 'bytes=100-')
        expect(rest).toMatchObject({ status: 206, range: `bytes 100-${size - 1}/${size}` })
        expect(rest.body.equals(whole.subarray(100))).toBe(true)
        expect(await read(video.id, `bytes=${size}-`)).toMatchObject({ status: 416, range: `bytes */${size}`, body: Buffer.alloc(0) })
        const full = await read(video.id)
        expect(full).toMatchObject({ status: 200, range: null, length: String(size), accept: 'bytes' })
        expect(full.body.equals(whole)).toBe(true)
        expect(await read(old!.id, 'bytes=3-5')).toMatchObject({ status: 206, range: 'bytes 3-5/10', body: Buffer.from('345') })
      } finally {
        await new Promise(resolve => server.close(resolve))
      }
    })

    it('reads a video\'s length and codecs at upload, even with moov after a chunk of media data, and hands them to submit checks', async () => {
      const whole = mp4({ moovLast: true, mdatBytes: mediaChunkBytes + 1_000, durationMs: 95_000, width: 1920, height: 1080, rotate: true, videoCodec: 'hvc1' })
      const stored = await storeMedia(context, org, 'reel.mp4', 'video/mp4', pieces(whole.subarray(0, 100), whole.subarray(100, mediaChunkBytes + 7), whole.subarray(mediaChunkBytes + 7)))
      expect(stored).toMatchObject({ width: 1080, height: 1920, durationMs: 95_000, videoCodec: 'hvc1', audioCodec: 'mp4a' })
      const [channel] = await connect()
      await submitJobs(context, submission([channel!.id], { mediaIds: [stored.id] }))
      expect(adapter.validated[0]).toEqual([{ id: stored.id, mimeType: 'video/mp4', sizeBytes: whole.length, width: 1080, height: 1920,
        durationMs: 95_000, videoCodec: 'hvc1', audioCodec: 'mp4a' }])
      // A file that does not say keeps nulls, and is let through.
      const unknown = await storeMedia(context, org, 'odd.mp4', 'video/mp4', Buffer.concat([mp4Head, randomBytes(64)]))
      expect(unknown).toMatchObject({ durationMs: null, videoCodec: null, audioCodec: null })
    })

    it('stores a phone\'s MOV as an MP4, whatever type it was sent as, cut in chunks as any file', async () => {
      const file = mov({ mdatBytes: 2 * mediaChunkBytes - 500 })
      for (const type of ['video/quicktime', 'video/mp4']) {
        const stored = await storeMedia(context, org, 'IMG_0042.MOV', type, pieces(file.subarray(0, 5), file.subarray(5, mediaChunkBytes + 7), file.subarray(mediaChunkBytes + 7)))
        expect(stored).toMatchObject({ name: 'IMG_0042.mp4', mimeType: 'video/mp4', sizeBytes: file.length, width: 1080, height: 1920, durationMs: 3000, videoCodec: 'hvc1', audioCodec: 'mp4a' })
        const chunks = await db.select({ data: mediaChunks.data }).from(mediaChunks).where(eq(mediaChunks.mediaId, stored.id)).orderBy(mediaChunks.position)
        expect(chunks.map(chunk => chunk.data.length)).toEqual([mediaChunkBytes, mediaChunkBytes, file.length - 2 * mediaChunkBytes])
        const bytes = Buffer.concat(chunks.map(chunk => chunk.data))
        expect([sniffMedia(bytes), bytes.includes(movPlace)]).toEqual(['video/mp4', false])
        const [row] = await db.select({ sha256: media.sha256 }).from(media).where(eq(media.id, stored.id))
        expect(row!.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
      }
      const before = (await db.select({ id: media.id }).from(media)).length
      await expect(storeMedia(context, org, 'pro.mov', 'video/quicktime', mov({ videoCodec: 'apch' }))).rejects.toMatchObject({ status: 400, code: 'unsupported_video' })
      await expect(storeMedia(context, org, 'a.mov', 'image/jpeg', mov())).rejects.toMatchObject({ code: 'invalid_media' })
      expect((await db.select({ id: media.id }).from(media)).length).toBe(before)
    })

    it('keeps nothing of an upload that is refused or breaks part way', async () => {
      const before = (await db.select({ id: media.id }).from(media)).length
      await expect(storeMedia(context, org, 'a.mp4', 'video/mp4', Buffer.from('not a video at all'))).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(storeMedia(context, org, 'a.png', 'image/png', Buffer.concat([mp4Head, Buffer.alloc(10)]))).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(storeMedia(context, org, 'a.mp4', 'video/mp4', Buffer.alloc(0))).rejects.toMatchObject({ code: 'invalid_media' })
      const big = Buffer.alloc(maxImageBytes + 1)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big)
      await expect(storeMedia(context, org, 'a.png', 'image/png', big)).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(storeMedia(context, org, 'a.mp4', 'video/mp4', (async function* () {
        yield Buffer.concat([mp4Head, randomBytes(mediaChunkBytes)])
        throw new Error('connection lost')
      })())).rejects.toThrow('connection lost')
      expect((await db.select({ id: media.id }).from(media)).length).toBe(before)
    })

    it('still reads a file stored before chunking', async () => {
      const whole = Buffer.concat([mp4Head, randomBytes(64)])
      const [row] = await db.insert(media).values({ organizationId: org, name: 'old.mp4', mimeType: 'video/mp4', sizeBytes: whole.length, sha256: 'x', data: whole }).returning({ id: media.id })
      expect((await mediaFileBytes(await readMedia(db, org, row!.id))).equals(whole)).toBe(true)
    })
  })

  describe('worker', () => {
    it('publishes at publishAt, records the attempt and the receipt', async () => {
      const [channel] = await connect()
      const image = await storeMedia(context, org, 'a.png', 'image/png', png)
      const input = submission([channel!.id], { mediaIds: [image.id] })
      await submitJobs(context, input)
      expect(await claimNext(context)).toBeNull()
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.published[0]).toMatchObject({ token: 'token-Bottega-secret', content: 'Ciao Brescia' })
      expect((await mediaFileBytes(adapter.published[0]!.media[0]!)).equals(png)).toBe(true)
      const [job] = (await listJobs(context, org, input.postId)).jobs
      expect(job).toMatchObject({ state: 'published', attemptCount: 1, receipt: { externalId: 'post-1', settledBy: 'worker' } })
      const [attempt] = await db.select().from(attempts).where(eq(attempts.jobId, job!.id))
      expect(attempt).toMatchObject({ outcome: 'succeeded' })
    })

    it('keeps a PDF for a message, and refuses it in a post', async () => {
      const [channel] = await connect()
      const bytes = Buffer.from('%PDF-1.7\n%%EOF')
      const pdf = await storeMedia(context, org, 'Listino.PDF', 'application/pdf', bytes)
      expect(pdf).toMatchObject({ name: 'Listino.pdf', mimeType: 'application/pdf', sizeBytes: bytes.length, width: null })
      await expect(storeMedia(context, org, 'a.pdf', 'image/png', bytes)).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(storeMedia(context, org, 'a.pdf', 'application/pdf', Buffer.from('<html>'))).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(storeMedia(context, org, 'a.pdf', 'application/pdf', Buffer.concat([bytes, Buffer.alloc(maxDocumentBytes)]))).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(submitJobs(context, submission([channel!.id], { mediaIds: [pdf.id] }))).rejects.toMatchObject({ code: 'unsupported_media', detail: { channelId: channel!.id } })
    })

    it('keeps a sound for a message, whatever phone or browser recorded it, and refuses it in a post', async () => {
      const [channel] = await connect()
      const recording = (brand?: string, codecs: { videoCodec?: string | null, audioCodec?: string | null } = {}) => mp4({ videoCodec: null, durationMs: 4_000, ...(brand ? { brand } : {}), ...codecs })
      const sound = await storeMedia(context, org, 'Nota vocale.M4A', 'audio/x-m4a', recording('M4A '))
      expect(sound).toMatchObject({ name: 'Nota vocale.m4a', mimeType: 'audio/mp4', width: null, durationMs: 4_000, videoCodec: null, audioCodec: 'mp4a' })
      expect(await storeMedia(context, org, 'registrazione', 'audio/mp4', recording('iso5'))).toMatchObject({ name: 'registrazione.m4a', mimeType: 'audio/mp4' })
      // Pictures, another codec, no index, or the wrong name for what it is.
      for (const [type, bytes] of [['audio/mp4', mp4()], ['audio/mp4', recording('M4A ', { audioCodec: 'Opus' })], ['audio/mp4', recording('M4A ').subarray(0, 40)],
        ['video/mp4', recording('M4A ')], ['audio/mp4', Buffer.from('%PDF-1.7')], ['audio/ogg', recording('M4A ')]] as const) {
        await expect(storeMedia(context, org, 'a', type, bytes)).rejects.toMatchObject({ code: 'invalid_media' })
      }
      await expect(storeMedia(context, org, 'a', 'audio/mp4', mp4({ videoCodec: null, mdatBytes: maxAudioBytes }))).rejects.toMatchObject({ code: 'invalid_media' })
      await expect(submitJobs(context, submission([channel!.id], { mediaIds: [sound.id] }))).rejects.toMatchObject({ code: 'unsupported_media', detail: { channelId: channel!.id } })
    })

    it('checks media sizes on submit and hands the adapter signed public URLs', async () => {
      const [channel] = await connect()
      const sized = Buffer.alloc(40)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(sized)
      sized.write('IHDR', 12, 'latin1')
      sized.writeUInt32BE(1080, 16)
      sized.writeUInt32BE(1350, 20)
      const image = await storeMedia(context, org, 'a.png', 'image/png', sized)
      expect(image).toMatchObject({ width: 1080, height: 1350 })
      expect((await mediaFileBytes(await readMedia(db, org, image.id))).equals(sized)).toBe(true)
      await expect(readMedia(db, 'another-org', image.id)).rejects.toMatchObject({ code: 'not_found' })

      const key = publicMediaKey('s'.repeat(48))
      context.publicMedia = { baseUrl: 'https://dash-api.example.com/api/social/media', key, lifetimeMs: 3_600_000 }
      const input = submission([channel!.id], { mediaIds: [image.id] })
      await submitJobs(context, input)
      expect(adapter.validated).toEqual([[{ id: image.id, mimeType: 'image/png', sizeBytes: 40, width: 1080, height: 1350, durationMs: null, videoCodec: null, audioCodec: null }]])
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      const url = new URL(adapter.published[0]!.media[0]!.publicUrl!)
      expect(url.pathname).toBe(`/api/social/media/${org}/${image.id}`)
      const expires = Number(url.searchParams.get('expires'))
      expect(expires).toBe(Math.floor(now.getTime() / 1000) + 3_600)
      expect(url.searchParams.get('signature')).toBe(mediaSignature(key, org, image.id, expires))
    })

    it('never lets two workers claim the same job', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      const claims = (await Promise.all(Array.from({ length: 6 }, () => claimNext(context)))).filter(Boolean)
      expect(claims).toHaveLength(1)
      await executeClaimed(context, claims[0]!)
    })

    it('cancels queued jobs and reports running ones as too late', async () => {
      const [a, b] = await connect(['A', 'B'])
      const input = submission([a!.id])
      await submitJobs(context, input)
      expect((await cancelJobs(context, org, input.postId, 1)).jobs).toMatchObject([{ result: 'cancelled', state: 'cancelled' }])
      advance(60 * 60_000)
      expect(await claimNext(context)).toBeNull()

      const late = submission([b!.id])
      await submitJobs(context, late)
      advance(60 * 60_000)
      const claimed = await claimNext(context)
      expect((await cancelJobs(context, org, late.postId, 1)).jobs).toMatchObject([{ result: 'too_late', state: 'running' }])
      await executeClaimed(context, claimed!)
    })

    it('cancels a due job when the tenant or channel was paused after submit', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      await setPublishing(context, org, false, [channel!.id])
      advance(60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'cancelled', lastError: 'paused' })
      expect(adapter.published).toHaveLength(0)
    })

    it('brings back jobs a pause cancelled once it is lifted, while they can still start in time', async () => {
      const [first, second] = await connect(['Bottega', 'Forno'])
      const input = submission([first!.id, second!.id])
      const other = submission([first!.id])
      await submitJobs(context, input)
      await submitJobs(context, other)
      await cancelJobs(context, org, other.postId, 1)
      await setPublishing(context, org, true, [])
      advance(60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      expect((await listJobs(context, org, input.postId)).jobs.map(job => job.lastError)).toEqual(['paused', 'paused'])

      // Still paused: nothing comes back; then only the channel that is no longer paused does.
      expect((await restoreJobs(context, org, input.postId, 1)).jobs.map(job => job.result)).toEqual(['paused', 'paused'])
      await setPublishing(context, org, false, [second!.id])
      advance(10 * 60_000)
      const restored = await restoreJobs(context, org, input.postId, 1)
      expect(restored.jobs).toEqual(expect.arrayContaining([
        expect.objectContaining({ channelId: first!.id, state: 'queued', result: 'restored' }),
        expect.objectContaining({ channelId: second!.id, state: 'cancelled', result: 'paused' }),
      ]))
      expect((await db.select().from(events).where(eq(events.kind, 'job.restored')))).toHaveLength(1)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.published.map(published => published.channel.id)).toEqual([first!.id])

      // A person's cancel stays; past the last start the job is too late.
      expect((await restoreJobs(context, org, other.postId, 1)).jobs).toEqual([expect.objectContaining({ state: 'cancelled', result: 'not_cancelled_by_pause' })])
      await setPublishing(context, org, false, [])
      advance(50 * 60_000)
      expect((await restoreJobs(context, org, input.postId, 1)).jobs).toEqual(expect.arrayContaining([
        expect.objectContaining({ channelId: second!.id, result: 'too_late' }),
        expect.objectContaining({ channelId: first!.id, state: 'published', result: 'not_cancelled_by_pause' }),
      ]))
      await expect(restoreJobs(context, org, 'unknown-post', 1)).rejects.toMatchObject({ code: 'not_found' })
    })

    it('restores a job only while its channel\'s daily limit has room', async () => {
      const [channel] = await connect()
      await setPublishing(context, org, false, [], 1)
      const input = submission([channel!.id])
      await submitJobs(context, input)
      await setPublishing(context, org, true, [], 1)
      advance(60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      await setPublishing(context, org, false, [], 1)
      // Another post took the day's only slot meanwhile.
      await submitJobs(context, submission([channel!.id], { publishAt: new Date(now.getTime() + 60 * 60_000).toISOString() }))
      expect((await restoreJobs(context, org, input.postId, 1)).jobs).toEqual([expect.objectContaining({ result: 'daily_limit', state: 'cancelled' })])
    })

    it.each([
      { timeZone: undefined, result: 'daily_limit' },
      { timeZone: 'America/New_York', result: 'restored' },
    ])('restores a job against its day in $timeZone', async ({ timeZone, result }) => {
      now = new Date('2030-01-02T04:00:00Z')
      const [channel] = await connect()
      await setPublishing(context, org, false, [], 1, timeZone)
      const input = submission([channel!.id], { publishAt: '2030-01-02T04:30:00Z' })
      await submitJobs(context, input)
      await setPublishing(context, org, true, [])
      advance(31 * 60_000)
      expect(await claimNext(context)).toBeNull()
      await setPublishing(context, org, false, [])
      // The same day in Rome, the next one in New York.
      await submitJobs(context, submission([channel!.id], { publishAt: '2030-01-02T05:10:00Z' }))
      expect((await restoreJobs(context, org, input.postId, 1)).jobs).toEqual([expect.objectContaining({ result })])
    })

    it('keeps each attempt in the delivery timeline, oldest first, only for its tenant', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      const { jobs: [created] } = await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = [
        { kind: 'failed', retryable: true, code: 'platform_unavailable', detail: 'down' },
        { kind: 'failed', retryable: true, code: 'platform_unavailable', detail: 'down' },
        { kind: 'published', externalId: 'post-1' },
      ]
      await runDue()
      advance(60_000)
      await runDue()
      advance(120_000)
      await runDue()
      const timeline = await listJobAttempts(context, org, [created!.id])
      expect(timeline.jobs).toHaveLength(1)
      expect(timeline.jobs[0]).toMatchObject({ id: created!.id, channelId: channel!.id, state: 'published', attemptCount: 3, failureCode: null, failedAt: null })
      expect(timeline.jobs[0]!.attempts.map(attempt => attempt.outcome)).toEqual(['failed_retryable', 'failed_retryable', 'succeeded'])
      expect(timeline.jobs[0]!.attempts[0]).toMatchObject({ errorCode: 'platform_unavailable', detail: 'down' })
      expect(timeline.jobs[0]!.attempts[1]).toMatchObject({ errorCode: 'platform_unavailable', detail: 'down' })
      expect(timeline.jobs[0]!.attempts[2]).toMatchObject({ errorCode: null, detail: null })
      expect(timeline.jobs[0]!.attempts[2]!.finishedAt).not.toBeNull()
      expect(await listJobAttempts(context, 'other-org', [created!.id])).toEqual({ jobs: [] })
    })

    it('retries definite failures with backoff and stops after the limit', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = Array.from({ length: maxAttempts }, () => ({ kind: 'failed' as const, retryable: true, code: 'rate_limited', detail: '429' }))
      await runDue()
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'queued', lastError: 'rate_limited' })
      expect(await claimNext(context)).toBeNull()
      for (let attempt = 2; attempt <= maxAttempts; attempt++) {
        advance(15 * 60_000)
        await runDue()
        // Retries stop once the post is more than an hour late.
        if ((await listJobs(context, org, input.postId)).jobs[0]!.state !== 'queued') break
      }
      expect((await listJobs(context, org, input.postId)).jobs[0]!.state).toBe('failed')
    })

    // I3, I4: the waits for YouTube's share are counted apart from a post's tries and capped; Google's refusals count as tries.
    it('counts each wait for the share apart from the post\'s tries, asks again a minute after a reset the database says has passed, and caps the waits', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      const held = (retryInMs: number): PublishOutcome => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'share used up', heldBack: true, retryInMs })
      const job = async () => (await db.select().from(jobs).where(eq(jobs.postId, input.postId)))[0]!
      // The database says the share started over 5 s ago and refused all the same: asked again after the fixed delay, the try given back.
      adapter.outcomes = [held(-5_000)]
      await runDue()
      expect(await job()).toMatchObject({ state: 'queued', attemptCount: 0, shareDeferrals: 1, notBefore: new Date(now.getTime() + shareRetryDelayMs) })
      // Google's own refusal of a sent request counts as a try, and leaves the waits as they were.
      now = (await job()).notBefore
      adapter.outcomes = [{ kind: 'failed', retryable: true, code: 'rate_limited', detail: '429' }]
      await runDue()
      expect(await job()).toMatchObject({ state: 'queued', attemptCount: 1, shareDeferrals: 1 })
      // A refusal whose duration went stale across midnight says 30 s are left every time: each wait counts, up to the cap.
      for (let wait = 2; wait <= maxShareDeferrals; wait++) {
        now = (await job()).notBefore
        adapter.outcomes = [held(30_000)]
        await runDue()
        expect(await job()).toMatchObject({ state: 'queued', attemptCount: 1, shareDeferrals: wait, notBefore: new Date(now.getTime() + shareRetryDelayMs) })
      }
      // One more is never queued: the refusal counts and the post ends, well before its last start.
      now = (await job()).notBefore
      adapter.outcomes = [held(30_000)]
      await runDue()
      expect(await job()).toMatchObject({ state: 'failed', attemptCount: 2, shareDeferrals: maxShareDeferrals, lastError: 'retries_exhausted:rate_limited' })
      expect(now.getTime()).toBeLessThan(new Date(input.publishAt).getTime() + lastStartMs)
      expect(await claimNext(context)).toBeNull()
    })

    it('hands a retry the uploads earlier attempts kept, the newest per file', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      let round = 0
      adapter.beforeVisible = async publish => {
        round++
        if (round === 1) {
          await publish.recordUpload!({ mediaId: 'm1', externalId: '501', uploadedAt: now.toISOString() })
          await publish.recordUpload!({ mediaId: 'm2', externalId: '502', uploadedAt: now.toISOString() })
        }
        if (round === 2) await publish.recordUpload!({ mediaId: 'm2', externalId: '602', uploadedAt: now.toISOString() })
      }
      adapter.outcomes = [{ kind: 'failed', retryable: true, code: 'unreachable', detail: 'down' }, { kind: 'failed', retryable: true, code: 'unreachable', detail: 'down' }]
      await runDue()
      expect(adapter.published[0]!.uploads).toBeUndefined()
      advance(60_000)
      await runDue()
      expect(adapter.published[1]!.uploads).toEqual(expect.arrayContaining([expect.objectContaining({ mediaId: 'm1', externalId: '501' }),
        expect.objectContaining({ mediaId: 'm2', externalId: '502' })]))
      expect(adapter.published[1]!.uploads).toHaveLength(2)
      advance(2 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.published[2]!.uploads).toEqual(expect.arrayContaining([expect.objectContaining({ mediaId: 'm1', externalId: '501' }),
        expect.objectContaining({ mediaId: 'm2', externalId: '602' })]))
      expect(adapter.published[2]!.uploads).toHaveLength(2)
    })

    it('fails a job that is more than an hour late without calling the platform', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(3 * 60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'failed', lastError: 'too_late',
        failureCode: 'too_late', failedAt: now.toISOString() })
      expect(adapter.published).toHaveLength(0)
    })

    // E154: a failed job keeps its failure code and failed time; a retry after approval queues it again; a pending job is refused.
    it('keeps the base failure code and failed time, and sends one failed job again on approval', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      // Due at once after each failure (retryAt in the past), so every attempt closes inside the hour the job stays valid.
      adapter.outcomes = Array.from({ length: maxAttempts }, () => ({ kind: 'failed' as const, retryable: true, code: 'runner_unreachable', detail: 'browser down', retryAt: new Date(now.getTime()) }))
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await runDue()
        if ((await listJobs(context, org, input.postId)).jobs[0]!.state === 'failed') break
        advance(60_000)
      }
      const job = (await listJobs(context, org, input.postId)).jobs[0]!
      expect(job.state).toBe('failed')
      expect(job).toMatchObject({ lastError: 'retries_exhausted:runner_unreachable', failureCode: 'runner_unreachable', failedAt: expect.any(String) })
      // A retry with a time too soon is refused, nothing changes.
      await expect(retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
        publishAt: new Date(now.getTime() + 60_000).toISOString() })).rejects.toMatchObject({ code: 'publish_at_too_soon' })
      // The same job cannot be queued twice: a second retry while one is pending is refused.
      const retried = await retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-2', approvedAt: now.toISOString(),
        publishAt: new Date(now.getTime() + 10 * 60_000).toISOString() })
      expect(retried.job).toMatchObject({ id: job.id, state: 'queued', attemptCount: 0, lastError: null, failureCode: null, failedAt: null })
      await expect(retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-2', approvedAt: now.toISOString() }))
        .rejects.toMatchObject({ code: 'retry_pending' })
      // The retried post goes out at its new time.
      advance(10 * 60_000)
      adapter.outcomes = [{ kind: 'published', externalId: 'post-1', url: 'https://example.test/1' }]
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.published.at(-1)?.content).toBe(input.content)
    })

    it('does not send a failed job again once a later revision was submitted to the channel', async () => {
      const [first, second] = await connect(['Bottega', 'Forno'])
      const input = submission([first!.id, second!.id])
      await submitJobs(context, input)
      advance(3 * 60 * 60_000)
      while (await claimNext(context)) { /* too late: both fail */ }
      const failed = (await listJobs(context, org, input.postId)).jobs
      expect(failed.map(job => job.state)).toEqual(['failed', 'failed'])
      const retry = (channelId: string) => retryJob(context, failed.find(job => job.channelId === channelId)!.id,
        { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString() })

      await submitJobs(context, submission([first!.id], { postId: input.postId, revision: 2, content: 'Ciao Bergamo' }))
      await expect(retry(first!.id)).rejects.toMatchObject({ code: 'newer_revision', detail: { revision: 2 } })
      // Nor once a person withdrew the later one: the earlier was replaced all the same.
      await cancelJobs(context, org, input.postId, 2)
      await expect(retry(first!.id)).rejects.toMatchObject({ code: 'newer_revision' })
      expect((await listJobs(context, org, input.postId)).jobs.filter(job => job.state === 'queued')).toEqual([])
      // The channel the later revision did not go to keeps its retry.
      expect(await retry(second!.id)).toMatchObject({ job: { state: 'queued' } })
    })

    it('leaves posts made outside the engine out of the daily limit of a retry', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(3 * 60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      const job = (await listJobs(context, org, input.postId)).jobs[0]!
      await setPublishing(context, org, false, [], 1)
      const payload = { content: 'Fatto a mano', mediaIds: [], settings: {}, approvedByUserId: '', approvedAt: now.toISOString() }
      await db.insert(jobs).values({ organizationId: org, postId: 'platform:p1', revision: 1, channelId: channel!.id, origin: 'platform', state: 'published',
        lane: 'standard', payload, payloadHash: 'a'.repeat(64), publishAt: now, notBefore: now, receipt: { externalId: 'p1', settledBy: 'worker' } })
      const again = { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString() }
      expect(await retryJob(context, job.id, again)).toMatchObject({ job: { state: 'queued' } })
    })

    // E154 second review regressions: a retry clears the automatic reconciliation
    // and nudges the control plane; it refuses media that expired or need PUBLIC_MEDIA_URL.
    it('clears automatic reconciliation and nudges the control plane when a failed job is retried', async () => {
      enableControlEvents(true)
      try {
        const [channel] = await connect()
        const input = submission([channel!.id])
        await submitJobs(context, input)
        advance(3 * 60 * 60_000)
        expect(await claimNext(context)).toBeNull()
        const job = (await listJobs(context, org, input.postId)).jobs[0]!
        expect(job).toMatchObject({ state: 'failed', failureCode: 'too_late' })
        await db.update(jobs).set({ autoReconcileCount: 4, autoReconcileAt: new Date(now.getTime() + 3_600_000) }).where(eq(jobs.id, job.id))
        const [before] = await db.select().from(controlEvents).where(and(eq(controlEvents.type, 'jobs.changed'), eq(controlEvents.organizationId, org)))
        await retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString() })
        const [retried] = await db.select().from(jobs).where(eq(jobs.id, job.id))
        expect(retried).toMatchObject({ state: 'queued', attemptCount: 0, shareDeferrals: 0, autoReconcileCount: 0, autoReconcileAt: null })
        const [after] = await db.select().from(controlEvents).where(and(eq(controlEvents.type, 'jobs.changed'), eq(controlEvents.organizationId, org)))
        expect(after!.generation).toBe((before?.generation ?? 0) + 1)
      } finally {
        enableControlEvents(false)
      }
    })

    it('refuses to retry a failed job whose media expired, and leaves it failed', async () => {
      const [channel] = await connect()
      const image = await storeMedia(context, org, 'a.png', 'image/png', png)
      const input = submission([channel!.id], { mediaIds: [image.id] })
      await submitJobs(context, input)
      advance(3 * 60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      const job = (await listJobs(context, org, input.postId)).jobs[0]!
      expect(job).toMatchObject({ state: 'failed', failureCode: 'too_late' })
      // Retention deletes the file after mediaDays: gone before the retry.
      await db.delete(media).where(eq(media.id, image.id))
      await expect(retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString() }))
        .rejects.toMatchObject({ code: 'not_found' })
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'failed', failureCode: 'too_late' })
    })

    it('refuses to retry a failed job that posts fetched media without PUBLIC_MEDIA_URL, and accepts it once it is back', async () => {
      const [channel] = await connect()
      const video = await storeMedia(context, org, 'clip.mp4', 'video/mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), randomBytes(64)]))
      context.publicMedia = { baseUrl: 'https://dash-api.example.com/api/social/media', key: publicMediaKey('s'.repeat(44)), lifetimeMs: 60 * 60_000 }
      const input = submission([channel!.id], { mediaIds: [video.id], channels: [{ channelId: channel!.id, settings: { format: 'reel' } }] })
      await submitJobs(context, input)
      context.publicMedia = undefined
      advance(3 * 60 * 60_000)
      expect(await claimNext(context)).toBeNull()
      const job = (await listJobs(context, org, input.postId)).jobs[0]!
      expect(job).toMatchObject({ state: 'failed', failureCode: 'too_late' })
      await expect(retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString() }))
        .rejects.toMatchObject({ code: 'public_media_unavailable' })
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'failed' })
      context.publicMedia = { baseUrl: 'https://dash-api.example.com/api/social/media', key: publicMediaKey('s'.repeat(44)), lifetimeMs: 60 * 60_000 }
      const retried = await retryJob(context, job.id, { organizationId: org, approvedByUserId: 'user-1', approvedAt: now.toISOString() })
      expect(retried.job).toMatchObject({ id: job.id, state: 'queued' })
    })

    it('holds a job back while a rate limit pauses its channel, and tries it when waiting would make it too late', async () => {
      const [first, second] = await connect(['Bottega', 'Forno'])
      const held = submission([first!.id])
      const tried = submission([second!.id])
      await submitJobs(context, held)
      await submitJobs(context, tried)
      advance(60 * 60_000)
      const [row] = await db.select().from(channels).where(eq(channels.id, first!.id))
      const [other] = await db.select().from(channels).where(eq(channels.id, second!.id))
      // The readers paused one channel for 20 minutes and the other for two hours.
      await pauseForRateLimit(db, row!, new RateLimited('usage', 'channel', new Date(now.getTime() + 20 * 60_000)), now)
      await pauseForRateLimit(db, other!, new RateLimited('usage', 'channel', new Date(now.getTime() + 2 * 3_600_000)), now)

      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.published.map(input => input.channel.id)).toEqual([second!.id])
      expect(await claimNext(context)).toBeNull()
      const [job] = (await listJobs(context, org, held.postId)).jobs
      expect(job).toMatchObject({ state: 'queued', attemptCount: 0 })
      const [stored] = await db.select().from(jobs).where(eq(jobs.id, job!.id))
      expect(stored!.notBefore).toEqual(new Date(now.getTime() + 20 * 60_000))
      const deferred = await db.select().from(events).where(eq(events.jobId, job!.id))
      expect(deferred.map(event => event.kind)).toContain('job.deferred')

      advance(20 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.published.map(input => input.channel.id)).toEqual([second!.id, first!.id])
    })

    it('retries a rate-limited publish when the limit lifts, never past the lateness limit', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      const publishAt = new Date(now)
      adapter.outcomes = [
        { kind: 'failed', retryable: true, code: 'rate_limited', detail: '80001', retryAt: new Date(now.getTime() + 25 * 60_000) },
        { kind: 'failed', retryable: true, code: 'rate_limited', detail: '80001', retryAt: new Date(now.getTime() + 5 * 3_600_000) },
      ]
      await runDue()
      const [first] = await db.select().from(jobs)
      expect(first).toMatchObject({ state: 'queued', lastError: 'rate_limited' })
      expect(first!.notBefore).toEqual(new Date(now.getTime() + 25 * 60_000))
      advance(25 * 60_000)
      await runDue()
      const [second] = await db.select().from(jobs)
      // The limit outlasts the hour: one last try a minute inside it.
      expect(second!.notBefore).toEqual(new Date(publishAt.getTime() + lastStartMs))
      advance(publishAt.getTime() + lastStartMs - now.getTime())
      expect(await runDue()).toMatchObject({ kind: 'published' })
    })

    it('marks the channel for reauthorization on auth failures', async () => {
      const [channel] = await connect()
      await submitJobs(context, submission([channel!.id]))
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'failed', retryable: false, code: 'auth', detail: '190', reauth: true }]
      await runDue()
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'needs_reauth' })
      await expect(submitJobs(context, submission([channel!.id]))).rejects.toMatchObject({ code: 'channel_inactive' })
    })

    it('leaves uncertain jobs alone until reconcile settles them', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      const [job] = (await listJobs(context, org, input.postId)).jobs
      expect(job!.state).toBe('uncertain')
      advance(60 * 60_000)
      expect(await claimNext(context)).toBeNull()

      adapter.reconcileOutcome = { kind: 'ambiguous', detail: '2 posts' }
      expect(await reconcileJob(context, org, job!.id)).toMatchObject({ result: 'ambiguous' })
      adapter.reconcileOutcome = { kind: 'published', externalId: 'found-1' }
      expect(await reconcileJob(context, org, job!.id)).toMatchObject({ result: 'published', job: { receipt: { externalId: 'found-1', settledBy: 'reconcile' } } })
      await expect(reconcileJob(context, org, job!.id)).rejects.toMatchObject({ code: 'not_uncertain' })
    })

    it('concludes "not published" only after the propagation window', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      const [job] = (await listJobs(context, org, input.postId)).jobs
      expect(await reconcileJob(context, org, job!.id)).toMatchObject({ result: 'too_early' })
      advance(16 * 60_000)
      expect(await reconcileJob(context, org, job!.id)).toMatchObject({ result: 'failed', job: { lastError: 'not_found_on_platform' } })
    })

    it('gives back a look the platform\'s limit refused, waits until it ends, and answers 429 to a person meanwhile', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      const [job] = (await listJobs(context, org, input.postId)).jobs
      advance(16 * 60_000)
      // As YouTube's daily read share refuses a read: nothing was sent, so it is not a look.
      const until = new Date(now.getTime() + 5 * 60 * 60_000)
      adapter.reconcileError = new RateLimited('YouTube\'s daily read share is used up', 'app', until)
      expect(await autoReconcileJobs(context)).toEqual({ checked: 0, published: 0, failed: 0, undecided: 0 })
      const [waiting] = await db.select().from(jobs).where(eq(jobs.id, job!.id))
      expect(waiting).toMatchObject({ state: 'uncertain', autoReconcileCount: 0, autoReconcileAt: until })
      expect(await db.select().from(events).where(and(eq(events.jobId, job!.id), eq(events.kind, 'job.reconcile_undecided')))).toHaveLength(0)
      advance(60 * 60_000)
      expect(await autoReconcileJobs(context)).toMatchObject({ checked: 0 })

      const token = 'engine-token'
      const server = createServer(toNodeHandler(createEngineApp(context, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const result = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/jobs/${job!.id}/reconcile`,
          { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ organizationId: org }) })
        expect(result.status).toBe(429)
        expect(Number(result.headers.get('retry-after'))).toBeGreaterThan(0)
        expect(await result.json()).toMatchObject({ error: 'rate_limited', detail: { until: until.toISOString() } })
      } finally {
        server.close()
      }

      // Once it ends, the next look is the first.
      advance(4 * 60 * 60_000)
      adapter.reconcileError = undefined
      adapter.reconcileOutcome = { kind: 'published', externalId: 'found-later' }
      expect(await autoReconcileJobs(context)).toEqual({ checked: 1, published: 1, failed: 0, undecided: 0 })
    })

    it('leaves a platform whose daily share is spent out of the batch, so other platforms\' due jobs are reached', async () => {
      await db.insert(providerApps).values({ id: 'youtube-agency', platform: 'youtube', externalAppId: '333.apps.googleusercontent.com', ownerKind: 'agency',
        secretRef: 'youtube-agency' }).onConflictDoNothing()
      context.providerSecrets.set('youtube-agency', 'youtube-secret')
      context.adapters.set('youtube', adapter)
      // Ten due YouTube jobs, a full batch, older than the one due Meta job.
      const youtubeIds: string[] = []
      for (let index = 0; index < 10; index++) {
        youtubeIds.push((await importChannel(context, { organizationId: org, providerAppId: 'youtube-agency', kind: 'youtube_channel', externalId: `UC-${randomUUID()}`,
          name: `Canale ${index}`, credential: { accessToken: `yt-${index}`, expiresAt: null } })).channelId)
      }
      const youtubePost = submission(youtubeIds)
      await submitJobs(context, youtubePost)
      advance(60 * 60_000)
      adapter.outcomes = youtubeIds.map(() => ({ kind: 'uncertain' as const, code: 'response_lost', detail: 'timeout' }))
      for (let run = 0; run < youtubeIds.length; run++) await runDue()
      advance(60_000)
      const [page] = await connect()
      const metaPost = submission([page!.id])
      await submitJobs(context, metaPost)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      advance(16 * 60_000)
      const youtubeJobs = (await listJobs(context, org, youtubePost.postId)).jobs
      expect(youtubeJobs.map(job => job.state)).toEqual(youtubeIds.map(() => 'uncertain'))
      expect((await listJobs(context, org, metaPost.postId)).jobs[0]).toMatchObject({ state: 'uncertain' })

      // YouTube's share is spent: one pass reaches the Meta job.
      const spent = new CallBudget(60, 20, () => now.getTime(), { youtube: { hasUnitLeft: async () => false, usedUp: async () => 'all' } })
      adapter.reconcileOutcome = { kind: 'published', externalId: 'meta-found' }
      expect(await autoReconcileJobs(context, spent)).toEqual({ checked: 1, published: 1, failed: 0, undecided: 0 })
      expect((await listJobs(context, org, metaPost.postId)).jobs[0]).toMatchObject({ state: 'published', receipt: { externalId: 'meta-found' } })
      // The YouTube jobs are untouched: no look taken, nothing moved.
      const untouched = await db.select().from(jobs).where(inArray(jobs.id, youtubeJobs.map(job => job.id)))
      expect(untouched.map(job => [job.state, job.autoReconcileCount, job.autoReconcileAt])).toEqual(youtubeJobs.map(() => ['uncertain', 0, null]))
    })

    it('reconciles uncertain jobs in the worker after the propagation window, and leaves ambiguous ones for a person', async () => {
      const [channel] = await connect()
      const first = submission([channel!.id])
      await submitJobs(context, first)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      const [job] = (await listJobs(context, org, first.postId)).jobs
      expect(job!.state).toBe('uncertain')
      // Within the window nothing is read.
      advance(5 * 60_000)
      expect(await autoReconcileJobs(context)).toEqual({ checked: 0, published: 0, failed: 0, undecided: 0 })
      // Ambiguous: stays uncertain, says so, and waits 15 minutes for the next look.
      advance(11 * 60_000)
      adapter.reconcileOutcome = { kind: 'ambiguous', detail: '2 posts' }
      expect(await autoReconcileJobs(context)).toEqual({ checked: 1, published: 0, failed: 0, undecided: 1 })
      const [looked] = await db.select().from(jobs).where(eq(jobs.id, job!.id))
      expect(looked).toMatchObject({ state: 'uncertain', autoReconcileCount: 1, autoReconcileAt: new Date(now.getTime() + 15 * 60_000) })
      const [undecided] = await db.select().from(events).where(and(eq(events.jobId, job!.id), eq(events.kind, 'job.reconcile_undecided')))
      expect(undecided!.detail).toMatchObject({ result: 'ambiguous', look: 1, detail: '2 posts' })
      expect(await autoReconcileJobs(context)).toMatchObject({ checked: 0 })
      // The next look finds the post: published with a reconcile receipt, as through the route.
      advance(15 * 60_000)
      adapter.reconcileOutcome = { kind: 'published', externalId: 'found-auto' }
      expect(await autoReconcileJobs(context)).toEqual({ checked: 1, published: 1, failed: 0, undecided: 0 })
      expect((await listJobs(context, org, first.postId)).jobs[0]).toMatchObject({ state: 'published', receipt: { externalId: 'found-auto', settledBy: 'reconcile' } })
      const [reconciled] = await db.select().from(events).where(and(eq(events.jobId, job!.id), eq(events.kind, 'job.reconciled.published')))
      expect(reconciled!.detail).toEqual({ automatic: true })

      // Not found after the window fails the job; an empty read budget reads nothing.
      const second = submission([channel!.id])
      await submitJobs(context, second)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      advance(16 * 60_000)
      const empty = new CallBudget(60, 0, () => now.getTime())
      expect(await autoReconcileJobs(context, empty)).toMatchObject({ checked: 0 })
      adapter.reconcileOutcome = { kind: 'not_found' }
      expect(await autoReconcileJobs(context)).toMatchObject({ checked: 1, failed: 1 })
      expect((await listJobs(context, org, second.postId)).jobs[0]).toMatchObject({ state: 'failed', lastError: 'not_found_on_platform' })

      // An answer that never becomes clear is looked at five times, then left to a person.
      const third = submission([channel!.id])
      await submitJobs(context, third)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      adapter.reconcileOutcome = { kind: 'ambiguous', detail: 'still 2' }
      let looks = 0
      for (let hour = 0; hour < 72; hour++) {
        advance(60 * 60_000)
        looks += (await autoReconcileJobs(context)).checked
      }
      expect(looks).toBe(maxAutoReconciles)
      expect((await listJobs(context, org, third.postId)).jobs[0]).toMatchObject({ state: 'uncertain' })
    })

    it('turns attempts abandoned by a crash after sending into uncertain jobs', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      const claimed = await claimNext(context)
      expect(claimed).not.toBeNull()
      await markSent(context, claimed!.attemptId)
      advance(11 * 60_000)
      expect(await sweep(context)).toEqual([claimed!.jobId])
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'uncertain', lastError: 'abandoned' })
      // A confirmed result that arrives late (its request was sent before the sweep) still settles the job.
      await settleAttempt(context, claimed!, { kind: 'published', externalId: 'late-1' })
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'published' })
    })
  })

  describe('deploy-safe publishing', () => {
    it('queues an attempt abandoned before sending again, without counting it', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      const claimed = await claimNext(context)
      advance(11 * 60_000)
      expect(await sweep(context)).toEqual([])
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'queued', lastError: 'abandoned', attemptCount: 0 })
      const [attempt] = await db.select().from(attempts).where(eq(attempts.id, claimed!.attemptId))
      expect(attempt).toMatchObject({ outcome: 'failed_retryable', errorCode: 'abandoned', sentAt: null })
      // The dead engine's late result cannot send any more: its attempt is closed.
      await expect(markSent(context, claimed!.attemptId)).rejects.toBeInstanceOf(AttemptClosedError)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'published', attemptCount: 1 })
    })

    it('an attempt closed by a stopping engine sends nothing and leaves its job queued', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      const claimed = await claimNext(context)
      adapter.beforeVisible = async () => { expect(await requeueUnsent(context, [claimed!.attemptId], 'interrupted')).toHaveLength(1) }
      expect(await executeClaimed(context, claimed!)).toBe(interrupted)
      expect(adapter.outcomes).toEqual([])
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'queued', lastError: 'interrupted', attemptCount: 0 })
      const kinds = (await db.select().from(events).where(eq(events.organizationId, org)).orderBy(events.id)).map(row => row.kind)
      expect(kinds).toEqual(['channel.connected', 'job.queued', 'job.running', 'job.requeued'])
    })

    it('never requeues an attempt that already sent its visible request', async () => {
      const [channel] = await connect()
      await submitJobs(context, submission([channel!.id]))
      advance(60 * 60_000)
      const claimed = await claimNext(context)
      await markSent(context, claimed!.attemptId)
      expect(await requeueUnsent(context, [claimed!.attemptId], 'interrupted')).toEqual([])
    })

    it('a stopping worker requeues a publish held before sending, within its grace', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      let release!: () => void
      let held!: () => void
      const reached = new Promise<void>(resolve => { held = resolve })
      adapter.beforeVisible = () => new Promise<void>(resolve => { release = resolve; held() })
      const worker = new Worker(context, { concurrency: 1, pollMs: 60_000 })
      worker.start()
      await reached
      const started = Date.now()
      await worker.stop(2_000)
      expect(Date.now() - started).toBeLessThan(3_500)
      release()
      await new Promise(resolve => setTimeout(resolve, 200))
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'queued', lastError: 'interrupted' })
    }, 20_000)

    it('readiness reports a stalled worker and a due job waiting 15 minutes', async () => {
      const [channel] = await connect()
      await submitJobs(context, submission([channel!.id]))
      expect(await publishingHealth(context, undefined)).toMatchObject({ publishing: 'off', oldestDueJob: null })
      const fresh = { enabled: true, lastTickAt: now, pollMs: 5_000 }
      advance(60 * 60_000)
      expect(await publishingHealth(context, { ...fresh, lastTickAt: now })).toMatchObject({ publishing: 'ok', oldestDueJob: { waitingSeconds: 0 } })
      advance(15 * 60_000)
      expect(await publishingHealth(context, { ...fresh, lastTickAt: now })).toMatchObject({ publishing: 'late', oldestDueJob: { waitingSeconds: 900 } })
      expect(await publishingHealth(context, { ...fresh, lastTickAt: new Date(now.getTime() - 61_000) })).toMatchObject({ publishing: 'stalled' })
    })
  })

  describe('resolving uncertain jobs', () => {
    async function uncertainJob() {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      return { channel: channel!, input, job: (await listJobs(context, org, input.postId)).jobs[0]! }
    }

    it('a person settles it as published with the platform ID, or as not published', async () => {
      const { job } = await uncertainJob()
      await expect(resolveJob(context, job.id, { organizationId: 'other-org', outcome: 'not_published', resolvedByUserId: 'u1' })).rejects.toMatchObject({ code: 'not_found' })
      expect(await resolveJob(context, job.id, { organizationId: org, outcome: 'published', externalId: '123_456', url: 'https://www.facebook.com/123_456', resolvedByUserId: 'u1' }))
        .toMatchObject({ job: { state: 'published', receipt: { externalId: '123_456', settledBy: 'operator' } } })
      await expect(resolveJob(context, job.id, { organizationId: org, outcome: 'not_published', resolvedByUserId: 'u1' })).rejects.toMatchObject({ code: 'not_uncertain' })
      const [event] = await db.select().from(events).where(eq(events.kind, 'job.resolved'))
      expect(event).toMatchObject({ jobId: job.id, detail: { outcome: 'published', resolvedByUserId: 'u1' } })

      const second = await uncertainJob()
      expect(await resolveJob(context, second.job.id, { organizationId: org, outcome: 'not_published', resolvedByUserId: 'u1' }))
        .toMatchObject({ job: { state: 'failed', lastError: 'resolved_not_published' } })
    })

    it('refuses a platform ID another post of the channel already has', async () => {
      const first = await uncertainJob()
      await resolveJob(context, first.job.id, { organizationId: org, outcome: 'published', externalId: 'same', resolvedByUserId: 'u1' })
      const input = submission([first.channel.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.outcomes = [{ kind: 'uncertain', code: 'response_lost', detail: 'timeout' }]
      await runDue()
      const [job] = (await listJobs(context, org, input.postId)).jobs
      await expect(resolveJob(context, job!.id, { organizationId: org, outcome: 'published', externalId: 'same', resolvedByUserId: 'u1' })).rejects.toMatchObject({ code: 'receipt_taken' })
    })
  })

  describe('platforms and media this engine cannot serve', () => {
    it('fails a job definitely when its platform is not configured, instead of turning it uncertain', async () => {
      const [channel] = await connect()
      await submitJobs(context, submission([channel!.id]))
      advance(60 * 60_000)
      const claimed = await claimNext(context)
      context.adapters.delete('meta')
      expect(await executeClaimed(context, claimed!)).toMatchObject({ kind: 'failed', retryable: false, code: 'platform_unavailable' })
      const [job] = await db.select().from(jobs).where(eq(jobs.id, claimed!.jobId))
      expect(job).toMatchObject({ state: 'failed', lastError: 'platform_unavailable' })
    })
  })

  describe('worker lanes', () => {
    it('gives video and browser jobs their own slots, so they cannot hold standard posts back', async () => {
      const [page] = await connect()
      const stored = await storeMedia(context, org, 'clip.mp4', 'video/mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), randomBytes(64)]))
      const reel = submission([page!.id], { mediaIds: [stored.id] })
      const photo = submission([page!.id], { publishAt: new Date(now.getTime() + 61 * 60_000).toISOString() })
      await submitJobs(context, reel)
      await submitJobs(context, photo)
      expect((await listJobs(context, org, reel.postId)).jobs[0]).toBeDefined()
      const [reelJob] = await db.select().from(jobs).where(eq(jobs.postId, reel.postId))
      const [photoJob] = await db.select().from(jobs).where(eq(jobs.postId, photo.postId))
      expect([reelJob!.lane, photoJob!.lane]).toEqual(['video', 'standard'])
      advance(62 * 60_000)
      // The video slot is full: only a standard job can be claimed, though the reel is older.
      expect(await claimNext(context, ['standard'])).toMatchObject({ jobId: photoJob!.id, lane: 'standard' })
      expect(await claimNext(context, ['standard'])).toBeNull()
      expect(await claimNext(context, ['video'])).toMatchObject({ jobId: reelJob!.id, lane: 'video' })
    })
  })

  describe('token check', () => {
    it('proves each token once a day and marks a refused one needs_reauth before a post is due', async () => {
      const [first, second] = await connect(['Bottega', 'Forno'])
      expect(await checkDueTokens(context)).toMatchObject({ checked: 2, valid: 2, refused: 0 })
      expect(await checkDueTokens(context)).toMatchObject({ checked: 0 })
      advance(25 * 60 * 60_000)
      adapter.checkWith = async () => { throw new ReauthRequired('Error validating access token: The user has not authorized application.') }
      expect(await checkDueTokens(context)).toMatchObject({ checked: 2, refused: 2 })
      const listed = await listChannels(context, org)
      expect(listed.map(channel => channel.status)).toEqual(['needs_reauth', 'needs_reauth'])
      const kinds = (await db.select().from(events).where(eq(events.channelId, first!.id))).map(row => row.kind)
      expect(kinds).toContain('channel.needs_reauth')
      // Inactive channels are not checked again.
      advance(25 * 60 * 60_000)
      expect(await checkDueTokens(context)).toMatchObject({ checked: 0 })
      expect(second).toBeDefined()
    })

    it('a read the platform refuses waits for the next daily check, without marking the login', async () => {
      await connect()
      adapter.checkWith = async () => { throw Object.assign(new Error('Unsupported get request'), { failure: { kind: 'http', status: 400, code: 100, subcode: 33, transient: false, message: 'x' } }) }
      expect(await checkDueTokens(context)).toMatchObject({ checked: 0, failed: 1 })
      expect(await checkDueTokens(context)).toMatchObject({ checked: 0, failed: 0 })
      expect((await listChannels(context, org)).map(channel => channel.status)).toEqual(['active'])
      advance(25 * 60 * 60_000)
      adapter.checkWith = async () => undefined
      expect(await checkDueTokens(context)).toMatchObject({ checked: 1, valid: 1 })
    })

    it('an account Meta hides from its login for three days needs a new login, unless a check passes meanwhile', async () => {
      const [channel] = await connect()
      const hidden = async () => { throw Object.assign(new Error('Unsupported get request'), { failure: { kind: 'http', status: 400, code: 100, subcode: 33, transient: false, message: 'x' } }) }
      const status = async () => (await listChannels(context, org))[0]!.status
      adapter.checkWith = hidden
      for (let day = 0; day < 3; day++) {
        expect(await checkDueTokens(context)).toMatchObject({ refused: 0, failed: 1 })
        advance(24 * 60 * 60_000 + 1)
      }
      expect(await status()).toBe('active')
      // One that passes starts the three days over.
      adapter.checkWith = async () => undefined
      expect(await checkDueTokens(context)).toMatchObject({ valid: 1 })
      adapter.checkWith = hidden
      for (let day = 0; day < 2; day++) {
        advance(25 * 60 * 60_000)
        expect(await checkDueTokens(context)).toMatchObject({ refused: 0, failed: 1 })
      }
      advance(25 * 60 * 60_000)
      expect(await checkDueTokens(context)).toMatchObject({ refused: 1, failed: 0 })
      expect(await status()).toBe('needs_reauth')
      const last = (await db.select().from(events).where(eq(events.channelId, channel!.id)).orderBy(events.id)).at(-1)
      expect(last).toMatchObject({ kind: 'channel.needs_reauth', detail: { reason: 'token_check_refused' } })
    })

    it('another refusal of the read never marks the login, however long it lasts', async () => {
      await connect()
      adapter.checkWith = async () => { throw Object.assign(new Error('Permission'), { failure: { kind: 'http', status: 403, code: 10, transient: false, message: 'x' } }) }
      for (let day = 0; day < 5; day++) {
        expect(await checkDueTokens(context)).toMatchObject({ refused: 0, failed: 1 })
        advance(25 * 60 * 60_000)
      }
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'active' })
    })

    it('a transient error leaves the channel active and due again', async () => {
      await connect()
      adapter.checkWith = async () => { throw new Error('socket hang up') }
      expect(await checkDueTokens(context)).toMatchObject({ checked: 0, failed: 1 })
      adapter.checkWith = async () => undefined
      expect(await checkDueTokens(context)).toMatchObject({ checked: 1, valid: 1 })
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'active' })
    })

    it('a background read refused for the token marks the channel needs_reauth', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      await runDue()
      adapter.metricsWith = async () => { throw new ReauthRequired('Error validating access token') }
      advance(2 * 60 * 60_000)
      await collectDueMetrics(context)
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'needs_reauth' })
    })
  })

  describe('channels', () => {
    it('refuses to disable a channel with unsettled jobs, then removes its credential', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      await expect(disableChannel(context, org, channel!.id)).rejects.toMatchObject({ code: 'channel_busy' })
      await cancelJobs(context, org, input.postId, 1)
      await disableChannel(context, org, channel!.id)
      expect(await db.select().from(channelCredentials).where(eq(channelCredentials.channelId, channel!.id))).toHaveLength(0)
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'disabled' })
    })

    it('records events for each state change', async () => {
      const [channel] = await connect()
      const input = submission([channel!.id])
      await submitJobs(context, input)
      advance(60 * 60_000)
      await runDue()
      const kinds = (await db.select().from(events).where(eq(events.organizationId, org)).orderBy(events.id)).map(row => row.kind)
      expect(kinds).toEqual(['channel.connected', 'job.queued', 'job.running', 'job.published'])
    })
  })

  describe('token refresh', () => {
    async function imported(expiresAt: Date | null) {
      return (await importChannel(context, { organizationId: org, providerAppId: 'meta-agency', kind: 'facebook_page', externalId: `page-${randomUUID()}`,
        name: 'Imported', credential: { accessToken: 'old-access', refreshToken: 'refresh-secret', expiresAt } })).channelId
    }

    it('renews an expiring token before publishing and keeps the refresh token', async () => {
      const channelId = await imported(new Date(now.getTime() + 61 * 60_000))
      const input = submission([channelId])
      await submitJobs(context, input)
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.refreshes).toEqual([{ accessToken: 'old-access', refreshToken: 'refresh-secret', expiresAt: new Date(now.getTime() + 60_000) }])
      expect(adapter.published[0]!.token).toBe('renewed-1')
      expect(await readCredential(context, db, channelId)).toEqual({ accessToken: 'renewed-1', refreshToken: 'refresh-secret', expiresAt: new Date('2030-01-01T12:00:00Z') })
      const kinds = (await db.select().from(events).where(eq(events.channelId, channelId)).orderBy(events.id)).map(row => row.kind)
      expect(kinds).toContain('channel.token_refreshed')
    })

    it('leaves a token with time to spare alone', async () => {
      const channelId = await imported(new Date(now.getTime() + 2 * 60 * 60_000))
      await submitJobs(context, submission([channelId]))
      advance(60 * 60_000)
      await runDue()
      expect(adapter.refreshes).toHaveLength(0)
      expect(adapter.published[0]!.token).toBe('old-access')
    })

    it('retries a job whose refresh failed in transit', async () => {
      const channelId = await imported(new Date(now.getTime() + 60 * 60_000))
      const input = submission([channelId])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.refreshWith = async () => { throw new Error('ECONNRESET') }
      expect(await runDue()).toMatchObject({ kind: 'failed', retryable: true, code: 'token_refresh_failed' })
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'queued' })
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'active' })
    })

    it('leaves a channel reconnected while its old grant was being renewed active, when the platform then refuses the old grant', async () => {
      const channelId = await imported(new Date(now.getTime() + 60_000))
      const [row] = await db.select().from(channels).where(eq(channels.id, channelId))
      adapter.refreshWith = async () => {
        // The owner connects the channel again while the old grant's renewal is in flight; the platform then refuses the old refresh token.
        await importChannel(context, { organizationId: org, providerAppId: 'meta-agency', kind: 'facebook_page', externalId: row!.externalId, name: 'Imported',
          credential: { accessToken: 'reconnected-access', refreshToken: 'reconnected-refresh', expiresAt: new Date(now.getTime() + 2 * 60 * 60_000) } })
        throw new ReauthRequired('invalid_grant')
      }
      expect(await channelAccessToken(context, row!, await resolveProviderApp(context, db, 'meta-agency'))).toBe('reconnected-access')
      expect(adapter.refreshes).toHaveLength(1)
      expect((await listChannels(context, org)).find(channel => channel.id === channelId)).toMatchObject({ status: 'active' })
      expect(await readCredential(context, db, channelId)).toMatchObject({ accessToken: 'reconnected-access', refreshToken: 'reconnected-refresh' })
      const kinds = (await db.select().from(events).where(eq(events.channelId, channelId))).map(event => event.kind)
      expect(kinds).not.toContain('channel.needs_reauth')
    })

    it('marks the channel for reconnection when the platform refuses the grant', async () => {
      const channelId = await imported(new Date(now.getTime() + 60 * 60_000))
      const input = submission([channelId])
      await submitJobs(context, input)
      advance(60 * 60_000)
      adapter.refreshWith = async () => { throw new ReauthRequired('revoked') }
      expect(await runDue()).toMatchObject({ kind: 'failed', retryable: false })
      expect((await listJobs(context, org, input.postId)).jobs[0]).toMatchObject({ state: 'failed' })
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'needs_reauth' })
    })

    it('renews idle keep-alive grants that are about to lapse', async () => {
      const soon = await imported(new Date(now.getTime() + 60_000))
      await imported(new Date(now.getTime() + 24 * 60 * 60_000))
      expect(await refreshIdleCredentials(context)).toBe(0)
      adapter.keepAlive = true
      expect(await refreshIdleCredentials(context)).toBe(1)
      expect((await readCredential(context, db, soon)).accessToken).toBe('renewed-1')
    })

    it('imports only channel kinds the provider app can hold, for tenants it may serve', async () => {
      await expect(importChannel(context, { organizationId: org, providerAppId: 'meta-agency', kind: 'youtube_channel', externalId: 'UCx', name: 'x',
        credential: { accessToken: 'a', expiresAt: null } })).rejects.toMatchObject({ code: 'unsupported_channel' })
      await expect(importChannel(context, { organizationId: org, providerAppId: 'meta-tenant', kind: 'facebook_page', externalId: '1', name: 'x',
        credential: { accessToken: 'a', expiresAt: null } })).rejects.toMatchObject({ code: 'not_found' })
    })
  })

  describe('vault', () => {
    it('seals logins to the runner, replaces them in place and lists no secrets', async () => {
      const runner = runnerKeyPair()
      const input = { organizationId: org, platform: 'tiktok' as const, handle: 'studio.esempio' }
      const first = await putBrowserAccount(db, runner.publicKey, input, { username: 'studio.esempio', password: 'first-password' })
      expect(first.created).toBe(true)
      await db.update(browserAccounts).set({ status: 'active' }).where(eq(browserAccounts.id, first.id))
      const second = await putBrowserAccount(db, runner.publicKey, input, { username: 'studio.esempio', password: 'second-password', totp: 'JBSWY3DPEHPK3PXP' })
      expect(second).toEqual({ id: first.id, created: false })

      const [row] = await db.select().from(browserAccounts).where(eq(browserAccounts.id, first.id))
      expect(row!.status).toBe('needs_login')
      expect(row!.ciphertext.includes(Buffer.from('second-password'))).toBe(false)
      expect(JSON.parse(openSecret(runner.privateKey, first.id, row!))).toEqual({ username: 'studio.esempio', password: 'second-password', totp: 'JBSWY3DPEHPK3PXP' })

      const listed = await listBrowserAccounts(db, org)
      expect(listed).toEqual([expect.objectContaining({ id: first.id, platform: 'tiktok', handle: 'studio.esempio', status: 'needs_login' })])
      expect(Object.keys(listed[0]!)).not.toContain('ciphertext')
      expect(await listBrowserAccounts(db, 'another-org')).toEqual([])
      const kinds = (await db.select({ kind: events.kind }).from(events).where(eq(events.organizationId, org))).map(event => event.kind)
      expect(kinds).toEqual(['browser_account.created', 'browser_account.replaced'])
    })
  })


  describe('browser channels', () => {
    it('links LinkedIn logins to a profile or a Page, and other platforms to the account', async () => {
      const runner = runnerKeyPair()
      const member = await putBrowserAccount(db, runner.publicKey, { organizationId: org, platform: 'linkedin', handle: 'luciano-nery' }, { username: 'u', password: 'p' })
      const pageLogin = await putBrowserAccount(db, runner.publicKey, { organizationId: org, platform: 'linkedin', handle: 'studio-esempio' }, { username: 'u', password: 'p' })
      const reddit = await putBrowserAccount(db, runner.publicKey, { organizationId: org, platform: 'reddit', handle: 'studioesempio' }, { username: 'u', password: 'p' })
      const profile = await linkBrowserChannel(db, org, member.id)
      const page = await linkBrowserChannel(db, org, pageLogin.id, { page: '12345678', name: 'Studio Esempio' })
      const subreddit = await linkBrowserChannel(db, org, reddit.id)
      const rows = await db.select().from(channels).where(inArray(channels.id, [profile.channelId, page.channelId, subreddit.channelId]))
      expect(rows.map(row => [row.platform, row.kind, row.externalId, row.name]).sort()).toEqual([
        ['linkedin', 'linkedin_page', '12345678', 'Studio Esempio'],
        ['linkedin', 'linkedin_profile', 'luciano-nery', '@luciano-nery'],
        ['reddit', 'reddit_account', 'studioesempio', '@studioesempio'],
      ])
      await expect(linkBrowserChannel(db, org, reddit.id, { page: '1' })).rejects.toMatchObject({ code: 'unsupported_channel' })
    })

    it('holds a Threads profile connected through its API beside one in the browser, and posts with it', async () => {
      await db.insert(providerApps).values({ id: 'threads-agency', platform: 'threads', externalAppId: '444', ownerKind: 'agency', secretRef: 'threads-agency' }).onConflictDoNothing()
      context.providerSecrets.set('threads-agency', 'threads-secret')
      const requests: string[] = []
      const answers: Record<string, object> = {
        'POST /oauth/access_token': { access_token: 'short' }, 'GET /access_token': { access_token: 'long', expires_in: 5_184_000 }, 'GET /v1.0/me': { id: '26', username: 'bottega' },
        // The test's clock is past the 60 days the token was given: it is renewed first.
        'GET /refresh_access_token': { access_token: 'renewed', expires_in: 5_184_000 },
        'GET /v1.0/26/threads_publishing_limit': { data: [{ quota_usage: 1, config: { quota_total: 250, quota_duration: 86_400 } }] },
        'POST /v1.0/26/threads': { id: '10' }, 'GET /v1.0/10': { status: 'FINISHED' }, 'POST /v1.0/26/threads_publish': { id: '100' }, 'GET /v1.0/100': { permalink: 'https://www.threads.com/p' },
      }
      const api = new ThreadsAdapter({ redirectUri: 'https://dash-api.example.com/threads', fetch: (async (input: URL, init?: RequestInit) => {
        const request = `${init?.method} ${input.pathname}`
        requests.push(request)
        return Response.json(answers[request])
      }) as typeof fetch })
      context.adapters.set('threads', withBrowser(api, new BrowserAdapter({} as RunnerClient, browserRules.threads)))
      const login = await putBrowserAccount(db, runnerKeyPair().publicKey, { organizationId: org, platform: 'threads', handle: 'forno' }, { username: 'u', password: 'p' })
      const inBrowser = await linkBrowserChannel(db, org, login.id)
      await db.update(channels).set({ status: 'active' }).where(eq(channels.id, inBrowser.channelId))
      await finishConnect(context, org, (await startConnect(context, org, 'threads-agency')).state, 'code')

      const listed = Object.fromEntries((await listChannels(context, org)).map(channel => [channel.kind, channel]))
      expect(listed.threads_profile).toMatchObject({ name: '@bottega', status: 'active', formats: ['post', 'thread'], replies: { available: true, maxLength: 500 },
        hidesComments: true, deletesReplies: true, deletesPosts: ['post', 'thread'], messages: { available: false, reason: 'not_supported' } })
      expect(listed.threads_account).toMatchObject({ name: '@forno', status: 'active', formats: ['post', 'thread'], replies: { available: true }, hidesComments: false, deletesReplies: false,
        deletesPosts: [], messages: { available: true } })

      await submitJobs(context, submission([listed.threads_profile!.id]))
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published', externalId: '100', url: 'https://www.threads.com/p' })
      expect(requests.filter(request => request.endsWith('threads_publish'))).toHaveLength(1)
    })

    it('posts to a LinkedIn profile through its API until its login ends', async () => {
      await db.insert(providerApps).values({ id: 'linkedin-agency', platform: 'linkedin', externalAppId: '78abcdefgh', ownerKind: 'agency', secretRef: 'linkedin-agency' }).onConflictDoNothing()
      context.providerSecrets.set('linkedin-agency', 'linkedin-secret')
      const requests: string[] = []
      const urn = 'urn:li:share:7000000000000000001'
      const lifetime = Math.round((now.getTime() - Date.now()) / 1000) + 3 * 86_400
      const api = new LinkedInAdapter({ redirectUri: 'https://dash-api.example.com/linkedin', fetch: (async (input: URL, init?: RequestInit) => {
        const request = `${init?.method} ${input.pathname}`
        requests.push(request)
        if (request === 'POST /oauth/v2/accessToken') return Response.json({ access_token: 'member', expires_in: lifetime, scope: 'openid,profile,w_member_social' })
        if (request === 'GET /v2/userinfo') return Response.json({ sub: '782bbtaQ', name: 'Ada Rossi' })
        return new Response(null, { status: 201, headers: { 'x-restli-id': urn } })
      }) as typeof fetch })
      context.adapters.set('linkedin', linkedInWithBrowser(api, new BrowserAdapter({} as RunnerClient, browserRules.linkedin)))
      await finishConnect(context, org, (await startConnect(context, org, 'linkedin-agency')).state, 'code')
      const channel = (await listChannels(context, org)).find(value => value.kind === 'linkedin_member')!
      expect(channel).toMatchObject({ name: 'Ada Rossi', status: 'active', formats: ['post'], replies: { available: false }, messages: { available: false },
        deletesPosts: ['post'], editsPosts: ['post'], deletesReplies: false, hidesComments: false })
      await submitJobs(context, submission([channel.id]))
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published', externalId: urn, url: `https://www.linkedin.com/feed/update/${urn}/` })
      expect(requests.filter(request => request === 'POST /rest/posts')).toHaveLength(1)
      // Nothing renews it: once it has ended a new post is refused at once.
      advance(4 * 86_400_000)
      await expect(submitJobs(context, submission([channel.id]))).rejects.toMatchObject({ code: 'channel_access_expired' })
    })

    it('connects only the chosen places of a Google login that manages several', async () => {
      await db.insert(providerApps).values({ id: 'gbp-agency', platform: 'google_business', externalAppId: '1-a.apps.googleusercontent.com', ownerKind: 'agency', secretRef: 'gbp-agency' }).onConflictDoNothing()
      context.providerSecrets.set('gbp-agency', 'gbp-secret')
      let places = ['22', '23']
      const requests: string[] = []
      context.adapters.set('google_business', new GoogleBusinessAdapter({ redirectUri: 'https://dash-api.example.com/google-business', fetch: (async (input: URL, init?: RequestInit) => {
        requests.push(`${init?.method} ${input.pathname}`)
        if (input.pathname === '/token') return Response.json({ access_token: 'owner', refresh_token: 'r1', expires_in: 3_599 })
        if (input.pathname === '/v1/accounts') return Response.json({ accounts: [{ name: 'accounts/11' }] })
        if (input.pathname.endsWith('/locations')) return Response.json({ locations: places.map(id => ({ name: `locations/${id}`, title: `Forno ${id}`, storefrontAddress: { locality: 'Bari' } })) })
        return Response.json({ name: 'accounts/11/locations/23/localPosts/33', state: 'LIVE' })
      }) as typeof fetch }))
      const connect = async (accountIds?: string[]) => finishConnect(context, org, (await startConnect(context, org, 'gbp-agency', accountIds)).state, 'code')
      const choose = { status: 409, code: 'choose_account', detail: { restart: true } }
      const { state } = await startConnect(context, org, 'gbp-agency')
      await expect(connectChoice(context, org, state)).rejects.toMatchObject({ status: 404 })
      await expect(finishConnect(context, org, state, 'code')).rejects.toMatchObject(choose)
      expect(await connectChoice(context, org, state)).toEqual({ providerAppId: 'gbp-agency', accounts: [
        { externalId: 'accounts/11/locations/22', name: 'Forno 22', detail: 'Bari' }, { externalId: 'accounts/11/locations/23', name: 'Forno 23', detail: 'Bari' }] })
      await expect(connectChoice(context, 'org-b', state)).rejects.toMatchObject({ status: 404 })
      // The state is spent all the same, and the names go after half an hour.
      await expect(finishConnect(context, org, state, 'code')).rejects.toMatchObject({ code: 'invalid_state' })
      advance(30 * 60_000)
      await expect(connectChoice(context, org, state)).rejects.toMatchObject({ status: 404 })
      await expect(connect(['accounts/11/locations/99'])).rejects.toMatchObject(choose)
      expect(await listChannels(context, org)).toEqual([])
      expect(await connect(['accounts/11/locations/23'])).toMatchObject({ saved: true, channels: [{ kind: 'google_location', name: 'Forno 23', formats: ['update'], editsPosts: ['update'], deletesPosts: ['update'] }] })
      places = ['22']
      expect((await connect()).channels).toMatchObject([{ name: 'Forno 22' }])
      const channel = (await listChannels(context, org)).find(value => value.name === 'Forno 23')!
      await submitJobs(context, submission([channel.id]))
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published', externalId: 'accounts/11/locations/23/localPosts/33' })
      expect(requests.filter(request => request.endsWith('/localPosts'))).toHaveLength(1)
      // Where the platform asks which accounts itself, naming them here is refused.
      await expect(startConnect(context, org, 'meta-agency', ['x'])).rejects.toMatchObject({ code: 'not_supported' })
    })

    it('link, log in through the runner, publish an MP4 with heartbeats the sweeper respects', async () => {
      const runner = runnerKeyPair()
      const tiktok = new FakeAdapter()
      ;(tiktok as unknown as { platform: string }).platform = 'tiktok'
      context.adapters.set('tiktok', tiktok)
      const account = await putBrowserAccount(db, runner.publicKey, { organizationId: org, platform: 'tiktok', handle: 'studio.esempio' }, { username: 'u', password: 'p' })
      const linked = await linkBrowserChannel(db, org, account.id)
      expect(await linkBrowserChannel(db, org, account.id)).toEqual({ channelId: linked.channelId, created: false })
      expect((await listChannels(context, org)).find(channel => channel.id === linked.channelId)).toMatchObject({ kind: 'tiktok_account', status: 'needs_reauth', name: '@studio.esempio' })

      const loginAction = '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a'
      context.runner = { get: async () => ({ id: loginAction, actionId: 'login', kind: 'login', accountId: account.id, state: 'succeeded', visible: false }) } as unknown as RunnerClient
      expect(await checkBrowserLogin(context, org, account.id, loginAction)).toMatchObject({ state: 'succeeded' })
      expect((await listBrowserAccounts(db, org))[0]!.status).toBe('active')
      expect((await listChannels(context, org)).find(channel => channel.id === linked.channelId)!.status).toBe('active')

      const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), randomBytes(64)])
      const video = await storeMedia(context, org, 'clip.mp4', 'video/mp4', mp4)
      context.publicMedia = { baseUrl: 'https://dash-api.example.com/api/social/media', key: publicMediaKey('s'.repeat(40)), lifetimeMs: 60 * 60_000 }
      expect(video).toMatchObject({ mimeType: 'video/mp4', width: null })
      const input = submission([linked.channelId], { mediaIds: [video.id] })
      await submitJobs(context, input)
      advance(60 * 60_000)

      // The fake waits like the runner does: it beats, the clock passes the sweep window, then it finishes.
      tiktok.publish = async (_app: unknown, publishInput: PublishInput) => {
        tiktok.published.push(publishInput)
        advance(11 * 60_000)
        await publishInput.heartbeat!()
        expect(await sweep(context)).toEqual([])
        return { kind: 'published' as const, externalId: '7400000000000000000' }
      }
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(tiktok.published[0]).toMatchObject({ token: '', browserAccount: { id: account.id, handle: 'studio.esempio' } })
      expect(tiktok.published[0]!.browserAccount!.sealed.ciphertext.length).toBeGreaterThan(16)
      const [attempt] = await db.select().from(attempts)
      expect(attempt!.heartbeatAt).not.toBeNull()
    })
  })

  describe('post metrics', () => {
    async function published() {
      const [channel] = await connect()
      const input = submission([channel!.id])
      const { jobs: [job] } = await submitJobs(context, input)
      advance(60 * 60_000)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      return { channel: channel!, job: job! }
    }

    it('reads published posts, stores their numbers and schedules the next read', async () => {
      const { channel, job } = await published()
      expect(await collectDueMetrics(context)).toEqual({ collected: 1, failed: 0 })
      expect(adapter.metricsCalls[0]).toMatchObject({ externalId: 'post-1', token: `token-Bottega-secret`, channel: { id: channel.id, kind: 'facebook_page' } })
      const [row] = await db.select().from(postMetrics)
      expect(row).toMatchObject({ jobId: job.id, values: { likes: 3, comments: 1, views: 40 }, unavailable: ['reach'], failureCount: 0 })
      expect(row!.nextCollectAt.getTime() - now.getTime()).toBe(60 * 60_000)

      // Not due again until the next read.
      expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 0 })
      expect(await readMetrics(context, org, [job.id])).toEqual([{ jobId: job.id, channelId: channel.id, values: { likes: 3, comments: 1, views: 40 },
        unavailable: ['reach'], collectedAt: now.toISOString() }])
      expect(await readMetrics(context, 'other-org', [job.id])).toEqual([])

      // Two weeks on, reads are daily.
      advance(15 * 86_400_000)
      expect(await collectDueMetrics(context)).toEqual({ collected: 1, failed: 0 })
      const [later] = await db.select().from(postMetrics)
      expect(later!.nextCollectAt.getTime() - now.getTime()).toBe(24 * 60 * 60_000)
    })

    it('reads how a poll goes only for a post that has one, and keeps the last results', async () => {
      const { job } = await published()
      await collectDueMetrics(context)
      expect(adapter.metricsCalls.at(-1)!.poll).toBeUndefined()
      await db.update(jobs).set({ payload: sql`jsonb_set(${jobs.payload}, '{settings}', '{"poll":["Pizza","Pane"]}')` })
      const poll = { options: [{ text: 'Pizza', share: 0.25 }, { text: 'Pane', share: 0.75 }], votes: 4, closesAt: null }
      adapter.metricsWith = async () => ({ values: { likes: 4 }, unavailable: [], poll })
      advance(61 * 60_000)
      await collectDueMetrics(context)
      expect(adapter.metricsCalls.at(-1)!.poll).toBe(true)
      const readAt = now.toISOString()
      expect(await readMetrics(context, org, [job.id])).toMatchObject([{ values: { likes: 4 }, poll: { ...poll, readAt } }])
      // A read without results leaves the last ones, with their own time.
      adapter.metricsWith = async () => ({ values: { likes: 5 }, unavailable: [] })
      advance(61 * 60_000)
      await collectDueMetrics(context)
      expect(await readMetrics(context, org, [job.id])).toMatchObject([{ values: { likes: 5 }, poll: { ...poll, readAt }, collectedAt: now.toISOString() }])
      expect(await readMetrics(context, 'other-org', [job.id])).toEqual([])
      // The login ended after the numbers were read: they are saved, the last results stay, and the channel asks for a new login.
      adapter.metricsWith = async () => ({ values: { likes: 6 }, unavailable: [], loginEnded: true })
      advance(61 * 60_000)
      expect(await collectDueMetrics(context)).toEqual({ collected: 1, failed: 0 })
      expect(await readMetrics(context, org, [job.id])).toMatchObject([{ values: { likes: 6 }, poll: { ...poll, readAt }, collectedAt: now.toISOString() }])
      expect((await listChannels(context, org))[0]).toMatchObject({ status: 'needs_reauth' })
    })

    it('keeps the last numbers and backs off when a read fails', async () => {
      const { job } = await published()
      await collectDueMetrics(context)
      adapter.metricsWith = async () => { throw new Error('Graph GET /x returned 500') }
      advance(61 * 60_000)
      expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 1 })
      const [row] = await db.select().from(postMetrics)
      expect(row).toMatchObject({ values: { likes: 3 }, failureCount: 1, lastError: 'Graph GET /x returned 500' })
      expect(row!.nextCollectAt.getTime() - now.getTime()).toBe(60 * 60_000)
      advance(61 * 60_000)
      await collectDueMetrics(context)
      const [second] = await db.select().from(postMetrics)
      expect(second!.failureCount).toBe(2)
      expect(second!.nextCollectAt.getTime() - now.getTime()).toBe(2 * 60 * 60_000)
      // The job and channel are untouched.
      expect((await listJobs(context, org, job.postId)).jobs[0]).toMatchObject({ state: 'published' })
    })

    it('records a post deleted on the platform after four reads in a row without it, and lists it', async () => {
      const { job, channel } = await published()
      const gone = async () => { throw new PostGone('Post not found on the account') }
      const next = async () => {
        const [row] = await db.select().from(postMetrics)
        if (row) advance(row.nextCollectAt.getTime() - now.getTime() + 1_000)
        return collectDueMetrics(context)
      }
      const deletedAt = async () => (await listJobs(context, org, job.postId)).jobs[0]!.deletedAt
      const since = new Date(now)
      await next()
      adapter.metricsWith = gone
      for (let read = 0; read < 3; read++) await next()
      // A read that fails for another reason breaks the run.
      adapter.metricsWith = async () => { throw new Error('down') }
      await next()
      adapter.metricsWith = gone
      for (let read = 0; read < 3; read++) await next()
      expect(await deletedAt()).toBeNull()
      expect(await listDeletedPosts(context, org, since)).toEqual({ posts: [] })
      expect(await next()).toEqual({ collected: 0, failed: 1 })
      expect(await deletedAt()).toBe(now.toISOString())
      expect(await listDeletedPosts(context, org, since)).toEqual({ posts: [{ jobId: job.id, postId: job.postId, channelId: channel.id, deletedAt: now.toISOString() }] })
      expect(await listDeletedPosts(context, 'other-org', since)).toEqual({ posts: [] })
      expect(await listDeletedPosts(context, org, new Date(now.getTime() + 1))).toEqual({ posts: [] })
      expect(await db.select({ detail: events.detail }).from(events).where(eq(events.kind, 'job.deleted'))).toEqual([{ detail: { postId: job.postId, automatic: true } }])
      // The numbers read so far stay, and it is not read again.
      expect(await readMetrics(context, org, [job.id])).toMatchObject([{ values: { likes: 3 } }])
      expect(await next()).toEqual({ collected: 0, failed: 0 })
    })

    it('never takes a post whose numbers were never read for deleted', async () => {
      const { job } = await published()
      adapter.metricsWith = async () => { throw new PostGone('Post not found on the account') }
      for (let read = 0; read < 6; read++) {
        await collectDueMetrics(context)
        advance(25 * 60 * 60_000)
      }
      expect((await db.select().from(postMetrics))[0]!.failureCount).toBe(6)
      expect((await listJobs(context, org, job.postId)).jobs[0]).toMatchObject({ state: 'published', deletedAt: null })
    })

    it('leaves out a post never read successfully, inactive channels and posts past the window', async () => {
      adapter.metricsWith = async () => { throw new Error('down') }
      const { job, channel } = await published()
      await collectDueMetrics(context)
      expect(await readMetrics(context, org, [job.id])).toEqual([])

      adapter.metricsWith = async () => ({ values: { likes: 1 }, unavailable: [] })
      await disableChannel(context, org, channel.id)
      advance(2 * 60 * 60_000)
      expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 0 })

      await db.update(channels).set({ status: 'active' }).where(eq(channels.id, channel.id))
      advance(91 * 86_400_000)
      expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 0 })
    })

    it('asks day rows from after the last one held, stores them, and serves the last days per tenant', async () => {
      const { channel, job } = await published()
      const publishDay = pacificDay(new Date(job.publishAt))
      expect(publishDay).toBe('2030-01-01')
      adapter.metricsWith = async () => ({ values: { likes: 3, comments: 1, views: 40 }, unavailable: [], days: [
        { day: publishDay, values: { views: 30, likes: 2, comments: 0, shares: 1, watchTimeSeconds: 600, avgViewDurationSeconds: 75 } },
        { day: nextDay(publishDay), values: { views: 50, likes: 4, comments: 1, shares: 2, watchTimeSeconds: 1200, avgViewDurationSeconds: 60 } },
      ] })
      expect(await collectDueMetrics(context)).toEqual({ collected: 1, failed: 0 })
      expect(adapter.metricsCalls.at(-1)!.dayFrom).toBe(publishDay)
      expect(await db.select().from(postMetricDays)).toHaveLength(2)
      expect(await readMetricDays(context, org, [job.id, randomUUID()], 30)).toEqual([{ jobId: job.id, days: [
        { day: publishDay, values: { views: 30, likes: 2, comments: 0, shares: 1, watchTimeSeconds: 600, avgViewDurationSeconds: 75 }, collectedAt: now.toISOString() },
        { day: nextDay(publishDay), values: { views: 50, likes: 4, comments: 1, shares: 2, watchTimeSeconds: 1200, avgViewDurationSeconds: 60 }, collectedAt: now.toISOString() },
      ] }])
      expect(await readMetricDays(context, 'other-org', [job.id], 30)).toEqual([])
      // Existing numbers stay as they were.
      expect(await readMetrics(context, org, [job.id])).toEqual([{ jobId: job.id, channelId: channel.id, values: { likes: 3, comments: 1, views: 40 },
        unavailable: [], collectedAt: now.toISOString() }])

      // The next read starts after the last day held, and a day read again replaces its values.
      advance(60 * 60_000)
      const secondAt = now.toISOString()
      adapter.metricsWith = async () => ({ values: { likes: 4, comments: 1, views: 50 }, unavailable: [], days: [
        { day: nextDay(publishDay), values: { views: 51, likes: 4, comments: 1, shares: 2, watchTimeSeconds: 1250, avgViewDurationSeconds: 61 } },
        { day: nextDay(nextDay(publishDay)), values: { views: 5, likes: 0, comments: 0, shares: 0, watchTimeSeconds: 30, avgViewDurationSeconds: 10 } },
      ] })
      expect(await collectDueMetrics(context)).toEqual({ collected: 1, failed: 0 })
      expect(adapter.metricsCalls.at(-1)!.dayFrom).toBe(nextDay(nextDay(publishDay)))
      const rows = await db.select().from(postMetricDays).orderBy(asc(postMetricDays.day))
      expect(rows.map(row => [row.day, row.values.views])).toEqual([[publishDay, 30], [nextDay(publishDay), 51], [nextDay(nextDay(publishDay)), 5]])

      // Four days on, only the days still inside the window are served: `days` 3 is 3 to 5 January.
      advance(4 * 86_400_000)
      expect(await readMetricDays(context, org, [job.id], 3)).toEqual([{ jobId: job.id, days: [
        { day: nextDay(nextDay(publishDay)), values: expect.objectContaining({ views: 5 }), collectedAt: secondAt },
      ] }])
    })
  })

  describe('analytics and responses', () => {
    const minute = 60_000
    async function published(names = ['Bottega']) {
      const connected = await connect(names)
      const { jobs: created } = await submitJobs(context, submission(connected.map(channel => channel.id)))
      advance(60 * minute)
      for (let index = 0; index < created.length; index++) expect(await runDue()).toMatchObject({ kind: 'published' })
      return { channels: connected, jobs: created }
    }
    const response = (id: string, overrides: Partial<PlatformResponse> = {}): PlatformResponse => ({ externalId: id, parentExternalId: null,
      authorName: 'Mario Rossi', authorHandle: null, text: `text ${id}`, likeCount: 0, replyCount: 0, publishedAt: now, url: null, ...overrides })
    async function browserChannel() {
      const runner = runnerKeyPair()
      const account = await putBrowserAccount(db, runner.publicKey, { organizationId: org, platform: 'reddit', handle: `bottega-${randomUUID().slice(0, 8)}` }, { username: 'u', password: 'p' })
      return (await linkBrowserChannel(db, org, account.id)).channelId
    }

    it('appends a metric sample on each successful read and serves the history oldest first, per tenant', async () => {
      const { jobs: [job] } = await published()
      await collectDueMetrics(context)
      const first = now
      advance(61 * minute)
      adapter.metricsWith = async () => { throw new Error('down') }
      await collectDueMetrics(context)
      advance(61 * minute)
      adapter.metricsWith = async () => ({ values: { likes: 5 }, unavailable: [] })
      await collectDueMetrics(context)
      expect(await readMetricHistory(context, org, [job!.id])).toEqual([{ jobId: job!.id, samples: [
        { collectedAt: first.toISOString(), values: { likes: 3, comments: 1, views: 40 } },
        { collectedAt: now.toISOString(), values: { likes: 5 } },
      ] }])
      expect(await readMetricHistory(context, 'other-org', [job!.id])).toEqual([])
    })

    it('reads account numbers every six hours, keeps samples and backs off on failure', async () => {
      const [channel] = await connect()
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 1, failed: 0 })
      expect(adapter.accountCalls[0]).toMatchObject({ token: 'token-Bottega-secret', channel: { id: channel!.id, kind: 'facebook_page' } })
      const [row] = await db.select().from(channelMetrics)
      expect(row!.nextCollectAt.getTime() - now.getTime()).toBe(6 * 60 * minute)
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 0, failed: 0 })

      const first = now
      advance(6 * 60 * minute)
      adapter.accountWith = async () => { throw new Error('Graph GET /x returned 500') }
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 0, failed: 1 })
      const [failed] = await db.select().from(channelMetrics)
      expect(failed).toMatchObject({ values: { followers: 120 }, failureCount: 1, lastError: 'Graph GET /x returned 500' })
      expect(failed!.nextCollectAt.getTime() - now.getTime()).toBe(60 * minute)
      expect(await db.select().from(channelMetricSamples)).toHaveLength(1)

      expect(await readChannelMetrics(context, org, undefined, 30)).toEqual([{ channelId: channel!.id, platform: 'meta', kind: 'facebook_page', supported: true,
        latest: { values: { followers: 120, views: 40 }, unavailable: ['reach'], collectedAt: first.toISOString() },
        samples: [{ collectedAt: first.toISOString(), values: { followers: 120, views: 40 } }] }])
      expect(await readChannelMetrics(context, 'other-org', [channel!.id], 30)).toEqual([])
    })

    // Five requests a read: the collector pays for the first, the adapter reports the other four.
    const fiveRequests = <T>(result: T) => async (input: { spendCall?: () => void }) => {
      for (let call = 0; call < 4; call++) input.spendCall?.()
      return result
    }

    it('spends one budget call for every platform request a metrics read makes', async () => {
      await published(['One', 'Two', 'Three'])
      adapter.metricsWith = fiveRequests({ values: { likes: 1 }, unavailable: [] })
      adapter.accountWith = fiveRequests({ values: { followers: 1 }, unavailable: [] })
      // Six calls and a stopped clock fit two such reads, not all three.
      expect(await collectDueMetrics(context, 20, new CallBudget(60, 6, () => 0))).toEqual({ collected: 2, failed: 0 })
      expect(await collectDueChannelMetrics(context, new CallBudget(60, 6, () => 0))).toEqual({ collected: 2, failed: 0 })
    })

    it('leaves out a platform whose daily share has no unit left, as it does YouTube\'s', async () => {
      await published(['One', 'Two'])
      const usedUp = new CallBudget(1_000, 1_000, () => 0, { meta: { hasUnitLeft: async () => false, usedUp: async () => 'all' } })
      expect(await collectDueMetrics(context, 20, usedUp)).toEqual({ collected: 0, failed: 0 })
      expect(await collectDueChannelMetrics(context, usedUp)).toEqual({ collected: 0, failed: 0 })
      expect(adapter.metricsCalls).toHaveLength(0)
      expect(adapter.accountCalls).toHaveLength(0)
      // Nothing was read, so the minute bucket is untouched.
      expect(Array.from({ length: 1_000 }, () => usedUp.take({ providerAppId: 'meta-agency' })).every(Boolean)).toBe(true)
    })

    it('keeps reading for one provider app while another is out of calls, however much of its work is due', async () => {
      const { channels: connected } = await published(['One', 'Two', 'Three'])
      const [one, two, other] = connected.map(channel => channel.id)
      await db.update(channels).set({ providerAppId: 'meta-tenant' }).where(eq(channels.id, other!))
      // The busy app's channels come first in every pass, and a pass of one would only ever reach them.
      await db.update(channels).set({ createdAt: new Date(now.getTime() - 60 * minute) }).where(inArray(channels.id, [one!, two!]))
      await db.update(jobs).set({ publishAt: new Date(now.getTime() - 90 * minute) }).where(inArray(jobs.channelId, [one!, two!]))
      const budget = new CallBudget(60, 3, () => 0)
      for (let call = 0; call < 3; call++) expect(budget.take({ providerAppId: 'meta-agency' })).toBe(true)
      expect(await collectDueMetrics(context, 1, budget)).toEqual({ collected: 1, failed: 0 })
      expect(await collectDueChannelMetrics(context, budget, 1)).toEqual({ collected: 1, failed: 0 })
      expect(await collectDueResponses(context, budget, 1)).toEqual({ checked: 1, failed: 0 })
      const read = [adapter.metricsCalls, adapter.accountCalls, adapter.responseCalls].map(calls => calls.map(call => call.channel.id))
      expect(read).toEqual([[other], [other], [other]])
      // The other app is out of calls now too; the first one's work was never lost.
      expect(await collectDueMetrics(context, 20, budget)).toEqual({ collected: 0, failed: 0 })
      expect(await collectDueMetrics(context, 20, new CallBudget(60, 3, () => 0))).toEqual({ collected: 2, failed: 0 })
    })

    it('pauses every read on a rate-limited channel for an hour', async () => {
      const { jobs: [job] } = await published()
      adapter.responsesWith = async () => { throw new RateLimited('Graph returned 400 (code 4)') }
      expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 1 })
      const [paused] = await db.select().from(channelMetrics)
      expect(paused!.pausedUntil!.getTime() - now.getTime()).toBe(60 * minute)
      const [check] = await db.select().from(responseChecks).where(eq(responseChecks.jobId, job!.id))
      expect(check).toMatchObject({ state: 'pending', failureCount: 0 })

      advance(30 * minute)
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 0, failed: 0 })
      expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 0 })
      expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 0 })
      advance(31 * minute)
      adapter.responsesWith = async () => ({ kind: 'ok', responses: [] })
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 1, failed: 0 })
    })

    it('stores responses, refreshes changes without deleting missing ones, and pages with a cursor', async () => {
      const { jobs: [job], channels: [channel] } = await published()
      adapter.responsesWith = async () => ({ kind: 'ok', responses: [response('c2'), response('c1', { text: 'x'.repeat(6_000) }), response('c2')] })
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      expect(adapter.responseCalls[0]).toMatchObject({ externalId: 'post-1', token: 'token-Bottega-secret' })
      const firstSeen = now
      const initial = await readResponses(context, org, { limit: 50 })
      expect(initial.responses).toHaveLength(2)
      expect(initial.responses.find(item => item.externalId === 'c1')!.text).toHaveLength(5_000)
      // This reader does not say whether the brand wrote a response: it stays unknown.
      expect(initial.responses[0]).toEqual({ id: expect.any(String), jobId: job!.id, channelId: channel!.id, platform: 'meta', externalId: expect.any(String),
        parentExternalId: null, author: { name: 'Mario Rossi', handle: null }, text: expect.any(String), likeCount: 0, replyCount: 0,
        publishedAt: firstSeen.toISOString(), firstSeenAt: firstSeen.toISOString(), updatedAt: firstSeen.toISOString(), url: null, fromChannel: null, replyId: null, hidden: false, liked: false })
      expect(initial.status).toEqual([{ jobId: job!.id, state: 'ok', reason: null, checkedAt: firstSeen.toISOString(),
        nextCheckAt: new Date(firstSeen.getTime() + 2 * minute).toISOString() }])
      expect(initial.cursor).toEqual(expect.any(String))

      advance(2 * minute)
      // c1 is gone from the page (not deleted), c2 was edited, c3 is new.
      adapter.responsesWith = async () => ({ kind: 'ok', responses: [response('c3', { parentExternalId: 'c2' }), response('c2', { text: 'edited', likeCount: 4 })] })
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      const rows = await db.select().from(postResponses)
      expect(rows.map(row => row.externalId).sort()).toEqual(['c1', 'c2', 'c3'])
      expect(rows.find(row => row.externalId === 'c2')).toMatchObject({ text: 'edited', likeCount: 4, firstSeenAt: firstSeen, updatedAt: now })
      expect(rows.find(row => row.externalId === 'c1')!.updatedAt).toEqual(firstSeen)

      const appended = await readResponses(context, org, { after: initial.cursor!, limit: 50 })
      expect(appended.responses.map(item => [item.externalId, item.parentExternalId])).toEqual([['c3', 'c2']])
      const quiet = await readResponses(context, org, { after: appended.cursor!, limit: 50 })
      expect(quiet).toMatchObject({ responses: [], cursor: appended.cursor })
      expect((await readResponses(context, org, { limit: 1 })).responses.map(item => item.externalId)).toEqual(['c3'])
      expect(await readResponses(context, 'other-org', { limit: 50, jobIds: [job!.id] })).toEqual({ responses: [], status: [], cursor: null, next: null })
    })

    it('reads back through the comments a page at a time, of one channel when asked', async () => {
      const { channels: [channel, other], jobs: created } = await published(['Bottega', 'Altra'])
      const job = created.find(value => value.channelId === channel!.id)!, second = created.find(value => value.channelId === other!.id)!
      const at = (seconds: number) => new Date(now.getTime() + seconds * 1000)
      // Two seen in the same second: neither is skipped nor read twice.
      const seen: Array<[typeof job, string, number]> = [[job, 'a1', 0], [job, 'a2', 1], [job, 'a3', 1], [second, 'b1', 2], [second, 'b2', 3], [job, 'a4', 4]]
      await db.insert(postResponses).values(seen.map(([of, externalId, seconds]) => ({ organizationId: org, channelId: of.channelId, jobId: of.id, externalId, text: externalId,
        publishedAt: at(seconds), firstSeenAt: at(seconds), updatedAt: at(seconds) })))
      const pages = async (options: { channelId?: string, jobIds?: string[] }) => {
        const read: string[][] = []
        let before: string | undefined
        for (let page = 0; page < 5; page++) {
          const result = await readResponses(context, org, { ...options, before, limit: 2 })
          read.push(result.responses.map(item => item.externalId))
          if (!result.next) break
          before = result.next
        }
        return read
      }
      const all = await pages({})
      expect([all[0], all[1]!.slice(0, 1), all.flat().sort()]).toEqual([['a4', 'b2'], ['b1'], ['a1', 'a2', 'a3', 'a4', 'b1', 'b2']])
      expect(await pages({ channelId: other!.id })).toEqual([['b2', 'b1'], []])
      const mine = await pages({ channelId: channel!.id })
      expect([mine[0]![0], mine.flat().sort()]).toEqual(['a4', ['a1', 'a2', 'a3', 'a4']])
      expect((await readResponses(context, org, { channelId: other!.id, limit: 50 })).status.map(row => row.jobId)).toEqual([second.id])

      // Going on from the newest is unchanged, and says nothing of what is older.
      const newest = await readResponses(context, org, { channelId: channel!.id, limit: 1 })
      expect(await readResponses(context, org, { channelId: channel!.id, after: newest.cursor!, limit: 50 })).toMatchObject({ responses: [], cursor: newest.cursor, next: null })
      await db.insert(postResponses).values({ organizationId: org, channelId: other!.id, jobId: second.id, externalId: 'b3', text: 'b3', publishedAt: at(9), firstSeenAt: at(9), updatedAt: at(9) })
      expect((await readResponses(context, org, { channelId: channel!.id, after: newest.cursor!, limit: 50 })).responses).toEqual([])
      expect((await readResponses(context, 'other-org', { channelId: channel!.id, limit: 50 }))).toEqual({ responses: [], status: [], cursor: null, next: null })
    })

    it('checks one post per channel at a time, by age cadence and within the call budget', async () => {
      const [channel] = await connect()
      await submitJobs(context, submission([channel!.id]))
      await submitJobs(context, submission([channel!.id]))
      advance(60 * minute)
      await runDue()
      await runDue()
      expect(await collectDueResponses(context, new CallBudget(60, 0, () => 0))).toEqual({ checked: 0, failed: 0 })
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 0 })
      expect(new Set(adapter.responseCalls.map(call => call.externalId)).size).toBe(2)

      advance(3 * 86_400_000)
      await collectDueResponses(context)
      const check = (await db.select().from(responseChecks)).find(row => row.checkedAt!.getTime() === now.getTime())
      expect(check!.nextCheckAt.getTime() - check!.checkedAt!.getTime()).toBe(10 * minute)
    })

    it('reports missing permissions for a day and failures with backoff', async () => {
      const { jobs: [job] } = await published()
      adapter.responsesWith = async () => ({ kind: 'unavailable', reason: 'Reading comments needs the pages_read_user_content permission.' })
      await collectDueResponses(context)
      const { status: [unavailable] } = await readResponses(context, org, { jobIds: [job!.id], limit: 50 })
      expect(unavailable).toEqual({ jobId: job!.id, state: 'unavailable', reason: 'Reading comments needs the pages_read_user_content permission.',
        checkedAt: now.toISOString(), nextCheckAt: new Date(now.getTime() + 86_400_000).toISOString() })

      advance(86_400_000)
      adapter.responsesWith = async () => { throw new Error('Graph GET /x returned 500') }
      expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 1 })
      const [failing] = await db.select().from(responseChecks)
      expect(failing).toMatchObject({ state: 'failing', failureCount: 1, lastError: 'Graph GET /x returned 500' })
      expect(failing!.nextCheckAt.getTime() - now.getTime()).toBe(2 * minute)
      expect((await listJobs(context, org, job!.postId)).jobs[0]).toMatchObject({ state: 'published' })
    })

    it('lists the status of checked posts without responses, and of unpublished jobs, in the whole-tenant feed', async () => {
      const { jobs: [job] } = await published()
      adapter.responsesWith = async () => ({ kind: 'unavailable', reason: 'Reading comments needs the instagram_manage_comments permission.' })
      await collectDueResponses(context)
      const feed = await readResponses(context, org, { limit: 50 })
      expect(feed.responses).toEqual([])
      expect(feed.status).toEqual([expect.objectContaining({ jobId: job!.id, state: 'unavailable' })])
      expect((await readResponses(context, 'other-org', { limit: 50 })).status).toEqual([])

      await db.update(jobs).set({ state: 'failed' }).where(eq(jobs.id, job!.id))
      const { status: [failed] } = await readResponses(context, org, { jobIds: [job!.id], limit: 50 })
      expect(failed).toEqual({ jobId: job!.id, state: 'not_supported', reason: 'The post was not published on this channel.', checkedAt: null, nextCheckAt: null })
    })

    it('lists at most 500 statuses for the whole tenant, newest first, from checked and answered jobs', async () => {
      const { jobs: [template] } = await published()
      const [row] = await db.select().from(jobs).where(eq(jobs.id, template!.id))
      const day = 24 * 60 * minute
      const insertJobs = async (ages: number[], organizationId = org) => {
        const rows = ages.map(age => ({ ...row!, id: randomUUID(), postId: randomUUID(), organizationId, publishAt: new Date(now.getTime() - age) }))
        await db.insert(jobs).values(rows)
        return rows
      }
      const check = (rows: Array<typeof jobs.$inferSelect>) => db.insert(responseChecks)
        .values(rows.map(job => ({ jobId: job.id, organizationId: job.organizationId, channelId: job.channelId, state: 'ok' as const, checkedAt: now, nextCheckAt: now })))
      const answer = (rows: Array<typeof jobs.$inferSelect>) => db.insert(postResponses).values(rows.map(job => ({ organizationId: job.organizationId,
        channelId: job.channelId, jobId: job.id, externalId: `c-${job.id}`, text: 'Bello!', publishedAt: now, firstSeenAt: now, updatedAt: now })))

      const recent = await insertJobs(Array.from({ length: 10 }, (_, index) => (index + 1) * 60 * minute))
      await check(recent)
      // Checked and answered: listed once.
      await answer(recent.slice(0, 2))
      // Past the 90-day window: listed only with stored responses, and only until the retention horizon.
      const [answered100, answered150, unswept] = await insertJobs([100 * day, 150 * day, 181 * day])
      await check([answered100!, answered150!, unswept!])
      await answer([answered100!, answered150!, unswept!])
      await check(await insertJobs([120 * day]))
      await check(await insertJobs([minute], 'other-org'))
      const expected = [...recent, answered100!, answered150!].map(job => job.id)
      expect((await readResponses(context, org, { limit: 50 })).status.map(item => item.jobId)).toEqual(expected)

      // 500 newer checked jobs push the older ones out.
      const newer = await insertJobs(Array.from({ length: 495 }, (_, index) => 30_000 + index * 1_000))
      await check(newer)
      const { status } = await readResponses(context, org, { limit: 50 })
      expect(status).toHaveLength(500)
      expect(status.map(item => item.jobId)).toEqual([...newer, ...recent.slice(0, 5)].map(job => job.id))
      expect(status[0]).toEqual({ jobId: newer[0]!.id, state: 'ok', reason: null, checkedAt: now.toISOString(), nextCheckAt: now.toISOString() })
      // Asking for jobs by ID is not capped by the list.
      expect((await readResponses(context, org, { jobIds: [answered150!.id], limit: 50 })).status.map(item => item.jobId)).toEqual([answered150!.id])
    })

    it('reads both status lists in index order, so each stops at the cap without a sort or a table scan', async () => {
      const queries: Array<{ query: string, params: unknown[] }> = []
      const logged = drizzle(fixture.runtime, { schema, logger: { logQuery: (query, params) => { queries.push({ query, params }) } } })
      await readResponses({ ...context, db: logged }, org, { limit: 50 })
      const lists = queries.filter(({ query }) => query.includes('order by "jobs"."publish_at" desc, "jobs"."id" desc'))
      expect(lists).toHaveLength(2)
      interface PlanNode { 'Node Type': string, 'Index Name'?: string, 'Scan Direction'?: string, Plans?: PlanNode[] }
      const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)]
      const client = await fixture.runtime.connect()
      try {
        await client.query('begin')
        // With these off, only a plan that walks an index in the list's order is left, if the query allows one.
        for (const setting of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort']) await client.query(`set local ${setting} = off`)
        for (const { query, params } of lists) {
          const { rows: [explained] } = await client.query(`explain (format json) ${query}`, params)
          const nodes = flatten((explained['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan)
          expect(nodes.filter(node => /Sort|Seq Scan|Bitmap/.test(node['Node Type']))).toEqual([])
          expect(nodes.find(node => node['Index Name'] === 'jobs_organization_publish')).toMatchObject({ 'Scan Direction': 'Backward' })
          expect(nodes.some(node => node['Index Name'] === 'response_checks_pkey' || node['Index Name'] === 'post_responses_job')).toBe(true)
        }
      } finally {
        await client.query('rollback')
        client.release()
      }
    })

    it('indexes the column of every foreign key that cascades', async () => {
      const { rows } = await fixture.migrator.query(`select c.conrelid::regclass::text as "table", a.attname as "column" from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and c.confdeltype = 'c' and not exists (select from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1])`)
      expect(rows).toEqual([])
    })

    it('watches a tenant\'s published posts for five minutes, every 30 seconds', async () => {
      const { jobs: [job] } = await published()
      await collectDueResponses(context)
      advance(minute)
      expect(await watchResponses(context, 'other-org', [job!.id])).toEqual({ watchUntil: new Date(now.getTime() + 5 * minute).toISOString() })
      expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 0 })

      expect(await watchResponses(context, org, [job!.id])).toEqual({ watchUntil: new Date(now.getTime() + 5 * minute).toISOString() })
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      const [watched] = await db.select().from(responseChecks)
      expect(watched!.nextCheckAt.getTime() - now.getTime()).toBe(30_000)
      advance(6 * minute)
      await collectDueResponses(context)
      const [after] = await db.select().from(responseChecks)
      expect(after!.nextCheckAt.getTime() - now.getTime()).toBe(2 * minute)
    })

    it('reads a post\'s comments again, twice, when Meta says it has a new one', async () => {
      const { channels: [channel], jobs: [job] } = await published()
      await collectDueResponses(context)
      const [done] = await db.select({ receipt: jobs.receipt }).from(jobs).where(eq(jobs.id, job!.id))
      const posts = [done!.receipt!.externalId]
      const checks = async () => (await collectDueResponses(context)).checked
      const news = (over: object = {}) => notifyMeta(context, [{ object: 'page', id: channel!.externalId, posts, ...over }])
      advance(minute)
      // Another post, another Page, an Instagram account of the same number: nothing.
      expect(await news({ posts: ['1_999'] })).toEqual({ channelIds: [], jobIds: [] })
      expect(await news({ id: '404' })).toEqual({ channelIds: [], jobIds: [] })
      expect(await news({ object: 'instagram' })).toEqual({ channelIds: [], jobIds: [] })
      expect(await collectDueResponses(context)).toEqual({ checked: 0, failed: 0 })

      expect(await news()).toEqual({ channelIds: [], jobIds: [job!.id] })
      expect(await checks()).toBe(1)
      advance(30_000)
      expect(await checks()).toBe(1)
      advance(30_000)
      expect(await checks()).toBe(0)

      // Another comment right after a read waits for the next one, and has its own second read.
      await news()
      expect(await checks()).toBe(1)
      advance(10_000)
      await news()
      expect(await checks()).toBe(0)
      advance(20_000)
      expect(await checks()).toBe(1)
      advance(30_000)
      expect(await checks()).toBe(1)
      advance(30_000)
      expect(await checks()).toBe(0)
      // A person watching the post keeps their five minutes.
      const { watchUntil } = await watchResponses(context, org, [job!.id])
      await news()
      expect((await db.select().from(responseChecks))[0]!.watchUntil!.toISOString()).toBe(watchUntil)
    })

    it('keeps a read whose usage is high and pauses the app before Meta refuses', async () => {
      const { channels: connected } = await published(['Bottega', 'Forno'])
      adapter.metricsWith = async input => {
        input.slowDown?.(new RateLimited('Meta usage is high (app 93%)', 'app', new Date(now.getTime() + 15 * minute)))
        return { values: { likes: 9 }, unavailable: [] }
      }
      expect((await collectDueMetrics(context)).failed).toBe(0)
      expect((await db.select().from(postMetrics)).map(row => row.values)).toContainEqual({ likes: 9 })
      const paused = await db.select().from(channelMetrics)
      expect(paused.map(row => row.channelId).sort()).toEqual(connected.map(channel => channel.id).sort())
      for (const row of paused) expect(row.pausedUntil).toEqual(new Date(now.getTime() + 15 * minute))
      expect(await collectDueMetrics(context)).toEqual({ collected: 0, failed: 0 })
    })

    it('pauses every channel on the provider app when the limit is the app\'s', async () => {
      const { channels: connected } = await published(['Bottega', 'Forno'])
      adapter.responsesWith = async () => { throw new RateLimited('Graph returned 400 (code 4)', 'app') }
      expect(await collectDueResponses(context)).toMatchObject({ checked: 0 })
      const paused = await db.select().from(channelMetrics)
      expect(paused.map(row => row.channelId).sort()).toEqual(connected.map(channel => channel.id).sort())
      for (const row of paused) expect(row.pausedUntil!.getTime() - now.getTime()).toBe(60 * minute)

      // An explicit end (YouTube's quota day) is kept, and a later success leaves the pause alone.
      const until = new Date(now.getTime() + 5 * 60 * minute)
      adapter.responsesWith = async () => { throw new RateLimited('quotaExceeded', 'app', until) }
      advance(61 * minute)
      await collectDueResponses(context)
      for (const row of await db.select().from(channelMetrics)) expect(row.pausedUntil).toEqual(until)
    })

    it('keeps a watch that arrives while a check is running', async () => {
      const { jobs: [job] } = await published()
      await collectDueResponses(context)
      advance(2 * minute)
      adapter.responsesWith = async () => {
        await watchResponses(context, org, [job!.id])
        return { kind: 'ok', responses: [] }
      }
      expect(await collectDueResponses(context)).toEqual({ checked: 1, failed: 0 })
      const [check] = await db.select().from(responseChecks)
      expect(check!.nextCheckAt.getTime() - now.getTime()).toBe(30_000)
    })

    it('checks several watched posts of one channel in the same pass', async () => {
      const [channel] = await connect()
      const first = await submitJobs(context, submission([channel!.id]))
      const second = await submitJobs(context, submission([channel!.id]))
      advance(60 * minute)
      await runDue()
      await runDue()
      await collectDueResponses(context)
      await collectDueResponses(context)
      advance(minute)
      await watchResponses(context, org, [first.jobs[0]!.id, second.jobs[0]!.id])
      expect(await collectDueResponses(context)).toEqual({ checked: 2, failed: 0 })
    })

    it('marks browser channels unsupported and unchecked posts pending', async () => {
      const { jobs: [job] } = await published()
      const browserId = await browserChannel()
      const [row] = await db.select().from(jobs).where(eq(jobs.id, job!.id))
      const browserJobId = randomUUID()
      await db.insert(jobs).values({ ...row!, id: browserJobId, channelId: browserId })
      const { status } = await readResponses(context, org, { jobIds: [job!.id, browserJobId, randomUUID()], limit: 50 })
      expect(status).toEqual([
        { jobId: job!.id, state: 'pending', reason: null, checkedAt: null, nextCheckAt: now.toISOString() },
        { jobId: browserJobId, state: 'not_supported', reason: expect.any(String), checkedAt: null, nextCheckAt: null },
      ])
      const metrics = await readChannelMetrics(context, org, [browserId], 30)
      expect(metrics).toEqual([{ channelId: browserId, platform: 'reddit', kind: 'reddit_account', supported: false, latest: null, samples: [] }])
      await watchResponses(context, org, [browserJobId])
      expect(await db.select().from(responseChecks)).toEqual([])
    })

    it('deletes expired samples and responses, and responses of disabled channels', async () => {
      const { jobs: [first, second], channels: [one, two] } = await published(['One', 'Two'])
      adapter.responsesWith = async input => ({ kind: 'ok', responses: [response(`on-${input.externalId}`)] })
      await collectDueResponses(context)
      await collectDueMetrics(context)
      await collectDueChannelMetrics(context)
      await db.insert(postMetricSamples).values({ jobId: first!.id, organizationId: org, channelId: one!.id, collectedAt: new Date(now.getTime() - 121 * 86_400_000) })
      await db.insert(postMetricDays).values([
        { jobId: first!.id, day: pacificDay(new Date(now.getTime() - 401 * 86_400_000)), organizationId: org, channelId: one!.id, values: { views: 1 }, collectedAt: now },
        { jobId: first!.id, day: pacificDay(new Date(now.getTime() - 399 * 86_400_000)), organizationId: org, channelId: one!.id, values: { views: 2 }, collectedAt: now },
      ])
      await db.insert(channelMetricSamples).values([
        { channelId: one!.id, organizationId: org, collectedAt: new Date(now.getTime() - 401 * 86_400_000) },
        { channelId: one!.id, organizationId: org, collectedAt: new Date(now.getTime() - 399 * 86_400_000) },
      ])
      await db.update(jobs).set({ publishAt: new Date(now.getTime() - 181 * 86_400_000) }).where(eq(jobs.id, first!.id))
      expect(await applyRetention(context)).toEqual({ postMetricSamples: 1, postMetricDays: 1, brandDayRollups: 0, channelMetricSamples: 1, responses: 1, replies: 0,
        conversations: 0, directMessages: 0, outgoingMessages: 0, mentions: 0, webhookDeliveries: 0, drafts: 0, learnedAnswers: 0, whatsappLinkKeys: 0, telegram: 0, media: 0, mediaBytes: 0, jobs: 0, jobsReduced: 0, postTotals: 0, youtubePurged: 0, events: 0, runnerProfiles: 0 })
      expect((await db.select().from(postResponses)).map(row => row.jobId)).toEqual([second!.id])
      expect(await db.select().from(postMetricSamples)).toHaveLength(2)
      expect((await db.select().from(postMetricDays)).map(row => row.values)).toEqual([{ views: 2 }])

      await disableChannel(context, org, two!.id)
      expect(await db.select().from(postResponses)).toEqual([])
      expect(await db.select().from(responseChecks).where(eq(responseChecks.channelId, two!.id))).toEqual([])
    })

    it('serves the contract over HTTP and keeps tenants apart', async () => {
      const { jobs: [job], channels: [channel] } = await published()
      adapter.responsesWith = async () => ({ kind: 'ok', responses: [response('c1')] })
      adapter.metricsWith = async () => ({ values: { likes: 3, comments: 1, views: 40 }, unavailable: [],
        days: [{ day: pacificDay(new Date(job!.publishAt)), values: { views: 30, watchTimeSeconds: 60 } }] })
      await collectDueResponses(context)
      await collectDueMetrics(context)
      await collectDueChannelMetrics(context)
      const token = 's'.repeat(48)
      const server = createServer(toNodeHandler(createEngineApp(context, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const call = async (path: string, init: RequestInit = {}) => {
        const result = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })
        return { status: result.status, body: await result.json() as Record<string, unknown> }
      }
      try {
        expect(await call(`/v1/tenants/${org}/channel-metrics?days=7`)).toEqual({ status: 200, body: { channels: [{ channelId: channel!.id, platform: 'meta',
          kind: 'facebook_page', supported: true, latest: { values: { followers: 120, views: 40 }, unavailable: ['reach'], collectedAt: now.toISOString() },
          samples: [{ collectedAt: now.toISOString(), values: { followers: 120, views: 40 } }] }] } })
        expect(await call(`/v1/tenants/${org}/metrics/history?jobIds=${job!.id}`)).toEqual({ status: 200, body: { history: [{ jobId: job!.id,
          samples: [{ collectedAt: now.toISOString(), values: { likes: 3, comments: 1, views: 40 } }] }] } })
        expect(await call(`/v1/tenants/${org}/metrics/days?jobIds=${job!.id}&days=30`)).toEqual({ status: 200, body: { days: [{ jobId: job!.id,
          days: [{ day: pacificDay(new Date(job!.publishAt)), values: { views: 30, watchTimeSeconds: 60 }, collectedAt: now.toISOString() }] }] } })
        const responses = await call(`/v1/tenants/${org}/responses?jobIds=${job!.id}&limit=10`)
        expect(responses.status).toBe(200)
        expect(Object.keys(responses.body).sort()).toEqual(['cursor', 'next', 'responses', 'status'])
        expect(responses.body.responses).toMatchObject([{ externalId: 'c1', jobId: job!.id, author: { name: 'Mario Rossi', handle: null } }])
        expect(await call(`/v1/tenants/${org}/responses/watch`, { method: 'POST', body: JSON.stringify({ jobIds: [job!.id] }) }))
          .toEqual({ status: 200, body: { watchUntil: new Date(now.getTime() + 5 * minute).toISOString() } })

        expect(await call(`/v1/tenants/other-org/channel-metrics?channelIds=${channel!.id}`)).toEqual({ status: 200, body: { channels: [] } })
        expect(await call(`/v1/tenants/other-org/metrics/history?jobIds=${job!.id}`)).toEqual({ status: 200, body: { history: [] } })
        expect(await call(`/v1/tenants/other-org/metrics/days?jobIds=${job!.id}`)).toEqual({ status: 200, body: { days: [] } })
        expect(await call(`/v1/tenants/other-org/responses`)).toEqual({ status: 200, body: { responses: [], status: [], cursor: null, next: null } })
        // Restore answers per job; another tenant's post is not found.
        expect(await call('/v1/jobs/restore', { method: 'POST', body: JSON.stringify({ organizationId: org, postId: job!.postId, revision: 1 }) }))
          .toEqual({ status: 200, body: { jobs: [{ jobId: job!.id, channelId: channel!.id, state: 'published', result: 'not_cancelled_by_pause' }] } })
        expect((await call('/v1/jobs/restore', { method: 'POST', body: JSON.stringify({ organizationId: 'other-org', postId: job!.postId, revision: 1 }) })).status)
          .toBe(404)
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    })
  })

  describe('webhooks', () => {
    const minute = 60_000
    let sent: WebhookRequest[]
    let answers: WebhookResult[]
    beforeEach(() => {
      sent = []
      answers = []
      context.webhookSender = async request => {
        sent.push(request)
        return answers.shift() ?? { kind: 'delivered', status: 204 }
      }
    })
    const hook = (eventTypes: WebhookEventType[],
      channelIds: string[] | null = null) => createWebhook(context, org, { url: 'https://hooks.example.com/social', eventTypes, channelIds, description: 'App Forno' })
    const bodies = () => sent.map(request => JSON.parse(request.body) as { type: string, timestamp: string, data: Record<string, unknown> })
    async function publish(channelIds: string[]) {
      const { jobs: created } = await submitJobs(context, submission(channelIds))
      advance(60 * minute)
      for (let index = 0; index < created.length; index++) await runDue()
      return created
    }

    it('registers endpoints per tenant, returns the secret only on creation and rotation, and seals it', async () => {
      const [channel] = await connect()
      const { webhook, secret } = await hook(['comment.created'], [channel!.id])
      expect(secret).toMatch(/^whsec_/)
      expect(webhook).toEqual({ id: expect.any(String), url: 'https://hooks.example.com/social', description: 'App Forno', eventTypes: ['comment.created'],
        channelIds: [channel!.id], status: 'active', disabledReason: null, failingSince: null, lastDeliveredAt: null, previousSecretExpiresAt: null,
        createdAt: now.toISOString(), updatedAt: now.toISOString() })
      const [row] = await db.select().from(webhooks)
      expect(row!.secretCiphertext.toString('utf8')).not.toContain(secret.slice(6, 20))
      expect(await listWebhooks(context, org)).toEqual([webhook])
      expect(await listWebhooks(context, 'other-org')).toEqual([])
      await expect(updateWebhook(context, 'other-org', webhook.id, { enabled: false })).rejects.toMatchObject({ status: 404 })
      await expect(deleteWebhook(context, 'other-org', webhook.id)).rejects.toMatchObject({ status: 404 })
      await expect(createWebhook(context, 'other-org', { url: 'https://a.example.com/', eventTypes: ['comment.created'], channelIds: [channel!.id], description: null }))
        .rejects.toMatchObject({ code: 'unknown_channel' })

      const rotated = await rotateWebhookSecret(context, org, webhook.id)
      expect(rotated.secret).not.toBe(secret)
      expect(rotated.webhook.previousSecretExpiresAt).toBe(new Date(now.getTime() + 24 * 60 * minute).toISOString())
      // Both secrets sign for a day, then only the new one.
      await testWebhook(context, org, webhook.id)
      await deliverDueWebhooks(context)
      const first = sent[0]!
      expect(first.headers['webhook-signature']).toBe(signWebhook([rotated.secret, secret], first.headers['webhook-id']!, Number(first.headers['webhook-timestamp']), first.body))
      advance(24 * 60 * minute + 1)
      await testWebhook(context, org, webhook.id)
      await deliverDueWebhooks(context)
      expect(sent[1]!.headers['webhook-signature']!.split(' ')).toHaveLength(1)

      for (let index = 1; index < 10; index++) await hook(['post.published'])
      await expect(hook(['post.published'])).rejects.toMatchObject({ code: 'webhook_limit' })
      expect(await deleteWebhook(context, org, webhook.id)).toEqual({ deleted: true })
      expect(await listWebhooks(context, org)).toHaveLength(9)
    })

    it('signs each delivery the Standard Webhooks way, with the delivery as its ID', async () => {
      const { webhook, secret } = await hook(['post.published'])
      await testWebhook(context, org, webhook.id)
      expect(await deliverDueWebhooks(context)).toEqual({ delivered: 1, failed: 0 })
      const [request] = sent
      const [delivery] = await db.select().from(webhookDeliveries)
      expect(request!.url).toBe('https://hooks.example.com/social')
      expect(request!.headers['webhook-id']).toBe(delivery!.id)
      expect(request!.headers['webhook-timestamp']).toBe(String(now.getTime() / 1000))
      const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
        .update(`${delivery!.id}.${request!.headers['webhook-timestamp']}.${request!.body}`).digest('base64')
      expect(request!.headers['webhook-signature']).toBe(`v1,${expected}`)
      expect(JSON.parse(request!.body)).toEqual({ type: 'webhook.test', timestamp: now.toISOString(), data: { organizationId: org, webhookId: webhook.id } })
      expect(delivery).toMatchObject({ state: 'delivered', attemptCount: 1, lastStatus: 204, deliveredAt: now })
      expect((await listWebhooks(context, org))[0]!.lastDeliveredAt).toBe(now.toISOString())
    })

    it('tells of published and failed posts, only to endpoints that take them for that channel', async () => {
      const [bottega, other] = await connect(['Bottega', 'Other'])
      await hook(['post.published', 'post.failed'], [bottega!.id])
      await hook(['comment.created'])
      adapter.outcomes = [{ kind: 'published', externalId: 'fb-1', url: 'https://facebook.com/fb-1' }]
      const [job] = await publish([bottega!.id, other!.id])
      await deliverDueWebhooks(context)
      expect(bodies()).toEqual([{ type: 'post.published', timestamp: now.toISOString(), data: { organizationId: org, jobId: job!.id, postId: job!.postId,
        revision: 1, channelId: bottega!.id, platform: 'meta', kind: 'facebook_page', externalId: 'fb-1', url: 'https://facebook.com/fb-1', publishedAt: now.toISOString() } }])

      sent = []
      adapter.outcomes = [{ kind: 'failed', retryable: true, code: 'network', detail: 'x' }]
      await submitJobs(context, submission([bottega!.id]))
      advance(60 * minute)
      await runDue()
      await deliverDueWebhooks(context)
      // A failure that will be retried is not an outcome yet.
      expect(sent).toEqual([])
      adapter.outcomes = [{ kind: 'failed', retryable: false, code: 'rejected', detail: 'x' }]
      advance(5 * minute)
      await runDue()
      await deliverDueWebhooks(context)
      expect(bodies()).toMatchObject([{ type: 'post.failed', data: { channelId: bottega!.id, code: 'rejected' } }])
    })

    it('tells of moving post numbers, reads watched young posts every 15 minutes, and stays quiet when nothing moved', async () => {
      const [channel] = await connect()
      const [job] = await publish([channel!.id])
      await collectDueMetrics(context)
      const [unwatched] = await db.select().from(postMetrics)
      expect(unwatched!.nextCollectAt.getTime() - now.getTime()).toBe(60 * minute)

      await hook(['post.metrics.changed'])
      // Subscribing brings the next read forward.
      const [pulled] = await db.select().from(postMetrics)
      expect(pulled!.nextCollectAt.getTime() - now.getTime()).toBe(15 * minute)
      advance(15 * minute)
      adapter.metricsWith = async () => ({ values: { likes: 3, comments: 1, views: 40 }, unavailable: ['reach'] })
      expect(await collectDueMetrics(context)).toEqual({ collected: 1, failed: 0 })
      expect(await db.select().from(webhookDeliveries)).toEqual([])
      const [watched] = await db.select().from(postMetrics)
      expect(watched!.nextCollectAt.getTime() - now.getTime()).toBe(15 * minute)

      advance(15 * minute)
      adapter.metricsWith = async () => ({ values: { likes: 7, comments: 1, views: 95, shares: 1 }, unavailable: ['reach'] })
      await collectDueMetrics(context)
      await deliverDueWebhooks(context)
      expect(bodies()).toEqual([{ type: 'post.metrics.changed', timestamp: now.toISOString(), data: { organizationId: org, jobId: job!.id, postId: job!.postId,
        revision: 1, channelId: channel!.id, platform: 'meta', kind: 'facebook_page', externalId: 'post-1', url: null,
        values: { likes: 7, comments: 1, views: 95, shares: 1 }, previous: { likes: 3, comments: 1, views: 40 }, changes: { likes: 4, views: 55 },
        unavailable: ['reach'], collectedAt: now.toISOString() } }])

      // After two days the regular cadence takes over.
      advance(2 * 24 * 60 * minute)
      await collectDueMetrics(context)
      const [old] = await db.select().from(postMetrics)
      expect(old!.nextCollectAt.getTime() - now.getTime()).toBe(6 * 60 * minute)
    })

    it('tells of moving account numbers (followers, subscribers) and reads them every 30 minutes while watched', async () => {
      const [channel, other] = await connect(['Bottega', 'Other'])
      await collectDueChannelMetrics(context)
      await hook(['channel.metrics.changed'], [channel!.id])
      const rows = await db.select().from(channelMetrics)
      expect(rows.find(row => row.channelId === channel!.id)!.nextCollectAt.getTime() - now.getTime()).toBe(30 * minute)
      expect(rows.find(row => row.channelId === other!.id)!.nextCollectAt.getTime() - now.getTime()).toBe(6 * 60 * minute)

      advance(30 * minute)
      adapter.accountWith = async () => ({ values: { followers: 125, views: 40 }, unavailable: ['reach'] })
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 1, failed: 0 })
      await deliverDueWebhooks(context)
      expect(bodies()).toEqual([{ type: 'channel.metrics.changed', timestamp: now.toISOString(), data: { organizationId: org, channelId: channel!.id,
        platform: 'meta', kind: 'facebook_page', name: 'Bottega', values: { followers: 125, views: 40 }, previous: { followers: 120, views: 40 },
        changes: { followers: 5 }, unavailable: ['reach'], collectedAt: now.toISOString() } }])
      const [read] = await db.select().from(channelMetrics).where(eq(channelMetrics.channelId, channel!.id))
      expect(read!.nextCollectAt.getTime() - now.getTime()).toBe(30 * minute)
    })

    it('tells of each new comment once, oldest first, and never of an edit', async () => {
      const [channel] = await connect()
      const [job] = await publish([channel!.id])
      await hook(['comment.created'])
      const at = (minutes: number) => new Date(now.getTime() - minutes * minute)
      const comment = (id: string, overrides: Partial<PlatformResponse> = {}): PlatformResponse => ({ externalId: id, parentExternalId: null,
        authorName: 'Mario Rossi', authorHandle: null, text: `text ${id}`, likeCount: 0, replyCount: 0, publishedAt: now, url: null, ...overrides })
      adapter.responsesWith = async () => ({ kind: 'ok', responses: [comment('c2', { publishedAt: at(1) }), comment('c1', { publishedAt: at(5), url: 'https://facebook.com/c1' })] })
      await collectDueResponses(context)
      advance(2 * minute)
      adapter.responsesWith = async () => ({ kind: 'ok', responses: [comment('c3', { parentExternalId: 'c1', fromChannel: true, authorName: 'Bottega' }),
        comment('c2', { text: 'edited', likeCount: 3 })] })
      await collectDueResponses(context)
      await deliverDueWebhooks(context)
      const [stored] = await db.select().from(postResponses).where(eq(postResponses.externalId, 'c1'))
      expect(bodies().map(body => [body.type, body.data.externalId])).toEqual([['comment.created', 'c1'], ['comment.created', 'c2'], ['comment.created', 'c3']])
      expect(bodies()[0]!.data).toEqual({ organizationId: org, responseId: stored!.id, jobId: job!.id, postId: job!.postId, channelId: channel!.id, platform: 'meta',
        externalId: 'c1', parentExternalId: null, author: { name: 'Mario Rossi', handle: null }, text: 'text c1', publishedAt: at(7).toISOString(),
        url: 'https://facebook.com/c1', fromChannel: null })
      expect(bodies()[2]!.data).toMatchObject({ parentExternalId: 'c1', fromChannel: true })
    })

    it('tells of new posts and videos on the account, wherever they were made, and of profile edits, while watched', async () => {
      const [channel] = await connect()
      const profile = { name: 'Bottega', username: 'bottega', description: 'Agenzia', website: null, category: 'Web', pictureUrl: 'https://cdn.example.com/p/a.jpg?oh=1' }
      const post = (id: string, minutesAgo: number, type: 'video' | 'image' = 'image') =>
        ({ externalId: id, type, text: `post ${id}`, url: `https://facebook.com/${id}`, publishedAt: new Date(now.getTime() - minutesAgo * minute) })
      adapter.activityWith = async () => ({ profile, posts: [post('old-2', 60), post('old-1', 120)] })
      await collectDueChannelMetrics(context)
      // Nobody watches yet: no activity read at all.
      expect(adapter.activityCalls).toHaveLength(0)

      await hook(['channel.post.created', 'channel.profile.changed'], [channel!.id])
      const [pulled] = await db.select().from(channelMetrics)
      expect(pulled!.nextCollectAt.getTime() - now.getTime()).toBe(30 * minute)
      advance(30 * minute)
      await collectDueChannelMetrics(context)
      // The first read only remembers what is there.
      expect(adapter.activityCalls).toHaveLength(1)
      expect(await db.select().from(webhookDeliveries)).toEqual([])

      // A video uploaded on the platform, and a post the engine published; the picture URL's signature changed, nothing else.
      const [job] = await publish([channel!.id])
      adapter.activityWith = async () => ({ profile: { ...profile, pictureUrl: 'https://cdn.example.com/p/a.jpg?oh=2' },
        posts: [post('post-1', 1), post('vid-1', 10, 'video'), post('old-2', 150), post('old-1', 210)] })
      await collectDueChannelMetrics(context)
      await deliverDueWebhooks(context)
      expect(bodies().map(body => [body.type, body.data.externalId, body.data.jobId])).toEqual([['channel.post.created', 'vid-1', null],
        ['channel.post.created', 'post-1', job!.id]])
      expect(bodies()[0]).toEqual({ type: 'channel.post.created', timestamp: now.toISOString(), data: { organizationId: org, channelId: channel!.id, name: 'Bottega',
        platform: 'meta', kind: 'facebook_page', externalId: 'vid-1', type: 'video', text: 'post vid-1', url: 'https://facebook.com/vid-1',
        publishedAt: new Date(now.getTime() - 10 * minute).toISOString(), jobId: null, postId: null } })
      expect(bodies()[1]!.data.postId).toBe(job!.postId)

      // A new name and bio, and an old post that scrolled into view after a deletion: only the profile is news.
      sent = []
      advance(30 * minute)
      adapter.activityWith = async () => ({ profile: { ...profile, name: 'Studio Esempio', description: 'Agenzia web', pictureUrl: 'https://cdn.example.com/p/b.jpg' },
        posts: [post('post-1', 31), post('vid-1', 40, 'video'), post('ancient', 5 * 24 * 60)] })
      await collectDueChannelMetrics(context)
      await deliverDueWebhooks(context)
      expect(bodies()).toEqual([{ type: 'channel.profile.changed', timestamp: now.toISOString(), data: { organizationId: org, channelId: channel!.id,
        name: 'Bottega', platform: 'meta', kind: 'facebook_page', changed: ['name', 'description', 'pictureUrl'],
        profile: { ...profile, name: 'Studio Esempio', description: 'Agenzia web', pictureUrl: 'https://cdn.example.com/p/b.jpg' },
        previous: { ...profile, pictureUrl: 'https://cdn.example.com/p/a.jpg?oh=2' } } }])
      expect(adapter.activityCalls.at(-1)).toMatchObject({ token: 'token-Bottega-secret', channel: { id: channel!.id } })
    })

    it('keeps reading account numbers when the activity read fails, and records the failure', async () => {
      const [channel] = await connect()
      await hook(['channel.post.created'])
      adapter.activityWith = async () => { throw new Error('Graph GET /published_posts returned 500') }
      expect(await collectDueChannelMetrics(context)).toEqual({ collected: 1, failed: 0 })
      const [row] = await db.select().from(channelActivity)
      expect(row).toMatchObject({ channelId: channel!.id, failureCount: 1, lastError: 'Graph GET /published_posts returned 500', seenPostIds: null })
    })

    it('tells of channels connected, needing a new login, disabled and reconnected', async () => {
      await hook(['channel.status.changed'])
      const [channel] = await connect()
      adapter.outcomes = [{ kind: 'failed', retryable: false, code: 'auth', detail: 'x', reauth: true }]
      await publish([channel!.id])
      await disableChannel(context, org, channel!.id)
      adapter.accounts = [{ kind: 'facebook_page', externalId: channel!.externalId, name: 'Bottega', token: 'token-again', tokenExpiresAt: null }]
      const { state } = await startConnect(context, org, 'meta-agency')
      await finishConnect(context, org, state, 'code')
      await deliverDueWebhooks(context)
      expect(bodies().map(body => [body.data.previousStatus, body.data.status, body.data.reason])).toEqual([[null, 'active', 'connected'],
        ['active', 'needs_reauth', 'publish_refused'], ['needs_reauth', 'disabled', 'disabled'], ['disabled', 'active', 'reconnected']])
    })

    it('retries failed deliveries on a schedule, then gives up', async () => {
      const { webhook } = await hook(['post.published'])
      await testWebhook(context, org, webhook.id)
      for (let attempt = 1; attempt < maxDeliveryAttempts; attempt++) {
        answers = [{ kind: 'failed', status: 503, error: 'HTTP 503' }]
        expect(await deliverDueWebhooks(context)).toEqual({ delivered: 0, failed: 1 })
        const [row] = await db.select().from(webhookDeliveries)
        expect(row).toMatchObject({ state: 'pending', attemptCount: attempt, lastStatus: 503, lastError: 'HTTP 503' })
        expect(row!.nextAttemptAt.getTime() - now.getTime()).toBe(deliveryRetryDelaysMs[attempt - 1])
        expect(await deliverDueWebhooks(context)).toEqual({ delivered: 0, failed: 0 })
        advance(deliveryRetryDelaysMs[attempt - 1]!)
      }
      answers = [{ kind: 'failed', status: null, error: 'timeout' }]
      await deliverDueWebhooks(context)
      const [given] = await listDeliveries(context, org, webhook.id, { limit: 10 })
      expect(given).toMatchObject({ state: 'failed', attemptCount: maxDeliveryAttempts, lastError: 'timeout', nextAttemptAt: null })
      expect(sent).toHaveLength(maxDeliveryAttempts)
      expect(new Set(sent.map(request => request.headers['webhook-id']))).toEqual(new Set([given!.id]))
      expect(new Set(sent.map(request => request.body)).size).toBe(1)

      // A person may send it again: same ID and body, counted from one.
      expect((await redeliver(context, org, webhook.id, given!.id)).delivery).toMatchObject({ state: 'pending', attemptCount: 0 })
      await deliverDueWebhooks(context)
      expect((await listDeliveries(context, org, webhook.id, { limit: 10 }))[0]).toMatchObject({ state: 'delivered', attemptCount: 1 })
      expect(sent.at(-1)!.headers['webhook-id']).toBe(given!.id)
      await expect(redeliver(context, 'other-org', webhook.id, given!.id)).rejects.toMatchObject({ status: 404 })
    })

    it('a worker that dies mid-request leaves the delivery to be tried again after the lease', async () => {
      const { webhook } = await hook(['post.published'])
      await testWebhook(context, org, webhook.id)
      context.webhookSender = () => new Promise(() => undefined)
      void deliverDueWebhooks(context)
      await new Promise(resolve => setTimeout(resolve, 200))
      context.webhookSender = async request => { sent.push(request); return { kind: 'delivered', status: 200 } }
      expect(await deliverDueWebhooks(context)).toEqual({ delivered: 0, failed: 0 })
      advance(2 * minute)
      expect(await deliverDueWebhooks(context)).toEqual({ delivered: 1, failed: 0 })
      expect((await db.select().from(webhookDeliveries))[0]).toMatchObject({ state: 'delivered', attemptCount: 2 })
    })

    it('disables an endpoint that answers 410, or that failed every attempt for three days, and queues nothing for it', async () => {
      const [channel] = await connect()
      const gone = (await hook(['post.published'])).webhook
      const failing = (await hook(['post.published'])).webhook
      const healthy = (await hook(['post.published'])).webhook
      context.webhookSender = async request => {
        sent.push(request)
        const id = (await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, request.headers['webhook-id']!)))[0]!.webhookId
        return id === gone.id ? { kind: 'failed', status: 410, error: 'HTTP 410' } : id === failing.id ? { kind: 'failed', status: 500, error: 'HTTP 500' }
          : { kind: 'delivered', status: 200 }
      }
      for (const webhook of [gone, failing, healthy]) await testWebhook(context, org, webhook.id)
      await deliverDueWebhooks(context)
      const status = async () => Object.fromEntries((await listWebhooks(context, org)).map(item => [item.id, [item.status, item.disabledReason]]))
      expect(await status()).toEqual({ [gone.id]: ['disabled', 'gone'], [failing.id]: ['active', null], [healthy.id]: ['active', null] })
      expect((await listWebhooks(context, org)).find(item => item.id === failing.id)!.failingSince).toBe(now.toISOString())

      advance(3 * 24 * 60 * minute)
      await publish([channel!.id])
      expect((await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, gone.id))).map(row => row.eventType)).toEqual(['webhook.test'])
      await deliverDueWebhooks(context)
      expect(await status()).toEqual({ [gone.id]: ['disabled', 'gone'], [failing.id]: ['disabled', 'failing'], [healthy.id]: ['active', null] })
      // The attempt that disabled it keeps its own error; the other delivery still waiting is given up with it.
      expect((await listDeliveries(context, org, failing.id, { limit: 10 })).map(item => `${item.state} ${item.lastError}`).sort())
        .toEqual(['failed HTTP 500', 'failed webhook_disabled'])

      // Enabling clears the record; nothing missed is sent.
      const enabled = await updateWebhook(context, org, failing.id, { enabled: true })
      expect(enabled).toMatchObject({ status: 'active', disabledReason: null, failingSince: null })
      await expect(testWebhook(context, org, gone.id)).rejects.toMatchObject({ code: 'webhook_disabled' })
      expect(await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.state, 'pending'))).toEqual([])
    })

    it('serves the routes with the service token, per tenant, and deletes deliveries after 30 days', async () => {
      const token = 's'.repeat(48)
      const server = createServer(toNodeHandler(createEngineApp(context, token)))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const call = async (path: string, init: RequestInit = {}) => {
        const result = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })
        return { status: result.status, body: await result.json() as Record<string, unknown> }
      }
      try {
        const created = await call(`/v1/tenants/${org}/webhooks`, { method: 'POST', body: JSON.stringify({ url: 'https://hooks.example.com/x', eventTypes: ['comment.created'] }) })
        expect(created).toMatchObject({ status: 201, body: { webhook: { url: 'https://hooks.example.com/x', channelIds: null }, secret: expect.stringMatching(/^whsec_/) } })
        const id = (created.body.webhook as { id: string }).id
        expect(await call(`/v1/tenants/${org}/webhooks`, { method: 'POST', body: JSON.stringify({ url: 'https://10.0.0.1/x', eventTypes: ['comment.created'] }) }))
          .toMatchObject({ status: 400, body: { error: 'invalid_request' } })
        expect(await call(`/v1/tenants/${org}/webhooks/${id}`, { method: 'PATCH', body: JSON.stringify({ eventTypes: ['post.published', 'comment.created'] }) }))
          .toMatchObject({ status: 200, body: { webhook: { eventTypes: ['post.published', 'comment.created'] } } })
        expect(await call(`/v1/tenants/${org}/webhooks/${id}/test`, { method: 'POST' })).toMatchObject({ status: 202, body: { delivery: { eventType: 'webhook.test', state: 'pending' } } })
        expect(await call(`/v1/tenants/${org}/webhooks/${id}/deliveries?state=pending`)).toMatchObject({ status: 200, body: { deliveries: [{ eventType: 'webhook.test' }] } })
        expect(await call(`/v1/tenants/other-org/webhooks/${id}/deliveries`)).toMatchObject({ status: 404 })
        expect(await call(`/v1/tenants/other-org/webhooks`)).toEqual({ status: 200, body: { webhooks: [] } })
        const rotated = await call(`/v1/tenants/${org}/webhooks/${id}/rotate-secret`, { method: 'POST' })
        expect(rotated).toMatchObject({ status: 200, body: { secret: expect.stringMatching(/^whsec_/) } })
        const listed = await call(`/v1/tenants/${org}/webhooks`)
        expect(JSON.stringify(listed.body)).not.toContain('whsec_')

        await deliverDueWebhooks(context)
        advance(30 * 24 * 60 * minute + 1)
        expect(await applyRetention(context)).toMatchObject({ webhookDeliveries: 1 })
        expect(await call(`/v1/tenants/${org}/webhooks/${id}`, { method: 'DELETE' })).toEqual({ status: 200, body: { deleted: true } })
        expect(await call(`/v1/tenants/${org}/webhooks/${id}`, { method: 'DELETE' })).toMatchObject({ status: 404 })
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    })
  })
})
