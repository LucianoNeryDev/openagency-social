import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bulkLimits, createDatabase, raiseLimits } from '../src/db/client.js'
import { databaseTimeoutOf } from '../src/errors.js'
import { backupRole, migrationsFolder, migratorRole, postgresFixture, runtimeRole } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const databaseName = 'openagency_social'

/** Session limits by role (migration 0032, docs/deploy.md#database-timeouts). */
describe.skipIf(!required)('database timeouts by role on PostgreSQL 17', { timeout: 120_000 }, () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  const opened: { end(): Promise<void> }[] = []

  beforeAll(async () => {
    fixture = await postgresFixture()
    await fixture.admin.query(`GRANT CONNECT ON DATABASE ${databaseName} TO ${backupRole}`)
  }, 180_000)
  afterAll(async () => {
    await Promise.all(opened.map(pool => pool.end().catch(() => undefined)))
    await fixture?.cleanup()
  }, 60_000)

  // A new pool: role and database settings reach sessions that start after the migration.
  const sessionOf = (role: string) => {
    const pool = fixture.pool(role, databaseName)
    opened.push(pool)
    return pool
  }
  const limitsOf = async (pool: pg.Pool) => (await pool.query<{ statement: string, lock: string, idle: string, session: string }>(`select
    current_setting('statement_timeout') as statement, current_setting('lock_timeout') as lock,
    current_setting('idle_in_transaction_session_timeout') as idle, current_setting('idle_session_timeout') as session`)).rows[0]
  const engine = () => {
    const created = createDatabase(fixture.runtimeUrl)
    opened.push(created.pool)
    return created
  }

  it('gives each role its limits: runtime and backup the database defaults, the migrator its own', async () => {
    expect(await limitsOf(sessionOf(runtimeRole))).toEqual({ statement: '30s', lock: '5s', idle: '1min', session: '0' })
    expect(await limitsOf(sessionOf(backupRole))).toEqual({ statement: '30s', lock: '5s', idle: '1min', session: '0' })
    expect(await limitsOf(sessionOf(migratorRole))).toEqual({ statement: '0', lock: '5s', idle: '5min', session: '0' })
    // The engine's pool sends no limits of its own unless configured to: the database's apply.
    expect(await limitsOf(engine().pool)).toEqual({ statement: '30s', lock: '5s', idle: '1min', session: '0' })
  })

  it('cancels a runtime statement at 30 s, while bulk work raised past it finishes', async () => {
    const { db } = engine()
    const started = Date.now()
    const [plain, raised] = await Promise.allSettled([
      db.execute(sql`select pg_sleep(31)`),
      db.transaction(async transaction => {
        await raiseLimits(transaction, bulkLimits)
        await transaction.execute(sql`select pg_sleep(31)`)
        return (await transaction.execute<{ statement: string, lock: string }>(sql`select current_setting('statement_timeout') as statement,
          current_setting('lock_timeout') as lock`)).rows[0]
      }),
    ])
    expect(plain.status).toBe('rejected')
    expect(databaseTimeoutOf((plain as PromiseRejectedResult).reason)).toBe('statement_timeout')
    expect(raised).toEqual({ status: 'fulfilled', value: { statement: '5min', lock: '30s' } })
    expect(Date.now() - started).toBeGreaterThanOrEqual(30_000)
    // SET LOCAL ends with its transaction: the pool's next session is back at the default.
    expect((await db.execute<{ statement: string }>(sql`select current_setting('statement_timeout') as statement`)).rows[0]).toEqual({ statement: '30s' })
  })

  it('gives up a runtime lock wait at 5 s, while a raised one waits it out', async () => {
    const { db } = engine()
    const holder = await sessionOf(migratorRole).connect()
    try {
      await holder.query('begin')
      await holder.query('lock table channels in access exclusive mode')
      const started = Date.now()
      const plain = await db.execute(sql`select count(*) from channels`).then(() => 'read', (error: unknown) => databaseTimeoutOf(error))
      expect(plain).toBe('lock_timeout')
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900)
      setTimeout(() => void holder.query('commit'), 1_000)
      const raised = await db.transaction(async transaction => {
        await raiseLimits(transaction, { lockMs: bulkLimits.lockMs })
        return (await transaction.execute<{ count: string }>(sql`select count(*) from channels`)).rows[0]
      })
      expect(raised).toEqual({ count: '0' })
    } finally {
      holder.release()
    }
  })

  it('ends a transaction left idle without ending the process, and keeps serving', async () => {
    const { db } = engine()
    const outcome = await db.transaction(async transaction => {
      await transaction.execute(sql`select set_config('idle_in_transaction_session_timeout', '300', true)`)
      // Idle in the transaction past its limit, as a request stuck on a slow call would be: the server ends the session.
      await delay(1_000)
      await transaction.execute(sql`select 1`)
    }).then(() => 'committed', () => 'failed')
    expect(outcome).toBe('failed')
    expect((await db.execute<{ one: number }>(sql`select 1 as one`)).rows[0]).toEqual({ one: 1 })
  })

  it('fails a migration queued behind a lock after 5 s and leaves the database as it was', async () => {
    // The real migrations plus one that needs channels' exclusive lock after creating a table.
    const folder = mkdtempSync(join(tmpdir(), 'social-migrations-'))
    try {
      cpSync(migrationsFolder, folder, { recursive: true })
      writeFileSync(join(folder, '9999_lock_probe.sql'), 'CREATE TABLE "lock_probe" ("id" integer);--> statement-breakpoint\nALTER TABLE "channels" ADD COLUMN "lock_probe" integer;')
      const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ idx: number, when: number }> }
      const last = journal.entries.at(-1)!
      journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: '9999_lock_probe' } as typeof last)
      writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
      const applied = async () => Number((await fixture.migrator.query<{ count: string }>('select count(*) from drizzle.__drizzle_migrations')).rows[0]!.count)
      const before = await applied()

      // The running engine reads channels in a transaction: the migration's ALTER TABLE has to wait for it.
      const reader = await sessionOf(runtimeRole).connect()
      await reader.query('begin')
      await reader.query('select count(*) from channels')
      const started = Date.now()
      const failed = await migrate(drizzle(sessionOf(migratorRole)), { migrationsFolder: folder }).then(() => 'migrated', (error: unknown) => databaseTimeoutOf(error))
      expect(failed).toBe('lock_timeout')
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900)
      // The reader was never blocked behind it for longer, and nothing of the run stayed.
      await reader.query('commit')
      reader.release()
      expect(await applied()).toBe(before)
      expect((await fixture.migrator.query(`select to_regclass('public.lock_probe') as probe`)).rows[0]).toEqual({ probe: null })

      // Run again once the traffic lets it: it applies.
      await migrate(drizzle(sessionOf(migratorRole)), { migrationsFolder: folder })
      expect(await applied()).toBe(before + 1)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
