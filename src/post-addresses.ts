import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { queueControlEvent } from './control-events.js'
import { recordEvent } from './context.js'
import type { Executor } from './db/client.js'
import { attempts, channels, jobs } from './db/schema.js'
import { splitThread } from './platforms/formats.js'
import { postAddress } from './platforms/browser/own-posts.js'
import { captionPrefixLength, normalizeCaption } from './platforms/post-match.js'
import type { PlatformPost } from './platforms/types.js'

// Browser posts that went out while the website had not yet given them an
// address (TikTok shows a video on the profile once it has processed it).
// Without it neither comments nor a first comment have a page to open, so the
// account's page is looked at again a few times (./browser-reads.ts). Nothing
// here publishes, and a post that cannot be told for certain stays unknown.

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

/** When the account's page is looked at again, after the post went out. */
export const addressLooksMs = [10 * minuteMs, hourMs, 6 * hourMs, dayMs]
/** Older posts keep an unknown address: the page lists only the newest. */
const addressWindowMs = 7 * dayMs
/** The site's clock and this one may differ by this much. */
const clockSlackMs = minuteMs
/** The start of a caption shorter than this says too little when the site shows only part of it. */
const minPrefixLength = 20

export const unknownAddress = sql`${jobs.receipt}->>'externalId' like 'runner:%'`

type Channel = Pick<typeof channels.$inferSelect, 'id' | 'organizationId' | 'platform' | 'kind' | 'externalId'>

/** The channel's own posts out there without an address, each with the attempt that published it. */
async function withoutAddress(executor: Executor, channel: Channel, now: Date) {
  if (!postAddress(channel.platform)) return []
  return executor.selectDistinctOn([jobs.id], { job: jobs, startedAt: attempts.startedAt, finishedAt: attempts.finishedAt }).from(jobs)
    .innerJoin(attempts, eq(attempts.jobId, jobs.id))
    .where(and(eq(jobs.channelId, channel.id), eq(jobs.state, 'published'), eq(jobs.origin, 'engine'), isNull(jobs.deletedAt), unknownAddress,
      gt(jobs.publishAt, new Date(now.getTime() - addressWindowMs))))
    .orderBy(jobs.id, desc(attempts.startedAt))
}

/**
 * Since when a look at the account's page is due, or null. `lastRead`: when
 * the page was last read, or tried; one read serves every look before it.
 */
export async function addressLookDue(executor: Executor, channel: Channel, lastRead: Date | null, now: Date) {
  const due = (await withoutAddress(executor, channel, now)).flatMap(({ finishedAt, startedAt }) =>
    addressLooksMs.map(after => (finishedAt ?? startedAt).getTime() + after))
    .filter(at => at <= now.getTime() && (!lastRead || lastRead.getTime() < at))
  return due.length ? Math.min(...due) : null
}

/** Whether what the site shows is this text: whole, cut short, or with the site's own words after it. */
export function showsCaption(shown: string | null, content: string) {
  const expected = normalizeCaption(content)
  const seen = normalizeCaption(shown ?? '')
  if (!expected || !seen) return false
  if (seen.startsWith(expected)) return true
  const start = expected.slice(0, captionPrefixLength)
  return start.length >= minPrefixLength && seen.startsWith(start)
}

/**
 * Gives the channel's posts the address the account's page now shows for
 * them: the one post made while the attempt ran, with its text, that no other
 * job of the account holds.
 */
export async function findPostAddresses(executor: Executor, channel: Channel, posts: PlatformPost[], now: Date) {
  const unknown = await withoutAddress(executor, channel, now)
  if (!unknown.length || !posts.length) return 0
  const sameAccount = executor.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.organizationId, channel.organizationId), eq(channels.kind, channel.kind), eq(channels.externalId, channel.externalId)))
  const externalId = sql<string>`${jobs.receipt}->>'externalId'`
  const held = new Set((await executor.select({ externalId }).from(jobs)
    .where(and(inArray(jobs.channelId, sameAccount), ne(jobs.state, 'cancelled'), inArray(externalId, posts.map(post => post.externalId))))).map(row => row.externalId))
  let found = 0
  for (const { job, startedAt, finishedAt } of unknown) {
    const content = job.payload.settings.format === 'thread' ? splitThread(job.payload.content)[0] ?? '' : job.payload.content
    const from = startedAt.getTime() - clockSlackMs
    const until = (finishedAt ?? now).getTime() + clockSlackMs
    const during = (post: PlatformPost) => {
      const at = post.publishedAt?.getTime() ?? postAddress(channel.platform)?.writtenAt(post.externalId) ?? null
      return at !== null && at >= from && at <= until
    }
    const matches = new Map(posts.filter(post => during(post) && !held.has(post.externalId) && showsCaption(post.text, content)).map(post => [post.externalId, post]))
    if (matches.size !== 1) continue
    const [post] = matches.values()
    // LinkedIn's list gives the post's URN without a link; the link is made of it, as after publishing.
    const url = post!.url ?? (channel.platform === 'linkedin' ? `https://www.linkedin.com/feed/update/${post!.externalId}/` : null)
    const address = { externalId: post!.externalId, ...(url ? { url } : {}) }
    // Merged in place: the first comment's outcome may be written at the same time.
    const [updated] = await executor.update(jobs).set({ receipt: sql`${jobs.receipt} || ${JSON.stringify(address)}::jsonb`, updatedAt: now })
      .where(and(eq(jobs.id, job.id), eq(jobs.state, 'published'), unknownAddress)).returning({ id: jobs.id })
    if (!updated) continue
    held.add(post!.externalId)
    found++
    await recordEvent(executor, { organizationId: channel.organizationId, kind: 'job.address_found', jobId: job.id, channelId: channel.id })
  }
  if (found) await queueControlEvent(executor, 'jobs.changed', channel.organizationId, now)
  return found
}
