import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { conversationBackoffMs, windowOpenUntil } from '../src/conversations.js'
import { messageDigest, messageFits, messageRequestKey, messageSubmissionSchema, windowOpenAt } from '../src/messages.js'
import { InstagramLoginAdapter } from '../src/platforms/instagram/adapter.js'
import { MetaAdapter } from '../src/platforms/meta/adapter.js'
import { attachmentOf, personReaction } from '../src/platforms/meta/messages.js'
import { RateLimited, type FindMessageInput, type ResolvedProviderApp, type MediaDownloadInput, type SendMessageInput } from '../src/platforms/types.js'

// Every platform call goes to a recorded fake; nothing here reaches a real platform.
interface Call { method: string, url: URL, body: unknown }
type Reply = (call: Call) => Response | Promise<Response>

function recorder(replies: Reply[]) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), body: init?.body }
    calls.push(call)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected call ${call.method} ${call.url}`)
    return reply(call)
  }) as typeof fetch
  return { calls, fetcher }
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const graphError = (status: number, code: number, extra: Record<string, unknown> = {}) => json({ error: { message: 'boom', code, ...extra } }, status)
const timeout = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
const refused = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }
const unreadable = () => new Response('not json', { status: 200 })

const metaApp: ResolvedProviderApp = { id: 'meta-test', platform: 'meta', externalAppId: '111', secret: 'app-secret-123', settings: {} }
const instagramApp: ResolvedProviderApp = { id: 'instagram-test', platform: 'instagram', externalAppId: '158', secret: 'ig-secret-123', settings: {} }
const meta = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new MetaAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/cb', fetch: fetcher }) }
}
const instagramLogin = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new InstagramLoginAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/ig', fetch: fetcher }) }
}

const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
const igAccount = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000', handle: 'bottega' }
const sendInput = (channel: SendMessageInput['channel']): SendMessageInput => ({ channel, token: 'token-abc', recipientExternalId: '24000000000000001', text: 'Ciao Mario!' })
const since = new Date('2030-01-01T10:00:00Z')
const findInput = (channel: FindMessageInput['channel'], overrides: Partial<FindMessageInput> = {}): FindMessageInput => ({
  channel, token: 'token-abc', conversationExternalId: 't_100', text: 'Ciao  Mario!', since, excludeExternalIds: [], ...overrides })

describe('direct message keys, window and length', () => {
  it('computes the digest and request key the dashboard computes', () => {
    const digest = messageDigest({ conversationId: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a', text: 'Ciao Mario!' })
    expect(digest).toBe(createHash('sha256').update('["social-message-v1","0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a","Ciao Mario!"]').digest('hex'))
    expect(messageRequestKey('org-a', 'msg-1', 3, digest))
      .toBe(createHash('sha256').update(`["social-message-send-v1","org-a","msg-1",3,"${digest}"]`).digest('hex'))
  })

  it('binds a photo in place of text, never both, and only by a person', () => {
    const conversationId = '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a'
    const mediaId = '7c1f0c55-0d6e-4b7a-9a51-0b6f1f4f2b11'
    const digest = messageDigest({ conversationId, text: '', mediaId })
    expect(messageDigest({ conversationId, text: 'Sì', replyToId: mediaId }))
      .toBe(createHash('sha256').update(`["social-message-quote-v1","${conversationId}","${mediaId}","Sì"]`).digest('hex'))
    expect(digest).toBe(createHash('sha256').update(`["social-message-photo-v1","${conversationId}","${mediaId}"]`).digest('hex'))
    const base = { requestKey: 'a'.repeat(64), messageId: 'msg-1', revision: 1, digest, conversationId, approvedByUserId: 'u', approvedAt: '2030-01-01T10:00:00Z',
      sendAt: '2030-01-01T10:01:00Z' }
    const accepts = (value: object) => messageSubmissionSchema.safeParse({ ...base, ...value }).success
    expect(accepts({ text: '', mediaId })).toBe(true)
    expect(accepts({ text: 'Ciao' })).toBe(true)
    expect(accepts({ text: '' })).toBe(false)
    expect(accepts({ text: 'Ciao', mediaId })).toBe(false)
    expect(accepts({ text: '', mediaId, approvedVia: 'automation', draftId: mediaId })).toBe(false)
  })

  it('keeps the window open 24 hours from the person\'s last message, closed when they never wrote', () => {
    const last = new Date('2030-01-01T10:00:00Z')
    expect(windowOpenUntil(last)).toEqual(new Date('2030-01-02T10:00:00Z'))
    expect(windowOpenUntil(null)).toBeNull()
    expect(windowOpenAt(last, new Date('2030-01-02T10:00:00Z'))).toBe(true)
    expect(windowOpenAt(last, new Date('2030-01-02T10:00:01Z'))).toBe(false)
    expect(windowOpenAt(null, last)).toBe(false)
  })

  it('counts characters on Messenger and UTF-8 bytes on Instagram', () => {
    expect(messageFits({ maxLength: 2_000, unit: 'characters' }, 'è'.repeat(2_000))).toBe(true)
    expect(messageFits({ maxLength: 2_000, unit: 'characters' }, 'x'.repeat(2_001))).toBe(false)
    expect(messageFits({ maxLength: 1_000, unit: 'bytes' }, 'x'.repeat(1_000))).toBe(true)
    // Two bytes each: 501 of them are 1,002 bytes.
    expect(messageFits({ maxLength: 1_000, unit: 'bytes' }, 'è'.repeat(501))).toBe(false)
  })

  it('counts characters, not UTF-16 units, so a WhatsApp text of 2,501 emoji passes the submission schema', () => {
    const messageId = 'msg-1'
    const conversationId = '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a'
    const submission = (text: string) => {
      const digest = messageDigest({ conversationId, text })
      return { requestKey: messageRequestKey('org-a', messageId, 1, digest), messageId, revision: 1, digest, conversationId, text,
        approvedByUserId: 'user-1', approvedAt: '2030-01-01T10:00:00Z', sendAt: '2030-01-01T10:01:00Z' }
    }
    // 2,501 emoji are 2,501 characters but 5,002 UTF-16 units: WhatsApp takes them.
    const astral = '😀'.repeat(2_501)
    expect(astral.length).toBe(5_002)
    expect(messageSubmissionSchema.safeParse(submission(astral)).success).toBe(true)
    expect(messageFits({ maxLength: 4_096, unit: 'characters' }, astral)).toBe(true)
    // Past the platform's limit messageFits() refuses it; the schema cap only bounds the request at 5,000 characters.
    expect(messageFits({ maxLength: 4_096, unit: 'characters' }, 'x'.repeat(4_097))).toBe(false)
    expect(messageSubmissionSchema.safeParse(submission('x'.repeat(4_097))).success).toBe(true)
    expect(messageSubmissionSchema.safeParse(submission('x'.repeat(5_001))).success).toBe(false)
    expect(messageSubmissionSchema.safeParse(submission(' x')).success).toBe(false)
  })

  it('backs a rate-limited channel off 15 minutes, doubling to 4 hours', () => {
    expect([1, 2, 3, 4, 5, 9].map(conversationBackoffMs).map(ms => ms / 60_000)).toEqual([15, 30, 60, 120, 240, 240])
  })

  it('keeps an attachment\'s kind and name, never its URL, and whether its file can be asked for', () => {
    expect(attachmentOf({ mime_type: 'image/jpeg', name: 'foto.jpg', image_data: { url: 'https://cdn.example/x' } })).toEqual({ type: 'image', name: 'foto.jpg', mediaId: 'message' })
    expect(attachmentOf({ video_data: { url: 'https://cdn.example/v' } })).toEqual({ type: 'video', mediaId: 'message' })
    expect(attachmentOf({ mime_type: 'application/pdf', name: 'menu.pdf', file_url: 'https://cdn.example/f' })).toEqual({ type: 'file', name: 'menu.pdf', mediaId: 'message' })
    // Without an address there is nothing to ask for.
    expect(attachmentOf({ mime_type: 'audio/mp4', image_data: {}, file_url: 'http://cdn.example/f' })).toEqual({ type: 'image' })
    expect(attachmentOf({})).toEqual({ type: 'other' })
  })
})

describe('Meta direct messages', () => {
  it('names what each kind needs', () => {
    const { adapter } = meta([])
    const photo = { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 8 * 1024 * 1024 }
    const video = { mimeTypes: ['video/mp4'], maxBytes: 25 * 1024 * 1024 }
    const audio = { mimeTypes: ['audio/mp4'], maxBytes: 25 * 1024 * 1024 }
    const document = { mimeTypes: ['application/pdf'], maxBytes: 25 * 1024 * 1024 }
    expect(adapter.messageRules('facebook_page')).toEqual({ platform: 'messenger', permission: 'pages_messaging', maxLength: 2_000, unit: 'characters', photo, video, audio, document, reactions: true, quotes: true, privateReplyDays: 7 })
    expect(adapter.messageRules('instagram_account')).toEqual({ platform: 'instagram', permission: 'instagram_manage_messages', maxLength: 1_000, unit: 'bytes', photo, video, audio, document, reactions: true, quotes: true, privateReplyDays: 7 })
    expect(instagramLogin([]).adapter.messageRules('instagram_account'))
      .toEqual({ platform: 'instagram', permission: 'instagram_business_manage_messages', maxLength: 1_000, unit: 'bytes', photo, video, audio, document, reactions: true, quotes: true, privateReplyDays: 7 })
  })

  it('lists a Page\'s Messenger conversations with the other participant', async () => {
    const { adapter, calls } = meta([json({ data: [
      { id: 't_100', updated_time: '2030-01-01T10:05:00+0000', participants: { data: [{ id: page.externalId, name: 'Bottega' },
        { id: '24000000000000001', name: 'Mario Rossi', email: 'x@facebook.com' }] } },
      { id: 't_bad=', updated_time: '2030-01-01T10:00:00+0000' },
      { id: 't_101', updated_time: 'not a time' },
    ], paging: { cursors: { after: 'n1' } } })])
    expect(await adapter.conversations(metaApp, { channel: page, token: 'token-abc' })).toEqual({ kind: 'ok', conversations: [
      { externalId: 't_100', updatedAt: new Date('2030-01-01T10:05:00Z'), participant: { externalId: '24000000000000001', name: 'Mario Rossi', username: null } }] })
    expect(calls[0]!.url.pathname).toBe(`/v26.0/${page.externalId}/conversations`)
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ platform: 'messenger', fields: 'id,updated_time,participants', limit: '25' })
    expect(calls[0]!.url.searchParams.get('appsecret_proof')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('lists a Page-linked Instagram account\'s conversations through the Page token', async () => {
    const { adapter, calls } = meta([json({ data: [{ id: 'aWdfZAG06', updated_time: '2030-01-01T10:05:00+0000',
      participants: { data: [{ id: igAccount.externalId, username: 'bottega' }, { id: '5500', username: 'mario.rossi' }] } }] })])
    expect(await adapter.conversations(metaApp, { channel: igAccount, token: 'token-abc' })).toMatchObject({ kind: 'ok', conversations: [
      { externalId: 'aWdfZAG06', participant: { externalId: '5500', name: null, username: 'mario.rossi' } }] })
    expect(calls[0]!.url.pathname).toBe('/v26.0/me/conversations')
    expect(calls[0]!.url.searchParams.get('platform')).toBe('instagram')
  })

  it('reports a refused read as unavailable and a rate limit as RateLimited', async () => {
    expect(await meta([graphError(403, 230, { message: 'Requires pages_messaging permission' })]).adapter.conversations(metaApp, { channel: page, token: 't' }))
      .toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('pages_messaging') })
    expect(await meta([graphError(400, 100, { message: 'Unsupported get request' })]).adapter.conversations(metaApp, { channel: igAccount, token: 't' }))
      .toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('Unsupported get request') })
    for (const code of [4, 17, 32, 613, 80006]) {
      await expect(meta([graphError(400, code)]).adapter.conversations(metaApp, { channel: page, token: 't' })).rejects.toBeInstanceOf(RateLimited)
    }
    await expect(meta([json({ data: 'nope' })]).adapter.conversations(metaApp, { channel: page, token: 't' })).rejects.toThrow()
  })

  it('reads a conversation\'s newest 20 messages, telling the brand\'s own and dropping attachment URLs', async () => {
    const { adapter, calls } = meta([json({ id: 't_100', messages: { data: [
      { id: 'm_2', created_time: '2030-01-01T10:05:00+0000', from: { id: page.externalId, name: 'Bottega' }, message: 'Ciao Mario!',
        reactions: { data: [{ reaction: '❤️', users: [{ id: '24000000000000001' }] }] } },
      { id: 'm_1', created_time: '2030-01-01T10:04:00+0000', from: { id: '24000000000000001', name: 'Mario' }, message: 'Siete aperti?',
        attachments: { data: [{ mime_type: 'image/png', name: 'menu.png', image_data: { url: 'https://scontent.example/menu.png' } }] } },
    ] } })])
    const messages = await adapter.conversationMessages(metaApp, { channel: page, token: 'token-abc', conversationExternalId: 't_100' })
    expect(messages).toEqual([
      { externalId: 'm_2', fromChannel: true, text: 'Ciao Mario!', attachments: [], sentAt: new Date('2030-01-01T10:05:00Z'), personReaction: '❤️' },
      { externalId: 'm_1', fromChannel: false, text: 'Siete aperti?', attachments: [{ type: 'image', name: 'menu.png', mediaId: 'message' }], sentAt: new Date('2030-01-01T10:04:00Z'), personReaction: null },
    ])
    expect(JSON.stringify(messages)).not.toContain('scontent')
    expect(calls[0]!.url.pathname).toBe('/v26.0/t_100')
    expect(calls[0]!.url.searchParams.get('fields')).toBe('messages.limit(20){id,created_time,from,to,message,attachments,reactions}')
    // An Instagram message from the account's own username is the brand's even without its ID.
    const instagram = meta([json({ messages: { data: [{ id: 'aWdf1', created_time: '2030-01-01T10:05:00+0000', from: { username: 'Bottega', id: '999' }, message: 'Ciao' }] } })])
    expect((await instagram.adapter.conversationMessages(metaApp, { channel: igAccount, token: 't', conversationExternalId: 'aWdfZAG06' }))[0]!.fromChannel).toBe(true)
  })

  it('sends one RESPONSE message from the Page, or through /me for Instagram', async () => {
    const { adapter, calls } = meta([json({ recipient_id: '24000000000000001', message_id: 'm_9' }), json({ recipient_id: '5500', message_id: 'aWdf9' })])
    expect(await adapter.sendMessage(metaApp, sendInput(page))).toEqual({ kind: 'sent', externalId: 'm_9' })
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.pathname).toBe(`/v26.0/${page.externalId}/messages`)
    const body = calls[0]!.body as URLSearchParams
    expect(JSON.parse(body.get('recipient')!)).toEqual({ id: '24000000000000001' })
    expect(JSON.parse(body.get('message')!)).toEqual({ text: 'Ciao Mario!' })
    expect(body.get('messaging_type')).toBe('RESPONSE')
    expect(body.get('appsecret_proof')).toMatch(/^[0-9a-f]{64}$/)
    expect(await adapter.sendMessage(metaApp, sendInput(igAccount))).toEqual({ kind: 'sent', externalId: 'aWdf9' })
    expect(calls[1]!.url.pathname).toBe('/v26.0/me/messages')
  })

  it('sends a photo by its link in place of text, and tells a link Meta could not use apart', async () => {
    const photo = (channel: SendMessageInput['channel']) => ({ ...sendInput(channel), text: '', photoUrl: 'https://dash-api.example.com/m/1?signature=x' })
    const { adapter, calls } = meta([json({ recipient_id: '24000000000000001', message_id: 'm_9' }), graphError(400, 100, { error_subcode: 2018008 }),
      graphError(400, 10, { error_subcode: 2018278 }), timeout])
    expect(await adapter.sendMessage(metaApp, photo(page))).toEqual({ kind: 'sent', externalId: 'm_9' })
    expect(JSON.parse((calls[0]!.body as URLSearchParams).get('message')!))
      .toEqual({ attachment: { type: 'image', payload: { url: 'https://dash-api.example.com/m/1?signature=x' } } })
    expect(await adapter.sendMessage(metaApp, photo(page))).toMatchObject({ kind: 'failed', retryable: false, code: 'photo_refused' })
    expect(await adapter.sendMessage(metaApp, photo(page))).toMatchObject({ kind: 'failed', code: 'outside_window' })
    expect(await adapter.sendMessage(metaApp, photo(page))).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(calls).toHaveLength(4)
    const login = instagramLogin([json({ message_id: 'aWdf9' })])
    expect(await login.adapter.sendMessage(instagramApp, photo(igAccount))).toEqual({ kind: 'sent', externalId: 'aWdf9' })
    expect(JSON.parse((login.calls[0]!.body as URLSearchParams).get('message')!)).toMatchObject({ attachment: { type: 'image' } })
  })

  it('names the message a text answers', async () => {
    const quoted = { externalId: 'm_3', fromChannel: false, text: 'Siete aperti?', attachmentType: null }
    const { adapter, calls } = meta([json({ message_id: 'm_9' }), json({ message_id: 'm_10' })])
    expect(await adapter.sendMessage(metaApp, { ...sendInput(page), quoted })).toEqual({ kind: 'sent', externalId: 'm_9' })
    const body = calls[0]!.body as URLSearchParams
    expect(JSON.parse(body.get('reply_to')!)).toEqual({ mid: 'm_3' })
    expect(JSON.parse(body.get('message')!)).toEqual({ text: 'Ciao Mario!' })
    await adapter.sendMessage(metaApp, sendInput(page))
    expect((calls[1]!.body as URLSearchParams).has('reply_to')).toBe(false)
    const login = instagramLogin([json({ message_id: 'aWdf9' })])
    await login.adapter.sendMessage(instagramApp, { ...sendInput(igAccount), quoted })
    expect(JSON.parse((login.calls[0]!.body as URLSearchParams).get('reply_to')!)).toEqual({ mid: 'm_3' })
  })

  it('sends a video by its link', async () => {
    const video = (channel: SendMessageInput['channel']) => ({ ...sendInput(channel), text: '', videoUrl: 'https://dash-api.example.com/m/2?signature=x' })
    const { adapter, calls } = meta([json({ message_id: 'm_9' }), graphError(400, 100, { error_subcode: 2018008 })])
    expect(await adapter.sendMessage(metaApp, video(page))).toEqual({ kind: 'sent', externalId: 'm_9' })
    expect(JSON.parse((calls[0]!.body as URLSearchParams).get('message')!)).toEqual({ attachment: { type: 'video', payload: { url: 'https://dash-api.example.com/m/2?signature=x' } } })
    expect(await adapter.sendMessage(metaApp, video(page))).toMatchObject({ kind: 'failed', retryable: false, code: 'video_refused' })
    const login = instagramLogin([json({ message_id: 'aWdf9' })])
    expect(await login.adapter.sendMessage(instagramApp, video(igAccount))).toEqual({ kind: 'sent', externalId: 'aWdf9' })
    expect(JSON.parse((login.calls[0]!.body as URLSearchParams).get('message')!)).toMatchObject({ attachment: { type: 'video' } })
  })

  it('sends a PDF by its link, as a file', async () => {
    const pdf = (channel: SendMessageInput['channel']) => ({ ...sendInput(channel), text: '', document: { url: 'https://dash-api.example.com/m/3?signature=x', name: 'listino.pdf' } })
    const { adapter, calls } = meta([json({ message_id: 'm_9' }), graphError(400, 100, { error_subcode: 2018008 })])
    expect(await adapter.sendMessage(metaApp, pdf(page))).toEqual({ kind: 'sent', externalId: 'm_9' })
    expect(JSON.parse((calls[0]!.body as URLSearchParams).get('message')!)).toEqual({ attachment: { type: 'file', payload: { url: 'https://dash-api.example.com/m/3?signature=x' } } })
    expect(await adapter.sendMessage(metaApp, pdf(page))).toMatchObject({ kind: 'failed', retryable: false, code: 'document_refused' })
    const login = instagramLogin([json({ message_id: 'aWdf9' })])
    expect(await login.adapter.sendMessage(instagramApp, pdf(igAccount))).toEqual({ kind: 'sent', externalId: 'aWdf9' })
    expect(JSON.parse((login.calls[0]!.body as URLSearchParams).get('message')!)).toMatchObject({ attachment: { type: 'file' } })
  })

  it('sends a sound by its link', async () => {
    const sound = (channel: SendMessageInput['channel']) => ({ ...sendInput(channel), text: '', audioUrl: 'https://dash-api.example.com/m/4?signature=x' })
    const { adapter, calls } = meta([json({ message_id: 'm_9' }), graphError(400, 100, { error_subcode: 2018008 })])
    expect(await adapter.sendMessage(metaApp, sound(page))).toEqual({ kind: 'sent', externalId: 'm_9' })
    expect(JSON.parse((calls[0]!.body as URLSearchParams).get('message')!)).toEqual({ attachment: { type: 'audio', payload: { url: 'https://dash-api.example.com/m/4?signature=x' } } })
    expect(await adapter.sendMessage(metaApp, sound(page))).toMatchObject({ kind: 'failed', retryable: false, code: 'audio_refused' })
    const login = instagramLogin([json({ message_id: 'aWdf9' })])
    expect(await login.adapter.sendMessage(instagramApp, sound(igAccount))).toEqual({ kind: 'sent', externalId: 'aWdf9' })
    expect(JSON.parse((login.calls[0]!.body as URLSearchParams).get('message')!)).toMatchObject({ attachment: { type: 'audio' } })
  })

  it('looks only at the brand\'s own files for an uncertain one', async () => {
    const thread = (data: unknown[]) => json({ messages: { data } })
    const mine = { id: 'm_9', created_time: '2030-01-01T10:01:00+0000', from: { id: page.externalId }, message: '' }
    const image = { attachments: { data: [{ mime_type: 'image/jpeg', image_data: { url: 'https://x.test' } }] } }
    const look = (data: unknown[]) => meta([thread(data)]).adapter.findMessage(metaApp, findInput(page, { text: '', file: true }))
    expect(await look([mine, { ...mine, id: 'm_8', attachments: { data: [{}] } }])).toEqual({ kind: 'not_found' })
    expect(await look([{ ...mine, ...image }, { ...mine, ...image, id: 'm_8', from: { id: '2400' } }])).toEqual({ kind: 'found', externalId: 'm_9' })
    expect(await look([{ ...mine, attachments: { data: [{ mime_type: 'video/mp4', video_data: { url: 'https://x.test' } }] } }])).toEqual({ kind: 'found', externalId: 'm_9' })
    expect(await look([{ ...mine, attachments: { data: [{ mime_type: 'application/pdf', name: 'listino.pdf', file_url: 'https://x.test' }] } }])).toEqual({ kind: 'found', externalId: 'm_9' })
    expect(await look([{ ...mine, attachments: { data: [{ mime_type: 'audio/mp4', file_url: 'https://x.test' }] } }])).toEqual({ kind: 'found', externalId: 'm_9' })
  })

  it('is uncertain only when the message may exist, and tells the window, permissions and rate limits apart', async () => {
    const requires = (permission: string) => ({ message: `(#200) Requires ${permission} permission` })
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { kind: 'uncertain', code: 'response_lost' }],
      [unreadable, { kind: 'uncertain', code: 'response_lost' }],
      [json({ unexpected: true }), { kind: 'uncertain', code: 'unexpected_response' }],
      [graphError(500, 2, { is_transient: true }), { kind: 'uncertain', code: 'platform_error' }],
      [refused, { kind: 'uncertain', code: 'response_lost' }],
      [graphError(400, 10, { error_subcode: 2018278 }), { kind: 'failed', retryable: false, code: 'outside_window' }],
      [graphError(400, 10, { error_subcode: 2534022 }), { kind: 'failed', retryable: false, code: 'outside_window' }],
      [graphError(403, 200, requires('pages_messaging')), { kind: 'failed', retryable: false, code: 'missing_permission', permission: 'pages_messaging' }],
      [graphError(403, 10), { kind: 'failed', retryable: false, code: 'message_not_allowed' }],
      [graphError(400, 551), { kind: 'failed', retryable: false, code: 'recipient_unavailable' }],
      [graphError(400, 100, { error_subcode: 2018001 }), { kind: 'failed', retryable: false, code: 'recipient_unavailable' }],
      [graphError(401, 190), { kind: 'failed', retryable: false, code: 'channel_inactive', reauth: true }],
      [graphError(400, 368), { kind: 'failed', retryable: false, code: 'rejected' }],
    ]
    for (const code of [4, 17, 32, 613, 80006]) cases.push([graphError(400, code), { kind: 'failed', retryable: true, code: 'rate_limited' }])
    for (const [reply, expected] of cases) {
      expect(await meta([reply]).adapter.sendMessage(metaApp, sendInput(page))).toMatchObject(expected)
    }
    expect(await meta([graphError(403, 10, { message: 'Requires instagram_manage_messages permission' })]).adapter.sendMessage(metaApp, sendInput(igAccount)))
      .toMatchObject({ code: 'missing_permission', permission: 'instagram_manage_messages' })
  })

  it('finds the brand\'s own message with the same text since the attempt, for an uncertain send', async () => {
    const thread = (data: unknown[]) => json({ messages: { data } })
    const mine = { id: 'm_9', created_time: '2030-01-01T10:01:00+0000', from: { id: page.externalId }, message: 'Ciao Mario!\n' }
    expect(await meta([thread([mine, { ...mine, id: 'm_8', from: { id: '2400' } }])]).adapter.findMessage(metaApp, findInput(page)))
      .toEqual({ kind: 'found', externalId: 'm_9' })
    expect(await meta([thread([mine])]).adapter.findMessage(metaApp, findInput(page, { excludeExternalIds: ['m_9'] }))).toEqual({ kind: 'not_found' })
    expect(await meta([thread([{ ...mine, created_time: '2030-01-01T09:59:00+0000' }])]).adapter.findMessage(metaApp, findInput(page))).toEqual({ kind: 'not_found' })
    expect(await meta([thread([mine, { ...mine, id: 'm_10' }])]).adapter.findMessage(metaApp, findInput(page))).toMatchObject({ kind: 'ambiguous' })
    await expect(meta([graphError(400, 613)]).adapter.findMessage(metaApp, findInput(page))).rejects.toBeInstanceOf(RateLimited)
  })
})

describe('Instagram login direct messages', () => {
  it('reads and sends on graph.instagram.com with the account token and names its own permission', async () => {
    const { adapter, calls } = instagramLogin([
      json({ data: [{ id: 'aWdfZAG06', updated_time: '2030-01-01T10:05:00+0000', participants: { data: [{ id: igAccount.externalId, username: 'bottega' },
        { id: '5500', username: 'mario.rossi' }] } }] }),
      json({ message_id: 'aWdf9' }),
      graphError(403, 10, { message: 'Requires instagram_business_manage_messages permission' }),
    ])
    expect(await adapter.conversations(instagramApp, { channel: igAccount, token: 'ig-token' })).toMatchObject({ kind: 'ok', conversations: [{ externalId: 'aWdfZAG06' }] })
    expect(calls[0]!.url.href.startsWith('https://graph.instagram.com/v26.0/me/conversations')).toBe(true)
    expect(calls[0]!.url.searchParams.get('platform')).toBe('instagram')
    expect(await adapter.sendMessage(instagramApp, sendInput(igAccount))).toEqual({ kind: 'sent', externalId: 'aWdf9' })
    expect(calls[1]!.url.href).toBe('https://graph.instagram.com/v26.0/me/messages')
    expect((calls[1]!.body as URLSearchParams).has('appsecret_proof')).toBe(false)
    expect(await adapter.sendMessage(instagramApp, sendInput(igAccount))).toMatchObject({ code: 'missing_permission', permission: 'instagram_business_manage_messages' })
  })

  it('reacts to a message on the path messages go, or takes the reaction away', async () => {
    const react = { token: 'token-abc', recipientExternalId: '24000000000000001', messageExternalId: 'm_1' }
    const { calls, adapter } = meta([json({ recipient_id: '24000000000000001' }), json({ recipient_id: '24000000000000001' })])
    expect(await adapter.reactToMessage(metaApp, { ...react, channel: page, reaction: '❤️' })).toEqual({ kind: 'done' })
    expect(await adapter.reactToMessage(metaApp, { ...react, channel: igAccount, reaction: null })).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['POST', `/v26.0/${page.externalId}/messages`], ['POST', '/v26.0/me/messages']])
    const sent = calls.map(call => { const form = call.body as URLSearchParams; return [form.get('sender_action'), JSON.parse(form.get('payload')!), JSON.parse(form.get('recipient')!)] })
    expect(sent).toEqual([['react', { message_id: 'm_1', reaction: '❤️' }, { id: '24000000000000001' }], ['unreact', { message_id: 'm_1' }, { id: '24000000000000001' }]])
    const login = instagramLogin([json({ recipient_id: '24000000000000001' })])
    expect(await login.adapter.reactToMessage(instagramApp, { ...react, channel: igAccount, reaction: '👍' })).toEqual({ kind: 'done' })
    expect(login.calls[0]!.url.host).toBe('graph.instagram.com')
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [unreadable, { retryable: true, code: 'platform_error' }],
      [graphError(400, 10, { error_subcode: 2018278 }), { retryable: false, code: 'outside_window' }],
      [graphError(400, 551), { retryable: false, code: 'recipient_unavailable' }],
    ]
    for (const [answer, expected] of cases) {
      expect(await meta([answer]).adapter.reactToMessage(metaApp, { ...react, channel: page, reaction: '❤️' })).toMatchObject({ kind: 'failed', ...expected })
    }
  })
})

describe('what the person reacted with', () => {
  const person = { id: '24' }
  const own = { id: '999', username: 'Bottega' }

  it('is read in either shape Meta gives, and is never the account\'s own', () => {
    expect(personReaction({ data: [{ reaction: '❤', users: [person] }] }, igAccount)).toBe('❤')
    expect(personReaction({ reaction: '👍🏽', users: { data: [own, person] } }, igAccount)).toBe('👍🏽')
    expect(personReaction([{ reaction: 'love', emoji: '\u2764\uFE0F', users: [person] }], igAccount)).toBe('❤️')
    expect(personReaction({ data: [{ reaction: 'love', users: [person] }] }, igAccount)).toBe('❤️')
    expect(personReaction({ data: [{ reaction: '😮', users: [own] }, { reaction: '😢', users: [person] }] }, igAccount)).toBe('😢')
    for (const nothing of [undefined, null, {}, { data: [] }, 'x', { data: [{ reaction: '❤', users: [own] }] }, { data: [{ reaction: '❤' }] }, { data: [{ reaction: '<b>', users: [person] }] }, { data: [{ reaction: '7', users: [person] }] }, { data: [{ reaction: '❤'.repeat(65), users: [person] }] }]) {
      expect(personReaction(nothing, igAccount)).toBeNull()
    }
  })

  it('is left unsaid, not taken away, when Meta refuses the field', async () => {
    const answer = json({ messages: { data: [{ id: 'm_1', created_time: '2030-01-01T10:05:00+0000', from: person, message: 'Ciao' }] } })
    const { adapter, calls } = meta([graphError(400, 100), answer, answer])
    for (let time = 0; time < 2; time++) expect((await adapter.conversationMessages(metaApp, { channel: page, token: 't', conversationExternalId: 't_100' }))[0]).not.toHaveProperty('personReaction')
    expect(calls.map(call => call.url.searchParams.get('fields')!.includes('reactions'))).toEqual([true, false, false])
  })
})

describe('opening a received attachment', () => {
  const input = (channel: SendMessageInput['channel'], over: Partial<MediaDownloadInput> = {}): MediaDownloadInput =>
    ({ channel, token: 'token-abc', mediaId: 'message', messageExternalId: 'm_1', index: 1, maxBytes: 100, ...over })
  const files = json({ attachments: { data: [{ mime_type: 'image/png', image_data: { url: 'https://scontent.xx.fbcdn.net/first.png' } },
    { mime_type: 'image/jpeg', image_data: { url: 'https://scontent.xx.fbcdn.net/second.jpg?oh=1&oe=2' } }] } })
  const bytes = (body: string, headers: Record<string, string> = {}, status = 200) => () => new Response(body, { status, headers: { 'content-type': 'image/jpeg', ...headers } })
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } })

  it('asks for the message again and hands over the file in its place, without the token at the media host', async () => {
    const { adapter, calls } = meta([files, bytes('jpeg-bytes', { 'content-length': '10' })])
    const result = await adapter.downloadMedia(metaApp, input(page))
    expect(result).toMatchObject({ kind: 'ok', mimeType: 'image/jpeg', sizeBytes: 10 })
    expect(await new Response((result as { body: ReadableStream }).body).text()).toBe('jpeg-bytes')
    expect(calls[0]!.url.pathname).toBe('/v26.0/m_1')
    expect(calls[0]!.url.searchParams.get('fields')).toBe('attachments')
    expect(calls[1]!.url.href).toBe('https://scontent.xx.fbcdn.net/second.jpg?oh=1&oe=2')
    expect(JSON.stringify(calls[1])).not.toContain('token-abc')
  })

  it('does the same for an account with Instagram\'s own login, following Meta\'s hosts only', async () => {
    const { adapter, calls } = instagramLogin([files, redirect('https://scontent.cdninstagram.com/x.jpg'), bytes('ok')])
    expect(await adapter.downloadMedia(instagramApp, input(igAccount))).toMatchObject({ kind: 'ok', mimeType: 'image/jpeg' })
    expect(calls.map(call => call.url.hostname)).toEqual(['graph.instagram.com', 'scontent.xx.fbcdn.net', 'scontent.cdninstagram.com'])
    for (const elsewhere of ['https://example.com/x', 'http://scontent.xx.fbcdn.net/x', 'https://notfbcdn.net/x', 'https://127.0.0.1/x']) {
      const refusedHost = instagramLogin([files, redirect(elsewhere)])
      await expect(refusedHost.adapter.downloadMedia(instagramApp, input(igAccount)), elsewhere).rejects.toThrow('Unexpected media host')
      expect(refusedHost.calls).toHaveLength(2)
    }
    const loop = redirect('https://scontent.xx.fbcdn.net/again')
    await expect(instagramLogin([files, loop, loop, loop, loop]).adapter.downloadMedia(instagramApp, input(igAccount))).rejects.toThrow('redirected too often')
  })

  it('says why there is no file', async () => {
    const result = (replies: Reply[], over: Partial<MediaDownloadInput> = {}) => meta(replies).adapter.downloadMedia(metaApp, input(page, over))
    const gone = { kind: 'unavailable', reason: 'gone' }
    expect(await result([graphError(400, 100)])).toEqual(gone)
    expect(await result([graphError(403, 200)])).toEqual({ kind: 'unavailable', reason: 'refused' })
    expect(await result([files], { index: 5 })).toEqual(gone)
    expect(await result([files, bytes('', {}, 403)])).toEqual(gone)
    expect(await result([files, bytes('x', { 'content-length': '101' })])).toEqual({ kind: 'unavailable', reason: 'too_large' })
    // Nothing is asked for what is not a message's file.
    expect(await result([], { mediaId: '1003383421387256' })).toEqual(gone)
    expect(await result([], { messageExternalId: '../me' })).toEqual(gone)
    await expect(result([files, bytes('', {}, 500)])).rejects.toThrow('Media download returned 500')
  })

  it('stops a file longer than it said', async () => {
    const result = await meta([files, bytes('x'.repeat(200))]).adapter.downloadMedia(metaApp, input(page))
    await expect(new Response((result as { body: ReadableStream }).body).text()).rejects.toThrow('Media larger than allowed')
  })
})

describe('what an Instagram message is about', () => {
  const read = { channel: igAccount, token: 'token-abc', conversationExternalId: 'aWdfZAG06' }
  const messages = (...values: object[]) => json({ messages: { data: values.map((value, index) => ({ id: `m_${index}`, created_time: '2030-01-01T10:05:00+0000', from: { id: '24' }, ...value })) } })
  const link = 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1&signature=x'

  it('a story is kept as an attachment after the message\'s own, without its address', async () => {
    const { adapter, calls } = instagramLogin([messages({ message: 'Quanto costa?', story: { reply_to: { link, id: '17' } } }, { message: '', story: { mention: { link, id: '18' } } },
      { message: 'Bella', story: { link, id: '19' } }, { message: 'E questa?', story: { data: [{ link, id: '21' }] } }, { message: 'E lei?', story: [{ link, id: '22' }] }, { message: 'Vista ieri', story: { id: '20' } }, { message: 'Ciao', attachments: { data: [{ mime_type: 'image/png' }] }, story: { reply_to: { link } } }, { message: 'Ok' }, { message: 'Ok', story: {} })])
    const result = await adapter.conversationMessages(instagramApp, read)
    const story = { type: 'story', mediaId: 'story' }
    expect(result.map(message => message.attachments)).toEqual([[story], [story], [story], [story], [story], [{ type: 'story' }], [{ type: 'image' }, story], [], []])
    expect(JSON.stringify(result)).not.toContain('lookaside')
    expect(calls[0]!.url.searchParams.get('fields')).toBe('messages.limit(20){id,created_time,from,to,message,attachments,reactions,story,shares{link,name}}')
  })

  it('a post shared in the chat is named, and opens when Meta gives its file rather than its page', async () => {
    const { adapter } = instagramLogin([messages({ shares: { data: [{ link, name: 'Panettone', id: '1' }] } }, { shares: { data: [{ link: 'https://www.instagram.com/p/x/' }] } },
      { attachments: { data: [{ mime_type: 'image/png' }] }, shares: { data: [{ link }] } }, { shares: { data: [] } })])
    expect((await adapter.conversationMessages(instagramApp, read)).map(message => message.attachments)).toEqual([[{ type: 'share', name: 'Panettone', mediaId: 'share' }], [{ type: 'share' }], [{ type: 'image' }], []])
    const file = instagramLogin([json({ shares: { data: [{ link }] } }), () => new Response('jpeg', { headers: { 'content-type': 'image/jpeg' } })])
    expect(await file.adapter.downloadMedia(instagramApp, { channel: igAccount, token: 't', mediaId: 'share', messageExternalId: 'm_1', index: 0, maxBytes: 100 })).toMatchObject({ kind: 'ok' })
    expect(file.calls[0]!.url.searchParams.get('fields')).toBe('shares{link,name}')
    expect(file.calls[1]!.url.href).toBe(link)
  })

  it('never keeps messages from being read: a refusal is asked again without it, and it is not asked for after that', async () => {
    const { adapter, calls } = instagramLogin([graphError(400, 100), graphError(400, 100), graphError(400, 100), messages({ message: 'Ciao' }), messages({ message: 'Ciao' })])
    for (let time = 0; time < 2; time++) expect(await adapter.conversationMessages(instagramApp, read)).toMatchObject([{ text: 'Ciao', attachments: [] }])
    const asked = (call: Call) => ['reactions', 'story', 'shares'].filter(field => call.url.searchParams.get('fields')!.includes(field))
    expect(calls.map(asked)).toEqual([['reactions', 'story', 'shares'], ['story', 'shares'], ['story'], [], []])
    // Only what is refused is left out.
    const noShares = instagramLogin([graphError(400, 100), graphError(400, 100), messages({ message: 'Ciao', story: { link, id: '1' } }), messages({ message: 'Ciao' })])
    expect((await noShares.adapter.conversationMessages(instagramApp, read))[0]!.attachments).toHaveLength(1)
    await noShares.adapter.conversationMessages(instagramApp, read)
    expect(noShares.calls.map(asked)).toEqual([['reactions', 'story', 'shares'], ['story', 'shares'], ['story'], ['story']])
    // A conversation that cannot be read either way says so, and says nothing about the field.
    const gone = instagramLogin([graphError(400, 100), graphError(400, 100), graphError(400, 100), graphError(400, 100), messages({ message: 'Ciao' })])
    await expect(gone.adapter.conversationMessages(instagramApp, read)).rejects.toThrow()
    await gone.adapter.conversationMessages(instagramApp, read)
    expect(asked(gone.calls[4]!)).toEqual(['reactions', 'story', 'shares'])
    // Another refusal is not about the field.
    const refusedRead = instagramLogin([graphError(403, 10)])
    await expect(refusedRead.adapter.conversationMessages(instagramApp, read)).rejects.toThrow()
    expect(refusedRead.calls).toHaveLength(1)
  })

  it('a story opens like a received file', async () => {
    const input: MediaDownloadInput = { channel: igAccount, token: 'token-abc', mediaId: 'story', messageExternalId: 'm_1', index: 1, maxBytes: 100 }
    const { adapter, calls } = instagramLogin([json({ story: { reply_to: { link, id: '17' } } }), () => new Response('mp4', { headers: { 'content-type': 'video/mp4' } })])
    expect(await adapter.downloadMedia(instagramApp, input)).toMatchObject({ kind: 'ok', mimeType: 'video/mp4' })
    expect(calls[0]!.url.searchParams.get('fields')).toBe('story')
    expect(calls[1]!.url.href).toBe(link)
    expect(await instagramLogin([json({ story: { id: '17' } })]).adapter.downloadMedia(instagramApp, input)).toEqual({ kind: 'unavailable', reason: 'gone' })
  })
})
