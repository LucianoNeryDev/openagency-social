import { and, asc, count, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { accessUsable } from './access.js'
import { withinBudget, type CallBudget } from './budget.js'
import { clock, recordEvent, type EngineContext } from './context.js'
import { channelMetrics, channels, jobs, postImports, postMetrics, type ChannelKind, type PostImportState } from './db/schema.js'
import { conflict, EngineError, notFound } from './errors.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import { metricsRetryDelayMs, metricsWindowMs } from './metrics.js'
import { takeOutsidePosts } from './outside-posts.js'
import { notPaused, pauseForRateLimit, SlowDown } from './pause.js'
import { HistoryCursorExpired, RateLimited, ReauthRequired, type PostTotals } from './platforms/types.js'
import { recordPostGone } from './post-deletion.js'
import { removePost } from './retention.js'
import { markNeedsReauth } from './token-check.js'

// The older posts of a connected account (docs/api.md, "Older posts"): an
// import lists them once, and a pass reads their totals, then reads them again
// for as long as they are kept. Both only for YouTube channels and Instagram
// accounts, and both behind `OUTSIDE_POSTS`, as the posts they bring are posts
// made elsewhere. The comments of such a post are never read.

const dayMs = 86_400_000
export const historyKinds = ['youtube_channel', 'instagram_account'] as const satisfies readonly ChannelKind[]

/** Posts one import lists at most, the newest first. */
export const maxImportedPosts = 1_000
/** How often the worker goes on with imports and totals. */
export const historyIntervalMs = 60_000
/** Channels one pass goes on with, and the pages it lists of each. */
const importsPerPass = 5
const pagesPerPass = 4
/** Failures in a row after which a run ends; a person may start another. */
export const maxImportFailures = 5
/** The least time between the end of a run and the next one asked for. */
export const importAgainAfterMs = 10 * 60_000
/** YouTube units of the day that imports and totals leave for everything else the engine reads. */
export const spareYoutubeUnits = 500

/**
 * When the totals are read again. YouTube lets statistics be kept past 30 days
 * only while, every 30 days, the channel's authorization and the video are
 * confirmed (docs/api.md, "Older posts"): a week leaves room for failures.
 */
const recheckMs: Record<typeof historyKinds[number], number> = { youtube_channel: 7 * dayMs, instagram_account: 30 * dayMs }
/** Reads one pass makes at most: fifty videos each on YouTube, one post of two requests on Instagram. */
const readsPerPass: Record<typeof historyKinds[number], number> = { youtube_channel: 10, instagram_account: 10 }
/** A post that is missing is looked for once more, a day later, before it is removed. */
const missingAgainMs = dayMs
const missingReads = 2
const missingError = 'Not found on the account'

type Channel = typeof channels.$inferSelect

/** Channels that may be read now, with their adapter's history. Needs `channels` and `channel_metrics` joined. */
async function readable(context: EngineContext, now: Date, budget: CallBudget | undefined) {
  const platforms = [...context.adapters].filter(([, adapter]) => adapter.postHistory && adapter.postTotals).map(([platform]) => platform)
  if (!context.outsidePosts || !platforms.length) return null
  return and(eq(channels.status, 'active'), inArray(channels.platform, platforms), inArray(channels.kind, [...historyKinds]), isNotNull(channels.providerAppId),
    accessUsable(now), notPaused(now), await withinBudget(budget))
}

const mayRead = async (budget: CallBudget | undefined, channel: Channel) => !budget || (await budget.allows(channel, spareYoutubeUnits) && budget.take(channel))

/**
 * Goes on with the imports that are due, a few pages of each. A channel that
 * never had one gets its first here, so one connected before this existed is
 * imported too. Each page commits with the cursor of the next, so a run that
 * stops goes on where it was; a second run lists the same pages and adds only
 * what the engine does not have.
 */
export async function runPostImports(context: EngineContext, budget?: CallBudget) {
  const now = clock(context)
  const where = await readable(context, now, budget)
  if (!where) return { pages: 0, added: 0, failed: 0 }
  const fresh = await context.db.select({ channelId: channels.id, organizationId: channels.organizationId }).from(channels)
    .leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id)).leftJoin(postImports, eq(postImports.channelId, channels.id))
    .where(and(where, isNull(postImports.channelId))).limit(100)
  if (fresh.length) await context.db.insert(postImports).values(fresh.map(row => ({ ...row, requestedAt: now, nextAttemptAt: now, updatedAt: now }))).onConflictDoNothing()
  const due = await context.db.select({ run: postImports, channel: channels }).from(postImports).innerJoin(channels, eq(channels.id, postImports.channelId))
    .leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id))
    .where(and(where, inArray(postImports.state, ['queued', 'running']), lte(postImports.nextAttemptAt, now)))
    .orderBy(asc(postImports.updatedAt)).limit(importsPerPass)
  const total = { pages: 0, added: 0, failed: 0 }
  for (const { run, channel } of due) {
    let current = run
    for (let page = 0; page < pagesPerPass; page++) {
      if (!(await mayRead(budget, channel))) break
      try {
        const { stored, slowed } = await importPage(context, current, channel, budget)
        if (!stored) break
        total.pages++
        total.added += stored.added - current.added
        if (stored.state !== 'running' || slowed) break
        current = stored
      } catch (error) {
        total.failed++
        await importFailed(context, current, channel, error)
        break
      }
    }
  }
  return total
}

/** Lists one page and stores what is new on it. `stored`: the run as it stands, null when the channel was disconnected meanwhile; `slowed`: the platform asked for a pause. */
async function importPage(context: EngineContext, run: typeof postImports.$inferSelect, channel: Channel, budget: CallBudget | undefined) {
  const { app, token } = await channelDriver(context, context.db, channel)
  const slowDown = new SlowDown()
  const page = await context.adapters.get(channel.platform)!.postHistory!(app, { channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token,
    ...(run.cursor ? { cursor: run.cursor } : {}), spendCall: () => budget?.spend(channel), slowDown: slowDown.note })
  const finished = clock(context)
  const posts = page.posts.slice(0, maxImportedPosts - run.listed)
  const listed = run.listed + posts.length
  const full = listed >= maxImportedPosts
  const done = page.next === null || full
  const stored = await context.db.transaction(async transaction => {
    const [still] = await transaction.select({ status: channels.status }).from(channels).where(eq(channels.id, channel.id)).for('share').limit(1)
    if (still?.status !== 'active') return null
    // The newest posts are taken as the hourly read takes them, which sees only the newest few.
    const added = await takeOutsidePosts(transaction, channel, posts, finished) + await takeOutsidePosts(transaction, channel, posts, finished, true)
    const [updated] = await transaction.update(postImports).set({ state: done ? 'done' : 'running', cursor: done ? null : page.next, listed, added: run.added + added,
      capped: full && (page.next !== null || page.posts.length > posts.length), finishedAt: done ? finished : null, nextAttemptAt: finished, failureCount: 0, lastError: null, updatedAt: finished })
      .where(eq(postImports.channelId, channel.id)).returning()
    if (updated && done) {
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'posts.imported', channelId: channel.id,
        detail: { listed: updated.listed, added: updated.added, capped: updated.capped } })
    }
    return updated ?? null
  })
  await slowDown.apply(context.db, channel, finished)
  return { stored, slowed: slowDown.limit !== undefined }
}

async function importFailed(context: EngineContext, run: typeof postImports.$inferSelect, channel: Channel, error: unknown) {
  const now = clock(context)
  const save = (values: Partial<typeof postImports.$inferInsert>) => context.db.update(postImports).set({ ...values, updatedAt: now }).where(eq(postImports.channelId, channel.id))
  if (error instanceof RateLimited) {
    // Not the import's fault: it goes on after the channel's pause.
    await pauseForRateLimit(context.db, channel, error, now)
    return
  }
  if (error instanceof ReauthRequired) {
    // It goes on once the channel is connected again.
    await markNeedsReauth(context, channel, 'read_refused')
    return
  }
  const failures = run.failureCount + 1
  const ended = failures >= maxImportFailures
  await save({ state: ended ? 'failed' : 'running', failureCount: failures, lastError: (error instanceof Error ? error.message : 'Import failed').slice(0, 500),
    // From the newest post again: what is stored already is not added twice.
    ...(error instanceof HistoryCursorExpired ? { cursor: null, listed: 0 } : {}),
    finishedAt: ended ? now : null, nextAttemptAt: error instanceof HistoryCursorExpired ? now : new Date(now.getTime() + metricsRetryDelayMs(failures)) })
  log('warn', 'post import failed', { channelId: channel.id, failures, ...errorFields(error) })
}

/**
 * Reads the totals of older posts that are due: a post just imported at once,
 * then each again after `recheckMs`. On YouTube also the videos the engine
 * published or found itself, once `collectDueMetrics` no longer reads them:
 * their numbers are kept as long, under the same rule.
 */
export async function refreshPostTotals(context: EngineContext, budget?: CallBudget) {
  const result = { read: 0, removed: 0, failed: 0 }
  for (const kind of historyKinds) {
    const now = clock(context)
    const where = await readable(context, now, budget)
    if (!where) break
    const rows = await context.db.select({ job: jobs, channel: channels, failureCount: postMetrics.failureCount, lastError: postMetrics.lastError }).from(jobs)
      .innerJoin(channels, eq(channels.id, jobs.channelId))
      .leftJoin(postMetrics, eq(postMetrics.jobId, jobs.id))
      .leftJoin(channelMetrics, eq(channelMetrics.channelId, channels.id))
      .where(and(where, eq(channels.kind, kind), eq(jobs.state, 'published'), isNull(jobs.deletedAt), isNotNull(jobs.receipt),
        kind === 'youtube_channel' ? or(jobs.totalsOnly, lte(jobs.publishAt, new Date(now.getTime() - metricsWindowMs))) : jobs.totalsOnly,
        // Instagram keeps a story for a day: its last numbers are all there is.
        sql`${jobs.payload}->'settings'->>'format' is distinct from 'story'`,
        or(isNull(postMetrics.jobId), lte(postMetrics.nextCollectAt, now))))
      .orderBy(asc(sql`coalesce(${postMetrics.nextCollectAt}, ${jobs.publishAt})`)).limit(readsPerPass[kind] * (kind === 'youtube_channel' ? 50 : 1))
    for (const { channel, posts } of batches(context, rows)) {
      if (!(await mayRead(budget, channel))) continue
      const read = await readTotals(context, channel, posts, recheckMs[kind], budget)
      result.read += read.read
      result.removed += read.removed
      result.failed += read.failed
    }
  }
  return result
}

interface DuePost { job: typeof jobs.$inferSelect, failureCount: number | null, lastError: string | null }

/** The due posts by channel, in reads of as many as its platform answers at once. */
function batches(context: EngineContext, rows: Array<DuePost & { channel: Channel }>) {
  const byChannel = new Map<string, { channel: Channel, posts: DuePost[] }>()
  for (const { channel, ...post } of rows) {
    const entry = byChannel.get(channel.id) ?? { channel, posts: [] }
    entry.posts.push(post)
    byChannel.set(channel.id, entry)
  }
  return [...byChannel.values()].flatMap(({ channel, posts }) => {
    const size = context.adapters.get(channel.platform)!.totalsPerRead ?? 1
    return Array.from({ length: Math.ceil(posts.length / size) }, (_, index) => ({ channel, posts: posts.slice(index * size, (index + 1) * size) }))
  })
}

async function readTotals(context: EngineContext, channel: Channel, posts: DuePost[], againMs: number, budget: CallBudget | undefined) {
  const result = { read: 0, removed: 0, failed: 0 }
  const later = (post: DuePost, values: { nextCollectAt: Date, failureCount?: number, lastError?: string }) => {
    const set = { ...values, updatedAt: clock(context) }
    return context.db.insert(postMetrics).values({ jobId: post.job.id, organizationId: post.job.organizationId, channelId: channel.id, ...set })
      .onConflictDoUpdate({ target: postMetrics.jobId, set })
  }
  let totals: Map<string, PostTotals>
  const slowDown = new SlowDown()
  try {
    const { app, token } = await channelDriver(context, context.db, channel)
    totals = new Map((await context.adapters.get(channel.platform)!.postTotals!(app, { channel: { id: channel.id, kind: channel.kind, externalId: channel.externalId }, token,
      externalIds: posts.map(post => post.job.receipt!.externalId), spendCall: () => budget?.spend(channel), slowDown: slowDown.note })).map(item => [item.externalId, item]))
  } catch (error) {
    const now = clock(context)
    if (error instanceof RateLimited) {
      await pauseForRateLimit(context.db, channel, error, now)
      return { ...result, failed: posts.length }
    }
    if (error instanceof ReauthRequired) await markNeedsReauth(context, channel, 'read_refused')
    for (const post of posts) {
      const failures = (post.lastError === missingError ? 0 : post.failureCount ?? 0) + 1
      await later(post, { nextCollectAt: new Date(now.getTime() + metricsRetryDelayMs(failures)), failureCount: failures,
        lastError: (error instanceof Error ? error.message : 'Totals read failed').slice(0, 500) })
    }
    log('warn', 'post totals read failed', { channelId: channel.id, posts: posts.length, ...errorFields(error) })
    return { ...result, failed: posts.length }
  }
  const now = clock(context)
  for (const post of posts) {
    const { job } = post
    const found = totals.get(job.receipt!.externalId)
    // A post made elsewhere that is no longer public is not shown either.
    if (!found || (job.origin === 'platform' && found.privacy && found.privacy !== 'public')) {
      const misses = post.lastError === missingError ? (post.failureCount ?? 0) + 1 : 1
      if (misses < missingReads) await later(post, { nextCollectAt: new Date(now.getTime() + missingAgainMs), failureCount: misses, lastError: missingError })
      else if (job.origin === 'engine' && !job.totalsOnly) {
        if (await recordPostGone(context, job.id)) result.removed++
      } else if (await removePost(context, job.id)) result.removed++
      // An answer under it is still going out.
      else await later(post, { nextCollectAt: new Date(now.getTime() + missingAgainMs), failureCount: misses, lastError: missingError })
      continue
    }
    const values = { values: found.values, unavailable: found.unavailable, collectedAt: now, nextCollectAt: new Date(now.getTime() + againMs), failureCount: 0, lastError: null, updatedAt: now }
    await context.db.transaction(async transaction => {
      await transaction.insert(postMetrics).values({ jobId: job.id, organizationId: job.organizationId, channelId: channel.id, ...values })
        .onConflictDoUpdate({ target: postMetrics.jobId, set: values })
      // The title is the platform's too, and kept under the same rule; what the engine published stays as it was approved until it is only a total.
      if (found.text && found.text !== job.payload.content && (job.totalsOnly || job.origin === 'platform')) {
        await transaction.update(jobs).set({ payload: { ...job.payload, content: found.text }, updatedAt: now }).where(eq(jobs.id, job.id))
      }
    })
    result.read++
  }
  await slowDown.apply(context.db, channel, now)
  return result
}

export interface PostImportView {
  channelId: string
  state: PostImportState
  /** Older posts of the account the engine has now. */
  posts: number
  /** Of the current or last run: posts listed, and those it added. */
  listed: number
  added: number
  /** The run stopped at `maxImportedPosts`; the account has older ones. */
  capped: boolean
  requestedAt: string | null
  finishedAt: string | null
  error: string | null
}

/** How the import of each of the tenant's channels goes; a channel that waits for its first is `queued`. Empty while the engine reads no posts made elsewhere. */
export async function listPostImports(context: EngineContext, organizationId: string): Promise<{ imports: PostImportView[] }> {
  if (!context.outsidePosts) return { imports: [] }
  const rows = (await context.db.select({ channel: channels, run: postImports }).from(channels).leftJoin(postImports, eq(postImports.channelId, channels.id))
    .where(and(eq(channels.organizationId, organizationId), inArray(channels.kind, [...historyKinds]), isNotNull(channels.providerAppId), inArray(channels.status, ['active', 'needs_reauth'])))
    .orderBy(asc(channels.createdAt), asc(channels.id))).filter(({ channel }) => context.adapters.get(channel.platform)?.postHistory)
  const counts = new Map((await context.db.select({ channelId: jobs.channelId, posts: count() }).from(jobs)
    .where(and(eq(jobs.organizationId, organizationId), eq(jobs.origin, 'platform'), jobs.totalsOnly)).groupBy(jobs.channelId)).map(row => [row.channelId, row.posts]))
  return { imports: rows.map(({ channel, run }) => importView(channel.id, run, counts.get(channel.id) ?? 0)) }
}

function importView(channelId: string, run: typeof postImports.$inferSelect | null, posts: number): PostImportView {
  return { channelId, state: run?.state ?? 'queued', posts, listed: run?.listed ?? 0, added: run?.added ?? 0, capped: run?.capped ?? false,
    requestedAt: run?.requestedAt.toISOString() ?? null, finishedAt: run?.finishedAt?.toISOString() ?? null, error: run?.lastError ?? null }
}

/** Starts an import again, for the posts that are missing. While one is under way the request changes nothing. */
export async function restartPostImport(context: EngineContext, organizationId: string, channelId: string): Promise<{ import: PostImportView }> {
  const now = clock(context)
  return context.db.transaction(async transaction => {
    const [channel] = await transaction.select().from(channels).where(and(eq(channels.organizationId, organizationId), eq(channels.id, channelId))).for('share').limit(1)
    if (!channel) throw notFound('Channel')
    if (!context.outsidePosts || !channel.providerAppId || !(historyKinds as readonly string[]).includes(channel.kind) || !context.adapters.get(channel.platform)?.postHistory) {
      throw conflict('not_supported', 'Older posts are not imported on this channel')
    }
    if (channel.status !== 'active') throw conflict('channel_inactive', 'The channel needs to be reconnected')
    const fresh = { state: 'queued' as const, cursor: null, listed: 0, added: 0, capped: false, requestedAt: now, finishedAt: null, nextAttemptAt: now, failureCount: 0, lastError: null, updatedAt: now }
    await transaction.insert(postImports).values({ channelId, organizationId, ...fresh }).onConflictDoNothing()
    const [run] = await transaction.select().from(postImports).where(eq(postImports.channelId, channelId)).for('update').limit(1)
    const [stored] = await transaction.select({ posts: count() }).from(jobs).where(and(eq(jobs.channelId, channelId), eq(jobs.origin, 'platform'), jobs.totalsOnly))
    const posts = stored?.posts ?? 0
    if (run!.state === 'queued' || run!.state === 'running') return { import: importView(channelId, run!, posts) }
    const wait = run!.state === 'done' && run!.finishedAt ? run!.finishedAt.getTime() + importAgainAfterMs - now.getTime() : 0
    if (wait > 0) throw new EngineError(429, 'import_too_soon', 'The import of this channel has just finished; try again in a few minutes', undefined, Math.ceil(wait / 1000))
    const [again] = await transaction.update(postImports).set(fresh).where(eq(postImports.channelId, channelId)).returning()
    return { import: importView(channelId, again!, posts) }
  })
}
