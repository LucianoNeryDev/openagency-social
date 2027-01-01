import { z } from 'zod'
import { accountConnectSchema, accountSlotSchema } from '../vault.js'
import { answeringPutSchema } from '../answering/settings.js'
import { reviseSchema } from '../answering/revise.js'
import { learnedListQuery, learnedScopeQuery, learnedUpdateSchema } from '../answering/learning.js'
import { retryFollowUpSchema } from '../jobs/follow-ups.js'
import { resolveJobSchema, retryJobSchema } from '../jobs/service.js'
import { deletePostSchema } from '../post-deletion.js'
import { readCollaboratorsSchema } from '../collaborators.js'
import { readPostCommentsSchema, setPostCommentsSchema } from '../post-comments.js'
import { editPostSchema } from '../post-editing.js'
import { messageSubmissionSchema } from '../messages.js'
import { replySubmissionSchema } from '../replies.js'
import { engagementCommentSchema } from '../engagement.js'
import { answerInviteSchema } from '../collaboration-invites.js'
import { deleteMentionAnswerSchema, mentionAnswerSchema } from '../mention-answers.js'
import { mentionRepostSchema } from '../mention-reposts.js'
import { deleteMessageSchema, editMessageSchema } from '../message-changes.js'
import { blockPersonSchema } from '../person-block.js'
import { likeCommentSchema, messageReactionSchema } from '../reactions.js'
import { deleteReplySchema, editReplySchema, hideCommentSchema } from '../moderation.js'
import { webhookCreateSchema, webhookUpdateSchema } from '../webhooks.js'
import { whatsappConnectSchema } from '../whatsapp.js'
import { pairingStartSchema } from '../whatsapp-links.js'
import { blueskyConnectSchema } from '../bluesky.js'
import { telegramConnectSchema } from '../telegram.js'
import { bodies, checkPostSchema, organizationId, queries, requestKey, submitSchema } from './schemas.js'

// The engine's routes as OpenAPI 3.1, built from the zod schemas the routes
// parse (src/http/schemas.ts and the feature modules). Request bodies,
// queries and path parameters are exact; responses name their status codes,
// and docs/api.md describes their bodies. `pnpm openapi` writes
// docs/openapi.json; tests/openapi.test.ts fails when the file, or the route
// list below, differs from what the server serves.

type Schema = z.ZodType
interface Operation {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete'
  path: string
  tag: string
  summary: string
  body?: Schema
  /** A raw body, not JSON. */
  rawBody?: { contentType: string, description: string }
  query?: z.ZodObject
  /** The success status, 200 when left out; a second one for an idempotent repeat. */
  status?: number
  repeat?: number
  /** Binary or text success body. */
  produces?: string
  public?: boolean
}

export const operations: Operation[] = [
  { method: 'get', path: '/healthz', tag: 'Health', summary: 'Liveness', public: true },
  { method: 'get', path: '/readyz', tag: 'Health', summary: 'Readiness: database, publishing, answering and retention health', public: true },
  { method: 'post', path: '/v1/connect/start', tag: 'Channels', summary: 'Start an OAuth connection through a provider app', body: bodies.connectStart },
  { method: 'post', path: '/v1/connect/finish', tag: 'Channels', summary: 'Finish an OAuth connection and store its channels', body: bodies.connectFinish },
  { method: 'post', path: '/v1/connect/choice', tag: 'Channels', summary: 'What a sign-in that gave several accounts offers to pick from', body: bodies.connectChoice },
  { method: 'delete', path: '/v1/tenants/:org', tag: 'Tenants', summary: 'Erase everything the engine holds for a tenant', body: bodies.eraseTenant },
  { method: 'post', path: '/v1/tenants/:org/telegram/channels', tag: 'Channels', summary: 'Connect a Telegram channel with its bot\'s token', body: telegramConnectSchema, status: 201 },
  { method: 'post', path: '/v1/tenants/:org/bluesky/accounts', tag: 'Channels', summary: 'Connect a Bluesky account with an app password', body: blueskyConnectSchema, status: 201 },
  { method: 'get', path: '/v1/tenants/:org/channels', tag: 'Channels', summary: 'List the tenant\'s channels' },
  { method: 'post', path: '/v1/tenants/:org/channels/:channel/disable', tag: 'Channels', summary: 'Disable a channel and delete its credential and third-party data' },
  { method: 'get', path: '/v1/tenants/:org/channels/:channel/place', tag: 'Channels', summary: 'Read the account\'s own place, for a post to say it is at' },
  { method: 'get', path: '/v1/tenants/:org/channels/:channel/audience', tag: 'Analytics', summary: 'Who follows or watches the channel, by age, gender, country and city' },
  { method: 'get', path: '/v1/tenants/:org/channels/:channel/audio', tag: 'Channels', summary: 'Find a track of the platform\'s library, for a reel to play', query: queries.audio },
  { method: 'get', path: '/v1/tenants/:org/publishing', tag: 'Publishing', summary: 'Read pause, daily limit and time zone' },
  { method: 'put', path: '/v1/tenants/:org/publishing', tag: 'Publishing', summary: 'Set pause, daily limit and time zone', body: bodies.publishing },
  { method: 'post', path: '/v1/tenants/:org/media', tag: 'Media', summary: 'Upload a media file', query: queries.mediaUpload, status: 201,
    rawBody: { contentType: 'application/octet-stream', description: 'The file\'s bytes, with its own Content-Type (image/jpeg, image/png, video/mp4, video/quicktime, audio/mp4, application/pdf)' } },
  { method: 'get', path: '/v1/tenants/:org/media', tag: 'Media', summary: 'Which of these files are still there', query: queries.media },
  { method: 'post', path: '/v1/tenants/:org/media/keep', tag: 'Media', summary: 'Keep files that something not sent yet still uses', body: bodies.keepMedia },
  { method: 'get', path: '/v1/tenants/:org/media/:media', tag: 'Media', summary: 'Read a media file\'s bytes', produces: 'application/octet-stream' },
  { method: 'get', path: '/v1/browser-runner', tag: 'Browser runner (experimental)', summary: 'The runner\'s public key and takeover address' },
  { method: 'get', path: '/v1/tenants/:org/browser-accounts', tag: 'Browser runner (experimental)', summary: 'List browser accounts, without secrets' },
  { method: 'get', path: '/v1/tenants/:org/browser-accounts/slot', tag: 'Browser runner (experimental)', summary: 'The account ID and key to seal a login with',
    query: accountSlotSchema },
  { method: 'post', path: '/v1/tenants/:org/browser-accounts', tag: 'Browser runner (experimental)', summary: 'Add a browser account and its channel, the login sealed',
    body: accountConnectSchema, status: 201, repeat: 200 },
  { method: 'post', path: '/v1/tenants/:org/browser-accounts/:account/login', tag: 'Browser runner (experimental)', summary: 'Start a login through the runner' },
  { method: 'get', path: '/v1/tenants/:org/browser-accounts/:account/login/:action', tag: 'Browser runner (experimental)', summary: 'Check a login\'s progress' },
  { method: 'post', path: '/v1/jobs', tag: 'Jobs', summary: 'Submit an approved revision: one job per channel', body: submitSchema, status: 201, repeat: 200 },
  { method: 'post', path: '/v1/jobs/check', tag: 'Jobs', summary: 'What each channel would refuse of a post still being written; creates nothing', body: checkPostSchema },
  { method: 'post', path: '/v1/jobs/cancel', tag: 'Jobs', summary: 'Cancel a revision\'s queued jobs', body: bodies.revision },
  { method: 'post', path: '/v1/jobs/restore', tag: 'Jobs', summary: 'Bring back jobs a pause cancelled', body: bodies.revision },
  { method: 'get', path: '/v1/jobs', tag: 'Jobs', summary: 'List a post\'s jobs', query: queries.jobs },
  { method: 'get', path: '/v1/jobs/attempts', tag: 'Jobs', summary: 'Delivery timeline: the attempts of up to 20 jobs, with outcomes and errors', query: queries.jobAttempts },
  { method: 'get', path: '/v1/engine/metrics', tag: 'Health', summary: 'Prometheus gauges for the queue, channels, replies, messages and webhooks', produces: 'text/plain' },
  { method: 'get', path: '/v1/tenants/:org/deleted-posts', tag: 'Jobs', summary: 'Posts deleted since a time, by a person or on the platform', query: queries.deletedPosts },
  { method: 'get', path: '/v1/tenants/:org/metrics', tag: 'Analytics', summary: 'Latest numbers of published jobs', query: queries.metrics },
  { method: 'get', path: '/v1/tenants/:org/metrics/history', tag: 'Analytics', summary: 'Metric samples of published jobs, oldest first', query: queries.metricsHistory },
  { method: 'get', path: '/v1/tenants/:org/metrics/days', tag: 'Analytics', summary: 'Daily numbers of published jobs, oldest first', query: queries.metricsDays },
  { method: 'get', path: '/v1/tenants/:org/channel-metrics', tag: 'Analytics', summary: 'Account numbers and their history', query: queries.channelMetrics },
  { method: 'get', path: '/v1/tenants/:org/metrics/rollups', tag: 'Analytics', summary: 'Stored per-channel daily rollups', query: queries.metricsRollups },
  { method: 'get', path: '/v1/tenants/:org/outside-posts', tag: 'Comments', summary: 'Posts made outside the engine: the newest, or every one since a time with its totals', query: queries.outsidePosts },
  { method: 'get', path: '/v1/tenants/:org/post-imports', tag: 'Analytics', summary: 'How the import of each channel\'s older posts goes' },
  { method: 'post', path: '/v1/tenants/:org/channels/:channel/post-import', tag: 'Analytics', summary: 'Import a channel\'s older posts again, for those that are missing' },
  { method: 'get', path: '/v1/tenants/:org/channels/:channel/invites', tag: 'Comments', summary: 'Invitations to be co-author of a post of others, still to be answered' },
  { method: 'put', path: '/v1/tenants/:org/channels/:channel/invites/:media', tag: 'Comments', summary: 'Accept or decline an invitation to be co-author', body: answerInviteSchema },
  { method: 'get', path: '/v1/tenants/:org/mentions', tag: 'Comments', summary: 'Posts of others that tag, mention or quote the accounts, newest first', query: queries.mentions },
  { method: 'post', path: '/v1/tenants/:org/mentions/:mention/answer', tag: 'Comments', summary: 'Answer a mention as the account', body: mentionAnswerSchema, status: 201, repeat: 200 },
  { method: 'post', path: '/v1/tenants/:org/mentions/:mention/answer/delete', tag: 'Comments', summary: 'Delete the answer sent to a mention', body: deleteMentionAnswerSchema },
  { method: 'post', path: '/v1/tenants/:org/mentions/:mention/repost', tag: 'Comments', summary: 'Repost a mention as the account, once', body: mentionRepostSchema, status: 201, repeat: 200 },
  { method: 'post', path: '/v1/tenants/:org/mentions/:mention/repost/undo', tag: 'Comments', summary: 'Take back the repost of a mention', body: mentionRepostSchema },
  { method: 'get', path: '/v1/tenants/:org/responses', tag: 'Comments', summary: 'Comments on published posts, and how reading them goes', query: queries.responses },
  { method: 'post', path: '/v1/tenants/:org/responses/watch', tag: 'Comments', summary: 'Read these posts\' comments every 30 seconds for five minutes', body: bodies.watchResponses },
  { method: 'put', path: '/v1/tenants/:org/responses/:response/hidden', tag: 'Comments', summary: 'Hide a comment on the platform, or show it again', body: hideCommentSchema },
  { method: 'put', path: '/v1/tenants/:org/responses/:response/liked', tag: 'Comments', summary: 'Like a comment as the account, or take the like back', body: likeCommentSchema },
  { method: 'post', path: '/v1/tenants/:org/replies', tag: 'Comments', summary: 'Submit an approved comment reply', body: replySubmissionSchema, status: 201, repeat: 200 },
  { method: 'get', path: '/v1/tenants/:org/replies', tag: 'Comments', summary: 'Read replies by request key', query: queries.replies },
  { method: 'post', path: '/v1/tenants/:org/replies/:key/cancel', tag: 'Comments', summary: 'Cancel a reply, or a submission still on its way' },
  { method: 'post', path: '/v1/tenants/:org/replies/:key/resolve', tag: 'Comments', summary: 'Settle an uncertain reply', body: bodies.sendOutcome },
  { method: 'post', path: '/v1/tenants/:org/replies/:key/delete', tag: 'Comments', summary: 'Delete a sent reply on the platform', body: deleteReplySchema },
  { method: 'post', path: '/v1/tenants/:org/replies/:key/edit', tag: 'Comments', summary: 'Replace the text of a sent reply on the platform', body: editReplySchema },
  { method: 'post', path: '/v1/tenants/:org/engagement-comments', tag: 'Comments', summary: 'Send an approved comment on a YouTube video or X post', body: engagementCommentSchema, status: 201, repeat: 200 },
  { method: 'get', path: '/v1/tenants/:org/conversations', tag: 'Direct messages', summary: 'List conversations', query: queries.conversations },
  { method: 'post', path: '/v1/tenants/:org/conversations/sync', tag: 'Direct messages', summary: 'Ask for a conversation read now', body: bodies.conversationSync },
  { method: 'get', path: '/v1/tenants/:org/conversations/:conversation', tag: 'Direct messages', summary: 'Read one conversation' },
  { method: 'get', path: '/v1/tenants/:org/conversations/:conversation/messages', tag: 'Direct messages', summary: 'A conversation\'s messages, newest first',
    query: queries.conversationMessages },
  { method: 'post', path: '/v1/meta/notifications', tag: 'Notifications', summary: 'Pages and Instagram accounts Meta says have new messages or reactions, posts of theirs with a new comment, or posts of others that name them (IDs only)', body: bodies.metaNotifications },
  { method: 'post', path: '/v1/meta/signature', tag: 'Notifications', summary: 'Whether an Instagram login app registered here signed a notification, by its X-Hub-Signature-256',
    rawBody: { contentType: 'application/json', description: 'The raw body Meta signed, at most 1.1 MB' } },
  { method: 'post', path: '/v1/whatsapp/notifications', tag: 'Notifications', summary: 'A WhatsApp notification as Meta sent it, with its X-Hub-Signature-256',
    rawBody: { contentType: 'application/json', description: 'The raw body Meta signed, at most 1.1 MB' } },
  { method: 'post', path: '/v1/tenants/:org/whatsapp/numbers', tag: 'Direct messages', summary: 'Connect a WhatsApp business number with an operator token',
    body: whatsappConnectSchema, status: 201 },
  { method: 'post', path: '/v1/tenants/:org/whatsapp/links', tag: 'Direct messages', summary: 'Start linking a WhatsApp account by QR code, or by a code for a phone number (unofficial)', body: pairingStartSchema, status: 201 },
  { method: 'get', path: '/v1/tenants/:org/whatsapp/links/:link', tag: 'Direct messages', summary: 'A pairing\'s state and its QR code or code' },
  { method: 'delete', path: '/v1/tenants/:org/whatsapp/links/:link', tag: 'Direct messages', summary: 'Give up a pairing' },
  { method: 'put', path: '/v1/tenants/:org/conversations/:conversation/messages/:message/reaction', tag: 'Direct messages',
    summary: 'React to a message the person sent, or take the reaction away', body: messageReactionSchema },
  { method: 'post', path: '/v1/tenants/:org/conversations/:conversation/messages/:message/delete', tag: 'Direct messages',
    summary: 'Delete for everyone a message the account sent', body: deleteMessageSchema },
  { method: 'post', path: '/v1/tenants/:org/conversations/:conversation/messages/:message/edit', tag: 'Direct messages',
    summary: 'Change the text of a message the account sent', body: editMessageSchema },
  { method: 'put', path: '/v1/tenants/:org/conversations/:conversation/blocked', tag: 'Direct messages',
    summary: 'Block the person of a conversation, or let them write again', body: blockPersonSchema },
  { method: 'get', path: '/v1/tenants/:org/conversations/:conversation/messages/:message/attachments/:index', tag: 'Direct messages',
    summary: 'A received attachment\'s bytes, read from the platform', produces: 'application/octet-stream' },
  { method: 'post', path: '/v1/tenants/:org/messages', tag: 'Direct messages', summary: 'Submit an approved direct message', body: messageSubmissionSchema, status: 201, repeat: 200 },
  { method: 'get', path: '/v1/tenants/:org/messages', tag: 'Direct messages', summary: 'List outgoing messages', query: queries.messages },
  { method: 'post', path: '/v1/tenants/:org/messages/:key/cancel', tag: 'Direct messages', summary: 'Cancel a message, or a submission still on its way' },
  { method: 'post', path: '/v1/tenants/:org/messages/:key/resolve', tag: 'Direct messages', summary: 'Settle an uncertain message', body: bodies.sendOutcome },
  { method: 'get', path: '/v1/tenants/:org/answering', tag: 'AI answers', summary: 'Read the tenant\'s answering settings' },
  { method: 'put', path: '/v1/tenants/:org/answering', tag: 'AI answers', summary: 'Replace the tenant\'s answering settings', body: answeringPutSchema },
  { method: 'get', path: '/v1/drafts/outbox', tag: 'AI answers', summary: 'Engine drafts waiting for the control plane, every tenant', query: queries.outbox },
  { method: 'post', path: '/v1/drafts/outbox/ack', tag: 'AI answers', summary: 'Acknowledge drafts the control plane stored', body: bodies.outboxAck },
  { method: 'post', path: '/v1/tenants/:org/drafts/revise', tag: 'AI answers', summary: 'Ask the drafting model for a revised draft', body: reviseSchema },
  { method: 'get', path: '/v1/tenants/:org/learned-answers', tag: 'AI answers', summary: 'List learned answers', query: learnedListQuery },
  { method: 'delete', path: '/v1/tenants/:org/learned-answers', tag: 'AI answers', summary: 'Delete learned answers in a scope', query: learnedScopeQuery },
  { method: 'patch', path: '/v1/tenants/:org/learned-answers/:id', tag: 'AI answers', summary: 'Change a learned answer\'s text', body: learnedUpdateSchema },
  { method: 'delete', path: '/v1/tenants/:org/learned-answers/:id', tag: 'AI answers', summary: 'Delete a learned answer' },
  { method: 'get', path: '/v1/tenants/:org/webhooks', tag: 'Webhooks', summary: 'List webhooks, without secrets' },
  { method: 'post', path: '/v1/tenants/:org/webhooks', tag: 'Webhooks', summary: 'Register a webhook; the secret is returned once', body: webhookCreateSchema, status: 201 },
  { method: 'patch', path: '/v1/tenants/:org/webhooks/:webhook', tag: 'Webhooks', summary: 'Change a webhook', body: webhookUpdateSchema },
  { method: 'delete', path: '/v1/tenants/:org/webhooks/:webhook', tag: 'Webhooks', summary: 'Delete a webhook and its delivery log' },
  { method: 'post', path: '/v1/tenants/:org/webhooks/:webhook/rotate-secret', tag: 'Webhooks', summary: 'New secret; the previous one signs for 24 hours' },
  { method: 'post', path: '/v1/tenants/:org/webhooks/:webhook/test', tag: 'Webhooks', summary: 'Queue a webhook.test event', status: 202 },
  { method: 'get', path: '/v1/tenants/:org/webhooks/:webhook/deliveries', tag: 'Webhooks', summary: 'The newest deliveries, without bodies', query: queries.deliveries },
  { method: 'post', path: '/v1/tenants/:org/webhooks/:webhook/deliveries/:delivery/redeliver', tag: 'Webhooks', summary: 'Send a delivery again, same ID and body' },
  { method: 'post', path: '/v1/jobs/:id/resolve', tag: 'Jobs', summary: 'A person settles an uncertain job', body: resolveJobSchema },
  { method: 'post', path: '/v1/jobs/:id/reconcile', tag: 'Jobs', summary: 'Read the platform to settle an uncertain job', body: bodies.reconcileJob },
  { method: 'post', path: '/v1/jobs/:id/retry', tag: 'Jobs', summary: 'Send one failed job again after approval', body: retryJobSchema },
  { method: 'post', path: '/v1/jobs/:id/follow-up/retry', tag: 'Jobs', summary: 'Try a published post\'s failed first comment again, or go on with its thread, after approval', body: retryFollowUpSchema },
  { method: 'post', path: '/v1/jobs/:id/delete', tag: 'Jobs', summary: 'Delete a published post on the platform', body: deletePostSchema },
  { method: 'post', path: '/v1/jobs/:id/edit', tag: 'Jobs', summary: 'Replace the text of a published post on the platform', body: editPostSchema },
  { method: 'get', path: '/v1/jobs/:id/comments', tag: 'Jobs', summary: 'Whether people can comment on a published post', query: readPostCommentsSchema },
  { method: 'put', path: '/v1/jobs/:id/comments', tag: 'Jobs', summary: 'Turn the comments of a published post off or on', body: setPostCommentsSchema },
  { method: 'get', path: '/v1/jobs/:id/collaborators', tag: 'Jobs', summary: 'Which co-authors a published post invited accepted', query: readCollaboratorsSchema },
]

function jsonSchema(schema: Schema) {
  const generated = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
  delete generated.$schema
  return generated
}

function pathParameter(name: string) {
  const schema = name === 'org' ? organizationId : name === 'key' ? requestKey : name === 'index' ? z.coerce.number().int().min(0).max(19) : z.uuid()
  return { name, in: 'path', required: true, schema: jsonSchema(schema) }
}

function queryParameters(query: z.ZodObject) {
  const schema = jsonSchema(query) as { properties?: Record<string, unknown>, required?: string[] }
  return Object.entries(schema.properties ?? {}).map(([name, value]) => ({ name, in: 'query', required: (schema.required ?? []).includes(name), schema: value }))
}

const errorResponse = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }

export function buildOpenApi() {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const operation of operations) {
    const path = operation.path.replace(/:([A-Za-z]+)/g, '{$1}')
    const parameters = [...[...operation.path.matchAll(/:([A-Za-z]+)/g)].map(match => pathParameter(match[1]!)),
      ...(operation.query ? queryParameters(operation.query) : [])]
    const success = operation.produces
      ? { description: 'OK', content: { [operation.produces]: { schema: { type: 'string', ...(operation.produces === 'text/plain' ? {} : { format: 'binary' }) } } } }
      : { description: 'OK; docs/api.md describes the body', content: { 'application/json': { schema: { type: 'object' } } } }
    const responses: Record<string, unknown> = { [String(operation.status ?? 200)]: success }
    if (operation.repeat) responses[String(operation.repeat)] = { ...success, description: 'The same request again: the stored result' }
    if (!operation.public) Object.assign(responses, { 400: errorResponse, 401: errorResponse, 404: errorResponse, 409: errorResponse, 429: errorResponse, 503: errorResponse })
    paths[path] = { ...paths[path], [operation.method]: {
      operationId: `${operation.method}${operation.path.replace(/[/:-]+([a-z])/g, (_, letter: string) => letter.toUpperCase()).replace(/[^A-Za-z0-9]/g, '')}`,
      tags: [operation.tag], summary: operation.summary,
      ...(operation.public ? { security: [] } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(operation.body ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchema(operation.body) } } } } : {}),
      ...(operation.rawBody ? { requestBody: { required: true, description: operation.rawBody.description,
        content: { [operation.rawBody.contentType]: { schema: { type: 'string', format: 'binary' } } } } } : {}),
      responses,
    } }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'OpenAgency Social engine API',
      version: '0.1.0',
      description: 'The API a control plane calls to have approved social media work executed. Generated from the request schemas the server validates with '
        + '(src/http/openapi.ts); docs/api.md describes behaviour and response bodies.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: 'http://127.0.0.1:3410', description: 'The engine binds to loopback' }],
    security: [{ serviceToken: [] }],
    paths,
    components: {
      securitySchemes: { serviceToken: { type: 'http', scheme: 'bearer', description: 'SERVICE_TOKEN, shared with the control plane' } },
      schemas: {
        Error: { type: 'object', required: ['error', 'message'], properties: { error: { type: 'string', description: 'A stable code, such as not_found or revision_conflict' },
          message: { type: 'string' }, detail: { type: 'object' }, issues: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } } } } } },
      },
    },
  }
}
