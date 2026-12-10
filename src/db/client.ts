import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool, type PoolClient } from 'pg'
import { errorFields, log } from '../log.js'
import * as schema from './schema.js'

export interface DatabaseOptions {
  /** Connections in the pool. */
  poolMax?: number
  /**
   * Longest a single statement may run, lock waits included; 0 turns the limit off. Unset: the
   * database's default for the runtime role (30 s, migration 0032), which is what the engine runs with.
   */
  statementTimeoutMs?: number
  /** Longest a transaction may sit idle between statements before the server ends the session; 0 turns it off. Unset: the database's (60 s). */
  idleInTransactionTimeoutMs?: number
}

export const defaultDatabaseOptions = { poolMax: 10 } satisfies DatabaseOptions

export function createDatabase(connectionString: string, options: DatabaseOptions = {}) {
  const settings = { ...defaultDatabaseOptions, ...options }
  // A limit given here is sent as a session setting when each connection starts, over the database's
  // (as startup options: pg's own statement_timeout option leaves a 0 out).
  const startup = [['statement_timeout', settings.statementTimeoutMs], ['idle_in_transaction_session_timeout', settings.idleInTransactionTimeoutMs]]
    .flatMap(([name, value]) => value === undefined ? [] : [`-c ${name}=${value}`]).join(' ')
  const pool = new Pool({ connectionString, max: settings.poolMax, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, ...(startup ? { options: startup } : {}) })
  handleConnectionErrors(pool)
  return { pool, db: drizzle(pool, { schema }) }
}

/**
 * A connection that fails is logged and dropped; the engine keeps running. An idle one (the server
 * restarted, a network drop) is reported by the pool. One in use (the server ended a transaction left
 * idle past idle_in_transaction_session_timeout while it waited) is reported by the client itself,
 * with no pool listener on it: without this one, that error would end the process. Its query, or the
 * transaction's next one, fails instead, and the pool discards the client when it is released.
 */
export function handleConnectionErrors(pool: Pool) {
  const inUse = new WeakSet<PoolClient>()
  pool.on('error', error => log('warn', 'idle database connection failed', errorFields(error)))
  pool.on('connect', client => client.on('error', error => {
    if (inUse.has(client)) log('warn', 'database connection in use failed', errorFields(error))
  }))
  pool.on('acquire', client => inUse.add(client))
  pool.on('release', (_error, client) => inUse.delete(client))
}

/**
 * Raises the session limits for the rest of the transaction (SET LOCAL), for the work the runtime
 * role's defaults would cut short on purpose: bulk deletes (erasure, retention, a channel's
 * responses) and waits behind a lock a transaction holds across a provider call (docs/deploy.md).
 */
export async function raiseLimits(transaction: Transaction, limits: { statementMs?: number, lockMs?: number }) {
  for (const [name, value] of [['statement_timeout', limits.statementMs], ['lock_timeout', limits.lockMs]] as const) {
    if (value !== undefined) await transaction.execute(sql`select set_config(${name}, ${String(value)}, true)`)
  }
}

/** Bulk deletes: 5 minutes a statement, and 30 s to wait for a lock (a credential renewal holds one up to its provider's 20 s). */
export const bulkLimits = { statementMs: 5 * 60_000, lockMs: 30_000 } as const

export type Database = ReturnType<typeof createDatabase>['db']
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type Executor = Database | Transaction
