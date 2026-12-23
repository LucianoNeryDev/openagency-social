import type { ActivitySite } from '../activity.js'
import type { Locator, Page } from 'playwright-core'
import type { CommentSite, PostContext, SiteComment } from '../comments.js'
import { expand, squash, type Field } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'
import { markOne } from '../target.js'
import { at, count, instant, list, objects, scrollDown, string, wireComments, type WireComment } from '../wire.js'

// threads.com. Its class names are generated, so the rules lean on links,
// times and roles, and replies come from the data in the page: on the screen
// they do not say whom they answer, and "Related threads" are shaped the same. Web messages reached accounts gradually from May 2026: an
// account without them reads as having no inbox.

export const threadsSignedIn: SignedIn = { urls: ['https://www.threads.com', 'https://www.threads.net'], cookie: 'sessionid' }

const post = '[data-pressable-container="true"]'
const link: Field = { selector: 'a[href*="/post/"]', attr: 'href', pattern: /\/post\/([A-Za-z0-9_-]+)/ }
const body: Field[] = [{ selector: '[data-testid="post-text"]' }, { selector: 'span[dir="auto"]:not(a span):not(time span)', longest: true }]

// The icon's label is its `title` (seen on the live site in English and Italian on 2026-12-23), or an `aria-label`.
const icon = (...names: string[]) => names.flatMap(name => [`[role="button"]:has(svg[title="${name}"])`, `[role="button"]:has(svg[aria-label="${name}"])`]).join(', ')
const replyIcon = icon('Comment', 'Reply', 'Commenta', 'Rispondi')

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
/** The number behind a post's code: its address says the code, a sent reply names the number. */
export const mediaNumber = (code: string) => /^[A-Za-z0-9_-]{1,12}$/.test(code)
  ? Array.from(code).reduce((number, letter) => number * 64n + BigInt(alphabet.indexOf(letter)), 0n).toString() : null

function replyOf(value: unknown, parentId: string | null): WireComment | null {
  const code = string(at(value, 'code'))
  if (!code) return null
  return { id: code, parentId, authorHandle: string(at(value, 'user', 'username')), authorName: string(at(value, 'user', 'full_name')),
    text: string(at(value, 'caption', 'text')) ?? '', at: instant(at(value, 'taken_at')), likes: count(at(value, 'like_count')) }
}

/**
 * The replies the page's data files under this post (`direct_replies`), each
 * with the answers shown below it. "Related threads" come in other fields.
 */
function repliesOf(data: unknown, context: PostContext): WireComment[] {
  const number = mediaNumber(context.postId)
  const found: WireComment[] = []
  for (const media of objects(data)) {
    if (!number || (string(media.id) ?? string(media.pk) ?? '').split('_')[0] !== number) continue
    for (const field of ['pinned_replies', 'direct_replies']) {
      for (const edge of list(at(media, 'text_post_app_info', field, 'edges'))) {
        let parentId: string | null = null
        for (const reply of list(at(edge, 'node', 'posts', 'edges'))) {
          const one = replyOf(at(reply, 'node'), parentId)
          if (!one) break
          found.push(one)
          parentId = one.id
        }
      }
    }
  }
  return found
}

const sendUrl = /\/api\/v1\/media\/configure_text_(only_post|post_app_feed|post_app_sidecar)/

/** The number of the post a sent reply names, wherever the request holds it. */
function repliesTo(body: unknown): string[] {
  const nested = string(at(body, 'text_post_app_info'))
  let info: unknown = at(body, 'text_post_app_info')
  if (nested) try { info = JSON.parse(nested) } catch { info = null }
  const id = at(info, 'reply_id') ?? at(body, 'reply_id')
  return typeof id === 'string' || typeof id === 'number' ? [String(id).split('_')[0]!] : []
}

/** The "Posted" notice links to the new post. */
async function postedCode(page: Page) {
  const href = await page.locator('[role="alert"] a[href*="/post/"], [role="status"] a[href*="/post/"]').first().getAttribute('href', { timeout: 500 }).catch(() => null)
  return href?.match(/\/post\/([A-Za-z0-9_-]+)/)?.[1] ?? null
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
  open: (page, context) => wireComments(page, context, {
    list: /\/(api\/)?graphql(\/query)?\/?(\?|$)/,
    embedded: 'script[type="application/json"][data-sjs]',
    parse: repliesOf,
    total: data => {
      const number = mediaNumber(context.postId)
      for (const media of objects(data)) {
        if (media.code !== context.postId && String(media.pk ?? '') !== number) continue
        const says = count(at(media, 'text_post_app_info', 'direct_reply_count'))
        if (says !== null) return says
      }
      return null
    },
    sent: { url: sendUrl, parse: (answer, _context, request) => {
      const parent = repliesTo(Object.fromEntries(new URLSearchParams(request.body)))[0]
      const reply = replyOf(at(answer, 'media'), null)
      return parent && reply ? { ...reply, parentId: codeOf(parent) } : null
    } },
    // A post that quotes another links to both: its own address is the first with a time.
    locate: (page, comment, nonce) => markOne(page, post, nonce, [{ selector: 'a[href*="/post/"]:has(time)', attr: 'href', ends: `/@${comment.authorHandle}/post/${comment.id}` }]),
    shown: `${post} ~ ${post}, div:has(> div ${post}) + div ${post}`,
  }),
  async load(page) {
    await scrollDown(page)
    await expand(page, page.getByRole('button', { name: /(view|show) more replies|(mostra|visualizza) altre risposte/i }))
  },
  item: post,
  replyButton: { selector: replyIcon },
  editor: '[contenteditable="true"]',
  submit: { selector: '[role="dialog"] [role="button"], [role="dialog"] button', text: /^\s*(post|pubblica)\s*$/i },
  dialog: answersDialog,
  receipt: page => postedCode(page),
  outgoing({ url, body }) {
    if (!sendUrl.test(url)) return undefined
    return repliesTo(body).map(codeOf)
  },
  replyUrl: (_context, id) => `https://www.threads.com/t/${id}`,
}

/** The code of a post's number: the reverse of `mediaNumber`. */
export function codeOf(number: string) {
  let rest = /^\d{1,20}$/.test(number) ? BigInt(number) : 0n
  let code = ''
  for (; rest > 0n; rest /= 64n) code = alphabet[Number(rest % 64n)]! + code
  return code || '-'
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
  send: `${icon('Send', 'Invia')}, [role="button"][aria-label="Send"], [role="button"][aria-label="Invia"]`,
}

export const threadsActivity: ActivitySite = {
  url: handle => `https://www.threads.com/@${handle}`,
  ready: post,
  name: 'h1',
  post: { item: post, fields: { id: link, text: body, url: { selector: 'a[href*="/post/"]', attr: 'href' }, at: { selector: 'time', attr: 'datetime' } } },
}
