import { z } from 'zod'
import type { MessageAttachment, MessagingPlatform } from '../../db/schema.js'
import { pickOwnReply } from '../reply-match.js'
import type {
  ChannelTarget, ConversationsResult, FindMessageInput, FindReplyOutcome, MediaDownloadInput, MediaDownloadResult, MessageParticipant, MessageReactionInput, MessageReactionOutcome, MessageVideoRules, PhotoRules, PlatformMessage, PrivateReplyInput, ReplyOutcome, SendMessageInput, SendMessageOutcome,
} from '../types.js'
import { emojiOf } from '../types.js'
import { GraphError, type GraphCall, type GraphClient } from './graph.js'
import { downloadSigned, isMessageMedia } from './media.js'
import { classifyReply } from './replies.js'

/** The newest page of conversations read in one sync, and the messages read from each. */
export const conversationsPageSize = 25
export const conversationMessagesLimit = 20

/** What Instagram documents for a photo in a message; Messenger documents no limit where it can be read, so the same holds there. */
export const metaMessagePhoto: PhotoRules = { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 8 * 1024 * 1024 }
/** The same for a video, of which Meta names no codec. */
export const metaMessageVideo: MessageVideoRules = { mimeTypes: ['video/mp4'], maxBytes: 25 * 1024 * 1024 }
/** Instagram takes PDFs up to 25 MB; for Messenger no document names a limit, so the same holds there. */
export const metaMessageDocument: PhotoRules = { mimeTypes: ['application/pdf'], maxBytes: 25 * 1024 * 1024 }
/** Instagram takes AAC, M4A, WAV and MP4 sounds up to 25 MB; Messenger takes sounds, of which no document names types or a limit. */
export const metaMessageAudio: PhotoRules = { mimeTypes: ['audio/mp4'], maxBytes: 25 * 1024 * 1024 }

const maxNameLength = 200
const maxTextLength = 5_000
const maxAttachments = 20

const paging = z.object({ cursors: z.object({ after: z.string().max(1_000).optional() }).optional(), next: z.string().optional() }).optional()
// Messenger participants carry a name (and an email, never read); Instagram ones a username.
const participantSchema = z.object({ id: z.string().min(1).max(200), name: z.string().optional(), username: z.string().optional() })
const conversationsSchema = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(400),
    updated_time: z.string().max(40),
    participants: z.object({ data: z.array(participantSchema).max(50) }).optional(),
  })).max(100),
  paging,
})
const attachmentSchema = z.object({
  mime_type: z.string().max(200).optional(),
  name: z.string().optional(),
  // Their addresses are signed and short-lived: never kept, asked for again when a person opens the file.
  image_data: z.unknown().optional(),
  video_data: z.unknown().optional(),
  file_url: z.unknown().optional(),
})
type Attachment = z.infer<typeof attachmentSchema>
const messageAttachmentsSchema = z.object({ attachments: z.object({ data: z.array(attachmentSchema).max(100) }).optional(), shares: z.unknown().optional(), story: z.unknown().optional() })
const messagesSchema = z.object({
  messages: z.object({
    data: z.array(z.object({
      id: z.string().min(1).max(400),
      created_time: z.string().max(40),
      // Only compared with the channel's own account; never stored.
      from: z.object({ id: z.string().max(200).optional(), username: z.string().max(200).optional() }).optional(),
      message: z.string().optional(),
      attachments: z.object({ data: z.array(attachmentSchema).max(100) }).optional(),
      shares: z.unknown().optional(),
      story: z.unknown().optional(),
      reactions: z.unknown().optional(),
    })).max(100),
    paging,
  }).optional(),
})
const sentSchema = z.object({ recipient_id: z.string().max(200).optional(), message_id: z.string().min(1).max(400) })

/** A conversation ID that can go in a Graph path; others are left out of the sync. */
const pathSafeId = /^[A-Za-z0-9_.-]{1,400}$/

const clip = (value: string | undefined, length: number) => value === undefined ? null : Array.from(value).slice(0, length).join('') || null

function date(value: string) {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : new Date(parsed)
}

/** Whether a message or participant is the channel's own account: its ID, or the Instagram username the channel is named by. */
function ownAccount(value: { id?: string | undefined, username?: string | undefined } | undefined, channel: ChannelTarget) {
  if (!value) return false
  if (value.id !== undefined && value.id === channel.externalId) return true
  return Boolean(channel.handle && value.username && value.username.toLowerCase() === channel.handle.toLowerCase())
}

/** Where Meta says the attachment's file is now, or null. */
function attachmentAddress(value: Attachment): string | null {
  const urls = [value.image_data, value.video_data].map(data => data && typeof data === 'object' && 'url' in data ? data.url : null)
  return [...urls, value.file_url].find(isAddress) ?? null
}

/** The `mediaId` of an attachment whose file is read through its message. */
const inMessage = 'message'
/** The same for the story an Instagram message is about, and for a post shared in one. */
const inStory = 'story'
const inShare = 'share'

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isAddress = (value: unknown): value is string => typeof value === 'string' && URL.canParse(value) && value.startsWith('https://')

/** The objects that carry a link or an ID, in the value itself or up to three levels down (`data`, a list, a name). */
function linked(value: unknown, depth = 3): Array<Record<string, unknown>> {
  if (!isObject(value)) return []
  if (!Array.isArray(value) && ('link' in value || 'id' in value)) return [value]
  return depth > 0 ? Object.values(value).slice(0, maxAttachments).flatMap(item => linked(item, depth - 1)) : []
}

/**
 * The story an Instagram message answers or names the account in: its address,
 * null when Meta gives none (a story is gone after a day), undefined for a
 * message about no story. Meta's reference names the link and the ID without
 * showing where in `story` they are, so they are looked for.
 */
export function storyAddress(value: unknown): string | null | undefined {
  const stories = linked(value)
  return stories.length ? stories.map(story => story.link).find(isAddress) ?? null : undefined
}

/** Its attachments, or the posts shared in it when it has none, then the story it is about. */
function attachmentsOf(message: { attachments?: { data: Attachment[] } | undefined, shares?: unknown, story?: unknown }): MessageAttachment[] {
  const files = (message.attachments?.data ?? []).map(attachmentOf)
  const shares = files.length ? [] : linked(message.shares).map((share): MessageAttachment => {
    const name = clip(typeof share.name === 'string' ? share.name : undefined, maxNameLength)
    // The address may be the post's page, which is no file.
    return { type: 'share', ...(name ? { name } : {}), ...(isAddress(share.link) && isMessageMedia(share.link) ? { mediaId: inShare } : {}) }
  })
  const story = storyAddress(message.story)
  const attachments = [...files, ...shares].slice(0, story === undefined ? maxAttachments : maxAttachments - 1)
  return story === undefined ? attachments : [...attachments, { type: 'story', ...(story ? { mediaId: inStory } : {}) }]
}

/** A received attachment as stored: its kind and file name, never its URL; `mediaId` when its file can be asked for. */
export function attachmentOf(value: Attachment): MessageAttachment {
  const mime = value.mime_type ?? ''
  const type = mime.startsWith('image/') || value.image_data !== undefined ? 'image'
    : mime.startsWith('video/') || value.video_data !== undefined ? 'video'
      : mime.startsWith('audio/') ? 'audio'
        : mime || value.file_url !== undefined ? 'file' : 'other'
  const name = clip(value.name, maxNameLength)
  return { type, ...(name ? { name } : {}), ...(attachmentAddress(value) ? { mediaId: inMessage } : {}) }
}

/**
 * The file of a message's attachment or of a post shared in it, by its place in
 * the message, or of the story the message is about. The message is read again
 * for a fresh address. Meta answers for a conversation's 20 newest messages
 * only; an older one reads as deleted.
 */
export async function downloadAttachment(graph: GraphClient, call: GraphCall, fetcher: typeof fetch, input: MediaDownloadInput): Promise<MediaDownloadResult> {
  const field = { [inMessage]: 'attachments', [inShare]: sharesField, [inStory]: 'story' }[input.mediaId]
  if (!field || input.index === undefined || !input.messageExternalId || !pathSafeId.test(input.messageExternalId)) return { kind: 'unavailable', reason: 'gone' }
  let message: z.infer<typeof messageAttachmentsSchema>
  try {
    message = messageAttachmentsSchema.parse(await graph.request('GET', `/${input.messageExternalId}`, { ...call, query: { fields: field } }))
  } catch (error) {
    if (error instanceof GraphError && error.failure.kind === 'http') {
      const code = error.failure.code ?? 0
      if (code === 3 || code === 10 || code === 190 || (code >= 200 && code <= 299)) return { kind: 'unavailable', reason: 'refused' }
      if (error.failure.status === 404 || code === 100) return { kind: 'unavailable', reason: 'gone' }
    }
    throw error
  }
  const attachment = message.attachments?.data[input.index]
  const shared = input.mediaId === inShare ? linked(message.shares)[input.index]?.link : null
  const address = input.mediaId === inStory ? storyAddress(message.story) : isAddress(shared) ? shared : attachment && attachmentAddress(attachment)
  if (!address) return { kind: 'unavailable', reason: 'gone' }
  return downloadSigned(fetcher, address, { maxBytes: input.maxBytes, mimeType: attachment?.mime_type })
}

/**
 * Why Meta refused a read: a permission it names or implies (10, 200-299),
 * messaging the app cannot use (3), or an account whose messages cannot be
 * listed at all (100, for example Instagram's "allow access to messages" turned
 * off). The read's parameters are fixed, so 100 is not a request to fix by retrying.
 */
function readRefusal(error: unknown, permission: string) {
  if (!(error instanceof GraphError) || error.failure.kind !== 'http') return null
  const code = error.failure.code ?? 0
  if (code === 10 || code === 3 || (code >= 200 && code <= 299)) return `Reading messages needs the ${permission} permission; connect the channel again to grant it.`
  if (code === 100) {
    return `Meta does not list this account's conversations (${error.failure.message}). Check that the account allows access to messages and has the ${permission} permission, then connect the channel again.`
  }
  return null
}

/**
 * The newest conversations of a Page (`GET /{page-id}/conversations`) or an
 * Instagram account (`GET /me/conversations` with the Page token, or on
 * graph.instagram.com with Instagram's login). One page, newest first.
 */
export async function readConversations(graph: GraphClient, call: GraphCall, input: { path: string, platform: MessagingPlatform, channel: ChannelTarget,
  permission: string }): Promise<ConversationsResult> {
  let result: z.infer<typeof conversationsSchema>
  try {
    result = conversationsSchema.parse(await graph.request('GET', input.path, { ...call, query: {
      platform: input.platform, fields: 'id,updated_time,participants', limit: String(conversationsPageSize),
    } }))
  } catch (error) {
    const reason = readRefusal(error, input.permission)
    if (reason) return { kind: 'unavailable', reason }
    throw error
  }
  return { kind: 'ok', conversations: result.data.flatMap(conversation => {
    const updatedAt = date(conversation.updated_time)
    if (!updatedAt || !pathSafeId.test(conversation.id)) return []
    const other = conversation.participants?.data.find(value => !ownAccount(value, input.channel))
    const participant: MessageParticipant | null = other
      ? { externalId: other.id, name: clip(other.name, maxNameLength), username: clip(other.username, maxNameLength) } : null
    return [{ externalId: conversation.id, updatedAt, participant }]
  }) }
}

/** Meta names some reactions by a word in its webhooks, and shows the emoji in what is read. */
const reactionWords: Record<string, string> = { love: '❤️', smile: '😆', wow: '😮', sad: '😢', angry: '😠', like: '👍', dislike: '👎' }
const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : isObject(value) && Array.isArray(value.data) ? value.data : value === undefined ? [] : [value]
const textOf = (value: unknown) => typeof value === 'string' ? value : undefined

/**
 * The emoji the person put on a message; null for none. Meta's reference lists
 * the reactions under `data` and shows them without it: both are read. One
 * that does not say whose it is counts for nobody.
 */
export function personReaction(value: unknown, channel: ChannelTarget): string | null {
  for (const item of listOf(value).slice(0, maxAttachments)) {
    if (!isObject(item)) continue
    const person = listOf(item.users).some(user => isObject(user) && (user.id !== undefined || user.username !== undefined) && !ownAccount({ id: textOf(user.id), username: textOf(user.username) }, channel))
    const emoji = person ? emojiOf(item.emoji) ?? emojiOf(item.reaction) ?? reactionWords[textOf(item.reaction) ?? ''] : null
    if (emoji) return emoji
  }
  return null
}

const sharesField = 'shares{link,name}'
/** What is asked for beside the message itself: everything first, then less. Only Instagram's messages can be about a story. */
const extraFields = { instagram: [`,reactions,story,${sharesField}`, `,story,${sharesField}`, ',story', ''], page: [',reactions', ''] }
/** How far down that list Meta gave an answer after refusing what comes before. */
const extraLevel = new WeakMap<GraphClient, { instagram: number, page: number }>()

/** The newest 20 messages of a conversation, newest first. Instagram answers for those only; older ones read as deleted. */
export async function readConversationMessages(graph: GraphClient, call: GraphCall, input: { conversationExternalId: string, channel: ChannelTarget }):
Promise<PlatformMessage[]> {
  if (!pathSafeId.test(input.conversationExternalId)) throw new Error('Unexpected conversation ID')
  const read = async (fields: string) => messagesSchema.parse(await graph.request('GET', `/${input.conversationExternalId}`, { ...call, query: {
    fields: `messages.limit(${conversationMessagesLimit}){${fields}}`,
  } }))
  const kind = input.channel.kind === 'instagram_account' ? 'instagram' : 'page'
  const extra = extraFields[kind]
  let level = extraLevel.get(graph)?.[kind] ?? 0
  let result: z.infer<typeof messagesSchema> | undefined
  while (!result) {
    try {
      result = await read(`id,created_time,from,to,message,attachments${extra[level]}`)
    } catch (error) {
      if (level === extra.length - 1 || !(error instanceof GraphError) || error.failure.kind !== 'http' || error.failure.code !== 100) throw error
      // These fields are extra: messages are read without them rather than not at all.
      level++
    }
  }
  // What was refused is not asked for again until the engine starts anew.
  extraLevel.set(graph, { instagram: 0, page: 0, ...extraLevel.get(graph), [kind]: level })
  const asked = extra[level]!.includes('reactions')
  return (result.messages?.data ?? []).flatMap(message => {
    const sentAt = date(message.created_time)
    if (!sentAt) return []
    return [{ externalId: message.id, fromChannel: ownAccount(message.from, input.channel), text: clip(message.message, maxTextLength) ?? '',
      attachments: attachmentsOf(message), sentAt, ...(asked ? { personReaction: personReaction(message.reactions, input.channel) } : {}) }]
  })
}

/**
 * Classifies a failed send. Only a request that may have reached Meta
 * without a readable answer is uncertain. Outside the 24-hour window Meta
 * answers code 10 with subcode 2018278 (Messenger) or 2534022 (Instagram).
 */
export function classifyMessage(error: unknown, permission: string): SendMessageOutcome {
  if (error instanceof GraphError && error.failure.kind === 'http') {
    const { code, subcode, status, message } = error.failure
    const detail = `HTTP ${status} code ${code ?? 0}${subcode ? `/${subcode}` : ''}: ${message}`
    if (code === 10 && (subcode === 2018278 || subcode === 2534022)) return { kind: 'failed', retryable: false, code: 'outside_window', detail }
    // 551: "This person isn't available right now"; 100/2018001: no matching user.
    if (code === 551 || (code === 100 && subcode === 2018001)) return { kind: 'failed', retryable: false, code: 'recipient_unavailable', detail }
  }
  const outcome = classifyReply(error, permission)
  if (outcome.kind !== 'failed') return outcome.kind === 'sent' ? { kind: 'sent', externalId: outcome.externalId } : outcome
  // Reply codes name a comment; here the refusal concerns the person or the conversation.
  if (outcome.code === 'reply_not_allowed') return { ...outcome, code: 'message_not_allowed' }
  if (outcome.code === 'comment_gone') return { ...outcome, code: 'recipient_unavailable' }
  return outcome
}

/**
 * One text message, or one photo, video, sound or PDF by its link: `POST /{page-id}/messages` or
 * `/me/messages`, answering within the person's window (`RESPONSE`); `reply_to`
 * names the message a text quotes. Meta
 * fetches the file itself; a link it could not use is a definite refusal.
 */
export async function sendDirectMessage(graph: GraphClient, call: GraphCall, input: { path: string, recipientExternalId: string, text: string, photoUrl?: string | undefined, videoUrl?: string | undefined, audioUrl?: string | undefined, document?: SendMessageInput['document'],
  quotedExternalId?: string | undefined, permission: string }): Promise<SendMessageOutcome> {
  const url = input.photoUrl ?? input.videoUrl ?? input.audioUrl ?? input.document?.url
  const kind = input.videoUrl ? 'video' : input.audioUrl ? 'audio' : input.document ? 'document' : 'photo'
  const message = url ? { attachment: { type: { photo: 'image', video: 'video', audio: 'audio', document: 'file' }[kind], payload: { url } } } : { text: input.text }
  let sent: z.infer<typeof sentSchema>
  try {
    sent = sentSchema.parse(await graph.request('POST', input.path, { ...call,
      // Meta reads the whole file before it answers.
      ...(input.videoUrl || input.audioUrl || input.document ? { timeoutMs: graph.timeouts.upload } : {}), form: {
      recipient: JSON.stringify({ id: input.recipientExternalId }), messaging_type: 'RESPONSE', message: JSON.stringify(message),
      ...(input.quotedExternalId ? { reply_to: JSON.stringify({ mid: input.quotedExternalId }) } : {}),
    } }))
  } catch (error) {
    const outcome = classifyMessage(error, input.permission)
    return url && outcome.kind === 'failed' && outcome.code === 'rejected' ? { ...outcome, code: `${kind}_refused` } : outcome
  }
  return { kind: 'sent', externalId: sent.message_id }
}

/** Both platforms take one message per comment, within a week of it. */
export const privateReplyDays = 7

/**
 * Answers a comment with a direct message to whoever wrote it: the same call
 * as a message, addressed by the comment
 * (https://developers.facebook.com/docs/messenger-platform/discovery/private-replies,
 * https://developers.facebook.com/docs/messenger-platform/instagram/features/private-replies).
 * The person's window opens only once they answer.
 */
export async function sendPrivateReply(graph: GraphClient, call: GraphCall, input: PrivateReplyInput & { path: string, permission: string }): Promise<ReplyOutcome> {
  try {
    const sent = sentSchema.parse(await graph.request('POST', input.path, { ...call, deadlineInMs: input.deadlineInMs, form: {
      recipient: JSON.stringify({ comment_id: input.commentExternalId }), message: JSON.stringify({ text: input.text }),
    } }))
    return { kind: 'sent', externalId: sent.message_id }
  } catch (error) {
    // 10900: "Activity already replied to", from here or from the platform's own inbox.
    if (error instanceof GraphError && error.failure.kind === 'http' && error.failure.code === 10900) {
      return { kind: 'failed', retryable: false, code: 'already_replied_privately', detail: error.message }
    }
    return classifyMessage(error, input.permission)
  }
}

const reactedSchema = z.object({ recipient_id: z.string().max(200) })

/**
 * Reacts to a message, or takes the reaction away: `sender_action` `react`
 * or `unreact` on the same path as a message
 * (https://developers.facebook.com/docs/messenger-platform/send-messages/sender-actions).
 * It can be asked twice with the same end, so a lost answer is a failure to try again.
 */
export async function reactToDirectMessage(graph: GraphClient, call: GraphCall, input: MessageReactionInput & { path: string, permission: string }):
Promise<MessageReactionOutcome> {
  try {
    reactedSchema.parse(await graph.request('POST', input.path, { ...call, form: {
      recipient: JSON.stringify({ id: input.recipientExternalId }), sender_action: input.reaction ? 'react' : 'unreact',
      payload: JSON.stringify({ message_id: input.messageExternalId, ...(input.reaction ? { reaction: input.reaction } : {}) }),
    } }))
  } catch (error) {
    return reactionRefusal(classifyMessage(error, input.permission))
  }
  return { kind: 'done' }
}

/** A refused reaction, from the outcome a refused message has. */
export function reactionRefusal(outcome: SendMessageOutcome): MessageReactionOutcome {
  if (outcome.kind === 'failed') return outcome
  return { kind: 'failed', retryable: true, code: 'platform_error', detail: outcome.kind === 'uncertain' ? outcome.detail : 'Unexpected answer' }
}

/** The channel's own message with this text (or a photo, video, sound or document of its own) in the conversation's newest 20, for an uncertain send. */
export async function findDirectMessage(graph: GraphClient, call: GraphCall, input: FindMessageInput): Promise<FindReplyOutcome> {
  const messages = await readConversationMessages(graph, call, input)
  const candidates = input.file ? messages.filter(message => message.attachments.some(attachment => ['image', 'video', 'audio', 'file'].includes(attachment.type))) : messages
  return pickOwnReply(candidates.map(message => ({ id: message.externalId, text: message.text, createdAt: message.sentAt.getTime(), own: message.fromChannel })), input)
}
