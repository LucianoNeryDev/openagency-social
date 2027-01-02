import { sql } from 'drizzle-orm'
import { bigint, bigserial, boolean, check, customType, date, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import type { MessageReaction, PlatformPostType } from '../platforms/types.js'

const bytea = customType<{ data: Buffer, driverData: Buffer }>({ dataType: () => 'bytea' })
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()

// `instagram` is Instagram's own login (accounts without a Facebook Page); `meta` covers Pages and the Instagram accounts linked to them.
// `tiktok`, `x`, `linkedin`, `threads`, `pinterest` and `reddit` are driven through the browser runner; Threads, LinkedIn and TikTok also have their own API (`threads_profile`, `linkedin_member`, the read-only `tiktok_display`).
// `whatsapp` is WhatsApp: the Business Platform (Cloud API, `whatsapp_number`), connected through a Meta app of its own record,
// or an account linked as a companion device by QR code (`whatsapp_linked`, ADR 0007), which has no provider app.
// `bluesky` is connected with an app password; all its channels share one built-in provider app, which has no secret (src/bluesky.ts).
// `telegram` is a channel, through a bot its owner made; as Bluesky, one built-in provider app without a secret (src/telegram.ts).
// `google_business` is a business's place on Google Search and Maps, apart from `youtube`: another Google project, permission and quota.
export const platforms = ['meta', 'tiktok', 'youtube', 'instagram', 'x', 'linkedin', 'threads', 'pinterest', 'reddit', 'whatsapp', 'bluesky', 'google_business', 'telegram'] as const
export type Platform = typeof platforms[number]
export const channelKinds = ['facebook_page', 'instagram_account', 'tiktok_account', 'youtube_channel', 'x_account',
  'linkedin_profile', 'linkedin_page', 'threads_account', 'pinterest_account', 'reddit_account', 'whatsapp_number', 'whatsapp_linked', 'threads_profile', 'linkedin_member', 'bluesky_account', 'tiktok_display', 'google_location', 'telegram_channel'] as const
export type ChannelKind = typeof channelKinds[number]
export const channelStatuses = ['active', 'needs_reauth', 'disabled'] as const
export type ChannelStatus = typeof channelStatuses[number]
/** Whether a channel's access to the platform runs out soon (src/access.ts); `unknown` until the engine has learned it. */
export const accessStates = ['ok', 'expiring', 'expired', 'unknown'] as const
export type AccessState = typeof accessStates[number]
export const jobStates = ['queued', 'running', 'published', 'failed', 'uncertain', 'cancelled'] as const
export type JobState = typeof jobStates[number]
/** Worker lanes: video and browser jobs have their own slots, so a few long ones cannot hold other posts back. */
export const jobLanes = ['standard', 'video', 'browser'] as const
export type JobLane = typeof jobLanes[number]
export const attemptOutcomes = ['succeeded', 'failed_retryable', 'failed_final', 'uncertain'] as const
export type AttemptOutcome = typeof attemptOutcomes[number]

function oneOf(column: string, values: readonly string[]) {
  return sql.raw(`${column} in (${values.map(value => `'${value}'`).join(', ')})`)
}

export interface ProviderAppSettings {
  /** Facebook Login for Business configuration. */
  configId?: string
  scopes?: string[]
}

export const providerApps = pgTable('provider_apps', {
  id: text('id').primaryKey(),
  platform: text('platform').$type<Platform>().notNull(),
  externalAppId: text('external_app_id').notNull(),
  ownerKind: text('owner_kind').$type<'agency' | 'tenant'>().notNull(),
  ownerOrganizationId: text('owner_organization_id'),
  // Name of the secret in the service environment, never the secret itself.
  secretRef: text('secret_ref').notNull(),
  mode: text('mode').$type<'development' | 'live'>().notNull().default('development'),
  settings: jsonb('settings').$type<ProviderAppSettings>().notNull().default({}),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('provider_apps_platform', oneOf('platform', platforms)),
  check('provider_apps_owner_kind', oneOf('owner_kind', ['agency', 'tenant'])),
  check('provider_apps_mode', oneOf('mode', ['development', 'live'])),
  check('provider_apps_tenant_owner', sql`(owner_kind = 'tenant') = (owner_organization_id is not null)`),
  unique('provider_apps_platform_external').on(table.platform, table.externalAppId),
])

export const channels = pgTable('channels', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  // API channels come from a provider app's OAuth; browser channels from a vault login; a linked WhatsApp has neither.
  providerAppId: text('provider_app_id').references(() => providerApps.id),
  browserAccountId: uuid('browser_account_id').references(() => browserAccounts.id),
  platform: text('platform').$type<Platform>().notNull(),
  kind: text('kind').$type<ChannelKind>().notNull(),
  externalId: text('external_id').notNull(),
  name: text('name').notNull(),
  // The platform account the channel belongs to, where it has one: a WhatsApp number's business account (WABA).
  parentExternalId: text('parent_external_id'),
  status: text('status').$type<ChannelStatus>().notNull().default('active'),
  // Permissions the grant holds, as the platform reported them at connect or
  // renewal; null when unknown (imported, or connected before they were read).
  grantedScopes: text('granted_scopes').array(),
  // Permissions a platform refused on a send; cleared when the channel connects again.
  refusedScopes: text('refused_scopes').array().notNull().default(sql`'{}'::text[]`),
  // When the daily token check last proved the grant works, or found it refused (src/token-check.ts).
  tokenCheckedAt: timestamp('token_checked_at', { withTimezone: true }),
  // When the platform says the grant ends (a token's own expiry, not one the
  // engine renews by itself), and when Meta's data access for it ends; null
  // when it gives none. Learned at connect, renewal and the daily token check.
  accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
  dataAccessExpiresAt: timestamp('data_access_expires_at', { withTimezone: true }),
  // When those were last learned; null until then (state `unknown`).
  accessCheckedAt: timestamp('access_checked_at', { withTimezone: true }),
  // The state last announced (channels.changed, channel.access.changed); the API works it out from the times above.
  accessState: text('access_state').$type<AccessState>().notNull().default('unknown'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('channels_platform', oneOf('platform', platforms)),
  check('channels_kind', oneOf('kind', channelKinds)),
  check('channels_status', oneOf('status', channelStatuses)),
  check('channels_access_state', oneOf('access_state', accessStates)),
  check('channels_driver', sql`case when kind = 'whatsapp_linked' then provider_app_id is null and browser_account_id is null
    else (provider_app_id is null) <> (browser_account_id is null) end`),
  // A WhatsApp account is linked to one channel at a time.
  uniqueIndex('channels_linked_number').on(table.externalId).where(sql`kind = 'whatsapp_linked' and status <> 'disabled'`),
  // Telegram tells each thing to a bot once, so a bot serves one channel at a time.
  uniqueIndex('channels_telegram_bot').on(table.parentExternalId).where(sql`kind = 'telegram_channel' and status <> 'disabled'`),
  unique('channels_app_external_organization').on(table.providerAppId, table.externalId, table.organizationId),
  unique('channels_browser_account').on(table.browserAccountId),
  index('channels_organization').on(table.organizationId),
])

export const channelCredentials = pgTable('channel_credentials', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  keyId: text('key_id').notNull(),
  nonce: bytea('nonce').notNull(),
  // AES-256-GCM ciphertext with the 16-byte tag appended. The plaintext is the
  // access token, or a v1 JSON envelope that also holds a refresh token.
  ciphertext: bytea('ciphertext').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A linked WhatsApp's session (ADR 0007): its device identity and Signal keys,
 * one sealed value per name, bound to the channel and the name. Whoever holds
 * them can read and send as the account, so they are never returned.
 */
export const whatsappLinkKeys = pgTable('whatsapp_link_keys', {
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  keyId: text('key_id').notNull(),
  nonce: bytea('nonce').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  updatedAt: updatedAt(),
}, table => [
  primaryKey({ columns: [table.channelId, table.name] }),
])

/**
 * The posts of a Telegram channel its bot was told of, or made. Telegram gives
 * nothing back when asked, so what the other platforms are read for is kept
 * here: which posts there are, where their comments go, and their numbers.
 */
export const telegramPosts = pgTable('telegram_posts', {
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  messageId: bigint('message_id', { mode: 'number' }).notNull(),
  organizationId: text('organization_id').notNull(),
  mediaGroupId: text('media_group_id'),
  type: text('type').$type<PlatformPostType>().notNull(),
  // Its first 500 characters.
  text: text('text'),
  url: text('url').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  // The copy Telegram makes in the discussion group: comments answer it.
  groupChatId: text('group_chat_id'),
  groupMessageId: bigint('group_message_id', { mode: 'number' }),
  reactions: integer('reactions').notNull().default(0),
  pollId: text('poll_id'),
  poll: jsonb('poll').$type<PollResults>(),
}, table => [
  primaryKey({ columns: [table.channelId, table.messageId] }),
  uniqueIndex('telegram_posts_thread').on(table.channelId, table.groupChatId, table.groupMessageId),
  index('telegram_posts_poll').on(table.channelId, table.pollId).where(sql`poll_id is not null`),
  index('telegram_posts_organization').on(table.organizationId),
  index('telegram_posts_published').on(table.publishedAt),
])

/** The comments of those posts: `post_responses` is filled from here, as it is from a read elsewhere, once the post has a job. */
export const telegramComments = pgTable('telegram_comments', {
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  // The group and the message in it, as `<chat>:<message>`.
  externalId: text('external_id').notNull(),
  organizationId: text('organization_id').notNull(),
  postMessageId: bigint('post_message_id', { mode: 'number' }).notNull(),
  parentExternalId: text('parent_external_id'),
  authorName: text('author_name'),
  authorHandle: text('author_handle'),
  text: text('text').notNull(),
  url: text('url'),
  fromChannel: boolean('from_channel').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
}, table => [
  primaryKey({ columns: [table.channelId, table.externalId] }),
  index('telegram_comments_post').on(table.channelId, table.postMessageId, table.publishedAt),
  index('telegram_comments_organization').on(table.organizationId),
  index('telegram_comments_published').on(table.publishedAt),
])

/** One account a person can pick; `detail` tells it from another of the same name (an address). */
export interface OfferedAccount { externalId: string, name: string, detail: string | null }

export const oauthStates = pgTable('oauth_states', {
  stateHash: text('state_hash').primaryKey(),
  organizationId: text('organization_id').notNull(),
  providerAppId: text('provider_app_id').notNull().references(() => providerApps.id),
  /** The accounts the person picked, of the several the sign-in gives (`PlatformAdapter.choosesAccounts`). */
  accountIds: text('account_ids').array(),
  /** What a sign-in that gave several offered to pick from, until `expiresAt`. */
  offeredAccounts: jsonb('offered_accounts').$type<OfferedAccount[]>(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: createdAt(),
})

export const publishingControls = pgTable('publishing_controls', {
  organizationId: text('organization_id').primaryKey(),
  paused: boolean('paused').notNull().default(false),
  pausedChannelIds: text('paused_channel_ids').array().notNull().default(sql`'{}'::text[]`),
  // Safety limit for automations: posts per channel per calendar day of the tenant's time zone.
  maxPostsPerChannelPerDay: integer('max_posts_per_channel_per_day').notNull().default(10),
  // IANA name; null means Europe/Rome.
  timeZone: text('time_zone'),
  updatedAt: updatedAt(),
}, () => [
  check('publishing_controls_daily_limit', sql`max_posts_per_channel_per_day between 1 and 100`),
])

export const media = pgTable('media', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  name: text('name').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: text('sha256').notNull(),
  // Pixel size read from the file header (a video's display size, after its rotation); null for files stored before it was recorded.
  width: integer('width'),
  height: integer('height'),
  // A video's length and codecs from its MP4 boxes (src/mp4.ts); null for files stored before they were read, or that do not say.
  durationMs: integer('duration_ms'),
  videoCodec: text('video_codec'),
  audioCodec: text('audio_codec'),
  // Files stored before media_chunks keep their bytes here; newer ones leave it null.
  data: bytea('data'),
  /** Something not sent yet still uses the file, says the control plane (`keepMedia`): retention leaves it until then. */
  keptUntil: timestamp('kept_until', { withTimezone: true }),
  createdAt: createdAt(),
}, table => [
  check('media_mime_type', oneOf('mime_type', ['image/jpeg', 'image/png', 'video/mp4', 'application/pdf', 'audio/mp4'])),
  index('media_organization').on(table.organizationId),
])

export const mediaChunks = pgTable('media_chunks', {
  mediaId: uuid('media_id').notNull().references(() => media.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  data: bytea('data').notNull(),
}, table => [primaryKey({ columns: [table.mediaId, table.position] })])

export interface JobPayload {
  content: string
  mediaIds: string[]
  /** What its photos show, by media ID (alternative text); absent when none is described. */
  mediaDescriptions?: Record<string, string>
  settings: Record<string, unknown>
  approvedByUserId: string
  approvedAt: string
}

/** A file an attempt uploaded to the platform before its visible request (Facebook's unpublished photos), kept so a retry can use it again. */
export interface AttemptUpload {
  mediaId: string
  externalId: string
  uploadedAt: string
}

/**
 * A post's first comment (`settings.firstComment`, src/jobs/first-comment.ts):
 * `pending` until the worker claims it, `sending` while its one request is
 * out, then `posted` or `failed`. It never changes the job's own state.
 */
export interface FirstCommentReceipt {
  state: 'pending' | 'sending' | 'posted' | 'failed'
  /** The comment's platform ID, once posted. */
  externalId?: string
  /** Why it failed: `uncertain` (may have been posted; never sent again), `too_late`, `channel_inactive` (also when the platform refused the token: the channel then needs a new login), or the platform's refusal. */
  code?: string
  /** Tries so far; a try that never reached the platform may be repeated. */
  tries: number
  /** Not before this instant (a retry after a rate limit, or a video's wait while Meta processes it). */
  notBefore?: string
  /** A video post: until this instant a "not ready" refusal is tried again. */
  processingUntil?: string
  /** When a person asked to try a failed one again (src/jobs/follow-ups.ts): its day starts over from here. */
  retriedAt?: string
  updatedAt: string
}

/**
 * The posts of a thread after its first, on a channel whose platform takes
 * them one at a time (src/jobs/thread-posts.ts): `pending` between two of
 * them, `sending` while one's request is out, then `posted` or `failed`. It
 * never changes the job's own state.
 */
export interface ThreadReceipt {
  state: 'pending' | 'sending' | 'posted' | 'failed'
  /** The posts of the whole thread, its first included. */
  total: number
  /** Platform IDs of the posts written after the first, in order. */
  externalIds: string[]
  /** Why it stopped: `uncertain` (the next post may be out; nothing more is written), `too_late`, `channel_inactive`, `post_deleted`, `stopped_to_delete` (its post was to be deleted, and is still there), or the platform's refusal. */
  code?: string
  /** Tries of the next post so far. */
  tries: number
  /** Not before this instant (a retry). */
  notBefore?: string
  /** When a person asked to go on with one that stopped (src/jobs/follow-ups.ts): its day starts over from here. */
  retriedAt?: string
  updatedAt: string
}

export interface JobReceipt {
  externalId: string
  url?: string
  settledBy: 'worker' | 'reconcile' | 'operator'
  firstComment?: FirstCommentReceipt
  thread?: ThreadReceipt
}

/** What a person made the published post say instead (src/post-editing.ts); without a title, the video kept the one it had. */
export interface JobEdit {
  content: string
  title?: string
  at: string
}

export const jobOrigins = ['engine', 'platform'] as const
export type JobOrigin = typeof jobOrigins[number]

export const jobs = pgTable('jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  postId: text('post_id').notNull(),
  revision: integer('revision').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id),
  action: text('action').$type<'publish'>().notNull().default('publish'),
  // `platform`: a post made elsewhere, stored already published so that its comments are read (src/outside-posts.ts).
  origin: text('origin').$type<JobOrigin>().notNull().default('engine'),
  // Set at submit from the channel and media (src/jobs/service.ts).
  lane: text('lane').$type<JobLane>().notNull().default('standard'),
  payload: jsonb('payload').$type<JobPayload>().notNull(),
  payloadHash: text('payload_hash').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  state: text('state').$type<JobState>().notNull().default('queued'),
  // Earliest next execution after a retryable failure.
  notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  // Times YouTube's daily share held the job back until it starts over, counted apart from its attempts (src/jobs/worker.ts).
  shareDeferrals: integer('share_deferrals').notNull().default(0),
  receipt: jsonb('receipt').$type<JobReceipt>(),
  lastError: text('last_error'),
  // Why the job failed (the base code, without the `retries_exhausted:` prefix) and when it was last marked failed (src/jobs/worker.ts).
  failureCode: text('failure_code'),
  failedAt: timestamp('failed_at', { withTimezone: true }),
  // When a person had the published post deleted on the platform again, or it was found gone from it (src/post-deletion.ts); its state stays `published`, as it was.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  // The text the published post was given since; `payload` keeps what was approved and sent.
  edit: jsonb('edit').$type<JobEdit>(),
  // Only the post and its totals are kept (src/post-history.ts): an older post the history import brought, or a job past its
  // retention. Its comments are not read, and its numbers are read again in batches, weekly or monthly.
  totalsOnly: boolean('totals_only').notNull().default(false),
  // The worker's looks at an uncertain job (src/jobs/auto-reconcile.ts): how many so far, and when the next is due (null: after the propagation window).
  autoReconcileCount: integer('auto_reconcile_count').notNull().default(0),
  autoReconcileAt: timestamp('auto_reconcile_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('jobs_state', oneOf('state', jobStates)),
  check('jobs_action', oneOf('action', ['publish'])),
  check('jobs_origin', sql`origin = 'engine' or (origin = 'platform' and state = 'published')`),
  check('jobs_deleted', sql`deleted_at is null or (state = 'published' and origin = 'engine')`),
  check('jobs_edit', sql`edit is null or (state = 'published' and origin = 'engine' and jsonb_typeof(edit) = 'object' and pg_column_size(edit) <= 262144)`),
  check('jobs_lane', oneOf('lane', jobLanes)),
  check('jobs_totals_only', sql`not totals_only or state = 'published'`),
  check('jobs_revision', sql`revision > 0`),
  check('jobs_payload_size', sql`pg_column_size(payload) <= 262144`),
  unique('jobs_post_revision_channel').on(table.organizationId, table.postId, table.revision, table.channelId),
  index('jobs_due').on(table.notBefore).where(sql`state = 'queued'`),
  index('jobs_uncertain').on(table.updatedAt).where(sql`state = 'uncertain'`),
  index('jobs_post').on(table.organizationId, table.postId),
  index('jobs_outside').on(table.organizationId, table.publishAt).where(sql`origin = 'platform'`),
  // A tenant's jobs newest first: the whole-tenant responses status list.
  index('jobs_organization_publish').on(table.organizationId, table.publishAt, table.id),
  // Retention (src/retention.ts): settled jobs go JOBS_RETENTION_DAYS after their publishAt, the oldest first.
  index('jobs_settled_publish').on(table.publishAt).where(sql`state in ('published', 'failed', 'cancelled') and not totals_only`),
  index('jobs_totals_only').on(table.channelId).where(sql`totals_only`),
])

export const metricNames = ['views', 'reach', 'likes', 'comments', 'shares', 'saves', 'igReelsAvgWatchTimeMs', 'igReelsVideoViewTotalTimeMs', 'totalInteractions',
  'profileVisits', 'follows'] as const
export type MetricName = typeof metricNames[number]
export type MetricValues = Partial<Record<MetricName, number>>

/** How a post's poll went when it was last read: each answer with its share of the votes, 0 to 1. */
export interface PollResults {
  options: Array<{ text: string, share: number }>
  /** All votes, or null when the platform does not say. */
  votes: number | null
  /** When it closes, or closed (ISO instant); null when the platform does not say. */
  closesAt: string | null
}

/**
 * Latest public numbers of a published job's post, collected on a schedule.
 * `unavailable` lists the metrics the channel's grant may not read.
 */
export const postMetrics = pgTable('post_metrics', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id),
  values: jsonb('values').$type<MetricValues>().notNull().default({}),
  unavailable: text('unavailable').array().$type<MetricName[]>().notNull().default(sql`'{}'::text[]`),
  /** Of a post with a poll, where the platform tells its results; a read that brings none leaves the last. */
  poll: jsonb('poll').$type<PollResults & { readAt: string }>(),
  collectedAt: timestamp('collected_at', { withTimezone: true }),
  nextCollectAt: timestamp('next_collect_at', { withTimezone: true }).notNull(),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  updatedAt: updatedAt(),
}, table => [
  check('post_metrics_failure_count', sql`failure_count >= 0`),
  index('post_metrics_due').on(table.nextCollectAt),
  index('post_metrics_organization').on(table.organizationId),
])

export const postImportStates = ['queued', 'running', 'done', 'failed'] as const
export type PostImportState = typeof postImportStates[number]

/**
 * The import of a channel's older posts (src/post-history.ts), one row per
 * channel: how far its current or last run got. `cursor` is the platform's
 * next page; a run stopped half way goes on from it.
 */
export const postImports = pgTable('post_imports', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  state: text('state').$type<PostImportState>().notNull().default('queued'),
  cursor: text('cursor'),
  /** Posts this run listed, and those of them the engine did not have. */
  listed: integer('listed').notNull().default(0),
  added: integer('added').notNull().default(0),
  /** The run stopped at the cap: the account has older posts still. */
  capped: boolean('capped').notNull().default(false),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  updatedAt: updatedAt(),
}, table => [
  check('post_imports_state', oneOf('state', postImportStates)),
  check('post_imports_counts', sql`listed >= 0 and added >= 0 and failure_count >= 0`),
  index('post_imports_due').on(table.nextAttemptAt).where(sql`state in ('queued', 'running')`),
  index('post_imports_organization').on(table.organizationId),
])

/** One row per successful post metrics read: the history behind `post_metrics`. Kept 120 days. */
export const postMetricSamples = pgTable('post_metric_samples', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  jobId: uuid('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull(),
  values: jsonb('values').$type<MetricValues>().notNull().default({}),
}, table => [
  index('post_metric_samples_job').on(table.jobId, table.collectedAt),
  index('post_metric_samples_collected').on(table.collectedAt),
  // The cascade from channels.
  index('post_metric_samples_channel').on(table.channelId),
])

/**
 * The platform's own day numbers (YouTube Analytics; X's daily owned reads):
 * `watchTimeSeconds` is minutes watched x 60, `avgViewDurationSeconds` stays
 * seconds, `averageViewPercentage` is the share of the video people watched on
 * average (0-100) and `subscribersGained` the subscribers it brought; X adds
 * impressions, replies, reposts, quotes, bookmarks and URL clicks.
 */
export const dayMetricNames = ['views', 'likes', 'comments', 'shares', 'watchTimeSeconds', 'avgViewDurationSeconds',
  'averageViewPercentage', 'subscribersGained', 'impressions', 'replies', 'reposts', 'quotes', 'bookmarks', 'urlClicks'] as const
export type DayMetricName = typeof dayMetricNames[number]
export type DayMetricValues = Partial<Record<DayMetricName, number>>

/**
 * One row per published job and complete day (YYYY-MM-DD, Pacific): the
 * platform's own day numbers, written by reads that collect them. Kept 400 days.
 */
export const postMetricDays = pgTable('post_metric_days', {
  jobId: uuid('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  day: date('day').notNull(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  values: jsonb('values').$type<DayMetricValues>().notNull().default({}),
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull(),
}, table => [
  primaryKey({ columns: [table.jobId, table.day] }),
  index('post_metric_days_organization').on(table.organizationId, table.day),
  index('post_metric_days_channel').on(table.channelId, table.day),
])

/**
 * One stored daily rollup per channel and day (YYYY-MM-DD, Pacific), computed
 * from `post_metric_days` and metric samples (src/rollups.ts) so history
 * outlives platform API windows and the dashboard can compare periods without
 * rescanning every post. `views` and `engagements` are that day's numbers
 * when the source has them; `followers` is the latest follower count of the
 * day. Null means no data for that metric that day, never zero. Kept with the
 * 400-day metric history.
 */
export const brandDayRollups = pgTable('brand_day_rollups', {
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  day: date('day').notNull(),
  views: bigint('views', { mode: 'number' }),
  engagements: bigint('engagements', { mode: 'number' }),
  followers: bigint('followers', { mode: 'number' }),
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull(),
}, table => [
  primaryKey({ columns: [table.channelId, table.day] }),
  index('brand_day_rollups_organization').on(table.organizationId, table.day),
])

/** Account-level numbers. `views`, `reach` and `profileViews` cover the last full day. */
export const channelMetricNames = ['followers', 'following', 'posts', 'views', 'reach', 'profileViews', 'totalViews'] as const
export type ChannelMetricName = typeof channelMetricNames[number]
export type ChannelMetricValues = Partial<Record<ChannelMetricName, number>>

/**
 * Latest account numbers of an OAuth channel. `pausedUntil` is set when the
 * platform rate-limits the channel, and holds back every read on it.
 */
export const channelMetrics = pgTable('channel_metrics', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  values: jsonb('values').$type<ChannelMetricValues>().notNull().default({}),
  unavailable: text('unavailable').array().$type<ChannelMetricName[]>().notNull().default(sql`'{}'::text[]`),
  collectedAt: timestamp('collected_at', { withTimezone: true }),
  nextCollectAt: timestamp('next_collect_at', { withTimezone: true }).notNull(),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  pausedUntil: timestamp('paused_until', { withTimezone: true }),
  updatedAt: updatedAt(),
}, table => [
  check('channel_metrics_failure_count', sql`failure_count >= 0`),
  index('channel_metrics_due').on(table.nextCollectAt),
  index('channel_metrics_organization').on(table.organizationId),
])

/** History of `channel_metrics`, one row per successful read. Kept 400 days. */
export const channelMetricSamples = pgTable('channel_metric_samples', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull(),
  values: jsonb('values').$type<ChannelMetricValues>().notNull().default({}),
}, table => [
  index('channel_metric_samples_channel').on(table.channelId, table.collectedAt),
  index('channel_metric_samples_collected').on(table.collectedAt),
])

/**
 * Comments and replies on published posts. The text and author name are
 * third-party personal data: nothing else about the author is stored, and
 * rows go 180 days after the post's publishAt or when the channel is disabled.
 */
export const postResponses = pgTable('post_responses', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  jobId: uuid('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  externalId: text('external_id').notNull(),
  parentExternalId: text('parent_external_id'),
  authorName: text('author_name'),
  authorHandle: text('author_handle'),
  text: text('text').notNull(),
  likeCount: integer('like_count'),
  replyCount: integer('reply_count'),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  url: text('url'),
  // Written by the channel's own account (the brand's replies). Says nothing about other commenters. Null for a
  // response stored before the engine told the brand's own comments apart, until it is read again.
  fromChannel: boolean('from_channel'),
  // When it was hidden from here (src/moderation.ts); null when it was not, or was shown again. Reads do not change it.
  hiddenAt: timestamp('hidden_at', { withTimezone: true }),
  // When the account liked it from here (src/reactions.ts); null when it did not, or took it back. Reads do not change it.
  likedAt: timestamp('liked_at', { withTimezone: true }),
  // YouTube's snippet.canReply: false when the video's owner set the comment not to be answered. Null elsewhere or unknown.
  canReply: boolean('can_reply'),
}, table => [
  check('post_responses_text_length', sql`char_length(text) <= 5000`),
  // Also the channel index: the channel cascade and the disabled-channel sweep use its leading column.
  unique('post_responses_channel_external').on(table.channelId, table.externalId),
  index('post_responses_feed').on(table.organizationId, table.firstSeenAt, table.id),
  index('post_responses_job').on(table.jobId, table.firstSeenAt),
])

export const responseCheckStates = ['ok', 'unavailable', 'failing', 'not_supported', 'pending'] as const
export type ResponseCheckState = typeof responseCheckStates[number]

/** When a published job's responses are read next, and how the last read went. */
export const responseChecks = pgTable('response_checks', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  state: text('state').$type<ResponseCheckState>().notNull().default('pending'),
  // Human-readable, for the dashboard: which permission is missing, or why reads fail.
  reason: text('reason'),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull(),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  // While in the future, the responses are read about every 30 seconds.
  watchUntil: timestamp('watch_until', { withTimezone: true }),
  updatedAt: updatedAt(),
}, table => [
  check('response_checks_state', oneOf('state', responseCheckStates)),
  check('response_checks_failure_count', sql`failure_count >= 0`),
  index('response_checks_due').on(table.nextCheckAt),
  index('response_checks_watch').on(table.watchUntil).where(sql`watch_until is not null`),
  // The channel cascade, a channel's disable and the disabled-channel sweep.
  index('response_checks_channel').on(table.channelId),
])

export const mentionKinds = ['tag', 'mention', 'quote', 'review'] as const
export type MentionKind = typeof mentionKinds[number]

/** Posts of others that tag, mention or quote the account, and reviews of it (src/mentions.ts): third-party text. */
export const mentions = pgTable('mentions', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  externalId: text('external_id').notNull(),
  kind: text('kind').$type<MentionKind>().notNull(),
  authorName: text('author_name'),
  authorHandle: text('author_handle'),
  text: text('text').notNull(),
  url: text('url'),
  /** A review's stars, 1 to 5. */
  rating: integer('rating'),
  /** When the business answered it, from here or anywhere, where the platform says: another answer would take its place. */
  answeredAt: timestamp('answered_at', { withTimezone: true }),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
  updatedAt: updatedAt(),
}, table => [
  check('mentions_kind', oneOf('kind', mentionKinds)),
  check('mentions_text_length', sql`char_length(text) <= 5000`),
  check('mentions_rating', sql`rating between 1 and 5`),
  // Also the channel index: the channel cascade and the disabled-channel sweep use its leading column.
  unique('mentions_channel_external').on(table.channelId, table.externalId),
  index('mentions_feed').on(table.organizationId, table.publishedAt, table.id),
  index('mentions_published').on(table.publishedAt),
])

export const mentionCheckStates = ['ok', 'unavailable', 'failing'] as const
export type MentionCheckState = typeof mentionCheckStates[number]

/** When a channel's mentions are read next, and how the last read went. */
export const mentionChecks = pgTable('mention_checks', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  state: text('state').$type<MentionCheckState>().notNull(),
  // Human-readable, for the dashboard: which permission is missing.
  reason: text('reason'),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  updatedAt: updatedAt(),
}, table => [
  check('mention_checks_state', oneOf('state', mentionCheckStates)),
  check('mention_checks_failure_count', sql`failure_count >= 0`),
  index('mention_checks_organization').on(table.organizationId),
])

/** Who approved a reply or message: a person, or the dashboard's automatic approval of an engine draft. */
export const approvedVia = ['person', 'automation'] as const
export type ApprovedVia = typeof approvedVia[number]

export const replyStates = ['queued', 'sending', 'sent', 'failed', 'uncertain', 'cancelled'] as const
export type ReplyState = typeof replyStates[number]

/**
 * One approved reply revision from the dashboard, sent at most once (spec
 * 006). The request key binds the organization, the dashboard reply and
 * revision, and the digest of the job, the answered comment and the text.
 * Deleted with the post's responses.
 */
export const replies = pgTable('replies', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  jobId: uuid('job_id').notNull().references(() => jobs.id, { onDelete: 'cascade' }),
  requestKey: text('request_key').notNull(),
  // The dashboard's reply and revision.
  replyId: text('reply_id').notNull(),
  revision: integer('revision').notNull(),
  digest: text('digest').notNull(),
  // The comment the person answered, and the one the reply is posted under (its thread's top-level comment).
  parentExternalId: text('parent_external_id').notNull(),
  targetExternalId: text('target_external_id').notNull(),
  text: text('text').notNull(),
  // A direct message to whoever wrote the comment, in place of a reply under it: its platform ID is then the message's.
  private: boolean('private').notNull().default(false),
  approvedByUserId: text('approved_by_user_id').notNull(),
  approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
  // As for outgoing messages: `automation` with the engine draft it sends.
  approvedVia: text('approved_via').$type<ApprovedVia>().notNull().default('person'),
  draftId: uuid('draft_id'),
  sendAt: timestamp('send_at', { withTimezone: true }).notNull(),
  state: text('state').$type<ReplyState>().notNull().default('queued'),
  // Next claim while queued, next look at the platform while uncertain.
  notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  // Start of the last attempt, committed before the platform call.
  attemptedAt: timestamp('attempted_at', { withTimezone: true }),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  // Still being looked for on the platform: uncertain, or said not sent by a person before the last look.
  reconciling: boolean('reconciling').notNull().default(false),
  // Looks claimed, and looks that ended without finding the reply.
  reconcileCount: integer('reconcile_count').notNull().default(0),
  reconcileMisses: integer('reconcile_misses').notNull().default(0),
  // What a person said about the uncertain reply; kept when a confirmed reply overrides it.
  resolution: text('resolution').$type<'sent' | 'not_sent'>(),
  // False while the thread's top-level comment is still to be read on the platform: a Facebook thread deeper than the stored responses.
  targetResolved: boolean('target_resolved').notNull().default(true),
  errorCode: text('error_code'),
  // The permission a `missing_permission` failure names.
  permission: text('permission'),
  platformReplyId: text('platform_reply_id'),
  url: text('url'),
  // When a person had it deleted on the platform again (src/moderation.ts); its state stays `sent`, as it was.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  settledBy: text('settled_by').$type<'worker' | 'reconcile' | 'operator'>(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('replies_state', oneOf('state', replyStates)),
  check('replies_revision', sql`revision > 0`),
  check('replies_hashes', sql`request_key ~ '^[0-9a-f]{64}$' and digest ~ '^[0-9a-f]{64}$'`),
  check('replies_text_length', sql`char_length(text) between 1 and 10000`),
  check('replies_counts', sql`attempt_count >= 0 and reconcile_count >= 0 and reconcile_misses >= 0`),
  check('replies_settled_by', sql`settled_by is null or settled_by in ('worker', 'reconcile', 'operator')`),
  check('replies_resolution', sql`resolution is null or resolution in ('sent', 'not_sent')`),
  check('replies_approved_via', sql`approved_via in ('person', 'automation') and (approved_via = 'automation') = (draft_id is not null)`),
  check('replies_private', sql`not private or approved_via = 'person'`),
  uniqueIndex('replies_draft').on(table.draftId).where(sql`draft_id is not null`),
  unique('replies_request_key').on(table.requestKey),
  unique('replies_revision_unique').on(table.organizationId, table.replyId, table.revision),
  index('replies_due').on(table.notBefore).where(sql`state = 'queued' or reconciling`),
  index('replies_open').on(table.leaseUntil).where(sql`state = 'sending'`),
  // Limits count a channel's recent replies; collected responses link back by platform ID, which one reply holds at most.
  index('replies_channel_send').on(table.channelId, table.sendAt),
  uniqueIndex('replies_channel_platform').on(table.channelId, table.platformReplyId).where(sql`platform_reply_id is not null`),
  // Reconciliation looks for other replies under the same comment.
  index('replies_channel_target').on(table.channelId, table.targetExternalId),
  // The cascade from jobs, and retention.
  index('replies_job').on(table.jobId),
])

/** Request keys cancelled before the engine stored them: a submission still on its way is refused. Kept 30 days. */
export const replyCancellations = pgTable('reply_cancellations', {
  requestKey: text('request_key').primaryKey(),
  organizationId: text('organization_id').notNull(),
  createdAt: createdAt(),
}, () => [
  check('reply_cancellations_key', sql`request_key ~ '^[0-9a-f]{64}$'`),
])

export const attempts = pgTable('attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  outcome: text('outcome').$type<AttemptOutcome>(),
  // Long-running drivers (the browser runner) beat while they wait, so the sweeper leaves them alone.
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
  // When the request that can make the post visible was sent. An attempt that
  // ends without it published nothing, so its job can be queued again.
  sentAt: timestamp('sent_at', { withTimezone: true }),
  // Files the attempt uploaded before its visible request; a retry of the job reuses them while they last.
  uploads: jsonb('uploads').$type<AttemptUpload[]>(),
  errorCode: text('error_code'),
  detail: text('detail'),
}, table => [
  check('attempts_outcome', sql`outcome is null or ${oneOf('outcome', attemptOutcomes)}`),
  index('attempts_job').on(table.jobId),
  index('attempts_open').on(table.startedAt).where(sql`finished_at is null`),
])

export const events = pgTable('events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  organizationId: text('organization_id').notNull(),
  jobId: uuid('job_id'),
  channelId: uuid('channel_id'),
  kind: text('kind').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
}, table => [
  index('events_organization').on(table.organizationId, table.createdAt),
])

export const browserPlatforms = ['tiktok', 'x', 'linkedin', 'threads', 'pinterest', 'reddit'] as const
export type BrowserPlatform = typeof browserPlatforms[number]
export const browserAccountStatuses = ['active', 'needs_login', 'disabled'] as const
export type BrowserAccountStatus = typeof browserAccountStatuses[number]

/**
 * Logins for accounts driven through the browser runner. The secret is sealed
 * to the runner's public key (src/crypto/sealed.ts); the engine cannot open it.
 */
export const browserAccounts = pgTable('browser_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  platform: text('platform').$type<BrowserPlatform>().notNull(),
  handle: text('handle').notNull(),
  status: text('status').$type<BrowserAccountStatus>().notNull().default('needs_login'),
  ephemeralPublicKey: bytea('ephemeral_public_key').notNull(),
  nonce: bytea('nonce').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('browser_accounts_platform', oneOf('platform', browserPlatforms)),
  check('browser_accounts_status', oneOf('status', browserAccountStatuses)),
  check('browser_accounts_ciphertext_size', sql`octet_length(ciphertext) <= 8192`),
  unique('browser_accounts_organization_platform_handle').on(table.organizationId, table.platform, table.handle),
])

export const browserProblems = ['challenge', 'signed_out', 'rate_limited', 'layout_changed', 'runner_outdated', 'browser_failed'] as const
export type BrowserProblem = typeof browserProblems[number]

/**
 * How gently a browser account is read (src/browser-pacing.ts): the reads of
 * the day, when the next one may start, and, after a site's check, sign-out or
 * rate limit, how long the account is left alone.
 */
export const browserPacing = pgTable('browser_pacing', {
  browserAccountId: uuid('browser_account_id').primaryKey().references(() => browserAccounts.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  // The UTC day `reads` counts.
  day: date('day').notNull(),
  reads: integer('reads').notNull().default(0),
  nextReadAt: timestamp('next_read_at', { withTimezone: true }),
  blockedUntil: timestamp('blocked_until', { withTimezone: true }),
  // In a row, for the backoff; a successful sign-in clears it.
  blockedCount: integer('blocked_count').notNull().default(0),
  problem: text('problem').$type<BrowserProblem>(),
  problemAt: timestamp('problem_at', { withTimezone: true }),
  updatedAt: updatedAt(),
}, table => [
  check('browser_pacing_problem', oneOf('problem', browserProblems)),
  check('browser_pacing_counts', sql`reads >= 0 and blocked_count >= 0`),
  index('browser_pacing_organization').on(table.organizationId),
])

/**
 * When a channel's conversations are read next: every 30 minutes,
 * sooner when a Meta notification or the dashboard asks, at most once a
 * minute. A rate limit holds the channel back until `backoff_until`, 15
 * minutes doubling to 4 hours (`rate_limit_count` in a row).
 */
export const conversationChecks = pgTable('conversation_checks', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull(),
  // Start of the last sync; the next one waits a minute after it.
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  backoffUntil: timestamp('backoff_until', { withTimezone: true }),
  rateLimitCount: integer('rate_limit_count').notNull().default(0),
  // When the channel began to be watched: messages sent before it are stored without a webhook.
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('conversation_checks_counts', sql`failure_count >= 0 and rate_limit_count >= 0`),
  index('conversation_checks_due').on(table.nextCheckAt),
  index('conversation_checks_organization').on(table.organizationId),
])

// The browser platforms name their conversations after themselves; X has none the runner can open.
export const messagingPlatforms = ['messenger', 'instagram', 'whatsapp', 'tiktok', 'linkedin', 'threads', 'pinterest', 'reddit', 'bluesky', 'telegram'] as const
export type MessagingPlatform = typeof messagingPlatforms[number]

/**
 * A Messenger, Instagram or WhatsApp conversation between a channel and one person.
 * The participant's platform ID is kept because answering needs it; their
 * name and username only to show. Third-party personal data: deleted 180
 * days after the last message, or with the channel.
 */
export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  platform: text('platform').$type<MessagingPlatform>().notNull(),
  externalId: text('external_id').notNull(),
  // PSID on Messenger, IGSID on Instagram; on WhatsApp the phone number (wa_id) when Meta gives it, else the
  // business-scoped user ID. Null when the platform listed no other participant.
  participantExternalId: text('participant_external_id'),
  participantName: text('participant_name'),
  participantUsername: text('participant_username'),
  // The platform's `updated_time`: messages are read again only when it moves.
  updatedTime: timestamp('updated_time', { withTimezone: true }).notNull(),
  // The person's newest stored message: the 24-hour answering window runs from it.
  lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
  // The newest stored message either way, or `updated_time` before any is stored.
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull(),
  // When the person was blocked from here (src/person-block.ts); nothing is sent to them meanwhile.
  blockedAt: timestamp('blocked_at', { withTimezone: true }),
  // Addresses known to be the same person's, the two above included once there are several (src/same-person.ts); none is
  // forgotten when `participant_external_id` follows the newest message. A message named them together,
  // or WhatsApp's list did when they were blocked or unblocked from here.
  personAddresses: text('person_addresses').array(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('conversations_platform', oneOf('platform', messagingPlatforms)),
  // Also the channel index: the cascade and the disabled-channel sweep use its leading column.
  unique('conversations_channel_external').on(table.channelId, table.externalId),
  // The tenant's inbox, newest first; retention reads the same column.
  index('conversations_inbox').on(table.organizationId, table.lastMessageAt, table.id),
  index('conversations_last_message').on(table.lastMessageAt),
])

export interface MessageAttachment {
  /**
   * `image`, `video`, `audio`, `file`, `sticker`, `share`, `story` or `other`; on WhatsApp also
   * `location`, `contacts`, `reaction`, `interactive`, `button`, `order`, `poll`, `event`,
   * `group_invite` and `unsupported`.
   */
  type: string
  name?: string
  /** Read on request: WhatsApp's media ID (it expires there after about 30 days), `linked` for a linked account's `linkedMedia`, `message`, `story` or `share` for a file read through its message (Messenger, Instagram). Never a URL. */
  mediaId?: string
  mimeType?: string
}

/** One message of a conversation, either way. Attachments keep their type and name only, never their URLs. */
export const directMessages = pgTable('direct_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  externalId: text('external_id').notNull(),
  direction: text('direction').$type<'in' | 'out'>().notNull(),
  text: text('text').notNull(),
  attachments: jsonb('attachments').$type<MessageAttachment[]>().notNull().default([]),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
  // The account's reaction to it, set from here (src/reactions.ts); reads do not change it.
  reaction: text('reaction').$type<MessageReaction>(),
  // The emoji the person put on it, on the platform; the one thing of a stored message a read brings up to date.
  personReaction: text('person_reaction'),
  // A linked WhatsApp account: where the message's media is and its key, sealed with the session's own secret (src/whatsapp-links.ts). Never returned.
  linkedMedia: text('linked_media'),
  // Its writer changed it, or it was deleted for everyone (src/message-changes.ts): the text is then the new one, or empty.
  editedAt: timestamp('edited_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  // The platform's ID of the earlier message it answers, where the platform says so; that one may not be stored.
  replyToExternalId: text('reply_to_external_id'),
}, table => [
  check('direct_messages_person_reaction_length', sql`char_length(person_reaction) <= 64`),
  check('direct_messages_reply_to_length', sql`char_length(reply_to_external_id) <= 400`),
  check('direct_messages_linked_media_length', sql`char_length(linked_media) <= 4000`),
  check('direct_messages_direction', oneOf('direction', ['in', 'out'])),
  check('direct_messages_text_length', sql`char_length(text) <= 5000`),
  check('direct_messages_attachments_size', sql`pg_column_size(attachments) <= 8192`),
  // Also the channel index; outgoing messages link back by platform ID.
  unique('direct_messages_channel_external').on(table.channelId, table.externalId),
  index('direct_messages_conversation').on(table.conversationId, table.sentAt, table.id),
  index('direct_messages_sent').on(table.sentAt),
  // The answering step looks for a tenant's newly stored inbound messages.
  index('direct_messages_inbound').on(table.organizationId, table.firstSeenAt).where(sql`direction = 'in'`),
])

export const outgoingMessageStates = ['queued', 'sending', 'sent', 'failed', 'uncertain', 'cancelled'] as const
export type OutgoingMessageState = typeof outgoingMessageStates[number]
export const deliveryStatuses = ['sent', 'delivered', 'read', 'failed'] as const
export type DeliveryStatus = typeof deliveryStatuses[number]

/**
 * One submitted message revision from the dashboard, sent at most once
 * (the exactly-once contract of comment replies). The request key binds the
 * organization, the dashboard message and revision, and the digest of the
 * conversation and the text.
 */
export const outgoingMessages = pgTable('outgoing_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  requestKey: text('request_key').notNull(),
  // The dashboard's message and revision.
  messageId: text('message_id').notNull(),
  revision: integer('revision').notNull(),
  digest: text('digest').notNull(),
  text: text('text').notNull(),
  // A photo in place of text. Not a reference: retention deletes the file later, and the message stays.
  mediaId: uuid('media_id'),
  // The stored message it quotes, and that one's platform ID. Not a reference: retention may delete the quoted one first.
  replyToId: uuid('reply_to_id'),
  replyToExternalId: text('reply_to_external_id'),
  approvedByUserId: text('approved_by_user_id').notNull(),
  approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
  // `automation`: the dashboard approved an engine draft automatically; the engine checked its own record of it (`draft_id`).
  approvedVia: text('approved_via').$type<ApprovedVia>().notNull().default('person'),
  draftId: uuid('draft_id'),
  sendAt: timestamp('send_at', { withTimezone: true }).notNull(),
  state: text('state').$type<OutgoingMessageState>().notNull().default('queued'),
  // Next claim while queued, next look at the platform while uncertain.
  notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  // Start of the last attempt, committed before the platform call.
  attemptedAt: timestamp('attempted_at', { withTimezone: true }),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  // Still being looked for: uncertain, or said not sent by a person before the last look.
  reconciling: boolean('reconciling').notNull().default(false),
  reconcileCount: integer('reconcile_count').notNull().default(0),
  reconcileMisses: integer('reconcile_misses').notNull().default(0),
  resolution: text('resolution').$type<'sent' | 'not_sent'>(),
  errorCode: text('error_code'),
  // The platform's own code and a short message, with personal details removed (safeErrorDetail).
  errorDetail: text('error_detail'),
  // The permission a `missing_permission` failure names.
  permission: text('permission'),
  platformMessageId: text('platform_message_id'),
  settledBy: text('settled_by').$type<'worker' | 'reconcile' | 'operator'>(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  // Where the platform reports it got to after the send (WhatsApp statuses): sent, delivered, read, or failed with a code.
  deliveryStatus: text('delivery_status').$type<DeliveryStatus>(),
  deliveryErrorCode: text('delivery_error_code'),
  deliveryUpdatedAt: timestamp('delivery_updated_at', { withTimezone: true }),
  // The platform's ID for this message as a status report named it, which settles an uncertain send without reading the conversation.
  reportedMessageId: text('reported_message_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('outgoing_messages_state', oneOf('state', outgoingMessageStates)),
  check('outgoing_messages_error_detail', sql`error_detail is null or char_length(error_detail) <= 300`),
  check('outgoing_messages_delivery_status', sql`delivery_status is null or delivery_status in ('sent', 'delivered', 'read', 'failed')`),
  check('outgoing_messages_revision', sql`revision > 0`),
  check('outgoing_messages_hashes', sql`request_key ~ '^[0-9a-f]{64}$' and digest ~ '^[0-9a-f]{64}$'`),
  check('outgoing_messages_text_length', sql`case when media_id is null then char_length(text) between 1 and 5000 else text = '' and draft_id is null end`),
  check('outgoing_messages_reply_to', sql`(reply_to_id is null) = (reply_to_external_id is null) and (reply_to_id is null or (media_id is null and draft_id is null))`),
  check('outgoing_messages_counts', sql`attempt_count >= 0 and reconcile_count >= 0 and reconcile_misses >= 0`),
  check('outgoing_messages_settled_by', sql`settled_by is null or settled_by in ('worker', 'reconcile', 'operator')`),
  check('outgoing_messages_resolution', sql`resolution is null or resolution in ('sent', 'not_sent')`),
  check('outgoing_messages_approved_via', sql`approved_via in ('person', 'automation') and (approved_via = 'automation') = (draft_id is not null)`),
  // One automatic send per engine draft.
  uniqueIndex('outgoing_messages_draft').on(table.draftId).where(sql`draft_id is not null`),
  unique('outgoing_messages_request_key').on(table.requestKey),
  unique('outgoing_messages_revision_unique').on(table.organizationId, table.messageId, table.revision),
  // Retention asks which messages still need a file.
  index('outgoing_messages_media').on(table.mediaId).where(sql`media_id is not null`),
  index('outgoing_messages_due').on(table.notBefore).where(sql`state = 'queued' or reconciling`),
  index('outgoing_messages_open').on(table.leaseUntil).where(sql`state = 'sending'`),
  // Limits count a channel's recent messages; stored messages link back by platform ID, which one outgoing message holds at most.
  index('outgoing_messages_channel_send').on(table.channelId, table.sendAt),
  uniqueIndex('outgoing_messages_channel_platform').on(table.channelId, table.platformMessageId).where(sql`platform_message_id is not null`),
  // Rivals in the same conversation, the cascade from conversations, and the dashboard's list.
  index('outgoing_messages_conversation').on(table.conversationId, table.createdAt),
  index('outgoing_messages_organization').on(table.organizationId, table.createdAt),
])

/** Request keys cancelled before the engine stored them: a submission still on its way is refused. Kept 30 days. */
export const outgoingMessageCancellations = pgTable('outgoing_message_cancellations', {
  requestKey: text('request_key').primaryKey(),
  organizationId: text('organization_id').notNull(),
  createdAt: createdAt(),
}, () => [
  check('outgoing_message_cancellations_key', sql`request_key ~ '^[0-9a-f]{64}$'`),
])

// Webhooks: what a tenant's applications are told, and where.
export const webhookEventTypes = ['post.published', 'post.failed', 'post.metrics.changed', 'channel.metrics.changed', 'comment.created',
  'channel.post.created', 'channel.profile.changed', 'channel.status.changed', 'reply.sent', 'reply.failed',
  'message.received', 'message.sent', 'message.failed', 'post.uncertain', 'post.cancelled', 'channel.access.changed'] as const
export type WebhookEventType = typeof webhookEventTypes[number]
export const webhookStatuses = ['active', 'disabled'] as const
export type WebhookStatus = typeof webhookStatuses[number]
export const webhookDeliveryStates = ['pending', 'delivered', 'failed'] as const
export type WebhookDeliveryState = typeof webhookDeliveryStates[number]

/**
 * A tenant's HTTPS endpoint and the events it receives. The signing secret is
 * sealed with the token keyring (associated data `webhook:<id>`); after a
 * rotation the previous one also signs until `previous_secret_expires_at`.
 */
export const webhooks = pgTable('webhooks', {
  id: uuid('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  url: text('url').notNull(),
  description: text('description'),
  eventTypes: text('event_types').array().$type<WebhookEventType[]>().notNull(),
  // Null: every channel of the tenant.
  channelIds: uuid('channel_ids').array(),
  status: text('status').$type<WebhookStatus>().notNull().default('active'),
  disabledReason: text('disabled_reason'),
  secretKeyId: text('secret_key_id').notNull(),
  secretNonce: bytea('secret_nonce').notNull(),
  secretCiphertext: bytea('secret_ciphertext').notNull(),
  previousSecretKeyId: text('previous_secret_key_id'),
  previousSecretNonce: bytea('previous_secret_nonce'),
  previousSecretCiphertext: bytea('previous_secret_ciphertext'),
  previousSecretExpiresAt: timestamp('previous_secret_expires_at', { withTimezone: true }),
  // First failed attempt since the last success; cleared by a success.
  failingSince: timestamp('failing_since', { withTimezone: true }),
  lastDeliveredAt: timestamp('last_delivered_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  check('webhooks_status', oneOf('status', webhookStatuses)),
  check('webhooks_event_types', sql`cardinality(event_types) > 0 and event_types <@ array[${sql.raw(webhookEventTypes.map(type => `'${type}'`).join(', '))}]::text[]`),
  check('webhooks_url', sql`url like 'https://%' and char_length(url) <= 2000`),
  check('webhooks_description_length', sql`char_length(description) <= 200`),
  index('webhooks_organization').on(table.organizationId),
])

/**
 * The outbox: one row per event per webhook, written in the transaction that
 * made the change. Delivered at least once; the row ID is the `webhook-id`
 * header, so a receiver can drop repeats. Kept 30 days.
 */
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  webhookId: uuid('webhook_id').notNull().references(() => webhooks.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  eventType: text('event_type').notNull(),
  // `{type, timestamp, data}`: the body sent, the same on every attempt.
  payload: jsonb('payload').$type<{ type: string, timestamp: string, data: Record<string, unknown> }>().notNull(),
  state: text('state').$type<WebhookDeliveryState>().notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  createdAt: createdAt(),
}, table => [
  check('webhook_deliveries_state', oneOf('state', webhookDeliveryStates)),
  check('webhook_deliveries_payload_size', sql`pg_column_size(payload) <= 65536`),
  index('webhook_deliveries_due').on(table.nextAttemptAt).where(sql`state = 'pending'`),
  index('webhook_deliveries_webhook').on(table.webhookId, table.createdAt),
  index('webhook_deliveries_created').on(table.createdAt),
])

/**
 * What a webhook-watched account looked like at its last activity read: the
 * profile, and the IDs of the newest posts already seen, so the next read
 * can tell new posts and profile edits. Null `seen_post_ids`: never read.
 */
export const channelActivity = pgTable('channel_activity', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  profile: jsonb('profile').$type<Record<string, string | null>>(),
  seenPostIds: text('seen_post_ids').array(),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  updatedAt: updatedAt(),
}, table => [
  check('channel_activity_failure_count', sql`failure_count >= 0`),
  check('channel_activity_seen_size', sql`coalesce(cardinality(seen_post_ids), 0) <= 200`),
  index('channel_activity_organization').on(table.organizationId),
])

export const caseEffects = ['always', 'never'] as const
export type CaseEffect = typeof caseEffects[number]
export const replyModelChoices = ['haiku', 'sonnet', 'opus'] as const
export type ReplyModelChoice = typeof replyModelChoices[number]

/**
 * One case of answering: `never` keeps what it matches for a person,
 * `always` answers it without asking the decision model. Every condition it
 * sets holds; each list is any of its values, an empty list no condition.
 */
export interface AnsweringCase {
  id: string
  effect: CaseEffect
  label: string
  /** Usernames or names of the person writing, `@` and case ignored. */
  authors: string[]
  /** Words or phrases in the text, case and accents ignored. */
  keywords: string[]
  /** The channels it applies to; empty: every channel. */
  channelIds: string[]
}

/** A tenant's answering settings, as the dashboard resolved them (global with the tenant's overrides). */
export interface AnsweringSettings {
  /** Automatic sending: off, an `auto` decision becomes `review`. */
  enabled: boolean
  /** Decide and draft at all; items first seen after it was switched on are processed. */
  drafts: boolean
  kinds: { messages: boolean, comments: boolean }
  decisionModel: string
  decisionPrompt: string
  decisionThreshold: number
  noneThreshold: number
  /** 0 to 100: an `auto` decision needs a risk score strictly below it. */
  riskThreshold: number
  replyModel: ReplyModelChoice
  voice: string
  replyContext: string
  delaySeconds: number
  cases: AnsweringCase[]
  /** Learn from answers a person approved and reuse them for the same or similar items (`learned_answer`); off, nothing is learned or matched. */
  learning: boolean
  /** 0.7 to 1: how similar a new item's text must be to a learned one (trigram Jaccard) when it is not the same. */
  learningSimilarity: number
  /** The brand's own domains (normalised): links to them and their subdomains may go out automatically (`guard_foreign_link`). */
  allowedLinkDomains: string[]
  /** The brand's own phone numbers, as written: `tel:` links to them may go out automatically. */
  allowedPhoneNumbers: string[]
}

export interface AnsweringContextEntry {
  id: string
  topic: string
  body: string
}

/** Settings as stored: those pushed before `riskThreshold`, learning or the link allowlists existed lack them (read them through `storedSettings`). */
export type StoredAnsweringSettings = Omit<AnsweringSettings, 'riskThreshold' | 'learning' | 'learningSimilarity' | 'allowedLinkDomains' | 'allowedPhoneNumbers'>
  & { riskThreshold?: number, learning?: boolean, learningSimilarity?: number, allowedLinkDomains?: string[], allowedPhoneNumbers?: string[] }

/** What the dashboard pushed last. No row: the feature is off for the tenant. */
export const answeringSettings = pgTable('answering_settings', {
  organizationId: text('organization_id').primaryKey(),
  version: integer('version').notNull(),
  settings: jsonb('settings').$type<StoredAnsweringSettings>().notNull(),
  context: jsonb('context').$type<AnsweringContextEntry[]>().notNull().default([]),
  // When DMs and comments were last switched on (`drafts` and the kind): items of that kind first seen before it are never processed.
  messagesEnabledAt: timestamp('messages_enabled_at', { withTimezone: true }),
  commentsEnabledAt: timestamp('comments_enabled_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, () => [
  check('answering_settings_version', sql`version > 0`),
  check('answering_settings_size', sql`pg_column_size(settings) + pg_column_size(context) <= 1048576`),
])

export const draftKinds = ['message', 'comment'] as const
export type DraftKind = typeof draftKinds[number]
/** `auto` (full), `review` (draft), `none` (no answer needed), `skipped` (not decided: treated as review). */
export const decisionOutcomes = ['auto', 'review', 'none', 'skipped'] as const
export type DecisionOutcome = typeof decisionOutcomes[number]
/** How a decision, drafting or revision call ended: it answered, or it did not (src/answering/ai-calls.ts). */
export const aiCallOutcomes = ['ok', 'failed'] as const
export type AiCallOutcome = typeof aiCallOutcomes[number]
/** How risky answering an item without a person would be, as the decision model chose. */
export const riskLevels = ['low', 'medium', 'high'] as const
export type RiskLevel = typeof riskLevels[number]
export interface RiskProbabilities { low: number, medium: number, high: number }

/** Where a draft's `receivedAt` comes from: the platform's own time for the item, or when the engine first read it. */
export const receivedAtSources = ['platform', 'fetched'] as const
export type ReceivedAtSource = typeof receivedAtSources[number]

/**
 * The engine's decision about one inbound DM or comment, and its draft. The
 * draft is model output about third-party content: it goes with the inbound
 * rows (180 days, or when the channel is disabled).
 */
export const inboundDrafts = pgTable('inbound_drafts', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<DraftKind>().notNull(),
  conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'cascade' }),
  responseId: uuid('response_id').references(() => postResponses.id, { onDelete: 'cascade' }),
  // The direct message's or comment's platform ID.
  inboundExternalId: text('inbound_external_id').notNull(),
  outcome: text('outcome').$type<DecisionOutcome>().notNull(),
  reason: text('reason').notNull(),
  decisionModel: text('decision_model'),
  probabilities: jsonb('probabilities').$type<{ full: number, draft: number, none: number }>(),
  confidence: doublePrecision('confidence'),
  caseId: text('case_id'),
  // The learned answer that decided (`learned_answer`) and how similar the item was to it (1: the same text). No foreign key: it may be forgotten.
  learnedAnswerId: uuid('learned_answer_id'),
  learnedSimilarity: doublePrecision('learned_similarity'),
  decisionThreshold: doublePrecision('decision_threshold').notNull(),
  noneThreshold: doublePrecision('none_threshold').notNull(),
  // The risk of answering it unseen: null when not asked (no decision model, a failed call, or decided before it existed).
  riskLevel: text('risk_level').$type<RiskLevel>(),
  riskScore: integer('risk_score'),
  riskProbabilities: jsonb('risk_probabilities').$type<RiskProbabilities>(),
  riskConfidence: doublePrecision('risk_confidence'),
  // The threshold the decision was held to; null for decisions made before it existed.
  riskThreshold: integer('risk_threshold'),
  // What the decision call cost (USD), as reported.
  cost: doublePrecision('cost'),
  errorCode: text('error_code'),
  draftText: text('draft_text'),
  // The digest the dashboard's submission of the unedited draft carries (`social-message-v1` or `social-reply-v1`).
  draftDigest: text('draft_digest'),
  draftModel: text('draft_model'),
  draftLanguage: text('draft_language'),
  draftFlags: text('draft_flags').array().notNull().default(sql`'{}'::text[]`),
  draftErrorCode: text('draft_error_code'),
  // What the decision call and the drafting call took (src/answering/ai-calls.ts): null without such a call, and for items decided before
  // they were kept (migration 0036). The outcome is `ok` or `failed`; the error codes and the decision's cost are the columns above. The
  // tokens are the drafting API's, null when it reported none. The engine metrics add them up over the last 24 hours.
  decisionCallMs: integer('decision_call_ms'),
  decisionCallOutcome: text('decision_call_outcome').$type<AiCallOutcome>(),
  draftCallMs: integer('draft_call_ms'),
  draftCallOutcome: text('draft_call_outcome').$type<AiCallOutcome>(),
  draftInputTokens: integer('draft_input_tokens'),
  draftOutputTokens: integer('draft_output_tokens'),
  // The hosts of the draft's links that are not the brand's (`guard_foreign_link`): a host, or a scheme and a colon (`tel:`), never a path
  // or query. Empty when every link is the brand's; null without a draft, or for drafts made before the check existed.
  foreignLinkHosts: text('foreign_link_hosts').array(),
  settingsVersion: integer('settings_version').notNull(),
  // When the answered DM or comment arrived: the platform's own time for it (`platform`), or when the engine first read it (`fetched`)
  // when the platform's time is later than that. Null for drafts made before it was kept.
  receivedAt: timestamp('received_at', { withTimezone: true }),
  receivedAtSource: text('received_at_source').$type<ReceivedAtSource>(),
  supersededBy: uuid('superseded_by'),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  // In the dashboard's outbox until acknowledged; a draft superseded later comes back once more.
  outboxPending: boolean('outbox_pending').notNull().default(true),
  outboxAt: timestamp('outbox_at', { withTimezone: true }).notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  createdAt: createdAt(),
}, table => [
  check('inbound_drafts_kind', oneOf('kind', draftKinds)),
  check('inbound_drafts_outcome', oneOf('outcome', decisionOutcomes)),
  check('inbound_drafts_risk_level', oneOf('risk_level', riskLevels)),
  check('inbound_drafts_risk', sql`(risk_level is null) = (risk_score is null) and (risk_level is null) = (risk_probabilities is null)
    and (risk_level is null) = (risk_confidence is null) and risk_score between 0 and 100 and risk_threshold between 0 and 100`),
  check('inbound_drafts_target', sql`(kind = 'message') = (conversation_id is not null) and (kind = 'comment') = (response_id is not null)`),
  check('inbound_drafts_text_length', sql`char_length(draft_text) between 1 and 10000`),
  check('inbound_drafts_digest', sql`(draft_text is null) = (draft_digest is null) and (draft_digest is null or draft_digest ~ '^[0-9a-f]{64}$')`),
  check('inbound_drafts_learned', sql`(learned_answer_id is null) = (learned_similarity is null) and learned_similarity between 0 and 1`),
  check('inbound_drafts_foreign_link_hosts', sql`cardinality(foreign_link_hosts) <= 20`),
  check('inbound_drafts_received_at', sql`(received_at is null) = (received_at_source is null)`),
  check('inbound_drafts_received_at_source', oneOf('received_at_source', receivedAtSources)),
  // One decision per inbound DM and per comment.
  uniqueIndex('inbound_drafts_message').on(table.conversationId, table.inboundExternalId).where(sql`kind = 'message'`),
  uniqueIndex('inbound_drafts_comment').on(table.responseId).where(sql`kind = 'comment'`),
  index('inbound_drafts_outbox').on(table.outboxAt, table.id).where(sql`outbox_pending`),
  index('inbound_drafts_superseded_by').on(table.supersededBy).where(sql`superseded_by is not null`),
  // The channel cascade, a disable, and retention.
  index('inbound_drafts_channel').on(table.channelId),
  index('inbound_drafts_created').on(table.createdAt),
])

/**
 * An answer a person approved and the platform confirmed, kept to answer the
 * same or a similar item again (`learned_answer`). One per channel, kind and
 * inbound fingerprint: the newest approval wins. The inbound text is
 * third-party personal data, kept redacted (no addresses, links or phone
 * numbers, no author) and only as long as the item it came from: 180 days
 * after `inboundAt` (the message's send time, or the post's publishAt for a
 * comment), and with the channel.
 */
export const learnedAnswers = pgTable('learned_answers', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<DraftKind>().notNull(),
  // 32 hex characters of SHA-256 over the normalised inbound text (learned-match.ts).
  fingerprint: text('fingerprint').notNull(),
  // The redacted inbound text as written (for people), and its normalised form (for matching).
  inboundText: text('inbound_text').notNull(),
  normalizedText: text('normalized_text').notNull(),
  // When the answered item was sent (a DM) or its post was published (a comment): retention runs from it.
  inboundAt: timestamp('inbound_at', { withTimezone: true }).notNull(),
  replyText: text('reply_text').notNull(),
  language: text('language'),
  // The engine draft the person sent, edited (`edited`) or not; null when they wrote the answer without one.
  sourceDraftId: uuid('source_draft_id'),
  edited: boolean('edited').notNull(),
  // The reply names the person it answered (their name or handle): it is never reused word for word, only adapted by the drafting model.
  addressesPerson: boolean('addresses_person').notNull().default(false),
  approvedByUserId: text('approved_by_user_id').notNull(),
  approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
  // Decisions that used it, and the last one.
  uses: integer('uses').notNull().default(0),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: createdAt(),
  // Moves with a new approval and with an edit of the reply: a draft made from it before then is no longer sent automatically.
  updatedAt: updatedAt(),
}, table => [
  check('learned_answers_kind', oneOf('kind', draftKinds)),
  check('learned_answers_fingerprint', sql`fingerprint ~ '^[0-9a-f]{32}$'`),
  check('learned_answers_text_length', sql`char_length(inbound_text) between 1 and 5000 and char_length(normalized_text) between 1 and 2000
    and char_length(reply_text) between 1 and 10000`),
  check('learned_answers_uses', sql`uses >= 0`),
  unique('learned_answers_scope_fingerprint').on(table.channelId, table.kind, table.fingerprint),
  // Matching reads a scope's newest approvals; the dashboard lists a tenant's.
  index('learned_answers_scope').on(table.channelId, table.kind, table.approvedAt),
  index('learned_answers_organization').on(table.organizationId, table.approvedAt, table.id),
  index('learned_answers_inbound').on(table.inboundAt),
])

export const controlEventTypes = ['drafts.available', 'messages.changed', 'replies.changed', 'jobs.changed', 'channels.changed'] as const
export type ControlEventType = typeof controlEventTypes[number]

/**
 * Nudges for the control plane: one pending row per (type, organization),
 * so events coalesce and survive a restart. `generation` moves when a new
 * change joins a row being sent, so its success does not swallow the change.
 */
export const controlEvents = pgTable('control_events', {
  type: text('type').$type<ControlEventType>().notNull(),
  organizationId: text('organization_id').notNull(),
  eventId: uuid('event_id').notNull(),
  generation: integer('generation').notNull().default(1),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  // Set while a sender has it on its way; a change that joins then waits for that send to settle.
  claimedUntil: timestamp('claimed_until', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  primaryKey({ columns: [table.type, table.organizationId] }),
  check('control_events_type', oneOf('type', controlEventTypes)),
  check('control_events_counts', sql`attempt_count >= 0 and generation > 0`),
  index('control_events_due').on(table.nextAttemptAt),
])

/**
 * Browser profiles to remove from the runner, by the ID of a browser account
 * that no longer exists: tenant erasure queues one per account (src/erasure.ts)
 * and the worker asks the runner until it confirms. No organization: the
 * tenant is gone, and the account ID is all the runner needs.
 */
export const runnerProfileRemovals = pgTable('runner_profile_removals', {
  browserAccountId: uuid('browser_account_id').primaryKey(),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastError: text('last_error'),
  createdAt: createdAt(),
}, table => [
  check('runner_profile_removals_attempts', sql`attempt_count >= 0`),
  index('runner_profile_removals_due').on(table.nextAttemptAt),
])

/**
 * YouTube's daily read share (src/budget.ts): the units each provider app
 * reserved on each Pacific day, the day Google resets a project's quota on.
 * Every request to Google adds its units here before it is sent. Requests
 * without an app share the row whose `provider_app_id` is null.
 */
export const youtubeAppQuotaDays = pgTable('youtube_app_quota_days', {
  day: date('day').notNull(),
  providerAppId: text('provider_app_id').references(() => providerApps.id, { onDelete: 'cascade' }),
  units: integer('units').notNull().default(0),
}, table => [
  unique('youtube_app_quota_days_app_day').on(table.providerAppId, table.day).nullsNotDistinct(),
])

/**
 * The same count before it was kept per app: written by no release after
 * migration `0042`, and kept so that the release before it can be deployed
 * again.
 */
export const youtubeQuotaDays = pgTable('youtube_quota_days', {
  day: date('day').primaryKey(),
  units: integer('units').notNull().default(0),
})
