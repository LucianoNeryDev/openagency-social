import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'
import type { EngineContext } from '../src/context.js'
import * as schema from '../src/db/schema.js'
import { erasedTables, notTenantTables, profileRemovalDelayMs, removeRunnerProfiles } from '../src/erasure.js'

const tables = (Object.values(schema) as unknown[]).filter((value): value is PgTable => value instanceof PgTable).map(table => getTableConfig(table))

describe('tenant erasure', () => {
  it('covers every table that holds tenant data, and names only tables that exist', () => {
    const names = new Set(tables.map(table => table.name))
    // A table holds tenant data when it has an organization column, or references a table that does.
    const tenant = new Set(tables.filter(table => table.columns.some(column => /(^|_)organization_id$/.test(column.name))).map(table => table.name))
    for (let grown = true; grown;) {
      grown = false
      for (const table of tables) {
        if (tenant.has(table.name)) continue
        if (table.foreignKeys.some(key => tenant.has(getTableConfig(key.reference().foreignTable).name))) {
          tenant.add(table.name)
          grown = true
        }
      }
    }
    expect(tenant.size).toBeGreaterThan(25)
    for (const name of tenant) expect(erasedTables, `${name} holds tenant data: add it to erasedTables in src/erasure.ts`).toContain(name)
    for (const name of names) {
      expect(erasedTables.includes(name as never) || name in notTenantTables, `${name}: add it to erasedTables or notTenantTables in src/erasure.ts`).toBe(true)
    }
    for (const name of [...erasedTables, ...Object.keys(notTenantTables)]) expect(names, name).toContain(name)
    expect(new Set(erasedTables).size).toBe(erasedTables.length)
  })

  it('deletes children before the rows they reference', () => {
    for (const table of tables.filter(table => erasedTables.includes(table.name as never))) {
      for (const key of table.foreignKeys) {
        const parent = getTableConfig(key.reference().foreignTable).name
        if (parent === table.name || !erasedTables.includes(parent as never)) continue
        expect(erasedTables.indexOf(table.name as never), `${table.name} before ${parent}`).toBeLessThan(erasedTables.indexOf(parent as never))
      }
    }
  })

  it('asks the runner again after 15 minutes, doubling to a day, and never gives up', () => {
    expect([1, 2, 3, 4, 10, 100].map(profileRemovalDelayMs)).toEqual([15, 30, 60, 120, 1440, 1440].map(minutes => minutes * 60_000))
  })

  it('leaves the removal queue alone without a runner', async () => {
    const db = new Proxy({}, { get: vi.fn(() => { throw new Error('database touched') }) })
    expect(await removeRunnerProfiles({ db } as unknown as EngineContext, ['6b1f4c0e-8a52-4d3c-9b7e-2f1a3c4d5e6f'])).toEqual({ removed: 0, pending: 1 })
  })
})
