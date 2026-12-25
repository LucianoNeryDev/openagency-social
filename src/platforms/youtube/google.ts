import { youtubeCutoffSeconds, youtubeShareUnits, type Reservation, type ReserveUnits } from '../../budget.js'
import { redactText } from '../../crypto/redact.js'
import { errorFields, log } from '../../log.js'
import { RateLimited } from '../types.js'

/**
 * `unreachable`: the request was not made (the quota reservation failed), or
 * it was a read whose DNS lookup or connection failed, so nothing was created;
 * such a read's units stay counted, since an earlier send may have arrived.
 * `lost`: the request may have been delivered; every network failure of a
 * write is one. `late`: the caller's deadline had passed when it would have
 * been sent, so it was not.
 */
export type GoogleFailure =
  | { kind: 'unreachable' }
  | { kind: 'lost' }
  | { kind: 'late' }
  | { kind: 'http', status: number, reason?: string, message: string }

/**
 * `resetsAt`: when the day of the request's reservation ends (the next
 * Pacific midnight by the database's clock, src/budget.ts), for a request
 * that was reserved; Google's own daily quota starts over then too.
 */
export class GoogleError extends Error {
  constructor(readonly failure: GoogleFailure, message: string, readonly resetsAt?: Date) {
    super(message)
    this.name = 'GoogleError'
  }
}

export interface GoogleRequest {
  /** The provider app the request is made for: its units come from that app's daily share (src/budget.ts). */
  app: { id: string } | null
  token?: string
  query?: Record<string, string>
  json?: unknown
  form?: Record<string, string>
  bytes?: { data: Buffer, type: string }
  headers?: Record<string, string>
  /** At most `googleTimeoutMs` for a request that takes units from the share; longer only for an upload's chunks. */
  timeoutMs?: number
  /** Statuses other than 2xx that are an answer, not an error (308 for an unfinished upload). */
  accept?: number[]
  /**
   * How long is left until the caller's deadline (a reply's, src/replies.ts),
   * read just before the request is sent: at 0 or less it is not sent
   * (`late`), and one that is sent is abandoned by the deadline.
   */
  deadlineInMs?: () => number
}

export interface GoogleResponse {
  status: number
  headers: Headers
  payload: unknown
}

const maxResponseBytes = 2_000_000
/**
 * Every request to Google is abandoned after this, its answer included. A
 * request that takes units from the share cannot ask for longer, so one
 * started before the cut-off (src/budget.ts) is over before midnight Pacific.
 */
export const googleTimeoutMs = 30_000
/**
 * The failures after which a read (`GET`) is `unreachable`: the DNS lookup
 * (`getaddrinfo`) and a refused connection. Node 24's fetch gives them as the
 * cause's code. They do not prove that nothing was sent: undici can send a
 * request again after HTTP 421, on a new connection, and the error is then
 * that connection's, although the first one delivered the request. So a
 * request that failed keeps its units, a read too, and no code makes a write
 * `unreachable`: any failure of one without an answer is `lost`, as a timeout
 * is.
 */
const noConnectionCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'])

/**
 * Starts a stopwatch; the function it returns reads the milliseconds since.
 * The engine's reads the larger of the monotonic clock's count and the wall
 * clock's, so neither a wall clock stepped back nor a monotonic clock that
 * did not count a pause (a suspended machine) can make it shorter than the
 * time that passed. Only differences are read: this host's idea of the time
 * of day never decides anything.
 */
export type Stopwatch = () => () => number
export const stopwatch: Stopwatch = () => {
  const wall = Date.now()
  const monotonic = performance.now()
  return () => Math.max(Date.now() - wall, performance.now() - monotonic)
}
const allowedHosts = new Set(['oauth2.googleapis.com', 'www.googleapis.com', 'youtube.googleapis.com', 'youtubeanalytics.googleapis.com'])
/** The YouTube Analytics API: its own quota, never a unit of the Data API's daily read share. */
const analyticsHost = 'youtubeanalytics.googleapis.com'

/**
 * JSON over HTTPS to Google's OAuth, YouTube Data and YouTube Analytics APIs
 * only. The one place the engine sends a request to Google: each is sent only
 * after `reserve` has committed its units of YouTube's daily read share
 * (src/budget.ts), except Analytics requests and the upload-status probe
 * (`probeUpload`, no units), which reserve nothing.
 */
export class GoogleClient {
  private readonly fetcher: typeof fetch
  private readonly reserve: ReserveUnits
  private readonly stopwatch: Stopwatch

  /** `stopwatch` stands in for the engine's (`stopwatch`) in tests only. */
  constructor(options: { fetch?: typeof fetch, reserve: ReserveUnits, stopwatch?: Stopwatch }) {
    this.fetcher = options.fetch ?? fetch
    this.reserve = options.reserve
    this.stopwatch = options.stopwatch ?? stopwatch
  }

  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', target: string, call: GoogleRequest): Promise<GoogleResponse> {
    return this.send(method, target, call, false)
  }

  /**
   * Asks an upload session how far it got: an empty PUT that takes no units,
   * sent without a reservation so it does not depend on the database. Nothing
   * else can be sent that way.
   */
  probeUpload(session: string, token: string, sizeBytes: number): Promise<GoogleResponse> {
    return this.send('PUT', session, { app: null, token, headers: { 'Content-Range': `bytes */${sizeBytes}` }, accept: [308] }, true)
  }

  private async send(method: 'GET' | 'POST' | 'PUT' | 'DELETE', target: string, call: GoogleRequest, probe: boolean): Promise<GoogleResponse> {
    const url = new URL(target)
    if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname)) throw new Error('Invalid Google URL')
    for (const [key, value] of Object.entries(call.query ?? {})) url.searchParams.set(key, value)
    const headers: Record<string, string> = { Accept: 'application/json', ...call.headers }
    const secrets: string[] = []
    if (call.token) {
      headers.Authorization = `Bearer ${call.token}`
      secrets.push(call.token)
    }
    let body: string | URLSearchParams | Uint8Array | undefined
    if (call.json !== undefined) {
      headers['Content-Type'] = 'application/json; charset=UTF-8'
      body = JSON.stringify(call.json)
    } else if (call.form) {
      body = new URLSearchParams(call.form)
      for (const [key, value] of Object.entries(call.form)) if (/secret|token|code/i.test(key)) secrets.push(value)
    } else if (call.bytes) {
      headers['Content-Type'] = call.bytes.type
      body = new Uint8Array(call.bytes.data)
    }

    const units = youtubeShareUnits(method, url)
    const timeoutMs = units > 0 ? Math.min(call.timeoutMs ?? googleTimeoutMs, googleTimeoutMs) : call.timeoutMs ?? googleTimeoutMs
    // Started before the reservation's statement: the database's clock read its time after this, so the time since is never less than the day has moved on.
    const sinceReserving = this.stopwatch()
    // Analytics requests count on Google's Analytics quota, not the Data API share: they reserve nothing.
    const reservation = (probe && units === 0) || url.hostname === analyticsHost ? undefined : await this.reserveFor(call.app, method, url, units)
    // The day the units were counted on must still have more than the cut-off left as the request starts (src/budget.ts),
    // however long this process waited since the reservation committed, and the caller's deadline must not have passed.
    // Both are checked with nothing awaited between them and the send.
    const dayLeftMs = reservation ? reservation.dayEndsInMs - sinceReserving() : 0
    const deadlineInMs = call.deadlineInMs?.()
    if (reservation && units > 0 && dayLeftMs < youtubeCutoffSeconds * 1000) {
      await this.giveBack(reservation, method, url)
      throw new RateLimited(`YouTube's day is closing or has closed since the reservation; Google ${method} ${url.pathname} not sent`, 'app', reservation.resetsAt,
        dayLeftMs)
    }
    if (deadlineInMs !== undefined && deadlineInMs <= 0) {
      if (reservation) await this.giveBack(reservation, method, url)
      throw new GoogleError({ kind: 'late' }, `The deadline passed before Google ${method} ${url.pathname}; not sent`, reservation?.resetsAt)
    }
    let response: Response
    try {
      response = await this.fetcher(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(Math.min(timeoutMs, deadlineInMs ?? timeoutMs)) })
    } catch (error) {
      const code = errorCode(error)
      // No refund, whatever failed: a retry reserves its own units, so the count can only run high.
      const unreachable = method === 'GET' && code !== undefined && noConnectionCodes.has(code)
      throw new GoogleError({ kind: unreachable ? 'unreachable' : 'lost' }, `Google ${method} ${url.pathname} failed: ${code ?? 'network'}`, reservation?.resetsAt)
    }
    let payload: unknown
    try {
      payload = await readJson(response)
    } catch {
      throw new GoogleError({ kind: 'lost' }, `Google ${method} ${url.pathname} returned an unreadable response`, reservation?.resetsAt)
    }
    if (!response.ok && !call.accept?.includes(response.status)) {
      const error = errorBody(payload)
      throw new GoogleError({ kind: 'http', status: response.status, reason: error.reason,
        message: redactText(error.message ?? `HTTP ${response.status}`, secrets).slice(0, 500) },
      `Google ${method} ${url.pathname} returned ${response.status}${error.reason ? ` (${error.reason})` : ''}`, reservation?.resetsAt)
    }
    return { status: response.status, headers: response.headers, payload }
  }

  /**
   * Fails closed: a reservation that fails (the count is unknown) refuses the
   * request as one that never left this host; a refused one is the
   * app's limit until its share resets. Either way nothing is sent.
   */
  private async reserveFor(app: GoogleRequest['app'], method: string, url: URL, units: number) {
    let reservation
    try {
      reservation = await this.reserve(units, { app: app?.id ?? null })
    } catch (error) {
      log('warn', 'youtube quota reservation failed; request not sent', { method, path: url.pathname, ...errorFields(error) })
      throw new GoogleError({ kind: 'unreachable' }, `Google ${method} ${url.pathname} not sent: the quota reservation failed`)
    }
    if (!reservation.reserved) {
      throw new RateLimited(`YouTube's daily read share is used up or closing for the day; Google ${method} ${url.pathname} not sent`, 'app', reservation.resetsAt,
        reservation.dayEndsInMs)
    }
    return reservation
  }

  /**
   * Gives a reservation's units back for a request that was never made
   * (refused before the send). A refund that fails leaves them counted, which
   * only errs on the safe side; the caller's error stands either way.
   */
  private async giveBack(reservation: Extract<Reservation, { reserved: true }>, method: string, url: URL) {
    try {
      await reservation.refund()
    } catch (error) {
      log('warn', 'youtube quota refund failed; the units stay counted', { method, path: url.pathname, ...errorFields(error) })
    }
  }

  /**
   * Whether `units` would be reserved now, spending nothing: for a request
   * that comes after others (a thumbnail after its upload), so the first is
   * not sent when the last could not be. Fails closed, as `request` does.
   */
  async checkShare(app: GoogleRequest['app'], units: number, what: string) {
    let reservation
    try {
      reservation = await this.reserve(units, { check: true, app: app?.id ?? null })
    } catch (error) {
      log('warn', 'youtube quota check failed; request not sent', { what, ...errorFields(error) })
      throw new GoogleError({ kind: 'unreachable' }, `${what} not sent: the quota check failed`)
    }
    if (!reservation.reserved) throw new RateLimited(`YouTube's daily read share cannot take ${what} now; nothing sent`, 'app', reservation.resetsAt, reservation.dayEndsInMs)
  }
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxResponseBytes) {
      await reader.cancel()
      throw new Error('Response too large')
    }
    chunks.push(value)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    // Upload sessions answer some statuses with an empty or plain body.
    if (!response.ok) return null
    throw new Error('Unreadable JSON')
  }
}

/** The reason from a YouTube error (`{error: {errors: [{reason}]}}`) or an OAuth one (`{error: "invalid_grant"}`). */
function errorBody(payload: unknown): { reason?: string, message?: string } {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return {}
  const error = payload.error
  if (typeof error === 'string') {
    const description = 'error_description' in payload && typeof payload.error_description === 'string' ? payload.error_description : undefined
    return { reason: error, message: description ?? error }
  }
  if (!error || typeof error !== 'object') return {}
  const record = error as Record<string, unknown>
  const first = Array.isArray(record.errors) ? record.errors[0] as Record<string, unknown> | undefined : undefined
  return {
    reason: typeof first?.reason === 'string' ? first.reason : typeof record.status === 'string' ? record.status : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
  }
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    if ('code' in current && typeof current.code === 'string') return current.code
    if ('name' in current && (current.name === 'TimeoutError' || current.name === 'AbortError')) return 'TIMEOUT'
    current = 'cause' in current ? current.cause : undefined
  }
  return undefined
}
