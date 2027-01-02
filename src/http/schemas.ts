import { z } from 'zod'
import { outgoingMessageStates } from '../db/schema.js'
import { maxHistoryDays } from '../channel-metrics.js'
import { audioKinds } from '../platforms/types.js'
import { maxSearchLength } from '../search.js'

// The request bodies and queries the routes in src/http/app.ts parse, named
// so that the OpenAPI document (src/http/openapi.ts) is built from the very
// schemas the server validates with. Schemas that live with their feature
// (replies, messages, webhooks, answering…) are imported from there.

export const organizationId = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/)
export const identifier = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/)
const settings = z.record(z.string(), z.unknown()).refine(value => JSON.stringify(value).length <= 10_000, 'settings too large')

const submission = z.strictObject({
  organizationId,
  postId: identifier,
  revision: z.number().int().positive(),
  approvedByUserId: identifier,
  approvedAt: z.iso.datetime({ offset: true }),
  publishAt: z.iso.datetime({ offset: true }),
  // Empty only for channels whose format publishes no text (a story): checked per channel on submit.
  content: z.string().max(100_000),
  // Up to TikTok's 35 photos; each channel kind checks its own `maxMedia`.
  mediaIds: z.array(z.uuid()).max(35).default([]),
  // What a photo shows, for who cannot see it, by media ID. 1,000 characters is the least any platform takes.
  mediaDescriptions: z.record(z.uuid(), z.string().trim().min(1).max(1_000)).optional(),
  // `content` on a channel replaces the post's for that channel only.
  channels: z.array(z.strictObject({ channelId: z.uuid(), settings: settings.default({}), content: z.string().max(100_000).optional() })).min(1).max(20),
})
export const submitSchema = submission.refine(value => Object.keys(value.mediaDescriptions ?? {}).every(id => value.mediaIds.includes(id)), { path: ['mediaDescriptions'], message: 'describes a file the post does not have' })

/** A post still being written, to hear what its channels would refuse. */
export const checkPostSchema = submission.pick({ organizationId: true, content: true, mediaIds: true, channels: true })

/** A comma-separated list of UUIDs in a query string. */
export const uuidList = (max: number) => z.string().max(max * 37).transform(value => value.split(',')).pipe(z.array(z.uuid()).min(1).max(max))
export const requestKey = z.string().regex(/^[0-9a-f]{64}$/)
const requestKeyList = (max: number) => z.string().max(max * 65).transform(value => value.split(',')).pipe(z.array(requestKey).min(1).max(max))
export const cursor = z.string().min(1).max(500).regex(/^[A-Za-z0-9_-]+$/)

export const bodies = {
  connectStart: z.strictObject({ organizationId, providerAppId: identifier, accountIds: z.array(z.string().min(1).max(300)).min(1).max(50).optional() }),
  connectChoice: z.strictObject({ organizationId, state: z.string().min(1).max(500) }),
  connectFinish: z.strictObject({ organizationId, state: z.string().min(1).max(500), code: z.string().min(1).max(4_000) }),
  eraseTenant: z.strictObject({ confirm: organizationId }),
  publishing: z.strictObject({ paused: z.boolean(), pausedChannelIds: z.array(z.uuid()).max(1_000),
    maxPostsPerChannelPerDay: z.number().int().min(1).max(100).optional(), timeZone: z.string().min(1).max(64).optional() }),
  /** Files something not sent yet still uses. */
  keepMedia: z.strictObject({ mediaIds: z.array(z.uuid()).min(1).max(500), until: z.iso.datetime({ offset: true }) }),
  /** One revision of a post: cancel and restore. */
  revision: z.strictObject({ organizationId, postId: identifier, revision: z.number().int().positive() }),
  watchResponses: z.strictObject({ jobIds: z.array(z.uuid()).min(1).max(20) }),
  /** What a person found on the platform for an uncertain reply or message. */
  sendOutcome: z.strictObject({ outcome: z.enum(['sent', 'not_sent']) }),
  conversationSync: z.strictObject({ channelId: z.uuid().optional() }),
  metaNotifications: z.strictObject({ objects: z.array(z.strictObject({ object: z.enum(['page', 'instagram']), id: z.string().regex(/^\d{1,30}$/),
    /** The posts that have a new comment, by any ID Meta gives them; without it, the messages have news. */
    posts: z.array(z.string().regex(/^\d{1,30}(_\d{1,30})?$/)).min(1).max(100).optional(),
    /** Messages somebody put a reaction on, or took one from. */
    reactedTo: z.array(z.string().regex(/^[A-Za-z0-9_.=:+/-]{1,400}$/)).min(1).max(100).optional(),
    /** Captions, or comments, that name the Instagram account. */
    mentionedIn: z.array(z.strictObject({ mediaId: z.string().regex(/^\d{1,30}$/), commentId: z.string().regex(/^\d{1,30}$/).optional() })).min(1).max(100).optional() })
    .refine(value => [value.posts, value.reactedTo, value.mentionedIn].filter(Boolean).length < 2, 'posts, reactedTo and mentionedIn go in objects of their own')
    .refine(value => !value.mentionedIn || value.object === 'instagram', 'mentionedIn is for Instagram accounts')).min(1).max(100) }),
  outboxAck: z.strictObject({ ids: z.array(z.uuid()).min(1).max(200) }),
  reconcileJob: z.strictObject({ organizationId }),
}

/** Words to look for in what is stored. */
const search = z.string().trim().min(1).max(maxSearchLength).regex(/^\P{Cc}*$/u)

export const queries = {
  mediaUpload: z.object({ name: z.string().min(1).max(255).regex(/^[^/\\\r\n]+$/) }),
  media: z.object({ ids: uuidList(100) }),
  audio: z.object({ q: z.string().trim().max(200).optional(), kind: z.enum(audioKinds).default('music') }),
  jobs: z.object({ organizationId, postId: identifier }),
  jobAttempts: z.object({ organizationId, jobIds: uuidList(20) }),
  metrics: z.object({ jobIds: z.string().max(4_000) }),
  deletedPosts: z.object({ since: z.iso.datetime() }),
  metricsHistory: z.object({ jobIds: uuidList(20) }),
  metricsDays: z.object({ jobIds: uuidList(20), days: z.coerce.number().int().min(1).max(90).default(30) }),
  channelMetrics: z.object({ channelIds: uuidList(100).optional(), days: z.coerce.number().int().min(1).max(maxHistoryDays).default(30) }),
  outsidePosts: z.object({ since: z.iso.datetime({ offset: true }).optional(), before: cursor.optional(), limit: z.coerce.number().int().min(1).max(500).default(200) })
    .refine(query => query.since || !query.before, 'before needs since'),
  metricsRollups: z.object({ channelIds: uuidList(100).optional(), days: z.coerce.number().int().min(1).max(maxHistoryDays).default(28) }),
  responses: z.object({ jobIds: uuidList(50).optional(), channelId: z.uuid().optional(), search: search.optional(), after: cursor.optional(), before: cursor.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })
    .refine(query => !query.after || !query.before, 'after or before, not both'),
  replies: z.object({ requestKeys: requestKeyList(50) }),
  conversations: z.object({ channelId: z.uuid().optional(), search: search.optional(), after: cursor.optional(), limit: z.coerce.number().int().min(1).max(100).default(25) }),
  mentions: z.object({ channelId: z.uuid().optional(), after: cursor.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
  conversationMessages: z.object({ before: cursor.optional(), limit: z.coerce.number().int().min(1).max(100).default(20) }),
  messages: z.object({
    conversationId: z.uuid().optional(),
    state: z.enum(outgoingMessageStates).optional(),
    // Comma-separated or repeated, like the replies list.
    requestKeys: z.union([z.string(), z.array(z.string()).max(100)]).optional()
      .transform(value => value === undefined ? undefined : [...new Set([value].flat().join(',').split(','))]).pipe(z.array(requestKey).min(1).max(100).optional()),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
  outbox: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
  deliveries: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), state: z.enum(['pending', 'delivered', 'failed']).optional() }),
}
