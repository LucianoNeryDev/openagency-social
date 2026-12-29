import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Database } from './db/client.js'
import { channels, telegramComments, telegramPosts, type PollResults } from './db/schema.js'
import { activityPostsPerRead } from './platforms/activity.js'
import type { TelegramStore } from './platforms/telegram/adapter.js'
import type { TelegramPost } from './platforms/telegram/updates.js'
import type { ChannelTarget, PlatformPost, PlatformResponse } from './platforms/types.js'

// What the engine keeps of Telegram channels (`telegram_posts`,
// `telegram_comments`): Telegram tells a bot each thing once and never again.

type PostRow = typeof telegramPosts.$inferSelect

/** An album is several messages: they are one post, named by all of them. */
function albums(rows: PostRow[]): PostRow[][] {
  const groups = new Map<string, PostRow[]>()
  for (const row of rows) {
    const key = row.mediaGroupId ?? `message:${row.messageId}`
    groups.set(key, [...groups.get(key) ?? [], row])
  }
  return [...groups.values()].map(group => group.sort((a, b) => a.messageId - b.messageId))
}

const externalIdOf = (group: PostRow[]) => group.map(row => row.messageId).join(',')

function postView(group: PostRow[]): PlatformPost {
  const first = group[0]!
  return { externalId: externalIdOf(group), type: first.type, text: group.find(row => row.text)?.text ?? null, url: first.url, publishedAt: first.publishedAt }
}

export class DatabaseTelegramStore implements TelegramStore {
  constructor(private readonly db: Database) {}

  async posts(channelId: string) {
    // An album has up to ten messages.
    const rows = await this.db.select().from(telegramPosts).where(eq(telegramPosts.channelId, channelId))
      .orderBy(desc(telegramPosts.publishedAt), desc(telegramPosts.messageId)).limit(activityPostsPerRead * 10)
    return albums(rows).slice(0, activityPostsPerRead).map(postView)
  }

  /** The whole ID of the post this message is, or is part of. */
  async postExternalId(channelId: string, messageId: number) {
    const [row] = await this.db.select().from(telegramPosts).where(and(eq(telegramPosts.channelId, channelId), eq(telegramPosts.messageId, messageId))).limit(1)
    if (!row?.mediaGroupId) return String(messageId)
    const group = await this.db.select().from(telegramPosts).where(and(eq(telegramPosts.channelId, channelId), eq(telegramPosts.mediaGroupId, row.mediaGroupId))).orderBy(asc(telegramPosts.messageId))
    return externalIdOf(group)
  }

  async postUrl(channelId: string, messageId: number) {
    const [row] = await this.db.select({ url: telegramPosts.url }).from(telegramPosts).where(and(eq(telegramPosts.channelId, channelId), eq(telegramPosts.messageId, messageId))).limit(1)
    return row?.url ?? null
  }

  async comments(channelId: string, postIds: number[], limit: number): Promise<PlatformResponse[]> {
    if (!postIds.length) return []
    const rows = await this.db.select().from(telegramComments).where(and(eq(telegramComments.channelId, channelId), inArray(telegramComments.postMessageId, postIds)))
      .orderBy(desc(telegramComments.publishedAt), desc(telegramComments.externalId)).limit(limit)
    return rows.map(row => ({ externalId: row.externalId, parentExternalId: row.parentExternalId, authorName: row.authorName, authorHandle: row.authorHandle, text: row.text,
      likeCount: null, replyCount: null, publishedAt: row.publishedAt, url: row.url, fromChannel: row.fromChannel }))
  }

  async thread(channelId: string, postIds: number[]) {
    if (!postIds.length) return null
    const [row] = await this.db.select().from(telegramPosts).where(and(eq(telegramPosts.channelId, channelId), inArray(telegramPosts.messageId, postIds), isNotNull(telegramPosts.groupMessageId)))
      .orderBy(asc(telegramPosts.messageId)).limit(1)
    return row ? { chatId: row.groupChatId!, messageId: row.groupMessageId! } : null
  }

  /** The post whose comments hang under this message of the group; null when it is none's. */
  async postOfThread(channelId: string, chatId: number, messageId: number) {
    const [row] = await this.db.select({ messageId: telegramPosts.messageId }).from(telegramPosts)
      .where(and(eq(telegramPosts.channelId, channelId), eq(telegramPosts.groupChatId, String(chatId)), eq(telegramPosts.groupMessageId, messageId))).limit(1)
    return row?.messageId ?? null
  }

  async commentPost(channelId: string, externalId: string) {
    const [row] = await this.db.select({ messageId: telegramComments.postMessageId }).from(telegramComments)
      .where(and(eq(telegramComments.channelId, channelId), eq(telegramComments.externalId, externalId))).limit(1)
    return row?.messageId ?? null
  }

  async numbers(channelId: string, postIds: number[]) {
    if (!postIds.length) return null
    const rows = await this.db.select().from(telegramPosts).where(and(eq(telegramPosts.channelId, channelId), inArray(telegramPosts.messageId, postIds)))
    if (!rows.length) return null
    const comments = await this.db.$count(telegramComments, and(eq(telegramComments.channelId, channelId), inArray(telegramComments.postMessageId, postIds)))
    return { reactions: rows.reduce((sum, row) => sum + row.reactions, 0), comments, poll: rows.find(row => row.poll)?.poll ?? null }
  }

  /** `group`: where its copy in the discussion group is. What is known already stays, but for its words. A copied album has an ID of its own, which the channel's own replaces and never the other way round, or its parts would no longer be one post. */
  async recordPost(channel: Pick<ChannelTarget, 'id'>, post: TelegramPost, group?: { chatId: number, messageId: number }) {
    const organizationId = await this.organizationOf(channel.id)
    if (!organizationId) return
    const place = group ? { groupChatId: String(group.chatId), groupMessageId: group.messageId } : {}
    await this.db.insert(telegramPosts).values({ channelId: channel.id, organizationId, ...post, ...place })
      .onConflictDoUpdate({ target: [telegramPosts.channelId, telegramPosts.messageId],
        set: { text: sql`excluded.text`, ...place, ...(group ? {} : { mediaGroupId: sql`coalesce(excluded.media_group_id, ${telegramPosts.mediaGroupId})` }), pollId: sql`coalesce(${telegramPosts.pollId}, excluded.poll_id)` } })
  }

  private async organizationOf(channelId: string) {
    const [row] = await this.db.select({ organizationId: channels.organizationId }).from(channels).where(eq(channels.id, channelId)).limit(1)
    return row?.organizationId
  }

  async recordComment(channel: Pick<ChannelTarget, 'id'>, postId: number, comment: PlatformResponse) {
    const organizationId = await this.organizationOf(channel.id)
    if (!organizationId) return
    await this.db.insert(telegramComments).values({ channelId: channel.id, externalId: comment.externalId, organizationId, postMessageId: postId, parentExternalId: comment.parentExternalId,
      authorName: comment.authorName, authorHandle: comment.authorHandle, text: comment.text, url: comment.url, fromChannel: comment.fromChannel ?? false, publishedAt: comment.publishedAt })
      .onConflictDoUpdate({ target: [telegramComments.channelId, telegramComments.externalId], set: { text: sql`excluded.text` } })
  }

  async editComment(channelId: string, externalId: string, text: string) {
    await this.db.update(telegramComments).set({ text }).where(and(eq(telegramComments.channelId, channelId), eq(telegramComments.externalId, externalId)))
  }

  async forgetComment(channelId: string, externalId: string) {
    await this.db.delete(telegramComments).where(and(eq(telegramComments.channelId, channelId), eq(telegramComments.externalId, externalId)))
  }

  async forgetPost(channelId: string, postIds: number[]) {
    if (!postIds.length) return
    await this.db.delete(telegramComments).where(and(eq(telegramComments.channelId, channelId), inArray(telegramComments.postMessageId, postIds)))
    await this.db.delete(telegramPosts).where(and(eq(telegramPosts.channelId, channelId), inArray(telegramPosts.messageId, postIds)))
  }

  async setReactions(channelId: string, messageId: number, reactions: number) {
    await this.db.update(telegramPosts).set({ reactions }).where(and(eq(telegramPosts.channelId, channelId), eq(telegramPosts.messageId, messageId)))
  }

  async setPoll(channelId: string, pollId: string, poll: PollResults) {
    await this.db.update(telegramPosts).set({ poll }).where(and(eq(telegramPosts.channelId, channelId), eq(telegramPosts.pollId, pollId)))
  }
}
