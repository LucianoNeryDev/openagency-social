import { redactText } from '../../crypto/redact.js'
import type { PublishOutcome } from '../types.js'

/** As for LinkedIn (`LinkedInFailure`): `unreachable`, a read that never left; `lost`, a request that may have arrived. */
export type GoogleBusinessFailure =
  | { kind: 'unreachable' }
  | { kind: 'lost' }
  | { kind: 'http', status: number, reason: string | null, message: string }

export class GoogleBusinessError extends Error {
  constructor(readonly failure: GoogleBusinessFailure, message: string) {
    super(message)
    this.name = 'GoogleBusinessError'
  }
}

export interface GoogleBusinessOptions {
  timeoutMs?: number
  fetch?: typeof fetch
}

/** Sign-in, the accounts, their locations, and the reviews and posts of a location: each has a host of its own. */
export type GoogleBusinessHost = 'oauth2.googleapis.com' | 'mybusinessaccountmanagement.googleapis.com' | 'mybusinessbusinessinformation.googleapis.com' | 'mybusiness.googleapis.com'

export interface GoogleBusinessCall {
  token?: string
  query?: Record<string, string>
  json?: unknown
  form?: Record<string, string>
}

const maxResponseBytes = 4_000_000
const unreachableCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'])

/** JSON over HTTPS to Google's Business Profile APIs. YouTube's client is not used: it counts YouTube's quota. */
export class GoogleBusinessClient {
  private readonly fetcher: typeof fetch

  constructor(private readonly options: GoogleBusinessOptions = {}) {
    this.fetcher = options.fetch ?? fetch
  }

  async request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', host: GoogleBusinessHost, path: string, call: GoogleBusinessCall = {}): Promise<unknown> {
    const url = new URL(path, `https://${host}`)
    for (const [key, value] of Object.entries(call.query ?? {})) url.searchParams.set(key, value)
    const headers: Record<string, string> = { Accept: 'application/json' }
    const secrets: string[] = []
    if (call.token) {
      headers.Authorization = `Bearer ${call.token}`
      secrets.push(call.token)
    }
    let body: string | URLSearchParams | undefined
    if (call.json !== undefined) {
      headers['Content-Type'] = 'application/json; charset=UTF-8'
      body = JSON.stringify(call.json)
    } else if (call.form) {
      body = new URLSearchParams(call.form)
      for (const [key, value] of Object.entries(call.form)) if (/secret|token|code/i.test(key)) secrets.push(value)
    }
    const name = `Google ${method} ${url.pathname.slice(0, 150)}`
    let response: Response
    let text: string
    try {
      response = await this.fetcher(url, { method, headers, ...(body === undefined ? {} : { body }), redirect: 'manual', signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000) })
      text = await response.text()
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code
      // No code proves that a write did not arrive.
      throw new GoogleBusinessError({ kind: method === 'GET' && code && unreachableCodes.has(code) ? 'unreachable' : 'lost' }, `${name} failed: ${code ?? 'network'}`)
    }
    if (text.length > maxResponseBytes) throw new GoogleBusinessError({ kind: 'lost' }, `${name} returned too much`)
    let payload: unknown = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      if (response.ok) throw new GoogleBusinessError({ kind: 'lost' }, `${name} returned an unreadable response`)
    }
    if (!response.ok) {
      const { reason, message } = errorOf(payload)
      throw new GoogleBusinessError({ kind: 'http', status: response.status, reason, message: redactText(message ?? `HTTP ${response.status}`, secrets).slice(0, 500) },
        `${name} returned ${response.status}${reason ? ` (${reason})` : ''}`)
    }
    return payload
  }
}

/** The reason of an API's error (`details[].reason`, else its `status`) or of an OAuth one (`{error: 'invalid_grant'}`). */
function errorOf(payload: unknown): { reason: string | null, message: string | null } {
  const error = (payload as { error?: unknown } | null)?.error
  if (typeof error === 'string') {
    const description = (payload as { error_description?: unknown }).error_description
    return { reason: error, message: typeof description === 'string' ? description : error }
  }
  if (!error || typeof error !== 'object') return { reason: null, message: null }
  const { details, status, message } = error as { details?: unknown, status?: unknown, message?: unknown }
  const detailed = Array.isArray(details) ? details.map(detail => (detail as { reason?: unknown } | null)?.reason).find(value => typeof value === 'string') : undefined
  return { reason: detailed ?? (typeof status === 'string' ? status : null), message: typeof message === 'string' ? message : null }
}

/** What a failed request says about a write. `sent`: it is the one that makes the post or the answer, the only one that can leave the outcome unknown. */
export function classifyWrite(error: unknown, sent: boolean): Extract<PublishOutcome, { kind: 'failed' | 'uncertain' }> {
  const lost = (code: string, detail: string) => sent ? { kind: 'uncertain' as const, code, detail } : { kind: 'failed' as const, retryable: true, code, detail }
  if (!(error instanceof GoogleBusinessError)) return lost('unexpected_response', 'Google\'s answer could not be read')
  const { failure } = error
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'lost') return lost('response_lost', error.message)
  const { status, reason } = failure
  const detail = `HTTP ${status}: ${failure.message}`
  if (status === 401) return { kind: 'failed', retryable: false, code: 'auth', detail, reauth: true }
  if (status === 403) return { kind: 'failed', retryable: false, code: reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' ? 'permission_missing' : 'forbidden', detail }
  if (status === 429) return { kind: 'failed', retryable: true, code: 'rate_limited', detail }
  if (status >= 500) return lost('platform_error', detail)
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}
