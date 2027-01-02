import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { youtubeCutoffSeconds, type ReserveUnits } from '../src/budget.js'
import { YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { GoogleClient, GoogleError, type Stopwatch } from '../src/platforms/youtube/google.js'
import { HistoryCursorExpired, PostGone, RateLimited, ReauthRequired, type MediaInfo, type PublishInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'
import { granted } from './fixtures/reservation.js'

const app: ResolvedProviderApp = { id: 'google-test', platform: 'youtube', externalAppId: '123-abc.apps.googleusercontent.com', secret: 'google-secret-123', settings: {} }
const redirectUri = 'https://dash-api.example.com/api/social/connect/youtube/callback'
const session = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc'

interface Call { method: string, url: URL, headers: Record<string, string>, body: unknown, signal?: AbortSignal }
type Reply = (call: Call) => Response | Promise<Response>

function fakeGoogle(replies: Reply[], options: { redirectUri?: string, reserve?: ReserveUnits, stopwatch?: Stopwatch } = { redirectUri }) {
  const calls: Call[] = []
  // Units reserved before each request, units only checked, and units given back, in order; every reservation commits unless the test says otherwise.
  const reserved: number[] = []
  const checked: number[] = []
  const refunded: number[] = []
  const reserve: ReserveUnits = options.reserve ?? (async (units, check) => {
    (check?.check ? checked : reserved).push(units)
    return granted({ onRefund: () => refunded.push(units) })
  })
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), headers: init?.headers as Record<string, string>, body: init?.body,
      signal: init?.signal ?? undefined }
    calls.push(call)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected call ${call.method} ${call.url}`)
    return reply(call)
  }) as typeof fetch
  return { calls, reserved, checked, refunded, adapter: new YoutubeAdapter({ ...options, fetch: fetcher, reserve }) }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const empty = (status: number, headers: Record<string, string> = {}) => () => new Response(null, { status, headers })
const apiError = (status: number, reason: string) => json({ error: { code: status, message: `boom ${reason}`, errors: [{ reason }] } }, status)
const timeout = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
const opened = empty(200, { location: session })

const video = mediaFile('m1', 'ep19.mp4', 'video/mp4', Buffer.from('ftypisom-video-bytes'))
const thumbnail = mediaFile('m2', 'thumb.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x00]))
const settings = { title: 'Weekly Duel | Arcade Duels Ep. 19 #Shorts', tags: ['arcadegames'], categoryId: '20' }
const input = (overrides: Partial<PublishInput> = {}): PublishInput => ({
  attemptId: 'attempt-1', channel: { id: 'c1', kind: 'youtube_channel', externalId: 'UCexampleChannel0000001a' }, token: 'ya29.access',
  content: 'Play free in your browser: https://arcade.example', media: [video], settings, ...overrides,
})
const info = (mimeType: string, sizeBytes = 1_000): MediaInfo => ({ id: mimeType, mimeType, sizeBytes, width: null, height: null })

describe('YouTube connect', () => {
  it('asks for offline access with fresh consent', () => {
    const url = new URL(fakeGoogle([]).adapter.authorizeUrl(app, 'state-value'))
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('scope')).toContain('youtube.upload')
    expect(url.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/yt-analytics.readonly')
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUri)
  })

  it('refuses to connect without a redirect URI', () => {
    expect(() => fakeGoogle([], {}).adapter.authorizeUrl(app, 'state-value')).toThrow('not configured')
  })

  it('exchanges the code and lists the channels with the refresh token', async () => {
    const { adapter, calls } = fakeGoogle([
      json({ access_token: 'ya29.new', expires_in: 3599, refresh_token: '1//refresh' }),
      json({ items: [{ id: 'UCexampleChannel0000001a', snippet: { title: 'Arcade Games' } }] }),
    ])
    const [account, ...others] = await adapter.finishConnect(app, 'oauth-code')
    expect(others).toEqual([])
    expect(account).toMatchObject({ kind: 'youtube_channel', externalId: 'UCexampleChannel0000001a', name: 'Arcade Games', token: 'ya29.new', refreshToken: '1//refresh' })
    expect((calls[0]!.body as URLSearchParams).get('grant_type')).toBe('authorization_code')
    expect(calls[1]!.headers.Authorization).toBe('Bearer ya29.new')
  })

  it('records when the refresh token ends where Google says, and no end where it does not', async () => {
    const before = Date.now()
    const testing = fakeGoogle([json({ access_token: 'ya29.new', expires_in: 3599, refresh_token: '1//refresh', refresh_token_expires_in: 604_799 }),
      json({ items: [{ id: 'UCexampleChannel0000001a' }] })])
    const [account] = await testing.adapter.finishConnect(app, 'oauth-code')
    expect(account!.access!.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 604_799_000)
    expect(account!.access!.dataAccessExpiresAt).toBeNull()
    const production = fakeGoogle([json({ access_token: 'ya29.new', expires_in: 3599, refresh_token: '1//refresh' }), json({ items: [{ id: 'UCexampleChannel0000001a' }] })])
    expect((await production.adapter.finishConnect(app, 'oauth-code'))[0]!.access).toEqual({ expiresAt: null, dataAccessExpiresAt: null })
    // A renewal that says nothing leaves what the connect learned alone.
    expect((await fakeGoogle([json({ access_token: 'ya29.renewed', expires_in: 3599 })]).adapter
      .refreshCredential(app, { accessToken: 'old', refreshToken: '1//refresh', expiresAt: null })).access).toBeUndefined()
  })

  it('refuses a grant that leaves out what a channel cannot do without, before asking anything else', async () => {
    const scope = (...names: string[]) => names.map(name => `https://www.googleapis.com/auth/${name}`).join(' ')
    const token = (granted: string) => json({ access_token: 'ya29.new', expires_in: 3599, refresh_token: '1//refresh', scope: granted })
    // The person approves each permission on its own on Google's page.
    for (const granted of [scope('youtube.readonly'), scope('youtube.upload'), 'openid']) {
      const { adapter, calls } = fakeGoogle([token(granted)])
      await expect(adapter.finishConnect(app, 'code')).rejects.toMatchObject({ code: 'missing_permission', status: 400 })
      expect(calls).toHaveLength(1)
    }
    // Comments may be left out: the channel says so itself. One wider permission does for both.
    for (const granted of [scope('youtube.upload', 'youtube.readonly'), scope('youtube.force-ssl')]) {
      const { adapter } = fakeGoogle([token(granted), json({ items: [{ id: 'UCexampleChannel0000001a' }] })])
      expect((await adapter.finishConnect(app, 'code'))[0]!.grantedScopes).toEqual(granted.split(' '))
    }
    // A provider app set to ask only for reading gets what it asked for.
    const reading = { ...app, settings: { ...app.settings, scopes: [scope('youtube.readonly')] } }
    const { adapter } = fakeGoogle([token(scope('youtube.readonly')), json({ items: [{ id: 'UCexampleChannel0000001a' }] })])
    expect(await adapter.finishConnect(reading, 'code')).toHaveLength(1)
  })

  it('finds no channel on a Google account that never made one', async () => {
    const token = json({ access_token: 'ya29.new', expires_in: 3599, refresh_token: '1//refresh' })
    const refused = (reason: string) => json({ error: { code: 401, message: 'Unauthorized', errors: [{ reason }] } }, 401)
    expect(await fakeGoogle([token, refused('youtubeSignupRequired')]).adapter.finishConnect(app, 'code')).toEqual([])
    await expect(fakeGoogle([token, refused('authError')]).adapter.finishConnect(app, 'code')).rejects.toThrow()
  })

  it('refuses a grant without offline access', async () => {
    await expect(fakeGoogle([json({ access_token: 'ya29.new', expires_in: 3599 })]).adapter.finishConnect(app, 'code')).rejects.toThrow('offline')
  })
})

describe('YouTube token refresh', () => {
  it('renews the access token and keeps the refresh token', async () => {
    const { adapter, calls } = fakeGoogle([json({ access_token: 'ya29.renewed', expires_in: 3599 })])
    const renewed = await adapter.refreshCredential(app, { accessToken: 'old', refreshToken: '1//refresh', expiresAt: new Date() })
    expect(renewed.accessToken).toBe('ya29.renewed')
    expect(renewed.refreshToken).toBeUndefined()
    expect(renewed.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3_000_000)
    expect((calls[0]!.body as URLSearchParams).get('refresh_token')).toBe('1//refresh')
  })

  it('asks for a new login when Google refuses the refresh token', async () => {
    const refused = fakeGoogle([json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400)])
    await expect(refused.adapter.refreshCredential(app, { accessToken: 'old', refreshToken: '1//refresh', expiresAt: null })).rejects.toBeInstanceOf(ReauthRequired)
    await expect(fakeGoogle([]).adapter.refreshCredential(app, { accessToken: 'old', expiresAt: null })).rejects.toBeInstanceOf(ReauthRequired)
  })

  it('treats an unreachable token endpoint as transient', async () => {
    const down = fakeGoogle([() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }])
    await expect(down.adapter.refreshCredential(app, { accessToken: 'old', refreshToken: '1//r', expiresAt: null })).rejects.not.toBeInstanceOf(ReauthRequired)
  })
})

describe('YouTube disconnect', () => {
  it('revokes the refresh token at Google with the app credentials', async () => {
    const { adapter, calls } = fakeGoogle([json({}, 200)])
    await adapter.revoke(app, { accessToken: 'ya29.access', refreshToken: '1//refresh', expiresAt: null })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.href).toBe('https://oauth2.googleapis.com/revoke')
    const body = calls[0]!.body as URLSearchParams
    expect(body.get('token')).toBe('1//refresh')
    expect(body.get('client_id')).toBe(app.externalAppId)
    expect(body.get('client_secret')).toBe(app.secret)
  })

  it('ignores a token Google already forgot, and throws any other failure', async () => {
    await expect(fakeGoogle([json({ error: 'invalid_token' }, 400)]).adapter.revoke(app, { accessToken: 'old', expiresAt: null })).resolves.toBeUndefined()
    await expect(fakeGoogle([json({ error: 'server_error' }, 500)]).adapter.revoke(app, { accessToken: 'old', expiresAt: null })).rejects.toBeInstanceOf(GoogleError)
  })
})

describe('YouTube disconnect', () => {
  it('revokes the refresh token at Google with the app credentials', async () => {
    const { adapter, calls } = fakeGoogle([json({}, 200)])
    await adapter.revoke(app, { accessToken: 'ya29.access', refreshToken: '1//refresh', expiresAt: null })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.href).toBe('https://oauth2.googleapis.com/revoke')
    const body = calls[0]!.body as URLSearchParams
    expect(body.get('token')).toBe('1//refresh')
    expect(body.get('client_id')).toBe(app.externalAppId)
    expect(body.get('client_secret')).toBe(app.secret)
  })

  it('ignores a token Google already forgot, and throws any other failure', async () => {
    await expect(fakeGoogle([json({ error: 'invalid_token' }, 400)]).adapter.revoke(app, { accessToken: 'old', expiresAt: null })).resolves.toBeUndefined()
    await expect(fakeGoogle([json({ error: 'server_error' }, 500)]).adapter.revoke(app, { accessToken: 'old', expiresAt: null })).rejects.toBeInstanceOf(GoogleError)
  })
})

describe('YouTube validation', () => {
  const { adapter } = fakeGoogle([])
  it('takes any common codec, refuses a video without a video track or longer than 12 hours', () => {
    const settings = { title: 'Episodio 19' }
    const video = (details: Partial<MediaInfo>) => [{ ...info('video/mp4'), durationMs: 600_000, videoCodec: 'avc1', audioCodec: 'mp4a', ...details }]
    for (const videoCodec of ['avc1', 'hvc1', 'av01', 'vp09', 'mp4v', 'apcn']) {
      expect(() => adapter.validateSettings('youtube_channel', settings, video({ videoCodec, audioCodec: 'Opus' }))).not.toThrow()
    }
    expect(() => adapter.validateSettings('youtube_channel', settings, video({ videoCodec: 'xyz1' }))).toThrow(expect.objectContaining({ code: 'unsupported_codec' }))
    expect(() => adapter.validateSettings('youtube_channel', settings, video({ videoCodec: null }))).toThrow(expect.objectContaining({ code: 'unsupported_codec' }))
    expect(() => adapter.validateSettings('youtube_channel', settings, video({ durationMs: 13 * 3_600_000 }))).toThrow(expect.objectContaining({ code: 'video_too_long' }))
    // A long vertical video is an ordinary video, not refused.
    expect(() => adapter.validateSettings('youtube_channel', settings, video({ durationMs: 30 * 60_000, width: 1080, height: 1920 }))).not.toThrow()
    expect(() => adapter.validateSettings('youtube_channel', settings, video({ durationMs: null, videoCodec: null }))).not.toThrow()
  })

  it('counts the tags as YouTube does: the commas, and two more for one with a space', () => {
    const tagged = (tags: string[]) => () => adapter.validateSettings('youtube_channel', { ...settings, tags }, [info('video/mp4')])
    const five = Array.from({ length: 5 }, (_, index) => String(index).repeat(99))
    expect(tagged(five)).not.toThrow()
    expect(tagged([...five.slice(0, 4), `a ${'b'.repeat(97)}`])).toThrow(expect.objectContaining({ code: 'invalid_settings' }))
  })

  it('takes one MP4 with a title, and optionally a thumbnail', () => {
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('video/mp4')], 'ok')).not.toThrow()
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('video/mp4'), info('image/jpeg')])).not.toThrow()
    expect(() => adapter.validateSettings('youtube_channel', {}, [info('video/mp4')])).toThrow('title')
    expect(() => adapter.validateSettings('youtube_channel', { title: 'a <b>' }, [info('video/mp4')])).toThrow('title')
    expect(() => adapter.validateSettings('youtube_channel', { ...settings, extra: 1 }, [info('video/mp4')])).toThrow('title')
    expect(() => adapter.validateSettings('youtube_channel', settings, [])).toThrow('MP4')
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('image/jpeg')])).toThrow('MP4')
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('video/mp4'), info('video/mp4')])).toThrow('MP4')
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('video/mp4'), info('image/jpeg', 3 * 1024 * 1024)])).toThrow('2 MB')
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('video/mp4')], 'use <html>')).toThrow('5,000')
    expect(() => adapter.validateSettings('youtube_channel', settings, [info('video/mp4')], 'é'.repeat(2_501))).toThrow('5,000')
    expect(() => adapter.validateSettings('facebook_page', settings, [info('video/mp4')])).toThrow('Not a YouTube')
    // The title counts characters: 100 emoji fit, 101 letters do not.
    expect(() => adapter.validateSettings('youtube_channel', { title: '🎮'.repeat(100) }, [info('video/mp4')])).not.toThrow()
    expect(() => adapter.validateSettings('youtube_channel', { title: 'a'.repeat(101) }, [info('video/mp4')])).toThrow('title')
    expect(adapter.limits()).toEqual({ maxLength: 5_000, maxMedia: 2, lengthUnit: 'bytes', titleMaxLength: 100, showsAudience: true, choosesNotification: true, labels: ['aiGenerated', 'paidPartnership'], formats: ['video', 'short'] })
  })
})

describe('YouTube publish', () => {
  it('uploads through a resumable session', async () => {
    const { adapter, calls, reserved } = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' })])
    expect(await adapter.publish(app, input())).toEqual({ kind: 'published', externalId: 'dQw4w9WgXcQ', url: 'https://youtu.be/dQw4w9WgXcQ' })
    // Each request went through the daily share first, though an upload takes none of its units.
    expect(reserved).toEqual([0, 0])
    expect(calls[0]!.url.searchParams.get('uploadType')).toBe('resumable')
    expect(calls[0]!.headers['X-Upload-Content-Length']).toBe(String(video.sizeBytes))
    expect(JSON.parse(calls[0]!.body as string)).toEqual({
      snippet: { title: settings.title, description: input().content, tags: ['arcadegames'], categoryId: '20' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
    })
    expect(calls[1]!.method).toBe('PUT')
    expect(calls[1]!.url.href).toBe(session)
    expect(calls[1]!.headers['Content-Type']).toBe('video/mp4')
    expect(calls[1]!.headers['Content-Range']).toBe(`bytes 0-19/20`)
  })

  it('declares what was made with AI and what a brand paid for, and nothing when neither is said', async () => {
    const opening = async (labels: Record<string, unknown>) => {
      const { adapter, calls } = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' })])
      expect(await adapter.publish(app, input({ settings: { ...settings, ...labels } }))).toMatchObject({ kind: 'published' })
      const { status, paidProductPlacementDetails } = JSON.parse(calls[0]!.body as string) as { status: Record<string, unknown>, paidProductPlacementDetails?: unknown }
      return { part: calls[0]!.url.searchParams.get('part'), synthetic: status.containsSyntheticMedia, paid: paidProductPlacementDetails }
    }
    expect(await opening({ aiGenerated: true, paidPartnership: true })).toEqual({ part: 'snippet,status,paidProductPlacementDetails', synthetic: true, paid: { hasPaidProductPlacement: true } })
    // YouTube's own name for the first still counts, and either one is enough.
    expect(await opening({ containsSyntheticMedia: true })).toEqual({ part: 'snippet,status', synthetic: true, paid: undefined })
    expect(await opening({ containsSyntheticMedia: false, aiGenerated: true })).toMatchObject({ synthetic: true })
    expect(await opening({ containsSyntheticMedia: false })).toMatchObject({ synthetic: false })
    expect(await opening({ paidPartnership: false })).toEqual({ part: 'snippet,status', synthetic: undefined, paid: undefined })
  })

  it('leaves the subscribers alone only when asked to', async () => {
    const asked = async (choice: Record<string, unknown>) => {
      const { adapter, calls } = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' })])
      expect(await adapter.publish(app, input({ settings: { ...settings, ...choice } }))).toMatchObject({ kind: 'published' })
      return calls[0]!.url.searchParams.get('notifySubscribers')
    }
    expect(await asked({ notifySubscribers: false })).toBe('false')
    // YouTube's own default tells them.
    expect(await asked({ notifySubscribers: true })).toBeNull()
    expect(await asked({})).toBeNull()
    const { adapter } = fakeGoogle([])
    expect(adapter.limits()).toMatchObject({ choosesNotification: true })
    expect(() => adapter.validateSettings('youtube_channel', { ...settings, notifySubscribers: false }, [info('video/mp4')])).not.toThrow()
    expect(() => adapter.validateSettings('youtube_channel', { ...settings, notifySubscribers: 'no' }, [info('video/mp4')])).toThrow(expect.objectContaining({ code: 'invalid_settings' }))
  })

  it('sends a long video one chunk at a time', async () => {
    const whole = Buffer.alloc(30, 7)
    const { adapter, calls } = fakeGoogle([opened, empty(308, { range: 'bytes=0-19' }), json({ id: 'dQw4w9WgXcQ' })])
    let beats = 0
    const media = [mediaFile('m', 'long.mp4', 'video/mp4', whole, [whole.subarray(0, 20), whole.subarray(20)])]
    expect(await adapter.publish(app, input({ media, heartbeat: async () => { beats++ } }))).toMatchObject({ kind: 'published', externalId: 'dQw4w9WgXcQ' })
    expect(calls.slice(1).map(call => call.headers['Content-Range'])).toEqual(['bytes 0-19/30', 'bytes 20-29/30'])
    expect(beats).toBe(2)
  })

  it('asks the session when YouTube kept less of a chunk than was sent', async () => {
    const whole = Buffer.alloc(30, 7)
    const media = [mediaFile('m', 'long.mp4', 'video/mp4', whole, [whole.subarray(0, 20), whole.subarray(20)])]
    const { adapter } = fakeGoogle([opened, empty(308, { range: 'bytes=0-9' }), empty(308, { range: 'bytes=0-9' })])
    expect(await adapter.publish(app, input({ media }))).toMatchObject({ kind: 'failed', retryable: true, code: 'upload_incomplete' })
  })

  it('sets the thumbnail after the upload, and ignores its failure', async () => {
    const { adapter, calls } = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' }), apiError(403, 'forbidden')])
    expect(await adapter.publish(app, input({ media: [video, thumbnail] }))).toMatchObject({ kind: 'published', externalId: 'dQw4w9WgXcQ' })
    expect(calls[2]!.url.pathname).toBe('/upload/youtube/v3/thumbnails/set')
    expect(calls[2]!.url.searchParams.get('videoId')).toBe('dQw4w9WgXcQ')
  })

  it('retries when the session cannot be opened', async () => {
    expect(await fakeGoogle([timeout]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: true, code: 'response_lost' })
    expect(await fakeGoogle([apiError(503, 'backendError')]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: true })
    expect(await fakeGoogle([empty(200)]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: true, code: 'no_upload_session' })
  })

  it('retries on quota, asks for a login on 401, fails on a refusal', async () => {
    expect(await fakeGoogle([apiError(403, 'quotaExceeded')]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await fakeGoogle([apiError(401, 'authError')]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: false, reauth: true })
    // A missing permission for this one action is not a lost login.
    const refused = await fakeGoogle([apiError(403, 'insufficientPermissions')]).adapter.publish(app, input())
    expect(refused).toMatchObject({ kind: 'failed', retryable: false, code: 'permission_missing' })
    expect(refused).not.toHaveProperty('reauth')
    expect(await fakeGoogle([apiError(400, 'invalidTitle')]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: false, code: 'rejected' })
    expect(await fakeGoogle([opened, apiError(403, 'uploadLimitExceeded')]).adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: false })
  })

  it('reads the session after a lost upload: incomplete, finished, or unknown', async () => {
    const incomplete = fakeGoogle([opened, timeout, empty(308, { range: 'bytes=0-9' })])
    expect(await incomplete.adapter.publish(app, input())).toMatchObject({ kind: 'failed', retryable: true, code: 'upload_incomplete' })
    expect(incomplete.calls[2]!.headers['Content-Range']).toBe(`bytes */${video.sizeBytes}`)
    expect(await fakeGoogle([opened, timeout, json({ id: 'dQw4w9WgXcQ' })]).adapter.publish(app, input()))
      .toEqual({ kind: 'published', externalId: 'dQw4w9WgXcQ', url: 'https://youtu.be/dQw4w9WgXcQ' })
    expect(await fakeGoogle([opened, timeout, timeout]).adapter.publish(app, input())).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await fakeGoogle([opened, apiError(500, 'backendError'), timeout]).adapter.publish(app, input())).toMatchObject({ kind: 'uncertain', code: 'platform_error' })
  })
})

describe('a YouTube 5xx that names a rate limit', () => {
  const named = () => apiError(500, 'rateLimitExceeded')
  const reply = (adapter: YoutubeAdapter) => adapter.reply(app, { channel: input().channel, token: 'ya29.access', postExternalId: 'vid00000001',
    targetExternalId: 'Ug1', text: 'Grazie!' })

  it('leaves a comment insert uncertain, not to be sent again', async () => {
    const google = fakeGoogle([named()])
    expect(await reply(google.adapter)).toEqual({ kind: 'uncertain', code: 'platform_error', detail: expect.stringContaining('HTTP 500 rateLimitExceeded') })
    expect(google.calls).toHaveLength(1)
  })

  it('leaves the last upload chunk uncertain when the session cannot say', async () => {
    const google = fakeGoogle([opened, named(), timeout])
    expect(await google.adapter.publish(app, input())).toEqual({ kind: 'uncertain', code: 'platform_error', detail: expect.stringContaining('HTTP 500 rateLimitExceeded') })
  })

  it('still has a read tried again later', async () => {
    const google = fakeGoogle([named()])
    await expect(google.adapter.checkCredential(app, { channel: input().channel, token: 'ya29.access' })).rejects.toBeInstanceOf(RateLimited)
  })

  it('leaves a 429 on a write a refusal that counts, to be retried', async () => {
    const google = fakeGoogle([apiError(429, 'rateLimitExceeded')])
    const refused = await reply(google.adapter)
    expect(refused).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(refused).not.toHaveProperty('heldBack')
    expect(google.refunded).toEqual([])
  })
})

describe('YouTube upload-status probe', () => {
  it('runs without a reservation, so a database failure does not leave a finished upload uncertain', async () => {
    for (const [status, outcome] of [
      [json({ id: 'dQw4w9WgXcQ' }), { kind: 'published', externalId: 'dQw4w9WgXcQ' }],
      [empty(308, { range: 'bytes=0-9' }), { kind: 'failed', retryable: true, code: 'upload_incomplete' }],
    ] as const) {
      // The session and the chunk are reserved; the database fails from then on.
      let reservations = 0
      const reserve: ReserveUnits = async () => {
        if (++reservations > 2) throw new Error('Connection terminated unexpectedly')
        return granted()
      }
      const { adapter, calls } = fakeGoogle([opened, timeout, status], { reserve })
      expect(await adapter.publish(app, input())).toMatchObject(outcome)
      expect(calls[2]!.headers['Content-Range']).toBe(`bytes */${video.sizeBytes}`)
      expect(reservations).toBe(2)
    }
  })

  it('is the only request sent without a reservation: no write can ask to be', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const client = new GoogleClient({ fetch: fetcher, reserve: async () => { throw new Error('Connection terminated unexpectedly') } })
    const call = { app: null, json: {}, unreserved: true }
    for (const [method, url] of [
      ['POST', 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable'],
      ['PUT', session],
      ['POST', 'https://www.googleapis.com/youtube/v3/comments'],
      ['POST', 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set'],
    ] as const) {
      await expect(client.request(method, url, call)).rejects.toMatchObject({ failure: { kind: 'unreachable' } })
    }
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('YouTube reconcile', () => {
  const reconcile = { attemptId: 'attempt-1', channel: input().channel, token: 'ya29.access', content: 'desc', settings,
    since: new Date('2026-10-25T10:00:00Z'), excludeExternalIds: ['old1'] }
  const uploads = json({ items: [{ id: 'UCexampleChannel0000001a', contentDetails: { relatedPlaylists: { uploads: 'UUexampleChannel0000001a' } } }] })
  const item = (videoId: string, title: string, publishedAt: string) => ({ snippet: { title, publishedAt, resourceId: { videoId } } })

  it('settles on the one upload with the title since the attempt', async () => {
    const { adapter, calls } = fakeGoogle([uploads, json({ items: [
      item('old1', settings.title, '2026-10-25T10:05:00Z'), item('early', settings.title, '2026-10-25T09:00:00Z'),
      item('match1', settings.title, '2026-10-25T10:06:00Z'), item('other', 'Another title', '2026-10-25T10:07:00Z'),
    ] })])
    expect(await adapter.reconcile(app, reconcile)).toEqual({ kind: 'published', externalId: 'match1', url: 'https://youtu.be/match1' })
    expect(calls[1]!.url.searchParams.get('playlistId')).toBe('UUexampleChannel0000001a')
  })

  it('reports no match and ambiguous matches', async () => {
    expect(await fakeGoogle([uploads, json({ items: [] })]).adapter.reconcile(app, reconcile)).toEqual({ kind: 'not_found' })
    const twice = fakeGoogle([uploads, json({ items: [item('a', settings.title, '2026-10-25T10:06:00Z'), item('b', settings.title, '2026-10-25T10:07:00Z')] })])
    expect((await twice.adapter.reconcile(app, reconcile)).kind).toBe('ambiguous')
  })
})

describe('YouTube metrics', () => {
  const metricsInput = { channel: { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }, token: 'ya29.access', externalId: 'vid00000001' }

  it('reads the video statistics and marks hidden counts unavailable', async () => {
    const { adapter, calls } = fakeGoogle([json({ items: [{ id: 'vid00000001', statistics: { viewCount: '1520', commentCount: '4', favoriteCount: '0' } }] })])
    expect(await adapter.metrics(null, metricsInput)).toEqual({ values: { views: 1520, comments: 4 }, unavailable: ['likes'] })
    expect(calls[0]!.url.searchParams.get('part')).toBe('statistics')
    expect(calls[0]!.url.searchParams.get('id')).toBe('vid00000001')
  })

  it('fails when the video is gone', async () => {
    const { adapter } = fakeGoogle([json({ items: [] }), json({ items: [{ id: 'vid00000001' }] })])
    await expect(adapter.metrics(null, metricsInput)).rejects.toBeInstanceOf(PostGone)
    // A video without its numbers is there.
    await expect(adapter.metrics(null, metricsInput)).rejects.not.toBeInstanceOf(PostGone)
  })

  it('reads the Analytics day rows by column name, maps watch time and skips today', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-05T10:00:00Z'))
    try {
      const { adapter, calls, reserved } = fakeGoogle([
        json({ items: [{ id: 'vid00000001', statistics: { viewCount: '1520', likeCount: '80', commentCount: '4' } }] }),
        json({ columnHeaders: [{ name: 'day' }, { name: 'averageViewDuration' }, { name: 'views' }, { name: 'estimatedMinutesWatched' },
          { name: 'likes' }, { name: 'comments' }, { name: 'shares' }, { name: 'averageViewPercentage' }, { name: 'subscribersGained' }],
          rows: [['2030-01-03', 75, 30, 10, 3, 1, 2, 42.5, 3], ['2030-01-04', 60, 50, 25, 4, 0, null, 55, null], ['2030-01-05', 10, 5, 1, 1, 0, 0, 80, 1]] }),
      ])
      const result = await adapter.metrics(null, { ...metricsInput, dayFrom: '2030-01-03' })
      expect(result.values).toEqual({ views: 1520, likes: 80, comments: 4 })
      expect(result.days).toEqual([
        { day: '2030-01-03', values: { views: 30, likes: 3, comments: 1, shares: 2, watchTimeSeconds: 600, avgViewDurationSeconds: 75, averageViewPercentage: 42.5, subscribersGained: 3 } },
        { day: '2030-01-04', values: { views: 50, likes: 4, comments: 0, watchTimeSeconds: 1500, avgViewDurationSeconds: 60, averageViewPercentage: 55 } },
      ])
      const analytics = calls[1]!
      expect(analytics.url.origin + analytics.url.pathname).toBe('https://youtubeanalytics.googleapis.com/v2/reports')
      expect(Object.fromEntries(analytics.url.searchParams)).toEqual({ ids: 'channel==MINE', startDate: '2030-01-03', endDate: '2030-01-05',
        dimensions: 'day', filters: 'video==vid00000001', metrics: 'views,likes,comments,shares,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained' })
      // Analytics has its own quota: only the Data API read reserves its unit from the daily share.
      expect(reserved).toEqual([1])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the day rows empty when Analytics has none, and leaves no days when it refuses', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-05T10:00:00Z'))
    try {
      const none = fakeGoogle([json({ items: [{ id: 'vid00000001', statistics: { viewCount: '10' } }] }), json({ columnHeaders: [{ name: 'day' }] })])
      expect(await none.adapter.metrics(null, { ...metricsInput, dayFrom: '2030-01-03' }))
        .toEqual({ values: { views: 10 }, unavailable: ['likes', 'comments'], days: [] })
      for (const [status, reason] of [[403, 'insufficientPermissions'], [403, 'accessNotConfigured'], [403, 'quotaExceeded'], [400, 'invalid']] as const) {
        const refused = fakeGoogle([json({ items: [{ id: 'vid00000001', statistics: { viewCount: '10', likeCount: '2', commentCount: '1' } }] }),
          apiError(status, reason)])
        expect(await refused.adapter.metrics(null, { ...metricsInput, dayFrom: '2030-01-03' }), reason)
          .toEqual({ values: { views: 10, likes: 2, comments: 1 }, unavailable: [] })
      }
      // A refused Analytics call leaves the existing numbers and is not retried differently: no reservation, no refund.
      const closed = fakeGoogle([json({ items: [{ id: 'vid00000001', statistics: { viewCount: '10' } }] }), empty(503)])
      expect(await closed.adapter.metrics(null, { ...metricsInput, dayFrom: '2030-01-03' }))
        .toEqual({ values: { views: 10 }, unavailable: ['likes', 'comments'] })
      expect(closed.refunded).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTube analytics', () => {
  const channel = { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }
  const comment = (id: string, publishedAt: string, extra: Record<string, unknown> = {}) => ({ id, snippet: { authorDisplayName: '@mario', textDisplay: `text ${id}`,
    likeCount: 2, publishedAt, authorProfileImageUrl: 'https://yt3.ggpht.com/x', authorChannelUrl: 'https://www.youtube.com/@mario', ...extra } })

  it('maps channel statistics and hides a hidden subscriber count', async () => {
    const { adapter, calls } = fakeGoogle([json({ items: [{ statistics: { viewCount: '9000', subscriberCount: '120', hiddenSubscriberCount: false, videoCount: '19' } }] }),
      json({ items: [{ statistics: { viewCount: '9000', subscriberCount: '100', hiddenSubscriberCount: true, videoCount: '19' } }] })])
    expect(await adapter.accountMetrics(null, { channel, token: 'ya29.access' })).toEqual({ values: { followers: 120, totalViews: 9000, posts: 19 }, unavailable: [] })
    expect(await adapter.accountMetrics(null, { channel, token: 'ya29.access' })).toEqual({ values: { totalViews: 9000, posts: 19 }, unavailable: ['followers'] })
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ part: 'statistics', id: channel.externalId })
  })

  it('reads who watched the channel, each report alone and by column name', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-05T10:00:00Z'))
    try {
      const report = (names: string[], rows?: unknown[][]) => json({ columnHeaders: names.map(name => ({ name })), ...(rows ? { rows } : {}) })
      const { adapter, calls, reserved } = fakeGoogle([report(['ageGroup', 'viewerPercentage'], [['age65-', 10.5], ['age18-24', 89.5]]),
        report(['viewerPercentage', 'gender'], [[40, 'female'], [60, 'male']]), report(['country', 'views'], [['CH', 2], ['IT', 90]])])
      expect(await adapter.audience(null, { channel, token: 'ya29.access' })).toEqual({ of: 'viewers', days: 90,
        ages: { unit: 'percent', groups: [{ key: '18-24', value: 89.5 }, { key: '65+', value: 10.5 }] },
        genders: { unit: 'percent', groups: [{ key: 'male', value: 60 }, { key: 'female', value: 40 }] },
        countries: { unit: 'views', groups: [{ key: 'IT', value: 90 }, { key: 'CH', value: 2 }] }, cities: null })
      expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ ids: 'channel==MINE', startDate: '2029-10-07', endDate: '2030-01-05', dimensions: 'ageGroup', metrics: 'viewerPercentage' })
      expect(reserved).toEqual([])
      const none = fakeGoogle([report(['ageGroup', 'viewerPercentage']), report(['gender', 'viewerPercentage']), report(['country', 'views'])])
      expect(await none.adapter.audience(null, { channel, token: 'ya29.access' })).toEqual({ of: 'viewers', days: 90, ages: null, genders: null, countries: null, cities: null })
      for (const [reason, permission] of [['insufficientPermissions', 'https://www.googleapis.com/auth/yt-analytics.readonly'], ['accessNotConfigured', null]] as const) {
        const refused = fakeGoogle(Array.from({ length: 3 }, () => apiError(403, reason)))
        expect(await refused.adapter.audience(null, { channel, token: 'ya29.access' }), reason).toEqual({ refused: permission })
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads account numbers in one request, which reserves its own unit of the daily share', async () => {
    const { adapter, calls } = fakeGoogle([json({ items: [{ statistics: { viewCount: '9000', subscriberCount: '120', videoCount: '19' } }] })])
    let spent = 0
    await adapter.accountMetrics(null, { channel, token: 'ya29.access', spendCall: () => { spent++ } })
    expect(calls).toHaveLength(1)
    expect(spent).toBe(0)
  })

  it('reads comment threads newest first with their replies, without avatars or channel links', async () => {
    const { adapter, calls } = fakeGoogle([
      json({ nextPageToken: 'page-2', items: [{ snippet: { topLevelComment: comment('Ug1', '2030-01-01T10:00:00Z', { authorChannelId: { value: 'UCmario0000000000000000000' } }), totalReplyCount: 1 },
        replies: { comments: [comment('Ug1.r1', '2030-01-01T11:00:00Z', { parentId: 'Ug1', authorChannelId: { value: channel.externalId } })] } }] }),
      json({ items: [{ snippet: { topLevelComment: comment('Ug0', '2030-01-01T09:00:00Z'), totalReplyCount: 0 } }] }),
    ])
    const result = await adapter.responses(null, { channel, token: 'ya29.access', externalId: 'vid00000001' })
    expect(result).toEqual({ kind: 'ok', responses: [
      { externalId: 'Ug1', parentExternalId: null, authorName: '@mario', authorHandle: null, text: 'text Ug1', likeCount: 2, replyCount: 1,
        publishedAt: new Date('2030-01-01T10:00:00Z'), url: 'https://www.youtube.com/watch?v=vid00000001&lc=Ug1', fromChannel: false },
      expect.objectContaining({ externalId: 'Ug1.r1', parentExternalId: 'Ug1', replyCount: null, fromChannel: true }),
      expect.objectContaining({ externalId: 'Ug0', replyCount: 0, fromChannel: false }),
    ] })
    expect(JSON.stringify(result)).not.toContain('ggpht')
    expect(JSON.stringify(result)).not.toContain('authorChannelUrl')
    expect(JSON.stringify(result)).not.toContain('UCmario')
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ part: 'snippet,replies', videoId: 'vid00000001', order: 'time', maxResults: '100', textFormat: 'plainText' })
    expect(calls[1]!.url.searchParams.get('pageToken')).toBe('page-2')
  })

  it('takes canReply from the comment thread snippet, where YouTube sends it, not from the comment snippet', async () => {
    const { adapter } = fakeGoogle([
      json({ items: [{ snippet: { topLevelComment: comment('Ug1', '2030-01-01T10:00:00Z'), totalReplyCount: 1, canReply: false } }] }),
      json({ items: [
        { snippet: { topLevelComment: comment('Ug2', '2030-01-01T09:00:00Z'), totalReplyCount: 0, canReply: true } },
        // A comment-level canReply is not part of CommentThread and must not leak into the response.
        { snippet: { topLevelComment: comment('Ug3', '2030-01-01T08:00:00Z', { canReply: false }), totalReplyCount: 0 } },
      ] }),
    ])
    const input = { channel, token: 'ya29.access', externalId: 'vid00000001' }
    expect(await adapter.responses(null, input)).toMatchObject({ kind: 'ok', responses: [{ externalId: 'Ug1', canReply: false }] })
    const second = await adapter.responses(null, input)
    expect(second).toMatchObject({ kind: 'ok', responses: [{ externalId: 'Ug2', canReply: true }, { externalId: 'Ug3' }] })
    expect(second.kind === 'ok' && 'canReply' in second.responses[1]!).toBe(false)
  })

  it('reports disabled comments as unavailable and quota errors as rate limits', async () => {
    const { adapter } = fakeGoogle([apiError(403, 'commentsDisabled'), apiError(403, 'quotaExceeded')])
    const input = { channel, token: 'ya29.access', externalId: 'vid00000001' }
    expect(await adapter.responses(null, input)).toEqual({ kind: 'unavailable', reason: 'Comments are turned off for this video.' })
    await expect(adapter.responses(null, input)).rejects.toBeInstanceOf(RateLimited)
  })
})

describe('YouTube account activity', () => {
  const channel = { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }

  it('reads the channel profile, then its newest uploads with their privacy, two quota units', async () => {
    const { adapter, calls } = fakeGoogle([
      json({ items: [{ snippet: { title: 'Studio Esempio', description: 'Video', customUrl: '@studioesempio',
        thumbnails: { default: { url: 'https://yt3.ggpht.com/s88' }, high: { url: 'https://yt3.ggpht.com/s800' } } },
        contentDetails: { relatedPlaylists: { uploads: 'UUexampleChannel0000001a' } } }] }),
      json({ items: [{ snippet: { title: 'Nuovo video', publishedAt: '2030-01-02T09:00:00Z' }, contentDetails: { videoId: 'vid2' }, status: { privacyStatus: 'private' } },
        { snippet: { title: 'Prima' }, contentDetails: { videoId: 'vid1', videoPublishedAt: '2030-01-01T09:00:00Z' }, status: { privacyStatus: 'public' } }] }),
    ])
    let spent = 0
    expect(await adapter.accountActivity(null, { channel, token: 'ya29.access', spendCall: () => { spent++ } })).toEqual({
      profile: { name: 'Studio Esempio', username: '@studioesempio', description: 'Video', website: null, category: null, pictureUrl: 'https://yt3.ggpht.com/s800' },
      posts: [
        { externalId: 'vid2', type: 'video', text: 'Nuovo video', url: 'https://www.youtube.com/watch?v=vid2', publishedAt: new Date('2030-01-02T09:00:00Z'), privacy: 'private' },
        { externalId: 'vid1', type: 'video', text: 'Prima', url: 'https://www.youtube.com/watch?v=vid1', publishedAt: new Date('2030-01-01T09:00:00Z'), privacy: 'public' },
      ],
    })
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ part: 'snippet,contentDetails', id: channel.externalId })
    expect(Object.fromEntries(calls[1]!.url.searchParams)).toEqual({ part: 'snippet,contentDetails,status', playlistId: 'UUexampleChannel0000001a', maxResults: '25' })
    expect(spent).toBe(1)
  })

  it('treats the daily quota as a rate limit', async () => {
    const { adapter } = fakeGoogle([apiError(403, 'quotaExceeded')])
    await expect(adapter.accountActivity(null, { channel, token: 'ya29.access' })).rejects.toBeInstanceOf(RateLimited)
  })

  it('waits after Google\'s own daily quota until the end of the reservation\'s day, as the database gives it', async () => {
    // The database's end of the day the clocks go back (1 November 2026, 25 hours): 00:00 PST on the 2nd, not 24 hours after midnight.
    const resetsAt = new Date('2026-11-02T08:00:00Z')
    const { adapter } = fakeGoogle([apiError(403, 'quotaExceeded')], { redirectUri, reserve: async () => granted({ resetsAt }) })
    await expect(adapter.accountActivity(null, { channel, token: 'ya29.access' })).rejects.toMatchObject({ scope: 'app', until: resetsAt })
    // A rate limit that is not the daily quota names no end.
    const rate = fakeGoogle([apiError(403, 'rateLimitExceeded')], { redirectUri, reserve: async () => granted({ resetsAt }) })
    const limited = await rate.adapter.accountActivity(null, { channel, token: 'ya29.access' }).catch((error: unknown) => error)
    expect(limited).toBeInstanceOf(RateLimited)
    expect((limited as RateLimited).until).toBeUndefined()
  })
})

describe('YouTube older posts', () => {
  const channel = { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }
  const uploads = 'UUexampleChannel0000001a'
  const upload = (id: string) => ({ snippet: { title: `Video ${id}`, publishedAt: '2024-01-01T09:00:00Z' }, contentDetails: { videoId: id, videoPublishedAt: '2024-01-01T10:00:00Z' }, status: { privacyStatus: 'public' } })

  it('lists the uploads fifty at a time, for a unit a page and one for the playlist', async () => {
    const { adapter, calls, reserved } = fakeGoogle([
      json({ items: [{ id: channel.externalId, contentDetails: { relatedPlaylists: { uploads } } }] }),
      json({ nextPageToken: 'page-2', items: Array.from({ length: 50 }, (_, index) => upload(`a${index}`)) }), json({ items: [upload('b0')] })])
    let spent = 0
    const first = await adapter.postHistory(null, { channel, token: 'ya29.access', spendCall: () => { spent++ } })
    expect(first.posts).toHaveLength(50)
    expect(first.posts[0]).toEqual({ externalId: 'a0', type: 'video', text: 'Video a0', url: 'https://www.youtube.com/watch?v=a0', publishedAt: new Date('2024-01-01T10:00:00Z'), privacy: 'public' })
    const second = await adapter.postHistory(null, { channel, token: 'ya29.access', cursor: first.next!, spendCall: () => { spent++ } })
    expect(second).toMatchObject({ posts: [{ externalId: 'b0' }], next: null })
    expect(calls.slice(1).map(call => Object.fromEntries(call.url.searchParams))).toEqual([
      { part: 'snippet,contentDetails,status', playlistId: uploads, maxResults: '50' },
      { part: 'snippet,contentDetails,status', playlistId: uploads, maxResults: '50', pageToken: 'page-2' }])
    expect(reserved).toEqual([1, 1, 1])
    // The caller paid for the first request of each call.
    expect(spent).toBe(1)
  })

  it('says when a cursor is no longer good, and reads a channel without uploads as empty', async () => {
    const cursor = JSON.stringify({ playlist: uploads, page: 'old' })
    await expect(fakeGoogle([apiError(400, 'invalidPageToken')]).adapter.postHistory(null, { channel, token: 'ya29.access', cursor })).rejects.toBeInstanceOf(HistoryCursorExpired)
    const none = fakeGoogle([json({ items: [{ id: channel.externalId, contentDetails: { relatedPlaylists: { uploads } } }] }), apiError(404, 'playlistNotFound')])
    expect(await none.adapter.postHistory(null, { channel, token: 'ya29.access' })).toEqual({ posts: [], next: null })
    await expect(fakeGoogle([apiError(403, 'quotaExceeded')]).adapter.postHistory(null, { channel, token: 'ya29.access', cursor })).rejects.toBeInstanceOf(RateLimited)
  })

  it('reads the totals of fifty videos for one unit and leaves out the ones that are gone', async () => {
    const { adapter, calls, reserved } = fakeGoogle([json({ items: [
      { id: 'vid1', snippet: { title: 'Titolo nuovo' }, status: { privacyStatus: 'public' }, statistics: { viewCount: '900', likeCount: '12', commentCount: '3' } },
      { id: 'vid2', snippet: { title: 'Due' }, status: { privacyStatus: 'unlisted' }, statistics: { viewCount: '5' } }] })])
    expect(await adapter.postTotals(null, { channel, token: 'ya29.access', externalIds: ['vid1', 'vid2', 'gone'] })).toEqual([
      { externalId: 'vid1', values: { views: 900, likes: 12, comments: 3 }, unavailable: [], text: 'Titolo nuovo', privacy: 'public' },
      { externalId: 'vid2', values: { views: 5 }, unavailable: ['likes', 'comments'], text: 'Due', privacy: 'unlisted' }])
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ part: 'snippet,statistics,status', id: 'vid1,vid2,gone' })
    expect(reserved).toEqual([1])
  })
})

describe('YouTube read share', () => {
  const channel = { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }
  const reconcileInput = { attemptId: 'attempt-1', channel, token: 'ya29.access', content: 'desc', settings, since: new Date('2026-10-25T10:00:00Z'), excludeExternalIds: [] }
  const resetsAt = new Date('2030-01-02T08:00:00Z')
  const refused: ReserveUnits = async () => ({ reserved: false, resetsAt })
  const failing: ReserveUnits = async () => { throw new Error('permission denied for table youtube_app_quota_days') }
  // Every path that sends a request to Google, as the engine's callers use it.
  const paths = (adapter: YoutubeAdapter) => ({
    'connect (code exchange and channel discovery)': () => adapter.finishConnect(app, 'code-1'),
    'token refresh': () => adapter.refreshCredential(app, { accessToken: 'old', refreshToken: '1//refresh', expiresAt: new Date() }),
    'publish (upload session)': () => adapter.publish(app, input()),
    'publish with a thumbnail': () => adapter.publish(app, input({ media: [video, thumbnail] })),
    'token check': () => adapter.checkCredential(app, { channel, token: 'ya29.access' }),
    'reconcile (manual and automatic)': () => adapter.reconcile(app, reconcileInput),
    'post metrics': () => adapter.metrics(app, { channel, token: 'ya29.access', externalId: 'vid00000001' }),
    'account metrics': () => adapter.accountMetrics(app, { channel, token: 'ya29.access' }),
    'account activity': () => adapter.accountActivity(app, { channel, token: 'ya29.access' }),
    'older posts': () => adapter.postHistory(app, { channel, token: 'ya29.access' }),
    'totals of older posts': () => adapter.postTotals(app, { channel, token: 'ya29.access', externalIds: ['vid00000001'] }),
    'comments': () => adapter.responses(app, { channel, token: 'ya29.access', externalId: 'vid00000001' }),
    'reply': () => adapter.reply(app, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!' }),
    'engagement comment': () => adapter.comment(app, { channel, token: 'ya29.access', videoExternalId: 'vidOther001', text: 'Bel video!',
      publishedAfter: new Date('2030-01-01T00:00:00Z') }),
    'reply lookup': () => adapter.findReply(app, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!',
      since: new Date('2030-01-01T00:00:00Z'), excludeExternalIds: [] }),
  })

  it('reserves before every request: a unit for each Data API read, 50 for a reply or a thumbnail, none for the token endpoint or the upload', async () => {
    const connect = fakeGoogle([json({ access_token: 'ya29.access', expires_in: 3599, refresh_token: '1//refresh' }), json({ items: [] })])
    await connect.adapter.finishConnect(app, 'code-1')
    expect(connect.reserved).toEqual([0, 1])
    const publish = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' })])
    await publish.adapter.publish(app, input())
    expect(publish.reserved).toEqual([0, 0])
    expect(publish.checked).toEqual([])
    // The thumbnail's 50 units are checked before the upload starts, and reserved when it is sent.
    const withThumbnail = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' }), json({})])
    expect(await withThumbnail.adapter.publish(app, input({ media: [video, thumbnail] }))).toMatchObject({ kind: 'published' })
    expect(withThumbnail.checked).toEqual([50])
    expect(withThumbnail.reserved).toEqual([0, 0, 50])
    const reply = fakeGoogle([json({ id: 'Ug1.reply', snippet: { textDisplay: 'Grazie!', publishedAt: '2030-01-01T10:00:00Z' } })])
    expect(await reply.adapter.reply(app, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!' }))
      .toMatchObject({ kind: 'sent' })
    expect(reply.reserved).toEqual([50])
    // Both of reconcile's reads are paid for, not only the first.
    const reconcile = fakeGoogle([json({ items: [{ id: channel.externalId, contentDetails: { relatedPlaylists: { uploads: 'UUexampleChannel0000001a' } } }] }), json({ items: [] })])
    await reconcile.adapter.reconcile(app, reconcileInput)
    expect(reconcile.reserved).toEqual([1, 1])
  })

  it('sends nothing on any path when the share refuses the reservation', async () => {
    for (const name of Object.keys(paths(fakeGoogle([]).adapter)) as (keyof ReturnType<typeof paths>)[]) {
      const { adapter, calls } = fakeGoogle([], { redirectUri, reserve: refused })
      const outcome = await paths(adapter)[name]().then(value => ({ value }), (error: unknown) => ({ error }))
      expect(calls, name).toHaveLength(0)
      if ('error' in outcome) {
        expect(outcome.error, name).toBeInstanceOf(RateLimited)
        expect(outcome.error, name).toMatchObject({ scope: 'app', until: resetsAt })
      } else {
        // Writes report the refusal as not sent, never as uncertain.
        expect(outcome.value, name).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
      }
    }
  })

  it('sends nothing on any path when the reservation itself fails', async () => {
    for (const name of Object.keys(paths(fakeGoogle([]).adapter)) as (keyof ReturnType<typeof paths>)[]) {
      const { adapter, calls } = fakeGoogle([], { redirectUri, reserve: failing })
      const outcome = await paths(adapter)[name]().then(value => ({ value }), (error: unknown) => ({ error }))
      expect(calls, name).toHaveLength(0)
      if ('error' in outcome) {
        expect(outcome.error, name).toBeInstanceOf(GoogleError)
        expect(outcome.error, name).toMatchObject({ failure: { kind: 'unreachable' }, message: expect.stringContaining('not sent') })
      } else {
        expect(outcome.value, name).toMatchObject({ kind: 'failed', retryable: true, code: 'unreachable' })
      }
    }
  })

  it('fails a reply or a post with a thumbnail as rate_limited, sending nothing, when the share cannot take its 50 units', async () => {
    // 49 units left: reads still fit, a 50-unit write does not.
    let left = 49
    const reserve: ReserveUnits = async (units, options) => {
      if (units > left) return { reserved: false, resetsAt }
      if (!options?.check) left -= units
      return granted()
    }
    // Held back by the share, not refused by Google: a post waits for the share to start over (src/jobs/worker.ts); a reply counts it as a try (src/replies.ts).
    const reply = fakeGoogle([], { redirectUri, reserve })
    expect(await reply.adapter.reply(app, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!' }))
      .toEqual({ kind: 'failed', retryable: true, code: 'rate_limited', detail: expect.any(String), heldBack: true, retryAt: resetsAt })
    expect(reply.calls).toHaveLength(0)
    const post = fakeGoogle([], { redirectUri, reserve })
    expect(await post.adapter.publish(app, input({ media: [video, thumbnail] })))
      .toEqual({ kind: 'failed', retryable: true, code: 'rate_limited', detail: expect.any(String), heldBack: true, retryAt: resetsAt })
    expect(post.calls).toHaveLength(0)
    expect(left).toBe(49)
    // Google's own refusal of a sent request is a failure like any other: it counts.
    const google = fakeGoogle([apiError(429, 'rateLimitExceeded')], { redirectUri })
    const refused = await google.adapter.reply(app, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!' })
    expect(refused).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(refused).not.toHaveProperty('heldBack')
    const googlePost = fakeGoogle([apiError(403, 'quotaExceeded')], { redirectUri })
    const refusedPost = await googlePost.adapter.publish(app, input())
    expect(refusedPost).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(refusedPost).not.toHaveProperty('heldBack')
    // The share ran out during the upload: the video stands, the thumbnail is not sent.
    let checks = 0
    const late: ReserveUnits = async (units, options) => {
      if (options?.check) checks++
      return options?.check || units < 50 ? granted() : { reserved: false, resetsAt }
    }
    const upload = fakeGoogle([opened, json({ id: 'dQw4w9WgXcQ' })], { redirectUri, reserve: late })
    expect(await upload.adapter.publish(app, input({ media: [video, thumbnail] }))).toMatchObject({ kind: 'published', externalId: 'dQw4w9WgXcQ' })
    expect(checks).toBe(1)
    expect(upload.calls.map(call => call.url.pathname)).toEqual(['/upload/youtube/v3/videos', '/upload/youtube/v3/videos'])
  })

  it('keeps the comment pages read before the share refuses the next one, and asks the channel to wait', async () => {
    let left = 1
    const reserve: ReserveUnits = async units => units <= left ? (left -= units, granted()) : { reserved: false, resetsAt }
    const thread = { snippet: { topLevelComment: { id: 'Ug1', snippet: { textDisplay: 'Bello', publishedAt: '2030-01-01T10:00:00Z' } }, totalReplyCount: 0 } }
    const { adapter, calls } = fakeGoogle([json({ nextPageToken: 'page-2', items: [thread] })], { redirectUri, reserve })
    const limits: RateLimited[] = []
    const result = await adapter.responses(null, { channel, token: 'ya29.access', externalId: 'vid00000001', slowDown: limit => { limits.push(limit) } })
    expect(calls).toHaveLength(1)
    expect(result).toMatchObject({ kind: 'ok', responses: [{ externalId: 'Ug1' }] })
    expect(limits).toEqual([expect.objectContaining({ scope: 'app', until: resetsAt })])
  })

  it('starts no request whose day has less than the cut-off left by the time it would be sent, and gives its units back', async () => {
    // The reservation commits with 121 s of the day left; the process then stops for `pause` ms before it sends.
    const run = async (pause: number, units: 'read' | 'token') => {
      let elapsed = 0
      const stopwatch: Stopwatch = () => {
        const start = elapsed
        return () => elapsed - start
      }
      const refunded: number[] = []
      const reserve: ReserveUnits = async reservedUnits => {
        elapsed += pause
        return granted({ dayEndsInMs: (youtubeCutoffSeconds + 1) * 1000, resetsAt, onRefund: () => refunded.push(reservedUnits) })
      }
      const google = fakeGoogle([units === 'read' ? json({ items: [{ id: 'vid00000001', statistics: { viewCount: '1' } }] }) : json({ access_token: 'ya29.new', expires_in: 3599 })],
        { redirectUri, reserve, stopwatch })
      const outcome = await (units === 'read'
        ? google.adapter.metrics(app, { channel, token: 'ya29.access', externalId: 'vid00000001' })
        : google.adapter.refreshCredential(app, { accessToken: 'old', refreshToken: '1//refresh', expiresAt: new Date() })).catch((error: unknown) => error)
      return { outcome, calls: google.calls, refunded }
    }
    // Sent at once: 121 s left at the send.
    expect(await run(0, 'read')).toMatchObject({ outcome: { values: { views: 1 } }, refunded: [] })
    // Two seconds later 119 s are left, under the cut-off; past midnight none are. Refused as a used-up share is, nothing sent, the unit back.
    for (const pause of [2_000, 125_000]) {
      const late = await run(pause, 'read')
      expect(late.outcome, String(pause)).toBeInstanceOf(RateLimited)
      // What the day had left by the database's clock, carried on by the stopwatch: 119 s, then 4 s past its end (a held-back try then counts).
      expect(late.outcome, String(pause)).toMatchObject({ scope: 'app', until: resetsAt, untilInMs: (youtubeCutoffSeconds + 1) * 1000 - pause })
      expect(late.calls, String(pause)).toHaveLength(0)
      expect(late.refunded, String(pause)).toEqual([1])
    }
    // A request that takes no unit (the token endpoint) adds nothing to either day, so the cut-off does not hold it back.
    const token = await run(125_000, 'token')
    expect(token.outcome).toMatchObject({ accessToken: 'ya29.new' })
    expect(token.calls).toHaveLength(1)
  })

  it('keeps a read\'s units after any failure of a request that was made', async () => {
    const failed = (code: string) => () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) }) }
    const read = async (reply: Reply) => {
      const google = fakeGoogle([reply])
      const outcome = await google.adapter.metrics(app, { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
      return { outcome, refunded: google.refunded }
    }
    // The DNS lookup or a refused connection: nothing was created, but it can be a replay's error, so the unit stays counted.
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']) {
      expect(await read(failed(code)), code).toMatchObject({ outcome: { failure: { kind: 'unreachable' } }, refunded: [] })
    }
    // An unreachable host or network can also end a connection that already carried the request, and the connect timeout is a timeout: lost, kept.
    for (const code of ['EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']) {
      expect(await read(failed(code)), code).toMatchObject({ outcome: { failure: { kind: 'lost' } }, refunded: [] })
    }
    // Ambiguous: a timeout or a reset after the request may have been written, or any answer from Google. Kept.
    expect(await read(timeout)).toMatchObject({ outcome: { failure: { kind: 'lost' } }, refunded: [] })
    expect(await read(failed('ECONNRESET'))).toMatchObject({ outcome: { failure: { kind: 'lost' } }, refunded: [] })
    expect(await read(failed('UND_ERR_SOCKET'))).toMatchObject({ outcome: { failure: { kind: 'lost' } }, refunded: [] })
    expect(await read(apiError(500, 'backendError'))).toMatchObject({ outcome: { failure: { kind: 'http', status: 500 } }, refunded: [] })
    expect(await read(apiError(403, 'quotaExceeded'))).toMatchObject({ outcome: expect.any(RateLimited), refunded: [] })
  })

  // Node 24's fetch sends a GET again after HTTP 421: the error is then the new connection's, although the first one delivered the request.
  it('keeps the unit of a read that reached the server and was replayed into a refused connection', async () => {
    const received: string[] = []
    const server = createServer((request, response) => {
      received.push(request.method!)
      // Stops listening before the answer goes out, so the replay's connection is refused.
      server.close()
      response.writeHead(421, { connection: 'close' }).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    const refunded: number[] = []
    const adapter = new YoutubeAdapter({
      reserve: async units => granted({ onRefund: () => refunded.push(units) }),
      fetch: ((_: unknown, init?: RequestInit) => fetch(local, init)) as typeof fetch,
    })
    const outcome = await adapter.metrics(app, { channel, token: 'ya29.access', externalId: 'vid00000001' }).catch((error: unknown) => error)
    expect(received).toEqual(['GET'])
    expect(outcome).toMatchObject({ failure: { kind: 'unreachable' }, message: expect.stringContaining('ECONNREFUSED') })
    expect(refunded).toEqual([])
  })
  // Reviews at d5fad86 and 02f051f: no network error proves a write was not delivered (undici can send a POST again after HTTP 421).
  it('leaves a comment insert that failed with any network error uncertain, a refused connection or a failed lookup included', async () => {
    // As Node 24's fetch gives them: a TypeError whose cause carries the system or undici code.
    const failed = (code: string, syscall?: string) => () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code, syscall }) }) }
    const send = async (reply: Reply) => {
      const google = fakeGoogle([reply])
      const outcome = await google.adapter.reply(app, { channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!' })
      return { outcome, refunded: google.refunded }
    }
    for (const reply of [failed('EHOSTUNREACH', 'connect'), failed('ENETUNREACH', 'connect'), failed('ECONNRESET', 'read'), failed('UND_ERR_SOCKET'),
      failed('UND_ERR_CONNECT_TIMEOUT'), failed('ECONNREFUSED', 'connect'), failed('ENOTFOUND', 'getaddrinfo'), failed('EAI_AGAIN', 'getaddrinfo'), timeout]) {
      expect(await send(reply)).toEqual({ outcome: { kind: 'uncertain', code: 'response_lost', detail: expect.any(String) }, refunded: [] })
    }
  })

  describe('a reply\'s deadline', () => {
    afterEach(() => { vi.restoreAllMocks() })
    const created = json({ id: 'Ug1.reply', snippet: { textDisplay: 'Grazie!', publishedAt: '2030-01-01T10:00:00Z' } })
    const replyInput = (deadlineInMs: () => number) => ({ channel, token: 'ya29.access', postExternalId: 'vid00000001', targetExternalId: 'Ug1', text: 'Grazie!',
      deadlineInMs })

    // I1: the time left is read after the reservation, with nothing awaited between it and the request.
    it('sends nothing when the quota reservation returns after the deadline, gives the units back, and answers too_late', async () => {
      // The engine's clock at 59m45s after sendAt; the reservation takes 20 s.
      let clock = 59 * 60_000 + 45_000
      const refunded: number[] = []
      const reserve: ReserveUnits = async units => {
        clock += 20_000
        return granted({ onRefund: () => refunded.push(units) })
      }
      const google = fakeGoogle([created], { redirectUri, reserve })
      expect(await google.adapter.reply(app, replyInput(() => 60 * 60_000 - clock)))
        .toEqual({ kind: 'failed', retryable: false, code: 'too_late', detail: expect.stringContaining('not sent') })
      expect(google.calls).toHaveLength(0)
      expect(refunded).toEqual([50])
      // At exactly the deadline it is too late as well, as the claim says (src/replies.ts `replyDeadlineInMs`).
      const atDeadline = fakeGoogle([created], { redirectUri })
      expect(await atDeadline.adapter.reply(app, replyInput(() => 0))).toMatchObject({ kind: 'failed', code: 'too_late' })
      expect(atDeadline.calls).toHaveLength(0)
    })

    it('gives a request started 15 s before the deadline 15 s, not 30, and leaves one the deadline cut short uncertain', async () => {
      const timeouts = vi.spyOn(AbortSignal, 'timeout')
      const started = fakeGoogle([created], { redirectUri })
      expect(await started.adapter.reply(app, replyInput(() => 15_000))).toMatchObject({ kind: 'sent', externalId: 'Ug1.reply' })
      expect(timeouts.mock.calls).toEqual([[15_000]])
      // Far from the deadline, Google's own 30 s.
      await fakeGoogle([created], { redirectUri }).adapter.reply(app, replyInput(() => 40 * 60_000))
      expect(timeouts.mock.calls.at(-1)).toEqual([30_000])
      vi.restoreAllMocks()
      // A request Google does not answer: the real timer aborts it when the 50 ms left have passed, long before 30 s, and it may have arrived.
      const hanging = fakeGoogle([({ signal }) => new Promise<Response>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason as Error)))],
        { redirectUri })
      const before = performance.now()
      expect(await hanging.adapter.reply(app, replyInput(() => 50))).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
      expect(performance.now() - before).toBeLessThan(5_000)
    }, 10_000)
  })
})

describe('YouTube engagement comments', () => {
  const channel = { id: 'c1', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }
  const publishedAfter = new Date('2030-01-01T00:00:00Z')
  const fresh = json({ items: [{ id: 'vidOther001', snippet: { publishedAt: '2030-01-05T12:00:00Z' } }] })
  const commentInput = (overrides: Partial<Parameters<YoutubeAdapter['comment']>[1]> = {}) => ({ channel, token: 'ya29.access', videoExternalId: 'vidOther001',
    text: 'Bel video, grazie!', publishedAfter, ...overrides })

  it('reads the video\'s age, then inserts a new top-level comment with commentThreads.insert and no parentId', async () => {
    const { adapter, calls, reserved } = fakeGoogle([fresh, json({ id: 'UgThread1', snippet: { videoId: 'vidOther001',
      topLevelComment: { id: 'UgThread1', snippet: { textOriginal: 'Bel video, grazie!', publishedAt: '2030-01-06T10:00:00Z' } } } })])
    expect(await adapter.comment(app, commentInput()))
      .toEqual({ kind: 'sent', externalId: 'UgThread1', url: 'https://www.youtube.com/watch?v=vidOther001&lc=UgThread1' })
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual(['GET /youtube/v3/videos', 'POST /youtube/v3/commentThreads'])
    expect(calls[0]!.url.searchParams.get('id')).toBe('vidOther001')
    expect(calls[1]!.url.searchParams.get('part')).toBe('snippet')
    const body = JSON.parse(String(calls[1]!.body)) as { snippet: Record<string, unknown> }
    expect(body).toEqual({ snippet: { videoId: 'vidOther001', topLevelComment: { snippet: { textOriginal: 'Bel video, grazie!' } } } })
    expect(body.snippet).not.toHaveProperty('parentId')
    // One unit for the read, then the same 50-unit reservation as a reply's comments.insert.
    expect(reserved).toEqual([1, 50])
  })

  it('answers under the comment a link names (lc=) with comments.insert and its parentId', async () => {
    const { adapter, calls, reserved } = fakeGoogle([fresh, json({ id: 'UgParent1.r1', snippet: { textOriginal: 'Bel video, grazie!', publishedAt: '2030-01-06T10:00:00Z' } })])
    expect(await adapter.comment(app, commentInput({ parentExternalId: 'UgParent1' })))
      .toEqual({ kind: 'sent', externalId: 'UgParent1.r1', url: 'https://www.youtube.com/watch?v=vidOther001&lc=UgParent1.r1' })
    expect(calls[1]!.method).toBe('POST')
    expect(calls[1]!.url.href).toBe('https://www.googleapis.com/youtube/v3/comments?part=snippet')
    expect(JSON.parse(String(calls[1]!.body))).toEqual({ snippet: { parentId: 'UgParent1', textOriginal: 'Bel video, grazie!' } })
    expect(reserved).toEqual([1, 50])
  })

  it('sends nothing for a video published before the limit, or one it cannot see', async () => {
    const old = fakeGoogle([json({ items: [{ id: 'vidOther001', snippet: { publishedAt: '2029-12-31T23:59:59Z' } }] })])
    expect(await old.adapter.comment(app, commentInput())).toMatchObject({ kind: 'failed', retryable: false, code: 'target_too_old' })
    expect(old.calls).toHaveLength(1)
    expect(old.reserved).toEqual([1])
    const gone = fakeGoogle([json({ items: [] })])
    expect(await gone.adapter.comment(app, commentInput())).toMatchObject({ kind: 'failed', retryable: false, code: 'video_gone' })
    expect(gone.calls).toHaveLength(1)
  })

  it('names the video\'s own refusals and keeps a reply\'s others; a failed read is never uncertain', async () => {
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [apiError(403, 'commentsDisabled'), { kind: 'failed', retryable: false, code: 'comments_disabled' }],
      [apiError(404, 'videoNotFound'), { kind: 'failed', retryable: false, code: 'video_gone' }],
      [apiError(400, 'commentTextTooLong'), { kind: 'failed', retryable: false, code: 'text_too_long' }],
      [apiError(403, 'quotaExceeded'), { kind: 'failed', retryable: false, code: 'quota_exceeded' }],
      [apiError(403, 'forbidden'), { kind: 'failed', retryable: false, code: 'reply_not_allowed' }],
      [apiError(500, 'backendError'), { kind: 'uncertain', code: 'platform_error' }],
      [timeout, { kind: 'uncertain', code: 'response_lost' }],
    ]
    for (const [reply, expected] of cases) {
      const { adapter } = fakeGoogle([fresh, reply])
      expect(await adapter.comment(app, commentInput()), JSON.stringify(expected)).toMatchObject(expected)
    }
    const read = fakeGoogle([apiError(500, 'backendError')])
    expect(await read.adapter.comment(app, commentInput())).toMatchObject({ kind: 'failed', code: 'platform_error' })
    expect(read.calls).toHaveLength(1)
  })

  it('sends no write when the share cannot take its 50 units', async () => {
    let left = 49
    const reserve: ReserveUnits = async (units, options) => {
      if (units > left) return { reserved: false, resetsAt: new Date('2030-01-07T08:00:00Z') }
      if (!options?.check) left -= units
      return granted()
    }
    const { adapter, calls } = fakeGoogle([fresh], { redirectUri, reserve })
    expect(await adapter.comment(app, commentInput())).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited', heldBack: true })
    expect(calls.map(call => call.method)).toEqual(['GET'])
  })
})
