import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { toNodeHandler } from 'h3/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { PlatformAdapter } from '../src/platforms/types.js'
import { storeCredential } from '../src/credentials.js'
import type { Database } from '../src/db/client.js'
import {
  brandDayRollups, browserAccounts, channels, conversations, directMessages, jobs, learnedAnswers, media, mentionChecks, mentions, oauthStates, outgoingMessages, postImports, postResponses, providerApps, replies, webhooks,
} from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { claimNext } from '../src/jobs/worker.js'
import { messageDigest, replyDigest } from '../src/digests.js'
import { messageRequestKey } from '../src/messages.js'
import { replyRequestKey } from '../src/replies.js'
import { createWebhook } from '../src/webhooks.js'
import { engagementCommentDigest, engagementCommentRequestKey } from '../src/engagement.js'
import { mentionAnswerDigest, mentionAnswerRequestKey } from '../src/mention-answers.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const token = 's'.repeat(48)
const hex = () => randomBytes(32).toString('hex')

/**
 * One service token serves every tenant, so the engine keeps tenants apart by
 * the organization ID on each row. Tenant B asks every tenant-scoped route
 * about tenant A's rows, by their real IDs, and must learn nothing and change
 * nothing. The last case fails when a route is added to src/http/app.ts
 * without a probe here (or a reason it needs none).
 */
describe.skipIf(!required)('tenant isolation over HTTP, on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let server: Server
  let base: string
  const a = `tenant-a-${randomUUID()}`
  const b = `tenant-b-${randomUUID()}`
  const now = new Date('2030-01-01T10:00:00Z')
  const ids = {} as Record<'channel' | 'job' | 'postId' | 'media' | 'browserAccount' | 'response' | 'replyKey' | 'conversation' | 'directMessage' | 'messageKey'
    | 'learned' | 'webhook', string>
  const probed = new Set<string>()

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    context = { db, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['tenant-a-app', 'fictional-secret'], ['tenant-a-wa', 'fictional-secret']]), now: () => now, outsidePosts: true,
      runner: { info: async () => ({ publicKey: randomBytes(32).toString('base64url') }) } as unknown as RunnerClient }
    await db.insert(providerApps).values([
      { id: 'tenant-a-app', platform: 'meta', externalAppId: '901', ownerKind: 'tenant', ownerOrganizationId: a, secretRef: 'tenant-a-app' },
      { id: 'tenant-a-wa', platform: 'whatsapp', externalAppId: '902', ownerKind: 'tenant', ownerOrganizationId: a, secretRef: 'tenant-a-wa' },
    ])
    const [channel] = await db.insert(channels).values({ organizationId: a, providerAppId: 'tenant-a-app', platform: 'meta', kind: 'facebook_page',
      externalId: '100000000000001', name: 'Fictional Bakery A' }).returning()
    ids.channel = channel!.id
    await storeCredential(context, db, channel!.id, { accessToken: 'fictional-page-token', expiresAt: null })
    ids.postId = `post-${randomUUID()}`
    const payload = { content: 'Fresh bread today', mediaIds: [], settings: {}, approvedByUserId: 'user-a', approvedAt: now.toISOString() }
    const [job] = await db.insert(jobs).values({ organizationId: a, postId: ids.postId, revision: 1, channelId: channel!.id, payload, payloadHash: hex(),
      publishAt: now, notBefore: now, state: 'published', receipt: { externalId: '100000000000001_1', settledBy: 'worker' } }).returning()
    ids.job = job!.id
    await db.insert(jobs).values({ organizationId: a, postId: 'platform:outside-a', revision: 1, channelId: channel!.id, origin: 'platform', payload, payloadHash: hex(),
      publishAt: now, notBefore: now, state: 'published', receipt: { externalId: 'outside-a', settledBy: 'worker' } })
    await db.insert(postImports).values({ channelId: channel!.id, organizationId: a, requestedAt: now, nextAttemptAt: now })
    await db.insert(mentions).values({ organizationId: a, channelId: channel!.id, externalId: 'mention-a', kind: 'tag', text: 'Best bakery', publishedAt: now, firstSeenAt: now })
    await db.insert(mentionChecks).values({ organizationId: a, channelId: channel!.id, state: 'ok', nextCheckAt: now })
    const [file] = await db.insert(media).values({ organizationId: a, name: 'menu.png', mimeType: 'image/png', sizeBytes: 4, sha256: hex() }).returning()
    ids.media = file!.id
    const [account] = await db.insert(browserAccounts).values({ organizationId: a, platform: 'tiktok', handle: 'fictional.bakery',
      ephemeralPublicKey: randomBytes(32), nonce: randomBytes(24), ciphertext: randomBytes(48) }).returning()
    ids.browserAccount = account!.id
    const [response] = await db.insert(postResponses).values({ organizationId: a, channelId: channel!.id, jobId: job!.id, externalId: 'c-1',
      text: 'Do you open on Sunday?', publishedAt: now, firstSeenAt: now, updatedAt: now }).returning()
    ids.response = response!.id
    ids.replyKey = hex()
    await db.insert(replies).values({ organizationId: a, channelId: channel!.id, jobId: job!.id, requestKey: ids.replyKey, replyId: 'reply-a', revision: 1,
      digest: hex(), parentExternalId: 'c-1', targetExternalId: 'c-1', text: 'Yes, until noon.', approvedByUserId: 'user-a', approvedAt: now,
      sendAt: new Date(now.getTime() + 3_600_000), notBefore: new Date(now.getTime() + 3_600_000) })
    const [conversation] = await db.insert(conversations).values({ organizationId: a, channelId: channel!.id, platform: 'messenger', externalId: 't_1',
      participantExternalId: '2400001', participantName: 'A Customer', updatedTime: now, lastMessageAt: now }).returning()
    ids.conversation = conversation!.id
    const [message] = await db.insert(directMessages).values({ organizationId: a, channelId: channel!.id, conversationId: conversation!.id, externalId: 'm_1',
      direction: 'in', text: 'Hello', sentAt: now, firstSeenAt: now }).returning()
    ids.directMessage = message!.id
    ids.messageKey = hex()
    await db.insert(outgoingMessages).values({ organizationId: a, channelId: channel!.id, conversationId: conversation!.id, requestKey: ids.messageKey,
      messageId: 'message-a', revision: 1, digest: hex(), text: 'Hi there', approvedByUserId: 'user-a', approvedAt: now,
      sendAt: new Date(now.getTime() + 3_600_000), notBefore: new Date(now.getTime() + 3_600_000) })
    const [learned] = await db.insert(learnedAnswers).values({ organizationId: a, channelId: channel!.id, kind: 'message', fingerprint: hex().slice(0, 32),
      inboundText: 'Hello', normalizedText: 'hello', inboundAt: now, replyText: 'Hi there', edited: false, approvedByUserId: 'user-a', approvedAt: now }).returning()
    ids.learned = learned!.id
    ids.webhook = (await createWebhook(context, a, { url: 'https://hooks.example.com/a', eventTypes: ['post.published'], channelIds: null, description: null })).webhook.id
    await db.insert(brandDayRollups).values({ organizationId: a, channelId: channel!.id, day: '2029-12-31', views: 42, engagements: 3, followers: 10, collectedAt: now })

    server = createServer(toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }, 120_000)
  afterAll(async () => {
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve())
    await fixture?.cleanup()
  }, 30_000)

  /** Calls a route as the control plane, recording its pattern as probed. */
  async function call(route: string, path: string, init: { method?: string, body?: unknown } = {}) {
    probed.add(route)
    const result = await fetch(`${base}${path}`, { method: init.method ?? route.split(' ')[0],
      headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) })
    const text = await result.text()
    return { status: result.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> }
  }
  const tenantB = (path: string) => `/v1/tenants/${b}${path}`

  it('lists nothing of tenant A to tenant B', async () => {
    expect(await call('GET /v1/tenants/:org/channels', tenantB('/channels'))).toEqual({ status: 200, body: { channels: [] } })
    expect(await call('GET /v1/tenants/:org/browser-accounts', tenantB('/browser-accounts'))).toEqual({ status: 200, body: { accounts: [] } })
    expect(await call('GET /v1/jobs', `/v1/jobs?organizationId=${b}&postId=${ids.postId}`)).toEqual({ status: 200, body: { jobs: [] } })
    expect(await call('GET /v1/jobs/attempts', `/v1/jobs/attempts?organizationId=${b}&jobIds=${ids.job}`)).toEqual({ status: 200, body: { jobs: [] } })
    expect(await call('GET /v1/tenants/:org/metrics', tenantB(`/metrics?jobIds=${ids.job}`))).toEqual({ status: 200, body: { metrics: [] } })
    expect(await call('GET /v1/tenants/:org/metrics/history', tenantB(`/metrics/history?jobIds=${ids.job}`))).toEqual({ status: 200, body: { history: [] } })
    expect(await call('GET /v1/tenants/:org/metrics/days', tenantB(`/metrics/days?jobIds=${ids.job}`))).toEqual({ status: 200, body: { days: [] } })
    expect(await call('GET /v1/tenants/:org/metrics/rollups', tenantB(`/metrics/rollups?channelIds=${ids.channel}`))).toEqual({ status: 200, body: { rollups: [] } })
    expect(await call('GET /v1/tenants/:org/metrics/rollups', `/v1/tenants/${a}/metrics/rollups?channelIds=${ids.channel}`))
      .toEqual({ status: 200, body: { rollups: [{ channelId: ids.channel, day: '2029-12-31', views: 42, engagements: 3, followers: 10 }] } })
    expect(await call('GET /v1/tenants/:org/channel-metrics', tenantB(`/channel-metrics?channelIds=${ids.channel}`))).toEqual({ status: 200, body: { channels: [] } })
    await db.update(jobs).set({ deletedAt: now }).where(eq(jobs.id, ids.job!))
    const since = `since=${new Date(now.getTime() - 60_000).toISOString()}`
    expect(await call('GET /v1/tenants/:org/deleted-posts', tenantB(`/deleted-posts?${since}`))).toEqual({ status: 200, body: { posts: [] } })
    expect(await call('GET /v1/tenants/:org/deleted-posts', `/v1/tenants/${a}/deleted-posts?${since}`)).toMatchObject({ body: { posts: [{ jobId: ids.job }] } })
    await db.update(jobs).set({ deletedAt: null }).where(eq(jobs.id, ids.job!))
    expect(await call('GET /v1/tenants/:org/responses', tenantB(`/responses?jobIds=${ids.job}`)))
      .toEqual({ status: 200, body: { responses: [], status: [], cursor: null, next: null } })
    expect(await call('GET /v1/tenants/:org/outside-posts', tenantB('/outside-posts'))).toEqual({ status: 200, body: { posts: [] } })
    expect(await call('GET /v1/tenants/:org/outside-posts', `/v1/tenants/${a}/outside-posts`)).toMatchObject({ body: { posts: [{ externalId: 'outside-a' }] } })
    expect(await call('GET /v1/tenants/:org/outside-posts', tenantB(`/outside-posts?${since}`))).toEqual({ status: 200, body: { posts: [], next: null } })
    expect(await call('GET /v1/tenants/:org/outside-posts', `/v1/tenants/${a}/outside-posts?${since}`)).toMatchObject({ body: { posts: [{ externalId: 'outside-a' }], next: null } })
    // Only YouTube channels and Instagram accounts have an import: tenant A's is one for the moment.
    await db.update(channels).set({ kind: 'instagram_account' }).where(eq(channels.id, ids.channel))
    context.adapters.set('meta', { postHistory: async () => ({ posts: [] }) } as unknown as PlatformAdapter)
    expect(await call('GET /v1/tenants/:org/post-imports', tenantB('/post-imports'))).toEqual({ status: 200, body: { imports: [] } })
    expect(await call('GET /v1/tenants/:org/post-imports', `/v1/tenants/${a}/post-imports`)).toMatchObject({ body: { imports: [{ channelId: ids.channel }] } })
    context.adapters.delete('meta')
    await db.update(channels).set({ kind: 'facebook_page' }).where(eq(channels.id, ids.channel))
    expect(await call('GET /v1/tenants/:org/mentions', tenantB(`/mentions?channelId=${ids.channel}`))).toEqual({ status: 200, body: { mentions: [], channels: [], next: null, drafts: false } })
    expect(await call('GET /v1/tenants/:org/mentions', `/v1/tenants/${a}/mentions`)).toMatchObject({ body: { mentions: [{ externalId: 'mention-a' }], channels: [{ state: 'ok' }] } })
    expect(await call('GET /v1/tenants/:org/replies', tenantB(`/replies?requestKeys=${ids.replyKey}`))).toEqual({ status: 200, body: { replies: [] } })
    expect(await call('GET /v1/tenants/:org/conversations', tenantB('/conversations'))).toMatchObject({ status: 200, body: { conversations: [] } })
    expect(await call('GET /v1/tenants/:org/messages', tenantB(`/messages?requestKeys=${ids.messageKey}`))).toEqual({ status: 200, body: { messages: [] } })
    expect(await call('GET /v1/tenants/:org/learned-answers', tenantB('/learned-answers'))).toMatchObject({ status: 200, body: { learnedAnswers: [] } })
    expect(await call('GET /v1/tenants/:org/webhooks', tenantB('/webhooks'))).toEqual({ status: 200, body: { webhooks: [] } })
    expect(await call('GET /v1/tenants/:org/publishing', tenantB('/publishing'))).toMatchObject({ status: 200, body: { paused: false, pausedChannelIds: [] } })
    // B has no answering settings of its own; it never sees another tenant's.
    expect(await call('GET /v1/tenants/:org/answering', tenantB('/answering'))).toMatchObject({ status: 404 })
  })

  it('answers 404 to tenant B for every row of tenant A it names', async () => {
    const notFound = async (route: string, path: string, init: { method?: string, body?: unknown } = {}) => {
      const result = await call(route, path, init)
      expect({ route, status: result.status, error: result.body?.error }).toEqual({ route, status: 404, error: 'not_found' })
    }
    await notFound('POST /v1/connect/start', '/v1/connect/start', { body: { organizationId: b, providerAppId: 'tenant-a-app' } })
    const offered = [{ externalId: 'accounts/1/locations/2', name: 'Fictional Bakery A', detail: null }]
    await db.insert(oauthStates).values({ stateHash: createHash('sha256').update('fictional-state-of-tenant-a').digest('hex'), organizationId: a, providerAppId: 'tenant-a-app', offeredAccounts: offered,
      usedAt: now, expiresAt: new Date(now.getTime() + 60_000) })
    await notFound('POST /v1/connect/choice', '/v1/connect/choice', { body: { organizationId: b, state: 'fictional-state-of-tenant-a' } })
    expect(await call('POST /v1/connect/choice', '/v1/connect/choice', { body: { organizationId: a, state: 'fictional-state-of-tenant-a' } })).toMatchObject({ status: 200, body: { accounts: offered } })
    await notFound('GET /v1/tenants/:org/channels/:channel/place', tenantB(`/channels/${ids.channel}/place`))
    await notFound('GET /v1/tenants/:org/channels/:channel/audio', tenantB(`/channels/${ids.channel}/audio?q=x`))
    await notFound('GET /v1/tenants/:org/channels/:channel/audience', tenantB(`/channels/${ids.channel}/audience`))
    await notFound('GET /v1/tenants/:org/channels/:channel/invites', tenantB(`/channels/${ids.channel}/invites`))
    await notFound('PUT /v1/tenants/:org/channels/:channel/invites/:media', tenantB(`/channels/${ids.channel}/invites/900`), { body: { accept: true, byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/channels/:channel/post-import', tenantB(`/channels/${ids.channel}/post-import`))
    await notFound('POST /v1/tenants/:org/channels/:channel/disable', tenantB(`/channels/${ids.channel}/disable`))
    await notFound('GET /v1/tenants/:org/media/:media', tenantB(`/media/${ids.media}`))
    expect(await call('GET /v1/tenants/:org/media', tenantB(`/media?ids=${ids.media}`))).toMatchObject({ status: 200, body: { media: [] } })
    expect(await call('POST /v1/tenants/:org/media/keep', tenantB('/media/keep'), { body: { mediaIds: [ids.media], until: new Date(now.getTime() + 86_400_000).toISOString() } }))
      .toMatchObject({ status: 200, body: { missing: [ids.media] } })
    await notFound('POST /v1/tenants/:org/browser-accounts/:account/login', tenantB(`/browser-accounts/${ids.browserAccount}/login`))
    await notFound('GET /v1/tenants/:org/browser-accounts/:account/login/:action', tenantB(`/browser-accounts/${ids.browserAccount}/login/${randomUUID()}`))
    await notFound('POST /v1/jobs', '/v1/jobs', { body: { organizationId: b, postId: 'post-b', revision: 1, approvedByUserId: 'user-b', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + 3_600_000).toISOString(), content: 'Hello', mediaIds: [ids.media], channels: [{ channelId: ids.channel }] } })
    await notFound('POST /v1/jobs/check', '/v1/jobs/check', { body: { organizationId: b, content: 'Hello', mediaIds: [], channels: [{ channelId: ids.channel }] } })
    await notFound('POST /v1/jobs/cancel', '/v1/jobs/cancel', { body: { organizationId: b, postId: ids.postId, revision: 1 } })
    await notFound('POST /v1/jobs/restore', '/v1/jobs/restore', { body: { organizationId: b, postId: ids.postId, revision: 1 } })
    await notFound('POST /v1/jobs/:id/resolve', `/v1/jobs/${ids.job}/resolve`, { body: { organizationId: b, outcome: 'not_published', resolvedByUserId: 'user-b' } })
    await notFound('POST /v1/jobs/:id/reconcile', `/v1/jobs/${ids.job}/reconcile`, { body: { organizationId: b } })
    await notFound('POST /v1/jobs/:id/delete', `/v1/jobs/${ids.job}/delete`, { body: { organizationId: b, byUserId: 'user-b' } })
    await notFound('POST /v1/jobs/:id/edit', `/v1/jobs/${ids.job}/edit`, { body: { organizationId: b, byUserId: 'user-b', content: 'Hijacked' } })
    await notFound('GET /v1/jobs/:id/comments', `/v1/jobs/${ids.job}/comments?organizationId=${b}`)
    await notFound('GET /v1/jobs/:id/collaborators', `/v1/jobs/${ids.job}/collaborators?organizationId=${b}`)
    await notFound('PUT /v1/jobs/:id/comments', `/v1/jobs/${ids.job}/comments`, { body: { organizationId: b, byUserId: 'user-b', open: false } })
    await notFound('POST /v1/jobs/:id/follow-up/retry', `/v1/jobs/${ids.job}/follow-up/retry`, { body: { organizationId: b, approvedByUserId: 'user-b', approvedAt: now.toISOString() } })
    await notFound('POST /v1/jobs/:id/retry', `/v1/jobs/${ids.job}/retry`, { body: { organizationId: b, approvedByUserId: 'user-b', approvedAt: now.toISOString() } })
    const replyText = 'Hijacked'
    const replyDigestB = replyDigest({ jobId: ids.job, parentExternalId: 'c-1', text: replyText })
    await notFound('POST /v1/tenants/:org/replies', tenantB('/replies'), { body: { requestKey: replyRequestKey(b, 'reply-b', 1, replyDigestB), replyId: 'reply-b',
      revision: 1, digest: replyDigestB, jobId: ids.job, parentExternalId: 'c-1', text: replyText, approvedByUserId: 'user-b', approvedAt: now.toISOString(),
      sendAt: now.toISOString() } })
    await notFound('POST /v1/tenants/:org/replies/:key/cancel', tenantB(`/replies/${ids.replyKey}/cancel`))
    await notFound('POST /v1/tenants/:org/replies/:key/resolve', tenantB(`/replies/${ids.replyKey}/resolve`), { body: { outcome: 'sent' } })
    await notFound('POST /v1/tenants/:org/replies/:key/edit', tenantB(`/replies/${ids.replyKey}/edit`), { body: { text: 'Ciao', byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/replies/:key/delete', tenantB(`/replies/${ids.replyKey}/delete`), { body: { byUserId: 'user-b' } })
    const [mentionA] = await db.select({ id: mentions.id }).from(mentions).where(eq(mentions.externalId, 'mention-a'))
    const answerDigestB = mentionAnswerDigest(mentionA!.id, replyText)
    await notFound('POST /v1/tenants/:org/mentions/:mention/answer', tenantB(`/mentions/${mentionA!.id}/answer`), { body: {
      requestKey: mentionAnswerRequestKey(b, 'answer-b', answerDigestB), answerId: 'answer-b', digest: answerDigestB, text: replyText, approvedByUserId: 'user-b', approvedAt: now.toISOString() } })
    await notFound('POST /v1/tenants/:org/mentions/:mention/answer/delete', tenantB(`/mentions/${mentionA!.id}/answer/delete`), { body: { byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/mentions/:mention/repost', tenantB(`/mentions/${mentionA!.id}/repost`), { body: { byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/mentions/:mention/repost/undo', tenantB(`/mentions/${mentionA!.id}/repost/undo`), { body: { byUserId: 'user-b' } })
    const commentDigestB = engagementCommentDigest({ videoId: 'videoTenantA', text: replyText })
    await notFound('POST /v1/tenants/:org/engagement-comments', tenantB('/engagement-comments'), { body: {
      requestKey: engagementCommentRequestKey(b, ids.channel, 1, commentDigestB), suggestionId: ids.channel, revision: 1, digest: commentDigestB,
      channelId: ids.channel, videoId: 'videoTenantA', text: replyText, approvedByUserId: 'user-b', approvedAt: now.toISOString() } })
    await notFound('POST /v1/tenants/:org/conversations/sync', tenantB('/conversations/sync'), { body: { channelId: ids.channel } })
    await notFound('GET /v1/tenants/:org/conversations/:conversation', tenantB(`/conversations/${ids.conversation}`))
    await notFound('GET /v1/tenants/:org/conversations/:conversation/messages', tenantB(`/conversations/${ids.conversation}/messages`))
    await notFound('PUT /v1/tenants/:org/conversations/:conversation/messages/:message/reaction',
      tenantB(`/conversations/${ids.conversation}/messages/${ids.directMessage}/reaction`), { body: { reaction: '👍', byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/conversations/:conversation/messages/:message/delete',
      tenantB(`/conversations/${ids.conversation}/messages/${ids.directMessage}/delete`), { body: { byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/conversations/:conversation/messages/:message/edit',
      tenantB(`/conversations/${ids.conversation}/messages/${ids.directMessage}/edit`), { body: { text: 'Hijacked', byUserId: 'user-b' } })
    await notFound('PUT /v1/tenants/:org/conversations/:conversation/blocked', tenantB(`/conversations/${ids.conversation}/blocked`), { body: { blocked: true, byUserId: 'user-b' } })
    await notFound('GET /v1/tenants/:org/conversations/:conversation/messages/:message/attachments/:index',
      tenantB(`/conversations/${ids.conversation}/messages/${ids.directMessage}/attachments/0`))
    await notFound('POST /v1/tenants/:org/whatsapp/numbers', tenantB('/whatsapp/numbers'), { body: { providerAppId: 'tenant-a-wa', businessAccountId: '1',
      phoneNumberId: '2', token: 'fictional-token-000000000' } })
    const messageDigestB = messageDigest({ conversationId: ids.conversation, text: 'Hijacked' })
    await notFound('POST /v1/tenants/:org/messages', tenantB('/messages'), { body: { requestKey: messageRequestKey(b, 'message-b', 1, messageDigestB),
      messageId: 'message-b', revision: 1, digest: messageDigestB, conversationId: ids.conversation, text: 'Hijacked', approvedByUserId: 'user-b',
      approvedAt: now.toISOString(), sendAt: now.toISOString() } })
    await notFound('PUT /v1/tenants/:org/responses/:response/hidden', tenantB(`/responses/${ids.response}/hidden`), { body: { hidden: true, byUserId: 'user-b' } })
    await notFound('PUT /v1/tenants/:org/responses/:response/liked', tenantB(`/responses/${ids.response}/liked`), { body: { liked: true, byUserId: 'user-b' } })
    await notFound('POST /v1/tenants/:org/messages/:key/cancel', tenantB(`/messages/${ids.messageKey}/cancel`))
    await notFound('POST /v1/tenants/:org/messages/:key/resolve', tenantB(`/messages/${ids.messageKey}/resolve`), { body: { outcome: 'sent' } })
    await notFound('PATCH /v1/tenants/:org/learned-answers/:id', tenantB(`/learned-answers/${ids.learned}`), { body: { replyText: 'Changed' } })
    await notFound('DELETE /v1/tenants/:org/learned-answers/:id', tenantB(`/learned-answers/${ids.learned}`))
    await notFound('PATCH /v1/tenants/:org/webhooks/:webhook', tenantB(`/webhooks/${ids.webhook}`), { body: { enabled: false } })
    await notFound('POST /v1/tenants/:org/webhooks/:webhook/rotate-secret', tenantB(`/webhooks/${ids.webhook}/rotate-secret`))
    await notFound('POST /v1/tenants/:org/webhooks/:webhook/test', tenantB(`/webhooks/${ids.webhook}/test`))
    await notFound('GET /v1/tenants/:org/webhooks/:webhook/deliveries', tenantB(`/webhooks/${ids.webhook}/deliveries`))
    await notFound('POST /v1/tenants/:org/webhooks/:webhook/deliveries/:delivery/redeliver', tenantB(`/webhooks/${ids.webhook}/deliveries/${randomUUID()}/redeliver`))
    await notFound('DELETE /v1/tenants/:org/webhooks/:webhook', tenantB(`/webhooks/${ids.webhook}`))
  })

  it('gives tenant B no way to tenant A\'s browser account', async () => {
    const slot = await call('GET /v1/tenants/:org/browser-accounts/slot', tenantB('/browser-accounts/slot?platform=tiktok&handle=fictional.bakery'))
    expect(slot).toMatchObject({ status: 200, body: { exists: false } })
    expect(slot.body.accountId).not.toBe(ids.browserAccount)
    // A's account ID under B is refused: a login is sealed to one account.
    expect(await call('POST /v1/tenants/:org/browser-accounts', tenantB('/browser-accounts'),
      { body: { accountId: ids.browserAccount, platform: 'tiktok', handle: 'fictional.bakery' } })).toMatchObject({ status: 409, body: { error: 'account_changed' } })
    const [account] = await db.select().from(browserAccounts).where(eq(browserAccounts.id, ids.browserAccount))
    expect(account!.organizationId).toBe(a)
  })

  it('binds a request key to its tenant, so B cannot submit under A\'s key', async () => {
    const result = await call('POST /v1/tenants/:org/replies', tenantB('/replies'), { body: { requestKey: ids.replyKey, replyId: 'reply-a', revision: 1,
      digest: replyDigest({ jobId: ids.job, parentExternalId: 'c-1', text: 'Yes, until noon.' }), jobId: ids.job, parentExternalId: 'c-1', text: 'Yes, until noon.',
      approvedByUserId: 'user-a', approvedAt: now.toISOString(), sendAt: new Date(now.getTime() + 3_600_000).toISOString() } })
    expect(result).toMatchObject({ status: 400, body: { error: 'request_key_mismatch' } })
  })

  it('lets tenant B change only its own rows', async () => {
    // Watching, bulk deletes and B's own settings touch nothing of A.
    expect(await call('POST /v1/tenants/:org/responses/watch', tenantB('/responses/watch'), { body: { jobIds: [ids.job] } })).toMatchObject({ status: 200 })
    expect(await call('DELETE /v1/tenants/:org/learned-answers', tenantB(`/learned-answers?channelId=${ids.channel}`))).toMatchObject({ status: 200 })
    expect(await call('PUT /v1/tenants/:org/publishing', tenantB('/publishing'), { body: { paused: true, pausedChannelIds: [ids.channel] } }))
      .toMatchObject({ status: 200, body: { paused: true } })
    expect(await call('DELETE /v1/tenants/:org', `/v1/tenants/${b}`, { body: { confirm: b } })).toMatchObject({ status: 200, body: { organizationId: b } })

    const [channel] = await db.select().from(channels).where(eq(channels.id, ids.channel))
    expect(channel!.status).toBe('active')
    const [job] = await db.select().from(jobs).where(eq(jobs.id, ids.job))
    expect(job!.state).toBe('published')
    expect((await db.select().from(replies).where(eq(replies.requestKey, ids.replyKey)))[0]!.state).toBe('queued')
    expect((await db.select().from(outgoingMessages).where(eq(outgoingMessages.requestKey, ids.messageKey)))[0]!.state).toBe('queued')
    expect(await db.select().from(learnedAnswers).where(eq(learnedAnswers.id, ids.learned))).toHaveLength(1)
    const [webhook] = await db.select().from(webhooks).where(eq(webhooks.id, ids.webhook))
    expect(webhook!.status).toBe('active')
    expect(await db.select({ keptUntil: media.keptUntil }).from(media).where(eq(media.id, ids.media))).toEqual([{ keptUntil: null }])
    expect(await db.select().from(conversations).where(eq(conversations.id, ids.conversation))).toHaveLength(1)

    // B's pause names A's channel, but a pause applies to the tenant that set it: A's queued job is still claimed.
    const payload = { content: 'Second post', mediaIds: [], settings: {}, approvedByUserId: 'user-a', approvedAt: now.toISOString() }
    const [queued] = await db.insert(jobs).values({ organizationId: a, postId: `post-${randomUUID()}`, revision: 1, channelId: ids.channel, payload,
      payloadHash: hex(), publishAt: now, notBefore: now }).returning()
    expect(await claimNext(context)).toMatchObject({ jobId: queued!.id, organizationId: a })
  })

  it('probes every route that is tenant-scoped or names a row', () => {
    // Routes with no tenant data, or none to leak: why each needs no probe.
    const exempt: Record<string, string> = {
      'GET /healthz': 'no token, no data',
      'GET /readyz': 'engine-wide counts only, no tenant data',
      'GET /v1/browser-runner': 'the runner\'s public key and screen address, the same for every tenant',
      'GET /v1/engine/metrics': 'engine-wide gauges with no tenant, name, ID or content in a label',
      'POST /v1/connect/finish': 'a state is spent only by its own tenant: tests/engine.integration.test.ts "uses each state once, only for its tenant"',
      'POST /v1/tenants/:org/media': 'stores a new file for the calling tenant only',
      'POST /v1/meta/notifications': 'IDs only; the engine reads the channels again, nothing from the body is trusted',
      'POST /v1/meta/signature': 'answers yes or no about a body the caller holds; names no tenant',
      'POST /v1/whatsapp/notifications': 'stored only for channels whose own app signed the body: tests/whatsapp.integration.test.ts',
      'PUT /v1/tenants/:org/answering': 'settings keyed by the organization ID; B writing its own is not a probe of A',
      'GET /v1/drafts/outbox': 'the control plane pulls every tenant\'s drafts; each carries its organizationId',
      'POST /v1/drafts/outbox/ack': 'acknowledges outbox IDs the control plane was given',
      'POST /v1/tenants/:org/drafts/revise': 'needs a drafting model; its lookup filters by organization: src/answering/revise.ts',
      'POST /v1/tenants/:org/bluesky/accounts': 'connects an account to the calling tenant only, and names no row: tests/bluesky.integration.test.ts',
      'POST /v1/tenants/:org/telegram/channels': 'connects a channel to the calling tenant only, and names no row; a bot another tenant uses is refused: tests/telegram.integration.test.ts',
      'POST /v1/tenants/:org/whatsapp/links': 'starts a pairing for the calling tenant only',
      'GET /v1/tenants/:org/whatsapp/links/:link': 'in-memory pairing checked by organization: tests/whatsapp-linked.integration.test.ts',
      'DELETE /v1/tenants/:org/whatsapp/links/:link': 'same lookup as the GET',
      'POST /v1/tenants/:org/webhooks': 'creates a webhook for the calling tenant; foreign channelIds are refused: tests/engine.integration.test.ts',
    }
    const source = readFileSync(new URL('../src/http/app.ts', import.meta.url), 'utf8')
    const routes = [...source.matchAll(/app\.(get|post|put|patch|delete)\('([^']+)'/g)].map(match => `${match[1]!.toUpperCase()} ${match[2]}`)
    expect(routes.length).toBeGreaterThan(50)
    const missing = routes.filter(route => !probed.has(route) && !(route in exempt))
    expect(missing).toEqual([])
    // An exempt route that no longer exists is removed here too.
    expect(Object.keys(exempt).filter(route => !routes.includes(route))).toEqual([])
  })
})
