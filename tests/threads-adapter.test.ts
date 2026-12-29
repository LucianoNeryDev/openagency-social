import { describe, expect, it, vi } from 'vitest'
import type { ChannelKind } from '../src/db/schema.js'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { ThreadsAdapter, withBrowser } from '../src/platforms/threads/adapter.js'
import { threadsLength } from '../src/platforms/threads/length.js'
import { PostGone, RateLimited, ReauthRequired, type FindReplyInput, type MediaInfo, type PublishInput, type ReplyInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { mediaFile } from './fixtures/media.js'

const app: ResolvedProviderApp = { id: 'threads-test', platform: 'threads', externalAppId: '3000000000000001', secret: 'th-secret', settings: {} }
const redirectUri = 'https://dash-api.example.com/api/social/connect/threads/callback'
const user = '26000000000000001'
const channel = { id: 'c1', kind: 'threads_profile' as ChannelKind, externalId: user }
const token = 'THAA-token'

type Answer = (() => Response) | Error
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const refused = (code: number, message = 'boom', status = 400, extra: object = {}) => json({ error: { message, code, ...extra } }, status)
const ready = json({ status: 'FINISHED' })

/** Answers the requests in order, and keeps each as `METHOD path` with its parameters. */
function threads(answers: Answer[], options: { redirectUri?: string } = { redirectUri }) {
  const calls: Array<{ request: string, url: URL, form: Record<string, string> }> = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ request: `${init?.method ?? 'GET'} ${url.pathname}`, url, form: init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : {} })
    const answer = answers.shift()
    if (!answer) throw new Error(`Unexpected request ${init?.method} ${url}`)
    if (answer instanceof Error) throw answer
    return answer()
  }) as typeof fetch
  return { calls, adapter: new ThreadsAdapter({ fetch: fetcher, containerPoll: { intervalMs: 1, attempts: 3 }, ...options }) }
}

const image = (id: string) => ({ ...mediaFile(id, `${id}.jpg`, 'image/jpeg'), publicUrl: `https://dash-api.example.com/media/${id}` })
const video = (id: string) => ({ ...mediaFile(id, `${id}.mp4`, 'video/mp4'), publicUrl: `https://dash-api.example.com/media/${id}` })
const post = (over: Partial<PublishInput> = {}): PublishInput => ({ attemptId: 'a1', channel, token, content: 'Buongiorno', media: [], settings: {}, ...over })
const reply = (over: Partial<ReplyInput> = {}): ReplyInput => ({ channel, token, postExternalId: '100', targetExternalId: '200', text: 'Grazie!', ...over })
const info = (mimeType: string, over: Partial<MediaInfo> = {}): MediaInfo => ({ id: mimeType, mimeType, sizeBytes: 1_000, width: null, height: null, ...over })

describe('Threads login', () => {
  it('asks for every permission, and connects the profile with a 60-day token', async () => {
    const url = new URL(threads([]).adapter.authorizeUrl(app, 'state-value'))
    expect(url.origin + url.pathname).toBe('https://threads.com/oauth/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: app.externalAppId, redirect_uri: redirectUri, response_type: 'code', state: 'state-value',
      scope: 'threads_basic,threads_content_publish,threads_read_replies,threads_manage_replies,threads_manage_insights,threads_delete,threads_manage_mentions' })
    expect(() => threads([], {}).adapter.authorizeUrl(app, 's')).toThrow('not configured')

    const { adapter, calls } = threads([json({ access_token: 'short', user_id: 1 }), json({ access_token: 'long', expires_in: 5_183_944 }), json({ id: user, username: 'bottega' }),
      json({ data: { is_valid: true, expires_at: 1_803_000_000, data_access_expires_at: 1_805_000_000, scopes: ['threads_basic', 'threads_manage_replies'] } })])
    const [account] = await adapter.finishConnect(app, 'code-1')
    expect(account).toMatchObject({ kind: 'threads_profile', externalId: user, name: '@bottega', token: 'long', grantedScopes: ['threads_basic', 'threads_manage_replies'],
      access: { expiresAt: null, dataAccessExpiresAt: new Date(1_805_000_000_000) } })
    expect(account!.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 59 * 86_400_000)
    expect(calls.map(call => call.url.origin + call.url.pathname)).toEqual(['https://graph.threads.com/oauth/access_token', 'https://graph.threads.com/access_token', 'https://graph.threads.com/v1.0/me',
      'https://graph.threads.com/v1.0/debug_token'])
    expect(calls[0]!.form).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', redirect_uri: redirectUri })
  })

  it('refuses a spent code, and wants a new login once the token is gone', async () => {
    await expect(threads([json({ error_type: 'OAuthException', code: 400, error_message: 'used' }, 400)]).adapter.finishConnect(app, 'x')).rejects.toMatchObject({ code: 'invalid_state' })
    const credential = { accessToken: 'old', expiresAt: new Date() }
    expect(await threads([json({ access_token: 'new', expires_in: 5_184_000 })]).adapter.refreshCredential(app, credential)).toMatchObject({ accessToken: 'new' })
    await expect(threads([refused(190)]).adapter.refreshCredential(app, credential)).rejects.toBeInstanceOf(ReauthRequired)
    // The daily check: the token works, and how long its permissions last if Threads says.
    expect(await threads([json({ id: user }), json({ data: { data_access_expires_at: 1_805_000_000 } })]).adapter.checkCredential(app, { channel, token })).toEqual({ expiresAt: null, dataAccessExpiresAt: new Date(1_805_000_000_000) })
    expect(await threads([json({ id: user }), refused(100)]).adapter.checkCredential(app, { channel, token })).toBeUndefined()
    await expect(threads([refused(190)]).adapter.checkCredential(app, { channel, token })).rejects.toBeInstanceOf(ReauthRequired)
    await expect(threads([refused(1, 'x', 500)]).adapter.refreshCredential(app, credential)).rejects.not.toBeInstanceOf(ReauthRequired)
  })
})

describe('Threads posts', () => {
  it('publishes a text once its container is ready', async () => {
    const beforeVisible = vi.fn(async () => undefined)
    const { adapter, calls } = threads([json({ id: '10' }), json({ status: 'IN_PROGRESS' }), ready, json({ id: '100' }), json({ permalink: 'https://www.threads.com/@bottega/post/abc' })])
    expect(await adapter.publish(app, post({ beforeVisible }))).toEqual({ kind: 'published', externalId: '100', url: 'https://www.threads.com/@bottega/post/abc' })
    expect(calls.map(call => call.request)).toEqual([`POST /v1.0/${user}/threads`, 'GET /v1.0/10', 'GET /v1.0/10', `POST /v1.0/${user}/threads_publish`, 'GET /v1.0/100'])
    expect(calls[0]!.form).toEqual({ media_type: 'TEXT', text: 'Buongiorno' })
    expect(calls[3]!.form).toEqual({ creation_id: '10' })
    expect(beforeVisible).toHaveBeenCalledOnce()
  })

  it('publishes one image or video, and several as a carousel', async () => {
    const one = threads([json({ id: '10' }), ready, json({ id: '100' }), json({})])
    expect(await one.adapter.publish(app, post({ media: [video('v')] }))).toEqual({ kind: 'published', externalId: '100' })
    expect(one.calls[0]!.form).toEqual({ media_type: 'VIDEO', video_url: 'https://dash-api.example.com/media/v', text: 'Buongiorno' })

    const { adapter, calls } = threads([json({ id: '1' }), json({ id: '2' }), ready, ready, json({ id: '10' }), ready, json({ id: '100' }), json({})])
    expect((await adapter.publish(app, post({ media: [{ ...image('i'), description: 'Il banco' }, video('v')] }))).kind).toBe('published')
    expect(calls[0]!.form).toEqual({ media_type: 'IMAGE', image_url: 'https://dash-api.example.com/media/i', alt_text: 'Il banco', is_carousel_item: 'true' })
    expect(calls[4]!.form).toEqual({ media_type: 'CAROUSEL', children: '1,2', text: 'Buongiorno' })
  })

  it('asks with a poll under a text, and nowhere else', async () => {
    const { adapter, calls } = threads([json({ id: '10' }), ready, json({ id: '100' }), json({})])
    expect((await adapter.publish(app, post({ content: 'Quale torta domani?', settings: { poll: [' Pasticciotto ', 'Crostata', 'Sacher'], replyAudience: 'followers' } }))).kind).toBe('published')
    expect(calls[0]!.form).toMatchObject({ media_type: 'TEXT', text: 'Quale torta domani?', reply_control: 'followers_only' })
    expect(JSON.parse(calls[0]!.form.poll_attachment!)).toEqual({ option_a: 'Pasticciotto', option_b: 'Crostata', option_c: 'Sacher' })
    const check = (settings: Record<string, unknown>, media: MediaInfo[] = [], content = 'Quale?') => () => adapter.validateSettings('threads_profile', settings, media, content)
    expect(check({ poll: ['a'.repeat(25), 'b', 'c', 'd'] })).not.toThrow()
    for (const poll of [['a'], ['a', 'b', 'c', 'd', 'e'], ['a', ' '], ['a', 'b'.repeat(26)], ['Sì', 'sì'], ['a', '👋'.repeat(7)], 'a,b']) expect(check({ poll }), JSON.stringify(poll)).toThrow('2 to 4 different answers')
    expect(check({ poll: ['a', 'b'] }, [info('image/jpeg')])).toThrow('no images')
    expect(check({ poll: ['a', 'b'], format: 'thread' }, [], 'Uno\n---\nDue')).toThrow('no poll')
    expect(check({ poll: ['a', 'b'] }, [], ' ')).toThrow('needs the text')
    expect(adapter.limits()).toMatchObject({ poll: { minOptions: 2, maxOptions: 4, optionMaxLength: 25 }, labels: ['aiGenerated'] })
  })

  it('refuses more than five different links before the post is made', () => {
    const { adapter } = threads([])
    const check = (content: string, settings: Record<string, unknown> = {}) => () => adapter.validateSettings('threads_profile', settings, [], content)
    const five = 'a.it https://b.it www.c.it d.it/menu e.it'
    // The same address again is one link, with or without its ending slash.
    for (const text of [five, `${five} a.it https://b.it/`]) expect(check(text)).not.toThrow()
    expect(check(`${five} f.it`)).toThrow('The text has 6 links; Threads takes 5')
    expect(check('Ciao', { firstComment: `${five} f.it` })).toThrow('The first comment has 6 links')
    expect(check(`Uno a.it\n---\n${five} f.it`, { format: 'thread' })).toThrow('Post 2 of the thread has 6 links')
    expect(check(`${five}\n---\nf.it g.it`, { format: 'thread' })).not.toThrow()
  })

  it('labels what was made with AI: a carousel once, a thread on every post', async () => {
    const { adapter, calls } = threads([json({ id: '1' }), json({ id: '2' }), ready, ready, json({ id: '10' }), ready, json({ id: '100' }), json({}), json({ id: '11' }), ready, json({ id: '101' })])
    expect((await adapter.publish(app, post({ media: [image('i'), image('j')], settings: { aiGenerated: true } }))).kind).toBe('published')
    expect(calls.slice(0, 2).some(call => 'is_made_with_ai' in call.form)).toBe(false)
    expect(calls[4]!.form).toMatchObject({ media_type: 'CAROUSEL', is_made_with_ai: 'true' })
    await adapter.threadPost(app, { channel, token, afterExternalId: '100', text: 'Due', aiGenerated: true })
    expect(calls[8]!.form).toEqual({ media_type: 'TEXT', text: 'Due', reply_to_id: '100', is_made_with_ai: 'true' })
    expect(() => adapter.validateSettings('threads_profile', { paidPartnership: true }, [], 'Ciao')).toThrow('poll and aiGenerated')
  })

  it('says who can reply and the topic on the container that is published', async () => {
    const { adapter, calls } = threads([json({ id: '1' }), json({ id: '2' }), json({ status: 'FINISHED' }), json({ status: 'FINISHED' }), json({ id: '10' }), json({ status: 'FINISHED' }), json({ id: '100' }), json({})])
    expect((await adapter.publish(app, post({ media: [image('i'), image('j')], settings: { replyAudience: 'followers', topic: ' Pane fresco ' } }))).kind).toBe('published')
    const [first, , , , whole] = calls
    expect(first!.form).not.toHaveProperty('reply_control')
    expect(first!.form).not.toHaveProperty('topic_tag')
    expect(whole!.form).toMatchObject({ media_type: 'CAROUSEL', reply_control: 'followers_only', topic_tag: 'Pane fresco' })
    const check = (settings: Record<string, unknown>) => () => adapter.validateSettings('threads_profile', settings, [], 'Ciao')
    expect(check({ replyAudience: 'mentioned', topic: 'è'.repeat(50) })).not.toThrow()
    expect(check({ replyAudience: 'nobody' })).toThrow('mentioned, following, followers')
    for (const topic of ['', 'a'.repeat(51), 'S.p.A.', 'Pane & vino']) expect(check({ topic })).toThrow('topic is 1 to 50')
    expect(adapter.limits()).toMatchObject({ replyAudiences: ['mentioned', 'following', 'followers'], topicMaxLength: 50 })
  })

  it('fails for sure before the publishing request, and is uncertain only about that one', async () => {
    const outcome = async (answers: Answer[]) => {
      const { adapter, calls } = threads(answers)
      const result = await adapter.publish(app, post({ media: [video('v')] }))
      return { ...result, published: calls.some(call => call.request.endsWith('threads_publish')) }
    }
    expect(await outcome([new Error('reset')])).toMatchObject({ kind: 'failed', retryable: true, published: false })
    expect(await outcome([json({ id: '10' }), json({ status: 'ERROR', error_message: 'FAILED_DOWNLOADING_VIDEO' })])).toMatchObject({ kind: 'failed', retryable: true, code: 'media_download_failed', published: false })
    expect(await outcome([json({ id: '10' }), json({ status: 'ERROR', error_message: 'INVALID_DURATION' })])).toMatchObject({ kind: 'failed', retryable: false, code: 'container_error', published: false })
    expect(await outcome([json({ id: '10' }), ...Array.from({ length: 3 }, () => json({ status: 'IN_PROGRESS' }))])).toMatchObject({ kind: 'failed', code: 'container_timeout', published: false })
    expect(await outcome([json({ id: '10' }), ready, new Error('reset')])).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await outcome([json({ id: '10' }), ready, refused(190)])).toMatchObject({ kind: 'failed', reauth: true })
    // Without its public address a file cannot be fetched.
    expect(await threads([]).adapter.publish(app, post({ media: [mediaFile('x', 'x.jpg', 'image/jpeg')] }))).toMatchObject({ code: 'public_media_unavailable' })
  })

  it('publishes only the first post of a thread, and the others as replies one after the other', async () => {
    const thread = { content: 'Uno\n---\nDue\n---\nTre', settings: { format: 'thread' } }
    const { adapter, calls } = threads([json({ id: '10' }), ready, json({ id: '100' }), json({}), json({ id: '11' }), ready, json({ id: '101' })])
    expect(await adapter.publish(app, post(thread))).toMatchObject({ kind: 'published', externalId: '100' })
    expect(calls[0]!.form).toMatchObject({ text: 'Uno' })
    expect(await adapter.threadPost(app, { channel, token, afterExternalId: '100', text: 'Due' })).toEqual({ kind: 'sent', externalId: '101' })
    expect(calls[4]!.form).toEqual({ media_type: 'TEXT', text: 'Due', reply_to_id: '100' })
    // Read back by what its own post says.
    const listed = json({ data: [{ id: '100', text: 'Uno', timestamp: '2026-12-26T10:00:05+0000' }] })
    expect(await threads([listed]).adapter.reconcile(app, { attemptId: 'a1', channel, token, ...thread, since: new Date('2026-12-26T10:00:00Z'), excludeExternalIds: [] }))
      .toMatchObject({ kind: 'published', externalId: '100' })
  })

  it('finds an uncertain post by its text', async () => {
    const since = new Date('2026-12-26T10:00:00Z')
    const listed = json({ data: [{ id: '101', text: 'Buongiorno', timestamp: '2026-12-26T10:00:05+0000', permalink: 'https://www.threads.com/p' }, { id: '99', text: 'Buongiorno', timestamp: '2026-12-25T10:00:00+0000' }] })
    const input = { attemptId: 'a1', channel, token, content: 'Buongiorno', settings: {}, since, excludeExternalIds: [] }
    expect(await threads([listed]).adapter.reconcile(app, input)).toEqual({ kind: 'published', externalId: '101', url: 'https://www.threads.com/p' })
    expect(await threads([listed]).adapter.reconcile(app, { ...input, excludeExternalIds: ['101'] })).toEqual({ kind: 'not_found' })
  })

  it('counts an emoji as Threads does, and checks settings and media', () => {
    expect(threadsLength('Ciao 👋')).toBe(9)
    const { adapter } = threads([])
    const check = (content: string, media: MediaInfo[] = [], settings = {}) => () => adapter.validateSettings('threads_profile', settings, media, content)
    expect(check('a'.repeat(500))).not.toThrow()
    expect(check(`${'a'.repeat(497)}👋`)).toThrow('too long')
    expect(check('x', [], { firstComment: 'b'.repeat(501) })).toThrow('too long')
    expect(check('x', [], { firstComment: 'b'.repeat(500) })).not.toThrow()
    // The channel says so to whoever writes one.
    expect(adapter.limits().firstCommentMaxLength).toBe(500)
    expect(check('x', [], { format: 'thread' })).toThrow('2 to 25')
    expect(check(`Uno\n---\n${'b'.repeat(501)}`, [], { format: 'thread' })).toThrow('Post 2 of the thread is too long')
    expect(check(`${'a'.repeat(500)}\n---\n${'b'.repeat(500)}`, [], { format: 'thread', replyAudience: 'followers', topic: 'Pane' })).not.toThrow()
    expect(check('Uno\n---\nDue', [], { format: 'thread', firstComment: 'Ciao' })).toThrow('no first comment')
    expect(check('x', [info('image/gif')])).toThrow('JPEG or PNG')
    expect(check('x', [info('image/png', { width: 2_000, height: 100 })])).toThrow('ten times')
    expect(check('x', [info('video/mp4', { durationMs: 6 * 60_000, videoCodec: 'avc1' })])).toThrow('5 minutes')
    expect(check('x', Array.from({ length: 11 }, () => info('image/png')))).toThrow('at most 10')
  })

  it('reads the account\'s own count of the last day', async () => {
    const { adapter } = threads([json({ data: [{ quota_usage: 250, config: { quota_total: 250, quota_duration: 86_400 } }] })])
    expect(await adapter.publishingQuota(app, { channel, token })).toEqual({ used: 250, total: 250, windowSeconds: 86_400, code: 'threads_publishing_limit' })
    expect(await threads([refused(10)]).adapter.publishingQuota(app, { channel, token })).toBeNull()
  })

  it('deletes a post', async () => {
    const input = { channel, token, postExternalId: '100' }
    const { adapter, calls } = threads([json({ success: true, deleted_id: '100' })])
    expect(await adapter.deletePost(app, input)).toEqual({ kind: 'done' })
    expect(calls[0]!.request).toBe('DELETE /v1.0/100')
    // Deleted on Threads before: gone only when the profile's posts can be read and this one cannot.
    const missing = refused(100, 'gone', 400, { error_subcode: 33 })
    const looked = threads([missing, json({ data: [] }), missing])
    expect(await looked.adapter.deletePost(app, input)).toEqual({ kind: 'done' })
    expect(looked.calls.map(call => call.request)).toEqual(['DELETE /v1.0/100', `GET /v1.0/${user}/threads`, 'GET /v1.0/100'])
    expect(await threads([missing, json({ data: [] }), json({ id: '100' })]).adapter.deletePost(app, input)).toMatchObject({ kind: 'failed', code: 'post_gone' })
    expect(await threads([missing, refused(190)]).adapter.deletePost(app, input)).toMatchObject({ kind: 'failed', code: 'post_gone' })
    expect(await threads([refused(10, 'needs threads_delete')]).adapter.deletePost(app, input)).toMatchObject({ code: 'missing_permission', permission: 'threads_delete' })
  })

  it('deletes a thread from its last post, and stops at the first refusal', async () => {
    const input = { channel, token, postExternalId: '100', threadExternalIds: ['101', '102'] }
    const done = json({ success: true })
    // One already gone is no reason to stop.
    const { adapter, calls } = threads([done, refused(100, 'gone', 400, { error_subcode: 33 }), done])
    expect(await adapter.deletePost(app, input)).toEqual({ kind: 'done' })
    expect(calls.map(call => call.request)).toEqual(['DELETE /v1.0/102', 'DELETE /v1.0/101', 'DELETE /v1.0/100'])
    const limited = threads([done, refused(4)])
    expect(await limited.adapter.deletePost(app, input)).toMatchObject({ kind: 'failed', code: 'rate_limited' })
    expect(limited.calls).toHaveLength(2)
  })
})

describe('Threads replies', () => {
  const listed = (replies: object[], next = false) => json({ data: replies, paging: { cursors: { after: 'c2' }, ...(next ? { next: 'https://graph.threads.com/next' } : {}) } })
  const at = (seconds: number) => new Date(Date.parse('2026-12-26T10:00:00Z') + seconds * 1000).toISOString()

  it('reads every depth, and tells whose they are', async () => {
    const { adapter, calls } = threads([listed([
      { id: '201', text: 'Grazie!', username: 'bottega', timestamp: at(60), is_reply_owned_by_me: true, replied_to: { id: '200' }, permalink: 'https://www.threads.com/r' },
      { id: '200', text: 'Bello', username: 'anna', timestamp: at(0), is_reply_owned_by_me: false, replied_to: { id: '100' } },
    ])])
    const result = await adapter.responses(app, { channel, token, externalId: '100' })
    expect(result).toMatchObject({ kind: 'ok', responses: [
      { externalId: '201', parentExternalId: '200', authorHandle: 'bottega', fromChannel: true, url: 'https://www.threads.com/r' },
      { externalId: '200', parentExternalId: null, authorHandle: 'anna', fromChannel: false, likeCount: null },
    ] })
    expect(calls[0]!.request).toBe('GET /v1.0/100/conversation')
    expect(await threads([refused(10)]).adapter.responses(app, { channel, token, externalId: '100' })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('threads_read_replies') as string })
    await expect(threads([refused(4)]).adapter.responses(app, { channel, token, externalId: '100' })).rejects.toBeInstanceOf(RateLimited)
  })

  it('answers under the reply itself, in two steps of which only the second is seen', async () => {
    const { adapter, calls } = threads([json({ id: '10' }), ready, json({ id: '300' })])
    expect(await adapter.reply(app, reply())).toEqual({ kind: 'sent', externalId: '300' })
    expect(calls[0]!.form).toEqual({ media_type: 'TEXT', text: 'Grazie!', reply_to_id: '200' })
    expect(calls[2]!.request).toBe(`POST /v1.0/${user}/threads_publish`)
    // A first comment answers the post.
    const first = threads([json({ id: '10' }), ready, json({ id: '300' })])
    await first.adapter.firstComment(app, { channel, token, postExternalId: '100', text: 'Link qui' })
    expect(first.calls[0]!.form).toMatchObject({ reply_to_id: '100' })
  })

  it('is uncertain only when the second step got no answer', async () => {
    const outcome = (answers: Answer[], over: Partial<ReplyInput> = {}) => threads(answers).adapter.reply(app, reply(over))
    expect(await outcome([new Error('reset')])).toMatchObject({ kind: 'failed', retryable: true })
    expect(await outcome([refused(100, 'gone', 400, { error_subcode: 33 })])).toMatchObject({ kind: 'failed', retryable: false, code: 'comment_gone' })
    expect(await outcome([refused(10, 'needs threads_manage_replies')])).toMatchObject({ code: 'missing_permission', permission: 'threads_manage_replies' })
    expect(await outcome([json({ id: '10' }), ready, new Error('reset')])).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    // The deadline passed while the container was being made: nothing is published.
    let left = 2
    expect(await outcome([json({ id: '10' }), ready], { deadlineInMs: () => --left > 0 ? 60_000 : 0 })).toMatchObject({ kind: 'failed', retryable: false, code: 'too_late' })
  })

  it('looks for an uncertain reply under the one it answers, back to when it was sent', async () => {
    const input: FindReplyInput = { channel, token, postExternalId: '100', targetExternalId: '200', text: 'Grazie!', since: new Date(at(0)), excludeExternalIds: [] }
    const own = { id: '300', text: 'Grazie!', timestamp: at(5), is_reply_owned_by_me: true }
    const old = { id: '1', text: 'x', timestamp: at(-60), is_reply_owned_by_me: false, replied_to: { id: '100' } }
    expect(await threads([listed([{ ...own, replied_to: { id: '200' } }, old], true)]).adapter.findReply(app, input)).toEqual({ kind: 'found', externalId: '300' })
    expect(await threads([listed([{ ...own, replied_to: { id: '201' } }, old], true)]).adapter.findReply(app, input)).toEqual({ kind: 'not_found' })
    // Never read back that far: not finding it proves nothing.
    const busy = listed([{ ...old, timestamp: at(90) }], true)
    expect(await threads(Array.from({ length: 10 }, () => busy)).adapter.findReply(app, input)).toMatchObject({ kind: 'ambiguous' })
  })

  it('hides a reply and deletes its own', async () => {
    const { adapter, calls } = threads([json({ success: true }), json({ success: true })])
    expect(await adapter.hideComment(app, { channel, token, commentExternalId: '200', hidden: true })).toEqual({ kind: 'done' })
    expect(calls[0]).toMatchObject({ request: 'POST /v1.0/200/manage_reply', form: { hide: 'true' } })
    expect(await adapter.deleteReply(app, { channel, token, replyExternalId: '300' })).toEqual({ kind: 'done' })
  })
})

describe('Threads mentions', () => {
  const named = { ...channel, handle: 'Bottega' }
  const item = (id: string, over: object = {}) => ({ id, text: `@bottega ${id}`, username: 'anna', permalink: `https://www.threads.com/@anna/post/${id}`, timestamp: '2026-12-27T10:00:00+0000', media_type: 'TEXT_POST', ...over })

  it('reads who names the profile, without its own posts, reposts and what has no date', async () => {
    const { adapter, calls } = threads([json({ data: [item('1'), item('2', { username: 'bottega' }), item('3', { media_type: 'REPOST_FACADE' }), item('4', { timestamp: null }),
      { id: '5', media_type: 'IMAGE', permalink: 'javascript:alert(1)', timestamp: '2026-12-27T11:00:00+0000' }], paging: { cursors: { after: 'x' } } })])
    expect(await adapter.mentions(app, { channel: named, token })).toEqual({ kind: 'ok', mentions: [
      { externalId: '1', kind: 'mention', authorName: null, authorHandle: 'anna', text: '@bottega 1', url: 'https://www.threads.com/@anna/post/1', publishedAt: new Date('2026-12-27T10:00:00Z') },
      { externalId: '5', kind: 'mention', authorName: null, authorHandle: null, text: '', url: null, publishedAt: new Date('2026-12-27T11:00:00Z') }] })
    expect(calls.map(call => call.request)).toEqual([`GET /v1.0/${user}/mentions`])
    expect(calls[0]!.url.searchParams.get('limit')).toBe('50')
  })

  it('names the permission that is missing, and leaves a lost login and a limit to the reader', async () => {
    const refusedBy = (code: number) => threads([refused(code)]).adapter.mentions(app, { channel: named, token })
    expect(await refusedBy(10)).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('threads_manage_mentions') })
    await expect(refusedBy(190)).rejects.toBeInstanceOf(ReauthRequired)
    await expect(refusedBy(4)).rejects.toBeInstanceOf(RateLimited)
  })

  it('answers under the post that names it, once', async () => {
    const { adapter, calls } = threads([json({ id: '10' }), ready, json({ id: '100' })])
    expect(adapter.mentionAnswerRules('threads_profile')).toMatchObject({ permission: 'threads_manage_replies', maxLength: 500 })
    expect(await adapter.answerMention(app, { channel: named, token, mentionExternalId: '900', text: 'Grazie!' })).toEqual({ kind: 'sent', externalId: '100' })
    expect(calls[0]!.form).toMatchObject({ media_type: 'TEXT', text: 'Grazie!', reply_to_id: '900' })
    expect(calls.map(call => call.request)).toEqual([`POST /v1.0/${user}/threads`, 'GET /v1.0/10', `POST /v1.0/${user}/threads_publish`])
    const lost = threads([json({ id: '10' }), ready, new Error('socket hang up')])
    const deleting = threads([json({ success: true, deleted_id: '100' })])
    expect(await deleting.adapter.deleteMentionAnswer(app, { channel: named, token, mentionExternalId: '900', answerExternalId: '100' })).toEqual({ kind: 'done' })
    expect(deleting.calls.map(call => call.request)).toEqual(['DELETE /v1.0/100'])
    // Deleted on Threads before: only a post that cannot be found among readable ones is gone.
    const missing = refused(100, 'gone', 400, { error_subcode: 33 })
    const deleted = async (...reads: Answer[]) => {
      const { adapter, calls } = threads([missing, ...reads])
      return { outcome: await adapter.deleteMentionAnswer(app, { channel: named, token, mentionExternalId: '900', answerExternalId: '100' }), requests: calls.map(call => call.request) }
    }
    expect(await deleted(json({ data: [] }), missing)).toEqual({ outcome: { kind: 'done' }, requests: ['DELETE /v1.0/100', `GET /v1.0/${user}/threads`, 'GET /v1.0/100'] })
    for (const reads of [[json({ data: [] }), json({ id: '100' })], [refused(190)], [json({ data: [] }), refused(4)]]) {
      expect((await deleted(...reads)).outcome).toMatchObject({ kind: 'failed', code: 'comment_gone' })
    }
    expect([adapter.deletePermission('threads_profile'), adapter.deletePermission('threads_account')]).toEqual(['threads_delete', null])
    expect(await lost.adapter.answerMention(app, { channel: named, token, mentionExternalId: '900', text: 'Grazie!' })).toMatchObject({ kind: 'uncertain' })
  })

  it('reposts a mention with one request', async () => {
    const input = { channel, token, mentionExternalId: '900' }
    const { adapter, calls } = threads([json({ id: '77' })])
    expect(adapter.mentionRepostPermission('threads_profile')).toBe('threads_content_publish')
    expect(await adapter.repostMention(app, input)).toEqual({ kind: 'sent', externalId: '77' })
    expect(calls.map(call => call.request)).toEqual(['POST /v1.0/900/repost'])
    expect(await threads([new Error('socket hang up')]).adapter.repostMention(app, input)).toMatchObject({ kind: 'uncertain' })
    expect(await threads([refused(10, 'needs threads_content_publish')]).adapter.repostMention(app, input)).toMatchObject({ kind: 'failed', code: 'missing_permission', permission: 'threads_content_publish' })
  })
})

describe('Threads numbers', () => {
  it('reads a post\'s, and knows one that is gone', async () => {
    const value = (name: string, number: number) => ({ name, period: 'lifetime', values: [{ value: number }] })
    const input = { channel, token, externalId: '100' }
    expect(await threads([json({ data: [value('views', 90), value('likes', 7), value('replies', 3), value('reposts', 2), value('quotes', 1)] })]).adapter.metrics(app, input))
      .toEqual({ values: { views: 90, likes: 7, comments: 3, shares: 3 }, unavailable: [] })
    expect(await threads([refused(10)]).adapter.metrics(app, input)).toEqual({ values: {}, unavailable: ['views', 'likes', 'comments', 'shares'] })
    await expect(threads([refused(100, 'gone', 400, { error_subcode: 33 }), json({ data: [{ id: '101' }] })]).adapter.metrics(app, input)).rejects.toBeInstanceOf(PostGone)
  })

  it('reads how a post\'s poll goes, and only then asks for it', async () => {
    const numbers = json({ data: [{ name: 'views', period: 'lifetime', values: [{ value: 90 }] }] })
    const rest = { values: { views: 90 }, unavailable: ['likes', 'comments', 'shares'] }
    const input = { channel, token, externalId: '100', poll: true }
    const attached = (over: object = {}) => json({ id: '100', poll_attachment: { option_a: 'Pizza', option_b: 'Pane', option_a_votes_percentage: 0.3, option_b_votes_percentage: 0.7,
      total_votes: 10, expiration_timestamp: '2026-12-29T10:00:00+0000', ...over } })
    const { adapter, calls } = threads([numbers, attached()])
    expect(await adapter.metrics(app, input)).toEqual({ ...rest, poll: { options: [{ text: 'Pizza', share: 0.3 }, { text: 'Pane', share: 0.7 }], votes: 10, closesAt: '2026-12-29T10:00:00.000Z' } })
    expect(calls[1]!.request).toBe('GET /v1.0/100')
    expect(calls[1]!.url.searchParams.get('fields')).toMatch(/^id,poll_attachment\{option_a,.*option_d_votes_percentage,total_votes,expiration_timestamp\}$/)
    // Parts of 100, should Threads send them; what it leaves out is not made up.
    expect((await threads([numbers, attached({ option_a_votes_percentage: 30, option_b_votes_percentage: 70, total_votes: undefined, expiration_timestamp: 'soon' })]).adapter.metrics(app, input)).poll)
      .toEqual({ options: [{ text: 'Pizza', share: 0.3 }, { text: 'Pane', share: 0.7 }], votes: null, closesAt: null })
    expect((await threads([numbers, attached({ option_a_votes_percentage: 1, option_b_votes_percentage: 0 })]).adapter.metrics(app, input)).poll!.options.map(option => option.share)).toEqual([1, 0])
    // A share left out is not a 0%, unless nobody voted.
    expect(await threads([numbers, attached({ option_b_votes_percentage: undefined })]).adapter.metrics(app, input)).toEqual(rest)
    expect(await threads([numbers, attached({ option_a_votes_percentage: null, option_b_votes_percentage: null, total_votes: null })]).adapter.metrics(app, input)).toEqual(rest)
    expect((await threads([numbers, attached({ option_a_votes_percentage: undefined, option_b_votes_percentage: undefined, total_votes: 0 })]).adapter.metrics(app, input)).poll)
      .toMatchObject({ options: [{ share: 0 }, { share: 0 }], votes: 0 })
    // Without results the numbers stay; a limit is still the reader's to wait for.
    for (const answer of [json({ id: '100' }), refused(10), new Error('socket hang up')]) expect(await threads([numbers, answer]).adapter.metrics(app, input)).toEqual(rest)
    await expect(threads([numbers, refused(4)]).adapter.metrics(app, input)).rejects.toBeInstanceOf(RateLimited)
    // A login refused after the numbers does not throw them away, and is told.
    for (const code of [190, 102]) expect(await threads([numbers, refused(code)]).adapter.metrics(app, input)).toEqual({ ...rest, loginEnded: true })
    await expect(threads([refused(190)]).adapter.metrics(app, input)).rejects.toBeInstanceOf(ReauthRequired)
    const plain = threads([numbers])
    expect(await plain.adapter.metrics(app, { ...input, poll: false })).toEqual(rest)
    expect(plain.calls).toHaveLength(1)
  })

  it('reads the account\'s followers and its last full day', async () => {
    const { adapter, calls } = threads([json({ data: [{ name: 'followers_count', total_value: { value: 1_200 } }] }),
      json({ data: [{ name: 'views', values: [{ value: 40, end_time: '2026-12-25T08:00:00+0000' }, { value: 55, end_time: '2026-12-26T08:00:00+0000' }, { value: 3, end_time: '2026-12-27T08:00:00+0000' }] }] })])
    expect(await adapter.accountMetrics(app, { channel, token, now: new Date('2026-12-26T10:00:00Z') })).toEqual({ values: { followers: 1_200, views: 55 }, unavailable: [] })
    expect(calls[1]!.url.searchParams.get('since')).toBe(String(Date.parse('2026-12-25T00:00:00Z') / 1000))
  })
})

describe('Threads followers', () => {
  const groups = (key: string, results: Array<[string, number]>) => json({ data: [{ name: 'follower_demographics', total_value: { breakdowns: [
    { dimension_keys: [key], results: results.map(([value, people]) => ({ dimension_values: [value], value: people })) }] } }] })

  it('reads who follows the profile, one breakdown at a time', async () => {
    const { adapter, calls } = threads([groups('age', [['25-34', 90], ['18-24', 30]]), groups('gender', [['M', 40], ['female', 80], ['U', 4]]),
      groups('country', [['CH', 5], ['IT', 119]]), groups('city', [['Lecce, Puglia', 60]])])
    expect(adapter.limits()).toMatchObject({ showsAudience: true })
    expect(await adapter.audience(app, { channel, token })).toEqual({ of: 'followers', days: null,
      ages: { unit: 'people', groups: [{ key: '18-24', value: 30 }, { key: '25-34', value: 90 }] },
      genders: { unit: 'people', groups: [{ key: 'female', value: 80 }, { key: 'male', value: 40 }, { key: 'other', value: 4 }] },
      countries: { unit: 'people', groups: [{ key: 'IT', value: 119 }, { key: 'CH', value: 5 }] },
      cities: { unit: 'people', groups: [{ key: 'Lecce, Puglia', value: 60 }] } })
    expect(calls.map(call => [call.request, call.url.searchParams.get('metric'), call.url.searchParams.get('breakdown')]))
      .toEqual(['age', 'gender', 'country', 'city'].map(breakdown => [`GET /v1.0/${user}/threads_insights`, 'follower_demographics', breakdown]))
  })

  it('says there are none for a small profile, names a missing permission, and guesses nothing from an answer it does not know', async () => {
    const four = (answer: Answer) => threads(Array.from({ length: 4 }, () => answer)).adapter.audience(app, { channel, token })
    const none = { of: 'followers', days: null, ages: null, genders: null, countries: null, cities: null }
    expect(await four(json({ data: [] }))).toEqual(none)
    expect(await four(refused(100))).toEqual(none)
    expect(await four(refused(10))).toEqual({ refused: 'threads_manage_insights' })
    await expect(four(json({ data: [{ name: 'follower_demographics', total_value: { breakdowns: [{ by: 'age' }] } }] }))).rejects.toThrow()
  })
})

describe('Threads both ways', () => {
  it('sends each kind of channel its own way, and offers only what it can do', async () => {
    const submit = vi.fn(async () => ({ id: 'r1', state: 'succeeded', receipt: { externalId: 'abc' } }))
    const { adapter: api, calls } = threads([json({ id: '10' }), ready, json({ id: '100' }), json({})])
    const both = withBrowser(api, new BrowserAdapter({ submit } as unknown as RunnerClient, browserRules.threads))
    expect(await both.publish(app, post())).toMatchObject({ kind: 'published', externalId: '100' })
    expect(submit).not.toHaveBeenCalled()
    const sent = calls.length
    const sealed = { ephemeralPublicKey: Buffer.from('a'), nonce: Buffer.from('b'), ciphertext: Buffer.from('c') }
    expect(await both.publish(null, post({ channel: { ...channel, kind: 'threads_account' }, token: '', browserAccount: { id: 'b1', handle: 'bottega', sealed } })))
      .toMatchObject({ kind: 'published', externalId: 'abc' })
    expect(calls).toHaveLength(sent)

    expect(both.limits('threads_profile').formats).toEqual(['post', 'thread'])
    expect(both.limits('threads_account').formats).toEqual(['post', 'thread'])
    expect([both.limits('threads_profile').showsAudience, both.limits('threads_account').showsAudience]).toEqual([true, undefined])
    expect([both.moderates!('threads_profile'), both.moderates!('threads_account')]).toEqual([true, false])
    expect([both.replyRules!('threads_profile')?.permission, both.replyRules!('threads_account')?.permission]).toEqual(['threads_manage_replies', 'browser'])
    expect([both.mentionAnswerRules!('threads_profile', 'mention')?.maxLength, both.mentionAnswerRules!('threads_account', 'mention')]).toEqual([500, null])
    expect([both.messageRules!('threads_profile'), both.messageRules!('threads_account')?.inbound]).toEqual([null, 'browser'])
    expect([both.postChangeRules!('threads_profile')?.formats, both.postChangeRules!('threads_account')]).toEqual([['post', 'thread'], null])
    expect(await both.publishingQuota!(null, { channel: { ...channel, kind: 'threads_account' }, token: '' })).toBeNull()
    expect(await both.firstComment!(null, { channel: { ...channel, kind: 'threads_account' }, token: '', postExternalId: 'abc', text: 'x' })).toMatchObject({ kind: 'failed', code: 'not_supported' })
    expect(calls).toHaveLength(sent)
  })
})
