import { describe, expect, it, vi } from 'vitest'
import type { ChannelKind } from '../src/db/schema.js'
import type { LinkPreviewReader } from '../src/link-preview.js'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { LinkedInAdapter, littleText, withBrowser } from '../src/platforms/linkedin/adapter.js'
import { AttemptClosedError, RateLimited, ReauthRequired, type MediaInfo, type PublishInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'

const app: ResolvedProviderApp = { id: 'linkedin-test', platform: 'linkedin', externalAppId: '78abcdefghijkl', secret: 'li-secret', settings: {} }
const redirectUri = 'https://dash-api.example.com/api/social/connect/linkedin/callback'
const channel = { id: 'c1', kind: 'linkedin_member' as ChannelKind, externalId: '782bbtaQ' }
const person = 'urn:li:person:782bbtaQ'
const token = 'AQ-token'
const urn = 'urn:li:share:7000000000000000001'

type Answer = (() => Response) | Error
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const empty = (status: number, headers: Record<string, string> = {}) => () => new Response(null, { status, headers })
const refused = (status: number, message = 'boom') => json({ message, status }, status)
const created = empty(201, { 'x-restli-id': urn })

interface Call { request: string, url: URL, headers: Record<string, string>, body: unknown }
/** Answers the requests in order, and keeps each. */
function linkedin(answers: Answer[], options: { redirectUri?: string, linkPreview?: LinkPreviewReader } = { redirectUri }) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : typeof init?.body === 'string' ? JSON.parse(init.body) as unknown
      : init?.body ? Buffer.from(init.body as Uint8Array).toString() : undefined
    calls.push({ request: `${init?.method ?? 'GET'} ${url.host}${url.pathname}${url.search}`, url, headers: init?.headers as Record<string, string>, body })
    const answer = answers.shift()
    if (!answer) throw new Error(`Unexpected request ${init?.method} ${url}`)
    if (answer instanceof Error) throw answer
    return answer()
  }) as typeof fetch
  return { calls, adapter: new LinkedInAdapter({ fetch: fetcher, videoPoll: { intervalMs: 1, attempts: 2 }, ...options }) }
}

const post = (over: Partial<PublishInput> = {}): PublishInput => ({ attemptId: 'a1', channel, token, content: 'Buongiorno', media: [], settings: {}, ...over })
const info = (mimeType: string, over: Partial<MediaInfo> = {}): MediaInfo => ({ id: mimeType, mimeType, sizeBytes: 1_000, width: null, height: null, ...over })
const imageUpload = (id: string) => json({ value: { uploadUrl: `https://www.linkedin.com/dms-uploads/${id}`, image: `urn:li:image:${id}` } })

describe('LinkedIn login', () => {
  it('asks for posting only, and connects the member until the token ends', async () => {
    const url = new URL(linkedin([]).adapter.authorizeUrl(app, 'state-value'))
    expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization')
    expect(Object.fromEntries(url.searchParams)).toEqual({ response_type: 'code', client_id: app.externalAppId, redirect_uri: redirectUri, state: 'state-value', scope: 'openid profile w_member_social' })
    expect(() => linkedin([], {}).adapter.authorizeUrl(app, 's')).toThrow('not configured')

    const { adapter, calls } = linkedin([json({ access_token: token, expires_in: 5_184_000, scope: 'openid,profile,w_member_social' }), json({ sub: '782bbtaQ', name: 'Ada Rossi' })])
    const [account] = await adapter.finishConnect(app, 'code-1')
    expect(account).toMatchObject({ kind: 'linkedin_member', externalId: '782bbtaQ', name: 'Ada Rossi', token, grantedScopes: ['openid', 'profile', 'w_member_social'] })
    // It cannot be renewed: the engine shows when it ends, and takes no post after it.
    expect(account!.access).toEqual({ expiresAt: account!.tokenExpiresAt, dataAccessExpiresAt: null })
    expect(account!.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 59 * 86_400_000)
    expect(calls.map(call => call.request)).toEqual(['POST www.linkedin.com/oauth/v2/accessToken', 'GET api.linkedin.com/v2/userinfo'])
    expect(calls[0]!.body).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', client_secret: 'li-secret', redirect_uri: redirectUri })
  })

  it('refuses a spent code, and wants a new login once the token is gone', async () => {
    await expect(linkedin([json({ error: 'invalid_request', error_description: 'Unable to retrieve access token' }, 400)]).adapter.finishConnect(app, 'old')).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(linkedin([refused(401)]).adapter.checkCredential(app, { token })).rejects.toBeInstanceOf(ReauthRequired)
    await expect(linkedin([refused(429)]).adapter.checkCredential(app, { token })).rejects.toBeInstanceOf(RateLimited)
    await expect(linkedin([json({ sub: '782bbtaQ' })]).adapter.checkCredential(app, { token })).resolves.toBeUndefined()
  })
})

describe('LinkedIn publishing', () => {
  it('posts a text once, with its reserved characters escaped and its hashtags kept', async () => {
    const { adapter, calls } = linkedin([created])
    expect(await adapter.publish(app, post({ content: 'Sconto (10%) #forno @bottega *oggi* # 1' }))).toEqual({ kind: 'published', externalId: urn, url: `https://www.linkedin.com/feed/update/${urn}/` })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ request: 'POST api.linkedin.com/rest/posts', headers: { Authorization: `Bearer ${token}`, 'Linkedin-Version': '202611', 'X-Restli-Protocol-Version': '2.0.0' },
      body: { author: person, commentary: 'Sconto \\(10%\\) #forno \\@bottega \\*oggi\\* \\# 1', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' } })
    expect(calls[0]!.body).not.toHaveProperty('content')
    expect(littleText('a|b{c}[d]<e>~f_g\\h')).toBe('a\\|b\\{c\\}\\[d\\]\\<e\\>\\~f\\_g\\\\h')
  })

  describe('a link', () => {
    const linked = post({ content: 'Il menù (bottega.it/menu) e https://altro.it' })
    const image = { mimeType: 'image/png' as const, width: 1200, height: 630, bytes: Buffer.from('png') }
    const page = (over: object = {}) => vi.fn<LinkPreviewReader>(async () => ({ title: 'Il menù', description: 'Da venerdì', image, ...over }))
    const article = { source: 'https://bottega.it/menu', title: 'Il menù', description: 'Da venerdì' }

    it('shows its page\'s title, description and picture', async () => {
      const linkPreview = page()
      const { adapter, calls } = linkedin([imageUpload('card'), empty(201), created], { linkPreview })
      expect(await adapter.publish(app, linked)).toMatchObject({ kind: 'published' })
      expect(linkPreview.mock.calls).toEqual([['https://bottega.it/menu']])
      expect(calls[1]).toMatchObject({ request: 'PUT www.linkedin.com/dms-uploads/card', body: 'png' })
      expect(calls[2]!.body).toMatchObject({ content: { article: { ...article, thumbnail: 'urn:li:image:card' } } })
    })

    it('goes out without the picture when that is too big or refused, and without a card when the page says nothing', async () => {
      const big = linkedin([created], { linkPreview: page({ image: { ...image, width: 8_000, height: 8_000 } }) })
      await big.adapter.publish(app, linked)
      expect(big.calls[0]!.body).toMatchObject({ content: { article } })
      const lost = linkedin([refused(500), created], { linkPreview: page({ description: '' }) })
      await lost.adapter.publish(app, linked)
      expect(lost.calls[1]!.body).toMatchObject({ content: { article: { source: article.source, title: article.title } } })
      const silent = linkedin([created], { linkPreview: async () => null })
      await silent.adapter.publish(app, linked)
      expect(silent.calls[0]!.body).not.toHaveProperty('content')
    })

    it('is published as written when LinkedIn refuses the card, and never twice when it may be there', async () => {
      const { adapter, calls } = linkedin([refused(422, 'Invalid article'), created], { linkPreview: page({ image: undefined }) })
      expect(await adapter.publish(app, linked)).toMatchObject({ kind: 'published' })
      expect(calls[1]!.body).not.toHaveProperty('content')
      for (const [answer, outcome] of [[new Error('reset'), 'uncertain'], [refused(500), 'uncertain'], [refused(422, 'Duplicate post'), 'failed'], [refused(401), 'failed']] as const) {
        const once = linkedin([answer], { linkPreview: page({ image: undefined }) })
        expect((await once.adapter.publish(app, linked)).kind).toBe(outcome)
        expect(once.calls).toHaveLength(1)
      }
    })

    it('is not looked at beside a photo', async () => {
      const linkPreview = page()
      const { adapter } = linkedin([imageUpload('one'), empty(201), created], { linkPreview })
      await adapter.publish(app, post({ content: linked.content, media: [mediaFile('m1', 'm1.jpg', 'image/jpeg')] }))
      expect(linkPreview).not.toHaveBeenCalled()
    })
  })

  it('uploads each image before the post that shows them', async () => {
    const files = ['one', 'two'].map(name => mediaFile(name, `${name}.jpg`, 'image/jpeg', Buffer.from(name)))
    const many = linkedin([imageUpload('one'), empty(201), imageUpload('two'), empty(201), created])
    expect(await many.adapter.publish(app, post({ media: files }))).toMatchObject({ kind: 'published' })
    expect(many.calls.map(call => call.request)).toEqual(['POST api.linkedin.com/rest/images?action=initializeUpload', 'PUT www.linkedin.com/dms-uploads/one',
      'POST api.linkedin.com/rest/images?action=initializeUpload', 'PUT www.linkedin.com/dms-uploads/two', 'POST api.linkedin.com/rest/posts'])
    expect(many.calls[0]!.body).toEqual({ initializeUploadRequest: { owner: person } })
    expect(many.calls[1]).toMatchObject({ body: 'one', headers: { Authorization: `Bearer ${token}` } })
    expect(many.calls[4]!.body).toMatchObject({ content: { multiImage: { images: [{ id: 'urn:li:image:one' }, { id: 'urn:li:image:two' }] } } })

    const single = linkedin([imageUpload('one'), empty(201), created])
    await single.adapter.publish(app, post({ media: [{ ...files[0]!, description: 'Il banco' }] }))
    expect(single.calls[2]!.body).toMatchObject({ content: { media: { id: 'urn:li:image:one', altText: 'Il banco' } } })
  })

  it('gives the token to LinkedIn\'s own upload addresses only', async () => {
    for (const uploadUrl of ['https://evil.example/linkedin.com', 'https://notlinkedin.com/x', 'http://www.linkedin.com/x']) {
      const { adapter, calls } = linkedin([json({ value: { uploadUrl, image: 'urn:li:image:one' } })])
      expect(await adapter.publish(app, post({ media: [mediaFile('one', 'one.png', 'image/png', Buffer.from('one'))] }))).toMatchObject({ kind: 'failed' })
      expect(calls).toHaveLength(1)
    }
  })

  const upload = (cuts: Array<[number, number]>) => json({ value: { video: 'urn:li:video:v1', uploadToken: 'up',
    uploadInstructions: cuts.map(([firstByte, lastByte], index) => ({ uploadUrl: `https://www.linkedin.com/dms-uploads/part-${index}`, firstByte, lastByte })) } })
  // Stored in chunks that do not fall where LinkedIn cuts.
  const video = () => mediaFile('v', 'v.mp4', 'video/mp4', Buffer.from('0123456789'), [Buffer.from('0123'), Buffer.from('456'), Buffer.from('789')])

  it('sends a video in the parts LinkedIn asks for, and posts once it is ready', async () => {
    const { adapter, calls } = linkedin([upload([[0, 5], [6, 9]]), empty(200, { etag: '"e0"' }), empty(200, { etag: 'e1' }), empty(200), json({ status: 'PROCESSING' }), json({ status: 'AVAILABLE' }), created])
    const heartbeat = vi.fn(async () => {})
    expect(await adapter.publish(app, post({ media: [video()], heartbeat }))).toMatchObject({ kind: 'published', externalId: urn })
    expect(calls.slice(1, 3).map(call => call.body)).toEqual(['012345', '6789'])
    expect(calls[1]!.headers).not.toHaveProperty('Authorization')
    expect(calls[3]!.body).toEqual({ finalizeUploadRequest: { video: 'urn:li:video:v1', uploadToken: 'up', uploadedPartIds: ['e0', 'e1'] } })
    expect(calls[4]!.request).toBe('GET api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3Av1')
    expect(calls[6]!.body).toMatchObject({ content: { media: { id: 'urn:li:video:v1' } } })
    expect(heartbeat).toHaveBeenCalled()
  })

  it('posts without waiting where the app may not ask for the video, and never a broken one', async () => {
    const start = [upload([[0, 9]]), empty(200, { etag: 'e0' }), empty(200)]
    expect(await linkedin([...start, refused(403), created]).adapter.publish(app, post({ media: [video()] }))).toMatchObject({ kind: 'published' })
    expect(await linkedin([...start, json({ status: 'PROCESSING_FAILED' })]).adapter.publish(app, post({ media: [video()] }))).toMatchObject({ kind: 'failed', retryable: false, code: 'media_processing_failed' })
    expect(await linkedin([...start, json({ status: 'PROCESSING' }), json({ status: 'PROCESSING' })]).adapter.publish(app, post({ media: [video()] }))).toMatchObject({ kind: 'failed', retryable: true, code: 'media_processing_timeout' })
    // Parts that leave a hole, or are not the whole file.
    for (const cuts of [[[0, 3], [5, 9]], [[0, 8]]] as Array<Array<[number, number]>>) {
      expect(await linkedin([upload(cuts)]).adapter.publish(app, post({ media: [video()] }))).toMatchObject({ kind: 'failed', code: 'unexpected_response' })
    }
  })

  it('is unsure only after the post itself was sent', async () => {
    const lost = new TypeError('fetch failed')
    const file = mediaFile('one', 'one.jpg', 'image/jpeg', Buffer.from('one'))
    for (const answer of [lost, refused(500), empty(201)]) expect(await linkedin([answer]).adapter.publish(app, post())).toMatchObject({ kind: 'uncertain' })
    for (const answer of [lost, refused(503)]) expect(await linkedin([answer]).adapter.publish(app, post({ media: [file] }))).toMatchObject({ kind: 'failed', retryable: true })
    expect(await linkedin([]).adapter.reconcile()).toMatchObject({ kind: 'ambiguous' })
  })

  it('names what LinkedIn refused', async () => {
    const publish = (status: number, message?: string) => linkedin([refused(status, message)]).adapter.publish(app, post())
    expect(await publish(401)).toMatchObject({ kind: 'failed', retryable: false, code: 'auth', reauth: true })
    expect(await publish(403)).toMatchObject({ kind: 'failed', retryable: false, code: 'permission_missing' })
    expect(await publish(429)).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await publish(422, `Content is a duplicate of ${urn}`)).toMatchObject({ kind: 'failed', retryable: false, code: 'duplicate_post' })
    expect(await publish(400, `Bad ${token}`)).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected', detail: expect.not.stringContaining(token) as string })
  })

  it('sends nothing for an attempt that was closed meanwhile', async () => {
    const { adapter, calls } = linkedin([])
    await expect(adapter.publish(app, post({ beforeVisible: async () => { throw new AttemptClosedError() } }))).rejects.toBeInstanceOf(AttemptClosedError)
    expect(calls).toEqual([])
  })

  it('checks the media and settings before anything is due', () => {
    const { adapter } = linkedin([])
    const check = (media: MediaInfo[], settings = {}) => () => adapter.validateSettings('linkedin_member', settings, media)
    expect(check([])).not.toThrow()
    expect(check(Array.from({ length: 20 }, () => info('image/png')), { format: 'post' })).not.toThrow()
    expect(check([info('video/mp4', { durationMs: 60_000, videoCodec: 'avc1', audioCodec: 'mp4a' })])).not.toThrow()
    expect(check(Array.from({ length: 21 }, () => info('image/png')))).toThrow('at most 20')
    expect(check([info('video/mp4'), info('image/png')])).toThrow('not both')
    expect(check([info('image/png', { width: 8_000, height: 6_000 })])).toThrow('pixels')
    expect(check([info('video/mp4', { durationMs: 2_000, videoCodec: 'avc1' })])).toThrow('at least')
    expect(check([], { title: 'x' })).toThrow('no channel settings')
    expect(check([], { format: 'thread' })).toThrow('publishes post')
  })
})

describe('LinkedIn posts that are out', () => {
  it('edits and deletes them', async () => {
    const { adapter, calls } = linkedin([empty(204), empty(204)])
    expect(adapter.postChangeRules('linkedin_member')).toEqual({ formats: ['post'], permission: 'w_member_social' })
    expect(await adapter.editPost(app, { channel, token, postExternalId: urn, content: 'Domani (forse)' })).toEqual({ kind: 'done' })
    expect(await adapter.deletePost(app, { channel, token, postExternalId: urn })).toEqual({ kind: 'done' })
    const address = 'api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A7000000000000000001'
    expect(calls.map(call => call.request)).toEqual([`POST ${address}`, `DELETE ${address}`])
    expect(calls[0]).toMatchObject({ headers: { 'X-RestLi-Method': 'PARTIAL_UPDATE' }, body: { patch: { $set: { commentary: 'Domani \\(forse\\)' } } } })
  })

  it('says why it could not', async () => {
    const remove = (answer: Answer) => linkedin([answer]).adapter.deletePost(app, { channel, token, postExternalId: urn })
    expect(await remove(refused(404))).toMatchObject({ kind: 'failed', code: 'post_gone' })
    expect(await remove(refused(403))).toMatchObject({ kind: 'failed', permission: 'w_member_social' })
    expect(await remove(new TypeError('fetch failed'))).toMatchObject({ kind: 'failed', retryable: true })
  })
})

describe('LinkedIn both ways', () => {
  it('sends each kind its own way, and offers no answers on the API\'s', async () => {
    const { adapter, calls } = linkedin([json({ sub: '782bbtaQ', name: 'Ada Rossi', picture: 'https://media.licdn.com/a' })])
    const both = withBrowser(adapter, new BrowserAdapter({} as RunnerClient, browserRules.linkedin))
    expect(both.limits('linkedin_member')).toMatchObject({ maxLength: 3_000, maxMedia: 20 })
    expect(both.limits('linkedin_profile').maxMedia).toBe(9)
    expect(both.replyRules!('linkedin_member')).toBeNull()
    expect(both.messageRules!('linkedin_member')).toBeNull()
    expect(both.replyRules!('linkedin_profile')).not.toBeNull()
    expect(both.postChangeRules!('linkedin_profile')).toBeNull()
    expect(await both.responses!(app, { channel, token, externalId: urn })).toMatchObject({ kind: 'unavailable' })
    expect(await both.accountActivity!(app, { channel, token })).toMatchObject({ profile: { name: 'Ada Rossi', pictureUrl: 'https://media.licdn.com/a' }, posts: [] })
    // One of the browser's never reaches LinkedIn's API.
    expect(await both.publish(null, post({ channel: { ...channel, kind: 'linkedin_profile' } }))).toMatchObject({ kind: 'failed', code: 'missing_account' })
    expect(await adapter.publish(null, post({ channel: { ...channel, kind: 'linkedin_page' } }))).toMatchObject({ kind: 'failed', code: 'platform_unavailable' })
    expect(calls).toHaveLength(1)
  })
})
