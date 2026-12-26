import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { postXComment, xStatus } from './x-comment.js'
import { xWeightedLength } from './text-length.js'
import { channelTarget, lockControls, readPublishing } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { TransientCredentialError } from './credentials.js'
import { channels, events } from './db/schema.js'
import { conflict, EngineError, invalid, notFound } from './errors.js'
import { advisoryLock, dashboardIdentifier, hex64, sha256Json } from './exactly-once.js'
import { channelDriver } from './jobs/driver.js'
import { errorFields, log } from './log.js'
import type { CommentOutcome } from './platforms/types.js'
import { replyAvailability } from './reply-availability.js'

// Engagement comments (docs/api.md#engagement-comments): a comment the
// control plane's owner approved, word for word, on a video or X post the
// organization does not own. One request sends it at once: the engine has
// no queue for these and never retries one. A request key is accepted once:
// the engine records it in its event log before the platform request, so a
// repeated request returns what became of the first and sends nothing.

/** A video or post older than this is not commented on (`target_too_old`). */
export const engagementMaxAgeMs = 7 * 86_400_000

const videoId = z.string().regex(/^[\w-]{6,20}$/)
const commentId = z.string().min(1).max(200).regex(/^[\w.-]+$/)

export const engagementCommentSchema = z.strictObject({
  requestKey: hex64,
  /** The control plane's suggestion and the revision its owner approved. */
  suggestionId: dashboardIdentifier,
  revision: z.number().int().positive(),
  digest: hex64,
  /** The organization's channel that comments. */
  channelId: z.uuid(),
  videoId,
  /** On X, videoId carries the status ID and this is the exact post link. */
  targetUrl: z.string().max(2000).optional(),
  /** The comment it answers under, from the link's `lc=`; absent for a new top-level comment. */
  parentCommentId: commentId.optional(),
  // Already trimmed by the control plane: the digest covers the exact text.
  text: z.string().min(1).max(10_000).refine(value => value.trim() === value, 'must be trimmed'),
  approvedByUserId: dashboardIdentifier,
  approvedAt: z.iso.datetime({ offset: true }),
})
export type EngagementCommentSubmission = z.infer<typeof engagementCommentSchema>

/** The digest binds the YouTube target or X post URL and the exact text. */
export function engagementCommentDigest(input: { videoId: string, targetUrl?: string, parentCommentId?: string | null, text: string }) {
  if (input.targetUrl !== undefined) return sha256Json(['x-comment-v1', input.targetUrl, input.text])
  return sha256Json(['engagement-comment-v1', input.videoId, input.parentCommentId ?? null, input.text])
}

/** One key per (organization, suggestion, revision, digest): a second request for it is the same comment. */
export function engagementCommentRequestKey(organizationId: string, suggestionId: string, revision: number, digest: string) {
  return sha256Json(['engagement-comment-send-v1', organizationId, suggestionId, revision, digest])
}

export type EngagementCommentState = 'sending' | 'sent' | 'failed' | 'uncertain'

/** What became of one request key; IDs and codes only, never the text. */
export interface EngagementCommentView {
  requestKey: string
  suggestionId: string
  revision: number
  channelId: string
  state: EngagementCommentState
  errorCode: string | null
  externalId: string | null
  url: string | null
  settledAt: string | null
}

const acceptedKind = 'engagement_comment.accepted'
const settledKinds = ['engagement_comment.sent', 'engagement_comment.failed', 'engagement_comment.uncertain'] as const

const lockKey = (executor: Parameters<typeof advisoryLock>[0], organizationId: string, requestKey: string) =>
  advisoryLock(executor, `engagement-key:${organizationId}:${requestKey}`)

const storedDetail = z.object({ suggestionId: z.string(), revision: z.number(), code: z.string().optional(), externalId: z.string().optional(),
  url: z.string().optional() })

/** The view of a key the engine already accepted, from its events: settled, or still `sending` (in flight, or its worker stopped). */
async function storedView(executor: Parameters<typeof advisoryLock>[0], organizationId: string, requestKey: string): Promise<EngagementCommentView | null> {
  const rows = await executor.select({ kind: events.kind, channelId: events.channelId, detail: events.detail, createdAt: events.createdAt }).from(events)
    .where(and(eq(events.organizationId, organizationId), inArray(events.kind, [acceptedKind, ...settledKinds]), sql`${events.detail} ->> 'requestKey' = ${requestKey}`))
    .orderBy(desc(events.id)).limit(5)
  const accepted = rows.find(row => row.kind === acceptedKind)
  if (!accepted) return null
  const settled = rows.find(row => row.kind !== acceptedKind)
  const detail = storedDetail.parse((settled ?? accepted).detail)
  const state = settled ? settled.kind.slice('engagement_comment.'.length) as EngagementCommentState : 'sending'
  return { requestKey, suggestionId: detail.suggestionId, revision: detail.revision, channelId: accepted.channelId ?? '', state,
    errorCode: settled ? detail.code ?? null : null, externalId: detail.externalId ?? null, url: detail.url ?? null,
    settledAt: settled ? settled.createdAt.toISOString() : null }
}

/**
 * Sends one approved engagement comment. Checks the digest and the request
 * key, then, under the key's lock and the tenant's controls lock: the key
 * is new (a known key returns what became of it), the channel is the
 * tenant's, active and allowed to comment, publishing is not paused and the
 * text fits. The acceptance commits before the platform request. Check age
 * from YouTube metadata or the timestamp in an X status ID before writing.
 */
export async function sendEngagementComment(context: EngineContext, organizationId: string, input: EngagementCommentSubmission):
Promise<{ comment: EngagementCommentView, created: boolean }> {
  const digest = engagementCommentDigest(input)
  if (digest !== input.digest) throw invalid('digest_mismatch', 'The text does not match the approved digest')
  if (engagementCommentRequestKey(organizationId, input.suggestionId, input.revision, digest) !== input.requestKey) {
    throw invalid('request_key_mismatch', 'Unexpected request key')
  }
  type Accepted = { existing: EngagementCommentView } | { channel: typeof channels.$inferSelect }
  const accepted = await context.db.transaction(async (transaction): Promise<Accepted> => {
    await lockKey(transaction, organizationId, input.requestKey)
    const existing = await storedView(transaction, organizationId, input.requestKey)
    if (existing) {
      if (existing.suggestionId !== input.suggestionId || existing.revision !== input.revision || existing.channelId !== input.channelId) {
        throw conflict('revision_conflict', 'This request key was already submitted with other values')
      }
      return { existing }
    }
    const [channel] = await transaction.select().from(channels).where(and(eq(channels.id, input.channelId), eq(channels.organizationId, organizationId))).limit(1)
    if (!channel) throw notFound('Channel')
    if (input.targetUrl !== undefined) {
      if (channel.platform !== 'x' || channel.kind !== 'x_account' || input.parentCommentId || xStatus(input.targetUrl)?.id !== input.videoId) {
        throw conflict('invalid_target', 'Expected an X post on an X channel')
      }
      if (channel.status !== 'active') throw conflict('channel_inactive', 'The channel needs to be reconnected')
      if (!context.runner) throw conflict('client_unavailable', 'X client unavailable')
      if (xWeightedLength(input.text) > 280) {
        throw new EngineError(400, 'text_too_long', 'Comments on X are at most 280 characters', { maxLength: 280 })
      }
    } else {
      if (channel.platform !== 'youtube') throw conflict('not_supported', 'Expected a YouTube channel')
      const adapter = context.adapters.get(channel.platform)
      if (!adapter?.comment) throw conflict('not_supported', 'Comments on other accounts\' posts are not available on this channel')
      const availability = replyAvailability(context, channel)
      if (!availability.available) {
        if (availability.reason === 'missing_permission') {
          throw conflict('missing_permission', `Commenting needs the ${availability.permission} permission; connect the channel again`, { permission: availability.permission })
        }
        if (availability.reason === 'channel_inactive') throw conflict('channel_inactive', 'The channel needs to be reconnected')
        throw conflict('not_supported', 'Comments are not available on this channel')
      }
      if (Array.from(input.text).length > availability.maxLength) {
        throw new EngineError(400, 'text_too_long', `Comments on this channel are at most ${availability.maxLength} characters`, { maxLength: availability.maxLength })
      }
    }
    await lockControls(transaction, organizationId)
    const controls = await readPublishing(transaction, organizationId)
    if (controls.paused || controls.pausedChannelIds.includes(channel.id)) throw conflict('paused', 'Publishing is paused')
    await recordEvent(transaction, { organizationId, kind: acceptedKind, channelId: channel.id, detail: { requestKey: input.requestKey,
      suggestionId: input.suggestionId, revision: input.revision, approvedByUserId: input.approvedByUserId, parentComment: Boolean(input.parentCommentId) } })
    return { channel }
  })
  if ('existing' in accepted) return { comment: accepted.existing, created: false }

  const channel = accepted.channel
  const now = clock(context)
  let outcome: CommentOutcome
  try {
    outcome = await sendAccepted(context, channel, input, new Date(now.getTime() - engagementMaxAgeMs))
  } catch (error) {
    // Unexpected failure inside the adapter: the comment may exist.
    log('error', 'engagement comment send threw', { channelId: channel.id, ...errorFields(error) })
    outcome = { kind: 'uncertain', code: 'internal', detail: 'Unexpected error during the comment' }
  }
  const state: EngagementCommentState = outcome.kind
  const detail = { requestKey: input.requestKey, suggestionId: input.suggestionId, revision: input.revision,
    ...(outcome.kind === 'sent' ? { externalId: outcome.externalId, ...(outcome.url ? { url: outcome.url } : {}) } : { code: outcome.code }) }
  await recordEvent(context.db, { organizationId, kind: `engagement_comment.${state}`, channelId: channel.id, detail })
  log('info', 'engagement comment finished', { channelId: channel.id, outcome: outcome.kind, ...(outcome.kind === 'sent' ? {} : { code: outcome.code }) })
  return {
    comment: { requestKey: input.requestKey, suggestionId: input.suggestionId, revision: input.revision, channelId: channel.id, state,
      errorCode: outcome.kind === 'sent' ? null : outcome.code, externalId: outcome.kind === 'sent' ? outcome.externalId : null,
      url: outcome.kind === 'sent' ? outcome.url ?? null : null, settledAt: clock(context).toISOString() },
    created: true,
  }
}

async function sendAccepted(context: EngineContext, channel: typeof channels.$inferSelect, input: EngagementCommentSubmission, publishedAfter: Date): Promise<CommentOutcome> {
  if (input.targetUrl !== undefined) {
    const account = { channelId: channel.id, handle: channel.externalId }
    return postXComment({ postComment: (targetUrl, text) => context.runner!.xComment({ ...account, targetUrl, text }) },
      { ...account, targetUrl: input.targetUrl, text: input.text }, clock(context), publishedAfter)
  }
  const adapter = adapterFor(context, channel.platform)
  let driver
  try {
    driver = await channelDriver(context, context.db, channel)
  } catch (error) {
    if (error instanceof TransientCredentialError) return { kind: 'failed', retryable: true, code: 'token_refresh_failed', detail: error.message }
    return { kind: 'failed', retryable: false, code: 'channel_inactive', detail: error instanceof Error ? error.message : 'Channel unavailable' }
  }
  return adapter.comment!(driver.app, { channel: channelTarget(channel), token: driver.token, videoExternalId: input.videoId,
    ...(input.parentCommentId ? { parentExternalId: input.parentCommentId } : {}), text: input.text, publishedAfter })
}
