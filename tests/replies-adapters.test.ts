import { describe, expect, it, vi } from 'vitest'
import { InstagramLoginAdapter } from '../src/platforms/instagram/adapter.js'
import { accountScopes, defaultMetaScopes, MetaAdapter } from '../src/platforms/meta/adapter.js'
import { defaultTimeoutMs } from '../src/platforms/meta/graph.js'
import { normalizeReplyText, pickOwnReply } from '../src/platforms/reply-match.js'
import { RateLimited, type FindReplyInput, type LikeCommentInput, type ReplyInput, type ResolvedProviderApp } from '../src/platforms/types.js'
import { defaultYoutubeScopes, YoutubeAdapter, youtubeReplyScope } from '../src/platforms/youtube/adapter.js'
import { granted } from './fixtures/reservation.js'

// Every platform call goes to a recorded fake; nothing here reaches a real platform.
interface Call { method: string, url: URL, headers: Record<string, string>, body: unknown }
type Reply = (call: Call) => Response | Promise<Response>

function recorder(replies: Reply[]) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), headers: init?.headers as Record<string, string>, body: init?.body }
    calls.push(call)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected call ${call.method} ${call.url}`)
    return reply(call)
  }) as typeof fetch
  return { calls, fetcher }
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const graphError = (status: number, code: number, extra: Record<string, unknown> = {}) => json({ error: { message: 'boom', code, ...extra } }, status)
const googleError = (status: number, reason: string) => json({ error: { code: status, message: `boom ${reason}`, errors: [{ reason }] } }, status)
const timeout = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
const refused = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }
const unreadable = () => new Response('not json', { status: 200 })
const networkFailure = (code: string) => () => { throw new TypeError('fetch failed', { cause: { code } }) }

const metaApp: ResolvedProviderApp = { id: 'meta-test', platform: 'meta', externalAppId: '111', secret: 'app-secret-123', settings: { configId: '222' } }
const googleApp: ResolvedProviderApp = { id: 'google-test', platform: 'youtube', externalAppId: '123-abc.apps.googleusercontent.com', secret: 'google-secret-123', settings: {} }
const instagramApp: ResolvedProviderApp = { id: 'instagram-test', platform: 'instagram', externalAppId: '1000000000000202', secret: 'ig-secret-123', settings: {} }

const meta = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new MetaAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/cb', fetch: fetcher }) }
}
const instagramLogin = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new InstagramLoginAdapter({ version: 'v26.0', redirectUri: 'https://dash-api.example.com/ig', fetch: fetcher }) }
}
const youtube = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new YoutubeAdapter({ redirectUri: 'https://dash-api.example.com/yt', fetch: fetcher, reserve: async () => granted() }) }
}

const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
const igAccount = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000000', handle: 'bottega' }
const ytChannel = { id: 'c3', kind: 'youtube_channel' as const, externalId: 'UCexampleChannel0000001a' }
const replyInput = (channel: ReplyInput['channel'], overrides: Partial<ReplyInput> = {}): ReplyInput => ({
  channel, token: 'token-abc', postExternalId: '1_2', targetExternalId: '1_2_3', text: 'Grazie mille!', ...overrides })
const since = new Date('2030-01-01T10:00:00Z')
const findInput = (channel: FindReplyInput['channel'], overrides: Partial<FindReplyInput> = {}): FindReplyInput => ({
  channel, token: 'token-abc', postExternalId: '1_2', targetExternalId: '1_2_3', text: 'Grazie  mille!', since, excludeExternalIds: [], ...overrides })

describe('reply text matching', () => {
  it('compares normalised text from the account since the attempt, leaving out IDs other replies hold', () => {
    expect(normalizeReplyText(' Grazie\n mille! ')).toBe('Grazie mille!')
    expect(normalizeReplyText('Caffè')).toBe(normalizeReplyText('Caffè'))
    const mine = { id: 'r1', text: 'Grazie mille!', createdAt: since.getTime() + 1_000, own: true }
    expect(pickOwnReply([mine, { ...mine, id: 'r2', own: false }], findInput(page))).toEqual({ kind: 'found', externalId: 'r1' })
    expect(pickOwnReply([{ ...mine, createdAt: since.getTime() - 1 }], findInput(page))).toEqual({ kind: 'not_found' })
    expect(pickOwnReply([mine], findInput(page, { excludeExternalIds: ['r1'] }))).toEqual({ kind: 'not_found' })
    expect(pickOwnReply([mine, { ...mine, id: 'r3' }], findInput(page))).toMatchObject({ kind: 'ambiguous' })
  })
})

describe('Meta replies', () => {
  it('asks for pages_manage_engagement by default and names what each kind needs', () => {
    expect(defaultMetaScopes).toContain('pages_manage_engagement')
    const { adapter } = meta([])
    // Facebook threads nest deeper than one level, so their top may need reading on the platform.
    expect(adapter.replyRules('facebook_page')).toEqual({ permission: 'pages_manage_engagement', maxLength: 8_000, deepThreads: true })
    expect(adapter.replyRules('instagram_account')).toEqual({ permission: 'instagram_manage_comments', maxLength: 2_200 })
  })

  it('posts a Facebook reply as the Page under the comment, with the app secret proof', async () => {
    const { adapter, calls } = meta([json({ id: '1_2_9' })])
    expect(await adapter.reply(metaApp, replyInput(page))).toEqual({ kind: 'sent', externalId: '1_2_9' })
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.pathname).toBe('/v26.0/1_2_3/comments')
    const body = calls[0]!.body as URLSearchParams
    expect(body.get('message')).toBe('Grazie mille!')
    expect(body.get('appsecret_proof')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('posts an Instagram reply on the replies edge', async () => {
    const { adapter, calls } = meta([json({ id: '17999' })])
    expect(await adapter.reply(metaApp, replyInput(igAccount, { targetExternalId: '17900' }))).toEqual({ kind: 'sent', externalId: '17999' })
    expect(calls[0]!.url.href.startsWith('https://graph.facebook.com/v26.0/17900/replies')).toBe(true)
    expect((calls[0]!.body as URLSearchParams).get('message')).toBe('Grazie mille!')
  })

  it('answers a comment in private with one message addressed by the comment', async () => {
    const sent = json({ recipient_id: '9001', message_id: 'm_1' })
    const input = { token: 'token-abc', commentExternalId: '1_2_3', text: 'Le scriviamo qui', deadlineInMs: () => 60_000 }
    const { calls, adapter } = meta([sent, sent, graphError(400, 10900), graphError(400, 10, { error_subcode: 2534022 }), networkFailure('ECONNRESET')])
    expect(await adapter.replyPrivately(metaApp, { ...input, channel: page })).toEqual({ kind: 'sent', externalId: 'm_1' })
    expect(calls[0]).toMatchObject({ method: 'POST' })
    expect(calls[0]!.url.pathname).toBe(`/v26.0/${page.externalId}/messages`)
    const form = new URLSearchParams(String(calls[0]!.body))
    expect(JSON.parse(form.get('recipient')!)).toEqual({ comment_id: '1_2_3' })
    expect(JSON.parse(form.get('message')!)).toEqual({ text: 'Le scriviamo qui' })
    expect(form.has('messaging_type')).toBe(false)
    expect(await adapter.replyPrivately(metaApp, { ...input, channel: igAccount })).toEqual({ kind: 'sent', externalId: 'm_1' })
    expect(await adapter.replyPrivately(metaApp, { ...input, channel: igAccount })).toMatchObject({ kind: 'failed', retryable: false, code: 'already_replied_privately' })
    expect(await adapter.replyPrivately(metaApp, { ...input, channel: igAccount })).toMatchObject({ kind: 'failed', retryable: false, code: 'outside_window' })
    expect(await adapter.replyPrivately(metaApp, { ...input, channel: page })).toMatchObject({ kind: 'uncertain' })
    // Past its deadline nothing is asked of Meta.
    expect(await adapter.replyPrivately(metaApp, { ...input, channel: page, deadlineInMs: () => 0 })).toMatchObject({ kind: 'failed', code: 'too_late' })
    expect(calls).toHaveLength(5)

    const own = instagramLogin([sent])
    expect(await own.adapter.replyPrivately(instagramApp, { ...input, channel: igAccount })).toEqual({ kind: 'sent', externalId: 'm_1' })
    expect(own.calls[0]!.url.href).toMatch(/^https:\/\/graph\.instagram\.com\/v26\.0\/me\/messages/)
  })

  it('is uncertain only when the reply may exist, and names a missing permission only when Meta does', async () => {
    const requires = (permission: string) => ({ message: `(#200) Requires ${permission} permission to manage the object` })
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { kind: 'uncertain', code: 'response_lost' }],
      [unreadable, { kind: 'uncertain', code: 'response_lost' }],
      [graphError(500, 2, { is_transient: true }), { kind: 'uncertain', code: 'platform_error' }],
      [json({ unexpected: true }), { kind: 'uncertain', code: 'unexpected_response' }],
      [refused, { kind: 'uncertain', code: 'response_lost' }],
      [graphError(400, 4), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      // A permission error that names no permission concerns this comment only: the channel keeps its replies.
      [graphError(403, 10), { kind: 'failed', retryable: false, code: 'reply_not_allowed' }],
      [graphError(403, 200, { message: '(#200) Permissions error' }), { kind: 'failed', retryable: false, code: 'reply_not_allowed' }],
      [graphError(403, 200, requires('pages_manage_engagement')), { kind: 'failed', retryable: false, code: 'missing_permission', permission: 'pages_manage_engagement' }],
      [graphError(403, 200, requires('pages_read_engagement')), { kind: 'failed', retryable: false, code: 'missing_permission', permission: 'pages_read_engagement' }],
      [graphError(401, 190), { kind: 'failed', retryable: false, code: 'channel_inactive', reauth: true }],
      [graphError(400, 100, { error_subcode: 33 }), { kind: 'failed', retryable: false, code: 'comment_gone' }],
      [graphError(400, 368), { kind: 'failed', retryable: false, code: 'rejected' }],
    ]
    for (const [reply, expected] of cases) {
      const { adapter } = meta([reply])
      expect(await adapter.reply(metaApp, replyInput(page))).toMatchObject(expected)
    }
    const { adapter } = meta([graphError(403, 10, { message: '(#10) Requires instagram_manage_comments permission' })])
    expect(await adapter.reply(metaApp, replyInput(igAccount))).toMatchObject({ code: 'missing_permission', permission: 'instagram_manage_comments' })
  })

  it('hides a comment and shows it again, in each platform\'s words', async () => {
    const { calls, adapter } = meta([json({ success: true }), json({ success: true })])
    expect(await adapter.hideComment(metaApp, { channel: page, token: 'token-abc', commentExternalId: '1_2_3', hidden: true })).toEqual({ kind: 'done' })
    expect(await adapter.hideComment(metaApp, { channel: igAccount, token: 'token-abc', commentExternalId: '17900', hidden: false })).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname, String(call.body)])).toEqual([
      ['POST', '/v26.0/1_2_3', expect.stringContaining('is_hidden=true')], ['POST', '/v26.0/17900', expect.stringContaining('hide=false')]])
    const login = instagramLogin([json({ success: true })])
    expect(await login.adapter.hideComment(instagramApp, { channel: igAccount, token: 'token-abc', commentExternalId: '17900', hidden: true })).toEqual({ kind: 'done' })
    expect(login.calls[0]!.url.host).toBe('graph.instagram.com')
  })

  it('likes a comment as the Page, and believes the comment itself when Graph refuses what is already so', async () => {
    const like = (adapter: ReturnType<typeof meta>['adapter'], liked = true, channel: LikeCommentInput['channel'] = page) =>
      adapter.likeComment(metaApp, { channel, token: 'token-abc', commentExternalId: '1_2_3', liked })
    const { calls, adapter } = meta([json({ success: true }), json({ success: true })])
    expect(await like(adapter)).toEqual({ kind: 'done' })
    expect(await like(adapter, false)).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['POST', '/v26.0/1_2_3/likes'], ['DELETE', '/v26.0/1_2_3/likes']])
    const already = meta([graphError(400, 3501), json({ id: '1_2_3', user_likes: true })])
    expect(await like(already.adapter)).toEqual({ kind: 'done' })
    expect(already.calls[1]!.url.searchParams.get('fields')).toBe('user_likes')
    expect(await like(meta([graphError(400, 3501), json({ id: '1_2_3', user_likes: false })]).adapter)).toMatchObject({ kind: 'failed', retryable: false })
    expect(await like(meta([graphError(400, 100, { error_subcode: 33 }), graphError(400, 100, { error_subcode: 33 })]).adapter)).toMatchObject({ code: 'comment_gone' })
    // A lost answer or a missing permission asks nothing more.
    expect(await like(meta([timeout]).adapter)).toMatchObject({ retryable: true, code: 'platform_error' })
    expect(await like(meta([graphError(403, 200, { message: 'Requires pages_manage_engagement permission' })]).adapter)).toMatchObject({ code: 'missing_permission' })
    expect(adapter.likePermission('facebook_page')).toBeNull()
  })

  it('likes a comment as an Instagram account, with a permission of its own', async () => {
    const like = (adapter: ReturnType<typeof meta>['adapter'], liked = true) => adapter.likeComment(metaApp, { channel: igAccount, token: 'token-abc', commentExternalId: '17900', liked })
    const { calls, adapter } = meta([json({ success: true }), json({ success: true })])
    expect([adapter.likesComments('instagram_account'), adapter.likePermission('instagram_account')]).toEqual([true, 'instagram_manage_engagement'])
    expect(await like(adapter)).toEqual({ kind: 'done' })
    expect(await like(adapter, false)).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname, call.url.searchParams.get('comment_id')])).toEqual([
      ['POST', `/v26.0/${igAccount.externalId}/likes`, '17900'], ['DELETE', `/v26.0/${igAccount.externalId}/likes`, '17900']])
    // A refusal is one: Instagram has nothing to check it against.
    const refused = meta([graphError(403, 200, { message: 'Requires instagram_manage_engagement permission' })])
    expect(await like(refused.adapter)).toMatchObject({ code: 'missing_permission', permission: 'instagram_manage_engagement' })
    expect(await like(meta([timeout]).adapter)).toMatchObject({ retryable: true, code: 'platform_error' })
    // Meta refuses the whole login of an app without it, so it is never asked for by itself.
    expect(defaultMetaScopes).not.toContain('instagram_manage_engagement')
  })

  it('turns the comments of an Instagram post off and on, and reads which it is', async () => {
    const post = { channel: igAccount, token: 'token-abc', postExternalId: '17900' }
    const { calls, adapter } = meta([json({ success: true }), json({ id: '17900', is_comment_enabled: false })])
    expect(await adapter.setCommentsOpen(metaApp, { ...post, open: false })).toEqual({ kind: 'done' })
    expect(await adapter.commentsOpen(metaApp, post)).toEqual({ kind: 'ok', open: false })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['POST', '/v26.0/17900'], ['GET', '/v26.0/17900']])
    expect(String(calls[0]!.body)).toContain('comment_enabled=false')
    expect(calls[1]!.url.searchParams.get('fields')).toBe('is_comment_enabled')
    const login = instagramLogin([json({ success: true }), json({ is_comment_enabled: true })])
    expect(await login.adapter.setCommentsOpen(instagramApp, { ...post, open: true })).toEqual({ kind: 'done' })
    expect(await login.adapter.commentsOpen(instagramApp, post)).toEqual({ kind: 'ok', open: true })
    expect(login.calls[0]!.url.host).toBe('graph.instagram.com')
    // What is gone is the post; an answer that does not say is no answer.
    const gone = graphError(400, 100, { error_subcode: 33 })
    expect(await meta([gone]).adapter.setCommentsOpen(metaApp, { ...post, open: false })).toMatchObject({ code: 'post_gone' })
    expect(await meta([gone]).adapter.commentsOpen(metaApp, post)).toMatchObject({ code: 'post_gone' })
    expect(await meta([json({ id: '17900' })]).adapter.commentsOpen(metaApp, post)).toMatchObject({ kind: 'failed', retryable: true })
    expect(await meta([timeout]).adapter.setCommentsOpen(metaApp, { ...post, open: false })).toMatchObject({ retryable: true, code: 'platform_error' })
    // Meta documents no switch for a Page's posts.
    expect(adapter.switchesComments('facebook_page')).toBe(false)
    expect(await meta([]).adapter.setCommentsOpen(metaApp, { ...post, channel: page, open: false })).toMatchObject({ code: 'not_supported' })
    expect(await meta([]).adapter.commentsOpen(metaApp, { ...post, channel: page })).toMatchObject({ code: 'not_supported' })
  })

  it('deletes a reply by its ID', async () => {
    const { calls, adapter } = meta([json({ success: true }), json({ success: true })])
    expect(await adapter.deleteReply(metaApp, { channel: page, token: 'token-abc', replyExternalId: '1_2_3' })).toEqual({ kind: 'done' })
    expect(await adapter.deleteReply(metaApp, { channel: igAccount, token: 'token-abc', replyExternalId: '17900' })).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['DELETE', '/v26.0/1_2_3'], ['DELETE', '/v26.0/17900']])
    const login = instagramLogin([json({ success: true })])
    expect(await login.adapter.deleteReply(instagramApp, { channel: igAccount, token: 'token-abc', replyExternalId: '17900' })).toEqual({ kind: 'done' })
    expect([login.calls[0]!.method, login.calls[0]!.url.host]).toEqual(['DELETE', 'graph.instagram.com'])
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [json({ success: false }), { retryable: true, code: 'platform_error' }],
      [graphError(403, 200), { retryable: false, code: 'not_allowed' }],
      [graphError(400, 100, { error_subcode: 33 }), { retryable: false, code: 'comment_gone' }],
    ]
    for (const [answer, expected] of cases) {
      expect(await meta([answer]).adapter.deleteReply(metaApp, { channel: page, token: 'token-abc', replyExternalId: '1_2_3' })).toMatchObject({ kind: 'failed', ...expected })
    }
  })

  it('replaces the text of a Page\'s reply, and of no other', async () => {
    const input = { channel: page, token: 'token-abc', replyExternalId: '1_2_3', text: 'Grazie, a presto!' }
    const { calls, adapter } = meta([json({ success: true })])
    expect(await adapter.editReply(metaApp, input)).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['POST', '/v26.0/1_2_3']])
    expect(String(calls[0]!.body)).toContain('message=Grazie')
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [graphError(403, 200), { retryable: false, code: 'not_allowed' }],
      [graphError(400, 100, { error_subcode: 33 }), { retryable: false, code: 'comment_gone' }],
    ]
    for (const [answer, expected] of cases) expect(await meta([answer]).adapter.editReply(metaApp, input)).toMatchObject({ kind: 'failed', ...expected })
    expect(adapter.editsReplies('instagram_account')).toBe(false)
    expect(await meta([]).adapter.editReply(metaApp, { ...input, channel: igAccount })).toMatchObject({ code: 'not_supported' })
  })

  it('deletes a Page\'s post, and counts one it does not find as gone only when it can read the Page\'s others', async () => {
    const input = { channel: page, token: 'token-abc', postExternalId: `${page.externalId}_77` }
    const { calls, adapter } = meta([json({ success: true })])
    expect(await adapter.deletePost(metaApp, input)).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['DELETE', `/v26.0/${page.externalId}_77`]])
    const missing = graphError(400, 100, { error_subcode: 33 })
    const list = json({ data: [] })
    const looked = meta([missing, list, missing])
    expect(await looked.adapter.deletePost(metaApp, input)).toEqual({ kind: 'done' })
    expect(looked.calls.map(call => [call.method, call.url.pathname])).toEqual([['DELETE', `/v26.0/${page.externalId}_77`],
      ['GET', `/v26.0/${page.externalId}/published_posts`], ['GET', `/v26.0/${page.externalId}_77`]])
    const cases: Array<[Reply[], Record<string, unknown>]> = [
      [[missing, graphError(403, 200)], { retryable: false, code: 'post_gone' }],
      [[missing, list, json({ id: `${page.externalId}_77` })], { retryable: false, code: 'post_gone' }],
      [[missing, list, timeout], { retryable: false, code: 'post_gone' }],
      [[timeout], { retryable: true, code: 'platform_error' }],
      [[json({ success: false })], { retryable: true, code: 'platform_error' }],
      [[graphError(403, 200)], { retryable: false, code: 'not_allowed' }],
    ]
    for (const [answers, expected] of cases) expect(await meta(answers).adapter.deletePost(metaApp, input)).toMatchObject({ kind: 'failed', ...expected })
  })

  it('replaces the text of a Page\'s post', async () => {
    const input = { channel: page, token: 'token-abc', postExternalId: `${page.externalId}_77`, content: 'New text' }
    const { calls, adapter } = meta([json({ success: true })])
    expect(await adapter.editPost(metaApp, input)).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.pathname])).toEqual([['POST', `/v26.0/${page.externalId}_77`]])
    expect((calls[0]!.body as URLSearchParams).get('message')).toBe('New text')
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [json({ success: false }), { retryable: true, code: 'platform_error' }],
      [graphError(403, 200), { retryable: false, code: 'not_allowed' }],
      [graphError(400, 100, { error_subcode: 33 }), { retryable: false, code: 'post_gone' }],
    ]
    for (const [answer, expected] of cases) expect(await meta([answer]).adapter.editPost(metaApp, input)).toMatchObject({ kind: 'failed', ...expected })
    const none = meta([])
    for (const [channel, postExternalId] of [[page, '998877'], [page, '555_77'], [igAccount, '17900']] as const) {
      expect(await none.adapter.editPost(metaApp, { ...input, channel, postExternalId })).toMatchObject({ kind: 'failed', code: 'not_supported' })
    }
    expect(none.calls).toHaveLength(0)
    expect(() => adapter.checkPostEdit('facebook_page', { content: 'Fine' })).not.toThrow()
    expect(() => adapter.checkPostEdit('facebook_page', { content: '' })).toThrow('needs text')
    expect(() => adapter.checkPostEdit('facebook_page', { content: 'Fine', title: 'T' })).toThrow('no title')
    expect(() => adapter.checkPostEdit('facebook_page', { content: 'x'.repeat(63_207) })).toThrow('too long')
  })

  it('never asks Meta to delete a video, another Page\'s post or an Instagram one', async () => {
    const { calls, adapter } = meta([])
    for (const [channel, postExternalId] of [[page, '998877'], [page, '555_77'], [igAccount, '17900']] as const) {
      expect(await adapter.deletePost(metaApp, { channel, token: 'token-abc', postExternalId })).toMatchObject({ kind: 'failed', code: 'not_supported' })
    }
    expect(adapter.postChangeRules('instagram_account')).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('reports a hide that may not have happened as a failure to try again: twice is the same as once', async () => {
    const requires = (permission: string) => ({ message: `(#200) Requires ${permission} permission` })
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [json({ success: false }), { retryable: true, code: 'platform_error' }],
      [graphError(400, 4), { retryable: true, code: 'rate_limited' }],
      [graphError(403, 200), { retryable: false, code: 'not_allowed' }],
      [graphError(403, 200, requires('pages_manage_engagement')), { retryable: false, code: 'missing_permission', permission: 'pages_manage_engagement' }],
      [graphError(401, 190), { retryable: false, code: 'channel_inactive', reauth: true }],
      [graphError(400, 100, { error_subcode: 33 }), { retryable: false, code: 'comment_gone' }],
    ]
    for (const [answer, expected] of cases) {
      expect(await meta([answer]).adapter.hideComment(metaApp, { channel: page, token: 'token-abc', commentExternalId: '1_2_3', hidden: true })).toMatchObject({ kind: 'failed', ...expected })
    }
  })

  it('finds the Page\'s own reply under the comment for an uncertain send, across pages', async () => {
    const { adapter, calls } = meta([
      json({ data: [{ id: '1_2_8', message: 'Grazie mille!', created_time: '2030-01-01T10:01:00+0000', from: { id: '999' } }],
        paging: { cursors: { after: 'n1' }, next: 'https://graph.facebook.com/next' } }),
      json({ data: [{ id: '1_2_9', message: 'Grazie mille!\n', created_time: '2030-01-01T10:02:00+0000', from: { id: page.externalId },
        permalink_url: 'https://www.facebook.com/1_2_9' }] }),
    ])
    // Every page after the first is charged to the caller's budget.
    let spent = 0
    expect(await adapter.findReply(metaApp, findInput(page, { spendCall: () => { spent++ } })))
      .toEqual({ kind: 'found', externalId: '1_2_9', url: 'https://www.facebook.com/1_2_9' })
    expect(spent).toBe(1)
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ filter: 'stream', fields: 'id,message,created_time,from{id},permalink_url' })
    expect(calls[1]!.url.searchParams.get('after')).toBe('n1')
    const limited = meta([graphError(400, 17)])
    await expect(limited.adapter.findReply(metaApp, findInput(page))).rejects.toBeInstanceOf(RateLimited)
  })

  it('finds the account\'s own Instagram reply by `user`, or by its username', async () => {
    const { adapter, calls } = meta([json({ data: [
      { id: '17998', text: 'Grazie mille!', timestamp: '2030-01-01T10:01:00+0000', username: 'mario' },
      { id: '17999', text: 'Grazie mille!', timestamp: '2030-01-01T10:01:00+0000', username: 'other', user: { id: igAccount.externalId } },
    ] })])
    expect(await adapter.findReply(metaApp, findInput(igAccount, { targetExternalId: '17900' }))).toEqual({ kind: 'found', externalId: '17999' })
    expect(calls[0]!.url.pathname).toBe('/v26.0/17900/replies')
    expect(calls[0]!.url.searchParams.get('fields')).toBe('id,text,timestamp,username,user')
    expect(calls[0]!.url.searchParams.get('limit')).toBe('50')
    const byName = meta([json({ data: [{ id: '17999', text: 'Grazie mille!', timestamp: '2030-01-01T10:01:00+0000', username: 'Bottega' }] })])
    expect(await byName.adapter.findReply(metaApp, findInput(igAccount))).toMatchObject({ kind: 'found', externalId: '17999' })
  })

  it('reads a Facebook thread up to its top-level comment, and fails a read without sending', async () => {
    const { adapter, calls } = meta([json({ id: '1_2_7', parent: { id: '1_2_5' } }), json({ id: '1_2_5', parent: { id: '1_2_3' } }), json({ id: '1_2_3' })])
    expect(await adapter.replyTarget(metaApp, { channel: page, token: 'token-abc', commentExternalId: '1_2_7' })).toEqual({ kind: 'top', externalId: '1_2_3' })
    expect(calls.map(call => call.url.pathname)).toEqual(['/v26.0/1_2_7', '/v26.0/1_2_5', '/v26.0/1_2_3'])
    expect(calls[0]!.url.searchParams.get('fields')).toBe('id,parent{id}')
    expect(calls[0]!.url.searchParams.get('appsecret_proof')).toMatch(/^[0-9a-f]{64}$/)
    for (const [reply, expected] of [
      [timeout, { kind: 'failed', retryable: true }], [refused, { kind: 'failed', retryable: true, code: 'unreachable' }],
      [graphError(400, 100, { error_subcode: 33 }), { kind: 'failed', retryable: false, code: 'comment_gone' }],
      [graphError(401, 190), { kind: 'failed', retryable: false, code: 'channel_inactive', reauth: true }],
    ] as Array<[Reply, Record<string, unknown>]>) {
      const failing = meta([reply])
      expect(await failing.adapter.replyTarget(metaApp, { channel: page, token: 'token-abc', commentExternalId: '1_2_7' })).toMatchObject(expected)
    }
    expect(await meta([]).adapter.replyTarget(metaApp, { channel: igAccount, token: 'token-abc', commentExternalId: '17900' })).toMatchObject({ kind: 'failed', code: 'not_supported' })
  })

  const replies = [
    ['Facebook', () => meta, page, metaApp],
    ['Page-linked Instagram', () => meta, igAccount, metaApp],
    ['Instagram login', () => instagramLogin, igAccount, instagramApp],
  ] as const

  it.each(replies)('never retries a %s reply after a network failure, though a read still is', async (_name, make, channel, app) => {
    for (const code of ['EHOSTUNREACH', 'ECONNRESET', 'ENETUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) {
      const { adapter, calls } = make()([networkFailure(code)])
      expect(await adapter.reply(app, replyInput(channel)), code).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
      expect(calls).toHaveLength(1)
    }
    const read = meta([networkFailure('EHOSTUNREACH')])
    expect(await read.adapter.replyTarget(metaApp, { channel: page, token: 'token-abc', commentExternalId: '1_2_7' }))
      .toMatchObject({ kind: 'failed', retryable: true, code: 'unreachable' })
  })

  it.each(replies)('sends no %s reply once its deadline has passed', async (_name, make, channel, app) => {
    for (const left of [0, -1]) {
      const { adapter, calls } = make()([])
      expect(await adapter.reply(app, replyInput(channel, { deadlineInMs: () => left })))
        .toEqual({ kind: 'failed', retryable: false, code: 'too_late', detail: expect.stringContaining('not sent') })
      expect(calls).toHaveLength(0)
    }
  })

  it.each(replies)('gives a %s reply no longer than its deadline, and no longer than a request\'s own timeout', async (_name, make, channel, app) => {
    const timeouts = vi.spyOn(AbortSignal, 'timeout')
    try {
      for (const [left, expected] of [[10_000, 10_000], [3_600_000, defaultTimeoutMs]] as const) {
        const { adapter } = make()([json({ id: '1_2_9' })])
        expect(await adapter.reply(app, replyInput(channel, { deadlineInMs: () => left }))).toMatchObject({ kind: 'sent' })
        expect(timeouts).toHaveBeenLastCalledWith(expected)
      }
    } finally {
      timeouts.mockRestore()
    }
  })

  it('keeps the grant\'s scopes per account, narrowing Page permissions to the Pages they name', () => {
    const grant = { scopes: ['pages_manage_posts', 'pages_manage_engagement', 'instagram_manage_comments'],
      granular_scopes: [{ scope: 'pages_manage_engagement', target_ids: ['1'] }, { scope: 'instagram_manage_comments', target_ids: ['555'] }] }
    expect(accountScopes(grant, { kind: 'facebook_page', externalId: '1' })).toEqual(grant.scopes)
    expect(accountScopes(grant, { kind: 'facebook_page', externalId: '2' })).toEqual(['pages_manage_posts', 'instagram_manage_comments'])
    expect(accountScopes(grant, { kind: 'instagram_account', externalId: '777' })).toEqual(grant.scopes)
  })

  it('records the granted scopes of each connected account from debug_token', async () => {
    const { adapter } = meta([
      json({ access_token: 'short-user' }),
      json({ access_token: 'long-user', expires_in: 5_184_000 }),
      json({ data: [{ id: '1', name: 'Bottega', access_token: 'page-1', tasks: ['CREATE_CONTENT'], instagram_business_account: { id: '17841', username: 'bottega' } },
        { id: '3', name: 'Client', access_token: 'page-3', tasks: ['CREATE_CONTENT'] }] }),
      json({ data: { scopes: ['pages_manage_posts', 'pages_manage_engagement'], granular_scopes: [{ scope: 'pages_manage_engagement', target_ids: ['1'] }] } }),
    ])
    const accounts = await adapter.finishConnect(metaApp, 'code')
    expect(accounts.map(account => [account.externalId, account.grantedScopes])).toEqual([
      ['1', ['pages_manage_posts', 'pages_manage_engagement']], ['17841', ['pages_manage_posts', 'pages_manage_engagement']], ['3', ['pages_manage_posts']]])
  })
  it('subscribes each Page granted messaging to the app, and keeps the connect when Meta refuses', async () => {
    const { adapter, calls } = meta([
      json({ access_token: 'short-user' }),
      json({ access_token: 'long-user', expires_in: 5_184_000 }),
      json({ data: [{ id: '1', name: 'Bottega', access_token: 'page-1', tasks: ['CREATE_CONTENT'] },
        { id: '3', name: 'Client', access_token: 'page-3', tasks: ['CREATE_CONTENT'] },
        { id: '4', name: 'Other', access_token: 'page-4', tasks: ['CREATE_CONTENT'] }] }),
      json({ data: { scopes: ['pages_manage_posts', 'pages_messaging'], granular_scopes: [{ scope: 'pages_messaging', target_ids: ['1', '3'] }] } }),
      json({ success: true }),
      graphError(403, 200, { message: 'Requires pages_manage_metadata permission' }),
    ])
    const accounts = await adapter.finishConnect(metaApp, 'code')
    expect(accounts.map(account => account.externalId)).toEqual(['1', '3', '4'])
    const subscribes = calls.filter(call => call.url.pathname.endsWith('/subscribed_apps'))
    expect(subscribes.map(call => `${call.method} ${call.url.pathname} ${call.headers.Authorization}`)).toEqual([
      'POST /v26.0/1/subscribed_apps Bearer page-1', 'POST /v26.0/3/subscribed_apps Bearer page-3'])
    expect((subscribes[0]!.body as URLSearchParams).get('subscribed_fields')).toBe('messages,message_echoes,messaging_postbacks,message_reactions')
  })

  it('subscribes a Page whose comments are read to its posts, and to messages alone when Meta refuses both', async () => {
    const { adapter, calls } = meta([
      json({ access_token: 'short-user' }),
      json({ access_token: 'long-user', expires_in: 5_184_000 }),
      json({ data: [{ id: '1', name: 'Bottega', access_token: 'page-1', tasks: ['CREATE_CONTENT'] }, { id: '3', name: 'Client', access_token: 'page-3', tasks: ['CREATE_CONTENT'] }] }),
      json({ data: { scopes: ['pages_manage_posts', 'pages_read_engagement', 'pages_messaging'], granular_scopes: [{ scope: 'pages_messaging', target_ids: ['3'] }] } }),
      json({ success: true }),
      graphError(403, 200, { message: 'Requires pages_manage_metadata permission' }),
      json({ success: true }),
    ])
    await adapter.finishConnect(metaApp, 'code')
    expect(calls.filter(call => call.url.pathname.endsWith('/subscribed_apps')).map(call => [call.url.pathname, (call.body as URLSearchParams).get('subscribed_fields')])).toEqual([
      ['/v26.0/1/subscribed_apps', 'feed'],
      ['/v26.0/3/subscribed_apps', 'messages,message_echoes,messaging_postbacks,message_reactions,feed'],
      ['/v26.0/3/subscribed_apps', 'messages,message_echoes,messaging_postbacks,message_reactions']])
  })
})

describe('Instagram login replies', () => {
  it('sends the reply as POST /{comment}/replies with the message and surfaces rate limits and expired tokens', async () => {
    const { adapter, calls } = instagramLogin([json({ id: '17999' }), graphError(400, 4), graphError(401, 190)])
    expect(await adapter.reply(instagramApp, replyInput(igAccount, { targetExternalId: '17900', text: 'Grazie!' }))).toEqual({ kind: 'sent', externalId: '17999' })
    expect([calls[0]!.method, calls[0]!.url.pathname, (calls[0]!.body as URLSearchParams).get('message')]).toEqual(['POST', '/v26.0/17900/replies', 'Grazie!'])
    expect(await adapter.reply(instagramApp, replyInput(igAccount, { targetExternalId: '17900' }))).toMatchObject({ kind: 'failed', retryable: true, code: 'rate_limited' })
    expect(await adapter.reply(instagramApp, replyInput(igAccount, { targetExternalId: '17900' }))).toMatchObject({ kind: 'failed', retryable: false, code: 'channel_inactive', reauth: true })
  })

  it('replies on graph.instagram.com with the account token and names its own permission', async () => {
    const { adapter, calls } = instagramLogin([json({ id: '17999' }), graphError(403, 10, { message: 'Requires instagram_business_manage_comments permission' })])
    expect(adapter.replyRules('instagram_account')).toEqual({ permission: 'instagram_business_manage_comments', maxLength: 2_200 })
    expect(await adapter.reply(instagramApp, replyInput(igAccount, { targetExternalId: '17900' }))).toEqual({ kind: 'sent', externalId: '17999' })
    expect(calls[0]!.url.href.startsWith('https://graph.instagram.com/v26.0/17900/replies')).toBe(true)
    expect((calls[0]!.body as URLSearchParams).has('appsecret_proof')).toBe(false)
    expect(await adapter.reply(instagramApp, replyInput(igAccount))).toMatchObject({ code: 'missing_permission', permission: 'instagram_business_manage_comments' })
  })

  it('reads the granted permissions from the code exchange, wrapped in data or not', async () => {
    for (const exchange of [
      { data: [{ access_token: 'short', user_id: '17841', permissions: 'instagram_business_basic,instagram_business_manage_comments' }] },
      { access_token: 'short', user_id: 17841, permissions: ['instagram_business_basic', 'instagram_business_manage_comments'] },
    ]) {
      const { adapter } = instagramLogin([json(exchange), json({ access_token: 'IGAA-long', token_type: 'bearer', expires_in: 5_183_944 }),
        json({ user_id: '17841', username: 'arcadegames' })])
      const [account] = await adapter.finishConnect(instagramApp, 'code')
      expect(account).toMatchObject({ externalId: '17841', token: 'IGAA-long', grantedScopes: ['instagram_business_basic', 'instagram_business_manage_comments'] })
    }
    const { adapter } = instagramLogin([json({ access_token: 'short' }), json({ access_token: 'IGAA-long', expires_in: 5_183_944 }), json({ user_id: '17841' })])
    expect((await adapter.finishConnect(instagramApp, 'code'))[0]!.grantedScopes).toBeUndefined()
  })
})

describe('YouTube replies', () => {
  it('asks for youtube.force-ssl and records the granted scopes at connect and renewal', async () => {
    expect(defaultYoutubeScopes).toContain(youtubeReplyScope)
    const { adapter } = youtube([
      json({ access_token: 'ya29.new', expires_in: 3599, refresh_token: '1//refresh', scope: `https://www.googleapis.com/auth/youtube.upload ${youtubeReplyScope}` }),
      json({ items: [{ id: ytChannel.externalId, snippet: { title: 'Arcade Games' } }] }),
      json({ access_token: 'ya29.renewed', expires_in: 3599, scope: 'https://www.googleapis.com/auth/youtube.upload' }),
    ])
    expect((await adapter.finishConnect(googleApp, 'code'))[0]!.grantedScopes).toEqual(['https://www.googleapis.com/auth/youtube.upload', youtubeReplyScope])
    expect((await adapter.refreshCredential(googleApp, { accessToken: 'old', refreshToken: '1//refresh', expiresAt: null })).grantedScopes)
      .toEqual(['https://www.googleapis.com/auth/youtube.upload'])
    expect(new URL(adapter.authorizeUrl(googleApp, 'state')).searchParams.get('scope')).toContain('youtube.force-ssl')
  })

  it('inserts a reply under the top-level comment and links to it on the video', async () => {
    const { adapter, calls } = youtube([json({ id: 'Ug1.r9', snippet: { textOriginal: 'Grazie mille!', publishedAt: '2030-01-01T10:00:00Z' } })])
    expect(adapter.replyRules('youtube_channel')).toEqual({ permission: youtubeReplyScope, maxLength: 10_000 })
    expect(await adapter.reply(googleApp, replyInput(ytChannel, { postExternalId: 'vid00000001', targetExternalId: 'Ug1' })))
      .toEqual({ kind: 'sent', externalId: 'Ug1.r9', url: 'https://www.youtube.com/watch?v=vid00000001&lc=Ug1.r9' })
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.href).toBe('https://www.googleapis.com/youtube/v3/comments?part=snippet')
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ snippet: { parentId: 'Ug1', textOriginal: 'Grazie mille!' } })
  })

  it('deletes a reply of the channel, and tells a comment that is gone', async () => {
    const { adapter, calls } = youtube([() => new Response(null, { status: 204 })])
    const input = { channel: ytChannel, token: 'token-abc', replyExternalId: 'Ug1.r1' }
    expect(await adapter.deleteReply(googleApp, input)).toEqual({ kind: 'done' })
    expect([calls[0]!.method, calls[0]!.url.href]).toEqual(['DELETE', 'https://www.googleapis.com/youtube/v3/comments?id=Ug1.r1'])
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [googleError(400, 'processingFailure'), { retryable: false, code: 'comment_gone' }],
      [googleError(404, 'commentNotFound'), { retryable: false, code: 'comment_gone' }],
      [googleError(403, 'forbidden'), { retryable: false, code: 'not_allowed' }],
      [googleError(403, 'quotaExceeded'), { retryable: false, code: 'quota_exceeded' }],
    ]
    for (const [answer, expected] of cases) expect(await youtube([answer]).adapter.deleteReply(googleApp, input)).toMatchObject({ kind: 'failed', ...expected })
  })

  it('replaces the text of a reply of the channel', async () => {
    const { adapter, calls } = youtube([json({ id: 'Ug1.r1' })])
    const input = { channel: ytChannel, token: 'token-abc', replyExternalId: 'Ug1.r1', text: 'Grazie, a presto!' }
    expect(await adapter.editReply(googleApp, input)).toEqual({ kind: 'done' })
    expect([calls[0]!.method, calls[0]!.url.href]).toEqual(['PUT', 'https://www.googleapis.com/youtube/v3/comments?part=snippet'])
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ id: 'Ug1.r1', snippet: { textOriginal: 'Grazie, a presto!' } })
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [googleError(404, 'commentNotFound'), { retryable: false, code: 'comment_gone' }],
      [googleError(403, 'forbidden'), { retryable: false, code: 'not_allowed' }],
      [googleError(403, 'quotaExceeded'), { retryable: false, code: 'quota_exceeded' }],
    ]
    for (const [answer, expected] of cases) expect(await youtube([answer]).adapter.editReply(googleApp, input)).toMatchObject({ kind: 'failed', ...expected })
  })

  it('deletes a video of the channel, one already gone included', async () => {
    const { adapter, calls } = youtube([() => new Response(null, { status: 204 })])
    const input = { channel: ytChannel, token: 'token-abc', postExternalId: 'video1' }
    expect(await adapter.deletePost(googleApp, input)).toEqual({ kind: 'done' })
    expect([calls[0]!.method, calls[0]!.url.href]).toEqual(['DELETE', 'https://www.googleapis.com/youtube/v3/videos?id=video1'])
    expect(await youtube([googleError(404, 'videoNotFound')]).adapter.deletePost(googleApp, input)).toEqual({ kind: 'done' })
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [googleError(404, 'notFound'), { retryable: false }],
      [googleError(403, 'forbidden'), { retryable: false, code: 'not_allowed' }],
      [googleError(403, 'quotaExceeded'), { retryable: false, code: 'quota_exceeded' }],
    ]
    for (const [answer, expected] of cases) expect(await youtube([answer]).adapter.deletePost(googleApp, input)).toMatchObject({ kind: 'failed', ...expected })
  })

  it('edits a video\'s title and description, sending back what YouTube would clear', async () => {
    const input = { channel: ytChannel, token: 'token-abc', postExternalId: 'video1', content: 'New description' }
    const snippet = { channelId: ytChannel.externalId, title: 'Old title', description: 'Old', categoryId: '22', tags: ['a', 'b'], defaultAudioLanguage: 'it', publishedAt: '2026-11-01T00:00:00Z' }
    const found = json({ items: [{ id: 'video1', snippet }] })
    const { adapter, calls } = youtube([found, json({ id: 'video1' }), found, json({ id: 'video1' })])
    expect(await adapter.editPost(googleApp, input)).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.href])).toEqual([['GET', 'https://www.googleapis.com/youtube/v3/videos?part=snippet&id=video1'],
      ['PUT', 'https://www.googleapis.com/youtube/v3/videos?part=snippet']])
    const kept = { categoryId: '22', tags: ['a', 'b'], defaultAudioLanguage: 'it' }
    expect(JSON.parse(String(calls[1]!.body))).toEqual({ id: 'video1', snippet: { ...kept, title: 'Old title', description: 'New description' } })
    await adapter.editPost(googleApp, { ...input, title: 'New title' })
    expect(JSON.parse(String(calls[3]!.body))).toMatchObject({ snippet: { title: 'New title' } })
    const cases: Array<[Reply[], Record<string, unknown>]> = [
      [[json({ items: [] })], { retryable: false, code: 'post_gone' }],
      [[json({ items: [{ id: 'video1', snippet: { ...snippet, channelId: 'UCother' } }] })], { retryable: false, code: 'not_supported' }],
      [[timeout], { retryable: true, code: 'platform_error' }],
      [[found, timeout], { retryable: true, code: 'platform_error' }],
      [[found, googleError(404, 'videoNotFound')], { retryable: false, code: 'post_gone' }],
      [[found, googleError(403, 'forbidden')], { retryable: false, code: 'not_allowed' }],
      [[found, googleError(403, 'quotaExceeded')], { retryable: false, code: 'quota_exceeded' }],
    ]
    for (const [answers, expected] of cases) expect(await youtube(answers).adapter.editPost(googleApp, input)).toMatchObject({ kind: 'failed', ...expected })
    expect(() => adapter.checkPostEdit('youtube_channel', { content: '', title: 'Fine' })).not.toThrow()
    expect(() => adapter.checkPostEdit('youtube_channel', { content: 'a < b' })).toThrow('without < or >')
    expect(() => adapter.checkPostEdit('youtube_channel', { content: '', title: 'x'.repeat(101) })).toThrow('100 characters')
  })

  it('hides a comment by holding it for review, which can be taken back, and shows it again', async () => {
    const { adapter, calls } = youtube([() => new Response(null, { status: 204 }), () => new Response(null, { status: 204 })])
    const input = { channel: ytChannel, token: 'token-abc', commentExternalId: 'Ug1' }
    expect(await adapter.hideComment(googleApp, { ...input, hidden: true })).toEqual({ kind: 'done' })
    expect(await adapter.hideComment(googleApp, { ...input, hidden: false })).toEqual({ kind: 'done' })
    expect(calls.map(call => [call.method, call.url.href])).toEqual(['heldForReview', 'published']
      .map(status => ['POST', `https://www.googleapis.com/youtube/v3/comments/setModerationStatus?id=Ug1&moderationStatus=${status}`]))
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { retryable: true, code: 'platform_error' }],
      [googleError(500, 'backendError'), { retryable: true, code: 'platform_error' }],
      [googleError(403, 'quotaExceeded'), { retryable: false, code: 'quota_exceeded' }],
      [googleError(403, 'insufficientPermissions'), { retryable: false, code: 'missing_permission', permission: youtubeReplyScope }],
      [googleError(400, 'processingFailure'), { retryable: false, code: 'not_allowed' }],
      [googleError(403, 'forbidden'), { retryable: false, code: 'not_allowed' }],
    ]
    for (const [answer, expected] of cases) expect(await youtube([answer]).adapter.hideComment(googleApp, { ...input, hidden: true })).toMatchObject({ kind: 'failed', ...expected })
  })

  it('maps refusals, quota and lost answers', async () => {
    const cases: Array<[Reply, Record<string, unknown>]> = [
      [timeout, { kind: 'uncertain', code: 'response_lost' }],
      [googleError(500, 'backendError'), { kind: 'uncertain', code: 'platform_error' }],
      [refused, { kind: 'uncertain', code: 'response_lost' }],
      [googleError(403, 'quotaExceeded'), { kind: 'failed', retryable: false, code: 'quota_exceeded' }],
      [googleError(403, 'rateLimitExceeded'), { kind: 'failed', retryable: true, code: 'rate_limited' }],
      [googleError(403, 'insufficientPermissions'), { kind: 'failed', retryable: false, code: 'missing_permission', permission: youtubeReplyScope }],
      // `forbidden` is about this comment or video, not the grant's scopes.
      [googleError(403, 'forbidden'), { kind: 'failed', retryable: false, code: 'reply_not_allowed' }],
      [googleError(401, 'authError'), { kind: 'failed', code: 'channel_inactive', reauth: true }],
      [googleError(404, 'parentCommentNotFound'), { kind: 'failed', code: 'comment_gone' }],
      [googleError(400, 'commentTextTooLong'), { kind: 'failed', code: 'text_too_long' }],
      [googleError(400, 'operationNotSupported'), { kind: 'failed', code: 'reply_not_allowed' }],
      [googleError(400, 'processingFailure'), { kind: 'failed', retryable: false, code: 'rejected' }],
    ]
    for (const [reply, expected] of cases) {
      const { adapter } = youtube([reply])
      expect(await adapter.reply(googleApp, replyInput(ytChannel))).toMatchObject(expected)
    }
  })

  it('finds the channel\'s own reply by its author channel and original text', async () => {
    const reply = (id: string, author: string, extra: Record<string, unknown> = {}) => ({ id, snippet: { authorChannelId: { value: author },
      textDisplay: 'Grazie mille!', publishedAt: '2030-01-01T10:01:00Z', ...extra } })
    const { adapter, calls } = youtube([json({ nextPageToken: 'p2', items: [reply('Ug1.a', 'UCother0000000000000000000')] }),
      json({ items: [reply('Ug1.b', ytChannel.externalId, { textOriginal: 'Grazie  mille!', textDisplay: 'Grazie mille! (edited)' })] })])
    let spent = 0
    expect(await adapter.findReply(googleApp, findInput(ytChannel, { postExternalId: 'vid00000001', targetExternalId: 'Ug1', spendCall: () => { spent++ } })))
      .toEqual({ kind: 'found', externalId: 'Ug1.b', url: 'https://www.youtube.com/watch?v=vid00000001&lc=Ug1.b' })
    expect(spent).toBe(1)
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ part: 'snippet', parentId: 'Ug1', maxResults: '100', textFormat: 'plainText' })
    expect(calls[1]!.url.searchParams.get('pageToken')).toBe('p2')
    const quota = youtube([googleError(403, 'quotaExceeded')])
    await expect(quota.adapter.findReply(googleApp, findInput(ytChannel))).rejects.toBeInstanceOf(RateLimited)
  })
})
