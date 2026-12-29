import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { channelTarget, lockControls, readPublishing } from './channels.js'
import { adapterFor, recordEvent, type EngineContext } from './context.js'
import { channels } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { dashboardIdentifier } from './exactly-once.js'
import { log } from './log.js'
import { driverFor, failure, recordRefusal, refusal, tryAgain } from './moderation.js'
import type { CollaborationInvites } from './platforms/types.js'

// Invitations to be co-author of somebody else's post
// (docs/api.md#invitations-to-be-co-author): read from the platform when a
// person asks and never stored, and accepted or declined by a person at once.
// Accepting puts the post on the account's own profile, so a pause stops it;
// declining it does not.

export const answerInviteSchema = z.strictObject({ accept: z.boolean(), byUserId: dashboardIdentifier })
export const inviteMediaId = z.string().regex(/^\d{1,40}$/)

async function invited(context: EngineContext, organizationId: string, channelId: string) {
  const [channel] = await context.db.select().from(channels).where(and(eq(channels.id, channelId), eq(channels.organizationId, organizationId))).limit(1)
  if (!channel) throw notFound('Channel')
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.collaborationInvites || !adapter.answerCollaborationInvite || !adapter.limits(channel.kind).takesInvites) throw conflict('not_supported', 'Invitations cannot be read on this channel')
  if (channel.status !== 'active') throw refusal('channel_inactive')
  return { channel, read: adapter.collaborationInvites.bind(adapter), answer: adapter.answerCollaborationInvite.bind(adapter) }
}

export async function listInvites(context: EngineContext, organizationId: string, channelId: string): Promise<CollaborationInvites> {
  const { channel, read } = await invited(context, organizationId, channelId)
  const driver = await driverFor(context, channel)
  let found
  try {
    found = await read(driver.app, { channel: channelTarget(channel), token: driver.token })
  } catch (error) {
    log('warn', 'invitations not read', { channelId, error: error instanceof Error ? error.name : 'unknown' })
    throw tryAgain('The platform did not answer; try again')
  }
  if ('refused' in found) throw found.refused ? refusal('missing_permission', found.refused) : conflict('platform_refused', 'The platform did not allow it')
  return found
}

export async function answerInvite(context: EngineContext, organizationId: string, channelId: string, mediaExternalId: string, input: z.infer<typeof answerInviteSchema>) {
  const { channel, answer } = await invited(context, organizationId, channelId)
  if (input.accept) {
    await context.db.transaction(async (transaction) => {
      await lockControls(transaction, organizationId)
      const controls = await readPublishing(transaction, organizationId)
      if (controls.paused || controls.pausedChannelIds.includes(channel.id)) throw conflict('paused', 'Publishing is paused')
    })
  }
  const driver = await driverFor(context, channel)
  const outcome = await answer(driver.app, { channel: channelTarget(channel), token: driver.token, mediaExternalId, accept: input.accept })
  if (outcome.kind === 'failed') {
    if (outcome.reauth) await recordRefusal(context, channel, outcome)
    log('warn', 'invitation not answered', { channelId, accept: input.accept, code: outcome.code })
    if (outcome.code === 'comment_gone') throw conflict('invite_gone', 'The platform no longer has this invitation')
    throw failure(outcome)
  }
  // IDs only: never whose post it is or what it says.
  await recordEvent(context.db, { organizationId, kind: `collaboration_invite.${input.accept ? 'accepted' : 'declined'}`, channelId, detail: { mediaExternalId, byUserId: input.byUserId } })
  return { invite: { mediaExternalId, accepted: input.accept } }
}
