import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { clock, type EngineContext } from '../context.js'
import type { Executor } from '../db/client.js'
import { channels, directMessages, inboundDrafts, outgoingMessages, postResponses, replies, type AnsweringSettings, type DraftKind, type ReceivedAtSource } from '../db/schema.js'
import { queueControlEvent } from '../control-events.js'
import { riskClears, type RiskAssessment } from './decision.js'
import { conflict } from '../errors.js'
import { lockAnswering, minAutoDelaySeconds, readAnswering, type StoredAnswering } from './settings.js'
import { brandLinkAllowlist, foreignLinkHosts } from './links.js'
import { learnedAnswerUnchanged } from './learning.js'

// The dashboard's view of engine drafts: the outbox it pulls, and the
// guards an automatic send of a draft must pass. The guards trust the
// engine's own records, never the dashboard's word alone.

type DraftRow = typeof inboundDrafts.$inferSelect

export interface DraftView {
  id: string
  organizationId: string
  kind: DraftKind
  channelId: string
  /** The conversation (DMs) or the stored comment (comments); the other is null. */
  conversationId: string | null
  responseId: string | null
  /** The post (job) of a comment; null for a DM. */
  jobId: string | null
  /** The platform ID of the DM or comment answered (for a comment, the `parentExternalId` of its reply). */
  inboundExternalId: string
  decision: {
    outcome: DraftRow['outcome']
    reason: string
    model: string | null
    probabilities: DraftRow['probabilities']
    confidence: number | null
    /** Null when the risk was not asked, the call failed, or the item was decided before risk existed. */
    risk: RiskAssessment | null
    /** Null for items decided before risk existed. */
    riskThreshold: number | null
    caseId: string | null
    /** The learned answer behind a `learned_answer` decision (also kept when the risk or a flag sent it to a person), and the item's similarity to it. */
    learnedAnswerId: string | null
    learnedSimilarity: number | null
    decisionThreshold: number
    noneThreshold: number
    cost: number | null
    errorCode: string | null
    settingsVersion: number
  }
  /** `foreignLinkHosts`: the hosts of its links that are not the brand's (`guard_foreign_link`); null for drafts made before the check existed. */
  draft: { text: string, digest: string, model: string | null, language: string | null, flags: string[], foreignLinkHosts: string[] | null } | null
  /** Why drafting failed, when it did; the item still goes to a person. */
  draftErrorCode: string | null
  superseded: boolean
  supersededBy: string | null
  /** Older drafts of the same conversation this one superseded. */
  supersedes: string[]
  /** When the answered DM or comment arrived (`receivedAtSource`: the platform's own time, or when the engine first read it); null for drafts made before it was kept. */
  receivedAt: string | null
  receivedAtSource: ReceivedAtSource | null
  createdAt: string
}

function riskOf(row: DraftRow): RiskAssessment | null {
  if (row.riskLevel === null || row.riskScore === null || row.riskProbabilities === null || row.riskConfidence === null) return null
  return { level: row.riskLevel, score: row.riskScore, probabilities: row.riskProbabilities, confidence: row.riskConfidence }
}

export function draftView(row: DraftRow, extra: { jobId: string | null, supersedes: string[] }): DraftView {
  return {
    id: row.id, organizationId: row.organizationId, kind: row.kind, channelId: row.channelId, conversationId: row.conversationId,
    responseId: row.responseId, jobId: extra.jobId, inboundExternalId: row.inboundExternalId,
    decision: { outcome: row.outcome, reason: row.reason, model: row.decisionModel, probabilities: row.probabilities, confidence: row.confidence,
      risk: riskOf(row), riskThreshold: row.riskThreshold, caseId: row.caseId, learnedAnswerId: row.learnedAnswerId, learnedSimilarity: row.learnedSimilarity,
      decisionThreshold: row.decisionThreshold, noneThreshold: row.noneThreshold, cost: row.cost, errorCode: row.errorCode,
      settingsVersion: row.settingsVersion },
    draft: row.draftText && row.draftDigest
      ? { text: row.draftText, digest: row.draftDigest, model: row.draftModel, language: row.draftLanguage, flags: row.draftFlags,
        foreignLinkHosts: row.foreignLinkHosts } : null,
    draftErrorCode: row.draftErrorCode, superseded: row.supersededBy !== null, supersededBy: row.supersededBy, supersedes: extra.supersedes,
    receivedAt: row.receivedAt?.toISOString() ?? null, receivedAtSource: row.receivedAtSource, createdAt: row.createdAt.toISOString(),
  }
}

/**
 * Drafts the dashboard has not acknowledged, oldest first, across tenants.
 * A draft superseded after it was acknowledged comes back once more.
 */
export async function listDraftOutbox(context: EngineContext, limit: number) {
  const rows = await context.db.select({ draft: inboundDrafts, jobId: postResponses.jobId }).from(inboundDrafts)
    .leftJoin(postResponses, eq(postResponses.id, inboundDrafts.responseId))
    .where(eq(inboundDrafts.outboxPending, true)).orderBy(asc(inboundDrafts.outboxAt), asc(inboundDrafts.id)).limit(limit)
  const ids = rows.map(row => row.draft.id)
  const older = ids.length ? await context.db.select({ id: inboundDrafts.id, by: inboundDrafts.supersededBy }).from(inboundDrafts)
    .where(inArray(inboundDrafts.supersededBy, ids)) : []
  return { items: rows.map(row => draftView(row.draft, { jobId: row.jobId, supersedes: older.filter(value => value.by === row.draft.id).map(value => value.id) })) }
}

/** The dashboard has stored these drafts; unknown IDs are ignored. */
export async function ackDraftOutbox(context: EngineContext, ids: string[]) {
  const now = clock(context)
  const acked = await context.db.update(inboundDrafts).set({ outboxPending: false, deliveredAt: sql`coalesce(${inboundDrafts.deliveredAt}, ${now})` })
    .where(inArray(inboundDrafts.id, ids)).returning({ id: inboundDrafts.id })
  return { acknowledged: acked.length }
}

/** Guards of an automatic send, in the order they are checked. */
export const automationGuards = ['guard_draft', 'guard_person', 'guard_decision', 'guard_settings', 'guard_foreign_link', 'guard_revision', 'guard_digest', 'guard_superseded',
  'guard_delay', 'guard_used'] as const

/** `approvedVia` and `draftId` of a reply or message submission. `person` (or absent) needs no draft and keeps the old behaviour. */
export const approvalFields = {
  approvedVia: z.enum(['person', 'automation']).optional(),
  draftId: z.uuid().optional(),
}
export const approvalRefinement = (value: { approvedVia?: 'person' | 'automation' | undefined, draftId?: string | undefined }) =>
  (value.approvedVia === 'automation') === (value.draftId !== undefined)
export const approvalRefinementMessage = { message: 'draftId is required with approvedVia "automation", and only with it', path: ['draftId'] }

export type AutomationTarget =
  | { kind: 'message', conversationId: string }
  | { kind: 'comment', jobId: string, parentExternalId: string }

/**
 * Refuses an automatic send (`409 guard_<name>`) unless the engine's own
 * records allow it: the draft is the tenant's, of this kind and target; its
 * decision is `auto` with a stored risk score strictly below the risk
 * threshold stored with it and below the tenant's current one; the tenant's current settings have automatic sending
 * and the kind on; every link in the draft is the brand's as the current settings say (`guard_foreign_link`, with the
 * refused `hosts` in the detail); the submission is revision 1 with the draft's digest
 * (unedited); a draft from a learned answer has learning on and the answer
 * unchanged since; the draft is not superseded; `sendAt` is at least the delay
 * (never under 60 s) after the draft; and no automatic send used it yet.
 * Runs in the submission's transaction, under the settings lock.
 */
export async function checkAutomation(executor: Executor, organizationId: string, input: { draftId: string, revision: number, digest: string, sendAt: Date }
  & AutomationTarget) {
  await lockAnswering(executor, organizationId)
  const [draft] = await executor.select().from(inboundDrafts)
    .where(and(eq(inboundDrafts.id, input.draftId), eq(inboundDrafts.organizationId, organizationId))).for('update').limit(1)
  const refuse = (code: typeof automationGuards[number], message: string) => conflict(code, message)
  if (!draft || draft.kind !== input.kind) throw refuse('guard_draft', 'No such engine draft for this kind of answer')
  if (input.kind === 'message' && draft.conversationId !== input.conversationId) throw refuse('guard_draft', 'The draft answers another conversation')
  if (input.kind === 'comment') {
    const [response] = draft.responseId ? await executor.select({ jobId: postResponses.jobId, externalId: postResponses.externalId }).from(postResponses)
      .where(eq(postResponses.id, draft.responseId)).limit(1) : []
    if (!response || response.jobId !== input.jobId || response.externalId !== input.parentExternalId) throw refuse('guard_draft', 'The draft answers another comment')
  }
  const state = await automationState(executor, organizationId, draft, input.kind)
  if (state.refusal) throw conflict(state.refusal.code, state.refusal.message, state.refusal.hosts ? { hosts: state.refusal.hosts } : undefined)
  const { settings } = state
  if (input.revision !== 1) throw refuse('guard_revision', 'Only the unedited first revision of an engine draft is sent automatically')
  if (!draft.draftDigest || draft.draftDigest !== input.digest) throw refuse('guard_digest', 'The text is not the engine\'s draft')
  if (draft.supersededBy) throw refuse('guard_superseded', 'A newer draft superseded this one')
  const delayMs = Math.max(minAutoDelaySeconds, settings.delaySeconds) * 1000
  if (input.sendAt.getTime() < draft.createdAt.getTime() + delayMs) throw refuse('guard_delay', `sendAt must be at least ${delayMs / 1000} s after the draft`)
  const table = input.kind === 'message' ? outgoingMessages : replies
  const [used] = await executor.select({ id: table.id }).from(table).where(eq(table.draftId, input.draftId)).limit(1)
  if (used) throw refuse('guard_used', 'This draft was already submitted for an automatic send')
}

type StateGuard = Extract<typeof automationGuards[number], 'guard_person' | 'guard_decision' | 'guard_settings' | 'guard_foreign_link' | 'guard_superseded'>
type StateRefusal = { code: StateGuard, message: string, hosts?: string[] }

/**
 * The guards of an automatic send that depend on what can change after the
 * submission: the decision against the tenant's current risk threshold, a
 * learned answer with learning still on and the answer unchanged, the
 * settings with automatic answering and the kind on, and the draft's links
 * against the brand's current allowlist. Gives the settings when they pass.
 * A comment reply on a YouTube channel is never sent automatically (E221,
 * R125): its replies go out only after a person approves them.
 */
async function automationState(executor: Executor, organizationId: string, draft: DraftRow, kind: 'message' | 'comment'):
  Promise<{ refusal: StateRefusal } | { refusal: null, settings: AnsweringSettings }> {
  const refuse = (code: StateGuard, message: string, hosts?: string[]) => ({ refusal: { code, message, ...hosts ? { hosts } : {} } })
  if (kind === 'comment') {
    const [channel] = await executor.select({ platform: channels.platform }).from(channels).where(eq(channels.id, draft.channelId)).limit(1)
    if (channel?.platform === 'youtube') return refuse('guard_person', 'A YouTube reply goes out only after a person approves it')
  }
  if (draft.outcome !== 'auto') return refuse('guard_decision', 'The engine did not clear this item for an automatic answer')
  const stored = await readAnswering(executor, organizationId)
  const settings = stored?.settings
  // The stored risk, against the threshold stored with it (or today's, when lower): a decision without both never goes out unseen.
  const threshold = draft.riskThreshold === null ? null : Math.min(draft.riskThreshold, settings?.riskThreshold ?? draft.riskThreshold)
  if (!riskClears(draft.riskScore, threshold)) return refuse('guard_decision', 'The item\'s stored risk does not allow an automatic answer')
  // A learned answer clears only while learning is on and the answer stands as it was when the draft was made from it.
  if (draft.learnedAnswerId && (!settings?.learning || !await learnedAnswerUnchanged(executor, draft.learnedAnswerId, draft.createdAt))) {
    return refuse('guard_decision', 'The learned answer behind this draft was changed or forgotten, or learning is off')
  }
  if (!settings?.enabled || !settings.drafts || !settings.kinds[kind === 'message' ? 'messages' : 'comments']) {
    return refuse('guard_settings', 'Automatic answering is off for this tenant or this kind')
  }
  if (draft.responseId && await commentHidden(executor, draft.responseId)) return refuse('guard_superseded', 'A person hid the comment')
  if (kind === 'message' && await changedSince(executor, draft)) return refuse('guard_superseded', 'The person edited or deleted the message')
  if (kind === 'message' && await answeredOnPhone(executor, draft)) return refuse('guard_superseded', 'A person already answered from the phone')
  const hosts = draft.draftText ? await draftForeignLinks(executor, draft, stored!) : []
  if (hosts.length) return refuse('guard_foreign_link', `The draft links to hosts that are not the brand's: ${hosts.join(', ')}`, hosts)
  return { refusal: null, settings }
}

/** Whether a person hid the drafted comment since. */
async function commentHidden(executor: Executor, responseId: string) {
  const [row] = await executor.select({ hiddenAt: postResponses.hiddenAt }).from(postResponses).where(eq(postResponses.id, responseId)).limit(1)
  return Boolean(row?.hiddenAt)
}

/** Whether the drafted message was edited or deleted since the draft was made. */
async function changedSince(executor: Executor, draft: DraftRow) {
  if (!draft.conversationId) return false
  const [row] = await executor.select({ editedAt: directMessages.editedAt, deletedAt: directMessages.deletedAt }).from(directMessages)
    .where(and(eq(directMessages.conversationId, draft.conversationId), eq(directMessages.externalId, draft.inboundExternalId))).limit(1)
  return Boolean(row?.deletedAt || (row?.editedAt && row.editedAt >= draft.createdAt))
}

/**
 * Whether a person answered the drafted message from a linked WhatsApp's own
 * phone, or in Telegram's app for the channel: an outgoing message after it that the engine did not send.
 */
async function answeredOnPhone(executor: Executor, draft: DraftRow) {
  if (!draft.conversationId) return false
  const result = await executor.execute(sql`select 1 from ${directMessages} inbound
    join ${channels} channel on channel.id = inbound.channel_id and channel.kind in ('whatsapp_linked', 'telegram_channel')
    join ${directMessages} answer on answer.conversation_id = inbound.conversation_id and answer.direction = 'out' and answer.sent_at > inbound.sent_at
    where inbound.conversation_id = ${draft.conversationId} and inbound.external_id = ${draft.inboundExternalId}
      and not exists (select 1 from ${outgoingMessages} engine where engine.channel_id = answer.channel_id and engine.platform_message_id = answer.external_id)
    limit 1`)
  return result.rows.length > 0
}

/** The hosts of a draft's links that are not the brand's, under the tenant's current settings and context and its channel's platform. */
async function draftForeignLinks(executor: Executor, draft: DraftRow, stored: StoredAnswering) {
  const [channel] = await executor.select({ platform: channels.platform }).from(channels).where(eq(channels.id, draft.channelId)).limit(1)
  return foreignLinkHosts(draft.draftText ?? '', brandLinkAllowlist(stored.settings, stored.context, channel?.platform ?? null))
}

/**
 * The guards of an automatic send again, when the worker claims it: what a
 * person may have changed since the submission (settings switched off, a
 * lower risk threshold, learning off, the learned answer changed or
 * forgotten, a domain taken off the allowlist, the draft gone or
 * superseded). Takes the settings lock, so a settings change either lands
 * before the claim or waits for its commit. Returns the refusing guard, or
 * null when the send may go out. A link refusal with other hosts than the
 * draft recorded stores them on the draft and puts it back in the outbox,
 * so the control plane shows what was refused.
 */
export async function recheckAutomation(executor: Executor, organizationId: string, draftId: string | null, kind: 'message' | 'comment', now: Date):
  Promise<typeof automationGuards[number] | null> {
  await lockAnswering(executor, organizationId)
  const [draft] = draftId ? await executor.select().from(inboundDrafts)
    .where(and(eq(inboundDrafts.id, draftId), eq(inboundDrafts.organizationId, organizationId))).limit(1) : []
  if (!draft || draft.kind !== kind) return 'guard_draft'
  if (draft.supersededBy) return 'guard_superseded'
  const { refusal } = await automationState(executor, organizationId, draft, kind)
  if (refusal?.hosts && (draft.foreignLinkHosts ?? []).join('\n') !== refusal.hosts.join('\n')) {
    await executor.update(inboundDrafts).set({ foreignLinkHosts: refusal.hosts, outboxPending: true, outboxAt: now }).where(eq(inboundDrafts.id, draft.id))
    await queueControlEvent(executor, 'drafts.available', organizationId, now)
  }
  return refusal?.code ?? null
}
