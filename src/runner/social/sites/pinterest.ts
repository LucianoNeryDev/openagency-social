import type { Page } from 'playwright-core'
import type { ActivitySite } from '../activity.js'
import { assertUsable } from '../checks.js'
import type { CommentSite, SiteComment } from '../comments.js'
import { expand, squash } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'
import { at, count, instant, list, objects, scrollDown, string, wireComments, type WireComment } from '../wire.js'

// pinterest.com. Its test IDs and data were read from the site's own code on
// 2026-12-23. Comments show no ID on the page, so they come from the data it
// loads to show them.

export const pinterestSignedIn: SignedIn = { urls: ['https://www.pinterest.com', 'https://it.pinterest.com'], cookie: '_auth' }

const comment = '[data-test-id="commentThread-comment"]'

function commentOf(value: unknown, parentId: string | null): WireComment | null {
  const id = string(at(value, 'id'))
  if (!id || at(value, 'type') !== 'aggregatedcomment') return null
  const likes = Object.values(at(value, 'reaction_counts') ?? {}).reduce<number>((sum, each) => sum + (count(each) ?? 0), 0)
  return { id, parentId, authorHandle: string(at(value, 'user', 'username')), authorName: string(at(value, 'user', 'full_name')) ?? string(at(value, 'user', 'first_name')),
    text: string(at(value, 'text')) ?? '', at: instant(at(value, 'created_at')), likes }
}

/** What a request to the site's data asked for: `data` holds its options, in the address or in the body. */
function optionsOf(data: string | null): unknown {
  try {
    return at(JSON.parse(data ?? '') as unknown, 'options')
  } catch {
    return null
  }
}

/** The comment a sent one answers: the reply it names, or else what it is filed under. Nothing for a comment on the Pin. */
const parentOf = (url: string, options: unknown) => /\/AggregatedCommentReplyResource\//.test(url)
  ? string(at(options, 'replyToCommentId')) ?? string(at(options, 'objectId')) : null

const sendUrl = /\/resource\/(AggregatedComment(Reply)?|DidItComments)Resource\/create/

// The browser's types are not in this project's `lib`.
interface PageElement {
  innerText: string
  querySelectorAll(selector: string): Iterable<PageElement>
  closest(selector: string): PageElement | null
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

/** The comments that hold this author's link and this whole text themselves, not in a reply nested under them. */
async function locate(page: Page, { authorHandle, authorName, text }: SiteComment, nonce: string) {
  return page.locator(comment).evaluateAll((elements, { comment, handle, texts, nonce }) => {
    const flat = (value: string) => value.normalize('NFC').replace(/\s+/g, ' ').trim()
    let found = 0
    for (const element of elements as unknown as PageElement[]) {
      const own = (selector: string) => [...element.querySelectorAll(selector)].filter(node => node.closest(comment) === element)
      if (!own('a[href]').some(link => (link.getAttribute('href') ?? '').replace(/^https:\/\/[a-z]+\.pinterest\.[a-z.]+/, '').split(/[?#]/)[0]!.replace(/\/$/, '') === `/${handle}`)) continue
      if (!own('span, div').some(node => texts.includes(flat(node.innerText)))) continue
      element.setAttribute('data-oa-target', nonce)
      found++
    }
    return found
  }, { comment, handle: authorHandle, nonce, texts: [text, `${authorHandle} ${text}`, ...(authorName ? [`${authorName} ${text}`, `${authorName.split(' ')[0]} ${text}`] : [])].map(squash) })
}

export const pinterestComments: CommentSite = {
  url: post => `https://www.pinterest.com/pin/${post.postId}/`,
  ready: '[data-test-id="closeup-body"], [data-test-id="closeup-container"], [data-test-id="closeup-body-image-container"], [data-test-id="CloseupMainPin"]',
  open: (page, post) => wireComments(page, post, {
    list: /\/resource\/(UnifiedComments|AggregatedCommentReplyFeed)Resource\/get/,
    embedded: 'script[type="application/json"]',
    parse(body, _post, url) {
      const parent = /\/AggregatedCommentReplyFeedResource\//.test(url) ? string(at(optionsOf(new URL(url).searchParams.get('data')), 'objectId')) : null
      // A list of replies that does not say whose they are is left out: nothing here may be filed under the wrong comment.
      if (!parent && /ReplyFeed/.test(url)) return []
      const lists = [at(body, 'resource_response', 'data')]
      // What came with the page itself, kept by resource.
      if (!lists[0]) for (const entry of objects(body)) for (const kept of Object.values(at(entry, 'UnifiedCommentsResource') ?? {})) lists.push(at(kept, 'data'))
      return lists.flatMap(list).flatMap(entry => commentOf(entry, parent) ?? [])
    },
    total: body => {
      const data = at(body, 'resource_response', 'data')
      return Array.isArray(data) && !data.length ? 0 : null
    },
    sent: { url: sendUrl, parse: (body, _post, request) => commentOf(at(body, 'resource_response', 'data'),
      parentOf(request.url, optionsOf(new URLSearchParams(request.body).get('data')))) },
    locate,
    shown: comment,
  }),
  async load(page) {
    await scrollDown(page, 1)
    if (!await page.locator(comment).first().isVisible().catch(() => false)) {
      await page.getByRole('button', { name: /^\s*(\d+\s+)?(comments?|commenti?)\b/i }).first().click({ timeout: 5_000 }).catch(() => undefined)
      await page.waitForTimeout(2_000)
      await assertUsable(page)
    }
    await expand(page, page.getByRole('button', { name: /(view|see|show) (\d+ )?(more )?(replies|reply|comments)|(mostra|visualizza|vedi) (\d+ |altr[ei] )?(commenti|rispost[ae])/i }))
  },
  item: comment,
  replyButton: { selector: '[data-test-id="comment-reply-button-container"] button, [data-test-id="comment-reply-button-container"] [role="button"]' },
  editor: '[data-test-id="comment-editor-container"] [contenteditable="true"], [data-test-id="editor-with-mentions"] [contenteditable="true"]',
  submit: { selector: '[data-test-id="comment-composer-post-button"]' },
  // Some layouts have one box for everything, whose label becomes "Reply to <username>".
  named: target => target.authorHandle,
  outgoing({ url, body }) {
    if (!sendUrl.test(url)) return undefined
    const parent = parentOf(url, optionsOf(string(at(body, 'data'))))
    return parent ? [parent] : []
  },
}

export const pinterestMessages: MessageSite = {
  inboxUrl: () => 'https://www.pinterest.com/inbox/messages/',
  inbox: '[data-test-id="conversation-list-item"]',
  empty: /^\s*(start a conversation|(avvia|inizia) una conversazione)\s*$/i,
  conversation: {
    item: 'a[href*="/conversation/"]:has([data-test-id="conversation-list-item"])',
    fields: {
      id: { attr: 'href', pattern: /\/conversation\/(\d+)/ },
      // The row is a picture and a column: name and date, then the last message.
      name: { selector: '[data-test-id="conversation-list-item"] > div:last-child > div:first-child > div:first-child' },
      preview: { selector: '[data-test-id="conversation-list-item"] > div:last-child > div:nth-child(2) > div:first-child' },
      at: { selector: '[data-test-id="conversation-list-item"] > div:last-child > div:first-child > div:last-child' },
      unread: { selector: '[aria-label="Unread"], [aria-label="Non letto"], [aria-label="Da leggere"]', attr: 'aria-label' },
    },
  },
  address: {
    url: id => `https://www.pinterest.com/conversation/${id}/`,
    id: url => url.pathname.match(/^\/conversation\/(\d+)\/?$/)?.[1] ?? null,
  },
  thread: '[data-test-id="message-item-container"], #messageDraft',
  message: {
    item: '[data-test-id="message-item-container"]',
    fields: {
      // The innermost block with the words: around it are the sender's picture and the reactions.
      text: { selector: 'div:not(:has(div, svg, img))', longest: true },
      // An empty element pushes the account's own messages to the right; the others start at the left.
      own: { selector: '[data-test-id="message-item-container"] > div:first-child:empty', side: true },
      // Not the small round picture of who wrote.
      image: { selector: 'img[src*="pinimg.com"]:not([src*="_RS/"])', attr: 'src' },
    },
  },
  composer: '#messageDraft',
  send: '[data-test-id="send-message-to-conversation"]',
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
