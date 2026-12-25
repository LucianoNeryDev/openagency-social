import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type BrowserContext } from 'playwright-core'

/**
 * One persistent Chromium profile per account, shown on the runner's X
 * display so a person can take over through noVNC. Profiles survive restarts,
 * so logins are rare.
 */
export class Profiles {
  private open: { accountId: string, context: BrowserContext } | null = null

  constructor(private readonly directory: string, private readonly executablePath?: string) {}

  /**
   * Drops the locks a killed runner's Chromium left in the profiles. Chromium
   * clears one of a dead process by itself, but not one made under another
   * host name: after the host was renamed every read of that account failed,
   * through every restart. Only for a runner that has just started and is
   * alone on this directory (the start script holds a lock on it): with a
   * Chromium still running, two would write one profile and corrupt it.
   * Returns how many profiles were locked.
   */
  clearStaleLocks() {
    if (this.open) throw new Error('A browser is open')
    let cleared = 0
    for (const profile of readdirSync(this.directory, { withFileTypes: true })) {
      if (!profile.isDirectory()) continue
      const dir = join(this.directory, profile.name)
      // Links that point nowhere, so looked for by name.
      const locks = readdirSync(dir).filter(name => ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].includes(name))
      for (const name of locks) rmSync(join(dir, name), { force: true })
      if (locks.length) cleared++
    }
    return cleared
  }

  async context(accountId: string) {
    if (!/^[0-9a-f-]{36}$/.test(accountId)) throw new Error('Invalid account ID')
    if (this.open?.accountId === accountId) return this.open.context
    await this.close()
    const dir = join(this.directory, accountId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const context = await chromium.launchPersistentContext(dir, {
      headless: false,
      ...(this.executablePath ? { executablePath: this.executablePath } : {}),
      viewport: { width: 1280, height: 800 },
      locale: 'it-IT',
      timezoneId: 'Europe/Rome',
      acceptDownloads: false,
      // No remote debugging port and no extensions: the only control channel is
      // Playwright's pipe. Without the automation flag the profile looks like the
      // account owner's normal browser, which it is.
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--no-first-run', '--disable-extensions', '--disable-blink-features=AutomationControlled', '--window-position=0,0', '--window-size=1280,860'],
    })
    this.open = { accountId, context }
    return context
  }

  async page(accountId: string) {
    const context = await this.context(accountId)
    return context.pages()[0] ?? context.newPage()
  }

  /** The account's page when its browser is open. Never opens one. */
  current(accountId: string) {
    return this.open?.accountId === accountId ? this.open.context.pages()[0] ?? null : null
  }

  /** Deletes an account's profile (cookies, sessions, cache), closing it first when it is the open one. */
  async remove(accountId: string) {
    if (!/^[0-9a-f-]{36}$/.test(accountId)) throw new Error('Invalid account ID')
    if (this.open?.accountId === accountId) await this.close()
    await rm(join(this.directory, accountId), { recursive: true, force: true })
  }

  async close() {
    const current = this.open
    this.open = null
    await current?.context.close().catch(() => undefined)
  }
}
