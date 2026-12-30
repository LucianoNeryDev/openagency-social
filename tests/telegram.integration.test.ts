/* eslint-disable @typescript-eslint/no-explicit-any -- a fake server that keeps whatever JSON it was sent */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from 'h3/node'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disableChannel, listChannels } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { listConversationMessages, listConversations } from '../src/conversations.js'
import type { Database } from '../src/db/client.js'
import { channels, events, jobs, providerApps, responseChecks, telegramComments, telegramPosts } from '../src/db/schema.js'
import { eraseTenant } from '../src/erasure.js'
import { createEngineApp } from '../src/http/app.js'
import { submitJobs } from '../src/jobs/service.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { listOutgoingMessages, messageDigest, messageRequestKey, runMessages, submitMessage } from '../src/messages.js'
import { collectDueMetrics } from '../src/metrics.js'
import { TelegramAdapter } from '../src/platforms/telegram/adapter.js'
import { deletePost } from '../src/post-deletion.js'
import { listReplies, replyDigest, replyRequestKey, runReplies, submitReply } from '../src/replies.js'
import { collectDueResponses, readResponses } from '../src/responses.js'
import { applyRetention, telegramRetentionMs } from '../src/retention.js'
import { DatabaseTelegramStore } from '../src/telegram-store.js'
import { TelegramUpdates } from '../src/telegram-updates.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const serviceToken = 'engine-service-token-for-tests-00000000'
const botId = 7_000_001
const secret = 'x'.repeat(35)
/** Put together here, so that no scan takes it for a real one. */
const botToken = [botId, secret].join(':')
const chat = { id: -1_001_234_567_890, type: 'channel', title: 'Bottega', username: 'bottega' }
const group = { id: -1_009_876_543_210, type: 'supergroup', title: 'Bottega Chat' }
const bot = { id: botId, is_bot: true, first_name: 'Bottega', username: 'bottega_bot' }
/** The chats of direct messages, with the channel each belongs to: the second is another's that the bot is in too. */
const directs = new Map([[-1_007, chat.id], [-1_008, -1_005]])
const anna = { id: 42, first_name: 'Anna', last_name: 'Rossi', username: 'annar' }

/** A small Telegram: a channel, its discussion group, and the news waiting for the channel's bot. */
class FakeTelegram {
  admin = true
  webhook = ''
  /** Who else asks for the bot's news. */
  otherReader = false
  /** A chat the bot was put out of. */
  closed = 0
  sent: Array<{ method: string, body: any }> = []
  /** How many times the bot's news was asked for. */
  asked = 0
  private updates: Array<{ update_id: number }> = []
  private updateId = 100
  private messageId = 10
  private wake: Array<() => void> = []
  private idle: Array<() => void> = []
  private waiting = false

  readonly now = () => Math.floor(Date.now() / 1000)

  tell(update: object) {
    this.waiting = false
    this.updates.push({ update_id: ++this.updateId, ...update })
    for (const wake of this.wake.splice(0)) wake()
  }

  /** Everything told so far was dealt with. */
  settled() {
    return this.waiting ? Promise.resolve() : new Promise<void>(resolve => this.idle.push(resolve))
  }

  message(over: object) {
    return { message_id: ++this.messageId, date: this.now(), ...over } as any
  }

  /** The channel's post copied to its group, where the comments hang under it. */
  forward(post: any) {
    const copy = this.message({ chat: group, sender_chat: chat, is_automatic_forward: true, forward_origin: { type: 'channel', chat, message_id: post.message_id }, text: post.text, caption: post.caption, media_group_id: post.media_group_id })
    this.tell({ message: copy })
    return copy
  }

  readonly fetch = (async (input: URL | string | Request, init?: RequestInit) => {
    const [, asked, method] = /\/bot([^/]+)\/(\w+)$/.exec(String(input))!
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }))
    const refused = (status: number, description: string) => new Response(JSON.stringify({ ok: false, error_code: status, description }), { status })
    if (asked !== botToken) return refused(401, 'Unauthorized')
    if (method === 'getMe') return ok(bot)
    if (method === 'getWebhookInfo') return ok({ url: this.webhook })
    if (method === 'getChat' && body.chat_id === this.closed) return refused(403, 'Forbidden: bot was kicked from the supergroup chat')
    if (method === 'getChat' && directs.has(body.chat_id)) return ok({ id: body.chat_id, type: 'supergroup', is_direct_messages: true, parent_chat: { id: directs.get(body.chat_id), type: 'channel' } })
    if (method === 'getChat') return ['@bottega', String(chat.id)].includes(String(body.chat_id)) ? ok({ ...chat, linked_chat_id: group.id }) : refused(400, 'Bad Request: chat not found')
    if (method === 'getChatMember') return ok({ status: this.admin ? 'administrator' : 'left', can_post_messages: this.admin })
    if (method === 'getUpdates') {
      this.asked++
      if (this.otherReader) return refused(409, 'Conflict: terminated by other getUpdates request')
      if (body.offset !== undefined) this.updates = this.updates.filter(update => update.update_id >= body.offset)
      if (!this.updates.length && body.timeout) {
        this.waiting = true
        for (const resolve of this.idle.splice(0)) resolve()
        await new Promise<void>((resolve, reject) => {
          this.wake.push(resolve)
          if (init?.signal?.aborted) reject(new Error('aborted'))
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return ok(this.updates)
    }
    this.sent.push({ method: method!, body })
    if (method === 'sendMessage') {
      const to = String(body.chat_id) === String(chat.id) ? chat : body.chat_id === group.id ? group : { id: body.chat_id, type: 'private' }
      return ok(this.message({ chat: to, text: body.text, ...(to === chat ? {} : { from: bot }) }))
    }
    if (method === 'deleteMessage') return ok(true)
    throw new Error(`Unexpected request ${method}`)
  }) as typeof fetch
}

describe.skipIf(!required)('Telegram channels', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let telegram: FakeTelegram
  let updates: TelegramUpdates
  let server: Server
  let base: string
  let org: string
  /** Added to the real clock, which Telegram's own times follow. */
  let ahead = 0

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate channels, provider_apps, events cascade')
    telegram = new FakeTelegram()
    ahead = 0
    org = `org-${randomUUID()}`
    const adapter: TelegramAdapter = new TelegramAdapter({ fetch: telegram.fetch, store: new DatabaseTelegramStore(db), readerProblem: (id): string | null => updates.problem(id) })
    context = { db, adapters: new Map([['telegram', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, providerSecrets: new Map(), outsidePosts: true,
      now: () => new Date(Date.now() + ahead) }
    updates = new TelegramUpdates(context, adapter, { waitSeconds: 1, retryMs: 5 })
    context.telegramUpdates = updates
    server = createServer(toNodeHandler(createEngineApp(context, serviceToken)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return async () => {
      await updates.stop()
      await new Promise<void>(resolve => { server.close(() => resolve()) })
    }
  })

  const post = async (body: object, organizationId = org) => {
    const response = await fetch(`${base}/v1/tenants/${organizationId}/telegram/channels`, { method: 'POST',
      headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as any }
  }
  const connect = async () => (await post({ botToken, channel: 'https://t.me/bottega' })).body.channels[0]

  async function publish(channelId: string, content = 'Novità in bottega', settings = {}) {
    const at = context.now!()
    await submitJobs(context, { organizationId: org, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1', approvedAt: at.toISOString(), publishAt: new Date(at.getTime() + 6 * 60_000).toISOString(),
      content, mediaIds: [], channels: [{ channelId, settings }] })
    ahead += 6 * 60_000 + 1_000
    const claimed = await claimNext(context)
    return { jobId: claimed!.jobId, outcome: await executeClaimed(context, claimed!) }
  }

  it('connects a channel by its bot, whose token is kept sealed', async () => {
    const { status, body } = await post({ botToken, channel: 'https://t.me/bottega' })
    expect(body).toMatchObject({ channels: [{ platform: 'telegram', kind: 'telegram_channel', externalId: String(chat.id), name: 'Bottega', status: 'active', maxLength: 4_096, captionMaxLength: 1_024, maxMedia: 10,
      formats: ['post'], poll: { minOptions: 2, maxOptions: 12, optionMaxLength: 100, questionMaxLength: 300 }, replies: { available: true, maxLength: 4_096 },
      messages: { available: true, maxLength: 4_096, quotes: true }, deletesReplies: true, editsReplies: true, deletesPosts: ['post'], editsPosts: ['post'] }] })
    expect(status).toBe(201)
    expect(JSON.stringify(body)).not.toContain(secret)
    const { rows } = await fixture.migrator.query(`select row_to_json(c)::text as row from channel_credentials c union all select row_to_json(c)::text from channels c
      union all select row_to_json(e)::text from events e union all select row_to_json(p)::text from provider_apps p`)
    expect(rows.map((row: { row: string }) => row.row).join()).not.toContain(secret)
    // Again: the same channel, on the one built-in app.
    expect((await connect()).id).toBe(body.channels[0].id)
    expect((await db.select().from(providerApps)).map(app => app.id)).toEqual(['telegram'])
  })

  it('finds the channel its bot was added to, and says when there is none or more than one', async () => {
    expect((await post({ botToken })).body).toMatchObject({ error: 'channel_not_found' })
    const added = (id: number, title: string, status = 'administrator') => telegram.tell({ my_chat_member: { chat: { ...chat, id, title }, new_chat_member: { status } } })
    added(chat.id, 'Bottega')
    added(-1_005, 'Altro')
    expect((await post({ botToken })).body).toMatchObject({ error: 'several_channels', detail: { channels: [{ id: String(chat.id), name: 'Bottega' }, { id: '-1005', name: 'Altro' }] } })
    added(-1_005, 'Altro', 'left')
    expect((await post({ botToken })).body).toMatchObject({ channels: [{ externalId: String(chat.id) }] })
  })

  it('refuses what is no token, a bot in use, and a bot without rights', async () => {
    expect((await post({ botToken: 'my password' })).status).toBe(400)
    expect((await post({ botToken: [botId, 'y'.repeat(35)].join(':'), channel: 'bottega' })).body).toMatchObject({ error: 'login_refused' })
    telegram.webhook = 'https://altro.example/hook'
    expect((await post({ botToken, channel: 'bottega' })).body).toMatchObject({ error: 'bot_in_use' })
    telegram.webhook = ''
    telegram.admin = false
    expect((await post({ botToken, channel: 'bottega' })).body).toMatchObject({ error: 'bot_not_admin' })
    expect(await listChannels(context, org)).toEqual([])
    // Telegram tells a bot's news once: another organization cannot take it over.
    telegram.admin = true
    await connect()
    expect(await post({ botToken, channel: 'bottega' }, `org-${randomUUID()}`)).toMatchObject({ status: 409, body: { error: 'bot_in_use' } })
  })

  it('publishes, is told of the comment under the post, and answers it', async () => {
    const channel = await connect()
    const { jobId, outcome } = await publish(channel.id)
    expect(outcome).toMatchObject({ kind: 'published', externalId: '11', url: 'https://t.me/bottega/11' })
    const copy = telegram.forward({ message_id: 11, text: 'Novità in bottega' })
    const comment = telegram.message({ chat: group, from: anna, text: 'Bellissimo!', message_thread_id: copy.message_id, reply_to_message: copy })
    telegram.tell({ message: comment })
    // Talk of the group that is under no post.
    telegram.tell({ message: telegram.message({ chat: group, from: anna, text: 'Buongiorno a tutti' }) })
    await telegram.settled()
    ahead += 60_000
    await collectDueResponses(context)
    const commentId = `${group.id}:${comment.message_id}`
    expect((await readResponses(context, org, { limit: 10 })).responses).toMatchObject([{ externalId: commentId, author: { name: 'Anna Rossi', handle: 'annar' }, text: 'Bellissimo!', url: `https://t.me/bottega/11?comment=${comment.message_id}` }])

    const replyId = randomUUID()
    const digest = replyDigest({ jobId, parentExternalId: commentId, text: 'Grazie!' })
    const requestKey = replyRequestKey(org, replyId, 1, digest)
    const sendAt = context.now!().toISOString()
    await submitReply(context, org, { requestKey, replyId, revision: 1, digest, jobId, parentExternalId: commentId, text: 'Grazie!', approvedByUserId: 'user-1', approvedAt: sendAt, sendAt })
    ahead += 1_000
    await runReplies(context)
    expect((await listReplies(context, org, [requestKey]))[0]).toMatchObject({ state: 'sent' })
    expect(telegram.sent.at(-1)).toMatchObject({ method: 'sendMessage', body: { chat_id: group.id, text: 'Grazie!', reply_parameters: { message_id: comment.message_id } } })
    // An answer to that comment, and one to the engine's answer, are the post's too.
    const answered = (await db.select().from(telegramComments)).find(row => row.fromChannel)!
    telegram.tell({ message: telegram.message({ chat: group, from: anna, text: 'A domani', message_thread_id: copy.message_id, reply_to_message: { ...comment, message_id: Number(answered.externalId.split(':')[1]), from: bot } }) })
    telegram.tell({ edited_message: { ...comment, text: 'Bellissimo davvero!' } })
    await telegram.settled()
    expect((await db.select().from(telegramComments).orderBy(telegramComments.externalId)).map(row => [row.postMessageId, row.text])).toEqual([[11, 'Bellissimo davvero!'], [11, 'Grazie!'], [11, 'A domani']])

    // Its numbers, as far as Telegram tells them.
    telegram.tell({ message_reaction_count: { chat, message_id: 11, date: 1, reactions: [{ type: { type: 'emoji', emoji: '👍' }, total_count: 3 }, { type: { type: 'emoji', emoji: '🔥' }, total_count: 2 }] } })
    await telegram.settled()
    ahead += 2 * 3_600_000
    await collectDueMetrics(context)
    const { rows } = await fixture.migrator.query('select "values" from post_metrics')
    expect(rows).toMatchObject([{ values: { likes: 5, comments: 3 } }])
  })

  it('takes a post made in Telegram, an album as one', async () => {
    const channel = await connect()
    for (const id of [71, 72]) telegram.tell({ channel_post: { message_id: id, date: telegram.now(), chat, media_group_id: 'g1', photo: [{ file_id: 'AgACAgIAAxkBAAIB' }], ...(id === 71 ? { caption: 'Le foto di ieri' } : {}) } })
    await telegram.settled()
    // Of another channel the bot was added to.
    telegram.tell({ channel_post: { message_id: 5, date: telegram.now(), chat: { ...chat, id: -1_005 }, text: 'Altro' } })
    await telegram.settled()
    ahead += 20 * 60_000
    telegram.tell({ poll: { id: 'none', options: [], total_voter_count: 0 } })
    await telegram.settled()
    expect((await db.select().from(jobs).where(eq(jobs.channelId, channel.id))).map(job => [job.origin, job.state, job.receipt?.externalId])).toEqual([['platform', 'published', '71,72']])
  })

  it('keeps an album one post, whose copy in the group is an album of its own', async () => {
    const channel = await connect()
    const part = (id: number) => ({ message_id: id, date: telegram.now(), chat, photo: [{ file_id: 'AgACAgIAAxkBAAIB' }] })
    // The first copy is told before the channel's own message, the second after it.
    telegram.forward({ ...part(81), media_group_id: 'copy' })
    for (const id of [81, 82]) telegram.tell({ channel_post: { ...part(id), media_group_id: 'own' } })
    telegram.forward({ ...part(82), media_group_id: 'copy' })
    // One whose own messages the engine never saw.
    for (const id of [91, 92]) telegram.forward({ ...part(id), media_group_id: 'copy 2' })
    await telegram.settled()
    expect((await new DatabaseTelegramStore(db).posts(channel.id)).map(found => found.externalId).sort()).toEqual(['81,82', '91,92'])
  })

  it('takes a person\'s message, answers it, and sees another administrator\'s answer', async () => {
    const channel = await connect()
    const personal = { id: anna.id, type: 'private' }
    telegram.tell({ message: telegram.message({ chat: personal, from: anna, text: '/start' }) })
    const question = telegram.message({ chat: personal, from: anna, text: 'Siete aperti domenica?' })
    telegram.tell({ message: question })
    await telegram.settled()
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect(conversation).toMatchObject({ platform: 'telegram', participant: { name: 'Anna Rossi', username: 'annar' }, lastMessage: { direction: 'in', text: 'Siete aperti domenica?' } })

    // Telegram has no answering window.
    ahead = 3 * 86_400_000
    const messageId = randomUUID()
    const digest = messageDigest({ conversationId: conversation!.id, text: 'Sì, fino alle 19.' })
    const at = context.now!().toISOString()
    await submitMessage(context, org, { requestKey: messageRequestKey(org, messageId, 1, digest), messageId, revision: 1, digest, conversationId: conversation!.id, text: 'Sì, fino alle 19.', approvedByUserId: 'user-1', approvedAt: at, sendAt: at })
    ahead += 1_000
    await runMessages(context)
    expect(await listOutgoingMessages(context, org, { limit: 10 })).toMatchObject([{ state: 'sent' }])
    expect(telegram.sent.at(-1)!.body).toEqual({ chat_id: 42, text: 'Sì, fino alle 19.' })

    telegram.tell({ edited_message: { ...question, text: 'Siete aperti sabato?' } })
    telegram.tell({ message_reaction: { chat: personal, message_id: question.message_id + 1, user: anna, date: 1, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '❤' }] } })
    await telegram.settled()
    const { messages } = await listConversationMessages(context, org, conversation!.id, { limit: 10 })
    expect(messages.map(message => [message.direction, message.text]).sort()).toEqual([['in', 'Siete aperti sabato?'], ['out', 'Sì, fino alle 19.']])
    expect(messages.find(message => message.direction === 'out')).toMatchObject({ personReaction: '❤' })

    // In the channel's own messages another person may answer.
    const direct = { chat: { id: -1_007, type: 'supergroup', is_direct_messages: true }, direct_messages_topic: { topic_id: 77, user: anna } }
    telegram.tell({ message: telegram.message({ ...direct, from: anna, text: 'Fate spedizioni?' }) })
    telegram.tell({ message: telegram.message({ ...direct, from: { id: 9, first_name: 'Luca' }, text: 'Sì, in tutta Italia' }) })
    await telegram.settled()
    telegram.tell({ message: telegram.message({ ...direct, chat: { ...direct.chat, id: -1_008 }, from: anna, text: 'Per un altro canale' }) })
    await telegram.settled()
    const threads = (await listConversations(context, org, { limit: 10 })).conversations
    expect(threads).toHaveLength(2)
    expect((await listConversationMessages(context, org, threads.find(thread => thread.id !== conversation!.id)!.id, { limit: 10 })).messages.map(message => message.direction).sort()).toEqual(['in', 'out'])
    expect(channel.id).toBe(conversation!.channelId)

    // Of a chat Telegram will not tell about: left out, and the ones after it still arrive.
    telegram.closed = -1_009
    telegram.tell({ message: telegram.message({ ...direct, chat: { ...direct.chat, id: telegram.closed }, from: anna, text: 'Da una chat chiusa' }) })
    telegram.tell({ message: telegram.message({ ...direct, from: anna, text: 'Grazie' }) })
    await telegram.settled()
    const after = (await listConversations(context, org, { limit: 10 })).conversations
    expect(after).toHaveLength(2)
    const direct77 = await listConversationMessages(context, org, after.find(thread => thread.id !== conversation!.id)!.id, { limit: 10 })
    expect(direct77.messages.map(message => message.text).sort()).toEqual(['Fate spedizioni?', 'Grazie', 'Sì, in tutta Italia'])
  })

  it('stores what is told twice once, and is told again of what could not be stored', async () => {
    await connect()
    const question = telegram.message({ chat: { id: anna.id, type: 'private' }, from: anna, text: 'Ciao' })
    await fixture.migrator.query('alter table conversations rename to conversations_away')
    telegram.tell({ message: question })
    telegram.tell({ message: question })
    // For longer than a few tries: an outage is no reason to leave it behind.
    const before = telegram.asked
    await expect.poll(() => telegram.asked - before, { timeout: 5_000 }).toBeGreaterThan(6)
    await fixture.migrator.query('alter table conversations_away rename to conversations')
    await telegram.settled()
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages).toHaveLength(1)
  })

  it('leaves behind one whose values the database refuses, and goes on', async () => {
    await connect()
    await fixture.migrator.query("alter table direct_messages add constraint refused check (text <> 'Rifiutato')")
    const personal = { id: anna.id, type: 'private' }
    telegram.tell({ message: telegram.message({ chat: personal, from: anna, text: 'Rifiutato' }) })
    telegram.tell({ message: telegram.message({ chat: personal, from: anna, text: 'Ciao' }) })
    await telegram.settled()
    await fixture.migrator.query('alter table direct_messages drop constraint refused')
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect((await listConversationMessages(context, org, conversation!.id, { limit: 10 })).messages.map(message => message.text)).toEqual(['Ciao'])
  })

  it('takes a change of its rights only from the channel and its group', async () => {
    const channel = await connect()
    const changes = () => db.$count(events, and(eq(events.kind, 'channel.access_changed'), eq(events.channelId, channel.id)))
    const changed = async (id: number) => {
      telegram.tell({ my_chat_member: { chat: { id, type: 'supergroup' }, new_chat_member: { status: 'administrator' } } })
      await telegram.settled()
    }
    const before = await changes()
    // Nothing new there.
    await changed(group.id)
    await db.update(channels).set({ grantedScopes: ['channel_posts', 'bot_messages'] })
    // Somebody added the bot to a group of theirs.
    await changed(-1_004)
    expect(await changes()).toBe(before)
    await changed(group.id)
    expect(await changes()).toBe(before + 1)
    expect((await db.select().from(channels))[0]!.grantedScopes).toContain('discussion_group')
  })

  it('says why nothing arrives, and asks for a new login when the bot is put out', async () => {
    const channel = await connect()
    telegram.otherReader = true
    telegram.tell({})
    await expect.poll(() => updates.problem(channel.id)).toContain('Another program')
    expect(await listChannels(context, org)).toMatchObject([{ messagesFailing: true }])
    await publish(channel.id)
    ahead += 60_000
    await collectDueResponses(context)
    const check = async () => (await db.select().from(responseChecks).where(eq(responseChecks.channelId, channel.id)))[0]!
    expect((await check()).state).toBe('unavailable')
    expect((await check()).nextCheckAt!.getTime()).toBeGreaterThan(context.now!().getTime() + 3_600_000)
    telegram.otherReader = false
    telegram.tell({})
    await expect.poll(() => updates.problem(channel.id)).toBeNull()
    // The comments are looked at again now, not a day later.
    expect((await check()).nextCheckAt!.getTime()).toBeLessThanOrEqual(context.now!().getTime())
    telegram.admin = false
    telegram.tell({ my_chat_member: { chat, new_chat_member: { status: 'left' } } })
    await expect.poll(async () => (await listChannels(context, org))[0]!.status).toBe('needs_reauth')
  })

  it('forgets a channel when it is disconnected, erased, or old', async () => {
    const channel = await connect()
    const { jobId } = await publish(channel.id)
    const copy = telegram.forward({ message_id: 11, text: 'Novità in bottega' })
    telegram.tell({ message: telegram.message({ chat: group, from: anna, text: 'Bello', message_thread_id: copy.message_id, reply_to_message: copy }) })
    await telegram.settled()
    const kept = async () => [await db.$count(telegramPosts), await db.$count(telegramComments)]
    expect(jobId).toBeTruthy()
    expect(await kept()).toEqual([1, 1])
    await applyRetention(context)
    expect(await kept()).toEqual([1, 1])
    await deletePost(context, jobId, { organizationId: org, byUserId: 'user-1' })
    expect(telegram.sent.at(-1)).toMatchObject({ method: 'deleteMessage', body: { message_id: 11 } })
    expect(await kept()).toEqual([0, 0])
    telegram.forward({ message_id: 11, text: 'Novità in bottega' })
    await telegram.settled()
    expect(await kept()).toEqual([1, 0])
    ahead = telegramRetentionMs + 3_600_000
    await applyRetention(context)
    expect(await kept()).toEqual([0, 0])

    telegram.forward({ message_id: 12, text: 'Un altro' })
    await telegram.settled()
    expect(await kept()).toEqual([1, 0])
    await disableChannel(context, org, channel.id)
    expect(await kept()).toEqual([0, 0])

    // Its bot is enough to connect it again: Telegram has no news of it being added.
    expect((await post({ botToken })).body.channels).toMatchObject([{ id: channel.id, status: 'active' }])
    telegram.forward({ message_id: 13, text: 'Ancora' })
    await telegram.settled()
    await eraseTenant(context, org)
    expect(await kept()).toEqual([0, 0])
    expect(await db.$count(channels)).toBe(0)
  })
})
