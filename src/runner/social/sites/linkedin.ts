import type { Page } from 'playwright-core'
import type { ActivitySite } from '../activity.js'
import { assertUsable } from '../checks.js'
import { domComments, shownCount, type CommentSite, type PostContext } from '../comments.js'
import { ScriptError } from '../../executor.js'
import { expand } from '../dom.js'
import type { InboxTarget, MessageSite } from '../messages.js'
import { visit, type SignedIn } from '../session.js'

// linkedin.com, for a member's profile or a Page they administer. A Page is
// never answered for as the person: the reply box must show the Page.

export const linkedinSession: SignedIn = { urls: ['https://www.linkedin.com'], cookie: 'li_at' }

const companyId = (target?: { kind: string, externalId: string }) => {
  if (target?.kind !== 'linkedin_page') return null
  if (!/^\d+$/.test(target.externalId)) throw new ScriptError('unsupported', 'A LinkedIn Page channel needs the company ID')
  return target.externalId
}

// Read once per Page from its own admin screen: comments and the reply box name the Page, not its ID.
const pageNames = new Map<string, string>()

async function pageName(page: Page, company: string) {
  const known = pageNames.get(company)
  if (known) return known
  await visit(page, `https://www.linkedin.com/company/${company}/admin/`, 'h1')
  if (!new URL(page.url()).pathname.startsWith(`/company/${company}/admin`)) throw new ScriptError('unsupported', 'This account does not administer the Page')
  const name = (await page.locator('h1').first().innerText()).trim()
  if (!name) throw new ScriptError('layout_changed', 'The Page\'s name is not where the runner reads it')
  pageNames.set(company, name)
  return name
}

// LinkedIn is replacing its readable class names, page by page. What a part
// says of itself (its URN, role and type) is accepted beside them; which box
// and which button belong to the comment is proven from where they stand.
// The newest pages have no `article`: a comment is three nested elements with
// one `componentkey`, and a reply stands beside its comment, not in it.
const keyed = '[componentkey^="replaceableComment_"]'
const comment = `article.comments-comment-entity, article.comments-comment-item, article[data-id^="urn:li:comment:"], ${keyed}:not(${keyed} *)`
/** LinkedIn's 19-digit IDs begin with the time they were made, in milliseconds. */
function writtenAt(id: string) {
  const digits = id.match(/:(\d{19})$/)?.[1]
  return digits ? new Date(Number(BigInt(digits) >> 22n)).toISOString() : null
}

const commentBox = '.comments-comment-box, .comments-reply-box'

export const linkedinComments: CommentSite = {
  url: post => {
    const company = companyId(post.target)
    return `https://www.linkedin.com/feed/update/${post.postId}/${company ? `?actorCompanyId=${company}` : ''}`
  },
  ready: '[data-testid*="commentList"], [componentkey$="FeedType_FEED_DETAIL"], .feed-shared-update-v2, [data-urn^="urn:li:"], [data-id^="urn:li:activity"]',
  async prepare(page, post) {
    const company = companyId(post.target)
    if (company) await pageName(page, company)
  },
  open(page, post: PostContext) {
    const company = companyId(post.target)
    return domComments(page, post, {
      item: comment,
      fields: {
        // `(activity:N,M)`, or `(urn:li:activity:N,M)` on the newest pages: one ID for both.
        id: [{ attr: 'data-id', pattern: /urn:li:comment:\((?:urn:li:)?([^)]+)\)/ }, { attr: 'componentkey', pattern: /urn:li:comment:\((?:urn:li:)?([^)]+)\)/ }],
        handle: { selector: 'a[href*="/in/"], a[href*="/company/"]', attr: 'href', pattern: /\/(?:in|company)\/([^/?#]+)/ },
        name: [{ selector: '.comments-comment-meta__description-title' }, { selector: 'a[href*="/in/"] span[aria-hidden="true"], a[href*="/company/"] span[aria-hidden="true"]' }],
        text: [{ selector: '.comments-comment-item__main-content' }, { selector: '.update-components-text' }, { selector: '[data-testid="expandable-text-box"]' }],
        at: { selector: 'time' },
      },
      id: value => `urn:li:comment:${value.replace(',', ':')}`,
      when: writtenAt,
      own: company ? (handle, name) => handle === company || name === pageNames.get(company) : undefined,
      count: () => shownCount(page, '.social-details-social-counts__comments'),
    })
  },
  async load(page) {
    if (!await page.locator(comment).first().isVisible().catch(() => false)) {
      await page.getByRole('button', { name: /^(comment|commenta)$/i }).first().click({ timeout: 8_000 }).catch(() => undefined)
      await page.waitForTimeout(2_000)
      await assertUsable(page)
    }
    await expand(page, page.getByRole('button', { name: /(load|see) (more|previous) (comments|replies)|(carica|mostra) (altri commenti|altre risposte|commenti precedenti|risposte precedenti)/i }))
  },
  item: comment,
  replyButton: { selector: 'button.comments-comment-social-bar__reply-action-button, button.comments-comment-social-bar__reply-action-button--cr, button[aria-label^="Reply" i], button[aria-label^="Rispondi" i]' },
  // The post's own box matches too: the runner takes only the one that opens on the comment.
  editor: `${commentBox.split(', ').map(box => `${box} [contenteditable="true"]`).join(', ')}, [contenteditable="true"][role="textbox"]`,
  submit: { selector: 'button.comments-comment-box__submit-button, button.comments-comment-box__submit-button--cr, button[class*="submit-button"], button[type="submit"]' },
  twoLevels: true,
  repliesBeside: true,
  async identity(_page, editor, post) {
    const company = companyId(post.target)
    if (!company) return
    const name = pageNames.get(company)!.replace(/["\\]/g, '\\$&')
    const whole = commentBox.split(', ').map(box => `contains(concat(" ", normalize-space(@class), " "), " ${box.slice(1)} ")`).join(' or ')
    const box = editor.locator(`xpath=ancestor::*[${whole}][1]`)
    if (!await box.locator(`img[alt*="${name}" i], [aria-label*="${name}" i]`).first().isVisible().catch(() => false)) {
      throw new ScriptError('identity_unconfirmed', 'The reply box does not show the Page as the author')
    }
  },
}

const inboxPath = (inbox: InboxTarget) => {
  const company = companyId(inbox.target)
  return company ? `/company/${company}/admin/inbox` : '/messaging'
}

export const linkedinMessages: MessageSite = {
  inboxUrl: inbox => `https://www.linkedin.com${inboxPath(inbox)}/`,
  path: inboxPath,
  inbox: '.msg__list-detail, .msg-conversations-container,.msg-conversations-container__conversations-list, li.msg-conversation-listitem',
  conversation: {
    item: 'li.msg-conversation-listitem',
    fields: {
      id: { selector: 'a[href*="/thread/"]', attr: 'href', pattern: /\/thread\/([^/?]+)/, only: true },
      name: [{ selector: '.msg-conversation-listitem__participant-names' }, { selector: 'h3' }, { selector: '[class*="participant-names"]' }],
      preview: { selector: '[class*="message-snippet"]' },
      at: { selector: 'time, [class*="time-stamp"]' },
      unread: { selector: '[class*="unread-count"], .notification-badge__count' },
    },
    // The rows hold no link any more: the address of the opened conversation does.
    openToIdentify: 10,
    // Thread IDs end in base64 padding, which an ID may not hold.
    encodeId: id => id.replace(/=/g, ':'),
  },
  address: {
    url: (id, inbox) => `https://www.linkedin.com${inboxPath(inbox)}/thread/${id.replace(/:/g, '=')}/`,
    id: url => decodeURIComponent(url.pathname).match(/\/thread\/([^/]+)\/?$/)?.[1]?.replace(/=/g, ':') ?? null,
  },
  thread: '.msg-s-message-list, .msg-s-message-list-content',
  title: '.msg-entity-lockup__entity-title, .msg-thread h2',
  message: {
    item: 'li.msg-s-message-list__event',
    fields: {
      id: { selector: '[data-event-urn]', attr: 'data-event-urn' },
      text: { selector: '.msg-s-event-listitem__body' },
      // LinkedIn marks the other person's messages, not one's own.
      own: { selector: '.msg-s-event-listitem', attr: 'class' },
      image: { selector: '.msg-s-event-listitem__image-container img', attr: 'src' },
    },
    ownWhen: value => !value.includes('--other'),
  },
  composer: '.msg-form__contenteditable[contenteditable="true"]',
  send: '.msg-form__send-button',
}

export const linkedinActivity: ActivitySite = {
  url: (handle, target) => {
    const company = companyId(target)
    return company ? `https://www.linkedin.com/company/${company}/admin/page-posts/published/` : `https://www.linkedin.com/in/${handle}/recent-activity/all/`
  },
  ready: 'main',
  name: 'h1',
  post: {
    item: '[data-urn^="urn:li:activity"], [data-urn^="urn:li:ugcPost"], [data-urn^="urn:li:share"]',
    fields: { id: { attr: 'data-urn' }, text: { selector: '.update-components-text' } },
  },
}
