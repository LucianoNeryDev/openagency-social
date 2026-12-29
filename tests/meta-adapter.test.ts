import { describe, expect, it } from 'vitest'
import { facebookVideoId } from '../src/platforms/meta/activity.js'
import { MetaAdapter } from '../src/platforms/meta/adapter.js'
import { appSecretProof, GraphError } from '../src/platforms/meta/graph.js'
import { PostGone, RateLimited, type MediaInfo, type MentionPlace, type PublishInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'

const app: ResolvedProviderApp = { id: 'meta-test', platform: 'meta', externalAppId: '111', secret: 'app-secret-123', settings: { configId: '222' } }
const redirectUri = 'https://dash-api.example.com/api/social/connect/meta/callback'

interface Call { method: string, url: URL, headers: Record<string, string>, body: FormData | URLSearchParams | undefined, signal?: AbortSignal }
type Reply = (call: Call) => Response | Promise<Response>

function fakeGraph(replies: Reply[], options: Partial<ConstructorParameters<typeof MetaAdapter>[0]> = {}) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), headers: init?.headers as Record<string, string>,
      body: init?.body as FormData | URLSearchParams | undefined, signal: init?.signal ?? undefined }
    calls.push(call)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected call ${call.method} ${call.url}`)
    return reply(call)
  }) as typeof fetch
  return { calls, adapter: new MetaAdapter({ version: 'v26.0', redirectUri, fetch: fetcher, ...options }) }
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const graphError = (status: number, code: number, extra: Record<string, unknown> = {}) => json({ error: { message: 'boom access_token=EAAsecret', code, ...extra } }, status)
const timeout = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
const refused = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }

const input = (overrides: Partial<PublishInput> = {}): PublishInput => ({
  attemptId: 'attempt-1', channel: { id: 'c1', kind: 'facebook_page', externalId: '1000000000000101' }, token: 'page-token-abc',
  content: 'Ciao Brescia', media: [], settings: {}, ...overrides,
})

describe('Meta connect', () => {
  it('builds a Login for Business dialog URL with the configuration ID', () => {
    const url = new URL(fakeGraph([]).adapter.authorizeUrl(app, 'state-value'))
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v26.0/dialog/oauth')
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: '111', redirect_uri: redirectUri, state: 'state-value', response_type: 'code', config_id: '222' })
  })

  it('falls back to scopes without a configuration', () => {
    const url = new URL(fakeGraph([]).adapter.authorizeUrl({ ...app, settings: {} }, 'state-value'))
    expect(url.searchParams.get('scope')).toContain('pages_manage_posts')
    expect(url.searchParams.has('config_id')).toBe(false)
  })

  it('exchanges the code and keeps only Pages it may post to, across pages of results', async () => {
    const { adapter, calls } = fakeGraph([
      json({ access_token: 'short-user' }),
      json({ access_token: 'long-user', expires_in: 5_184_000 }),
      json({ data: [{ id: '1', name: 'Bottega', access_token: 'page-1', tasks: ['CREATE_CONTENT', 'MANAGE'] }, { id: '2', name: 'Read only', access_token: 'page-2', tasks: ['ANALYZE'] }],
        paging: { cursors: { after: 'cursor-1' }, next: 'https://graph.facebook.com/next' } }),
      json({ data: [{ id: '3', name: 'Client', access_token: 'page-3', tasks: ['CREATE_CONTENT'] }] }),
      json({ data: { granular_scopes: [{ scope: 'pages_manage_posts', target_ids: ['1', '3'] }], expires_at: 1_805_000_000, data_access_expires_at: 1_810_000_000 } }),
    ])
    const accounts = await adapter.finishConnect(app, 'oauth-code')
    // A Page token from a long-lived user token does not expire; the user's data access still ends.
    const access = { expiresAt: null, dataAccessExpiresAt: new Date(1_810_000_000_000) }
    expect(accounts).toEqual([
      { kind: 'facebook_page', externalId: '1', name: 'Bottega', token: 'page-1', tokenExpiresAt: null, access },
      { kind: 'facebook_page', externalId: '3', name: 'Client', token: 'page-3', tokenExpiresAt: null, access },
    ])
    expect(calls[0]!.url.searchParams.get('redirect_uri')).toBe(redirectUri)
    expect(calls[1]!.url.searchParams.get('fb_exchange_token')).toBe('short-user')
    expect(calls[2]!.headers.Authorization).toBe('Bearer long-user')
    expect(calls[2]!.url.searchParams.get('access_token')).toBeNull()
    expect(calls[2]!.url.searchParams.get('appsecret_proof')).toBe(appSecretProof('long-user', app.secret))
    expect(calls[3]!.url.searchParams.get('after')).toBe('cursor-1')
  })
})

describe('Meta publish', () => {
  it('posts text to the Page feed with an app secret proof', async () => {
    const { adapter, calls } = fakeGraph([json({ id: '1000000000000101_99' })])
    expect(await adapter.publish(app, input())).toEqual({ kind: 'published', externalId: '1000000000000101_99', url: 'https://www.facebook.com/1000000000000101_99' })
    const body = calls[0]!.body as URLSearchParams
    expect(calls[0]!.url.pathname).toBe('/v26.0/1000000000000101/feed')
    expect(body.get('message')).toBe('Ciao Brescia')
    expect(body.get('appsecret_proof')).toBe(appSecretProof('page-token-abc', app.secret))
    expect(body.has('published')).toBe(false)
    expect(calls[0]!.url.search).toBe('')
  })

  it('uploads photos unpublished, then attaches them to one feed post', async () => {
    const { adapter, calls } = fakeGraph([json({ id: '501' }), json({ id: '502' }), json({ id: '1_77' })])
    const media = [1, 2].map(index => mediaFile(`m${index}`, `${index}.jpg`, 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, index])))
    expect(await adapter.publish(app, input({ media }))).toMatchObject({ kind: 'published', externalId: '1_77' })
    expect(calls.map(call => call.url.pathname)).toEqual(['/v26.0/1000000000000101/photos', '/v26.0/1000000000000101/photos', '/v26.0/1000000000000101/feed'])
    expect((calls[0]!.body as FormData).get('published')).toBe('false')
    expect((calls[0]!.body as FormData).get('source')).toBeInstanceOf(Blob)
    expect((calls[0]!.body as FormData).has('alt_text_custom')).toBe(false)
    const feed = calls[2]!.body as URLSearchParams
    expect(feed.get('attached_media[0]')).toBe('{"media_fbid":"501"}')
    expect(feed.get('attached_media[1]')).toBe('{"media_fbid":"502"}')
  })

  it('shares a link with its preview card', async () => {
    const { adapter, calls } = fakeGraph([json({ id: '1_6' })])
    await adapter.publish(app, input({ settings: { link: 'https://bottega.example/blog/sito' } }))
    expect((calls[0]!.body as URLSearchParams).get('link')).toBe('https://bottega.example/blog/sito')
  })

  it('creates a hidden post when the channel settings ask for it', async () => {
    const { adapter, calls } = fakeGraph([json({ id: '1_5' })])
    await adapter.publish(app, input({ settings: { unpublished: true } }))
    expect((calls[0]!.body as URLSearchParams).get('published')).toBe('false')
  })

  it('treats a lost feed response as uncertain', async () => {
    const { adapter } = fakeGraph([timeout])
    expect(await adapter.publish(app, input())).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
  })

  it('treats a lost photo upload as retryable, because nothing is visible yet', async () => {
    const { adapter, calls } = fakeGraph([timeout])
    const media = [mediaFile('m', 'a.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0]))]
    expect(await adapter.publish(app, input({ media }))).toMatchObject({ kind: 'failed', retryable: true })
    expect(calls).toHaveLength(1)
  })

  it('is uncertain after any network failure of the feed call, a refused connection included', async () => {
    const { adapter } = fakeGraph([refused])
    expect(await adapter.publish(app, input())).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
  })

  it('classifies Graph errors', async () => {
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [graphError(400, 190), { kind: 'failed', retryable: false, code: 'auth', reauth: true }],
      [graphError(403, 200), { kind: 'failed', retryable: false, code: 'permission_missing' }],
      [graphError(403, 10), { kind: 'failed', retryable: false, code: 'permission_missing' }],
      [graphError(400, 32), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      // Business use case limits (80001-80014) refuse a publish for now, like the other rate limits.
      [graphError(400, 80002), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      [graphError(400, 80006), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      [graphError(400, 80014), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      [graphError(400, 341), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      [graphError(500, 2, { is_transient: true }), { kind: 'uncertain', code: 'platform_error' }],
      [graphError(400, 100), { kind: 'failed', retryable: false, code: 'rejected' }],
      [json({ unexpected: true }), { kind: 'uncertain', code: 'unexpected_response' }],
    ]
    for (const [reply, expected] of cases) {
      const outcome = await fakeGraph([reply]).adapter.publish(app, input())
      expect(outcome).toMatchObject(expected)
      if (outcome.kind !== 'published') expect(outcome.detail).not.toContain('EAAsecret')
    }
  })

  it('uses again the photos an earlier attempt uploaded, and uploads one that is gone or too old', async () => {
    const recorded: Array<{ mediaId: string, externalId: string }> = []
    const { adapter, calls } = fakeGraph([json({ id: '501' }), graphError(400, 100), json({ id: '602' }), json({ id: '603' }), json({ id: '1000000000000101_9' })])
    const fresh = new Date(Date.now() - 30 * 60_000).toISOString()
    const outcome = await adapter.publish(app, input({
      media: [mediaFile('m1', 'a.jpg', 'image/jpeg', Buffer.from('a')), mediaFile('m2', 'b.jpg', 'image/jpeg', Buffer.from('b')), mediaFile('m3', 'c.jpg', 'image/jpeg', Buffer.from('c'))],
      uploads: [{ mediaId: 'm1', externalId: '501', uploadedAt: fresh }, { mediaId: 'm2', externalId: '502', uploadedAt: fresh },
        // Too old to trust: uploaded again without asking.
        { mediaId: 'm3', externalId: '503', uploadedAt: new Date(Date.now() - 7 * 3_600_000).toISOString() }],
      recordUpload: async upload => { recorded.push(upload) },
    }))
    expect(outcome).toMatchObject({ kind: 'published' })
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual(['GET /v26.0/501', 'GET /v26.0/502',
      'POST /v26.0/1000000000000101/photos', 'POST /v26.0/1000000000000101/photos', 'POST /v26.0/1000000000000101/feed'])
    expect(recorded).toMatchObject([{ mediaId: 'm2', externalId: '602' }, { mediaId: 'm3', externalId: '603' }])
  })

  it('keeps each new upload for the next attempt and attaches the kept ones', async () => {
    const recorded: Array<{ mediaId: string, externalId: string }> = []
    const { adapter, calls } = fakeGraph([json({ id: '501' }), json({ id: '602' }), json({ id: '1000000000000101_9' })])
    const outcome = await adapter.publish(app, input({
      media: [mediaFile('m1', 'a.jpg', 'image/jpeg', Buffer.from('a')), mediaFile('m2', 'b.jpg', 'image/jpeg', Buffer.from('b'))],
      uploads: [{ mediaId: 'm1', externalId: '501', uploadedAt: new Date().toISOString() }],
      recordUpload: async upload => { recorded.push(upload) },
    }))
    expect(outcome).toMatchObject({ kind: 'published', externalId: '1000000000000101_9' })
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual(['GET /v26.0/501', 'POST /v26.0/1000000000000101/photos', 'POST /v26.0/1000000000000101/feed'])
    expect(recorded).toMatchObject([{ mediaId: 'm2', externalId: '602' }])
    const body = calls[2]!.body as URLSearchParams
    expect([body.get('attached_media[0]'), body.get('attached_media[1]')]).toEqual([JSON.stringify({ media_fbid: '501' }), JSON.stringify({ media_fbid: '602' })])
  })

  it('gives uploads and the feed post longer than a read', async () => {
    const slow = (body: unknown) => (call: Call) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify(body), { status: 200 })), 60)
      call.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })) })
    })
    const options = { timeoutMs: 10, uploadTimeoutMs: 2_000, publishTimeoutMs: 2_000 }
    const { adapter } = fakeGraph([slow({ id: '501' }), slow({ id: '1000000000000101_9' })], options)
    expect(await adapter.publish(app, input({ media: [mediaFile('m1', 'a.jpg', 'image/jpeg', Buffer.from('a'))] }))).toMatchObject({ kind: 'published' })
    const reads = fakeGraph([slow({ id: '1000000000000101' })], options)
    await expect(reads.adapter.checkCredential(app, { channel: input().channel, token: 't' })).rejects.toThrow()
  })

  it('retries a rate-limited publish when Meta says access returns', async () => {
    const before = Date.now()
    const { adapter } = fakeGraph([() => new Response(JSON.stringify({ error: { message: 'limit', code: 32 } }), { status: 400, headers: {
      'x-business-use-case-usage': JSON.stringify({ 1000000000000101: [{ type: 'pages', call_count: 100, total_time: 1, total_cputime: 1, estimated_time_to_regain_access: 12 }] }) } })])
    const outcome = await adapter.publish(app, input())
    expect(outcome).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    const retry = outcome.kind === 'failed' ? outcome.retryAt : undefined
    expect(retry!.getTime()).toBeGreaterThanOrEqual(before + 12 * 60_000)
    // Without an estimate the worker's backoff decides.
    expect(await fakeGraph([graphError(400, 32)]).adapter.publish(app, input())).not.toHaveProperty('retryAt')
  })

  it('retries a publish refused by a business use case limit when Meta says access returns', async () => {
    const before = Date.now()
    const refused = () => new Response(JSON.stringify({ error: { message: 'limit', code: 80006 } }), { status: 400, headers: {
      'x-business-use-case-usage': JSON.stringify({ 1000000000000101: [{ type: 'pages', call_count: 100, total_time: 1, total_cputime: 1, estimated_time_to_regain_access: 9 }] }) } })
    const outcome = await fakeGraph([refused]).adapter.publish(app, input())
    expect(outcome).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    const retry = outcome.kind === 'failed' ? outcome.retryAt : undefined
    expect(retry!.getTime()).toBeGreaterThanOrEqual(before + 9 * 60_000)
  })

  it('rejects settings it does not know', () => {
    const { adapter } = fakeGraph([])
    const image = [jpegInfo(1080, 1080)]
    expect(() => adapter.validateSettings('facebook_page', { unpublished: true, link: 'https://bottega.example/blog/a' }, [])).not.toThrow()
    expect(() => adapter.validateSettings('facebook_page', { link: 'x' }, [])).toThrow('Invalid Facebook Page settings')
    expect(() => adapter.validateSettings('facebook_page', { link: 'http://example.com' }, [])).toThrow('Invalid Facebook Page settings')
    expect(() => adapter.validateSettings('facebook_page', { other: true }, [])).toThrow('Invalid Facebook Page settings')
    expect(() => adapter.validateSettings('facebook_page', { link: 'https://example.com' }, image)).toThrow('either a link or images')
  })
})

const jpegInfo = (width: number | null, height: number | null, overrides: Partial<MediaInfo> = {}): MediaInfo =>
  ({ id: 'm1', mimeType: 'image/jpeg', sizeBytes: 200_000, width, height, ...overrides })

describe('Instagram', () => {
  const igChannel = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000002' }
  const image = (index: number) => ({ ...mediaFile(`m${index}`, `${index}.jpg`, 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, index])),
    publicUrl: `https://dash-api.example.com/api/social/media/org/m${index}?expires=1&signature=s` })
  const igInput = (overrides: Partial<PublishInput> = {}) => input({ channel: igChannel, media: [image(1)], ...overrides })
  const poll = { intervalMs: 0, attempts: 3 }
  const instagram = (replies: Reply[]) => fakeGraph(replies, { containerPoll: poll })

  it('connects the Instagram account linked to a Page with the Page token', async () => {
    const { adapter, calls } = fakeGraph([
      json({ access_token: 'short-user' }), json({ access_token: 'long-user' }),
      json({ data: [{ id: '1', name: 'Bottega', access_token: 'page-1', tasks: ['CREATE_CONTENT'], instagram_business_account: { id: '178', username: 'studio.esempio' } }] }),
      json({ data: { granular_scopes: [{ scope: 'pages_manage_posts', target_ids: ['1'] }] } }),
    ])
    expect(await adapter.finishConnect(app, 'code')).toEqual([
      { kind: 'facebook_page', externalId: '1', name: 'Bottega', token: 'page-1', tokenExpiresAt: null, access: { expiresAt: null, dataAccessExpiresAt: null } },
      { kind: 'instagram_account', externalId: '178', name: '@studio.esempio', token: 'page-1', tokenExpiresAt: null, access: { expiresAt: null, dataAccessExpiresAt: null } },
    ])
    expect(calls[2]!.url.searchParams.get('fields')).toContain('instagram_business_account{id,username}')
  })

  it('reads Pages named by the grant when /me/accounts lists none', async () => {
    const { adapter, calls } = fakeGraph([
      json({ access_token: 'short-user' }), json({ access_token: 'long-user' }), json({ data: [] }),
      json({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['9'] }, { scope: 'pages_manage_posts', target_ids: ['1288'] }] } }),
      json({ id: '1288', name: 'Bottega', access_token: 'page-1288', instagram_business_account: { id: '178', username: 'studio.esempio' } }),
    ])
    expect(await adapter.finishConnect(app, 'code')).toEqual([
      { kind: 'facebook_page', externalId: '1288', name: 'Bottega', token: 'page-1288', tokenExpiresAt: null, access: { expiresAt: null, dataAccessExpiresAt: null } },
      { kind: 'instagram_account', externalId: '178', name: '@studio.esempio', token: 'page-1288', tokenExpiresAt: null, access: { expiresAt: null, dataAccessExpiresAt: null } },
    ])
    expect(calls[3]!.url.pathname).toBe('/v26.0/debug_token')
    expect(calls[3]!.url.searchParams.get('input_token')).toBe('long-user')
    expect(calls[3]!.headers.Authorization).toBe(`Bearer 111|${app.secret}`)
    expect(calls[4]!.url.pathname).toBe('/v26.0/1288')
    expect(calls[4]!.headers.Authorization).toBe('Bearer long-user')
  })

  it('accepts JPEG images between 4:5 and 1.91:1 and nothing else', () => {
    const { adapter } = fakeGraph([])
    expect(() => adapter.validateSettings('instagram_account', {}, [jpegInfo(1080, 1350), jpegInfo(1080, 566)])).not.toThrow()
    expect(() => adapter.validateSettings('instagram_account', {}, [])).toThrow('at least one image')
    expect(() => adapter.validateSettings('instagram_account', { link: 'https://example.com' }, [jpegInfo(1080, 1080)])).toThrow('no channel settings')
    expect(() => adapter.validateSettings('instagram_account', {}, [jpegInfo(1080, 1080, { mimeType: 'image/png' })])).toThrow('JPEG')
    expect(() => adapter.validateSettings('instagram_account', {}, [jpegInfo(1080, 1080, { sizeBytes: 9 * 1024 * 1024 })])).toThrow('8 MB')
    expect(() => adapter.validateSettings('instagram_account', {}, [jpegInfo(null, null)])).toThrow('again')
    expect(() => adapter.validateSettings('instagram_account', {}, [jpegInfo(1080, 1920)])).toThrow('4:5')
    expect(() => adapter.validateSettings('instagram_account', {}, [jpegInfo(1640, 624)])).toThrow('4:5')
  })

  it('publishes one image through a container and returns the permalink', async () => {
    const { adapter, calls } = instagram([
      json({ id: '900' }), json({ status_code: 'IN_PROGRESS' }), json({ status_code: 'FINISHED' }),
      json({ id: '18000' }), json({ permalink: 'https://www.instagram.com/p/abc/' }),
    ])
    expect(await adapter.publish(app, igInput())).toEqual({ kind: 'published', externalId: '18000', url: 'https://www.instagram.com/p/abc/' })
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual([
      'POST /v26.0/17841400000000002/media', 'GET /v26.0/900', 'GET /v26.0/900', 'POST /v26.0/17841400000000002/media_publish', 'GET /v26.0/18000',
    ])
    const container = calls[0]!.body as URLSearchParams
    expect(container.get('image_url')).toBe(image(1).publicUrl)
    expect(container.get('caption')).toBe('Ciao Brescia')
    expect((calls[3]!.body as URLSearchParams).get('creation_id')).toBe('900')
    expect(container.get('appsecret_proof')).toBe(appSecretProof('page-token-abc', app.secret))
  })

  it('says what each photo shows, where the platform takes it', async () => {
    const page = fakeGraph([json({ id: '501' }), json({ id: '1_77' })])
    await page.adapter.publish(app, input({ media: [{ ...mediaFile('m1', '1.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff])), description: 'Il banco del pane' }] }))
    expect((page.calls[0]!.body as FormData).get('alt_text_custom')).toBe('Il banco del pane')
    const shown = (index: number) => ({ ...image(index), description: `Foto ${index}` })
    const altText = async (media: PublishInput['media'], settings = {}) => {
      const { adapter, calls } = instagram([...media.map((_, index) => json({ id: `90${index}` })), ...Array.from({ length: 6 }, () => json({ id: '910', status_code: 'FINISHED' }))])
      await adapter.publish(app, igInput({ media, settings }))
      return calls.filter(call => call.url.pathname.endsWith('/media')).map(call => (call.body as URLSearchParams).get('alt_text'))
    }
    expect(await altText([shown(1)])).toEqual(['Foto 1'])
    expect(await altText([shown(1), image(2)])).toEqual(['Foto 1', null, null])
    expect(await altText([shown(1)], { format: 'story' })).toEqual([null])
  })

  it('publishes several images as a carousel', async () => {
    const { adapter, calls } = instagram([
      json({ id: '901' }), json({ id: '902' }), json({ status_code: 'FINISHED' }), json({ status_code: 'FINISHED' }),
      json({ id: '903' }), json({ status_code: 'FINISHED' }), json({ id: '18001' }), graphError(500, 2),
    ])
    expect(await adapter.publish(app, igInput({ media: [image(1), image(2)] }))).toEqual({ kind: 'published', externalId: '18001' })
    expect((calls[0]!.body as URLSearchParams).get('is_carousel_item')).toBe('true')
    expect((calls[0]!.body as URLSearchParams).has('caption')).toBe(false)
    const carousel = calls[4]!.body as URLSearchParams
    expect(carousel.get('media_type')).toBe('CAROUSEL')
    expect(carousel.get('children')).toBe('901,902')
    expect(carousel.get('caption')).toBe('Ciao Brescia')
  })

  it('retries an Instagram container refused by a business use case limit', async () => {
    expect(await instagram([graphError(400, 80006)]).adapter.publish(app, igInput()))
      .toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await instagram([graphError(400, 80014)]).adapter.publish(app, igInput()))
      .toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
  })

  it('fails without publishing when a container errors or never finishes', async () => {
    expect(await instagram([json({ id: '900' }), json({ status_code: 'ERROR', status: 'Error: 2207026' })]).adapter.publish(app, igInput()))
      .toMatchObject({ kind: 'failed', retryable: false, code: 'container_error' })
    // Instagram could not fetch the file: nothing exists, and a later try with a fresh URL usually works.
    expect(await instagram([json({ id: '900' }), json({ status_code: 'ERROR', status: 'Error: Media download has failed. (2207052)' })]).adapter.publish(app, igInput()))
      .toMatchObject({ kind: 'failed', retryable: true, code: 'media_download_failed' })
    expect(await instagram([graphError(400, 9004, { error_subcode: 2207052 })]).adapter.publish(app, igInput()))
      .toMatchObject({ kind: 'failed', retryable: true, code: 'media_download_failed' })
    const slow = instagram([json({ id: '900' }), ...[1, 2, 3].map(() => json({ status_code: 'IN_PROGRESS' }))])
    expect(await slow.adapter.publish(app, igInput())).toMatchObject({ kind: 'failed', retryable: true, code: 'container_timeout' })
    expect(slow.calls.some(call => call.url.pathname.endsWith('media_publish'))).toBe(false)
  })

  it('retries a lost container response, but a lost publish is uncertain', async () => {
    expect(await instagram([timeout]).adapter.publish(app, igInput())).toMatchObject({ kind: 'failed', retryable: true, code: 'response_lost' })
    expect(await instagram([json({ id: '900' }), json({ status_code: 'FINISHED' }), timeout]).adapter.publish(app, igInput()))
      .toMatchObject({ kind: 'uncertain', code: 'response_lost' })
  })

  it('refuses to publish without an image or a public URL', async () => {
    expect(await instagram([]).adapter.publish(app, igInput({ media: [] }))).toMatchObject({ kind: 'failed', code: 'media_required' })
    expect(await instagram([]).adapter.publish(app, igInput({ media: [{ ...image(1), publicUrl: undefined }] })))
      .toMatchObject({ kind: 'failed', code: 'public_media_unavailable' })
  })

  it('reconciles on the exact caption after the attempt started', async () => {
    const reconcile = { attemptId: 'attempt-1', channel: igChannel, token: 't', content: 'Ciao Brescia', settings: {}, since: new Date('2026-10-24T10:00:00Z'), excludeExternalIds: ['1'] }
    const { adapter } = fakeGraph([json({ data: [
      { id: '1', caption: 'Ciao Brescia', timestamp: '2026-10-24T10:05:00+0000' },
      { id: '2', caption: 'Ciao Brescia', timestamp: '2026-10-24T09:00:00+0000' },
      { id: '3', caption: 'Ciao Brescia', timestamp: '2026-10-24T10:06:00+0000', permalink: 'https://www.instagram.com/p/x/' },
    ] })])
    expect(await adapter.reconcile(app, reconcile)).toEqual({ kind: 'published', externalId: '3', url: 'https://www.instagram.com/p/x/' })
  })
})

describe('Meta reconcile', () => {
  const reconcileInput = { attemptId: 'attempt-1', channel: input().channel, token: 'page-token-abc', content: 'Ciao Brescia', settings: {}, since: new Date('2026-10-20T08:00:00Z'), excludeExternalIds: ['1_1'] }

  it('settles a unique exact match and ignores receipts held by other jobs', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [
      { id: '1_1', message: 'Ciao Brescia' }, { id: '1_2', message: 'Ciao Brescia', permalink_url: 'https://facebook.com/p/2' }, { id: '1_3', message: 'Altro' },
    ] })])
    expect(await adapter.reconcile(app, reconcileInput)).toEqual({ kind: 'published', externalId: '1_2', url: 'https://facebook.com/p/2' })
    expect(calls[0]!.url.searchParams.get('since')).toBe(String(Date.parse('2026-10-20T08:00:00Z') / 1000))
  })

  it('reports no match and ambiguous matches', async () => {
    expect(await fakeGraph([json({ data: [] }), json({ data: [] })]).adapter.reconcile(app, reconcileInput)).toEqual({ kind: 'not_found' })
    expect((await fakeGraph([json({ data: [{ id: '1_2', message: 'Ciao Brescia' }, { id: '1_3', message: 'Ciao Brescia' }] })]).adapter.reconcile(app, reconcileInput)).kind).toBe('ambiguous')
  })

  const long = 'Da domani il nuovo menu d\'autunno è in carta: zucca, funghi e castagne. Vi aspettiamo! 🍂 #brescia #ristorante'
  const at = (minutes: number) => new Date(reconcileInput.since.getTime() + minutes * 60_000).toISOString().replace('.000Z', '+0000')

  it('matches a caption Meta changed in spacing, Unicode form or emoji presentation', async () => {
    const { adapter } = fakeGraph([json({ data: [{ id: '1_4', message: `  ${long.replace(' ', '\n\n').replace('🍂', '🍂\uFE0F').normalize('NFD')}  `, created_time: at(2) }] })])
    expect(await adapter.reconcile(app, { ...reconcileInput, content: long })).toMatchObject({ kind: 'published', externalId: '1_4' })
  })

  it('matches on the start of a long caption within half an hour, when Meta changed its hashtags', async () => {
    const changed = long.replace('#brescia #ristorante', '#Brescia')
    const { adapter } = fakeGraph([json({ data: [{ id: '1_5', message: changed, created_time: at(3) }] })])
    expect(await adapter.reconcile(app, { ...reconcileInput, content: long })).toMatchObject({ kind: 'published', externalId: '1_5' })
    const late = fakeGraph([json({ data: [{ id: '1_6', message: changed, created_time: at(45) }] }), json({ data: [] })])
    expect(await late.adapter.reconcile(app, { ...reconcileInput, content: long })).toEqual({ kind: 'not_found' })
    // A short caption says too little: only the whole of it counts.
    const short = fakeGraph([json({ data: [{ id: '1_7', message: 'Ciao Brescia!', created_time: at(1) }] }), json({ data: [] })])
    expect(await short.adapter.reconcile(app, reconcileInput)).toEqual({ kind: 'not_found' })
  })

  it('finds a hidden post in the feed when it is not among the published posts', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [] }), json({ data: [{ id: '1_8', message: 'Ciao Brescia', created_time: at(1), is_hidden: true }] })])
    expect(await adapter.reconcile(app, reconcileInput)).toMatchObject({ kind: 'published', externalId: '1_8' })
    expect(calls[1]!.url.pathname).toBe('/v26.0/1000000000000101/feed')
    expect(calls[1]!.url.searchParams.get('include_hidden')).toBe('true')
  })
})

describe('Meta metrics', () => {
  const metricsInput = (kind: 'facebook_page' | 'instagram_account', externalId: string) => ({
    channel: { id: 'c1', kind, externalId: '1000000000000101' }, token: 'page-token-abc', externalId,
  })

  it('reads a Page post\'s reactions, comments, shares, views and reach', async () => {
    const { adapter, calls } = fakeGraph([
      json({ id: '1_2', reactions: { data: [], summary: { total_count: 12 } }, comments: { data: [], summary: { total_count: 3 } }, shares: { count: 2 } }),
      json({ data: [{ name: 'post_media_view', period: 'lifetime', values: [{ value: 340 }] }, { name: 'post_total_media_view_unique', period: 'lifetime', values: [{ value: 210 }] }] }),
    ])
    expect(await adapter.metrics(app, metricsInput('facebook_page', '1_2'))).toEqual({
      values: { likes: 12, comments: 3, shares: 2, views: 340, reach: 210 }, unavailable: [],
    })
    expect(calls[1]!.url.pathname).toBe('/v26.0/1_2/insights')
    expect(calls[1]!.url.searchParams.get('metric')).toBe('post_media_view,post_total_media_view_unique')
    expect(calls[1]!.url.searchParams.get('appsecret_proof')).toBe(appSecretProof('page-token-abc', 'app-secret-123'))
  })

  it('reports views and reach as unavailable without read_insights, and shares as 0 before any', async () => {
    const { adapter } = fakeGraph([
      json({ id: '1_2', reactions: { data: [], summary: { total_count: 0 } }, comments: { data: [], summary: { total_count: 0 } } }),
      graphError(403, 10), graphError(403, 10), graphError(403, 10),
    ])
    expect(await adapter.metrics(app, metricsInput('facebook_page', '1_2'))).toEqual({
      values: { likes: 0, comments: 0, shares: 0 }, unavailable: ['views', 'reach'],
    })
  })

  it('reports views and reach as unavailable when the Page answers with no insights data', async () => {
    const { adapter } = fakeGraph([
      json({ id: '1_2', reactions: { data: [], summary: { total_count: 1 } }, comments: { data: [], summary: { total_count: 0 } } }),
      json({ data: [], paging: {} }),
    ])
    expect(await adapter.metrics(app, metricsInput('facebook_page', '1_2'))).toEqual({
      values: { likes: 1, comments: 0, shares: 0 }, unavailable: ['views', 'reach'],
    })
  })

  it('keeps what a Page post does let it read when Graph refuses the set for one of its fields', async () => {
    const { adapter, calls } = fakeGraph([
      graphError(400, 10),
      json({ id: '1_2', reactions: { data: [], summary: { total_count: 12 } } }), graphError(400, 10), json({ id: '1_2', shares: { count: 2 } }),
      json({ data: [{ name: 'post_media_view', values: [{ value: 340 }] }, { name: 'post_total_media_view_unique', values: [{ value: 210 }] }] }),
    ])
    expect(await adapter.metrics(app, metricsInput('facebook_page', '1_2'))).toEqual({
      values: { likes: 12, shares: 2, views: 340, reach: 210 }, unavailable: ['comments'],
    })
    expect(calls.slice(1, 4).map(call => call.url.searchParams.get('fields'))).toEqual(['reactions.summary(total_count).limit(0)', 'comments.summary(total_count).limit(0)', 'shares'])
  })

  it('reads the views of a Page post whose reactions it may not see, and fails when it may see nothing', async () => {
    const viewed = fakeGraph([graphError(400, 10), graphError(400, 10), graphError(400, 10), graphError(400, 10), json({ data: [{ name: 'post_media_view', values: [{ value: 340 }] }] })])
    expect(await viewed.adapter.metrics(app, metricsInput('facebook_page', '1_2'))).toEqual({ values: { views: 340 }, unavailable: ['likes', 'comments', 'shares', 'reach'] })
    const nothing = fakeGraph(Array.from({ length: 7 }, () => graphError(400, 10)))
    await expect(nothing.adapter.metrics(app, metricsInput('facebook_page', '1_2'))).rejects.toMatchObject({ name: 'GraphError', failure: { code: 10 } })
    // Any other failure is not asked again field by field.
    const broken = fakeGraph([graphError(400, 100)])
    await expect(broken.adapter.metrics(app, metricsInput('facebook_page', '1_2'))).rejects.toMatchObject({ failure: { code: 100 } })
    expect(broken.calls).toHaveLength(1)
  })

  it('reads a Page video\'s reactions when its comments are refused', async () => {
    const { adapter } = fakeGraph([
      graphError(403, 200), json({ id: '9', reactions: { data: [], summary: { total_count: 4 } } }), graphError(403, 200),
      json({ data: [{ name: 'total_video_views', values: [{ value: 50 }] }] }),
    ])
    expect(await adapter.metrics(app, { ...metricsInput('facebook_page', '9'), format: 'video' })).toEqual({ values: { likes: 4, views: 50 }, unavailable: ['comments', 'reach', 'shares'] })
  })

  it('reads an Instagram post and keeps the metrics Meta does support for it', async () => {
    const { adapter, calls } = fakeGraph([
      json({ like_count: 41, comments_count: 5, id: '1801' }),
      graphError(400, 100),
      json({ data: [{ name: 'views', values: [{ value: 900 }] }] }),
      json({ data: [{ name: 'reach', values: [{ value: 600 }] }] }),
      json({ data: [{ name: 'likes', values: [{ value: 41 }] }] }),
      json({ data: [{ name: 'comments', values: [{ value: 5 }] }] }),
      graphError(400, 100),
      json({ data: [{ name: 'saved', values: [{ value: 7 }] }] }),
      json({ data: [{ name: 'total_interactions', values: [{ value: 63 }] }] }),
    ])
    expect(await adapter.metrics(app, metricsInput('instagram_account', '1801'))).toEqual({
      values: { likes: 41, comments: 5, views: 900, reach: 600, saves: 7, totalInteractions: 63 }, unavailable: ['shares'],
    })
    expect(calls.slice(2).map(call => call.url.searchParams.get('metric'))).toEqual(['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions'])
  })

  it('asks a reel for its watch time and total interactions, and keeps the values when a name is missing', async () => {
    const reel = (time: number) => [{ name: 'views', values: [{ value: 900 }] }, { name: 'reach', values: [{ value: 600 }] }, { name: 'likes', values: [{ value: 41 }] },
      { name: 'comments', values: [{ value: 5 }] }, { name: 'shares', values: [{ value: 2 }] }, { name: 'saved', values: [{ value: 7 }] },
      ...(time ? [{ name: 'ig_reels_avg_watch_time', values: [{ value: 12_000 }] }, { name: 'ig_reels_video_view_total_time', values: [{ value: 540_000 }] }] : []),
      { name: 'total_interactions', values: [{ value: 55 }] }]
    const { adapter, calls } = fakeGraph([json({ like_count: 41, comments_count: 5 }), json({ data: reel(1) })])
    expect(await adapter.metrics(app, { ...metricsInput('instagram_account', '1801'), format: 'reel' })).toEqual({
      values: { likes: 41, comments: 5, views: 900, reach: 600, shares: 2, saves: 7, igReelsAvgWatchTimeMs: 12_000, igReelsVideoViewTotalTimeMs: 540_000, totalInteractions: 55 }, unavailable: [],
    })
    expect(calls[1]!.url.searchParams.get('metric')).toBe('views,reach,likes,comments,shares,saved,ig_reels_avg_watch_time,ig_reels_video_view_total_time,total_interactions')

    // A feed post asks no watch time but the visits and follows it brought, and a missing metric does not take the others down.
    const feed = fakeGraph([json({ like_count: 41, comments_count: 5 }), graphError(400, 100), ...['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows'].map(name => json({ data: [{ name, values: [{ value: 1 }] }] }))])
    const result = await feed.adapter.metrics(app, { ...metricsInput('instagram_account', '1801'), format: 'feed' })
    expect(result.values).toMatchObject({ views: 1, reach: 1, likes: 41, comments: 5, shares: 1, saves: 1, totalInteractions: 1, profileVisits: 1, follows: 1 })
    expect(result.unavailable).toEqual([])
    expect(feed.calls.slice(2).map(call => call.url.searchParams.get('metric'))).toEqual(['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows'])

    const missing = fakeGraph([json({ like_count: 1, comments_count: 0 }), json({ data: [{ name: 'views', values: [{ value: 10 }] }] })])
    expect(await missing.adapter.metrics(app, { ...metricsInput('instagram_account', '1801'), format: 'reel' })).toMatchObject({
      values: { likes: 1, comments: 0, views: 10 }, unavailable: ['reach', 'shares', 'saves', 'igReelsAvgWatchTimeMs', 'igReelsVideoViewTotalTimeMs', 'totalInteractions'],
    })
  })

  it('tells a post without a format by its media type, and keeps the other numbers when Meta refuses the visits and follows', async () => {
    const asked = async (media: Record<string, unknown>) => {
      const { adapter, calls } = fakeGraph([json({ like_count: 1, comments_count: 0, ...media }), json({ data: [] })])
      await adapter.metrics(app, metricsInput('instagram_account', '1801'))
      expect(calls[0]!.url.searchParams.get('fields')).toBe('like_count,comments_count,media_type')
      return calls[1]!.url.searchParams.get('metric')!.split(',').slice(6)
    }
    expect(await asked({ media_type: 'IMAGE' })).toEqual(['total_interactions', 'profile_visits', 'follows'])
    expect(await asked({ media_type: 'CAROUSEL_ALBUM' })).toEqual(['total_interactions', 'profile_visits', 'follows'])
    expect(await asked({ media_type: 'VIDEO' })).toEqual(['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'total_interactions'])
    // Unknown: neither set, so nothing Meta would refuse.
    expect(await asked({})).toEqual(['total_interactions'])
    expect(await asked({ media_type: 7 })).toEqual(['total_interactions'])

    const one = (name: string) => json({ data: [{ name, values: [{ value: 3 }] }] })
    const refused = fakeGraph([json({ like_count: 3, comments_count: 3, media_type: 'IMAGE' }), graphError(400, 100),
      ...['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions'].map(one), graphError(400, 100), graphError(400, 100)])
    expect(await refused.adapter.metrics(app, metricsInput('instagram_account', '1801'))).toEqual({
      values: { views: 3, reach: 3, likes: 3, comments: 3, shares: 3, saves: 3, totalInteractions: 3 }, unavailable: ['profileVisits', 'follows'] })
  })

  it.each([['facebook_page', '1000000000000101_2', 'published_posts'], ['instagram_account', '1801', 'media']] as const)(
    'says a %s post is gone only when the account\'s own posts can be read without it', async (kind, postId, edge) => {
      const missing = () => graphError(400, 100, { error_subcode: 33 })
      const gone = fakeGraph([missing(), json({ data: [{ id: 'another' }] })])
      await expect(gone.adapter.metrics(app, metricsInput(kind, postId))).rejects.toBeInstanceOf(PostGone)
      expect(gone.calls[1]!.url.pathname).toBe(`/v26.0/1000000000000101/${edge}`)
      // Still listed, or the account cannot be read: the token may only lack a permission.
      for (const answer of [json({ data: [{ id: postId }] }), missing(), graphError(403, 10)]) {
        const error = await fakeGraph([missing(), answer]).adapter.metrics(app, metricsInput(kind, postId)).catch((value: unknown) => value)
        expect(error).toBeInstanceOf(GraphError)
        // The log names the subcode, which tells a missing post from any other refusal.
        expect((error as Error).message).toMatch(/returned 400 \(code 100\/33\)$/)
      }
      // Any other refusal is a failed read, and asks nothing more.
      const other = fakeGraph([graphError(400, 100)])
      await expect(other.adapter.metrics(app, metricsInput(kind, postId))).rejects.toBeInstanceOf(GraphError)
      expect(other.calls).toHaveLength(1)
    })

  it('fails the read on errors other than a refused metric', async () => {
    const { adapter } = fakeGraph([json({ like_count: 1, comments_count: 0 }), graphError(500, 2, { is_transient: true })])
    await expect(adapter.metrics(app, metricsInput('instagram_account', '1801'))).rejects.toThrow(/returned 500/)
  })

  it('spends one budget call for each request after the first', async () => {
    const { adapter, calls } = fakeGraph([json({ like_count: 41, comments_count: 5 }), graphError(400, 100),
      ...['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions'].map(name => json({ data: [{ name, values: [{ value: 1 }] }] }))])
    let spent = 0
    await adapter.metrics(app, { ...metricsInput('instagram_account', '1801'), spendCall: () => { spent++ } })
    expect(calls).toHaveLength(9)
    expect(spent).toBe(8)
  })
})

describe('Meta account metrics', () => {
  const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
  const account = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000' }
  const now = new Date('2030-01-02T10:00:00Z')

  it('reads Page followers and the last full day of views, reach and Page views', async () => {
    const days = (a: number, b: number) => [{ value: a, end_time: '2030-01-01T08:00:00+0000' }, { value: b, end_time: '2030-01-02T08:00:00+0000' },
      { value: 999, end_time: '2030-01-03T08:00:00+0000' }]
    const { adapter, calls } = fakeGraph([
      json({ id: '1000000000000101', followers_count: 1520, fan_count: 1400 }),
      json({ data: [{ name: 'page_media_view', period: 'day', values: days(10, 340) }, { name: 'page_total_media_view_unique', period: 'day', values: days(5, 210) },
        { name: 'page_views_total', period: 'day', values: days(1, 12) }] }),
    ])
    expect(await adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now })).toEqual({
      values: { followers: 1520, views: 340, reach: 210, profileViews: 12 }, unavailable: [],
    })
    expect(calls[0]!.url.searchParams.get('fields')).toBe('followers_count,fan_count')
    expect(calls[1]!.url.searchParams.get('metric')).toBe('page_media_view,page_total_media_view_unique,page_views_total')
    expect(calls[1]!.url.searchParams.get('period')).toBe('day')
  })

  it('falls back to fan_count and reports day metrics unavailable without read_insights', async () => {
    const { adapter } = fakeGraph([json({ fan_count: 88 }), json({ data: [] })])
    expect(await adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now })).toEqual({
      values: { followers: 88 }, unavailable: ['views', 'reach', 'profileViews'],
    })
  })

  it('reads Instagram counts and the previous UTC day of insights', async () => {
    const { adapter, calls } = fakeGraph([
      json({ followers_count: 300, follows_count: 20, media_count: 41 }),
      json({ data: [{ name: 'reach', total_value: { value: 90 } }, { name: 'views', total_value: { value: 400 } }, { name: 'profile_views', total_value: { value: 7 } }] }),
    ])
    expect(await adapter.accountMetrics(app, { channel: account, token: 'page-token-abc', now })).toEqual({
      values: { followers: 300, following: 20, posts: 41, reach: 90, views: 400, profileViews: 7 }, unavailable: [],
    })
    const query = Object.fromEntries(calls[1]!.url.searchParams)
    expect(query).toMatchObject({ metric: 'reach,views,profile_views', period: 'day', metric_type: 'total_value',
      since: String(Date.parse('2030-01-01T00:00:00Z') / 1000), until: String(Date.parse('2030-01-02T00:00:00Z') / 1000) })
  })

  it('reads who follows an Instagram account, one breakdown at a time', async () => {
    const groups = (key: string, results: Array<[string, number]>) => json({ data: [{ name: 'follower_demographics', total_value: { breakdowns: [
      { dimension_keys: ['timeframe', key], results: results.map(([value, people]) => ({ dimension_values: ['LAST_90_DAYS', value], value: people })) }] } }] })
    const { adapter, calls } = fakeGraph([groups('age', [['65+', 4], ['18-24', 30], ['25-34', 90]]), groups('gender', [['M', 40], ['F', 80], ['U', 4]]),
      groups('country', [['CH', 5], ['IT', 119]]), json({ data: [] })])
    expect(await adapter.audience(app, { channel: account, token: 'page-token-abc' })).toEqual({ of: 'followers', days: null,
      ages: { unit: 'people', groups: [{ key: '18-24', value: 30 }, { key: '25-34', value: 90 }, { key: '65+', value: 4 }] },
      genders: { unit: 'people', groups: [{ key: 'female', value: 80 }, { key: 'male', value: 40 }, { key: 'other', value: 4 }] },
      countries: { unit: 'people', groups: [{ key: 'IT', value: 119 }, { key: 'CH', value: 5 }] }, cities: null })
    expect(calls.map(call => call.url.searchParams.get('breakdown'))).toEqual(['age', 'gender', 'country', 'city'])
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value' })
    // One the account does not have hides only itself; a missing permission is all of them.
    const partial = fakeGraph([groups('age', [['18-24', 1]]), graphError(400, 100), graphError(400, 100), graphError(400, 100)])
    expect(await partial.adapter.audience(app, { channel: account, token: 'page-token-abc' })).toMatchObject({ ages: { groups: [{ key: '18-24', value: 1 }] }, genders: null })
    const refused = fakeGraph(Array.from({ length: 4 }, () => graphError(403, 10)))
    expect(await refused.adapter.audience(app, { channel: account, token: 'page-token-abc' })).toEqual({ refused: 'instagram_manage_insights' })
    // Meta retired a Page's.
    expect(await adapter.audience(app, { channel: page, token: 'page-token-abc' })).toEqual({ refused: null })
    expect(adapter.limits('facebook_page')).not.toHaveProperty('showsAudience')
  })

  it('spends one budget call for each request after the first, refused insights included', async () => {
    const refusedInsights = fakeGraph([json({ fan_count: 88 }), graphError(403, 10), graphError(403, 10), graphError(403, 10), graphError(403, 10)])
    let spent = 0
    await refusedInsights.adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now, spendCall: () => { spent++ } })
    expect(refusedInsights.calls).toHaveLength(5)
    expect(spent).toBe(4)

    const instagram = fakeGraph([json({ followers_count: 300 }), json({ data: [] })])
    spent = 0
    await instagram.adapter.accountMetrics(app, { channel: account, token: 'page-token-abc', now, spendCall: () => { spent++ } })
    expect(instagram.calls).toHaveLength(2)
    expect(spent).toBe(1)
  })

  it('turns Meta rate limits into RateLimited', async () => {
    for (const code of [4, 17, 32, 613, 80001]) {
      const { adapter } = fakeGraph([graphError(400, code)])
      await expect(adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now })).rejects.toBeInstanceOf(RateLimited)
    }
    const { adapter } = fakeGraph([graphError(500, 2)])
    await expect(adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now })).rejects.not.toBeInstanceOf(RateLimited)
  })
  const withUsage = (body: unknown, usage: Record<string, unknown>, status = 200) => () => new Response(JSON.stringify(body), { status,
    headers: { 'content-type': 'application/json', ...Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, JSON.stringify(value)])) } })

  it('keeps a read\'s result and asks to slow down when Meta\'s usage reaches 90%', async () => {
    const { adapter } = fakeGraph([
      withUsage({ id: '1000000000000101', followers_count: 1520 }, { 'x-app-usage': { call_count: 92, total_time: 10, total_cputime: 10 } }),
      withUsage({ data: [] }, { 'x-business-use-case-usage': { 1000000000000101: [{ type: 'pages', call_count: 40, total_time: 5, total_cputime: 5,
        estimated_time_to_regain_access: 0 }] } }),
    ])
    const limits: RateLimited[] = []
    const result = await adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now, slowDown: limit => limits.push(limit) })
    expect(result.values.followers).toBe(1520)
    expect(limits).toHaveLength(1)
    expect(limits[0]!.scope).toBe('app')
  })

  it('stays quiet while usage is low', async () => {
    const { adapter } = fakeGraph([withUsage({ followers_count: 3 }, { 'x-app-usage': { call_count: 89, total_time: 89, total_cputime: 89 } }), json({ data: [] })])
    const limits: RateLimited[] = []
    await adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now, slowDown: limit => limits.push(limit) })
    expect(limits).toEqual([])
  })

  it('pauses a refused read until Meta says access returns', async () => {
    const before = Date.now()
    const { adapter } = fakeGraph([withUsage({ error: { message: 'limit', code: 80001 } }, { 'x-business-use-case-usage': { 1000000000000101: [
      { type: 'pages', call_count: 100, total_time: 20, total_cputime: 20, estimated_time_to_regain_access: 25 }] } }, 400)])
    const error = await adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(RateLimited)
    expect((error as RateLimited).scope).toBe('channel')
    expect((error as RateLimited).until!.getTime()).toBeGreaterThanOrEqual(before + 25 * 60_000)
    expect((error as RateLimited).until!.getTime()).toBeLessThan(Date.now() + 26 * 60_000)
  })

  it('a refusal while the app\'s own usage is full pauses the whole app', async () => {
    const { adapter } = fakeGraph([withUsage({ error: { message: 'limit', code: 613 } }, { 'x-app-usage': { call_count: 100, total_time: 40, total_cputime: 40 } }, 400)])
    const error = await adapter.accountMetrics(app, { channel: page, token: 'page-token-abc', now }).catch((value: unknown) => value)
    expect((error as RateLimited).scope).toBe('app')
  })
})

describe('Meta responses', () => {
  const post = { channel: { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }, token: 'page-token-abc', externalId: '1_2' }
  const media = { channel: { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000' }, token: 'page-token-abc', externalId: '1801' }
  const comment = (id: string, extra: Record<string, unknown> = {}) => ({ id, message: `text ${id}`, created_time: '2030-01-01T10:00:00+0000', like_count: 1,
    comment_count: 0, from: { name: 'Mario Rossi', id: '999' }, permalink_url: `https://www.facebook.com/${id}`, ...extra })

  it('reads Page comments and replies newest first, keeping only the commenter\'s name and whether the Page wrote it', async () => {
    const { adapter, calls } = fakeGraph([
      json({ data: [comment('1_2_4', { parent: { id: '1_2_1' }, from: { name: 'Bottega', id: post.channel.externalId } }),
        comment('1_2_3', { parent: { id: '1_2_1' } }), comment('1_2_1', { comment_count: 1 })], paging: { cursors: { after: 'next-1' }, next: 'https://graph.facebook.com/next' } }),
      json({ data: [comment('1_2_0', { from: undefined, message: undefined })], paging: { cursors: { after: 'next-2' } } }),
    ])
    const result = await adapter.responses(app, post)
    expect(result).toEqual({ kind: 'ok', responses: [
      expect.objectContaining({ externalId: '1_2_4', authorName: 'Bottega', fromChannel: true }),
      { externalId: '1_2_3', parentExternalId: '1_2_1', authorName: 'Mario Rossi', authorHandle: null, text: 'text 1_2_3', likeCount: 1, replyCount: 0,
        publishedAt: new Date('2030-01-01T10:00:00Z'), url: 'https://www.facebook.com/1_2_3', fromChannel: false },
      expect.objectContaining({ externalId: '1_2_1', parentExternalId: null, replyCount: 1, fromChannel: false }),
      expect.objectContaining({ externalId: '1_2_0', authorName: null, text: '', fromChannel: false }),
    ] })
    expect(JSON.stringify(result)).not.toContain('999')
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ filter: 'stream', order: 'reverse_chronological',
      fields: 'id,message,created_time,like_count,comment_count,parent{id},from{id,name},permalink_url' })
    expect(calls[1]!.url.searchParams.get('after')).toBe('next-1')
  })

  it('stops paging when the caller\'s budget runs out', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [comment('1_2_1')], paging: { cursors: { after: 'n' }, next: 'https://graph.facebook.com/next' } })])
    expect(await adapter.responses(app, { ...post, morePages: () => false })).toMatchObject({ kind: 'ok', responses: [{ externalId: '1_2_1' }] })
    expect(calls).toHaveLength(1)
  })

  it('names the missing permission when Meta refuses the edge', async () => {
    const { adapter } = fakeGraph([graphError(403, 10)])
    expect(await adapter.responses(app, post)).toEqual({ kind: 'unavailable', reason: expect.stringContaining('pages_read_user_content') })
    const instagramRefused = fakeGraph([graphError(403, 200)])
    expect(await instagramRefused.adapter.responses(app, media)).toEqual({ kind: 'unavailable', reason: expect.stringContaining('instagram_manage_comments') })
  })

  it('reads Instagram comments with their replies, by username only, and tells the account\'s own', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [
      { id: '17900', text: 'Bello!', username: 'mario.rossi', timestamp: '2030-01-01T09:00:00+0000', like_count: 2,
        replies: { data: [{ id: '17901', text: 'Grazie', username: 'bottega', timestamp: '2030-01-01T11:00:00+0000', like_count: 0, user: { id: media.channel.externalId } }] } },
      { id: '17800', text: 'Primo', username: 'anna', timestamp: '2030-01-01T08:00:00+0000' },
    ] })])
    expect(await adapter.responses(app, media)).toEqual({ kind: 'ok', responses: [
      { externalId: '17901', parentExternalId: '17900', authorName: null, authorHandle: 'bottega', text: 'Grazie', likeCount: 0, replyCount: null,
        publishedAt: new Date('2030-01-01T11:00:00Z'), url: null, fromChannel: true },
      expect.objectContaining({ externalId: '17900', parentExternalId: null, authorHandle: 'mario.rossi', replyCount: 1, fromChannel: false }),
      expect.objectContaining({ externalId: '17800', likeCount: null, replyCount: 0, fromChannel: false }),
    ] })
    expect(calls[0]!.url.searchParams.get('fields')).toBe('id,text,username,timestamp,like_count,user,hidden,replies{id,text,username,timestamp,like_count,user,hidden}')
    // Without `user`, the account's own username tells it.
    const named = fakeGraph([json({ data: [{ id: '17902', text: 'Grazie!', username: 'Bottega', timestamp: '2030-01-01T12:00:00+0000' }] })])
    expect(await named.adapter.responses(app, { ...media, channel: { ...media.channel, handle: 'bottega' } }))
      .toMatchObject({ responses: [{ externalId: '17902', fromChannel: true }] })
  })

  it('leaves out hidden Instagram comments and hidden replies, which cannot be replied to', async () => {
    const { adapter } = fakeGraph([json({ data: [
      { id: '17910', text: 'Spam', username: 'spam', timestamp: '2030-01-01T09:00:00+0000', hidden: true,
        replies: { data: [{ id: '17911', text: 'Anche qui', username: 'bottega', timestamp: '2030-01-01T10:00:00+0000', user: { id: media.channel.externalId } }] } },
      { id: '17920', text: 'Bello!', username: 'mario.rossi', timestamp: '2030-01-01T09:00:00+0000', hidden: false,
        replies: { data: [{ id: '17921', text: 'Nascosta', username: 'anna', timestamp: '2030-01-01T10:00:00+0000', hidden: true },
          { id: '17922', text: 'Grazie', username: 'bottega', timestamp: '2030-01-01T11:00:00+0000', user: { id: media.channel.externalId } }] } },
    ] })])
    const result = await adapter.responses(app, media)
    if (result.kind !== 'ok') throw new Error('expected responses')
    expect(result.responses.map(response => response.externalId)).toEqual(['17922', '17920'])
    expect(result.responses.find(response => response.externalId === '17920')).toMatchObject({ replyCount: 1 })
  })

  it('cuts a long Instagram read to 300 by whole threads, keeping the parent of every reply', async () => {
    const time = (minutes: number) => new Date(Date.parse('2030-01-01T00:00:00Z') + minutes * 60_000).toISOString().replace('.000Z', '+0000')
    const igComment = (id: string, minutes: number) => ({ id, text: id, username: 'anna', timestamp: time(minutes) })
    // The oldest comment has the newest reply; 49 newer comments have six replies each: 345 in all.
    const data = [{ ...igComment('c0', 0), replies: { data: [igComment('c0-r', 10_000)] } },
      ...Array.from({ length: 49 }, (_, index) => ({ ...igComment(`c${index + 1}`, index + 1),
        replies: { data: Array.from({ length: 6 }, (_, reply) => igComment(`c${index + 1}-r${reply}`, 100 + index * 10 + reply)) } }))]
    const { adapter } = fakeGraph([json({ data })])
    const result = await adapter.responses(app, media)
    if (result.kind !== 'ok') throw new Error('expected responses')
    const kept = new Set(result.responses.map(response => response.externalId))
    expect(result.responses).toHaveLength(300)
    expect(kept.has('c0') && kept.has('c0-r')).toBe(true)
    expect(result.responses.filter(response => response.parentExternalId && !kept.has(response.parentExternalId))).toEqual([])
    const times = result.responses.map(response => response.publishedAt.getTime())
    expect(times).toEqual([...times].sort((a, b) => b - a))
  })
})

describe('Meta account activity', () => {
  const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
  const account = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000' }

  it('reads a Page profile and its newest published posts, in two requests the budget pays for', async () => {
    const { adapter, calls } = fakeGraph([
      json({ name: 'Studio Esempio', username: 'studioesempio', about: 'Agenzia web', website: 'https://bottega.example', category: 'Web designer',
        picture: { data: { url: 'https://scontent.xx.fbcdn.net/v/t39/pic.jpg?oh=1&oe=2' } } }),
      json({ data: [{ id: '1000000000000101_2', message: 'Nuovo video', created_time: '2030-01-02T09:00:00+0000', permalink_url: 'https://facebook.com/p/2',
        status_type: 'added_video' }, { id: '1000000000000101_1', created_time: '2030-01-01T09:00:00+0000', status_type: 'published_story' }] }),
    ])
    let spent = 0
    expect(await adapter.accountActivity(app, { channel: page, token: 'page-token-abc', spendCall: () => { spent++ } })).toEqual({
      profile: { name: 'Studio Esempio', username: 'studioesempio', description: 'Agenzia web', website: 'https://bottega.example',
        category: 'Web designer', pictureUrl: 'https://scontent.xx.fbcdn.net/v/t39/pic.jpg?oh=1&oe=2' },
      posts: [
        { externalId: '1000000000000101_2', type: 'video', text: 'Nuovo video', url: 'https://facebook.com/p/2', publishedAt: new Date('2030-01-02T09:00:00Z') },
        { externalId: '1000000000000101_1', type: 'other', text: null, url: null, publishedAt: new Date('2030-01-01T09:00:00Z') },
      ],
    })
    expect(calls.map(call => call.url.pathname)).toEqual(['/v26.0/1000000000000101', '/v26.0/1000000000000101/published_posts'])
    expect(calls[0]!.url.searchParams.get('fields')).toBe('name,username,about,website,category,picture{url}')
    expect(calls[1]!.url.searchParams.get('limit')).toBe('25')
    expect(spent).toBe(1)
  })

  it('names the video a Page post\'s link names, and nothing for any other link', async () => {
    const { adapter } = fakeGraph([json({}), json({ data: [{ id: '1000000000000101_9', created_time: '2030-01-02T09:00:00+0000', status_type: 'added_video',
      permalink_url: 'https://www.facebook.com/1000000000000101/videos/777/' }] })])
    expect((await adapter.accountActivity(app, { channel: page, token: 'page-token-abc' })).posts).toMatchObject([{ externalId: '1000000000000101_9', type: 'video', videoId: '777' }])
    for (const [link, id] of [['https://www.facebook.com/bottega/videos/la-ricetta/777/', '777'], ['https://www.facebook.com/reel/777/', '777'], ['/reel/777/', '777'],
      ['https://www.facebook.com/watch/?v=777', '777'], ['https://www.facebook.com/bottega/posts/777', undefined], ['https://www.facebook.com/permalink.php?story_fbid=777&id=1', undefined],
      ['https://www.facebook.com/bottega/videos/', undefined], ['https://notfacebook.com/reel/777/', undefined], ['https://www.facebook.com/watch/?v=x', undefined], [null, undefined]] as const) {
      expect(facebookVideoId(link), String(link)).toBe(id)
    }
  })

  it('reads a Page-linked Instagram profile and media, telling reels and carousels apart', async () => {
    const { adapter, calls } = fakeGraph([
      json({ username: 'studio.esempio', name: 'Bottega', biography: 'Siti e app', website: 'https://bottega.example', profile_picture_url: 'https://cdn/x.jpg?a=1' }),
      json({ data: [{ id: 'm3', media_type: 'VIDEO', media_product_type: 'REELS', caption: 'x'.repeat(900), permalink: 'https://instagram.com/reel/m3', timestamp: '2030-01-02T09:00:00+0000' },
        { id: 'm2', media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED' }, { id: 'm1', media_type: 'IMAGE' }] }),
    ])
    const result = await adapter.accountActivity(app, { channel: account, token: 'page-token-abc' })
    expect(result.profile).toEqual({ name: 'Bottega', username: 'studio.esempio', description: 'Siti e app', website: 'https://bottega.example',
      category: null, pictureUrl: 'https://cdn/x.jpg?a=1' })
    expect(result.posts.map(post => [post.externalId, post.type])).toEqual([['m3', 'reel'], ['m2', 'carousel'], ['m1', 'image']])
    expect(result.posts[0]!.text).toHaveLength(500)
    expect(calls[0]!.url.searchParams.get('fields')).toBe('username,name,biography,website,profile_picture_url')
    expect(calls[1]!.url.pathname).toBe('/v26.0/17841400000000000/media')
  })

  it('reports rate limits as RateLimited', async () => {
    const { adapter } = fakeGraph([graphError(400, 32)])
    await expect(adapter.accountActivity(app, { channel: page, token: 'page-token-abc' })).rejects.toBeInstanceOf(RateLimited)
  })
})

describe('Meta access expiry and publishing quota', () => {
  const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
  const account = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000002' }

  it('proves the token, then reads when it and its data access end, spending one budget call for the second request', async () => {
    const { adapter, calls } = fakeGraph([json({ id: account.externalId }), json({ data: { is_valid: true, expires_at: 0, data_access_expires_at: 1_810_000_000 } })])
    let spent = 0
    expect(await adapter.checkCredential(app, { channel: account, token: 'page-token-abc', spendCall: () => { spent++ } }))
      .toEqual({ expiresAt: null, dataAccessExpiresAt: new Date(1_810_000_000_000) })
    expect(spent).toBe(1)
    expect(calls[1]!.url.pathname).toBe('/v26.0/debug_token')
    expect(calls[1]!.url.searchParams.get('input_token')).toBe('page-token-abc')
    expect(calls[1]!.headers.Authorization).toBe(`Bearer 111|${app.secret}`)
  })

  it('adds comments and reactions to what a Page connected earlier is subscribed to, once', async () => {
    const grant = json({ data: { is_valid: true, expires_at: 0 } })
    const subscriptions = async (fields: string[] | null, answers = [json({ success: true })]) => {
      const { adapter, calls } = fakeGraph([json({ id: page.externalId }), json({ data: [{ id: '999', subscribed_fields: ['feed'] }, ...(fields ? [{ id: app.externalAppId, subscribed_fields: fields }] : [])] }),
        ...answers, grant])
      let spent = 0
      expect(await adapter.checkCredential(app, { channel: page, token: 'page-token-abc', spendCall: () => { spent++ } })).toMatchObject({ expiresAt: null })
      expect(spent).toBe(calls.length - 1)
      return calls.filter(call => call.method === 'POST').map(call => (call.body as URLSearchParams).get('subscribed_fields'))
    }
    expect(await subscriptions(['messages', 'message_echoes'])).toEqual(['messages,message_echoes,feed,message_reactions'])
    expect(await subscriptions(['messages', 'feed'])).toEqual(['messages,feed,message_reactions'])
    expect(await subscriptions(['feed'], [])).toEqual([])
    expect(await subscriptions(['messages', 'feed', 'message_reactions'], [])).toEqual([])
    expect(await subscriptions(null, [])).toEqual([])
    // Refused together, each is asked for alone.
    expect(await subscriptions(['messages'], [graphError(403, 200), graphError(403, 200), json({ success: true })])).toEqual(['messages,feed,message_reactions', 'messages,feed', 'messages,message_reactions'])
  })

  it('still passes the check when debug_token does not answer', async () => {
    const { adapter } = fakeGraph([json({ id: '1000000000000101' }), json({ data: [] }), graphError(500, 1)])
    expect(await adapter.checkCredential(app, { channel: page, token: 'page-token-abc' })).toBeUndefined()
  })

  it('reads an Instagram account\'s publishing quota, and none for a Page', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [{ quota_usage: 37, config: { quota_total: 100, quota_duration: 86_400 } }] })])
    expect(await adapter.publishingQuota(app, { channel: account, token: 'page-token-abc' }))
      .toEqual({ used: 37, total: 100, windowSeconds: 86_400, code: 'instagram_publishing_limit' })
    expect(calls[0]!.url.pathname).toBe('/v26.0/17841400000000002/content_publishing_limit')
    expect(calls[0]!.url.searchParams.get('fields')).toBe('quota_usage,config')
    expect(await adapter.publishingQuota(app, { channel: page, token: 'page-token-abc' })).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('gives no quota when the read fails, so the publish goes ahead', async () => {
    expect(await fakeGraph([graphError(400, 10)]).adapter.publishingQuota(app, { channel: account, token: 't' })).toBeNull()
    expect(await fakeGraph([json({ data: [] })]).adapter.publishingQuota(app, { channel: account, token: 't' })).toBeNull()
  })
})

describe('Meta posts that tag the account', () => {
  const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
  const account = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000' }

  it('reads who tagged an Instagram account, in one request', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [
      { id: 'm1', username: 'anna', caption: 'Che pranzo!', permalink: 'https://www.instagram.com/p/m1/', timestamp: '2030-01-02T09:00:00+0000' },
      { id: 'm2', username: 'luca', permalink: 'javascript:alert(1)', timestamp: '2030-01-01T09:00:00+0000' },
      { id: 'm3', username: 'gone' }] })])
    expect(await adapter.mentions(app, { channel: account, token: 'page-token-abc' })).toEqual({ kind: 'ok', mentions: [
      { externalId: 'm1', kind: 'tag', authorName: null, authorHandle: 'anna', text: 'Che pranzo!', url: 'https://www.instagram.com/p/m1/', publishedAt: new Date('2030-01-02T09:00:00Z') },
      { externalId: 'm2', kind: 'tag', authorName: null, authorHandle: 'luca', text: '', url: null, publishedAt: new Date('2030-01-01T09:00:00Z') }] })
    expect(calls.map(call => call.url.pathname)).toEqual(['/v26.0/17841400000000000/tags'])
  })

  it('reads a caption or a comment that names an Instagram account, with a link when Meta gives one', async () => {
    const read = (answers: Parameters<typeof fakeGraph>[0], place: MentionPlace, handle?: string) => {
      const { adapter, calls } = fakeGraph(answers)
      return { result: adapter.mention(app, { channel: { ...account, ...(handle ? { handle } : {}) }, token: 'page-token-abc', place }), fields: () => calls.map(call => call.url.searchParams.get('fields')), calls }
    }
    const caption = { id: '17900', caption: 'Pranzo da studio', username: 'anna', timestamp: '2030-01-02T09:00:00+0000' }
    const linked = read([json({ mentioned_media: { ...caption, permalink: 'https://www.instagram.com/p/x/' }, id: account.externalId })], { mediaId: '17900' })
    expect(await linked.result).toEqual({ externalId: '17900', kind: 'mention', authorName: null, authorHandle: 'anna', text: 'Pranzo da studio', url: 'https://www.instagram.com/p/x/', publishedAt: new Date('2030-01-02T09:00:00Z') })
    expect([linked.calls[0]!.url.pathname, linked.fields()]).toEqual(['/v26.0/17841400000000000', ['mentioned_media.media_id(17900){id,caption,username,timestamp,permalink}']])

    // Without the fields its reference leaves out, when Meta refuses them.
    const comment = read([graphError(400, 100), json({ mentioned_comment: { id: '18000', text: '@studio guarda', timestamp: '2030-01-02T09:00:00+0000' }, id: account.externalId })], { mediaId: '17900', commentId: '18000' })
    expect(await comment.result).toMatchObject({ externalId: '17900_18000', kind: 'mention', authorHandle: null, text: '@studio guarda', url: null })
    expect(comment.fields()).toEqual(['mentioned_comment.comment_id(18000){id,text,timestamp,username,media{permalink}}', 'mentioned_comment.comment_id(18000){id,text,timestamp}'])

    expect(await read([json({ mentioned_media: caption })], { mediaId: '17900' }, 'Anna').result).toBeNull()
    const gone = read([graphError(400, 100, { error_subcode: 33 })], { mediaId: '17900' })
    await expect(gone.result).rejects.toBeInstanceOf(GraphError)
    expect(gone.calls).toHaveLength(1)
    await expect(read([graphError(400, 32)], { mediaId: '17900' }).result).rejects.toBeInstanceOf(RateLimited)
  })

  it('answers under the caption or the comment, and not under a photo tag', async () => {
    const { adapter, calls } = fakeGraph([json({ id: '1' }), json({ id: '2' }), graphError(400, 100, { error_subcode: 33 }), () => { throw new Error('reset') }])
    expect([adapter.mentionAnswerRules('instagram_account', 'mention'), adapter.mentionAnswerRules('instagram_account', 'tag'), adapter.mentionAnswerRules('facebook_page', 'tag')])
      .toEqual([{ permission: 'instagram_manage_comments', maxLength: 2_200 }, null, null])
    const answer = (mentionExternalId: string) => adapter.answerMention(app, { channel: account, token: 'page-token-abc', mentionExternalId, text: 'Grazie!' })
    expect(await answer('17900')).toEqual({ kind: 'sent', externalId: '1' })
    expect(await answer('17900_18000')).toEqual({ kind: 'sent', externalId: '2' })
    expect(calls.map(({ method, url, body }) => [method, url.pathname, ...['media_id', 'comment_id', 'message'].map(key => (body as URLSearchParams).get(key))])).toEqual([
      ['POST', '/v26.0/17841400000000000/mentions', '17900', null, 'Grazie!'], ['POST', '/v26.0/17841400000000000/mentions', '17900', '18000', 'Grazie!']])
    expect(await answer('17900')).toMatchObject({ kind: 'failed', code: 'comment_gone' })
    expect(await answer('17900')).toMatchObject({ kind: 'uncertain' })
  })

  it('reads who tagged a Page, without the Page\'s own posts', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [
      { id: '55_1', message: 'Grazie a @Studio', created_time: '2030-01-02T09:00:00+0000', permalink_url: 'https://www.facebook.com/55/posts/1' },
      { id: '1000000000000101_7', message: 'Nostro', created_time: '2030-01-02T10:00:00+0000' }] })])
    expect(await adapter.mentions(app, { channel: page, token: 'page-token-abc' })).toEqual({ kind: 'ok', mentions: [
      { externalId: '55_1', kind: 'tag', authorName: null, authorHandle: null, text: 'Grazie a @Studio', url: 'https://www.facebook.com/55/posts/1', publishedAt: new Date('2030-01-02T09:00:00Z') }] })
    expect(calls[0]!.url.pathname).toBe('/v26.0/1000000000000101/tagged')
  })

  it('says which permission is missing, and leaves any other failure to the retry', async () => {
    const { adapter } = fakeGraph([graphError(403, 10), graphError(403, 200), graphError(400, 100, { error_subcode: 33 }), graphError(400, 32), graphError(400, 100)])
    expect(await adapter.mentions(app, { channel: page, token: 't' })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('pages_read_user_content') })
    expect(await adapter.mentions(app, { channel: account, token: 't' })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('instagram_manage_comments') })
    // Meta does not say which of the two it is: neither does the reason.
    expect(await adapter.mentions(app, { channel: account, token: 't' })).toMatchObject({ kind: 'unavailable', reason: expect.stringMatching(/permission is missing, or/) })
    await expect(adapter.mentions(app, { channel: page, token: 't' })).rejects.toBeInstanceOf(RateLimited)
    await expect(adapter.mentions(app, { channel: page, token: 't' })).rejects.toBeInstanceOf(GraphError)
  })
})

describe('Instagram invitations to be co-author', () => {
  const account = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000' }
  const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
  const token = 'page-token-abc'

  it('lists them with the post as it can be shown', async () => {
    const { adapter, calls } = fakeGraph([json({ data: [
      { media_id: '900', media_owner_username: 'anna', caption: 'Insieme', media_url: 'https://scontent.cdninstagram.com/v/a.mp4?x=1' },
      { media_id: '901', media_url: 'http://scontent.cdninstagram.com/b.jpg' }, { media_id: '902', media_url: 'https://scontent.cdninstagram.com/c.jpg?x=1' }, { media_id: '903', media_url: 'https://elsewhere.example/d.jpg' }],
    paging: { cursors: { after: 'c' }, next: 'https://graph.facebook.com/next' } })])
    expect(await adapter.collaborationInvites(app, { channel: account, token })).toEqual({ more: true, invites: [
      { mediaExternalId: '900', authorHandle: 'anna', text: 'Insieme', media: { url: 'https://scontent.cdninstagram.com/v/a.mp4?x=1', kind: 'video' } },
      { mediaExternalId: '901', authorHandle: null, text: '', media: null },
      { mediaExternalId: '902', authorHandle: null, text: '', media: { url: 'https://scontent.cdninstagram.com/c.jpg?x=1', kind: 'photo' } },
      { mediaExternalId: '903', authorHandle: null, text: '', media: null }] })
    expect(calls[0]!.url.pathname).toMatch(new RegExp(`/${account.externalId}/collaboration_invites$`))
    expect(await fakeGraph([json({ data: [] })]).adapter.collaborationInvites(app, { channel: account, token })).toEqual({ invites: [], more: false })
    // A refusal is not an empty list; a Page is never asked.
    expect(await fakeGraph([graphError(400, 100, { error_subcode: 33 })]).adapter.collaborationInvites(app, { channel: account, token })).toEqual({ refused: null })
    await expect(fakeGraph([graphError(500, 2)]).adapter.collaborationInvites(app, { channel: account, token })).rejects.toThrow()
    expect(await adapter.collaborationInvites(app, { channel: page, token })).toEqual({ refused: null })
    expect([adapter.limits('instagram_account').takesInvites, adapter.limits('facebook_page').takesInvites]).toEqual([true, undefined])
  })

  it('accepts or declines one, and leaves a lost answer to be asked again', async () => {
    const { adapter, calls } = fakeGraph([json({ success: true }), json({ success: true })])
    const answer = (accept: boolean) => ({ channel: account, token, mediaExternalId: '900', accept })
    expect(await adapter.answerCollaborationInvite(app, answer(true))).toEqual({ kind: 'done' })
    expect(await adapter.answerCollaborationInvite(app, answer(false))).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, (call.body as URLSearchParams).get('media_id'), (call.body as URLSearchParams).get('accept')])).toEqual([['POST', '900', 'true'], ['POST', '900', 'false']])
    expect(await fakeGraph([() => { throw new Error('socket hang up') }]).adapter.answerCollaborationInvite(app, answer(true))).toMatchObject({ kind: 'failed', retryable: true })
    expect(await fakeGraph([json({ success: false })]).adapter.answerCollaborationInvite(app, answer(true))).toMatchObject({ kind: 'failed' })
    expect(await fakeGraph([graphError(400, 100, { error_subcode: 33 })]).adapter.answerCollaborationInvite(app, answer(true))).toMatchObject({ kind: 'failed', code: 'comment_gone' })
  })
  it('says which of the co-authors a post invited accepted', async () => {
    const input = { channel: account, token, postExternalId: '900' }
    // The second is written as in the example of Meta's own page.
    const { adapter, calls } = fakeGraph([json({ data: [{ id: '1', username: 'anna', invite_status: 'Accepted' }, { id: '2', username: 'bruno', invite_status: 'Accpeted' }, { id: '3', username: 'carla', invite_status: 'Pending' },
      { id: '4', username: 'dario', invite_status: 'Declined' }] })])
    expect(await adapter.collaborators(app, input)).toEqual({ kind: 'ok', collaborators: [{ username: 'anna', status: 'accepted' }, { username: 'bruno', status: 'accepted' }, { username: 'carla', status: 'pending' }] })
    expect([calls[0]!.method, calls[0]!.url.pathname.endsWith('/900/collaborators')]).toEqual(['GET', true])
    expect(await fakeGraph([graphError(400, 100, { error_subcode: 33 })]).adapter.collaborators(app, input)).toMatchObject({ kind: 'failed', code: 'post_gone' })
    expect(await fakeGraph([graphError(500, 2)]).adapter.collaborators(app, input)).toMatchObject({ kind: 'failed', retryable: true })
    expect(await adapter.collaborators(app, { ...input, channel: page })).toMatchObject({ kind: 'failed', code: 'not_supported' })
    expect([adapter.limits('instagram_account').tellsCollaborators, adapter.limits('facebook_page').tellsCollaborators]).toEqual([true, undefined])
  })
})
