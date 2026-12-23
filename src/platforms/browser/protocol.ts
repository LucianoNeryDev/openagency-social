import { z } from 'zod'

// The part of the engine–runner contract for reading and answering. A runner
// older than these kinds refuses them (`400 invalid_request`), so nothing is
// sent; release the runner before the engine.

/** Kinds that only read: they never change anything on the platform, wait behind every other action, and are never retried by themselves. */
export const readKinds = ['read_comments', 'read_conversations', 'read_messages', 'read_activity'] as const
/** Kinds that make something visible: at most once, `uncertain` when not confirmed. */
export const sendKinds = ['reply_comment', 'send_message'] as const
export type ReadKind = typeof readKinds[number]
export type SendKind = typeof sendKinds[number]

/** Platform IDs as the engine and the control plane accept them. */
export const platformId = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/)

/**
 * An ID the runner made up because the page gives none. It names a display
 * name and text, never a person or a comment the site knows: nothing is sent
 * to a conversation known only by one.
 */
export const isSyntheticId = (id: string) => /^h_[0-9a-f]{32}$/.test(id)

export const socialRequestSchema = z.strictObject({
  /** The post whose comments are read or answered: its ID from the publish receipt. */
  postId: platformId.optional(),
  /** The comment a reply goes under. */
  commentId: platformId.optional(),
  conversationId: platformId.optional(),
  /** The runner never starts the visible step after this instant. */
  notAfter: z.iso.datetime().optional(),
})
export type SocialRequest = z.infer<typeof socialRequestSchema>

const text = (max: number) => z.string().max(max)
const instant = z.iso.datetime().nullable()

export const runnerCommentSchema = z.object({
  id: platformId,
  parentId: platformId.nullable(),
  authorName: text(200).nullable(),
  authorHandle: text(200).nullable(),
  text: text(5_000),
  at: instant,
  likes: z.number().int().min(0).nullable(),
  /** Written by the account itself. */
  fromAccount: z.boolean(),
})
export type RunnerComment = z.infer<typeof runnerCommentSchema>

export const runnerConversationSchema = z.object({
  id: platformId,
  name: text(200).nullable(),
  username: text(200).nullable(),
  /** The last message's first words, as the inbox list shows them. */
  preview: text(500).nullable(),
  at: instant,
  unread: z.boolean(),
})
export type RunnerConversation = z.infer<typeof runnerConversationSchema>

export const runnerMessageSchema = z.object({
  /** The platform's message ID where the page carries one. */
  id: platformId.nullable(),
  fromAccount: z.boolean(),
  text: text(5_000),
  at: instant,
  attachments: z.array(z.object({ type: z.enum(['image', 'video', 'audio', 'file', 'share', 'other']) })).max(10),
})
export type RunnerMessage = z.infer<typeof runnerMessageSchema>

export const runnerPostSchema = z.object({ id: platformId, text: text(2_000).nullable(), url: z.url().max(2_000).nullable(), at: instant })
export type RunnerPost = z.infer<typeof runnerPostSchema>

export const maxComments = 100
export const maxConversations = 20
export const maxMessages = 30
export const maxPosts = 12

export const runnerResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('comments'), comments: z.array(runnerCommentSchema).max(maxComments) }),
  z.object({ kind: z.literal('conversations'), conversations: z.array(runnerConversationSchema).max(maxConversations) }),
  z.object({ kind: z.literal('messages'), messages: z.array(runnerMessageSchema).max(maxMessages) }),
  z.object({ kind: z.literal('activity'), profile: z.object({ name: text(200).nullable(), description: text(2_000).nullable() }),
    posts: z.array(runnerPostSchema).max(maxPosts) }),
])
export type RunnerResult = z.infer<typeof runnerResultSchema>

/**
 * Why the runner stopped before doing anything visible. `challenge` and
 * `rate_limited` make the engine leave the account alone for a while;
 * `signed_out` needs a person; `layout_changed` means the page is not the one
 * the runner knows; `unsupported` that the site does not offer it to this account.
 */
export const blockCodes = ['challenge', 'signed_out', 'rate_limited', 'layout_changed', 'unsupported'] as const
export type BlockCode = typeof blockCodes[number]
export const isBlockCode = (code: string): code is BlockCode => (blockCodes as readonly string[]).includes(code)
