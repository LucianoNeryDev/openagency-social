import { describe, expect, it } from 'vitest'
import type { ChannelKind } from '../src/db/schema.js'
import { GoogleBusinessAdapter, googleBusinessScope } from '../src/platforms/google-business/adapter.js'
import { RateLimited, ReauthRequired, type MediaInfo, type PublishInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'

const app: ResolvedProviderApp = { id: 'gbp-test', platform: 'google_business', externalAppId: '1-a.apps.googleusercontent.com', secret: 'g-secret', settings: {} }
const redirectUri = 'https://dash-api.example.com/api/social/connect/google-business/callback'
const place = 'accounts/11/locations/22'
const channel = { id: 'c1', kind: 'google_location' as ChannelKind, externalId: place }
const token = 'ya29-token'
const post = `${place}/localPosts/33`

type Answer = (() => Response) | Error
const json = (body: unknown, status = 200) => () => Response.json(body, { status })
const refused = (status: number, reason = 'BOOM', message = 'boom') => json({ error: { code: status, message, status: 'X', details: [{ reason }] } }, status)

/** Answers the requests in order, and keeps each. */
function google(answers: Answer[], options: { redirectUri?: string } = { redirectUri }) {
  const calls: Array<{ request: string, query: Record<string, string>, headers: Record<string, string>, body: unknown }> = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ request: `${init?.method} ${url.host}${url.pathname}`, query: Object.fromEntries(url.searchParams), headers: init?.headers as Record<string, string>,
      body: init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init?.body ? JSON.parse(init.body as string) as unknown : undefined })
    const answer = answers.shift()
    if (!answer) throw new Error(`Unexpected request ${init?.method} ${url}`)
    if (answer instanceof Error) throw answer
    return answer()
  }) as typeof fetch
  return { calls, adapter: new GoogleBusinessAdapter({ fetch: fetcher, ...options }) }
}

const grant = json({ access_token: token, expires_in: 3_599, refresh_token: 'r1', scope: googleBusinessScope })
const input = (over: Partial<PublishInput> = {}): PublishInput => ({ attemptId: 'a1', channel, token, content: 'Pane di Natale', media: [], settings: {}, ...over })
const info = (over: Partial<MediaInfo> = {}): MediaInfo => ({ id: 'm1', mimeType: 'image/jpeg', sizeBytes: 50_000, width: 1_200, height: 900, ...over })

describe('Google Business Profile login', () => {
  it('asks for that permission alone, with a grant it can renew', () => {
    const url = new URL(google([]).adapter.authorizeUrl(app, 'state-value'))
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: app.externalAppId, redirect_uri: redirectUri, response_type: 'code', scope: googleBusinessScope,
      access_type: 'offline', prompt: 'consent', state: 'state-value' })
    expect(() => google([], {}).adapter.authorizeUrl(app, 's')).toThrow('not configured')
  })

  it('gives every place of every account once, with the address that tells two apart', async () => {
    const location = (id: string, title: string, address?: object) => ({ name: `locations/${id}`, title, ...(address ? { storefrontAddress: address } : {}) })
    const { adapter, calls } = google([grant, json({ accounts: [{ name: 'accounts/9' }, { name: 'accounts/11' }] }),
      json({ locations: [location('22', 'Forno', { addressLines: ['Via Roma 1'], locality: 'Bari' })], nextPageToken: 'more' }), json({ locations: [location('23', 'Forno')] }),
      json({ locations: [location('22', 'Forno'), location('24', 'Bar')] })])
    const connected = await adapter.finishConnect(app, 'code-1')
    expect(connected.map(({ externalId, name, detail }) => [externalId, name, detail])).toEqual([
      ['accounts/11/locations/22', 'Forno', 'Via Roma 1, Bari'], ['accounts/11/locations/23', 'Forno', undefined], ['accounts/9/locations/24', 'Bar', undefined]])
    expect(connected[0]).toMatchObject({ kind: 'google_location', token, refreshToken: 'r1', grantedScopes: [googleBusinessScope], access: { expiresAt: null } })
    expect(calls.map(call => call.request)).toEqual(['POST oauth2.googleapis.com/token', 'GET mybusinessaccountmanagement.googleapis.com/v1/accounts',
      ...['11', '11', '9'].map(id => `GET mybusinessbusinessinformation.googleapis.com/v1/accounts/${id}/locations`)])
    expect(calls[3]!.query.pageToken).toBe('more')
  })

  it('says when Google has not let the app in, and that a code was spent', async () => {
    await expect(google([grant, refused(403, 'SERVICE_DISABLED', 'API not enabled')]).adapter.finishConnect(app, 'c')).rejects.toMatchObject({ code: 'platform_access_missing', message: expect.stringContaining('API not enabled') as string })
    // No quota until the project is approved.
    await expect(google([grant, refused(429)]).adapter.finishConnect(app, 'c')).rejects.toBeInstanceOf(RateLimited)
    await expect(google([json({ error: 'invalid_grant' }, 400)]).adapter.finishConnect(app, 'c')).rejects.toMatchObject({ code: 'invalid_state' })
  })

  it('renews the token, and wants a new login once the grant is gone', async () => {
    const credential = { accessToken: 'old', refreshToken: 'r1', expiresAt: null }
    expect(await google([json({ access_token: 'new', expires_in: 3_599 })]).adapter.refreshCredential(app, credential)).toMatchObject({ accessToken: 'new' })
    await expect(google([json({ error: 'invalid_grant' }, 400)]).adapter.refreshCredential(app, credential)).rejects.toBeInstanceOf(ReauthRequired)
    const { adapter, calls } = google([json({ name: 'locations/22' })])
    await adapter.checkCredential(app, { channel, token })
    expect(calls[0]).toMatchObject({ request: 'GET mybusinessbusinessinformation.googleapis.com/v1/locations/22', query: { readMask: 'name' } })
    await expect(google([refused(401)]).adapter.checkCredential(app, { channel, token })).rejects.toBeInstanceOf(ReauthRequired)
  })
})

describe('posts on Google', () => {
  it('sends one with its photo and button', async () => {
    const { adapter, calls } = google([json({ name: post, state: 'PROCESSING', searchUrl: 'https://local.google.com/place?id=1' })])
    const photo = { ...mediaFile('m1', 'm1.jpg', 'image/jpeg'), publicUrl: 'https://dash-api.example.com/media/m1' }
    expect(await adapter.publish(app, input({ media: [photo], settings: { button: { type: 'learn_more', url: 'https://forno.it' } } })))
      .toEqual({ kind: 'published', externalId: post, url: 'https://local.google.com/place?id=1' })
    expect(calls).toMatchObject([{ request: `POST mybusiness.googleapis.com/v4/${place}/localPosts`, headers: { Authorization: `Bearer ${token}` }, body: {
      topicType: 'STANDARD', summary: 'Pane di Natale', callToAction: { actionType: 'LEARN_MORE', url: 'https://forno.it' }, media: [{ mediaFormat: 'PHOTO', sourceUrl: photo.publicUrl }] } }])
  })

  it('tells what was not posted from what may have been', async () => {
    for (const [answer, outcome] of [
      [json({ name: post, state: 'REJECTED' }), { kind: 'failed', code: 'rejected', retryable: false }],
      [refused(400), { kind: 'failed', code: 'rejected', retryable: false }],
      [refused(401), { kind: 'failed', code: 'auth', reauth: true }],
      [refused(403), { kind: 'failed', code: 'rejected', retryable: false }],
      [refused(403, 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'), { kind: 'failed', code: 'permission_missing' }],
      [refused(429), { kind: 'failed', code: 'rate_limited', retryable: true }],
      [refused(503), { kind: 'uncertain', code: 'platform_error' }],
      [new Error('reset'), { kind: 'uncertain', code: 'response_lost' }],
      [json({}), { kind: 'uncertain', code: 'unexpected_response' }],
    ] as const) {
      const once = google([answer])
      expect(await once.adapter.publish(app, input())).toMatchObject(outcome)
      expect(once.calls).toHaveLength(1)
    }
    const { adapter, calls } = google([])
    expect(await adapter.publish(app, input({ media: [mediaFile('m1', 'm1.jpg', 'image/jpeg')] }))).toMatchObject({ code: 'public_media_unavailable' })
    expect(calls).toEqual([])
  })

  it('finds one whose answer was lost, and never one that was refused', async () => {
    const since = new Date('2026-12-27T10:00:00Z')
    const look = (state: string) => google([json({ localPosts: [{ name: post, summary: 'Pane di Natale', createTime: '2026-12-27T10:00:05.123Z', state }] })]).adapter
      .reconcile(app, { attemptId: 'a1', channel, token, content: 'Pane di Natale', settings: {}, since, excludeExternalIds: [] })
    expect(await look('LIVE')).toEqual({ kind: 'published', externalId: post })
    expect(await look('REJECTED')).toEqual({ kind: 'not_found' })
  })

  it('changes and deletes its own posts', async () => {
    const { adapter, calls } = google([json({ name: post }), json({}), refused(404), refused(500)])
    const target = { channel, token, postExternalId: post }
    expect(await adapter.editPost(app, { ...target, content: 'Panettone' })).toEqual({ kind: 'done' })
    expect(await adapter.deletePost(app, target)).toEqual({ kind: 'done' })
    expect(await adapter.deletePost(app, target)).toMatchObject({ code: 'post_gone' })
    expect(await adapter.deletePost(app, target)).toMatchObject({ kind: 'failed', retryable: true })
    expect(await adapter.deletePost(app, { ...target, postExternalId: '../../accounts/1' })).toMatchObject({ code: 'post_gone' })
    expect(await google([refused(403)]).adapter.deletePost(app, target)).toMatchObject({ kind: 'failed', code: 'not_allowed', retryable: false })
    expect(await google([refused(403, 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')]).adapter.editPost(app, { ...target, content: 'x' })).toMatchObject({ code: 'missing_permission', permission: googleBusinessScope })
    expect(calls).toHaveLength(4)
    expect(calls[0]).toMatchObject({ request: `PATCH mybusiness.googleapis.com/v4/${post}`, query: { updateMask: 'summary' }, body: { summary: 'Panettone' } })
  })

  it('takes one photo of a size Google does, and a button that leads somewhere', () => {
    const { adapter } = google([])
    const check = (settings: Record<string, unknown>, media: MediaInfo[] = []) => () => adapter.validateSettings('google_location', settings, media)
    for (const settings of [{}, { format: 'update' }, { button: { type: 'call' } }, { button: { type: 'book', url: 'https://forno.it' } }]) expect(check(settings, [info()])).not.toThrow()
    for (const settings of [{ button: { type: 'book' } }, { button: { type: 'call', url: 'https://forno.it' } }, { button: { type: 'book', url: 'javascript:alert(1)' } }, { title: 'x' }]) {
      expect(check(settings)).toThrow(expect.objectContaining({ code: 'invalid_settings' }) as Error)
    }
    for (const [media, code] of [[[info(), info()], 'too_many_media'], [[info({ mimeType: 'video/mp4' })], 'unsupported_media'], [[info({ sizeBytes: 9_000 })], 'invalid_media_size'],
      [[info({ sizeBytes: 6_000_000 })], 'invalid_media_size'], [[info({ height: 200 })], 'image_too_small']] as const) {
      expect(check({}, [...media])).toThrow(expect.objectContaining({ code }) as Error)
    }
  })
})

describe('reviews', () => {
  const review = (over: object = {}) => ({ reviewId: 'AbC-1', reviewer: { displayName: 'Ada' }, starRating: 'FOUR', comment: 'Ottimo pane', createTime: '2026-12-20T10:00:00Z', ...over })
  const path = `mybusiness.googleapis.com/v4/${place}/reviews`

  it('are read with their stars and whether they have an answer', async () => {
    const { adapter, calls } = google([json({ averageRating: 4.5, reviews: [
      review({ reviewReplyUrl: 'https://business.google.com/r/1' }),
      review({ reviewId: 'b', starRating: 'ONE', comment: undefined, reviewer: { displayName: 'A Google user', isAnonymous: true }, reviewReplyUrl: 'https://evil.example/',
        reviewReply: { comment: 'Ci dispiace', updateTime: '2026-12-21T10:00:00Z' } }),
      { reviewId: '../x' }] })])
    expect(await adapter.mentions(app, { channel, token })).toEqual({ kind: 'ok', mentions: [
      { externalId: 'AbC-1', kind: 'review', authorName: 'Ada', authorHandle: null, text: 'Ottimo pane', url: 'https://business.google.com/r/1', publishedAt: new Date('2026-12-20T10:00:00Z'), rating: 4, answeredAt: null },
      { externalId: 'b', kind: 'review', authorName: null, authorHandle: null, text: '', url: null, publishedAt: new Date('2026-12-20T10:00:00Z'), rating: 1, answeredAt: new Date('2026-12-21T10:00:00Z') }] })
    expect(calls).toMatchObject([{ request: `GET ${path}` }])
    expect(calls[0]!.query).toEqual({ pageSize: '50' })
    expect(await google([refused(403)]).adapter.mentions(app, { channel, token })).toMatchObject({ kind: 'unavailable' })
    await expect(google([refused(429)]).adapter.mentions(app, { channel, token })).rejects.toBeInstanceOf(RateLimited)
  })

  const answer = { channel, token, mentionExternalId: 'AbC-1', text: 'Grazie, Ada!' }

  it('are answered once, never over an answer that is there', async () => {
    const { adapter, calls } = google([json(review()), json({ comment: 'Grazie, Ada!' })])
    expect(await adapter.answerMention(app, answer)).toEqual({ kind: 'sent', externalId: 'AbC-1/reply' })
    expect(calls).toMatchObject([{ request: `GET ${path}/AbC-1` }, { request: `PUT ${path}/AbC-1/reply`, body: { comment: 'Grazie, Ada!' } }])
    const there = google([json(review({ reviewReply: { comment: 'Già risposto' } }))])
    expect(await there.adapter.answerMention(app, answer)).toMatchObject({ kind: 'failed', code: 'already_answered', retryable: false })
    expect(there.calls).toHaveLength(1)
    expect(await google([refused(404)]).adapter.answerMention(app, answer)).toMatchObject({ code: 'comment_gone' })
    expect(await google([json(review()), refused(403, 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')]).adapter.answerMention(app, answer)).toMatchObject({ code: 'missing_permission', permission: googleBusinessScope })
    // Named as on the other platforms, when it is read and when it is written.
    for (const before of [[], [json(review())]]) {
      expect(await google([...before, refused(403)]).adapter.answerMention(app, answer)).toMatchObject({ kind: 'failed', code: 'reply_not_allowed', retryable: false })
      expect(await google([...before, refused(401)]).adapter.answerMention(app, answer)).toMatchObject({ kind: 'failed', code: 'channel_inactive', reauth: true })
    }
  })

  it('lose the answer given from here, and nothing else', async () => {
    const taking = { channel: answer.channel, token: answer.token, mentionExternalId: 'AbC-1', answerExternalId: 'AbC-1/reply' }
    const answered = json(review({ reviewReply: { comment: 'Grazie, Ada!' } }))
    const { adapter, calls } = google([answered, json({})])
    expect(await adapter.deleteMentionAnswer(app, taking)).toEqual({ kind: 'done' })
    expect(calls).toMatchObject([{ request: `GET ${path}/AbC-1` }, { request: `DELETE ${path}/AbC-1/reply` }])
    // Already gone: nothing is asked. A lost answer is looked into.
    const gone = google([json(review())])
    expect(await gone.adapter.deleteMentionAnswer(app, taking)).toEqual({ kind: 'done' })
    expect(gone.calls).toHaveLength(1)
    expect(await google([json(review({ reviewReply: { comment: 'x' } })), new Error('reset'), json(review())]).adapter.deleteMentionAnswer(app, taking)).toEqual({ kind: 'done' })
    expect(await google([json(review({ reviewReply: { comment: 'x' } })), new Error('reset'), json(review({ reviewReply: { comment: 'x' } }))]).adapter.deleteMentionAnswer(app, taking))
      .toMatchObject({ kind: 'failed', retryable: true })
    expect(await google([refused(404)]).adapter.deleteMentionAnswer(app, taking)).toMatchObject({ code: 'comment_gone' })
    expect(await google([json(review({ reviewReply: { comment: 'x' } })), refused(403)]).adapter.deleteMentionAnswer(app, taking)).toMatchObject({ code: 'not_allowed', retryable: false })
    expect(await google([]).adapter.deleteMentionAnswer(app, { ...taking, mentionExternalId: '../x' })).toMatchObject({ code: 'not_supported' })
  })

  it('are read again when the answer got lost, and stay in doubt without it', async () => {
    expect(await google([json(review()), refused(503), json(review({ reviewReply: { comment: 'Grazie, Ada!' } }))]).adapter.answerMention(app, answer)).toMatchObject({ kind: 'sent' })
    expect(await google([json(review()), new Error('reset'), json(review())]).adapter.answerMention(app, answer)).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await google([json(review()), new Error('reset'), refused(500)]).adapter.answerMention(app, answer)).toMatchObject({ kind: 'uncertain' })
  })
})
