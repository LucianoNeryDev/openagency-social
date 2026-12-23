import type { ActivitySite } from '../activity.js'
import { domComments, type CommentSite } from '../comments.js'
import { expand, type Field } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'

// threads.com. Its class names are generated, so the rules lean on links,
// times and roles. Web messages reached accounts gradually from May 2026: an
// account without them reads as having no inbox.

export const threadsSignedIn: SignedIn = { urls: ['https://www.threads.com', 'https://www.threads.net'], cookie: 'sessionid' }

const post = '[data-pressable-container="true"]'
const link: Field = { selector: 'a[href*="/post/"]', attr: 'href', pattern: /\/post\/([A-Za-z0-9_-]+)/ }
const body: Field[] = [{ selector: '[data-testid="post-text"]' }, { selector: 'span[dir="auto"]:not(a span):not(time span)', longest: true }]
const fields = {
  id: link,
  handle: { selector: 'a[href^="/@"]', attr: 'href', pattern: /^\/@([^/?]+)/ },
  text: body,
  at: { selector: 'time', attr: 'datetime' },
}
const replyIcon = '[role="button"]:has(svg[aria-label="Reply"]), [role="button"]:has(svg[aria-label="Rispondi"])'

export const threadsComments: CommentSite = {
  url: context => `https://www.threads.com/@${context.handle}/post/${context.postId}`,
  ready: post,
  open: (page, context) => domComments(page, context, { item: post, fields }),
  load: page => expand(page, page.getByRole('button', { name: /(view|show) more replies|(mostra|visualizza) altre risposte/i })),
  replyButton: item => item.locator(replyIcon),
  editor: page => page.locator('[role="dialog"] [contenteditable="true"]').last(),
  submit: page => page.locator('[role="dialog"]').getByRole('button', { name: /^(post|pubblica)$/i }).last(),
  replyUrl: (context, id) => `https://www.threads.com/t/${id}`,
}

export const threadsMessages: MessageSite = {
  inboxUrl: () => 'https://www.threads.com/messages',
  path: () => '/messages',
  inbox: 'a[href*="/messages/"], [data-testid="inbox"], [aria-label*="messag" i]',
  conversation: {
    item: 'a[href*="/messages/t/"]',
    fields: {
      id: { attr: 'href', pattern: /\/messages\/t\/([A-Za-z0-9_.-]+)/ },
      name: [{ selector: '[data-testid="conversation-name"]' }, { selector: 'span[dir="auto"]' }],
      preview: { selector: '[data-testid="conversation-preview"]' },
      at: { selector: 'time', attr: 'datetime' },
      unread: { selector: '[aria-label*="unread" i], [aria-label*="non lett" i]', attr: 'aria-label' },
    },
  },
  threadUrl: id => `https://www.threads.com/messages/t/${id}`,
  thread: '[role="textbox"]',
  message: {
    item: '[role="row"]',
    fields: {
      text: { selector: 'div[dir="auto"], span[dir="auto"]', longest: true },
      // Only the side tells who wrote: the account's own bubbles are on the right.
      own: { selector: 'div[dir="auto"], span[dir="auto"]', longest: true, side: true },
      at: { selector: 'time', attr: 'datetime' },
      image: { selector: 'img[alt*="photo" i], img[alt*="foto" i]', attr: 'src' },
    },
    ownWhen: side => side === 'right',
  },
  composer: '[role="textbox"][contenteditable="true"]',
  send: '[role="button"]:has(svg[aria-label="Send"]), [role="button"]:has(svg[aria-label="Invia"]), [role="button"][aria-label="Send"], [role="button"][aria-label="Invia"]',
}

export const threadsActivity: ActivitySite = {
  url: handle => `https://www.threads.com/@${handle}`,
  ready: post,
  name: 'h1',
  post: { item: post, fields: { id: link, text: body, url: { selector: 'a[href*="/post/"]', attr: 'href' }, at: fields.at } },
}
