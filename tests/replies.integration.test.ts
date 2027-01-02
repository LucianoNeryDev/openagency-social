import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { and, eq } from 'drizzle-orm'
import { toNodeHandler } from 'h3/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { disableChannel, finishConnect, listChannels, setPublishing, startConnect } from '../src/channels.js'
import type { EngineContext } from '../src/context.js'
import { runnerKeyPair } from '../src/crypto/sealed.js'
import type { Database } from '../src/db/client.js'
import { CallBudget, type ReserveUnits } from '../src/budget.js'
import { channels, conversationChecks, conversations, directMessages, events, inboundDrafts, jobs, outgoingMessages, postResponses, providerApps, replies, replyCancellations, responseChecks } from '../src/db/schema.js'
import { putAnswering } from '../src/answering/settings.js'
import { createEngineApp } from '../src/http/app.js'
import { listJobs, submitJobs } from '../src/jobs/service.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { pickOwnReply } from '../src/platforms/reply-match.js'
import { replyAvailability } from '../src/reply-availability.js'
import { deletePost } from '../src/post-deletion.js'
import { editPost } from '../src/post-editing.js'
import { deleteSentReply, editSentReply, setCommentHidden, youtubeModerationsPerDay } from '../src/moderation.js'
import { reconcileDueMessages } from '../src/messages.js'
import type {
  ConnectedAccount, DeletePostInput, EditPostInput, DeleteReplyInput, EditReplyInput, FindMessageInput, FindReplyInput, HideCommentInput, HideCommentOutcome, LikeCommentInput, SetCommentsOpenInput, PlatformAdapter, PlatformResponse, PrivateReplyInput, PublishInput, ReplyInput, ReplyOutcome, ReplyTargetInput,
} from '../src/platforms/types.js'
import { pinProviderScopes, providerScopes } from '../src/provider-scopes.js'
import {
  cancelReply, claimNextReply, executeReply, listReplies, maxReplyAttempts, maxReplyLatenessMs, reconcileDueReplies, replyDigest, replyLastStartMs,
  replyReconcileDelaysMs, replyRequestKey, replyRetryDelayMs, replySubmissionSchema, resolveReply, runReplies, settleReply, submitReply, sweepReplies, type ReplySubmission,
} from '../src/replies.js'
import { YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { readPostComments, setPostComments } from '../src/post-comments.js'
import { setCommentLiked } from '../src/reactions.js'
import { granted } from './fixtures/reservation.js'
import { collectDueResponses, readResponses, storeResponses } from '../src/responses.js'
import { applyRetention } from '../src/retention.js'
import { linkBrowserChannel, putBrowserAccount } from '../src/vault.js'
import { postgresFixture } from './fixtures/postgres.js'
import { createWebhook } from '../src/webhooks.js'
import { webhookDeliveries } from '../src/db/schema.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const minute = 60_000
const hour = 60 * minute
const youtubeScope = 'https://www.googleapis.com/auth/youtube.force-ssl'

/** A fake platform: it publishes, holds the post's comments, creates replies and finds them again. */
class FakeReplyPlatform implements PlatformAdapter {
  accounts: ConnectedAccount[] = []
  comments: PlatformResponse[] = []
  created: Array<{ id: string, target: string, text: string, createdAt: number }> = []
  replyCalls: ReplyInput[] = []
  findCalls: FindReplyInput[] = []
  replyWith?: (input: ReplyInput) => Promise<ReplyOutcome>
  hideCalls: HideCommentInput[] = []
  hideWith: () => Promise<HideCommentOutcome> = async () => ({ kind: 'done' })
  hideComment?: (app: unknown, input: HideCommentInput) => Promise<HideCommentOutcome>
  likeCalls: LikeCommentInput[] = []
  likeWith: () => Promise<HideCommentOutcome> = async () => ({ kind: 'done' })
  likesComments = () => false
  async likeComment(_app: unknown, input: LikeCommentInput) { this.likeCalls.push(input); return this.likeWith() }
  deleteCalls: DeleteReplyInput[] = []
  deleteWith?: () => Promise<HideCommentOutcome>
  deleteReply?: (app: unknown, input: DeleteReplyInput) => Promise<HideCommentOutcome>
  replyEdits: EditReplyInput[] = []
  editReplyWith: () => Promise<HideCommentOutcome> = async () => ({ kind: 'done' })
  editsReplies = () => true
  editReply?: (app: unknown, input: EditReplyInput) => Promise<HideCommentOutcome> = async (_app, input) => { this.replyEdits.push(input); return this.editReplyWith() }
  postDeletes: DeletePostInput[] = []
  deletePostWith: () => Promise<HideCommentOutcome> = async () => ({ kind: 'done' })
  postEdits: EditPostInput[] = []
  editPostWith: () => Promise<HideCommentOutcome> = async () => ({ kind: 'done' })
  /** Pages each look reads; every page after the first is charged to the caller. */
  findPages = 1
  /** Parents of comments older than the stored responses, as the platform knows them. */
  threadParents: Record<string, string> = {}
  targetCalls: ReplyTargetInput[] = []

  constructor(readonly platform: 'meta' | 'youtube' | 'instagram', private readonly now: () => Date, private readonly permission: string) {
    this.hideComment = async (_app, input) => { this.hideCalls.push(input); return this.hideWith() }
    this.deleteReply = async (_app, input) => {
      this.deleteCalls.push(input)
      if (this.deleteWith) return this.deleteWith()
      const there = this.created.length
      this.erase(input.replyExternalId)
      return this.created.length < there ? { kind: 'done' } : { kind: 'failed', retryable: false, code: 'comment_gone', detail: 'gone' }
    }
  }
  switchCalls: SetCommentsOpenInput[] = []
  open = true
  switchWith: () => Promise<HideCommentOutcome> = async () => ({ kind: 'done' })
  switchesComments = () => this.platform === 'meta'
  async commentsOpen() { return { kind: 'ok' as const, open: this.open } }
  async setCommentsOpen(_app: unknown, input: SetCommentsOpenInput) { this.switchCalls.push(input); this.open = input.open; return this.switchWith() }
  postChangeRules() { return { formats: this.platform === 'meta' ? ['post'] : ['video', 'short'], permission: 'publish_scope' } }
  async deletePost(_app: unknown, input: DeletePostInput) { this.postDeletes.push(input); return this.deletePostWith() }
  async editPost(_app: unknown, input: EditPostInput) { this.postEdits.push(input); return this.editPostWith() }
  /** Taken off the platform, by whoever. */
  erase(id: string) { this.created = this.created.filter(value => value.id !== id) }
  authorizeUrl(_app: unknown, state: string) { return `https://example.test/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 100, maxMedia: 2 } }
  validateSettings() {}
  async publish(_app: unknown, input: PublishInput) { return { kind: 'published' as const, externalId: `post-${input.attemptId}` } }
  async reconcile() { return { kind: 'not_found' as const } }
  async responses() { return { kind: 'ok' as const, responses: this.comments } }
  // Facebook threads nest deeper than one level; YouTube's one.
  replyRules() { return { permission: this.permission, maxLength: 50, ...(this.platform === 'meta' ? { deepThreads: true } : {}) } }
  /** The platform creates the reply; the answer may still be lost on the way back. */
  create(input: Pick<ReplyInput, 'targetExternalId' | 'text'>) {
    const created = { id: `reply-${this.created.length + 1}`, target: input.targetExternalId, text: input.text, createdAt: this.now().getTime() }
    this.created.push(created)
    return created
  }
  async reply(_app: unknown, input: ReplyInput): Promise<ReplyOutcome> {
    this.replyCalls.push(input)
    if (this.replyWith) return this.replyWith(input)
    return { kind: 'sent', externalId: this.create(input).id }
  }
  async findReply(_app: unknown, input: FindReplyInput) {
    this.findCalls.push(input)
    for (let page = 1; page < this.findPages; page++) input.spendCall?.()
    return pickOwnReply(this.created.filter(value => value.target === input.targetExternalId).map(value => ({ ...value, own: true })), input)
  }
  async replyTarget(_app: unknown, input: ReplyTargetInput) {
    this.targetCalls.push(input)
    let current = input.commentExternalId
    while (this.threadParents[current]) current = this.threadParents[current]!
    return { kind: 'top' as const, externalId: current }
  }
}

// Concurrent submissions and the full reconcile schedule take seconds on a busy machine.
describe.skipIf(!required)('comment replies on PostgreSQL 17', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let meta: FakeReplyPlatform
  let youtube: FakeReplyPlatform
  let instagram: FakeReplyPlatform
  let context: EngineContext
  let now: Date
  let org: string

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values([
      { id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' },
      { id: 'google-agency', platform: 'youtube', externalAppId: '333', ownerKind: 'agency', secretRef: 'google-agency' },
      { id: 'instagram-agency', platform: 'instagram', externalAppId: '222', ownerKind: 'agency', secretRef: 'meta-agency' },
    ])
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)

  beforeEach(async () => {
    await fixture.migrator.query('truncate post_imports, telegram_comments, telegram_posts, brand_day_rollups, mentions, mention_checks, learned_answers, inbound_drafts, control_events, answering_settings, outgoing_message_cancellations, outgoing_messages, direct_messages, conversations, conversation_checks, webhook_deliveries, webhooks, channel_activity, replies, reply_cancellations, post_metric_days, post_metric_samples, channel_metric_samples, channel_metrics, post_responses, response_checks, post_metrics, attempts, jobs, events, media_chunks, media, oauth_states, channel_credentials, whatsapp_link_keys, channels, publishing_controls, browser_pacing, browser_accounts')
    now = new Date('2030-01-01T10:00:00Z')
    org = `org-${randomUUID()}`
    meta = new FakeReplyPlatform('meta', () => now, 'pages_manage_engagement')
    youtube = new FakeReplyPlatform('youtube', () => now, youtubeScope)
    instagram = new FakeReplyPlatform('instagram', () => now, 'instagram_business_manage_comments')
    context = { db, adapters: new Map<'meta' | 'youtube' | 'instagram', PlatformAdapter>([['meta', meta], ['youtube', youtube], ['instagram', instagram]]), keyring: { activeKeyId: 'k1', keys: new Map([['k1', randomBytes(32)]]) },
      providerSecrets: new Map([['meta-agency', 'agency-secret'], ['google-agency', 'google-secret']]), now: () => now }
  })

  const advance = (ms: number) => { now = new Date(now.getTime() + ms) }
  // As the platforms' readers return them: each tells whether the brand wrote it.
  const comment = (id: string, extra: Partial<PlatformResponse> = {}): PlatformResponse => ({ externalId: id, parentExternalId: null, authorName: 'Mario Rossi',
    authorHandle: null, text: `text ${id}`, likeCount: 0, replyCount: 0, publishedAt: now, url: null, fromChannel: false, ...extra })

  async function connect(platform = meta, options: { organizationId?: string, grantedScopes?: string[], externalId?: string } = {}) {
    const kind = platform === youtube ? 'youtube_channel' : platform === instagram ? 'instagram_account' : 'facebook_page'
    const appId = platform === youtube ? 'google-agency' : platform === instagram ? 'instagram-agency' : 'meta-agency'
    platform.accounts = [{ kind, externalId: options.externalId ?? `acct-${randomUUID()}`, name: 'Bottega',
      token: 'token-secret', tokenExpiresAt: null, ...(options.grantedScopes ? { grantedScopes: options.grantedScopes } : {}) }]
    const organizationId = options.organizationId ?? org
    const { state } = await startConnect(context, organizationId, appId)
    return (await finishConnect(context, organizationId, state, 'code')).channels[0]!
  }

  /** A published post with a comment and a reply to it, as the collector stored them. */
  async function publishedPost(platform = meta, options: Parameters<typeof connect>[1] = {}) {
    const organizationId = options.organizationId ?? org
    const channel = await connect(platform, options)
    const postId = randomUUID()
    await submitJobs(context, { organizationId, postId, revision: 1, approvedByUserId: 'user-1', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + hour).toISOString(), content: 'Ciao Brescia', mediaIds: [], channels: [{ channelId: channel.id, settings: {} }] })
    advance(hour)
    await executeClaimed(context, (await claimNext(context))!)
    const [job] = (await listJobs(context, organizationId, postId)).jobs
    platform.comments = [comment('c1'), comment('c1-r1', { parentExternalId: 'c1' })]
    await collectDueResponses(context)
    return { channel, job: job! }
  }

  function replyFor(jobId: string, parentExternalId: string, options: { replyId?: string, revision?: number, text?: string, organizationId?: string } = {}): ReplySubmission {
    const replyId = options.replyId ?? randomUUID()
    const revision = options.revision ?? 1
    const text = options.text ?? 'Grazie mille!'
    const digest = replyDigest({ jobId, parentExternalId, text })
    return { requestKey: replyRequestKey(options.organizationId ?? org, replyId, revision, digest), replyId, revision, digest, jobId, parentExternalId, text,
      approvedByUserId: 'user-1', approvedAt: now.toISOString(), sendAt: new Date(now.getTime() + minute).toISOString() }
  }

  const view = async (requestKey: string, organizationId = org) => (await listReplies(context, organizationId, [requestKey]))[0]

  /** Runs every look at the platform an uncertain reply gets, moving the clock to each. */
  async function reconcileAll(id: string) {
    for (let round = 0; round < 20; round++) {
      await reconcileDueReplies(context)
      const [row] = await db.select().from(replies).where(eq(replies.id, id))
      if (!row!.reconciling) return row!
      if (row!.notBefore.getTime() > now.getTime()) now = row!.notBefore
    }
    throw new Error('still reconciling')
  }

  it('computes the request key the dashboard computes', () => {
    // The same vector is checked in the dashboard's tests.
    const digest = replyDigest({ jobId: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a', parentExternalId: '1_2_3', text: 'Grazie mille!' })
    expect(digest).toBe(createHash('sha256').update('["social-reply-v1","0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a","1_2_3","Grazie mille!"]').digest('hex'))
    expect(replyRequestKey('org-a', '123e4567-e89b-42d3-a456-426614174000', 2, digest))
      .toBe(createHash('sha256').update(`["social-reply-send-v1","org-a","123e4567-e89b-42d3-a456-426614174000",2,"${digest}"]`).digest('hex'))
  })

  it('accepts each request key once, even when two arrive together, and sends each reply once', async () => {
    const { job } = await publishedPost()
    const input = replyFor(job.id, 'c1')
    const first = await submitReply(context, org, input)
    expect(first).toMatchObject({ created: true, reply: { state: 'queued', parentExternalId: 'c1', targetExternalId: 'c1', replyId: input.replyId, revision: 1 } })
    expect(await submitReply(context, org, input)).toEqual({ created: false, reply: first.reply })
    await expect(submitReply(context, org, { ...input, sendAt: new Date(now.getTime() + 2 * minute).toISOString() })).rejects.toMatchObject({ code: 'revision_conflict' })
    // Another text for the same revision has another digest and key.
    await expect(submitReply(context, org, replyFor(job.id, 'c1', { replyId: input.replyId, text: 'Altro testo' }))).rejects.toMatchObject({ code: 'revision_conflict' })
    const twice = replyFor(job.id, 'c1')
    const results = await Promise.all([submitReply(context, org, twice), submitReply(context, org, twice)])
    expect(results.filter(result => result.created)).toHaveLength(1)
    expect(await db.select().from(replies)).toHaveLength(2)

    advance(minute)
    expect(await runReplies(context)).toMatchObject({ sent: 2 })
    expect(await runReplies(context)).toMatchObject({ sent: 0 })
    expect(meta.replyCalls).toHaveLength(2)
    // A sent reply's key still returns it, never a new send.
    expect(await submitReply(context, org, input)).toMatchObject({ created: false, reply: { state: 'sent' } })
  })

  it('refuses what it can check: digest, key, job, comment, text, pause, channel state and browser channels', async () => {
    const { job, channel } = await publishedPost()
    const input = replyFor(job.id, 'c1')
    await expect(submitReply(context, org, { ...input, digest: '0'.repeat(64) })).rejects.toMatchObject({ status: 400, code: 'digest_mismatch' })
    await expect(submitReply(context, org, { ...input, requestKey: 'f'.repeat(64) })).rejects.toMatchObject({ status: 400, code: 'request_key_mismatch' })
    await expect(submitReply(context, 'other-org', replyFor(job.id, 'c1', { organizationId: 'other-org' }))).rejects.toMatchObject({ status: 404 })
    await expect(submitReply(context, org, replyFor(job.id, 'unknown-comment'))).rejects.toMatchObject({ code: 'comment_gone' })
    await expect(submitReply(context, org, replyFor(job.id, 'c1', { text: 'x'.repeat(51) }))).rejects.toMatchObject({ status: 400, code: 'text_too_long' })
    await setPublishing(context, org, false, [channel.id])
    await expect(submitReply(context, org, input)).rejects.toMatchObject({ code: 'paused' })
    await setPublishing(context, org, false, [])
    await db.update(channels).set({ status: 'needs_reauth' }).where(eq(channels.id, channel.id))
    await expect(submitReply(context, org, input)).rejects.toMatchObject({ code: 'channel_inactive' })

    const account = await putBrowserAccount(db, runnerKeyPair().publicKey, { organizationId: org, platform: 'reddit', handle: 'bottega' }, { username: 'u', password: 'p' })
    const browserId = (await linkBrowserChannel(db, org, account.id)).channelId
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id))
    const browserJob = randomUUID()
    await db.insert(jobs).values({ ...row!, id: browserJob, channelId: browserId })
    await expect(submitReply(context, org, replyFor(browserJob, 'c1'))).rejects.toMatchObject({ code: 'not_supported' })
    const [browser] = await db.select().from(channels).where(eq(channels.id, browserId))
    expect(replyAvailability(context, browser!)).toEqual({ available: false, reason: 'not_supported' })
    expect(await db.select().from(replies)).toEqual([])
  })

  it('sends at sendAt under the thread\'s top-level comment, and links the reply the collector reads back', async () => {
    const { job } = await publishedPost()
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1-r1'))
    expect(reply).toMatchObject({ parentExternalId: 'c1-r1', targetExternalId: 'c1' })
    expect(await claimNextReply(context)).toBeNull()
    advance(minute)
    expect(await runReplies(context)).toMatchObject({ sent: 1 })
    expect(meta.replyCalls).toEqual([expect.objectContaining({ targetExternalId: 'c1', text: 'Grazie mille!', postExternalId: job.receipt?.externalId ?? expect.any(String) })])
    expect(await view(reply.requestKey)).toMatchObject({ state: 'sent', platformReplyId: 'reply-1', settledBy: 'worker', attemptCount: 1, responseId: null })
    const [check] = await db.select().from(responseChecks).where(eq(responseChecks.jobId, job.id))
    expect(check!.nextCheckAt.getTime()).toBeLessThanOrEqual(now.getTime() + 30_000)

    meta.comments = [...meta.comments, comment('reply-1', { parentExternalId: 'c1', fromChannel: true, authorName: 'Bottega' })]
    advance(30_000)
    await collectDueResponses(context)
    const { responses } = await readResponses(context, org, { jobIds: [job.id], limit: 50 })
    expect(responses.find(value => value.externalId === 'reply-1')).toMatchObject({ fromChannel: true, replyId: reply.replyId })
    expect(responses.find(value => value.externalId === 'c1')).toMatchObject({ fromChannel: false, replyId: null })
    expect((await view(reply.requestKey))!.responseId).toEqual(responses.find(value => value.externalId === 'reply-1')!.id)
  })

  it('makes a crash after the claim and before the platform call uncertain, looks for a day, never resends, and lets a person resolve it', async () => {
    const { job } = await publishedPost()
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    // The worker commits the claim, then dies before calling the platform.
    const claimed = (await claimNextReply(context))!
    expect(await view(reply.requestKey)).toMatchObject({ state: 'sending', attemptCount: 1 })
    expect(await sweepReplies(context)).toEqual([])
    advance(6 * minute)
    expect(await sweepReplies(context)).toEqual([claimed.id])
    expect(await view(reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'abandoned', reconciling: true })
    expect(await claimNextReply(context)).toBeNull()

    const settled = await reconcileAll(claimed.id)
    expect(settled).toMatchObject({ state: 'uncertain', reconciling: false })
    expect(meta.findCalls).toHaveLength(replyReconcileDelaysMs.length)
    expect(now.getTime() - claimed.attemptedAt.getTime()).toBeGreaterThanOrEqual(24 * hour)
    expect(meta.findCalls[0]).toMatchObject({ targetExternalId: 'c1', text: 'Grazie mille!', since: new Date(claimed.attemptedAt.getTime() - 5 * minute) })
    expect(meta.replyCalls).toEqual([])

    expect((await resolveReply(context, org, reply.requestKey, 'not_sent')).reply).toMatchObject({ state: 'failed', errorCode: 'resolved_not_sent', settledBy: 'operator' })
    await expect(resolveReply(context, org, reply.requestKey, 'sent')).rejects.toMatchObject({ code: 'not_uncertain' })
    await expect(resolveReply(context, 'other-org', reply.requestKey, 'sent')).rejects.toMatchObject({ status: 404 })
  })

  it('makes a crash after the platform created the reply uncertain, then finds it and settles it as sent', async () => {
    const { job } = await publishedPost()
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    const claimed = (await claimNextReply(context))!
    // The platform creates the reply; the worker dies before recording it.
    meta.create({ targetExternalId: 'c1', text: 'Grazie mille!' })
    advance(6 * minute)
    await sweepReplies(context)
    expect(await view(reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'abandoned' })
    expect(await reconcileAll(claimed.id)).toMatchObject({ state: 'sent', platformReplyId: 'reply-1', settledBy: 'reconcile', reconciling: false })
    expect(meta.replyCalls).toEqual([])

    // A lost answer is uncertain too, and is never sent again.
    const lostInput = replyFor(job.id, 'c1', { text: 'Alla prossima!' })
    const lost = await submitReply(context, org, lostInput)
    meta.replyWith = async input => {
      meta.create(input)
      return { kind: 'uncertain', code: 'response_lost', detail: 'timeout' }
    }
    advance(minute)
    expect(await runReplies(context)).toMatchObject({ sent: 1 })
    expect(await view(lost.reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'response_lost', reconciling: true })
    expect(await submitReply(context, org, lostInput)).toMatchObject({ created: false, reply: { state: 'uncertain' } })
    advance(minute)
    await runReplies(context)
    expect(meta.replyCalls).toHaveLength(1)
    // The reply already held by the first one is left out of the match.
    expect(meta.findCalls.at(-1)!.excludeExternalIds).toEqual(['reply-1'])
    expect(await view(lost.reply.requestKey)).toMatchObject({ state: 'sent', platformReplyId: 'reply-2', settledBy: 'reconcile' })
  })

  it('still settles a reply as sent when the platform answers after the sweeper gave up on it', async () => {
    const { job } = await publishedPost()
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    const claimed = (await claimNextReply(context))!
    // The request leaves while the claim holds; the answer takes longer than the lease.
    meta.replyWith = async (input) => {
      advance(6 * minute)
      expect(await sweepReplies(context)).toEqual([claimed.id])
      return { kind: 'sent', externalId: meta.create(input).id }
    }
    await executeReply(context, claimed)
    expect(await view(reply.requestKey)).toMatchObject({ state: 'sent', platformReplyId: 'reply-1', settledBy: 'worker', reconciling: false })
  })

  // Review E5.
  it('sends nothing from a worker whose claim ran out before the platform request', async () => {
    const { job } = await publishedPost()
    const input = replyFor(job.id, 'c1')
    await submitReply(context, org, input)
    advance(minute)
    const claimed = (await claimNextReply(context))!
    // The worker stalls past its lease; the sweeper makes the reply uncertain, and a person may already be looking at it.
    advance(6 * minute)
    expect(await sweepReplies(context)).toHaveLength(1)
    expect(await executeReply(context, claimed)).toMatchObject({ kind: 'failed', code: 'claim_lost' })
    expect(meta.replyCalls).toHaveLength(0)
    expect(await view(input.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'abandoned', reconciling: true, attemptCount: 1 })
    expect((await db.select().from(events).where(eq(events.kind, 'reply.claim_lost')))).toHaveLength(1)
  })

  it('lets exactly one of a cancel and a claim win', async () => {
    const { job } = await publishedPost()
    let cancelled = 0
    let sent = 0
    for (let round = 0; round < 8; round++) {
      const { reply } = await submitReply(context, org, replyFor(job.id, 'c1', { text: `Grazie ${round}` }))
      advance(minute)
      const [cancel, claim] = await Promise.allSettled([cancelReply(context, org, reply.requestKey), claimNextReply(context)])
      const claimed = claim.status === 'fulfilled' ? claim.value : null
      if (cancel.status === 'fulfilled') {
        expect(cancel.value.reply).toMatchObject({ state: 'cancelled', errorCode: 'cancelled' })
        expect(claimed).toBeNull()
        cancelled++
      } else {
        expect(cancel.reason).toMatchObject({ code: 'too_late', detail: { state: 'sending' } })
        expect(claimed).not.toBeNull()
        await executeReply(context, claimed!)
        sent++
      }
    }
    expect(cancelled + sent).toBe(8)
    expect(meta.replyCalls).toHaveLength(sent)
    const states = (await db.select().from(replies)).map(row => row.state).sort()
    expect(states.filter(state => state === 'sent')).toHaveLength(sent)
  })

  it('refuses a submission that arrives after its key was cancelled', async () => {
    const { job } = await publishedPost()
    const input = replyFor(job.id, 'c1')
    expect((await cancelReply(context, org, input.requestKey)).reply).toMatchObject({ id: null, state: 'cancelled', errorCode: 'cancelled_before_submit' })
    expect(await submitReply(context, org, input)).toMatchObject({ created: false, reply: { state: 'cancelled', replyId: input.replyId } })
    expect(await db.select().from(replies)).toEqual([])
    expect(await view(input.requestKey)).toMatchObject({ state: 'cancelled', errorCode: 'cancelled_before_submit' })
    await expect(cancelReply(context, 'other-org', input.requestKey)).rejects.toMatchObject({ status: 404 })
    advance(31 * 86_400_000)
    await applyRetention(context)
    expect(await db.select().from(replyCancellations)).toEqual([])
  })

  it('never sends for a paused organization or channel', async () => {
    const { job, channel } = await publishedPost()
    const first = await submitReply(context, org, replyFor(job.id, 'c1'))
    await setPublishing(context, org, true, [])
    advance(minute)
    expect(await claimNextReply(context)).toBeNull()
    expect(await view(first.reply.requestKey)).toMatchObject({ state: 'cancelled', errorCode: 'paused' })
    await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'paused' })
    await setPublishing(context, org, false, [])
    const second = await submitReply(context, org, replyFor(job.id, 'c1'))
    await setPublishing(context, org, false, [channel.id])
    advance(minute)
    await runReplies(context)
    expect(await view(second.reply.requestKey)).toMatchObject({ state: 'cancelled', errorCode: 'paused' })
    expect(meta.replyCalls).toEqual([])
  })

  it('reports a missing permission it knows from the grant, until the channel connects again with it', async () => {
    const externalId = `page-${randomUUID()}`
    const { job, channel } = await publishedPost(meta, { grantedScopes: ['pages_manage_posts'], externalId })
    expect((await listChannels(context, org))[0]!.replies).toEqual({ available: false, reason: 'missing_permission', permission: 'pages_manage_engagement' })
    await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'pages_manage_engagement' } })
    const again = await connect(meta, { grantedScopes: ['pages_manage_posts', 'pages_manage_engagement'], externalId })
    expect(again.id).toBe(channel.id)
    expect(again.replies).toEqual({ available: true, maxLength: 50 })

    const youtubeChannel = await connect(youtube, { grantedScopes: ['https://www.googleapis.com/auth/youtube.upload'] })
    expect(youtubeChannel.replies).toEqual({ available: false, reason: 'missing_permission', permission: 'youtube.force-ssl' })
  })

  it('learns a missing permission from a refused send, and forgets it when the channel connects again', async () => {
    const externalId = `page-${randomUUID()}`
    const { job } = await publishedPost(meta, { externalId })
    expect((await listChannels(context, org))[0]!.replies).toEqual({ available: true, maxLength: 50 })
    meta.replyWith = async () => ({ kind: 'failed', retryable: false, code: 'missing_permission', detail: 'HTTP 403 code 10', permission: 'pages_manage_engagement' })
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    await runReplies(context)
    expect(await view(reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'missing_permission', permission: 'pages_manage_engagement' })
    expect((await listChannels(context, org))[0]!.replies).toEqual({ available: false, reason: 'missing_permission', permission: 'pages_manage_engagement' })
    await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'missing_permission' })
    await connect(meta, { externalId })
    expect((await listChannels(context, org))[0]!.replies).toEqual({ available: true, maxLength: 50 })
  })

  it('marks the channel for a new login when the platform no longer accepts the grant', async () => {
    const { job } = await publishedPost()
    meta.replyWith = async () => ({ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'code 190', reauth: true })
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    await runReplies(context)
    expect(await view(reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'channel_inactive' })
    expect((await listChannels(context, org))[0]).toMatchObject({ status: 'needs_reauth', replies: { available: false, reason: 'channel_inactive' } })
  })

  it('retries a request that never left, at most three times and never past the hour', async () => {
    const { job } = await publishedPost()
    meta.replyWith = async () => ({ kind: 'failed', retryable: true, code: 'unreachable', detail: 'ECONNREFUSED' })
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    await runReplies(context)
    expect(await view(reply.requestKey)).toMatchObject({ state: 'queued', attemptCount: 1, errorCode: 'unreachable' })
    advance(minute)
    await runReplies(context)
    advance(2 * minute)
    await runReplies(context)
    expect(await view(reply.requestKey)).toMatchObject({ state: 'failed', attemptCount: 3, errorCode: 'unreachable' })
    expect(meta.replyCalls).toHaveLength(3)

    const late = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(2 * hour)
    await runReplies(context)
    expect(await view(late.reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'too_late', attemptCount: 0 })
    expect(meta.replyCalls).toHaveLength(3)
  })

  it('keeps each channel to 30 replies an hour and 200 a day', async () => {
    const { job, channel } = await publishedPost()
    for (let index = 0; index < 30; index++) await submitReply(context, org, replyFor(job.id, 'c1'))
    await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'rate_limited' })
    // A cancelled reply does not count.
    const [one] = await db.select().from(replies).limit(1)
    await cancelReply(context, org, one!.requestKey)
    await submitReply(context, org, replyFor(job.id, 'c1'))
    await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'rate_limited' })

    // Earlier: 170 more spread over the 17 hours before make 200 within a day.
    await db.insert(replies).values(Array.from({ length: 170 }, (_, index) => {
      const sendAt = new Date(now.getTime() - (2 + index * 0.1) * hour)
      return { organizationId: org, channelId: channel.id, jobId: job.id, requestKey: randomBytes(32).toString('hex'), replyId: randomUUID(), revision: 1,
        digest: randomBytes(32).toString('hex'), parentExternalId: 'c1', targetExternalId: 'c1', text: 'Grazie', approvedByUserId: 'user-1', approvedAt: sendAt,
        sendAt, notBefore: sendAt, state: 'sent' as const, attemptCount: 1 }
    }))
    advance(2 * hour)
    await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'daily_limit' })
  })

  it('keeps YouTube to 20 replies a Pacific day per Google project, across channels and tenants', async () => {
    const own = await publishedPost(youtube)
    const otherOrg = `org-${randomUUID()}`
    const other = await publishedPost(youtube, { organizationId: otherOrg })
    // Nineteen earlier today (Pacific), spread over two other channels of the same project so no channel passes its own cap.
    const spares = [await connect(youtube), await connect(youtube)]
    await db.insert(replies).values(Array.from({ length: 19 }, (_, index) => {
      const sendAt = new Date(now.getTime() - 3 * hour)
      return { organizationId: org, channelId: spares[index < 10 ? 0 : 1]!.id, jobId: own.job.id, requestKey: randomBytes(32).toString('hex'), replyId: randomUUID(), revision: 1,
        digest: randomBytes(32).toString('hex'), parentExternalId: 'c1', targetExternalId: 'c1', text: `Grazie ${index}`, approvedByUserId: 'user-1', approvedAt: sendAt,
        sendAt, notBefore: sendAt, state: 'sent' as const, attemptCount: 1 }
    }))
    await submitReply(context, otherOrg, replyFor(other.job.id, 'c1', { organizationId: otherOrg }))
    await expect(submitReply(context, org, replyFor(own.job.id, 'c1'))).rejects.toMatchObject({ code: 'daily_limit', detail: { limit: 20 } })
    await expect(submitReply(context, otherOrg, replyFor(other.job.id, 'c1', { organizationId: otherOrg, text: 'Altra risposta' }))).rejects.toMatchObject({ code: 'daily_limit' })
    // The count is in the database: a new day in Pacific time starts over, whatever the process did.
    advance(24 * hour)
    expect(await submitReply(context, org, replyFor(own.job.id, 'c1'))).toMatchObject({ created: true })
  })

  it('keeps YouTube and Instagram to 10 public replies a day per channel and refuses the same exact text twice in an organization', async () => {
    for (const platform of [youtube, instagram]) {
      const own = await publishedPost(platform)
      await db.insert(replies).values(Array.from({ length: 9 }, (_, index) => {
        const sendAt = new Date(now.getTime() - 3 * hour)
        return { organizationId: org, channelId: own.channel.id, jobId: own.job.id, requestKey: randomBytes(32).toString('hex'), replyId: randomUUID(), revision: 1,
          digest: randomBytes(32).toString('hex'), parentExternalId: 'c1', targetExternalId: 'c1', text: `Grazie ${platform.platform} ${index}`, approvedByUserId: 'user-1', approvedAt: sendAt,
          sendAt, notBefore: sendAt, state: 'sent' as const, attemptCount: 1 }
      }))
      const first = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: `Grazie mille ${platform.platform}!` }))
      expect(first.created).toBe(true)
      await expect(submitReply(context, org, replyFor(own.job.id, 'c1', { text: `Grazie mille ${platform.platform}!` }))).rejects.toMatchObject({ code: 'duplicate_text' })
      await expect(submitReply(context, org, replyFor(own.job.id, 'c1', { text: `Un'altra risposta ${platform.platform}` }))).rejects.toMatchObject({ code: 'daily_limit', detail: { limit: 10 } })
    }
  })

  it('spaces two public YouTube or Instagram replies on one channel by 5 to 20 minutes', async () => {
    for (const platform of [youtube, instagram]) {
      const own = await publishedPost(platform)
      const first = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: `Prima risposta ${platform.platform}` }))
      const second = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: `Seconda risposta ${platform.platform}` }))
      advance(minute)
      expect(await runReplies(context)).toMatchObject({ sent: 1 })
      const [row] = await db.select().from(replies).where(eq(replies.requestKey, second.reply.requestKey))
      const delay = row!.notBefore!.getTime() - now.getTime()
      expect(delay).toBeGreaterThanOrEqual(5 * minute)
      expect(delay).toBeLessThanOrEqual(20 * minute)
      expect(await view(first.reply.requestKey)).toMatchObject({ state: 'sent' })
      expect(await view(second.reply.requestKey)).toMatchObject({ state: 'queued' })
      advance(4 * minute)
      expect(await runReplies(context)).toMatchObject({ sent: 0 })
      advance(16 * minute)
      expect(await runReplies(context)).toMatchObject({ sent: 1 })
      expect(await view(second.reply.requestKey)).toMatchObject({ state: 'sent' })
    }
  })

  it('ends a rate-limited Instagram reply as failed after its tries, and an expired token as channel_inactive', async () => {
    const own = await publishedPost(instagram)
    instagram.replyWith = async () => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'HTTP 400 code 4: Application request limit reached' })
    const limited = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: 'Risposta limitata' }))
    advance(minute)
    for (let pass = 0; pass < 10; pass++) { await runReplies(context); advance(minute) }
    expect(instagram.replyCalls).toHaveLength(maxReplyAttempts)
    expect(await view(limited.reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'rate_limited', attemptCount: maxReplyAttempts })

    // A new try after the failed one: the token is expired (Meta code 190), so the channel needs a new login.
    advance(25 * minute)
    instagram.replyCalls = []
    instagram.replyWith = async () => ({ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'HTTP 401 code 190: Error validating access token', reauth: true })
    const expired = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: 'Risposta con token scaduto' }))
    advance(minute)
    await runReplies(context)
    expect(instagram.replyCalls).toHaveLength(1)
    expect(await view(expired.reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'channel_inactive', attemptCount: 1 })
    const [channel] = await db.select().from(channels).where(eq(channels.id, own.channel.id))
    expect(channel!.status).toBe('needs_reauth')
  })

  it('refuses a reply to a YouTube comment whose canReply is false', async () => {
    const own = await publishedPost(youtube)
    youtube.comments = [comment('c1', { canReply: false })]
    advance(11 * minute)
    await collectDueResponses(context)
    await expect(submitReply(context, org, replyFor(own.job.id, 'c1'))).rejects.toMatchObject({ code: 'reply_not_allowed' })
  })

  it('sends a YouTube reply only after a person approves it: an automatic one is refused and never reaches the adapter (E221)', async () => {
    const own = await publishedPost(youtube)
    await putAnswering(context, org, { version: 1, context: [], settings: {
      enabled: true, drafts: true, kinds: { messages: true, comments: true }, decisionModel: 'd1.1', decisionPrompt: 'Answer questions about orders.',
      decisionThreshold: 0.9, noneThreshold: 0.8, riskThreshold: 30, replyModel: 'haiku', voice: 'Friendly.', replyContext: '', delaySeconds: 120, cases: [],
      learning: true, learningSimilarity: 0.85, allowedLinkDomains: [], allowedPhoneNumbers: [],
    } })
    const [response] = await db.select().from(postResponses).where(and(eq(postResponses.channelId, own.channel.id), eq(postResponses.externalId, 'c1')))
    const text = 'Grazie mille!'
    const digest = replyDigest({ jobId: own.job.id, parentExternalId: 'c1', text })
    // A draft the automatic-send guards would otherwise accept: outcome `auto`, risk 7 under the threshold of 30, untouched text.
    const [draft] = await db.insert(inboundDrafts).values({ organizationId: org, channelId: own.channel.id, kind: 'comment', responseId: response!.id,
      inboundExternalId: 'c1', outcome: 'auto', reason: 'above_threshold', decisionThreshold: 0.9, noneThreshold: 0.8, riskLevel: 'low', riskScore: 7,
      riskProbabilities: { low: 0.88, medium: 0.1, high: 0.02 }, riskConfidence: 0.81, riskThreshold: 30, draftText: text, draftDigest: digest,
      settingsVersion: 1, outboxAt: now, createdAt: now }).returning()
    const replyId = randomUUID()
    const submission: ReplySubmission = { requestKey: replyRequestKey(org, replyId, 1, digest), replyId, revision: 1, digest, jobId: own.job.id,
      parentExternalId: 'c1', text, approvedByUserId: 'automation', approvedAt: now.toISOString(), sendAt: new Date(now.getTime() + minute).toISOString(),
      approvedVia: 'automation', draftId: draft!.id }
    await expect(submitReply(context, org, submission)).rejects.toMatchObject({ code: 'guard_person' })
    expect(await db.select().from(replies)).toHaveLength(0)

    // One already queued before this rule: the claim cancels it instead of sending it.
    await db.insert(replies).values({ organizationId: org, channelId: own.channel.id, jobId: own.job.id, requestKey: randomBytes(32).toString('hex'),
      replyId: randomUUID(), revision: 1, digest: randomBytes(32).toString('hex'), parentExternalId: 'c1', targetExternalId: 'c1', text,
      approvedByUserId: 'automation', approvedAt: now, approvedVia: 'automation', draftId: draft!.id,
      sendAt: new Date(now.getTime() + minute), notBefore: new Date(now.getTime() + minute) })
    advance(minute)
    expect(await runReplies(context)).toMatchObject({ sent: 0 })
    expect(youtube.replyCalls).toHaveLength(0)
    expect((await db.select().from(replies)).map(row => [row.state, row.errorCode])).toEqual([['cancelled', 'guard_person']])

    // A person's approval still goes out as before.
    const person = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: 'Grazie, lo diciamo!' }))
    advance(minute)
    expect(await runReplies(context)).toMatchObject({ sent: 1 })
    expect(youtube.replyCalls).toHaveLength(1)
    expect(await view(person.reply.requestKey)).toMatchObject({ state: 'sent' })
  })

  it('fails a YouTube reply as too_late when the next spaced slot falls past the last allowed start, instead of sending it at once', async () => {
    const own = await publishedPost(youtube)
    // A reply already sent at a moment that pushes the next slot past sendAt + replyLastStartMs (spacing is at most 20 minutes).
    const lastAt = new Date(now.getTime() + 60 * minute)
    await db.insert(replies).values({ organizationId: org, channelId: own.channel.id, jobId: own.job.id, requestKey: randomBytes(32).toString('hex'),
      replyId: randomUUID(), revision: 1, digest: randomBytes(32).toString('hex'), parentExternalId: 'c1', targetExternalId: 'c1', text: 'Prima risposta',
      approvedByUserId: 'user-1', approvedAt: now, sendAt: lastAt, notBefore: lastAt, state: 'sent' as const, attemptCount: 1, attemptedAt: lastAt })
    const next = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: 'Seconda risposta' }))
    advance(minute)
    await runReplies(context)
    expect(await view(next.reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'too_late', attemptCount: 0 })
    expect(youtube.replyCalls).toHaveLength(0)
  })

  it('deletes replies with the post\'s responses after 180 days and with a disabled channel, which waits for unsettled replies', async () => {
    const first = await publishedPost()
    const second = await publishedPost()
    await submitReply(context, org, replyFor(first.job.id, 'c1'))
    const queued = await submitReply(context, org, replyFor(second.job.id, 'c1'))
    advance(minute)
    await claimNextReply(context).then(claimed => claimed && executeReply(context, claimed))
    await expect(disableChannel(context, org, second.channel.id)).rejects.toMatchObject({ code: 'channel_busy' })
    await cancelReply(context, org, queued.reply.requestKey).catch(() => undefined)
    await runReplies(context)
    expect((await db.select().from(replies)).every(row => !['queued', 'sending', 'uncertain'].includes(row.state))).toBe(true)
    await disableChannel(context, org, second.channel.id)
    expect((await db.select().from(replies)).map(row => row.channelId)).toEqual([first.channel.id])

    await db.update(jobs).set({ publishAt: new Date(now.getTime() - 181 * 86_400_000) }).where(eq(jobs.id, first.job.id))
    // A reply settled within the last day stays until the dashboard can have read it.
    expect(await applyRetention(context)).toMatchObject({ replies: 0 })
    advance(25 * hour)
    await db.update(jobs).set({ publishAt: new Date(now.getTime() - 181 * 86_400_000) }).where(eq(jobs.id, first.job.id))
    expect(await applyRetention(context)).toMatchObject({ replies: 1 })
    expect(await db.select().from(replies)).toEqual([])
  })

  // Review N3.
  it('settles the replies still open when their post expires, says so, and deletes them a day later', async () => {
    const { job } = await publishedPost()
    const queued = await submitReply(context, org, replyFor(job.id, 'c1'))
    const lost = await submitReply(context, org, replyFor(job.id, 'c1-r1', { text: 'Alla prossima!' }))
    await db.update(replies).set({ state: 'uncertain', attemptCount: 1, attemptedAt: now, reconciling: true, errorCode: 'response_lost' })
      .where(eq(replies.requestKey, lost.reply.requestKey))
    await db.update(jobs).set({ publishAt: new Date(now.getTime() - 181 * 86_400_000) }).where(eq(jobs.id, job.id))
    expect(await applyRetention(context)).toMatchObject({ replies: 0 })
    expect(await view(queued.reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'expired' })
    expect(await view(lost.reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'expired', reconciling: false })
    expect(await db.select().from(events).where(eq(events.kind, 'reply.expired'))).toHaveLength(2)
    // Nothing goes out for an expired post, and nothing is looked for.
    advance(minute)
    expect(await runReplies(context)).toMatchObject({ sent: 0, reconciled: { checked: 0 } })
    advance(25 * hour)
    await db.update(jobs).set({ publishAt: new Date(now.getTime() - 181 * 86_400_000) }).where(eq(jobs.id, job.id))
    expect(await applyRetention(context)).toMatchObject({ replies: 2 })
    expect(meta.replyCalls).toEqual([])
  })

  // Review E1.
  it('refuses a submission that arrives more than five minutes after its send time, and still answers a key it has', async () => {
    const { job } = await publishedPost()
    const late = (minutes: number, input = replyFor(job.id, 'c1')) => ({ ...input, approvedAt: new Date(now.getTime() - (minutes + 1) * minute).toISOString(),
      sendAt: new Date(now.getTime() - minutes * minute).toISOString() })
    await expect(submitReply(context, org, late(50))).rejects.toMatchObject({ status: 409, code: 'too_late', detail: { maxLatenessMs: 5 * minute } })
    expect(await claimNextReply(context)).toBeNull()
    expect(await db.select().from(replies)).toEqual([])
    // Four minutes late is still taken.
    const recent = late(4)
    expect(await submitReply(context, org, recent)).toMatchObject({ created: true, reply: { state: 'queued' } })
    // A key the engine has, or cancelled first, is answered whatever the time: a lost answer must not become a refusal.
    advance(10 * minute)
    expect(await submitReply(context, org, recent)).toMatchObject({ created: false, reply: { state: 'queued' } })
    const cancelled = late(20)
    await cancelReply(context, org, cancelled.requestKey)
    expect(await submitReply(context, org, cancelled)).toMatchObject({ created: false, reply: { state: 'cancelled' } })
  })

  // Review E2.
  it('never settles a reply with the platform ID of another same-text reply in the thread: both wait for a person', async () => {
    const { job } = await publishedPost()
    const neverSent = replyFor(job.id, 'c1')
    await submitReply(context, org, neverSent)
    advance(10_000)
    // To a reply in the same thread: posted under c1 as well.
    const created = replyFor(job.id, 'c1-r1')
    await submitReply(context, org, created)
    let calls = 0
    meta.replyWith = async (input) => {
      calls++
      // First request: lost before Meta created anything. Second: created, but the answer is lost.
      if (calls === 2) meta.create(input)
      return { kind: 'uncertain', code: 'response_lost', detail: 'timeout' }
    }
    advance(minute - 10_000)
    await executeReply(context, (await claimNextReply(context))!)
    advance(10_000)
    await executeReply(context, (await claimNextReply(context))!)
    expect(meta.created).toHaveLength(1)
    advance(2 * minute)
    await reconcileDueReplies(context)
    const byKey = async (key: string) => (await db.select().from(replies).where(eq(replies.requestKey, key)))[0]!
    // Either may own the one reply Meta has: neither takes its ID, and the looks stop for a person.
    for (const key of [neverSent.requestKey, created.requestKey]) {
      expect(await byKey(key)).toMatchObject({ state: 'uncertain', platformReplyId: null, errorCode: 'ambiguous', reconciling: false })
      expect(await view(key)).toMatchObject({ notSentAllowed: true })
    }
    expect(await db.select().from(events).where(eq(events.kind, 'reply.reconciled.rival'))).toHaveLength(2)

    // One platform ID belongs to one reply on a channel: the database refuses a second holder.
    const second = await byKey(created.requestKey)
    await resolveReply(context, org, created.requestKey, 'sent')
    await db.update(replies).set({ platformReplyId: meta.created[0]!.id }).where(eq(replies.id, second.id))
    await expect(db.update(replies).set({ platformReplyId: meta.created[0]!.id }).where(eq(replies.requestKey, neverSent.requestKey))).rejects.toThrow()
    // A worker's answer naming an ID another reply holds is a conflict for a person, not a second holder.
    const third = await submitReply(context, org, replyFor(job.id, 'c1', { text: 'Terza' }))
    advance(minute)
    const claimed = (await claimNextReply(context))!
    await settleReply(context, claimed, { kind: 'sent', externalId: meta.created[0]!.id })
    expect(await view(third.reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'platform_id_conflict', platformReplyId: null, reconciling: false })
  })

  // Review E3.
  it('lets a person say a reply did not go out only after the 15-minute look, keeps looking, and lets a found reply override them', async () => {
    const { job } = await publishedPost()
    const input = replyFor(job.id, 'c1')
    await submitReply(context, org, input)
    advance(minute)
    const claimed = (await claimNextReply(context))!
    advance(6 * minute)
    await sweepReplies(context)
    expect(await view(input.requestKey)).toMatchObject({ state: 'uncertain', notSentAllowed: false, resolution: null })
    await expect(resolveReply(context, org, input.requestKey, 'not_sent')).rejects.toMatchObject({ status: 409, code: 'still_checking' })
    // The looks at 1 and 5 minutes find nothing; the 15-minute one is still to come.
    await reconcileDueReplies(context)
    await reconcileDueReplies(context)
    expect(meta.findCalls).toHaveLength(2)
    await expect(resolveReply(context, org, input.requestKey, 'not_sent')).rejects.toMatchObject({ code: 'still_checking' })
    now = new Date(claimed.attemptedAt.getTime() + 15 * minute)
    await reconcileDueReplies(context)
    expect(await view(input.requestKey)).toMatchObject({ state: 'uncertain', notSentAllowed: true, reconciling: true })
    expect((await resolveReply(context, org, input.requestKey, 'not_sent')).reply)
      .toMatchObject({ state: 'failed', errorCode: 'resolved_not_sent', resolution: 'not_sent', reconciling: true, notSentAllowed: false })
    // The stalled worker's request completes: the platform created the reply and said so. The proof wins, and the conflict stays on record.
    await settleReply(context, claimed, { kind: 'sent', externalId: 'reply-late' })
    expect(await view(input.requestKey)).toMatchObject({ state: 'sent', platformReplyId: 'reply-late', resolution: 'not_sent', settledBy: 'worker', reconciling: false })
    expect(await db.select().from(events).where(eq(events.kind, 'reply.resolution_overridden'))).toHaveLength(1)

    // Said not sent, then found by a later look: settled as sent, the person's answer kept.
    const other = replyFor(job.id, 'c1-r1', { text: 'Alla prossima!' })
    await submitReply(context, org, other)
    advance(minute)
    const lost = (await claimNextReply(context))!
    advance(6 * minute)
    await sweepReplies(context)
    for (const at of [6, 6, 15]) {
      now = new Date(lost.attemptedAt.getTime() + at * minute)
      await reconcileDueReplies(context)
    }
    await resolveReply(context, org, other.requestKey, 'not_sent')
    // The reply shows up under the comment only now (the platform was slow to list it).
    meta.create({ targetExternalId: 'c1', text: 'Alla prossima!' })
    now = new Date(lost.attemptedAt.getTime() + hour)
    await reconcileDueReplies(context)
    expect(await view(other.requestKey)).toMatchObject({ state: 'sent', settledBy: 'reconcile', resolution: 'not_sent', platformReplyId: meta.created.at(-1)!.id })
  })

  // Review E4 (a control: it held before the review, and must still hold with retries counted).
  it('holds the YouTube app cap and the channel hour cap under concurrent submissions', async () => {
    const otherOrg = `org-${randomUUID()}`
    const first = await publishedPost(youtube, { grantedScopes: [youtubeScope] })
    const second = await publishedPost(youtube, { grantedScopes: [youtubeScope], organizationId: otherOrg })
    const submissions = Array.from({ length: 30 }, (_, index) => index % 2
      ? submitReply(context, org, replyFor(first.job.id, 'c1', { text: `Grazie ${index}` }))
      : submitReply(context, otherOrg, replyFor(second.job.id, 'c1', { text: `Grazie ${index}`, organizationId: otherOrg })))
    expect((await Promise.allSettled(submissions)).filter(result => result.status === 'fulfilled')).toHaveLength(20)
    const metaPost = await publishedPost(meta)
    const burst = await Promise.allSettled(Array.from({ length: 40 }, (_, index) => submitReply(context, org, replyFor(metaPost.job.id, 'c1', { text: `Ciao ${index}` }))))
    expect(burst.filter(result => result.status === 'fulfilled')).toHaveLength(30)
  })

  // Review N5.
  it('counts every YouTube insert that may reach Google against the day\'s 20, retries included', async () => {
    const own = await publishedPost(youtube)
    // Eighteen earlier today (Pacific) on two other channels of the same project, under each channel's own cap of ten.
    const spares = [await connect(youtube), await connect(youtube)]
    await db.insert(replies).values(Array.from({ length: 18 }, (_, index) => {
      const sendAt = new Date(now.getTime() - 3 * hour)
      return { organizationId: org, channelId: spares[index < 10 ? 0 : 1]!.id, jobId: own.job.id, requestKey: randomBytes(32).toString('hex'), replyId: randomUUID(), revision: 1,
        digest: randomBytes(32).toString('hex'), parentExternalId: 'c1', targetExternalId: 'c1', text: `Grazie ${index}`, approvedByUserId: 'user-1', approvedAt: sendAt,
        sendAt, notBefore: sendAt, state: 'sent' as const, attemptCount: 1 }
    }))
    youtube.replyWith = async () => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'HTTP 429' })
    const nineteenth = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: 'Diciannove' }))
    const twentieth = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: 'Venti' }))
    await expect(submitReply(context, org, replyFor(own.job.id, 'c1'))).rejects.toMatchObject({ code: 'daily_limit' })
    advance(minute)
    await runReplies(context)
    expect(youtube.replyCalls).toHaveLength(1)
    // The second waits for the channel's spacing (R051, 5-20 minutes), then goes out.
    advance(25 * minute)
    await runReplies(context)
    expect(youtube.replyCalls).toHaveLength(2)
    // Each retry would be a 21st insert today: neither is tried again.
    advance(2 * minute)
    await runReplies(context)
    expect(youtube.replyCalls).toHaveLength(2)
    for (const reply of [nineteenth, twentieth]) {
      expect(await view(reply.reply.requestKey)).toMatchObject({ state: 'failed', errorCode: 'daily_limit', attemptCount: 1 })
    }
  })

  // I3, I4: a reply never waits for the share to start over. Its refusal is one of the three tries, with the usual backoff, whatever the
  // database says of the reset (ahead, passed, or a duration gone stale across midnight), so no number of refusals outlasts the tries.
  it('counts each refusal by the YouTube share as a try with the usual backoff, whatever the reset, and ends the reply with its tries', async () => {
    const own = await publishedPost(youtube)
    const row = async (requestKey: string) => (await db.select().from(replies).where(eq(replies.requestKey, requestKey)))[0]!
    for (const retryInMs of [20 * minute, -5_000, 90_000]) {
      advance(25 * minute)
      youtube.replyCalls = []
      youtube.replyWith = async () => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'share used up', heldBack: true,
        retryAt: new Date(now.getTime() + retryInMs), retryInMs })
      const { reply } = await submitReply(context, org, replyFor(own.job.id, 'c1', { text: `Grazie ${retryInMs}` }))
      advance(minute)
      await runReplies(context)
      // Not again in the same pass, nor before its backoff.
      expect(youtube.replyCalls, String(retryInMs)).toHaveLength(1)
      expect(await row(reply.requestKey), String(retryInMs)).toMatchObject({ state: 'queued', errorCode: 'rate_limited', attemptCount: 1,
        notBefore: new Date(now.getTime() + replyRetryDelayMs(1)) })
      for (let pass = 0; pass < 10; pass++) {
        advance(minute)
        await runReplies(context)
      }
      expect(youtube.replyCalls, String(retryInMs)).toHaveLength(maxReplyAttempts)
      expect(await row(reply.requestKey), String(retryInMs)).toMatchObject({ state: 'failed', errorCode: 'rate_limited', attemptCount: maxReplyAttempts })
    }
  })

  describe('in private', () => {
    const privately = (jobId: string, parentExternalId: string, options: { text?: string } = {}): ReplySubmission => {
      const base = replyFor(jobId, parentExternalId, options)
      const digest = replyDigest({ ...base, private: true })
      return { ...base, private: true, digest, requestKey: replyRequestKey(org, base.replyId, base.revision, digest) }
    }
    let sentPrivately: PrivateReplyInput[]
    let answer: (input: PrivateReplyInput) => Promise<ReplyOutcome>
    beforeEach(() => {
      sentPrivately = []
      answer = async () => ({ kind: 'sent', externalId: `mid-${sentPrivately.length}` })
      Object.assign(meta, {
        messageRules: () => ({ platform: 'messenger', permission: 'pages_messaging', maxLength: 30, unit: 'characters', privateReplyDays: 7 }),
        sendMessage: async () => { throw new Error('no direct message here') },
        replyPrivately: async (_app: unknown, input: PrivateReplyInput) => { sentPrivately.push(input); return answer(input) },
      })
    })
    /** The channel's conversations read at `now`, with the messages the brand sent. */
    async function conversationsRead(channelId: string, sent: Array<{ id: string, text: string }>) {
      await db.insert(conversationChecks).values({ channelId, organizationId: org, nextCheckAt: now, checkedAt: now })
        .onConflictDoUpdate({ target: conversationChecks.channelId, set: { checkedAt: now, lastError: null } })
      const [conversation] = await db.insert(conversations).values({ organizationId: org, channelId, platform: 'messenger', externalId: `t-${randomUUID()}`, updatedTime: now, lastMessageAt: now }).returning()
      if (sent.length) {
        await db.insert(directMessages).values(sent.map(message => ({ organizationId: org, channelId, conversationId: conversation!.id, externalId: message.id, direction: 'out' as const,
          text: message.text, sentAt: now, firstSeenAt: now })))
      }
      return conversation!.id
    }

    it('sends one direct message for a comment, beside the reply under it, and links its conversation', async () => {
      const { job, channel } = await publishedPost()
      expect((await listChannels(context, org))[0]!.privateReplies).toEqual({ maxLength: 30, unit: 'characters', withinDays: 7 })
      await createWebhook(context, org, { url: 'https://hooks.example.com/x', eventTypes: ['reply.sent'], channelIds: null, description: null })
      const input = privately(job.id, 'c1-r1')
      expect(input.digest).toBe(createHash('sha256').update(JSON.stringify(['social-reply-private-v1', job.id, 'c1-r1', 'Grazie mille!'])).digest('hex'))
      const { reply } = await submitReply(context, org, input)
      // Addressed by the comment itself, never by its thread.
      expect(reply).toMatchObject({ state: 'queued', private: true, parentExternalId: 'c1-r1', targetExternalId: 'c1-r1', conversationId: null })
      expect(await submitReply(context, org, input)).toMatchObject({ created: false })
      await expect(submitReply(context, org, { ...input, private: undefined })).rejects.toMatchObject({ code: 'digest_mismatch' })
      await expect(submitReply(context, org, privately(job.id, 'c1-r1', { text: 'Ancora' }))).rejects.toMatchObject({ code: 'already_replied_privately' })
      const open = await submitReply(context, org, replyFor(job.id, 'c1-r1', { text: 'Le abbiamo scritto' }))
      advance(minute)
      expect(await runReplies(context)).toMatchObject({ sent: 2 })
      expect(sentPrivately).toEqual([expect.objectContaining({ commentExternalId: 'c1-r1', text: 'Grazie mille!' })])
      expect(meta.replyCalls).toHaveLength(1)
      // A receiver can tell a direct message from an answer under the comment.
      const told = new Map((await db.select().from(webhookDeliveries)).map(row => [row.payload.data.requestKey, row.payload.data]))
      expect(told.get(input.requestKey)).toMatchObject({ private: true, platformReplyId: 'mid-1' })
      expect(told.get(open.reply.requestKey)).not.toHaveProperty('private')
      expect(await view(open.reply.requestKey)).toMatchObject({ state: 'sent', private: false, conversationId: null })
      expect(await view(input.requestKey)).toMatchObject({ state: 'sent', platformReplyId: 'mid-1', conversationId: null, responseId: null })
      const conversation = await conversationsRead(channel.id, [{ id: 'mid-1', text: 'Grazie mille!' }])
      expect(await view(input.requestKey)).toMatchObject({ conversationId: conversation, responseId: null })
      await expect(submitReply(context, org, privately(job.id, 'c1-r1', { text: 'Ancora' }))).rejects.toMatchObject({ code: 'already_replied_privately' })
      await expect(deleteSentReply(context, org, input.requestKey, { byUserId: 'user-1' })).rejects.toMatchObject({ code: 'not_supported' })
      expect(meta.deleteCalls).toEqual([])
    })

    it('refuses what the platform would: a long text, the brand\'s own comment, one older than a week, a channel without messages', async () => {
      const { job, channel } = await publishedPost()
      await expect(submitReply(context, org, privately(job.id, 'c1', { text: 'x'.repeat(31) }))).rejects.toMatchObject({ status: 400, code: 'text_too_long' })
      expect(replySubmissionSchema.safeParse({ ...privately(job.id, 'c1'), approvedVia: 'automation', draftId: randomUUID() }).success).toBe(false)
      await db.update(postResponses).set({ fromChannel: true }).where(eq(postResponses.externalId, 'c1-r1'))
      await expect(submitReply(context, org, privately(job.id, 'c1-r1'))).rejects.toMatchObject({ code: 'own_comment' })
      await db.update(postResponses).set({ publishedAt: new Date(now.getTime() - 7 * 24 * hour) }).where(eq(postResponses.externalId, 'c1'))
      await expect(submitReply(context, org, privately(job.id, 'c1'))).rejects.toMatchObject({ code: 'comment_too_old' })
      await db.update(channels).set({ refusedScopes: ['pages_messaging'] }).where(eq(channels.id, channel.id))
      await expect(submitReply(context, org, privately(job.id, 'c1'))).rejects.toMatchObject({ code: 'missing_permission' })
      expect((await listChannels(context, org))[0]).toMatchObject({ privateReplies: null, replies: { available: true } })
      expect(await db.select().from(replies)).toEqual([])
    })

    it('looks for an uncertain one among the messages the channel reads, and never sends it again', async () => {
      const { job, channel } = await publishedPost()
      answer = async () => ({ kind: 'uncertain', code: 'response_lost', detail: 'lost' })
      const { reply } = await submitReply(context, org, privately(job.id, 'c1'))
      advance(minute)
      await runReplies(context)
      expect(await view(reply.requestKey)).toMatchObject({ state: 'uncertain', reconciling: true })
      // Conversations not read since: no look counts, however many pass.
      for (let pass = 0; pass < 5; pass++) { advance(3 * minute); await runReplies(context) }
      const [waiting] = await db.select().from(replies)
      expect(waiting).toMatchObject({ reconcileCount: 0, reconcileMisses: 0, reconciling: true })
      await conversationsRead(channel.id, [{ id: 'mid-other', text: 'Altro' }])
      advance(3 * minute)
      await runReplies(context)
      expect((await db.select().from(replies))[0]).toMatchObject({ reconcileCount: 1, reconcileMisses: 1 })
      const conversation = await conversationsRead(channel.id, [{ id: 'mid-9', text: 'Grazie  mille!' }])
      advance(hour)
      await runReplies(context)
      expect(await view(reply.requestKey)).toMatchObject({ state: 'sent', platformReplyId: 'mid-9', settledBy: 'reconcile', conversationId: conversation })
      expect(sentPrivately).toHaveLength(1)
      expect(meta.findCalls).toEqual([])
    })

    it('leaves it to a person when another with the same text may own the message', async () => {
      const { job, channel } = await publishedPost()
      answer = async () => ({ kind: 'uncertain', code: 'response_lost', detail: 'lost' })
      const first = await submitReply(context, org, privately(job.id, 'c1'))
      const second = await submitReply(context, org, privately(job.id, 'c1-r1'))
      advance(minute)
      await runReplies(context)
      advance(minute)
      await conversationsRead(channel.id, [{ id: 'mid-1', text: 'Grazie mille!' }])
      await runReplies(context)
      for (const { reply } of [first, second]) expect(await view(reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'ambiguous', reconciling: false, notSentAllowed: true })
    })

    it('is not taken for a chat message with the same words the platform did not confirm', async () => {
      const { job, channel } = await publishedPost()
      const { reply } = await submitReply(context, org, privately(job.id, 'c1'))
      advance(minute)
      await runReplies(context)
      const conversationId = await conversationsRead(channel.id, [{ id: 'mid-1', text: 'Grazie mille!' }])
      const looks: FindMessageInput[] = []
      Object.assign(meta, { findMessage: async (_app: unknown, input: FindMessageInput) => { looks.push(input); return { kind: 'found', externalId: 'mid-2' } } })
      const uncertain = async (requestKey: string) => (await db.insert(outgoingMessages).values({ organizationId: org, channelId: channel.id, conversationId, requestKey: requestKey.repeat(64),
        messageId: randomUUID(), revision: 1, digest: 'd'.repeat(64), text: 'Grazie mille!', approvedByUserId: 'user-1', approvedAt: now, sendAt: now, state: 'uncertain', reconciling: true,
        notBefore: now, attemptCount: 1, attemptedAt: now }).returning())[0]!
      const stored = async (id: string) => (await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, id)))[0]!
      // The private reply's own message is known: the look leaves it out.
      const message = await uncertain('a')
      await reconcileDueMessages(context)
      expect(looks[0]!.excludeExternalIds).toEqual(['mid-1'])
      expect(await stored(message.id)).toMatchObject({ state: 'sent', platformMessageId: 'mid-2' })
      // Not known: a match may be either one's, and a person says which.
      await db.update(replies).set({ state: 'uncertain', platformReplyId: null, reconciling: true, notBefore: new Date(now.getTime() + hour) }).where(eq(replies.requestKey, reply.requestKey))
      Object.assign(meta, { findMessage: async () => ({ kind: 'found', externalId: 'mid-3' }) })
      const second = await uncertain('b')
      await reconcileDueMessages(context)
      expect(await stored(second.id)).toMatchObject({ state: 'uncertain', errorCode: 'ambiguous', platformMessageId: null })
    })
  })

  // B4, I2 and I1.
  describe('near its deadline (sendAt + 1h)', () => {
    const row = async (requestKey: string) => (await db.select().from(replies).where(eq(replies.requestKey, requestKey)))[0]!
    /** A reply on the post to send now, approved a minute ago. */
    const submitted = async (jobId: string, text: string) => (await submitReply(context, org, { ...replyFor(jobId, 'c1', { text }),
      approvedAt: new Date(now.getTime() - minute).toISOString(), sendAt: now.toISOString() })).reply
    const refused = async (): Promise<ReplyOutcome> => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'HTTP 429' })

    // Test 1 (I2, I1).
    it('retries a reply Google refused at 58m59s inside the deadline, and sends it once Google takes replies again at 59m10s', async () => {
      const own = await publishedPost(youtube)
      const reply = await submitted(own.job.id, 'Grazie')
      const sendAt = (await row(reply.requestKey)).sendAt
      const recovers = sendAt.getTime() + 59 * minute + 10_000
      youtube.replyWith = async input => now.getTime() < recovers ? refused() : { kind: 'sent', externalId: youtube.create(input).id }
      now = new Date(sendAt.getTime() + 58 * minute + 59_000)
      await runReplies(context)
      expect(youtube.replyCalls).toHaveLength(1)
      // The backoff (59m59s) would leave a claim a pass later no time: queued for the last start, 15 s inside the deadline, counted.
      const queued = await row(reply.requestKey)
      expect(queued).toMatchObject({ state: 'queued', errorCode: 'rate_limited', attemptCount: 1, notBefore: new Date(sendAt.getTime() + replyLastStartMs) })
      expect(queued.notBefore.getTime()).toBeGreaterThan(recovers)
      expect(queued.notBefore.getTime()).toBeLessThan(sendAt.getTime() + maxReplyLatenessMs)
      now = queued.notBefore
      await runReplies(context)
      expect(youtube.replyCalls).toHaveLength(2)
      expect(await row(reply.requestKey)).toMatchObject({ state: 'sent', attemptCount: 2 })
    })

    // Test 2 (I2, I4).
    it('queues a reply refused after its last start again at once while a claim still fits before the deadline; Google\'s refusals use up its tries', async () => {
      const own = await publishedPost(youtube)
      const shareRefused = async (): Promise<ReplyOutcome> => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'share used up', heldBack: true,
        retryAt: new Date(now.getTime() + 3 * hour), retryInMs: 3 * hour })
      // Refused by Google or by the share at 58m59s (queued for the last start), and again at 59m46s, after it: a claim at 59m50s still passes
      // the deadline check, so the reply is queued at once, not ended as too_late, and that claim sends it.
      for (const refusal of [refused, shareRefused]) {
        const last = await submitted(own.job.id, `Grazie ${youtube.replyCalls.length}`)
        const sendAt = (await row(last.requestKey)).sendAt
        youtube.replyWith = refusal
        now = new Date(sendAt.getTime() + 58 * minute + 59_000)
        await executeReply(context, (await claimNextReply(context))!)
        now = new Date(sendAt.getTime() + 59 * minute + 46_000)
        await executeReply(context, (await claimNextReply(context))!)
        expect(await row(last.requestKey)).toMatchObject({ state: 'queued', errorCode: 'rate_limited', attemptCount: 2, notBefore: now })
        youtube.replyWith = async input => ({ kind: 'sent', externalId: youtube.create(input).id })
        now = new Date(sendAt.getTime() + 59 * minute + 50_000)
        await runReplies(context)
        expect(await row(last.requestKey)).toMatchObject({ state: 'sent', attemptCount: 3 })
      }

      // A refusal whose answer comes after the deadline ends as too_late, with a try left: the same comparison the claim makes.
      const slow = await submitted(own.job.id, 'Grazie tardi')
      let sendAt = (await row(slow.requestKey)).sendAt
      youtube.replyWith = async () => {
        now = new Date(sendAt.getTime() + maxReplyLatenessMs)
        return refused()
      }
      now = new Date(sendAt.getTime() + 59 * minute + 55_000)
      await runReplies(context)
      expect(await row(slow.requestKey)).toMatchObject({ state: 'failed', errorCode: 'too_late', attemptCount: 1 })

      // Refused at 58m, at 59m and at the last start: the third refusal uses up its tries (Google's refusals count), with Google's code.
      youtube.replyWith = refused
      const earlier = await submitted(own.job.id, 'Grazie ancora')
      sendAt = (await row(earlier.requestKey)).sendAt
      now = new Date(sendAt.getTime() + 58 * minute)
      await runReplies(context)
      now = new Date(sendAt.getTime() + 59 * minute)
      await runReplies(context)
      expect(await row(earlier.requestKey)).toMatchObject({ state: 'queued', errorCode: 'rate_limited', attemptCount: 2,
        notBefore: new Date(sendAt.getTime() + replyLastStartMs) })
      const calls = youtube.replyCalls.length
      now = new Date(sendAt.getTime() + replyLastStartMs)
      await runReplies(context)
      expect(youtube.replyCalls).toHaveLength(calls + 1)
      expect(await row(earlier.requestKey)).toMatchObject({ state: 'failed', errorCode: 'rate_limited', attemptCount: 3 })
    })

    /** YouTube's own adapter behind the fake, on a fetch and a quota reservation the test gives. */
    const google = (fetcher: (input: URL | string | Request, init?: RequestInit) => Promise<Response>, reserve?: ReserveUnits) => {
      const adapter = new YoutubeAdapter({ fetch: fetcher as typeof fetch, reserve: reserve ?? (async () => granted()) })
      youtube.replyWith = input => adapter.reply(null, input)
    }
    const createdComment = () => Response.json({ id: 'Ug1.reply', snippet: { textDisplay: 'Grazie', publishedAt: now.toISOString() } })

    // I1: the adapter reads the time left by the engine's clock after its quota reservation, with nothing awaited before the request.
    it('sends nothing when the YouTube quota reservation returns after the deadline, gives the units back, and ends the reply as too_late', async () => {
      const own = await publishedPost(youtube)
      const late = await submitted(own.job.id, 'Grazie')
      const sendAt = (await row(late.requestKey)).sendAt
      const sent: string[] = []
      const refunded: number[] = []
      // Claimed at its last start, 59m45s; the reservation takes 20 s and commits at 60m05s.
      google(async input => {
        sent.push(String(input))
        return createdComment()
      }, async units => {
        advance(20_000)
        return granted({ onRefund: () => refunded.push(units) })
      })
      now = new Date(sendAt.getTime() + replyLastStartMs)
      await runReplies(context)
      expect(sent).toEqual([])
      expect(refunded).toEqual([50])
      expect(await row(late.requestKey)).toMatchObject({ state: 'failed', errorCode: 'too_late', attemptCount: 1 })
    })

    // I1: a request in flight is abandoned by the deadline, by the engine's clock; it may have arrived, so it is looked for.
    it('gives a YouTube reply request started at 59m45s until 60m00s, not 30 s, and leaves one cut short uncertain', async () => {
      const own = await publishedPost(youtube)
      const reply = await submitted(own.job.id, 'Grazie')
      const sendAt = (await row(reply.requestKey)).sendAt
      const timeouts = vi.spyOn(AbortSignal, 'timeout')
      try {
        google(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') })
        now = new Date(sendAt.getTime() + replyLastStartMs)
        await runReplies(context)
        expect(timeouts.mock.calls).toEqual([[maxReplyLatenessMs - replyLastStartMs]])
        expect(await row(reply.requestKey)).toMatchObject({ state: 'uncertain', errorCode: 'response_lost', reconciling: true, attemptCount: 1 })
      } finally {
        timeouts.mockRestore()
      }
    })

    // Reviews at d5fad86 and 02f051f: the POST may have reached Google, so it is never sent again, only looked for.
    it('leaves a YouTube reply whose insert failed in the network uncertain for the looks, a refused connection or failed lookup included', async () => {
      const own = await publishedPost(youtube)
      const fetchFailed = (code: string) => async (): Promise<Response> => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code, syscall: 'connect' }) })
      }
      for (const code of ['EHOSTUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
        const reply = await submitted(own.job.id, `Grazie ${code}`)
        google(fetchFailed(code))
        await runReplies(context)
        expect(await row(reply.requestKey), code).toMatchObject({ state: 'uncertain', errorCode: 'response_lost', reconciling: true, attemptCount: 1 })
        advance(25 * minute)
      }
    })

    // I1.
    it('sends nothing once the deadline has passed between the claim and the request, and ends the reply as too_late', async () => {
      const { job } = await publishedPost()
      const late = await submitted(job.id, 'Grazie')
      await db.update(replies).set({ targetResolved: false }).where(eq(replies.requestKey, late.requestKey))
      const sendAt = (await row(late.requestKey)).sendAt
      // Claimed at its last start; reading the thread first takes 30 s, past the deadline.
      meta.replyTarget = async (_app: unknown, input: ReplyTargetInput) => {
        meta.targetCalls.push(input)
        advance(30_000)
        return { kind: 'top', externalId: input.commentExternalId }
      }
      now = new Date(sendAt.getTime() + replyLastStartMs)
      await runReplies(context)
      expect(meta.targetCalls).toHaveLength(1)
      expect(meta.replyCalls).toHaveLength(0)
      expect(await row(late.requestKey)).toMatchObject({ state: 'failed', errorCode: 'too_late', attemptCount: 1 })
    })
  })

  // Review N4.
  it('charges every page a look reads, and leaves a platform out of its daily share without holding up the others', async () => {
    const tube = await publishedPost(youtube)
    const page = await publishedPost(meta)
    const uncertain = async (jobId: string, text: string) => {
      const { reply } = await submitReply(context, org, replyFor(jobId, 'c1', { text }))
      await db.update(replies).set({ state: 'uncertain', attemptCount: 1, attemptedAt: now, reconciling: true, notBefore: now, errorCode: 'response_lost' })
        .where(eq(replies.requestKey, reply.requestKey))
    }
    // Six YouTube replies are due before the Facebook one.
    for (let index = 0; index < 6; index++) await uncertain(tube.job.id, `Video ${index}`)
    advance(minute)
    await uncertain(page.job.id, 'Pagina')
    advance(minute)
    meta.findPages = 3
    const budget = new CallBudget(1, 3, () => now.getTime(), { youtube: { hasUnitLeft: async () => false, usedUp: async () => 'all' } })
    await reconcileDueReplies(context, budget)
    expect(youtube.findCalls).toHaveLength(0)
    expect(meta.findCalls).toHaveLength(1)
    // One token for the look and one for each further page: the minute's three are spent.
    expect(budget.take({ providerAppId: 'meta-agency' })).toBe(false)
  })

  // Review N10.
  it('reads a Facebook thread older than the stored responses up to its top-level comment before sending', async () => {
    const { job, channel } = await publishedPost()
    // The collector kept a reply whose parent is older than the newest few hundred responses.
    await db.insert(postResponses).values({ organizationId: org, channelId: channel.id, jobId: job.id, externalId: 'c9-r2', parentExternalId: 'c9-r1',
      authorName: 'Anna', authorHandle: null, text: 'Anche io!', likeCount: 0, replyCount: null, publishedAt: now, firstSeenAt: now, updatedAt: now, url: null, fromChannel: false })
    meta.threadParents = { 'c9-r1': 'c9' }
    const { reply } = await submitReply(context, org, replyFor(job.id, 'c9-r2'))
    expect(reply).toMatchObject({ parentExternalId: 'c9-r2', targetExternalId: 'c9-r1' })
    advance(minute)
    await runReplies(context)
    expect(meta.targetCalls).toEqual([expect.objectContaining({ commentExternalId: 'c9-r1' })])
    expect(meta.replyCalls).toEqual([expect.objectContaining({ targetExternalId: 'c9' })])
    expect(await view(reply.requestKey)).toMatchObject({ state: 'sent', targetExternalId: 'c9' })
    // Where replies nest one level (YouTube), a parent older than the stored responses is the top: nothing to read.
    const tube = await publishedPost(youtube)
    await db.insert(postResponses).values({ organizationId: org, channelId: tube.channel.id, jobId: tube.job.id, externalId: 'v9.r2', parentExternalId: 'v9',
      authorName: 'Anna', authorHandle: null, text: 'Anche io!', likeCount: 0, replyCount: null, publishedAt: now, firstSeenAt: now, updatedAt: now, url: null, fromChannel: false })
    const { reply: video } = await submitReply(context, org, replyFor(tube.job.id, 'v9.r2'))
    advance(minute)
    await runReplies(context)
    expect(youtube.targetCalls).toEqual([])
    expect(await view(video.requestKey)).toMatchObject({ state: 'sent', targetExternalId: 'v9' })
  })

  // Review N13.
  it('leaves unknown whether the brand wrote a response its reader did not say, until it is read again', async () => {
    const { job } = await publishedPost()
    const { responses } = await readResponses(context, org, { jobIds: [job.id], limit: 50 })
    expect(responses.find(value => value.externalId === 'c1')).toMatchObject({ fromChannel: false })
    // As stored before the engine told the brand's comments apart.
    await db.update(postResponses).set({ fromChannel: null }).where(eq(postResponses.externalId, 'c1'))
    expect((await readResponses(context, org, { jobIds: [job.id], limit: 50 })).responses.find(value => value.externalId === 'c1')).toMatchObject({ fromChannel: null })
    meta.comments = [...meta.comments, { ...comment('c2'), fromChannel: undefined }]
    advance(3 * minute)
    await collectDueResponses(context)
    const read = (await readResponses(context, org, { jobIds: [job.id], limit: 50 })).responses
    expect(read.find(value => value.externalId === 'c1')).toMatchObject({ fromChannel: false })
    expect(read.find(value => value.externalId === 'c2')).toMatchObject({ fromChannel: null })
  })

  // Review N14.
  it('pins a provider app\'s scopes without the reply-only ones until its consent screen grants them, and unpins them', async () => {
    expect(await providerScopes(db, 'google-agency')).toMatchObject({ platform: 'youtube', pinned: false, scopes: expect.arrayContaining([youtubeScope]) })
    expect(await pinProviderScopes(db, 'google-agency', ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly']))
      .toEqual({ platform: 'youtube', pinned: true, scopes: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'] })
    const [pinned] = await db.select().from(providerApps).where(eq(providerApps.id, 'google-agency'))
    expect(pinned!.settings.scopes).not.toContain(youtubeScope)
    expect(await pinProviderScopes(db, 'google-agency', null)).toMatchObject({ pinned: false, scopes: expect.arrayContaining([youtubeScope]) })
    expect((await db.select().from(providerApps).where(eq(providerApps.id, 'google-agency')))[0]!.settings).not.toHaveProperty('scopes')
    await expect(providerScopes(db, 'nope')).rejects.toMatchObject({ status: 404 })
  })

  it('serves the contract over HTTP and keeps tenants apart', async () => {
    const { job, channel } = await publishedPost()
    const token = 's'.repeat(48)
    const server = createServer(toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = async (path: string, init: RequestInit = {}) => {
      const result = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })
      return { status: result.status, body: await result.json() as Record<string, unknown> }
    }
    try {
      expect((await call(`/v1/tenants/${org}/channels`)).body).toMatchObject({ channels: [{ id: channel.id, replies: { available: true, maxLength: 50 } }] })
      const input = replyFor(job.id, 'c1')
      const created = await call(`/v1/tenants/${org}/replies`, { method: 'POST', body: JSON.stringify(input) })
      expect(created).toMatchObject({ status: 201, body: { reply: { requestKey: input.requestKey, state: 'queued' } } })
      expect(await call(`/v1/tenants/${org}/replies`, { method: 'POST', body: JSON.stringify(input) })).toMatchObject({ status: 200 })
      expect(await call(`/v1/tenants/${org}/replies?requestKeys=${input.requestKey}`)).toMatchObject({ status: 200, body: { replies: [{ requestKey: input.requestKey }] } })
      expect(await call(`/v1/tenants/other-org/replies?requestKeys=${input.requestKey}`)).toEqual({ status: 200, body: { replies: [] } })
      expect((await call(`/v1/tenants/other-org/replies/${input.requestKey}/cancel`, { method: 'POST' })).status).toBe(404)
      expect(await call(`/v1/tenants/${org}/replies/${input.requestKey}/resolve`, { method: 'POST', body: JSON.stringify({ outcome: 'sent' }) }))
        .toMatchObject({ status: 409, body: { error: 'not_uncertain' } })
      expect(await call(`/v1/tenants/${org}/replies/${input.requestKey}/cancel`, { method: 'POST' })).toMatchObject({ status: 200, body: { reply: { state: 'cancelled' } } })
      expect((await call(`/v1/tenants/${org}/replies?requestKeys=nope`)).status).toBe(400)
      expect((await call(`/v1/tenants/${org}/replies`, { method: 'POST', body: JSON.stringify({ ...input, extra: true }) })).status).toBe(400)
      await setPublishing(context, org, false, [channel.id])
      expect(await call(`/v1/tenants/${org}/replies`, { method: 'POST', body: JSON.stringify(replyFor(job.id, 'c1')) })).toMatchObject({ status: 409, body: { error: 'paused' } })
      await db.update(channels).set({ grantedScopes: [] }).where(eq(channels.id, channel.id))
      await setPublishing(context, org, false, [])
      expect(await call(`/v1/tenants/${org}/replies`, { method: 'POST', body: JSON.stringify(replyFor(job.id, 'c1')) }))
        .toMatchObject({ status: 409, body: { error: 'missing_permission', detail: { permission: 'pages_manage_engagement' } } })
      const responses = await call(`/v1/tenants/${org}/responses?jobIds=${job.id}`)
      expect(responses.body.responses).toEqual(expect.arrayContaining([expect.objectContaining({ externalId: 'c1', fromChannel: false, replyId: null })]))
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('hides a comment and shows it again, and keeps that through later reads', async () => {
    const { channel } = await publishedPost()
    const stored = async () => (await readResponses(context, org, { limit: 50 })).responses.find(response => response.externalId === 'c1')!
    const { id } = await stored()
    expect((await stored()).hidden).toBe(false)
    expect((await listChannels(context, org))[0]).toMatchObject({ hidesComments: true })

    // A pause stops what goes out, not the clearing of abuse.
    await setPublishing(context, org, true, [])
    expect(await setCommentHidden(context, org, id, { hidden: true, byUserId: 'user-1' })).toEqual({ response: { id, hidden: true } })
    expect(meta.hideCalls[0]).toMatchObject({ commentExternalId: 'c1', hidden: true, token: 'token-secret', channel: { id: channel.id } })
    advance(hour)
    meta.comments = [comment('c1', { likeCount: 3 })]
    await collectDueResponses(context)
    expect(await stored()).toMatchObject({ hidden: true, likeCount: 3 })
    expect(await setCommentHidden(context, org, id, { hidden: false, byUserId: 'user-1' })).toEqual({ response: { id, hidden: false } })
    expect((await stored()).hidden).toBe(false)
    const logged = (await db.select().from(events)).filter(event => event.kind.startsWith('comment.'))
    expect(logged.map(event => event.kind).sort()).toEqual(['comment.hidden', 'comment.shown'])
    expect(JSON.stringify(logged)).not.toContain('text c1')
  })

  it('likes a comment once asked, takes the like back during a pause, and says so only when the platform did it', async () => {
    const { channel } = await publishedPost()
    meta.comments.push(comment('mine', { fromChannel: true }))
    advance(hour)
    await collectDueResponses(context)
    const stored = async (externalId = 'c1') => (await readResponses(context, org, { limit: 50 })).responses.find(response => response.externalId === externalId)!
    const { id, liked } = await stored()
    expect(liked).toBe(false)
    const like = (value: boolean, responseId = id, organizationId = org) => setCommentLiked(context, organizationId, responseId, { liked: value, byUserId: 'user-1' })
    // The platform's adapter says for which kinds.
    expect((await listChannels(context, org))[0]).toMatchObject({ likesComments: false })
    expect((await listChannels(context, org))[0]).not.toHaveProperty('likesPermission')
    await expect(like(true)).rejects.toMatchObject({ code: 'not_supported' })
    meta.likesComments = () => true
    expect((await listChannels(context, org))[0]).toMatchObject({ likesComments: true })

    expect(await like(true)).toEqual({ response: { id, liked: true } })
    expect(meta.likeCalls).toMatchObject([{ commentExternalId: 'c1', liked: true, token: 'token-secret', channel: { id: channel.id } }])
    expect((await stored()).liked).toBe(true)
    await expect(like(true, (await stored('mine')).id)).rejects.toMatchObject({ code: 'own_comment' })
    await expect(like(true, id, 'other-org')).rejects.toMatchObject({ status: 404 })
    await setPublishing(context, org, true, [])
    await expect(like(true)).rejects.toMatchObject({ status: 409, code: 'paused' })
    meta.likeWith = async () => ({ kind: 'failed', retryable: true, code: 'platform_error', detail: 'lost' })
    await expect(like(false)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    expect((await stored()).liked).toBe(true)
    meta.likeWith = async () => ({ kind: 'done' })
    expect(await like(false)).toEqual({ response: { id, liked: false } })
    expect((await stored()).liked).toBe(false)
    const logged = (await db.select().from(events)).filter(event => event.kind.startsWith('comment.'))
    expect(logged.map(event => event.kind).sort()).toEqual(['comment.liked', 'comment.unliked'])
    expect(JSON.stringify(logged)).not.toContain('text c1')
  })

  it('offers a like with a permission of its own only once it is granted, and a refusal of it leaves replies alone', async () => {
    const { channel } = await publishedPost()
    advance(hour)
    await collectDueResponses(context)
    const { id } = (await readResponses(context, org, { limit: 50 })).responses.find(response => response.externalId === 'c1')!
    const like = () => setCommentLiked(context, org, id, { liked: true, byUserId: 'user-1' })
    const view = async () => (await listChannels(context, org))[0]
    const grant = (scopes: string[] | null) => db.update(channels).set({ grantedScopes: scopes, refusedScopes: [] }).where(eq(channels.id, channel.id))
    const replying = meta.replyRules().permission
    meta.likesComments = () => true
    Object.assign(meta, { likePermission: () => 'like_permission' })
    // Unknown is not granted: the login does not ask for it by itself.
    for (const scopes of [null, [replying]]) {
      await grant(scopes)
      expect(await view()).toMatchObject({ likesComments: false, likesPermission: 'like_permission', hidesComments: true, replies: { available: true } })
      await expect(like()).rejects.toMatchObject({ status: 409, code: 'missing_permission', detail: { permission: 'like_permission' } })
    }
    expect(meta.likeCalls).toHaveLength(0)
    await grant([replying, 'like_permission'])
    expect(await view()).toMatchObject({ likesComments: true })
    expect(await view()).not.toHaveProperty('likesPermission')
    expect(await like()).toEqual({ response: { id, liked: true } })

    meta.likeWith = async () => ({ kind: 'failed', retryable: false, code: 'missing_permission', detail: 'no', permission: 'like_permission' })
    await expect(like()).rejects.toMatchObject({ code: 'missing_permission' })
    expect(await view()).toMatchObject({ likesComments: false, likesPermission: 'like_permission', hidesComments: true, replies: { available: true } })
    // What reading takes is told apart, and a like refused says nothing of it.
    Object.assign(meta, { readPermissions: () => ({ statistics: ['read_numbers'], comments: [replying] }) })
    expect(await view()).not.toHaveProperty('missingReads')
    // Named only while the app asks for it: connecting again can then bring it.
    await db.update(providerApps).set({ settings: { scopes: [replying, 'read_numbers'] } }).where(eq(providerApps.id, 'meta-agency'))
    const missing = await view()
    await grant([replying, 'like_permission', 'read_numbers'])
    const given = await view()
    // The apps outlive a test.
    await db.update(providerApps).set({ settings: {} }).where(eq(providerApps.id, 'meta-agency'))
    expect(missing).toMatchObject({ missingReads: { statistics: ['read_numbers'] } })
    expect(given).not.toHaveProperty('missingReads')
    // It needs what replies need too.
    await grant(['like_permission'])
    expect(await view()).toMatchObject({ likesComments: false, replies: { reason: 'missing_permission' } })
    expect(await view()).not.toHaveProperty('likesPermission')
  })

  it('does not call a comment hidden when the platform did not hide it', async () => {
    const { channel } = await publishedPost()
    meta.comments.push(comment('mine', { fromChannel: true }))
    advance(hour)
    await collectDueResponses(context)
    const all = (await readResponses(context, org, { limit: 50 })).responses
    const id = all.find(response => response.externalId === 'c1')!.id
    const hide = (responseId = id, organizationId = org) => setCommentHidden(context, organizationId, responseId, { hidden: true, byUserId: 'user-1' })
    await expect(hide(all.find(response => response.externalId === 'mine')!.id)).rejects.toMatchObject({ status: 409, code: 'own_comment' })
    await expect(hide(id, 'other-org')).rejects.toMatchObject({ status: 404 })
    expect(meta.hideCalls).toHaveLength(0)

    meta.hideWith = async () => ({ kind: 'failed', retryable: true, code: 'platform_error', detail: 'lost' })
    await expect(hide()).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    meta.hideWith = async () => ({ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'gone' })
    await expect(hide()).rejects.toMatchObject({ status: 409, code: 'comment_gone' })
    meta.hideWith = async () => ({ kind: 'failed', retryable: false, code: 'missing_permission', detail: 'no', permission: 'pages_manage_engagement' })
    await expect(hide()).rejects.toMatchObject({ status: 409, code: 'missing_permission', detail: { permission: 'pages_manage_engagement' } })
    // From here the channel says so, and nothing more is asked of the platform.
    expect((await listChannels(context, org))[0]).toMatchObject({ hidesComments: false, replies: { reason: 'missing_permission' } })
    await expect(hide()).rejects.toMatchObject({ code: 'missing_permission' })
    expect(meta.hideCalls).toHaveLength(3)
    expect((await readResponses(context, org, { limit: 50 })).responses.every(response => !response.hidden)).toBe(true)

    await db.update(channels).set({ refusedScopes: [] }).where(eq(channels.id, channel.id))
    meta.hideWith = async () => ({ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'code 190', reauth: true })
    await expect(hide()).rejects.toMatchObject({ code: 'channel_inactive' })
    expect((await listChannels(context, org))[0]).toMatchObject({ status: 'needs_reauth' })

    // A platform with no such thing.
    delete youtube.hideComment
    await publishedPost(youtube)
    const video = (await readResponses(context, org, { limit: 50 })).responses.find(response => response.platform === 'youtube')!
    await expect(hide(video.id)).rejects.toMatchObject({ code: 'not_supported' })
  })

  describe('deleting a sent reply', () => {
    const remove = (requestKey: string, organizationId = org) => deleteSentReply(context, organizationId, requestKey, { byUserId: 'user-1' })
    async function sentReply(platform = meta) {
      const published = await publishedPost(platform)
      const input = replyFor(published.job.id, 'c1')
      await submitReply(context, org, input)
      advance(minute)
      await runReplies(context)
      expect(await view(input.requestKey)).toMatchObject({ state: 'sent', deletedAt: null })
      return { ...published, input, id: platform.created.at(-1)!.id }
    }
    const readBack = (id: string) => comment(id, { parentExternalId: 'c1', fromChannel: true, text: 'Grazie mille!' })
    const storedIds = async () => (await readResponses(context, org, { limit: 50 })).responses.map(response => response.externalId).sort()

    it('takes it off the platform and out of the thread, once, and a read begun before does not bring it back', async () => {
      const { input, id, channel } = await sentReply()
      meta.comments.push(readBack(id))
      advance(hour)
      await collectDueResponses(context)
      expect(await storedIds()).toEqual(['c1', 'c1-r1', id])
      expect((await listChannels(context, org))[0]).toMatchObject({ deletesReplies: true })

      await setPublishing(context, org, true, [])
      expect(await remove(input.requestKey)).toMatchObject({ reply: { state: 'sent', deletedAt: now.toISOString(), responseId: null } })
      expect(meta.deleteCalls).toEqual([expect.objectContaining({ replyExternalId: id, token: 'token-secret', channel: expect.objectContaining({ id: channel.id }) })])
      expect(meta.created).toHaveLength(0)
      expect(await storedIds()).toEqual(['c1', 'c1-r1'])
      expect(await remove(input.requestKey)).toMatchObject({ reply: { deletedAt: now.toISOString() } })
      expect(meta.deleteCalls).toHaveLength(1)

      await setPublishing(context, org, false, [])
      advance(hour)
      expect(await collectDueResponses(context)).toMatchObject({ checked: 1 })
      expect(await storedIds()).toEqual(['c1', 'c1-r1'])
      // The same approval never sends again; another answer may.
      expect(await submitReply(context, org, input)).toMatchObject({ created: false, reply: { state: 'sent' } })
      await submitReply(context, org, replyFor(input.jobId, 'c1', { text: 'Grazie, a presto!' }))
      advance(minute)
      expect(await runReplies(context)).toMatchObject({ sent: 1 })
      expect(meta.created.map(value => value.text)).toEqual(['Grazie, a presto!'])
      const logged = (await db.select().from(events)).filter(event => event.kind === 'reply.deleted')
      expect(logged).toHaveLength(1)
      expect(JSON.stringify(logged)).not.toContain('Grazie')
    })

    it('says it is deleted only when the platform did it, or no longer has it under the comment', async () => {
      const { input, id } = await sentReply()
      await expect(remove(input.requestKey, 'other-org')).rejects.toMatchObject({ status: 404 })
      const kept = async () => expect(await view(input.requestKey)).toMatchObject({ deletedAt: null })
      // Meta says the same of a comment it does not show this grant: the reply is still there.
      meta.deleteWith = async () => ({ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'gone' })
      await expect(remove(input.requestKey)).rejects.toMatchObject({ status: 409, code: 'comment_gone' })
      await kept()
      meta.findReply = async () => { throw new Error('unreadable') }
      await expect(remove(input.requestKey)).rejects.toMatchObject({ code: 'comment_gone' })
      await kept()
      delete (meta as Partial<FakeReplyPlatform>).findReply
      // The answer is lost after the platform deleted it: asked again, it finds nothing left.
      meta.deleteWith = async () => { meta.erase(id); return { kind: 'failed', retryable: true, code: 'platform_error', detail: 'lost' } }
      await expect(remove(input.requestKey)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
      await kept()
      delete meta.deleteWith
      expect(await remove(input.requestKey)).toMatchObject({ reply: { deletedAt: now.toISOString() } })
    })

    it('deletes only what was sent, where the platform told which reply it is and allows it', async () => {
      const { input, job } = await sentReply()
      const waiting = replyFor(job.id, 'c1-r1')
      await submitReply(context, org, waiting)
      await expect(remove(waiting.requestKey)).rejects.toMatchObject({ code: 'not_sent', detail: { state: 'queued' } })
      await db.update(replies).set({ platformReplyId: null }).where(eq(replies.requestKey, input.requestKey))
      await expect(remove(input.requestKey)).rejects.toMatchObject({ code: 'reply_unknown' })
      await db.update(replies).set({ platformReplyId: 'reply-1' }).where(eq(replies.requestKey, input.requestKey))
      expect(meta.deleteCalls).toHaveLength(0)
      meta.deleteWith = async () => ({ kind: 'failed', retryable: false, code: 'missing_permission', detail: 'no', permission: 'pages_manage_engagement' })
      await expect(remove(input.requestKey)).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'pages_manage_engagement' } })
      expect((await listChannels(context, org))[0]).toMatchObject({ deletesReplies: false })
      delete meta.deleteReply
      await expect(remove(input.requestKey)).rejects.toMatchObject({ code: 'not_supported' })
    })

    it('counts with the hidden comments on YouTube', async () => {
      const { input } = await sentReply(youtube)
      const { id } = (await readResponses(context, org, { limit: 50 })).responses.find(response => response.externalId === 'c1')!
      for (let turn = 0; turn < youtubeModerationsPerDay; turn++) await setCommentHidden(context, org, id, { hidden: true, byUserId: 'user-1' })
      await expect(remove(input.requestKey)).rejects.toMatchObject({ status: 409, code: 'daily_limit' })
      expect(youtube.deleteCalls).toHaveLength(0)
      await fixture.migrator.query(`update events set created_at = now() - interval '25 hours' where kind = 'comment.hide_requested'`)
      expect(await remove(input.requestKey)).toMatchObject({ reply: { state: 'sent', deletedAt: now.toISOString() } })
    })
  })

  describe('editing a sent reply', () => {
    const edit = (requestKey: string, text = 'Grazie, a presto!', organizationId = org) => editSentReply(context, organizationId, requestKey, { text, byUserId: 'user-1' })
    async function sentReply(platform = meta) {
      const published = await publishedPost(platform)
      const input = replyFor(published.job.id, 'c1')
      await submitReply(context, org, input)
      advance(minute)
      await runReplies(context)
      return { ...published, input, id: platform.created.at(-1)!.id }
    }
    const stored = async (id: string) => (await readResponses(context, org, { limit: 50 })).responses.find(response => response.externalId === id)

    it('replaces the text on the platform and in the thread, also while publishing is paused', async () => {
      const { input, id, channel } = await sentReply()
      meta.comments.push(comment(id, { parentExternalId: 'c1', fromChannel: true, text: input.text }))
      advance(hour)
      await collectDueResponses(context)
      expect((await listChannels(context, org))[0]).toMatchObject({ editsReplies: true })
      await setPublishing(context, org, true, [])
      expect(await edit(input.requestKey)).toMatchObject({ reply: { state: 'sent', deletedAt: null, responseId: (await stored(id))!.id } })
      expect(meta.replyEdits).toEqual([{ channel: expect.objectContaining({ id: channel.id }), token: 'token-secret', replyExternalId: id, text: 'Grazie, a presto!' }])
      expect(await stored(id)).toMatchObject({ text: 'Grazie, a presto!' })
      // What was approved stays on record, and the same approval sends nothing again.
      expect((await db.select().from(replies).where(eq(replies.requestKey, input.requestKey)))[0]!.text).toBe(input.text)
      await setPublishing(context, org, false, [])
      expect(await submitReply(context, org, input)).toMatchObject({ created: false, reply: { state: 'sent' } })
      const logged = (await db.select().from(events)).filter(event => event.kind === 'reply.edited')
      expect(logged).toHaveLength(1)
      expect(JSON.stringify(logged)).not.toContain('Grazie')
      // A deleted one has no text to change.
      await deleteSentReply(context, org, input.requestKey, { byUserId: 'user-1' })
      await expect(edit(input.requestKey)).rejects.toMatchObject({ code: 'comment_gone' })
      expect(meta.replyEdits).toHaveLength(1)
    })

    it('changes only what was sent, within the rules of a reply, and nothing when the platform refuses', async () => {
      const { input, id, job } = await sentReply()
      meta.comments.push(comment(id, { parentExternalId: 'c1', fromChannel: true, text: input.text }))
      advance(hour)
      await collectDueResponses(context)
      await expect(edit(input.requestKey, 'Ciao', 'other-org')).rejects.toMatchObject({ status: 404 })
      await expect(edit(input.requestKey, 'x'.repeat(meta.replyRules().maxLength + 1))).rejects.toMatchObject({ status: 400, code: 'text_too_long' })
      const waiting = replyFor(job.id, 'c1-r1', { text: 'Un\'altra risposta' })
      await submitReply(context, org, waiting)
      await expect(edit(waiting.requestKey)).rejects.toMatchObject({ code: 'not_sent', detail: { state: 'queued' } })
      await db.update(replies).set({ platformReplyId: null }).where(eq(replies.requestKey, input.requestKey))
      await expect(edit(input.requestKey)).rejects.toMatchObject({ code: 'reply_unknown' })
      await db.update(replies).set({ platformReplyId: id }).where(eq(replies.requestKey, input.requestKey))
      expect(meta.replyEdits).toHaveLength(0)

      const refusals: Array<[HideCommentOutcome, Record<string, unknown>]> = [
        [{ kind: 'failed', retryable: true, code: 'platform_error', detail: 'lost' }, { status: 503, code: 'platform_unavailable' }],
        [{ kind: 'failed', retryable: false, code: 'comment_gone', detail: 'gone' }, { status: 409, code: 'comment_gone' }],
        [{ kind: 'failed', retryable: false, code: 'not_allowed', detail: 'no' }, { status: 409, code: 'platform_refused' }],
      ]
      for (const [outcome, refused] of refusals) {
        meta.editReplyWith = async () => outcome
        await expect(edit(input.requestKey)).rejects.toMatchObject(refused)
      }
      expect(await stored(id)).toMatchObject({ text: input.text })
      meta.editsReplies = () => false
      expect((await listChannels(context, org))[0]).not.toHaveProperty('editsReplies')
      await expect(edit(input.requestKey)).rejects.toMatchObject({ code: 'not_supported' })
    })

    it('keeps a text longer than a stored comment cut, as a read would', async () => {
      const { input, id } = await sentReply()
      meta.comments.push(comment(id, { parentExternalId: 'c1', fromChannel: true, text: input.text }))
      advance(hour)
      await collectDueResponses(context)
      const rules = { ...meta.replyRules(), maxLength: 8_000 }
      meta.replyRules = () => rules
      const long = `${'è'.repeat(5_999)}!`
      expect(await edit(input.requestKey, long)).toMatchObject({ reply: { state: 'sent' } })
      expect(meta.replyEdits[0]!.text).toBe(long)
      expect((await stored(id))!.text).toBe('è'.repeat(5_000))
    })

    it('takes no text another public reply was approved with, or was given since', async () => {
      const { input, id, job } = await sentReply(youtube)
      youtube.comments.push(comment(id, { parentExternalId: 'c1', fromChannel: true, text: input.text }))
      advance(hour)
      await collectDueResponses(context)
      const other = replyFor(job.id, 'c1-r1', { text: 'Un\'altra risposta' })
      await submitReply(context, org, other)
      await expect(edit(input.requestKey, other.text)).rejects.toMatchObject({ code: 'duplicate_text' })
      expect(youtube.replyEdits).toHaveLength(0)
      await edit(input.requestKey, 'Corretta')
      await expect(submitReply(context, org, replyFor(job.id, 'c1-r1', { text: 'Corretta' }))).rejects.toMatchObject({ code: 'duplicate_text' })
      // Its own text is no repeat.
      await edit(input.requestKey, 'Corretta')
      expect(youtube.replyEdits).toHaveLength(2)
    })

    it('counts with the hidden comments on YouTube', async () => {
      const { input } = await sentReply(youtube)
      for (let turn = 0; turn < youtubeModerationsPerDay; turn++) await edit(input.requestKey, `Grazie ${turn}`)
      await expect(edit(input.requestKey)).rejects.toMatchObject({ status: 409, code: 'daily_limit' })
      expect(youtube.replyEdits).toHaveLength(youtubeModerationsPerDay)
    })
  })

  describe('deleting a published post', () => {
    const remove = (jobId: string, organizationId = org) => deletePost(context, jobId, { organizationId, byUserId: 'user-1' })
    const storedIds = async () => (await readResponses(context, org, { limit: 50 })).responses.map(response => response.externalId)

    it('takes it off the platform with its comments, once, and nothing reads or answers it again', async () => {
      const { job, channel } = await publishedPost(meta)
      expect(await storedIds()).not.toHaveLength(0)
      expect((await listChannels(context, org))[0]).toMatchObject({ deletesPosts: ['post'] })
      // A read under way when the post goes brings nothing back.
      const late = [comment('late')]
      await setPublishing(context, org, true, [])
      expect(await remove(job.id)).toMatchObject({ job: { state: 'published', deletedAt: now.toISOString(), receipt: { externalId: job.receipt!.externalId } } })
      expect(meta.postDeletes).toEqual([{ channel: expect.objectContaining({ id: channel.id }), token: 'token-secret', postExternalId: job.receipt!.externalId }])
      expect(await remove(job.id)).toMatchObject({ job: { deletedAt: now.toISOString() } })
      expect(meta.postDeletes).toHaveLength(1)
      await storeResponses(context, { id: job.id, organizationId: org, postId: job.postId, channelId: channel.id, platform: 'meta' }, late, now)
      expect(await storedIds()).toEqual([])
      await setPublishing(context, org, false, [])
      advance(hour)
      expect(await collectDueResponses(context)).toMatchObject({ checked: 0 })
      await expect(submitReply(context, org, replyFor(job.id, 'c1'))).rejects.toMatchObject({ code: 'comment_gone' })
      expect((await listJobs(context, org, job.postId)).jobs[0]).toMatchObject({ state: 'published', deletedAt: expect.any(String) })
      expect((await db.select().from(events)).filter(event => event.kind === 'job.deleted')).toEqual([expect.objectContaining({ jobId: job.id, detail: { postId: job.postId, byUserId: 'user-1' } })])
    })

    it('keeps the post when the platform refused, did not answer or does not find it', async () => {
      const { job } = await publishedPost(meta)
      await expect(remove(job.id, 'other-org')).rejects.toMatchObject({ status: 404 })
      const refusals = [
        [{ retryable: true, code: 'platform_error' }, { status: 503, code: 'platform_unavailable' }],
        [{ retryable: false, code: 'post_gone' }, { status: 409, code: 'post_gone' }],
        [{ retryable: false, code: 'not_allowed' }, { status: 409, code: 'platform_refused' }],
        [{ retryable: false, code: 'missing_permission', permission: 'pages_manage_posts' }, { status: 409, code: 'missing_permission', detail: { permission: 'pages_manage_posts' } }],
      ] as const
      for (const [answer, expected] of refusals) {
        meta.deletePostWith = async () => ({ kind: 'failed', detail: 'no', ...answer })
        await expect(remove(job.id)).rejects.toMatchObject(expected)
      }
      expect((await listJobs(context, org, job.postId)).jobs[0]).toMatchObject({ deletedAt: null })
      expect(await storedIds()).not.toHaveLength(0)
      // It says nothing of what replies need.
      expect((await listChannels(context, org))[0]).toMatchObject({ replies: { available: true } })
    })

    it('takes only a post published from here, of a kind the platform deletes, with the grant for it', async () => {
      const { job, channel } = await publishedPost(meta)
      const set = (values: Partial<typeof jobs.$inferInsert>) => db.update(jobs).set(values).where(eq(jobs.id, job.id))
      await set({ origin: 'platform' })
      await expect(remove(job.id)).rejects.toMatchObject({ code: 'not_published' })
      await set({ origin: 'engine', state: 'uncertain' })
      await expect(remove(job.id)).rejects.toMatchObject({ code: 'not_published', detail: { state: 'uncertain' } })
      const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id))
      await set({ state: 'published', payload: { ...row!.payload, settings: { format: 'reel' } } })
      await expect(remove(job.id)).rejects.toMatchObject({ code: 'not_supported' })
      await set({ payload: row!.payload })
      await db.update(channels).set({ grantedScopes: ['another'] }).where(eq(channels.id, channel.id))
      await expect(remove(job.id)).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'publish_scope' } })
      expect((await listChannels(context, org))[0]).toMatchObject({ deletesPosts: [] })
      await db.update(channels).set({ grantedScopes: null, status: 'needs_reauth' }).where(eq(channels.id, channel.id))
      await expect(remove(job.id)).rejects.toMatchObject({ code: 'channel_inactive' })
      expect(meta.postDeletes).toHaveLength(0)
    })

    it('gives up a first comment still waiting, and counts with the hidden comments on YouTube', async () => {
      const { job } = await publishedPost(youtube)
      const firstComment = { state: 'pending' as const, tries: 0, updatedAt: now.toISOString() }
      await db.update(jobs).set({ receipt: { ...job.receipt!, firstComment } }).where(eq(jobs.id, job.id))
      const { id } = (await readResponses(context, org, { limit: 50 })).responses.find(response => response.externalId === 'c1')!
      for (let turn = 0; turn < youtubeModerationsPerDay; turn++) await setCommentHidden(context, org, id, { hidden: true, byUserId: 'user-1' })
      await expect(remove(job.id)).rejects.toMatchObject({ code: 'daily_limit' })
      expect(youtube.postDeletes).toHaveLength(0)
      await fixture.migrator.query(`update events set created_at = now() - interval '25 hours' where kind = 'comment.hide_requested'`)
      expect(await remove(job.id)).toMatchObject({ job: { deletedAt: now.toISOString(), receipt: { firstComment: { state: 'failed', code: 'post_deleted' } } } })
    })
  })

  describe('editing a published post', () => {
    const edit = (jobId: string, content = 'Corrected', extra: { title?: string, organizationId?: string } = {}) =>
      editPost(context, jobId, { organizationId: org, byUserId: 'user-1', content, ...extra })
    const stored = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!

    it('replaces its text on the platform and keeps what was approved', async () => {
      const { job, channel } = await publishedPost(meta)
      const { payload, payloadHash } = await stored(job.id)
      expect((await listChannels(context, org))[0]).toMatchObject({ editsPosts: ['post'] })
      await setPublishing(context, org, true, [])
      expect(await edit(job.id)).toMatchObject({ job: { state: 'published', editedAt: now.toISOString() } })
      expect(meta.postEdits).toEqual([{ channel: expect.objectContaining({ id: channel.id }), token: 'token-secret', postExternalId: job.receipt!.externalId, content: 'Corrected' }])
      expect(await stored(job.id)).toMatchObject({ payload, payloadHash, edit: { content: 'Corrected', at: now.toISOString() } })
      advance(hour)
      await edit(job.id, 'Corrected again')
      expect(await stored(job.id)).toMatchObject({ edit: { content: 'Corrected again', at: now.toISOString() } })
      const logged = (await db.select().from(events)).filter(event => event.kind === 'job.edited')
      expect(logged).toHaveLength(2)
      expect(logged[0]).toMatchObject({ jobId: job.id, detail: { postId: job.postId, byUserId: 'user-1' } })
      expect(JSON.stringify(logged)).not.toContain('Corrected')
    })

    it('stores nothing when the platform refused, did not answer or does not find the post', async () => {
      const { job } = await publishedPost(meta)
      await expect(edit(job.id, 'Corrected', { organizationId: 'other-org' })).rejects.toMatchObject({ status: 404 })
      const refusals = [
        [{ retryable: true, code: 'platform_error' }, { status: 503, code: 'platform_unavailable' }],
        [{ retryable: false, code: 'post_gone' }, { status: 409, code: 'post_gone' }],
        [{ retryable: false, code: 'not_allowed' }, { status: 409, code: 'platform_refused' }],
      ] as const
      for (const [answer, expected] of refusals) {
        meta.editPostWith = async () => ({ kind: 'failed', detail: 'no', ...answer })
        await expect(edit(job.id)).rejects.toMatchObject(expected)
      }
      expect(await stored(job.id)).toMatchObject({ edit: null })
    })

    it('takes only a post published from here and still there, of a kind the platform edits, with the grant for it', async () => {
      const { job, channel } = await publishedPost(meta)
      const { payload } = await stored(job.id)
      const set = (values: Partial<typeof jobs.$inferInsert>) => db.update(jobs).set(values).where(eq(jobs.id, job.id))
      await set({ origin: 'platform' })
      await expect(edit(job.id)).rejects.toMatchObject({ code: 'not_published' })
      await set({ origin: 'engine', payload: { ...payload, settings: { format: 'reel' } } })
      await expect(edit(job.id)).rejects.toMatchObject({ code: 'not_supported' })
      await set({ payload })
      await db.update(channels).set({ grantedScopes: ['another'] }).where(eq(channels.id, channel.id))
      await expect(edit(job.id)).rejects.toMatchObject({ code: 'missing_permission', detail: { permission: 'publish_scope' } })
      expect((await listChannels(context, org))[0]).toMatchObject({ editsPosts: [] })
      await db.update(channels).set({ grantedScopes: null }).where(eq(channels.id, channel.id))
      await set({ deletedAt: now })
      await expect(edit(job.id)).rejects.toMatchObject({ code: 'post_gone' })
      expect(meta.postEdits).toHaveLength(0)
    })

    it('gives way to a deletion that ended first', async () => {
      const { job } = await publishedPost(meta)
      meta.editPostWith = async () => {
        await deletePost(context, job.id, { organizationId: org, byUserId: 'user-2' })
        return { kind: 'done' }
      }
      await expect(edit(job.id)).rejects.toMatchObject({ code: 'post_gone' })
      expect(await stored(job.id)).toMatchObject({ edit: null, deletedAt: now })
    })

    it('counts with the hidden comments on YouTube, and takes a title there', async () => {
      const { job } = await publishedPost(youtube)
      for (let turn = 0; turn < youtubeModerationsPerDay; turn++) await edit(job.id, 'Corrected', { title: `Title ${turn}` })
      expect(youtube.postEdits.at(-1)).toMatchObject({ content: 'Corrected', title: `Title ${youtubeModerationsPerDay - 1}` })
      await expect(edit(job.id)).rejects.toMatchObject({ code: 'daily_limit' })
      expect(youtube.postEdits).toHaveLength(youtubeModerationsPerDay)
    })
  })

  it('turns the comments of a published post off and on, also during a pause, and stores only that it was asked', async () => {
    const { job, channel } = await publishedPost(meta)
    const set = (open: boolean, organizationId = org) => setPostComments(context, job.id, { organizationId, byUserId: 'user-1', open })
    expect((await listChannels(context, org))[0]).toMatchObject({ switchesComments: true })
    await setPublishing(context, org, true, [])
    expect(await set(false)).toEqual({ comments: { open: false } })
    expect(meta.switchCalls).toEqual([{ channel: expect.objectContaining({ id: channel.id }), token: 'token-secret', postExternalId: job.receipt!.externalId, open: false }])
    expect(await readPostComments(context, job.id, { organizationId: org })).toEqual({ comments: { open: false } })
    // Turned on again in the app: read, not remembered.
    meta.open = true
    expect(await readPostComments(context, job.id, { organizationId: org })).toEqual({ comments: { open: true } })
    await set(true)
    const logged = (await db.select().from(events)).filter(event => event.kind.startsWith('job.comments_'))
    expect(logged.map(event => [event.kind, event.detail])).toEqual([['job.comments_closed', { postId: job.postId, byUserId: 'user-1' }], ['job.comments_opened', { postId: job.postId, byUserId: 'user-1' }]])
    // Whom it was published for goes along.
    const [{ payload }] = await db.select().from(jobs).where(eq(jobs.id, job.id)) as [typeof jobs.$inferSelect]
    await db.update(jobs).set({ payload: { ...payload, settings: { replyAudience: 'followers' } } }).where(eq(jobs.id, job.id))
    await set(true)
    expect(meta.switchCalls.at(-1)).toMatchObject({ open: true, replyAudience: 'followers' })
    await db.update(jobs).set({ payload }).where(eq(jobs.id, job.id))

    await expect(set(false, 'other-org')).rejects.toMatchObject({ status: 404 })
    meta.switchWith = async () => ({ kind: 'failed', retryable: true, code: 'platform_error', detail: 'no' })
    await expect(set(false)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    meta.switchWith = async () => ({ kind: 'failed', retryable: false, code: 'post_gone', detail: 'no' })
    await expect(set(false)).rejects.toMatchObject({ code: 'post_gone' })
    const asked = meta.switchCalls.length
    const change = (values: Partial<typeof jobs.$inferInsert>) => db.update(jobs).set(values).where(eq(jobs.id, job.id))
    // Nobody comments on a story.
    await change({ payload: { ...payload, settings: { format: 'story' } } })
    await expect(set(false)).rejects.toMatchObject({ code: 'not_supported' })
    await change({ payload, origin: 'platform' })
    await expect(set(false)).rejects.toMatchObject({ code: 'not_published' })
    await change({ origin: 'engine', deletedAt: now })
    await expect(set(false)).rejects.toMatchObject({ code: 'post_gone' })
    expect(meta.switchCalls).toHaveLength(asked)
    await setPublishing(context, org, false, [])
    const other = await publishedPost(youtube)
    await expect(setPostComments(context, other.job.id, { organizationId: org, byUserId: 'user-1', open: false })).rejects.toMatchObject({ code: 'not_supported' })
  })

  it('hides so many YouTube comments a day, whatever became of each, as they share the quota comments are read with', async () => {
    await publishedPost(youtube)
    const { id } = (await readResponses(context, org, { limit: 50 })).responses.find(response => response.platform === 'youtube')!
    const set = (hidden: boolean) => setCommentHidden(context, org, id, { hidden, byUserId: 'user-1' })
    youtube.hideWith = async () => ({ kind: 'failed', retryable: true, code: 'platform_error', detail: 'lost' })
    await expect(set(true)).rejects.toMatchObject({ code: 'platform_unavailable' })
    // Google's own refusal, and that of the engine's share.
    youtube.hideWith = async () => ({ kind: 'failed', retryable: false, code: 'quota_exceeded', detail: 'quota' })
    await expect(set(true)).rejects.toMatchObject({ status: 409, code: 'daily_limit' })
    youtube.hideWith = async () => ({ kind: 'failed', retryable: true, code: 'rate_limited', detail: 'share', heldBack: true })
    await expect(set(true)).rejects.toMatchObject({ status: 409, code: 'daily_limit' })
    youtube.hideWith = async () => ({ kind: 'done' })
    const results = await Promise.allSettled(Array.from({ length: youtubeModerationsPerDay }, () => set(true)))
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(youtubeModerationsPerDay - 3)
    expect(youtube.hideCalls).toHaveLength(youtubeModerationsPerDay)
    await expect(set(false)).rejects.toMatchObject({ code: 'daily_limit' })
    // Those of another day do not count.
    await fixture.migrator.query(`update events set created_at = now() - interval '25 hours' where kind = 'comment.hide_requested'`)
    expect(await set(false)).toEqual({ response: { id, hidden: false } })
  })

  it('tells webhooks of sent and failed replies, and of a channel that needs a new login and comes back', async () => {
    const { job, channel } = await publishedPost()
    await createWebhook(context, org, { url: 'https://hooks.example.com/x', eventTypes: ['reply.sent', 'reply.failed', 'channel.status.changed'], channelIds: null, description: null })
    const events = async () => (await db.select().from(webhookDeliveries)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.eventType.localeCompare(b.eventType))
      .map(row => row.payload)
    const sent = await submitReply(context, org, replyFor(job.id, 'c1'))
    advance(minute)
    await runReplies(context)
    expect(await events()).toEqual([{ type: 'reply.sent', timestamp: now.toISOString(), data: { organizationId: org, replyId: sent.reply.replyId, revision: 1,
      requestKey: sent.reply.requestKey, jobId: job.id, postId: job.postId, channelId: channel.id, parentExternalId: 'c1', platformReplyId: 'reply-1', url: null,
      errorCode: null, settledBy: 'worker' } }])

    meta.replyWith = async () => ({ kind: 'failed', retryable: false, code: 'channel_inactive', detail: 'code 190', reauth: true })
    await submitReply(context, org, replyFor(job.id, 'c1', { text: 'Ancora grazie' }))
    advance(minute)
    await runReplies(context)
    expect((await events()).slice(1).map(event => [event.type, event.data.errorCode ?? event.data.status])).toEqual([
      ['channel.status.changed', 'needs_reauth'], ['reply.failed', 'channel_inactive']])
    expect((await events())[1]!.data).toMatchObject({ channelId: channel.id, status: 'needs_reauth', previousStatus: 'active', reason: 'reply_refused' })

    advance(minute)
    await connect(meta, { externalId: channel.externalId })
    expect((await events()).at(-1)).toMatchObject({ type: 'channel.status.changed', data: { status: 'active', previousStatus: 'needs_reauth', reason: 'reconnected' } })
  })
})
