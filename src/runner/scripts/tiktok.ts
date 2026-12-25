import type { Page } from 'playwright-core'
import type { Profiles } from '../browser.js'
import { ScriptError, type Script, type ScriptContext } from '../executor.js'
import { totp } from '../totp.js'
import { clickable, clickIfVisible, holdsText, writtenSince } from './common.js'

// TikTok's web UI, driven like a person would. Selectors follow TikTok Studio
// as of 2026-10; when they drift the script stops for a person (needs_human)
// instead of guessing, before the visible step.
const studioUpload = 'https://www.tiktok.com/tiktokstudio/upload?from=webapp'
const loginUrl = 'https://www.tiktok.com/login/phone-or-email/email'
const photoTab = /^(foto|photos?|immagini|images)$/i

async function signedIn(page: Page) {
  const cookies = await page.context().cookies('https://www.tiktok.com')
  return cookies.some(cookie => cookie.name === 'sessionid' && cookie.value.length > 0)
}

async function login(page: Page, context: ScriptContext) {
  if (await signedIn(page)) return
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' })
  try {
    // Connected without a password: straight to the person (TikTok's QR code is the reliable way).
    if (!context.secret.username) throw new Error('No password stored')
    await page.locator('input[name="username"]').fill(context.secret.username, { timeout: 15_000 })
    await page.locator('input[type="password"]').fill(context.secret.password!)
    await page.locator('button[data-e2e="login-button"]').click()
    const code = page.locator('input[placeholder*="code" i], input[autocomplete="one-time-code"]')
    if (context.secret.totp && await code.first().isVisible({ timeout: 8_000 }).catch(() => false)) {
      await code.first().fill(totp(context.secret.totp))
      await page.keyboard.press('Enter')
    }
    await page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 15_000 })
  } catch {
    // CAPTCHA, a device check or a changed form: a person finishes the login.
  }
  if (!await signedIn(page)) await context.needHuman('login checkpoint', () => signedIn(page))
}

/**
 * Closes TikTok Studio's pop-ups (the automatic content check offer, the
 * react-joyride feature tour seen from 2026-11-06) that cover the caption. A
 * button that dismisses wins (the tour's skip, close or next); Escape is the
 * fallback. Turning on the content check is also fine: posting then waits
 * for it, which the publish step already handles.
 */
async function closeModals(page: Page) {
  const overlay = page.locator('.TUXModal-overlay[data-transition-status="open"], [data-floating-ui-portal] [role="dialog"], .react-joyride__overlay, .react-joyride__tooltip')
  for (let round = 0; round < 10 && await overlay.first().isVisible({ timeout: 1_500 }).catch(() => false); round++) {
    const dismiss = page.locator('[data-floating-ui-portal]').getByRole('button', { name: /^(annulla|cancel|non ora|not now|ok|chiudi|close|ho capito|got it|attiva|turn on)$/i })
      .or(page.locator('.react-joyride__tooltip [data-action="skip"], .react-joyride__tooltip [data-action="close"]'))
      .or(page.locator('.react-joyride__tooltip [data-action="primary"]'))
    // A button that moves or detaches while pressed must not end the whole post: the next round looks again.
    if (await dismiss.first().isVisible().catch(() => false)) await dismiss.first().click({ timeout: 5_000 }).catch(() => undefined)
    else await page.keyboard.press('Escape')
    await page.waitForTimeout(500)
    // A tour step without buttons closes on a click on its overlay.
    const tour = page.locator('.react-joyride__overlay')
    if (await tour.first().isVisible().catch(() => false)) await tour.first().click({ position: { x: 5, y: 5 } }).catch(() => undefined)
  }
}

/** TikTok's IDs begin with the time they were given, in seconds. */
const writtenAt = (id: string) => Number(BigInt(id) >> 32n) * 1_000

/**
 * The newest video or photo post on the account's profile, if this action
 * made it. The first one there may be pinned, and a new one takes a while to
 * show: until then the newest is the one before. Null when it does not show
 * in about two minutes.
 */
async function newestPost(page: Page, handle: string, started: number) {
  for (let tries = 0; tries < 6; tries++) {
    if (tries) await page.waitForTimeout(20_000)
    // The post is out by now: a profile that does not load only leaves its address unknown.
    if (!await page.goto(`https://www.tiktok.com/@${handle}`, { waitUntil: 'domcontentloaded' }).catch(() => null)) continue
    const links = page.locator('a[href*="/video/"], a[href*="/photo/"]')
    await links.first().waitFor({ state: 'attached', timeout: 30_000 }).catch(() => undefined)
    const posts = (await links.evaluateAll(nodes => nodes.map(node => node.getAttribute('href') ?? ''))).flatMap((href) => {
      const [, owner, kind, id] = href.match(/\/@([^/]+)\/(video|photo)\/(\d+)/) ?? []
      return id && owner!.toLowerCase() === handle.toLowerCase() && writtenSince(started, writtenAt(id)) ? [{ kind: kind!, id }] : []
    })
    if (posts.length) return posts.reduce((newest, post) => BigInt(post.id) > BigInt(newest.id) ? post : newest)
  }
  return null
}

export function tiktokScripts(profiles: Profiles): Record<'login' | 'publish_post', Script> {
  return {
    async login(context) {
      const page = await profiles.page(context.action.account.id)
      await login(page, context)
    },

    async publish_post(context) {
      const { action } = context
      // `format: photo` is TikTok's photo mode: 1 to 35 images in one post. Otherwise one video.
      const photo = action.format === 'photo'
      if (photo && (!context.files.length || context.files.length > 35 || action.media.some(file => file.mimeType === 'video/mp4'))) {
        throw new ScriptError('unsupported_media', 'TikTok photo posts take 1 to 35 JPEG or PNG images')
      }
      if (!photo && (context.files.length !== 1 || action.media[0]?.mimeType !== 'video/mp4')) throw new ScriptError('unsupported_media', 'TikTok posts need exactly one MP4 video')
      const started = Date.now()
      const page = await profiles.page(action.account.id)
      await login(page, context)
      await page.goto(studioUpload, { waitUntil: 'domcontentloaded' })

      // Studio's upload page takes photos on the same input once its photo tab is chosen, where it shows one.
      if (photo) await clickIfVisible(page.getByRole('tab', { name: photoTab }).or(page.getByRole('button', { name: photoTab })), 5_000).catch(() => false)
      const input = page.locator('input[type="file"]').first()
      await input.waitFor({ state: 'attached', timeout: 30_000 }).catch(() => undefined)
      if (!await input.count()) await context.needHuman('upload page changed', async () => await page.locator('input[type="file"]').count() > 0)
      await page.locator('input[type="file"]').first().setInputFiles(photo ? context.files : context.files[0]!)

      const post = page.locator('button[data-e2e="post_video_button"]')
      const ready = () => post.isEnabled({ timeout: 1_000 }).catch(() => false)
      for (let waited = 0; !(await ready()) && waited < 300; waited += 2) await page.waitForTimeout(2_000)
      if (!await ready()) await context.needHuman('upload did not finish', ready)

      await closeModals(page)
      const caption = page.locator('[contenteditable="true"]').first()
      // A new kind of pop-up over the caption goes to a person; before, the click timed out and the post failed as `script_error`.
      await clickable(context, caption, 'a pop-up covers the caption', () => closeModals(page))
      await caption.click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.press('Delete')
      await page.keyboard.insertText(action.content)

      await closeModals(page)
      await clickable(context, post, 'a pop-up covers the post button', () => closeModals(page))
      await holdsText(context, [{ editor: caption, text: action.content }])
      context.visible()
      await post.click()
      // TikTok may ask to confirm before posting while its content check runs.
      const confirm = page.getByRole('button', { name: /post now|pubblica ora/i })
      if (await confirm.isVisible({ timeout: 5_000 }).catch(() => false)) await confirm.click()
      await page.waitForURL(/tiktokstudio\/content|\/@/, { timeout: 120_000 })

      // Its newest post on the profile is the receipt (a photo post's link says /photo/). Published but not shown there yet: the runner's action ID stands in.
      const published = await newestPost(page, action.account.handle, started)
      return published ? { externalId: published.id, url: `https://www.tiktok.com/@${action.account.handle}/${published.kind}/${published.id}` } : undefined
    },
  }
}
