import { and, desc, eq, ne } from 'drizzle-orm'
import { z } from 'zod'
import { listChannels, storeConnectedAccount } from './channels.js'
import { adapterFor, telegramApp, type EngineContext } from './context.js'
import { channels, providerApps } from './db/schema.js'
import { conflict, EngineError, invalid } from './errors.js'
import { advisoryLock } from './exactly-once.js'
import { channelName, type TelegramAdapter } from './platforms/telegram/adapter.js'
import { botIdOf, botTokenPattern, TelegramError } from './platforms/telegram/client.js'
import { updateSchema } from './platforms/telegram/updates.js'

export const telegramConnectSchema = z.strictObject({
  /** What @BotFather gives with a new bot. */
  botToken: z.string().trim().regex(botTokenPattern, 'must be a bot token (123456789:…)'),
  /** The channel's public name (`@name`, or its link), or its number. Absent: the one the bot was added to. */
  channel: z.string().trim().transform(value => value.replace(/^(?:https?:\/\/)?(?:t|telegram)\.me\//i, '').replace(/^@/, '')).pipe(z.string().regex(/^(?:[A-Za-z]\w{3,63}|-100\d{5,15})$/))
    .transform(value => value.startsWith('-') ? value : `@${value}`).optional(),
})

/**
 * Connects a Telegram channel through a bot its owner made and added to the
 * channel as an administrator. The bot's token is kept sealed: it is what
 * posts. A bot serves one channel, since Telegram tells its news once, to one
 * reader. Every channel hangs on the one built-in app.
 */
export async function connectTelegramChannel(context: EngineContext, organizationId: string, input: z.infer<typeof telegramConnectSchema>) {
  const adapter = adapterFor(context, 'telegram') as Partial<TelegramAdapter>
  if (!adapter.connectChannel || !adapter.checkBot) throw new EngineError(503, 'platform_unavailable', 'Telegram is not available')
  await adapter.checkBot(input.botToken)
  const botId = botIdOf(input.botToken)
  const ofBot = and(eq(channels.kind, 'telegram_channel'), eq(channels.parentExternalId, botId), ne(channels.status, 'disabled'))
  const [served] = await context.db.select().from(channels).where(ofBot).limit(1)
  if (served && served.organizationId !== organizationId) throw botTaken()
  // One it served before and was disconnected from: Telegram said long ago that the bot was added there.
  const [before] = input.channel || served ? [] : await context.db.select({ externalId: channels.externalId }).from(channels)
    .where(and(eq(channels.kind, 'telegram_channel'), eq(channels.parentExternalId, botId), eq(channels.organizationId, organizationId))).orderBy(desc(channels.updatedAt)).limit(1)
  const account = await adapter.connectChannel({ token: input.botToken, channel: input.channel ?? served?.externalId ?? await addedTo(adapter as TelegramAdapter, input.botToken, before?.externalId) })
  const channelId = await context.db.transaction(async transaction => {
    await advisoryLock(transaction, `telegram-bot:${botId}`)
    const [other] = await transaction.select({ id: channels.id }).from(channels).where(and(ofBot, ne(channels.externalId, account.externalId))).limit(1)
    const [elsewhere] = await transaction.select({ id: channels.id }).from(channels).where(and(ofBot, ne(channels.organizationId, organizationId))).limit(1)
    if (other || elsewhere) throw botTaken()
    await transaction.insert(providerApps).values(telegramApp).onConflictDoNothing()
    return storeConnectedAccount(context, transaction, organizationId, telegramApp.id, 'telegram', account, 'channel.connected')
  })
  await context.telegramUpdates?.refresh()
  return { channels: await listChannels(context, organizationId, [channelId]) }
}

const botTaken = () => conflict('bot_in_use', 'This bot is already connected to another channel; make one bot for each channel')

/** The channel the bot was added to in the last day, from the news waiting for it: looked at without taking it, so the reader gets it all the same; `before` when there is no such news. */
async function addedTo(adapter: TelegramAdapter, token: string, before?: string) {
  let waiting: unknown
  try {
    waiting = await adapter.client.call(token, 'getUpdates', { json: { limit: 100, timeout: 0 } })
  } catch (error) {
    if (error instanceof TelegramError && error.failure.kind === 'http' && error.failure.status === 409) throw conflict('bot_in_use', 'Another program receives this bot\'s messages; make a new bot for OpenAgency')
    throw new EngineError(503, 'platform_unavailable', 'Telegram did not answer; try again')
  }
  const found = new Map<number, string>()
  for (const raw of Array.isArray(waiting) ? waiting : []) {
    const { data } = updateSchema.safeParse(raw)
    const chat = data?.my_chat_member?.chat ?? data?.channel_post?.chat
    if (chat?.type !== 'channel') continue
    if (data?.my_chat_member && data.my_chat_member.new_chat_member.status !== 'administrator') found.delete(chat.id)
    else found.set(chat.id, channelName(chat))
  }
  if (!found.size && before) return before
  if (!found.size) throw invalid('channel_not_found', 'The bot was not added to any channel yet: add it as an administrator, or give the channel\'s name')
  if (found.size > 1) throw invalid('several_channels', 'The bot is in several channels: say which', { channels: [...found].map(([id, name]) => ({ id: String(id), name })) })
  return String([...found.keys()][0])
}
