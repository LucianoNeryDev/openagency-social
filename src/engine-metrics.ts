import { and, count, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { aiCallKinds, aiCallOutcomes } from './answering/ai-calls.js'
import { browserReadingCounts } from './browser-reading.js'
import { pacificDay, youtubeDailyReadUnits } from './budget.js'
import { clock, type EngineContext } from './context.js'
import type { Executor } from './db/client.js'
import {
  browserPlatforms, channelKinds, channels, channelStatuses, events, inboundDrafts, jobs, jobStates, outgoingMessages, outgoingMessageStates, platforms, providerApps,
  replies, replyStates, webhookDeliveries, webhookDeliveryStates, youtubeAppQuotaDays,
} from './db/schema.js'
import { oldestDueJob, waitingSecondsSince } from './jobs/health.js'

/** Access that runs out within this long counts as expiring in the engine's metrics (a week, unlike the API's two weeks). */
export const engineAccessExpiringMs = 7 * 24 * 60 * 60_000

/** The model-call figures cover this long, back from the scrape. */
export const engineAiCallWindowMs = 24 * 60 * 60_000

/** The calls whose API reports tokens: the drafting model's. */
const tokenKinds = ['draft', 'revision'] as const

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
 * The queue, channels, replies, messages, webhook deliveries, YouTube's daily
 * read share and the last 24 hours' model calls, as gauges read in one
 * read-only transaction. Every combination of the label values is present, at
 * 0 when nothing has it, so a series never disappears; the exceptions are the
 * call durations, absent without a call to measure, and the YouTube units
 * left, absent without a YouTube app.
 */
export async function readEngineMetrics(context: EngineContext): Promise<MetricFamily[]> {
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const counts = await countsByState(transaction, now)
    return [...families(counts), ...youtubeShareFamilies(await youtubeShareFigures(transaction, now)), ...aiCallFamilies(await aiCallFigures(transaction, now))]
  }, { accessMode: 'read only', isolationLevel: 'repeatable read' })
}

/**
 * How much of its daily read share (src/budget.ts) each YouTube app has left
 * on this Pacific day, as two figures that name no app: the least any has
 * left (null without an app), and how many have none.
 */
async function youtubeShareFigures(executor: Executor, now: Date) {
  const rows = await executor.select({ units: youtubeAppQuotaDays.units }).from(providerApps)
    .leftJoin(youtubeAppQuotaDays, and(eq(youtubeAppQuotaDays.providerAppId, providerApps.id), eq(youtubeAppQuotaDays.day, pacificDay(now))))
    .where(eq(providerApps.platform, 'youtube'))
  const left = rows.map(row => Math.max(0, youtubeDailyReadUnits - (row.units ?? 0)))
  return { least: left.length ? Math.min(...left) : null, usedUp: left.filter(units => units === 0).length }
}

function youtubeShareFamilies(figures: { least: number | null, usedUp: number }): MetricFamily[] {
  return [
    { name: 'openagency_social_youtube_units_left_least', help: 'Units of the daily YouTube read share left today (Pacific time) to the provider app that has the fewest.',
      samples: figures.least === null ? [] : [{ labels: {}, value: figures.least }] },
    { name: 'openagency_social_youtube_apps_used_up', help: 'YouTube provider apps with no unit of their daily read share left today (Pacific time).',
      samples: [{ labels: {}, value: figures.usedUp }] },
  ]
}

interface AiCallFigures {
  calls: Map<string, number>
  cost: number
  inputTokens: Map<string, number>
  outputTokens: Map<string, number>
  durations: Array<{ kind: string, median: number | null, p95: number | null }>
}

/**
 * The model calls kept on the rows the answers wrote (src/answering/ai-calls.ts),
 * stamped in the 24 hours up to the scrape and not after it: the decision and
 * drafting calls on each item's row, the revisions on their `draft.revised`
 * events. A failed revision writes no event, so it is not in the figures.
 * Rows from before the figures were kept have no outcome and are left out.
 * Erasing a tenant deletes those rows, so its calls leave the figures.
 */
async function aiCallFigures(executor: Executor, now: Date): Promise<AiCallFigures> {
  const from = sql`${new Date(now.getTime() - engineAiCallWindowMs).toISOString()}::timestamptz`
  const to = sql`${now.toISOString()}::timestamptz`
  const drafts = sql`${inboundDrafts} where ${inboundDrafts.createdAt} > ${from} and ${inboundDrafts.createdAt} <= ${to}`
  // An event's figure that is not a JSON number counts as none, rather than failing the scrape.
  const detail = (key: string) => sql`case when jsonb_typeof(${events.detail} -> ${key}::text) = 'number' then (${events.detail} ->> ${key}::text)::numeric end`
  const calls = sql`with calls as (
    select 'decision' as kind, ${inboundDrafts.decisionCallOutcome} as outcome, ${inboundDrafts.decisionCallMs}::numeric as ms,
      nullif(${inboundDrafts.cost}::numeric, 'NaN'::numeric) as cost, null::numeric as input_tokens, null::numeric as output_tokens
      from ${drafts} and ${inboundDrafts.decisionCallOutcome} is not null
    union all
    select 'draft', ${inboundDrafts.draftCallOutcome}, ${inboundDrafts.draftCallMs}::numeric, null, ${inboundDrafts.draftInputTokens}::numeric,
      ${inboundDrafts.draftOutputTokens}::numeric
      from ${drafts} and ${inboundDrafts.draftCallOutcome} is not null
    union all
    select 'revision', ${events.detail} ->> 'outcome', ${detail('durationMs')}, null, ${detail('inputTokens')}, ${detail('outputTokens')}
      from ${events} where ${events.kind} = 'draft.revised' and ${events.detail} ->> 'outcome' is not null
        and ${events.createdAt} > ${from} and ${events.createdAt} <= ${to}
  )`
  const byOutcome = await executor.execute<{ kind: string, outcome: string, calls: number, cost: string, input_tokens: string, output_tokens: string }>(sql`${calls}
    select kind, outcome, count(*)::int as calls, coalesce(sum(cost), 0)::text as cost, coalesce(sum(input_tokens), 0)::text as input_tokens,
      coalesce(sum(output_tokens), 0)::text as output_tokens
    from calls group by kind, outcome`)
  // Null when no call of the kind kept a duration.
  const durations = await executor.execute<{ kind: string, median: number | null, p95: number | null }>(sql`${calls}
    select kind, percentile_cont(0.5) within group (order by ms) as median, percentile_cont(0.95) within group (order by ms) as p95
    from calls group by kind`)
  const sumBy = (field: 'input_tokens' | 'output_tokens') => byOutcome.rows.reduce((all, row) =>
    all.set(row.kind, (all.get(row.kind) ?? 0) + Number(row[field])), new Map<string, number>())
  return {
    calls: new Map(byOutcome.rows.map(row => [pairKey(row.kind, row.outcome), Number(row.calls)])),
    cost: byOutcome.rows.filter(row => row.kind === 'decision').reduce((all, row) => all + Number(row.cost), 0),
    inputTokens: sumBy('input_tokens'),
    outputTokens: sumBy('output_tokens'),
    durations: durations.rows.map(row => ({ kind: row.kind, median: row.median === null ? null : Number(row.median), p95: row.p95 === null ? null : Number(row.p95) })),
  }
}

function aiCallFamilies(figures: AiCallFigures): MetricFamily[] {
  // A kind of call without a measured one has no series: a duration of 0 would read as a fast call.
  const seconds = (field: 'median' | 'p95') => aiCallKinds.flatMap(kind => figures.durations.filter(row => row.kind === kind)
    .flatMap(row => row[field] === null ? [] : [{ labels: { kind }, value: Math.round(row[field]) / 1000 }]))
  return [
    // A failed revision writes no event, so no series says it failed: a 0 there would be a measured zero that is not one.
    { name: 'openagency_social_ai_calls', help: 'Decision, drafting and revision model calls in the last 24 hours, by outcome. Revisions count only when answered; a failed revision is not counted.',
      samples: aiCallKinds.flatMap(kind => aiCallOutcomes.filter(outcome => kind !== 'revision' || outcome === 'ok')
        .map(outcome => ({ labels: { kind, outcome }, value: figures.calls.get(pairKey(kind, outcome)) ?? 0 }))) },
    { name: 'openagency_social_ai_input_tokens', help: 'Input tokens, cached input included, of the drafting and revision calls in the last 24 hours, as the API reported them.',
      samples: tokenKinds.map(kind => ({ labels: { kind }, value: figures.inputTokens.get(kind) ?? 0 })) },
    { name: 'openagency_social_ai_output_tokens', help: 'Output tokens of the drafting and revision calls in the last 24 hours, as the API reported them.',
      samples: tokenKinds.map(kind => ({ labels: { kind }, value: figures.outputTokens.get(kind) ?? 0 })) },
    { name: 'openagency_social_ai_cost_usd', help: 'USD the decision model reported for its calls in the last 24 hours, failed ones included. The drafting API reports none.',
      samples: [{ labels: {}, value: figures.cost }] },
    { name: 'openagency_social_ai_call_duration_median_seconds', help: 'Median duration of the model calls in the last 24 hours, failed ones included.',
      samples: seconds('median') },
    { name: 'openagency_social_ai_call_duration_p95_seconds', help: '95th percentile duration of the model calls in the last 24 hours, failed ones included.',
      samples: seconds('p95') },
  ]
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
  browser: Awaited<ReturnType<typeof browserReadingCounts>>
}

async function countsByState(executor: Executor, now: Date): Promise<Counts> {
  const jobRows = await executor.select({ kind: channels.kind, state: jobs.state, value: count() }).from(jobs)
    .innerJoin(channels, eq(channels.id, jobs.channelId)).where(eq(jobs.origin, 'engine')).groupBy(channels.kind, jobs.state)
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
    browser: await browserReadingCounts(executor, now),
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
    { name: 'openagency_social_browser_accounts_blocked', help: 'Browser accounts neither read nor sent from for now: the site pushed back or signed them out, or the runner is too old.',
      samples: browserPlatforms.map(platform => ({ labels: { platform }, value: counts.browser.blocked.get(platform) ?? 0 })) },
    { name: 'openagency_social_browser_channels_unread', help: 'Active browser channels whose last read of comments (on any post of the last 30 days) or of messages failed.',
      samples: browserPlatforms.flatMap(platform => (['comments', 'messages'] as const).map(content => ({ labels: { platform, content }, value: counts.browser[content].get(platform) ?? 0 }))) },
  ]
}
