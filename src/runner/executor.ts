import { openSecret } from '../crypto/sealed.js'
import { readKinds, sendKinds, type RunnerResult } from '../platforms/browser/protocol.js'
import { errorFields, log } from '../log.js'
import { accountSecretSchema, type AccountSecret } from '../vault.js'
import type { Action, ActionStore } from './actions.js'
import type { PageOutline } from './outline.js'

/** A failure a script reports on purpose. Before the visible step it is always `failed`. */
export class ScriptError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ScriptError'
  }
}

export interface ScriptContext {
  action: Action
  secret: AccountSecret
  /** Downloaded media, in request order. */
  files: string[]
  /**
   * Marks the step that makes something public. Call it immediately before
   * that click; from then on a failure is `uncertain`, never retried.
   */
  visible(): void
  /**
   * Stops for a person on noVNC. Resolves once `done` returns true, or throws
   * after the takeover window.
   */
  needHuman(reason: string, done: () => Promise<boolean>): Promise<void>
}

export type ScriptOutcome = { externalId: string, url?: string } | { result: RunnerResult } | void
export type Script = (context: ScriptContext) => Promise<ScriptOutcome>
export type PlatformScripts = Partial<Record<Action['kind'], Script>>

export interface ExecutorOptions {
  store: ActionStore
  runnerPrivateKey: string
  scripts: Record<string, PlatformScripts>
  download(action: Action): Promise<{ files: string[], cleanup(): Promise<void> }>
  notify(message: string): Promise<void>
  takeoverMs?: number
  pollMs?: number
  /** A read or an answer still running after this long has its browser closed, so it cannot hold publishing back. */
  socialTimeoutMs?: number
  /** Closes the browser. */
  interrupt?: () => Promise<void>
  /** What the account's open page is built of (`outline.ts`), logged when it was not what a script knows. */
  outline?: (action: Action) => Promise<PageOutline | null>
}

/** Failures that mean the page is not the one a script was written for. */
const unknownPage = new Set(['layout_changed', 'script_error', 'comment_not_found', 'conversation_not_found', 'target_unconfirmed', 'identity_unconfirmed',
  'recipient_unconfirmed', 'text_mismatch', 'no_confirmation'])

/** Runs queued actions one at a time: one display, one person at the keyboard. */
export class Executor {
  private busy = false
  private stopping = false

  constructor(private readonly options: ExecutorOptions) {}

  /**
   * Starts nothing more. What is running ends with the browser, and says the
   * runner restarted: nothing was sent, so the engine tries it again later.
   */
  stop() {
    this.stopping = true
  }

  async tick() {
    if (this.busy || this.stopping) return
    const action = this.options.store.next()
    if (!action) return
    this.busy = true
    try {
      await this.run(action)
    } finally {
      this.busy = false
    }
  }

  private async run(action: Action) {
    const { store } = this.options
    const script = this.options.scripts[action.account.platform]?.[action.kind]
    const social = (readKinds as readonly string[]).includes(action.kind) || (sendKinds as readonly string[]).includes(action.kind)
    if (social && expired(action)) {
      store.update(action.id, { state: 'failed', error: { code: 'too_late', detail: 'The deadline passed before the runner started' } })
      return
    }
    if (!script) {
      store.update(action.id, { state: 'failed', error: { code: 'unsupported', detail: `No ${action.kind} script for ${action.account.platform}` } })
      return
    }
    store.update(action.id, { state: 'running' })
    const watchdog = social ? setTimeout(() => void this.options.interrupt?.().catch(() => undefined), this.options.socialTimeoutMs ?? 5 * 60_000) : undefined
    let downloaded: Awaited<ReturnType<ExecutorOptions['download']>> | undefined
    try {
      const sealed = { ephemeralPublicKey: Buffer.from(action.account.sealed.ephemeralPublicKey, 'base64'),
        nonce: Buffer.from(action.account.sealed.nonce, 'base64'), ciphertext: Buffer.from(action.account.sealed.ciphertext, 'base64') }
      const secret = accountSecretSchema.parse(JSON.parse(openSecret(this.options.runnerPrivateKey, action.account.id, sealed)))
      try {
        downloaded = await this.options.download(action)
      } catch (error) {
        // Nothing was opened on the platform yet: the engine may try the action again later.
        throw new ScriptError('media_download_failed', error instanceof Error ? error.message : 'Media download failed')
      }
      const outcome = await script({
        action, secret, files: downloaded.files,
        visible: () => {
          const current = store.get(action.id)!
          if (this.stopping) throw new ScriptError('runner_restarted', 'The runner was stopped before the visible step')
          if (current.abandoned) throw new ScriptError('abandoned', 'The engine stopped waiting before the visible step')
          if (social && expired(current)) throw new ScriptError('too_late', 'The deadline passed before the visible step')
          store.update(action.id, { visibleAt: new Date().toISOString() })
        },
        // A read or an answer never holds the runner for a person: it stops, and the engine says what is needed.
        needHuman: (reason, done) => {
          if (social) throw new ScriptError('challenge', reason)
          return this.waitForHuman(action, reason, done)
        },
      })
      store.update(action.id, { state: 'succeeded', ...(!outcome ? {} : 'result' in outcome ? { result: outcome.result } : { receipt: outcome }) })
    } catch (error) {
      const current = store.get(action.id)!
      const code = this.stopping ? 'runner_restarted' : error instanceof ScriptError ? error.code : 'script_error'
      const detail = this.stopping ? 'The runner was stopped' : (error instanceof Error ? error.message : 'Script failed').slice(0, 500)
      log('warn', 'runner action failed', { actionId: action.id, code, visible: Boolean(current.visibleAt), ...errorFields(error) })
      store.update(action.id, { state: current.visibleAt ? 'uncertain' : 'failed', error: { code, detail } })
      if (unknownPage.has(code)) await this.logOutline(action, code)
      // A site asking for a check is for a person to see, whatever the action was.
      if (social && (code === 'challenge' || code === 'signed_out')) {
        await this.options.notify(`Browser runner: ${action.account.platform} @${action.account.handle} ${code === 'challenge' ? 'was asked for a check' : 'is signed out'}. Sign it in again from the dashboard.`)
          .catch(failed => log('warn', 'runner notify failed', errorFields(failed)))
      }
    } finally {
      clearTimeout(watchdog)
      await downloaded?.cleanup().catch(() => undefined)
    }
  }

  /** Only a help for whoever mends the script: it changes no outcome, and a page that does not answer is let go. */
  private async logOutline(action: Action, code: string) {
    let timer: NodeJS.Timeout | undefined
    try {
      const outline = await Promise.race([this.options.outline?.(action),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5_000) })])
      if (!outline) return
      const parts = Math.max(1, Math.ceil(outline.lines.length / 50))
      for (let part = 0; part < parts; part++) {
        log('info', 'runner page outline', { actionId: action.id, platform: action.account.platform, kind: action.kind, code,
          screen: outline.screen, language: outline.language, part: `${part + 1}/${parts}`, lines: outline.lines.slice(part * 50, (part + 1) * 50) })
      }
    } catch (error) {
      log('info', 'runner page outline failed', { actionId: action.id, ...errorFields(error) })
    } finally {
      clearTimeout(timer)
    }
  }

  private async waitForHuman(action: Action, reason: string, done: () => Promise<boolean>) {
    const { store } = this.options
    const deadline = Date.now() + (this.options.takeoverMs ?? 30 * 60_000)
    store.update(action.id, { state: 'needs_human', takeover: { reason, since: new Date().toISOString() } })
    await this.options.notify(`Browser runner: ${action.account.platform} @${action.account.handle} needs a person (${reason}). Open noVNC on the runner host.`)
      .catch(error => log('warn', 'runner notify failed', errorFields(error)))
    while (Date.now() < deadline) {
      if (await done().catch(() => false)) {
        store.update(action.id, { state: 'running' })
        return
      }
      await new Promise(resolve => setTimeout(resolve, this.options.pollMs ?? 5_000))
    }
    throw new ScriptError('takeover_timeout', `Nobody resolved: ${reason}`)
  }
}

function expired(action: Action) {
  const notAfter = action.request?.notAfter
  return notAfter !== undefined && Date.now() > Date.parse(notAfter)
}
