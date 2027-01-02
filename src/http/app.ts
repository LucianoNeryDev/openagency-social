import { createHash, timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { sql } from 'drizzle-orm'
import { defineHandler, getQuery, getRouterParam, H3, type H3Event } from 'h3'
import { channelAudience } from '../audience.js'
import { readCollaborators, readCollaboratorsSchema } from '../collaborators.js'
import { answerInvite, answerInviteSchema, inviteMediaId, listInvites } from '../collaboration-invites.js'
import { channelAudio } from '../audio.js'
import { z, ZodError } from 'zod'
import { bodies, checkPostSchema, organizationId, queries, requestKey, submitSchema } from './schemas.js'
import { connectChoice, disableChannel, finishConnect, listChannels, readPublishing, setPublishing, startConnect } from '../channels.js'
import type { EngineContext } from '../context.js'
import { databaseTimeoutOf, EngineError, invalid } from '../errors.js'
import { eraseTenant } from '../erasure.js'
import { retryFollowUp, retryFollowUpSchema } from '../jobs/follow-ups.js'
import { cancelJobs, checkPostForChannels, listJobAttempts, listJobs, reconcileJob, resolveJob, resolveJobSchema, restoreJobs, retryJob, retryJobSchema, submitJobs } from '../jobs/service.js'
import { answeringHealth, publishingHealth } from '../jobs/health.js'
import type { WorkerHealth } from '../jobs/worker.js'
import { errorFields, log } from '../log.js'
import { byteRange, documentType, keepMedia, listMedia, maxMediaBytes, readMedia, savedAs, storeMedia } from '../media.js'
import { RateLimited } from '../platforms/types.js'
import { retryAfterSeconds } from '../pause.js'
import { readChannelMetrics } from '../channel-metrics.js'
import { readMetricDays, readMetricHistory, readMetrics } from '../metrics.js'
import { readRollups } from '../rollups.js'
import { prometheusContentType, renderEngineMetrics } from './engine-metrics.js'
import { listMentions } from '../mentions.js'
import { listOutsidePosts, listOutsidePostsSince } from '../outside-posts.js'
import { listPostImports, restartPostImport } from '../post-history.js'
import { readResponses, watchResponses } from '../responses.js'
import { deletePost, deletePostSchema, listDeletedPosts } from '../post-deletion.js'
import { readPostComments, readPostCommentsSchema, setPostComments, setPostCommentsSchema } from '../post-comments.js'
import { editPost, editPostSchema } from '../post-editing.js'
import { deleteMessageSchema, deleteSentMessage, editMessageSchema, editSentMessage } from '../message-changes.js'
import { signedByInstagramApp } from '../meta-signature.js'
import { likeCommentSchema, messageReactionSchema, setCommentLiked, setMessageReaction } from '../reactions.js'
import { channelPlace } from '../places.js'
import { deleteReplySchema, deleteSentReply, editReplySchema, editSentReply, hideCommentSchema, setCommentHidden } from '../moderation.js'
import { cancelReply, listReplies, replySubmissionSchema, resolveReply, submitReply } from '../replies.js'
import { engagementCommentSchema, sendEngagementComment } from '../engagement.js'
import { answerMention, deleteMentionAnswer, deleteMentionAnswerSchema, mentionAnswerSchema } from '../mention-answers.js'
import { mentionRepostSchema, repostMention, undoMentionRepost } from '../mention-reposts.js'
import { getConversation, listConversationMessages, listConversations, notifyMeta, requestConversationSync } from '../conversations.js'
import { cancelMessage, listOutgoingMessages, messageSubmissionSchema, resolveMessage, submitMessage } from '../messages.js'
import { blockPersonSchema, setPersonBlocked } from '../person-block.js'
import { blueskyConnectSchema, connectBlueskyAccount } from '../bluesky.js'
import { connectTelegramChannel, telegramConnectSchema } from '../telegram.js'
import { pairingStartSchema } from '../whatsapp-links.js'
import { connectWhatsAppNumber, readAttachment, receiveWhatsAppNotification, whatsappConnectSchema } from '../whatsapp.js'
import { answeringPutSchema, getAnswering, putAnswering } from '../answering/settings.js'
import { ackDraftOutbox, listDraftOutbox } from '../answering/drafts.js'
import { reviseDraft, reviseSchema } from '../answering/revise.js'
import { deleteLearnedAnswer, deleteLearnedAnswers, learnedListQuery, learnedScopeQuery, learnedUpdateSchema, listLearnedAnswers,
  updateLearnedAnswer } from '../answering/learning.js'
import { browserReading, browserScheduledPosts } from '../browser-reading.js'
import { accountConnectSchema, accountSlotSchema, browserAccountSlot, browserRunnerInfo, checkBrowserLogin, connectBrowserAccount, listBrowserAccounts,
  startBrowserLogin } from '../vault.js'
import { createWebhook, deleteWebhook, listDeliveries, listWebhooks, redeliver, rotateWebhookSecret, testWebhook, updateWebhook, webhookCreateSchema,
  webhookUpdateSchema } from '../webhooks.js'

const maxJsonBytes = 1_000_000
/** Meta batches up to 1,000 updates in one notification; the dashboard takes at most 1 MiB. */
const maxNotificationBytes = 1_100_000
export { submitSchema } from './schemas.js'

type Handler = (event: H3Event) => Promise<unknown>

export function createEngineApp(context: EngineContext, serviceToken: string, options: { worker?: () => WorkerHealth } = {}) {
  const expected = digest(serviceToken)
  const app = new H3()

  app.get('/healthz', defineHandler(() => ({ ok: true })))
  // 200 while the database answers (the orchestrator's check). `publishing`
  // and `answering` are for monitoring (docs/api.md). No tenant data.
  app.get('/readyz', route(async () => {
    await context.db.execute(sql`select 1`)
    const worker = options.worker?.()
    // The hourly retention pass's heartbeat (docs/deploy.md#retention); it changes neither publishing nor readiness.
    return { ok: true, ...await publishingHealth(context, worker), ...await answeringHealth(context),
      ...worker?.retention ?? { retention: 'off', retentionLastSucceededAt: null } }
  }))

  app.post('/v1/connect/start', authed(async event => {
    const body = bodies.connectStart.parse(await readJson(event))
    return startConnect(context, body.organizationId, body.providerAppId, body.accountIds)
  }))
  app.post('/v1/connect/finish', authed(async event => {
    const body = bodies.connectFinish.parse(await readJson(event))
    return finishConnect(context, body.organizationId, body.state, body.code)
  }))
  app.post('/v1/connect/choice', authed(async event => {
    const body = bodies.connectChoice.parse(await readJson(event))
    return connectChoice(context, body.organizationId, body.state)
  }))
  // Erasure of one tenant on the control plane's request: everything the engine holds for it (src/erasure.ts).
  app.delete('/v1/tenants/:org', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const body = bodies.eraseTenant.parse(await readJson(event))
    if (body.confirm !== org) throw invalid('confirm_mismatch', 'confirm must repeat the organization ID')
    return eraseTenant(context, org)
  }))
  app.get('/v1/tenants/:org/channels', authed(async event => ({ channels: await listChannels(context, organizationId.parse(getRouterParam(event, 'org'))) })))
  app.post('/v1/tenants/:org/channels/:channel/disable', authed(async event => disableChannel(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'channel')))))
  app.get('/v1/tenants/:org/channels/:channel/place', authed(async event => channelPlace(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'channel')))))
  app.get('/v1/tenants/:org/channels/:channel/audience', authed(async event => channelAudience(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'channel')))))
  // Invitations to be co-author of somebody else's post, asked of the platform now.
  app.get('/v1/tenants/:org/channels/:channel/invites', authed(async event => listInvites(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'channel')))))
  app.put('/v1/tenants/:org/channels/:channel/invites/:media', authed(async event => answerInvite(context, organizationId.parse(getRouterParam(event, 'org')),
    z.uuid().parse(getRouterParam(event, 'channel')), inviteMediaId.parse(getRouterParam(event, 'media')), answerInviteSchema.parse(await readJson(event)))))
  app.get('/v1/tenants/:org/channels/:channel/audio', authed(async (event) => {
    const organization = organizationId.parse(getRouterParam(event, 'org'))
    return channelAudio(context, organization, z.uuid().parse(getRouterParam(event, 'channel')), queries.audio.parse(getQuery(event)))
  }))
  app.get('/v1/tenants/:org/publishing', authed(async event => readPublishing(context.db, organizationId.parse(getRouterParam(event, 'org')))))
  app.put('/v1/tenants/:org/publishing', authed(async event => {
    const body = bodies.publishing.parse(await readJson(event))
    return setPublishing(context, organizationId.parse(getRouterParam(event, 'org')), body.paused, body.pausedChannelIds, body.maxPostsPerChannelPerDay, body.timeZone)
  }))
  app.post('/v1/tenants/:org/media', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const { name } = queries.mediaUpload.parse(getQuery(event))
    if (Number(event.req.headers.get('content-length') ?? 0) > maxMediaBytes) throw new EngineError(413, 'too_large', 'Request body too large')
    event.res.status = 201
    return storeMedia(context, org, name, String(event.req.headers.get('content-type') ?? '').split(';')[0]!.trim(), event.req.body ? Readable.fromWeb(event.req.body as NodeReadableStream<Uint8Array>) : Buffer.alloc(0))
  }))
  app.get('/v1/tenants/:org/media', authed(async event => listMedia(context.db, organizationId.parse(getRouterParam(event, 'org')),
    [...new Set(queries.media.parse(getQuery(event)).ids)])))
  app.post('/v1/tenants/:org/media/keep', authed(async event => {
    const body = bodies.keepMedia.parse(await readJson(event))
    return keepMedia(context, organizationId.parse(getRouterParam(event, 'org')), body.mediaIds, new Date(body.until))
  }))
  // Bytes for the dashboard's previews and its signed public media route, whole or the part a video player asks for.
  app.get('/v1/tenants/:org/media/:media', authed(async event => {
    const file = await readMedia(context.db, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'media')))
    const range = byteRange(event.req.headers.get('range') ?? undefined, file.sizeBytes)
    const headers = new Headers({ 'content-type': file.mimeType, 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    if (file.mimeType === documentType) headers.set('content-disposition', savedAs(file.name))
    if (range === 'unsatisfiable') {
      headers.set('content-range', `bytes */${file.sizeBytes}`)
      return new Response('', { status: 416, headers })
    }
    if (range) {
      headers.set('content-range', `bytes ${range.start}-${range.end}/${file.sizeBytes}`)
      headers.set('content-length', String(range.end - range.start + 1))
    } else headers.set('content-length', String(file.sizeBytes))
    // A failure part way through closes the connection, so the reader sees a short file.
    const stream = Readable.toWeb(Readable.from(range ? file.part(range) : file.chunks())) as unknown as ReadableStream<Uint8Array>
    return new Response(stream, { status: range ? 206 : 200, headers })
  }))

  // Browser accounts: adding one and signing it in. A login arrives sealed to the runner's key, never in the clear.
  app.get('/v1/browser-runner', authed(async () => browserRunnerInfo(context)))
  app.get('/v1/tenants/:org/browser-accounts/slot', authed(async event => browserAccountSlot(context,
    organizationId.parse(getRouterParam(event, 'org')), accountSlotSchema.parse(getQuery(event)))))
  app.post('/v1/tenants/:org/browser-accounts', authed(async event => {
    const result = await connectBrowserAccount(context, organizationId.parse(getRouterParam(event, 'org')), accountConnectSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return result
  }))
  app.get('/v1/tenants/:org/browser-accounts', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const [accounts, reading, scheduled] = [await listBrowserAccounts(context.db, org), await browserReading(context, org), await browserScheduledPosts(context.db, org)]
    return { accounts: accounts.map(account => ({ ...account, reading: reading.get(account.id) ?? null, scheduled: scheduled.get(account.id) ?? null })) }
  }))
  app.post('/v1/tenants/:org/browser-accounts/:account/login', authed(async event => startBrowserLogin(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'account')))))
  app.get('/v1/tenants/:org/browser-accounts/:account/login/:action', authed(async event => checkBrowserLogin(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'account')), z.uuid().parse(getRouterParam(event, 'action')))))

  app.post('/v1/jobs', authed(async event => {
    const result = await submitJobs(context, submitSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return result
  }))
  // What each channel would refuse of a post still being written; creates nothing.
  app.post('/v1/jobs/check', authed(async event => checkPostForChannels(context, checkPostSchema.parse(await readJson(event)))))
  app.post('/v1/jobs/cancel', authed(async event => {
    const body = bodies.revision.parse(await readJson(event))
    return cancelJobs(context, body.organizationId, body.postId, body.revision)
  }))
  // Brings back jobs a pause cancelled, once publishing is no longer paused for their channel.
  app.post('/v1/jobs/restore', authed(async event => {
    const body = bodies.revision.parse(await readJson(event))
    return restoreJobs(context, body.organizationId, body.postId, body.revision)
  }))
  app.get('/v1/jobs', authed(async event => {
    const query = queries.jobs.parse(getQuery(event))
    return listJobs(context, query.organizationId, query.postId)
  }))
  // The delivery timeline of up to 20 jobs: each attempt with its outcome and error, oldest first (docs/api.md, jobs).
  app.get('/v1/jobs/attempts', authed(async event => {
    const query = queries.jobAttempts.parse(getQuery(event))
    return listJobAttempts(context, query.organizationId, query.jobIds)
  }))
  // Prometheus gauges for the queue, channels, replies, messages, webhook deliveries and model calls
  // (docs/api.md#engine-metrics). Engine-wide: no tenant scope, and no name, ID or content in a label.
  app.get('/v1/engine/metrics', authed(async event => {
    event.res.headers.set('content-type', prometheusContentType)
    event.res.headers.set('cache-control', 'no-store')
    return renderEngineMetrics(context)
  }))
  // Latest numbers of published jobs, for the dashboard's post list.
  app.get('/v1/tenants/:org/metrics', authed(async event => {
    const query = queries.metrics.parse(getQuery(event))
    const jobIds = z.array(z.uuid()).min(1).max(100).parse(query.jobIds.split(','))
    return { metrics: await readMetrics(context, organizationId.parse(getRouterParam(event, 'org')), jobIds) }
  }))
  // Posts deleted since a time, by a person or on the platform itself.
  app.get('/v1/tenants/:org/deleted-posts', authed(async event => {
    const query = queries.deletedPosts.parse(getQuery(event))
    return listDeletedPosts(context, organizationId.parse(getRouterParam(event, 'org')), new Date(query.since))
  }))
  // Sample history of published jobs, oldest first.
  app.get('/v1/tenants/:org/metrics/history', authed(async event => {
    const query = queries.metricsHistory.parse(getQuery(event))
    return { history: await readMetricHistory(context, organizationId.parse(getRouterParam(event, 'org')), [...new Set(query.jobIds)]) }
  }))
  // The platform's own day rows of published jobs, oldest first.
  app.get('/v1/tenants/:org/metrics/days', authed(async event => {
    const query = queries.metricsDays.parse(getQuery(event))
    return { days: await readMetricDays(context, organizationId.parse(getRouterParam(event, 'org')), [...new Set(query.jobIds)], query.days) }
  }))
  // Stored per-channel daily rollups: views and engagements of the day, latest follower count.
  app.get('/v1/tenants/:org/metrics/rollups', authed(async event => {
    const query = queries.metricsRollups.parse(getQuery(event))
    return { rollups: await readRollups(context, organizationId.parse(getRouterParam(event, 'org')), query.days, query.channelIds) }
  }))
  // Account numbers of the tenant's channels, with their history.
  app.get('/v1/tenants/:org/channel-metrics', authed(async event => {
    const query = queries.channelMetrics.parse(getQuery(event))
    return { channels: await readChannelMetrics(context, organizationId.parse(getRouterParam(event, 'org')), query.channelIds, query.days) }
  }))
  // Comments and replies on published posts, and how reading them goes.
  app.get('/v1/tenants/:org/responses', authed(async event => {
    const query = queries.responses.parse(getQuery(event))
    return readResponses(context, organizationId.parse(getRouterParam(event, 'org')),
      { jobIds: query.jobIds ? [...new Set(query.jobIds)] : undefined, channelId: query.channelId, search: query.search, after: query.after, before: query.before, limit: query.limit })
  }))
  // Posts made outside the engine: the newest, whose comments it reads, or every one since a time, with its totals.
  app.get('/v1/tenants/:org/outside-posts', authed(async (event) => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const { since, before, limit } = queries.outsidePosts.parse(getQuery(event))
    return since ? listOutsidePostsSince(context, org, { since, before, limit }) : listOutsidePosts(context, org)
  }))
  // How the import of each channel's older posts goes, and another run of it.
  app.get('/v1/tenants/:org/post-imports', authed(async event => listPostImports(context, organizationId.parse(getRouterParam(event, 'org')))))
  app.post('/v1/tenants/:org/channels/:channel/post-import', authed(async event => restartPostImport(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'channel')))))
  // Posts of others that tag, mention or quote the tenant's accounts.
  app.get('/v1/tenants/:org/mentions', authed(async event => listMentions(context, organizationId.parse(getRouterParam(event, 'org')), queries.mentions.parse(getQuery(event)))))
  // A person's answer to one of them, sent at once; a known request key returns what became of it.
  app.post('/v1/tenants/:org/mentions/:mention/answer', authed(async event => {
    const result = await answerMention(context, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'mention')),
      mentionAnswerSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return { answer: result.answer }
  }))
  // Deletes that answer on the platform; the mention can then be answered again. Repeating it changes nothing.
  app.post('/v1/tenants/:org/mentions/:mention/answer/delete', authed(async event => deleteMentionAnswer(context, organizationId.parse(getRouterParam(event, 'org')),
    z.uuid().parse(getRouterParam(event, 'mention')), deleteMentionAnswerSchema.parse(await readJson(event)))))
  // Reposts one of them as the account, once: asked again, it returns what became of the first.
  app.post('/v1/tenants/:org/mentions/:mention/repost', authed(async event => {
    const result = await repostMention(context, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'mention')),
      mentionRepostSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return { repost: result.repost }
  }))
  // Takes that repost back on the platform; the mention can then be reposted again. Repeating it changes nothing.
  app.post('/v1/tenants/:org/mentions/:mention/repost/undo', authed(async event => undoMentionRepost(context, organizationId.parse(getRouterParam(event, 'org')),
    z.uuid().parse(getRouterParam(event, 'mention')), mentionRepostSchema.parse(await readJson(event)))))
  app.post('/v1/tenants/:org/responses/watch', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const body = bodies.watchResponses.parse(await readJson(event))
    return watchResponses(context, org, [...new Set(body.jobIds)])
  }))
  // Hides someone's comment on the platform, or shows it again. Repeating it changes nothing.
  app.put('/v1/tenants/:org/responses/:response/hidden', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return setCommentHidden(context, org, z.uuid().parse(getRouterParam(event, 'response')), hideCommentSchema.parse(await readJson(event)))
  }))
  // Likes someone's comment as the account, or takes the like back. Repeating it changes nothing.
  app.put('/v1/tenants/:org/responses/:response/liked', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return setCommentLiked(context, org, z.uuid().parse(getRouterParam(event, 'response')), likeCommentSchema.parse(await readJson(event)))
  }))
  // Approved comment replies, keyed by request key so a cancel reaches a submission whose answer was lost.
  app.post('/v1/tenants/:org/replies', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const result = await submitReply(context, org, replySubmissionSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return { reply: result.reply }
  }))
  app.get('/v1/tenants/:org/replies', authed(async event => {
    const query = queries.replies.parse(getQuery(event))
    return { replies: await listReplies(context, organizationId.parse(getRouterParam(event, 'org')), [...new Set(query.requestKeys)]) }
  }))
  app.post('/v1/tenants/:org/replies/:key/cancel', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return cancelReply(context, org, requestKey.parse(getRouterParam(event, 'key')))
  }))
  app.post('/v1/tenants/:org/replies/:key/resolve', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const key = requestKey.parse(getRouterParam(event, 'key'))
    const body = bodies.sendOutcome.parse(await readJson(event))
    return resolveReply(context, org, key, body.outcome)
  }))
  // Deletes a reply this engine sent, on the platform. Repeating it changes nothing.
  app.post('/v1/tenants/:org/replies/:key/delete', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const key = requestKey.parse(getRouterParam(event, 'key'))
    return deleteSentReply(context, org, key, deleteReplySchema.parse(await readJson(event)))
  }))
  // Replaces on the platform the text of a reply this engine sent. The same text twice is the same as once.
  app.post('/v1/tenants/:org/replies/:key/edit', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const key = requestKey.parse(getRouterParam(event, 'key'))
    return editSentReply(context, org, key, editReplySchema.parse(await readJson(event)))
  }))
  // An approved comment on a video the tenant does not own, sent at once; a known request key returns what became of it.
  app.post('/v1/tenants/:org/engagement-comments', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const result = await sendEngagementComment(context, org, engagementCommentSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return { comment: result.comment }
  }))
  // Direct messages: conversations read from Messenger and Instagram, and messages sent once, keyed by request key.
  app.get('/v1/tenants/:org/conversations', authed(async event => {
    const query = queries.conversations.parse(getQuery(event))
    return listConversations(context, organizationId.parse(getRouterParam(event, 'org')), query)
  }))
  app.post('/v1/tenants/:org/conversations/sync', authed(async event => {
    const body = bodies.conversationSync.parse(await readJson(event))
    return requestConversationSync(context, organizationId.parse(getRouterParam(event, 'org')), body.channelId)
  }))
  app.get('/v1/tenants/:org/conversations/:conversation', authed(async event => getConversation(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'conversation')))))
  app.get('/v1/tenants/:org/conversations/:conversation/messages', authed(async event => {
    const query = queries.conversationMessages.parse(getQuery(event))
    return listConversationMessages(context, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'conversation')), query)
  }))
  // From the dashboard's verified Meta webhook receiver: IDs only, across tenants. The channels are read again; nothing here is trusted.
  app.post('/v1/meta/notifications', authed(async event => {
    const body = bodies.metaNotifications.parse(await readJson(event))
    return notifyMeta(context, body.objects)
  }))
  // From the same receiver: whether an Instagram login app registered here signed a notification its own app secret did not (docs/api.md, "Reading").
  app.post('/v1/meta/signature', authed(async event => {
    if (!String(event.req.headers.get('content-type') ?? '').startsWith('application/json')) throw new EngineError(415, 'unsupported_media_type', 'Expected application/json')
    const body = await readBody(event, maxNotificationBytes)
    return { signed: await signedByInstagramApp(context, body, event.req.headers.get('x-hub-signature-256') ?? undefined) }
  }))
  // From the dashboard's Meta webhook receiver: a WhatsApp notification as Meta sent it, with Meta's signature, which the engine
  // checks with the app of each number it names before storing anything (ADR 0006). Not tenant-scoped.
  app.post('/v1/whatsapp/notifications', authed(async event => {
    if (!String(event.req.headers.get('content-type') ?? '').startsWith('application/json')) throw new EngineError(415, 'unsupported_media_type', 'Expected application/json')
    const body = await readBody(event, maxNotificationBytes)
    return receiveWhatsAppNotification(context, body, event.req.headers.get('x-hub-signature-256') ?? undefined)
  }))
  // The operator's manual WhatsApp connect: a token for one number of a business account.
  app.post('/v1/tenants/:org/whatsapp/numbers', authed(async event => {
    const result = await connectWhatsAppNumber(context, organizationId.parse(getRouterParam(event, 'org')), whatsappConnectSchema.parse(await readJson(event)))
    event.res.status = 201
    return result
  }))
  // A Bluesky account, with an app password its owner made: used once, never stored.
  app.post('/v1/tenants/:org/bluesky/accounts', authed(async event => {
    const result = await connectBlueskyAccount(context, organizationId.parse(getRouterParam(event, 'org')), blueskyConnectSchema.parse(await readJson(event)))
    event.res.status = 201
    return result
  }))
  // A Telegram channel, through a bot its owner made and added there: its token is kept sealed.
  app.post('/v1/tenants/:org/telegram/channels', authed(async event => {
    const result = await connectTelegramChannel(context, organizationId.parse(getRouterParam(event, 'org')), telegramConnectSchema.parse(await readJson(event)))
    event.res.status = 201
    return result
  }))
  // A WhatsApp account linked by QR code or by a code typed on its phone, as WhatsApp Web is (ADR 0007): start, watch until linked, or give up.
  const links = () => {
    if (!context.whatsappLinks) throw new EngineError(503, 'platform_unavailable', 'WhatsApp linking is not available')
    return context.whatsappLinks
  }
  app.post('/v1/tenants/:org/whatsapp/links', authed(async event => {
    // Without a body, or an empty one: by QR code.
    const input = event.req.headers.get('content-type') ? pairingStartSchema.parse(await readJson(event)) : {}
    const link = await links().startPairing(organizationId.parse(getRouterParam(event, 'org')), input)
    event.res.status = 201
    return { link }
  }))
  app.get('/v1/tenants/:org/whatsapp/links/:link', authed(async event => {
    event.res.headers.set('cache-control', 'no-store')
    return { link: links().pairing(organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'link'))) }
  }))
  app.delete('/v1/tenants/:org/whatsapp/links/:link', authed(async event => links().cancelPairing(
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'link')))))
  // Reacts to a message the person sent, or takes the reaction away. Repeating it changes nothing.
  app.put('/v1/tenants/:org/conversations/:conversation/messages/:message/reaction', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return setMessageReaction(context, org, z.uuid().parse(getRouterParam(event, 'conversation')), z.uuid().parse(getRouterParam(event, 'message')),
      messageReactionSchema.parse(await readJson(event)))
  }))
  // Deletes for everyone a message the account sent. Repeating it changes nothing.
  app.post('/v1/tenants/:org/conversations/:conversation/messages/:message/delete', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return deleteSentMessage(context, org, z.uuid().parse(getRouterParam(event, 'conversation')), z.uuid().parse(getRouterParam(event, 'message')),
      deleteMessageSchema.parse(await readJson(event)))
  }))
  // Changes the text of a message the account sent. The same text twice is the same as once.
  app.post('/v1/tenants/:org/conversations/:conversation/messages/:message/edit', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return editSentMessage(context, org, z.uuid().parse(getRouterParam(event, 'conversation')), z.uuid().parse(getRouterParam(event, 'message')),
      editMessageSchema.parse(await readJson(event)))
  }))
  // Blocks the person of a conversation, or lets them write again. Repeating it changes nothing.
  app.put('/v1/tenants/:org/conversations/:conversation/blocked', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    return setPersonBlocked(context, org, z.uuid().parse(getRouterParam(event, 'conversation')), blockPersonSchema.parse(await readJson(event)))
  }))
  // A received attachment's bytes, read from the platform on request: a media ID is kept, never a URL.
  app.get('/v1/tenants/:org/conversations/:conversation/messages/:message/attachments/:index', authed(async event => {
    const file = await readAttachment(context, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'conversation')),
      z.uuid().parse(getRouterParam(event, 'message')), z.coerce.number().int().min(0).max(19).parse(getRouterParam(event, 'index')))
    const headers = new Headers({ 'content-type': file.mimeType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    if (file.sizeBytes !== null) headers.set('content-length', String(file.sizeBytes))
    if (file.name) headers.set('x-attachment-name', encodeURIComponent(file.name))
    // A failure part way through closes the connection, so the reader sees a short file.
    return new Response(file.body as ReadableStream<Uint8Array>, { headers })
  }))
  app.post('/v1/tenants/:org/messages', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const result = await submitMessage(context, org, messageSubmissionSchema.parse(await readJson(event)))
    event.res.status = result.created ? 201 : 200
    return { message: result.message }
  }))
  app.get('/v1/tenants/:org/messages', authed(async event => {
    const query = queries.messages.parse(getQuery(event))
    return { messages: await listOutgoingMessages(context, organizationId.parse(getRouterParam(event, 'org')), query) }
  }))
  app.post('/v1/tenants/:org/messages/:key/cancel', authed(async event => cancelMessage(context,
    organizationId.parse(getRouterParam(event, 'org')), requestKey.parse(getRouterParam(event, 'key')))))
  app.post('/v1/tenants/:org/messages/:key/resolve', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const key = requestKey.parse(getRouterParam(event, 'key'))
    const body = bodies.sendOutcome.parse(await readJson(event))
    return resolveMessage(context, org, key, body.outcome)
  }))
  // AI answers (ADR 0004): the tenant's answering settings, the draft outbox the dashboard pulls, and revisions a person asks for.
  app.get('/v1/tenants/:org/answering', authed(async event => getAnswering(context, organizationId.parse(getRouterParam(event, 'org')))))
  app.put('/v1/tenants/:org/answering', authed(async event => putAnswering(context, organizationId.parse(getRouterParam(event, 'org')),
    answeringPutSchema.parse(await readJson(event)))))
  app.get('/v1/drafts/outbox', authed(async event => {
    const query = queries.outbox.parse(getQuery(event))
    return listDraftOutbox(context, query.limit)
  }))
  app.post('/v1/drafts/outbox/ack', authed(async event => {
    const body = bodies.outboxAck.parse(await readJson(event))
    return ackDraftOutbox(context, [...new Set(body.ids)])
  }))
  app.post('/v1/tenants/:org/drafts/revise', authed(async event => reviseDraft(context, organizationId.parse(getRouterParam(event, 'org')),
    reviseSchema.parse(await readJson(event)))))
  // Webhooks: the tenant's endpoints, told of published posts, moving numbers and new comments.
  // Learned answers: what a person approved, reused for the same or similar items (ADR 0004).
  app.get('/v1/tenants/:org/learned-answers', authed(async event => listLearnedAnswers(context, organizationId.parse(getRouterParam(event, 'org')),
    learnedListQuery.parse(getQuery(event)))))
  app.delete('/v1/tenants/:org/learned-answers', authed(async event => deleteLearnedAnswers(context, organizationId.parse(getRouterParam(event, 'org')),
    learnedScopeQuery.parse(getQuery(event)))))
  app.patch('/v1/tenants/:org/learned-answers/:id', authed(async event => updateLearnedAnswer(context, organizationId.parse(getRouterParam(event, 'org')),
    z.uuid().parse(getRouterParam(event, 'id')), learnedUpdateSchema.parse(await readJson(event)))))
  app.delete('/v1/tenants/:org/learned-answers/:id', authed(async event => deleteLearnedAnswer(context, organizationId.parse(getRouterParam(event, 'org')),
    z.uuid().parse(getRouterParam(event, 'id')))))
  app.get('/v1/tenants/:org/webhooks', authed(async event => ({ webhooks: await listWebhooks(context, organizationId.parse(getRouterParam(event, 'org'))) })))
  app.post('/v1/tenants/:org/webhooks', authed(async event => {
    const org = organizationId.parse(getRouterParam(event, 'org'))
    const result = await createWebhook(context, org, webhookCreateSchema.parse(await readJson(event)))
    event.res.status = 201
    return result
  }))
  app.patch('/v1/tenants/:org/webhooks/:webhook', authed(async event => ({ webhook: await updateWebhook(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'webhook')), webhookUpdateSchema.parse(await readJson(event))) })))
  app.delete('/v1/tenants/:org/webhooks/:webhook', authed(async event => deleteWebhook(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'webhook')))))
  app.post('/v1/tenants/:org/webhooks/:webhook/rotate-secret', authed(async event => rotateWebhookSecret(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'webhook')))))
  app.post('/v1/tenants/:org/webhooks/:webhook/test', authed(async event => {
    const result = await testWebhook(context, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'webhook')))
    event.res.status = 202
    return result
  }))
  app.get('/v1/tenants/:org/webhooks/:webhook/deliveries', authed(async event => {
    const query = queries.deliveries.parse(getQuery(event))
    return { deliveries: await listDeliveries(context, organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'webhook')), query) }
  }))
  app.post('/v1/tenants/:org/webhooks/:webhook/deliveries/:delivery/redeliver', authed(async event => redeliver(context,
    organizationId.parse(getRouterParam(event, 'org')), z.uuid().parse(getRouterParam(event, 'webhook')), z.uuid().parse(getRouterParam(event, 'delivery')))))
  app.post('/v1/jobs/:id/resolve', authed(async event => resolveJob(context, z.uuid().parse(getRouterParam(event, 'id')),
    resolveJobSchema.parse(await readJson(event)))))
  // Deletes a post this engine published, on the platform. Repeating it changes nothing.
  app.post('/v1/jobs/:id/delete', authed(async event => deletePost(context, z.uuid().parse(getRouterParam(event, 'id')),
    deletePostSchema.parse(await readJson(event)))))
  // Replaces the text of a post this engine published, on the platform. Repeating it changes nothing.
  app.post('/v1/jobs/:id/edit', authed(async event => editPost(context, z.uuid().parse(getRouterParam(event, 'id')),
    editPostSchema.parse(await readJson(event)))))
  // Whether people can comment on a post this engine published: read from the platform, and switched there.
  app.get('/v1/jobs/:id/comments', authed(async event => readPostComments(context, z.uuid().parse(getRouterParam(event, 'id')),
    readPostCommentsSchema.parse(getQuery(event)))))
  app.put('/v1/jobs/:id/comments', authed(async event => setPostComments(context, z.uuid().parse(getRouterParam(event, 'id')),
    setPostCommentsSchema.parse(await readJson(event)))))
  // Which of the accounts invited as co-authors accepted: read from the platform.
  app.get('/v1/jobs/:id/collaborators', authed(async event => readCollaborators(context, z.uuid().parse(getRouterParam(event, 'id')),
    readCollaboratorsSchema.parse(getQuery(event)))))
  app.post('/v1/jobs/:id/follow-up/retry', authed(async event => retryFollowUp(context, z.uuid().parse(getRouterParam(event, 'id')),
    retryFollowUpSchema.parse(await readJson(event)))))
  app.post('/v1/jobs/:id/retry', authed(async event => retryJob(context, z.uuid().parse(getRouterParam(event, 'id')),
    retryJobSchema.parse(await readJson(event)))))
  app.post('/v1/jobs/:id/reconcile', authed(async event => {
    const body = bodies.reconcileJob.parse(await readJson(event))
    return reconcileJob(context, body.organizationId, z.uuid().parse(getRouterParam(event, 'id')))
  }))

  app.all('/**', defineHandler(event => respond(event, 404, { error: 'not_found', message: 'Route not found' })))
  return app

  function authed(handler: Handler) {
    return route(async event => {
      const header = event.req.headers.get('authorization') ?? ''
      const token = header.startsWith('Bearer ') ? header.slice(7) : ''
      if (!timingSafeEqual(digest(token), expected)) throw new EngineError(401, 'unauthorized', 'Invalid service token')
      return handler(event)
    })
  }
}

function route(handler: Handler) {
  return defineHandler(async event => {
    try {
      return await handler(event)
    } catch (error) {
      if (error instanceof EngineError) {
        if (error.retryAfterSeconds !== undefined) event.res.headers.set('retry-after', String(error.retryAfterSeconds))
        return respond(event, error.status, { error: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) })
      }
      if (error instanceof ZodError) return respond(event, 400, { error: 'invalid_request', message: 'Invalid request', issues: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) })
      if (error instanceof RateLimited) {
        // A platform's limit refused a read the route needed (YouTube's daily read share, for one): nothing past it was sent.
        // An end that passed while the request waited (reserved before the share's reset, refused after it): the limit has started over.
        const now = new Date()
        const until = error.until && error.until.getTime() > now.getTime() ? error.until : undefined
        event.res.headers.set('retry-after', String(retryAfterSeconds(error.until, now)))
        return respond(event, 429, { error: 'rate_limited', message: 'The platform\'s limit refused the read; try again later', ...(until ? { detail: { until: until.toISOString() } } : {}) })
      }
      const timeout = databaseTimeoutOf(error)
      if (timeout) {
        // A database limit ended the request and its transaction rolled back: worth trying again shortly.
        log('warn', 'request hit a database limit', { method: event.req.method, path: event.url.pathname, code: timeout, ...errorFields(error) })
        event.res.headers.set('retry-after', '5')
        return respond(event, 503, { error: 'database_busy', message: 'The database is busy; try again shortly' })
      }
      log('error', 'request failed', { method: event.req.method, path: event.url.pathname, ...errorFields(error) })
      return respond(event, 500, { error: 'internal', message: 'Internal error' })
    }
  })
}

function respond(event: H3Event, status: number, body: Record<string, unknown>) {
  event.res.status = status
  return body
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

async function readBody(event: H3Event, limit: number) {
  const length = Number(event.req.headers.get('content-length') ?? Number.NaN)
  if (!Number.isInteger(length) || length < 0) throw new EngineError(411, 'length_required', 'Content-Length is required')
  if (length > limit) throw new EngineError(413, 'too_large', 'Request body too large')
  const data = Buffer.from(await event.req.arrayBuffer())
  if (data.length > limit) throw new EngineError(413, 'too_large', 'Request body too large')
  return data
}

async function readJson(event: H3Event): Promise<unknown> {
  if (!String(event.req.headers.get('content-type') ?? '').startsWith('application/json')) throw new EngineError(415, 'unsupported_media_type', 'Expected application/json')
  const data = await readBody(event, maxJsonBytes)
  try { return JSON.parse(data.toString('utf8')) as unknown } catch { throw new EngineError(400, 'invalid_json', 'Invalid JSON') }
}
