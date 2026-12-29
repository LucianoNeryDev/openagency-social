import { and, eq } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import { channelCredentials, channels, responseChecks } from './db/schema.js'
import { channelDriver } from './jobs/driver.js'
import { sqlStateOf } from './errors.js'
import { errorFields, log } from './log.js'
import { applyChanges, applyPersonReactions } from './message-changes.js'
import { takeOutsidePosts } from './outside-posts.js'
import type { TelegramAdapter } from './platforms/telegram/adapter.js'
import { TelegramError, tokenEnded } from './platforms/telegram/client.js'
import {
  allowedUpdates, at, authorOf, contentOf, correspondentOf, messageKey, pollOf, postOf, reactionOf, updateSchema, type TelegramMessage, type TelegramUpdate,
} from './platforms/telegram/updates.js'
import { ReauthRequired } from './platforms/types.js'
import { notifyComments } from './responses.js'
import { DatabaseTelegramStore } from './telegram-store.js'
import { markNeedsReauth } from './token-check.js'
import { storeChange, storeOwnMessage } from './whatsapp.js'

// What the bots of Telegram channels are told. The engine asks Telegram for
// it, one waiting request per bot (`getUpdates`), so nothing needs a public
// address. Telegram keeps an update until the next request says it was dealt
// with, for a day at most: one that could not be stored, or that arrived while
// the engine was down, is told again, and storing it twice changes nothing.
// The engine runs once per database, so each bot is asked by one reader.

type Channel = typeof channels.$inferSelect

/** How long Telegram holds a request open while there is no news. */
const waitSeconds = 50
/** The channels to listen to are looked over this often; a connect or a disconnect does it at once. */
const rosterIntervalMs = 30_000
/** Posts made in Telegram's own app are taken this often (src/outside-posts.ts decides which). */
const outsideIntervalMs = 5 * 60_000
const maxBackoffMs = 5 * 60_000
/**
 * An update that cannot be stored is left behind in the end, so the ones after
 * it are not lost with it: after a few tries when the database refuses its
 * values, which no wait changes; otherwise only once it failed for this long
 * too, since Telegram holds the rest for a day and an outage is shorter.
 */
const maxTries = 5
const maxHeldMs = 15 * 60_000
const refusesValues = (error: unknown) => /^2[23]/.test(sqlStateOf(error) ?? '')
/** What people wrote to the bot this long before the channel was connected is not news. */
const historySlackMs = 60_000

const otherReader = 'Another program receives this bot\'s messages, so comments and messages do not arrive here. Stop it, or connect the channel with a new bot.'

interface Reader {
  channelId: string
  /** The credential it reads with: a new one replaces the reader. */
  credential: number
  stop: AbortController
  offset: number | undefined
  problem: string | null
  outsideAt: number
  done: Promise<void>
}

export class TelegramUpdates {
  private readonly readers = new Map<string, Reader>()
  /** Whose direct messages a chat holds, which never changes. */
  private readonly directChats = new Map<string, boolean>()
  private readonly store: DatabaseTelegramStore
  private timer: NodeJS.Timeout | undefined
  private stopped = false
  private pass: Promise<void> = Promise.resolve()

  constructor(private readonly context: EngineContext, private readonly adapter: TelegramAdapter, private readonly options: { waitSeconds?: number, retryMs?: number } = {}) {
    this.store = new DatabaseTelegramStore(context.db)
  }

  async start() {
    this.timer = setInterval(() => void this.refresh(), rosterIntervalMs)
    this.timer.unref()
    await this.refresh()
  }

  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    await this.pass
    await Promise.all([...this.readers.values()].map(reader => this.end(reader)))
  }

  /** Why nothing arrives from the channel's bot now; null while it does. */
  problem(channelId: string) {
    return this.readers.get(channelId)?.problem ?? null
  }

  /** Listens to every connected channel, and to no other. Never throws. */
  refresh() {
    this.pass = this.pass.then(() => this.stopped ? undefined : this.roster()).catch((error: unknown) => log('error', 'telegram channels not looked over', errorFields(error)))
    return this.pass
  }

  private async roster() {
    const rows = await this.context.db.select({ id: channels.id, refreshedAt: channelCredentials.refreshedAt }).from(channels).innerJoin(channelCredentials, eq(channelCredentials.channelId, channels.id))
      .where(and(eq(channels.kind, 'telegram_channel'), eq(channels.status, 'active')))
    const wanted = new Map(rows.map(row => [row.id, row.refreshedAt.getTime()]))
    for (const reader of [...this.readers.values()]) if (wanted.get(reader.channelId) !== reader.credential) await this.end(reader)
    for (const [channelId, credential] of wanted) {
      if (this.stopped || this.readers.has(channelId)) continue
      const reader: Reader = { channelId, credential, stop: new AbortController(), offset: undefined, problem: null, outsideAt: 0, done: Promise.resolve() }
      this.readers.set(channelId, reader)
      reader.done = this.read(reader).finally(() => {
        if (this.readers.get(channelId) === reader) this.readers.delete(channelId)
      })
    }
  }

  private async end(reader: Reader) {
    reader.stop.abort()
    await reader.done
  }

  private async read(reader: Reader) {
    let failures = 0
    let tries = 0
    let heldSince = 0
    while (!reader.stop.signal.aborted) {
      let delay = 0
      try {
        const channel = await this.channel(reader.channelId)
        if (!channel) return
        const { token } = await channelDriver(this.context, this.context.db, channel)
        const wait = this.options.waitSeconds ?? waitSeconds
        const told = await this.adapter.client.call(token, 'getUpdates', { json: { offset: reader.offset, limit: 100, timeout: wait, allowed_updates: allowedUpdates }, timeoutMs: (wait + 15) * 1_000, signal: reader.stop.signal })
        if (!Array.isArray(told)) throw new Error('Telegram told of no list of updates')
        if (reader.problem) {
          await this.checkAgain(this.context.db, channel.id)
          reader.problem = null
        }
        for (const raw of told as unknown[]) {
          if (reader.stop.signal.aborted) return
          const updateId = (raw as { update_id?: unknown } | null)?.update_id
          if (typeof updateId !== 'number' || !Number.isSafeInteger(updateId)) continue
          const update = updateSchema.safeParse(raw)
          try {
            if (update.success) await this.take(channel, token, update.data)
          } catch (error) {
            if (error instanceof ReauthRequired) throw error
            if (!tries++) heldSince = Date.now()
            if (tries < maxTries || !(refusesValues(error) || Date.now() - heldSince >= maxHeldMs)) throw error
            log('error', 'telegram update left behind', { channelId: channel.id, ...errorFields(error) })
          }
          tries = 0
          failures = 0
          reader.offset = updateId + 1
        }
        failures = 0
        await this.takeOutside(reader, channel)
      } catch (error) {
        if (reader.stop.signal.aborted) return
        if (tokenEnded(error) || error instanceof ReauthRequired) {
          await this.accessEnded(reader.channelId).catch((failed: unknown) => log('error', 'telegram channel not marked for a new login', { channelId: reader.channelId, ...errorFields(failed) }))
          return
        }
        const failure = error instanceof TelegramError && error.failure.kind === 'http' ? error.failure : null
        // Telegram answers one reader per bot; a webhook set elsewhere is refused the same way.
        if (failure?.status === 409) reader.problem = otherReader
        delay = failure?.retryAfterMs ?? Math.min(maxBackoffMs, (this.options.retryMs ?? 2_000) * 2 ** Math.min(failures++, 10))
        log('warn', 'telegram updates not read', { channelId: reader.channelId, ...errorFields(error) })
      }
      if (delay) await pause(delay, reader.stop.signal)
    }
  }

  private async accessEnded(channelId: string) {
    const channel = await this.channel(channelId)
    if (channel) await markNeedsReauth(this.context, channel, 'read_refused')
  }

  private async channel(id: string): Promise<Channel | null> {
    const [channel] = await this.context.db.select().from(channels).where(eq(channels.id, id)).limit(1)
    return channel?.status === 'active' ? channel : null
  }

  private async takeOutside(reader: Reader, channel: Channel) {
    const now = clock(this.context)
    if (!this.context.outsidePosts || now.getTime() < reader.outsideAt) return
    reader.outsideAt = now.getTime() + outsideIntervalMs
    await takeOutsidePosts(this.context.db, channel, await this.store.posts(channel.id), now)
  }

  /** One update, wherever it is from: a bot can be added to other groups and channels, whose news is not this channel's. */
  async take(channel: Channel, token: string, update: TelegramUpdate) {
    const post = update.channel_post ?? update.edited_channel_post
    if (post) {
      if (String(post.chat.id) === channel.externalId && contentOf(post)) await this.store.recordPost(channel, postOf(post))
      return
    }
    if (update.message) return this.message(channel, token, update.message, false)
    if (update.edited_message) return this.message(channel, token, update.edited_message, true)
    if (update.poll) return this.store.setPoll(channel.id, update.poll.id, pollOf(update.poll))
    if (update.message_reaction_count) {
      const { chat, message_id: messageId, reactions } = update.message_reaction_count
      if (String(chat.id) === channel.externalId) await this.store.setReactions(channel.id, messageId, reactions.reduce((sum, reaction) => sum + reaction.total_count, 0))
      return
    }
    if (update.message_reaction) {
      const { chat, message_id: messageId, user, new_reaction: reactions } = update.message_reaction
      if (chat.type === 'private' && user?.id === chat.id) {
        await applyPersonReactions(this.context, channel, [{ externalId: messageKey(chat.id, messageId), customer: customer(String(chat.id)), emoji: reactionOf(reactions) }])
      }
      return
    }
    if (update.my_chat_member && update.my_chat_member.chat.type !== 'private') await this.refreshAccess(channel, token, update.my_chat_member.chat.id)
  }

  /** Its rights changed in a chat: the channel's own and the group's where the comments are matter. Anybody can add a bot to a group of theirs. */
  private async refreshAccess(channel: Channel, token: string, changedIn: number) {
    const { chat, scopes } = await this.adapter.access(token, channel.externalId)
    if (String(changedIn) !== channel.externalId && changedIn !== chat.linked_chat_id) return
    const had = channel.grantedScopes ?? []
    if (scopes.length === had.length && scopes.every(scope => had.includes(scope))) return
    const now = clock(this.context)
    await this.context.db.transaction(async transaction => {
      await transaction.update(channels).set({ grantedScopes: scopes, refusedScopes: [], updatedAt: now }).where(and(eq(channels.id, channel.id), eq(channels.status, 'active')))
      await this.checkAgain(transaction, channel.id)
      await recordEvent(transaction, { organizationId: channel.organizationId, kind: 'channel.access_changed', channelId: channel.id, detail: { scopes } })
      await queueControlEvent(transaction, 'channels.changed', channel.organizationId, now)
    })
  }

  /** Comments said to be missing may be there now: they are looked at at once, not a day later. */
  private async checkAgain(db: Pick<EngineContext['db'], 'update'>, channelId: string) {
    const now = clock(this.context)
    await db.update(responseChecks).set({ nextCheckAt: now, updatedAt: now }).where(and(eq(responseChecks.channelId, channelId), eq(responseChecks.state, 'unavailable')))
  }

  private async isOwnDirectChat(channel: Channel, token: string, chatId: number) {
    const key = `${channel.id}:${chatId}`
    const own = this.directChats.get(key) ?? await this.adapter.isDirectChatOf(token, chatId, channel.externalId)
    if (own !== null) this.directChats.set(key, own)
    else log('warn', 'telegram message left out: its chat is refused', { channelId: channel.id })
    return own === true
  }

  private async message(channel: Channel, token: string, message: TelegramMessage, edited: boolean) {
    const correspondent = correspondentOf(message)
    if (correspondent) {
      if (message.chat.type !== 'private' && !await this.isOwnDirectChat(channel, token, message.chat.id)) return
      return this.direct(channel, message, correspondent, edited)
    }
    if (message.chat.type !== 'supergroup') return
    const origin = message.forward_origin
    if (message.is_automatic_forward) {
      // The copy of a post of the channel: comments hang under it, and it names a post the engine lost the answer of.
      if (origin?.chat && origin.message_id !== undefined && String(origin.chat.id) === channel.externalId) {
        await this.store.recordPost(channel, postOf(message, origin.chat, origin.message_id), { chatId: message.chat.id, messageId: message.message_id })
      }
      return
    }
    await this.comment(channel, message, edited)
  }

  private async comment(channel: Channel, message: TelegramMessage, edited: boolean) {
    const { chat, reply_to_message: answered } = message
    const externalId = messageKey(chat.id, message.message_id)
    const content = contentOf(message)
    if (!content) return
    const postId = await this.postOf(channel, message)
    if (postId === null) return
    if (edited) await this.store.editComment(channel.id, externalId, content.text)
    else {
      const author = authorOf(message, channel.externalId)
      const postUrl = await this.store.postUrl(channel.id, postId)
      await this.store.recordComment(channel, postId, { externalId, parentExternalId: answered && !answered.is_automatic_forward ? messageKey(chat.id, answered.message_id) : null,
        authorName: author.name, authorHandle: author.handle, text: content.text, likeCount: null, replyCount: null, publishedAt: at(message.date),
        url: postUrl ? `${postUrl}?comment=${message.message_id}` : null, fromChannel: author.fromChannel })
    }
    await notifyComments(this.context, eq(channels.id, channel.id), [await this.store.postExternalId(channel.id, postId)])
  }

  /** The post a message of the discussion group is about: the one its thread hangs from, or that of the comment it answers. Null for the rest of the group's talk. */
  private async postOf(channel: Channel, message: TelegramMessage) {
    const { chat, reply_to_message: answered, message_thread_id: threadId } = message
    const origin = answered?.is_automatic_forward ? answered.forward_origin : undefined
    if (answered && origin?.chat && origin.message_id !== undefined && String(origin.chat.id) === channel.externalId) {
      // Perhaps a post from before the bot was there.
      await this.store.recordPost(channel, postOf(answered, origin.chat, origin.message_id), { chatId: chat.id, messageId: answered.message_id })
      return origin.message_id
    }
    const thread = threadId === undefined ? null : await this.store.postOfThread(channel.id, chat.id, threadId)
    return thread ?? (answered ? await this.store.commentPost(channel.id, messageKey(chat.id, answered.message_id)) : null)
  }

  private async direct(channel: Channel, message: TelegramMessage, correspondent: NonNullable<ReturnType<typeof correspondentOf>>, edited: boolean) {
    const sentAt = at(message.date)
    const content = contentOf(message)
    // Opening the chat with a bot sends "/start" by itself.
    if (!content || /^\/start(?:\s|$)/.test(content.text) || sentAt.getTime() < channel.createdAt.getTime() - historySlackMs) return
    const externalId = messageKey(message.chat.id, message.message_id)
    const person = customer(correspondent.userId, correspondent.name, correspondent.username)
    if (edited) {
      await applyChanges(this.context, channel, [{ externalId, customer: person, fromMe: correspondent.fromMe, text: content.text }])
      return
    }
    const answered = message.reply_to_message ? { replyToExternalId: messageKey(message.chat.id, message.reply_to_message.message_id) } : {}
    const stored = { externalId, customer: person, sentAt, ...content, ...answered }
    if (!correspondent.fromMe) await storeChange(this.context, channel, { businessAccountId: '', phoneNumberId: channel.externalId, messages: [stored], statuses: [] })
    // Another administrator answered for the channel.
    else await storeOwnMessage(this.context, channel, stored)
  }
}

const customer = (userId: string, name: string | null = null, username: string | null = null) => ({ userId, phone: null, name, username })

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}
