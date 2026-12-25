import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, clock, recordEvent, type EngineContext } from './context.js'
import { TransientCredentialError } from './credentials.js'
import { channels, postResponses } from './db/schema.js'
import { conflict, EngineError, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { channelDriver } from './jobs/driver.js'
import { log } from './log.js'
import type { HideCommentOutcome } from './platforms/types.js'
import { replyAvailability } from './reply-availability.js'
import { changeChannelStatus } from './webhooks.js'

// Hiding a comment (docs/api.md#hiding-a-comment): a person's decision about
// someone's comment on the tenant's own post, carried out at once. It can be
// taken back, and doing it twice changes nothing, so unlike a reply it needs
// no request key and a lost answer is simply tried again. A paused tenant can
// still hide: a pause stops what goes out, not the clearing of abuse.

export const hideCommentSchema = z.strictObject({ hidden: z.boolean(), byUserId: dashboardIdentifier })

export async function setCommentHidden(context: EngineContext, organizationId: string, responseId: string, input: z.infer<typeof hideCommentSchema>) {
  const [row] = await context.db.select({ response: postResponses, channel: channels }).from(postResponses)
    .innerJoin(channels, eq(channels.id, postResponses.channelId))
    .where(and(eq(postResponses.id, responseId), eq(postResponses.organizationId, organizationId))).limit(1)
  if (!row) throw notFound('Comment')
  const { response, channel } = row
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.hideComment) throw conflict('not_supported', 'Comments cannot be hidden on this platform')
  // Instagram always shows the owner's own comments, whatever is asked.
  if (response.fromChannel) throw conflict('own_comment', 'The account\'s own comment cannot be hidden')
  const availability = replyAvailability(context, channel)
  if (!availability.available) throw refusal(availability.reason, availability.permission)

  let driver
  try {
    driver = await channelDriver(context, context.db, channel)
  } catch (error) {
    if (error instanceof TransientCredentialError) throw tryAgain('The channel could not be reached')
    throw refusal('channel_inactive')
  }
  const outcome = await adapter.hideComment(driver.app, { channel: channelTarget(channel), token: driver.token, commentExternalId: response.externalId, hidden: input.hidden })
  const now = clock(context)
  if (outcome.kind === 'failed') {
    await context.db.transaction(async transaction => {
      if (outcome.permission) {
        await transaction.update(channels).set({ refusedScopes: sql`array(select distinct unnest(${channels.refusedScopes} || array[${outcome.permission}]::text[]))`,
          updatedAt: now }).where(eq(channels.id, channel.id))
      }
      if (outcome.reauth) {
        await changeChannelStatus(transaction, channel.id, 'needs_reauth', 'reply_refused', now)
        await recordEvent(transaction, { organizationId, kind: 'channel.needs_reauth', channelId: channel.id, detail: { reason: 'reply_refused' } })
      }
    })
    log('warn', 'comment not hidden', { channelId: channel.id, hidden: input.hidden, code: outcome.code })
    throw failure(outcome)
  }
  await context.db.transaction(async transaction => {
    await transaction.update(postResponses).set({ hiddenAt: input.hidden ? now : null, updatedAt: now }).where(eq(postResponses.id, response.id))
    // IDs only: never the comment's text or author.
    await recordEvent(transaction, { organizationId, kind: input.hidden ? 'comment.hidden' : 'comment.shown', jobId: response.jobId, channelId: channel.id,
      detail: { responseId: response.id, byUserId: input.byUserId } })
  })
  return { response: { id: response.id, hidden: input.hidden } }
}

function refusal(reason: string, permission?: string) {
  if (reason === 'missing_permission') {
    return conflict('missing_permission', `Hiding comments needs the ${permission} permission; connect the channel again`, permission ? { permission } : undefined)
  }
  if (reason === 'channel_inactive') return conflict('channel_inactive', 'The channel needs to be reconnected')
  return conflict('not_supported', 'Comments cannot be hidden on this channel')
}

const tryAgain = (message: string) => new EngineError(503, 'platform_unavailable', message, undefined, 60)

function failure(outcome: Extract<HideCommentOutcome, { kind: 'failed' }>) {
  if (outcome.permission || outcome.code === 'channel_inactive') return refusal(outcome.permission ? 'missing_permission' : 'channel_inactive', outcome.permission)
  if (outcome.code === 'comment_gone') return conflict('comment_gone', 'The comment is no longer on the platform')
  if (outcome.retryable) return tryAgain('The platform did not answer; try again')
  return conflict('platform_refused', 'The platform did not allow it')
}
