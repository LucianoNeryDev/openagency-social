import { randomUUID } from 'node:crypto'
import type { BrowserPlatform, ChannelKind, MessagingPlatform } from '../../db/schema.js'
import { invalid } from '../../errors.js'
import { textLength } from '../../text-length.js'
import { checkFormat, formatOf, formatsOf, runnerFormats, splitThread, threadParts } from '../formats.js'
import { pickOwnReply, normalizeReplyText } from '../reply-match.js'
import {
  BrowserBlocked, type AccountActivityInput, type AccountActivityResult, type BrowserAccountTarget, type ChannelLimits, type ChannelTarget,
  type ConversationMessagesInput, type ConversationsInput, type ConversationsResult, type FindMessageInput, type FindReplyInput, type FindReplyOutcome,
  type MediaInfo, type MessageRules, type PlatformAdapter, type PlatformMessage, type PublishInput, type PublishOutcome, type ReconcileInput,
  type ReconcileOutcome, type ReplyInput, type ReplyOutcome, type ReplyRules, type ResponsesInput, type ResponsesResult, type SendMessageInput,
  type SendMessageOutcome,
} from '../types.js'
import { browserFeatures } from './features.js'
import type { RunnerComment, RunnerMessage, RunnerResult, SocialRequest } from './protocol.js'
import { ownPost, postAddress } from './own-posts.js'
import type { BrowserRules } from './rules.js'
import { RunnerError, type RunnerAction, type RunnerClient } from './runner-client.js'

/** The name a browser channel's replies and messages hold where an OAuth grant would name a permission: nothing grants or refuses it. */
export const browserPermission = 'browser'
/** A read still waiting or running after this long is given up. */
const readWaitMs = 8 * 60_000
/** A send still waiting for the runner after this long is withdrawn, and tried again later. */
const sendWaitMs = 10 * 60_000

type SocialKind = 'read_comments' | 'read_conversations' | 'read_messages' | 'read_activity' | 'reply_comment' | 'send_message'
type Target = { channel: ChannelTarget, browserAccount?: BrowserAccountTarget }

/** Where a reply's parent is on the page: the others show replies to a comment only on the comment's own page. */
const nestedOnThePost: readonly BrowserPlatform[] = ['tiktok', 'reddit', 'linkedin', 'pinterest']
const commentHasPage: readonly BrowserPlatform[] = ['x', 'threads']

/**
 * A platform driven through the browser runner. The runner marks
 * the click that posts; before it every failure is definite, after it a
 * missing confirmation is uncertain. A human takeover keeps the attempt alive
 * through heartbeats for up to `maxWaitMs`.
 */
export class BrowserAdapter implements PlatformAdapter {
  readonly platform: BrowserRules['platform']
  // Present where the site has the feature (./features.ts), as the engine asks an adapter.
  readonly accountActivity?: PlatformAdapter['accountActivity']
  readonly responses?: PlatformAdapter['responses']
  readonly replyRules?: PlatformAdapter['replyRules']
  readonly reply?: PlatformAdapter['reply']
  readonly findReply?: PlatformAdapter['findReply']
  readonly messageRules?: PlatformAdapter['messageRules']
  readonly conversations?: PlatformAdapter['conversations']
  readonly conversationMessages?: PlatformAdapter['conversationMessages']
  readonly sendMessage?: PlatformAdapter['sendMessage']
  readonly findMessage?: PlatformAdapter['findMessage']

  constructor(private readonly runner: RunnerClient, private readonly rules: BrowserRules,
    private readonly options: { pollMs?: number, maxWaitMs?: number, readWaitMs?: number, sendWaitMs?: number } = {}) {
    this.platform = rules.platform
    const features = browserFeatures[rules.platform]
    const has = (kind: ChannelKind) => rules.kinds.includes(kind)
    this.accountActivity = (_app, input) => this.readActivity(input)
    if (features.comments) {
      const reply: ReplyRules = { permission: browserPermission, maxLength: features.comments.maxLength, exactTarget: true,
        ...(rules.limits.lengthUnit ? { lengthUnit: rules.limits.lengthUnit } : {}) }
      this.responses = (_app, input) => this.readComments(input)
      this.replyRules = kind => has(kind) ? reply : null
      this.reply = (_app, input) => this.sendReply(input)
      this.findReply = (_app, input) => this.lookForReply(input)
    }
    if (features.messages) {
      const message: MessageRules = { platform: rules.platform as MessagingPlatform, permission: browserPermission, maxLength: features.messages.maxLength,
        unit: 'characters', inbound: 'browser', window: false }
      this.messageRules = kind => has(kind) ? message : null
      this.conversations = (_app, input) => this.readConversations(input)
      this.conversationMessages = (_app, input) => this.readMessages(input)
      this.sendMessage = (_app, input) => this.send(input)
      this.findMessage = (_app, input) => this.lookForMessage(input)
    }
  }

  authorizeUrl(): string {
    throw invalid('unsupported_channel', `${this.rules.label} accounts are added through the vault, not OAuth`)
  }

  async finishConnect(): Promise<never> {
    throw invalid('unsupported_channel', `${this.rules.label} accounts are added through the vault, not OAuth`)
  }

  limits(kind: ChannelKind = this.rules.kinds[0]!): ChannelLimits {
    return { ...this.rules.limits, ...formatsOf(kind) }
  }

  validateSettings(kind: ChannelKind, settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
    if (!this.rules.kinds.includes(kind)) throw invalid('unsupported_channel', `Wrong channel kind for ${this.rules.label}`)
    checkFormat(kind, settings)
    const parsed = this.rules.settings.safeParse(settings)
    if (!parsed.success) {
      const fields = parsed.error.issues.map(issue => issue.path.join('.')).filter(Boolean)
      throw invalid('invalid_settings', fields.length ? `Invalid ${this.rules.label} settings: ${[...new Set(fields)].join(', ')}` : `${this.rules.label} takes no channel settings`)
    }
    this.rules.media(media, parsed.data)
    if (formatOf(settings) === 'thread' && content !== undefined) this.checkThread(content)
  }

  /**
   * A thread (`format: thread`) is the content split on lines that hold only
   * `---`: 2 to 25 posts, each within the platform's length. Media go with
   * the first post.
   */
  private checkThread(content: string) {
    const parts = splitThread(content)
    if (parts.length < threadParts.min || parts.length > threadParts.max) {
      throw invalid('invalid_thread', `A ${this.rules.label} thread has ${threadParts.min} to ${threadParts.max} posts, separated by lines holding only ---`,
        { parts: parts.length })
    }
    const unit = this.rules.limits.lengthUnit ?? 'characters'
    parts.forEach((part, index) => {
      const length = textLength(part, unit)
      if (length > this.rules.limits.maxLength) {
        throw invalid('content_too_long', `Post ${index + 1} of the thread is too long for ${this.rules.label}`,
          { part: index + 1, length, maxLength: this.rules.limits.maxLength, lengthUnit: unit })
      }
    })
  }

  async publish(_app: unknown, input: PublishInput): Promise<PublishOutcome> {
    const account = input.browserAccount
    if (!account) return { kind: 'failed', retryable: false, code: 'missing_account', detail: 'No browser account on this channel' }
    const media = input.media.map(file => ({ url: file.publicUrl, mimeType: file.mimeType }))
    if (media.some(file => !file.url)) return { kind: 'failed', retryable: false, code: 'public_media_unavailable', detail: 'PUBLIC_MEDIA_URL is not configured' }
    const settings = this.rules.settings.safeParse(input.settings)
    if (!settings.success) return { kind: 'failed', retryable: false, code: 'invalid_settings', detail: `Invalid ${this.rules.label} settings` }

    // The format goes as the action's own field, and only when it is not a plain post: a runner too
    // old to know it refuses the request (runner_rejected) rather than posting a thread as one post.
    const { format, ...rest } = settings.data
    const runnerFormat = runnerFormats.find(known => known === format)

    let action: RunnerAction
    // Once submitted, the runner may click post at any time.
    await input.beforeVisible?.()
    try {
      action = await this.runner.submit({
        actionId: input.attemptId, kind: 'publish_post', content: input.content, media, ...(runnerFormat ? { format: runnerFormat } : {}),
        target: { kind: input.channel.kind, externalId: input.channel.externalId }, settings: rest,
        account: { id: account.id, platform: this.platform, handle: account.handle, sealed: {
          ephemeralPublicKey: account.sealed.ephemeralPublicKey.toString('base64'),
          nonce: account.sealed.nonce.toString('base64'), ciphertext: account.sealed.ciphertext.toString('base64') } },
      })
    } catch (error) {
      // A lost submission may be queued on the runner, so it is never resent blindly.
      if (error instanceof RunnerError && error.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'runner_unreachable', detail: error.message }
      if (error instanceof RunnerError && error.kind === 'rejected') return { kind: 'failed', retryable: false, code: 'runner_rejected', detail: error.message }
      return { kind: 'uncertain', code: 'runner_lost', detail: error instanceof Error ? error.message : 'Runner submission lost' }
    }

    const deadline = Date.now() + (this.options.maxWaitMs ?? 2 * 60 * 60_000)
    while (!['succeeded', 'failed', 'uncertain', 'cancelled'].includes(action.state)) {
      if (Date.now() > deadline) return { kind: 'uncertain', code: 'runner_timeout', detail: `Runner action ${action.id} still ${action.state}` }
      await input.heartbeat?.()
      await new Promise(resolve => setTimeout(resolve, this.options.pollMs ?? 5_000))
      try {
        action = await this.runner.get(action.id)
      } catch {
        // Keep waiting; the runner holds the outcome.
      }
    }
    return outcome(action)
  }

  async reconcile(_app: unknown, input: ReconcileInput): Promise<ReconcileOutcome> {
    const action = await this.runner.find(input.attemptId)
    if (!action) return { kind: 'not_found' }
    const settled = outcome(action)
    if (settled.kind === 'published') return { kind: 'published', externalId: settled.externalId, ...(settled.url ? { url: settled.url } : {}) }
    if (settled.kind === 'failed') return { kind: 'not_found' }
    return { kind: 'ambiguous', detail: `Runner action ${action.id} is ${action.state}${action.error ? ` (${action.error.code})` : ''}` }
  }

  private action(input: Target, account: BrowserAccountTarget, actionId: string, kind: SocialKind, request: SocialRequest, content = '') {
    return { actionId, kind, content, media: [], request, target: { kind: input.channel.kind, externalId: input.channel.externalId },
      account: { id: account.id, platform: this.platform, handle: account.handle, sealed: {
        ephemeralPublicKey: account.sealed.ephemeralPublicKey.toString('base64'),
        nonce: account.sealed.nonce.toString('base64'), ciphertext: account.sealed.ciphertext.toString('base64') } } }
  }

  private pause() {
    return new Promise(resolve => setTimeout(resolve, this.options.pollMs ?? 2_000))
  }

  /** One read on the runner: its result, or `BrowserBlocked` with why not. */
  private async read<Kind extends RunnerResult['kind']>(input: Target, kind: SocialKind, expected: Kind, request: SocialRequest = {}):
  Promise<Extract<RunnerResult, { kind: Kind }>> {
    const account = input.browserAccount
    if (!account) throw new BrowserBlocked('missing_account', 'No browser account on this channel')
    const wait = this.options.readWaitMs ?? readWaitMs
    let action: RunnerAction
    try {
      action = await this.runner.submit(this.action(input, account, `read-${randomUUID()}`, kind,
        { ...request, notAfter: new Date(Date.now() + wait).toISOString() }))
    } catch (error) {
      if (!(error instanceof RunnerError)) throw error
      // A runner older than these actions refuses them.
      throw new BrowserBlocked(error.kind === 'rejected' ? 'runner_outdated' : 'runner_unreachable', error.message)
    }
    const deadline = Date.now() + wait
    while (!finished(action)) {
      if (Date.now() > deadline) {
        await this.runner.cancel(action.id).catch(() => undefined)
        throw new BrowserBlocked('runner_busy', `Runner action ${action.id} still ${action.state}`)
      }
      await this.pause()
      action = await this.runner.get(action.id).catch(() => action)
    }
    if (action.state !== 'succeeded') throw new BrowserBlocked(failureCode(action), action.error?.detail ?? action.state)
    if (action.result?.kind !== expected) throw new BrowserBlocked('runner_lost', 'The runner no longer holds what it read')
    return action.result as Extract<RunnerResult, { kind: Kind }>
  }

  private async readComments(input: ResponsesInput): Promise<ResponsesResult> {
    if (input.externalId.startsWith('runner:')) return { kind: 'unavailable', reason: 'The post\'s address on the site is not known.' }
    const { comments } = await this.read(input, 'read_comments', 'comments', { postId: input.externalId })
    const now = new Date()
    return { kind: 'ok', responses: comments.map(comment => ({
      externalId: comment.id, parentExternalId: comment.parentId, authorName: comment.authorName, authorHandle: comment.authorHandle, text: comment.text,
      likeCount: comment.likes, replyCount: null, publishedAt: comment.at ? new Date(comment.at) : now, url: null, fromChannel: comment.fromAccount,
    })) }
  }

  private async readActivity(input: AccountActivityInput): Promise<AccountActivityResult> {
    const { profile, posts } = await this.read(input, 'read_activity', 'activity')
    return {
      profile: { name: profile.name, username: input.browserAccount!.handle, description: profile.description, website: null, category: null, pictureUrl: null },
      // The account's page also lists what it reposted: those are other people's posts.
      posts: posts.filter(post => ownPost(this.platform, input.browserAccount!.handle, post.url)).map(post => {
        // Dated by its ID only where its address proves whose it is: an undated post is never taken for one made elsewhere.
        const address = postAddress(this.platform)
        const at = post.at ? Date.parse(post.at) : address?.owner ? address.writtenAt(post.id) : null
        return { externalId: post.id, type: 'other', text: post.text, url: post.url, publishedAt: at === null ? null : new Date(at) }
      }),
    }
  }

  private async readConversations(input: ConversationsInput): Promise<ConversationsResult> {
    const { conversations } = await this.read(input, 'read_conversations', 'conversations')
    return { kind: 'ok', conversations: conversations.map(conversation => ({
      externalId: conversation.id, updatedAt: new Date(conversation.at ?? 0),
      participant: { externalId: conversation.id, name: conversation.name, username: conversation.username },
      preview: conversation.preview, unread: conversation.unread,
    })) }
  }

  /** Newest first, as the other adapters give them. A message the site shows without an ID has an empty one. */
  private async readMessages(input: ConversationMessagesInput): Promise<PlatformMessage[]> {
    const { messages } = await this.read(input, 'read_messages', 'messages', { conversationId: input.conversationExternalId })
    const now = new Date()
    return messages.map(message => ({
      externalId: message.id ?? '', fromChannel: message.fromAccount, text: message.text, attachments: message.attachments,
      sentAt: message.at ? new Date(message.at) : now, ...(message.at ? {} : { untimed: true }),
    })).reverse()
  }

  private sendReply(input: ReplyInput): Promise<ReplyOutcome> {
    return this.sendOnce(input, `reply-${input.attemptId}`, 'reply_comment', { postId: input.postExternalId, commentId: input.targetExternalId })
  }

  private send(input: SendMessageInput): Promise<SendMessageOutcome> {
    return this.sendOnce(input, `message-${input.attemptId}`, 'send_message', { conversationId: input.conversationExternalId! })
  }

  /**
   * One approved answer: the runner types it at most once (it deduplicates on
   * the try's ID). `failed` only when the runner says nothing was made visible;
   * anything it cannot say is `uncertain`, and never sent again.
   */
  private async sendOnce(input: (ReplyInput | SendMessageInput) & Target, actionId: string, kind: 'reply_comment' | 'send_message', request: SocialRequest): Promise<ReplyOutcome> {
    const account = input.browserAccount
    if (!account || !input.attemptId) return { kind: 'failed', retryable: false, code: 'missing_account', detail: 'No browser account on this channel' }
    const left = input.deadlineInMs?.() ?? sendWaitMs
    if (left <= 0) return { kind: 'failed', retryable: false, code: 'too_late', detail: 'The deadline passed before the send' }
    let action: RunnerAction
    try {
      action = await this.runner.submit(this.action(input, account, actionId, kind, { ...request, notAfter: new Date(Date.now() + left).toISOString() }, input.text))
    } catch (error) {
      if (!(error instanceof RunnerError)) throw error
      if (error.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'runner_unreachable', detail: error.message }
      if (error.kind === 'rejected') return { kind: 'failed', retryable: false, code: 'runner_outdated', detail: error.message }
      return { kind: 'uncertain', code: 'runner_lost', detail: error.message }
    }
    const patience = Date.now() + Math.min(this.options.sendWaitMs ?? sendWaitMs, left)
    let withdrawn = false
    while (!finished(action)) {
      if (Date.now() > patience && !action.visible && !withdrawn) {
        // Once the runner confirms it is not visible, it can no longer become so.
        const cancelled = await this.runner.cancel(action.id).catch(() => null)
        withdrawn = true
        if (!cancelled) continue
        action = cancelled
        if (!finished(action) && !action.visible) return { kind: 'failed', retryable: true, code: 'runner_busy', detail: 'The runner did not get to it in time' }
        continue
      }
      // Well past any script: the outcome is the reconciliation's to find.
      if (Date.now() > patience + 2 * sendWaitMs) return { kind: 'uncertain', code: 'runner_timeout', detail: `Runner action ${action.id} still ${action.state}` }
      await input.heartbeat?.()
      await this.pause()
      action = await this.runner.get(action.id).catch(() => action)
    }
    if (action.state === 'succeeded') {
      return { kind: 'sent', externalId: action.receipt?.externalId ?? `sent:${actionId}`, ...(action.receipt?.url ? { url: action.receipt.url } : {}) }
    }
    const code = action.state === 'cancelled' ? 'runner_busy' : failureCode(action)
    const detail = `${code}: ${action.error?.detail ?? ''}`.slice(0, 500)
    if (action.state === 'uncertain') return { kind: 'uncertain', code, detail }
    return { kind: 'failed', retryable: ['runner_busy', 'runner_restarted'].includes(code), code, detail }
  }

  /** What the runner's own record says of the last try; null when only the site can tell. */
  private async record(actionId: string, exclude: string[]): Promise<FindReplyOutcome | null> {
    let action = await this.runner.find(actionId)
    if (!action) return null
    if (action.state === 'queued') action = await this.runner.cancel(action.id)
    if (!finished(action)) throw new BrowserBlocked('runner_busy', `Runner action ${action.id} is still ${action.state}`)
    if (action.state === 'failed' || action.state === 'cancelled') return { kind: 'not_found' }
    const id = action.receipt?.externalId
    if (action.state === 'succeeded' && id && !exclude.includes(id)) return { kind: 'found', externalId: id, ...(action.receipt?.url ? { url: action.receipt.url } : {}) }
    return null
  }

  private async lookForReply(input: FindReplyInput): Promise<FindReplyOutcome> {
    const known = input.attemptId ? await this.record(`reply-${input.attemptId}`, input.excludeExternalIds) : null
    if (known) return known
    const target = input.targetExternalId
    // X and Threads show a comment's replies on the comment's own page; a made-up ID has none.
    const ownPage = commentHasPage.includes(this.platform) && !target.startsWith('h_')
    const { comments } = await this.read(input, 'read_comments', 'comments', { postId: ownPage ? target : input.postExternalId })
    const parent = comments.find(comment => comment.id === target)?.parentId
    const under = (comment: RunnerComment) => !nestedOnThePost.includes(this.platform) || comment.parentId === target
      // LinkedIn has two levels: an answer to a reply lands beside it.
      || (this.platform === 'linkedin' && Boolean(parent) && comment.parentId === parent)
    const others = comments.filter(comment => comment.id !== target)
    const pick = (mine: (comment: RunnerComment) => boolean) => pickOwnReply(others.map(comment => ({
      id: comment.id, text: comment.text, createdAt: comment.at ? Date.parse(comment.at) : null, own: comment.fromAccount && mine(comment),
    })), input)
    const found = pick(under)
    // Pinterest's page may show replies flat: the same words elsewhere prove neither that it was sent nor that it was not.
    if (this.platform === 'pinterest' && found.kind === 'not_found' && pick(() => true).kind !== 'not_found') {
      return { kind: 'ambiguous', detail: 'The account wrote these words on the post, not visibly under this comment' }
    }
    return found
  }

  private async lookForMessage(input: FindMessageInput): Promise<FindReplyOutcome> {
    const known = input.attemptId ? await this.record(`message-${input.attemptId}`, input.excludeExternalIds) : null
    if (known) return known
    const { messages } = await this.read(input, 'read_messages', 'messages', { conversationId: input.conversationExternalId })
    const text = normalizeReplyText(input.text)
    const same = messages.filter((message: RunnerMessage) => message.fromAccount && normalizeReplyText(message.text) === text
      && !(message.id && input.excludeExternalIds.includes(message.id)))
    const dated = same.filter(message => message.id && message.at && Date.parse(message.at) >= input.since.getTime())
    if (dated.length === 1 && same.every(message => message.at)) return { kind: 'found', externalId: dated[0]!.id! }
    if (same.some(message => !message.at || !message.id) || dated.length > 1) {
      return { kind: 'ambiguous', detail: 'The conversation shows the text, without saying enough to tell whether it is this send' }
    }
    return { kind: 'not_found' }
  }
}

/**
 * Why an action ended. A runner whose browser would not open for the account
 * says only `script_error`: Playwright's own words tell it apart from a page
 * that did not go as the script expects.
 */
function failureCode(action: RunnerAction) {
  const { code, detail } = action.error ?? {}
  return action.state === 'failed' && code === 'script_error' && detail?.startsWith('browserType.launchPersistentContext:') ? 'browser_failed' : code ?? action.state
}

const finished = (action: RunnerAction) => ['succeeded', 'failed', 'uncertain', 'cancelled'].includes(action.state)

function outcome(action: RunnerAction): PublishOutcome {
  if (action.state === 'succeeded') {
    // Without a scraped ID the runner's action ID is the receipt; reconcile can read it again.
    return { kind: 'published', externalId: action.receipt?.externalId ?? `runner:${action.id}`, ...(action.receipt?.url ? { url: action.receipt.url } : {}) }
  }
  const code = failureCode(action)
  const detail = `${code}: ${action.error?.detail ?? ''}`.slice(0, 500)
  if (action.state === 'failed' || action.state === 'cancelled') {
    // All stop before anything reaches the platform, and may pass: a restart, the media not reaching the runner (a network blip on the runner host), a browser that did not open.
    return { kind: 'failed', retryable: ['runner_restarted', 'media_download_failed', 'browser_failed'].includes(code), code, detail }
  }
  return { kind: 'uncertain', code: action.error?.code ?? 'runner_uncertain', detail }
}
