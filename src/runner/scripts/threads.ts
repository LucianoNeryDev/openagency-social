import type { Page } from 'playwright-core'
import type { Profiles } from '../browser.js'
import type { Script, ScriptContext } from '../executor.js'
import { mediaNumber } from '../social/sites/threads.js'
import { answerTotp, clickable, codeInput, ensureLogin, findOwnPost, hasCookie, holdsText, linkMatching, need, open, postParts, typeInto, waitPressable, writtenSince } from './common.js'

// Threads' web app, driven like a person would, without the API. An account
// signs in with its own Threads login or the Instagram login it is linked to.
// Selectors follow threads.com as of 2026-10; when they drift the script stops
// for a person before posting.
const site = ['https://www.threads.com', 'https://www.threads.net']
/** The number behind a post's code begins with the time it was made, in milliseconds since August 2011 (Instagram's IDs). */
function writtenAt(code: string) {
  const number = mediaNumber(code)
  return number === null ? null : Number(BigInt(number) >> 23n) + 1_314_220_021_721
}
const signedIn = (page: Page) => hasCookie(page, site, ['sessionid'])
const postButton = /^(post|pubblica)$/i
const addToThread = /^(add to thread|aggiungi al thread)$/i

async function login(page: Page, context: ScriptContext) {
  // The plain form (not the choice screen); it takes the Instagram login of Instagram-linked accounts too.
  await ensureLogin(page, context, 'https://www.threads.com/login/?show_toa_choice_screen=false&variant=toa', () => signedIn(page), async () => {
    await page.locator('input[autocomplete="username"], input[name="username"]').first().fill(context.secret.username!, { timeout: 15_000 })
    await page.locator('input[type="password"]').first().fill(context.secret.password!)
    await page.keyboard.press('Enter')
    await answerTotp(page, context, page.locator(codeInput))
  })
}

export function threadsScripts(profiles: Profiles): Record<'login' | 'publish_post', Script> {
  return {
    async login(context) {
      await login(await profiles.page(context.action.account.id), context)
    },

    async publish_post(context) {
      const { action } = context
      // A thread (`format: thread`) is written in one composer, a post per part, and sent with one click; media go with the first.
      const parts = postParts(action)
      const started = Date.now()
      const page = await profiles.page(action.account.id)
      await login(page, context)
      // Threads' own share intent opens the composer; the text is typed, not passed in the URL.
      await open(page, 'https://www.threads.com/intent/post')

      const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('[contenteditable="true"]') })
      const editors = dialog.locator('[contenteditable="true"]')
      const editor = await need(context, editors, 'composer did not open')
      await typeInto(page, editor, parts[0]!)
      if (context.files.length) {
        const input = await need(context, dialog.locator('input[type="file"]'), 'media input missing', { state: 'attached' })
        await input.setInputFiles(context.files)
      }
      for (let index = 1; index < parts.length; index++) {
        // "Add to thread" under the last post opens the next one.
        const add = await need(context, dialog.getByText(addToThread), 'add-to-thread missing')
        await add.click()
        await need(context, editors.nth(index), `thread post ${index + 1} did not open`)
        await typeInto(page, editors.nth(index), parts[index]!)
      }
      const post = dialog.getByRole('button', { name: postButton })
      await waitPressable(page, context, post, 'post button stays disabled (upload or length)')

      await clickable(context, post.last(), 'something covers the post button')
      await holdsText(context, parts.map((text, index) => ({ editor: editors.nth(index), text })))
      context.visible()
      await post.last().click()
      // The "Posted" toast's View link carries the post's code; for a thread it may name a later post, so the profile is read instead.
      if (parts.length === 1) {
        const toast = await linkMatching(page.locator('[role="alert"] a[href*="/post/"], [role="status"] a[href*="/post/"]'), /\/@[^/]+\/post\/([A-Za-z0-9_-]+)/, 30_000)
        if (toast) return { externalId: toast[1]!, url: `https://www.threads.com/@${action.account.handle}/post/${toast[1]}` }
      }
      await editor.waitFor({ state: 'detached', timeout: 60_000 })

      // The receipt is the thread's first post, recognised by its text.
      await page.goto(`https://www.threads.com/@${action.account.handle}`, { waitUntil: 'domcontentloaded' })
      const found = await findOwnPost(page.locator('[data-pressable-container="true"]'), 'a[href*="/post/"]', /\/post\/([A-Za-z0-9_-]+)/, parts[0]!, code => writtenSince(started, writtenAt(code)))
      if (found) return { externalId: found[1]!, url: `https://www.threads.com/@${action.account.handle}/post/${found[1]}` }
      // Posted (the composer closed) but the receipt could not be read: the runner's action ID stands in.
      return undefined
    },
  }
}
