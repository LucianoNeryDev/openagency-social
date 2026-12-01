import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { errorFields, log } from '../log.js'
import * as schema from './schema.js'

export interface DatabaseOptions {
  /** Connections in the pool. */
  poolMax?: number
  /** Longest a single statement may run, lock waits included; 0 turns the limit off. */
  statementTimeoutMs?: number
  /** Longest a transaction may sit idle between statements before the server ends the session; 0 turns it off. */
  idleInTransactionTimeoutMs?: number
}

export const defaultDatabaseOptions = { poolMax: 10, statementTimeoutMs: 60_000, idleInTransactionTimeoutMs: 120_000 } satisfies Required<DatabaseOptions>

export function createDatabase(connectionString: string, options: DatabaseOptions = {}) {
  const settings = { ...defaultDatabaseOptions, ...options }
  // The limits are sent as session settings when each connection starts.
  const pool = new Pool({ connectionString, max: settings.poolMax, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000,
    statement_timeout: settings.statementTimeoutMs, idle_in_transaction_session_timeout: settings.idleInTransactionTimeoutMs })
  // An idle connection that fails (the server restarted or dropped it) is reported here; without a handler it would end the process.
  // The pool discards it, and the next query opens a new one.
  pool.on('error', error => log('warn', 'idle database connection failed', errorFields(error)))
  return { pool, db: drizzle(pool, { schema }) }
}

export type Database = ReturnType<typeof createDatabase>['db']
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type Executor = Database | Transaction
