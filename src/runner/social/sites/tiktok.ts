import type { Response } from 'playwright-core'
import { z } from 'zod'
import type { ActivitySite } from '../activity.js'
import { assertUsable } from '../checks.js'
import type { CommentSite, SiteComment } from '../comments.js'
import { ScriptError } from '../../executor.js'
import { clip, expand, safeId } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'

// tiktok.com. The page shows comments without IDs or dates, so they are taken
// from the data the page itself loads to show them (nothing is requested
// beyond what opening the comments does).

export const tiktokSignedIn: SignedIn = { urls: ['https://www.tiktok.com'], cookie: 'sessionid' }

const commentData = /\/api\/comment\/(list|list\/reply|publish)\//
const wireComment = z.object({
  cid: z.coerce.string(), text: z.string(), create_time: z.coerce.number().optional(), digg_count: z.coerce.number().optional(),
  reply_id: z.coerce.string().optional(), reply_to_reply_id: z.coerce.string().optional(),
  user: z.object({ unique_id: z.string().optional(), nickname: z.string().optional() }).optional(),
})
type Wire = z.infer<typeof wireComment>

const textElements = '[data-e2e="comment-level-1"], [data-e2e="comment-level-2"]'

export const tiktokComments: CommentSite = {
  url: post => `https://www.tiktok.com/@${post.handle}/video/${post.postId}`,
  ready: '[data-e2e="comment-icon"], [data-e2e="comment-input"]',
  open(page, post) {
    const found = new Map<string, Wire>()
    const pending: Array<Promise<void>> = []
    let lists = 0
    const listen = (response: Response) => {
      if (!commentData.test(response.url())) return
      pending.push(response.json().then((body: { comments?: unknown, comment?: unknown }) => {
        if (/\/list\//.test(response.url()) && response.ok()) lists++
        for (const entry of [...(Array.isArray(body.comments) ? body.comments : []), ...(body.comment ? [body.comment] : [])]) {
          const parsed = wireComment.safeParse(entry)
          if (parsed.success) found.set(parsed.data.cid, parsed.data)
        }
      }).catch(() => undefined))
    }
    page.on('response', listen)
    return {
      async read() {
        await Promise.all(pending)
        // Comments on the screen that the data did not bring: the site changed, and "no comments" would be a lie.
        if (!lists && !found.size && await page.locator(textElements).count()) throw new ScriptError('layout_changed', 'The comments\' data did not arrive as expected')
        const comments = [...found.values()].map((wire): SiteComment => {
          const parent = [wire.reply_to_reply_id, wire.reply_id].find(id => id && id !== '0')
          const handle = wire.user?.unique_id ?? null
          return { id: safeId(wire.cid), parentId: parent ? safeId(parent) : null, authorName: clip(wire.user?.nickname ?? null, 200), authorHandle: clip(handle, 200),
            text: clip(wire.text, 5_000)!, at: wire.create_time ? new Date(wire.create_time * 1_000).toISOString() : null,
            likes: wire.digg_count ?? null, fromAccount: handle?.toLowerCase() === post.handle.toLowerCase(), index: 0 }
        }).filter(comment => comment.text)
        return comments.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
      },
      // The comment's text element whose block also names its author and offers to reply.
      element(comment) {
        let text = page.locator(textElements).filter({ hasText: comment.text })
          .locator('xpath=ancestor::*[.//*[starts-with(@data-e2e,"comment-reply-")]][1]')
        if (comment.authorHandle) text = text.filter({ has: page.locator(`a[href$="/@${comment.authorHandle}"]`) })
        return text.first()
      },
      done: () => { page.off('response', listen) },
    }
  },
  async load(page) {
    const input = page.locator('[data-e2e="comment-input"]')
    if (!await input.first().isVisible().catch(() => false)) {
      await page.locator('[data-e2e="comment-icon"]').first().click({ timeout: 10_000 }).catch(() => undefined)
      await page.waitForTimeout(2_000)
      await assertUsable(page)
    }
    await expand(page, page.locator('[data-e2e^="view-more"], [data-e2e="view-reply"], p[class*="ViewRepl"]'))
  },
  replyButton: item => item.locator('[data-e2e^="comment-reply-"]'),
  editor: page => page.locator('[data-e2e="comment-input"] [contenteditable="true"]').last(),
  submit: page => page.locator('[data-e2e="comment-post"]').last(),
}

export const tiktokMessages: MessageSite = {
  inboxUrl: () => 'https://www.tiktok.com/messages',
  path: () => '/messages',
  inbox: '[data-e2e="chat-list-item"], [data-e2e="chat-list"], [class*="DivConversationListContainer"]',
  conversation: {
    item: '[data-e2e="chat-list-item"]',
    fields: {
      name: [{ selector: '[data-e2e="chat-list-item-nickname"]' }, { selector: '[class*="Nickname"]' }],
      preview: { selector: '[data-e2e="chat-list-item-content"], [class*="SpanNewestMessage"]' },
      at: { selector: '[class*="SpanMessageTime"], [data-e2e="chat-list-item-time"]' },
      unread: { selector: '[data-e2e="chat-list-item-unread"], [class*="SpanNewMessage"]' },
    },
  },
  thread: '[data-e2e="message-input-area"]',
  title: '[data-e2e="chat-nickname"], [class*="DivChatHeader"] p',
  message: {
    item: '[data-e2e="chat-item"]',
    fields: {
      text: [{ selector: '[data-e2e="chat-item-content"]' }, { selector: 'p' }],
      // Each message carries its author's avatar, linked to their profile.
      own: { selector: 'a[href^="/@"]', attr: 'href', pattern: /^\/@([^/?]+)/ },
      image: { selector: 'img[class*="ImgPicture"], [data-e2e="chat-item-image"]', attr: 'src' },
    },
    ownWhen: (author, inbox) => author.toLowerCase() === inbox.handle.toLowerCase(),
  },
  composer: '[data-e2e="message-input-area"] [contenteditable="true"]',
  send: '[data-e2e="message-send"]',
}

export const tiktokActivity: ActivitySite = {
  url: handle => `https://www.tiktok.com/@${handle}`,
  ready: '[data-e2e="user-title"], [data-e2e="user-subtitle"]',
  name: '[data-e2e="user-subtitle"]',
  description: '[data-e2e="user-bio"]',
  post: {
    item: '[data-e2e="user-post-item"]',
    fields: {
      id: { selector: 'a[href*="/video/"], a[href*="/photo/"]', attr: 'href', pattern: /\/(?:video|photo)\/(\d+)/ },
      url: { selector: 'a[href*="/video/"], a[href*="/photo/"]', attr: 'href' },
      text: { selector: 'img', attr: 'alt' },
    },
  },
}
