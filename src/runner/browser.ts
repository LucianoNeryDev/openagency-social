import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type BrowserContext } from 'playwright-core'
import { log } from '../log.js'

/** What a Chromium that ends without cleaning up leaves in its profile, and what makes the next one exit over an in-use profile. */
const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket']

export type LaunchProfile = (directory: string, executablePath?: string) => Promise<BrowserContext>

const launchPersistent: LaunchProfile = (directory, executablePath) => chromium.launchPersistentContext(directory, {
  headless: false,
  ...(executablePath ? { executablePath } : {}),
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

/**
 * One persistent Chromium profile per account, shown on the runner's X
 * display so a person can take over through noVNC. Profiles survive restarts,
 * so logins are rare.
 */
export class Profiles {
  private open: { accountId: string, context: BrowserContext } | null = null
  private queue: Promise<void> = Promise.resolve()
  private readonly launch: LaunchProfile

  constructor(private readonly directory: string, private readonly executablePath?: string, launch?: LaunchProfile) {
    this.launch = launch ?? launchPersistent
  }

  /**
   * One profile operation at a time. A launch that starts while the last
   * browser is still closing (the watchdog closes it under a running script,
   * and the next action starts right after) meets Chromium's in-use lock and
   * exits 21 before Playwright connects.
   */
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  /**
   * Drops the locks a killed Chromium left in the profiles. Chromium clears
   * one of a dead process by itself, but not one made under another host name:
   * after the host was renamed every read of that account failed, through
   * every restart. Only for a runner that has just started and is alone on
   * this directory (the start script holds a lock on it): with a Chromium
   * still running, two would write one profile and corrupt it.
   * Returns how many profiles were locked.
   */
  clearStaleLocks() {
    if (this.open) throw new Error('A browser is open')
    let cleared = 0
    for (const profile of readdirSync(this.directory, { withFileTypes: true })) {
      if (!profile.isDirectory()) continue
      if (this.clearLocks(join(this.directory, profile.name))) cleared++
    }
    return cleared
  }

  /** Links that point nowhere, so looked for by name. */
  private clearLocks(directory: string) {
    const locks = readdirSync(directory).filter(name => lockFiles.includes(name))
    for (const name of locks) rmSync(join(directory, name), { force: true })
    return locks.length
  }

  async context(accountId: string) {
    if (!/^[0-9a-f-]{36}$/.test(accountId)) throw new Error('Invalid account ID')
    return this.run(async () => {
      if (this.open?.accountId === accountId) return this.open.context
      await this.closeOpen()
      const dir = join(this.directory, accountId)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      // A browser that ended badly leaves the in-use lock behind and the next
      // launch exits before Playwright connects. No browser is open here, and
      // the start script keeps one runner on this directory, so a lock is dead.
      if (this.clearLocks(dir)) log('warn', 'stale browser profile locks removed', { profile: accountId })
      const context = await this.launch(dir, this.executablePath)
      this.open = { accountId, context }
      return context
    })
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
    await this.run(async () => {
      if (this.open?.accountId === accountId) await this.closeOpen()
      await rm(join(this.directory, accountId), { recursive: true, force: true })
    })
  }

  async close() {
    await this.run(() => this.closeOpen())
  }

  private async closeOpen() {
    const current = this.open
    this.open = null
    if (!current) return
    await current.context.close().catch(async () => {
      await current.context.browser()?.close().catch(() => undefined)
    })
  }
}
