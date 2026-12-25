import { readFile, rename, writeFile } from 'node:fs/promises'
import { and, eq, gt, gte, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { clock, type EngineContext } from './context.js'
import { channelMetricSamples, channelMetrics, channels, jobs, postMetricDays, postMetricSamples, postMetrics,
  type ChannelMetricName, type ChannelMetricValues, type DayMetricValues, type MetricValues } from './db/schema.js'
import { errorFields, log } from './log.js'
import { metricsWindowMs } from './metrics.js'

/**
 * X's own daily numbers for our own posts (R064): an official API reader
 * behind an OAuth 2.0 PKCE user token per X account. Without a token file the
 * pass logs why it skipped and touches nothing. Tokens live outside the repo
 * (X_METRICS_TOKEN_FILE, mode 600); a refreshed token is written back there.
 *
 * A day row is a snapshot: one row per own post per UTC day, written once a
 * day, with the numbers X's owned read returns at that moment. Reading the
 * same post twice in one UTC day bills once (Owned Reads), and the day row's
 * primary key (job_id, day) replaces a same-day rerun instead of adding one.
 */

/** The X API version base: `GET /2/users/{id}/tweets` and `GET /2/users/{id}` live under it; the token endpoint too. */
export const xApiBase = 'https://api.x.com/2'
export const xReadTimeoutMs = 30_000
/** The day rows of one account are read once a UTC day; a same-day rerun replaces its rows. */
export const xMetricsIntervalMs = 24 * 60 * 60_000
/** At most this many pages of 100 posts per account and day (500 posts: far more than an account has in 90 days). */
export const xTweetsPageLimit = 5

const accountTokenSchema = z.object({
  userId: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.string().optional(),
})
export type XAccountToken = z.infer<typeof accountTokenSchema>

const tokenFileSchema = z.object({
  /** The OAuth 2.0 public client ID, used to refresh an expired user token. */
  clientId: z.string().min(1).optional(),
  /** Per X account, keyed by handle without the @ (matched case-insensitively). */
  accounts: z.record(z.string(), accountTokenSchema),
})
export type XTokenFile = z.infer<typeof tokenFileSchema>

/** A handle as the token file and the channels name it: without the @, lower case. */
export function xHandle(handle: string) {
  return handle.replace(/^@/, '').toLowerCase()
}

export function parseXTokenFile(raw: string): XTokenFile {
  const parsed = tokenFileSchema.safeParse(JSON.parse(raw) as unknown)
  if (!parsed.success) throw new Error('Invalid X token file: ' + parsed.error.issues.map(issue => String(issue.path[0] ?? 'file')).join(', '))
  return { ...(parsed.data.clientId ? { clientId: parsed.data.clientId } : {}),
    accounts: Object.fromEntries(Object.entries(parsed.data.accounts).map(([handle, token]) => [xHandle(handle), token])) }
}

const tweetMetricsSchema = z.object({
  retweet_count: z.number().optional(), reply_count: z.number().optional(), like_count: z.number().optional(),
  quote_count: z.number().optional(), bookmark_count: z.number().optional(), impression_count: z.number().optional(),
  url_link_clicks: z.number().optional(), user_profile_clicks: z.number().optional(),
}).partial()
const tweetSchema = z.object({
  id: z.string().min(1),
  created_at: z.string().optional(),
  public_metrics: tweetMetricsSchema.optional(),
  non_public_metrics: tweetMetricsSchema.optional(),
  organic_metrics: tweetMetricsSchema.optional(),
})
export type XTweet = z.infer<typeof tweetSchema>
const tweetsResponseSchema = z.object({
  data: z.array(tweetSchema).optional(),
  meta: z.object({ next_token: z.string().optional(), result_count: z.number().optional() }).optional(),
  errors: z.array(z.object({ title: z.string().optional(), detail: z.string().optional() })).optional(),
})
const userResponseSchema = z.object({
  data: z.object({ id: z.string(), public_metrics: z.object({
    followers_count: z.number().optional(), following_count: z.number().optional(), tweet_count: z.number().optional(),
  }).optional() }),
})

/**
 * One X post's numbers as day-row values: public counts from `public_metrics`,
 * impressions and URL clicks from the organic read when X gives it (the last
 * 30 days), else the non-public one. Missing or negative numbers are left out.
 */
export function mapTweetMetrics(tweet: Pick<XTweet, 'public_metrics' | 'non_public_metrics' | 'organic_metrics'>): DayMetricValues {
  const pub = tweet.public_metrics ?? {}
  const nonPublic = tweet.non_public_metrics ?? {}
  const organic = tweet.organic_metrics ?? {}
  const count = (...values: Array<number | undefined>) => values.find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
  const values: DayMetricValues = {}
  const put = (name: keyof DayMetricValues, value: number | undefined) => { if (value !== undefined) values[name] = value }
  put('impressions', count(organic.impression_count, nonPublic.impression_count, pub.impression_count))
  put('likes', count(pub.like_count, organic.like_count))
  put('replies', count(pub.reply_count, organic.reply_count))
  put('reposts', count(pub.retweet_count))
  put('quotes', count(pub.quote_count))
  put('bookmarks', count(pub.bookmark_count))
  put('urlClicks', count(organic.url_link_clicks, nonPublic.url_link_clicks))
  return values
}

/**
 * The same numbers in the portal's own post-metric names (the table, totals
 * and per-post chart read these): impressions are views, replies comments,
 * reposts shares and bookmarks saves.
 */
export function mapXPostMetrics(values: DayMetricValues): MetricValues {
  const mapped: MetricValues = {}
  if (values.impressions !== undefined) mapped.views = values.impressions
  if (values.likes !== undefined) mapped.likes = values.likes
  if (values.replies !== undefined) mapped.comments = values.replies
  if (values.reposts !== undefined) mapped.shares = values.reposts
  if (values.bookmarks !== undefined) mapped.saves = values.bookmarks
  return mapped
}

export class XApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'XApiError'
  }
}

async function xRequest<T>(schema: z.ZodType<T>, fetcher: typeof fetch, url: URL, token: string, init: RequestInit = {}): Promise<T> {
  const response = await fetcher(url, { ...init, headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(xReadTimeoutMs) })
  const text = await response.text()
  if (!response.ok) {
    let detail = text.slice(0, 200)
    try {
      const parsed = JSON.parse(text) as { title?: string, detail?: string, error?: string }
      detail = parsed.detail ?? parsed.title ?? parsed.error ?? detail
    } catch { /* not JSON */ }
    throw new XApiError(response.status, `X API ${response.status}: ${detail}`)
  }
  return schema.parse(JSON.parse(text) as unknown)
}

/** Refreshes an expired user token (PKCE public client) and returns the new credentials. */
async function refreshToken(account: XAccountToken, clientId: string, fetcher: typeof fetch, baseUrl: string): Promise<XAccountToken> {
  if (!account.refreshToken) throw new XApiError(401, 'X token expired and the token file holds no refresh token')
  const response = await fetcher(new URL(`${baseUrl}/oauth2/token`), {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: account.refreshToken, client_id: clientId }).toString(),
    signal: AbortSignal.timeout(xReadTimeoutMs) })
  const text = await response.text()
  if (!response.ok) throw new XApiError(response.status, `X token refresh ${response.status}: ${text.slice(0, 200)}`)
  const parsed = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), expires_in: z.number().optional() }).parse(JSON.parse(text) as unknown)
  return { userId: account.userId, accessToken: parsed.access_token,
    ...(parsed.refresh_token ?? account.refreshToken ? { refreshToken: parsed.refresh_token ?? account.refreshToken } : {}),
    ...(parsed.expires_in ? { expiresAt: new Date(Date.now() + parsed.expires_in * 1000).toISOString() } : {}) }
}

async function writeTokenFile(path: string, file: XTokenFile) {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
  await rename(temporary, path)
}

export interface XMetricsResult {
  skipped?: 'no_token_file' | 'token_file_missing'
  accounts: number
  posts: number
  rows: number
  failed: number
}

export interface XMetricsOptions {
  /** The token file path; the engine's X_METRICS_TOKEN_FILE when absent. */
  tokenFile?: string
  fetcher?: typeof fetch
  baseUrl?: string
}

/**
 * One daily pass: for every active X channel whose account has a token, read
 * its own posts (Owned Reads, at most `xTweetsPageLimit` pages) and the
 * account's numbers, and write one day row per matched post for today (UTC)
 * plus the account's channel metrics. A missing token file skips the whole
 * pass with one plain log line; a failure in one account only skips it.
 */
export async function collectXDayMetrics(context: EngineContext, options: XMetricsOptions = {}): Promise<XMetricsResult> {
  const tokenFile = options.tokenFile ?? context.xMetrics?.tokenFile
  if (!tokenFile) {
    log('info', 'x metrics skipped: X_METRICS_TOKEN_FILE is not set')
    return { skipped: 'no_token_file', accounts: 0, posts: 0, rows: 0, failed: 0 }
  }
  let file: XTokenFile
  try {
    file = parseXTokenFile(await readFile(tokenFile, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      log('info', 'x metrics skipped: X token file not found', { tokenFile })
      return { skipped: 'token_file_missing', accounts: 0, posts: 0, rows: 0, failed: 0 }
    }
    log('warn', 'x metrics skipped: X token file unreadable', { tokenFile, ...errorFields(error) })
    return { failed: 1, accounts: 0, posts: 0, rows: 0 }
  }
  const fetcher = options.fetcher ?? fetch
  const baseUrl = options.baseUrl ?? xApiBase
  const now = clock(context)
  const today = now.toISOString().slice(0, 10)
  const xChannels = await context.db.select().from(channels).where(and(eq(channels.platform, 'x'), eq(channels.status, 'active')))
  if (!xChannels.length) return { accounts: 0, posts: 0, rows: 0, failed: 0 }

  let accounts = 0
  let posts = 0
  let rows = 0
  let failed = 0
  const refreshed: Record<string, XAccountToken> = {}
  for (const channel of xChannels) {
    const key = xHandle(channel.externalId)
    const stored = file.accounts[key]
    if (!stored) {
      log('info', 'x metrics skipped for account: no token in the token file', { channelId: channel.id, handle: key })
      continue
    }
    try {
      let account = stored
      if (account.expiresAt && Date.parse(account.expiresAt) - now.getTime() <= 60_000) {
        const clientId = file.clientId
        if (!clientId) throw new XApiError(401, 'X token expired and the token file has no clientId to refresh it')
        account = await refreshToken(account, clientId, fetcher, baseUrl)
        refreshed[key] = account
      }
      const due = await context.db.select({ id: jobs.id, organizationId: jobs.organizationId, receipt: jobs.receipt }).from(jobs)
        .where(and(eq(jobs.channelId, channel.id), eq(jobs.state, 'published'), isNotNull(jobs.receipt), gt(jobs.publishAt, new Date(now.getTime() - metricsWindowMs))))
      const byTweet = new Map(due.flatMap(job => job.receipt?.externalId ? [[job.receipt.externalId, job] as const] : []))
      const tweets = new Map<string, XTweet>()
      let nextToken: string | undefined
      for (let page = 0; page < xTweetsPageLimit; page++) {
        const url = new URL(`${baseUrl}/users/${encodeURIComponent(account.userId)}/tweets`)
        url.searchParams.set('max_results', '100')
        url.searchParams.set('tweet.fields', 'public_metrics,non_public_metrics,organic_metrics,created_at')
        if (nextToken) url.searchParams.set('pagination_token', nextToken)
        const result = await xRequest(tweetsResponseSchema, fetcher, url, account.accessToken)
        for (const tweet of result.data ?? []) tweets.set(tweet.id, tweet)
        if (result.meta?.next_token && ![...byTweet.keys()].every(id => tweets.has(id))) nextToken = result.meta.next_token
        else break
      }
      const matched = [...byTweet.entries()].flatMap(([tweetId, job]) => {
        const tweet = tweets.get(tweetId)
        if (!tweet) return []
        return [{ jobId: job.id, organizationId: job.organizationId, channelId: channel.id, day: today, values: mapTweetMetrics(tweet), collectedAt: now }]
      })
      if (matched.length) {
        const dayStart = new Date(`${today}T00:00:00Z`)
        await context.db.transaction(async transaction => {
          await transaction.insert(postMetricDays).values(matched)
            .onConflictDoUpdate({ target: [postMetricDays.jobId, postMetricDays.day], set: { values: sql`excluded.values`, collectedAt: sql`excluded.collected_at` } })
          for (const row of matched) {
            const values = mapXPostMetrics(row.values)
            const base = { jobId: row.jobId, organizationId: row.organizationId, channelId: row.channelId }
            const latest = { values, unavailable: [], collectedAt: now, nextCollectAt: new Date(now.getTime() + xMetricsIntervalMs), failureCount: 0, lastError: null, updatedAt: now }
            await transaction.insert(postMetrics).values({ ...base, ...latest }).onConflictDoUpdate({ target: postMetrics.jobId, set: latest })
            const [sample] = await transaction.select({ id: postMetricSamples.id }).from(postMetricSamples)
              .where(and(eq(postMetricSamples.jobId, row.jobId), gte(postMetricSamples.collectedAt, dayStart))).limit(1)
            if (!sample) await transaction.insert(postMetricSamples).values({ ...base, collectedAt: now, values })
          }
        })
      }
      posts += matched.length
      rows += matched.length

      const user = await xRequest(userResponseSchema, fetcher, new URL(`${baseUrl}/users/${encodeURIComponent(account.userId)}?user.fields=public_metrics`), account.accessToken)
      const metrics = user.data.public_metrics ?? {}
      const values: ChannelMetricValues = {}
      for (const [name, value] of [['followers', metrics.followers_count], ['following', metrics.following_count], ['posts', metrics.tweet_count]] as const) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) values[name] = value
      }
      const unavailable: ChannelMetricName[] = (['views', 'reach', 'profileViews', 'totalViews'] as const).filter(name => !(name in values))
      await context.db.transaction(async transaction => {
        const base = { channelId: channel.id, organizationId: channel.organizationId }
        const latest = { values, unavailable, collectedAt: now, nextCollectAt: new Date(now.getTime() + xMetricsIntervalMs), failureCount: 0, lastError: null, updatedAt: now }
        await transaction.insert(channelMetrics).values({ ...base, ...latest }).onConflictDoUpdate({ target: channelMetrics.channelId, set: latest })
        await transaction.insert(channelMetricSamples).values({ ...base, collectedAt: now, values })
      })
      accounts++
    } catch (error) {
      failed++
      log('warn', 'x metrics read failed', { channelId: channel.id, handle: key, ...errorFields(error) })
    }
  }
  if (Object.keys(refreshed).length) {
    try {
      await writeTokenFile(tokenFile, { ...file, accounts: { ...file.accounts, ...refreshed } })
    } catch (error) {
      log('warn', 'x token file not updated after refresh', { tokenFile, ...errorFields(error) })
    }
  }
  return { accounts, posts, rows, failed }
}
