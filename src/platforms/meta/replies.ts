import { z } from 'zod'
import { pickOwnReply, type ReplyCandidate } from '../reply-match.js'
import type { CommentsOpenOutcome, DeletePostInput, DeletePostOutcome, DeleteReplyInput, EditPostInput, EditPostOutcome, DeleteReplyOutcome, EditReplyInput, EditReplyOutcome, FindReplyInput, FindReplyOutcome, HideCommentInput, HideCommentOutcome, LikeCommentInput, LikeCommentOutcome, ReplyInput, ReplyOutcome, ReplyTargetInput, ReplyTargetOutcome, SetCommentsOpenInput } from '../types.js'
import { rateLimited } from './classify.js'
import { GraphError, type GraphCall, type GraphClient } from './graph.js'

const createdSchema = z.object({ id: z.string().min(1).max(200) })
const paging = z.object({ cursors: z.object({ after: z.string().max(1_000).optional() }).optional(), next: z.string().optional() }).optional()
const facebookRepliesSchema = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(200),
    message: z.string().optional(),
    created_time: z.string().max(40).optional(),
    // Only compared with the Page's ID; never stored.
    from: z.object({ id: z.string().max(200).optional() }).optional(),
    permalink_url: z.string().optional(),
  })).max(100),
  paging,
})
/** `user` comes back only on comments the app user (the account itself) wrote. */
export const instagramUserSchema = z.union([z.object({ id: z.string().max(200) }), z.string().max(200)]).optional()
const instagramRepliesSchema = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(200),
    text: z.string().optional(),
    timestamp: z.string().max(40).optional(),
    username: z.string().max(200).optional(),
    user: instagramUserSchema,
  })).max(100),
  paging,
})

const parentSchema = z.object({ id: z.string().min(1).max(200), parent: z.object({ id: z.string().min(1).max(200) }).optional() })

/** Pages of replies read when looking for an uncertain reply. */
const findPages = 5
/** Instagram's page size for a comment's replies; Meta documents no maximum for this edge. */
const instagramPageSize = 50
/** Steps read up a Facebook thread to its top-level comment. */
const maxThreadSteps = 10

/** A Meta permission named in an error message ("(#200) Requires pages_manage_engagement permission"), if any. */
export function namedPermission(message: string, expected: string) {
  if (message.includes(expected)) return expected
  return /\b(?:pages|instagram|threads|ads|business|read)_[a-z_]+\b/.exec(message)?.[0]
}

/** Whether an Instagram comment is the account's own: `user` names it, or the username is the account's. */
export function instagramOwnComment(comment: { user?: { id: string } | string, username?: string }, account: { externalId: string, handle?: string | undefined }) {
  const user = typeof comment.user === 'string' ? comment.user : comment.user?.id
  if (user !== undefined && user === account.externalId) return true
  return Boolean(account.handle && comment.username && comment.username.toLowerCase() === account.handle.toLowerCase())
}

/**
 * Classifies a failed reply request. Only a request that may have reached
 * Meta without a readable answer is uncertain; a refusal is definite.
 */
export function classifyReply(error: unknown, permission: string): ReplyOutcome {
  if (!(error instanceof GraphError)) return { kind: 'uncertain', code: 'unexpected_response', detail: 'Unreadable success response' }
  const failure = error.failure
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'late') return { kind: 'failed', retryable: false, code: 'too_late', detail: error.message }
  if (failure.kind === 'lost') return { kind: 'uncertain', code: 'response_lost', detail: error.message }
  const code = failure.code ?? 0
  const detail = `HTTP ${failure.status} code ${code}${failure.subcode ? `/${failure.subcode}` : ''}: ${failure.message}`
  const coded = failure.code === undefined ? {} : { platformCode: failure.code }
  if (code === 190 || code === 102) return { kind: 'failed', retryable: false, code: 'channel_inactive', detail, reauth: true, ...coded }
  if (code === 10 || (code >= 200 && code <= 299)) {
    // Only a refusal that names the permission says the grant lacks it; any
    // other permission error is about this comment (a hidden commenter, a
    // restricted thread) and fails just this reply.
    const named = namedPermission(failure.message, permission)
    return named ? { kind: 'failed', retryable: false, code: 'missing_permission', detail, permission: named, ...coded }
      : { kind: 'failed', retryable: false, code: 'reply_not_allowed', detail, ...coded }
  }
  if (rateLimited(error)) return { kind: 'failed', retryable: true, code: 'rate_limited', detail, ...coded }
  if (code === 100 && failure.subcode === 33) return { kind: 'failed', retryable: false, code: 'comment_gone', detail, ...coded }
  if (failure.transient || failure.status >= 500) return { kind: 'uncertain', code: 'platform_error', detail }
  return { kind: 'failed', retryable: false, code: 'rejected', detail, ...coded }
}

/** A reply under a Facebook comment, as the Page: `POST /{comment-id}/comments`. Needs `pages_manage_engagement`. */
export async function facebookReply(graph: GraphClient, call: GraphCall, input: ReplyInput): Promise<ReplyOutcome> {
  let created: z.infer<typeof createdSchema>
  try {
    created = createdSchema.parse(await graph.request('POST', `/${input.targetExternalId}/comments`, { ...call, deadlineInMs: input.deadlineInMs, form: { message: input.text } }))
  } catch (error) {
    return classifyReply(error, 'pages_manage_engagement')
  }
  return { kind: 'sent', externalId: created.id }
}

/** A reply under an Instagram comment: `POST /{ig-comment-id}/replies`. Needs `instagram_manage_comments`, or `instagram_business_manage_comments` with Instagram's own login. */
export async function instagramReply(graph: GraphClient, call: GraphCall, input: ReplyInput, permission: string): Promise<ReplyOutcome> {
  let created: z.infer<typeof createdSchema>
  try {
    created = createdSchema.parse(await graph.request('POST', `/${input.targetExternalId}/replies`, { ...call, deadlineInMs: input.deadlineInMs, form: { message: input.text } }))
  } catch (error) {
    return classifyReply(error, permission)
  }
  return { kind: 'sent', externalId: created.id }
}

/**
 * A comment on the account's own Instagram post, as the account (a first
 * comment): `POST /{ig-media-id}/comments`. Needs the same permission as a reply.
 */
export async function instagramComment(graph: GraphClient, call: GraphCall, input: { mediaId: string, text: string }, permission: string): Promise<ReplyOutcome> {
  let created: z.infer<typeof createdSchema>
  try {
    created = createdSchema.parse(await graph.request('POST', `/${input.mediaId}/comments`, { ...call, form: { message: input.text } }))
  } catch (error) {
    return classifyReply(error, permission)
  }
  return { kind: 'sent', externalId: created.id }
}

const successSchema = z.object({ success: z.literal(true) })
const likedSchema = z.object({ user_likes: z.boolean() })

/**
 * Hides a comment or shows it again: `POST /{comment-id}` with `is_hidden`
 * on a Page's post, `hide` on Instagram media. Same permission as a reply.
 */
export async function hideComment(graph: GraphClient, call: GraphCall, input: HideCommentInput, permission: string): Promise<HideCommentOutcome> {
  return switched(permission, () => graph.request('POST', `/${input.commentExternalId}`, { ...call,
    form: { [input.channel.kind === 'instagram_account' ? 'hide' : 'is_hidden']: String(input.hidden) } }))
}

const commentsEnabledSchema = z.object({ is_comment_enabled: z.boolean() })

/**
 * Whether people can comment on an Instagram post: `is_comment_enabled`
 * (https://developers.facebook.com/docs/instagram-platform/reference/instagram-media,
 * read 2026-12-26). Same permission as a reply.
 */
export async function instagramCommentsOpen(graph: GraphClient, call: GraphCall, input: DeletePostInput, permission: string): Promise<CommentsOpenOutcome> {
  let open = false
  const outcome = await switched(permission, async () => {
    open = commentsEnabledSchema.parse(await graph.request('GET', `/${input.postExternalId}`, { ...call, query: { fields: 'is_comment_enabled' } })).is_comment_enabled
    return { success: true }
  })
  return outcome.kind === 'done' ? { kind: 'ok', open } : ofPost(outcome)
}

/** Lets people comment on an Instagram post or not: `POST /{ig-media-id}` with `comment_enabled` (same reference). */
export async function setInstagramCommentsOpen(graph: GraphClient, call: GraphCall, input: SetCommentsOpenInput, permission: string): Promise<HideCommentOutcome> {
  const outcome = await switched(permission, () => graph.request('POST', `/${input.postExternalId}`, { ...call, form: { comment_enabled: String(input.open) } }))
  return outcome.kind === 'done' ? outcome : ofPost(outcome)
}

/** What was not found is the post, not a comment. */
export const ofPost = (outcome: Extract<HideCommentOutcome, { kind: 'failed' }>) => outcome.code === 'comment_gone' ? { ...outcome, code: 'post_gone' } : outcome

/**
 * Likes a comment on a Page's post as the Page, or takes the like back:
 * `POST` or `DELETE /{comment-id}/likes`
 * (https://developers.facebook.com/docs/graph-api/reference/object/likes/).
 * Graph refuses a like that is already there and the removal of one that is
 * not, so a refusal is checked against `user_likes`.
 */
export async function likeComment(graph: GraphClient, call: GraphCall, input: LikeCommentInput, permission: string): Promise<LikeCommentOutcome> {
  const outcome = await switched(permission, () => graph.request(input.liked ? 'POST' : 'DELETE', `/${input.commentExternalId}/likes`, call))
  if (outcome.kind === 'done' || outcome.retryable || outcome.permission || outcome.reauth) return outcome
  try {
    const comment = likedSchema.parse(await graph.request('GET', `/${input.commentExternalId}`, { ...call, query: { fields: 'user_likes' } }))
    return comment.user_likes === input.liked ? { kind: 'done' } : outcome
  } catch {
    return outcome
  }
}

/**
 * Likes a comment, or takes the like back, as an Instagram account linked to
 * a Page: `POST` or `DELETE /{ig-user-id}/likes` with `comment_id`
 * (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/user-likes,
 * read 2026-12-28). A like that is already there "has no effect", nor has the
 * removal of one that is not, so a success is one either way.
 */
export async function likeInstagramComment(graph: GraphClient, call: GraphCall, input: LikeCommentInput, permission: string): Promise<LikeCommentOutcome> {
  return switched(permission, () => graph.request(input.liked ? 'POST' : 'DELETE', `/${input.channel.externalId}/likes`, { ...call, query: { comment_id: input.commentExternalId } }))
}

/**
 * Deletes a reply of the account's: `DELETE /{comment-id}`, on both
 * platforms. Instagram lets only the owner of the post delete a comment on
 * it, which the account is. Same permission as a reply.
 */
export async function deleteReply(graph: GraphClient, call: GraphCall, input: DeleteReplyInput, permission: string): Promise<DeleteReplyOutcome> {
  return switched(permission, () => graph.request('DELETE', `/${input.replyExternalId}`, call))
}

/**
 * Replaces the text of a Page's own comment: `POST /{comment-id}` with
 * `message` (https://developers.facebook.com/docs/graph-api/reference/comment,
 * "Updating", read 2026-12-29). Instagram documents no such thing.
 */
export async function editFacebookReply(graph: GraphClient, call: GraphCall, input: EditReplyInput, permission: string): Promise<EditReplyOutcome> {
  return switched(permission, () => graph.request('POST', `/${input.replyExternalId}`, { ...call, form: { message: input.text } }))
}

/**
 * Whether a post is really gone. Graph answers the same for one that is and
 * for one the token may not touch, so it counts as gone only when the
 * account's posts can be read (`list`) and this one cannot.
 */
export async function postMissing(graph: GraphClient, call: GraphCall, list: string, postExternalId: string, permission: string): Promise<boolean> {
  try {
    await graph.request('GET', list, { ...call, query: { fields: 'id', limit: '1' } })
  } catch {
    return false
  }
  try {
    await graph.request('GET', `/${postExternalId}`, { ...call, query: { fields: 'id' } })
    return false
  } catch (error) {
    const read = classifyReply(error, permission)
    return read.kind === 'failed' && read.code === 'comment_gone'
  }
}

/** Deletes a Page's post: `DELETE /{page-post-id}`. One already gone counts as deleted (`postMissing`). */
export async function deletePagePost(graph: GraphClient, call: GraphCall, input: DeletePostInput, permission: string): Promise<DeletePostOutcome> {
  const outcome = await switched(permission, () => graph.request('DELETE', `/${input.postExternalId}`, call))
  if (outcome.kind !== 'failed' || outcome.code !== 'comment_gone') return outcome
  return await postMissing(graph, call, `/${input.channel.externalId}/published_posts`, input.postExternalId, 'pages_read_engagement')
    ? { kind: 'done' } : { ...outcome, code: 'post_gone' }
}

/** Replaces the text of a Page's post: `POST /{page-post-id}` with `message`. */
export async function editPagePost(graph: GraphClient, call: GraphCall, input: EditPostInput, permission: string): Promise<EditPostOutcome> {
  const outcome = await switched(permission, () => graph.request('POST', `/${input.postExternalId}`, { ...call, form: { message: input.content } }))
  return outcome.kind === 'failed' && outcome.code === 'comment_gone' ? { ...outcome, code: 'post_gone' } : outcome
}

/** A request that can be made twice with the same end: one that may have been carried out is a failure to try again. */
export async function switched(permission: string, request: () => Promise<unknown>): Promise<HideCommentOutcome> {
  try {
    successSchema.parse(await request())
  } catch (error) {
    const outcome = classifyReply(error, permission)
    if (outcome.kind === 'failed') return outcome.code === 'reply_not_allowed' ? { ...outcome, code: 'not_allowed' } : outcome
    return { kind: 'failed', retryable: true, code: 'platform_error', detail: outcome.kind === 'uncertain' ? outcome.detail : 'Unexpected answer' }
  }
  return { kind: 'done' }
}

const time = (value: string | undefined) => {
  const parsed = value ? Date.parse(value) : Number.NaN
  return Number.isNaN(parsed) ? null : parsed
}
const httpsUrl = (value: string | undefined) => value?.startsWith('https://') && value.length <= 2_000 ? value : undefined

/** The Page's replies under a Facebook comment, newest first, a few pages deep. */
export async function facebookFindReply(graph: GraphClient, call: GraphCall, input: FindReplyInput): Promise<FindReplyOutcome> {
  const candidates: ReplyCandidate[] = []
  let after: string | undefined
  for (let page = 0; page < findPages; page++) {
    if (page > 0) input.spendCall?.()
    const result = facebookRepliesSchema.parse(await graph.request('GET', `/${input.targetExternalId}/comments`, { ...call, query: {
      filter: 'stream', order: 'reverse_chronological', limit: '100', fields: 'id,message,created_time,from{id},permalink_url', ...(after ? { after } : {}),
    } }))
    for (const reply of result.data) {
      const url = httpsUrl(reply.permalink_url)
      candidates.push({ id: reply.id, text: reply.message ?? '', createdAt: time(reply.created_time), own: reply.from?.id === input.channel.externalId,
        ...(url ? { url } : {}) })
    }
    after = result.paging?.next ? result.paging.cursors?.after : undefined
    if (!after) break
  }
  return pickOwnReply(candidates, input)
}

/** The account's replies under an Instagram comment, a few pages deep. */
export async function instagramFindReply(graph: GraphClient, call: GraphCall, input: FindReplyInput): Promise<FindReplyOutcome> {
  const candidates: ReplyCandidate[] = []
  let after: string | undefined
  for (let page = 0; page < findPages; page++) {
    if (page > 0) input.spendCall?.()
    const result = instagramRepliesSchema.parse(await graph.request('GET', `/${input.targetExternalId}/replies`, { ...call, query: {
      fields: 'id,text,timestamp,username,user', limit: String(instagramPageSize), ...(after ? { after } : {}),
    } }))
    for (const reply of result.data) {
      candidates.push({ id: reply.id, text: reply.text ?? '', createdAt: time(reply.timestamp),
        own: instagramOwnComment(reply, input.channel) })
    }
    after = result.paging?.next ? result.paging.cursors?.after : undefined
    if (!after) break
  }
  return pickOwnReply(candidates, input)
}

/**
 * The top-level comment of a Facebook thread whose start is older than the
 * stored responses: reads each comment's `parent` up from the oldest known
 * one. A read sends nothing, so every failure can be tried again or is
 * definite.
 */
export async function facebookThreadTop(graph: GraphClient, call: GraphCall, input: ReplyTargetInput): Promise<ReplyTargetOutcome> {
  let current = input.commentExternalId
  try {
    for (let step = 0; step < maxThreadSteps; step++) {
      const comment = parentSchema.parse(await graph.request('GET', `/${current}`, { ...call, query: { fields: 'id,parent{id}' } }))
      if (!comment.parent) return { kind: 'top', externalId: current }
      current = comment.parent.id
    }
  } catch (error) {
    const outcome = classifyReply(error, 'pages_read_engagement')
    return outcome.kind === 'uncertain' ? { kind: 'failed', retryable: true, code: 'unreachable', detail: outcome.detail } : outcome.kind === 'failed' ? outcome
      : { kind: 'failed', retryable: false, code: 'rejected', detail: 'Unexpected answer' }
  }
  return { kind: 'failed', retryable: false, code: 'comment_gone', detail: `The thread is deeper than ${maxThreadSteps} comments` }
}
