import { z } from 'zod'
import type { ChannelKind, PollResults } from '../../db/schema.js'
import { EngineError, invalid } from '../../errors.js'
import { mediaFileBytes } from '../../media.js'
import { byteLimit } from '../meta/media.js'
import { checkFormat, firstCommentMaxLength, firstCommentSchema, formatsOf } from '../formats.js'
import { pickPost } from '../post-match.js'
import { checkVideo, h264, hevc, type VideoRules } from '../video.js'
import {
  ReauthRequired, type AccessExpiry, type AccountActivityInput, type AccountActivityResult, type AccountMetricsInput, type AccountMetricsResult, type ChannelLimits, type ChannelTarget, type ConnectedAccount,
  type DeleteMessageInput, type DeleteMessageOutcome, type EditMessageInput, type EditMessageOutcome, type DeletePostInput, type DeletePostOutcome, type DeleteReplyInput, type DeleteReplyOutcome, type EditPostInput, type EditPostOutcome, type MessageChangeOutcome,
  type EditReplyInput, type EditReplyOutcome, type FindReplyOutcome, type FirstCommentInput, type MediaDownloadInput, type MediaDownloadResult, type MediaFile, type MediaInfo, type MessageRules,
  type MetricsInput, type MetricsResult, type PlatformAdapter, type PlatformPost, type PlatformResponse, type PublishInput, type PublishOutcome, type ReconcileInput, type ReconcileOutcome, type ReplyInput,
  type ReplyOutcome, type ResolvedProviderApp, type ResponsesInput, type ResponsesResult, type SendMessageInput, type SendMessageOutcome,
} from '../types.js'
import { botIdOf, chatRefused, classify, guardRead, outOfChannel, refusedWith, TelegramClient, TelegramError, tokenEnded, type Refusal, type TelegramFile, type TelegramOptions } from './client.js'
import { chatSchema, directChatSchema, fileIdPattern, maxDownloadBytes, messageKey, messagePlace, messageSchema, postOf, recipientOf, type TelegramPost } from './updates.js'

// Telegram's Bot API is free and open to everyone: no app to register and no
// review. A channel is connected with a bot its owner makes (@BotFather) and
// adds to the channel as an administrator. The bot posts as the channel; it
// answers comments, and the people who write to it, under its own name.
// Limits below are the Bot API page's (10.5, read 2026-12-29).

/** What the bot may do where, found out when it is connected and whenever its rights change. */
export const postPermission = 'channel_posts'
/** The bot is an administrator of the channel's discussion group, which is where the comments are. */
export const discussionPermission = 'discussion_group'
export const messagePermission = 'bot_messages'

export const telegramMaxLength = 4_096
/** With a photo or a video the text is its caption. */
export const telegramCaptionMaxLength = 1_024
const maxMedia = 10
const maxPhotoBytes = 10 * 1024 * 1024
/** For one file, and for all the files of a post: they go in one request. */
const maxUploadBytes = 50 * 1024 * 1024
/** The page names no length and no codec beyond "MPEG4". */
const videoRules: VideoRules = { platform: 'Telegram', maxBytes: maxUploadBytes, maxMs: 24 * 60 * 60_000, videoCodecs: new Set([...h264, ...hevc]) }
export const telegramPoll = { minOptions: 2, maxOptions: 12, optionMaxLength: 100, questionMaxLength: 300 } as const
const pollProblem = `poll is ${telegramPoll.minOptions} to ${telegramPoll.maxOptions} different answers of 1 to ${telegramPoll.optionMaxLength} characters`
const maxResponsesPerRead = 300

const characters = (text: string) => Array.from(text).length
const pollSchema = z.array(z.string().trim().min(1).refine(option => characters(option) <= telegramPoll.optionMaxLength && !/\p{Cc}/u.test(option)))
  .min(telegramPoll.minOptions).max(telegramPoll.maxOptions).refine(options => new Set(options.map(option => option.toLowerCase())).size === options.length)
const settingsSchema = z.strictObject({ format: z.literal('post').optional(), firstComment: firstCommentSchema, notifySubscribers: z.boolean().optional(), poll: pollSchema.optional() })

const channelInfoSchema = chatSchema.extend({ linked_chat_id: z.number().int().optional(), description: z.string().max(5_000).optional().catch(undefined) })
const memberSchema = z.looseObject({ status: z.string(), can_post_messages: z.boolean().optional() })
const sentSchema = messageSchema

/** What the engine keeps of a Telegram channel, since Telegram tells each thing once and gives nothing back (src/telegram-store.ts). */
export interface TelegramStore {
  /** The newest posts known, newest first. */
  posts(channelId: string): Promise<PlatformPost[]>
  /** The comments known under a post, newest first. */
  comments(channelId: string, postIds: number[], limit: number): Promise<PlatformResponse[]>
  /** Where the comments of a post go: its copy in the discussion group. Null until Telegram told of it. */
  thread(channelId: string, postIds: number[]): Promise<{ chatId: string, messageId: number } | null>
  numbers(channelId: string, postIds: number[]): Promise<{ reactions: number, comments: number, poll: PollResults | null } | null>
  recordPost(channel: ChannelTarget, post: TelegramPost): Promise<void>
  recordComment(channel: ChannelTarget, postId: number, comment: PlatformResponse): Promise<void>
  editComment(channelId: string, externalId: string, text: string): Promise<void>
  forgetComment(channelId: string, externalId: string): Promise<void>
  /** A post that was deleted, with the comments under it. */
  forgetPost(channelId: string, postIds: number[]): Promise<void>
}

export interface TelegramAdapterOptions extends TelegramOptions {
  store?: TelegramStore
  /** Why the engine hears nothing from the channel's bot now, when it does not (src/telegram-updates.ts). */
  readerProblem?: (channelId: string) => string | null
  /** What was sent is out whatever becomes of its record. */
  onRecordFailed?: (channelId: string, error: unknown) => void
}

/** A post is named by its message; an album by all of them, the first being the one it is known by. */
export function postIds(externalId: string): number[] {
  return /^\d{1,15}(,\d{1,15}){0,9}$/.test(externalId) ? externalId.split(',').map(Number) : []
}

/** What the bot may do for a channel, as `grantedScopes`. */
export interface TelegramAccess { chat: z.infer<typeof channelInfoSchema>, scopes: string[] }

export class TelegramAdapter implements PlatformAdapter {
  readonly platform = 'telegram' as const
  readonly client: TelegramClient

  constructor(private readonly options: TelegramAdapterOptions = {}) {
    this.client = new TelegramClient(options)
  }

  authorizeUrl(): string {
    throw invalid('unsupported_channel', 'Telegram channels are connected with a bot\'s token')
  }

  async finishConnect(): Promise<ConnectedAccount[]> {
    throw invalid('unsupported_channel', 'Telegram channels are connected with a bot\'s token')
  }

  /** The channel, and what the bot may do there and in its discussion group. Throws `ReauthRequired` when it can no longer post. */
  async access(token: string, channelRef: string): Promise<TelegramAccess> {
    return guardRead(async () => {
      const chat = channelInfoSchema.parse(await this.client.call(token, 'getChat', { json: { chat_id: channelRef } }))
      const member = memberSchema.parse(await this.client.call(token, 'getChatMember', { json: { chat_id: chat.id, user_id: Number(botIdOf(token)) } }))
      if (member.status !== 'administrator' || !member.can_post_messages) throw new ReauthRequired('The bot is not an administrator who can post in the channel')
      const scopes = [postPermission, messagePermission]
      if (chat.linked_chat_id !== undefined && await this.inDiscussion(token, chat.linked_chat_id)) scopes.push(discussionPermission)
      return { chat, scopes }
    })
  }

  /** Only an administrator is told of everything written in a group. */
  private async inDiscussion(token: string, groupId: number) {
    try {
      return memberSchema.parse(await this.client.call(token, 'getChatMember', { json: { chat_id: groupId, user_id: Number(botIdOf(token)) } })).status === 'administrator'
    } catch (error) {
      if (chatRefused(error)) return false
      throw error
    }
  }

  /** Whether a chat of direct messages is this channel's: the bot may be in others, each with its own. Null when Telegram refuses to say, as for a chat the bot was put out of. */
  async isDirectChatOf(token: string, chatId: number, channelId: string) {
    let told: unknown
    try {
      told = await this.client.call(token, 'getChat', { json: { chat_id: chatId } })
    } catch (error) {
      if (chatRefused(error)) return null
      throw error
    }
    return String(directChatSchema.parse(told).parent_chat?.id) === channelId
  }

  /** The bot is asked who it is, that nobody else receives its messages, and what it may do in the channel. */
  async connectChannel(input: { token: string, channel: string }): Promise<ConnectedAccount> {
    const { chat, scopes } = await this.access(input.token, input.channel).catch((error: unknown) => {
      if (error instanceof ReauthRequired) throw invalid('bot_not_admin', 'Add the bot to the channel as an administrator who can post messages')
      throw connectFailure(error)
    })
    if (chat.type !== 'channel') throw invalid('not_a_channel', 'This is a Telegram group or person, not a channel')
    return { kind: 'telegram_channel', externalId: String(chat.id), name: channelName(chat), token: input.token, tokenExpiresAt: null, parentExternalId: botIdOf(input.token),
      grantedScopes: scopes, access: noEnd }
  }

  /** Refuses a token that is no bot's, and a bot whose messages go to a program of somebody else's. */
  async checkBot(token: string) {
    try {
      const me = z.looseObject({ id: z.number().int(), is_bot: z.literal(true), username: z.string().max(100) }).parse(await this.client.call(token, 'getMe'))
      const { url } = z.looseObject({ url: z.string() }).parse(await this.client.call(token, 'getWebhookInfo'))
      if (url) throw invalid('bot_in_use', 'Another program receives this bot\'s messages; make a new bot for OpenAgency')
      return { username: me.username }
    } catch (error) {
      throw connectFailure(error)
    }
  }

  async checkCredential(_app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }): Promise<AccessExpiry> {
    await this.access(input.token, input.channel.externalId)
    return noEnd
  }

  limits(): ChannelLimits {
    return { maxLength: telegramMaxLength, captionMaxLength: telegramCaptionMaxLength, maxMedia, firstCommentMaxLength, choosesNotification: true, poll: telegramPoll, ...formatsOf('telegram_channel') }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
    if (kind !== 'telegram_channel') throw invalid('unsupported_channel', 'Not a Telegram channel')
    checkFormat(kind, settings)
    const parsed = settingsSchema.safeParse(settings)
    if (!parsed.success) {
      if (parsed.error.issues.some(issue => issue.path[0] === 'poll')) throw invalid('invalid_settings', pollProblem)
      throw invalid('invalid_settings', 'Telegram takes no channel settings but format, firstComment, notifySubscribers and poll')
    }
    if (parsed.data.poll) {
      if (media.length) throw invalid('invalid_settings', 'A post with a poll takes no images or videos')
      if (content !== undefined && !content.trim()) throw invalid('invalid_settings', 'A poll needs the text it asks with')
      tooLong(content, telegramPoll.questionMaxLength, 'The question of a poll')
      return
    }
    if (!media.length) {
      if (content !== undefined && !content.trim()) throw invalid('empty_post', 'A Telegram post needs text, an image or a video')
      return
    }
    tooLong(content, telegramCaptionMaxLength, 'The text of a post with images or videos')
    if (media.length > maxMedia) throw invalid('too_many_media', `Telegram takes at most ${maxMedia} images and videos`)
    for (const file of media) {
      if (file.mimeType === 'video/mp4') checkVideo(file, videoRules)
      else checkPhoto(file)
    }
    if (media.reduce((sum, file) => sum + file.sizeBytes, 0) > maxUploadBytes) throw invalid('media_too_large', 'Telegram takes up to 50 MB of files with a post', { maxBytes: maxUploadBytes })
  }

  /** One request, files and all: nothing is visible before it, and an album comes out whole or not at all. */
  async publish(_app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome> {
    const { notifySubscribers, poll } = input.settings as z.infer<typeof settingsSchema>
    const to = { chat_id: input.channel.externalId, ...(notifySubscribers === false ? { disable_notification: true } : {}) }
    const files: Record<string, TelegramFile> = {}
    try {
      for (const [index, file] of input.media.entries()) files[`file${index}`] = { name: file.name, mimeType: file.mimeType, bytes: await mediaFileBytes(file) }
    } catch {
      return { kind: 'failed', retryable: true, code: 'media_unavailable', detail: 'A file could not be read' }
    }
    await input.beforeVisible?.()
    const [first, ...others] = input.media
    const caption = input.content.trim() ? { caption: input.content } : {}
    let sent: Array<z.infer<typeof sentSchema>>
    const beat = setInterval(() => void input.heartbeat?.().catch(() => undefined), 30_000)
    try {
      if (poll) sent = [sentSchema.parse(await this.client.call(input.token, 'sendPoll', { json: { ...to, question: input.content, options: poll.map(text => ({ text })) } }))]
      else if (!first) sent = [sentSchema.parse(await this.client.call(input.token, 'sendMessage', { json: { ...to, text: input.content } }))]
      else if (others.length) {
        const media = input.media.map((file, index) => ({ type: fileKind(file), media: `attach://file${index}`, ...shape(file), ...(index ? {} : caption) }))
        sent = z.array(sentSchema).min(1).parse(await this.client.call(input.token, 'sendMediaGroup', { json: { ...to, media }, files }))
      } else {
        const kind = fileKind(first)
        sent = [sentSchema.parse(await this.client.call(input.token, kind === 'video' ? 'sendVideo' : 'sendPhoto', { json: { ...to, ...caption, ...shape(first) }, files: { [kind]: files.file0! } }))]
      }
    } catch (error) {
      return channelRefusal(error)
    } finally {
      clearInterval(beat)
    }
    for (const message of sent) await this.record(input.channel, store => store.recordPost(input.channel, postOf(message)))
    return { kind: 'published', externalId: sent.map(message => message.message_id).join(','), url: postOf(sent[0]!).url }
  }

  private async record(channel: ChannelTarget, write: (store: TelegramStore) => Promise<void>) {
    try {
      if (this.options.store) await write(this.options.store)
    } catch (error) {
      this.options.onRecordFailed?.(channel.id, error)
    }
  }

  /**
   * Telegram cannot be asked what a channel holds. A channel with a discussion
   * group has every post copied there, which the bot is told of: that names
   * the post. Finding none proves nothing, so a person decides.
   */
  async reconcile(_app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome> {
    const posts = await this.options.store?.posts(input.channel.id) ?? []
    const found = pickPost(posts.map(post => ({ id: post.externalId, text: post.text, createdAt: post.publishedAt?.getTime() ?? null, ...(post.url ? { url: post.url } : {}) })), input)
    return found.kind === 'not_found' ? { kind: 'ambiguous', detail: 'Telegram does not say which posts a channel has; look in the channel' } : found
  }

  /** Telegram tells a bot no views and no shares; reactions and votes come as they change. */
  async metrics(_app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult> {
    const numbers = await this.options.store?.numbers(input.channel.id, postIds(input.externalId))
    return { values: numbers ? { likes: numbers.reactions, comments: numbers.comments } : {}, unavailable: ['views', 'shares', ...(numbers ? [] : ['likes' as const, 'comments' as const])],
      ...(input.poll && numbers?.poll ? { poll: numbers.poll } : {}) }
  }

  async accountMetrics(_app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult> {
    const followers = z.number().int().nonnegative().parse(await guardRead(() => this.client.call(input.token, 'getChatMemberCount', { json: { chat_id: input.channel.externalId } })))
    return { values: { followers }, unavailable: ['views'] }
  }

  async accountActivity(_app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult> {
    const chat = channelInfoSchema.parse(await guardRead(() => this.client.call(input.token, 'getChat', { json: { chat_id: input.channel.externalId } })))
    return { profile: { name: chat.title ?? null, username: chat.username ?? null, description: chat.description ?? null, website: null, category: null, pictureUrl: null },
      posts: await this.options.store?.posts(input.channel.id) ?? [] }
  }

  /** The comments the bot was told of; without any, why there may be none. */
  async responses(_app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult> {
    const responses = await this.options.store?.comments(input.channel.id, postIds(input.externalId), maxResponsesPerRead) ?? []
    const problem = this.options.readerProblem?.(input.channel.id)
    if (problem) return { kind: 'unavailable', reason: problem }
    if (responses.length) return { kind: 'ok', responses }
    const { chat, scopes } = await this.access(input.token, input.channel.externalId)
    if (chat.linked_chat_id === undefined) return { kind: 'unavailable', reason: 'The channel has no discussion group, so nobody can comment. Link one in the channel\'s settings on Telegram.' }
    if (!scopes.includes(discussionPermission)) return { kind: 'unavailable', reason: 'The bot is not an administrator of the channel\'s discussion group, so Telegram does not tell it the comments. Add it there.' }
    return { kind: 'ok', responses }
  }

  replyRules(kind: ChannelKind) {
    return kind === 'telegram_channel' ? { permission: discussionPermission, maxLength: telegramMaxLength, exactTarget: true } : null
  }

  async reply(_app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome> {
    const target = messagePlace(input.targetExternalId)
    if (!target) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Not a Telegram comment' }
    return this.sendComment(input, target, input.targetExternalId)
  }

  async firstComment(_app: ResolvedProviderApp | null, input: FirstCommentInput): Promise<ReplyOutcome> {
    const thread = await this.options.store?.thread(input.channel.id, postIds(input.postExternalId))
    // Telegram copies the post to the discussion group a moment later, and tells the bot then.
    if (!thread) return { kind: 'failed', retryable: true, code: 'post_not_ready', detail: 'The post has no place for comments yet: the channel needs a discussion group with the bot as its administrator' }
    return this.sendComment(input, { chatId: Number(thread.chatId), messageId: thread.messageId }, null)
  }

  private async sendComment(input: { channel: ChannelTarget, token: string, postExternalId: string, text: string, deadlineInMs?: () => number }, target: { chatId: number, messageId: number }, parentExternalId: string | null): Promise<ReplyOutcome> {
    let sent: z.infer<typeof sentSchema>
    try {
      sent = sentSchema.parse(await this.client.call(input.token, 'sendMessage', { deadlineInMs: input.deadlineInMs, json: { chat_id: target.chatId, text: input.text, reply_parameters: { message_id: target.messageId } } }))
    } catch (error) {
      if (refusedWith(error, repliedGone)) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Telegram no longer has the comment' }
      if (outOfChannel(error)) return { kind: 'failed', retryable: false, code: 'missing_permission', detail: (error as Error).message, permission: discussionPermission }
      return classify(error, true)
    }
    const externalId = messageKey(target.chatId, sent.message_id)
    const [postId] = postIds(input.postExternalId)
    // The bot is not told of its own messages.
    if (postId !== undefined) {
      await this.record(input.channel, store => store.recordComment(input.channel, postId, { externalId, parentExternalId, authorName: sent.from?.first_name ?? null, authorHandle: sent.from?.username ?? null,
        text: input.text, likeCount: null, replyCount: null, publishedAt: new Date(sent.date * 1_000), url: null, fromChannel: true }))
    }
    return { kind: 'sent', externalId }
  }

  async deleteReply(_app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome> {
    const outcome = await this.remove(input.token, input.replyExternalId)
    if (outcome.kind === 'done') await this.record(input.channel, store => store.forgetComment(input.channel.id, input.replyExternalId))
    return outcome
  }

  async editReply(_app: ResolvedProviderApp | null, input: EditReplyInput): Promise<EditReplyOutcome> {
    const place = messagePlace(input.replyExternalId)
    if (!place) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Not a Telegram comment' }
    const outcome = await this.edit(() => this.client.call(input.token, 'editMessageText', { json: { chat_id: place.chatId, message_id: place.messageId, text: input.text } }), 'comment_gone')
    if (outcome.kind === 'done') await this.record(input.channel, store => store.editComment(input.channel.id, input.replyExternalId, input.text))
    return outcome
  }

  postChangeRules(kind: ChannelKind) {
    return kind === 'telegram_channel' ? { formats: ['post'], permission: postPermission } : null
  }

  /** An album's messages go one by one, the first last: stopped half-way, trying again finds what is left. */
  async deletePost(_app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome> {
    const ids = postIds(input.postExternalId)
    if (!ids.length) return { kind: 'failed', retryable: false, code: 'post_gone', detail: 'Not a Telegram post' }
    for (const id of [...ids].reverse()) {
      const outcome = await this.remove(input.token, messageKey(input.channel.externalId, id))
      if (outcome.kind === 'failed') return outcome
    }
    await this.record(input.channel, store => store.forgetPost(input.channel.id, ids))
    return { kind: 'done' }
  }

  /** `maybe`: a change to a message whose answer was lost says so (docs/api.md#a-change-nobody-confirmed); a comment or a post is simply tried again. */
  private async remove(token: string, key: string): Promise<DeletePostOutcome>
  private async remove(token: string, key: string, maybe: true): Promise<MessageChangeOutcome>
  private async remove(token: string, key: string, maybe = false): Promise<DeletePostOutcome | MessageChangeOutcome> {
    const place = messagePlace(key)
    if (!place) return { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Not a Telegram message' }
    try {
      await this.client.call(token, 'deleteMessage', { json: { chat_id: place.chatId, message_id: place.messageId } })
      return { kind: 'done' }
    } catch (error) {
      if (refusedWith(error, /message to delete not found|MESSAGE_ID_INVALID/i)) return { kind: 'done' }
      if (refusedWith(error, /can't be deleted/i)) return { kind: 'failed', retryable: false, code: 'too_late', detail: 'Telegram lets a bot delete a message for 48 hours; delete it in the app' }
      return classify(error, maybe) as Refusal
    }
  }

  checkPostEdit(_kind: ChannelKind, { content }: { content: string }) {
    if (!content.trim()) throw invalid('empty_post', 'A Telegram post needs text')
    tooLong(content, telegramMaxLength, 'The text')
  }

  /** The text of a post, or the caption of its photo or video: which of the two, Telegram says by refusing the other. */
  async editPost(_app: ResolvedProviderApp | null, input: EditPostInput): Promise<EditPostOutcome> {
    const [id] = postIds(input.postExternalId)
    if (id === undefined) return { kind: 'failed', retryable: false, code: 'post_gone', detail: 'Not a Telegram post' }
    const to = { chat_id: input.channel.externalId, message_id: id }
    let edited: unknown
    const outcome = await this.edit(async () => {
      try {
        edited = await this.client.call(input.token, 'editMessageText', { json: { ...to, text: input.content } })
      } catch (error) {
        if (!refusedWith(error, /no text in the message to edit/i)) throw error
        edited = await this.client.call(input.token, 'editMessageCaption', { json: { ...to, caption: input.content } })
      }
    }, 'post_gone')
    const post = messageSchema.safeParse(edited)
    if (outcome.kind === 'done' && post.success) await this.record(input.channel, store => store.recordPost(input.channel, postOf(post.data)))
    return outcome
  }

  private async edit(request: () => Promise<unknown>, gone: 'post_gone' | 'comment_gone'): Promise<EditPostOutcome>
  private async edit(request: () => Promise<unknown>, gone: 'message_gone', maybe: true): Promise<MessageChangeOutcome>
  private async edit(request: () => Promise<unknown>, gone: 'post_gone' | 'comment_gone' | 'message_gone', maybe = false): Promise<EditPostOutcome | MessageChangeOutcome> {
    try {
      await request()
      return { kind: 'done' }
    } catch (error) {
      if (refusedWith(error, /message is not modified/i)) return { kind: 'done' }
      if (refusedWith(error, /message to edit not found|MESSAGE_ID_INVALID/i)) return { kind: 'failed', retryable: false, code: gone, detail: 'Telegram no longer has the message' }
      if (refusedWith(error, /caption is too long/i)) return { kind: 'failed', retryable: false, code: 'content_too_long', detail: `With a photo or a video the text has at most ${telegramCaptionMaxLength} characters` }
      return classify(error, maybe) as Refusal
    }
  }

  messageRules(kind: ChannelKind): MessageRules | null {
    return kind === 'telegram_channel' ? telegramMessageRules : null
  }

  /** One message from the bot, to someone who wrote to it or to the channel: Telegram lets a bot write to nobody else. */
  async sendMessage(_app: ResolvedProviderApp | null, input: SendMessageInput): Promise<SendMessageOutcome> {
    const to = recipientOf(input.recipientExternalId)
    if (!to) return { kind: 'failed', retryable: false, code: 'recipient_unknown', detail: 'Not a Telegram chat' }
    const quoted = input.quoted ? messagePlace(input.quoted.externalId) : null
    const json = { ...to, ...(quoted ? { reply_parameters: { message_id: quoted.messageId } } : {}) }
    const { file } = input
    const kind = file && (file.mimeType === 'application/pdf' ? 'document' : file.mimeType.split('/')[0] === 'image' ? 'photo' : file.mimeType.split('/')[0]!)
    try {
      const sent = sentSchema.parse(file && kind
        ? await this.client.call(input.token, `send${kind[0]!.toUpperCase()}${kind.slice(1)}`, { json: { ...json, ...shape(file) }, files: { [kind]: file }, deadlineInMs: input.deadlineInMs })
        : await this.client.call(input.token, 'sendMessage', { json: { ...json, text: input.text }, deadlineInMs: input.deadlineInMs }))
      return { kind: 'sent', externalId: messageKey(to.chat_id, sent.message_id) }
    } catch (error) {
      if (refusedWith(error, /blocked by the user|user is deactivated|can't initiate conversation/i)) return { kind: 'failed', retryable: false, code: 'recipient_unavailable', detail: 'The person stopped the bot' }
      if (refusedWith(error, /chat not found|topic.* not found/i)) return { kind: 'failed', retryable: false, code: 'recipient_unknown', detail: 'Telegram does not find the chat' }
      if (refusedWith(error, repliedGone)) return { kind: 'failed', retryable: false, code: 'quote_gone', detail: 'Telegram no longer has the quoted message' }
      return classify(error, true)
    }
  }

  /** Telegram has no way to look for it: after a lost answer a person decides. */
  async findMessage(): Promise<FindReplyOutcome> {
    return { kind: 'not_found' }
  }

  async deleteMessage(_app: ResolvedProviderApp | null, input: DeleteMessageInput): Promise<DeleteMessageOutcome> {
    return this.remove(input.token, input.messageExternalId, true)
  }

  /** A message the bot sent; one another administrator wrote stays theirs, and Telegram refuses it. */
  async editMessage(_app: ResolvedProviderApp | null, input: EditMessageInput): Promise<EditMessageOutcome> {
    const place = messagePlace(input.messageExternalId)
    if (!place) return { kind: 'failed', retryable: false, code: 'message_gone', detail: 'Not a Telegram message' }
    return this.edit(() => this.client.call(input.token, 'editMessageText', { json: { chat_id: place.chatId, message_id: place.messageId, text: input.text } }), 'message_gone', true)
  }

  async downloadMedia(_app: ResolvedProviderApp | null, input: MediaDownloadInput): Promise<MediaDownloadResult> {
    if (!fileIdPattern.test(input.mediaId)) return { kind: 'unavailable', reason: 'gone' }
    const maxBytes = Math.min(input.maxBytes, maxDownloadBytes)
    let found: { file_path?: string | undefined, file_size?: number | undefined }
    try {
      found = z.looseObject({ file_path: z.string().optional(), file_size: z.number().optional() }).parse(await this.client.call(input.token, 'getFile', { json: { file_id: input.mediaId } }))
    } catch (error) {
      if (refusedWith(error, /file is too big/i)) return { kind: 'unavailable', reason: 'too_large' }
      if (tokenEnded(error)) return { kind: 'unavailable', reason: 'refused' }
      if (error instanceof TelegramError && error.failure.kind === 'http' && error.failure.status === 400) return { kind: 'unavailable', reason: 'gone' }
      throw error
    }
    if ((found.file_size ?? 0) > maxBytes) return { kind: 'unavailable', reason: 'too_large' }
    const file = found.file_path ? await this.client.download(input.token, found.file_path) : null
    if (!file) return { kind: 'unavailable', reason: 'gone' }
    return { kind: 'ok', mimeType: file.mimeType ?? 'application/octet-stream', sizeBytes: file.sizeBytes ?? found.file_size ?? null, body: file.body.pipeThrough(byteLimit(maxBytes)) }
  }
}

/** A token has no end to announce. */
const noEnd: AccessExpiry = { expiresAt: null, dataAccessExpiresAt: null }

const repliedGone = /message to be replied not found|replied message not found/i

/** Telegram names no end for correcting a bot's own message: as long as deleting one (48 hours), since later a new message says it better. */
const telegramMessageRules: MessageRules = {
  platform: 'telegram', permission: messagePermission, maxLength: telegramMaxLength, unit: 'characters', inbound: 'webhook', window: false, fileBytes: true, deletes: true, editMinutes: 48 * 60, quotes: true,
  photo: { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: maxPhotoBytes }, video: { mimeTypes: ['video/mp4'], maxBytes: maxUploadBytes },
  audio: { mimeTypes: ['audio/mp4'], maxBytes: 25 * 1024 * 1024 }, document: { mimeTypes: ['application/pdf'], maxBytes: 25 * 1024 * 1024 },
}

export const channelName = (chat: z.infer<typeof chatSchema>) => (chat.title?.trim() || (chat.username ? `@${chat.username}` : 'Telegram')).slice(0, 200)

function tooLong(content: string | undefined, maxLength: number, what: string) {
  const length = characters(content ?? '')
  if (length > maxLength) throw invalid('content_too_long', `${what} is too long for Telegram`, { length, maxLength })
}

/** Up to 10 MB, 10,000 pixels in width and height together, and no more than 20 times as long as wide. */
function checkPhoto(file: MediaInfo) {
  const { width, height } = file
  if (!['image/jpeg', 'image/png'].includes(file.mimeType) || file.sizeBytes > maxPhotoBytes) throw invalid('unsupported_media', 'Telegram takes JPEG or PNG images up to 10 MB and MP4 videos')
  if (width && height && (width + height > 10_000 || Math.max(width, height) > 20 * Math.min(width, height))) {
    throw invalid('unsupported_media', 'Telegram takes images of up to 10,000 pixels in width and height together, at most 20 times as long as wide', { width, height })
  }
}

const fileKind = (file: Pick<MediaFile, 'mimeType'>) => file.mimeType === 'video/mp4' ? 'video' as const : 'photo' as const
/** What a player shows a video by before it has read it. */
const shape = (file: Pick<MediaFile, 'mimeType' | 'width' | 'height'>) => fileKind(file) === 'video'
  ? { ...(file.width && file.height ? { width: file.width, height: file.height } : {}), supports_streaming: true } : {}

/** A post that did not go out because the bot lost its place in the channel needs its owner, as a refused token does. */
function channelRefusal(error: unknown): PublishOutcome {
  if (outOfChannel(error)) return { kind: 'failed', retryable: false, code: 'bot_not_admin', detail: (error as Error).message, reauth: true }
  return classify(error, true)
}

function connectFailure(error: unknown) {
  if (error instanceof EngineError) return error
  if (tokenEnded(error)) return invalid('login_refused', 'Telegram does not know this bot token')
  if (error instanceof TelegramError && error.failure.kind === 'http' && error.failure.status === 400) return invalid('channel_not_found', 'Telegram does not find this channel')
  return new EngineError(503, 'platform_unavailable', 'Telegram did not answer; try again')
}
