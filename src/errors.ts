/** An error whose code and message are safe to return to the dashboard; `retryAfterSeconds` becomes its `Retry-After`. */
export class EngineError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail?: Record<string, unknown>,
    readonly retryAfterSeconds?: number) {
    super(message)
    this.name = 'EngineError'
  }
}

export const notFound = (what: string) => new EngineError(404, 'not_found', `${what} not found`)
export const conflict = (code: string, message: string, detail?: Record<string, unknown>) => new EngineError(409, code, message, detail)
export const invalid = (code: string, message: string, detail?: Record<string, unknown>) => new EngineError(400, code, message, detail)

/** The SQLSTATE of a PostgreSQL error, read through the wrappers around it (drizzle's keeps it as the cause). */
export function sqlStateOf(error: unknown): string | undefined {
  let current = error
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    const { code, cause } = current as { code?: unknown, cause?: unknown }
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = cause
  }
  return undefined
}

const databaseTimeouts: Record<string, string> = {
  '57014': 'statement_timeout', // query_canceled: statement_timeout, or a cancel request
  '55P03': 'lock_timeout', // lock_not_available
  '25P03': 'idle_in_transaction_timeout',
}

/**
 * Which database limit ended the work (docs/deploy.md#database-timeouts), or undefined. The
 * transaction rolled back: the request answers 503 to be tried again, and a background pass
 * runs again on its next turn.
 */
export function databaseTimeoutOf(error: unknown): string | undefined {
  const state = sqlStateOf(error)
  return state ? databaseTimeouts[state] : undefined
}
