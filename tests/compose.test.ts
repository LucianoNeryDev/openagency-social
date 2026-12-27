import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

// The README's one-command quickstart must not rot: the compose file, the
// database init script and the README agree on roles, database name, ports
// and the engine's required environment (docs/deploy.md).
describe('docker-compose quickstart', () => {
  it('creates the roles and database the migrate and engine services connect as', async () => {
    const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8')
    const init = await readFile(new URL('../deploy/compose/init.sql', import.meta.url), 'utf8')
    const fromInit = (pattern: RegExp) => init.match(pattern)?.[1] ?? ''
    const migrator = fromInit(/CREATE ROLE (\w+) LOGIN PASSWORD 'compose-migrator-pw'/)
    const runtime = fromInit(/CREATE ROLE (\w+) LOGIN PASSWORD 'compose-runtime-pw'/)
    const database = fromInit(/CREATE DATABASE (\w+) OWNER/)
    expect(migrator).toBe('social_migrator')
    expect(runtime).toBe('social_runtime')
    expect(database).toBe('openagency_social')
    expect(init).toContain(`SET openagency.migrator_role = '${migrator}'`)
    expect(init).toContain(`SET openagency.runtime_role = '${runtime}'`)
    expect(init).toContain(`GRANT CONNECT ON DATABASE ${database} TO ${migrator}, ${runtime}`)
    expect(compose).toContain(`DATABASE_MIGRATION_URL: postgresql://${migrator}:compose-migrator-pw@db:5432/${database}`)
    expect(compose).toContain(`DATABASE_URL: postgresql://${runtime}:compose-runtime-pw@db:5432/${database}`)
    expect(compose).toContain('./deploy/compose/init.sql:/docker-entrypoint-initdb.d/init.sql:ro')
    expect(compose).toContain('command: ["node", "dist/cli/migrate.js"]')
    expect(compose).toContain('condition: service_completed_successfully')
  })

  it('gives the engine the environment variables the config schema requires', async () => {
    const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8')
    const serviceToken = compose.match(/SERVICE_TOKEN: (.*)/)?.[1]?.trim() ?? ''
    expect(serviceToken.length).toBeGreaterThanOrEqual(32)
    const keysJson = compose.match(/TOKEN_KEYS: '(.*)'/)?.[1] ?? ''
    const keys = JSON.parse(keysJson) as Record<string, string>
    const active = compose.match(/TOKEN_KEY_ACTIVE: (.*)/)?.[1]?.trim() ?? ''
    expect(Object.keys(keys)).toContain(active)
    for (const encoded of Object.values(keys)) expect(Buffer.from(encoded, 'base64')).toHaveLength(32)
    expect(compose).toMatch(/META_REDIRECT_URI: https:\/\//)
    expect(compose).toMatch(/PROVIDER_APP_SECRETS: "\{\}"/)
  })

  it('shows the quickstart in the README above the fold', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
    const at = readme.indexOf('Try it in one command')
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(readme.indexOf('## What it does'))
    expect(readme).toContain('docker compose up -d --wait')
    expect(readme).toContain('https://opensourcealternative.dev/badges/listed.svg')
  })
})
