import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { browserPlatforms, channelKinds } from '../db/schema.js'
import { runnerFormats } from '../platforms/formats.js'
import { readKinds, sendKinds, socialRequestSchema, type RunnerResult } from '../platforms/browser/protocol.js'

export const actionStates = ['queued', 'running', 'needs_human', 'succeeded', 'failed', 'uncertain', 'cancelled'] as const
export type ActionState = typeof actionStates[number]

export const actionRequestSchema = z.strictObject({
  // The engine's attempt ID: the same request twice returns the same action.
  actionId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/),
  kind: z.enum(['login', 'publish_post', ...sendKinds, ...readKinds]),
  account: z.strictObject({
    id: z.uuid(),
    platform: z.enum(browserPlatforms),
    handle: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/),
    sealed: z.strictObject({ ephemeralPublicKey: z.base64(), nonce: z.base64(), ciphertext: z.base64() }),
  }),
  // Where to post: the channel's kind and external ID (a LinkedIn Page's company ID, or the handle).
  target: z.strictObject({ kind: z.enum(channelKinds), externalId: z.string().min(1).max(200) }).optional(),
  // A format other than the platform's plain post (X and Threads `thread`, TikTok `photo`). A top-level
  // field on purpose: a runner older than formats refuses the unknown key instead of posting a thread
  // as one post, so the engine must be deployed after the runners (docs/deploy.md).
  format: z.enum(runnerFormats).optional(),
  // What a read or an answer is about. Unknown to runners before these kinds, which refuse the action.
  request: socialRequestSchema.optional(),
  // Checked by the engine for the platform: Pinterest's board, Reddit's subreddit and title. Never the format.
  settings: z.record(z.string().max(100), z.union([z.string().max(2_000), z.number(), z.boolean()])).default({}),
  content: z.string().max(50_000).default(''),
  media: z.array(z.strictObject({ url: z.url({ protocol: /^https$/ }), mimeType: z.enum(['video/mp4', 'image/jpeg', 'image/png']) })).max(35).default([]),
})
export type ActionRequest = z.infer<typeof actionRequestSchema>

export interface Action extends ActionRequest {
  id: string
  state: ActionState
  /** Set just before the step that makes something public; after it, failures are uncertain. */
  visibleAt?: string
  receipt?: { externalId: string, url?: string }
  /** What a read found. Third-party content: dropped from the file half an hour after the action finishes. */
  result?: RunnerResult
  /** The engine gave up on a send that had not become visible: it must not any more. */
  abandoned?: boolean
  error?: { code: string, detail: string }
  takeover?: { reason: string, since: string }
  createdAt: string
  updatedAt: string
}

const finalStates: ActionState[] = ['succeeded', 'failed', 'uncertain', 'cancelled']
/** Finished actions are kept this long so the engine can read their result. */
const retentionMs = 7 * 86_400_000
const resultRetentionMs = 30 * 60_000

/** One action runs at a time: publishing goes first, then a person signing in, then approved answers, then reads. */
function priority(kind: Action['kind']) {
  if (kind === 'publish_post') return 0
  if (kind === 'login') return 1
  return (sendKinds as readonly string[]).includes(kind) ? 2 : 3
}

/**
 * Actions, persisted as one JSON file on the runner's volume. The file is
 * small (one account acts at a time) and rewritten atomically on each change.
 */
export class ActionStore {
  private readonly actions = new Map<string, Action>()

  constructor(private readonly file: string, private readonly now: () => Date = () => new Date()) {
    let saved: Action[] = []
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as Action[]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    for (const action of saved) {
      // A restart interrupted these. Before the visible step nothing happened;
      // after it, only a person or a reconcile can tell.
      if (action.state === 'running' || action.state === 'needs_human') {
        Object.assign(action, action.visibleAt
          ? { state: 'uncertain', error: { code: 'runner_restarted', detail: 'The runner restarted after the visible step' } }
          : { state: 'failed', error: { code: 'runner_restarted', detail: 'The runner restarted before the visible step' } })
        delete action.takeover
      }
      this.actions.set(action.id, action)
    }
    this.save()
  }

  submit(request: ActionRequest): Action {
    const existing = [...this.actions.values()].find(action => action.actionId === request.actionId)
    if (existing) return existing
    const at = this.now().toISOString()
    const action: Action = { ...request, id: randomUUID(), state: 'queued', createdAt: at, updatedAt: at }
    this.actions.set(action.id, action)
    this.save()
    return action
  }

  get(id: string) {
    return this.actions.get(id)
  }

  findByRequest(actionId: string) {
    return [...this.actions.values()].find(action => action.actionId === actionId)
  }

  next() {
    return [...this.actions.values()].filter(action => action.state === 'queued')
      .sort((a, b) => priority(a.kind) - priority(b.kind) || a.createdAt.localeCompare(b.createdAt))[0]
  }

  update(id: string, values: Partial<Pick<Action, 'state' | 'visibleAt' | 'receipt' | 'result' | 'error' | 'takeover'>>) {
    const action = this.actions.get(id)
    if (!action) throw new Error(`Unknown action ${id}`)
    if (finalStates.includes(action.state)) throw new Error(`Action ${id} is already ${action.state}`)
    Object.assign(action, values, { updatedAt: this.now().toISOString() })
    if (values.state && values.state !== 'needs_human') delete action.takeover
    this.save()
    return action
  }

  /**
   * Cancels a queued action. One already started runs to its end, except that
   * a send or a read that has not become visible is marked abandoned: its
   * visible step is then refused, so a `visible: false` answer is final.
   */
  cancel(id: string) {
    const action = this.actions.get(id)
    if (!action) return null
    if (action.state === 'queued') return this.update(id, { state: 'cancelled' })
    if (!finalStates.includes(action.state) && !action.visibleAt && action.kind !== 'publish_post' && action.kind !== 'login') {
      action.abandoned = true
      this.save()
    }
    return action
  }

  /**
   * Drops every action of an account, its sealed login and content with them,
   * for the account's removal. `busy` while one is running or waiting for a
   * person: nothing is dropped, and the engine asks again later.
   */
  forgetAccount(accountId: string): { busy: true } | { busy: false, actions: number } {
    const owned = [...this.actions.values()].filter(action => action.account.id === accountId)
    if (owned.some(action => action.state === 'running' || action.state === 'needs_human')) return { busy: true }
    for (const action of owned) this.actions.delete(action.id)
    if (owned.length) this.save()
    return { busy: false, actions: owned.length }
  }

  private save() {
    const cutoff = this.now().getTime() - retentionMs
    for (const [id, action] of this.actions) {
      if (finalStates.includes(action.state) && Date.parse(action.updatedAt) < cutoff) this.actions.delete(id)
      else if (action.result && Date.parse(action.updatedAt) < this.now().getTime() - resultRetentionMs) delete action.result
    }
    const temporary = `${this.file}.tmp`
    writeFileSync(temporary, JSON.stringify([...this.actions.values()]), { mode: 0o600 })
    renameSync(temporary, this.file)
  }
}

/** The view returned to the engine: never the sealed secret. */
export function actionView(action: Action) {
  return { id: action.id, actionId: action.actionId, kind: action.kind, accountId: action.account.id, state: action.state,
    visible: Boolean(action.visibleAt), receipt: action.receipt, result: action.result, error: action.error, takeover: action.takeover, updatedAt: action.updatedAt }
}
