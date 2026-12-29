import { redactText } from '../../crypto/redact.js'
import { RateLimited, ReauthRequired } from '../types.js'

/** Telegram's Bot API (https://core.telegram.org/bots/api, 10.5, read 2026-12-29). Every request carries the bot's token in its address, so no error may repeat one. */
const host = 'https://api.telegram.org'
/** What a bot's token looks like: its ID, a colon and the secret. */
export const botTokenPattern = /^\d{5,20}:[A-Za-z0-9_-]{30,100}$/
export const botIdOf = (token: string) => token.split(':')[0]!

const maxResponseBytes = 20_000_000

/** Telegram does not say what a downloaded file is; its path keeps the ending. */
const fileTypes: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', oga: 'audio/ogg', ogg: 'audio/ogg', pdf: 'application/pdf' }
const mediaTypeOf = (path: string) => fileTypes[path.split('.').at(-1)!.toLowerCase()] ?? null

/** `unreachable`: the request never left. `lost`: it may have arrived. `late`: its deadline had passed, so it was not sent. */
export type TelegramFailure =
  | { kind: 'unreachable' }
  | { kind: 'lost' }
  | { kind: 'late' }
  /** `transient`: asking again may work; `retryAfterMs`: how long Telegram asks to wait. */
  | { kind: 'http', status: number, transient: boolean, message: string, retryAfterMs?: number }

export class TelegramError extends Error {
  constructor(readonly failure: TelegramFailure, message: string) {
    super(message)
    this.name = 'TelegramError'
  }
}

export interface TelegramOptions {
  timeoutMs?: number
  uploadTimeoutMs?: number
  fetch?: typeof fetch
}

export interface TelegramFile { name: string, mimeType: string, bytes: Buffer }

export interface TelegramCall {
  /** The method's parameters; what is undefined is left out. */
  json?: Record<string, unknown>
  /** Files sent with it, by the name a parameter gives them (`attach://…`, or the parameter itself). */
  files?: Record<string, TelegramFile>
  /** How long is left, read just before the request: at 0 or less it is not sent, and it is abandoned by then. */
  deadlineInMs?: (() => number) | undefined
  /** In place of the usual one, for a read that waits for news. */
  timeoutMs?: number
  signal?: AbortSignal
}

const unreachableCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'])

interface TelegramAnswer { ok?: unknown, result?: unknown, description?: unknown, parameters?: { retry_after?: unknown } }

export class TelegramClient {
  private readonly fetcher: typeof fetch

  constructor(private readonly options: TelegramOptions = {}) {
    this.fetcher = options.fetch ?? fetch
  }

  /** One method, answered with its `result`. */
  async call(token: string, method: string, call: TelegramCall = {}): Promise<unknown> {
    const name = `Telegram ${method}`
    const params = Object.entries(call.json ?? {}).filter(([, value]) => value !== undefined)
    const init: RequestInit = { method: 'POST', headers: { Accept: 'application/json' }, redirect: 'error' }
    if (call.files) {
      const form = new FormData()
      for (const [key, value] of params) form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
      for (const [key, file] of Object.entries(call.files)) form.append(key, new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name)
      init.body = form
    } else {
      init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' }
      init.body = JSON.stringify(Object.fromEntries(params))
    }
    const left = call.deadlineInMs?.() ?? Infinity
    if (left <= 0) throw new TelegramError({ kind: 'late' }, `${name} was not sent: its deadline has passed`)
    const timeout = AbortSignal.timeout(Math.ceil(Math.min(call.timeoutMs ?? (call.files ? this.options.uploadTimeoutMs ?? 5 * 60_000 : this.options.timeoutMs ?? 30_000), left)))
    let response: Response
    let text: string
    try {
      response = await this.fetcher(`${host}/bot${token}/${method}`, { ...init, signal: call.signal ? AbortSignal.any([call.signal, timeout]) : timeout })
      text = await response.text()
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code
      throw new TelegramError({ kind: code && unreachableCodes.has(code) ? 'unreachable' : 'lost' }, `${name} failed: ${code ?? 'network'}`)
    }
    if (text.length > maxResponseBytes) throw new TelegramError({ kind: 'lost' }, `${name} returned too much`)
    let payload: TelegramAnswer | null = null
    try {
      payload = JSON.parse(text) as TelegramAnswer | null
    } catch {
      // Not Telegram's own answer: a gateway's page.
    }
    if (response.ok && payload?.ok === true) return payload.result
    // Without an answer of Telegram's own, whether it took the request is unknown.
    if (response.ok || !payload || payload.ok !== false) throw new TelegramError({ kind: 'lost' }, `${name} returned ${response.status} without an answer`)
    const message = redactText(typeof payload.description === 'string' ? payload.description : `HTTP ${response.status}`, [token]).slice(0, 500)
    const wait = Number(payload.parameters?.retry_after)
    throw new TelegramError({ kind: 'http', status: response.status, transient: response.status >= 500 || response.status === 429 || response.status === 409, message,
      ...(response.status === 429 && wait > 0 ? { retryAfterMs: wait * 1_000 } : {}) }, `${name} returned ${response.status}: ${message}`)
  }

  /** A file's bytes at the path `getFile` gave, good for an hour. */
  async download(token: string, path: string): Promise<{ mimeType: string | null, sizeBytes: number | null, body: ReadableStream<Uint8Array> } | null> {
    if (!/^[\w./-]{1,500}$/.test(path) || path.includes('..')) throw new Error('Unexpected file path')
    let response: Response
    try {
      response = await this.fetcher(`${host}/file/bot${token}/${path}`, { redirect: 'error', signal: AbortSignal.timeout(this.options.uploadTimeoutMs ?? 5 * 60_000) })
    } catch {
      // The address holds the token: nothing of the error is passed on.
      throw new TelegramError({ kind: 'lost' }, 'Telegram did not hand over the file')
    }
    if (response.status === 404) return null
    if (!response.ok || !response.body) throw new TelegramError({ kind: 'http', status: response.status, transient: true, message: 'file' }, `Telegram file download returned ${response.status}`)
    const length = Number(response.headers.get('content-length') ?? NaN)
    return { mimeType: mediaTypeOf(path), sizeBytes: Number.isFinite(length) ? length : null, body: response.body }
  }
}

const said = (error: unknown) => error instanceof TelegramError && error.failure.kind === 'http' ? error.failure : null
/** Whether Telegram refused with these words. Its descriptions are the only thing that tells one refusal from another. */
export const refusedWith = (error: unknown, words: RegExp) => words.test(said(error)?.message ?? '')

/** The token was replaced or the bot deleted: only its owner can give another. */
export const tokenEnded = (error: unknown) => [401, 404].includes(said(error)?.status ?? 0)
/** Telegram's own no to a chat the bot is not in, or may not ask about. */
export const chatRefused = (error: unknown) => [400, 403].includes(said(error)?.status ?? 0)
/** The bot is no longer in the channel, or lost its administrator rights there. */
export const outOfChannel = (error: unknown) => refusedWith(error, /not a member|was kicked|chat not found|have no rights|not enough rights|need administrator rights|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN/i)

/** Reads throw what the collectors know: `RateLimited` until Telegram's wait is over, `ReauthRequired` for a token or a channel that is gone. */
export async function guardRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (tokenEnded(error)) throw new ReauthRequired('Telegram refuses the bot\'s token')
    if (outOfChannel(error)) throw new ReauthRequired('The bot is no longer an administrator of the channel')
    const failure = said(error)
    if (failure?.status === 429) throw new RateLimited((error as Error).message, 'channel', new Date(Date.now() + (failure.retryAfterMs ?? 60_000)))
    throw error
  }
}

export type Refusal = { kind: 'failed', retryable: boolean, code: string, detail: string, reauth?: boolean, retryAt?: Date }

/** What a failed write says. `creates`: it makes something visible, so an answer that was lost leaves the outcome unknown; anything else can be done twice. */
export function classify(error: unknown, creates: boolean): Refusal | { kind: 'uncertain', code: string, detail: string } {
  const lost = (code: string, detail: string) => creates ? { kind: 'uncertain' as const, code, detail } : { kind: 'failed' as const, retryable: true, code, detail }
  if (!(error instanceof TelegramError)) return lost('unexpected_response', 'Telegram\'s answer could not be read')
  const { failure } = error
  if (failure.kind === 'unreachable') return { kind: 'failed', retryable: true, code: 'unreachable', detail: error.message }
  if (failure.kind === 'late') return { kind: 'failed', retryable: false, code: 'too_late', detail: error.message }
  if (failure.kind === 'lost') return lost('response_lost', error.message)
  const detail = `HTTP ${failure.status}: ${failure.message}`
  if (tokenEnded(error)) return { kind: 'failed', retryable: false, code: 'auth', detail, reauth: true }
  if (failure.status === 429) return { kind: 'failed', retryable: true, code: 'rate_limited', detail, ...(failure.retryAfterMs ? { retryAt: new Date(Date.now() + failure.retryAfterMs) } : {}) }
  if (failure.status >= 500) return lost('platform_error', detail)
  return { kind: 'failed', retryable: false, code: 'rejected', detail }
}
