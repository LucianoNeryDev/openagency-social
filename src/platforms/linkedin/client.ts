import { redactText } from '../../crypto/redact.js'
import type { PublishOutcome } from '../types.js'

/** The newest at the time of writing (learn.microsoft.com/linkedin/marketing/versioning, read 2026-12-26); each is kept at least a year. */
export const defaultLinkedInVersion = '202611'

/** As for Meta (`GraphFailure`): `unreachable`, a read that never left; `lost`, a request that may have arrived. */
export type LinkedInFailure =
  | { kind: 'unreachable' }
  | { kind: 'lost' }
  | { kind: 'http', status: number, transient: boolean, message: string }

export class LinkedInError extends Error {
  constructor(readonly failure: LinkedInFailure, message: string) {
    super(message)
    this.name = 'LinkedInError'
  }
}

export interface LinkedInOptions {
  /** The `Linkedin-Version` header, YYYYMM: LinkedIn turns each off a year or more after it came out. */
  version: string
  timeoutMs?: number
  uploadTimeoutMs?: number
  fetch?: typeof fetch
}

export interface LinkedInCall {
  token?: string
  json?: unknown
  form?: Record<string, string>
  /** `PARTIAL_UPDATE` for an edit. */
  restMethod?: string
}

const maxResponseBytes = 2_000_000
const unreachableCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'])

/** JSON over HTTPS to LinkedIn's OAuth and REST hosts, and file bytes to the upload addresses LinkedIn gives. */
export class LinkedInClient {
  private readonly fetcher: typeof fetch

  constructor(private readonly options: LinkedInOptions) {
    this.fetcher = options.fetch ?? fetch
  }

  /** `path` with its query, already encoded: a URN's colons are part of LinkedIn's syntax. */
  async request(method: 'GET' | 'POST' | 'DELETE', host: 'api.linkedin.com' | 'www.linkedin.com', path: string, call: LinkedInCall = {}) {
    const headers: Record<string, string> = { Accept: 'application/json' }
    const secrets: string[] = []
    if (call.token) {
      headers.Authorization = `Bearer ${call.token}`
      secrets.push(call.token)
    }
    if (path.startsWith('/rest/')) {
      headers['Linkedin-Version'] = this.options.version
      headers['X-Restli-Protocol-Version'] = '2.0.0'
    }
    if (call.restMethod) headers['X-RestLi-Method'] = call.restMethod
    let body: string | URLSearchParams | undefined
    if (call.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(call.json)
    } else if (call.form) {
      body = new URLSearchParams(call.form)
      for (const [key, value] of Object.entries(call.form)) if (/secret|token|code/i.test(key)) secrets.push(value)
    }
    return this.send(method, new URL(path, `https://${host}`), { headers, body }, this.options.timeoutMs ?? 30_000, secrets)
  }

  /**
   * Puts bytes at an address `initializeUpload` gave. An image's takes the
   * token, a video part's does not (vector-asset-api, videos-api). The
   * address must be LinkedIn's own, so the token goes nowhere else.
   */
  async upload(address: string, data: Buffer, token?: string) {
    const url = new URL(address)
    if (url.protocol !== 'https:' || !/(^|\.)linkedin\.com$/.test(url.hostname)) throw new LinkedInError({ kind: 'unreachable' }, 'LinkedIn gave an upload address that is not its own')
    return this.send('PUT', url, { headers: { 'Content-Type': 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: new Uint8Array(data) }, this.options.uploadTimeoutMs ?? 180_000, token ? [token] : [])
  }

  private async send(method: string, url: URL, init: { headers: Record<string, string>, body?: string | URLSearchParams | Uint8Array<ArrayBuffer> | undefined }, timeoutMs: number, secrets: string[]) {
    const name = `LinkedIn ${method} ${url.pathname.slice(0, 100)}`
    let response: Response
    let text: string
    try {
      response = await this.fetcher(url, { method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
      text = await response.text()
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code
      // No code proves that a write did not arrive.
      throw new LinkedInError({ kind: method === 'GET' && code && unreachableCodes.has(code) ? 'unreachable' : 'lost' }, `${name} failed: ${code ?? 'network'}`)
    }
    if (text.length > maxResponseBytes) throw new LinkedInError({ kind: 'lost' }, `${name} returned too much`)
    let payload: unknown = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      // Upload addresses may answer without JSON; a caller that needs a body checks it.
    }
    if (!response.ok) {
      const said = payload as { message?: unknown, error_description?: unknown } | null
      const message = [said?.message, said?.error_description].find(value => typeof value === 'string') ?? `HTTP ${response.status}`
      throw new LinkedInError({ kind: 'http', status: response.status, transient: response.status >= 500 || response.status === 429, message: redactText(String(message), secrets).slice(0, 500) }, `${name} returned ${response.status}`)
    }
    return { headers: response.headers, payload }
  }
}

/** What a failed request says about a post. `sent`: it is the one that creates the post, the only one that can leave the outcome unknown. */
export function classifyPublish(error: unknown, sent: boolean): PublishOutcome {
  const lost = (code: string, detail: string): PublishOutcome => sent ? { kind: 'uncertain', code, detail } : { kind: 'failed', retryable: true, code, detail }
  if (!(error instanceof LinkedInError)) return lost('unexpected_response', 'LinkedIn\'s answer could not be read')
  const { failure } = error
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'lost') return lost('response_lost', error.message)
  const { status } = failure
  const detail = `HTTP ${status}: ${failure.message}`
  if (status === 401) return { kind: 'failed', retryable: false, code: 'auth', detail, reauth: true }
  if (status === 403) return { kind: 'failed', retryable: false, code: 'permission_missing', detail }
  if (status === 429) return { kind: 'failed', retryable: true, code: 'rate_limited', detail }
  // "A write conflict occurred. Retry the request": nothing was written.
  if (status === 409) return { kind: 'failed', retryable: true, code: 'platform_error', detail }
  if (status >= 500) return lost('platform_error', detail)
  // The same words within ten minutes: a repeat, refused before anything was created.
  if (status === 422 && /duplicate/i.test(failure.message)) return { kind: 'failed', retryable: false, code: 'duplicate_post', detail }
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}
