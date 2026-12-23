import type { Page, Response } from 'playwright-core'
import { ScriptError } from '../executor.js'

// What makes the runner stop and leave an account alone. It never tries to
// solve or get around any of these: a person does, on the runner's screen.

const signInPath = /^\/(uas\/)?(login|signin|sign-in|authwall|accounts\/login|i\/flow\/login|login\/)/i
const checkPath = /^\/(checkpoint|challenge|captcha|account\/access|accounts\/suspended|verify|safety\/)/i
const checkText = /unusual (activity|traffic)|attivit[aà] (insolita|sospetta)|verify (that )?you('| a)re (a )?human|verifica (di essere|che sei) (una persona|umano)|security (check|verification)|controllo di sicurezza|confirm it'?s you|conferma la tua identit[aà]|drag the (puzzle|slider)|trascina il (puzzle|cursore)/i
const limitText = /too many (requests|attempts)|troppe (richieste|tentativi)|rate limit|you('| a)re doing that too much|try again later|riprova pi[uù] tardi|temporarily (restricted|limited)|temporaneamente (limitato|bloccato)/i
const captcha = 'iframe[src*="captcha" i], iframe[src*="arkoselabs" i], iframe[title*="captcha" i], iframe[title*="challenge" i], #captcha-internal, [id^="captcha" i], .captcha_verify_container, [data-e2e*="captcha" i]'

// Where a heading is something a person posted, not the site speaking.
const content = 'article, li, shreddit-post, shreddit-comment, [data-pressable-container], [data-e2e*="comment"], [data-e2e*="video"], '
  + '[data-test-id*="pin"], [data-test-id*="closeup"], [data-test-id*="comment"], .feed-shared-update-v2, [data-urn], [role="feed"]'

/** The page's own headings that say something of this kind. */
async function headingSays(page: Page, pattern: RegExp) {
  return await page.locator('h1').filter({ hasText: pattern }).evaluateAll((elements, content) =>
    (elements as unknown as Array<{ closest(selector: string): unknown, getClientRects(): { length: number } }>)
      .some(element => element.getClientRects().length > 0 && !element.closest(content)), content).catch(() => false)
}

/**
 * Throws `signed_out`, `challenge` or `rate_limited` when the page is one of
 * those. Only the site's notices count: alerts and dialogs, and, on a page
 * that is not the expected one (`headings`), its own headings. A post titled
 * "Security check" is not a check.
 */
export async function assertUsable(page: Page, response?: Response | null, { headings = false }: { headings?: boolean } = {}) {
  if (response?.status() === 429) throw new ScriptError('rate_limited', 'The site answered 429 (too many requests)')
  const path = new URL(page.url()).pathname
  if (signInPath.test(path)) throw new ScriptError('signed_out', 'The site asks to sign in')
  if (checkPath.test(path)) throw new ScriptError('challenge', 'The site asks for a check')
  // Invisible anti-bot frames are ordinary; only one a person would have to use counts.
  const frames = page.locator(captcha)
  for (let index = 0; index < Math.min(await frames.count(), 5); index++) {
    const box = await frames.nth(index).boundingBox().catch(() => null)
    if (box && box.width > 150 && box.height > 100 && await frames.nth(index).isVisible()) throw new ScriptError('challenge', 'The site shows a CAPTCHA')
  }
  const notices = page.locator('[role="alert"], [role="alertdialog"], [role="dialog"] h1, [role="dialog"] h2')
  const says = async (pattern: RegExp) => await notices.filter({ hasText: pattern }).first().isVisible().catch(() => false)
    || (headings && await headingSays(page, pattern))
  if (await says(checkText)) throw new ScriptError('challenge', 'The site asks for a check')
  if (await says(limitText)) throw new ScriptError('rate_limited', 'The site asks to slow down')
}
