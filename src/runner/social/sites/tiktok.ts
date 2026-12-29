import type { Page, Response } from 'playwright-core'
import { z } from 'zod'
import type { ActivitySite } from '../activity.js'
import { assertUsable } from '../checks.js'
import { shownCount, type CommentSite, type SiteComment } from '../comments.js'
import { ScriptError } from '../../executor.js'
import { clip, expand, safeId, squash } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'
import { marked, unconfirmed } from '../target.js'
import { at, string } from '../wire.js'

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
// By name: the reply box's own parts are called `comment-reply-input`, `-text` and `-post`.
const replyControl = '[data-e2e="comment-reply-1"], [data-e2e="comment-reply-2"]'

// The browser's types are not in this project's `lib`.
interface PageElement {
  parentElement: PageElement | null
  innerText: string
  querySelector(selector: string): unknown
  querySelectorAll(selector: string): Iterable<PageElement>
  contains(other: unknown): boolean
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

/**
 * Marks the blocks that are this comment: its whole text, its author's link
 * outside the text, its own reply control and no other comment. How many.
 */
async function blocksOf(page: Page, comment: SiteComment, nonce: string) {
  return page.locator(textElements).evaluateAll((elements, { text, handle, nonce, textElements, replyControl }) => {
    const flat = (value: string) => value.normalize('NFC').replace(/\s+/g, ' ').trim()
    let found = 0
    for (const element of elements as unknown as PageElement[]) {
      if (flat(element.innerText) !== text) continue
      let block: PageElement | null = element.parentElement
      while (block && !block.querySelector(replyControl)) block = block.parentElement
      if (!block || [...block.querySelectorAll(textElements)].length !== 1) continue
      const author = [...block.querySelectorAll('a[href]')].some(link => !element.contains(link)
        && (link.getAttribute('href') ?? '').replace(/^https:\/\/www\.tiktok\.com/, '').split('?')[0] === `/@${handle}`)
      if (!author) continue
      block.setAttribute('data-oa-target', nonce)
      found++
    }
    return found
  }, { text: squash(comment.text), handle: comment.authorHandle, nonce, textElements, replyControl })
}

export const tiktokComments: CommentSite = {
  url: post => `https://www.tiktok.com/@${post.handle}/video/${post.postId}`,
  ready: '[data-e2e="comment-icon"], [data-e2e="comment-input"]',
  open(page, post) {
    const found = new Map<string, Wire>()
    // What the site answered to a send: the only proof a reply went where it was meant to.
    const published = new Map<string, Wire>()
    let none = false
    const pending: Array<Promise<void>> = []
    let lists = 0
    const listen = (response: Response) => {
      if (!commentData.test(response.url())) return
      pending.push(response.json().then((body: { comments?: unknown, comment?: unknown }) => {
        if (/\/list\//.test(response.url()) && response.ok()) {
          lists++
          if ((body as { total?: unknown }).total === 0) none = true
        }
        if (/\/publish\//.test(response.url()) && response.ok()) {
          const parsed = wireComment.safeParse(body.comment)
          if (parsed.success) published.set(parsed.data.cid, parsed.data)
        }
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
      async pin(comment, nonce) {
        if (!comment.authorHandle) throw unconfirmed('The comment names no author')
        const alike = [...found.values()].filter(wire => wire.user?.unique_id === comment.authorHandle && squash(wire.text) === squash(comment.text))
        if (alike.length !== 1 || await blocksOf(page, comment, nonce) !== 1) throw unconfirmed('The page does not single out the comment')
      },
      async verify(comment, nonce) {
        const block = page.locator(marked('target', nonce))
        if (await block.count() !== 1) return false
        await block.evaluate(element => (element as unknown as { removeAttribute(name: string): void }).removeAttribute('data-oa-target'))
        return await blocksOf(page, comment, nonce) === 1
      },
      async count() {
        return none ? 0 : shownCount(page, '[data-e2e="comment-count"], [data-e2e="browse-comment-count"]')
      },
      async receipt(target, text) {
        await Promise.all(pending)
        const mine = [...published.values()].find(wire => [wire.reply_to_reply_id, wire.reply_id].find(id => id && id !== '0') === target.id
          && squash(wire.text) === squash(text))
        return mine ? safeId(mine.cid) : null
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
  item: textElements,
  replyButton: { selector: replyControl },
  // Never `comment-input` and `comment-post`: those are the box for a comment on the video itself.
  editor: '[data-e2e="comment-reply-input"] [contenteditable="true"], [data-e2e="comment-reply-text"] [contenteditable="true"]',
  submit: { selector: '[data-e2e="comment-reply-post"]' },
  // The site sends a comment's parent in the address: `reply_id` is the top comment, `reply_to_reply_id` the reply answered under it.
  outgoing({ url, body }) {
    if (!/\/api\/comment\/publish\//.test(url)) return undefined
    const query = new URL(url).searchParams
    const parent = ['reply_to_reply_id', 'reply_id'].map(name => query.get(name) ?? string(at(body, name))).find(id => id && id !== '0')
    return parent ? [parent] : []
  },
}

const profile = /^(?:https:\/\/www\.tiktok\.com)?\/@([^/?]+)/

// The site has two versions of its messages, both read from its own code on
// 2026-12-23. In neither does the list say more than a display name: only the
// open conversation links to the person.
export const tiktokMessages: MessageSite = {
  inboxUrl: () => 'https://www.tiktok.com/messages',
  path: () => '/messages',
  inbox: '[data-e2e="dm-new-conversation-item"], [data-e2e="chat-list-item"]',
  // An account with no messages shows a paragraph in place of the list.
  empty: /le tue chat si troveranno qui|your chats will appear here/i,
  conversation: {
    item: '[data-e2e="dm-new-conversation-item"], [data-e2e="chat-list-item"]',
    openToIdentify: 10,
    fields: {
      name: [{ selector: '[data-e2e="dm-new-conversation-nickname"]' }, { selector: '[class*="PInfoNickname"]' }, { selector: '[class*="Nickname"]' }],
      preview: { selector: '[data-e2e="dm-new-conversation-nickname"] + div > :first-child, [class*="SpanInfoExtract"], [class*="SpanNewestMessage"]' },
      at: { selector: '[data-e2e="dm-new-conversation-nickname"] + div > :last-child, [class*="SpanInfoTime"], [class*="SpanMessageTime"]' },
      unread: { selector: '[data-e2e="dm-new-conversation-unread"], [class*="SpanNewMessage"]' },
    },
  },
  header: { selector: 'a[href*="/@"]:has([data-e2e="dm-new-chat-nickname"]), a[href*="/@"]:has([data-e2e="chat-nickname"]), a[href*="/@"]:has([data-e2e="chat-uniqueid"])', pattern: profile },
  thread: '[data-e2e="dm-new-message-list"], [data-e2e="message-input-area"]',
  title: '[data-e2e="dm-new-chat-nickname"], [data-e2e="chat-nickname"]',
  message: {
    item: '[data-e2e="dm-new-chat-item"], [data-e2e="chat-item"]',
    fields: {
      text: [{ selector: '[data-e2e="dm-new-message-text"]' }, { selector: 'p' }],
      // Only the side tells who wrote: the account's own messages are on the right.
      own: [{ selector: '[data-e2e="dm-new-message-text"], [data-e2e="dm-new-image-card"], [data-e2e="dm-new-shared-video"]', side: true }, { selector: 'p', side: true }],
      image: { selector: '[data-e2e="dm-new-image-card"] img', attr: 'src' },
      video: { selector: '[data-e2e="dm-new-shared-video"] img', attr: 'src' },
    },
    ownWhen: side => side === 'right',
  },
  composer: '[data-e2e="dm-new-input-editor"] [contenteditable="true"], [data-e2e="message-input-area"] [contenteditable="true"]',
  send: '[data-e2e="dm-new-send-btn"], [data-e2e="message-send"]',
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
