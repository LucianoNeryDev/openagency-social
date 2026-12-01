import { Client } from 'pg'
import { errorFields, log } from '../log.js'

/** The session advisory lock one engine holds on its database for as long as it runs. */
export const engineLockName = 'openagency-social:engine'

export interface EngineLock {
  /** Releases the lock and closes its connection. */
  release(): Promise<void>
}

export interface EngineLockOptions {
  /** How long to keep trying while another engine holds the lock (a deploy's old allocation still stopping). */
  waitMs: number
  retryMs?: number
  /** Called once when the lock's connection fails: the lock may be gone, so the engine must stop. */
  onLost: (error: unknown) => void
  sleep?: (ms: number) => Promise<void>
}

/**
 * Takes the engine lock on a dedicated connection, outside the pool, and
 * holds it until release or until that connection ends. Several engines on
 * one database would each run their own in-memory budgets and quotas, so a
 * second one waits up to `waitMs` and then gives up: null.
 */
export async function acquireEngineLock(connectionString: string, options: EngineLockOptions): Promise<EngineLock | null> {
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const retryMs = options.retryMs ?? 2_000
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 })
  let released = false
  let lost = false
  const fail = (error: unknown) => {
    if (released || lost) return
    lost = true
    options.onLost(error)
  }
  client.on('error', fail)
  client.on('end', () => fail(new Error('The engine lock connection ended')))
  await client.connect()
  const started = Date.now()
  let waited = false
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>('select pg_try_advisory_lock(hashtextextended($1, 0)) as locked', [engineLockName])
    if (rows[0]?.locked) {
      if (waited) log('info', 'engine lock acquired', { waitedMs: Date.now() - started })
      return {
        async release() {
          if (released) return
          released = true
          await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [engineLockName]).catch(() => undefined)
          await client.end().catch(() => undefined)
        },
      }
    }
    if (Date.now() - started >= options.waitMs) break
    if (!waited) log('warn', 'another engine holds this database; waiting for it to stop', { waitMs: options.waitMs })
    waited = true
    await sleep(retryMs)
  }
  released = true
  await client.end().catch(error => log('warn', 'closing the engine lock connection failed', errorFields(error)))
  return null
}
