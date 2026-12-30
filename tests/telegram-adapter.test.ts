import { describe, expect, it } from 'vitest'
import type { ChannelKind } from '../src/db/schema.js'
import { TelegramAdapter, telegramCaptionMaxLength, type TelegramStore } from '../src/platforms/telegram/adapter.js'
import { TelegramClient } from '../src/platforms/telegram/client.js'
import { contentOf, correspondentOf, messagePlace, messageSchema, pollOf, postOf, postUrl, recipientOf, updateSchema } from '../src/platforms/telegram/updates.js'
import { RateLimited, ReauthRequired, type MediaFile, type MediaInfo, type PlatformPost, type PublishInput, type ReplyInput, type SendMessageInput } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'

const botId = 7_000_001
/** Put together here, so that no scan takes it for a real one. */
const token = [botId, 'x'.repeat(35)].join(':')
const chatId = -1_001_234_567_890
const groupId = -1_009_876_543_210
const channel = { id: 'c1', kind: 'telegram_channel' as ChannelKind, externalId: String(chatId) }

type Answer = (() => Response) | Error
const ok = (result: unknown) => () => new Response(JSON.stringify({ ok: true, result }))
const refused = (description: string, status = 400, parameters?: object) => () => new Response(JSON.stringify({ ok: false, error_code: status, description, parameters }), { status })
const chat = { id: chatId, type: 'channel', title: 'Bottega', username: 'bottega' }
const message = (id: number, over: object = {}) => ({ message_id: id, date: 1_798_500_000, chat, ...over })

/** Answers the requests in order, and keeps each as its method with what it carried; files by their size. */
function telegram(answers: Answer[], options: ConstructorParameters<typeof TelegramAdapter>[0] = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- whatever JSON the adapter sent
  const calls: Array<{ name: string, url: string, body: any }> = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body instanceof FormData
      ? Object.fromEntries([...init.body].map(([key, value]) => [key, typeof value === 'string' ? value : { file: value.name, type: value.type, size: value.size }]))
      : init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ name: url.split('/').at(-1)!, url, body })
    const answer = answers.shift()
    if (!answer) throw new Error('Unexpected request')
    if (answer instanceof Error) throw answer
    return answer()
  }) as typeof fetch
  return { calls, adapter: new TelegramAdapter({ ...options, fetch: fetcher }) }
}

function store(over: Partial<TelegramStore> = {}) {
  const kept: unknown[][] = []
  const keep = (name: string) => async (...values: unknown[]) => { kept.push([name, ...values]) }
  return { kept, store: { posts: async () => [], comments: async () => [], thread: async () => null, numbers: async () => null, recordPost: keep('post'), recordComment: keep('comment'),
    editComment: keep('edit'), forgetComment: keep('forget'), forgetPost: keep('forgetPost'), ...over } as TelegramStore }
}

const image = (id: string): MediaFile => ({ ...mediaFile(id, `${id}.jpg`, 'image/jpeg', Buffer.from('photo')), width: 800, height: 600 })
const video = (id: string): MediaFile => ({ ...mediaFile(id, `${id}.mp4`, 'video/mp4', Buffer.from('video!')), width: 1080, height: 1920 })
const post = (over: Partial<PublishInput> = {}): PublishInput => ({ attemptId: 'a1', channel, token, content: 'Buongiorno', media: [], settings: {}, ...over })
const reply = (over: Partial<ReplyInput> = {}): ReplyInput => ({ channel, token, postExternalId: '12', targetExternalId: `${groupId}:55`, text: 'Grazie!', ...over })
const send = (over: Partial<SendMessageInput> = {}): SendMessageInput => ({ channel, token, recipientExternalId: '42', text: 'Ciao', ...over })
const info = (mimeType: string, over: Partial<MediaInfo> = {}): MediaInfo => ({ id: mimeType, mimeType, sizeBytes: 1_000, width: null, height: null, ...over })
const admin = ok({ status: 'administrator', can_post_messages: true })

describe('connecting a Telegram channel', () => {
  it('asks what the bot may do in the channel and in its discussion group', async () => {
    const { adapter, calls } = telegram([ok({ ...chat, linked_chat_id: groupId }), admin, ok({ status: 'administrator' })])
    expect(await adapter.connectChannel({ token, channel: '@bottega' })).toEqual({ kind: 'telegram_channel', externalId: String(chatId), name: 'Bottega', token, tokenExpiresAt: null, parentExternalId: String(botId),
      grantedScopes: ['channel_posts', 'bot_messages', 'discussion_group'], access: { expiresAt: null, dataAccessExpiresAt: null } })
    expect(calls.map(call => [call.name, call.body])).toEqual([['getChat', { chat_id: '@bottega' }], ['getChatMember', { chat_id: chatId, user_id: botId }], ['getChatMember', { chat_id: groupId, user_id: botId }]])
  })

  it.each([
    ['no discussion group', [ok(chat), admin]],
    ['a group the bot is not in', [ok({ ...chat, linked_chat_id: groupId }), admin, refused('Bad Request: chat not found')]],
    ['a group where it is a plain member', [ok({ ...chat, linked_chat_id: groupId }), admin, ok({ status: 'member' })]],
  ])('connects without comments: %s', async (_name, answers) => {
    expect((await telegram(answers).adapter.connectChannel({ token, channel: '@bottega' })).grantedScopes).toEqual(['channel_posts', 'bot_messages'])
  })

  it.each([
    [[ok(chat), ok({ status: 'member' })], 'bot_not_admin'], [[ok(chat), ok({ status: 'administrator', can_post_messages: false })], 'bot_not_admin'],
    [[refused('Unauthorized', 401)], 'bot_not_admin'], [[refused('Bad Request: username not occupied')], 'channel_not_found'],
    [[ok({ ...chat, type: 'supergroup' }), admin], 'not_a_channel'], [[new Error('down')], 'platform_unavailable'],
  ] as Array<[Answer[], string]>)('says why it did not connect (%#)', async (answers, code) => {
    await expect(telegram(answers).adapter.connectChannel({ token, channel: '@bottega' })).rejects.toMatchObject({ code })
  })

  it('refuses a token that is no bot\'s, and a bot another program listens to', async () => {
    const me = ok({ id: botId, is_bot: true, username: 'bottega_bot' })
    expect(await telegram([me, ok({ url: '' })]).adapter.checkBot(token)).toEqual({ username: 'bottega_bot' })
    await expect(telegram([refused('Unauthorized', 401)]).adapter.checkBot(token)).rejects.toMatchObject({ code: 'login_refused' })
    await expect(telegram([me, ok({ url: 'https://altro.example/hook' })]).adapter.checkBot(token)).rejects.toMatchObject({ code: 'bot_in_use' })
  })

  it('never repeats the token in an error', async () => {
    const failing = new TelegramClient({ fetch: (async () => new Response(JSON.stringify({ ok: false, description: `bad ${token}` }), { status: 400 })) as unknown as typeof fetch })
    const lost = new TelegramClient({ fetch: (async (url: string) => { throw new Error(`could not reach ${url}`) }) as unknown as typeof fetch })
    for (const client of [failing, lost]) {
      const error = await client.call(token, 'getMe').catch((thrown: unknown) => thrown as Error)
      expect(`${(error as Error).stack} ${JSON.stringify(error)}`).not.toContain('x'.repeat(35))
    }
    const download = await lost.download(token, 'photos/file_1.jpg').catch((thrown: unknown) => thrown as Error)
    expect((download as Error).stack).not.toContain('x'.repeat(35))
  })
})

describe('publishing to a Telegram channel', () => {
  it('sends a text, quietly when asked to', async () => {
    const { store: kept, kept: written } = store()
    const { adapter, calls } = telegram([ok(message(12, { text: 'Buongiorno' }))], { store: kept })
    expect(await adapter.publish(null, post({ settings: { notifySubscribers: false } }))).toEqual({ kind: 'published', externalId: '12', url: 'https://t.me/bottega/12' })
    expect(calls).toMatchObject([{ name: 'sendMessage', body: { chat_id: String(chatId), text: 'Buongiorno', disable_notification: true } }])
    expect(written).toMatchObject([['post', channel, { messageId: 12, type: 'text', text: 'Buongiorno' }]])
  })

  it('sends one photo or video as the method\'s own file, and several as an album', async () => {
    const { adapter, calls } = telegram([ok(message(12)), ok(message(13)), ok([message(14, { media_group_id: 'g' }), message(15, { media_group_id: 'g' })])])
    await adapter.publish(null, post({ media: [image('a')] }))
    await adapter.publish(null, post({ media: [video('b')], content: '' }))
    expect(await adapter.publish(null, post({ media: [image('a'), video('b')] }))).toEqual({ kind: 'published', externalId: '14,15', url: 'https://t.me/bottega/14' })
    expect(calls[0]).toMatchObject({ name: 'sendPhoto', body: { caption: 'Buongiorno', photo: { file: 'a.jpg', type: 'image/jpeg', size: 5 } } })
    expect(calls[1]!.body).toEqual({ chat_id: String(chatId), width: '1080', height: '1920', supports_streaming: 'true', video: { file: 'b.mp4', type: 'video/mp4', size: 6 } })
    expect(calls[2]).toMatchObject({ name: 'sendMediaGroup', body: { file0: { file: 'a.jpg' }, file1: { file: 'b.mp4' } } })
    expect(JSON.parse(calls[2]!.body.media)).toEqual([{ type: 'photo', media: 'attach://file0', caption: 'Buongiorno' }, { type: 'video', media: 'attach://file1', width: 1080, height: 1920, supports_streaming: true }])
  })

  it('asks a poll', async () => {
    const { adapter, calls } = telegram([ok(message(12, { poll: { id: 'p1', question: 'Quale?', options: [{ text: 'A', voter_count: 0 }, { text: 'B', voter_count: 0 }], total_voter_count: 0 } }))])
    await adapter.publish(null, post({ content: 'Quale?', settings: { poll: ['A', 'B'] } }))
    expect(calls).toMatchObject([{ name: 'sendPoll', body: { question: 'Quale?', options: [{ text: 'A' }, { text: 'B' }] } }])
  })

  it('is published even when its record cannot be kept', async () => {
    const failures: string[] = []
    const { store: kept } = store({ recordPost: async () => { throw new Error('database down') } })
    const { adapter } = telegram([ok(message(12))], { store: kept, onRecordFailed: channelId => failures.push(channelId) })
    expect(await adapter.publish(null, post())).toMatchObject({ kind: 'published' })
    expect(failures).toEqual(['c1'])
  })

  const cause = (code: string) => Object.assign(new Error('fetch failed'), { cause: { code } })
  it.each([
    [refused('Unauthorized', 401), { kind: 'failed', retryable: false, code: 'auth', reauth: true }],
    [refused('Forbidden: bot is not a member of the channel chat', 403), { kind: 'failed', retryable: false, code: 'bot_not_admin', reauth: true }],
    [refused('Bad Request: need administrator rights in the channel chat'), { kind: 'failed', code: 'bot_not_admin', reauth: true }],
    [refused('Too Many Requests: retry after 9', 429, { retry_after: 9 }), { kind: 'failed', retryable: true, code: 'rate_limited', retryAt: expect.any(Date) }],
    [refused('Bad Request: PHOTO_INVALID_DIMENSIONS'), { kind: 'failed', retryable: false, code: 'rejected' }],
    [cause('ECONNREFUSED'), { kind: 'failed', retryable: true, code: 'unreachable' }],
    // Telegram may have posted: nobody tries again on their own.
    [cause('ECONNRESET'), { kind: 'uncertain', code: 'response_lost' }], [refused('Internal', 500), { kind: 'uncertain' }],
    [() => new Response('<html>', { status: 502 }), { kind: 'uncertain' }], [() => new Response('<html>'), { kind: 'uncertain' }], [ok({ nothing: true }), { kind: 'uncertain', code: 'unexpected_response' }],
  ] as Array<[Answer, object]>)('tells a refusal from an unknown outcome (%#)', async (answer, outcome) => {
    expect(await telegram([answer]).adapter.publish(null, post())).toMatchObject(outcome)
  })

  it('finds a post whose answer was lost by its copy in the discussion group, and never says that there is none', async () => {
    const found: PlatformPost = { externalId: '12', type: 'text', text: 'Buongiorno a tutti', url: 'https://t.me/bottega/12', publishedAt: new Date('2026-12-29T10:00:05Z') }
    const input = { attemptId: 'a1', channel, token, content: 'Buongiorno a tutti', settings: {}, since: new Date('2026-12-29T10:00:00Z'), excludeExternalIds: [] }
    expect(await telegram([], { store: store({ posts: async () => [found] }).store }).adapter.reconcile(null, input)).toMatchObject({ kind: 'published', externalId: '12' })
    expect(await telegram([], { store: store().store }).adapter.reconcile(null, input)).toMatchObject({ kind: 'ambiguous' })
  })
})

describe('what a Telegram post may be', () => {
  const { adapter } = telegram([])
  const check = (settings: Record<string, unknown>, media: MediaInfo[], content = 'Ciao') => () => adapter.validateSettings('telegram_channel', settings, media, content)
  const photo = info('image/jpeg', { width: 800, height: 600 })
  it.each([
    [{}, []], [{ format: 'post', notifySubscribers: false, firstComment: 'Primo' }, [photo]], [{}, Array.from({ length: 10 }, () => photo)], [{ poll: ['Sì', 'No'] }, []],
    [{}, [info('video/mp4', { sizeBytes: 50 * 1024 * 1024 })], ''],
  ] as Array<[Record<string, unknown>, MediaInfo[], string?]>)('takes %#', (settings, media, content) => {
    expect(check(settings, media, content)).not.toThrow()
  })
  it.each([
    [{}, [], ' ', 'empty_post'], [{}, [photo], 'x'.repeat(telegramCaptionMaxLength + 1), 'content_too_long'],
    [{}, Array.from({ length: 11 }, () => photo), 'Ciao', 'too_many_media'], [{}, [info('image/webp')], 'Ciao', 'unsupported_media'], [{}, [info('image/jpeg', { sizeBytes: 11 * 1024 * 1024 })], 'Ciao', 'unsupported_media'],
    [{}, [info('image/png', { width: 9_000, height: 1_500 })], 'Ciao', 'unsupported_media'], [{}, [info('image/png', { width: 2_100, height: 100 })], 'Ciao', 'unsupported_media'],
    [{}, [1, 2].map(() => info('video/mp4', { sizeBytes: 30 * 1024 * 1024 })), 'Ciao', 'media_too_large'], [{ title: 'x' }, [], 'Ciao', 'invalid_settings'],
    [{ poll: ['Sì', 'sì'] }, [], 'Ciao', 'invalid_settings'], [{ poll: ['Sì'] }, [], 'Ciao', 'invalid_settings'], [{ poll: ['Sì', 'x'.repeat(101)] }, [], 'Ciao', 'invalid_settings'],
    [{ poll: ['Sì', 'No'] }, [photo], 'Ciao', 'invalid_settings'], [{ poll: ['Sì', 'No'] }, [], 'x'.repeat(301), 'content_too_long'], [{ poll: ['Sì', 'No'] }, [], '', 'invalid_settings'],
  ] as Array<[Record<string, unknown>, MediaInfo[], string, string]>)('refuses %#', (settings, media, content, code) => {
    expect(check(settings, media, content)).toThrow(expect.objectContaining({ code }))
  })
})

describe('comments on Telegram', () => {
  it('answers in the discussion group and keeps the answer, which the bot is not told of', async () => {
    const { store: kept, kept: written } = store()
    const { adapter, calls } = telegram([ok({ message_id: 56, date: 1_798_500_060, chat: { id: groupId, type: 'supergroup' }, from: { id: botId, first_name: 'Bottega', username: 'bottega_bot' } })], { store: kept })
    expect(await adapter.reply(null, reply())).toEqual({ kind: 'sent', externalId: `${groupId}:56` })
    expect(calls).toMatchObject([{ name: 'sendMessage', body: { chat_id: groupId, text: 'Grazie!', reply_parameters: { message_id: 55 } } }])
    expect(written).toMatchObject([['comment', channel, 12, { externalId: `${groupId}:56`, parentExternalId: `${groupId}:55`, text: 'Grazie!', fromChannel: true }]])
  })

  it('waits with a first comment for the post\'s place in the group', async () => {
    const input = { channel, token, postExternalId: '14,15', text: 'Primo!' }
    expect(await telegram([], { store: store().store }).adapter.firstComment(null, input)).toMatchObject({ kind: 'failed', retryable: true, code: 'post_not_ready' })
    const { adapter, calls } = telegram([ok({ message_id: 90, date: 1, chat: { id: groupId, type: 'supergroup' } })], { store: store({ thread: async () => ({ chatId: String(groupId), messageId: 80 }) }).store })
    expect(await adapter.firstComment(null, input)).toEqual({ kind: 'sent', externalId: `${groupId}:90` })
    expect(calls[0]!.body.reply_parameters).toEqual({ message_id: 80 })
  })

  it.each([
    [refused('Bad Request: message to be replied not found'), { kind: 'failed', code: 'comment_gone', retryable: false }],
    [refused('Forbidden: bot was kicked from the supergroup chat', 403), { kind: 'failed', code: 'missing_permission', permission: 'discussion_group' }],
    [Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } }), { kind: 'uncertain' }],
  ] as Array<[Answer, object]>)('says why an answer did not go out (%#)', async (answer, outcome) => {
    expect(await telegram([answer]).adapter.reply(null, reply())).toMatchObject(outcome)
  })

  it('does not send an answer after its deadline', async () => {
    const { adapter, calls } = telegram([])
    expect(await adapter.reply(null, reply({ deadlineInMs: () => 0 }))).toMatchObject({ kind: 'failed', code: 'too_late' })
    expect(calls).toEqual([])
  })

  it('says why no comment arrives', async () => {
    const input = { channel, token, externalId: '12' } as Parameters<TelegramAdapter['responses']>[1]
    const read = async (answers: Answer[], options: ConstructorParameters<typeof TelegramAdapter>[0] = {}) => telegram(answers, { store: store().store, ...options }).adapter.responses(null, input)
    expect(await read([], { readerProblem: () => 'Another program' })).toEqual({ kind: 'unavailable', reason: 'Another program' })
    expect(await read([ok(chat), admin])).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('no discussion group') })
    expect(await read([ok({ ...chat, linked_chat_id: groupId }), admin, ok({ status: 'left' })])).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('not an administrator') })
    expect(await read([ok({ ...chat, linked_chat_id: groupId }), admin, ok({ status: 'administrator' })])).toEqual({ kind: 'ok', responses: [] })
  })
})

describe('changing what is on Telegram', () => {
  const target = { channel, token, postExternalId: '14,15' } as Parameters<TelegramAdapter['deletePost']>[1]
  it('deletes an album whole, the first message last, and takes one that is gone for deleted', async () => {
    const { store: kept, kept: written } = store()
    const { adapter, calls } = telegram([refused('Bad Request: message to delete not found'), ok(true)], { store: kept })
    expect(await adapter.deletePost(null, target)).toEqual({ kind: 'done' })
    expect(written).toEqual([['forgetPost', channel.id, [14, 15]]])
    expect(calls.map(call => call.body)).toEqual([{ chat_id: chatId, message_id: 15 }, { chat_id: chatId, message_id: 14 }])
    expect(await telegram([refused('Bad Request: message can\'t be deleted')]).adapter.deletePost(null, target)).toMatchObject({ kind: 'failed', retryable: false, code: 'too_late' })
    // Deleting twice does no harm: a lost answer is tried again.
    expect(await telegram([new Error('x')]).adapter.deletePost(null, target)).toMatchObject({ kind: 'failed', retryable: true })
  })

  it('corrects a text, or the caption of a photo', async () => {
    const { store: kept, kept: written } = store()
    const { adapter, calls } = telegram([refused('Bad Request: there is no text in the message to edit'), ok(message(14, { caption: 'Nuovo', photo: [] }))], { store: kept })
    expect(await adapter.editPost(null, { ...target, content: 'Nuovo' } as Parameters<TelegramAdapter['editPost']>[1])).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.name, call.body.text ?? call.body.caption])).toEqual([['editMessageText', 'Nuovo'], ['editMessageCaption', 'Nuovo']])
    expect(written).toMatchObject([['post', channel, { messageId: 14, text: 'Nuovo' }]])
    expect(await telegram([refused('Bad Request: message is not modified')]).adapter.editPost(null, { ...target, content: 'x' } as Parameters<TelegramAdapter['editPost']>[1])).toEqual({ kind: 'done' })
  })
})

describe('messages on Telegram', () => {
  it('writes to a person, and to a person of the channel\'s own messages', async () => {
    const { adapter, calls } = telegram([ok({ message_id: 5, date: 1, chat: { id: 42, type: 'private' } }), ok({ message_id: 6, date: 1, chat: { id: -100_5, type: 'supergroup' } })])
    expect(await adapter.sendMessage(null, send({ quoted: { externalId: '42:3' } as SendMessageInput['quoted'] }))).toEqual({ kind: 'sent', externalId: '42:5' })
    expect(await adapter.sendMessage(null, send({ recipientExternalId: '-1005/77' }))).toEqual({ kind: 'sent', externalId: '-1005:6' })
    expect(calls.map(call => call.body)).toEqual([{ chat_id: 42, text: 'Ciao', reply_parameters: { message_id: 3 } }, { chat_id: -1005, direct_messages_topic_id: 77, text: 'Ciao' }])
  })

  it.each([['image/jpeg', 'sendPhoto', 'photo'], ['video/mp4', 'sendVideo', 'video'], ['audio/mp4', 'sendAudio', 'audio'], ['application/pdf', 'sendDocument', 'document']])('sends a file as itself: %s', async (mimeType, name, field) => {
    const { adapter, calls } = telegram([ok({ message_id: 5, date: 1, chat: { id: 42, type: 'private' } })])
    await adapter.sendMessage(null, send({ text: '', file: { name: 'f', mimeType, bytes: Buffer.from('abc') } as SendMessageInput['file'] }))
    expect(calls[0]).toMatchObject({ name, body: { chat_id: '42', [field]: { type: mimeType, size: 3 } } })
  })

  it.each([
    [refused('Forbidden: bot was blocked by the user', 403), 'recipient_unavailable'], [refused('Bad Request: chat not found'), 'recipient_unknown'], [refused('Bad Request: message to be replied not found'), 'quote_gone'],
  ])('says why a message did not go out (%#)', async (answer, code) => {
    expect(await telegram([answer]).adapter.sendMessage(null, send({ quoted: { externalId: '42:3' } as SendMessageInput['quoted'] }))).toMatchObject({ kind: 'failed', retryable: false, code })
  })

  it('corrects a message the bot wrote, and says when it cannot', async () => {
    const edit = { channel, token, recipientExternalId: '-1005/77', messageExternalId: '-1005:6', text: 'Corretto' }
    const { adapter, calls } = telegram([ok({ message_id: 6, date: 1, chat: { id: -100_5, type: 'supergroup' } })])
    expect(await adapter.editMessage(null, edit)).toEqual({ kind: 'done' })
    expect(calls).toMatchObject([{ name: 'editMessageText', body: { chat_id: -1005, message_id: 6, text: 'Corretto' } }])
    for (const [answer, outcome] of [
      [refused('Bad Request: message is not modified'), { kind: 'done' }], [refused('Bad Request: message to edit not found'), { retryable: false, code: 'message_gone' }],
      // Another administrator's.
      [refused('Bad Request: message can\'t be edited'), { retryable: false, code: 'rejected' }],
      // It may read so there now.
      [new Error('x'), { kind: 'uncertain', code: 'response_lost' }],
    ] as const) expect(await telegram([answer]).adapter.editMessage(null, edit)).toMatchObject(outcome)
    expect(await telegram([new Error('x')]).adapter.deleteMessage(null, edit)).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
  })

  it('hands over a file, and says when there is none', async () => {
    const input = { channel, token, mediaId: 'AgACAgIAAxkBAAIB', maxBytes: 1_000 }
    const { adapter, calls } = telegram([ok({ file_path: 'photos/file_1.jpg', file_size: 5 }), () => new Response('photo', { headers: { 'content-length': '5' } })])
    const result = await adapter.downloadMedia(null, input)
    expect(result).toMatchObject({ kind: 'ok', mimeType: 'image/jpeg', sizeBytes: 5 })
    expect(calls[1]!.url).toBe(`https://api.telegram.org/file/bot${token}/photos/file_1.jpg`)
    expect(await telegram([ok({ file_path: 'v.mp4', file_size: 5_000 })]).adapter.downloadMedia(null, input)).toEqual({ kind: 'unavailable', reason: 'too_large' })
    expect(await telegram([refused('Bad Request: wrong file_id')]).adapter.downloadMedia(null, input)).toEqual({ kind: 'unavailable', reason: 'gone' })
    expect(await telegram([]).adapter.downloadMedia(null, { ...input, mediaId: '../x' })).toEqual({ kind: 'unavailable', reason: 'gone' })
  })

  it('stops reading when Telegram asks to wait, and asks for a new login when the bot is out', async () => {
    const input = { channel, token } as Parameters<TelegramAdapter['accountMetrics']>[1]
    expect(await telegram([ok(1_234)]).adapter.accountMetrics(null, input)).toEqual({ values: { followers: 1_234 }, unavailable: ['views'] })
    await expect(telegram([refused('Too Many Requests', 429, { retry_after: 5 })]).adapter.accountMetrics(null, input)).rejects.toBeInstanceOf(RateLimited)
    await expect(telegram([refused('Forbidden: bot was kicked from the channel chat', 403)]).adapter.accountMetrics(null, input)).rejects.toBeInstanceOf(ReauthRequired)
  })
})

describe('what Telegram tells a bot', () => {
  const parse = (over: object) => messageSchema.parse(message(1, over))
  const file = (over: object = {}) => ({ file_id: 'BQACAgIAAxkBAAIC', ...over })
  it.each([
    [{ text: 'Ciao' }, { text: 'Ciao', attachments: [] }],
    [{ caption: 'Qui', photo: [file({ file_id: 'small-small-1' }), file()] }, { text: 'Qui', attachments: [{ type: 'image', mimeType: 'image/jpeg', mediaId: 'BQACAgIAAxkBAAIC' }] }],
    [{ document: file({ file_name: 'listino.pdf', mime_type: 'application/pdf' }) }, { text: '', attachments: [{ type: 'file', name: 'listino.pdf', mimeType: 'application/pdf', mediaId: 'BQACAgIAAxkBAAIC' }] }],
    // A bot cannot fetch so large a file.
    [{ video: file({ file_size: 30_000_000 }) }, { text: '', attachments: [{ type: 'video' }] }],
    [{ voice: file({ mime_type: 'audio/ogg' }) }, { text: '', attachments: [{ type: 'audio', mimeType: 'audio/ogg', mediaId: 'BQACAgIAAxkBAAIC' }] }],
    [{ location: { latitude: 45.5, longitude: 10.2 } }, { text: '', attachments: [{ type: 'location', name: '45.5, 10.2' }] }],
    [{ venue: { title: 'Bottega', address: 'Via Roma 1', location: { latitude: 45.5, longitude: 10.2 } }, location: { latitude: 45.5, longitude: 10.2 } }, { text: '', attachments: [{ type: 'location', name: 'Bottega, Via Roma 1 (45.5, 10.2)' }] }],
    [{ contact: { first_name: 'Anna', last_name: 'Rossi', phone_number: '393401234567' } }, { text: '', attachments: [{ type: 'contacts', name: 'Anna Rossi, 393401234567' }] }],
    [{ dice: { value: 3 } }, { text: '', attachments: [{ type: 'unsupported' }] }], [{ poll: 'not a poll' }, { text: '', attachments: [{ type: 'unsupported' }] }],
    [{ new_chat_members: [{ id: 1 }] }, null], [{ pinned_message: {} }, null],
  ] as Array<[object, object | null]>)('reads a message (%#)', (over, content) => {
    expect(contentOf(parse(over))).toEqual(content)
  })

  it('knows a person of the bot\'s own chat and of the channel\'s messages, and who answered them', () => {
    const anna = { id: 42, first_name: 'Anna', last_name: 'Rossi', username: 'annar' }
    expect(correspondentOf(parse({ chat: { id: 42, type: 'private' }, from: anna }))).toEqual({ userId: '42', name: 'Anna Rossi', username: 'annar', fromMe: false })
    const direct = { chat: { id: -1005, type: 'supergroup', is_direct_messages: true }, direct_messages_topic: { topic_id: 77, user: anna } }
    expect(correspondentOf(parse({ ...direct, from: anna }))).toMatchObject({ userId: '-1005/77', fromMe: false })
    expect(correspondentOf(parse({ ...direct, from: { id: 9 } }))).toMatchObject({ userId: '-1005/77', name: 'Anna Rossi', fromMe: true })
    expect(correspondentOf(parse({ chat: { id: groupId, type: 'supergroup' }, from: anna }))).toBeNull()
    expect(recipientOf('-1005/77')).toEqual({ chat_id: -1005, direct_messages_topic_id: 77 })
    expect(recipientOf('@anna')).toBeNull()
  })

  it('names a post by its public address, or by that of a private channel', () => {
    expect(postUrl(chat, 12)).toBe('https://t.me/bottega/12')
    expect(postUrl({ id: chatId }, 12)).toBe('https://t.me/c/1234567890/12')
    expect(messagePlace(`${chatId}:12`)).toEqual({ chatId, messageId: 12 })
    expect(messagePlace('12')).toBeNull()
  })

  it('takes a poll\'s question for the post\'s text, and its votes as shares', () => {
    const poll = { id: 'p1', question: 'Quale?', options: [{ text: 'A', voter_count: 3 }, { text: 'B', voter_count: 1 }], total_voter_count: 4 }
    expect(postOf(parse({ poll }))).toMatchObject({ type: 'other', text: 'Quale?', pollId: 'p1' })
    expect(pollOf(updateSchema.parse({ update_id: 1, poll }).poll!)).toEqual({ options: [{ text: 'A', share: 0.75 }, { text: 'B', share: 0.25 }], votes: 4, closesAt: null })
  })
})
