import { randomBytes, randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import * as schema from '../src/db/schema.js'
import type { Platform } from '../src/db/schema.js'
import { attempts, channels, jobs, providerApps, webhookDeliveries } from '../src/db/schema.js'
import { submitJobs, type SubmitInput } from '../src/jobs/service.js'
import { claimNext } from '../src/jobs/worker.js'
import type { PlatformAdapter } from '../src/platforms/types.js'
import { createWebhook, deliverDueWebhooks, testWebhook } from '../src/webhooks.js'
import type { WebhookRequest } from '../src/webhook-sender.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

/** Only what submit asks of an adapter: its limits and a settings check. */
const submitOnly = { platform: 'meta', validateSettings() {}, limits: () => ({ maxLength: 1_000, maxMedia: 4 }) } as unknown as PlatformAdapter

/**
 * Two workers on separate connection pools, as two engine processes would
 * be (the engine lock normally keeps a second one out; these tests show the
 * queue does not rely on it): they race to claim the same jobs, submit the
 * same revision and deliver the same webhooks.
 */
describe.skipIf(!required)('concurrent workers on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let second: pg.Pool
  let engines: [EngineContext, EngineContext]
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    second = new pg.Pool({ connectionString: fixture.runtimeUrl, max: 10 })
    second.on('error', () => undefined)
    await fixture.db.insert(providerApps).values({ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' })
  }, 120_000)
  afterAll(async () => {
    await second?.end()
    await fixture?.cleanup()
  }, 30_000)
  beforeEach(async () => {
    await fixture.migrator.query('truncate webhook_deliveries, webhooks, attempts, jobs, events, channels, publishing_controls cascade')
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    const keyring = { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }
    const base = { keyring, providerSecrets: new Map<string, string>(), adapters: new Map<Platform, PlatformAdapter>([['meta', submitOnly]]), now: () => now }
    engines = [{ ...base, db: fixture.db }, { ...base, db: drizzle(second, { schema }) as unknown as Database }]
  })

  async function channel() {
    const [row] = await fixture.db.insert(channels).values({ organizationId: org, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page',
      externalId: String(randomBytes(6).readUIntBE(0, 6)), name: 'Fictional Bakery' }).returning()
    return row!
  }

  it('claims each due job exactly once when two engines poll at the same moment', async () => {
    const page = await channel()
    const payload = { content: 'Fresh bread', mediaIds: [], settings: {}, approvedByUserId: 'user-1', approvedAt: now.toISOString() }
    const created = await fixture.db.insert(jobs).values(Array.from({ length: 30 }, (_, index) => ({ organizationId: org, postId: `post-${index}`, revision: 1,
      channelId: page.id, payload, payloadHash: randomBytes(32).toString('hex'), publishAt: now, notBefore: now }))).returning({ id: jobs.id })
    // Each engine keeps claiming, four at a time, until the queue is empty.
    const drain = async (engine: EngineContext) => {
      const claimed: string[] = []
      for (;;) {
        const batch = (await Promise.all(Array.from({ length: 4 }, () => claimNext(engine)))).filter(value => value !== null)
        if (!batch.length) return claimed
        claimed.push(...batch.map(value => value.jobId))
      }
    }
    const [first, other] = await Promise.all(engines.map(drain))
    const all = [...first!, ...other!]
    expect(all).toHaveLength(created.length)
    expect(new Set(all).size).toBe(created.length)
    const rows = await fixture.db.select().from(attempts).where(inArray(attempts.jobId, created.map(row => row.id)))
    expect(rows).toHaveLength(created.length)
    expect((await fixture.db.select().from(jobs)).every(job => job.state === 'running' && job.attemptCount === 1)).toBe(true)
  })

  it('creates the jobs of a revision once when it is submitted twice at the same moment', async () => {
    const pages = [await channel(), await channel()]
    const input: SubmitInput = { organizationId: org, postId: 'post-race', revision: 1, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + 60 * 60_000).toISOString(), content: 'Fresh bread', mediaIds: [],
      channels: pages.map(page => ({ channelId: page.id, settings: {} })) }
    const results = await Promise.all([...engines, ...engines].map(engine => submitJobs(engine, input)))
    expect(results.filter(result => result.created)).toHaveLength(1)
    const ids = results.map(result => result.jobs.map(job => job.id).sort().join(','))
    expect(new Set(ids).size).toBe(1)
    expect(await fixture.db.select().from(jobs).where(eq(jobs.postId, 'post-race'))).toHaveLength(2)
  })

  it('sends each webhook delivery once when two engines deliver at the same moment', async () => {
    const sent: string[] = []
    const sender = async (request: WebhookRequest) => {
      sent.push(request.headers['webhook-id']!)
      return { kind: 'delivered' as const, status: 204 }
    }
    for (const engine of engines) engine.webhookSender = sender
    const { webhook } = await createWebhook(engines[0], org, { url: 'https://hooks.example.com/a', eventTypes: ['post.published'], channelIds: null, description: null })
    for (let index = 0; index < 12; index++) await testWebhook(engines[0], org, webhook.id)
    await Promise.all(engines.flatMap(engine => [deliverDueWebhooks(engine, 5), deliverDueWebhooks(engine, 5)]))
    const deliveries = await fixture.db.select().from(webhookDeliveries)
    expect(deliveries).toHaveLength(12)
    expect(sent).toHaveLength(new Set(sent).size)
    expect(sent.sort()).toEqual(deliveries.filter(row => row.state === 'delivered').map(row => row.id).sort())
    expect(deliveries.every(row => row.attemptCount <= 1)).toBe(true)
  })
})
