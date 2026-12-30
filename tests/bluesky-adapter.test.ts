import { describe, expect, it } from 'vitest'
import type { ChannelKind } from '../src/db/schema.js'
import { BlueskyAdapter } from '../src/platforms/bluesky/adapter.js'
import { facetsOf } from '../src/platforms/bluesky/facets.js'
import { contentId, keyAfter, recordKeys } from '../src/platforms/bluesky/records.js'
import { PostGone, RateLimited, ReauthRequired, type MediaFile, type MediaInfo, type MessageReaction, type PublishInput, type ReplyInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'

const app: ResolvedProviderApp = { id: 'bluesky', platform: 'bluesky', externalAppId: 'bsky.social', secret: '', settings: {} }
const me = 'did:plc:bottega000000000000000000'
const anna = 'did:plc:anna00000000000000000000'
const channel = { id: 'c1', kind: 'bluesky_account' as ChannelKind, externalId: me }
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
const end = Math.floor(Date.now() / 1000) + 7_200
const token = jwt({ scope: 'com.atproto.appPassPrivileged', exp: end })
const uri = (key: string, repo = me) => `at://${repo}/app.bsky.feed.post/${key}`
const url = (key: string, repo = me) => `https://bsky.app/profile/${repo}/post/${key}`

type Answer = (() => Response) | Error
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers })
const refused = (error: string, status = 400, message = 'boom', headers = {}) => json({ error, message }, status, headers)
const made = json({ uri: uri('new'), cid: 'cid-new' })

/** Answers the requests in order, and keeps each as its method's short name with what it carried. */
function bluesky(answers: Answer[]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- whatever JSON the adapter sent
  const calls: Array<{ name: string, url: URL, headers: Record<string, string>, body: any }> = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const at = new URL(String(input))
    const body = init?.body instanceof ReadableStream ? Buffer.from(await new Response(init.body).arrayBuffer()) : init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ name: at.pathname.split('.').at(-1)!, url: at, headers: init?.headers as Record<string, string>, body })
    const answer = answers.shift()
    if (!answer) throw new Error(`Unexpected request ${at}`)
    if (answer instanceof Error) throw answer
    return answer()
  }) as typeof fetch
  return { calls, adapter: new BlueskyAdapter({ fetch: fetcher, videoPoll: { intervalMs: 1, attempts: 3 } }) }
}

const image = (id: string): MediaFile => ({ ...mediaFile(id, `${id}.jpg`, 'image/jpeg'), width: 800, height: 600 })
const video = (id: string): MediaFile => ({ ...mediaFile(id, `${id}.mp4`, 'video/mp4'), width: 1080, height: 1920 })
const post = (over: Partial<PublishInput> = {}): PublishInput => ({ attemptId: 'a1', channel, token, content: 'Buongiorno', media: [], settings: {}, ...over })
const reply = (over: Partial<ReplyInput> = {}): ReplyInput => ({ channel, token, postExternalId: uri('post'), targetExternalId: uri('comment', anna), text: 'Grazie!', ...over })
const info = (mimeType: string, over: Partial<MediaInfo> = {}): MediaInfo => ({ id: mimeType, mimeType, sizeBytes: 1_000, width: null, height: null, ...over })
const view = (key: string, repo: string, over: object = {}, record: object = {}) => ({ uri: uri(key, repo), cid: `cid-${key}`, author: { did: repo, handle: 'anna.bsky.social', displayName: 'Anna' },
  record: { text: 'Bello!', createdAt: '2026-12-26T10:00:00.000Z', ...record }, indexedAt: '2026-12-26T10:00:01.000Z', ...over })
const session = (scope: string) => ({ accessJwt: jwt({ scope, exp: end }), refreshJwt: 'refresh-1', handle: 'bottega.bsky.social', did: me, email: 'owner@example.com' })

describe('connecting a Bluesky account', () => {
  it('signs in once with an app password and keeps the session, not the password', async () => {
    const { adapter, calls } = bluesky([json(session('com.atproto.appPassPrivileged'))])
    const account = await adapter.connectAccount({ identifier: 'bottega.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' })
    expect(account).toMatchObject({ kind: 'bluesky_account', externalId: me, name: '@bottega.bsky.social', refreshToken: 'refresh-1', tokenExpiresAt: new Date(end * 1000),
      grantedScopes: ['com.atproto.appPass', 'com.atproto.appPassPrivileged'], access: { expiresAt: null, dataAccessExpiresAt: null } })
    expect(JSON.stringify(account)).not.toMatch(/abcd-efgh|owner@example/)
    expect(calls[0]!.url.href).toBe('https://bsky.social/xrpc/com.atproto.server.createSession')
  })

  it('knows an app password without direct messages', async () => {
    const account = await bluesky([json(session('com.atproto.appPass'))]).adapter.connectAccount({ identifier: 'bottega.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' })
    expect(account.grantedScopes).toEqual(['com.atproto.appPass'])
  })

  it('ends a session the account\'s own password opened', async () => {
    const { adapter, calls } = bluesky([json(session('com.atproto.access')), json({})])
    await expect(adapter.connectAccount({ identifier: 'bottega.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' })).rejects.toMatchObject({ code: 'app_password_required' })
    expect(calls[1]).toMatchObject({ name: 'deleteSession', headers: { Authorization: 'Bearer refresh-1' } })
  })

  it.each([
    [refused('AuthenticationRequired', 401), 'login_refused'], [refused('AccountTakedown', 401), 'account_unavailable'],
    [refused('RateLimitExceeded', 429, 'slow', { 'ratelimit-reset': '1798376723' }), 'rate_limited'], [refused('', 502), 'platform_unavailable'], [new Error('down'), 'platform_unavailable'],
  ])('says why it did not connect (%#)', async (answer, code) => {
    await expect(bluesky([answer]).adapter.connectAccount({ identifier: 'a.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' })).rejects.toMatchObject({ code })
  })

  it('never repeats the app password in an error', async () => {
    const answer = refused('InvalidRequest', 400, 'bad password abcd-efgh-ijkl-mnop')
    const error = await bluesky([answer]).adapter.connectAccount({ identifier: 'a.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' }).catch((thrown: unknown) => thrown)
    expect(String(error)).not.toContain('abcd-efgh')
  })

  it('renews the session with its refresh token, and asks for a new connection once it ended', async () => {
    const { adapter, calls } = bluesky([json(session('com.atproto.appPass')), refused('ExpiredToken'), refused('InvalidToken'), refused('', 503)])
    const credential = { accessToken: 'old', refreshToken: 'refresh-0', expiresAt: null }
    expect(await adapter.refreshCredential(app, credential)).toMatchObject({ refreshToken: 'refresh-1', expiresAt: new Date(end * 1000) })
    expect(calls[0]!.headers.Authorization).toBe('Bearer refresh-0')
    await expect(adapter.refreshCredential(app, credential)).rejects.toBeInstanceOf(ReauthRequired)
    await expect(adapter.refreshCredential(app, credential)).rejects.toBeInstanceOf(ReauthRequired)
    await expect(adapter.refreshCredential(app, credential)).rejects.not.toBeInstanceOf(ReauthRequired)
  })
})

describe('facets', () => {
  const marked = (text: string, dids?: Map<string, string>) => facetsOf(text, dids).map(facet => [Buffer.from(text).subarray(facet.index.byteStart, facet.index.byteEnd).toString(), Object.values(facet.features[0]!)[1]])

  it('marks links, hashtags and known handles by byte offsets', () => {
    expect(marked('Perché no? 🎉 https://bottega.it/a?b=1#c. #novità, @anna.bsky.social (bottega.it)', new Map([['anna.bsky.social', anna]]))).toEqual([
      ['https://bottega.it/a?b=1#c', 'https://bottega.it/a?b=1#c'], ['#novità', 'novità'], ['@anna.bsky.social', anna], ['bottega.it', 'https://bottega.it']])
  })

  it('leaves alone what is none of these', () => {
    expect(marked('Siamo i #1, scrivi a info@bottega.it o a @nessuno.bsky.social; vedi file.txt ecc.ecc e C#')).toEqual([])
  })
})

describe('publishing on Bluesky', () => {
  it('posts a text with its mention resolved, right after the last check', async () => {
    const { adapter, calls } = bluesky([json({ did: anna }), refused('InvalidRequest', 400, 'Unable to resolve handle'), made])
    const seen: string[] = []
    const outcome = await adapter.publish(app, post({ content: 'Grazie @anna.bsky.social e @nessuno.example.com', beforeVisible: async () => void seen.push(calls.at(-1)!.name) }))
    expect(outcome).toEqual({ kind: 'published', externalId: uri('new'), url: url('new') })
    expect(seen).toEqual(['resolveHandle'])
    expect(calls[2]).toMatchObject({ name: 'createRecord', body: { repo: me, collection: 'app.bsky.feed.post', record: { $type: 'app.bsky.feed.post', text: 'Grazie @anna.bsky.social e @nessuno.example.com' } } })
    expect(calls[2]!.body.record.facets).toEqual([{ index: { byteStart: 7, byteEnd: 24 }, features: [{ $type: 'app.bsky.richtext.facet#mention', did: anna }] }])
  })

  it('uploads images first, with their size', async () => {
    const blob = (ref: string) => ({ $type: 'blob', ref: { $link: ref }, mimeType: 'image/jpeg', size: 1 })
    const { adapter, calls } = bluesky([json({ blob: blob('one') }), json({ blob: blob('two') }), made])
    expect(await adapter.publish(app, post({ media: [image('m1'), { ...image('m2'), description: 'Il banco' }] }))).toMatchObject({ kind: 'published' })
    expect(calls.map(call => call.name)).toEqual(['uploadBlob', 'uploadBlob', 'createRecord'])
    expect(calls[0]!.headers['Content-Length']).toBe(String(calls[0]!.body.length))
    expect(calls[2]!.body.record.embed).toEqual({ $type: 'app.bsky.embed.images', images: ['one', 'two'].map(ref => ({ image: blob(ref), alt: ref === 'two' ? 'Il banco' : '', aspectRatio: { width: 800, height: 600 } })) })
  })

  const server = json({ didDoc: { service: [{ id: '#atproto_pds', serviceEndpoint: 'https://morel.us-east.host.bsky.network' }] } })

  it('hands a video to the video service with a token of its own', async () => {
    const blob = { $type: 'blob', ref: { $link: 'v' }, mimeType: 'video/mp4', size: 1 }
    const { adapter, calls } = bluesky([server, json({ token: 'service' }), json({ jobId: 'j1', state: 'JOB_STATE_CREATED' }), json({ jobStatus: { jobId: 'j1', state: 'JOB_STATE_ENCODING' } }),
      json({ jobStatus: { jobId: 'j1', state: 'JOB_STATE_COMPLETED', blob } }), made])
    expect(await adapter.publish(app, post({ media: [video('v1')] }))).toMatchObject({ kind: 'published' })
    expect(Object.fromEntries(calls[1]!.url.searchParams)).toMatchObject({ aud: 'did:web:morel.us-east.host.bsky.network', lxm: 'com.atproto.repo.uploadBlob' })
    expect(calls[2]).toMatchObject({ name: 'uploadVideo', headers: { Authorization: 'Bearer service', 'Content-Type': 'video/mp4' } })
    expect(calls[2]!.url.origin).toBe('https://video.bsky.app')
    // The account's own token goes to no other host.
    expect(calls.filter(call => call.url.host !== 'bsky.social').some(call => call.headers.Authorization!.includes(token))).toBe(false)
    expect(calls[5]!.body.record.embed).toEqual({ $type: 'app.bsky.embed.video', video: blob, aspectRatio: { width: 1080, height: 1920 } })
  })

  it('posts nothing when the video fails, and keeps the account when its service refuses', async () => {
    const failed = bluesky([server, json({ token: 'service' }), json({ jobStatus: { jobId: 'j1', state: 'JOB_STATE_FAILED', failureCode: 'validation_failure', message: 'too long' } })])
    expect(await failed.adapter.publish(app, post({ media: [video('v1')] }))).toEqual({ kind: 'failed', retryable: false, code: 'media_processing_failed', detail: 'validation_failure: too long' })
    const refusal = bluesky([server, json({ token: 'service' }), refused('InvalidToken', 401)])
    const outcome = await refusal.adapter.publish(app, post({ media: [video('v1')] }))
    expect(outcome).toMatchObject({ kind: 'failed', retryable: true, code: 'video_service_refused' })
    expect(outcome).not.toHaveProperty('reauth')
  })

  it.each([
    [new Error('reset'), { kind: 'uncertain', code: 'response_lost' }], [refused('UpstreamFailure', 502), { kind: 'uncertain', code: 'platform_error' }],
    [json({ ok: true }), { kind: 'uncertain', code: 'unexpected_response' }], [refused('InvalidRequest'), { kind: 'failed', retryable: false, code: 'rejected' }],
    [refused('ExpiredToken'), { kind: 'failed', retryable: true, code: 'token_expired' }], [refused('InvalidToken'), { kind: 'failed', retryable: false, code: 'auth', reauth: true }],
    [refused('RateLimitExceeded', 429, 'slow', { 'ratelimit-reset': '1798376723' }), { kind: 'failed', retryable: true, code: 'rate_limited', retryAt: new Date(1_798_376_723_000) }],
  ])('tells a refused post from one that may be there (%#)', async (answer, expected) => {
    expect(await bluesky([answer]).adapter.publish(app, post())).toMatchObject(expected)
  })

  it('is never in doubt before the post itself', async () => {
    expect(await bluesky([new Error('reset')]).adapter.publish(app, post({ media: [image('m1')] }))).toMatchObject({ kind: 'failed', retryable: true, code: 'response_lost' })
  })

  it('finds a post whose answer was lost among the account\'s own, never a reply', async () => {
    const record = (key: string, text: string, extra = {}) => ({ uri: uri(key), cid: key, value: { text, createdAt: '2026-12-26T10:00:05.000Z', ...extra } })
    const { adapter } = bluesky([json({ records: [record('r', 'Buongiorno', { reply: { root: { uri: uri('x'), cid: 'x' }, parent: { uri: uri('x'), cid: 'x' } } }), record('p', 'Buongiorno'), record('o', 'Altro')] })])
    expect(await adapter.reconcile(app, { attemptId: 'a', channel, token, content: 'Buongiorno', settings: {}, since: new Date('2026-12-26T10:00:00Z'), excludeExternalIds: [] }))
      .toEqual({ kind: 'published', externalId: uri('p'), url: url('p') })
  })

  const page = (over: object = {}) => json({ error: '', title: ' Il  menù ', description: 'Da venerdì', image: 'https://cardyb.bsky.app/v1/image?url=x', ...over })
  const picture = (bytes = 3, type = 'image/png') => () => new Response(Buffer.alloc(bytes, 1), { headers: { 'content-type': type } })
  const thumb = { $type: 'blob', ref: { $link: 'bafkreibme22gw2h7y2h7tg2fhqotaqjucnbc24deqo72b6mkl2egezxhvy' }, mimeType: 'image/png', size: 3 }
  const linked = post({ content: 'Il menù: bottega.it/menu e https://altro.it' })
  const external = { uri: 'https://bottega.it/menu', title: 'Il menù', description: 'Da venerdì' }

  it('shows the card of a post\'s first link, read by Bluesky\'s own service without the account\'s token', async () => {
    const { adapter, calls } = bluesky([page(), picture(), json({ blob: thumb }), made])
    expect(await adapter.publish(app, linked)).toMatchObject({ kind: 'published' })
    expect(calls.map(call => call.url.pathname.split(/[./]/).at(-1))).toEqual(['extract', 'image', 'uploadBlob', 'createRecord'])
    expect(calls[0]!.url.searchParams.get('url')).toBe('https://bottega.it/menu')
    expect(calls.slice(0, 2).map(call => [call.url.host, call.headers])).toEqual([['cardyb.bsky.app', undefined], ['cardyb.bsky.app', undefined]])
    expect(calls[2]).toMatchObject({ headers: { 'Content-Type': 'image/png', 'Content-Length': '3' } })
    expect(calls[3]!.body.record.embed).toEqual({ $type: 'app.bsky.embed.external', external: { ...external, thumb } })
  })

  it.each([
    ['is too big', [page(), picture(1_000_001), made]], ['is no image', [page(), picture(3, 'text/html'), made]], ['is lost', [page(), new Error('reset'), made]],
    ['is refused', [page(), picture(), refused('InvalidRequest'), made]], ['is at another address', [page({ image: 'http://169.254.169.254/' }), made]],
  ])('leaves the picture out when it %s', async (_, answers) => {
    const { adapter, calls } = bluesky(answers)
    expect(await adapter.publish(app, linked)).toMatchObject({ kind: 'published' })
    expect(calls.at(-1)!.body.record.embed).toEqual({ $type: 'app.bsky.embed.external', external })
  })

  it.each([[page({ title: '' })], [json({ Error: 'invalid URL' }, 400)], [new Error('reset')], [() => new Response('<html>')], [page({ error: 'Unable to generate link preview' })]])('posts without a card when there is none (%#)', async (answer) => {
    const { adapter, calls } = bluesky([answer, made])
    expect(await adapter.publish(app, linked)).toMatchObject({ kind: 'published' })
    expect(calls.at(-1)!.body.record).not.toHaveProperty('embed')
  })

  it('stops, unsent, when the session needs renewing at the picture', async () => {
    expect(await bluesky([page(), picture(), refused('ExpiredToken')]).adapter.publish(app, linked)).toMatchObject({ kind: 'failed', retryable: true, code: 'token_expired' })
  })

  it('shows no card beside photos, and one on each post of a thread without them', async () => {
    const { adapter, calls } = bluesky([json({ blob: thumb }), page({ image: '' }), json({ results: [] })])
    await adapter.publish(app, post({ settings: { format: 'thread' }, content: 'Uno a.it\n---\nDue b.it\n---\nTre', media: [image('m1')] }))
    expect(calls.at(-1)!.body.writes.map((write: { value: { embed?: { $type: string } } }) => write.value.embed?.$type)).toEqual(['app.bsky.embed.images', 'app.bsky.embed.external', undefined])
    expect(calls[1]!.url.searchParams.get('url')).toBe('https://b.it')
  })

  it('shows the card of a link in a comment, unless there is no time left for it', async () => {
    const target = json({ uri: uri('post'), cid: 'cid-post', value: { text: 'x' } })
    const answers = () => [target, page(), picture(), json({ blob: thumb }), made]
    const first = bluesky(answers())
    expect(await first.adapter.firstComment(app, { channel, token, postExternalId: uri('post'), text: 'Qui: bottega.it/menu' })).toMatchObject({ kind: 'sent' })
    const second = bluesky(answers())
    expect(await second.adapter.reply(app, reply({ targetExternalId: uri('post'), text: 'Qui: bottega.it/menu', deadlineInMs: () => 61_000 }))).toMatchObject({ kind: 'sent' })
    for (const { calls } of [first, second]) expect(calls.at(-1)!.body.record).toMatchObject({ reply: { parent: { uri: uri('post') } }, embed: { $type: 'app.bsky.embed.external', external: { ...external, thumb } } })
    const hurried = bluesky([target, made])
    expect(await hurried.adapter.reply(app, reply({ targetExternalId: uri('post'), text: 'Qui: bottega.it/menu', deadlineInMs: () => 59_000 }))).toMatchObject({ kind: 'sent' })
    expect(hurried.calls.at(-1)!.body.record).not.toHaveProperty('embed')
    // Nothing was written yet: safe to try again.
    expect(await bluesky([target, page(), picture(), refused('ExpiredToken')]).adapter.firstComment(app, { channel, token, postExternalId: uri('post'), text: 'bottega.it/menu' })).toMatchObject({ kind: 'failed', retryable: true })
  })

  const thread = { settings: { format: 'thread' }, content: 'Uno\n---\nDue\n---\nTre' }

  it('writes a thread in one request, each post naming the first and the one before it', async () => {
    const blob = { $type: 'blob', ref: { $link: 'bafkreibme22gw2h7y2h7tg2fhqotaqjucnbc24deqo72b6mkl2egezxhvy' }, mimeType: 'image/jpeg', size: 1 }
    const { adapter, calls } = bluesky([json({ blob }), json({ results: [] })])
    const outcome = await adapter.publish(app, post({ ...thread, media: [image('m1')] }))
    expect(calls.map(call => call.name)).toEqual(['uploadBlob', 'applyWrites'])
    const { repo, writes } = calls[1]!.body
    const [first, second, third] = writes
    expect(repo).toBe(me)
    expect(writes.map((write: { $type: string }) => write.$type)).toEqual(Array(3).fill('com.atproto.repo.applyWrites#create'))
    expect(writes.map((write: { value: { text: string } }) => write.value.text)).toEqual(['Uno', 'Due', 'Tre'])
    expect(writes.map((write: { value: object }) => 'embed' in write.value)).toEqual([true, false, false])
    const ref = (write: { rkey: string, value: Record<string, unknown> }) => ({ uri: uri(write.rkey), cid: contentId(write.value) })
    expect(first.value.reply).toBeUndefined()
    expect(second.value.reply).toEqual({ root: ref(first), parent: ref(first) })
    expect(third.value.reply).toEqual({ root: ref(first), parent: ref(second) })
    expect(first.value.createdAt < second.value.createdAt && second.value.createdAt < third.value.createdAt).toBe(true)
    expect(outcome).toEqual({ kind: 'published', externalId: uri(first.rkey), url: url(first.rkey) })
  })

  it('says who can reply in the same request as the post', async () => {
    const send = async (settings: Record<string, unknown>, content = 'Ciao') => {
      const { adapter, calls } = bluesky([json({ results: [] })])
      const outcome = await adapter.publish(app, post({ settings, content }))
      expect(calls.map(call => call.name)).toEqual(['applyWrites'])
      return { outcome, writes: calls[0]!.body.writes }
    }
    const { outcome, writes } = await send({ replyAudience: 'mentioned' })
    const [{ rkey, value }, gate] = writes
    expect(value).toMatchObject({ $type: 'app.bsky.feed.post', text: 'Ciao' })
    expect(gate).toEqual({ $type: 'com.atproto.repo.applyWrites#create', collection: 'app.bsky.feed.threadgate', rkey,
      value: { $type: 'app.bsky.feed.threadgate', post: uri(rkey), allow: [{ $type: 'app.bsky.feed.threadgate#mentionRule' }], createdAt: value.createdAt } })
    expect(outcome).toEqual({ kind: 'published', externalId: uri(rkey), url: url(rkey) })
    const allow = async (replyAudience: string) => (await send({ replyAudience })).writes[1].value.allow
    expect(await allow('followers')).toEqual([{ $type: 'app.bsky.feed.threadgate#followerRule' }])
    expect(await allow('following')).toEqual([{ $type: 'app.bsky.feed.threadgate#followingRule' }])
    expect(await allow('nobody')).toEqual([])
    // A thread's is its first post's.
    const whole = (await send({ ...thread.settings, replyAudience: 'nobody' }, thread.content)).writes
    expect(whole).toHaveLength(4)
    expect(whole[3]).toMatchObject({ rkey: whole[0].rkey, value: { post: uri(whole[0].rkey) } })
    expect(bluesky([]).adapter.limits().replyAudiences).toEqual(['mentioned', 'following', 'followers', 'nobody'])
    expect(() => bluesky([]).adapter.validateSettings('bluesky_account', { replyAudience: 'friends' }, [], 'Ciao')).toThrow('replyAudience')
  })

  it('is in doubt about a whole thread, never a part, and finds it by its first post', async () => {
    expect(await bluesky([new Error('reset')]).adapter.publish(app, post(thread))).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    const { adapter } = bluesky([json({ records: [{ uri: uri('p'), cid: 'p', value: { text: 'Uno', createdAt: '2026-12-26T10:00:05.000Z' } }] })])
    expect(await adapter.reconcile(app, { attemptId: 'a', channel, token, ...thread, since: new Date('2026-12-26T10:00:00Z'), excludeExternalIds: [] })).toMatchObject({ kind: 'published', externalId: uri('p') })
  })

  it('refuses a thread of one post, of too many, with a long one or with a first comment', () => {
    const { adapter } = bluesky([])
    const check = (content: string, settings = {}) => () => adapter.validateSettings('bluesky_account', { format: 'thread', ...settings }, [], content)
    expect(check(`${'a'.repeat(300)}\n---\n${'b'.repeat(300)}`)).not.toThrow()
    expect(check('Uno')).toThrow('2 to 25')
    expect(check(Array(26).fill('Uno').join('\n---\n'))).toThrow('2 to 25')
    expect(check(`Uno\n---\n${'b'.repeat(301)}`)).toThrow('Post 2')
    expect(check(thread.content, { firstComment: 'Ciao' })).toThrow('no first comment')
  })

  it('refuses what Bluesky would refuse', () => {
    const { adapter } = bluesky([])
    const check = (media: MediaInfo[], content = 'Ciao', settings = {}) => () => adapter.validateSettings('bluesky_account', settings, media, content)
    expect(check([info('image/jpeg'), info('image/png')])).not.toThrow()
    expect(check([info('video/mp4')], '🎉'.repeat(300))).not.toThrow()
    expect(check([], 'a'.repeat(301))).toThrow('too long')
    expect(check([], 'Ciao', { firstComment: 'a'.repeat(301) })).toThrow('too long')
    expect(check([], 'Ciao', { firstComment: 'a'.repeat(300) })).not.toThrow()
    // The channel says so to whoever writes one.
    expect(adapter.limits().firstCommentMaxLength).toBe(300)
    expect(check([info('video/mp4'), info('image/png')])).toThrow('one video')
    expect(check(Array.from({ length: 5 }, () => info('image/png')))).toThrow('at most 4')
    expect(check([info('image/png', { sizeBytes: 2_000_001 })])).toThrow('2 MB')
    expect(check([], 'Ciao', { title: 'x' })).toThrow('no channel settings')
  })
})

describe('Bluesky comments', () => {
  it('reads a thread at any depth, newest first, past what is gone or blocked', async () => {
    const ref = (key: string, repo: string) => ({ root: { uri: uri('post'), cid: 'c' }, parent: { uri: uri(key, repo), cid: 'c' } })
    const { adapter } = bluesky([json({ thread: { $type: 'app.bsky.feed.defs#threadViewPost', post: view('post', me), replies: [
      { post: view('one', anna, { likeCount: 2, replyCount: 1 }, { reply: ref('post', me) }), replies: [
        { post: view('two', me, { indexedAt: '2026-12-26T11:00:00.000Z' }, { createdAt: '2030-01-01T00:00:00.000Z', reply: ref('one', anna) }), replies: [] }] },
      { $type: 'app.bsky.feed.defs#notFoundPost', uri: uri('gone', anna), notFound: true }, { $type: 'app.bsky.feed.defs#blockedPost', uri: uri('blocked', anna), blocked: true, author: { did: anna } },
    ] } })])
    const result = await adapter.responses(app, { channel, token, externalId: uri('post') })
    expect(result).toMatchObject({ kind: 'ok', responses: [
      // Its writer said 2030; Bluesky saw it an hour after the first.
      { externalId: uri('two'), parentExternalId: uri('one', anna), fromChannel: true, publishedAt: new Date('2026-12-26T11:00:00Z') },
      { externalId: uri('one', anna), parentExternalId: null, authorHandle: 'anna.bsky.social', authorName: 'Anna', likeCount: 2, replyCount: 1, fromChannel: false, url: url('one', anna) }] })
    expect(result.kind === 'ok' && result.responses).toHaveLength(2)
  })

  it('says a post is gone, a limit until when, and a session that ended', async () => {
    const read = (answer: Answer) => bluesky([answer]).adapter.responses(app, { channel, token, externalId: uri('post') })
    expect(await read(refused('NotFound'))).toMatchObject({ kind: 'unavailable' })
    await expect(read(refused('RateLimitExceeded', 429, 'slow', { 'ratelimit-reset': '1798376723' }))).rejects.toMatchObject({ name: 'RateLimited', until: new Date(1_798_376_723_000) })
    await expect(read(refused('RateLimitExceeded', 429))).rejects.toBeInstanceOf(RateLimited)
    await expect(read(refused('InvalidToken', 401))).rejects.toBeInstanceOf(ReauthRequired)
  })

  it('answers a comment under the thread it belongs to', async () => {
    const root = { uri: uri('post'), cid: 'cid-post' }
    const { adapter, calls } = bluesky([json({ posts: [view('comment', anna, {}, { reply: { root, parent: root } })] }), made])
    expect(await adapter.reply(app, reply())).toEqual({ kind: 'sent', externalId: uri('new'), url: url('new') })
    expect(calls[1]!.body.record.reply).toEqual({ root, parent: { uri: uri('comment', anna), cid: 'cid-comment' } })
  })

  it('puts a first comment under the post at once, from the account\'s own server', async () => {
    const { adapter, calls } = bluesky([json({ uri: uri('post'), cid: 'cid-post', value: { text: 'x' } }), made])
    expect(await adapter.firstComment(app, { channel, token, postExternalId: uri('post'), text: '#novità' })).toMatchObject({ kind: 'sent' })
    expect(calls[0]!.name).toBe('getRecord')
    expect(calls[1]!.body.record.reply).toEqual({ root: { uri: uri('post'), cid: 'cid-post' }, parent: { uri: uri('post'), cid: 'cid-post' } })
  })

  it('sends nothing under a comment that is gone or closed, nor past the deadline', async () => {
    const gone = bluesky([json({ posts: [] })])
    expect(await gone.adapter.reply(app, reply())).toMatchObject({ kind: 'failed', retryable: false, code: 'comment_gone' })
    const closed = bluesky([json({ posts: [view('comment', anna, { viewer: { replyDisabled: true } })] })])
    expect(await closed.adapter.reply(app, reply())).toMatchObject({ kind: 'failed', code: 'reply_not_allowed' })
    let left = 1_000
    const late = bluesky([() => { left = 0; return json({ posts: [view('comment', anna)] })() }])
    expect(await late.adapter.reply(app, reply({ deadlineInMs: () => left }))).toMatchObject({ kind: 'failed', retryable: false, code: 'too_late' })
    expect([gone, closed, late].map(({ calls }) => calls.length)).toEqual([1, 1, 1])
    expect(await bluesky([json({ posts: [view('comment', anna)] }), new Error('reset')]).adapter.reply(app, reply())).toMatchObject({ kind: 'uncertain' })
    expect(await bluesky([refused('InvalidToken', 401)]).adapter.reply(app, reply())).toMatchObject({ kind: 'failed', code: 'channel_inactive', reauth: true })
  })

  it('finds a lost reply among the account\'s own posts', async () => {
    const target = uri('comment', anna)
    const record = (key: string, parent: string) => ({ uri: uri(key), cid: key, value: { text: 'Grazie!', createdAt: '2026-12-26T10:00:05.000Z', reply: { root: { uri: uri('post'), cid: 'c' }, parent: { uri: parent, cid: 'c' } } } })
    const find = { channel, token, postExternalId: uri('post'), targetExternalId: target, text: 'Grazie!', since: new Date('2026-12-26T10:00:00Z'), excludeExternalIds: [] }
    expect(await bluesky([json({ records: [record('a', uri('other', anna)), record('b', target)] })]).adapter.findReply(app, find)).toEqual({ kind: 'found', externalId: uri('b'), url: url('b') })
    expect(await bluesky([json({ records: [] })]).adapter.findReply(app, find)).toEqual({ kind: 'not_found' })
  })

  it('reposts a mention, once', async () => {
    const named = (viewer: object, answers: Answer[] = []) => bluesky([json({ posts: [view('post9', anna, { viewer })] }), ...answers])
    const input = { channel, token, mentionExternalId: uri('post9', anna) }
    const made = named({}, [json({ uri: `at://${me}/app.bsky.feed.repost/r1`, cid: 'r' })])
    expect(await made.adapter.repostMention(app, input)).toEqual({ kind: 'sent', externalId: `at://${me}/app.bsky.feed.repost/r1` })
    expect(made.calls[1]!.body).toMatchObject({ collection: 'app.bsky.feed.repost', record: { $type: 'app.bsky.feed.repost', subject: { uri: uri('post9', anna), cid: 'cid-post9' } } })
    const before = { repost: `at://${me}/app.bsky.feed.repost/r0` }
    const already = named(before, [json({ uri: before.repost, cid: 'r', value: {} })])
    expect(await already.adapter.repostMention(app, input)).toEqual({ kind: 'sent', externalId: before.repost })
    expect(already.calls.map(call => call.name)).toEqual(['getPosts', 'getRecord'])
    // Bluesky can still name one just taken back, whose record is gone: it is reposted again.
    const stale = named(before, [refused('RecordNotFound'), json({ uri: `at://${me}/app.bsky.feed.repost/r2`, cid: 'r' })])
    expect(await stale.adapter.repostMention(app, input)).toEqual({ kind: 'sent', externalId: `at://${me}/app.bsky.feed.repost/r2` })
    expect(stale.calls.map(call => call.name)).toEqual(['getPosts', 'getRecord', 'createRecord'])
    // Without knowing, nothing is written.
    const unknown = named(before, [new Error('socket hang up')])
    expect(await unknown.adapter.repostMention(app, input)).toMatchObject({ kind: 'failed', retryable: true })
    expect(unknown.calls.map(call => call.name)).toEqual(['getPosts', 'getRecord'])
    expect(await bluesky([json({ posts: [] })]).adapter.repostMention(app, input)).toMatchObject({ kind: 'failed', code: 'comment_gone' })
    expect(await named({}, [new Error('socket hang up')]).adapter.repostMention(app, input)).toMatchObject({ kind: 'uncertain' })
    expect(await bluesky([new Error('socket hang up')]).adapter.repostMention(app, input)).toMatchObject({ kind: 'failed' })
  })

  it('takes back a repost of its own, and nothing else', async () => {
    const undo = (repostExternalId: string, answers: Answer[] = []) => {
      const made = bluesky(answers)
      return { ...made, outcome: made.adapter.undoMentionRepost(app, { channel, token, repostExternalId }) }
    }
    const done = undo(`at://${me}/app.bsky.feed.repost/r1`, [json({})])
    expect(await done.outcome).toEqual({ kind: 'done' })
    expect(done.calls.map(call => [call.name, call.body])).toEqual([['deleteRecord', { repo: me, collection: 'app.bsky.feed.repost', rkey: 'r1' }]])
    // Never the post itself, not even one of the account's, nor somebody else's repost.
    for (const other of [uri('post9', anna), uri('post9'), `at://${anna}/app.bsky.feed.repost/r1`]) {
      const refusal = undo(other)
      expect(await refusal.outcome).toMatchObject({ kind: 'failed', retryable: false })
      expect(refusal.calls).toEqual([])
    }
    expect(await undo(`at://${me}/app.bsky.feed.repost/r1`, [new Error('socket hang up')]).outcome).toMatchObject({ kind: 'failed', retryable: true })
  })

  it('likes a comment once, and takes the like back', async () => {
    const mine = (key: string) => `at://${me}/app.bsky.feed.like/${key}`
    const own = (...likes: [string, string][]) => json({ records: likes.map(([key, subject]) => ({ uri: mine(key), cid: 'l', value: { subject: { uri: subject, cid: 'c' } } })) })
    const comment = uri('comment', anna)
    const like = async (liked: boolean, viewer: object, ...answers: Answer[]) => {
      const { adapter, calls } = bluesky([json({ posts: [view('comment', anna, { viewer })] }), ...answers])
      const outcome = await adapter.likeComment(app, { channel, token, commentExternalId: comment, liked })
      return { outcome, calls: calls.slice(1).map(call => call.name), last: calls.at(-1)!.body }
    }
    const done = { kind: 'done' }
    expect(await like(true, {}, own(['l0', uri('other', anna)]), json({ uri: mine('l1'), cid: 'l' }))).toMatchObject({ outcome: done, calls: ['listRecords', 'createRecord'],
      last: { collection: 'app.bsky.feed.like', record: { subject: { uri: comment, cid: 'cid-comment' } } } })
    expect(await like(true, { like: mine('l1') }, own(['l1', comment]))).toMatchObject({ outcome: done, calls: ['listRecords'] })
    expect(await like(false, { like: mine('l1') }, own(['l1', comment]), json({}))).toMatchObject({ outcome: done, calls: ['listRecords', 'deleteRecord'], last: { repo: me, collection: 'app.bsky.feed.like', rkey: 'l1' } })
    expect(await like(false, {}, own())).toMatchObject({ outcome: done, calls: ['listRecords'] })
    // One older than the newest hundred is still known from the comment itself.
    expect(await like(true, { like: mine('old') }, own(), json({ uri: mine('old'), cid: 'l', value: {} }))).toMatchObject({ outcome: done, calls: ['listRecords', 'getRecord'] })
    expect(await like(false, { like: mine('old') }, own(), json({}))).toMatchObject({ outcome: done, last: { rkey: 'old' } })
  })

  it('likes right after the like was taken back, and the other way round, whatever Bluesky still says of the comment', async () => {
    const comment = uri('comment', anna)
    const mine = `at://${me}/app.bsky.feed.like/l1`
    const again = bluesky([json({ posts: [view('comment', anna, { viewer: { like: mine } })] }), json({ records: [] }), refused('RecordNotFound'), json({ uri: mine, cid: 'l' })])
    expect(await again.adapter.likeComment(app, { channel, token, commentExternalId: comment, liked: true })).toEqual({ kind: 'done' })
    expect(again.calls.at(-1)!.name).toBe('createRecord')
    const back = bluesky([json({ posts: [view('comment', anna)] }), json({ records: [{ uri: mine, cid: 'l', value: { subject: { uri: comment, cid: 'c' } } }] }), json({})])
    expect(await back.adapter.likeComment(app, { channel, token, commentExternalId: comment, liked: false })).toEqual({ kind: 'done' })
    expect(back.calls.at(-1)).toMatchObject({ name: 'deleteRecord', body: { rkey: 'l1' } })
  })

  describe('hiding a reply', () => {
    const comment = uri('comment', anna)
    const input = { channel, token, commentExternalId: comment, hidden: true }
    const under = (root: string) => json({ posts: [view('comment', anna, {}, { reply: { root: { uri: root, cid: 'c' }, parent: { uri: root, cid: 'c' } } })] })
    const gate = (value: object = {}, cid = 'g1') => json({ uri: `at://${me}/app.bsky.feed.threadgate/post`, cid, value: { $type: 'app.bsky.feed.threadgate', post: uri('post'), createdAt: '2026-12-26T10:00:00.000Z', ...value } })
    const none = refused('RecordNotFound')

    it('writes the thread\'s first record without closing its replies', async () => {
      const { adapter, calls } = bluesky([under(uri('post')), none, json({})])
      expect(await adapter.hideComment(app, input)).toEqual({ kind: 'done' })
      expect(Object.fromEntries(calls[1]!.url.searchParams)).toEqual({ repo: me, collection: 'app.bsky.feed.threadgate', rkey: 'post' })
      expect(calls[2]).toMatchObject({ name: 'putRecord', body: { repo: me, collection: 'app.bsky.feed.threadgate', rkey: 'post', swapRecord: null,
        record: { $type: 'app.bsky.feed.threadgate', post: uri('post'), hiddenReplies: [comment], createdAt: expect.any(String) } } })
      // An empty `allow` would let nobody reply.
      expect(calls[2]!.body.record).not.toHaveProperty('allow')
    })

    it('keeps who can reply and what else is hidden, both ways', async () => {
      const allow = [{ $type: 'app.bsky.feed.threadgate#followerRule' }]
      const on = bluesky([under(uri('post')), gate({ allow, hiddenReplies: [uri('other', anna)] }), json({})])
      expect(await on.adapter.hideComment(app, input)).toEqual({ kind: 'done' })
      expect(on.calls[2]!.body).toMatchObject({ swapRecord: 'g1', record: { allow, createdAt: '2026-12-26T10:00:00.000Z', hiddenReplies: [uri('other', anna), comment] } })
      const off = bluesky([under(uri('post')), gate({ allow, hiddenReplies: [comment, uri('other', anna)] }), json({})])
      expect(await off.adapter.hideComment(app, { ...input, hidden: false })).toEqual({ kind: 'done' })
      expect(off.calls[2]!.body.record).toMatchObject({ allow, hiddenReplies: [uri('other', anna)] })
    })

    it('writes nothing when it is so already', async () => {
      for (const [answer, hidden] of [[gate({ hiddenReplies: [comment] }), true], [gate(), false], [none, false]] as const) {
        const { adapter, calls } = bluesky([under(uri('post')), answer])
        expect(await adapter.hideComment(app, { ...input, hidden })).toEqual({ kind: 'done' })
        expect(calls).toHaveLength(2)
      }
    })

    it('reads again when the record changed meanwhile, and gives up after three', async () => {
      const { adapter, calls } = bluesky([under(uri('post')), none, refused('InvalidSwap'), gate({ hiddenReplies: [uri('other', anna)] }, 'g2'), json({})])
      expect(await adapter.hideComment(app, input)).toEqual({ kind: 'done' })
      expect(calls[4]!.body).toMatchObject({ swapRecord: 'g2', record: { hiddenReplies: [uri('other', anna), comment] } })
      const busy = bluesky([under(uri('post')), ...Array.from({ length: 3 }, () => [gate(), refused('InvalidSwap')]).flat()])
      expect(await busy.adapter.hideComment(app, input)).toMatchObject({ kind: 'failed', retryable: true })
    })

    it('refuses what it cannot hide, and can be asked again after a lost answer', async () => {
      const other = bluesky([under(uri('post', anna))])
      expect(await other.adapter.hideComment(app, input)).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected' })
      expect(other.calls).toHaveLength(1)
      expect(await bluesky([json({ posts: [] })]).adapter.hideComment(app, input)).toMatchObject({ kind: 'failed', code: 'comment_gone' })
      const full = bluesky([under(uri('post')), gate({ hiddenReplies: Array.from({ length: 300 }, (_, index) => uri(`r${index}`, anna)) })])
      expect(await full.adapter.hideComment(app, input)).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected' })
      expect(full.calls).toHaveLength(2)
      expect(await bluesky([under(uri('post')), none, new Error('down')]).adapter.hideComment(app, input)).toMatchObject({ kind: 'failed', retryable: true })
      expect(await bluesky([refused('InvalidToken', 401)]).adapter.hideComment(app, input)).toMatchObject({ kind: 'failed', reauth: true })
    })
  })

  describe('replies to a post, on or off', () => {
    const own = json({ uri: uri('post'), cid: 'c', value: { text: 'Buongiorno' } })
    const gate = (value: object = {}) => json({ uri: `at://${me}/app.bsky.feed.threadgate/post`, cid: 'g1', value: { $type: 'app.bsky.feed.threadgate', post: uri('post'), createdAt: '2026-12-26T10:00:00.000Z', ...value } })
    const rule = (name: string) => ({ $type: `app.bsky.feed.threadgate#${name}` })
    const input = { channel, token, postExternalId: uri('post') }

    it('says whether anybody can reply', async () => {
      for (const [answer, open] of [[refused('RecordNotFound'), true], [gate(), true], [gate({ allow: [rule('followerRule')] }), true], [gate({ allow: [] }), false]] as const) {
        expect(await bluesky([own, answer]).adapter.commentsOpen(app, input)).toEqual({ kind: 'ok', open })
      }
      expect(await bluesky([refused('RecordNotFound')]).adapter.commentsOpen(app, input)).toMatchObject({ kind: 'failed', code: 'post_gone' })
    })

    it('closes them, and opens them again to whom the post was for', async () => {
      const hiddenReplies = [uri('comment', anna)]
      const change = async (there: Answer, over: { open: boolean, replyAudience?: 'followers' | 'nobody' }) => {
        const { adapter, calls } = bluesky([own, there, json({})])
        expect(await adapter.setCommentsOpen(app, { ...input, ...over })).toEqual({ kind: 'done' })
        return calls[2]?.body.record
      }
      expect(await change(refused('RecordNotFound'), { open: false })).toMatchObject({ post: uri('post'), allow: [] })
      expect(await change(gate({ hiddenReplies, allow: [rule('mentionRule')] }), { open: false })).toMatchObject({ hiddenReplies, allow: [] })
      expect(await change(gate({ hiddenReplies, allow: [] }), { open: true, replyAudience: 'followers' })).toMatchObject({ hiddenReplies, allow: [rule('followerRule')] })
      const everybody = await change(gate({ hiddenReplies, allow: [] }), { open: true, replyAudience: 'nobody' })
      expect(everybody).toMatchObject({ hiddenReplies })
      expect(everybody).not.toHaveProperty('allow')
      // So already: rules set in Bluesky's own app stay.
      expect(await change(gate({ allow: [rule('followingRule')] }), { open: true })).toBeUndefined()
      expect(await change(gate({ allow: [] }), { open: false })).toBeUndefined()
    })
  })

  it('deletes only the account\'s own posts and replies', async () => {
    const { adapter, calls } = bluesky([json({}), json({})])
    expect(await adapter.deletePost(app, { channel, token, postExternalId: uri('post') })).toEqual({ kind: 'done' })
    expect(await adapter.deleteReply(app, { channel, token, replyExternalId: uri('r1') })).toEqual({ kind: 'done' })
    expect(await adapter.deleteMentionAnswer(app, { channel, token, mentionExternalId: uri('a', anna), answerExternalId: uri('a1', anna) })).toMatchObject({ kind: 'failed', code: 'comment_gone' })
    expect(calls.map(call => call.body)).toEqual(['post', 'r1'].map(rkey => ({ repo: me, collection: 'app.bsky.feed.post', rkey })))
    expect(await adapter.deletePost(app, { channel, token, postExternalId: uri('post', anna) })).toMatchObject({ kind: 'failed', code: 'post_gone' })
    expect(await adapter.deletePost(app, { channel, token, postExternalId: `at://${me}/app.bsky.graph.follow/f1` })).toMatchObject({ kind: 'failed', code: 'post_gone' })
    expect(calls).toHaveLength(2)
  })

  it('deletes a whole thread, last post first, and stops at a post that is not part of it', async () => {
    const [first, second, third, fourth] = recordKeys(4) as [string, string, string, string]
    const record = (key: string, root: string) => json({ uri: uri(key), cid: key, value: { text: 'x', reply: { root: { uri: uri(root), cid: 'c' }, parent: { uri: uri(root), cid: 'c' } } } })
    const { adapter, calls } = bluesky([record(second, first), record(third, first), record(fourth, 'other'), json({}), json({}), json({})])
    expect(await adapter.deletePost(app, { channel, token, postExternalId: uri(first) })).toEqual({ kind: 'done' })
    expect(calls.slice(3).map(call => call.body.rkey)).toEqual([third, second, first])
    const failing = bluesky([record(second, first), refused('RecordNotFound'), refused('UpstreamFailure', 502)])
    expect(await failing.adapter.deletePost(app, { channel, token, postExternalId: uri(first) })).toMatchObject({ kind: 'failed', retryable: true })
    expect(failing.calls).toHaveLength(3)
  })
})

describe('Bluesky records', () => {
  it('gives a post the content ID Bluesky gave it', () => {
    // A public post of Bluesky's own account, as its server gives it: text beyond ASCII, a link to a file, a mention and nested numbers.
    expect(contentId({ text: 'Encrypted DMs from your Bluesky profile—now for Android and iOS!\n\nOur friends at Germ have built end-to-end encrypted messaging, including voice notes, on the same open protocol as Bluesky. Log in to Germ with your Bluesky account for fully private DMs.\n\nTry it: @germnetwork.com',
      $type: 'app.bsky.feed.post', embed: { $type: 'app.bsky.embed.images', images: [{ alt: 'Graphic showing the Germ DM button at the top of a Bluesky profile.',
        image: { ref: { $link: 'bafkreiau3zyexluy3ri4q4az2fiiagzsmn5x4drfv2pttv7z4bzxd7nopu' }, size: 1216309, $type: 'blob', mimeType: 'image/jpeg' }, aspectRatio: { width: 2400, height: 2400 } }] },
      langs: ['en'], facets: [{ $type: 'app.bsky.richtext.facet', index: { byteEnd: 281, byteStart: 265 }, features: [{ did: 'did:plc:4yvwfwxfz5sney4twepuzdu7', $type: 'app.bsky.richtext.facet#mention' }] }],
      createdAt: '2026-11-18T17:05:26.596Z' })).toBe('bafyreidmek54k7omtngzcobp6dwrszrcmulo77uhgo2uttgmm5vwkwcdda')
  })

  it('makes keys that sort in order and are one step apart', () => {
    const keys = recordKeys(25)
    expect([...keys].sort()).toEqual(keys)
    expect(keys.every(key => /^[234567a-z]{13}$/.test(key))).toBe(true)
    expect(keyAfter(keys[0]!, 24)).toBe(keys[24])
    expect(keyAfter('post', 1)).toBeNull()
  })
})

describe('Bluesky numbers', () => {
  it('counts what Bluesky counts, and says it has no views', async () => {
    const { adapter } = bluesky([json({ posts: [view('post', me, { likeCount: 5, replyCount: 2, repostCount: 3, quoteCount: 1, bookmarkCount: 4 })] })])
    expect(await adapter.metrics(app, { channel, token, externalId: uri('post') })).toEqual({ values: { likes: 5, comments: 2, shares: 4, saves: 4 }, unavailable: ['views'] })
  })

  it('calls a post gone only when the account\'s own server says so', async () => {
    const read = (answer: Answer) => bluesky([json({ posts: [] }), answer]).adapter.metrics(app, { channel, token, externalId: uri('post') })
    await expect(read(refused('RecordNotFound'))).rejects.toBeInstanceOf(PostGone)
    await expect(read(json({ uri: uri('post'), cid: 'c', value: {} }))).rejects.not.toBeInstanceOf(PostGone)
  })
})

describe('Bluesky messages', () => {
  const member = (did: string) => ({ did, handle: 'anna.bsky.social', displayName: 'Anna' })
  const convo = (id: string, sentAt: string | undefined, members = [member(me), member(anna)], kind = 'directConvo') => ({ id, members, kind: { $type: `chat.bsky.convo.defs#${kind}` }, ...(sentAt ? { lastMessage: { sentAt } } : {}) })

  it('lists the conversations with one person through the message service', async () => {
    const { adapter, calls } = bluesky([json({ convos: [convo('c1', '2026-12-26T09:00:00Z'), convo('c2', '2026-12-26T10:00:00Z'), convo('empty', undefined), convo('g', '2026-12-26T11:00:00Z', [member(me), member(anna)], 'groupConvo')] })])
    expect(await adapter.conversations(app, { channel, token })).toEqual({ kind: 'ok', conversations: [
      { externalId: 'c2', updatedAt: new Date('2026-12-26T10:00:00Z'), participant: { externalId: anna, name: 'Anna', username: 'anna.bsky.social' } },
      { externalId: 'c1', updatedAt: new Date('2026-12-26T09:00:00Z'), participant: { externalId: anna, name: 'Anna', username: 'anna.bsky.social' } }] })
    expect(calls[0]!.headers['atproto-proxy']).toBe('did:web:api.bsky.chat#bsky_chat')
    expect(calls[0]!.url.host).toBe('bsky.social')
  })

  it('asks nothing with an app password that has no direct messages, and keeps the account when Bluesky says so', async () => {
    const without = bluesky([])
    expect(await without.adapter.conversations(app, { channel, token: jwt({ scope: 'com.atproto.appPass' }) })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('direct messages') })
    expect(without.calls).toHaveLength(0)
    expect(await bluesky([refused('InvalidToken', 400, 'Bad token scope')]).adapter.conversations(app, { channel, token })).toMatchObject({ kind: 'unavailable' })
  })

  it('reads a conversation without its deleted and system messages', async () => {
    const message = (id: string, did: string, over: object = {}) => ({ $type: 'chat.bsky.convo.defs#messageView', id, text: 'Ciao', sender: { did }, sentAt: '2026-12-26T10:00:00Z', ...over })
    const { adapter } = bluesky([json({ messages: [message('m3', me, { reactions: [['👍', anna], ['❤️', anna], ['😂', me]].map(([value, did]) => ({ value, sender: { did }, createdAt: '2026-12-26T10:01:00Z' })) }), { $type: 'chat.bsky.convo.defs#deletedMessageView', id: 'm2', sender: { did: anna }, sentAt: '2026-12-26T09:59:00Z' },
      { $type: 'chat.bsky.convo.defs#systemMessageView', id: 's', sentAt: '2026-12-26T09:58:00Z' }, message('m1', anna, { text: '', embed: { $type: 'app.bsky.embed.record#view' }, replyTo: message('m0', me) })] })])
    expect(await adapter.conversationMessages(app, { channel, token, conversationExternalId: 'c1' })).toMatchObject([
      { externalId: 'm3', fromChannel: true, attachments: [], personReaction: '❤️' }, { externalId: 'm1', fromChannel: false, personReaction: null, attachments: [{ type: 'share' }], replyToExternalId: 'm0' }])
  })

  it('sends one message to the person\'s conversation, and says who cannot be reached', async () => {
    const send = { channel, token, recipientExternalId: anna, text: 'Vedi bottega.it' }
    const there = json({ convo: { id: 'c1' } })
    const { adapter, calls } = bluesky([there, json({ id: 'm9', text: 'x' })])
    expect(await adapter.sendMessage(app, send)).toEqual({ kind: 'sent', externalId: 'm9' })
    expect(calls[0]!.url.searchParams.getAll('members')).toEqual([anna])
    expect(calls[1]!.body).toMatchObject({ convoId: 'c1', message: { text: 'Vedi bottega.it', facets: [{ index: { byteStart: 5, byteEnd: 15 } }] } })
    const answer = bluesky([there, json({ id: 'm9', text: 'x' })])
    await answer.adapter.sendMessage(app, { ...send, quoted: { externalId: 'm1', fromChannel: false, text: 'Aperti?', attachmentType: null } })
    expect(answer.calls[1]!.body).toMatchObject({ convoId: 'c1', message: { text: 'Vedi bottega.it', replyTo: { messageId: 'm1' } } })
    expect(await bluesky([refused('MessagesDisabled')]).adapter.sendMessage(app, send)).toMatchObject({ kind: 'failed', retryable: false, code: 'recipient_unavailable' })
    expect(await bluesky([new Error('reset')]).adapter.sendMessage(app, send)).toMatchObject({ kind: 'failed', retryable: true })
    expect(await bluesky([there, new Error('reset')]).adapter.sendMessage(app, send)).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await bluesky([refused('InvalidToken', 401, 'Bad token scope')]).adapter.sendMessage(app, send)).toMatchObject({ code: 'missing_permission', permission: 'com.atproto.appPassPrivileged' })
  })

  it('puts one reaction on a message, in place of the account\'s earlier one', async () => {
    const there = json({ convo: { id: 'c1' } })
    const left = (...reactions: Array<[string, string]>) => json({ message: { id: 'm1', reactions: reactions.map(([value, did]) => ({ value, sender: { did }, createdAt: '2026-12-26T10:00:00Z' })) } })
    const react = async (reaction: MessageReaction | null, ...answers: Parameters<typeof bluesky>[0]) => {
      const { adapter, calls } = bluesky([there, ...answers])
      const outcome = await adapter.reactToMessage(app, { channel, token, recipientExternalId: anna, messageExternalId: 'm1', reaction })
      return { outcome, asked: calls.slice(1).map(({ url, body }) => [url.pathname.split('.').at(-1), (body as { value: string }).value]), first: calls[1]?.body }
    }
    const added = await react('👍', left(), left(['👍', me]))
    expect(added).toMatchObject({ outcome: { kind: 'done' }, first: { convoId: 'c1', messageId: 'm1', value: '❤️' } })
    expect(added.asked).toEqual([['removeReaction', '❤️'], ['addReaction', '👍']])
    // The person's own, and one of the account's that is not offered here, are left alone; a heart spelled the other way goes.
    expect((await react('👍', left(['❤', me], ['🔥', me], ['😂', anna]), left(), left())).asked).toEqual([['removeReaction', '❤️'], ['removeReaction', '❤'], ['addReaction', '👍']])
    expect((await react('❤️', left(['❤', me]))).asked).toEqual([['removeReaction', '👍']])
    expect((await react(null, left(['🙏', me], ['🔥', me]), left())).asked).toEqual([['removeReaction', '❤️'], ['removeReaction', '🙏']])
  })

  it('says why a reaction was refused, and when it may stand there without an answer', async () => {
    const react = (...answers: Parameters<typeof bluesky>[0]) => bluesky(answers).adapter.reactToMessage(app, { channel, token, recipientExternalId: anna, messageExternalId: 'm1', reaction: '👍' })
    const there = json({ convo: { id: 'c1' } })
    expect(await react(there, refused('ReactionMessageDeleted'))).toMatchObject({ kind: 'failed', retryable: false })
    expect(await react(there, refused('BlockedActor'))).toMatchObject({ kind: 'failed', code: 'recipient_unavailable' })
    expect(await react(there, refused('InvalidToken', 401, 'Bad token scope'))).toMatchObject({ code: 'missing_permission', permission: 'com.atproto.appPassPrivileged' })
    const without = json({ message: { id: 'm1' } })
    const withHeart = json({ message: { id: 'm1', reactions: [{ value: '❤️', sender: { did: channel.externalId } }] } })
    // Nothing was asked of the reaction itself yet.
    expect(await react(there, new Error('reset'))).toMatchObject({ kind: 'failed', retryable: true })
    expect(await react(there, without, new Error('reset'))).toMatchObject({ kind: 'uncertain' })
    expect(await react(there, without, refused('InternalServerError', 502))).toMatchObject({ kind: 'uncertain' })
    expect(await react(there, without, refused('RateLimitExceeded', 429))).toMatchObject({ kind: 'failed', retryable: true })
    // The heart is gone, the thumb is not there.
    expect(await react(there, withHeart, without, refused('RateLimitExceeded', 429))).toMatchObject({ kind: 'uncertain', code: 'rate_limited' })
  })
})

describe('Bluesky mentions', () => {
  it('reads who mentioned or quoted the account, from its notifications', async () => {
    const said = (key: string, reason: string, repo = anna) => ({ ...view(key, repo, {}, { text: `Dice ${key}`, createdAt: '2030-01-02T09:00:00Z' }), indexedAt: '2030-01-02T09:00:05Z', reason, isRead: false })
    const { adapter, calls } = bluesky([json({ notifications: [said('a', 'mention'), said('b', 'quote'), said('c', 'like'), said('d', 'mention', me), { ...said('e', 'mention'), record: null }] })])
    expect(await adapter.mentions(null, { channel, token })).toEqual({ kind: 'ok', mentions: [
      { externalId: uri('a', anna), kind: 'mention', authorName: 'Anna', authorHandle: 'anna.bsky.social', text: 'Dice a', url: url('a', anna), publishedAt: new Date('2030-01-02T09:00:00Z') },
      { externalId: uri('b', anna), kind: 'quote', authorName: 'Anna', authorHandle: 'anna.bsky.social', text: 'Dice b', url: url('b', anna), publishedAt: new Date('2030-01-02T09:00:00Z') }] })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url.pathname).toBe('/xrpc/app.bsky.notification.listNotifications')
    expect(calls[0]!.url.searchParams.getAll('reasons')).toEqual(['mention', 'quote'])
  })

  it('answers under the post that names it, in the thread that post belongs to', async () => {
    const root = { uri: uri('first', anna), cid: 'cid-first' }
    const { adapter, calls } = bluesky([json({ posts: [view('a', anna, {}, { reply: { root, parent: root } })] }), made])
    expect(adapter.mentionAnswerRules('bluesky_account')).toMatchObject({ maxLength: 300 })
    expect(await adapter.answerMention(app, { channel, token, mentionExternalId: uri('a', anna), text: 'Grazie!' })).toEqual({ kind: 'sent', externalId: uri('new'), url: url('new') })
    expect(calls[1]!.body.record).toMatchObject({ text: 'Grazie!', reply: { root, parent: { uri: uri('a', anna), cid: 'cid-a' } } })
  })
})
