import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insideWindow, safeErrorDetail } from '../src/messages.js'
import { GraphError } from '../src/platforms/meta/graph.js'
import { classifyWhatsAppSend, numberName, recipientField, WhatsAppAdapter } from '../src/platforms/whatsapp/adapter.js'
import { parseWhatsAppNotification, verifyWhatsAppSignature, whatsappErrorCode } from '../src/platforms/whatsapp/webhook.js'
import type { PlatformAdapter, ResolvedProviderApp, SendMessageInput } from '../src/platforms/types.js'

// Every platform call goes to a recorded fake Cloud API; nothing here reaches Meta.
interface Call { method: string, url: URL, body: unknown, headers: Record<string, string> }
type Reply = (call: Call) => Response | Promise<Response>

function recorder(replies: Reply[]) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), body: init?.body, headers: { ...(init?.headers as Record<string, string> | undefined) } }
    calls.push(call)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected call ${call.method} ${call.url}`)
    return reply(call)
  }) as typeof fetch
  return { calls, fetcher }
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const graphError = (status: number, code: number, message = 'boom') => json({ error: { message, code, type: 'OAuthException' } }, status)
const timeout = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
const refused = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }

const app: ResolvedProviderApp = { id: 'whatsapp-agency', platform: 'whatsapp', externalAppId: '111', secret: 'app-secret-123', settings: {} }
const whatsapp = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new WhatsAppAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/cb', fetch: fetcher }) }
}
const number = { id: 'c1', kind: 'whatsapp_number' as const, externalId: '106540352242922' }
const sendInput = (overrides: Partial<SendMessageInput> = {}): SendMessageInput => ({ channel: number, token: 'token-abc', recipientExternalId: '393401234567',
  text: 'Sì, siamo aperti fino alle 19.', outgoingId: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a', ...overrides })
const bodyOf = (call: Call) => JSON.parse(String(call.body)) as Record<string, unknown>

/** Meta's envelope around one `messages` change of one number. */
function notification(value: Record<string, unknown>, options: { wabaId?: string, phoneNumberId?: string } = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: options.wabaId ?? '102290129340398', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '15550783881', phone_number_id: options.phoneNumberId ?? '106540352242922' }, ...value,
    } }] }],
  }
}
const contacts = [{ profile: { name: 'Sheena Nelson' }, wa_id: '16505551234', user_id: 'US.13491208655302741918' }]
const inbound = (message: Record<string, unknown>) => notification({ contacts, messages: [{ from: '16505551234', from_user_id: 'US.13491208655302741918',
  id: 'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQUFERjg0NDEzNDdFODU3MUMxMAA=', timestamp: '1749416383', ...message }] })

describe('WhatsApp webhook signature', () => {
  const body = Buffer.from(JSON.stringify(inbound({ type: 'text', text: { body: 'Ciao' } })))
  const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

  it('accepts the app secret\'s HMAC of the raw body, and nothing else', () => {
    expect(verifyWhatsAppSignature('app-secret-123', body, sign('app-secret-123'))).toBe(true)
    expect(verifyWhatsAppSignature('app-secret-123', body, ` ${sign('app-secret-123').toUpperCase().replace('SHA256=', 'sha256=')} `)).toBe(true)
    expect(verifyWhatsAppSignature('app-secret-123', body, sign('another-secret'))).toBe(false)
    expect(verifyWhatsAppSignature('app-secret-123', Buffer.concat([body, Buffer.from(' ')]), sign('app-secret-123'))).toBe(false)
    expect(verifyWhatsAppSignature('app-secret-123', body, undefined)).toBe(false)
    expect(verifyWhatsAppSignature('app-secret-123', body, 'sha1=abc')).toBe(false)
    expect(verifyWhatsAppSignature('', body, sign(''))).toBe(false)
  })
})

describe('WhatsApp webhook payloads', () => {
  it('reads a text message with the person\'s phone number, business-scoped user ID and profile name', () => {
    const [change] = parseWhatsAppNotification(inbound({ type: 'text', text: { body: 'Siete aperti domenica?' } }))
    expect(change).toMatchObject({ businessAccountId: '102290129340398', phoneNumberId: '106540352242922', statuses: [] })
    expect(change!.messages).toEqual([{ externalId: 'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQUFERjg0NDEzNDdFODU3MUMxMAA=',
      customer: { userId: 'US.13491208655302741918', phone: '16505551234', name: 'Sheena Nelson', username: null },
      sentAt: new Date(1749416383_000), text: 'Siete aperti domenica?', attachments: [] }])
  })

  it('keeps a person with a username and no phone number by their business-scoped user ID', () => {
    const [change] = parseWhatsAppNotification(notification({ contacts: [{ profile: { name: 'Ana', username: 'ana.p' }, user_id: 'BR.987654321' }],
      messages: [{ from_user_id: 'BR.987654321', id: 'wamid.A1', timestamp: 1749416383, type: 'text', text: { body: 'Oi' } }] }))
    expect(change!.messages[0]!.customer).toEqual({ userId: 'BR.987654321', phone: null, name: 'Ana', username: 'ana.p' })
  })

  it('stores media as references with their caption, never a URL', () => {
    const image = parseWhatsAppNotification(inbound({ type: 'image', image: { caption: 'Questo è disponibile?', mime_type: 'image/jpeg',
      sha256: 'abc', id: '1003383421387256', url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1' } }))[0]!.messages[0]!
    expect(image).toMatchObject({ text: 'Questo è disponibile?', attachments: [{ type: 'image', mediaId: '1003383421387256', mimeType: 'image/jpeg' }] })
    expect(JSON.stringify(image)).not.toContain('lookaside')
    const document = parseWhatsAppNotification(inbound({ type: 'document', document: { filename: 'ordine.pdf', mime_type: 'application/pdf',
      id: '2003383421387256' } }))[0]!.messages[0]!
    expect(document).toMatchObject({ text: '', attachments: [{ type: 'file', name: 'ordine.pdf', mediaId: '2003383421387256', mimeType: 'application/pdf' }] })
    const voice = parseWhatsAppNotification(inbound({ type: 'audio', audio: { mime_type: 'audio/ogg; codecs=opus', id: '3003383421387256', voice: true } }))[0]!.messages[0]!
    expect(voice.attachments).toEqual([{ type: 'audio', mediaId: '3003383421387256', mimeType: 'audio/ogg' }])
    const video = parseWhatsAppNotification(inbound({ type: 'video', video: { mime_type: 'video/mp4', id: '4003383421387256' } }))[0]!.messages[0]!
    expect(video.attachments).toEqual([{ type: 'video', mediaId: '4003383421387256', mimeType: 'video/mp4' }])
  })

  it('stores the kinds it does not answer with a readable placeholder, flagged by an attachment', () => {
    const read = (message: Record<string, unknown>) => parseWhatsAppNotification(inbound(message))[0]!.messages[0]!
    expect(read({ type: 'location', location: { latitude: 45.4642, longitude: 9.19, name: 'Duomo', address: 'Piazza del Duomo, Milano' } }))
      .toMatchObject({ text: '', attachments: [{ type: 'location', name: 'Duomo, Piazza del Duomo, Milano (45.4642, 9.19)' }] })
    expect(read({ type: 'location', location: { latitude: 45.4642, longitude: 9.19 } }).attachments).toEqual([{ type: 'location', name: '45.4642, 9.19' }])
    expect(read({ type: 'contacts', contacts: [{ name: { formatted_name: 'Mario Rossi', first_name: 'Mario' }, phones: [{ phone: '+39 340 000' }] }] }))
      .toMatchObject({ text: '', attachments: [{ type: 'contacts', name: 'Mario Rossi, +39 340 000' }] })
    expect(read({ type: 'reaction', reaction: { message_id: 'wamid.X', emoji: '👍' } })).toMatchObject({ text: '', attachments: [{ type: 'reaction', name: '👍' }] })
    expect(read({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Sì, confermo' } } }))
      .toMatchObject({ text: 'Sì, confermo', attachments: [{ type: 'interactive', name: 'button_reply' }] })
    expect(read({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'l1', title: 'Martedì', description: 'ore 10' } } }))
      .toMatchObject({ text: 'Martedì', attachments: [{ type: 'interactive', name: 'list_reply' }] })
    expect(read({ type: 'button', button: { payload: 'STOP', text: 'Non mi interessa' } })).toMatchObject({ text: 'Non mi interessa', attachments: [{ type: 'button' }] })
    expect(read({ type: 'sticker', sticker: { mime_type: 'image/webp', id: '5003383421387256', animated: false } }))
      .toMatchObject({ text: '', attachments: [{ type: 'sticker', mediaId: '5003383421387256', mimeType: 'image/webp' }] })
    expect(read({ type: 'order', order: { catalog_id: '1', product_items: [] } })).toMatchObject({ attachments: [{ type: 'order' }] })
    expect(read({ type: 'system', system: { body: 'User changed number', type: 'user_changed_number' } })).toMatchObject({ attachments: [{ type: 'system' }] })
    expect(read({ type: 'unsupported', errors: [{ code: 131051, title: 'Message type unknown' }] })).toMatchObject({ text: '', attachments: [{ type: 'unsupported' }] })
    expect(read({ type: 'something_new' })).toMatchObject({ attachments: [{ type: 'unsupported' }] })
  })

  it('reads statuses, with the engine\'s outgoing ID echoed back and the first error\'s code', () => {
    const [change] = parseWhatsAppNotification(notification({ statuses: [
      { id: 'wamid.S1', status: 'sent', timestamp: '1749416400', recipient_id: '16505551234', biz_opaque_callback_data: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a',
        conversation: { id: 'c', origin: { type: 'service' } }, pricing: { billable: false, pricing_model: 'PMP', category: 'service' } },
      { id: 'wamid.S1', status: 'delivered', timestamp: '1749416401', recipient_id: '16505551234', recipient_user_id: 'US.13491208655302741918' },
      { id: 'wamid.S2', status: 'failed', timestamp: '1749416402', recipient_id: '16505551234', biz_opaque_callback_data: 'not-ours',
        errors: [{ code: 131047, title: 'Re-engagement message', message: 'Re-engagement message', error_data: { details: 'More than 24 hours' } }] },
      { id: 'wamid.S3', status: 'read', timestamp: '1749416403' },
      { id: 'wamid.S4', status: 'deleted', timestamp: '1749416404' },
    ] }))
    expect(change!.statuses).toEqual([
      { externalId: 'wamid.S1', status: 'sent', at: new Date(1749416400_000), outgoingId: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a', errorCode: null },
      { externalId: 'wamid.S1', status: 'delivered', at: new Date(1749416401_000), outgoingId: null, errorCode: null },
      { externalId: 'wamid.S2', status: 'failed', at: new Date(1749416402_000), outgoingId: null, errorCode: 'outside_window' },
      { externalId: 'wamid.S3', status: 'read', at: new Date(1749416403_000), outgoingId: null, errorCode: null },
    ])
  })

  it('leaves out other objects, other fields and malformed items without dropping the rest', () => {
    expect(parseWhatsAppNotification({ object: 'page', entry: [{ id: '1', changes: [] }] })).toEqual([])
    expect(parseWhatsAppNotification('nonsense')).toEqual([])
    const mixed = notification({ contacts, messages: [
      { from: '16505551234', id: 'wamid.ok', timestamp: '1749416383', type: 'text', text: { body: 'one' } },
      { from: 'not a number', id: 'wamid.bad-sender', timestamp: '1749416383', type: 'text', text: { body: 'two' } },
      { from: '16505551234', id: 'wamid.bad-time', timestamp: 'later', type: 'text', text: { body: 'three' } },
      { from: '16505551234', id: 'wamid with spaces', timestamp: '1749416383', type: 'text', text: { body: 'four' } },
    ] })
    mixed.entry[0]!.changes.push({ field: 'message_template_status_update', value: { event: 'APPROVED' } } as never)
    const changes = parseWhatsAppNotification(mixed)
    expect(changes).toHaveLength(1)
    expect(changes[0]!.messages.map(message => message.externalId)).toEqual(['wamid.ok'])
    expect(parseWhatsAppNotification(notification({ messages: [] }, { phoneNumberId: '../me' }))).toEqual([])
  })

  it('clips text to what the engine stores', () => {
    const long = parseWhatsAppNotification(inbound({ type: 'text', text: { body: 'x'.repeat(6_000) } }))[0]!.messages[0]!
    expect(long.text).toHaveLength(5_000)
  })
})

describe('WhatsApp sends', () => {
  it('posts one tagged text message as JSON, then marks the person\'s message as read', async () => {
    const { calls, adapter } = whatsapp([json({ messaging_product: 'whatsapp', contacts: [{ input: '393401234567', wa_id: '393401234567' }],
      messages: [{ id: 'wamid.OUT1', message_status: 'accepted' }] }), json({ success: true })])
    expect(await adapter.sendMessage(app, sendInput({ readExternalIds: ['wamid.IN1', 'wamid.IN0'] }))).toEqual({ kind: 'sent', externalId: 'wamid.OUT1' })
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.pathname).toBe('/v26.0/106540352242922/messages')
    expect(calls[0]!.url.searchParams.get('appsecret_proof')).toMatch(/^[0-9a-f]{64}$/)
    expect(calls[0]!.headers['Content-Type']).toBe('application/json')
    expect(calls[0]!.headers.Authorization).toBe('Bearer token-abc')
    expect(bodyOf(calls[0]!)).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '393401234567', type: 'text',
      text: { body: 'Sì, siamo aperti fino alle 19.', preview_url: false }, biz_opaque_callback_data: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a' })
    expect(bodyOf(calls[1]!)).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.IN1' })
  })

  it('names the message a text answers, and reads which one a received message answers', async () => {
    const { calls, adapter } = whatsapp([json({ messages: [{ id: 'wamid.OUT3' }] })])
    await adapter.sendMessage(app, sendInput({ quoted: { externalId: 'wamid.IN7', fromChannel: false, text: 'Aperti?', attachmentType: null } }))
    expect(bodyOf(calls[0]!)).toMatchObject({ context: { message_id: 'wamid.IN7' }, type: 'text' })
    const received = (context: unknown) => parseWhatsAppNotification(notification({ messages: [{ id: 'wamid.IN8', from: '393401234567', timestamp: '1749416400', type: 'text', text: { body: 'Sì' }, context }] }))[0]!.messages[0]!
    expect(received({ from: '15550783881', id: 'wamid.OUT3' })).toMatchObject({ text: 'Sì', replyToExternalId: 'wamid.OUT3' })
    for (const context of [undefined, { forwarded: true }, { id: 7 }, 'x', { id: 'not an id' }]) expect(received(context)).not.toHaveProperty('replyToExternalId')
  })

  it('addresses a person known only by business-scoped user ID through `recipient`', async () => {
    const { calls, adapter } = whatsapp([json({ messages: [{ id: 'wamid.OUT2' }] })])
    expect(await adapter.sendMessage(app, sendInput({ recipientExternalId: 'US.13491208655302741918' }))).toEqual({ kind: 'sent', externalId: 'wamid.OUT2' })
    expect(bodyOf(calls[0]!)).toMatchObject({ recipient: 'US.13491208655302741918' })
    expect(bodyOf(calls[0]!)).not.toHaveProperty('to')
    expect(recipientField('../../me')).toBeNull()
    expect(await whatsapp([]).adapter.sendMessage(app, sendInput({ recipientExternalId: 'nobody' }))).toMatchObject({ kind: 'failed', code: 'recipient_unknown' })
  })

  it('sends a reaction as a message of its own kind, empty to take it away', async () => {
    const { calls, adapter } = whatsapp([json({ messages: [{ id: 'wamid.R1' }] }), json({ messages: [{ id: 'wamid.R2' }] }), graphError(400, 131047)])
    const react = (reaction: '👍' | null) => adapter.reactToMessage(app, { channel: sendInput().channel, token: 'token-abc', recipientExternalId: '393401234567',
      messageExternalId: 'wamid.IN1', reaction })
    expect(await react('👍')).toEqual({ kind: 'done' })
    expect(await react(null)).toEqual({ kind: 'done' })
    expect(calls.map(bodyOf)).toEqual(['👍', ''].map(emoji => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '393401234567', type: 'reaction',
      reaction: { message_id: 'wamid.IN1', emoji } })))
    expect(await react('👍')).toMatchObject({ kind: 'failed', code: 'outside_window' })
  })

  it('blocks a person by number or by business-scoped user ID, and says who cannot be blocked any more', async () => {
    const refused = (code: number) => json({ messaging_product: 'whatsapp', block_users: { failed_users: [{ input: '393401234567', errors: [{ code, message: 'Refused' }] }] } })
    const { calls, adapter } = whatsapp([json({ messaging_product: 'whatsapp', block_users: { added_users: [{ input: '393401234567', wa_id: '393401234567' }] } }),
      json({ messaging_product: 'whatsapp', block_users: { removed_users: [{ input: 'US.13491208655302741918' }] } }), refused(131047), refused(139101), graphError(403, 131005, 'Access denied'),
      // Nothing, somebody else, and the other list: not a yes.
      json({}), json({ messaging_product: 'whatsapp', block_users: { added_users: [{ input: '+393409999999', wa_id: '393409999999' }] } }), json({ messaging_product: 'whatsapp', block_users: { removed_users: [{ input: '393401234567' }] } }),
      json({ messaging_product: 'whatsapp', block_users: { added_users: [{ input: '+393401234567' }] } }), graphError(400, 139100, 'Failed to block/unblock users')])
    const block = (recipientExternalId: string, blocked: boolean) => adapter.blockPerson(app, { channel: sendInput().channel, token: 'token-abc', recipientExternalId, blocked })
    expect(await block('393401234567', true)).toEqual({ kind: 'done' })
    expect(await block('US.13491208655302741918', false)).toEqual({ kind: 'done' })
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual(['POST', 'DELETE'].map(method => `${method} /v26.0/106540352242922/block_users`))
    expect(calls.map(bodyOf)).toEqual([{ user: '393401234567' }, { user_id: 'US.13491208655302741918' }].map(person => ({ messaging_product: 'whatsapp', block_users: [person] })))
    expect(await block('393401234567', true)).toMatchObject({ kind: 'failed', retryable: false, code: 'outside_window' })
    expect(await block('393401234567', true)).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected' })
    expect(await block('393401234567', true)).toMatchObject({ kind: 'failed', code: 'missing_permission' })
    for (let answer = 0; answer < 3; answer++) expect(await block('393401234567', true)).toMatchObject({ kind: 'uncertain', code: 'unconfirmed' })
    expect(await block('393401234567', true)).toEqual({ kind: 'done' })
    expect(await block('393401234567', false)).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected' })
    expect(await block('nobody', true)).toMatchObject({ kind: 'failed', code: 'not_supported' })
    expect(calls).toHaveLength(10)
  })

  it.each([200, 400, 500])('reads why one person was not blocked beside Meta\'s general error (HTTP %i)', async (status) => {
    // Meta's own example: https://developers.facebook.com/documentation/business-messaging/whatsapp/block-users
    const envelope = (failed: Array<Record<string, unknown>>) => json({ messaging_product: 'whatsapp', block_users: { removed_users: [], failed_users: failed },
      error: { message: '(#139100) Failed to block/unblock users', type: 'OAuthException', code: 139100, error_data: { details: 'Failed to unblock some users, see the block_users response list for details' } } }, status)
    const why = (code: number, message: string) => ({ errors: [{ message, code, error_data: { details: 'Details' } }] })
    const other = { input: '+393409999999', wa_id: '393409999999', ...why(139101, 'Blocklist limit reached') }
    const { adapter } = whatsapp([envelope([other, { input: '+393401234567', wa_id: '393401234567', ...why(131047, 'Re-engagement required') }]),
      envelope([{ input: '+393401234567', ...why(139103, 'Internal error') }]), envelope([why(139101, 'Blocklist limit reached'), { input: '+393401234567', ...why(131047, 'Refused for token-abc') }]), envelope([other])])
    const unblock = () => adapter.blockPerson(app, { channel: sendInput().channel, token: 'token-abc', recipientExternalId: '393401234567', blocked: false })
    expect(await unblock()).toEqual({ kind: 'failed', retryable: false, code: 'outside_window', platformCode: 131047, detail: 'Meta 131047: Re-engagement required' })
    expect(await unblock()).toMatchObject({ kind: 'failed', retryable: true, detail: 'Meta 139103: Internal error' })
    // What names nobody does not stand in for what names them, and what the request carried is not repeated.
    expect(await unblock()).toMatchObject({ kind: 'failed', code: 'outside_window', platformCode: 131047, detail: 'Meta 131047: Refused for [redacted]' })
    // Somebody else's refusal says nothing of this person.
    expect(await unblock()).toMatchObject(status === 200 ? { kind: 'uncertain', detail: 'Meta did not say that it was done' }
      : { kind: status === 500 ? 'uncertain' : 'failed', detail: expect.stringContaining('Meta 139100') })
  })

  it('does not know whether a person was blocked when no answer says so', async () => {
    const done = { messaging_product: 'whatsapp', block_users: { added_users: [{ input: '393401234567' }] } }
    for (const [reply, expected] of [
      [timeout, { kind: 'uncertain', code: 'response_lost' }], [() => new Response('<html>'), { kind: 'uncertain', code: 'response_lost' }], [json([]), { kind: 'uncertain', code: 'unexpected_response' }],
      [graphError(500, 131000), { kind: 'uncertain', code: 'platform_error' }], [json({ ...done, error: { message: 'Partly', code: 139100 } }, 400), { kind: 'uncertain', code: 'unconfirmed' }],
      // These say that it was not done.
      [graphError(400, 130429), { kind: 'failed', retryable: true, code: 'rate_limited' }], [graphError(400, 100), { kind: 'failed', retryable: false, code: 'rejected' }],
    ] as Array<[Reply, Record<string, unknown>]>) {
      expect(await whatsapp([reply]).adapter.blockPerson(app, { channel: sendInput().channel, token: 'token-abc', recipientExternalId: '393401234567', blocked: true })).toMatchObject(expected)
    }
  })

  it('never lets a failed read receipt change a sent message', async () => {
    const { adapter } = whatsapp([json({ messages: [{ id: 'wamid.OUT3' }] }), graphError(500, 131000)])
    expect(await adapter.sendMessage(app, sendInput({ readExternalIds: ['wamid.IN1', 'wamid.IN0'] }))).toEqual({ kind: 'sent', externalId: 'wamid.OUT3' })
  })

  it('classifies the Cloud API\'s refusals', async () => {
    const outcome = async (reply: Reply) => whatsapp([reply]).adapter.sendMessage(app, sendInput())
    expect(await outcome(graphError(400, 131047, 'Re-engagement message'))).toMatchObject({ kind: 'failed', retryable: false, code: 'outside_window' })
    expect(await outcome(graphError(400, 131026, 'Message undeliverable'))).toMatchObject({ kind: 'failed', retryable: false, code: 'recipient_unavailable' })
    expect(await outcome(graphError(400, 130429, 'Rate limit hit'))).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await outcome(graphError(400, 131056, 'Pair rate limit hit'))).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await outcome(graphError(400, 80007, 'Rate limit issues'))).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await outcome(graphError(400, 131048, 'Spam rate limit hit'))).toMatchObject({ kind: 'failed', retryable: false, code: 'rate_limited' })
    expect(await outcome(graphError(400, 131049, 'Meta chose not to deliver'))).toMatchObject({ kind: 'failed', retryable: false, code: 'message_not_allowed' })
    expect(await outcome(graphError(401, 190, 'Error validating access token'))).toMatchObject({ kind: 'failed', code: 'channel_inactive', reauth: true })
    expect(await outcome(graphError(403, 131005, 'Access denied'))).toMatchObject({ kind: 'failed', code: 'missing_permission', permission: 'whatsapp_business_messaging' })
    expect(await outcome(graphError(403, 200, 'Requires whatsapp_business_messaging permission')))
      .toMatchObject({ kind: 'failed', code: 'missing_permission', permission: 'whatsapp_business_messaging' })
    expect(await outcome(graphError(400, 100, 'Invalid parameter'))).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected' })
    expect(await outcome(graphError(500, 131000, 'Something went wrong'))).toMatchObject({ kind: 'uncertain', code: 'platform_error' })
    expect(await outcome(timeout)).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await outcome(refused)).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await outcome(() => new Response('not json', { status: 200 }))).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await outcome(json({ messages: [] }))).toMatchObject({ kind: 'uncertain', code: 'unexpected_response' })
    expect(classifyWhatsAppSend(new Error('x'))).toMatchObject({ kind: 'uncertain' })
    expect(classifyWhatsAppSend(new GraphError({ kind: 'lost' }, 'lost'))).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
  })

  it('sends a photo, a video, a sound or a PDF by its link, and from a linked account as its bytes', async () => {
    const { calls, adapter } = whatsapp([json({ messages: [{ id: 'wamid.OUT4' }] }), json({ messages: [{ id: 'wamid.OUT5' }] }), json({ messages: [{ id: 'wamid.OUT6' }] }), json({ messages: [{ id: 'wamid.OUT7' }] })])
    expect(await adapter.sendMessage(app, sendInput({ text: '', photoUrl: 'https://dash-api.example.com/m/1?signature=x', outgoingId: 'out-1' })))
      .toEqual({ kind: 'sent', externalId: 'wamid.OUT4' })
    const body = JSON.parse(String(calls[0]!.body))
    expect(body).toMatchObject({ type: 'image', image: { link: 'https://dash-api.example.com/m/1?signature=x' }, biz_opaque_callback_data: 'out-1' })
    expect(body.text).toBeUndefined()
    expect(await adapter.sendMessage(app, sendInput({ text: '', videoUrl: 'https://dash-api.example.com/m/2?signature=x' }))).toEqual({ kind: 'sent', externalId: 'wamid.OUT5' })
    expect(JSON.parse(String(calls[1]!.body))).toMatchObject({ type: 'video', video: { link: 'https://dash-api.example.com/m/2?signature=x' } })
    expect(await adapter.sendMessage(app, sendInput({ text: '', document: { url: 'https://dash-api.example.com/m/3?signature=x', name: 'Listino 2027.pdf' } }))).toEqual({ kind: 'sent', externalId: 'wamid.OUT6' })
    expect(JSON.parse(String(calls[2]!.body))).toMatchObject({ type: 'document', document: { link: 'https://dash-api.example.com/m/3?signature=x', filename: 'Listino 2027.pdf' } })
    expect(await adapter.sendMessage(app, sendInput({ text: '', audioUrl: 'https://dash-api.example.com/m/4?signature=x' }))).toEqual({ kind: 'sent', externalId: 'wamid.OUT7' })
    expect(JSON.parse(String(calls[3]!.body))).toMatchObject({ type: 'audio', audio: { link: 'https://dash-api.example.com/m/4?signature=x' } })
    const linked = new WhatsAppAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/cb', sendLinked: async () => ({ kind: 'sent', externalId: 'x' }) })
    expect(linked.messageRules('whatsapp_linked')).toMatchObject({ audio: { mimeTypes: ['audio/mp4'], maxBytes: 16 * 1024 * 1024 }, document: { mimeTypes: ['application/pdf'], maxBytes: 25 * 1024 * 1024 }, photo: { maxBytes: 5 * 1024 * 1024 }, fileBytes: true })
    expect(linked.messageRules('whatsapp_number')).not.toHaveProperty('fileBytes')
  })

  it('keeps a business number to 24 hours, and a linked account only for automatic answers', () => {
    const adapter = new WhatsAppAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/cb', sendLinked: async () => ({ kind: 'sent', externalId: 'x' }) })
    const wrote = new Date('2030-01-01T10:00:00Z')
    const inside = (kind: 'whatsapp_number' | 'whatsapp_linked', approvedVia: 'person' | 'automation', hours: number) =>
      insideWindow(adapter.messageRules(kind), approvedVia, wrote, new Date(wrote.getTime() + hours * 3_600_000))
    for (const via of ['person', 'automation'] as const) {
      expect([24, 25].map(hours => inside('whatsapp_number', via, hours))).toEqual([true, false])
    }
    expect([24, 25].map(hours => inside('whatsapp_linked', 'automation', hours))).toEqual([true, false])
    expect(inside('whatsapp_linked', 'person', 24 * 90)).toBe(true)
    // Telegram and Bluesky: no window for either. A channel whose rules are not known keeps to it.
    expect(insideWindow({ window: false }, 'automation', null, wrote)).toBe(true)
    expect(insideWindow(null, 'person', null, wrote)).toBe(false)
  })

  it('keeps Meta\'s code, subcode and message in the detail of a refusal, and maps the account and payment errors', async () => {
    const outcome = async (reply: Reply) => whatsapp([reply]).adapter.sendMessage(app, sendInput())
    expect(await outcome(json({ error: { message: 'Re-engagement message', code: 131047, error_subcode: 2494010 } }, 400)))
      .toMatchObject({ code: 'outside_window', detail: 'Meta 131047/2494010 (HTTP 400): Re-engagement message' })
    expect(await outcome(graphError(400, 133010, 'Account not registered'))).toMatchObject({ kind: 'failed', retryable: false, code: 'account_not_registered' })
    expect(await outcome(graphError(400, 131031, 'Account has been locked'))).toMatchObject({ kind: 'failed', retryable: false, code: 'account_locked' })
    expect(await outcome(graphError(400, 368, 'Temporarily blocked for policies violations'))).toMatchObject({ code: 'account_locked' })
    expect(await outcome(graphError(400, 131042, 'Business eligibility payment issue'))).toMatchObject({ kind: 'failed', retryable: false, code: 'payment_required' })
  })

  it('names the failure codes a status report carries', () => {
    expect(whatsappErrorCode(131047)).toBe('outside_window')
    expect(whatsappErrorCode(131026)).toBe('recipient_unavailable')
    expect(whatsappErrorCode(131050)).toBe('message_not_allowed')
    expect(whatsappErrorCode(130429)).toBe('rate_limited')
    expect(whatsappErrorCode(undefined)).toBe('rejected')
    expect(whatsappErrorCode(132001)).toBe('rejected')
    expect(whatsappErrorCode(133010)).toBe('account_not_registered')
    expect(whatsappErrorCode(131031)).toBe('account_locked')
    expect(whatsappErrorCode(131042)).toBe('payment_required')
  })

  it('cannot read a conversation back, so a look finds nothing; nothing is published to a number', async () => {
    const { calls, adapter } = whatsapp([])
    const generic: PlatformAdapter = adapter
    expect(await generic.findMessage!(app, { channel: number, token: 't', conversationExternalId: 'x', text: 'y', since: new Date(), excludeExternalIds: [] }))
      .toEqual({ kind: 'not_found' })
    expect(() => adapter.validateSettings()).toThrow(/direct messages only/)
    expect(adapter.messageRules('whatsapp_number')).toEqual({ platform: 'whatsapp', permission: 'whatsapp_business_messaging', maxLength: 4_096,
      unit: 'characters', inbound: 'webhook', photo: { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 },
      video: { mimeTypes: ['video/mp4'], maxBytes: 16 * 1024 * 1024, videoCodecs: ['avc1', 'avc3'], audioCodecs: ['mp4a'] },
      audio: { mimeTypes: ['audio/mp4'], maxBytes: 16 * 1024 * 1024 },
      document: { mimeTypes: ['application/pdf'], maxBytes: 25 * 1024 * 1024 }, reactions: true, blocks: true, quotes: true })
    expect(adapter.messageRules('facebook_page')).toBeNull()
    expect(calls).toHaveLength(0)
  })
})

describe('WhatsApp connect', () => {
  it('asks Login for Business with the app\'s configuration, or the WhatsApp scopes', () => {
    const { adapter } = whatsapp([])
    const withConfig = new URL(adapter.authorizeUrl({ ...app, settings: { configId: '987' } }, 'state-1'))
    expect(withConfig.searchParams.get('config_id')).toBe('987')
    expect(withConfig.searchParams.get('redirect_uri')).toBe('https://dash-api.example.com/cb')
    expect(new URL(adapter.authorizeUrl(app, 'state-1')).searchParams.get('scope')).toBe('whatsapp_business_management,whatsapp_business_messaging')
  })

  it('makes each number of each granted business account a channel and subscribes the app', async () => {
    const { calls, adapter } = whatsapp([
      json({ access_token: 'system-user-token' }),
      json({ data: { scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'], granular_scopes: [
        { scope: 'whatsapp_business_management', target_ids: ['102290129340398'] }, { scope: 'whatsapp_business_messaging', target_ids: ['102290129340398'] }] } }),
      json({ data: [{ id: '106540352242922', display_phone_number: '+39 02 1234 5678', verified_name: 'Bottega' }, { id: '106540352242923' }] }),
      json({ success: true }),
    ])
    const accounts = await adapter.finishConnect(app, 'code-1')
    expect(accounts).toEqual([
      { kind: 'whatsapp_number', externalId: '106540352242922', name: 'Bottega (+39 02 1234 5678)', token: 'system-user-token', tokenExpiresAt: null,
        parentExternalId: '102290129340398', grantedScopes: ['whatsapp_business_management', 'whatsapp_business_messaging'], access: { expiresAt: null, dataAccessExpiresAt: null } },
      { kind: 'whatsapp_number', externalId: '106540352242923', name: 'WhatsApp 106540352242923', token: 'system-user-token', tokenExpiresAt: null,
        parentExternalId: '102290129340398', grantedScopes: ['whatsapp_business_management', 'whatsapp_business_messaging'], access: { expiresAt: null, dataAccessExpiresAt: null } },
    ])
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual(['GET /v26.0/oauth/access_token', 'GET /v26.0/debug_token',
      'GET /v26.0/102290129340398/phone_numbers', 'POST /v26.0/102290129340398/subscribed_apps'])
  })

  it('exchanges a short-lived user token for a long-lived one', async () => {
    const { calls, adapter } = whatsapp([json({ access_token: 'short', expires_in: 3_600 }), json({ access_token: 'long', expires_in: 5_184_000 }),
      json({ data: { scopes: ['whatsapp_business_management'], granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['102290129340398'] }] } }),
      json({ data: [{ id: '106540352242922' }] }), json({ success: true })])
    const before = Date.now()
    const [account] = await adapter.finishConnect(app, 'code-1')
    expect(calls[1]!.url.searchParams.get('grant_type')).toBe('fb_exchange_token')
    expect(account).toMatchObject({ token: 'long', tokenExpiresAt: expect.any(Date) })
    // debug_token gave no end: the exchange's 60 days stand for the token.
    expect(account!.access!.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 5_184_000_000)
    expect(account!.access!.dataAccessExpiresAt).toBeNull()
  })

  it('says so when the grant covers no WhatsApp account, as with a system-user token configuration', async () => {
    const noTargets = whatsapp([json({ access_token: 'system-user-token' }), json({ data: { scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
      granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [] }] } })])
    await expect(noTargets.adapter.finishConnect(app, 'code-1')).rejects.toMatchObject({ status: 400, code: 'no_whatsapp_account',
      message: expect.stringMatching(/user access token/) })
    expect(noTargets.calls).toHaveLength(2)
    const noNumbers = whatsapp([json({ access_token: 't' }), json({ data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['102290129340398'] }] } }),
      json({ data: [] })])
    await expect(noNumbers.adapter.finishConnect(app, 'code-1')).rejects.toMatchObject({ code: 'no_whatsapp_number' })
  })

  it('fails the connect when Meta refuses the webhook subscription, naming its code', async () => {
    const { calls, adapter } = whatsapp([json({ access_token: 't' }),
      json({ data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['102290129340398'] }] } }),
      json({ data: [{ id: '106540352242922' }] }), graphError(403, 200, 'Permissions error')])
    await expect(adapter.finishConnect(app, 'code-1')).rejects.toMatchObject({ status: 409, code: 'whatsapp_subscription_failed',
      detail: { businessAccountId: '102290129340398', metaCode: 200 } })
    expect(calls.at(-1)!.url.pathname).toBe('/v26.0/102290129340398/subscribed_apps')
  })

  it('connects a number by hand only when it is in the business account, and fails when the subscription is refused', async () => {
    const numbers = json({ data: [{ id: '106540352242922', display_phone_number: '+39 02 1234 5678', verified_name: 'Bottega' }] })
    const ok = whatsapp([numbers, json({ success: true }), json({ data: { scopes: ['whatsapp_business_messaging'] } })])
    expect(await ok.adapter.connectNumber(app, { token: 'operator-token-0123456789', businessAccountId: '102290129340398', phoneNumberId: '106540352242922' }))
      .toEqual({ kind: 'whatsapp_number', externalId: '106540352242922', name: 'Bottega (+39 02 1234 5678)', token: 'operator-token-0123456789',
        tokenExpiresAt: null, parentExternalId: '102290129340398', grantedScopes: ['whatsapp_business_messaging'], access: { expiresAt: null, dataAccessExpiresAt: null } })
    await expect(whatsapp([numbers]).adapter.connectNumber(app, { token: 't'.repeat(20), businessAccountId: '102290129340398', phoneNumberId: '999' }))
      .rejects.toMatchObject({ code: 'number_not_in_account' })
    await expect(whatsapp([numbers, graphError(403, 200, 'Permissions error')]).adapter.connectNumber(app, { token: 't'.repeat(20),
      businessAccountId: '102290129340398', phoneNumberId: '106540352242922' })).rejects.toMatchObject({ code: 'whatsapp_subscription_failed', detail: { metaCode: 200 } })
    expect(numberName({ id: '1', verified_name: 'x'.repeat(300) })).toHaveLength(200)
  })
})

describe('WhatsApp media', () => {
  const info = (url: string, size = 1234) => json({ url, mime_type: 'image/jpeg', sha256: 'abc', file_size: size, id: '1003383421387256', messaging_product: 'whatsapp' })
  const input = { channel: number, token: 'token-abc', mediaId: '1003383421387256', maxBytes: 10 }
  const read = async (body: ReadableStream<Uint8Array>) => Buffer.from(await new Response(body).arrayBuffer())

  it('reads the short-lived URL, then the bytes from Meta\'s CDN with the token', async () => {
    const { calls, adapter } = whatsapp([info('https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', 5),
      () => new Response('hello', { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '5' } })])
    const result = await adapter.downloadMedia(app, input)
    expect(result).toMatchObject({ kind: 'ok', mimeType: 'image/jpeg', sizeBytes: 5 })
    if (result.kind === 'ok') expect((await read(result.body)).toString()).toBe('hello')
    expect(calls[0]!.url.pathname).toBe('/v26.0/1003383421387256')
    expect(calls[1]!.url.hostname).toBe('lookaside.fbsbx.com')
    expect(calls[1]!.headers.Authorization).toBe('Bearer token-abc')
  })

  it('refuses files over the limit, gone media, refusals and hosts that are not Meta\'s', async () => {
    expect(await whatsapp([info('https://lookaside.fbsbx.com/a', 11)]).adapter.downloadMedia(app, input)).toEqual({ kind: 'unavailable', reason: 'too_large' })
    expect(await whatsapp([graphError(404, 100, 'Unsupported get request')]).adapter.downloadMedia(app, input)).toEqual({ kind: 'unavailable', reason: 'gone' })
    expect(await whatsapp([graphError(403, 10, 'Permission denied')]).adapter.downloadMedia(app, input)).toEqual({ kind: 'unavailable', reason: 'refused' })
    expect(await whatsapp([]).adapter.downloadMedia(app, { ...input, mediaId: '../x' })).toEqual({ kind: 'unavailable', reason: 'gone' })
    await expect(whatsapp([info('https://attacker.example/steal', 1)]).adapter.downloadMedia(app, input)).rejects.toThrow(/media host/)
    // A body longer than declared is cut off at the limit.
    const { adapter } = whatsapp([info('https://lookaside.fbsbx.com/a', 1), () => new Response('0123456789abc', { status: 200 })])
    const result = await adapter.downloadMedia(app, input)
    if (result.kind !== 'ok') throw new Error('expected a stream')
    await expect(read(result.body)).rejects.toThrow()
  })
})

describe('stored error details', () => {
  it('keep the platform\'s codes and drop phone numbers, emails and links', () => {
    expect(safeErrorDetail('Meta 131047/2494010 (HTTP 400): Re-engagement message')).toBe('Meta 131047/2494010 (HTTP 400): Re-engagement message')
    expect(safeErrorDetail('Meta 131030 (HTTP 400): Recipient +39 340 123 4567 not in allowed list'))
      .toBe('Meta 131030 (HTTP 400): Recipient [number] not in allowed list')
    expect(safeErrorDetail('Recipient 393401234567 at mario.rossi@example.com, see https://example.com/x?id=1')).toBe('Recipient [number] at [email], see [link]')
    expect(safeErrorDetail('x'.repeat(400))).toHaveLength(300)
    expect(safeErrorDetail('  ')).toBeNull()
    expect(safeErrorDetail(undefined)).toBeNull()
  })
})

describe('WhatsApp access expiry', () => {
  const number = { id: 'c1', kind: 'whatsapp_number' as const, externalId: '106540352242922' }

  it('reads when a user token and its data access end at connect, and again at the daily check', async () => {
    const { adapter } = whatsapp([json({ access_token: 'long-user', expires_in: 5_184_000 }),
      json({ data: { expires_at: 1_805_000_000, data_access_expires_at: 1_810_000_000, granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['102290129340398'] }] } }),
      json({ data: [{ id: '106540352242922' }] }), json({ success: true })])
    const [account] = await adapter.finishConnect(app, 'code-1')
    expect(account!.access).toEqual({ expiresAt: new Date(1_805_000_000_000), dataAccessExpiresAt: new Date(1_810_000_000_000) })
    const check = whatsapp([json({ id: '106540352242922' }), json({ data: { expires_at: 1_806_000_000, data_access_expires_at: 0 } })])
    let spent = 0
    expect(await check.adapter.checkCredential(app, { channel: number, token: 'long-user', spendCall: () => { spent++ } }))
      .toEqual({ expiresAt: new Date(1_806_000_000_000), dataAccessExpiresAt: null })
    expect(spent).toBe(1)
    expect(check.calls.map(call => call.url.pathname)).toEqual(['/v26.0/106540352242922', '/v26.0/debug_token'])
  })
})
