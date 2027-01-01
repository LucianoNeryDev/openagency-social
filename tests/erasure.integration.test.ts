import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { toNodeHandler } from 'h3/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import {
  answeringSettings, attempts, brandDayRollups, browserAccounts, browserPacing, channelActivity, channelCredentials, channelMetrics, channelMetricSamples, channels, controlEvents,
  conversationChecks, conversations, directMessages, events, inboundDrafts, jobs, learnedAnswers, media, mediaChunks, mentionChecks, mentions, oauthStates,
  outgoingMessageCancellations, outgoingMessages, postImports, postMetrics, postMetricDays, postMetricSamples, postResponses, providerApps, publishingControls, replies,
  replyCancellations, responseChecks, runnerProfileRemovals, webhookDeliveries, webhooks, telegramComments, telegramPosts, whatsappLinkKeys, youtubeAppQuotaDays,
} from '../src/db/schema.js'
import { eraseTenant, erasedTables, removeRunnerProfiles } from '../src/erasure.js'
import { createEngineApp } from '../src/http/app.js'
import { RunnerError, type RunnerClient } from '../src/platforms/browser/runner-client.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const hex = (value: string) => createHash('sha256').update(value).digest('hex')
const bytes = () => randomBytes(16)

describe.skipIf(!required)('tenant erasure on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let runner: { removeAccount: ReturnType<typeof vi.fn> }
  const now = new Date('2030-01-01T10:00:00Z')

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 60_000)

  beforeEach(() => {
    runner = { removeAccount: vi.fn().mockResolvedValue(true) }
    context = { db, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, providerSecrets: new Map(),
      runner: runner as unknown as RunnerClient, now: () => now }
  })

  /** One row (or two) in every table that holds a tenant's data, the way the engine writes them. */
  async function seed(org: string, options: { jobState?: 'published' | 'queued', replyState?: 'sent' | 'queued' } = {}) {
    const appId = `app-${org}`
    await db.insert(providerApps).values({ id: appId, platform: 'meta', externalAppId: `ext-${org}`, ownerKind: 'tenant', ownerOrganizationId: org, secretRef: appId })
    await db.insert(youtubeAppQuotaDays).values({ providerAppId: appId, day: '2030-01-01', units: 1 })
    const [account] = await db.insert(browserAccounts).values({ organizationId: org, platform: 'tiktok', handle: 'bottega',
      ephemeralPublicKey: bytes(), nonce: bytes(), ciphertext: bytes() }).returning()
    await db.insert(browserPacing).values({ browserAccountId: account!.id, organizationId: org, day: '2030-01-01', reads: 1 })
    const [apiChannel] = await db.insert(channels).values({ organizationId: org, providerAppId: appId, platform: 'meta', kind: 'facebook_page',
      externalId: `page-${org}`, name: 'Bottega' }).returning()
    await db.insert(channels).values({ organizationId: org, browserAccountId: account!.id, platform: 'tiktok', kind: 'tiktok_account', externalId: 'bottega', name: '@bottega' })
    const channelId = apiChannel!.id
    await db.insert(channelCredentials).values({ channelId, keyId: 'k1', nonce: bytes(), ciphertext: bytes() })
    await db.insert(whatsappLinkKeys).values({ channelId, name: 'creds', keyId: 'k1', nonce: bytes(), ciphertext: bytes() })
    await db.insert(oauthStates).values({ stateHash: hex(`state-${org}`), organizationId: org, providerAppId: appId, expiresAt: now })
    await db.insert(publishingControls).values({ organizationId: org, paused: true })
    const [file] = await db.insert(media).values({ organizationId: org, name: 'a.png', mimeType: 'image/png', sizeBytes: 3, sha256: hex(org) }).returning()
    await db.insert(mediaChunks).values({ mediaId: file!.id, position: 0, data: Buffer.from('png') })
    await db.insert(media).values({ organizationId: org, name: 'old.png', mimeType: 'image/png', sizeBytes: 3, sha256: hex(`${org}-old`), data: Buffer.from('old') })
    const [job] = await db.insert(jobs).values({ organizationId: org, postId: 'post-1', revision: 1, channelId,
      payload: { content: 'Ciao', mediaIds: [file!.id], settings: {}, approvedByUserId: 'u1', approvedAt: now.toISOString() }, payloadHash: hex('payload'),
      publishAt: now, notBefore: now, state: options.jobState ?? 'published', receipt: { externalId: 'fb-1', settledBy: 'worker' } }).returning()
    const jobId = job!.id
    await db.insert(attempts).values({ jobId, finishedAt: now, outcome: 'succeeded' })
    await db.insert(postMetrics).values({ jobId, organizationId: org, channelId, nextCollectAt: now })
    await db.insert(postMetricDays).values({ jobId, day: '2030-01-01', organizationId: org, channelId, values: { views: 1 }, collectedAt: now })
    await db.insert(postMetricSamples).values({ jobId, organizationId: org, channelId, collectedAt: now })
    await db.insert(channelMetrics).values({ channelId, organizationId: org, nextCollectAt: now })
    await db.insert(channelMetricSamples).values({ channelId, organizationId: org, collectedAt: now })
    await db.insert(brandDayRollups).values({ organizationId: org, channelId, day: '2030-01-01', views: 1, engagements: 1, followers: 1, collectedAt: now })
    await db.insert(channelActivity).values({ channelId, organizationId: org })
    const [response] = await db.insert(postResponses).values({ organizationId: org, channelId, jobId, externalId: 'c1', text: 'Bello!',
      publishedAt: now, firstSeenAt: now, updatedAt: now }).returning()
    await db.insert(responseChecks).values({ jobId, organizationId: org, channelId, nextCheckAt: now })
    await db.insert(replies).values({ organizationId: org, channelId, jobId, requestKey: hex(`reply-${org}`), replyId: 'r1', revision: 1, digest: hex('d'),
      parentExternalId: 'c1', targetExternalId: 'c1', text: 'Grazie', approvedByUserId: 'u1', approvedAt: now, sendAt: now, notBefore: now,
      state: options.replyState ?? 'sent' })
    await db.insert(replyCancellations).values({ requestKey: hex(`reply-cancel-${org}`), organizationId: org })
    await db.insert(mentions).values({ organizationId: org, channelId, externalId: 'tagged-1', kind: 'tag', text: 'Che buono', publishedAt: now, firstSeenAt: now })
    await db.insert(telegramPosts).values({ channelId, organizationId: org, messageId: 1, type: 'text', text: 'Novità', url: 'https://t.me/bottega/1', publishedAt: now })
    await db.insert(telegramComments).values({ channelId, organizationId: org, externalId: '-1:2', postMessageId: 1, text: 'Bello', fromChannel: false, publishedAt: now })
    await db.insert(postImports).values({ channelId, organizationId: org, requestedAt: now, nextAttemptAt: now })
    await db.insert(mentionChecks).values({ channelId, organizationId: org, state: 'ok', nextCheckAt: now })
    await db.insert(conversationChecks).values({ channelId, organizationId: org, nextCheckAt: now })
    const [conversation] = await db.insert(conversations).values({ organizationId: org, channelId, platform: 'messenger', externalId: 't1',
      updatedTime: now, lastMessageAt: now }).returning()
    await db.insert(directMessages).values({ organizationId: org, channelId, conversationId: conversation!.id, externalId: 'm1', direction: 'in',
      text: 'Siete aperti?', sentAt: now, firstSeenAt: now })
    await db.insert(outgoingMessages).values({ organizationId: org, channelId, conversationId: conversation!.id, requestKey: hex(`message-${org}`),
      messageId: 'msg-1', revision: 1, digest: hex('d'), text: 'Sì', approvedByUserId: 'u1', approvedAt: now, sendAt: now, notBefore: now, state: 'sent' })
    await db.insert(outgoingMessageCancellations).values({ requestKey: hex(`message-cancel-${org}`), organizationId: org })
    await db.insert(inboundDrafts).values({ organizationId: org, channelId, kind: 'comment', responseId: response!.id, inboundExternalId: 'c1',
      outcome: 'review', reason: 'model', decisionThreshold: 0.8, noneThreshold: 0.8, draftText: 'Grazie', draftDigest: hex('Grazie'), settingsVersion: 1, outboxAt: now })
    await db.insert(learnedAnswers).values({ organizationId: org, channelId, kind: 'comment', fingerprint: hex(org).slice(0, 32), inboundText: 'Bello',
      normalizedText: 'bello', inboundAt: now, replyText: 'Grazie', edited: false, approvedByUserId: 'u1', approvedAt: now })
    await db.insert(answeringSettings).values({ organizationId: org, version: 1, settings: {} as never })
    const webhookId = randomUUID()
    await db.insert(webhooks).values({ id: webhookId, organizationId: org, url: 'https://example.test/hook', eventTypes: ['post.published'],
      secretKeyId: 'k1', secretNonce: bytes(), secretCiphertext: bytes() })
    await db.insert(webhookDeliveries).values({ webhookId, organizationId: org, eventType: 'post.published',
      payload: { type: 'post.published', timestamp: now.toISOString(), data: {} }, nextAttemptAt: now })
    await db.insert(controlEvents).values({ type: 'jobs.changed', organizationId: org, eventId: randomUUID(), nextAttemptAt: now })
    await db.insert(events).values([{ organizationId: org, kind: 'job.published', jobId }, { organizationId: org, kind: 'channel.connected', channelId }])
    return { accountId: account!.id, jobId, channelId }
  }

  /** Rows per table that belong to the organization: by its column, or through a row that does. */
  async function rowsOf(org: string) {
    const { rows } = await fixture.migrator.query<{ table_name: string, column_name: string }>(`select table_name, column_name from information_schema.columns
      where table_schema = 'public' and column_name in ('organization_id', 'owner_organization_id') order by 1`)
    const counts: Record<string, number> = {}
    for (const { table_name: table, column_name: column } of rows) {
      counts[table] = Number((await fixture.migrator.query(`select count(*) from public.${table} where ${column} = $1`, [org])).rows[0].count)
    }
    const child = async (sql: string) => Number((await fixture.migrator.query(sql, [org])).rows[0].count)
    counts.attempts = await child('select count(*) from attempts where job_id in (select id from jobs where organization_id = $1)')
    counts.media_chunks = await child('select count(*) from media_chunks where media_id in (select id from media where organization_id = $1)')
    counts.channel_credentials = await child('select count(*) from channel_credentials where channel_id in (select id from channels where organization_id = $1)')
    counts.youtube_app_quota_days = await child('select count(*) from youtube_app_quota_days where provider_app_id in (select id from provider_apps where owner_organization_id = $1)')
    counts.whatsapp_link_keys = await child('select count(*) from whatsapp_link_keys where channel_id in (select id from channels where organization_id = $1)')
    return counts
  }

  it('deletes every row of the tenant, media bytes and events included, and nothing of another', async () => {
    const org = `org-${randomUUID()}`
    const other = `org-${randomUUID()}`
    const { accountId } = await seed(org)
    await seed(other)
    const before = await rowsOf(org)
    // Every table the erasure names has a row to delete, so each step is exercised.
    for (const table of erasedTables) expect(before[table], table).toBeGreaterThan(0)
    const untouched = await rowsOf(other)

    const erasure = await eraseTenant(context, org)
    expect(erasure.deleted).toEqual(Object.fromEntries(erasedTables.map(table => [table, before[table]])))
    expect(erasure.rows).toBe(Object.values(before).reduce((sum, value) => sum + value, 0))
    expect(erasure.runnerProfiles).toEqual({ removed: 1, queued: 0 })
    expect(runner.removeAccount).toHaveBeenCalledWith(accountId)
    expect(Object.values(await rowsOf(org)).every(count => count === 0)).toBe(true)
    expect(await rowsOf(other)).toEqual(untouched)
    expect(await db.select().from(runnerProfileRemovals)).toEqual([])

    // Again, or for a tenant the engine never knew: nothing to delete, still 200.
    const again = await eraseTenant(context, org)
    expect(again).toMatchObject({ organizationId: org, rows: 0, runnerProfiles: { removed: 0, queued: 0 } })
    expect(Object.values(again.deleted).every(count => count === 0)).toBe(true)
  })

  it('refuses while a post, reply or message is on its way out, and changes nothing', async () => {
    const org = `org-${randomUUID()}`
    const { jobId } = await seed(org, { jobState: 'queued', replyState: 'queued' })
    const before = await rowsOf(org)
    await expect(eraseTenant(context, org)).rejects.toMatchObject({ status: 409, code: 'tenant_busy', detail: { busy: { jobs: 1, replies: 1 } } })
    expect(await rowsOf(org)).toEqual(before)

    // A settled job whose attempt is still open is busy too.
    await db.update(jobs).set({ state: 'cancelled' }).where(eq(jobs.id, jobId))
    await db.update(replies).set({ state: 'failed' }).where(eq(replies.organizationId, org))
    await db.insert(attempts).values({ jobId })
    await expect(eraseTenant(context, org)).rejects.toMatchObject({ detail: { busy: { jobs: 1 } } })
    await db.update(attempts).set({ finishedAt: now, outcome: 'failed_final' }).where(eq(attempts.jobId, jobId))
    expect((await eraseTenant(context, org)).rows).toBeGreaterThan(0)
  })

  it('queues the runner profile while the runner cannot remove it, and the worker removes it later', async () => {
    const org = `org-${randomUUID()}`
    const { accountId } = await seed(org)
    runner.removeAccount.mockRejectedValueOnce(new RunnerError('unreachable', 'Runner DELETE /v1/accounts failed'))
    expect((await eraseTenant(context, org)).runnerProfiles).toEqual({ removed: 0, queued: 1 })
    const [queued] = await db.select().from(runnerProfileRemovals)
    expect(queued).toMatchObject({ browserAccountId: accountId, attemptCount: 1, lastError: 'runner_unreachable', nextAttemptAt: new Date(now.getTime() + 15 * 60_000) })
    // Not due yet; then busy on the runner; then removed.
    expect(await removeRunnerProfiles(context)).toEqual({ removed: 0, pending: 0 })
    const later = new Date(now.getTime() + 16 * 60_000)
    context.now = () => later
    runner.removeAccount.mockResolvedValueOnce(false)
    expect(await removeRunnerProfiles(context)).toEqual({ removed: 0, pending: 1 })
    expect((await db.select().from(runnerProfileRemovals))[0]).toMatchObject({ attemptCount: 2, lastError: 'account_busy' })
    context.now = () => new Date(later.getTime() + 31 * 60_000)
    expect(await removeRunnerProfiles(context)).toEqual({ removed: 1, pending: 0 })
    expect(await db.select().from(runnerProfileRemovals)).toEqual([])
  })

  it('answers the route with the counts, and 409 with the busy counts', async () => {
    const org = `org-${randomUUID()}`
    await seed(org, { jobState: 'queued' })
    const token = 't'.repeat(48)
    const server = createServer(toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const erase = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tenants/${org}`, { method: 'DELETE',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ confirm: org }) })
    try {
      const busy = await erase()
      expect(busy.status).toBe(409)
      expect(await busy.json()).toEqual({ error: 'tenant_busy', message: expect.any(String), detail: { busy: { jobs: 1 } } })
      await db.update(jobs).set({ state: 'cancelled' }).where(eq(jobs.organizationId, org))
      const done = await erase()
      expect(done.status).toBe(200)
      expect(await done.json()).toMatchObject({ organizationId: org, rows: expect.any(Number), deleted: { channels: 2, media: 2, events: 2 },
        runnerProfiles: { removed: 1, queued: 0 } })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
