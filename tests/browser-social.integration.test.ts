import { randomBytes, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { browserReading, browserReadingCounts, browserScheduledPosts } from '../src/browser-reading.js'
import { collectBrowserReads } from '../src/browser-reads.js'
import type { EngineContext } from '../src/context.js'
import { listConversations } from '../src/conversations.js'
import { runnerKeyPair, sealSecret } from '../src/crypto/sealed.js'
import type { Database } from '../src/db/client.js'
import { attempts, browserPacing, channelActivity, channels, conversations, directMessages, events, jobs, postResponses, replies } from '../src/db/schema.js'
import { messageDigest, messageRequestKey, runMessages, submitMessage } from '../src/messages.js'
import { messagesFailing } from '../src/messages-failing.js'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import type { RunnerResult } from '../src/platforms/browser/protocol.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerAction, RunnerClient } from '../src/platforms/browser/runner-client.js'
import { replyDigest, replyRequestKey, runReplies, submitReply } from '../src/replies.js'
import { createWebhook } from '../src/webhooks.js'
import { accountConnectSchema, browserAccountSlot, checkBrowserLogin, connectBrowserAccount, listBrowserAccounts, startBrowserLogin } from '../src/vault.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const minute = 60_000
const hour = 60 * minute

interface Submitted { actionId: string, kind: string, content: string, request?: Record<string, string>, account: { id: string } }

/** A runner that answers each action at once, and keeps what it was asked. */
class FakeRunner {
  readonly key = runnerKeyPair()
  submitted: Submitted[] = []
  private readonly actions = new Map<string, RunnerAction>()
  results: Partial<Record<string, RunnerResult>> = {}
  /** The outcome of the next actions of a kind, instead of success. */
  failing: Partial<Record<string, { state: 'failed' | 'uncertain', code: string, detail?: string }>> = {}
  /** Conversations whose page cannot be read. */
  unreadable = new Set<string>()

  async info() { return { publicKey: this.key.publicKey } }

  async submit(body: unknown) {
    const action = body as Submitted
    this.submitted.push(action)
    const failure: { state: 'failed' | 'uncertain', code: string, detail?: string } | undefined = this.unreadable.has(action.request?.conversationId ?? '') ? { state: 'failed' as const, code: 'layout_changed' } : this.failing[action.kind]
    const stored: RunnerAction = {
      id: randomUUID(), actionId: action.actionId, kind: action.kind, accountId: action.account.id, state: failure?.state ?? 'succeeded',
      visible: action.kind === 'reply_comment' || action.kind === 'send_message',
      ...(failure ? { error: { code: failure.code, detail: failure.detail ?? 'as the test asked' } } : {}),
      ...(!failure && this.results[action.kind] ? { result: this.results[action.kind] } : {}),
    }
    this.actions.set(stored.id, stored)
    return stored
  }

  async get(id: string) { return this.actions.get(id)! }
  async cancel(id: string) { return this.actions.get(id)! }
  async find(actionId: string) { return [...this.actions.values()].find(action => action.actionId === actionId) ?? null }
  of(kind: string) { return this.submitted.filter(action => action.kind === kind) }
}

describe.runIf(required)('browser accounts: reading and answering', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let context: EngineContext
  let runner: FakeRunner
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate webhook_deliveries, webhooks, channel_activity, control_events, inbound_drafts, outgoing_messages, direct_messages, conversations, conversation_checks, replies, post_responses, response_checks, attempts, jobs, events, channels, publishing_controls, browser_pacing, browser_accounts cascade')
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    runner = new FakeRunner()
    const client = runner as unknown as RunnerClient
    context = { db, adapters: new Map([['reddit', new BrowserAdapter(client, browserRules.reddit, { pollMs: 0 })]]), runner: client,
      keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) }, providerSecrets: new Map(), now: () => now }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }

  /** Added as the control plane adds it: the login sealed to the runner's key, then signed in. */
  async function connect() {
    const slot = await browserAccountSlot(context, org, { platform: 'reddit', handle: 'bottega' })
    const sealed = sealSecret(slot.publicKey, slot.accountId, JSON.stringify({ username: 'bottega', password: 'fictional' }))
    const body = { accountId: slot.accountId, platform: 'reddit', handle: 'bottega', sealed: {
      ephemeralPublicKey: sealed.ephemeralPublicKey.toString('base64'), nonce: sealed.nonce.toString('base64'), ciphertext: sealed.ciphertext.toString('base64') } }
    const account = await connectBrowserAccount(context, org, accountConnectSchema.parse(body))
    const login = await startBrowserLogin(context, org, account.accountId)
    await checkBrowserLogin(context, org, account.accountId, login.runnerActionId)
    return account
  }

  async function publishedPost(channelId: string) {
    const payload = { content: 'Fresh bread today', mediaIds: [], settings: {}, approvedByUserId: 'u1', approvedAt: now.toISOString() }
    const [job] = await db.insert(jobs).values({ organizationId: org, postId: `post-${randomUUID()}`, revision: 1, channelId, payload,
      payloadHash: 'a'.repeat(64), publishAt: now, notBefore: now, state: 'published', lane: 'browser',
      receipt: { externalId: 't3_abc', settledBy: 'worker' } }).returning()
    return job!
  }

  /** One read per pass: passes far enough apart for the account's pacing, until nothing is left. */
  async function readAll() {
    for (let pass = 0; pass < 6; pass++) {
      await collectBrowserReads(context)
      advance(25 * minute)
    }
  }

  const comment = { id: 't1_one', parentId: null, authorName: 'mario', authorHandle: 'mario', text: 'Siete aperti domenica?', at: null, likes: 2, fromAccount: false }
  const listed = { id: 'h_room', name: 'mario', username: 'mario', preview: 'Siete aperti?', at: null, unread: true }

  async function reply(jobId: string, text = 'Sì, fino alle 13.') {
    const digest = replyDigest({ jobId, parentExternalId: comment.id, text })
    return submitReply(context, org, { requestKey: replyRequestKey(org, 'reply-1', 1, digest), replyId: 'reply-1', revision: 1, digest, jobId,
      parentExternalId: comment.id, text, approvedByUserId: 'u1', approvedAt: now.toISOString(), sendAt: now.toISOString() })
  }

  async function message(conversationId: string, text = 'Sì, fino alle 13.') {
    const digest = messageDigest({ conversationId, text })
    return submitMessage(context, org, { requestKey: messageRequestKey(org, 'message-1', 1, digest), messageId: 'message-1', revision: 1, digest,
      conversationId, text, approvedByUserId: 'u1', approvedAt: now.toISOString(), sendAt: now.toISOString() })
  }

  it('reads comments and conversations, and sends an approved reply and message once', async () => {
    const account = await connect()
    const job = await publishedPost(account.channelId)
    runner.results = {
      read_comments: { kind: 'comments', comments: [comment] },
      read_conversations: { kind: 'conversations', conversations: [listed] },
      read_messages: { kind: 'messages', messages: [{ id: 'h_first', fromAccount: false, text: 'Siete aperti?', at: null, attachments: [] }] },
    }
    await readAll()
    expect((await db.select().from(postResponses)).map(row => row.externalId)).toEqual([comment.id])
    // Read once each: nothing is due again for hours.
    expect(runner.of('read_comments')).toHaveLength(1)
    expect(runner.of('read_conversations')).toHaveLength(1)
    expect(runner.of('read_messages')).toHaveLength(1)

    await reply(job.id)
    await runReplies(context, undefined, 'api')
    expect(runner.of('reply_comment')).toHaveLength(0)
    await runReplies(context, undefined, 'browser')
    await runReplies(context, undefined, 'browser')
    expect(runner.of('reply_comment')).toMatchObject([{ content: 'Sì, fino alle 13.', request: { postId: 't3_abc', commentId: comment.id } }])
    expect((await db.select().from(replies))[0]!.state).toBe('sent')

    const [conversation] = (await listConversations(context, org, { limit: 10 })).conversations
    expect(conversation).toMatchObject({ platform: 'reddit', window: false, windowOpenUntil: null })
    // Two days later the thread is still open to answer: these sites have no 24-hour window.
    advance(48 * hour)
    await message(conversation!.id)
    await runMessages(context, undefined, 'browser')
    await runMessages(context, undefined, 'browser')
    expect(runner.of('send_message')).toMatchObject([{ content: 'Sì, fino alle 13.', request: { conversationId: 'h_room' } }])
    expect((await db.select().from(directMessages)).map(row => row.direction).sort()).toEqual(['in', 'out'])
    expect(await db.select().from(conversations)).toHaveLength(1)
  })

  it('never sends an unconfirmed reply a second time', async () => {
    const account = await connect()
    const job = await publishedPost(account.channelId)
    runner.results = { read_comments: { kind: 'comments', comments: [comment] } }
    await readAll()
    runner.failing = { reply_comment: { state: 'uncertain', code: 'not_confirmed' } }
    await reply(job.id)
    await runReplies(context, undefined, 'browser')
    for (let look = 0; look < 10; look++) {
      advance(3 * hour)
      await runReplies(context, undefined, 'browser')
    }
    expect(runner.of('reply_comment')).toHaveLength(1)
    expect((await db.select().from(replies))[0]!.state).toBe('uncertain')
  })

  it('leaves an account alone after a challenge, until it is signed in again', async () => {
    const account = await connect()
    const job = await publishedPost(account.channelId)
    runner.results = { read_comments: { kind: 'comments', comments: [comment] } }
    await readAll()
    runner.failing = { read_conversations: { state: 'failed', code: 'challenge' } }
    advance(4 * hour)
    await collectBrowserReads(context)
    await readAll()
    const reads = runner.submitted.length
    await readAll()
    expect(runner.submitted).toHaveLength(reads)
    await expect(reply(job.id)).rejects.toMatchObject({ code: 'account_blocked' })
    expect(await listBrowserAccounts(db, org)).toMatchObject([{ problem: 'challenge' }])

    const login = await startBrowserLogin(context, org, account.accountId)
    await checkBrowserLogin(context, org, account.accountId, login.runnerActionId)
    expect(await listBrowserAccounts(db, org)).toMatchObject([{ problem: null, blockedUntil: null }])
    await reply(job.id)
  })

  it('leaves an account alone for six hours when its browser does not open', async () => {
    const account = await connect()
    const job = await publishedPost(account.channelId)
    const closed = { state: 'failed' as const, code: 'script_error', detail: 'browserType.launchPersistentContext: Target page, context or browser has been closed' }
    runner.failing = { read_conversations: closed, read_comments: closed }
    await collectBrowserReads(context)
    expect(await listBrowserAccounts(db, org)).toMatchObject([{ status: 'active', problem: 'browser_failed', blockedUntil: expect.any(Date) }])
    await expect(reply(job.id)).rejects.toMatchObject({ code: 'account_blocked' })
    const reads = runner.submitted.length
    await readAll()
    expect(runner.submitted).toHaveLength(reads)

    runner.failing = {}
    runner.results = { read_comments: { kind: 'comments', comments: [comment] }, read_conversations: { kind: 'conversations', conversations: [] } }
    advance(7 * hour)
    await readAll()
    expect(runner.submitted.length).toBeGreaterThan(reads)
    await reply(job.id)
  })

  it('says what each account has waiting to go out, and when the first is due', async () => {
    const { accountId, channelId } = await connect()
    expect((await browserScheduledPosts(db, org)).size).toBe(0)
    const sent = await publishedPost(channelId)
    const at = (hours: number) => new Date(now.getTime() + hours * hour)
    await db.insert(jobs).values([at(30), at(5)].map(publishAt => ({ ...sent, id: randomUUID(), receipt: null, postId: `post-${randomUUID()}`, state: 'queued' as const, publishAt, notBefore: publishAt })))
    expect(await browserScheduledPosts(db, org)).toEqual(new Map([[accountId, { posts: 2, nextAt: at(5) }]]))
    expect((await browserScheduledPosts(db, 'someone-else')).size).toBe(0)
  })

  it('keeps a rate limit through a new sign-in', async () => {
    const account = await connect()
    const job = await publishedPost(account.channelId)
    runner.results = { read_comments: { kind: 'comments', comments: [comment] }, read_conversations: { kind: 'conversations', conversations: [] } }
    await readAll()
    runner.failing = { read_conversations: { state: 'failed', code: 'rate_limited' } }
    advance(4 * hour)
    // Both reads can be due, and the jitter picks which goes first: pass until the conversations one is tried.
    const before = runner.of('read_conversations').length
    for (let pass = 0; pass < 2 && runner.of('read_conversations').length === before; pass++) {
      await collectBrowserReads(context)
      if (runner.of('read_conversations').length === before) advance(25 * minute)
    }
    expect(runner.of('read_conversations').length).toBe(before + 1)
    runner.failing = {}
    const login = await startBrowserLogin(context, org, account.accountId)
    await checkBrowserLogin(context, org, account.accountId, login.runnerActionId)
    expect(await listBrowserAccounts(db, org)).toMatchObject([{ problem: 'rate_limited', blockedUntil: expect.any(Date) }])
    await expect(reply(job.id)).rejects.toMatchObject({ code: 'account_blocked' })
    // It ends by itself.
    advance(13 * hour)
    await reply(job.id)
  })

  it('reads the other conversations when one cannot be read', async () => {
    const account = await connect()
    const second = { ...listed, id: 'room-two', name: 'anna', username: 'anna' }
    runner.results = { read_conversations: { kind: 'conversations', conversations: [listed, second] },
      read_messages: { kind: 'messages', messages: [{ id: 'm-first', fromAccount: false, text: 'Siete aperti?', at: null, attachments: [] }] } }
    runner.unreadable.add(listed.id)
    await readAll()
    expect((await db.select().from(conversations)).map(row => row.externalId)).toEqual([second.id])
    expect((await listBrowserAccounts(db, org))[0]).toMatchObject({ id: account.accountId, problem: null })
    // The one that failed waits a day instead of taking a read at every sync.
    advance(4 * hour)
    await readAll()
    expect(runner.of('read_messages').filter(action => action.request!.conversationId === listed.id)).toHaveLength(1)
  })

  it('reads comments although the account\'s page cannot be read', async () => {
    const account = await connect()
    await createWebhook(context, org, { url: 'https://hooks.example.com/social', eventTypes: ['channel.post.created'], channelIds: null, description: null })
    runner.results = { read_activity: { kind: 'activity', profile: { name: 'Bottega', description: null }, posts: [] },
      read_conversations: { kind: 'conversations', conversations: [] }, read_comments: { kind: 'comments', comments: [comment] } }
    await readAll()
    expect(runner.of('read_activity')).toHaveLength(1)
    runner.failing = { read_activity: { state: 'failed', code: 'layout_changed' } }
    advance(13 * hour)
    await publishedPost(account.channelId)
    await readAll()
    expect(runner.of('read_activity')).toHaveLength(2)
    expect(runner.of('read_comments')).toHaveLength(1)
  })

  it('says whether an account is being read, and what fails when the site changed its page', async () => {
    const { accountId, channelId } = await connect()
    const reading = async () => (await browserReading(context, org)).get(accountId)
    const counts = async () => {
      const { blocked, comments, messages } = await browserReadingCounts(db, now)
      return [blocked, comments, messages].map(found => found.get('reddit') ?? 0)
    }
    expect(await reading()).toEqual({ readsToday: 0, readsPerDay: 30, nextReadAt: null, comments: { posts: 0, failing: 0, checkedAt: null }, messages: { failing: false, checkedAt: null } })

    await publishedPost(channelId)
    runner.results = { read_comments: { kind: 'comments', comments: [comment] }, read_conversations: { kind: 'conversations', conversations: [] } }
    await collectBrowserReads(context)
    expect((await reading())!.nextReadAt!.getTime()).toBeGreaterThan(now.getTime())
    await readAll()
    const read = (await reading())!
    expect(read).toMatchObject({ readsToday: 2, comments: { posts: 1, failing: 0, checkedAt: expect.any(Date) }, messages: { failing: false, checkedAt: expect.any(Date) } })
    expect(await counts()).toEqual([0, 0, 0])

    // The page changed: no account problem, yet nothing arrives.
    runner.failing = { read_comments: { state: 'failed', code: 'layout_changed' }, read_conversations: { state: 'failed', code: 'layout_changed' } }
    advance(6 * hour)
    await readAll()
    expect((await listBrowserAccounts(db, org))[0]).toMatchObject({ problem: null })
    expect(await reading()).toMatchObject({ comments: { posts: 1, failing: 1, checkedAt: null }, messages: { failing: true, checkedAt: read.messages!.checkedAt } })
    expect(await counts()).toEqual([0, 1, 1])
    // The channel says it too, so that its inbox is not taken for a quiet one.
    const told = async () => (await messagesFailing(context, (await db.select({ id: channels.id }).from(channels)).map(row => row.id))).size
    expect(await told()).toBe(1)

    // Read again a day later, it is well again.
    runner.failing = {}
    advance(32 * hour)
    await readAll()
    expect(await reading()).toMatchObject({ comments: { posts: 1, failing: 0, checkedAt: expect.any(Date) }, messages: { failing: false } })
    expect(await counts()).toEqual([0, 0, 0])
    expect(await told()).toBe(0)

    // A runner that was away once is not the site's page: it is told the second time in a row.
    runner.failing = { read_conversations: { state: 'failed', code: 'browser_failed' } }
    for (const expected of [0, 1]) {
      advance(32 * hour)
      await readAll()
      expect(await told()).toBe(expected)
    }

    // Another organization sees none of it.
    expect((await browserReading(context, 'another-org')).size).toBe(0)
  })

  describe('a post that went out before the site gave it an address', () => {
    const caption = 'Pane fresco ogni mattina dalle sette, anche la domenica'
    const videoId = (at: Date, extra = 0) => ((BigInt(Math.floor(at.getTime() / 1_000)) << 32n) + BigInt(extra)).toString()
    const shown = (id: string, text = caption, handle = 'bottega') => ({ id, text, url: `https://www.tiktok.com/@${handle}/video/${id}`, at: null })
    const page = (...posts: ReturnType<typeof shown>[]) => { runner.results.read_activity = { kind: 'activity', profile: { name: 'Bottega', description: null }, posts } }

    /** A TikTok video published just now, whose receipt is the runner's own. */
    async function published() {
      const account = await connect()
      await db.update(channels).set({ platform: 'tiktok', kind: 'tiktok_account' }).where(eq(channels.id, account.channelId))
      context.adapters.set('tiktok', new BrowserAdapter(runner as unknown as RunnerClient, browserRules.tiktok, { pollMs: 0 }))
      const job = await publishedPost(account.channelId)
      const [updated] = await db.update(jobs).set({ payload: { ...job.payload, content: caption }, receipt: { externalId: `runner:${randomUUID()}`, settledBy: 'worker',
        firstComment: { state: 'pending' } as never } }).where(eq(jobs.id, job.id)).returning()
      const startedAt = now
      advance(4 * minute)
      await db.insert(attempts).values({ jobId: job.id, startedAt, finishedAt: now, outcome: 'succeeded' })
      return { job: updated!, madeAt: new Date(startedAt.getTime() + minute), channelId: account.channelId }
    }
    const receipt = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!.receipt!

    it('gets it from the account\'s page, and then its comments are read', async () => {
      const { job, madeAt, channelId } = await published()
      const id = videoId(madeAt)
      page(shown(videoId(new Date(madeAt.getTime() - hour))), shown(id), shown(videoId(madeAt, 1), caption, 'mario'))
      runner.results.read_comments = { kind: 'comments', comments: [comment] }
      await readAll()
      expect(await receipt(job.id)).toEqual({ externalId: id, url: `https://www.tiktok.com/@bottega/video/${id}`, settledBy: 'worker', firstComment: { state: 'pending' } })
      expect(runner.of('read_comments').map(action => action.request?.postId)).toEqual([id])
      expect(await db.select().from(events).where(eq(events.kind, 'job.address_found'))).toEqual([expect.objectContaining({ jobId: job.id })])
      // Found: the page is left alone, and nothing is remembered for a webhook nobody has.
      expect(runner.of('read_activity')).toHaveLength(1)
      expect(await db.select().from(channelActivity)).toEqual([expect.objectContaining({ channelId, seenPostIds: null, checkedAt: null })])
    })

    it('gets it on LinkedIn from the post\'s own number', async () => {
      const { job, madeAt, channelId } = await published()
      await db.update(channels).set({ platform: 'linkedin', kind: 'linkedin_profile' }).where(eq(channels.id, channelId))
      context.adapters.set('linkedin', new BrowserAdapter(runner as unknown as RunnerClient, browserRules.linkedin, { pollMs: 0 }))
      const urn = (at: number) => `urn:li:activity:${BigInt(at) << 22n}`
      runner.results.read_activity = { kind: 'activity', profile: { name: 'Bottega', description: null },
        posts: [{ id: urn(madeAt.getTime()), text: caption, url: null, at: null }, { id: urn(madeAt.getTime() - hour), text: caption, url: null, at: null }] }
      await readAll()
      expect(await receipt(job.id)).toMatchObject({ externalId: urn(madeAt.getTime()), url: `https://www.linkedin.com/feed/update/${urn(madeAt.getTime())}/` })
    })

    it('settles an uncertain publish as published when its post is there, and only then', async () => {
      const { job, madeAt } = await published()
      await db.update(jobs).set({ state: 'uncertain', receipt: null, lastError: 'no_confirmation' }).where(eq(jobs.id, job.id))
      page(shown(videoId(new Date(madeAt.getTime() - hour))))
      await readAll()
      expect(runner.of('read_activity').length).toBeGreaterThan(0)
      expect((await db.select().from(jobs))[0]).toMatchObject({ state: 'uncertain', lastError: 'no_confirmation' })
      page(shown(videoId(madeAt)))
      advance(6 * hour)
      await readAll()
      expect((await db.select().from(jobs))[0]).toMatchObject({ state: 'published', lastError: null, receipt: { externalId: videoId(madeAt), settledBy: 'reconcile' } })
      expect(await db.select().from(events).where(eq(events.kind, 'job.reconciled.published'))).toHaveLength(1)
    })

    it('gives a post to neither of two jobs that could have made it', async () => {
      const { job, madeAt, channelId } = await published()
      const other = await publishedPost(channelId)
      await db.update(jobs).set({ payload: job.payload, state: 'uncertain', receipt: null }).where(eq(jobs.id, other.id))
      await db.insert(attempts).values({ jobId: other.id, startedAt: new Date(madeAt.getTime() - minute), finishedAt: now, outcome: 'uncertain' })
      page(shown(videoId(madeAt)))
      await readAll()
      expect(runner.of('read_activity').length).toBeGreaterThan(0)
      expect((await receipt(job.id)).externalId).toMatch(/^runner:/)
      expect((await db.select().from(jobs).where(eq(jobs.id, other.id)))[0]!.state).toBe('uncertain')
    })

    it('stays without when two posts could be it, or another job holds it', async () => {
      const { job, madeAt, channelId } = await published()
      page(shown(videoId(madeAt)), shown(videoId(madeAt, 1)))
      runner.results.read_comments = { kind: 'comments', comments: [] }
      runner.results.read_conversations = { kind: 'conversations', conversations: [] }
      await readAll()
      const looks = runner.of('read_activity').length
      expect(looks).toBeGreaterThan(0)
      expect((await receipt(job.id)).externalId).toMatch(/^runner:/)
      const other = await publishedPost(channelId)
      await db.update(jobs).set({ receipt: { externalId: videoId(madeAt), settledBy: 'operator' } }).where(eq(jobs.id, other.id))
      page(shown(videoId(madeAt)))
      advance(6 * hour)
      await readAll()
      expect(runner.of('read_activity').length).toBeGreaterThan(looks)
      expect((await receipt(job.id)).externalId).toMatch(/^runner:/)
    })

    it('is looked for only a few times', async () => {
      const { job } = await published()
      page(shown(videoId(new Date(now.getTime() - 30 * hour)), 'Altro'))
      for (let quarter = 0; quarter < 4 * 72; quarter++) {
        await collectBrowserReads(context)
        advance(15 * minute)
      }
      expect(runner.of('read_activity')).toHaveLength(4)
      expect((await receipt(job.id)).externalId).toMatch(/^runner:/)
    })
  })

  it('never sends to a conversation known only by a name', async () => {
    await connect()
    const named = { ...listed, id: `h_${'0'.repeat(32)}` }
    runner.results = { read_conversations: { kind: 'conversations', conversations: [named] },
      read_messages: { kind: 'messages', messages: [{ id: 'm-first', fromAccount: false, text: 'Siete aperti?', at: null, attachments: [] }] } }
    await readAll()
    const [conversation] = (await listConversations(context, org, { limit: 10 })).conversations
    expect(conversation).toMatchObject({ sendable: false })
    await expect(message(conversation!.id)).rejects.toMatchObject({ code: 'recipient_unconfirmed' })
    await runMessages(context, undefined, 'browser')
    expect(runner.of('send_message')).toHaveLength(0)
  })

  it('asks for a new login when the site signed the account out', async () => {
    const account = await connect()
    await publishedPost(account.channelId)
    runner.failing = { read_conversations: { state: 'failed', code: 'signed_out' }, read_comments: { state: 'failed', code: 'signed_out' } }
    await collectBrowserReads(context)
    expect(await listBrowserAccounts(db, org)).toMatchObject([{ status: 'needs_login', problem: 'signed_out' }])
    const [channel] = await db.select().from(channels).where(eq(channels.id, account.channelId))
    expect(channel!.status).toBe('needs_reauth')
  })

  it('stops at the account\'s daily reads', async () => {
    context.browserDailyReads = 1
    const account = await connect()
    await publishedPost(account.channelId)
    runner.results = { read_comments: { kind: 'comments', comments: [] }, read_conversations: { kind: 'conversations', conversations: [] } }
    await readAll()
    expect(runner.submitted.filter(action => action.kind.startsWith('read_'))).toHaveLength(1)
    expect((await db.select().from(browserPacing))[0]!.reads).toBe(1)
  })

  it('reads nothing while a browser post is due', async () => {
    const account = await connect()
    const job = await publishedPost(account.channelId)
    await db.update(jobs).set({ state: 'queued' }).where(eq(jobs.id, job.id))
    expect(await collectBrowserReads(context)).toEqual({ read: 0 })
  })
})
