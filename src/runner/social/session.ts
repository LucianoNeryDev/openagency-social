import type { Page } from 'playwright-core'
import type { Profiles } from '../browser.js'
import { ScriptError, type ScriptContext } from '../executor.js'
import { hasCookie } from '../scripts/common.js'
import { assertUsable } from './checks.js'

/** The cookie that says a profile is signed in. */
export interface SignedIn {
  urls: string[]
  cookie: string
}

export interface SiteSession {
  /** The account's page, already signed in. */
  page(context: ScriptContext): Promise<Page>
}

/**
 * Reading and answering never type a password: repeated sign-ins are what
 * gets accounts locked. A profile without a session stops with `signed_out`,
 * and a person signs it in.
 */
export function siteSession(profiles: Profiles, signedIn: SignedIn): SiteSession {
  return {
    async page(context) {
      const page = await profiles.page(context.action.account.id)
      if (!await hasCookie(page, signedIn.urls, [signedIn.cookie])) throw new ScriptError('signed_out', 'The account is not signed in')
      return page
    },
  }
}

/** Opens a page and waits for the element that proves it is the expected one. */
export async function visit(page: Page, url: string, ready: string) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' })
  await assertUsable(page, response)
  if (!await page.locator(ready).count()) await assertUsable(page, null, { headings: true })
  if (!await page.locator(ready).first().waitFor({ state: 'attached', timeout: 30_000 }).then(() => true, () => false)) {
    await assertUsable(page, null, { headings: true })
    throw new ScriptError('layout_changed', `${new URL(url).host}${new URL(url).pathname} is not the page the runner knows`)
  }
  // A human glance before doing anything.
  await page.waitForTimeout(800 + Math.floor(Math.random() * 1_200))
}
