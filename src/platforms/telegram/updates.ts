import { z } from 'zod'
import type { MessageAttachment, PollResults } from '../../db/schema.js'
import { clipText } from '../activity.js'
import { contactsAttachment, placeAttachment } from '../message-labels.js'
import { emojiOf, type PlatformPostType } from '../types.js'

// What a bot is told (`getUpdates`, https://core.telegram.org/bots/api#update).
// Telegram has no way to read a channel, its comments or a chat back: an
// update is the only copy the engine gets. Everything in it is untrusted
// third-party content, and one that does not parse is left out.

/** Reactions are only told to a bot that names them. */
export const allowedUpdates = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member', 'message_reaction', 'message_reaction_count', 'poll'] as const

const maxTextLength = 5_000
const maxNameLength = 200
/** `getFile` hands over no larger file. */
export const maxDownloadBytes = 20 * 1024 * 1024
export const fileIdPattern = /^[\w-]{10,300}$/

const id = z.number().int()
const optionalText = z.string().max(100_000).optional().catch(undefined)
const fileSchema = z.looseObject({ file_id: z.string(), file_size: z.number().optional().catch(undefined), mime_type: optionalText, file_name: optionalText })
const file = fileSchema.optional().catch(undefined)
const userSchema = z.looseObject({ id, is_bot: z.boolean().optional(), first_name: optionalText, last_name: optionalText, username: optionalText })
export const chatSchema = z.looseObject({ id, type: z.string(), title: optionalText, username: optionalText, is_direct_messages: z.boolean().optional() })
/** A chat asked for by name: the messages people write to a channel are a chat of their own, which names the channel. */
export const directChatSchema = z.looseObject({ parent_chat: z.looseObject({ id }).optional() })
const pollSchema = z.looseObject({ id: z.string().min(1).max(200), question: optionalText, options: z.array(z.looseObject({ text: z.string(), voter_count: z.number().int().nonnegative() })).max(50),
  total_voter_count: z.number().int().nonnegative(), close_date: z.number().optional().catch(undefined) })

const base = {
  message_id: id, date: z.number(), chat: chatSchema, from: userSchema.optional().catch(undefined), sender_chat: chatSchema.optional().catch(undefined),
  message_thread_id: id.optional().catch(undefined), is_automatic_forward: z.boolean().optional().catch(undefined),
  forward_origin: z.looseObject({ type: z.string(), chat: chatSchema.optional(), message_id: id.optional() }).optional().catch(undefined),
  media_group_id: z.string().max(200).optional().catch(undefined), text: optionalText, caption: optionalText,
  photo: z.array(fileSchema).optional().catch(undefined), video: file, animation: file, video_note: file, audio: file, voice: file, document: file,
  sticker: fileSchema.extend({ emoji: optionalText }).optional().catch(undefined),
  location: z.looseObject({ latitude: z.number(), longitude: z.number() }).optional().catch(undefined),
  venue: z.looseObject({ title: optionalText, address: optionalText, location: z.looseObject({ latitude: z.number(), longitude: z.number() }).optional().catch(undefined) }).optional().catch(undefined),
  contact: z.looseObject({ first_name: optionalText, last_name: optionalText, phone_number: optionalText }).optional().catch(undefined),
  poll: pollSchema.optional().catch(undefined),
  direct_messages_topic: z.looseObject({ topic_id: id, user: userSchema.optional() }).optional().catch(undefined),
}
const contentSchema = z.looseObject(base)
export const messageSchema = contentSchema.extend({ reply_to_message: contentSchema.optional().catch(undefined) })
export type TelegramMessage = z.infer<typeof messageSchema>
type Content = z.infer<typeof contentSchema>

const reactionSchema = z.looseObject({ type: z.string(), emoji: optionalText })
export const updateSchema = z.looseObject({
  update_id: id,
  message: messageSchema.optional().catch(undefined), edited_message: messageSchema.optional().catch(undefined),
  channel_post: messageSchema.optional().catch(undefined), edited_channel_post: messageSchema.optional().catch(undefined),
  my_chat_member: z.looseObject({ chat: chatSchema, new_chat_member: z.looseObject({ status: z.string() }) }).optional().catch(undefined),
  message_reaction: z.looseObject({ chat: chatSchema, message_id: id, user: userSchema.optional(), new_reaction: z.array(reactionSchema) }).optional().catch(undefined),
  message_reaction_count: z.looseObject({ chat: chatSchema, message_id: id, reactions: z.array(z.looseObject({ total_count: z.number().int().nonnegative() })) }).optional().catch(undefined),
  poll: pollSchema.optional().catch(undefined),
})
export type TelegramUpdate = z.infer<typeof updateSchema>

const clip = (value: string | undefined, length: number) => value ? Array.from(value).slice(0, length).join('').trim() || null : null
export const at = (seconds: number) => new Date(seconds * 1_000)

/** A message's ID holds only inside its chat, so the engine's names both. */
export const messageKey = (chatId: number | string, messageId: number | string) => `${chatId}:${messageId}`
export function messagePlace(key: string) {
  const match = /^(-?\d{1,20}):(\d{1,15})$/.exec(key)
  return match ? { chatId: Number(match[1]), messageId: Number(match[2]) } : null
}

/** A post's page: by the channel's public name, or for its members alone. */
export function postUrl(chat: { id: number, username?: string | undefined }, messageId: number) {
  return chat.username && /^\w{1,64}$/.test(chat.username) ? `https://t.me/${chat.username}/${messageId}` : `https://t.me/c/${String(chat.id).replace(/^-100/, '')}/${messageId}`
}

/** What a message is besides words that the engine does not read: a person looks at it in Telegram. */
const unread = ['story', 'dice', 'paid_media', 'checklist', 'game', 'invoice', 'giveaway', 'giveaway_winners', 'poll', 'live_photo'] as const

/**
 * A message's text (or a file's caption) and its files, by the ID the bot
 * reads them with; null for one that says nothing (somebody joined, a message
 * was pinned). Any attachment leaves the answer to a person.
 */
export function contentOf(message: Content): { text: string, attachments: MessageAttachment[] } | null {
  const text = clip(message.text ?? message.caption, maxTextLength) ?? ''
  const media = (type: string, value: z.infer<typeof fileSchema>, name = value.file_name): MessageAttachment => {
    const mimeType = value.mime_type && /^[\w.+-]+\/[\w.+-]+$/.test(value.mime_type) ? value.mime_type : undefined
    const label = clip(name, maxNameLength)
    const readable = fileIdPattern.test(value.file_id) && (value.file_size ?? 0) <= maxDownloadBytes
    return { type, ...(label ? { name: label } : {}), ...(readable ? { mediaId: value.file_id } : {}), ...(mimeType ? { mimeType } : {}) }
  }
  const attachments: MessageAttachment[] = []
  // The sizes of one photo, the largest last.
  const photo = message.photo?.at(-1)
  if (photo) attachments.push({ mimeType: 'image/jpeg', ...media('image', photo) })
  else if (message.animation) attachments.push(media('video', message.animation))
  else if (message.video ?? message.video_note) attachments.push(media('video', (message.video ?? message.video_note)!))
  else if (message.audio ?? message.voice) attachments.push(media('audio', (message.audio ?? message.voice)!))
  else if (message.document) attachments.push(media('file', message.document))
  else if (message.sticker) attachments.push(media('sticker', message.sticker, message.sticker.emoji))
  else if (message.venue) attachments.push(placeAttachment({ name: message.venue.title, address: message.venue.address, ...message.venue.location }))
  else if (message.location) attachments.push(placeAttachment(message.location))
  else if (message.contact) attachments.push(contactsAttachment([{ name: [message.contact.first_name, message.contact.last_name].filter(Boolean).join(' '), phones: [message.contact.phone_number] }]))
  else if (unread.some(kind => kind in message)) attachments.push({ type: 'unsupported' })
  return text || attachments.length ? { text, attachments } : null
}

export function postTypeOf(message: Content): PlatformPostType {
  if (message.media_group_id) return 'carousel'
  if (message.photo) return 'image'
  if (message.video ?? message.animation ?? message.video_note) return 'video'
  return message.text ? 'text' : 'other'
}

/** A channel's post, as the engine keeps it. */
export interface TelegramPost {
  messageId: number
  mediaGroupId: string | null
  type: PlatformPostType
  text: string | null
  url: string
  publishedAt: Date
  pollId: string | null
}

export function postOf(message: Content, chat: { id: number, username?: string | undefined } = message.chat, messageId = message.message_id): TelegramPost {
  return { messageId, mediaGroupId: message.media_group_id ?? null, type: postTypeOf(message), text: clipText(message.text ?? message.caption ?? message.poll?.question), url: postUrl(chat, messageId),
    publishedAt: at(message.date), pollId: message.poll?.id ?? null }
}

/** A person's name as Telegram shows it. */
const personName = (user: z.infer<typeof userSchema> | undefined) => clip([user?.first_name, user?.last_name].filter(Boolean).join(' '), maxNameLength)

/**
 * Who wrote in the channel's discussion group. Someone writing as a chat has
 * no name of their own: as the channel, or as the group itself (an
 * administrator who stays anonymous), it is the brand.
 */
export function authorOf(message: TelegramMessage, channelId: string) {
  const as = message.sender_chat
  if (as) return { name: clip(as.title, maxNameLength), handle: as.username ?? null, fromChannel: String(as.id) === channelId || as.id === message.chat.id }
  return { name: personName(message.from), handle: message.from?.username ?? null, fromChannel: false }
}

/** The person of a private chat with the bot, or of the channel's own direct messages, and how they are written to; null for a message of any other chat. */
export function correspondentOf(message: TelegramMessage) {
  const { chat, direct_messages_topic: topic } = message
  if (chat.type === 'private') return { userId: String(chat.id), name: personName(message.from), username: message.from?.username ?? null, fromMe: message.from?.id !== chat.id }
  if (!chat.is_direct_messages || !topic) return null
  // Whoever is not the person the topic belongs to answers for the channel.
  const fromMe = message.from?.id !== (topic.user?.id ?? topic.topic_id)
  return { userId: `${chat.id}/${topic.topic_id}`, name: personName(topic.user), username: topic.user?.username ?? null, fromMe }
}

/** Where a message to a correspondent goes. */
export function recipientOf(userId: string): { chat_id: number, direct_messages_topic_id?: number } | null {
  const match = /^(-?\d{1,20})(?:\/(\d{1,20}))?$/.exec(userId)
  return match ? { chat_id: Number(match[1]), ...(match[2] ? { direct_messages_topic_id: Number(match[2]) } : {}) } : null
}

/** The emoji a person put on a message; null when they took it away, or it is none an app shows (a custom one). */
export const reactionOf = (reactions: Array<z.infer<typeof reactionSchema>>) => emojiOf(reactions.find(reaction => reaction.type === 'emoji')?.emoji)

export function pollOf(poll: z.infer<typeof pollSchema>): PollResults {
  const total = poll.options.reduce((sum, option) => sum + option.voter_count, 0)
  return { options: poll.options.map(option => ({ text: option.text, share: total ? Math.round(option.voter_count / total * 10_000) / 10_000 : 0 })),
    votes: poll.total_voter_count, closesAt: poll.close_date ? at(poll.close_date).toISOString() : null }
}
