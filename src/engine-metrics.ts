import { and, count, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { clock, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import {
  channelKinds, channels, channelStatuses, jobs, jobStates, outgoingMessages, outgoingMessageStates, platforms, replies, replyStates,
  webhookDeliveries, webhookDeliveryStates,
} from './db/schema.js'
import { oldestDueJob, waitingSecondsSince } from './jobs/health.js'

/** Access that runs out within this long counts as expiring in the engine's metrics (a week, unlike the API's two weeks). */
export const engineAccessExpiringMs = 7 * 24 * 60 * 60_000

/** One sample of a gauge: its labels are enumerated values only (no names, IDs or content). */
export interface MetricSample {
  labels: Record<string, string>
  value: number
}

export interface MetricFamily {
  name: string
  help: string
  samples: MetricSample[]
}

/**
 * The queue, channels, replies, messages and webhook deliveries, as gauges
 * read in one read-only transaction. Every combination of the label values
 * is present, at 0 when nothing has it, so a series never disappears.
 */
export async function readEngineMetrics(context: EngineContext): Promise<MetricFamily[]> {
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const counts = await countsByState(transaction, now)
    return families(counts)
  }, { accessMode: 'read only', isolationLevel: 'repeatable read' })
}

/** Keys of the two-label counts; the NUL separator cannot occur in the enumerated values. */
const pairKey = (first: string, second: string) => `${first}\u0000${second}`

interface Counts {
  jobs: Map<string, number>
  oldestDueJobSeconds: number
  uncertainJobs: number
  replies: Map<string, number>
  messages: Map<string, number>
  channels: Map<string, number>
  accessExpired: Map<string, number>
  accessExpiring: Map<string, number>
  webhookDeliveries: Map<string, number>
}

async function countsByState(executor: Executor, now: Date): Promise<Counts> {
  const jobRows = await executor.select({ kind: channels.kind, state: jobs.state, value: count() }).from(jobs)
    .innerJoin(channels, eq(channels.id, jobs.channelId)).groupBy(channels.kind, jobs.state)
  const oldest = await oldestDueJob(executor, now)
  const [uncertain] = await executor.select({ value: count() }).from(jobs).where(eq(jobs.state, 'uncertain'))
  const replyRows = await executor.select({ state: replies.state, value: count() }).from(replies).groupBy(replies.state)
  const messageRows = await executor.select({ state: outgoingMessages.state, value: count() }).from(outgoingMessages).groupBy(outgoingMessages.state)
  const channelRows = await executor.select({ platform: channels.platform, status: channels.status, value: count() }).from(channels)
    .groupBy(channels.platform, channels.status)
  // The earliest of the two ends (`least` ignores a null one); a disabled channel cannot publish, so its access is not counted.
  const ends = sql`least(${channels.accessExpiresAt}, ${channels.dataAccessExpiresAt})`
  const nowText = sql`${now.toISOString()}::timestamptz`
  const soonText = sql`${new Date(now.getTime() + engineAccessExpiringMs).toISOString()}::timestamptz`
  const accessRows = await executor.select({
    platform: channels.platform,
    expired: sql<number>`count(*) filter (where ${ends} <= ${nowText})`.mapWith(Number),
    expiring: sql<number>`count(*) filter (where ${ends} > ${nowText} and ${ends} <= ${soonText})`.mapWith(Number),
  }).from(channels).where(and(ne(channels.status, 'disabled'), isNotNull(ends))).groupBy(channels.platform)
  const deliveryRows = await executor.select({ state: webhookDeliveries.state, value: count() }).from(webhookDeliveries)
    .groupBy(webhookDeliveries.state)

  return {
    jobs: new Map(jobRows.map(row => [pairKey(row.kind, row.state), row.value])),
    oldestDueJobSeconds: oldest ? waitingSecondsSince(oldest, now) : 0,
    uncertainJobs: uncertain?.value ?? 0,
    replies: new Map(replyRows.map(row => [row.state, row.value])),
    messages: new Map(messageRows.map(row => [row.state, row.value])),
    channels: new Map(channelRows.map(row => [pairKey(row.platform, row.status), row.value])),
    accessExpired: new Map(accessRows.map(row => [row.platform, row.expired])),
    accessExpiring: new Map(accessRows.map(row => [row.platform, row.expiring])),
    webhookDeliveries: new Map(deliveryRows.map(row => [row.state, row.value])),
  }
}

function families(counts: Counts): MetricFamily[] {
  return [
    { name: 'openagency_social_jobs', help: 'Publishing jobs by channel kind and state. Settled jobs count until retention removes them.',
      samples: channelKinds.flatMap(kind => jobStates.map(state => ({ labels: { kind, state }, value: counts.jobs.get(pairKey(kind, state)) ?? 0 }))) },
    { name: 'openagency_social_jobs_oldest_due_seconds', help: 'Seconds the oldest queued job that is due has waited to start; 0 when none waits.',
      samples: [{ labels: {}, value: counts.oldestDueJobSeconds }] },
    { name: 'openagency_social_jobs_uncertain', help: 'Publishing jobs whose result is not confirmed (state uncertain), also in openagency_social_jobs.',
      samples: [{ labels: {}, value: counts.uncertainJobs }] },
    { name: 'openagency_social_replies', help: 'Comment replies by state.',
      samples: replyStates.map(state => ({ labels: { state }, value: counts.replies.get(state) ?? 0 })) },
    { name: 'openagency_social_messages', help: 'Direct messages sent from the dashboard by state.',
      samples: outgoingMessageStates.map(state => ({ labels: { state }, value: counts.messages.get(state) ?? 0 })) },
    { name: 'openagency_social_channels', help: 'Channels by platform and status.',
      samples: platforms.flatMap(platform => channelStatuses.map(status => ({ labels: { platform, status }, value: counts.channels.get(pairKey(platform, status)) ?? 0 }))) },
    { name: 'openagency_social_channel_access_expired', help: 'Enabled channels whose platform access has run out.',
      samples: platforms.map(platform => ({ labels: { platform }, value: counts.accessExpired.get(platform) ?? 0 })) },
    { name: 'openagency_social_channel_access_expiring', help: 'Enabled channels whose platform access runs out within seven days and has not yet.',
      samples: platforms.map(platform => ({ labels: { platform }, value: counts.accessExpiring.get(platform) ?? 0 })) },
    { name: 'openagency_social_webhook_deliveries', help: 'Webhook deliveries kept by state (pending, delivered, failed).',
      samples: webhookDeliveryStates.map(state => ({ labels: { state }, value: counts.webhookDeliveries.get(state) ?? 0 })) },
  ]
}
