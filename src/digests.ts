import { sha256Json } from './exactly-once.js'

// What a reply or a direct message binds, as the dashboard computes it too.
// Shared by the send side and the answering step, which drafts the text a
// submission will carry, so neither has to import the other.

/** A reply binds the post (job), the comment answered, the exact text and whether it goes under the comment or in private. */
export function replyDigest(input: { jobId: string, parentExternalId: string, text: string, private?: true | undefined }) {
  return sha256Json([input.private ? 'social-reply-private-v1' : 'social-reply-v1', input.jobId, input.parentExternalId, input.text])
}

/** A message binds the conversation and the exact text, with the message it quotes if any, or the photo or video (one name for both): a stored file never changes. */
export function messageDigest(input: { conversationId: string, text: string, mediaId?: string | undefined, replyToId?: string | undefined }) {
  if (input.mediaId) return sha256Json(['social-message-photo-v1', input.conversationId, input.mediaId])
  if (input.replyToId) return sha256Json(['social-message-quote-v1', input.conversationId, input.replyToId, input.text])
  return sha256Json(['social-message-v1', input.conversationId, input.text])
}
