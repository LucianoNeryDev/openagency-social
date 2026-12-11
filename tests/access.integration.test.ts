import { randomBytes, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { accessExpiringWithinMs, recordAccess, refreshAccessStates } from '../src/access.js'
import { finishConnect, listChannels, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { enableControlEvents } from '../src/control-events.js'
import type { Database } from '../src/db/client.js'
import { channels, controlEvents, events, jobs, providerApps, webhookDeliveries } from '../src/db/schema.js'
import { restoreJobs, submitJobs, type SubmitInput } from '../src/jobs/service.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { collectDueResponses } from '../src/responses.js'
import { checkDueTokens } from '../src/token-check.js'
import { createWebhook } from '../src/webhooks.js'
import { instagramPostsPerWindow } from '../src/platforms/meta/instagram.js'
import type {
  AccessExpiry, ChannelCredential, ConnectedAccount, PlatformAdapter, PublishInput, PublishingQuota, ResponsesInput, ResponsesResult,
} from '../src/platforms/types.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const day = 24 * 60 * 60_000
const hour = 60 * 60_000

class FakeAdapter implements PlatformAdapter {
  readonly platform = 'meta' as const
  accounts: ConnectedAccount[] = []
  published: PublishInput[] = []
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 2_200, maxMedia: 10 } }
  validateSettings() {}
  async publish(_app: unknown, input: PublishInput) {
    this.published.push(input)
    await input.beforeVisible?.()
    return { kind: 'published' as const, externalId: `post-${this.published.length}` }
  }
  async reconcile() { return { kind: 'not_found' as const } }
  responseCalls: ResponsesInput[] = []
  async responses(_app: unknown, input: ResponsesInput): Promise<ResponsesResult> {
    this.responseCalls.push(input)
    return { kind: 'ok', responses: [] }
  }
  checkWith: () => Promise<AccessExpiry | void> = async () => undefined
  async checkCredential() { return this.checkWith() }
  refreshWith: () => Promise<ChannelCredential> = async () => ({ accessToken: 'renewed', expiresAt: new Date('2031-01-01T00:00:00Z') })
  async refreshCredential() { return this.refreshWith() }
  quotaWith: () => Promise<PublishingQuota | null> = async () => null
  quotaReads = 0
  async publishingQuota() {
    this.quotaReads++
    return this.quotaWith()
  }
}

describe.skipIf(!required)('channel access and Instagram\'s publishing limit on PostgreSQL 17', () => {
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
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate control_events, webhook_deliveries, webhooks, post_responses, response_checks, attempts, jobs, events, oauth_states, channel_credentials, whatsapp_link_keys, channels, publishing_controls cascade')
    adapter = new FakeAdapter()
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['meta', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret']]), now: () => now }
    enableControlEvents(true)
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  async function connect(account: Partial<ConnectedAccount> = {}) {
    adapter.accounts = [{ kind: 'facebook_page', externalId: `page-${randomUUID()}`, name: 'Bottega', token: 'page-token-secret', tokenExpiresAt: null, ...account }]
    const { state } = await startConnect(context, org, 'meta-agency')
    return (await finishConnect(context, org, state, 'code')).channels[0]!
  }

  function submission(channelId: string, overrides: Partial<SubmitInput> = {}): SubmitInput {
    return { organizationId: org, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + hour).toISOString(), content: 'Ciao Brescia', mediaIds: [], channels: [{ channelId, settings: {} }], ...overrides }
  }

  async function runDue() {
    const claimed = await claimNext(context)
    return claimed ? executeClaimed(context, claimed) : null
  }

  const accessEvents = async (channelId: string) => (await db.select().from(events).where(eq(events.channelId, channelId)))
    .filter(row => row.kind === 'channel.access_changed').map(row => row.detail)

  describe('access expiry', () => {
    it('stores what the connect learned, shows it on the channel, and announces each change of state once', async () => {
      await createWebhook(context, org, { url: 'https://hooks.example.com/social', eventTypes: ['channel.access.changed'], channelIds: null, description: null })
      const dataAccessEnd = new Date(now.getTime() + 20 * day)
      const channel = await connect({ access: { expiresAt: null, dataAccessExpiresAt: dataAccessEnd } })
      expect(channel.access).toEqual({ expiresAt: null, dataAccessExpiresAt: dataAccessEnd.toISOString(), state: 'ok', checkedAt: now.toISOString() })
      expect(await accessEvents(channel.id)).toEqual([expect.objectContaining({ state: 'ok', previousState: 'unknown' })])
      expect(await db.select({ type: controlEvents.type }).from(controlEvents)).toEqual(expect.arrayContaining([{ type: 'channels.changed' }]))

      // Nothing moves before the 14 days' warning.
      await db.delete(controlEvents)
      expect(await refreshAccessStates(context)).toEqual({ changed: 0 })
      advance(20 * day - accessExpiringWithinMs)
      expect(await refreshAccessStates(context)).toEqual({ changed: 1 })
      expect(await refreshAccessStates(context)).toEqual({ changed: 0 })
      expect((await listChannels(context, org))[0]!.access.state).toBe('expiring')
      expect(await db.select({ type: controlEvents.type, organizationId: controlEvents.organizationId }).from(controlEvents))
        .toEqual([{ type: 'channels.changed', organizationId: org }])

      advance(accessExpiringWithinMs)
      expect(await refreshAccessStates(context)).toEqual({ changed: 1 })
      expect((await listChannels(context, org))[0]!.access).toMatchObject({ state: 'expired', dataAccessExpiresAt: dataAccessEnd.toISOString() })
      expect((await accessEvents(channel.id)).map(detail => detail.state)).toEqual(['ok', 'expiring', 'expired'])
      const deliveries = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.eventType, 'channel.access.changed'))
      expect(deliveries.map(row => row.payload.data as { access: { state: string }, previousState: string })
        .map(data => `${data.previousState}>${data.access.state}`).sort()).toEqual(['expiring>expired', 'ok>expiring', 'unknown>ok'])
      expect(deliveries[0]!.payload).toMatchObject({ data: { organizationId: org, channelId: channel.id, platform: 'meta', kind: 'facebook_page', name: 'Bottega' } })

      // A new login brings the channel back.
      const [row] = await db.select({ externalId: channels.externalId }).from(channels).where(eq(channels.id, channel.id))
      const again = await connect({ externalId: row!.externalId, access: { expiresAt: null, dataAccessExpiresAt: new Date(now.getTime() + 90 * day) } })
      expect(again).toMatchObject({ id: channel.id, access: { state: 'ok' } })
    })

    it('is unknown until learned; the daily check reads the ends, or proves the ones known when the platform gives none', async () => {
      const channel = await connect()
      expect(channel.access).toEqual({ expiresAt: null, dataAccessExpiresAt: null, state: 'unknown', checkedAt: null })
      const tokenEnd = new Date(now.getTime() + 10 * day)
      adapter.checkWith = async () => ({ expiresAt: tokenEnd, dataAccessExpiresAt: null })
      expect(await checkDueTokens(context)).toMatchObject({ valid: 1 })
      expect((await listChannels(context, org))[0]!.access).toEqual({ expiresAt: tokenEnd.toISOString(), dataAccessExpiresAt: null, state: 'expiring',
        checkedAt: now.toISOString() })
      advance(25 * hour)
      adapter.checkWith = async () => undefined
      expect(await checkDueTokens(context)).toMatchObject({ valid: 1 })
      expect((await listChannels(context, org))[0]!.access).toEqual({ expiresAt: tokenEnd.toISOString(), dataAccessExpiresAt: null, state: 'expiring',
        checkedAt: now.toISOString() })
    })

    it('learns a new end from a renewal that gives one', async () => {
      const channel = await connect({ tokenExpiresAt: new Date(now.getTime() + 60_000), access: { expiresAt: null, dataAccessExpiresAt: null } })
      const refreshTokenEnd = new Date(now.getTime() + 7 * day)
      adapter.refreshWith = async () => ({ accessToken: 'renewed', expiresAt: new Date(now.getTime() + hour), access: { expiresAt: refreshTokenEnd, dataAccessExpiresAt: null } })
      await submitJobs(context, submission(channel.id))
      advance(hour)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect((await listChannels(context, org))[0]!.access).toMatchObject({ expiresAt: refreshTokenEnd.toISOString(), state: 'expiring' })
    })

    it('fails posts on an expired channel at once with channel_access_expired, and skips its comment reads quietly', async () => {
      const channel = await connect({ access: { expiresAt: null, dataAccessExpiresAt: new Date(now.getTime() + 3 * hour) } })
      const early = submission(channel.id)
      await submitJobs(context, early)
      const late = submission(channel.id, { publishAt: new Date(now.getTime() + 4 * hour).toISOString() })
      await submitJobs(context, late)
      advance(hour)
      expect(await runDue()).toMatchObject({ kind: 'published' })

      advance(2 * hour)
      // Submitting is refused with the time the access ended.
      await expect(submitJobs(context, submission(channel.id))).rejects.toMatchObject({ status: 409, code: 'channel_access_expired',
        detail: { channelId: channel.id, expiredAt: now.toISOString() } })
      // A job already queued fails when due, without reaching the platform.
      advance(hour)
      expect(await runDue()).toBeNull()
      expect(adapter.published).toHaveLength(1)
      const [failed] = await db.select().from(jobs).where(eq(jobs.postId, late.postId))
      expect(failed).toMatchObject({ state: 'failed', lastError: 'channel_access_expired' })

      // Comments on its published post are not read while it has no access, and are again after a new login.
      expect(await collectDueResponses(context)).toMatchObject({ checked: 0 })
      expect(adapter.responseCalls).toHaveLength(0)
      await db.transaction(transaction => recordAccess(transaction, channel.id, { expiresAt: null, dataAccessExpiresAt: new Date(now.getTime() + 90 * day) }, now))
      await collectDueResponses(context)
      expect(adapter.responseCalls).toHaveLength(1)
    })

    it('restores a paused job only while its channel has access', async () => {
      const channel = await connect({ access: { expiresAt: null, dataAccessExpiresAt: new Date(now.getTime() + 90 * day) } })
      const input = submission(channel.id)
      await submitJobs(context, input)
      await db.update(jobs).set({ state: 'cancelled', lastError: 'paused' }).where(eq(jobs.postId, input.postId))
      await db.update(channels).set({ dataAccessExpiresAt: new Date(now.getTime() - 1) }).where(eq(channels.id, channel.id))
      expect((await restoreJobs(context, org, input.postId, 1)).jobs).toMatchObject([{ result: 'channel_access_expired' }])
    })
  })

  describe('Instagram publishing limit', () => {
    async function instagramChannel() {
      return connect({ kind: 'instagram_account', externalId: '17841400000000002', name: '@bottega', access: { expiresAt: null, dataAccessExpiresAt: null } })
    }

    /** Jobs already on the account at these times, as the engine's own records hold them. */
    async function existing(channelId: string, times: Date[], state: 'queued' | 'published' | 'cancelled' = 'published') {
      await db.insert(jobs).values(times.map(publishAt => ({ organizationId: org, postId: randomUUID(), revision: 1, channelId, state,
        payload: { content: 'x', mediaIds: [], settings: {}, approvedByUserId: 'u', approvedAt: now.toISOString() }, payloadHash: 'h', publishAt, notBefore: publishAt })))
    }

    it('counts the account\'s posts in the moving 24 hours and refuses the one over the limit, with the next free time', async () => {
      const channel = await instagramChannel()
      const publishAt = new Date(now.getTime() + hour)
      // 99 in the window, one exactly 24 hours before (outside it), and cancelled ones, which never count.
      const first = new Date(publishAt.getTime() - 20 * hour)
      await existing(channel.id, Array.from({ length: instagramPostsPerWindow - 1 }, (_, index) => new Date(first.getTime() + index * 60_000)))
      await existing(channel.id, [new Date(publishAt.getTime() - day)])
      await existing(channel.id, [new Date(publishAt.getTime() - hour), new Date(publishAt.getTime() + hour)], 'cancelled')
      await submitJobs(context, submission(channel.id, { publishAt: publishAt.toISOString() }))
      await expect(submitJobs(context, submission(channel.id, { publishAt: publishAt.toISOString() }))).rejects.toMatchObject({
        status: 409, code: 'instagram_publishing_limit',
        detail: { channelId: channel.id, limit: instagramPostsPerWindow, windowHours: 24, nextFreeAt: new Date(first.getTime() + day).toISOString() },
      })
      await submitJobs(context, submission(channel.id, { publishAt: new Date(first.getTime() + day).toISOString() }))
    })

    it('reads Instagram\'s own count right before publishing, and fails a full account without sending', async () => {
      const channel = await instagramChannel()
      const full = submission(channel.id)
      await submitJobs(context, full)
      const later = submission(channel.id, { publishAt: new Date(now.getTime() + 2 * hour).toISOString() })
      await submitJobs(context, later)
      adapter.quotaWith = async () => ({ used: 100, total: 100, windowSeconds: 86_400, code: 'instagram_publishing_limit' })
      advance(hour)
      expect(await runDue()).toMatchObject({ kind: 'failed', retryable: false, code: 'instagram_publishing_limit' })
      expect(adapter.published).toHaveLength(0)
      expect((await db.select().from(jobs).where(eq(jobs.postId, full.postId)))[0]).toMatchObject({ state: 'failed', lastError: 'instagram_publishing_limit' })
      // A read that fails does not hold the post back.
      adapter.quotaWith = async () => { throw new Error('socket hang up') }
      advance(hour)
      expect(await runDue()).toMatchObject({ kind: 'published' })
      expect(adapter.quotaReads).toBe(2)
    })
  })
})
