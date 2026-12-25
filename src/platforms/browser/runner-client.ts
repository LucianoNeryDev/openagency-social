import { z } from 'zod'
import { xResponse, type XRequest } from '../../x-comment.js'
import { runnerResultSchema } from './protocol.js'

const actionSchema = z.object({
  id: z.uuid(), actionId: z.string(), kind: z.string(), accountId: z.uuid(),
  state: z.enum(['queued', 'running', 'needs_human', 'succeeded', 'failed', 'uncertain', 'cancelled']),
  visible: z.boolean(),
  receipt: z.object({ externalId: z.string().max(200), url: z.string().max(2_000).optional() }).optional(),
  error: z.object({ code: z.string().max(100), detail: z.string().max(1_000) }).optional(),
  takeover: z.object({ reason: z.string().max(500), since: z.string() }).optional(),
  result: runnerResultSchema.optional(),
})
export type RunnerAction = z.infer<typeof actionSchema>
const infoSchema = z.object({ publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), takeoverUrl: z.url({ protocol: /^https?$/ }).max(500).optional() })

/** `unreachable`: nothing was delivered. `lost`: the runner may have accepted the request. */
export class RunnerError extends Error {
  constructor(readonly kind: 'unreachable' | 'lost' | 'rejected', message: string) {
    super(message)
    this.name = 'RunnerError'
  }
}

const unreachableCodes = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])

export interface RunnerOptions {
  url: string
  token: string
  fetch?: typeof fetch
}

/** The browser runner's API, reached over a private network. */
export class RunnerClient {
  private readonly fetcher: typeof fetch

  constructor(private readonly options: RunnerOptions) {
    this.fetcher = options.fetch ?? fetch
  }

  async xComment(input: XRequest) {
    const response = await this.fetcher(new URL('/v1/x-comment', this.options.url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${this.options.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { code: response.status === 429 ? 'rate_limited' as const : 'send_uncertain' as const }
    }
    return xResponse.parse(await response.json())
  }

  submit(body: unknown) {
    return this.call('POST', '/v1/actions', body)
  }

  get(id: string) {
    return this.call('GET', `/v1/actions/${encodeURIComponent(id)}`)
  }

  /** Cancels a queued action; a send or read already started is kept from its visible step (`visible: false`). */
  cancel(id: string) {
    return this.call('POST', `/v1/actions/${encodeURIComponent(id)}/cancel`)
  }

  /** The key logins are sealed to, and where a person takes over. */
  async info() {
    let response: Response
    try {
      response = await this.fetcher(new URL('/v1/info', this.options.url), {
        redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${this.options.token}`, Accept: 'application/json' },
      })
    } catch (error) {
      throw new RunnerError(unreachableCodes.has(causeCode(error) ?? '') ? 'unreachable' : 'lost', 'Runner GET /v1/info failed')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new RunnerError(response.status >= 500 ? 'lost' : 'rejected', `Runner GET returned ${response.status}`)
    }
    return infoSchema.parse(await response.json())
  }

  /** The action the runner holds for an engine attempt, or null when it never arrived. */
  async find(actionId: string) {
    try {
      return await this.call('GET', `/v1/actions?actionId=${encodeURIComponent(actionId)}`)
    } catch (error) {
      if (error instanceof RunnerError && error.kind === 'rejected' && error.message.includes('404')) return null
      throw error
    }
  }

  /**
   * Removes an erased account from the runner: its actions, sealed login and
   * browser profile. True once removed (also when there was nothing), false
   * while the account is acting (409); a failure to reach it throws.
   */
  async removeAccount(accountId: string): Promise<boolean> {
    let response: Response
    try {
      response = await this.fetcher(new URL(`/v1/accounts/${encodeURIComponent(accountId)}`, this.options.url), {
        method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${this.options.token}`, Accept: 'application/json' },
      })
    } catch (error) {
      throw new RunnerError(unreachableCodes.has(causeCode(error) ?? '') ? 'unreachable' : 'lost', 'Runner DELETE /v1/accounts failed')
    }
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 409) return false
    if (!response.ok) throw new RunnerError(response.status >= 500 ? 'lost' : 'rejected', `Runner DELETE returned ${response.status}`)
    return true
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RunnerAction> {
    let response: Response
    try {
      response = await this.fetcher(new URL(path, this.options.url), {
        method, redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${this.options.token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (error) {
      throw new RunnerError(unreachableCodes.has(causeCode(error) ?? '') ? 'unreachable' : 'lost', `Runner ${method} ${path.split('?')[0]} failed`)
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new RunnerError('lost', `Runner ${method} returned an unreadable response`)
    }
    if (!response.ok) throw new RunnerError(response.status >= 500 ? 'lost' : 'rejected', `Runner ${method} returned ${response.status}`)
    return actionSchema.parse(payload)
  }
}

function causeCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    if ('code' in current && typeof current.code === 'string') return current.code
    current = 'cause' in current ? current.cause : undefined
  }
  return undefined
}
