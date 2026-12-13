import { aiCallOutcomes, type AiCallOutcome } from '../db/schema.js'
import { DraftError, type TokenUsage } from './drafting.js'

// What one decision, drafting or revision call took. It rides on the row the
// answer writes anyway, never on a write of its own: the item's decision and
// draft (`inbound_drafts`) or the revision's `draft.revised` event. So it
// commits with that row, adds no wait and no connection to the answer, and
// erasure removes it with the row. The engine metrics add these figures up
// (docs/api.md#engine-metrics). No prompt, answer or name is kept.

export const aiCallKinds = ['decision', 'draft', 'revision'] as const
export type AiCallKind = typeof aiCallKinds[number]
export { aiCallOutcomes, type AiCallOutcome }

export interface AiCall {
  outcome: AiCallOutcome
  durationMs: number
  errorCode: string | null
  /** USD, as the decision model reported it, also for an answer it could not use; the drafting API reports none. */
  cost: number | null
  /** As the drafting API reported them, for every attempt; null when it reported none, and for decision calls. */
  inputTokens: number | null
  outputTokens: number | null
}

/** The largest value of an `integer` column. */
const maxStoredFigure = 2_147_483_647

/**
 * A count or duration as its row stores it: a whole number from 0 to the
 * column's largest, else null. A figure that cannot be stored never fails the
 * row it rides on, so it never changes the answer.
 */
export function storedFigure(value: number | null | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maxStoredFigure ? value : null
}

/** Milliseconds since `started`, a `performance.now()` reading. */
export const elapsedMs = (started: number) => Math.round(performance.now() - started)

/** Why a drafting call yielded nothing, as the rows keep it. */
export const draftErrorCode = (error: unknown) => error instanceof DraftError ? error.code : 'error'

/** A drafting call that answered, started at `started`. */
export function answeredDraftCall(started: number, usage: TokenUsage | undefined): AiCall {
  return { outcome: 'ok', durationMs: elapsedMs(started), errorCode: null, cost: null, inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null }
}

/** A drafting call that threw, started at `started`, with the tokens its response reported. */
export function failedDraftCall(started: number, error: unknown): AiCall {
  const usage = error instanceof DraftError ? error.usage : undefined
  return { outcome: 'failed', durationMs: elapsedMs(started), errorCode: draftErrorCode(error), cost: null, inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null }
}

/** A revision call as its `draft.revised` event keeps it. */
export function revisionCallDetail(call: AiCall) {
  return { outcome: call.outcome, durationMs: storedFigure(call.durationMs), errorCode: call.errorCode, inputTokens: storedFigure(call.inputTokens),
    outputTokens: storedFigure(call.outputTokens) }
}
