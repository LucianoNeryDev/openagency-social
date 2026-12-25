import { z } from 'zod'
import type { CommentOutcome } from './platforms/types.js'
import { xWeightedLength } from './text-length.js'

// A status ID includes its creation time, even when the client cannot read the post.
const status = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([a-zA-Z0-9_]{1,15}|i\/web)\/status\/([1-9]\d{5,19})\/?$/
export function xStatus(url: string) {
  const match = status.exec(url)
  if (!match) return null
  return { handle: match[1]!.toLowerCase(), id: match[2]!, createdAt: Number(BigInt(match[2]!) >> 22n) + 1288834974657 }
}

export const xRequest = z.strictObject({
  channelId: z.uuid(), handle: z.string().regex(/^[a-zA-Z0-9_]{1,15}$/),
  targetUrl: z.string().regex(status), text: z.string().min(1).max(10_000),
})
export const xResponse = z.union([
  z.strictObject({ url: z.string().regex(status) }),
  z.strictObject({ code: z.enum(['login_challenge', 'captcha', 'two_factor', 'two_factor_required', 'rate_limit', 'rate_limited', 'needs_owner',
    'client_unavailable', 'rejected', 'target_too_old', 'send_uncertain']) }),
])
export type XRequest = z.infer<typeof xRequest>
export type XResponse = z.infer<typeof xResponse>
export interface XTransport {
  postComment(targetUrl: string, text: string): Promise<XResponse>
}

export async function postXComment(transport: XTransport, input: XRequest, now: Date, publishedAfter: Date): Promise<CommentOutcome> {
  const failed = (code: string) => ({ kind: 'failed' as const, code, retryable: false, detail: 'X comment refused' })
  const uncertain = { kind: 'uncertain' as const, code: 'send_uncertain', detail: 'X comment outcome unknown' }
  const target = xStatus(input.targetUrl)
  if (!target || target.createdAt > now.getTime()) return failed('invalid_target')
  if (target.createdAt <= publishedAfter.getTime()) return failed('target_too_old')
  if (xWeightedLength(input.text) > 280) return failed('text_too_long')
  try {
    const result = xResponse.parse(await transport.postComment(input.targetUrl, input.text))
    if ('code' in result) {
      if (result.code === 'send_uncertain') return uncertain
      if (['login_challenge', 'captcha', 'two_factor', 'two_factor_required', 'rate_limit', 'rate_limited', 'needs_owner'].includes(result.code)) return failed('needs_owner')
      return failed(result.code)
    }
    const comment = xStatus(result.url)
    if (!comment || comment.handle !== input.handle.toLowerCase() || comment.id === target.id) return uncertain
    return { kind: 'sent', externalId: comment.id, url: result.url }
  } catch {
    // Never log a thrown client error, which may contain a request or login data.
    return uncertain
  }
}
