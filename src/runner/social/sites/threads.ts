import type { ActivitySite } from '../activity.js'
import type { Locator } from 'playwright-core'
import { domComments, shownCount, type CommentSite, type Section, type SiteComment } from '../comments.js'
import { expand, squash, type Field } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'

// threads.com. Its class names are generated, so the rules lean on links,
// times and roles. Web messages reached accounts gradually from May 2026: an
// account without them reads as having no inbox.

export const threadsSignedIn: SignedIn = { urls: ['https://www.threads.com', 'https://www.threads.net'], cookie: 'sessionid' }

const post = '[data-pressable-container="true"]'
const link: Field = { selector: 'a[href*="/post/"]', attr: 'href', pattern: /\/post\/([A-Za-z0-9_-]+)/ }
// Never the "Replying to" line, which can be longer than the reply under it.
const said = /^(?!\s*(?:replying to|in risposta a)\b)\s*([\s\S]+)$/i
const body: Field[] = [{ selector: '[data-testid="post-text"]' }, { selector: 'span[dir="auto"]:not(a span):not(time span)', longest: true, pattern: said }]
const fields = {
  id: link,
  handle: { selector: 'a[href^="/@"]', attr: 'href', pattern: /^\/@([^/?]+)/ },
  text: body,
  at: { selector: 'time', attr: 'datetime' },
}
const replyIcon = '[role="button"]:has(svg[aria-label="Reply"]), [role="button"]:has(svg[aria-label="Rispondi"])'

// A post's page goes on with other threads, shaped like replies.
const section: Section = {
  boundary: { selector: 'h2, [role="heading"], span[dir="auto"]', text: /^\s*(related threads|more threads|more from|suggested (for you|threads)|discover more|thread correlati|altri thread|suggeriti)/i },
  paid: /^\s*(ad|sponsored|annuncio|sponsorizzato)\s*$/im,
  answering: /replying to|in risposta a/i,
}

/** The dialog shows the comment it answers: its author and its whole text. */
async function answersDialog(dialog: Locator, target: SiteComment) {
  const handle = target.authorHandle
  if (!handle) return false
  const replyTo = new RegExp(`(reply to|replying to|rispondi a|in risposta a)\\s+@?${handle.replace(/\./g, '\\.')}(?![A-Za-z0-9_.])`, 'i')
  const named = await dialog.locator(`a[href="/@${handle}"], a[href$="threads.com/@${handle}"]`).count() > 0
    || replyTo.test(squash(await dialog.innerText()))
    || (await dialog.locator('[aria-label], [aria-placeholder]').evaluateAll(elements => elements.map(element => {
      const node = element as unknown as { getAttribute(name: string): string | null }
      return `${node.getAttribute('aria-label') ?? ''} ${node.getAttribute('aria-placeholder') ?? ''}`
    }))).some(label => replyTo.test(label))
  if (!named) return false
  return (await dialog.locator('span, div').allInnerTexts()).some(text => squash(text) === squash(target.text))
}

export const threadsComments: CommentSite = {
  url: context => `https://www.threads.com/@${context.handle}/post/${context.postId}`,
  ready: post,
  open: (page, context) => domComments(page, context, { item: post, fields, section,
    count: () => shownCount(page, `${post}:has(a[href*="/post/${context.postId}"]) :is(${replyIcon})`) }),
  load: page => expand(page, page.getByRole('button', { name: /(view|show) more replies|(mostra|visualizza) altre risposte/i })),
  item: post,
  replyButton: { selector: replyIcon },
  editor: '[contenteditable="true"]',
  submit: { selector: '[role="dialog"] [role="button"], [role="dialog"] button', text: /^\s*(post|pubblica)\s*$/i },
  dialog: answersDialog,
  replyUrl: (context, id) => `https://www.threads.com/t/${id}`,
}

export const threadsMessages: MessageSite = {
  inboxUrl: () => 'https://www.threads.com/messages',
  path: () => '/messages',
  // Not the navigation's own "Messages" link, which is on every page.
  inbox: 'a[href*="/messages/t/"], [data-testid="inbox"]',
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
  address: {
    url: id => `https://www.threads.com/messages/t/${id}`,
    id: url => url.pathname.match(/^\/messages\/t\/([^/]+)\/?$/)?.[1] ?? null,
  },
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
