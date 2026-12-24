import type { BrowserPlatform, ChannelKind } from '../../db/schema.js'

// What each browser platform offers beyond publishing, shared by the engine
// and the runner. A feature the site does not have, or one the runner cannot
// open, is null with the reason a person reads.

export interface BrowserFeatures {
  /** Reading and answering comments on the account's own posts. `maxLength` in characters. */
  comments: { maxLength: number } | null
  /** Reading and sending direct messages. */
  messages: { maxLength: number } | null
  /** Why there are no messages, when `messages` is null. */
  noMessages?: string
}

export const browserFeatures: Record<BrowserPlatform, BrowserFeatures> = {
  tiktok: { comments: { maxLength: 150 }, messages: { maxLength: 1_000 } },
  x: {
    comments: { maxLength: 280 }, messages: null,
    noMessages: 'X encrypts direct messages behind a passcode (Chat); the runner does not open them.',
  },
  linkedin: { comments: { maxLength: 1_250 }, messages: { maxLength: 5_000 } },
  threads: { comments: { maxLength: 500 }, messages: { maxLength: 1_000 } },
  pinterest: { comments: { maxLength: 500 }, messages: { maxLength: 1_000 } },
  reddit: { comments: { maxLength: 10_000 }, messages: { maxLength: 5_000 } },
}

/** The channel kinds of each browser platform. */
export const browserKinds: Record<BrowserPlatform, readonly ChannelKind[]> = {
  tiktok: ['tiktok_account'], x: ['x_account'], linkedin: ['linkedin_profile', 'linkedin_page'], threads: ['threads_account'],
  pinterest: ['pinterest_account'], reddit: ['reddit_account'],
}
