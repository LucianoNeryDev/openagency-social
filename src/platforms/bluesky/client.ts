import { redactText } from '../../crypto/redact.js'
import { RateLimited, ReauthRequired } from '../types.js'

/**
 * Bluesky's own servers, and no other: an address in an account's identity
 * document is written by whoever runs its server, so following it would let
 * an account send the engine anywhere. `bsky.social` takes every request for
 * the accounts Bluesky hosts.
 */
const hosts = { pds: 'https://bsky.social', video: 'https://video.bsky.app' } as const
/** Direct messages are another service, reached through the account's server (`atproto-proxy`). */
const chatService = 'did:web:api.bsky.chat#bsky_chat'

/** `unreachable`: the request never left. `lost`: it may have arrived. `late`: its deadline had passed, so it was not sent. */
export type BlueskyFailure =
  | { kind: 'unreachable' }
  | { kind: 'lost' }
  | { kind: 'late' }
  /** `error` is the API's own name for it (`InvalidToken`, `RecordNotFound`); `transient`: asking again may work; `until`, when a limit starts over. */
  | { kind: 'http', status: number, transient: boolean, error: string, message: string, until?: Date }

export class BlueskyError extends Error {
  constructor(readonly failure: BlueskyFailure, message: string) {
    super(message)
    this.name = 'BlueskyError'
  }
}

export interface BlueskyOptions {
  timeoutMs?: number
  uploadTimeoutMs?: number
  fetch?: typeof fetch
}

export interface BlueskyCall {
  token?: string
  query?: Record<string, string | string[]>
  json?: unknown
  /** A file in place of `json`: its type, its length and its bytes in order. */
  file?: { mimeType: string, sizeBytes: number, chunks: () => AsyncIterable<Buffer> }
  service?: 'chat' | 'video'
  /** Values besides the token that no error may repeat (an app password). */
  secrets?: string[]
  /** How long is left, read just before the request: at 0 or less it is not sent, and it is abandoned by then. */
  deadlineInMs?: (() => number) | undefined
}

/** A post's whole thread is the largest answer read. */
const maxResponseBytes = 20_000_000
const unreachableCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'])

/** The AT Protocol's HTTP API (XRPC): `GET` for queries, `POST` for procedures, each named by its lexicon. */
export class BlueskyClient {
  private readonly fetcher: typeof fetch

  constructor(private readonly options: BlueskyOptions = {}) {
    this.fetcher = options.fetch ?? fetch
  }

  query(method: string, call: BlueskyCall = {}) {
    return this.request('GET', method, call)
  }

  procedure(method: string, call: BlueskyCall = {}) {
    return this.request('POST', method, call)
  }

  private async request(verb: 'GET' | 'POST', method: string, call: BlueskyCall): Promise<unknown> {
    const url = new URL(`/xrpc/${method}`, call.service === 'video' ? hosts.video : hosts.pds)
    for (const [key, value] of Object.entries(call.query ?? {})) for (const entry of [value].flat()) url.searchParams.append(key, entry)
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (call.token) headers.Authorization = `Bearer ${call.token}`
    if (call.service === 'chat') headers['atproto-proxy'] = chatService
    const init: RequestInit & { duplex?: 'half' } = { method: verb, headers, redirect: 'manual' }
    if (call.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(call.json)
    } else if (call.file) {
      headers['Content-Type'] = call.file.mimeType
      headers['Content-Length'] = String(call.file.sizeBytes)
      // Streamed: a video never sits in memory whole.
      init.body = ReadableStream.from(call.file.chunks())
      init.duplex = 'half'
    }

    const name = `Bluesky ${method}`
    const left = call.deadlineInMs?.() ?? Infinity
    if (left <= 0) throw new BlueskyError({ kind: 'late' }, `${name} was not sent: its deadline has passed`)
    const timeout = call.file ? this.options.uploadTimeoutMs ?? 15 * 60_000 : this.options.timeoutMs ?? 30_000
    let response: Response
    let text: string
    try {
      response = await this.fetcher(url, { ...init, signal: AbortSignal.timeout(Math.ceil(Math.min(timeout, left))) })
      text = await response.text()
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code
      throw new BlueskyError({ kind: code && unreachableCodes.has(code) ? 'unreachable' : 'lost' }, `${name} failed: ${code ?? 'network'}`)
    }
    if (text.length > maxResponseBytes) throw new BlueskyError({ kind: 'lost' }, `${name} returned too much`)
    let payload: unknown = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      // The caller's schema refuses a success it cannot read.
    }
    if (!response.ok) {
      const said = (payload ?? {}) as { error?: unknown, message?: unknown }
      const error = typeof said.error === 'string' ? said.error.slice(0, 100) : ''
      const message = redactText(typeof said.message === 'string' ? said.message : `HTTP ${response.status}`, [call.token ?? '', ...call.secrets ?? []].filter(Boolean)).slice(0, 500)
      const reset = Number(response.headers.get('ratelimit-reset'))
      throw new BlueskyError({ kind: 'http', status: response.status, transient: response.status >= 500 || response.status === 429 || error === 'ExpiredToken', error, message, ...(response.status === 429 && reset > 0 ? { until: new Date(reset * 1000) } : {}) },
        `${name} returned ${response.status} ${error}: ${message}`)
    }
    return payload
  }
}

/** The app password lacks what the request needs (direct messages), which is not a session that ended. */
export const scopeRefused = (error: unknown) => error instanceof BlueskyError && error.failure.kind === 'http'
  && /scope|privilege/i.test(`${error.failure.error} ${error.failure.message}`)

const endedErrors = new Set(['InvalidToken', 'AuthMissing', 'AuthenticationRequired', 'AccountTakedown', 'AccountDeactivated', 'AccountSuspended', 'AccountNotFound'])

/** The session was revoked, or the account closed: only its owner can connect it again. An expired token is neither, it is renewed. */
export function sessionEnded(error: unknown) {
  if (!(error instanceof BlueskyError) || error.failure.kind !== 'http' || scopeRefused(error) || error.failure.error === 'ExpiredToken') return false
  return error.failure.status === 401 || endedErrors.has(error.failure.error)
}

/** Reads throw what the collectors know: `RateLimited` until the limit starts over, `ReauthRequired` for a session that ended. */
export async function guardRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (sessionEnded(error)) throw new ReauthRequired((error as Error).message)
    if (error instanceof BlueskyError && error.failure.kind === 'http' && error.failure.status === 429) throw new RateLimited(error.message, 'channel', error.failure.until)
    throw error
  }
}

export type Refusal = { kind: 'failed', retryable: boolean, code: string, detail: string, reauth?: boolean, retryAt?: Date }

/**
 * What a failed request says. `creates`: it is the one that makes something
 * visible, the only one that can leave the outcome unknown (`uncertain`).
 */
export function classify(error: unknown, creates: boolean): Refusal | { kind: 'uncertain', code: string, detail: string } {
  const lost = (code: string, detail: string) => creates ? { kind: 'uncertain' as const, code, detail } : { kind: 'failed' as const, retryable: true, code, detail }
  if (!(error instanceof BlueskyError)) return lost('unexpected_response', 'Bluesky\'s answer could not be read')
  const { failure } = error
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'late') return { kind: 'failed', retryable: false, code: 'too_late', detail: error.message }
  if (failure.kind === 'lost') return lost('response_lost', error.message)
  const detail = `HTTP ${failure.status} ${failure.error}: ${failure.message}`
  if (sessionEnded(error)) return { kind: 'failed', retryable: false, code: 'auth', detail, reauth: true }
  // The next try renews the session first.
  if (failure.error === 'ExpiredToken') return { kind: 'failed', retryable: true, code: 'token_expired', detail }
  if (failure.status === 429) return { kind: 'failed', retryable: true, code: 'rate_limited', detail, ...(failure.until ? { retryAt: failure.until } : {}) }
  if (failure.status >= 500) return lost('platform_error', detail)
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}
