import { redactText } from '../../crypto/redact.js'

/** The TikTok API origin: OAuth tokens and the Display API both live here. */
export const tiktokOrigin = 'https://open.tiktokapis.com'

/** `unreachable`: the request never left. `http`: TikTok answered. */
export type TikTokFailure =
  | { kind: 'unreachable' }
  | { kind: 'http', status: number, transient: boolean, message: string, code?: string }

export class TikTokError extends Error {
  constructor(readonly failure: TikTokFailure, message: string) {
    super(message)
    this.name = 'TikTokError'
  }
}

export interface TikTokOptions {
  timeoutMs?: number
  fetch?: typeof fetch
}

export interface TikTokCall {
  token?: string
  query?: Record<string, string>
  json?: unknown
  form?: Record<string, string>
}

const maxResponseBytes = 2_000_000

/** The error TikTok puts in a 200 answer: `{ error: { code: 'ok' | ..., message } }`. */
export function apiError(payload: unknown): { code: string, message: string } | null {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return null
  const error = (payload as { error?: unknown }).error
  if (!error || typeof error !== 'object') return null
  const { code, message } = error as { code?: unknown, message?: unknown }
  if (typeof code !== 'string' || code === 'ok') return null
  return { code, message: typeof message === 'string' ? message : '' }
}

/** The error TikTok puts in a refused OAuth token request: `{ error: 'invalid_grant', error_description }`. */
export function oauthError(payload: unknown): { code: string, message: string } | null {
  if (!payload || typeof payload !== 'object') return null
  const { error, error_description: description } = payload as { error?: unknown, error_description?: unknown }
  if (typeof error !== 'string' || !error) return null
  return { code: error, message: typeof description === 'string' ? description : '' }
}

/** JSON over HTTPS to TikTok's API host. */
export class TikTokClient {
  private readonly fetcher: typeof fetch

  constructor(private readonly options: TikTokOptions = {}) {
    this.fetcher = options.fetch ?? fetch
  }

  async request(method: 'GET' | 'POST', path: string, call: TikTokCall = {}) {
    const url = new URL(path, tiktokOrigin)
    for (const [key, value] of Object.entries(call.query ?? {})) url.searchParams.set(key, value)
    const headers: Record<string, string> = { Accept: 'application/json' }
    const secrets: string[] = []
    if (call.token) {
      headers.Authorization = `Bearer ${call.token}`
      secrets.push(call.token)
    }
    let body: string | URLSearchParams | undefined
    if (call.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(call.json)
    } else if (call.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(call.form)
      for (const [key, value] of Object.entries(call.form)) if (/secret|token|code/i.test(key)) secrets.push(value)
    }
    let response: Response
    let text: string
    try {
      response = await this.fetcher(url, { method, headers, ...(body === undefined ? {} : { body }), redirect: 'manual',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000) })
      text = await response.text()
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code
      throw new TikTokError({ kind: 'unreachable' }, `TikTok ${method} ${path} failed: ${code ?? 'network'}`)
    }
    if (text.length > maxResponseBytes) throw new TikTokError({ kind: 'http', status: response.status, transient: false, message: 'answer too large' }, `TikTok ${method} ${path} returned too much`)
    let payload: unknown = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      // A non-JSON answer is reported as an HTTP failure below.
    }
    if (!response.ok) {
      const said = apiError(payload) ?? oauthError(payload)
      const message = redactText(said?.message || `HTTP ${response.status}`, secrets).slice(0, 500)
      throw new TikTokError({ kind: 'http', status: response.status, transient: response.status >= 500 || response.status === 429, message, ...(said ? { code: said.code } : {}) },
        `TikTok ${method} ${path} returned ${response.status}`)
    }
    return payload
  }
}
