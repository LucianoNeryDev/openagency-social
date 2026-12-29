import { z } from 'zod'
import type { AnswerInviteInput, CollaborationInvite, CollaborationInvites, CollaboratorsOutcome, DeletePostInput, HideCommentOutcome } from '../types.js'
import type { GraphCall, GraphClient } from './graph.js'
import { isMessageMedia } from './media.js'
import { classifyReply, ofPost, switched } from './replies.js'

// Invitations to be co-author of somebody else's post
// (https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/collaboration
// and its reference, ig-user/collaboration, read 2026-12-29): photos, carousels
// and reels, for accounts that sign in through Facebook. Neither page says
// when an invitation ends, or which refusals there are.

const perRead = 25
const optionalText = z.string().nullish()
const invitesSchema = z.object({
  data: z.array(z.object({ media_id: z.string().regex(/^\d{1,40}$/), media_owner_username: optionalText, caption: optionalText, media_url: optionalText })).max(100),
  paging: z.object({ next: optionalText }).nullish(),
})

/** The file as it can be shown, from Meta's own media hosts alone: a reel's is a video. */
function media(value: string | null | undefined): CollaborationInvite['media'] {
  if (!value || value.length > 4_000 || !isMessageMedia(value)) return null
  return { url: value, kind: /\.(?:mp4|mov)$/i.test(new URL(value).pathname) ? 'video' : 'photo' }
}

export async function instagramInvites(graph: GraphClient, call: GraphCall, userId: string, permission: string): Promise<CollaborationInvites | { refused: string | null }> {
  let answer: unknown
  try {
    answer = await graph.request('GET', `/${userId}/collaboration_invites`, { ...call, query: { limit: String(perRead) } })
  } catch (error) {
    const outcome = classifyReply(error, permission)
    if (outcome.kind === 'failed' && outcome.permission) return { refused: outcome.permission }
    if (outcome.kind === 'failed' && ['reply_not_allowed', 'comment_gone', 'rejected'].includes(outcome.code)) return { refused: null }
    throw error
  }
  const { data, paging } = invitesSchema.parse(answer)
  return { invites: data.map(item => ({ mediaExternalId: item.media_id, authorHandle: item.media_owner_username?.slice(0, 200) || null,
    text: Array.from(item.caption ?? '').slice(0, 5_000).join(''), media: media(item.media_url) })), more: Boolean(paging?.next) }
}

/** Said twice, the same answer ends the same way as once: whether Instagram refuses the second is not documented. */
export function answerInstagramInvite(graph: GraphClient, call: GraphCall, input: AnswerInviteInput, permission: string): Promise<HideCommentOutcome> {
  return switched(permission, () => graph.request('POST', `/${input.channel.externalId}/collaboration_invites`, { ...call, form: { media_id: input.mediaExternalId, accept: String(input.accept) } }))
}

const collaboratorsSchema = z.object({ data: z.array(z.object({ username: z.string().max(200), invite_status: z.string().max(50) })).max(100) })

/**
 * Who a post of the account's own invited as co-authors, and who accepted
 * (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/collaborators,
 * read 2026-12-29). The page names two statuses, `Accepted` and `Pending`, and
 * its own example writes `Accpeted`; it does not say what becomes of who declined.
 */
export async function instagramCollaborators(graph: GraphClient, call: GraphCall, input: DeletePostInput, permission: string): Promise<CollaboratorsOutcome> {
  let collaborators: Extract<CollaboratorsOutcome, { kind: 'ok' }>['collaborators'] = []
  const outcome = await switched(permission, async () => {
    const { data } = collaboratorsSchema.parse(await graph.request('GET', `/${input.postExternalId}/collaborators`, call))
    collaborators = data.flatMap(({ username, invite_status: status }) => /^(?:acc|pend)/i.test(status) ? [{ username, status: /^acc/i.test(status) ? 'accepted' as const : 'pending' as const }] : [])
    return { success: true }
  })
  return outcome.kind === 'done' ? { kind: 'ok', collaborators } : ofPost(outcome)
}
