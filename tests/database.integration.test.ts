import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import { createDatabase } from '../src/db/client.js'
import { acquireEngineLock, engineLockName, type EngineLock } from '../src/db/engine-lock.js'
import { media } from '../src/db/schema.js'
import { mediaChunkBytes, storeMedia } from '../src/media.js'
import { mp4 } from './fixtures/mp4.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

describe.skipIf(!required)('database connections on PostgreSQL 17', { timeout: 60_000 }, () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  const opened: { end(): Promise<void> }[] = []
  const locks: EngineLock[] = []

  beforeAll(async () => { fixture = await postgresFixture() }, 180_000)
  afterAll(async () => {
    await Promise.all(locks.map(lock => lock.release()))
    await Promise.all(opened.map(pool => pool.end().catch(() => undefined)))
    await fixture?.cleanup()
  }, 30_000)

  const database = (options: Parameters<typeof createDatabase>[1]) => {
    const created = createDatabase(fixture.runtimeUrl, options)
    opened.push(created.pool)
    return created
  }
  const backendsOf = async (query: string) => (await fixture.admin.query<{ pid: number }>(
    'select pid from pg_stat_activity where datname = $1 and usename = $2 and query like $3', ['openagency_social', 'social_runtime', query])).rows.map(row => row.pid)

  it('starts every runtime connection with the statement and idle-in-transaction limits', async () => {
    const { pool } = database({ statementTimeoutMs: 1_500, idleInTransactionTimeoutMs: 1_000, poolMax: 2 })
    const shown = await pool.query<{ statement: string, idle: string }>(
      'select current_setting(\'statement_timeout\') as statement, current_setting(\'idle_in_transaction_session_timeout\') as idle')
    expect(shown.rows[0]).toEqual({ statement: '1500ms', idle: '1s' })
    await expect(pool.query('select pg_sleep(3)')).rejects.toMatchObject({ code: '57014' })
    // A transaction left idle past the limit is ended by the server.
    const client = await pool.connect()
    client.on('error', () => undefined)
    await client.query('begin')
    await delay(2_000)
    await expect(client.query('select 1')).rejects.toBeTruthy()
    client.release(true)
    // Unset, the database's limits for the runtime role apply (30 s and 1 minute, migration 0032); 0 leaves a limit off.
    const defaults = database({})
    expect((await defaults.pool.query('show statement_timeout')).rows[0]).toEqual({ statement_timeout: '30s' })
    expect((await defaults.pool.query('show idle_in_transaction_session_timeout')).rows[0]).toEqual({ idle_in_transaction_session_timeout: '1min' })
    const off = database({ statementTimeoutMs: 0 })
    expect((await off.pool.query('show statement_timeout')).rows[0]).toEqual({ statement_timeout: '0' })
  })

  it('stores a slow upload past the idle-in-transaction limit', async () => {
    const { db } = database({ idleInTransactionTimeoutMs: 1_000 })
    const context = { db } as unknown as EngineContext
    const whole = mp4({ mdatBytes: mediaChunkBytes + 1_000 })
    async function* slowly() {
      yield whole.subarray(0, mediaChunkBytes)
      // Longer than the session's idle limit, while the transaction waits for the client.
      await delay(1_800)
      yield whole.subarray(mediaChunkBytes)
    }
    const stored = await storeMedia(context, `org-${randomBytes(4).toString('hex')}`, 'slow.mp4', 'video/mp4', slowly())
    expect(stored.sizeBytes).toBe(whole.length)
    expect((await db.select({ id: media.id }).from(media)).map(row => row.id)).toContain(stored.id)
  })

  it('survives an idle connection the server ends', async () => {
    const { pool } = database({})
    await pool.query('select 1 as marker_idle_test')
    const pids = await backendsOf('select 1 as marker_idle_test')
    expect(pids.length).toBeGreaterThan(0)
    for (const pid of pids) await fixture.admin.query('select pg_terminate_backend($1)', [pid])
    // Without the pool's error handler the idle client's error would surface as an uncaught exception.
    await delay(300)
    expect((await pool.query<{ one: number }>('select 1 as one')).rows[0]).toEqual({ one: 1 })
  })

  it('lets one engine hold the database: a second waits, then gives up or takes over', async () => {
    const lost: unknown[] = []
    const first = await acquireEngineLock(fixture.runtimeUrl, { waitMs: 0, onLost: error => lost.push(error) })
    expect(first).not.toBeNull()
    locks.push(first!)
    const started = Date.now()
    expect(await acquireEngineLock(fixture.runtimeUrl, { waitMs: 300, retryMs: 50, onLost: () => undefined })).toBeNull()
    expect(Date.now() - started).toBeGreaterThanOrEqual(300)
    // The old engine stops while the new one waits: the new one takes over.
    setTimeout(() => void first!.release(), 200)
    const second = await acquireEngineLock(fixture.runtimeUrl, { waitMs: 5_000, retryMs: 50, onLost: error => lost.push(error) })
    expect(second).not.toBeNull()
    locks.push(second!)
    expect(lost).toEqual([])
    // The lock's connection ends: the engine is told, once.
    const holders = await fixture.admin.query<{ pid: number }>(
      'select pid from pg_locks where locktype = \'advisory\' and granted and objid = (hashtextextended($1, 0) & 4294967295)::bigint::oid', [engineLockName])
    expect(holders.rows).toHaveLength(1)
    await fixture.admin.query('select pg_terminate_backend($1)', [holders.rows[0]!.pid])
    await delay(500)
    expect(lost).toHaveLength(1)
    const third = await acquireEngineLock(fixture.runtimeUrl, { waitMs: 0, onLost: () => undefined })
    expect(third).not.toBeNull()
    locks.push(third!)
  })
})
