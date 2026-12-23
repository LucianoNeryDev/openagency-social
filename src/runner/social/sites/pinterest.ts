import type { ActivitySite } from '../activity.js'
import { assertUsable } from '../checks.js'
import { domComments, shownCount, type CommentSite } from '../comments.js'
import { expand } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'

// pinterest.com. Its test IDs below are the least certain of all the sites.
// What they no longer match reads as `layout_changed`: nothing read counts as
// empty only when the page itself says so.

export const pinterestSignedIn: SignedIn = { urls: ['https://www.pinterest.com', 'https://it.pinterest.com'], cookie: '_auth' }

const comment = '[data-test-id="comment-item"], [data-test-id^="commentThread-comment"], [data-test-id="comment"]'

export const pinterestComments: CommentSite = {
  url: post => `https://www.pinterest.com/pin/${post.postId}/`,
  ready: '[data-test-id="pin-closeup-image"], [data-test-id="closeup-body"], [data-test-id="closeup-container"]',
  open: (page, post) => domComments(page, post, {
    item: comment,
    fields: {
      // Comments carry no ID on the page: theirs is made from who wrote what.
      id: { attr: 'data-comment-id' },
      handle: { selector: 'a[href^="/"]', attr: 'href', pattern: /^\/([A-Za-z0-9_.]{3,30})\/?$/ },
      name: [{ selector: '[data-test-id="comment-author"]' }],
      text: [{ selector: '[data-test-id="comment-text"]' }, { selector: '[data-test-id="text-content"]' }],
      at: { selector: 'time', attr: 'datetime' },
    },
    count: () => shownCount(page, '[data-test-id="comment-count"], [data-test-id="comments-header"] h2', /^\s*(\d[\d.,]*)\s*(comment|commenti)/i),
  }),
  async load(page) {
    if (!await page.locator(comment).first().isVisible().catch(() => false)) {
      await page.getByRole('button', { name: /comment|commenti/i }).first().click({ timeout: 8_000 }).catch(() => undefined)
      await page.waitForTimeout(2_000)
      await assertUsable(page)
    }
    await expand(page, page.getByRole('button', { name: /(view|see) (more )?(replies|comments)|(mostra|visualizza) (altri )?(commenti|risposte)/i }))
  },
  item: comment,
  replyButton: { selector: '[data-test-id="comment-reply-button"], button, [role="button"]', text: /^\s*(reply|rispondi)\s*$/i },
  editor: '[data-test-id="comment-editor"] [contenteditable="true"], [data-test-id="editor-with-mentions"] [contenteditable="true"]',
  submit: { selector: '[data-test-id="activate-comment-editor-post"], [data-test-id="comment-submit"], button[aria-label="Post" i], button[aria-label="Pubblica" i]' },
}

const profile = /^\/([A-Za-z0-9_.]{3,30})\/?$/

export const pinterestMessages: MessageSite = {
  // The inbox is a panel over any page, not a page of its own.
  inboxUrl: () => 'https://www.pinterest.com/',
  async openInbox(page) {
    await page.locator('[data-test-id="nav-messages"], [aria-label="Messages"], [aria-label="Messaggi"]').first().click({ timeout: 15_000 }).catch(() => undefined)
  },
  inbox: '[data-test-id="conversation-list"], [data-test-id="inbox"]',
  conversation: {
    item: '[data-test-id="conversation-item"], [data-test-id^="conversation-list-item"]',
    fields: {
      // Only a row that links to one profile says who it is with.
      id: { selector: 'a[href^="/"]', attr: 'href', pattern: profile, only: true },
      name: [{ selector: '[data-test-id="conversation-name"]' }, { selector: 'h3' }],
      preview: { selector: '[data-test-id="conversation-preview"]' },
      unread: { selector: '[data-test-id="unread-indicator"]', attr: 'data-test-id' },
    },
  },
  header: { selector: '[data-test-id="conversation-header"] a[href^="/"]', pattern: profile },
  thread: '[data-test-id="message-list"], [data-test-id="conversation"]',
  title: '[data-test-id="conversation-header"]',
  message: {
    item: '[data-test-id="message-item"], [data-test-id="message"]',
    fields: {
      text: [{ selector: '[data-test-id="message-text"]' }, { selector: 'span', longest: true }],
      own: { selector: '[data-test-id="message-text"], span', longest: true, side: true },
      image: { selector: 'img[src*="pinimg.com"]', attr: 'src' },
    },
    ownWhen: side => side === 'right',
  },
  composer: '[data-test-id="message-composer"] textarea, [data-test-id="message-composer"] [contenteditable="true"], textarea[name="message"]',
  send: '[data-test-id="message-send"], button[aria-label="Send" i], button[aria-label="Invia" i]',
}

export const pinterestActivity: ActivitySite = {
  url: handle => `https://www.pinterest.com/${handle}/_created/`,
  ready: '[data-test-id="profile-name"], h1',
  name: '[data-test-id="profile-name"], h1',
  description: '[data-test-id="main-user-description-text"]',
  post: {
    item: '[data-test-id="pin"], [data-test-id="pinWrapper"]',
    fields: {
      id: { selector: 'a[href*="/pin/"]', attr: 'href', pattern: /\/pin\/(\d+)/ },
      url: { selector: 'a[href*="/pin/"]', attr: 'href' },
      text: { selector: 'img', attr: 'alt' },
    },
  },
}
