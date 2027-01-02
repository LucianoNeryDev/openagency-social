import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { brandDayRollups, channelMetricSamples, channels, jobs, postMetricDays, postMetricSamples, providerApps } from '../src/db/schema.js'
import { rollUpBrandDays } from '../src/rollups.js'
import { applyRetention } from '../src/retention.js'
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

  it('keeps stored views and followers when the preceding sample expired before a rerun, with YouTube engagements null', async () => {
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
    expect(before[0]).toMatchObject({ views: 30, engagements: null, followers: 50 })

    // Only the preceding baseline sample expires: the stored totals stay finalized history.
    await db.delete(postMetricSamples).where(and(eq(postMetricSamples.jobId, job.id), eq(postMetricSamples.collectedAt, new Date('2026-05-01T10:00:00Z'))))
    await rollUpBrandDays(context)
    const after = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-02')))
    expect(after[0]).toMatchObject({ views: 30, engagements: null, followers: 50 })
  })

  it('keeps a mixed-source total when retention expires the sample source on the cutoff day itself', async () => {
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

    // now - 120 days is 2026-05-04T02:00Z, which is still 3 May in the Pacific: retention expires
    // both samples while the cutoff enters 3 May itself. The day row alone (50) must not overwrite 100.
    now.value = new Date('2026-09-01T02:00:00Z')
    expect((await applyRetention(context)).postMetricSamples).toBeGreaterThanOrEqual(2)
    expect(await db.select().from(postMetricSamples).where(eq(postMetricSamples.jobId, sampleJob.id))).toHaveLength(0)
    expect(await db.select().from(brandDayRollups).where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03'))))
      .toHaveLength(1)
    await rollUpBrandDays(context)
    const afterCutoff = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(afterCutoff[0]).toMatchObject({ views: 100 })

    // Later still, the finalized total stays even with no sample left.
    now.value = new Date('2026-09-15T12:00:00Z')
    await rollUpBrandDays(context)
    const afterAllGone = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(afterAllGone[0]).toMatchObject({ views: 100 })
  })

  it('keeps a known post\'s growth updating when a new post has only its first observation', async () => {
    const org = `rollup-first-${randomUUID()}`
    const channel = await seedChannel(org, 'youtube')
    const jobA = await seedJob(org, channel.id, `a-${randomUUID()}`)
    const jobB = await seedJob(org, channel.id, `b-${randomUUID()}`)
    const now = { value: new Date('2026-05-04T12:00:00Z') }
    const context = contextAt(now)
    const aMay2 = { jobId: jobA.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-02T10:00:00Z'), values: { views: 100 } }
    const aMay3 = { jobId: jobA.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-03T10:00:00Z'), values: { views: 110 } }
    await db.insert(postMetricSamples).values([aMay2, aMay3])
    await rollUpBrandDays(context)
    const first = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(first[0]).toMatchObject({ views: 10 })

    // Post B is seen for the first time on 3 May (a first observation adds nothing), while A reaches 130.
    await db.insert(postMetricSamples).values({ jobId: jobB.id, organizationId: org, channelId: channel.id,
      collectedAt: new Date('2026-05-03T18:00:00Z'), values: { views: 40 } })
    await db.update(postMetricSamples).set({ values: { views: 130 } })
      .where(and(eq(postMetricSamples.jobId, jobA.id), eq(postMetricSamples.collectedAt, new Date('2026-05-03T10:00:00Z'))))
    await rollUpBrandDays(context)
    const second = await db.select().from(brandDayRollups)
      .where(and(eq(brandDayRollups.channelId, channel.id), eq(brandDayRollups.day, '2026-05-03')))
    expect(second[0]).toMatchObject({ views: 30 })
  })

  it('reads legacy UTC-keyed X snapshot pairs on the Pacific day they were read and follows the new writer', async () => {
    const org = `rollup-x-legacy-${randomUUID()}`
    const channel = await seedChannel(org, 'x')
    const job = await seedJob(org, channel.id, `x-${randomUUID()}`)
    // Legacy writer pairs: day row keyed by the UTC date (2 and 3 May) read at 02:00 UTC, which is
    // 19:00 the Pacific day before (1 and 2 May), with its matching sample at the same instant.
    await db.insert(postMetricDays).values([
      { jobId: job.id, organizationId: org, channelId: channel.id, day: '2026-05-02', values: { impressions: 100 }, collectedAt: new Date('2026-05-02T02:00:00Z') },
      { jobId: job.id, organizationId: org, channelId: channel.id, day: '2026-05-03', values: { impressions: 110 }, collectedAt: new Date('2026-05-03T02:00:00Z') },
    ])
    await db.insert(postMetricSamples).values([
      { jobId: job.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-02T02:00:00Z'), values: { views: 100 } },
      { jobId: job.id, organizationId: org, channelId: channel.id, collectedAt: new Date('2026-05-03T02:00:00Z'), values: { views: 110 } },
    ])
    const now = { value: new Date('2026-05-04T12:00:00Z') }
    const context = contextAt(now)
    await rollUpBrandDays(context)
    const rows = async () => (await db.select().from(brandDayRollups).where(eq(brandDayRollups.channelId, channel.id)))
      .sort((left, right) => left.day.localeCompare(right.day))
    const legacy = await rows()
    expect(legacy.filter(row => row.day >= '2026-05-01')).toEqual([
      expect.objectContaining({ day: '2026-05-01', views: null }),
      expect.objectContaining({ day: '2026-05-02', views: 10 }),
    ])

    // The new writer reads on the same Pacific day (3 May 19:00 Pacific is 4 May 02:00 UTC) and
    // upserts its day row keyed by that Pacific date (replacing the legacy row stored under the
    // same key from the UTC reading): growth lands on 3 May from the 110 sample of 2 May to 130.
    await db.update(postMetricDays).set({ values: { impressions: 130 }, collectedAt: new Date('2026-05-04T02:00:00Z') })
      .where(and(eq(postMetricDays.jobId, job.id), eq(postMetricDays.day, '2026-05-03')))
    await db.insert(postMetricSamples).values({ jobId: job.id, organizationId: org, channelId: channel.id,
      collectedAt: new Date('2026-05-04T02:00:00Z'), values: { views: 130 } })
    await rollUpBrandDays(context)
    const transitioned = await rows()
    expect(transitioned.find(row => row.day === '2026-05-02')).toMatchObject({ views: 10 })
    expect(transitioned.find(row => row.day === '2026-05-03')).toMatchObject({ views: 20 })
  })
})
