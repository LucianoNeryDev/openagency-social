import { and, asc, eq, gt, inArray, lt, notInArray } from 'drizzle-orm'
import type { Executor } from '../db/client.js'
import { channels, jobs } from '../db/schema.js'
import { conflict } from '../errors.js'
import { instagramLimitCode, instagramLimitWindowMs, instagramPostsPerWindow } from '../platforms/meta/instagram.js'

// Instagram's content publishing limit, counted from the engine's own jobs
// when a post is submitted: no platform call. Posts made outside the engine
// are not in these records; the check right before each publish reads
// Instagram's own count (src/jobs/worker.ts, `publishingQuota`).

/** How far ahead a refusal looks for the next free time; past it the window's end after the last counted post is given. */
export const nextFreeHorizonMs = 7 * 24 * 60 * 60_000

/** The index of the first sorted value above `value`. */
function upperBound(sorted: readonly number[], value: number) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (sorted[middle]! <= value) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Whether one more post at `at` keeps every moving window within `limit`.
 * Instagram counts, when a post is published, the posts of the window that
 * ends then (`(end - window, end]`). The new post counts in the window of
 * its own time and in those of the posts in the following `window`, so each
 * of those is checked. `sorted` holds the other posts' times, ascending.
 */
export function fitsWindow(sorted: readonly number[], at: number, limit: number, windowMs: number) {
  const count = (end: number) => upperBound(sorted, end) - upperBound(sorted, end - windowMs) + 1
  if (count(at) > limit) return false
  for (let index = upperBound(sorted, at); index < sorted.length && sorted[index]! < at + windowMs; index++) {
    if (count(sorted[index]!) > limit) return false
  }
  return true
}

/**
 * The earliest time at or after `at` that fits: `at` itself, the moment a
 * counted post leaves the window, or just after a later post. Looks a week
 * ahead; past that, the end of the last counted post's window.
 */
export function nextFreeTime(sorted: readonly number[], at: number, limit: number, windowMs: number) {
  const candidates = [at, ...sorted.flatMap(time => [time + windowMs, time + 1])]
    .filter(time => time >= at && time <= at + nextFreeHorizonMs).sort((a, b) => a - b)
  return candidates.find(time => fitsWindow(sorted, time, limit, windowMs)) ?? Math.max(at, ...sorted) + windowMs
}

/**
 * Refuses a submission that would take an Instagram account over its
 * publishing limit: the account's posts queued, running, published or
 * uncertain on any of the tenant's channels for it (a Page-linked and an
 * Instagram-login channel are the same account), in the moving 24 hours
 * around `publishAt`. `409 instagram_publishing_limit` names the channel, the
 * limit and the window's next free time. Runs under the tenant's lock.
 */
export async function checkInstagramLimit(executor: Executor, organizationId: string, channel: Pick<typeof channels.$inferSelect, 'id' | 'kind' | 'externalId' | 'name'>,
  publishAt: Date) {
  if (channel.kind !== 'instagram_account') return
  const sameAccount = executor.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.organizationId, organizationId), eq(channels.kind, 'instagram_account'), eq(channels.externalId, channel.externalId)))
  const rows = await executor.select({ publishAt: jobs.publishAt }).from(jobs)
    .where(and(eq(jobs.organizationId, organizationId), inArray(jobs.channelId, sameAccount), notInArray(jobs.state, ['cancelled', 'failed']), eq(jobs.origin, 'engine'),
      gt(jobs.publishAt, new Date(publishAt.getTime() - instagramLimitWindowMs)),
      lt(jobs.publishAt, new Date(publishAt.getTime() + nextFreeHorizonMs + 2 * instagramLimitWindowMs))))
    .orderBy(asc(jobs.publishAt)).limit(10_000)
  const times = rows.map(row => row.publishAt.getTime())
  const at = publishAt.getTime()
  if (fitsWindow(times, at, instagramPostsPerWindow, instagramLimitWindowMs)) return
  throw conflict(instagramLimitCode, `Instagram allows ${instagramPostsPerWindow} posts in 24 hours on ${channel.name}`, {
    channelId: channel.id, limit: instagramPostsPerWindow, windowHours: instagramLimitWindowMs / 3_600_000,
    nextFreeAt: new Date(nextFreeTime(times, at, instagramPostsPerWindow, instagramLimitWindowMs)).toISOString() })
}
