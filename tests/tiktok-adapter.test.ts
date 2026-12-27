import { describe, expect, it } from 'vitest'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { TikTokAdapter, defaultTikTokScopes, withBrowser } from '../src/platforms/tiktok/adapter.js'
import { PostGone, RateLimited, ReauthRequired, type ResolvedProviderApp } from '../src/platforms/types.js'

const app: ResolvedProviderApp = { id: 'tiktok-test', platform: 'tiktok', externalAppId: 'client-key-1', secret: 'tt-secret', settings: {} }
const redirectUri = 'https://dash-api.example.com/api/social/connect/tiktok/callback'
const channel = { id: 'c1', kind: 'tiktok_display' as const, externalId: 'open-1' }
const token = 'tt-token'
const openId = 'open-1'

type Answer = (() => Response) | Error
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const ok = { error: { code: 'ok', message: '' } }

interface Call { request: string, url: URL, headers: Record<string, string>, body: unknown }
function tiktok(answers: Answer[], options: { redirectUri?: string } = { redirectUri }) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : typeof init?.body === 'string' ? JSON.parse(init.body) as unknown
      : undefined
    calls.push({ request: `${init?.method ?? 'GET'} ${url.host}${url.pathname}${url.search}`, url, headers: init?.headers as Record<string, string>, body })
    const answer = answers.shift()
    if (!answer) throw new Error(`Unexpected request ${init?.method} ${url}`)
    if (answer instanceof Error) throw answer
    const response = answer()
    // TikTok's user/info answers carry only the fields the request asked for.
    if (url.pathname === '/v2/user/info/' && response.ok) {
      const body = await response.clone().json() as { data?: { user?: Record<string, unknown> } }
      const asked = new Set((url.searchParams.get('fields') ?? '').split(',').filter(Boolean))
      if (body.data?.user) {
        body.data.user = Object.fromEntries(Object.entries(body.data.user).filter(([key]) => asked.has(key)))
        return new Response(JSON.stringify(body), { status: response.status, headers: response.headers })
      }
    }
    return response
  }) as typeof fetch
  return { calls, adapter: new TikTokAdapter({ fetch: fetcher, ...options }) }
}

const tokenAnswer = { access_token: token, expires_in: 7_200, open_id: openId, refresh_token: 'refresh-1', refresh_expires_in: 15_552_000,
  scope: 'user.info.basic,user.info.stats,video.list', token_type: 'Bearer' }

describe('TikTok login', () => {
  it('asks for statistics and videos, and connects the account the Display API names', async () => {
    const url = new URL(tiktok([]).adapter.authorizeUrl(app, 'state-value'))
    expect(url.origin + url.pathname).toBe('https://www.tiktok.com/v2/auth/authorize/')
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_key: 'client-key-1', response_type: 'code', redirect_uri: redirectUri,
      state: 'state-value', scope: defaultTikTokScopes.join(',') })
    expect(() => tiktok([], {}).adapter.authorizeUrl(app, 's')).toThrow('not configured')

    const { adapter, calls } = tiktok([json(tokenAnswer),
      json({ data: { user: { open_id: openId, display_name: 'OrbVora', username: 'orbvora', avatar_url: 'https://p16.tiktokcdn.com/avatar.jpg' } }, ...ok })])
    const [account] = await adapter.finishConnect(app, 'code-1')
    // `username` needs user.info.profile, which is not requested: the display name is used and username is never asked for.
    expect(account).toMatchObject({ kind: 'tiktok_display', externalId: openId, name: 'OrbVora', token, refreshToken: 'refresh-1',
      grantedScopes: ['user.info.basic', 'user.info.stats', 'video.list'] })
    expect(account!.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 1.9 * 3_600_000)
    expect(account!.access).toEqual({ expiresAt: account!.tokenExpiresAt, dataAccessExpiresAt: null })
    expect(calls.map(call => `${call.request.split('?')[0]}`)).toEqual(['POST open.tiktokapis.com/v2/oauth/token/',
      'GET open.tiktokapis.com/v2/user/info/'])
    expect(calls[1]!.url.searchParams.get('fields')).toBe('open_id,display_name,avatar_url')
    expect(calls[0]!.body).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', client_key: 'client-key-1',
      client_secret: 'tt-secret', redirect_uri: redirectUri })
    expect(calls[1]!.headers.Authorization).toBe(`Bearer ${token}`)
  })

  it('refuses a spent code as an invalid state, in an error status or in a 200 answer', async () => {
    await expect(tiktok([json({ error: 'invalid_grant', error_description: 'Code expired' }, 400)]).adapter.finishConnect(app, 'old'))
      .rejects.toMatchObject({ code: 'invalid_state' })
    await expect(tiktok([json({ error: 'invalid_grant', error_description: 'Code expired' })]).adapter.finishConnect(app, 'old'))
      .rejects.toMatchObject({ code: 'invalid_state' })
  })
})

describe('TikTok tokens', () => {
  const credential = { accessToken: token, refreshToken: 'refresh-1', expiresAt: new Date(Date.now() + 1000) }

  it('renews the 2-hour access token with the refresh token', async () => {
    const { adapter, calls } = tiktok([json({ ...tokenAnswer, access_token: 'tt-token-2', refresh_token: 'refresh-2' })])
    const renewed = await adapter.refreshCredential(app, credential)
    expect(renewed).toMatchObject({ accessToken: 'tt-token-2', refreshToken: 'refresh-2' })
    expect(renewed.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 1.9 * 3_600_000)
    expect(calls[0]!.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-1', client_key: 'client-key-1', client_secret: 'tt-secret' })
  })

  it('wants a new login only when TikTok says invalid_grant, and keeps it on a wrong secret or a busy answer', async () => {
    await expect(tiktok([json({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400)]).adapter.refreshCredential(app, credential))
      .rejects.toBeInstanceOf(ReauthRequired)
    await expect(tiktok([json({ error: 'server_error', error_description: 'busy' }, 500)]).adapter.refreshCredential(app, credential))
      .rejects.not.toBeInstanceOf(ReauthRequired)
    // A wrong app secret (400 or 401) must not sign the account out.
    await expect(tiktok([json({ error: 'invalid_client', error_description: 'bad secret' }, 401)]).adapter.refreshCredential(app, credential))
      .rejects.not.toBeInstanceOf(ReauthRequired)
    await expect(tiktok([json({ error: 'access_denied', error_description: 'denied' }, 400)]).adapter.refreshCredential(app, credential))
      .rejects.not.toBeInstanceOf(ReauthRequired)
  })

  it('checks the token: gone is reauth, too fast is a rate limit', async () => {
    await expect(tiktok([json({ data: { user: { open_id: openId } }, ...ok })]).adapter.checkCredential(app, { token, channel })).resolves.toBeUndefined()
    await expect(tiktok([json({ error: { code: 'access_token_invalid', message: 'invalid' } })])
      .adapter.checkCredential(app, { token, channel })).rejects.toBeInstanceOf(ReauthRequired)
    await expect(tiktok([json({ error: { code: 'token_expired', message: 'expired' } })])
      .adapter.checkCredential(app, { token, channel })).rejects.toBeInstanceOf(ReauthRequired)
    await expect(tiktok([json({ error: { code: 'rate_limit_exceeded', message: 'slow down' } })])
      .adapter.checkCredential(app, { token, channel })).rejects.toBeInstanceOf(RateLimited)
    await expect(tiktok([json({}, 401)]).adapter.checkCredential(app, { token, channel })).rejects.toBeInstanceOf(ReauthRequired)
  })
})

describe('TikTok numbers', () => {
  it('reads the account numbers TikTok keeps, and says which it never gives', async () => {
    const { adapter, calls } = tiktok([json({ data: { user: { open_id: openId, follower_count: 1200, following_count: 15, video_count: 42 } }, ...ok })])
    const result = await adapter.accountMetrics(app, { channel, token })
    expect(result.values).toEqual({ followers: 1200, following: 15, posts: 42 })
    expect(result.unavailable).toEqual(expect.arrayContaining(['views', 'reach', 'profileViews', 'totalViews']))
    expect(calls[0]!.url.searchParams.get('fields')).toBe('open_id,follower_count,following_count,video_count')
  })

  it('reads one video\'s views, likes, comments and shares', async () => {
    const { adapter, calls } = tiktok([json({ data: { videos: [{ id: '7300000000000000001', view_count: 5000, like_count: 300, comment_count: 12, share_count: 4 }] }, ...ok })])
    const result = await adapter.metrics(app, { channel, token, externalId: '7300000000000000001' })
    expect(result).toEqual({ values: { views: 5000, likes: 300, comments: 12, shares: 4 }, unavailable: [] })
    expect(calls[0]!.body).toEqual({ filters: { video_ids: ['7300000000000000001'] } })
  })

  it('a video TikTok no longer has is gone; a busy answer is a rate limit', async () => {
    await expect(tiktok([json({ data: { videos: [] }, ...ok })]).adapter.metrics(app, { channel, token, externalId: 'gone' })).rejects.toBeInstanceOf(PostGone)
    await expect(tiktok([json({ error: { code: 'rate_limit_exceeded', message: 'slow down' } })])
      .adapter.metrics(app, { channel, token, externalId: '1' })).rejects.toBeInstanceOf(RateLimited)
  })

  it('lists every page of videos (20 a page) and spends a call on each page after the first', async () => {
    const page = (ids: string[], cursor: number | null, hasMore: boolean) => json({ data: { videos: ids.map((id, i) => ({
      id, title: `video ${id}`, video_description: 'description', share_url: `https://www.tiktok.com/@orbvora/video/${id}`,
      create_time: 1_766_000_000 + i })), cursor, has_more: hasMore }, ...ok })
    const { adapter, calls } = tiktok([json({ data: { user: { open_id: openId, display_name: 'OrbVora' } }, ...ok }),
      page(['1', '2'], 12345, true), page(['3'], null, false)])
    let spent = 0
    const result = await adapter.accountActivity(app, { channel, token, spendCall: () => { spent++ } })
    expect(result.posts.map(post => post.externalId)).toEqual(['1', '2', '3'])
    expect(result.posts[0]).toMatchObject({ type: 'video', text: 'video 1', url: 'https://www.tiktok.com/@orbvora/video/1' })
    expect(result.posts[0]!.publishedAt!.getTime()).toBe(1_766_000_000_000)
    expect(result.profile).toMatchObject({ name: 'OrbVora', username: null })
    expect(calls[0]!.url.searchParams.get('fields')).toBe('open_id,display_name,avatar_url')
    expect(calls.filter(call => call.url.pathname === '/v2/video/list/')).toHaveLength(2)
    expect(calls[1]!.body).toEqual({ max_count: 20 })
    expect(calls[2]!.body).toEqual({ max_count: 20, cursor: 12345 })
    expect(spent).toBe(2)
  })
})

describe('TikTok with the browser channel', () => {
  const rules = browserRules.tiktok
  const runner = {} as RunnerClient
  const hybrid = withBrowser(new TikTokAdapter({ redirectUri }), new BrowserAdapter(runner, rules))

  it('keeps the browser channel for publishing and the Display API for numbers', async () => {
    expect(hybrid.limits('tiktok_account').maxLength).toBe(2200)
    expect(hybrid.limits('tiktok_display').maxLength).toBe(2200)
    expect(hybrid.limits('tiktok_display').maxMedia).toBe(0)
    const published = await hybrid.publish(null, { attemptId: 'a1', channel: { id: 'c2', kind: 'tiktok_display', externalId: openId }, token: '',
      content: 'ciao', media: [], settings: {} })
    expect(published).toMatchObject({ kind: 'failed', retryable: false, code: 'unsupported_channel' })
    expect(await hybrid.responses!(null, { channel: { id: 'c1', kind: 'tiktok_display', externalId: openId }, token, externalId: '1' }))
      .toMatchObject({ kind: 'unavailable' })
  })

  it('refuses a post queued to the read-only Display channel up front, as WhatsApp does, not when it is due', () => {
    let error: unknown
    try { hybrid.validateSettings('tiktok_display', {}, []) } catch (e) { error = e }
    expect(error).toMatchObject({ code: 'unsupported_channel' })
    expect(() => hybrid.validateSettings('tiktok_display', { format: 'photo' }, [])).toThrow('does not publish')
  })
})
