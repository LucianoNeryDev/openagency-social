import type { EngineContext } from './context.js'
import type { channels, MentionKind } from './db/schema.js'
import { messageReactions, type MessageReaction, type MessageRules, type MessageVideoRules, type PhotoRules } from './platforms/types.js'

type Channel = typeof channels.$inferSelect
type AvailabilityChannel = Pick<Channel, 'platform' | 'kind' | 'status' | 'providerAppId' | 'browserAccountId' | 'grantedScopes' | 'refusedScopes'>

/** Google scopes are URLs; people know them by their last part. */
export const permissionName = (scope: string) => scope.replace(/^https:\/\/www\.googleapis\.com\/auth\//, '')

export type ReplyAvailability =
  /** `maxLength`: the longest reply text the platform takes, in characters. */
  | { available: true, maxLength: number }
  | { available: false, reason: 'not_supported' | 'channel_inactive' | 'missing_permission', permission?: string }

/** Whether people can send direct messages on a channel; Instagram's `maxLength` counts UTF-8 bytes. `photo`, `video`, `audio` and `document`: what one may be, where it can be sent; `reactions`: what a message can be answered with in one tap; `deletes`: a sent message can be deleted for everyone; `editMinutes`: for how long the text of one can be changed; `blocks`: the person can be blocked; `quotes`: a text can quote one message. */
export type MessageAvailability = Extract<ReplyAvailability, { available: false }> | (Extract<ReplyAvailability, { available: true }> & { photo?: PhotoRules, video?: MessageVideoRules, audio?: PhotoRules, document?: PhotoRules, reactions?: readonly MessageReaction[], deletes?: true, editMinutes?: number, blocks?: true, quotes?: true })

/**
 * Shared by replies and messages: the channel is active, no send was refused
 * for a permission the grant lacks, and the permission is not missing from
 * the granted scopes (unknown scopes count as granted until a send says
 * otherwise). A refusal of another feature's own permission does not count.
 */
function availability(channel: AvailabilityChannel, rules: { permission: string, maxLength: number } | null, otherPermissions: Array<string | null | undefined>): ReplyAvailability {
  if (!rules) return { available: false, reason: 'not_supported' }
  if (channel.status !== 'active') return { available: false, reason: 'channel_inactive' }
  // A refusal names the permission it missed, which may be another than the rule's (Meta asks for pages_read_engagement too).
  const refused = channel.refusedScopes.includes(rules.permission) ? rules.permission : channel.refusedScopes.find(scope => !otherPermissions.includes(scope))
  const missing = refused ?? (channel.grantedScopes && !channel.grantedScopes.includes(rules.permission) ? rules.permission : undefined)
  if (missing) return { available: false, reason: 'missing_permission', permission: permissionName(missing) }
  return { available: true, maxLength: rules.maxLength }
}

/** Whether people can reply to comments on a channel. */
export function replyAvailability(context: EngineContext, channel: AvailabilityChannel): ReplyAvailability {
  const adapter = context.adapters.get(channel.platform)
  const rules = (channel.providerAppId || channel.browserAccountId) && adapter?.reply ? adapter.replyRules?.(channel.kind) ?? null : null
  return availability(channel, rules, [adapter?.messageRules?.(channel.kind)?.permission, adapter?.likePermission?.(channel.kind), adapter?.deletePermission?.(channel.kind)])
}

/** What was written can be deleted while more could be written, with the deletion's own permission where there is one. */
function deletion(context: EngineContext, channel: AvailabilityChannel, writing: ReplyAvailability): ReplyAvailability {
  const permission = context.adapters.get(channel.platform)?.deletePermission?.(channel.kind)
  if (!writing.available || !permission) return writing
  const missing = channel.refusedScopes.includes(permission) || (channel.grantedScopes && !channel.grantedScopes.includes(permission))
  return missing ? { available: false, reason: 'missing_permission', permission: permissionName(permission) } : writing
}

/** Whether a reply sent on a channel can be deleted from here. */
export function replyDeletion(context: EngineContext, channel: AvailabilityChannel): ReplyAvailability {
  const adapter = context.adapters.get(channel.platform)
  if (!adapter?.deleteReply || adapter.moderates?.(channel.kind) === false) return { available: false, reason: 'not_supported' }
  return deletion(context, channel, replyAvailability(context, channel))
}

/** Whether the text of a reply sent on a channel can be changed: where the platform has it, while replies are available. */
export function replyEditAvailability(context: EngineContext, channel: AvailabilityChannel): ReplyAvailability {
  const adapter = context.adapters.get(channel.platform)
  if (!channel.providerAppId || !adapter?.editReply || adapter.editsReplies?.(channel.kind) === false) return { available: false, reason: 'not_supported' }
  return replyAvailability(context, channel)
}

/** Whether the account can like comments on a channel: where the platform has it, while it can reply, and with the like's own permission where there is one. */
export function likeAvailability(context: EngineContext, channel: AvailabilityChannel): ReplyAvailability {
  const adapter = context.adapters.get(channel.platform)
  if (!adapter?.likeComment || !adapter.likesComments?.(channel.kind)) return { available: false, reason: 'not_supported' }
  const replying = replyAvailability(context, channel)
  const permission = adapter.likePermission?.(channel.kind)
  if (!replying.available || !permission) return replying
  const granted = channel.grantedScopes?.includes(permission) && !channel.refusedScopes.includes(permission)
  return granted ? replying : { available: false, reason: 'missing_permission', permission: permissionName(permission) }
}

/** Permissions by what they are missing for. */
export interface MissingReads { statistics?: string[], comments?: string[] }

/**
 * What a login is known to have left out of what reading takes; null when
 * nothing is. Unknown scopes count as granted: a read that finds nothing then
 * says why itself. `asked`: what the provider app asks for at a login
 * (`askedScopes`). A permission it does not ask for is not named, since
 * connecting again would not bring it.
 */
export function missingReads(context: EngineContext, channel: AvailabilityChannel, asked: readonly string[]): MissingReads | null {
  const { grantedScopes } = channel
  if (channel.status !== 'active' || !channel.providerAppId || !grantedScopes?.length) return null
  const needed = context.adapters.get(channel.platform)?.readPermissions?.(channel.kind) ?? {}
  const lacks = (scopes: readonly string[] = []) => scopes.filter(scope => asked.includes(scope) && !grantedScopes.includes(scope)).map(permissionName)
  const statistics = lacks(needed.statistics)
  const comments = lacks(needed.comments)
  return statistics.length || comments.length ? { ...(statistics.length ? { statistics } : {}), ...(comments.length ? { comments } : {}) } : null
}

/** Whether people can answer a mention of this kind on a channel (src/mention-answers.ts). */
export function mentionAnswerAvailability(context: EngineContext, channel: AvailabilityChannel, mention: MentionKind): ReplyAvailability {
  const adapter = context.adapters.get(channel.platform)
  const rules = channel.providerAppId && adapter?.answerMention ? adapter.mentionAnswerRules?.(channel.kind, mention) ?? null : null
  return availability(channel, rules, [adapter?.messageRules?.(channel.kind)?.permission, adapter?.likePermission?.(channel.kind), adapter?.deletePermission?.(channel.kind)])
}

/** Whether an answer to a mention of this kind can be deleted from here: where the platform has it, while mentions can be answered. */
export function mentionAnswerDeletion(context: EngineContext, channel: AvailabilityChannel, mention: MentionKind): ReplyAvailability {
  if (!context.adapters.get(channel.platform)?.deleteMentionAnswer) return { available: false, reason: 'not_supported' }
  return deletion(context, channel, mentionAnswerAvailability(context, channel, mention))
}

/** Whether people can repost a mention of this kind on a channel (src/mention-reposts.ts). */
export function mentionRepostAvailability(context: EngineContext, channel: AvailabilityChannel, mention: MentionKind): { available: true } | Extract<ReplyAvailability, { available: false }> {
  const adapter = context.adapters.get(channel.platform)
  const permission = channel.providerAppId && adapter?.repostMention ? adapter.mentionRepostPermission?.(channel.kind, mention) ?? null : null
  const result = availability(channel, permission ? { permission, maxLength: 0 } : null,
    [adapter?.replyRules?.(channel.kind)?.permission, adapter?.messageRules?.(channel.kind)?.permission, adapter?.likePermission?.(channel.kind), adapter?.deletePermission?.(channel.kind)])
  return result.available ? { available: true } : result
}

/** Whether a repost of a mention of this kind can be taken back from here: where the platform has it, while mentions can be reposted. */
export function mentionRepostUndo(context: EngineContext, channel: AvailabilityChannel, mention: MentionKind) {
  if (!context.adapters.get(channel.platform)?.undoMentionRepost) return { available: false as const, reason: 'not_supported' as const }
  return mentionRepostAvailability(context, channel, mention)
}

/** The one direct message that can answer a comment: its longest text, how that counts, and for how many days after the comment it can be sent. */
export interface PrivateReplyRules { maxLength: number, unit: MessageRules['unit'], withinDays: number }

/** Whether a comment on a channel can be answered in private: where the platform has it, while direct messages can be sent. */
export function privateReplyAvailability(context: EngineContext, channel: AvailabilityChannel): PrivateReplyRules & { available: true } | Extract<ReplyAvailability, { available: false }> {
  const adapter = context.adapters.get(channel.platform)
  const rules = adapter?.messageRules?.(channel.kind)
  if (!rules?.privateReplyDays || !adapter?.replyPrivately) return { available: false, reason: 'not_supported' }
  const messaging = messageAvailability(context, channel)
  return messaging.available ? { available: true, maxLength: rules.maxLength, unit: rules.unit, withinDays: rules.privateReplyDays } : messaging
}

/** Whether direct messages can be sent on a channel. */
export function messageAvailability(context: EngineContext, channel: AvailabilityChannel): MessageAvailability {
  const adapter = context.adapters.get(channel.platform)
  // A linked WhatsApp account has no provider app.
  const connected = channel.providerAppId || channel.browserAccountId || channel.kind === 'whatsapp_linked'
  const rules = connected && adapter?.sendMessage ? adapter.messageRules?.(channel.kind) ?? null : null
  const result = availability(channel, rules, [adapter?.replyRules?.(channel.kind)?.permission, adapter?.likePermission?.(channel.kind)])
  // Where the platform fetches a file from its public link, there is none to send without one.
  if (!result.available) return result
  const sendsFiles = rules?.fileBytes || context.publicMedia
  return { ...result, ...(rules?.photo && sendsFiles ? { photo: rules.photo } : {}), ...(rules?.video && sendsFiles ? { video: rules.video } : {}), ...(rules?.audio && sendsFiles ? { audio: rules.audio } : {}), ...(rules?.document && sendsFiles ? { document: rules.document } : {}), ...(rules?.reactions && adapter?.reactToMessage ? { reactions: messageReactions } : {}),
    ...(rules?.deletes && adapter?.deleteMessage ? { deletes: true as const } : {}), ...(rules?.editMinutes && adapter?.editMessage ? { editMinutes: rules.editMinutes } : {}), ...(rules?.blocks && adapter?.blockPerson ? { blocks: true as const } : {}), ...(rules?.quotes ? { quotes: true as const } : {}) }
}
