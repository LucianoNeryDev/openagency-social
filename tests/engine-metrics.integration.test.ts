import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq, sql } from 'drizzle-orm'
import { toNodeHandler } from 'h3/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { AiCallOutcome } from '../src/answering/ai-calls.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import {
  browserPlatforms, channelKinds, channels, channelStatuses, conversations, events, inboundDrafts, jobStates, jobs, outgoingMessages, outgoingMessageStates, platforms,
  providerApps, replies, replyStates, webhookDeliveries, webhookDeliveryStates, youtubeAppQuotaDays,
} from '../src/db/schema.js'
import { eraseTenant } from '../src/erasure.js'
import { createEngineApp } from '../src/http/app.js'
import { createWebhook } from '../src/webhooks.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const second = 1_000
const minute = 60 * second
const hour = 60 * minute
const day = 24 * hour
const token = 'e'.repeat(48)
const hex = (value: string) => createHash('sha256').update(value).digest('hex')

// Every sample line: the metric name, labels with enumerated values only, and a number that is not negative.
const sampleLine = /^openagency_social_[a-z0-9_]+(\{[a-z_]+="[a-z_]+"(,[a-z_]+="[a-z_]+")*\})? \d+(\.\d+)?$/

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
    server = createServer(toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }, 180_000)
  afterAll(async () => {
    await new Promise<void>(resolve => server?.close(() => resolve()) ?? resolve())
    await fixture?.cleanup()
  }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate webhook_deliveries, webhooks, jobs, channels, events cascade')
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
    // But the YouTube units left, which are the whole share while nothing was read.
    const unitsLeft = 'openagency_social_youtube_units_left_least 2500'
    expect(samples).toContain(unitsLeft)
    expect(samples.filter(line => line !== unitsLeft).every(line => line.endsWith(' 0'))).toBe(true)
    expect(response.text).toContain('# HELP openagency_social_jobs_oldest_due_seconds ')
    expect(response.text).toContain('# TYPE openagency_social_jobs_oldest_due_seconds gauge')

    const expected = channelKinds.length * jobStates.length + 1 + 1 + replyStates.length + outgoingMessageStates.length
      + platforms.length * channelStatuses.length + platforms.length * 2 + webhookDeliveryStates.length
      // Browser accounts left alone, and channels whose comments or messages are not read.
      + browserPlatforms.length * 3
      // Model calls by kind and outcome (no revision failed series), input and output tokens of the drafting and revision calls, and the decisions' cost.
      + 3 * 2 - 1 + 2 + 2 + 1
      // The YouTube units left and the apps with none.
      + 2
    expect(samples).toHaveLength(expected)
    expect(response.text).not.toContain('openagency_social_ai_calls{kind="revision",outcome="failed"}')
    expect(valueOf(response.text, 'openagency_social_ai_input_tokens{kind="draft"}')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_ai_cost_usd')).toBe(0)
    // No call, no duration: the families are described and have no series, not one at 0.
    expect(response.text).toContain('# TYPE openagency_social_ai_call_duration_median_seconds gauge')
    expect(response.text).toContain('# TYPE openagency_social_ai_call_duration_p95_seconds gauge')
    expect(samples.filter(line => line.startsWith('openagency_social_ai_call_duration'))).toEqual([])
    expect(valueOf(response.text, 'openagency_social_jobs{kind="facebook_page",state="queued"}')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_jobs_oldest_due_seconds')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_channels{platform="youtube",status="needs_reauth"}')).toBe(0)
    expect(valueOf(response.text, 'openagency_social_webhook_deliveries{state="failed"}')).toBe(0)
  })

  it('says what the YouTube app with the fewest units has left today, and how many have none, naming none', async () => {
    const least = 'openagency_social_youtube_units_left_least'
    const usedUp = 'openagency_social_youtube_apps_used_up'
    await db.insert(providerApps).values({ id: 'google-busy', platform: 'youtube', externalAppId: 'google-busy-client', ownerKind: 'agency', secretRef: 'google-agency' })
    try {
      // 1 January 2030, 02:00 in Los Angeles; the day before is used up and no longer counts.
      await db.insert(youtubeAppQuotaDays).values([{ day: '2029-12-31', providerAppId: 'google-agency', units: 2_500 },
        { day: '2030-01-01', providerAppId: 'google-agency', units: 40 }, { day: '2030-01-01', providerAppId: 'google-busy', units: 2_100 }])
      const { text } = await metrics()
      expect([valueOf(text, least), valueOf(text, usedUp)]).toEqual([400, 0])
      expect(text).not.toContain('google-busy')
      await db.update(youtubeAppQuotaDays).set({ units: 2_500 }).where(eq(youtubeAppQuotaDays.providerAppId, 'google-busy'))
      const spent = (await metrics()).text
      expect([valueOf(spent, least), valueOf(spent, usedUp)]).toEqual([0, 1])
    } finally {
      await fixture.migrator.query("truncate youtube_app_quota_days; delete from provider_apps where id = 'google-busy'")
    }
  })

  it('counts a filled database by kind, state, platform and status, and ages the oldest due job', async () => {
    const orgA = `org-${randomUUID()}`
    const orgB = `org-${randomUUID()}`
    const [page] = await db.insert(channels).values({ organizationId: orgA, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page',
      externalId: 'page-1', name: 'Esempio Rossi' }).returning()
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
    for (const secret of [orgA, orgB, page!.id, instagram!.id, 'page-1', 'Esempio Rossi', '@rossi', 'Ciao', 'Grazie', 'hooks.example.com', 'post-oldest']) {
      expect(text).not.toContain(secret)
    }

    // The clock moves the age: ten minutes later the same job has waited 100 minutes.
    now = new Date(now.getTime() + 10 * minute)
    expect(valueOf(await metricsText(), 'openagency_social_jobs_oldest_due_seconds')).toBe(100 * 60)
  })

  /** A tenant's Page and a conversation on it, for the rows the answers write. */
  async function tenant(organizationId = `org-${randomUUID()}`) {
    const [page] = await db.insert(channels).values({ organizationId, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page',
      externalId: `page-${randomUUID()}`, name: 'Esempio Rossi' }).returning()
    const [chat] = await db.insert(conversations).values({ organizationId, channelId: page!.id, platform: 'messenger', externalId: `t_${randomUUID()}`,
      updatedTime: now, lastMessageAt: now }).returning()
    return { organizationId, channelId: page!.id, conversationId: chat!.id }
  }

  interface Figures {
    decision?: { outcome: AiCallOutcome, ms: number | null, cost?: number | null, errorCode?: string }
    draft?: { outcome: AiCallOutcome, ms: number | null, input?: number | null, output?: number | null, errorCode?: string }
  }

  /** One item's decision-and-draft row, written `ago` before the scrape, with the figures its calls left. */
  async function item(owner: Awaited<ReturnType<typeof tenant>>, ago: number, figures: Figures) {
    const at = new Date(now.getTime() - ago)
    await db.insert(inboundDrafts).values({ organizationId: owner.organizationId, channelId: owner.channelId, kind: 'message',
      conversationId: owner.conversationId, inboundExternalId: `m_${randomUUID()}`, outcome: figures.decision?.outcome === 'failed' ? 'skipped' : 'review',
      reason: figures.decision?.outcome === 'failed' ? 'decision_failed' : 'below_threshold', decisionThreshold: 0.9, noneThreshold: 0.8, settingsVersion: 1,
      cost: figures.decision?.cost ?? null, errorCode: figures.decision?.errorCode ?? null, draftErrorCode: figures.draft?.errorCode ?? null,
      decisionCallOutcome: figures.decision?.outcome ?? null, decisionCallMs: figures.decision?.ms ?? null,
      draftCallOutcome: figures.draft?.outcome ?? null, draftCallMs: figures.draft?.ms ?? null,
      draftInputTokens: figures.draft?.input ?? null, draftOutputTokens: figures.draft?.output ?? null, outboxAt: at, createdAt: at })
  }

  /** One revision's `draft.revised` event, written `ago` before the scrape. */
  async function revision(owner: Awaited<ReturnType<typeof tenant>>, ago: number, call: Record<string, unknown>) {
    await db.insert(events).values({ organizationId: owner.organizationId, channelId: owner.channelId, kind: 'draft.revised',
      detail: { kind: 'message', conversationId: owner.conversationId, fromScratch: false, model: 'claude-haiku-5-5', flags: [], drafted: true,
        errorCode: null, inputTokens: null, outputTokens: null, ...call }, createdAt: new Date(now.getTime() - ago) })
  }

  it('adds up the last 24 hours of model calls from the rows the answers wrote', async () => {
    const owner = await tenant()
    await item(owner, minute, { decision: { outcome: 'ok', ms: 100, cost: 0.0001 }, draft: { outcome: 'ok', ms: 1_000, input: 500, output: 40 } })
    await item(owner, hour, { decision: { outcome: 'ok', ms: 200, cost: 0.0002 },
      draft: { outcome: 'failed', ms: 3_000, input: 600, output: 2, errorCode: 'refused' } })
    // A malformed decision keeps what it was charged; a drafting call that never answered has no tokens.
    await item(owner, 23 * hour, { decision: { outcome: 'failed', ms: 900, cost: 0.0004, errorCode: 'malformed' },
      draft: { outcome: 'failed', ms: 30_000, errorCode: 'unreachable' } })
    // Decided without a model call, or before the figures were kept: a row with a cost and no outcome is not a call.
    await item(owner, minute, {})
    await db.update(inboundDrafts).set({ cost: 9 }).where(sql`decision_call_outcome is null`)
    await revision(owner, minute, { outcome: 'ok', durationMs: 500, inputTokens: 700, outputTokens: 60 })
    await revision(owner, 2 * hour, { outcome: 'ok', durationMs: 1_500 })
    // A revision event from before the figures were kept.
    await db.insert(events).values({ organizationId: owner.organizationId, channelId: owner.channelId, kind: 'draft.revised',
      detail: { kind: 'message', drafted: true }, createdAt: new Date(now.getTime() - minute) })
    // A day old or older is out of the window, whatever it was.
    await item(owner, day, { decision: { outcome: 'ok', ms: 60_000, cost: 5 }, draft: { outcome: 'ok', ms: 60_000, input: 9_999, output: 9_999 } })
    await revision(owner, 2 * day, { outcome: 'ok', durationMs: 60_000, inputTokens: 9_999, outputTokens: 9_999 })

    const text = await metricsText()
    const samples = text.split('\n').filter(line => line && !line.startsWith('#'))
    expect(samples.every(line => sampleLine.test(line))).toBe(true)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="decision",outcome="ok"}')).toBe(2)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="decision",outcome="failed"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="draft",outcome="ok"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="draft",outcome="failed"}')).toBe(2)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="revision",outcome="ok"}')).toBe(2)
    expect(text).not.toContain('openagency_social_ai_calls{kind="revision",outcome="failed"}')
    expect(valueOf(text, 'openagency_social_ai_input_tokens{kind="draft"}')).toBe(1_100)
    expect(valueOf(text, 'openagency_social_ai_output_tokens{kind="draft"}')).toBe(42)
    expect(valueOf(text, 'openagency_social_ai_input_tokens{kind="revision"}')).toBe(700)
    expect(valueOf(text, 'openagency_social_ai_output_tokens{kind="revision"}')).toBe(60)
    expect(valueOf(text, 'openagency_social_ai_cost_usd')).toBe(0.0007)
    // 100, 200, 900 ms: the 95th percentile lies nine tenths of the way from the middle one to the longest.
    expect(valueOf(text, 'openagency_social_ai_call_duration_median_seconds{kind="decision"}')).toBe(0.2)
    expect(valueOf(text, 'openagency_social_ai_call_duration_p95_seconds{kind="decision"}')).toBe(0.83)
    expect(valueOf(text, 'openagency_social_ai_call_duration_median_seconds{kind="draft"}')).toBe(3)
    expect(valueOf(text, 'openagency_social_ai_call_duration_p95_seconds{kind="draft"}')).toBe(27.3)
    expect(valueOf(text, 'openagency_social_ai_call_duration_median_seconds{kind="revision"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_ai_call_duration_p95_seconds{kind="revision"}')).toBe(1.45)
    for (const secret of [owner.organizationId, owner.channelId, owner.conversationId, 'Esempio Rossi', 'refused', 'malformed', 'unreachable']) {
      expect(text).not.toContain(secret)
    }
  })

  it('leaves out rows stamped after the scrape, and gives no percentile without a duration', async () => {
    const owner = await tenant()
    await item(owner, -minute, { decision: { outcome: 'ok', ms: 100, cost: 1 }, draft: { outcome: 'ok', ms: 200, input: 10, output: 1 } })
    await revision(owner, -second, { outcome: 'ok', durationMs: 300, inputTokens: 10, outputTokens: 1 })
    // Calls that kept no duration count, and have no percentile.
    await item(owner, minute, { decision: { outcome: 'ok', ms: null, cost: null } })
    await revision(owner, minute, { outcome: 'ok', durationMs: null })

    const text = await metricsText()
    expect(valueOf(text, 'openagency_social_ai_calls{kind="decision",outcome="ok"}')).toBe(1)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="draft",outcome="ok"}')).toBe(0)
    expect(valueOf(text, 'openagency_social_ai_calls{kind="revision",outcome="ok"}')).toBe(1)
    expect(text).not.toContain('openagency_social_ai_calls{kind="revision",outcome="failed"}')
    expect(valueOf(text, 'openagency_social_ai_input_tokens{kind="draft"}')).toBe(0)
    expect(valueOf(text, 'openagency_social_ai_cost_usd')).toBe(0)
    expect(text.split('\n').filter(line => line.startsWith('openagency_social_ai_call_duration'))).toEqual([])
  })

  it('loses an erased tenant\'s calls with its rows', async () => {
    const erased = await tenant()
    const kept = await tenant()
    await item(erased, minute, { decision: { outcome: 'ok', ms: 100, cost: 0.5 }, draft: { outcome: 'ok', ms: 1_000, input: 500, output: 40 } })
    await revision(erased, minute, { outcome: 'ok', durationMs: 700, inputTokens: 300, outputTokens: 30 })
    await item(kept, minute, { decision: { outcome: 'failed', ms: 400, cost: 0.25, errorCode: 'malformed' } })

    const before = await metricsText()
    expect(valueOf(before, 'openagency_social_ai_calls{kind="decision",outcome="ok"}')).toBe(1)
    expect(valueOf(before, 'openagency_social_ai_calls{kind="revision",outcome="ok"}')).toBe(1)
    expect(valueOf(before, 'openagency_social_ai_cost_usd')).toBe(0.75)

    expect((await eraseTenant(context, erased.organizationId)).deleted).toMatchObject({ inbound_drafts: 1, events: 1 })
    const after = await metricsText()
    expect(valueOf(after, 'openagency_social_ai_calls{kind="decision",outcome="ok"}')).toBe(0)
    expect(valueOf(after, 'openagency_social_ai_calls{kind="decision",outcome="failed"}')).toBe(1)
    expect(valueOf(after, 'openagency_social_ai_calls{kind="draft",outcome="ok"}')).toBe(0)
    expect(valueOf(after, 'openagency_social_ai_calls{kind="revision",outcome="ok"}')).toBe(0)
    expect(valueOf(after, 'openagency_social_ai_input_tokens{kind="draft"}')).toBe(0)
    expect(valueOf(after, 'openagency_social_ai_input_tokens{kind="revision"}')).toBe(0)
    expect(valueOf(after, 'openagency_social_ai_cost_usd')).toBe(0.25)
    expect(valueOf(after, 'openagency_social_ai_call_duration_median_seconds{kind="decision"}')).toBe(0.4)
    expect(after.split('\n').filter(line => /^openagency_social_ai_call_duration_[a-z0-9_]+\{kind="(draft|revision)"\}/.test(line))).toEqual([])
  })

  async function metricsText() {
    return (await metrics()).text
  }
})
