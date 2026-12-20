import type { ConnectedAccount, PlatformAdapter, PublishInput, PublishOutcome, ReconcileOutcome } from '../src/platforms/types.js'

/**
 * A stand-in for a platform, for the demo only. It calls no network and
 * answers from a script: each publish takes the next scripted outcome, and
 * reconcile answers what the demo set. Everything around it (the HTTP API,
 * the queue, retries, reconcile, webhooks, encryption) is the engine's own
 * code on a real PostgreSQL database.
 */
export class SimulatedPlatform implements PlatformAdapter {
  readonly platform = 'meta' as const
  /** The pages the next connect finds. */
  accounts: ConnectedAccount[] = []
  /** What each publish answers, in order; `published` once the script runs out. */
  script: Array<'published' | 'rate_limited' | 'timeout_after_send'> = []
  /** What a reconcile finds on the "platform". */
  found: ReconcileOutcome = { kind: 'not_found' }
  /** Publishes that reached the point of sending. */
  sent = 0
  /** Minutes the simulated platform asks to wait after a rate limit. */
  retryAfterMinutes = 2
  now: () => Date = () => new Date()

  authorizeUrl(_app: unknown, state: string) { return `https://platform.invalid/oauth?state=${state}` }
  async finishConnect() { return this.accounts }
  limits() { return { maxLength: 2_000, maxMedia: 10 } }
  validateSettings() {}

  async publish(_app: unknown, input: PublishInput): Promise<PublishOutcome> {
    const next = this.script.shift() ?? 'published'
    if (next === 'rate_limited') {
      // Refused before anything was sent: safe to try again, at the time the platform names.
      return { kind: 'failed', retryable: true, code: 'rate_limited', detail: 'Simulated: the platform asked to wait',
        retryAt: new Date(this.now().getTime() + this.retryAfterMinutes * 60_000) }
    }
    // The engine records that the visible request is about to go out.
    await input.beforeVisible?.()
    this.sent++
    if (next === 'timeout_after_send') return { kind: 'uncertain', code: 'timeout', detail: 'Simulated: no answer after the request was sent' }
    return { kind: 'published', externalId: `sim-${this.sent}`, url: `https://platform.invalid/posts/sim-${this.sent}` }
  }

  async reconcile(): Promise<ReconcileOutcome> { return this.found }
}
