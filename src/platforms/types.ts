import type { LengthUnit } from '../text-length.js'
import type {
  AttemptUpload, ChannelKind, ChannelMetricName, ChannelMetricValues, DayMetricValues, MentionKind, MessageAttachment, MessagingPlatform, MetricName, MetricValues, Platform, PollResults, ProviderAppSettings,
} from '../db/schema.js'

/** A provider app with its secret resolved from the environment. */
export interface ResolvedProviderApp {
  id: string
  platform: Platform
  externalAppId: string
  secret: string
  settings: ProviderAppSettings
}

/**
 * When a grant stops working without the engine being able to renew it, as
 * the platform says: `expiresAt` for the token itself (a Meta user token's
 * 60 days, a Google refresh token Google gives an end), and
 * `dataAccessExpiresAt` for Meta's data access (90 days). Null where the
 * platform gives no end (a Page token, a system user's token).
 */
export interface AccessExpiry {
  expiresAt: Date | null
  dataAccessExpiresAt: Date | null
}

export interface ConnectedAccount {
  kind: ChannelKind
  externalId: string
  name: string
  /** What tells it from another of the same name, where a person has to choose (an address). */
  detail?: string
  token: string
  /** For platforms whose access tokens are short-lived (Google). */
  refreshToken?: string
  tokenExpiresAt: Date | null
  /** Permissions the platform says the grant holds for this account; absent when it does not say. */
  grantedScopes?: string[]
  /** The platform account it belongs to: a WhatsApp number's business account (WABA). */
  parentExternalId?: string
  /** When the grant ends, where the adapter knows; absent when it could not tell (the state stays `unknown` until the daily check). */
  access?: AccessExpiry
}

/**
 * A read through the browser runner stopped: `challenge`, `signed_out` and
 * `rate_limited` leave the account alone for a while, `layout_changed` and
 * `unsupported` only that read; the rest are the runner's own trouble.
 */
export class BrowserBlocked extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'BrowserBlocked'
  }
}

/** A channel's OAuth grant as stored, decrypted. */
export interface ChannelCredential {
  accessToken: string
  refreshToken?: string
  expiresAt: Date | null
  /** Set by a renewal whose response names the granted permissions (Google's `scope`); never stored with the token. */
  grantedScopes?: string[]
  /** Set by a renewal whose response says when the grant ends (Google's `refresh_token_expires_in`); never stored with the token. */
  access?: AccessExpiry
}

/**
 * The platform asked to slow down. The collectors pause every read on the
 * channel for an hour, or until `until`; it is never counted as a failure.
 * `app` means the limit belongs to the provider app or project (Meta's app
 * limit, YouTube's daily quota), so every channel on that app is paused.
 * `untilInMs`: for YouTube's daily share, how long until `until` by the
 * database's clock when it refused (0 or less: that clock says it has
 * passed), so a held-back try waits by that clock, not this process's.
 */
export class RateLimited extends Error {
  constructor(message: string, readonly scope: 'channel' | 'app' = 'channel', readonly until?: Date, readonly untilInMs?: number) {
    super(message)
    this.name = 'RateLimited'
  }
}

/** Thrown by `refreshCredential` when the grant is gone and the owner must connect again. */
export class ReauthRequired extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReauthRequired'
  }
}

/** Thrown by `metrics` when the platform says, to the account that owns it, that the post no longer exists. Never for a read that may only lack a permission. */
export class PostGone extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PostGone'
  }
}

export interface ChannelTarget {
  id: string
  kind: ChannelKind
  externalId: string
  /** The account's username without the @, when its name gives it (Instagram and Threads channels are named @username). */
  handle?: string
}

export interface MediaFile {
  id: string
  name: string
  mimeType: string
  sizeBytes: number
  /** An image's or video's size in pixels, when the file says. */
  width?: number | null
  height?: number | null
  /** What a photo shows, for who cannot see it, where the platform takes it (`ChannelLimits.describesPhotos`). */
  description?: string
  /** The bytes in order. Chunks after the last are not read until asked for. */
  chunks: () => AsyncIterable<Buffer>
  /** Signed, short-lived URL the platform can fetch the file from, when public media is configured. */
  publicUrl?: string
}

export interface MediaInfo {
  id: string
  mimeType: string
  sizeBytes: number
  width: number | null
  height: number | null
  /**
   * A video's length and codecs, read at upload. Null (or absent) for files
   * stored before they were read, or that do not say: those are let through.
   */
  durationMs?: number | null
  /** The video track's codec: `avc1` (H.264), `hvc1` or `hev1` (HEVC), `av01`, `vp09`, …; null without one. */
  videoCodec?: string | null
  /** The sound track's codec: `mp4a` (AAC), `Opus`, …; null without one. */
  audioCodec?: string | null
}

export interface BrowserAccountTarget {
  id: string
  handle: string
  /** Sealed to the runner; the engine cannot open it. */
  sealed: { ephemeralPublicKey: Buffer, nonce: Buffer, ciphertext: Buffer }
}

export interface PublishInput {
  /** The attempt being executed; the browser runner deduplicates on it. */
  attemptId: string
  channel: ChannelTarget
  /** OAuth channels only. */
  token: string
  /** Browser channels only. */
  browserAccount?: BrowserAccountTarget
  /** Long-running drivers call this while they wait, so the sweeper leaves the attempt alone. */
  heartbeat?: () => Promise<void>
  /**
   * Called right before the request that can make the post visible, outside
   * any error handling of that request. It throws AttemptClosedError when the
   * attempt was closed meanwhile (the engine is stopping and queued the job
   * again): the adapter must then send nothing and let the error through.
   */
  beforeVisible?: () => Promise<void>
  content: string
  media: MediaFile[]
  settings: Record<string, unknown>
  /** What earlier attempts of the job uploaded (the newest per file), for an adapter that can use it again. */
  uploads?: AttemptUpload[]
  /** Keeps an upload for later attempts as soon as it is made. Never throws. */
  recordUpload?: (upload: AttemptUpload) => Promise<void>
}

/** The attempt was closed before its visible request: nothing was sent, and the job is already queued again. */
export class AttemptClosedError extends Error {
  constructor() {
    super('The attempt was closed before its visible request')
    this.name = 'AttemptClosedError'
  }
}

export type PublishOutcome =
  | { kind: 'published', externalId: string, url?: string }
  /**
   * The platform did not create the post. `retryable` means trying again is
   * safe; `retryAt`, when the platform says when a rate limit lifts.
   * `heldBack`: this engine's own budget (YouTube's daily share) refused it
   * before anything was sent; `retryAt` is when the budget starts over and
   * `retryInMs` how long that was by the database's clock, which decides
   * when it is tried again (`shareRetryAt`).
   */
  | { kind: 'failed', retryable: boolean, code: string, detail: string, reauth?: boolean, retryAt?: Date, heldBack?: boolean, retryInMs?: number }
  /** The request may have reached the platform and no result was confirmed. */
  | { kind: 'uncertain', code: string, detail: string }

export interface ReconcileInput {
  /** The last attempt, which the browser runner knows by this ID. */
  attemptId: string
  channel: ChannelTarget
  token: string
  content: string
  settings: Record<string, unknown>
  since: Date
  /** Receipts already held by other jobs on this channel. */
  excludeExternalIds: string[]
}

export type ReconcileOutcome =
  | { kind: 'published', externalId: string, url?: string }
  | { kind: 'not_found' }
  | { kind: 'ambiguous', detail: string }

export interface MetricsInput {
  channel: ChannelTarget
  token: string
  /** The published post's ID from the job receipt. */
  externalId: string
  /** See `AccountMetricsInput.spendCall`. */
  spendCall?: () => void
  /** See `AccountMetricsInput.slowDown`. */
  slowDown?: (limit: RateLimited) => void
  /** The job's `settings.format`, when it named one (a story's numbers are read differently, and only for a day). */
  format?: string
  /** Whether the post carries a poll (`settings.poll`): its results are read too, where the platform tells them. */
  poll?: boolean
  /** When the post was due: a story's numbers end 24 hours after it. */
  publishedAt?: Date
  /** First complete day (YYYY-MM-DD) the platform's day numbers are requested from: the day after the last one held, else the publish day. */
  dayFrom?: string
}

export interface MetricsResult {
  values: MetricValues
  /** Metrics the grant may not read (a missing permission), or that the platform does not report for this post. */
  unavailable: MetricName[]
  /** How its poll goes; absent when it has none, and when this read could not tell. */
  poll?: PollResults
  /** The platform refused the login itself after the numbers were read: they are kept, and the channel needs a new login. */
  loginEnded?: true
  /**
   * The platform reports nothing more for this post (a story after 24 hours):
   * the numbers read so far stay, and the post is not read again.
   */
  final?: boolean
  /**
   * The platform's own complete day rows since `dayFrom` (YouTube Analytics).
   * Absent when the platform keeps no day history or refused the read this
   * time: the existing values are stored either way, and the next read retries.
   */
  days?: Array<{ day: string, values: DayMetricValues }>
}

export interface AccountMetricsInput {
  channel: ChannelTarget
  token: string
  /** Day metrics cover the last full day before this instant. */
  now?: Date
  /**
   * Called before each platform request after the first, which the caller
   * already paid for, so every request spends from the collectors' call
   * budget. A metrics read does not stop half-way: this only counts.
   */
  spendCall?: () => void
  /**
   * Called when the platform's usage figures say to slow down although the
   * read succeeded (Meta's usage headers at 90% or more): the caller pauses
   * the channel, or the app, as for a `RateLimited` error, and keeps the result.
   */
  slowDown?: (limit: RateLimited) => void
}

export interface AccountMetricsResult {
  values: ChannelMetricValues
  /** Metrics the grant may not read, that the platform hides, or that it no longer reports. */
  unavailable: ChannelMetricName[]
}

/** A post of somebody else that tags, mentions or quotes the account, or a review of it: untrusted text. */
export interface PlatformMention {
  externalId: string
  kind: MentionKind
  authorName: string | null
  authorHandle: string | null
  /** Empty when the post has no words. */
  text: string
  url: string | null
  publishedAt: Date
  /** A review's stars, 1 to 5; null when it has none. */
  rating?: number | null
  /** When the account answered it, by whatever way; null while it has not, absent where the platform does not say. */
  answeredAt?: Date | null
}
export type MentionsResult = { kind: 'ok', mentions: PlatformMention[] } | { kind: 'unavailable', reason: string }

/** Where Meta says an Instagram account was named: the caption of a post, or one of its comments. */
export interface MentionPlace { mediaId: string, commentId?: string | undefined }

export interface AccountActivityInput {
  channel: ChannelTarget
  token: string
  /** Browser channels only, here and in the inputs below. */
  browserAccount?: BrowserAccountTarget
  /** As for account metrics: called before each platform request after the first. */
  spendCall?: () => void
  /** See `AccountMetricsInput.slowDown`. */
  slowDown?: (limit: RateLimited) => void
}

/** The public face of an account. Absent fields are ones the platform does not give. */
export interface ChannelProfile {
  name: string | null
  username: string | null
  description: string | null
  website: string | null
  category: string | null
  pictureUrl: string | null
}

export type PlatformPostType = 'video' | 'reel' | 'short' | 'image' | 'carousel' | 'text' | 'link' | 'other'

/** A post or video on the account, made through the engine or anywhere else. */
export interface PlatformPost {
  externalId: string
  type: PlatformPostType
  /** Caption, message or title, clipped. */
  text: string | null
  url: string | null
  publishedAt: Date | null
  /** YouTube's privacy status (an upload starts private until published). */
  privacy?: 'public' | 'unlisted' | 'private'
  /** The video of a Facebook Page's post, when its link names one: the ID the engine keeps for a video it published. */
  videoId?: string
}

export interface AccountActivityResult {
  profile: ChannelProfile
  /** The newest posts, newest first; at most a page. */
  posts: PlatformPost[]
}

/** Posts one page of `postHistory` lists, and the most `postTotals` is asked for at once. */
export const historyPageSize = 50

export interface PostHistoryInput extends Omit<AccountActivityInput, 'browserAccount'> {
  /** The `next` of the page before; absent for the newest posts. */
  cursor?: string
}

export interface PostHistoryResult {
  /** At most `historyPageSize`, newest first. */
  posts: PlatformPost[]
  /** Where the next page starts; null after the oldest post. */
  next: string | null
}

/** Thrown by `postHistory` when the platform no longer takes the cursor: the listing starts again from the newest post. */
export class HistoryCursorExpired extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HistoryCursorExpired'
  }
}

export interface PostTotalsInput extends Omit<AccountActivityInput, 'browserAccount'> {
  /** At most `PlatformAdapter.totalsPerRead`. */
  externalIds: string[]
}

export interface PostTotals {
  externalId: string
  values: MetricValues
  unavailable: MetricName[]
  /** The post's title as it is now, where the platform gives it with the numbers. */
  text?: string | null
  privacy?: PlatformPost['privacy']
}

export interface ResponsesInput {
  channel: ChannelTarget
  token: string
  browserAccount?: BrowserAccountTarget
  /** The published post's ID from the job receipt. */
  externalId: string
  /**
   * Asked before each extra page of results; false stops paging. The first
   * request is already paid for by the caller.
   */
  morePages?: () => boolean
  /** See `AccountMetricsInput.slowDown`. */
  slowDown?: (limit: RateLimited) => void
}

/** A comment or reply. Only what the dashboard shows; no avatars, profile links or user IDs. */
export interface PlatformResponse {
  externalId: string
  parentExternalId: string | null
  authorName: string | null
  authorHandle: string | null
  text: string
  likeCount: number | null
  replyCount: number | null
  publishedAt: Date
  url: string | null
  /** Written by the channel's own account. Worked out while reading; no author ID is kept. */
  fromChannel?: boolean
  /** The platform says whether the comment may be replied to; absent where it says nothing. */
  canReply?: boolean
}

export type ResponsesResult =
  /** Newest first, at most a few hundred. Absent comments are not deletions. */
  | { kind: 'ok', responses: PlatformResponse[] }
  /** A missing permission, disabled comments or a deleted post. `reason` is shown to people. */
  | { kind: 'unavailable', reason: string }

export interface ChannelLimits {
  /** The longest post text, counted in `lengthUnit`. */
  maxLength: number
  /** The longest text beside photos or videos, where it is shorter than `maxLength`; absent where it is the same. */
  captionMaxLength?: number
  maxMedia: number
  /** How `maxLength` counts (src/text-length.ts); `characters` when absent. */
  lengthUnit?: LengthUnit
  /** The longest `title` setting, in characters, where the channel kind takes one. */
  titleMaxLength?: number
  /** The longest `firstComment` setting, counted in `lengthUnit`; left out on Facebook and Instagram, whose limit callers already know. */
  firstCommentMaxLength?: number
  /** How many accounts a post can invite as co-authors (`settings.collaborators`); absent where none. */
  maxCollaborators?: number
  /** The platform says which of them accepted (`collaborators`); absent where not. */
  tellsCollaborators?: true
  /** How many people a single photo, a reel or a story can tag (`settings.userTags`); absent where none. */
  maxUserTags?: number
  /** A post can say the place it is at (`settings.location`), which `place` names; absent where not. */
  takesLocation?: true
  /** A reel can play a track of the platform's library (`settings.music`), which `audio` searches; absent where not. */
  takesMusic?: true
  /** The platform says who follows or watches the account (`audience`); absent where not. */
  showsAudience?: true
  /** Others can invite the account to be co-author of their post, and it can answer (`collaborationInvites`); absent where not. */
  takesInvites?: true
  /** A reel can be tried on people who do not follow the account first (`settings.trial`); absent where not. */
  takesTrial?: true
  /** A post can go out without telling the subscribers (`settings.notifySubscribers: false`); absent where it cannot say. */
  choosesNotification?: true
  /** The labels a post can carry: made with AI (`settings.aiGenerated`), paid for by a brand (`settings.paidPartnership`); absent where none. */
  labels?: readonly PostLabel[]
  /** Who a post can leave its replies to (`settings.replyAudience`), beside everyone; absent where it cannot say. */
  replyAudiences?: readonly ReplyAudience[]
  /** The longest topic a post can carry (`settings.topic`), in characters; absent where none. */
  topicMaxLength?: number
  /** The poll a post can carry (`settings.poll`, its answers in order); absent where none. */
  poll?: PollRules
  /** The post formats the kind publishes (`settings.format`), src/platforms/formats.ts. */
  formats?: string[]
  /** Whether a photo's description (alternative text) goes with it; absent: it is left out. */
  describesPhotos?: boolean
}

/** Who can reply to a post: who it mentions, who the account follows, its followers, or nobody. */
export const replyAudiences = ['mentioned', 'following', 'followers', 'nobody'] as const
export type ReplyAudience = typeof replyAudiences[number]

export interface PlaceInput {
  channel: ChannelTarget
  token: string
}

/** A place a post can say it is at: the platform's ID, and what a person recognises it by. */
export interface Place {
  id: string
  name: string
  address: string | null
}

/** One group and how many it holds, in the part's unit. */
export interface AudienceGroup {
  /** An age range as `18-24` or `65+`; `female`, `male` or `other`; a country's ISO 3166-1 code; a city's name as the platform writes it. */
  key: string
  value: number
}

/** The largest group first, except ages, which go up. */
export interface AudiencePart {
  /** `percent` of all who were counted. */
  unit: 'people' | 'percent' | 'views'
  groups: AudienceGroup[]
}

/** An invitation to be co-author of somebody else's post, still to be answered. `text`: the post's; `media`: its file, at an address that ends. */
export interface CollaborationInvite {
  mediaExternalId: string
  authorHandle: string | null
  text: string
  media: { url: string, kind: 'photo' | 'video' } | null
}
/** `more`: there are others the read did not reach. */
export interface CollaborationInvites { invites: CollaborationInvite[], more: boolean }
export interface AnswerInviteInput {
  channel: ChannelTarget
  token: string
  mediaExternalId: string
  accept: boolean
}

/** Who follows a channel now, or who watched it in the last `days`. A part the platform does not give, or not for so few people, is null. */
export interface PlatformAudience {
  of: 'followers' | 'viewers'
  days: number | null
  ages: AudiencePart | null
  genders: AudiencePart | null
  countries: AudiencePart | null
  cities: AudiencePart | null
}

export interface PollRules {
  minOptions: number
  maxOptions: number
  /** Characters of one answer. */
  optionMaxLength: number
  /** Characters of the post's text, which is the question, where a poll takes fewer than a post. */
  questionMaxLength?: number
}

export const postLabels = ['aiGenerated', 'paidPartnership'] as const
export type PostLabel = typeof postLabels[number]

/** Songs, or the sounds people made for their own videos. */
export const audioKinds = ['music', 'original_sound'] as const
export type AudioKind = typeof audioKinds[number]

export interface AudioInput {
  channel: ChannelTarget
  token: string
  kind: AudioKind
  /** The words to look for; absent: what is popular now. */
  query?: string
}

/** A track a reel can play: the platform's ID, and what a person recognises it by. */
export interface AudioTrack {
  id: string
  title: string
  /** Who plays it; for an original sound, the @username of who made it. */
  artist: string | null
  durationMs: number | null
  /** Where it can be heard, for a day or so; not to be stored. */
  previewUrl: string | null
  /** Its page on the platform. */
  url: string | null
}

/** What a reply on a channel kind needs: the permission the grant must hold, and the longest text. */
export interface ReplyRules {
  /** As the platform names it when granting (Google's full scope URL). */
  permission: string
  maxLength: number
  /**
   * Replies nest more than one level (Facebook), so a thread's top-level
   * comment may be older than the stored responses: the adapter then reads it
   * with `replyTarget`. Elsewhere a reply's parent is the top-level comment.
   */
  deepThreads?: boolean
  /** Replies go under the answered comment itself, not its thread's top-level one. */
  exactTarget?: boolean
  /** How `maxLength` counts (src/text-length.ts); `characters` when absent. */
  lengthUnit?: LengthUnit
}

export interface ReplyInput {
  channel: ChannelTarget
  token: string
  /** The published post's ID from the job receipt. */
  postExternalId: string
  /** The comment the reply is posted under: its thread's top-level comment. */
  targetExternalId: string
  text: string
  /**
   * How long is left until the reply's deadline, read just before the
   * request: at 0 or less nothing is sent (`too_late`), and a request is
   * abandoned by the deadline.
   */
  deadlineInMs?: () => number
  browserAccount?: BrowserAccountTarget
  /** This try's ID; the browser runner deduplicates on it. */
  attemptId?: string
  /** Called while a browser send waits for the runner, so the sweeper leaves it alone. */
  heartbeat?: () => Promise<void>
}

/** A direct message to whoever wrote a comment on the channel's own post, addressed by that comment. */
export interface PrivateReplyInput {
  channel: ChannelTarget
  token: string
  commentExternalId: string
  text: string
  /** As a reply's. */
  deadlineInMs: () => number
}

/**
 * The platform did not create the reply. `retryable`: nothing was sent and
 * trying again may work. `permission`: the grant lacks it. `reauth`: the
 * grant is gone. `heldBack`, `retryAt` and `retryInMs`: this engine's own
 * budget refused it before it was sent, as for posts; a reply counts it as a
 * try all the same (src/replies.ts). `platformCode`: the platform's own
 * error code, when it gave one.
 */
export type ReplyFailure = { kind: 'failed', retryable: boolean, code: string, detail: string, permission?: string, reauth?: boolean, retryAt?: Date,
  heldBack?: boolean, retryInMs?: number, platformCode?: number }

export type ReplyOutcome =
  | { kind: 'sent', externalId: string, url?: string }
  | ReplyFailure
  /** The request may have reached the platform and no result was confirmed. */
  | { kind: 'uncertain', code: string, detail: string }

/** What a person wrote under somebody else's post that names the account (src/mention-answers.ts). */
export interface MentionAnswerInput {
  channel: ChannelTarget
  token: string
  /** As `PlatformMention.externalId`. */
  mentionExternalId: string
  text: string
}

/** Somebody else's post that names the account, to repost as it (src/mention-reposts.ts). */
export type MentionRepostInput = Omit<MentionAnswerInput, 'text'>

/**
 * An approved comment on a video the channel does not own (src/engagement.ts):
 * a new top-level comment, or a reply under the comment a link names.
 */
export interface CommentInput {
  channel: ChannelTarget
  token: string
  /** The video's ID on the platform. */
  videoExternalId: string
  /** The comment it answers under (`lc=` in a YouTube link); absent for a new top-level comment. */
  parentExternalId?: string
  text: string
  /** Refused as `target_too_old`, before anything is sent, when the video was published before this instant. */
  publishedAfter: Date
}

/** As a reply's: `sent` with the new comment's ID and link, a definite refusal, or uncertain when it may have been created. */
export type CommentOutcome = ReplyOutcome

export interface ReplyTargetInput {
  channel: ChannelTarget
  token: string
  /** The oldest ancestor of the answered comment that the stored responses know. */
  commentExternalId: string
}

/** The thread's top-level comment, read on the platform; a failed read sends nothing. */
export type ReplyTargetOutcome = { kind: 'top', externalId: string } | ReplyFailure

export interface FindReplyInput {
  channel: ChannelTarget
  token: string
  browserAccount?: BrowserAccountTarget
  /** The last try's ID, which the browser runner's own record is kept under. */
  attemptId?: string
  postExternalId: string
  targetExternalId: string
  text: string
  /** Only replies created at or after this instant. */
  since: Date
  /** Reply IDs other replies of the channel already hold. */
  excludeExternalIds: string[]
  /**
   * Called before each page after the first, which the caller already paid
   * for, so every request spends from the call budget. A look reads all its
   * pages once started: a partial read could miss a second match.
   */
  spendCall?: () => void
}

export type FindReplyOutcome =
  | { kind: 'found', externalId: string, url?: string }
  | { kind: 'not_found' }
  | { kind: 'ambiguous', detail: string }

export interface FirstCommentInput {
  channel: ChannelTarget
  token: string
  /** The published post's ID from the job receipt. */
  postExternalId: string
  /** The job's `settings.format`, when it named one. */
  format?: string
  text: string
}

export interface ThreadPostInput {
  channel: ChannelTarget
  token: string
  /** The post of the thread this one follows: the first from the job receipt, then the last one written. */
  afterExternalId: string
  text: string
  /** The thread is labelled as made with AI (`settings.aiGenerated`): each of its posts is one of its own. */
  aiGenerated?: true
}

export interface HideCommentInput {
  channel: ChannelTarget
  token: string
  /** The comment, someone else's, on the channel's own post. */
  commentExternalId: string
  hidden: boolean
}
/** Setting it twice changes nothing, so an answer that was lost is a failure worth trying again, never `uncertain`. */
export type HideCommentOutcome =
  | { kind: 'done' }
  | Extract<ReplyOutcome, { kind: 'failed' }>

/** Permissions by what they read (`readPermissions`). */
export interface ReadPermissions { statistics?: readonly string[], comments?: readonly string[] }

export interface LikeCommentInput {
  channel: ChannelTarget
  token: string
  /** The comment, someone else's, on the channel's own post. */
  commentExternalId: string
  liked: boolean
}
export type LikeCommentOutcome = HideCommentOutcome

/** Whether people can comment on a post now; `post_gone`: the platform does not find it. */
export type CommentsOpenOutcome = { kind: 'ok', open: boolean } | Extract<HideCommentOutcome, { kind: 'failed' }>
/** The co-authors of a post the platform names, and whether each accepted; `post_gone`: it does not find the post. */
export type CollaboratorsOutcome = { kind: 'ok', collaborators: Array<{ username: string, status: 'accepted' | 'pending' }> } | Extract<HideCommentOutcome, { kind: 'failed' }>
export interface SetCommentsOpenInput extends DeletePostInput {
  open: boolean
  /** Whom the post was published for (`replyAudience`): opening it again goes back to them. Absent: everybody. */
  replyAudience?: ReplyAudience
}

/** What a message can be answered with in one tap: the reactions Messenger, Instagram and WhatsApp all offer first; Bluesky takes any emoji. */
export const messageReactions = ['❤️', '👍', '😂', '😮', '😢', '🙏'] as const
export type MessageReaction = typeof messageReactions[number]

export interface MessageReactionInput {
  channel: ChannelTarget
  token: string
  recipientExternalId: string
  /** The message, which the person sent to the channel. */
  messageExternalId: string
  /** Null takes the reaction away. */
  reaction: MessageReaction | null
}
/**
 * What became of a change to a direct message or to who may write. Asking
 * twice is the same as once, so most platforms' lost answers are failures worth
 * trying again; `uncertain` where it was written to the platform and nothing
 * more is known: it may stand.
 */
export type MessageChangeOutcome = HideCommentOutcome | Extract<ReplyOutcome, { kind: 'uncertain' }>
export type MessageReactionOutcome = MessageChangeOutcome

export interface DeleteMessageInput {
  channel: ChannelTarget
  token: string
  recipientExternalId: string
  /** The message, which the channel sent. */
  messageExternalId: string
}
export type DeleteMessageOutcome = MessageChangeOutcome

export interface EditMessageInput extends DeleteMessageInput {
  /** What it says from now on. */
  text: string
}
/** `message_gone`: the platform does not find the message. */
export type EditMessageOutcome = MessageChangeOutcome

export interface BlockPersonInput {
  channel: ChannelTarget
  token: string
  recipientExternalId: string
  /** False: they can write to the channel again. */
  blocked: boolean
}
export type PersonAddressesInput = Pick<BlockPersonInput, 'channel' | 'recipientExternalId'>
/** `outside_window`: they wrote too long ago for the platform to block them. */
export type BlockPersonOutcome = Exclude<MessageChangeOutcome, { kind: 'failed' }> | Extract<MessageChangeOutcome, { kind: 'failed' }> & {
  /** The platform's own number for the refusal, for the log: its words may name the person. */
  platformCode?: number
}

export interface DeleteReplyInput {
  channel: ChannelTarget
  token: string
  /** The reply, which this engine sent from the channel. */
  replyExternalId: string
}
/** `comment_gone`: the platform no longer knows the reply, or does not say so apart from another refusal; the caller looks. */
export type DeleteReplyOutcome = HideCommentOutcome

export interface UndoMentionRepostInput {
  channel: ChannelTarget
  token: string
  /** The repost itself, never the post it repeats. */
  repostExternalId: string
}

export interface DeleteMentionAnswerInput {
  channel: ChannelTarget
  token: string
  mentionExternalId: string
  /** The answer, which this engine wrote under it. */
  answerExternalId: string
}

export interface EditReplyInput extends DeleteReplyInput {
  /** What it says from now on. */
  text: string
}
/** `comment_gone`: the platform does not find the reply. */
export type EditReplyOutcome = HideCommentOutcome

export interface DeletePostInput {
  channel: ChannelTarget
  token: string
  /** The post, which this engine published on the channel: the ID from the job receipt. */
  postExternalId: string
  /** The posts that follow it in a thread written one at a time, in order; they are deleted before it. */
  threadExternalIds?: readonly string[]
}
/** `done` also when the platform shows that the post is no longer there; `post_gone`: it does not find it, and nothing shows why. */
export type DeletePostOutcome = HideCommentOutcome

export interface EditPostInput extends DeletePostInput {
  /** The whole text the post has from now on (a video's description). */
  content: string
  /** A video's title; the one it has stays without it. */
  title?: string
}
/** `done` also when the post said that already; `post_gone`: the platform does not find it. */
export type EditPostOutcome = HideCommentOutcome

/** Which of a channel kind's published posts can be deleted and edited: the `settings.format`s, and the scope it takes. The first is a post that names none. */
export interface PostChangeRules {
  formats: readonly string[]
  permission: string
}

/** What sending a direct message on a channel kind needs. */
export interface MessageRules {
  platform: MessagingPlatform
  /** As the platform names it when granting. */
  permission: string
  maxLength: number
  /** How `maxLength` counts: Instagram's limit is 1,000 UTF-8 bytes. */
  unit: 'characters' | 'bytes'
  /**
   * How inbound messages arrive: `read` from the platform's conversation API
   * (the default), or `webhook` only, from the notifications the control
   * plane forwards (WhatsApp has no conversation API). A `webhook` kind is
   * never synced, and the engine records its own sends in the conversation.
   */
  inbound?: 'read' | 'webhook' | 'browser'
  /** `false`: the platform has no 24-hour answering window. */
  window?: false
  /** The 24 hours hold for automatic answers all the same: the platform bans accounts that write unasked. */
  automaticWindow?: true
  /** The photos a message may be, one each; none without it. */
  photo?: PhotoRules
  /** The videos a message may be, one each; none without it. */
  video?: MessageVideoRules
  /** The sounds a message may be, one each; none without it. */
  audio?: PhotoRules
  /** The PDFs a message may be, one each; none without it. */
  document?: PhotoRules
  /** A photo, video, sound or PDF is handed over as its bytes (`SendMessageInput.file`), not as a public link the platform fetches. */
  fileBytes?: true
  /** The channel can react to a message (`reactToMessage`). */
  reactions?: true
  /** The channel can delete a message it sent, for everyone (`deleteMessage`). */
  deletes?: true
  /** The channel can change the text of a message it sent (`editMessage`), for this many minutes. */
  editMinutes?: number
  /** The channel can block a person who writes to it (`blockPerson`). */
  blocks?: true
  /** A text can quote one message of the conversation (`SendMessageInput.quoted`). */
  quotes?: true
  /** One message can answer a comment in private (`replyPrivately`), for this many days after it was written. */
  privateReplyDays?: number
}

export interface PhotoRules {
  mimeTypes: readonly string[]
  maxBytes: number
}

export interface MessageVideoRules extends PhotoRules {
  /** The MP4 sample entries taken, where the platform says; anything else is refused before it is sent. */
  videoCodecs?: readonly string[]
  audioCodecs?: readonly string[]
}

export interface ConversationsInput {
  channel: ChannelTarget
  token: string
  browserAccount?: BrowserAccountTarget
}

/** The other side of a conversation. Only what answering and the inbox need. */
export interface MessageParticipant {
  /** PSID on Messenger, IGSID on Instagram. */
  externalId: string
  name: string | null
  username: string | null
}

export interface PlatformConversation {
  externalId: string
  updatedAt: Date
  /** Null when the platform listed nobody but the channel. */
  participant: MessageParticipant | null
  /** Browser channels: the list's snippet of the newest message, and its unread mark. */
  preview?: string | null
  unread?: boolean
}

export type ConversationsResult =
  /** The newest conversations, newest first; one page. */
  | { kind: 'ok', conversations: PlatformConversation[] }
  /** A missing permission or messaging turned off. `reason` is shown to people. */
  | { kind: 'unavailable', reason: string }

export interface ConversationMessagesInput {
  channel: ChannelTarget
  token: string
  browserAccount?: BrowserAccountTarget
  conversationExternalId: string
}

/** One message read from a conversation. Attachment URLs are never kept. */
export interface PlatformMessage {
  externalId: string
  /** Written by the channel's own account (the brand), from the engine or anywhere else. */
  fromChannel: boolean
  text: string
  attachments: MessageAttachment[]
  sentAt: Date
  /** The site showed no time: `sentAt` is when it was read. */
  untimed?: boolean
  /** The platform's ID of the earlier message it answers. */
  replyToExternalId?: string
  /** The emoji the person put on it; null for none, absent when the platform did not say. */
  personReaction?: string | null
}

/** The longest emoji kept: a family or a flag is several characters. */
const maxReactionLength = 64
/** An emoji, as a platform gives one a person reacted with; null for anything else. */
export function emojiOf(value: unknown): string | null {
  return typeof value === 'string' && value.length <= maxReactionLength && /^[\p{Emoji}\p{Emoji_Component}\p{Extended_Pictographic}]+$/u.test(value) && !/^[\d#*]+$/.test(value) ? value : null
}

/** An earlier message of the conversation, as a text quotes it. */
export interface QuotedMessage {
  externalId: string
  /** Written by the channel's own account. */
  fromChannel: boolean
  text: string
  /** The kind of its file, when it has one. */
  attachmentType: string | null
}

/** A photo or video sent in a message, whole. */
export interface MessageFile {
  /** As it was uploaded; a PDF is shown to the person by it. */
  name: string
  bytes: Buffer
  mimeType: string
  width: number | null
  height: number | null
}

export interface SendMessageInput {
  channel: ChannelTarget
  token: string
  /** The participant's PSID or IGSID; on WhatsApp their phone number (wa_id) or business-scoped user ID. */
  recipientExternalId: string
  /** Empty when the message is a photo, a video, a sound or a PDF. */
  text: string
  /** A photo, a video, a sound or a PDF in place of text: a signed, short-lived link the platform fetches. */
  photoUrl?: string
  videoUrl?: string
  audioUrl?: string
  document?: { url: string, name: string }
  /** The same as its bytes, where the rules say `fileBytes`. */
  file?: MessageFile
  /** The message a text answers, where the rules say `quotes`. */
  quoted?: QuotedMessage
  /** The engine's outgoing message, for platforms that echo a tag in their status reports (WhatsApp's `biz_opaque_callback_data`). */
  outgoingId?: string
  /** Whether the message may still leave, read just before it does: false once the person's 24 hours ended (`outside_window`). Platforms with an API of their own keep to the window themselves. */
  windowOpen?: () => boolean
  /** What the person wrote since the account's last message, newest first, which a platform with read receipts marks as read once the answer is accepted. */
  readExternalIds?: readonly string[]
  /** Browser channels: the conversation on the site, and as for replies the account, try, deadline and heartbeat. */
  conversationExternalId?: string
  browserAccount?: BrowserAccountTarget
  attemptId?: string
  deadlineInMs?: () => number
  heartbeat?: () => Promise<void>
}

export type SendMessageOutcome =
  | { kind: 'sent', externalId: string }
  | ReplyFailure
  /** The request may have reached the platform and no result was confirmed. */
  | { kind: 'uncertain', code: string, detail: string }

export interface FindMessageInput {
  channel: ChannelTarget
  token: string
  browserAccount?: BrowserAccountTarget
  attemptId?: string
  conversationExternalId: string
  text: string
  /** The message was a photo, a video, a sound or a PDF: look for the account's messages with one and no text. */
  file?: true
  /** Only messages created at or after this instant. */
  since: Date
  /** Message IDs other outgoing messages of the channel already hold. */
  excludeExternalIds: string[]
}

export interface MediaDownloadInput {
  channel: ChannelTarget
  token: string
  /** The platform's media ID from a stored attachment. */
  mediaId: string
  /** Its place among the message's attachments, from 0. */
  index?: number
  /** The message it came with, and a linked account's sealed reference to the file. */
  messageExternalId?: string
  linkedMedia?: string
  /** Larger files are refused before they are read. */
  maxBytes: number
}

export type MediaDownloadResult =
  | { kind: 'ok', mimeType: string, sizeBytes: number | null, body: ReadableStream<Uint8Array> }
  /** Gone at the platform (expired or deleted), too large, or refused. */
  | { kind: 'unavailable', reason: 'gone' | 'too_large' | 'refused' }

/** A platform's own count of what the account published in its rolling window, and the most it allows. */
export interface PublishingQuota {
  used: number
  total: number
  windowSeconds: number
  /** The refusal code when it is full. */
  code: string
}

export interface PlatformAdapter {
  readonly platform: Platform
  authorizeUrl(app: ResolvedProviderApp, state: string): string
  finishConnect(app: ResolvedProviderApp, code: string): Promise<ConnectedAccount[]>
  /**
   * Tells the platform the grant is gone when the channel is disconnected in
   * the engine (YouTube's API rules, DP §III.D.4: revoke the token at once).
   * Optional: platforms that cannot revoke a token simply lose the credential.
   */
  revoke?(app: ResolvedProviderApp | null, credential: ChannelCredential): Promise<void>
  /**
   * One sign-in gives every account the person manages, which may be other
   * clients' too, and the platform does not ask which: with more than one,
   * the engine does (src/channels.ts, `chosenAccounts`).
   */
  readonly choosesAccounts?: boolean
  limits(kind: ChannelKind): ChannelLimits
  /** Throws an EngineError when the settings or media do not suit the channel kind. */
  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string): void
  /** `app` is null for browser channels, which have no provider app. */
  publish(app: ResolvedProviderApp | null, input: PublishInput): Promise<PublishOutcome>
  reconcile(app: ResolvedProviderApp | null, input: ReconcileInput): Promise<ReconcileOutcome>
  /** Reads a published post's public numbers. Absent for platforms without a metrics API. */
  metrics?(app: ResolvedProviderApp | null, input: MetricsInput): Promise<MetricsResult>
  /** Reads the account's numbers. Absent for platforms without an account API. */
  accountMetrics?(app: ResolvedProviderApp | null, input: AccountMetricsInput): Promise<AccountMetricsResult>
  /** The account's profile and newest posts, read while a webhook watches them. */
  accountActivity?(app: ResolvedProviderApp | null, input: AccountActivityInput): Promise<AccountActivityResult>
  /** One page of the account's posts, back to its first. Throws as `metrics` does, and `HistoryCursorExpired`. */
  postHistory?(app: ResolvedProviderApp | null, input: PostHistoryInput): Promise<PostHistoryResult>
  /** Posts whose totals one `postTotals` call reads. */
  totalsPerRead?: number
  /** The totals of posts of the account; one the platform says is not there is left out of the answer. Throws as `metrics` does, but never `PostGone`. */
  postTotals?(app: ResolvedProviderApp | null, input: PostTotalsInput): Promise<PostTotals[]>
  /** Posts of others that tag, mention or quote the account, in one request. Absent where the platform does not say. */
  mentions?(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token' | 'slowDown'>): Promise<MentionsResult>
  /** Reads one mention the platform told of (src/mentions.ts, `notifyMentions`); null when it is not to be shown or no longer there. Throws as `mentions` does. */
  mention?(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token' | 'slowDown'> & { place: MentionPlace }): Promise<PlatformMention | null>
  /** What answering this kind of mention needs; null where the platform takes no answer to one. Absent, with `answerMention`, where none can be answered. */
  mentionAnswerRules?(kind: ChannelKind, mention: MentionKind): ReplyRules | null
  /** Answers a mention under it, as the account: a single write. */
  answerMention?(app: ResolvedProviderApp | null, input: MentionAnswerInput): Promise<ReplyOutcome>
  /** Deletes an answer `answerMention` wrote; nothing brings it back. Same permission as the answer, or `deletePermission`. Absent where the engine cannot: Instagram, where it is under a post of somebody else's. */
  deleteMentionAnswer?(app: ResolvedProviderApp | null, input: DeleteMentionAnswerInput): Promise<DeleteReplyOutcome>
  /** The permission reposting this kind of mention needs; null where it cannot be. Absent, with `repostMention`, where none can. */
  mentionRepostPermission?(kind: ChannelKind, mention: MentionKind): string | null
  /** Reposts a mention as the account: a single write. */
  repostMention?(app: ResolvedProviderApp | null, input: MentionRepostInput): Promise<ReplyOutcome>
  /** Takes back a repost `repostMention` made, by its ID; one already gone counts as done. Same permission. Absent where the platform documents no way: Threads. */
  undoMentionRepost?(app: ResolvedProviderApp | null, input: UndoMentionRepostInput): Promise<DeleteReplyOutcome>
  /** Reads the newest comments and replies on a published post. Absent where they are not read. */
  responses?(app: ResolvedProviderApp | null, input: ResponsesInput): Promise<ResponsesResult>
  /** What replying needs on this channel kind; null when the kind cannot reply. Absent where nothing can. */
  replyRules?(kind: ChannelKind): ReplyRules | null
  /** Posts one reply under a comment: a single platform request. */
  reply?(app: ResolvedProviderApp | null, input: ReplyInput): Promise<ReplyOutcome>
  /**
   * Comments on the channel's own published post as the account (a first
   * comment): a single platform request. Absent where the kind takes none.
   */
  firstComment?(app: ResolvedProviderApp | null, input: FirstCommentInput): Promise<ReplyOutcome>
  /**
   * Writes the next post of the channel's own thread, on a platform that takes
   * them one at a time (`oneByOneThreads`): a single visible request.
   */
  threadPost?(app: ResolvedProviderApp | null, input: ThreadPostInput): Promise<ReplyOutcome>
  /**
   * Comments on someone else's video as the account, once a person approved
   * the exact text (src/engagement.ts): one read of the video's age, then a
   * single write. Same permission and length as `replyRules`. Absent where
   * the engine does not comment on others' posts.
   */
  comment?(app: ResolvedProviderApp | null, input: CommentInput): Promise<CommentOutcome>
  /**
   * Hides someone's comment on the channel's own post from everyone but its
   * author and their friends, or shows it again. Same permission as
   * `replyRules`. Absent where the platform's API has no such thing.
   */
  hideComment?(app: ResolvedProviderApp | null, input: HideCommentInput): Promise<HideCommentOutcome>
  /** Whether `hideComment` and `deleteReply` work on this kind, on a platform whose kinds differ; absent: on every kind. */
  moderates?(kind: ChannelKind): boolean
  /** Whether this kind's comments can be liked by the account (`likeComment`). */
  likesComments?(kind: ChannelKind): boolean
  /**
   * The permission a like needs beside the one replies need, where it has one
   * of its own. Unlike that one it must be known to be granted: a login does
   * not ask for it by itself. Absent or null: none.
   */
  likePermission?(kind: ChannelKind): string | null
  /** The permission deleting the account's own replies and answers needs, where it is another than the one they are written with. Absent or null: none. */
  deletePermission?(kind: ChannelKind): string | null
  /**
   * What the login must have given to read all the statistics the engine
   * reads, and the comments; without one, part of them or all are missing.
   * Absent, or a key absent: that read needs no permission of its own, or the
   * engine does not do it there.
   */
  readPermissions?(kind: ChannelKind): ReadPermissions
  /** Likes a comment as the account, or takes the like back. */
  likeComment?(app: ResolvedProviderApp | null, input: LikeCommentInput): Promise<LikeCommentOutcome>
  /** Whether people can comment on a post of the channel's; the permission is the one replies need. Absent, with `setCommentsOpen`, where the engine cannot switch them. */
  commentsOpen?(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<CommentsOpenOutcome>
  /** Lets people comment on a post, or not; the comments that are there stay. */
  setCommentsOpen?(app: ResolvedProviderApp | null, input: SetCommentsOpenInput): Promise<HideCommentOutcome>
  /** Whether `setCommentsOpen` works on this kind, on a platform whose kinds differ; absent: on every kind. */
  switchesComments?(kind: ChannelKind): boolean
  /**
   * Deletes a reply the channel itself wrote; nothing brings it back. Same
   * permission as `replyRules`. Absent where the engine cannot.
   */
  deleteReply?(app: ResolvedProviderApp | null, input: DeleteReplyInput): Promise<DeleteReplyOutcome>
  /** Whether `editReply` works on this kind, on a platform whose kinds differ; absent: on every kind. */
  editsReplies?(kind: ChannelKind): boolean
  /** Replaces the text of a reply sent from the channel, with the permission replies need. The same text twice is the same as once. Absent where a reply cannot be changed. */
  editReply?(app: ResolvedProviderApp | null, input: EditReplyInput): Promise<EditReplyOutcome>
  /** Which posts `deletePost` and `editPost` take on this channel kind; null when none. */
  postChangeRules?(kind: ChannelKind): PostChangeRules | null
  /** Deletes a post the engine published on the channel; nothing brings it back. Absent where the engine cannot. */
  deletePost?(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<DeletePostOutcome>
  /** Refuses (`EngineError`) a text the platform would not take in place of a published post's. */
  checkPostEdit?(kind: ChannelKind, text: { content: string, title?: string }): void
  /** Replaces the text of a post the engine published on the channel; its media stay. Absent where the engine cannot. */
  editPost?(app: ResolvedProviderApp | null, input: EditPostInput): Promise<EditPostOutcome>
  /**
   * Sends the one direct message a comment can be answered with (where
   * `MessageRules.privateReplyDays`): a single platform request, whose
   * `externalId` is the message's. Absent where the platform has no such thing.
   */
  replyPrivately?(app: ResolvedProviderApp | null, input: PrivateReplyInput): Promise<ReplyOutcome>
  /** The account's own place (where `ChannelLimits.takesLocation`), or null when it has none. Reads only; throws as `metrics` does. */
  place?(app: ResolvedProviderApp | null, input: PlaceInput): Promise<Place | null>
  /** Tracks of the platform's library for a reel (where `ChannelLimits.takesMusic`), the likeliest first. Reads only; throws as `metrics` does. */
  audio?(app: ResolvedProviderApp | null, input: AudioInput): Promise<AudioTrack[]>
  /**
   * Who follows or watches the account, in groups (where
   * `ChannelLimits.showsAudience`); `refused` names the permission it lacks,
   * null when the platform does not allow it for another reason. Reads only;
   * throws as `metrics` does.
   */
  audience?(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>): Promise<PlatformAudience | { refused: string | null }>
  /** Invitations waiting for the account (only kinds that say `ChannelLimits.takesInvites`); `refused` as `audience` says it. Reads only; throws as `metrics` does. */
  collaborationInvites?(app: ResolvedProviderApp | null, input: Pick<AccountActivityInput, 'channel' | 'token'>): Promise<CollaborationInvites | { refused: string | null }>
  /** The accounts a post of the channel's invited as co-authors (only kinds that say `ChannelLimits.tellsCollaborators`). Reads only. */
  collaborators?(app: ResolvedProviderApp | null, input: DeletePostInput): Promise<CollaboratorsOutcome>
  /** Accepts one, which puts the post on the account's profile, or declines it. `comment_gone`: the platform does not find it. */
  answerCollaborationInvite?(app: ResolvedProviderApp | null, input: AnswerInviteInput): Promise<HideCommentOutcome>
  /** Looks under the comment for a reply the channel's own account wrote with this text, for an uncertain send. */
  findReply?(app: ResolvedProviderApp | null, input: FindReplyInput): Promise<FindReplyOutcome>
  /** Reads up a deep thread to its top-level comment (where `ReplyRules.deepThreads`). Reads only. */
  replyTarget?(app: ResolvedProviderApp | null, input: ReplyTargetInput): Promise<ReplyTargetOutcome>
  /** What sending direct messages needs on this channel kind; null when the kind has none. Absent where nothing can. */
  messageRules?(kind: ChannelKind): MessageRules | null
  /** The newest page of conversations. Reads only; throws `RateLimited` on a platform rate limit. */
  conversations?(app: ResolvedProviderApp | null, input: ConversationsInput): Promise<ConversationsResult>
  /** The newest messages of one conversation (20 at most), newest first. Reads only. */
  conversationMessages?(app: ResolvedProviderApp | null, input: ConversationMessagesInput): Promise<PlatformMessage[]>
  /** Sends one text message, one photo, one video, one sound or one PDF to the participant: a single platform request. */
  sendMessage?(app: ResolvedProviderApp | null, input: SendMessageInput): Promise<SendMessageOutcome>
  /** Reacts to a message the person sent, replacing the account's earlier reaction, or takes it away. */
  reactToMessage?(app: ResolvedProviderApp | null, input: MessageReactionInput): Promise<MessageReactionOutcome>
  /** Deletes for everyone a message the channel sent. */
  deleteMessage?(app: ResolvedProviderApp | null, input: DeleteMessageInput): Promise<DeleteMessageOutcome>
  /** Changes the text of a message the channel sent, on the person's side too. */
  editMessage?(app: ResolvedProviderApp | null, input: EditMessageInput): Promise<EditMessageOutcome>
  /** Blocks the person, so they cannot write to the channel, or takes it back. */
  blockPerson?(app: ResolvedProviderApp | null, input: BlockPersonInput): Promise<BlockPersonOutcome>
  /** The person's other addresses on the platform, where it says that two are the same person's; throws when it does not answer. */
  personAddresses?(input: PersonAddressesInput): Promise<string[]>
  /** Looks in the conversation for a message the channel's own account sent with this text, for an uncertain send. */
  findMessage?(app: ResolvedProviderApp | null, input: FindMessageInput): Promise<FindReplyOutcome>
  /** Reads a received attachment's bytes, where attachments keep a media ID (WhatsApp, Messenger, Instagram). Reads only. */
  downloadMedia?(app: ResolvedProviderApp | null, input: MediaDownloadInput): Promise<MediaDownloadResult>
  /**
   * Renews an expiring grant. Throws `ReauthRequired` when the platform
   * refuses it; any other error is transient.
   */
  refreshCredential?(app: ResolvedProviderApp, credential: ChannelCredential): Promise<ChannelCredential>
  /**
   * One cheap read that proves the channel's token still works (the daily
   * token check). Throws `ReauthRequired` when the platform says the token
   * is invalid or revoked; any other error is transient. Returns when the
   * grant ends where the platform says so (Meta's `debug_token`, which costs
   * a second call, spent through `spendCall`); nothing when it does not tell.
   */
  checkCredential?(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string, spendCall?: () => void }): Promise<AccessExpiry | void>
  /**
   * The account's live publishing quota, read right before a publish
   * (Instagram's `content_publishing_limit`): one call. Null when the kind
   * has none or the read failed; a failed read never stops the publish.
   */
  publishingQuota?(app: ResolvedProviderApp | null, input: { channel: ChannelTarget, token: string }): Promise<PublishingQuota | null>
  /** Refresh when the access token expires within this long. */
  readonly refreshBeforeMs?: number
  /**
   * Keep idle channels alive: refresh ahead of expiry even when nothing is
   * published, for grants that lapse unless renewed (Instagram's 60 days).
   */
  readonly keepAlive?: boolean
}
