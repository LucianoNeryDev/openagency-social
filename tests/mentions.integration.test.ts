import { randomBytes, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disableChannel, finishConnect, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channelMetrics, channels, events, mentionChecks, mentions, providerApps } from '../src/db/schema.js'
import { notifyMeta } from '../src/conversations.js'
import { eraseTenant } from '../src/erasure.js'
import { GraphError, type GraphFailure } from '../src/platforms/meta/graph.js'
import type { DraftInput } from '../src/answering/drafting.js'
import { reviseDraft, reviseSchema } from '../src/answering/revise.js'
import { answeringSettingsSchema, putAnswering } from '../src/answering/settings.js'
import { answerMention, deleteMentionAnswer, mentionAnswerDigest, mentionAnswerRequestKey } from '../src/mention-answers.js'
import { repostMention, undoMentionRepost } from '../src/mention-reposts.js'
import { collectDueMentions, listMentions, mentionReadIntervalMs, mentionsRetentionMs, reviewsUnreadMs, unavailableMentionRetryMs } from '../src/mentions.js'
import { RateLimited, type ConnectedAccount, type DeleteMentionAnswerInput, type DeleteReplyOutcome, type MentionAnswerInput, type MentionPlace, type MentionsResult, type PlatformAdapter, type PlatformMention, type ReplyOutcome } from '../src/platforms/types.js'
import { applyRetention } from '../src/retention.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const hour = 3_600_000

class FakeAdapter implements PlatformAdapter {
  readonly platform = 'meta' as const
  accounts: ConnectedAccount[] = []
  answer: () => MentionsResult = () => ({ kind: 'ok', mentions: [] })
  reads: string[] = []
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() { /* any */ }
  async publish() { return { kind: 'published' as const, externalId: 'p' } }
  async reconcile() { return { kind: 'not_found' as const } }
  async mentions(_app: unknown, input: { channel: { externalId: string } }) {
    this.reads.push(input.channel.externalId)
    return this.answer()
  }
  places: MentionPlace[] = []
  told: (place: MentionPlace) => Promise<PlatformMention | null> = async () => null
  async mention(_app: unknown, input: { place: MentionPlace }) {
    this.places.push(input.place)
    return this.told(input.place)
  }
  written: MentionAnswerInput[] = []
  outcome: () => Promise<ReplyOutcome> = async () => ({ kind: 'sent', externalId: 'mine', url: 'https://example.test/mine' })
  /** As Instagram: a tag takes no answer. */
  mentionAnswerRules(_kind: string, mention: string) { return mention === 'tag' ? null : { permission: 'manage_comments', maxLength: 20, ...(mention === 'review' ? { lengthUnit: 'bytes' as const } : {}) } }
  async answerMention(_app: unknown, input: MentionAnswerInput) {
    this.written.push(input)
    return this.outcome()
  }
  removed: DeleteMentionAnswerInput[] = []
  removal: () => Promise<DeleteReplyOutcome> = async () => ({ kind: 'done' })
  async deleteMentionAnswer(_app: unknown, input: DeleteMentionAnswerInput) {
    this.removed.push(input)
    return this.removal()
  }
  reposted: string[] = []
  mentionRepostPermission(_kind: string, mention: string): string | null { return mention === 'mention' ? 'publish' : null }
  async repostMention(_app: unknown, input: { mentionExternalId: string }) {
    this.reposted.push(input.mentionExternalId)
    return this.outcome()
  }
  undone: string[] = []
  undoMentionRepost?: (app: unknown, input: { repostExternalId: string }) => Promise<DeleteReplyOutcome> = async (_app, input) => {
    this.undone.push(input.repostExternalId)
    return this.removal()
  }
}

describe.skipIf(!required)('mentions by others', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let adapter: FakeAdapter
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values({ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' })
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)
  beforeEach(async () => {
    await fixture.migrator.query('truncate channels, channel_metrics, events cascade')
    adapter = new FakeAdapter()
    now = new Date('2030-01-10T10:00:00Z')
    org = `org-${randomUUID()}`
    context = { db, adapters: new Map([['meta', adapter]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret']]), now: () => now }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }
  const mention = (externalId: string, ago = hour, over: Partial<PlatformMention> = {}): PlatformMention => ({ externalId, kind: 'tag', authorName: null, authorHandle: 'anna',
    text: `Dice ${externalId}`, url: `https://www.instagram.com/p/${externalId}/`, publishedAt: new Date(now.getTime() - ago), ...over })
  const found = (...list: PlatformMention[]) => { adapter.answer = () => ({ kind: 'ok', mentions: list }) }
  async function connect(externalId = `ig-${randomUUID()}`) {
    adapter.accounts = [{ kind: 'instagram_account', externalId, name: '@bottega', token: 'token', tokenExpiresAt: null }]
    const { state } = await startConnect(context, org, 'meta-agency')
    return (await finishConnect(context, org, state, 'code')).channels[0]!
  }

  it('reads each account once an hour, and lists what it found, newest first, a page at a time', async () => {
    const channel = await connect()
    found(mention('a', 3 * hour), mention('b', hour, { authorName: 'Anna' }), mention('c', 2 * hour), mention('old', mentionsRetentionMs + hour))
    expect(await collectDueMentions(context)).toEqual({ read: 1, failed: 0 })
    expect(await collectDueMentions(context)).toEqual({ read: 0, failed: 0 })
    const first = await listMentions(context, org, { limit: 2 })
    expect(first.mentions).toMatchObject([{ externalId: 'b', channelId: channel.id, platform: 'meta', kind: 'tag', author: { name: 'Anna', handle: 'anna' }, text: 'Dice b',
      url: 'https://www.instagram.com/p/b/', firstSeenAt: now.toISOString() }, { externalId: 'c' }])
    expect(first.channels).toEqual([{ channelId: channel.id, state: 'ok', reason: null, checkedAt: now.toISOString() }])
    const second = await listMentions(context, org, { limit: 2, after: first.next! })
    expect(second.mentions.map(value => value.externalId)).toEqual(['a'])
    expect(second.next).toBeNull()

    // An edited caption is taken; when it was first seen stays.
    const seen = now.toISOString()
    advance(mentionReadIntervalMs)
    found(mention('b', 2 * hour, { text: 'Corretto' }))
    expect(await collectDueMentions(context)).toEqual({ read: 1, failed: 0 })
    expect((await listMentions(context, org, { limit: 1 })).mentions).toMatchObject([{ externalId: 'b', text: 'Corretto', firstSeenAt: seen }])
    expect(await db.select().from(mentions)).toHaveLength(3)
  })

  it('says which permission is missing, and asks again a day later', async () => {
    const channel = await connect()
    adapter.answer = () => ({ kind: 'unavailable', reason: 'Needs a permission' })
    await collectDueMentions(context)
    expect(await listMentions(context, org, { limit: 10, channelId: channel.id })).toEqual({ mentions: [], next: null, drafts: false,
      channels: [{ channelId: channel.id, state: 'unavailable', reason: 'Needs a permission', checkedAt: null }] })
    advance(unavailableMentionRetryMs - 1)
    expect((await collectDueMentions(context)).read).toBe(0)
    advance(1)
    expect((await collectDueMentions(context)).read).toBe(1)
  })

  it('waits longer after each failure, and holds the whole channel after a rate limit', async () => {
    const channel = await connect()
    adapter.answer = () => { throw new Error('boom') }
    expect(await collectDueMentions(context)).toEqual({ read: 0, failed: 1 })
    expect((await listMentions(context, org, { limit: 10 })).channels).toMatchObject([{ state: 'failing', reason: null }])
    advance(hour)
    await collectDueMentions(context)
    expect(await db.select().from(mentionChecks)).toMatchObject([{ failureCount: 2, lastError: 'boom', nextCheckAt: new Date(now.getTime() + 2 * hour) }])
    advance(2 * hour)
    adapter.answer = () => { throw new RateLimited('slow down', 'channel') }
    expect(await collectDueMentions(context)).toEqual({ read: 0, failed: 1 })
    expect(await db.select().from(channelMetrics).where(eq(channelMetrics.channelId, channel.id))).toMatchObject([{ pausedUntil: new Date(now.getTime() + hour) }])
    expect(await collectDueMentions(context)).toEqual({ read: 0, failed: 0 })
  })

  describe('reposted from here', () => {
    const by = { byUserId: 'user-1' }
    async function named(kind: PlatformMention['kind'] = 'mention') {
      const channel = await connect()
      found(mention('a', hour, { kind }))
      await collectDueMentions(context)
      return { channel, id: (await listMentions(context, org, { limit: 1 })).mentions[0]!.id }
    }
    const listed = async () => (await listMentions(context, org, { limit: 1 })).mentions[0]!

    it('goes out once, whoever asks again, and shows with the mention', async () => {
      const { channel, id } = await named()
      expect(await listed()).toMatchObject({ reposts: { available: true }, repost: null })
      const both = await Promise.all([repostMention(context, org, id, by), repostMention(context, org, id, { byUserId: 'user-2' })])
      expect(both.map(result => result.created).sort()).toEqual([false, true])
      expect(adapter.reposted).toEqual(['a'])
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: false, repost: { state: 'sent', externalId: 'mine', errorCode: null } })
      expect(await listed()).toMatchObject({ repost: { state: 'sent' }, answer: null, answers: { available: true } })
      expect((await db.select().from(events).where(eq(events.channelId, channel.id))).map(event => event.kind)).toEqual(expect.arrayContaining(['mention_repost.accepted', 'mention_repost.sent']))
      // An answer is its own thing.
      expect(adapter.written).toEqual([])
    })

    it('is taken back once, by its own ID, and can then go out again', async () => {
      const { channel, id } = await named()
      await expect(undoMentionRepost(context, org, id, by)).rejects.toMatchObject({ code: 'not_sent' })
      adapter.outcome = async () => ({ kind: 'sent', externalId: 'first' })
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: true, repost: { undoable: true } })
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: false, repost: { undoable: true } })
      expect(await listed()).toMatchObject({ repost: { undoable: true, undoneAt: null } })
      // The platform did not take it back: it stays, and can be tried again.
      adapter.removal = async () => ({ kind: 'failed', retryable: true, code: 'response_lost', detail: 'reset' })
      await expect(undoMentionRepost(context, org, id, by)).rejects.toMatchObject({ status: 503 })
      expect(await listed()).toMatchObject({ repost: { undoable: true, undoneAt: null } })
      adapter.removal = async () => ({ kind: 'done' })
      const both = await Promise.all([undoMentionRepost(context, org, id, by), undoMentionRepost(context, org, id, { byUserId: 'user-2' })])
      for (const { repost } of both) expect(repost).toMatchObject({ state: 'sent', externalId: 'first', undoneAt: expect.any(String) })
      const marked = async () => (await db.select().from(events).where(eq(events.channelId, channel.id))).filter(event => event.kind === 'mention_repost.undone')
      expect(await marked()).toHaveLength(1)
      const asked = adapter.undone.length
      await undoMentionRepost(context, org, id, by)
      expect(adapter.undone).toHaveLength(asked)
      expect(new Set(adapter.undone)).toEqual(new Set(['first']))
      expect((await listed()).repost).not.toHaveProperty('undoable')

      adapter.outcome = async () => ({ kind: 'sent', externalId: 'second' })
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: true, repost: { externalId: 'second', undoneAt: null } })
      await undoMentionRepost(context, org, id, by)
      expect(adapter.undone.at(-1)).toBe('second')
      expect(await marked()).toHaveLength(2)
    })

    it('is taken back only where the platform has it, by the tenant, on a live channel', async () => {
      const { channel, id } = await named()
      await repostMention(context, org, id, by)
      await expect(undoMentionRepost(context, 'other-org', id, by)).rejects.toMatchObject({ status: 404 })
      await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel.id))
      await expect(undoMentionRepost(context, org, id, by)).rejects.toMatchObject({ code: 'channel_inactive' })
      await db.update(channels).set({ status: 'active' }).where(eq(channels.id, channel.id))
      const asked = adapter.undone.length
      const undo = adapter.undoMentionRepost
      delete adapter.undoMentionRepost
      expect((await listed()).repost).not.toHaveProperty('undoable')
      await expect(undoMentionRepost(context, org, id, by)).rejects.toMatchObject({ code: 'not_supported' })
      adapter.undoMentionRepost = undo!
      expect(adapter.undone).toHaveLength(asked)
    })

    it('can be asked for again after a refusal, not after a doubt', async () => {
      const { id } = await named()
      adapter.outcome = async () => ({ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Gone' })
      expect((await repostMention(context, org, id, by)).repost).toMatchObject({ state: 'failed', errorCode: 'comment_gone' })
      adapter.outcome = async () => { throw new Error('reset') }
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: true, repost: { state: 'uncertain', errorCode: 'internal' } })
      adapter.outcome = async () => ({ kind: 'sent', externalId: 'mine' })
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: false, repost: { state: 'uncertain' } })
      expect(adapter.reposted).toHaveLength(2)
    })

    it('is in doubt when the engine stopped before it knew', async () => {
      const { channel, id } = await named()
      await db.insert(events).values({ organizationId: org, channelId: channel.id, kind: 'mention_repost.accepted', detail: { mentionId: id, attemptId: randomUUID(), byUserId: 'user-1' },
        createdAt: new Date(Date.now() - 11 * 60_000) })
      expect(await repostMention(context, org, id, by)).toMatchObject({ created: false, repost: { state: 'uncertain', errorCode: 'interrupted' } })
      expect(adapter.reposted).toEqual([])
    })

    it('needs the platform to take one, its permission, a live channel and no pause', async () => {
      const { channel, id } = await named()
      await expect(repostMention(context, 'other-org', id, by)).rejects.toMatchObject({ status: 404 })
      await db.update(channels).set({ grantedScopes: ['manage_comments'] }).where(eq(channels.id, channel.id))
      expect(await listed()).toMatchObject({ reposts: { available: false, reason: 'missing_permission', permission: 'publish' }, answers: { available: true } })
      await expect(repostMention(context, org, id, by)).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'publish' } })
      await db.update(channels).set({ grantedScopes: null, status: 'needs_reauth' }).where(eq(channels.id, channel.id))
      await expect(repostMention(context, org, id, by)).rejects.toMatchObject({ code: 'channel_inactive' })
      await db.update(channels).set({ status: 'active' }).where(eq(channels.id, channel.id))
      await setPublishing(context, org, true, [])
      await expect(repostMention(context, org, id, by)).rejects.toMatchObject({ code: 'paused' })
      await setPublishing(context, org, false, [])
      await db.update(mentions).set({ kind: 'review' }).where(eq(mentions.id, id))
      expect(await listed()).toMatchObject({ reposts: { available: false, reason: 'not_supported' } })
      await expect(repostMention(context, org, id, by)).rejects.toMatchObject({ code: 'not_supported' })
      expect(adapter.reposted).toEqual([])
    })
  })

  describe('answered from here', () => {
    const submission = (mentionId: string, text = 'Grazie mille!', answerId: string = randomUUID(), organizationId = org) => {
      const digest = mentionAnswerDigest(mentionId, text)
      return { requestKey: mentionAnswerRequestKey(organizationId, answerId, digest), answerId, digest, text, approvedByUserId: 'user-1', approvedAt: now.toISOString() }
    }
    async function named(kind: PlatformMention['kind'] = 'mention') {
      const channel = await connect()
      found(mention('a', hour, { kind }))
      await collectDueMentions(context)
      return { channel, id: (await listMentions(context, org, { limit: 1 })).mentions[0]!.id }
    }
    const listed = async () => (await listMentions(context, org, { limit: 1 })).mentions[0]!

    it('sends it once, whoever asks again, and shows it with the mention', async () => {
      const { channel, id } = await named()
      expect(await listed()).toMatchObject({ answers: { available: true, maxLength: 20 }, answer: null })
      const input = submission(id)
      const [first, second] = await Promise.all([answerMention(context, org, id, input), answerMention(context, org, id, input)])
      expect([first.created, second.created].sort()).toEqual([false, true])
      expect(adapter.written).toMatchObject([{ channel: { externalId: channel.externalId }, mentionExternalId: 'a', text: 'Grazie mille!' }])
      expect((await answerMention(context, org, id, input))).toMatchObject({ created: false, answer: { state: 'sent', externalId: 'mine', url: 'https://example.test/mine' } })
      await expect(answerMention(context, org, id, submission(id, 'Ancora grazie'))).rejects.toMatchObject({ code: 'already_answered' })
      expect(await listed()).toMatchObject({ answer: { answerId: input.answerId, state: 'sent', errorCode: null, approvedByUserId: 'user-1' } })
      expect(adapter.written).toHaveLength(1)
      // The log says who and where, never what was written.
      expect(JSON.stringify(await db.select().from(events))).not.toContain('Grazie')
    })

    it('can be written again after a refusal, not after a doubt', async () => {
      const { channel, id } = await named()
      adapter.outcome = async () => ({ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Gone' })
      expect((await answerMention(context, org, id, submission(id))).answer).toMatchObject({ state: 'failed', errorCode: 'comment_gone' })
      adapter.outcome = async () => { throw new Error('reset') }
      expect((await answerMention(context, org, id, submission(id))).answer).toMatchObject({ state: 'uncertain', errorCode: 'internal' })
      await expect(answerMention(context, org, id, submission(id))).rejects.toMatchObject({ code: 'already_answered' })
      expect(await listed()).toMatchObject({ answer: { state: 'uncertain' } })
      expect(adapter.written).toHaveLength(2)

      const other = (await db.insert(mentions).values({ organizationId: org, channelId: channel.id, externalId: 'b', kind: 'quote', text: '', publishedAt: now, firstSeenAt: now }).returning())[0]!
      adapter.outcome = async () => ({ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'Signed out', reauth: true })
      await answerMention(context, org, other.id, submission(other.id))
      expect(await db.select({ status: channels.status }).from(channels)).toEqual([{ status: 'needs_reauth' }])
      await expect(answerMention(context, org, other.id, submission(other.id))).rejects.toMatchObject({ code: 'channel_inactive' })
    })

    it('can be deleted, once, and then answered again', async () => {
      const { channel, id } = await named('review')
      const remove = () => deleteMentionAnswer(context, org, id, { byUserId: 'user-2' })
      await expect(remove()).rejects.toMatchObject({ code: 'not_sent' })
      const input = submission(id)
      await answerMention(context, org, id, input)
      // Read back from the platform meanwhile, as answered.
      await db.update(mentions).set({ answeredAt: now })
      expect(await listed()).toMatchObject({ deletesAnswer: true, answer: { state: 'sent', deletedAt: null } })
      const both = await Promise.all([remove(), remove()])
      for (const { answer } of [...both, await remove()]) expect(answer).toMatchObject({ requestKey: input.requestKey, state: 'sent', deletedAt: expect.any(String) })
      expect(adapter.removed[0]).toMatchObject({ channel: { externalId: channel.externalId }, mentionExternalId: 'a', answerExternalId: 'mine' })
      const log = await db.select({ detail: events.detail }).from(events).where(eq(events.kind, 'mention_answer.deleted'))
      expect(log).toEqual([{ detail: { mentionId: id, requestKey: input.requestKey, byUserId: 'user-2' } }])
      const after = await listed()
      expect(after).toMatchObject({ answeredAt: null, answers: { available: true }, answer: { deletedAt: expect.any(String) } })
      expect(after).not.toHaveProperty('deletesAnswer')
      // The same answer is not sent again; another one is.
      expect(await answerMention(context, org, id, input)).toMatchObject({ created: false })
      const next = submission(id, 'Grazie davvero')
      expect(await answerMention(context, org, id, next)).toMatchObject({ created: true, answer: { requestKey: next.requestKey, state: 'sent', deletedAt: null } })
      await expect(answerMention(context, org, id, submission(id))).rejects.toMatchObject({ code: 'already_answered' })
      expect(await listed()).toMatchObject({ deletesAnswer: true, answer: { requestKey: next.requestKey } })
    })

    it('is deleted only with the permission that takes, and one refused stops no answer', async () => {
      const { id } = await named()
      Object.assign(adapter, { deletePermission: () => 'delete_posts' })
      await answerMention(context, org, id, submission(id))
      const remove = () => deleteMentionAnswer(context, org, id, { byUserId: 'user-2' })
      // Not known to be missing.
      expect(await listed()).toMatchObject({ deletesAnswer: true })
      adapter.removal = async () => ({ kind: 'failed', retryable: false, code: 'missing_permission', permission: 'delete_posts', detail: 'HTTP 403' })
      await expect(remove()).rejects.toMatchObject({ code: 'missing_permission' })
      expect(await listed()).not.toHaveProperty('deletesAnswer')
      expect(await listed()).toMatchObject({ answers: { available: true } })
      await db.update(channels).set({ refusedScopes: [], grantedScopes: ['manage_comments'] })
      expect(await listed()).not.toHaveProperty('deletesAnswer')
      await expect(remove()).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'delete_posts' } })
      expect(adapter.removed).toHaveLength(1)
    })

    it('is kept when the platform refuses to delete it, or the engine cannot', async () => {
      const { id } = await named()
      const remove = (organization = org) => deleteMentionAnswer(context, organization, id, { byUserId: 'user-2' })
      await answerMention(context, org, id, submission(id))
      await expect(remove('org-b')).rejects.toMatchObject({ code: 'not_found' })
      adapter.removal = async () => ({ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'Gone' })
      await expect(remove()).rejects.toMatchObject({ code: 'comment_gone' })
      adapter.removal = async () => ({ kind: 'failed', retryable: true, code: 'platform_error', detail: 'HTTP 503' })
      await expect(remove()).rejects.toMatchObject({ code: 'platform_unavailable' })
      expect(await listed()).toMatchObject({ deletesAnswer: true, answer: { state: 'sent', deletedAt: null } })
      adapter.deleteMentionAnswer = undefined as never
      expect(await listed()).not.toHaveProperty('deletesAnswer')
      await expect(remove()).rejects.toMatchObject({ code: 'not_supported' })
    })

    it('is in doubt when the engine stopped before it knew', async () => {
      const { channel, id } = await named()
      const input = submission(id)
      const detail = { mentionId: id, requestKey: input.requestKey, answerId: input.answerId, approvedByUserId: 'user-1' }
      const accepted = (createdAt: Date) => db.insert(events).values({ organizationId: org, channelId: channel.id, kind: 'mention_answer.accepted', detail, createdAt })
      await accepted(new Date())
      expect(await listed()).toMatchObject({ answer: { state: 'sending' } })
      await fixture.migrator.query('truncate events')
      await accepted(new Date(Date.now() - 11 * 60_000))
      expect((await answerMention(context, org, id, input))).toMatchObject({ created: false, answer: { state: 'uncertain', errorCode: 'interrupted' } })
      expect(adapter.written).toEqual([])
    })

    it('uses the hashes the control plane computes', () => {
      // The same two are in Portal's tests (tests/social-engine.test.ts).
      const digest = mentionAnswerDigest('1f0c3b0e-6d0e-4a55-9d63-2f1a6f6f3a11', 'Grazie, è un piacere!')
      expect(digest).toBe('b620dd32ab547e119636ed8e3152f6f42a49057211e68d5915bc8f305a33f0ff')
      expect(mentionAnswerRequestKey('org-a', '1f0c3b0e-6d0e-4a55-9d63-2f1a6f6f3a12', digest)).toBe('535e327b5f2bbf4db3371309781df4788f13ad480934f7eef218f0817e707bf7')
    })

    it('refuses what was not approved, does not fit, or is not theirs', async () => {
      const { id } = await named()
      const refused = async (input: ReturnType<typeof submission>, code: string, organization = org) => expect(answerMention(context, organization, id, input)).rejects.toMatchObject({ code })
      await refused({ ...submission(id), text: 'Altro' }, 'digest_mismatch')
      await refused({ ...submission(id), answerId: 'other' }, 'request_key_mismatch')
      await refused(submission(id, 'x'.repeat(21)), 'text_too_long')
      await refused(submission(id, 'Ciao', randomUUID(), 'org-b'), 'not_found', 'org-b')
      await setPublishing(context, org, true, [])
      await refused(submission(id), 'paused')
      expect(adapter.written).toEqual([])
    })

    it('is not offered under a tag where the platform takes none', async () => {
      const { id } = await named('tag')
      expect(await listed()).toMatchObject({ answers: { available: false, reason: 'not_supported' } })
      await expect(answerMention(context, org, id, submission(id))).rejects.toMatchObject({ code: 'not_supported' })
    })

    it('leaves a review that was answered on the platform as it is', async () => {
      const { id } = await named('review')
      expect(await listed()).toMatchObject({ kind: 'review', rating: null, answeredAt: null, answers: { available: true } })
      // Counted as the platform does: 11 letters, 21 bytes.
      await expect(answerMention(context, org, id, submission(id, `${'è'.repeat(10)}!`))).rejects.toMatchObject({ code: 'text_too_long', detail: { maxLength: 20, unit: 'bytes' } })
      advance(mentionReadIntervalMs)
      found(mention('a', 2 * hour, { kind: 'review', rating: 2, answeredAt: now }))
      await collectDueMentions(context)
      expect(await listed()).toMatchObject({ id, rating: 2, answeredAt: now.toISOString(), answer: null })
      await expect(answerMention(context, org, id, submission(id))).rejects.toMatchObject({ code: 'already_answered' })
      // Taken away there: it can be answered again.
      advance(mentionReadIntervalMs)
      found(mention('a', 3 * hour, { kind: 'review', rating: 2, answeredAt: null }))
      await collectDueMentions(context)
      expect(await answerMention(context, org, id, submission(id))).toMatchObject({ answer: { state: 'sent' } })
    })

    it('has an answer drafted when a person asks, and sends nothing', async () => {
      const channel = await connect()
      found(mention('a', hour, { kind: 'review', rating: 2, text: 'Lento', authorHandle: null, authorName: 'Anna' }), mention('b', 2 * hour))
      await collectDueMentions(context)
      const [review, tag] = (await listMentions(context, org, { limit: 2 })).mentions
      const inputs: DraftInput[] = []
      let reply: string | null = 'Ci dispiace.'
      context.draftModel = { draft: async (input) => {
        inputs.push(input)
        return { model: 'claude-haiku-5-5', output: { needsReply: true, reply, language: 'it', summary: '', flags: reply ? ['complaint'] : ['unanswerable'] } }
      } }
      const ask = (mentionId: string, organizationId = org) => reviseDraft(context, organizationId, { kind: 'mention', mentionId, current: null, instruction: 'Write it' })
      // Nothing of a tenant without answering settings reaches a model.
      await expect(ask(review!.id)).rejects.toMatchObject({ code: 'answering_not_configured' })
      const settings = answeringSettingsSchema.parse({ enabled: false, drafts: true, kinds: { messages: false, comments: false }, decisionPrompt: 'Any.', decisionThreshold: 0.9,
        voice: 'Friendly.', delaySeconds: 120, cases: [] })
      await putAnswering(context, org, { version: 1, settings, context: [] })

      expect(await ask(review!.id)).toEqual({ text: 'Ci dispiace.', model: 'claude-haiku-5-5', flags: ['complaint'] })
      expect(inputs).toMatchObject([{ kind: 'mention', voice: settings.voice, maxLength: { value: 20, unit: 'bytes' }, requireDraft: true,
        mention: { kind: 'review', author: 'Anna', text: 'Lento', rating: 2 }, revise: { current: null, instruction: 'Write it' } }])
      const [event] = await db.select().from(events).where(eq(events.kind, 'draft.revised'))
      expect(event).toMatchObject({ channelId: channel.id, detail: { kind: 'mention', mentionId: review!.id, fromScratch: true, drafted: true, outcome: 'ok' } })
      expect(JSON.stringify(event!.detail)).not.toMatch(/Lento|dispiace|Anna/)
      expect(adapter.written).toEqual([])
      expect(await listed()).toMatchObject({ answer: null })

      // Counted as the platform does: 11 letters, 21 bytes.
      reply = `${'è'.repeat(10)}!`
      await expect(ask(review!.id)).rejects.toMatchObject({ status: 422, code: 'draft_too_long', detail: { maxLength: 20, unit: 'bytes' } })
      reply = null
      await expect(ask(review!.id)).rejects.toMatchObject({ status: 422, code: 'no_draft', detail: { flags: ['unanswerable'] } })

      // The model is not asked for an answer that could not go out, nor about somebody else's.
      const asked = inputs.length
      await expect(ask(tag!.id)).rejects.toMatchObject({ code: 'not_supported' })
      await putAnswering(context, 'org-other', { version: 1, settings, context: [] })
      await expect(ask(review!.id, 'org-other')).rejects.toMatchObject({ status: 404 })
      await db.update(mentions).set({ answeredAt: now }).where(eq(mentions.id, review!.id))
      await expect(ask(review!.id)).rejects.toMatchObject({ code: 'already_answered' })
      expect(inputs).toHaveLength(asked)
    })

    it('names the one thing each kind of draft is for', () => {
      const id = randomUUID()
      const valid = (value: object) => reviseSchema.safeParse({ current: null, instruction: 'x', ...value }).success
      expect([valid({ kind: 'mention', mentionId: id }), valid({ kind: 'comment', responseId: id }), valid({ kind: 'message', conversationId: id })]).toEqual([true, true, true])
      expect([valid({ kind: 'mention' }), valid({ kind: 'mention', responseId: id }), valid({ kind: 'comment', responseId: id, mentionId: id })]).toEqual([false, false, false])
    })
  })

  describe('told by Meta', () => {
    const tell = (id: string, ...mentionedIn: MentionPlace[]) => notifyMeta(context, [{ object: 'instagram', id, mentionedIn }])
    const stored = async () => (await listMentions(context, org, { limit: 10 })).mentions.map(value => [value.externalId, value.kind, value.url])

    it('reads each once, and keeps a tag of the same post from hiding that it can be answered', async () => {
      const channel = await connect('178')
      const link = 'https://www.instagram.com/p/a/'
      adapter.told = async place => mention(place.commentId ? `${place.mediaId}_${place.commentId}` : place.mediaId, hour, { kind: 'mention', url: null })
      expect(await tell('178', { mediaId: '1' }, { mediaId: '1', commentId: '2' })).toEqual({ channelIds: [], jobIds: [] })
      await tell('178', { mediaId: '1' })
      await tell('999', { mediaId: '5' })
      expect(adapter.places).toHaveLength(2)
      found(mention('1', hour, { url: link }))
      await collectDueMentions(context)
      expect((await stored()).sort()).toEqual([['1', 'mention', link], ['1_2', 'mention', null]])
      await disableChannel(context, org, channel.id)
      await tell('178', { mediaId: '7' })
      expect(adapter.places).toHaveLength(2)
    })

    it('asks to be told again only of what may be read later', async () => {
      const channel = await connect('178')
      const failing = (failure: GraphFailure) => { adapter.told = async () => { throw new GraphError(failure, 'no') } }
      failing({ kind: 'http', status: 400, code: 100, subcode: 33, transient: false, message: 'gone' })
      await tell('178', { mediaId: '1' })
      failing({ kind: 'http', status: 500, transient: false, message: 'oops' })
      await expect(tell('178', { mediaId: '1' })).rejects.toMatchObject({ status: 503 })
      adapter.told = async () => null
      await tell('178', { mediaId: '1' })
      expect(await stored()).toEqual([])

      // A burst is read a part at a time; nothing is read while the account is held.
      adapter.places = []
      adapter.told = async place => mention(place.mediaId, hour, { kind: 'mention' })
      const burst = Array.from({ length: 25 }, (_, index) => ({ mediaId: String(100 + index) }))
      await expect(tell('178', ...burst)).rejects.toMatchObject({ status: 503 })
      await tell('178', ...burst)
      expect(adapter.places).toHaveLength(25)
      adapter.told = async () => { throw new RateLimited('slow down', 'channel') }
      await expect(tell('178', { mediaId: '1' })).rejects.toMatchObject({ status: 503 })
      await expect(tell('178', { mediaId: '1' })).rejects.toMatchObject({ status: 503 })
      expect(adapter.places).toHaveLength(26)
      expect(await db.select({ status: channels.status }).from(channels).where(eq(channels.id, channel.id))).toEqual([{ status: 'active' }])
    })
  })

  it('forgets a review that has not been read again for 29 days, and nothing else', async () => {
    await connect()
    found(mention('a'), mention('r', hour, { kind: 'review', rating: 5 }), mention('s', hour, { kind: 'review', rating: 1 }))
    await collectDueMentions(context)
    advance(reviewsUnreadMs)
    found(mention('s', reviewsUnreadMs, { kind: 'review', rating: 1 }))
    await collectDueMentions(context)
    expect(await applyRetention(context)).toMatchObject({ mentions: 0 })
    advance(hour)
    expect(await applyRetention(context)).toMatchObject({ mentions: 1 })
    expect((await listMentions(context, org, { limit: 10 })).mentions.map(value => value.externalId).sort()).toEqual(['a', 's'])
  })

  it('forgets them after 180 days, with a disabled channel, and with the tenant', async () => {
    const channel = await connect()
    found(mention('a'), mention('b', mentionsRetentionMs - hour))
    await collectDueMentions(context)
    advance(2 * hour)
    expect(await applyRetention(context)).toMatchObject({ mentions: 1 })
    expect((await listMentions(context, org, { limit: 10 })).mentions.map(value => value.externalId)).toEqual(['a'])
    await disableChannel(context, org, channel.id)
    expect(await listMentions(context, org, { limit: 10 })).toEqual({ mentions: [], channels: [], next: null, drafts: false })
    expect(await collectDueMentions(context)).toEqual({ read: 0, failed: 0 })

    await connect()
    found(mention('c'))
    await collectDueMentions(context)
    expect((await eraseTenant(context, org)).deleted).toMatchObject({ mentions: 1, mention_checks: 1 })
  })
})
