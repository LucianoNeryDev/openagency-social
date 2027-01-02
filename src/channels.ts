import { createHash, randomBytes } from 'node:crypto'
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { accessView, recordAccess, type AccessView } from './access.js'
import { adapterFor, clock, recordEvent, resolveProviderApp, type EngineContext } from './context.js'
import { readCredential, storeCredential } from './credentials.js'
import { bulkLimits, raiseLimits, type Executor } from './db/client.js'
import {
  channelCredentials, channels, conversationChecks, jobs, oauthStates, outgoingMessages, providerApps, publishingControls, replies, whatsappLinkKeys, type ChannelKind,
  type Platform,
} from './db/schema.js'
import { changeablePosts } from './changeable-posts.js'
import { conflict, databaseTroubleOf, EngineError, invalid, notFound, sqlStateOf } from './errors.js'
import { errorFields, log } from './log.js'
import { retryAfterSeconds } from './pause.js'
import { RateLimited, type ChannelCredential, type ChannelTarget, type ConnectedAccount, type PollRules, type PostLabel, type ReplyAudience, type ResolvedProviderApp } from './platforms/types.js'
import { likeAvailability, messageAvailability, missingReads, privateReplyAvailability, replyAvailability, replyDeletion, replyEditAvailability, type MessageAvailability, type MissingReads, type PrivateReplyRules, type ReplyAvailability } from './reply-availability.js'
import { askedScopes } from './provider-scopes.js'
import type { LengthUnit } from './text-length.js'
import { forgetChannelMentions } from './mentions.js'
import { messagesFailing } from './messages-failing.js'
import { forgetChannelConversations, forgetChannelResponses, forgetChannelTotals, forgetTelegramChannel } from './retention.js'
import { changeChannelStatus, emitChannelStatus } from './webhooks.js'

const stateLifetimeMs = 10 * 60_000
/** How long a person has to pick, once a sign-in gave several accounts. */
const choiceLifetimeMs = 30 * 60_000

export interface ChannelView {
  id: string
  platform: string
  kind: string
  name: string
  externalId: string
  status: string
  /** The longest post text, counted in `lengthUnit`. */
  maxLength: number
  /** The longest text beside photos or videos, where that is shorter. */
  captionMaxLength?: number
  maxMedia: number
  lengthUnit: LengthUnit
  /** The longest `title` setting, where the kind takes one. */
  titleMaxLength?: number
  /** The longest `firstComment` setting, counted in `lengthUnit`; absent where none is taken, and on Facebook and Instagram (2,200 characters). */
  firstCommentMaxLength?: number
  /** How many accounts a post can invite as co-authors (`settings.collaborators`); absent where none. */
  maxCollaborators?: number
  /** The platform says which of them accepted (src/collaborators.ts); absent where not. */
  tellsCollaborators?: true
  /** How many people a single photo, a reel or a story can tag (`settings.userTags`); absent where none. */
  maxUserTags?: number
  /** A post can say the place it is at (`settings.location`, src/places.ts); absent where not. */
  takesLocation?: true
  /** A reel can play a track of the platform's library (`settings.music`, src/audio.ts); absent where not. */
  takesMusic?: true
  /** The platform says who follows or watches it (src/audience.ts); absent where not. */
  showsAudience?: true
  /** Others can invite it to be co-author of their post, and it can answer (src/collaboration-invites.ts); absent where not. */
  takesInvites?: true
  /** A reel can be tried on people who do not follow the account first (`settings.trial`); absent where not. */
  takesTrial?: true
  /** A post can go out without telling the subscribers (`settings.notifySubscribers`); absent where it cannot say. */
  choosesNotification?: true
  /** The labels a post can carry (`settings.aiGenerated`, `settings.paidPartnership`); absent where none. */
  labels?: readonly PostLabel[]
  /** Who a post can leave its replies to (`settings.replyAudience`); absent where it cannot say. */
  replyAudiences?: readonly ReplyAudience[]
  /** The longest topic a post can carry (`settings.topic`), in characters; absent where none. */
  topicMaxLength?: number
  /** The poll a post can carry (`settings.poll`); absent where none. */
  poll?: PollRules
  /** Whether a photo's description (`mediaDescriptions`) goes with its posts. */
  describesPhotos: boolean
  /** Whether people can reply to comments on it, and why not. */
  replies: ReplyAvailability
  /** Whether a comment can be answered with a direct message to whoever wrote it, how long that may be and until when; null when not. */
  privateReplies: PrivateReplyRules | null
  /** Whether comments on its posts can be hidden (src/moderation.ts): where the platform has it, while replies are available. */
  hidesComments: boolean
  /** Whether the account can like a comment on its posts (src/reactions.ts). */
  likesComments: boolean
  /** The permission a like alone still needs, on a channel that can reply (Instagram linked to a Page); absent when none is missing. */
  likesPermission?: string
  /** The permissions the app asked for and the login left out that reading all its statistics, or its comments, takes; absent when none is known to be missing. */
  missingReads?: MissingReads
  /** Whether people's comments on a post published from here can be turned off and on (src/post-comments.ts), under the same conditions. */
  switchesComments: boolean
  /** Whether a reply sent from it can be deleted again (src/moderation.ts), under the same conditions. */
  deletesReplies: boolean
  /** The text of a reply sent from it can be changed on the platform (src/moderation.ts), under the same conditions; absent where not. */
  editsReplies?: true
  /** The formats of the posts the engine published on it that can be deleted again (src/post-deletion.ts); empty when none can, or not now. */
  deletesPosts: string[]
  /** Those whose text can be replaced (src/post-editing.ts). */
  editsPosts: string[]
  /** Whether direct messages can be sent on it, and why not. */
  messages: MessageAvailability
  /** Its messages could not be read the last times, so new ones may be missing (src/messages-failing.ts); absent while they are. */
  messagesFailing?: true
  /** When its access to the platform ends, and whether that is soon (src/access.ts). */
  access: AccessView
}

/** What an adapter is told about a channel. Instagram channels are named @username, which tells the account's own comments. */
export function channelTarget(channel: Pick<typeof channels.$inferSelect, 'id' | 'kind' | 'externalId' | 'name'>): ChannelTarget {
  const handle = (channel.kind === 'instagram_account' || channel.kind === 'threads_profile') && /^@[\w.]{1,100}$/.test(channel.name) ? channel.name.slice(1) : undefined
  return { id: channel.id, kind: channel.kind, externalId: channel.externalId, ...(handle ? { handle } : {}) }
}

/** `accountIds`: which of the accounts the sign-in gives to connect, on a platform that gives several at once (`choosesAccounts`). */
export async function startConnect(context: EngineContext, organizationId: string, providerAppId: string, accountIds?: string[]) {
  const app = await resolveProviderApp(context, context.db, providerAppId)
  if (app.ownerKind === 'tenant' && app.ownerOrganizationId !== organizationId) throw notFound('Provider app')
  const adapter = adapterFor(context, app.platform)
  if (accountIds && !adapter.choosesAccounts) throw invalid('not_supported', 'On this platform the accounts are chosen at the sign-in')
  const state = randomBytes(32).toString('base64url')
  await context.db.insert(oauthStates).values({ stateHash: hashState(state), organizationId, providerAppId, ...(accountIds ? { accountIds } : {}),
    expiresAt: new Date(clock(context).getTime() + stateLifetimeMs) })
  return { authorizeUrl: adapter.authorizeUrl(app, state), state }
}

export async function finishConnect(context: EngineContext, organizationId: string, state: string, code: string) {
  // Single use: the state is consumed before the code is exchanged.
  const [claimed] = await context.db.update(oauthStates).set({ usedAt: clock(context) })
    .where(and(eq(oauthStates.stateHash, hashState(state)), eq(oauthStates.organizationId, organizationId),
      isNull(oauthStates.usedAt), gt(oauthStates.expiresAt, clock(context))))
    .returning({ providerAppId: oauthStates.providerAppId, accountIds: oauthStates.accountIds })
  if (!claimed) throw invalid('invalid_state', 'The authorization request expired or was already used')
  // From here the state is spent, and soon the provider's one-time code: this callback cannot be tried again, so a failure
  // that provably saved nothing answers with a restart (`restartConnect`), never with a bare error that invites a retry; one
  // after the channels are saved says so (`savedConnect`), and one whose commit got no answer says it may be saved
  // (`unknownConnect`), never to start again.
  // `lookup` until the transaction's statements have all run, `commit` from then until its commit is answered, `saved` after.
  let stage = 'lookup' as 'lookup' | 'commit' | 'saved'
  try {
    // The provider app is read again here: its configuration may have gone since the authorization started.
    const app = await resolveProviderApp(context, context.db, claimed.providerAppId)
    const adapter = adapterFor(context, app.platform)
    const given = await adapter.finishConnect(app, code)
    const accounts = adapter.choosesAccounts ? await chosenAccounts(context, state, given, claimed.accountIds) : given
    // A grant that names no channel (a Facebook login with no Page, a Google account without a YouTube channel) stores nothing:
    // `200` with an empty list and `saved: false`, on every platform. Its state is spent all the same, so connecting means a new start.
    if (!accounts.length) return { channels: [], saved: false }
    const connected = await context.db.transaction(async transaction => {
      const ids: string[] = []
      for (const account of accounts) ids.push(await storeConnectedAccount(context, transaction, organizationId, app.id, app.platform, account, 'channel.connected'))
      // Every statement went through: the transaction runner's next step is COMMIT, and a failure from here on may come after the
      // server committed. Before this, COMMIT was never sent, so PostgreSQL saved nothing, whether the rollback that follows a
      // failed statement went through or the connection went with it.
      stage = 'commit'
      return ids
    })
    stage = 'saved'
    return { channels: await listChannels(context, organizationId, connected), saved: true }
  } catch (error) {
    throw stage === 'saved' ? savedConnect(error) : stage === 'commit' ? unknownConnect(error) : restartConnect(error, clock(context))
  }
}

/**
 * The accounts to connect, of all those a sign-in gives. One alone is it;
 * with more, only what the person picked before signing in: an agency's own
 * login manages every client's place, and none of the others belongs to this
 * tenant. With nothing picked, or nothing that is there, no channel and no
 * token is saved: the names stay with the spent state for a while
 * (`connectChoice`), and `409 choose_account` asks for a new start that says
 * which (`accountIds`).
 */
async function chosenAccounts(context: EngineContext, state: string, given: ConnectedAccount[], picked: string[] | null) {
  const chosen = picked ? given.filter(account => picked.includes(account.externalId)) : given.length > 1 ? [] : given
  if (chosen.length || !given.length) return chosen
  await context.db.update(oauthStates).set({ offeredAccounts: given.map(({ externalId, name, detail }) => ({ externalId, name, detail: detail ?? null })),
    expiresAt: new Date(clock(context).getTime() + choiceLifetimeMs) }).where(eq(oauthStates.stateHash, hashState(state)))
  throw conflict('choose_account', picked ? 'This login does not manage what was chosen: choose again' : 'This login manages more than one account: choose which to connect')
}

/** What a sign-in that answered `choose_account` offers, for the tenant that started it. */
export async function connectChoice(context: EngineContext, organizationId: string, state: string) {
  const [row] = await context.db.select({ providerAppId: oauthStates.providerAppId, accounts: oauthStates.offeredAccounts }).from(oauthStates)
    .where(and(eq(oauthStates.stateHash, hashState(state)), eq(oauthStates.organizationId, organizationId), gt(oauthStates.expiresAt, clock(context)))).limit(1)
  if (!row?.accounts) throw notFound('Choice')
  return { providerAppId: row.providerAppId, accounts: row.accounts }
}

/**
 * The answer to a connect whose channels were saved but could not be read
 * back (the database connection dropped after the commit): `503
 * connect_saved_reload` with `detail: {saved: true, restart: false}`, and a
 * message that says the connection was saved and to reload the channel list,
 * never to start again.
 */
function savedConnect(error: unknown) {
  log('warn', 'connect saved, but its channels could not be read back', errorFields(error))
  return new EngineError(503, 'connect_saved_reload', 'The connection was saved, but its channels could not be read back; reload the channel list',
    { saved: true, restart: false })
}

/**
 * The answer to a connect whose commit was sent but not answered (the commit
 * failed, or the connection dropped during it): the server may have saved
 * the channels or not. `503 connect_saved_reload` with `detail: {saved:
 * "unknown", restart: false}`, and a message that says to reload the channel
 * list before connecting again, never that nothing was saved.
 */
function unknownConnect(error: unknown) {
  log('warn', 'connect commit got no answer; its channels may be saved', errorFields(error))
  return new EngineError(503, 'connect_saved_reload', 'The connection may have been saved, but its commit got no answer; reload the channel list before connecting again',
    { saved: 'unknown', restart: false })
}

/**
 * The answer to a connect that failed after its state was spent, before its
 * channels were saved, always with `detail.restart: true` and a message that
 * says nothing was saved and to start the authorization again: an engine
 * refusal keeps its status, code and detail (`400 no_whatsapp_account`,
 * `404 not_found` for a provider app gone since the start, …); a platform
 * limit (YouTube's daily share, Google's own quota) is `429 rate_limited`
 * with `detail.until` when it is still ahead and `Retry-After`
 * (`retryAfterSeconds`); anything else (the platform unreachable, the
 * reservation's database down) is `409 connect_not_saved`.
 */
function restartConnect(error: unknown, now: Date) {
  if (error instanceof EngineError) {
    return new EngineError(error.status, error.code, `${error.message.replace(/[.\s]+$/, '')}. Nothing was saved; start the connection again`,
      { ...error.detail, restart: true }, error.retryAfterSeconds)
  }
  if (error instanceof RateLimited) {
    // A limit that ended while the request waited (reserved before the Pacific midnight, refused after it) has started over: again at once.
    const until = error.until && error.until.getTime() > now.getTime() ? error.until : undefined
    return new EngineError(429, 'rate_limited', `The platform's limit refused the channel lookup after this authorization was used; nothing was saved. Start the connection again${until ? ` after ${until.toISOString()}` : error.until ? '' : ' later'}`,
      { restart: true, ...(until ? { until: until.toISOString() } : {}) }, retryAfterSeconds(error.until, now))
  }
  log('warn', 'connect failed after its state was used; nothing saved', errorFields(error))
  return new EngineError(409, 'connect_not_saved', 'The connection did not complete after this authorization was used, and nothing was saved; start the connection again',
    { restart: true })
}

/** Stores one account a connect returned as the tenant's channel, with its sealed grant, as connected or reconnected. Returns the channel ID. */
export async function storeConnectedAccount(context: EngineContext, transaction: Executor, organizationId: string, providerAppId: string, platform: Platform,
  account: ConnectedAccount, eventKind: string) {
  // A new grant: its scopes as the platform reported them, and no permission refused yet.
  const grant = { grantedScopes: account.grantedScopes ?? null, refusedScopes: [] }
  const parent = { parentExternalId: account.parentExternalId ?? null }
  // Lock order (src/credentials.ts `lockChannelCredential`): the channel row here, then its credential row in `storeCredential`.
  const previous = await previousStatus(transaction, providerAppId, account.externalId, organizationId)
  const [channel] = await transaction.insert(channels).values({ organizationId, providerAppId, platform,
    kind: account.kind, externalId: account.externalId, name: account.name, ...parent, ...grant, updatedAt: clock(context) })
    .onConflictDoUpdate({ target: [channels.providerAppId, channels.externalId, channels.organizationId],
      set: { name: account.name, kind: account.kind, status: 'active', ...parent, ...grant, updatedAt: clock(context) } })
    .returning()
  await emitChannelStatus(transaction, channel!, previous, previous ? 'reconnected' : 'connected', clock(context))
  await storeCredential(context, transaction, channel!.id, { accessToken: account.token, expiresAt: account.tokenExpiresAt,
    ...(account.refreshToken ? { refreshToken: account.refreshToken } : {}) })
  // A new grant: its ends as the platform reported them, or unknown until the daily check reads them.
  await recordAccess(transaction, channel!.id, account.access ?? null, clock(context))
  await scheduleConversations(context, transaction, channel!)
  await recordEvent(transaction, { organizationId, kind: eventKind, channelId: channel!.id, detail: { providerAppId, externalId: account.externalId } })
  return channel!.id
}

/**
 * A channel that can message has its conversations read at once after a
 * connect: a reconnect clears the last failure and any backoff.
 */
async function scheduleConversations(context: EngineContext, executor: Executor, channel: typeof channels.$inferSelect) {
  const rules = context.adapters.get(channel.platform)?.messageRules?.(channel.kind)
  // Webhook-only kinds (WhatsApp) have nothing to read.
  if (!rules || rules.inbound === 'webhook') return
  const now = clock(context)
  const values = { nextCheckAt: now, failureCount: 0, lastError: null, backoffUntil: null, rateLimitCount: 0, updatedAt: now }
  // A reconnect keeps the time watching began, so it announces nothing twice.
  await executor.insert(conversationChecks).values({ channelId: channel.id, organizationId: channel.organizationId, ...values, createdAt: now })
    .onConflictDoUpdate({ target: conversationChecks.channelId, set: values })
}

/** The status of the tenant's channel for this account before a connect, or null when it is new. */
async function previousStatus(executor: Executor, providerAppId: string, externalId: string, organizationId: string) {
  const [row] = await executor.select({ status: channels.status }).from(channels)
    .where(and(eq(channels.providerAppId, providerAppId), eq(channels.externalId, externalId), eq(channels.organizationId, organizationId))).for('update').limit(1)
  return row?.status ?? null
}

/** Channel kinds each OAuth platform can hold. */
const platformKinds: Record<Platform, readonly ChannelKind[]> = {
  meta: ['facebook_page', 'instagram_account'], instagram: ['instagram_account'], youtube: ['youtube_channel'],
  // Browser accounts have no OAuth grants to import; Threads and LinkedIn also have an API.
  tiktok: ['tiktok_display'], x: [], linkedin: ['linkedin_member'], threads: ['threads_profile'], pinterest: [], reddit: [],
  // `whatsapp_linked` has no grant to import: it is linked by QR code.
  whatsapp: ['whatsapp_number'],
  // Connected with an app password (src/bluesky.ts), never imported.
  bluesky: [],
  // Connected with a bot's token (src/telegram.ts), never imported.
  telegram: [],
  google_business: ['google_location'],
}

export interface ImportedChannel {
  organizationId: string
  providerAppId: string
  kind: ChannelKind
  externalId: string
  name: string
  credential: { accessToken: string, refreshToken?: string, expiresAt: Date | null }
}

/**
 * Operator migration: stores a grant obtained outside the engine's connect
 * flow (another tool's OAuth tokens for the same provider app), as if the
 * owner had just connected the channel.
 */
export async function importChannel(context: EngineContext, input: ImportedChannel) {
  const app = await resolveProviderApp(context, context.db, input.providerAppId)
  if (app.ownerKind === 'tenant' && app.ownerOrganizationId !== input.organizationId) throw notFound('Provider app')
  if (!platformKinds[app.platform].includes(input.kind)) throw invalid('unsupported_channel', `A ${app.platform} provider app cannot hold ${input.kind} channels`)
  return context.db.transaction(async transaction => {
    // An imported grant's scopes are unknown until a send or a renewal tells.
    const grant = { grantedScopes: null, refusedScopes: [] }
    const previous = await previousStatus(transaction, app.id, input.externalId, input.organizationId)
    const [channel] = await transaction.insert(channels).values({ organizationId: input.organizationId, providerAppId: app.id, platform: app.platform,
      kind: input.kind, externalId: input.externalId, name: input.name, ...grant, updatedAt: clock(context) })
      .onConflictDoUpdate({ target: [channels.providerAppId, channels.externalId, channels.organizationId],
        set: { name: input.name, kind: input.kind, status: 'active', ...grant, updatedAt: clock(context) } })
      .returning()
    await emitChannelStatus(transaction, channel!, previous, previous ? 'reconnected' : 'connected', clock(context))
    await storeCredential(context, transaction, channel!.id, input.credential)
    // Unknown until the daily check reads when the imported grant ends.
    await recordAccess(transaction, channel!.id, null, clock(context))
    await scheduleConversations(context, transaction, channel!)
    await recordEvent(transaction, { organizationId: input.organizationId, kind: 'channel.imported', channelId: channel!.id,
      detail: { providerAppId: app.id, externalId: input.externalId } })
    return { channelId: channel!.id }
  })
}

export async function listChannels(context: EngineContext, organizationId: string, ids?: string[]): Promise<ChannelView[]> {
  const rows = await context.db.select().from(channels)
    .where(and(eq(channels.organizationId, organizationId), ids ? inArray(channels.id, ids) : undefined))
    .orderBy(channels.name)
  const now = clock(context)
  const failing = await messagesFailing(context, rows.map(row => row.id))
  const appIds = [...new Set(rows.flatMap(row => row.providerAppId ?? []))]
  const settings = new Map(appIds.length ? (await context.db.select({ id: providerApps.id, settings: providerApps.settings }).from(providerApps)
    .where(inArray(providerApps.id, appIds))).map(app => [app.id, app.settings]) : [])
  return rows.map(row => {
    const adapter = adapterFor(context, row.platform)
    const limits = adapter.limits(row.kind)
    const replying = replyAvailability(context, row)
    const { available: answersPrivately, ...privateRules } = privateReplyAvailability(context, row)
    const moderates = adapter.moderates?.(row.kind) ?? true
    const liking = likeAvailability(context, row)
    const messages = messageAvailability(context, row)
    const unread = missingReads(context, row, askedScopes(row.platform, settings.get(row.providerAppId ?? '') ?? {}))
    return { id: row.id, platform: row.platform, kind: row.kind, name: row.name, externalId: row.externalId, status: row.status, ...limits,
      lengthUnit: limits.lengthUnit ?? 'characters', describesPhotos: limits.describesPhotos ?? false,
      replies: replying, privateReplies: answersPrivately ? privateRules as PrivateReplyRules : null, hidesComments: Boolean(adapter.hideComment && moderates) && replying.available,
      likesComments: liking.available, ...(replying.available && !liking.available && liking.permission ? { likesPermission: liking.permission } : {}), ...(unread ? { missingReads: unread } : {}),
      switchesComments: Boolean(adapter.setCommentsOpen && (adapter.switchesComments?.(row.kind) ?? true)) && replying.available,
      deletesReplies: replyDeletion(context, row).available, ...(replyEditAvailability(context, row).available ? { editsReplies: true as const } : {}), deletesPosts: [...changeablePosts(context, row, 'deletePost')?.formats ?? []],
      editsPosts: [...changeablePosts(context, row, 'editPost')?.formats ?? []], messages, ...(messages.available && failing.has(row.id) ? { messagesFailing: true as const } : {}), access: accessView(row, now) }
  })
}

/**
 * Removes the credential. Refused while a job, a reply or a message on the channel is unsettled.
 * Where the platform can revoke a grant (YouTube, DP §III.D.4), the token is revoked
 * as soon as the disconnect commits; a failed revoke is logged, never undoes the disable.
 */
export async function disableChannel(context: EngineContext, organizationId: string, channelId: string) {
  const revocations: Array<{ platform: Platform, app: ResolvedProviderApp | null, credential: ChannelCredential }> = []
  const revokeReadFailures: Platform[] = []
  const result = await context.db.transaction(async transaction => {
    // The channel's comments, messages and drafts go in one transaction, unbatched.
    await raiseLimits(transaction, bulkLimits)
    const [channel] = await transaction.select().from(channels)
      .where(and(eq(channels.organizationId, organizationId), eq(channels.id, channelId))).for('update').limit(1)
    if (!channel) throw notFound('Channel')
    const [busy] = await transaction.select({ id: jobs.id }).from(jobs)
      .where(and(eq(jobs.channelId, channelId), inArray(jobs.state, ['queued', 'running', 'uncertain']))).limit(1)
    if (busy) throw conflict('channel_busy', 'Cancel or settle the jobs on this channel first')
    const [replying] = await transaction.select({ id: replies.id }).from(replies)
      .where(and(eq(replies.channelId, channelId), inArray(replies.state, ['queued', 'sending', 'uncertain']))).limit(1)
    if (replying) throw conflict('channel_busy', 'Cancel or settle the replies on this channel first')
    const [messaging] = await transaction.select({ id: outgoingMessages.id }).from(outgoingMessages)
      .where(and(eq(outgoingMessages.channelId, channelId), inArray(outgoingMessages.state, ['queued', 'sending', 'uncertain']))).limit(1)
    if (messaging) throw conflict('channel_busy', 'Cancel or settle the messages on this channel first')
    // Read the grant before deleting it, so it can be revoked after the commit. Lock order:
    // the channel row above, then its credential row (src/credentials.ts). A channel with
    // no stored grant (channel_inactive) simply has nothing to revoke; any other failure is
    // logged and recorded after the commit, and never blocks the disconnect. Database faults
    // go on uncaught: PostgreSQL has aborted the transaction, and hiding its error would turn
    // a retryable 503 into a 500. A platform whose adapter is not loaded just loses the credential.
    if (context.adapters.get(channel.platform)?.revoke) {
      try {
        const credential = await readCredential(context, transaction, channelId, true)
        let app: ResolvedProviderApp | null = null
        if (channel.providerAppId) {
          try {
            app = await resolveProviderApp(context, transaction, channel.providerAppId)
          } catch (error) {
            if (sqlStateOf(error) || databaseTroubleOf(error)) throw error
            // A missing app secret (a rotation, a removed app) does not stop revoking the token.
            log('warn', 'provider app for revoke not resolved', { organizationId, channelId, platform: channel.platform, providerAppId: channel.providerAppId, ...errorFields(error) })
          }
        }
        revocations.push({ platform: channel.platform, app, credential })
      } catch (error) {
        if (sqlStateOf(error) || databaseTroubleOf(error)) throw error
        if (!(error instanceof EngineError && error.code === 'channel_inactive')) {
          log('warn', 'channel credential read for revoke failed', { organizationId, channelId, platform: channel.platform, ...errorFields(error) })
          revokeReadFailures.push(channel.platform)
        }
      }
    }
    await transaction.delete(channelCredentials).where(eq(channelCredentials.channelId, channelId))
    // A linked WhatsApp's sealed session is a login too: it goes with the disable, not only with the unlink after the commit,
    // which a stopping engine may never run.
    await transaction.delete(whatsappLinkKeys).where(eq(whatsappLinkKeys.channelId, channelId))
    // Comments and direct messages are third-party personal data; they go with the channel.
    await forgetChannelResponses(transaction, channelId)
    await forgetChannelConversations(transaction, channelId)
    await forgetChannelMentions(transaction, channelId)
    await forgetTelegramChannel(transaction, channelId)
    // So do the older posts kept for their totals: what YouTube gave goes when its authorization does.
    await forgetChannelTotals(transaction, channelId)
    await changeChannelStatus(transaction, channelId, 'disabled', 'disabled', clock(context))
    await recordEvent(transaction, { organizationId, kind: 'channel.disabled', channelId })
    return { disabled: true, linked: channel.kind === 'whatsapp_linked', bot: channel.kind === 'telegram_channel' }
  })
  for (const platform of revokeReadFailures) {
    await recordEvent(context.db, { organizationId, kind: 'channel.revoke_failed', channelId, detail: { platform } }).catch(() => {})
  }
  for (const pending of revocations) {
    const adapter = context.adapters.get(pending.platform)
    try {
      if (!adapter?.revoke) throw new Error(`Platform ${pending.platform} adapter is not loaded`)
      await adapter.revoke(pending.app, pending.credential)
    } catch (error) {
      log('warn', 'channel credential revoke failed', { organizationId, channelId, platform: pending.platform, ...errorFields(error) })
      await recordEvent(context.db, { organizationId, kind: 'channel.revoke_failed', channelId, detail: { platform: pending.platform } }).catch(() => {})
    }
  }
  // A linked WhatsApp is also removed from the account, and its session deleted.
  if (result.linked) await context.whatsappLinks?.unlink(channelId)
  // Nothing more is asked with the bot's token.
  if (result.bot) await context.telegramUpdates?.refresh()
  return { disabled: result.disabled }
}

export const defaultDailyLimit = 10
export const defaultTimeZone = 'Europe/Rome'

export async function setPublishing(context: EngineContext, organizationId: string, paused: boolean, pausedChannelIds: string[], maxPostsPerChannelPerDay?: number, timeZone?: string) {
  return context.db.transaction(async transaction => {
    if (timeZone !== undefined) await assertTimeZone(transaction, timeZone)
    await lockControls(transaction, organizationId)
    if (timeZone !== undefined) await assertZoneMayChange(transaction, organizationId, timeZone)
    const values = { paused, pausedChannelIds: [...new Set(pausedChannelIds)].sort(), updatedAt: clock(context),
      ...(maxPostsPerChannelPerDay === undefined ? {} : { maxPostsPerChannelPerDay }),
      ...(timeZone === undefined ? {} : { timeZone }) }
    await transaction.insert(publishingControls).values({ organizationId, ...values })
      .onConflictDoUpdate({ target: publishingControls.organizationId, set: values })
    await recordEvent(transaction, { organizationId, kind: 'publishing.updated', detail: { paused, pausedChannelIds: values.pausedChannelIds, maxPostsPerChannelPerDay, timeZone } })
    return readPublishing(transaction, organizationId)
  })
}

export async function readPublishing(executor: Executor, organizationId: string) {
  const [row] = await executor.select().from(publishingControls).where(eq(publishingControls.organizationId, organizationId)).limit(1)
  return { paused: row?.paused ?? false, pausedChannelIds: row?.pausedChannelIds ?? [], maxPostsPerChannelPerDay: row?.maxPostsPerChannelPerDay ?? defaultDailyLimit,
    timeZone: row?.timeZone ?? defaultTimeZone }
}

/**
 * PostgreSQL counts the day, so the name must be one that both Node and the
 * database know. Neither list holds UTC offsets, whose sign PostgreSQL would
 * read the other way round.
 */
async function assertTimeZone(executor: Executor, timeZone: string) {
  const refused = () => invalid('invalid_time_zone', 'timeZone must be an IANA time zone name, such as Europe/Rome')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
  } catch {
    throw refused()
  }
  const found = await executor.execute(sql`select 1 from pg_timezone_names where name = ${timeZone}`)
  if (!found.rows.length) throw refused()
}

/**
 * A new zone moves jobs between days, and a claim does not count the daily limit
 * again: the zone stays while a job is unsettled. Needs the tenant lock.
 */
async function assertZoneMayChange(executor: Executor, organizationId: string, timeZone: string) {
  if ((await readPublishing(executor, organizationId)).timeZone === timeZone) return
  const [unsettled] = await executor.select({ id: jobs.id }).from(jobs)
    .where(and(eq(jobs.organizationId, organizationId), inArray(jobs.state, ['queued', 'running', 'uncertain']))).limit(1)
  if (unsettled) throw conflict('time_zone_has_queued_jobs', 'Cancel or settle the queued posts before changing the time zone')
}

/** Serializes pause updates with job claims for one tenant. */
export async function lockControls(executor: Executor, organizationId: string) {
  await executor.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`controls:${organizationId}`}, 0))`)
}

function hashState(state: string) {
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(state)) throw new EngineError(400, 'invalid_state', 'The authorization request expired or was already used')
  return createHash('sha256').update(state).digest('hex')
}
