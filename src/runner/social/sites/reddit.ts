import type { ActivitySite } from '../activity.js'
import { domComments, shownCount, type CommentSite } from '../comments.js'
import { expand } from '../dom.js'
import type { MessageSite } from '../messages.js'
import type { SignedIn } from '../session.js'

// reddit.com: comments are `shreddit-comment` elements that carry their IDs;
// private messages are Reddit Chat, built from web components.

export const redditSignedIn: SignedIn = { urls: ['https://www.reddit.com'], cookie: 'reddit_session' }

const bare = (id: string) => id.replace(/^t3_/, '')

export const redditComments: CommentSite = {
  url: post => `https://www.reddit.com/comments/${bare(post.postId)}/`,
  ready: 'shreddit-post',
  open: (page, post) => domComments(page, post, {
    item: 'shreddit-comment',
    fields: {
      id: { attr: 'thingid' },
      handle: { attr: 'author' },
      name: { attr: 'author' },
      text: { selector: '[slot="comment"]' },
      at: [{ selector: 'faceplate-timeago', attr: 'ts' }, { selector: 'time', attr: 'datetime' }, { attr: 'created-timestamp' }],
      likes: { attr: 'score' },
    },
    count: () => shownCount(page, 'shreddit-post', /^\s*(\d+)/, 'comment-count'),
  }),
  load: page => expand(page, page.getByRole('button', { name: /more repl|more comments|altre risposte|altri commenti/i })),
  item: 'shreddit-comment',
  replyButton: { selector: 'button', text: /^\s*(reply|rispondi)\s*$/i },
  editor: '[contenteditable="true"]',
  submit: { selector: 'button', text: /^\s*(comment|commenta)\s*$/i },
  replyUrl: (post, id) => `https://www.reddit.com/comments/${bare(post.postId)}/comment/${id.replace(/^t1_/, '')}/`,
}

export const redditMessages: MessageSite = {
  // Also reached as chat.reddit.com, where a room's address has no `/chat`.
  inboxUrl: () => 'https://www.reddit.com/chat/',
  inbox: 'rs-rooms-nav, rs-rooms-nav-room',
  conversation: {
    item: 'rs-rooms-nav-room',
    fields: {
      id: [{ selector: 'a[href*="/room/"]', attr: 'href', pattern: /\/room\/!?([^/?]+)/ }, { attr: 'room', pattern: /^!?([^/?]+)$/ }],
      name: { selector: '.room-name' },
      preview: { selector: '.last-message' },
      unread: { selector: '.unread, [data-testid="unread"]', attr: 'class' },
    },
  },
  address: {
    url: id => `https://www.reddit.com/chat/room/!${id}`,
    id: url => decodeURIComponent(url.pathname).match(/^(?:\/chat)?\/room\/!?([^/]+)\/?$/)?.[1] ?? null,
  },
  thread: 'rs-message-composer',
  message: {
    item: 'rs-timeline-event',
    fields: {
      id: { attr: 'data-id' },
      text: [{ selector: '.room-message-text' }, { selector: '.room-message-body' }],
      // The name over a run of messages, or the label a screen reader gets.
      own: [{ selector: '.user-name' }, { selector: '.room-message', attr: 'aria-label', pattern: /^(\S+)\s+(?:said|ha (?:detto|scritto))\b/i }],
      image: { selector: 'img.room-message-image, rs-image-message img', attr: 'src' },
    },
    ownWhen: (author, inbox) => author.replace(/^u\//, '').toLowerCase() === inbox.handle.toLowerCase(),
    grouped: true,
  },
  composer: 'rs-message-composer textarea',
  send: 'rs-message-composer button[type="submit"], rs-message-composer button[aria-label*="Send" i]',
}

export const redditActivity: ActivitySite = {
  url: handle => `https://www.reddit.com/user/${handle}/submitted/`,
  ready: 'shreddit-post, shreddit-feed, h1',
  name: 'h1',
  post: {
    item: 'shreddit-post',
    fields: { id: { attr: 'id' }, text: { attr: 'post-title' }, url: { attr: 'permalink' }, at: { attr: 'created-timestamp' } },
  },
}
