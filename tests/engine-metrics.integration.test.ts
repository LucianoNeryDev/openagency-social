import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeListener } from 'h3'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import {
  channelKinds, channels, channelStatuses, conversations, jobStates, jobs, outgoingMessages, outgoingMessageStates, platforms, providerApps, replies,
  replyStates, webhookDeliveries, webhookDeliveryStates,
} from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { createWebhook } from '../src/webhooks.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const token = 'e'.repeat(48)
const hex = (value: string) => createHash('sha256').update(value).digest('hex')

// Every sample line: the metric name, labels with enumerated values only, and an integer value.
const sampleLine = /^openagency_social_[a-z_]+(\{[a-z_]+="[a-z_]+"(,[a-z_]+="[a-z_]+")*\})? \d+$/

/** Value of the one sample with exactly these labels; fails when it is absent. */
function valueOf(text: string, series: string) {
  const lines = text.split('\n').filter(line => line === series || line.startsWith(`${series} `))
  expect(lines, `series ${series}`).toHaveLength(1)
  return Number(lines[0]!.slice(series.length + 1))
}

describe.skipIf(!required)('engine metrics on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let now: Date
  let server: Server
  let base: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values([
      { id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' },
      { id: 'google-agency', platform: 'youtube', externalAppId: 'google-client', ownerKind: 'agency', secretRef: 'google-agency' },
    ])
    now = new Date('2030-01-01T10:00:00Z')
    context = { db, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, providerSecrets: new Map(),
      now: () => now }
    server = createServer(toNodeListener(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }, 180_000)
  afterAll(async () => {
    await new Promise<void>(resolve => server?.close(() => resolve()) ?? resolve())
    await fixture?.cleanup()
  }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate webhook_deliveries, webhooks, jobs, channels cascade')
    now = new Date('2030-01-01T10:00:00Z')
  })

  async function metrics(authorization = `Bearer ${token}`) {
    const response = await fetch(`${base}/v1/engine/metrics`, { headers: authorization ? { authorization } : {} })
    return { status: response.status, headers: response.headers, text: await response.text() }
  }

  it('refuses a scrape without the service token', async () => {
    const response = await metrics('')
    expect(response.status).toBe(401)
    expect(response.text).toContain('unauthorized')
  })

  it('answers every series at 0 on an empty database, as Prometheus text', async () => {
    const response = await metrics()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')

    const lines = response.text.split('\n').filter(Boolean)
    const samples = lines.filter(line => !line.startsWith('#'))
    expect(samples.every(line => sampleLine.test(line))).toBe(true)
    expect(samples.every(line => line.endsWith(' 0'))).toBe(true)
    expect(response.text).toContain('# HELP openagency_social_jobs_oldest_due_seconds ')
    expect(response.text).toContain('# TYPE openagency_social_jobs_oldest_due_seconds gauge')

    const expected = channelKinds.length * jobStates.length + 1 + 1 + replyStates.length + outgoingMessageStates.length
      + platforms.length * channelStatuses.length + platforms.length * 2 + webhookDeliveryStates.length
    expect(samples).toHaveLength(expected)
    expect(valueOf(response.text, 'openagency_social_jobs{kind="facebook_page",state="queued"}')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_jobs_oldest_due_seconds')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_channels{platform="youtube",status="needs_reauth"}')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_webhook_deliveries{state="failed"}')).toBe(0)
  })

  it('counts a filled database by kind, state, platform and status, and ages the oldest due job', async () => {
    const orgA = `org-${randomUUID()}`
    const orgB = `org-${randomUUID()}`
    const [page] = await db.insert(channels).values({ organizationId: orgA, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page',
      externalId: 'page-1', name: 'Bottega Rossi' }).returning()
    const [instagram] = await db.insert(channels).values({ organizationId: orgA, providerAppId: 'meta-agency', platform: 'meta', kind: 'instagram_account',
      externalId: 'ig-1', name: '@rossi', status: 'needs_reauth', accessExpiresAt: new Date(now.getTime() + 3 * day), accessCheckedAt: now }).returning()
    // Expired: the earlier end counts, and the channel is enabled.
    await db.insert(channels).values({ organizationId: orgA, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page', externalId: 'page-2',
      name: 'Old Page', accessExpiresAt: new Date(now.getTime() - day), accessCheckedAt: now })
    // Disabled channels are counted by status only.
    await db.insert(channels).values({ organizationId: orgA, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page', externalId: 'page-3',
      name: 'Closed Page', status: 'disabled', accessExpiresAt: new Date(now.getTime() - 2 * day), accessCheckedAt: now })
    // Expiring: the data access ends in five days, before the token's ten.
    await db.insert(channels).values({ organizationId: orgA, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page', externalId: 'page-4',
      name: 'Split Ends', accessExpiresAt: new Date(now.getTime() + 10 * day), dataAccessExpiresAt: new Date(now.getTime() + 5 * day), accessCheckedAt: now })
    // Not within seven days: counted nowhere but in the status total.
    await db.insert(channels).values({ organizationId: orgB, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page', externalId: 'page-5',
      name: 'Other Tenant', accessExpiresAt: new Date(now.getTime() + 10 * day), accessCheckedAt: now })
    const [video] = await db.insert(channels).values({ organizationId: orgB, providerAppId: 'google-agency', platform: 'youtube', kind: 'youtube_channel',
      externalId: 'yt-1', name: 'Studio', accessExpiresAt: new Date(now.getTime() - hour), accessCheckedAt: now }).returning()

    const job = (channel: { id: string, organizationId: string }, state: (typeof jobStates)[number], notBefore: Date, postId: string) => ({
      organizationId: channel.organizationId, postId, revision: 1, channelId: channel.id, payload: { content: 'Ciao', mediaIds: [], settings: {},
        approvedByUserId: 'u1', approvedAt: now.toISOString() }, payloadHash: hex(postId), publishAt: now, notBefore, state,
      receipt: state === 'published' ? { externalId: 'fb-1', settledBy: 'worker' as const } : undefined })
    const inserted = await db.insert(jobs).values([
      job(page!, 'queued', new Date(now.getTime() - 90 * minute), 'post-oldest'),
      job(page!, 'queued', new Date(now.getTime() - 5 * minute), 'post-later'),
      job(instagram!, 'queued', new Date(now.getTime() + hour), 'post-future'),
      job(page!, 'published', now, 'post-done'),
      job(page!, 'running', now, 'post-running'),
      job(page!, 'uncertain', now, 'post-uncertain'),
      job(instagram!, 'cancelled', now, 'post-cancelled'),
      job(video!, 'failed', now, 'post-failed'),
    ]).returning({ id: jobs.id, state: jobs.state })
    const published = inserted.find(row => row.state === 'published')!

    await db.insert(replies).values([
      { organizationId: orgA, channelId: page!.id, jobId: published.id, requestKey: hex('reply-1'), replyId: 'r1', revision: 1, digest: hex('d1'),
        parentExternalId: 'c1', targetExternalId: 'c1', text: 'Grazie', approvedByUserId: 'u1', approvedAt: now, sendAt: now, notBefore: now },
      { organizationId: orgA, channelId: page!.id, jobId: published.id, requestKey: hex('reply-2'), replyId: 'r2', revision: 1, digest: hex('d2'),
        parentExternalId: 'c2', targetExternalId: 'c2', text: 'Subito', approvedByUserId: 'u1', approvedAt: now, sendAt: now, notBefore: now, state: 'sent' },
    ])
    const [chat] = await db.insert(conversations).values({ organizationId: orgA, channelId: page!.id, platform: 'messenger', externalId: 't_1',
      updatedTime: now, lastMessageAt: now }).returning()
    await db.insert(outgoingMessages).values([
      { organizationId: orgA, channelId: page!.id, conversationId: chat!.id, requestKey: hex('message-1'), messageId: 'm1', revision: 1, digest: hex('m1'),
        text: 'Ciao', approvedByUserId: 'u1', approvedAt: now, sendAt: now, notBefore: now, state: 'sent' },
      { organizationId: orgA, channelId: page!.id, conversationId: chat!.id, requestKey: hex('message-2'), messageId: 'm2', revision: 1, digest: hex('m2'),
        text: 'Anche', approvedByUserId: 'u1', approvedAt: now, sendAt: now, notBefore: now, state: 'failed' },
    ])

    const webhook = await createWebhook(context, orgA, { url: 'https://hooks.example.com/rossi', eventTypes: ['reply.sent'], channelIds: null, description: null })
    await db.insert(webhookDeliveries).values([
      { webhookId: webhook.webhook.id, organizationId: orgA, eventType: 'reply.sent', payload: { type: 'reply.sent', timestamp: now.toISOString(), data: {} },
        state: 'pending', nextAttemptAt: now },
      { webhookId: webhook.webhook.id, organizationId: orgA, eventType: 'reply.sent', payload: { type: 'reply.sent', timestamp: now.toISOString(), data: {} },
        state: 'delivered', nextAttemptAt: now, deliveredAt: now },
      { webhookId: webhook.webhook.id, organizationId: orgA, eventType: 'reply.sent', payload: { type: 'reply.sent', timestamp: now.toISOString(), data: {} },
        state: 'delivered', nextAttemptAt: now, deliveredAt: now },
      { webhookId: webhook.webhook.id, organizationId: orgA, eventType: 'reply.sent', payload: { type: 'reply.sent', timestamp: now.toISOString(), data: {} },
        state: 'failed', nextAttemptAt: now },
    ])

    const response = await metrics()
    expect(response.status).toBe(200)
    const text = response.text
    const samples = text.split('\n').filter(line => line && !line.startsWith('#'))
    expect(samples.every(line => sampleLine.test(line))).toBe(true)

    // The oldest due job is 90 minutes old: the driver's min() is read as a Date, not text.
    expect(valueOf(text, 'openagency_social_jobs_oldest_due_seconds')).toBe(90 * 60)
    expect(valueOf(text, 'openagency_social_jobs{kind="facebook_page",state="queued"}')).toBe(2)
    expect(valueOf(text, 'openagency_social_jobs{kind="facebook_page",state="published"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_jobs{kind="facebook_page",state="running"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_jobs{kind="facebook_page",state="uncertain"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_jobs{kind="facebook_page",state="failed"}')).toBe(0)
    expect(valueOf(text, 'openagency_social_jobs{kind="instagram_account",state="queued"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_jobs{kind="instagram_account",state="cancelled"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_jobs{kind="youtube_channel",state="failed"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_jobs_uncertain')).toBe(1)
    expect(valueOf(text, 'openagency_social_replies{state="queued"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_replies{state="sent"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_messages{state="sent"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_messages{state="failed"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_channels{platform="meta",status="active"}')).toBe(4)
    expect(valueOf(text, 'openagency_social_channels{platform="meta",status="needs_reauth"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_channels{platform="meta",status="disabled"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_channels{platform="youtube",status="active"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_channel_access_expired{platform="meta"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_channel_access_expired{platform="youtube"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_channel_access_expiring{platform="meta"}')).toBe(2)
    expect(valueOf(text, 'openagency_social_channel_access_expiring{platform="youtube"}')).toBe(0)
    expect(valueOf(text, 'openagency_social_webhook_deliveries{state="pending"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_webhook_deliveries{state="delivered"}')).toBe(2)
    expect(valueOf(text, 'openagency_social_webhook_deliveries{state="failed"}')).toBe(1)

    // Nothing that identifies a tenant, a channel, a post or what it says appears: labels hold enumerated values only.
    for (const secret of [orgA, orgB, page!.id, instagram!.id, 'page-1', 'Bottega Rossi', '@rossi', 'Ciao', 'Grazie', 'hooks.example.com', 'post-oldest']) {
      expect(text).not.toContain(secret)
    }

    // The clock moves the age: ten minutes later the same job has waited 100 minutes.
    now = new Date(now.getTime() + 10 * minute)
    expect(valueOf(await metricsText(), 'openagency_social_jobs_oldest_due_seconds')).toBe(100 * 60)
  })

  async function metricsText() {
    return (await metrics()).text
  }
})
