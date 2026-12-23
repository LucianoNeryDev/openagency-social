import type { Locator, Page } from 'playwright-core'
import { domComments, shownCount, type CommentSite, type Section, type SiteComment } from '../comments.js'
import { expand, squash, type Field } from '../dom.js'
import type { ActivitySite } from '../activity.js'
import type { SignedIn } from '../session.js'

// x.com. Its data-testid attributes are the same in every language. Direct
// messages are not here: X's Chat is end-to-end encrypted behind a passcode.

export const xSignedIn: SignedIn = { urls: ['https://x.com'], cookie: 'auth_token' }

const tweet = 'article[data-testid="tweet"]'
const link: Field = { selector: 'a[href*="/status/"]:has(time)', attr: 'href', pattern: /\/status\/(\d+)/ }
const fields = {
  id: link,
  handle: { selector: '[data-testid="User-Name"] a[href^="/"]', attr: 'href', pattern: /^\/([A-Za-z0-9_]{1,15})$/ },
  name: { selector: '[data-testid="User-Name"] a[href^="/"] span' },
  text: { selector: '[data-testid="tweetText"]' },
  at: { selector: 'time', attr: 'datetime' },
}
const moreReplies = /^(show|mostra)( more| altre)?( replies| risposte)$|^show probable spam$/i

// A post's page goes on with recommendations and ads, all shaped like replies.
const section: Section = {
  boundary: { selector: 'h2, [role="heading"]', text: /^\s*(discover more|more posts|related posts|more from|scopri altro|altri post|post correlati)/i },
  skip: '[data-testid="placementTracking"]',
  paid: /^\s*(ad|promoted|annuncio|promosso|sponsorizzato)\s*$/im,
  answering: /replying to|in risposta a/i,
}

/** The dialog names the comment's author after "Replying to" and, where it quotes a post, quotes this one. */
async function answersDialog(dialog: Locator, target: SiteComment) {
  if (!target.authorHandle) return false
  const names = squash(await dialog.innerText()).match(/(?:replying to|in risposta a)((?:\s*,?\s*(?:@[A-Za-z0-9_]{1,15}|and\b|e\b))+)/i)?.[1]
  if (!names?.toLowerCase().split(/[\s,]+/).includes(`@${target.authorHandle.toLowerCase()}`)) return false
  const quoted = await dialog.locator('[data-testid="tweetText"]').allInnerTexts()
  return !quoted.length || quoted.some(text => squash(text) === squash(target.text))
}

export const xComments: CommentSite = {
  url: post => `https://x.com/${post.handle}/status/${post.postId}`,
  ready: tweet,
  open: (page, post) => domComments(page, post, { item: tweet, fields, section,
    // The post's own reply button says how many replies it has.
    count: () => shownCount(page, `${tweet}:has(a[href$="/status/${post.postId}"]) [data-testid="reply"]`, /^\s*(\d[\d.,]*)\s*(repl|rispost)/i, 'aria-label') }),
  load: (page: Page) => expand(page, page.getByRole('button', { name: moreReplies })),
  item: tweet,
  replyButton: { selector: '[data-testid="reply"]' },
  editor: '[data-testid="tweetTextarea_0"]',
  submit: { selector: '[data-testid="tweetButton"]' },
  dialog: answersDialog,
  // The toast's "View" link carries the new post's ID.
  async receipt(page) {
    const href = await page.locator('[data-testid="toast"] a[href*="/status/"]').first().getAttribute('href', { timeout: 500 }).catch(() => null)
    return href?.match(/\/status\/(\d+)/)?.[1] ?? null
  },
  replyUrl: (post, id) => `https://x.com/${post.handle}/status/${id}`,
}

export const xActivity: ActivitySite = {
  url: handle => `https://x.com/${handle}`,
  ready: '[data-testid="UserName"]',
  name: '[data-testid="UserName"] span',
  description: '[data-testid="UserDescription"]',
  post: { item: tweet, fields: { id: link, text: fields.text, url: { selector: 'a[href*="/status/"]:has(time)', attr: 'href' }, at: fields.at } },
}
