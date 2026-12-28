import { z } from 'zod'
import type { MentionAnswerInput, MentionPlace, MentionsResult, PlatformMention, ReplyOutcome } from '../types.js'
import { GraphError, type GraphCall, type GraphClient } from './graph.js'
import { classifyReply } from './replies.js'

/** Newest posts asked for per read. */
const perRead = '50'
const optionalText = z.string().nullish()
const taggedMediaSchema = z.object({ data: z.array(z.object({ id: z.string().min(1).max(200), caption: optionalText, username: optionalText, permalink: optionalText, timestamp: optionalText })).max(100) })
const taggedPostsSchema = z.object({ data: z.array(z.object({ id: z.string().min(1).max(200), message: optionalText, created_time: optionalText, permalink_url: optionalText,
  // Meta gives it only for posts of the person who asks.
  from: z.object({ name: optionalText }).nullish() })).max(100) })

const clip = (value: string | null | undefined, length: number) => value ? Array.from(value).slice(0, length).join('') : null
const webAddress = (value: string | null | undefined) => value && value.length <= 2_000 && URL.canParse(value) && new URL(value).protocol === 'https:' ? value : null

function mention(value: { id: string, name?: string | null | undefined, handle?: string | null | undefined, text: string | null | undefined, url: string | null | undefined, at: string | null | undefined }): PlatformMention[] {
  const publishedAt = new Date(value.at ?? Number.NaN)
  return Number.isNaN(publishedAt.getTime()) ? [] : [{ externalId: value.id, kind: 'tag', authorName: clip(value.name, 200), authorHandle: clip(value.handle, 200),
    text: clip(value.text, 5_000) ?? '', url: webAddress(value.url), publishedAt }]
}

/**
 * A permission the account did not give, or a feature Meta has not granted the app. For some accounts Meta answers the
 * same (100/33) for a missing permission and for an account the app no longer sees, so the reason names neither alone.
 */
export async function mentionsOrRefused(permission: string, read: () => Promise<PlatformMention[]>): Promise<MentionsResult> {
  try {
    return { kind: 'ok', mentions: await read() }
  } catch (error) {
    const code = error instanceof GraphError && error.failure.kind === 'http' ? error.failure.code ?? 0 : 0
    if (code === 3 || code === 10 || (code >= 200 && code <= 299)) return { kind: 'unavailable', reason: `Reading the posts that tag or name the account needs the ${permission} permission, approved by Meta for the app.` }
    if (error instanceof GraphError && error.failure.kind === 'http' && code === 100 && error.failure.subcode === 33) {
      return { kind: 'unavailable', reason: 'Meta does not show the app the posts that tag or name this account: a permission is missing, or the app can no longer see the account.' }
    }
    throw error
  }
}

/** Public photos and videos of others the Instagram account is tagged in. Meta leaves out private accounts and stories. */
export function instagramTags(graph: GraphClient, call: GraphCall, userId: string) {
  return mentionsOrRefused('instagram_manage_comments', async () => taggedMediaSchema.parse(await graph.request('GET', `/${userId}/tags`, { ...call,
    query: { fields: 'id,caption,username,permalink,timestamp', limit: perRead } })).data
    .flatMap(item => mention({ id: item.id, handle: item.username, text: item.caption, url: item.permalink, at: item.timestamp })))
}

const externalId = z.string().min(1).max(200)
const captionSchema = z.object({ mentioned_media: z.object({ id: externalId, caption: optionalText, username: optionalText, timestamp: optionalText, permalink: optionalText }) })
const commentSchema = z.object({ mentioned_comment: z.object({ id: externalId, text: optionalText, username: optionalText, timestamp: optionalText, media: z.object({ permalink: optionalText }).nullish() }) })

/**
 * The caption or the comment of somebody else's that names the Instagram
 * account with an @, which Meta tells of only as it happens (the `mentions`
 * webhook; https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/mentions,
 * read 2026-12-27). Its documented fields leave out the link, and who wrote a
 * comment: they are asked for first, and left out when Meta refuses them.
 */
export async function instagramMention(graph: GraphClient, call: GraphCall, account: { externalId: string, handle?: string | undefined }, place: MentionPlace): Promise<PlatformMention | null> {
  const [edge, more, documented] = place.commentId ? [`mentioned_comment.comment_id(${place.commentId})`, 'id,text,timestamp,username,media{permalink}', 'id,text,timestamp']
    : [`mentioned_media.media_id(${place.mediaId})`, 'id,caption,username,timestamp,permalink', 'id,caption,username,timestamp']
  const read = (fields: string) => graph.request('GET', `/${account.externalId}`, { ...call, query: { fields: `${edge}{${fields}}` } })
  const refused = (error: unknown) => error instanceof GraphError && error.failure.kind === 'http' && error.failure.code === 100 && error.failure.subcode !== 33
  const answer = await read(more).catch(error => refused(error) ? read(documented) : Promise.reject(error))
  const found = place.commentId ? commentSchema.parse(answer).mentioned_comment : captionSchema.parse(answer).mentioned_media
  if (account.handle && found.username?.toLowerCase() === account.handle.toLowerCase()) return null
  const [text, url] = 'text' in found ? [found.text, found.media?.permalink] : 'caption' in found ? [found.caption, found.permalink] : [null, null]
  const [value] = mention({ id: place.commentId ? `${place.mediaId}_${place.commentId}` : place.mediaId, handle: found.username, text, url, at: found.timestamp })
  return value ? { ...value, kind: 'mention' } : null
}

/** A comment under the caption or the comment that names the account: `POST /{ig-user}/mentions`. A photo tag takes none. */
export async function answerInstagramMention(graph: GraphClient, call: GraphCall, input: MentionAnswerInput, permission: string): Promise<ReplyOutcome> {
  const [mediaId, commentId] = input.mentionExternalId.split('_')
  try {
    const { id } = z.object({ id: externalId }).parse(await graph.request('POST', `/${input.channel.externalId}/mentions`, { ...call,
      form: { media_id: mediaId!, ...(commentId ? { comment_id: commentId } : {}), message: input.text } }))
    return { kind: 'sent', externalId: id }
  } catch (error) {
    return classifyReply(error, permission)
  }
}

/** Public posts of others the Page is tagged in. */
export function facebookTags(graph: GraphClient, call: GraphCall, pageId: string) {
  return mentionsOrRefused('pages_read_user_content', async () => taggedPostsSchema.parse(await graph.request('GET', `/${pageId}/tagged`, { ...call,
    query: { fields: 'id,message,created_time,permalink_url,from{name}', limit: perRead } })).data
    // The Page's own posts carry its ID first.
    .filter(item => !item.id.startsWith(`${pageId}_`)).flatMap(item => mention({ id: item.id, name: item.from?.name, text: item.message, url: item.permalink_url, at: item.created_time })))
}
