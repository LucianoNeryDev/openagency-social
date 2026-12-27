import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { brandDayRollups, channelMetricSamples, channels, jobs, postMetricDays, postMetricSamples, providerApps } from '../src/db/schema.js'
import { rollUpBrandDays } from '../src/rollups.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

describe.skipIf(!required)('brand day rollup reruns across expiry on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 60_000)

  function contextAt(now: { value: Date }): EngineContext {
    return { db, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, providerSecrets: new Map(),
      now: () => now.value }
  }

  async function seedChannel(organizationId: string, platform: 'youtube' | 'x') {
    const [app] = await db.insert(providerApps).values({ id: `app-${randomUUID()}`, platform, externalAppId: `ext-${randomUUID()}`,
      ownerKind: 'tenant', ownerOrganizationId: organizationId, secretRef: 'secret' }).returning()
    const [channel] = await db.insert(channels).values({ organizationId, providerAppId: app!.id, platform,
      kind: platform === 'x' ? 'x_account' : 'youtube_channel', externalId: `ext-${randomUUID()}`, name: platform }).returning()
    return channel!
  }

  async function seedJob(organizationId: string, channelId: string, tag: string) {
    const publishAt = new Date('2026-04-01T10:00:00Z')
    const [job] = await db.insert(jobs).values({ organizationId, postId: tag, revision: 1, channelId,
      payload: { content: 'Ciao', mediaIds: [], settings: {}, approvedByUserId: 'u1', approvedAt: publishAt.toISOString() },
      payloadHash: randomBytes(32).toString('hex'), publishAt, notBefore: publishAt, state: 'published',
      receipt: { externalId: tag, settledBy: 'worker' } }).returning()
    return job!
  }

  it('keeps stored views, engagements and followers when the preceding sample expired before a rerun', async () => {
    const org = `rollup-expiry-${randomUUID()}`
    const channel = await seedChannel(org, 'youtube')
    const job = await seedJob(org, channel.id, `p-${randomUUID()}`)
    const now = { value: new Date('2026-05-03T12:00:00Z') }
    const context = contextAt(now)
    await db.insert(postMetricSamples).values([
      { jobId: job.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-01T10:00:00Z'), values: { views: 100, likes: 0 } },
      { jobId: job.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-02T10:00:00Z'), values: { views: 130, likes: 2 } },
    ])
    await db.insert(channelMetricSamples).values({ organizationId: org, channelId: channel.id,
      collectedAt: new Date('2026-05-02T10:00:00Z'), values: { followers: 50 } })
    expect((await rollUpBrandDays(context)).rows).toBeGreaterThan(0)
    const before = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-02')))
    expect(before[0]).toMatchObject({ views: 30, engagements: 2, followers: 50 })

    // Only the preceding baseline sample expires: the stored totals stay finalized history.
    await db.delete(postMetricSamples).where(and(eq(postMetricSamples.jobId, job.id), eq(postMetricSamples.collectedAt, new Date('2026-05-01T10:00:00Z'))))
    await rollUpBrandDays(context)
    const after = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-02')))
    expect(after[0]).toMatchObject({ views: 30, engagements: 2, followers: 50 })
  })

  it('keeps a mixed-source total when one source\'s samples expire and the remaining day row is only partial', async () => {
    const org = `rollup-mixed-${randomUUID()}`
    const channel = await seedChannel(org, 'youtube')
    const dayJob = await seedJob(org, channel.id, `day-${randomUUID()}`)
    const sampleJob = await seedJob(org, channel.id, `sample-${randomUUID()}`)
    const now = { value: new Date('2026-05-04T12:00:00Z') }
    const context = contextAt(now)
    await db.insert(postMetricDays).values({ jobId: dayJob.id, organizationId: org, channelId: channel.id, day: '2026-05-03',
      values: { views: 50 }, collectedAt: new Date('2026-05-04T02:00:00Z') })
    await db.insert(postMetricSamples).values([
      { jobId: sampleJob.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-02T10:00:00Z'), values: { views: 40 } },
      { jobId: sampleJob.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-03T10:00:00Z'), values: { views: 90 } },
    ])
    await rollUpBrandDays(context)
    const before = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(before[0]).toMatchObject({ views: 100 })

    // The sample job's baseline expires: the recomputed day row alone (50) must not overwrite 100.
    await db.delete(postMetricSamples).where(and(eq(postMetricSamples.jobId, sampleJob.id), eq(postMetricSamples.collectedAt, new Date('2026-05-02T10:00:00Z'))))
    await rollUpBrandDays(context)
    const afterBaselineGone = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(afterBaselineGone[0]).toMatchObject({ views: 100 })

    // And once the whole day is past the sample retention window, the finalized total stays even with no sample left.
    await db.delete(postMetricSamples).where(eq(postMetricSamples.jobId, sampleJob.id))
    now.value = new Date('2026-09-15T12:00:00Z')
    await rollUpBrandDays(context)
    const afterAllGone = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(afterAllGone[0]).toMatchObject({ views: 100 })
  })
})
