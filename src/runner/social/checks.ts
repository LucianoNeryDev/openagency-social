import type { Page, Response } from 'playwright-core'
import { ScriptError } from '../executor.js'

// What makes the runner stop and leave an account alone. It never tries to
// solve or get around any of these: a person does, on the runner's screen.

const signInPath = /^\/(uas\/)?(login|signin|sign-in|authwall|accounts\/login|i\/flow\/login|login\/)/i
const checkPath = /^\/(checkpoint|challenge|captcha|account\/access|accounts\/suspended|verify|safety\/)/i
const checkText = /unusual (activity|traffic)|attivit[aà] (insolita|sospetta)|verify (that )?you('| a)re (a )?human|verifica (di essere|che sei) (una persona|umano)|security (check|verification)|controllo di sicurezza|confirm it'?s you|conferma la tua identit[aà]|drag the (puzzle|slider)|trascina il (puzzle|cursore)/i
const limitText = /too many (requests|attempts)|troppe (richieste|tentativi)|rate limit|you('| a)re doing that too much|try again later|riprova pi[uù] tardi|temporarily (restricted|limited)|temporaneamente (limitato|bloccato)/i
const captcha = 'iframe[src*="captcha" i], iframe[src*="arkoselabs" i], iframe[title*="captcha" i], iframe[title*="challenge" i], #captcha-internal, [id^="captcha" i], .captcha_verify_container, [data-e2e*="captcha" i]'

/** Throws `signed_out`, `challenge` or `rate_limited` when the page is one of those. */
export async function assertUsable(page: Page, response?: Response | null) {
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
  // Only dialogs, alerts and headings: a comment saying "try again later" is not the site saying it.
  const notices = page.locator('[role="alert"], [role="alertdialog"], [role="dialog"] h1, [role="dialog"] h2, main h1, body > h1, h1')
  if (await notices.filter({ hasText: checkText }).first().isVisible().catch(() => false)) throw new ScriptError('challenge', 'The site asks for a check')
  if (await notices.filter({ hasText: limitText }).first().isVisible().catch(() => false)) throw new ScriptError('rate_limited', 'The site asks to slow down')
}
