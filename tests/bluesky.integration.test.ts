/* eslint-disable @typescript-eslint/no-explicit-any -- a fake server that keeps whatever JSON it was sent */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from 'h3/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { listChannels } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { collectDueConversations, listConversations, listConversationMessages } from '../src/conversations.js'
import { channelAccessToken } from '../src/credentials.js'
import type { Database } from '../src/db/client.js'
import { channels, providerApps } from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { submitJobs } from '../src/jobs/service.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { listOutgoingMessages, messageDigest, messageRequestKey, runMessages, submitMessage } from '../src/messages.js'
import { setMessageReaction } from '../src/reactions.js'
import { BlueskyAdapter } from '../src/platforms/bluesky/adapter.js'
import { listReplies, replyDigest, replyRequestKey, runReplies, submitReply } from '../src/replies.js'
import { collectDueResponses, readResponses } from '../src/responses.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const serviceToken = 'engine-service-token-for-tests-00000000'
const me = 'did:plc:bottega000000000000000000'
const anna = 'did:plc:anna00000000000000000000'
const appPassword = 'abcd-efgh-ijkl-mnop'

/** A small Bluesky: one account's posts, the comment of a person, and their conversation. */
class FakeBluesky {
  scope = 'com.atproto.appPassPrivileged'
  /** How long an access token lasts, in seconds. */
  lifetime = 7_200
  sessions = 0
  posts: Array<{ uri: string, cid: string, author: { did: string, handle: string }, record: any, indexedAt: string }> = []
  messages: Array<{ $type: string, id: string, rev: string, text: string, sender: { did: string }, sentAt: string, reactions: Array<{ value: string, sender: { did: string } }> }> = []

  private session() {
    this.sessions++
    const claims = Buffer.from(JSON.stringify({ scope: this.scope, exp: Math.floor(Date.now() / 1000) + this.lifetime })).toString('base64url')
    return { accessJwt: `access.${claims}.${this.sessions}`, refreshJwt: `refresh-${this.sessions}`, handle: 'bottega.bsky.social', did: me }
  }

  add(did: string, record: object) {
    const key = `3k${this.posts.length}`
    const post = { uri: `at://${did}/app.bsky.feed.post/${key}`, cid: `cid-${key}`, author: { did, handle: did === me ? 'bottega.bsky.social' : 'anna.bsky.social' }, record, indexedAt: new Date().toISOString() }
    this.posts.push(post)
    return post
  }

  readonly fetch = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = url.pathname.replace('/xrpc/', '')
    const body = init?.body ? JSON.parse(String(init.body)) as any : null
    const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
    const ref = (uri: string) => this.posts.find(post => post.uri === uri)
    if (method === 'com.atproto.server.createSession') return body.password === appPassword ? reply(this.session()) : reply({ error: 'AuthenticationRequired', message: 'Invalid identifier or password' }, 401)
    if (method === 'com.atproto.server.refreshSession') return reply(this.session())
    if (method === 'com.atproto.repo.createRecord') return reply(this.add(me, body.record))
    if (method === 'com.atproto.repo.getRecord') {
      const post = ref(`at://${me}/app.bsky.feed.post/${url.searchParams.get('rkey')}`)
      return post ? reply({ uri: post.uri, cid: post.cid, value: post.record }) : reply({ error: 'RecordNotFound' }, 400)
    }
    if (method === 'app.bsky.feed.getPosts') return reply({ posts: url.searchParams.getAll('uris').flatMap(uri => ref(uri) ?? []) })
    if (method === 'app.bsky.feed.getPostThread') {
      const node = (post: FakeBluesky['posts'][number]): object => ({ post, replies: this.posts.filter(other => other.record.reply?.parent.uri === post.uri).map(node) })
      return reply({ thread: node(ref(url.searchParams.get('uri')!)!) })
    }
    const convo = { id: 'convo1', members: [me, anna].map(did => ({ did, handle: did === anna ? 'anna.bsky.social' : 'bottega.bsky.social', displayName: 'Anna' })), lastMessage: this.messages.at(-1) }
    if (method === 'chat.bsky.convo.listConvos') return reply({ convos: this.messages.length ? [convo] : [] })
    if (method === 'chat.bsky.convo.getConvoForMembers') return reply({ convo })
    if (method === 'chat.bsky.convo.getMessages') return reply({ messages: [...this.messages].reverse() })
    if (method === 'chat.bsky.convo.sendMessage') return reply(this.write(me, body.message.text))
    if (method === 'chat.bsky.convo.addReaction' || method === 'chat.bsky.convo.removeReaction') {
      const message = this.messages.find(value => value.id === body.messageId)!
      message.reactions = [...message.reactions.filter(reaction => reaction.value !== body.value || reaction.sender.did !== me), ...(method.endsWith('addReaction') ? [{ value: body.value, sender: { did: me } }] : [])]
      return reply({ message })
    }
    throw new Error(`Unexpected request ${method}`)
  }) as typeof fetch

  write(did: string, text: string) {
    const message = { $type: 'chat.bsky.convo.defs#messageView', id: `m${this.messages.length + 1}`, rev: 'r', text, sender: { did }, sentAt: new Date().toISOString(), reactions: [] }
    this.messages.push(message)
    return message
  }
}

describe.skipIf(!required)('Bluesky accounts', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let bluesky: FakeBluesky
  let server: Server
  let base: string
  let org: string
  /** Added to the real clock, which the adapter's own times follow. */
  let ahead = 0

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
  }, 180_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate channels, provider_apps, events cascade')
    bluesky = new FakeBluesky()
    ahead = 0
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['bluesky', new BlueskyAdapter({ fetch: bluesky.fetch })]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map(), now: () => new Date(Date.now() + ahead) }
    server = createServer(toNodeHandler(createEngineApp(context, serviceToken)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return () => new Promise<void>(resolve => { server.close(() => resolve()) })
  })

  const post = async (body: object, organizationId = org) => {
    const response = await fetch(`${base}/v1/tenants/${organizationId}/bluesky/accounts`, { method: 'POST',
      headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as any }
  }
  const connect = async () => (await post({ identifier: '@bottega.bsky.social', appPassword })).body.channels[0]

  it('connects an account with an app password, which is kept nowhere', async () => {
    const { status, body } = await post({ identifier: '@bottega.bsky.social', appPassword })
    expect(status).toBe(201)
    expect(body.channels).toMatchObject([{ platform: 'bluesky', kind: 'bluesky_account', externalId: me, name: '@bottega.bsky.social', status: 'active', maxLength: 300, maxMedia: 4,
      replies: { available: true, maxLength: 300 }, messages: { available: true, maxLength: 1_000, reactions: ['❤️', '👍', '😂', '😮', '😢', '🙏'], quotes: true }, likesComments: true, deletesReplies: true, hidesComments: true, deletesPosts: ['post', 'thread'], editsPosts: [] }])
    expect(JSON.stringify(body)).not.toMatch(/access\.|refresh-|abcd/)
    const { rows } = await fixture.migrator.query(`select row_to_json(c)::text as row from channel_credentials c union all select row_to_json(c)::text from channels c
      union all select row_to_json(e)::text from events e union all select row_to_json(p)::text from provider_apps p`)
    expect(rows.map((row: { row: string }) => row.row).join()).not.toMatch(/abcd-efgh|refresh-1/)

    // Again, and for another organization: the same channel, and one of its own, on the one built-in app.
    expect((await connect()).id).toBe(body.channels[0].id)
    const other = await post({ identifier: 'bottega.bsky.social', appPassword }, `org-${randomUUID()}`)
    expect(other.body.channels[0].id).not.toBe(body.channels[0].id)
    expect((await db.select().from(providerApps)).map(app => app.id)).toEqual(['bluesky'])
  })

  it('takes only an app password, and says when Bluesky refuses it', async () => {
    const before = bluesky.sessions
    expect((await post({ identifier: 'bottega.bsky.social', appPassword: 'my own long password' })).status).toBe(400)
    expect((await post({ identifier: 'bottega.bsky.social', appPassword: 'aaaa-bbbb-cccc-dddd' })).body).toMatchObject({ error: 'login_refused' })
    expect(bluesky.sessions).toBe(before)
    expect(await listChannels(context, org)).toEqual([])
  })

  it('offers no messages with an app password that does not allow them', async () => {
    bluesky.scope = 'com.atproto.appPass'
    expect(await connect()).toMatchObject({ replies: { available: true }, messages: { available: false, reason: 'missing_permission' } })
  })

  it('renews its session when a token is about to end', async () => {
    bluesky.lifetime = 60
    const channel = await connect()
    bluesky.lifetime = 7_200
    const [row] = (await db.select().from(channels)).filter(value => value.id === channel.id)
    const app = { id: 'bluesky', platform: 'bluesky' as const, externalAppId: 'bsky.social', secret: '', settings: {} }
    expect(await channelAccessToken(context, row!, app)).toMatch(/\.2$/)
    expect(await channelAccessToken(context, row!, app)).toMatch(/\.2$/)
    expect(bluesky.sessions).toBe(2)
  })

  it('publishes, reads the comment under the post and answers it', async () => {
    const channel = await connect()
    const at = context.now!()
    await submitJobs(context, { organizationId: org, postId: randomUUID(), revision: 1, approvedByUserId: 'user-1', approvedAt: at.toISOString(), publishAt: new Date(at.getTime() + 6 * 60_000).toISOString(),
      content: 'Novità su bottega.it #brescia', mediaIds: [], channels: [{ channelId: channel.id, settings: {} }] })
    ahead = 6 * 60_000 + 1_000
    const claimed = await claimNext(context)
    expect(await executeClaimed(context, claimed!)).toMatchObject({ kind: 'published', url: `https://bsky.app/profile/${me}/post/3k0` })
    expect(bluesky.posts[0]!.record.facets).toHaveLength(2)

    const root = { uri: bluesky.posts[0]!.uri, cid: bluesky.posts[0]!.cid }
    const comment = bluesky.add(anna, { text: 'Bellissimo!', createdAt: new Date().toISOString(), reply: { root, parent: root } })
    ahead += 15 * 60_000
    await collectDueResponses(context)
    const { responses } = await readResponses(context, org, { limit: 10 })
    expect(responses).toMatchObject([{ externalId: comment.uri, text: 'Bellissimo!' }])

    const replyId = randomUUID()
    const jobId = claimed!.jobId
    const digest = replyDigest({ jobId, parentExternalId: comment.uri, text: 'Grazie!' })
    const requestKey = replyRequestKey(org, replyId, 1, digest)
    const sendAt = context.now!().toISOString()
    await submitReply(context, org, { requestKey, replyId, revision: 1, digest, jobId, parentExternalId: comment.uri, text: 'Grazie!', approvedByUserId: 'user-1', approvedAt: sendAt, sendAt })
    ahead += 1_000
    await runReplies(context)
    expect((await listReplies(context, org, [requestKey]))[0]).toMatchObject({ state: 'sent' })
    expect(bluesky.posts[2]!.record).toMatchObject({ text: 'Grazie!', reply: { root, parent: { uri: comment.uri, cid: comment.cid } } })
  })

  it('reads a person\'s message and answers it, with no answering window', async () => {
    await connect()
    bluesky.write(anna, 'Siete aperti domenica?')
    ahead = 1_000
    expect(await collectDueConversations(context)).toEqual({ synced: 1, failed: 0 })
    const { conversations: [conversation] } = await listConversations(context, org, { limit: 10 })
    expect(conversation).toMatchObject({ platform: 'bluesky', participant: { name: 'Anna', username: 'anna.bsky.social' }, lastMessage: { direction: 'in', text: 'Siete aperti domenica?' } })
    // Three days later.
    ahead = 3 * 86_400_000
    const messageId = randomUUID()
    const digest = messageDigest({ conversationId: conversation!.id, text: 'Sì, fino alle 19.' })
    const at = context.now!().toISOString()
    await submitMessage(context, org, { requestKey: messageRequestKey(org, messageId, 1, digest), messageId, revision: 1, digest, conversationId: conversation!.id, text: 'Sì, fino alle 19.',
      approvedByUserId: 'user-1', approvedAt: at, sendAt: at })
    ahead += 1_000
    await runMessages(context)
    expect(await listOutgoingMessages(context, org, { limit: 10 })).toMatchObject([{ state: 'sent' }])
    expect(bluesky.messages.map(message => message.text)).toEqual(['Siete aperti domenica?', 'Sì, fino alle 19.'])

    // One reaction at a time, taken away as easily.
    const { messages } = await listConversationMessages(context, org, conversation!.id, { limit: 10 })
    const question = messages.find(message => message.direction === 'in')!
    for (const reaction of ['👍', '❤️'] as const) await setMessageReaction(context, org, conversation!.id, question.id, { reaction, byUserId: 'user-1' })
    expect(bluesky.messages[0]!.reactions).toEqual([{ value: '❤️', sender: { did: me } }])
    await setMessageReaction(context, org, conversation!.id, question.id, { reaction: null, byUserId: 'user-1' })
    expect(bluesky.messages[0]!.reactions).toEqual([])
  })
})
