import type { Locator } from 'playwright-core'
import type { CommentSite, SiteComment } from '../comments.js'
import { expand, squash, type Field } from '../dom.js'
import type { ActivitySite } from '../activity.js'
import type { SignedIn } from '../session.js'
import { at, count, instant, list, record, scrollDown, string, wireComments, type WireComment } from '../wire.js'
import { markOne } from '../target.js'

// x.com. Its data-testid attributes are the same in every language. Which
// post answers which is taken from the data the page loads (`TweetDetail`):
// on the screen recommendations and ads are shaped like replies, and replies
// do not always say whom they answer. Direct messages are not here: X's Chat
// is end-to-end encrypted behind a passcode.

export const xSignedIn: SignedIn = { urls: ['https://x.com'], cookie: 'auth_token' }

const tweet = 'article[data-testid="tweet"]'
const link: Field = { selector: 'a[href*="/status/"]:has(time)', attr: 'href', pattern: /\/status\/(\d+)/ }
const moreReplies = /^(show|mostra)( more| altre)?( replies| risposte)$|^show probable spam$/i

const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' }

/** A post's own words: without the leading mentions the site hides, and with whole links. */
function textOf(result: Record<string, unknown>): string {
  const long = string(at(result, 'note_tweet', 'note_tweet_results', 'result', 'text'))
  if (long) return long.trim()
  const full = string(at(result, 'legacy', 'full_text')) ?? ''
  const range = list(at(result, 'legacy', 'display_text_range'))
  const shown = typeof range[0] === 'number' && typeof range[1] === 'number' ? Array.from(full).slice(range[0], range[1]).join('') : full
  return list(at(result, 'legacy', 'entities', 'urls')).reduce<string>((text, entry) => {
    const short = string(at(entry, 'url'))
    const whole = string(at(entry, 'expanded_url'))
    return short && whole ? text.replaceAll(short, whole) : text
  }, shown).replace(/&(amp|lt|gt);/g, entity => entities[entity]!).trim()
}

interface Tweet extends WireComment {
  replies: number | null
}

function tweetOf(value: unknown): Tweet | null {
  const outer = record(value)
  const result = record(outer?.tweet) ?? outer
  const id = string(result?.rest_id)
  if (!result || !id || !record(result.legacy)) return null
  const user = at(result, 'core', 'user_results', 'result')
  return {
    id, parentId: string(at(result, 'legacy', 'in_reply_to_status_id_str')),
    authorHandle: string(at(user, 'core', 'screen_name')) ?? string(at(user, 'legacy', 'screen_name')),
    authorName: string(at(user, 'core', 'name')) ?? string(at(user, 'legacy', 'name')),
    text: textOf(result), at: instant(at(result, 'legacy', 'created_at')),
    likes: count(at(result, 'legacy', 'favorite_count')), replies: count(at(result, 'legacy', 'reply_count')),
  }
}

/** Every post of the conversation in one answer; paid ones and the related posts are not part of it. */
function conversation(body: unknown): Tweet[] {
  const items = list(at(body, 'data', 'threaded_conversation_with_injections_v2', 'instructions')).flatMap(instruction => [
    ...list(at(instruction, 'entries')).flatMap(entry => /^(tweet|conversationthread)-/.test(string(at(entry, 'entryId')) ?? '')
      ? [at(entry, 'content', 'itemContent'), ...list(at(entry, 'content', 'items')).map(item => at(item, 'item', 'itemContent'))] : []),
    ...(/^conversationthread-/.test(string(at(instruction, 'moduleEntryId')) ?? '')
      ? list(at(instruction, 'moduleItems')).map(item => at(item, 'item', 'itemContent')) : []),
  ])
  return items.flatMap(item => at(item, 'promotedMetadata') ? [] : tweetOf(at(item, 'tweet_results', 'result')) ?? [])
}

const sendUrl = /\/graphql\/[^/]+\/Create(Note)?Tweet/

export const xComments: CommentSite = {
  url: post => `https://x.com/${post.handle}/status/${post.postId}`,
  ready: tweet,
  open(page, post) {
    // Later answers continue earlier ones: a reply is part of it when what it answers is.
    const parents = new Map<string, string | null>()
    const under = (id: string | null): boolean => {
      for (let current = id, steps = 0; current && steps < 100; current = parents.get(current) ?? null, steps++) if (current === post.postId) return true
      return false
    }
    return wireComments(page, post, {
      list: /\/graphql\/[^/]+\/TweetDetail/,
      parse(body) {
        const tweets = conversation(body)
        for (const one of tweets) parents.set(one.id, one.parentId)
        return tweets.filter(one => one.id !== post.postId && under(one.parentId))
          .map(one => ({ ...one, parentId: one.parentId === post.postId ? null : one.parentId }))
      },
      total: body => conversation(body).find(one => one.id === post.postId)?.replies ?? null,
      sent: { url: sendUrl, parse: body => tweetOf(at(body, 'data', 'create_tweet', 'tweet_results', 'result')
        ?? at(body, 'data', 'notetweet_create', 'tweet_results', 'result')) },
      locate: (page, comment, nonce) => markOne(page, tweet, nonce, [{ selector: 'a[href*="/status/"]:has(time)', attr: 'href', ends: `/status/${comment.id}` }]),
      shown: `${tweet} ~ ${tweet}, div:has(> div ${tweet}) + div ${tweet}`,
    })
  },
  async load(page) {
    await scrollDown(page)
    await expand(page, page.getByRole('button', { name: moreReplies }))
  },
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
  outgoing({ url, body }) {
    if (!sendUrl.test(url)) return undefined
    const parent = string(at(body, 'variables', 'reply', 'in_reply_to_tweet_id'))
    return parent ? [parent] : []
  },
  replyUrl: (post, id) => `https://x.com/${post.handle}/status/${id}`,
}

/** The dialog names the comment's author after "Replying to" and, where it quotes a post, quotes this one. */
async function answersDialog(dialog: Locator, target: SiteComment) {
  if (!target.authorHandle) return false
  const names = squash(await dialog.innerText()).match(/(?:replying to|in risposta a|rispondi a)((?:\s*,?\s*(?:@[A-Za-z0-9_]{1,15}|and\b|e\b))+)/i)?.[1]
  if (!names?.toLowerCase().split(/[\s,]+/).includes(`@${target.authorHandle.toLowerCase()}`)) return false
  const quoted = await dialog.locator('[data-testid="tweetText"]').allInnerTexts()
  // The screen shortens links, so only the words before one are compared.
  const start = (text: string) => squash(text).split(/https?:\/\/|\bt\.co\//)[0]!.trim()
  return !quoted.length || quoted.some(text => squash(text) === squash(target.text) || (start(target.text) !== '' && squash(text).startsWith(start(target.text))))
}

export const xActivity: ActivitySite = {
  url: handle => `https://x.com/${handle}`,
  ready: '[data-testid="UserName"]',
  name: '[data-testid="UserName"] span',
  description: '[data-testid="UserDescription"]',
  post: { item: tweet, fields: { id: link, text: { selector: '[data-testid="tweetText"]' }, url: { selector: 'a[href*="/status/"]:has(time)', attr: 'href' }, at: { selector: 'time', attr: 'datetime' } } },
}
