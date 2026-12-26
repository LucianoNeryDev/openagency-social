import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { finishConnect, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channels, events, providerApps } from '../src/db/schema.js'
import { engagementCommentDigest, engagementCommentRequestKey, engagementMaxAgeMs, sendEngagementComment, type EngagementCommentSubmission } from '../src/engagement.js'
import type { CommentInput, CommentOutcome, ConnectedAccount, PlatformAdapter, PublishInput } from '../src/platforms/types.js'
import { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const youtubeScope = 'https://www.googleapis.com/auth/youtube.force-ssl'

/** A fake YouTube: it records each comment request and answers as told. */
class FakeCommentPlatform implements PlatformAdapter {
  readonly platform = 'youtube' as const
  accounts: ConnectedAccount[] = []
  calls: CommentInput[] = []
  answer: (input: CommentInput) => Promise<CommentOutcome> = async input => ({ kind: 'sent', externalId: `Ug${this.calls.length}`,
    url: `https://www.youtube.com/watch?v=${input.videoExternalId}&lc=Ug${this.calls.length}` })
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() {}
  async publish(_app: unknown, input: PublishInput) { return { kind: 'published' as const, externalId: `post-${input.attemptId}` } }
  async reconcile() { return { kind: 'not_found' as const } }
  replyRules() { return { permission: youtubeScope, maxLength: 50 } }
  async reply() { return { kind: 'failed' as const, retryable: false, code: 'unused', detail: 'unused' } }
  async comment(_app: unknown, input: CommentInput) {
    this.calls.push(input)
    return this.answer(input)
  }
}

describe.skipIf(!required)('engagement comments on PostgreSQL 17', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let youtube: FakeCommentPlatform
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values([{ id: 'x-fixture', platform: 'x', externalAppId: '444', ownerKind: 'agency', secretRef: 'x-fixture' },
      { id: 'google-agency', platform: 'youtube', externalAppId: '333', ownerKind: 'agency', secretRef: 'google-agency' }])
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    now = new Date('2030-01-10T10:00:00Z')
    org = `org-${randomUUID()}`
    youtube = new FakeCommentPlatform()
    context = { db, adapters: new Map<'youtube', PlatformAdapter>([['youtube', youtube]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['google-agency', 'google-secret']]), now: () => now }
  })

  async function connect(organizationId = org, grantedScopes?: string[]) {
    youtube.accounts = [{ kind: 'youtube_channel', externalId: `UC${randomUUID().replaceAll('-', '').slice(0, 22)}`, name: 'Canale', token: 'token-secret',
      tokenExpiresAt: null, ...(grantedScopes ? { grantedScopes } : {}) }]
    const { state } = await startConnect(context, organizationId, 'google-agency')
    return (await finishConnect(context, organizationId, state, 'code')).channels[0]!
  }

  function submission(channelId: string, options: { suggestionId?: string, revision?: number, text?: string, parentCommentId?: string, organizationId?: string } = {}):
  EngagementCommentSubmission {
    const suggestionId = options.suggestionId ?? randomUUID()
    const revision = options.revision ?? 1
    const text = options.text ?? 'Bel video, grazie!'
    const videoId = 'vidOther001'
    const digest = engagementCommentDigest({ videoId, parentCommentId: options.parentCommentId, text })
    return { requestKey: engagementCommentRequestKey(options.organizationId ?? org, suggestionId, revision, digest), suggestionId, revision, digest, channelId,
      videoId, ...(options.parentCommentId ? { parentCommentId: options.parentCommentId } : {}), text, approvedByUserId: 'user-1', approvedAt: now.toISOString() }
  }

  it('sends an approved X comment once through the runner without using a stored login', async () => {
    const [channel] = await db.insert(channels).values({ organizationId: org, platform: 'x', kind: 'x_account',
      providerAppId: 'x-fixture', externalId: 'example', name: 'Example' }).returning()
    const calls: unknown[] = []
    const videoId = (BigInt(now.getTime() - 1288834974657 - 1000) << 22n).toString()
    const targetUrl = `https://x.com/other/status/${videoId}`
    const url = `https://x.com/example/status/${BigInt(videoId) + 1n}`
    context.runner = new RunnerClient({ url: 'http://localhost', token: '', fetch: async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)))
      return Response.json({ url })
    } })
    const base = submission(channel!.id)
    const digest = engagementCommentDigest({ videoId, targetUrl, text: base.text })
    const input = { ...base, videoId, targetUrl, digest, requestKey: engagementCommentRequestKey(org, base.suggestionId, base.revision, digest) }
    await expect(sendEngagementComment(context, org, { ...input, text: 'changed' })).rejects.toMatchObject({ code: 'digest_mismatch' })
    await expect(sendEngagementComment(context, org, { ...input, revision: 2 })).rejects.toMatchObject({ code: 'request_key_mismatch' })
    const longText = 'x'.repeat(281)
    const longDigest = engagementCommentDigest({ videoId, targetUrl, text: longText })
    await expect(sendEngagementComment(context, org, { ...input, text: longText, digest: longDigest,
      requestKey: engagementCommentRequestKey(org, base.suggestionId, base.revision, longDigest) })).rejects.toMatchObject({ code: 'text_too_long' })
    expect(calls).toEqual([])
    expect(await sendEngagementComment(context, org, input)).toMatchObject({ created: true, comment: { state: 'sent', url } })
    expect(await sendEngagementComment(context, org, input)).toMatchObject({ created: false, comment: { state: 'sent', url } })
    expect(calls).toEqual([{ channelId: channel!.id, handle: 'example', targetUrl, text: input.text }])
  })

  it('computes the digest and request key the dashboard computes', () => {
    // The same vector is checked in the dashboard's tests.
    const digest = engagementCommentDigest({ videoId: 'dQw4w9WgXcQ', parentCommentId: null, text: 'Bel video, grazie!' })
    expect(digest).toBe(createHash('sha256').update('["engagement-comment-v1","dQw4w9WgXcQ",null,"Bel video, grazie!"]').digest('hex'))
    expect(engagementCommentRequestKey('org-a', '123e4567-e89b-42d3-a456-426614174000', 2, digest))
      .toBe(createHash('sha256').update(`["engagement-comment-send-v1","org-a","123e4567-e89b-42d3-a456-426614174000",2,"${digest}"]`).digest('hex'))
  })

  it('sends each request key once with the exact text, and a repeated key returns what became of it', async () => {
    const channel = await connect()
    const input = submission(channel.id, { parentCommentId: 'UgParent1' })
    const first = await sendEngagementComment(context, org, input)
    expect(first).toEqual({ created: true, comment: { requestKey: input.requestKey, suggestionId: input.suggestionId, revision: 1, channelId: channel.id,
      state: 'sent', errorCode: null, externalId: 'Ug1', url: 'https://www.youtube.com/watch?v=vidOther001&lc=Ug1', settledAt: now.toISOString() } })
    expect(youtube.calls).toHaveLength(1)
    expect(youtube.calls[0]).toMatchObject({ videoExternalId: 'vidOther001', parentExternalId: 'UgParent1', text: 'Bel video, grazie!', token: 'token-secret' })
    // Seven days before the request: the adapter refuses an older video before it sends.
    expect(youtube.calls[0]!.publishedAfter).toEqual(new Date(now.getTime() - engagementMaxAgeMs))

    expect(await sendEngagementComment(context, org, input)).toEqual({ created: false, comment: { ...first.comment, settledAt: expect.any(String) } })
    expect(youtube.calls).toHaveLength(1)
    // Two at once: one is sent.
    const twice = submission(channel.id)
    const results = await Promise.all([sendEngagementComment(context, org, twice), sendEngagementComment(context, org, twice)])
    expect(results.filter(result => result.created)).toHaveLength(1)
    expect(youtube.calls).toHaveLength(2)
    // The log carries IDs and codes, never the text.
    const logged = await db.select().from(events).where(eq(events.organizationId, org))
    expect(logged.map(row => row.kind).filter(kind => kind.startsWith('engagement_comment.')).sort())
      .toEqual(['engagement_comment.accepted', 'engagement_comment.accepted', 'engagement_comment.sent', 'engagement_comment.sent'])
    expect(JSON.stringify(logged)).not.toContain('Bel video')
  })

  it('records a platform refusal and an uncertain answer, and never sends their keys again', async () => {
    const channel = await connect()
    youtube.answer = async () => ({ kind: 'failed', retryable: false, code: 'target_too_old', detail: 'old' })
    const old = submission(channel.id)
    expect(await sendEngagementComment(context, org, old)).toMatchObject({ created: true, comment: { state: 'failed', errorCode: 'target_too_old', externalId: null } })
    youtube.answer = async () => ({ kind: 'uncertain', code: 'response_lost', detail: 'lost' })
    const lost = submission(channel.id)
    expect(await sendEngagementComment(context, org, lost)).toMatchObject({ comment: { state: 'uncertain', errorCode: 'response_lost' } })
    youtube.answer = async () => { throw new Error('adapter bug') }
    expect(await sendEngagementComment(context, org, submission(channel.id))).toMatchObject({ comment: { state: 'uncertain', errorCode: 'internal' } })
    expect(youtube.calls).toHaveLength(3)
    expect(await sendEngagementComment(context, org, old)).toMatchObject({ created: false, comment: { state: 'failed', errorCode: 'target_too_old' } })
    expect(await sendEngagementComment(context, org, lost)).toMatchObject({ created: false, comment: { state: 'uncertain' } })
    expect(youtube.calls).toHaveLength(3)
  })

  it('refuses what it can check before sending: digest, key, other values, channel, permission, text and pause', async () => {
    const channel = await connect()
    const input = submission(channel.id)
    await expect(sendEngagementComment(context, org, { ...input, text: 'Altro testo' })).rejects.toMatchObject({ code: 'digest_mismatch' })
    await expect(sendEngagementComment(context, org, { ...input, revision: 2 })).rejects.toMatchObject({ code: 'request_key_mismatch' })
    await expect(sendEngagementComment(context, 'org-other', input)).rejects.toMatchObject({ code: 'request_key_mismatch' })
    // Another tenant's channel is not found, whatever key it carries.
    await expect(sendEngagementComment(context, 'org-other', submission(channel.id, { organizationId: 'org-other' }))).rejects.toMatchObject({ status: 404 })
    await expect(sendEngagementComment(context, org, submission(channel.id, { text: 'x'.repeat(51) }))).rejects.toMatchObject({ code: 'text_too_long' })
    await setPublishing(context, org, true, [])
    await expect(sendEngagementComment(context, org, input)).rejects.toMatchObject({ code: 'paused' })
    await setPublishing(context, org, false, [])
    const readOnlyOrg = `org-${randomUUID()}`
    const readOnly = await connect(readOnlyOrg, ['https://www.googleapis.com/auth/youtube.readonly'])
    await expect(sendEngagementComment(context, readOnlyOrg, submission(readOnly.id, { organizationId: readOnlyOrg })))
      .rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'youtube.force-ssl' } })
    expect(youtube.calls).toHaveLength(0)
    // A refused key was never accepted: it may be sent once the cause is gone.
    expect(await sendEngagementComment(context, org, input)).toMatchObject({ created: true, comment: { state: 'sent' } })
    await expect(sendEngagementComment(context, org, { ...input, channelId: randomUUID() })).rejects.toMatchObject({ code: 'revision_conflict' })
  })
})
