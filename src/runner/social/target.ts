import type { ElementHandle, Locator, Page } from 'playwright-core'
import { ScriptError } from '../executor.js'

// Proving which element an answer goes to. Everything here fails closed: an
// answer is typed only into a box, and sent only with a button, that the page
// shows to belong to the comment asked for. Marks are attributes the runner
// sets for one action on the page it just loaded.

/** A button, by CSS and, where the site has nothing better, by its words. */
export interface Control {
  selector: string
  text?: RegExp
}

export const marked = (kind: 'target' | 'editor' | 'region' | 'submit', nonce: string) => `[data-oa-${kind}="${nonce}"]`

export const unconfirmed = (detail: string) => new ScriptError('target_unconfirmed', detail)

// The browser's types are not in this project's `lib`: only what is used here.
interface PageElement {
  parentElement: PageElement | null
  previousElementSibling: PageElement | null
  getRootNode(): unknown
  matches(selector: string): boolean
  querySelector(selector: string): unknown
  querySelectorAll(selector: string): Iterable<unknown>
  closest(selector: string): PageElement | null
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  getClientRects(): { length: number }
}

function controls(scope: Page | Locator, control: Control) {
  const found = scope.locator(control.selector)
  return control.text ? found.filter({ hasText: control.text }) : found
}

/**
 * Marks the items that are this comment and returns how many there are: in
 * each, the first element matching every `mark` has the value it must end with.
 */
export async function markOne(page: Page, item: string, nonce: string, marks: Array<{ selector: string, attr: string, ends: string }>) {
  return page.locator(item).evaluateAll((elements, { nonce, marks }) => {
    let found = 0
    for (const element of elements as unknown as PageElement[]) {
      if (!marks.every(mark => ((element.querySelector(mark.selector) as PageElement | null)?.getAttribute(mark.attr) ?? '').split(/[?#]/)[0]!.replace(/\/$/, '').endsWith(mark.ends))) continue
      element.setAttribute('data-oa-target', nonce)
      found++
    }
    return found
  }, { nonce, marks })
}

export async function visibleOnes(locator: Locator) {
  const shown: ElementHandle[] = []
  for (const handle of await locator.elementHandles()) {
    if (await handle.isVisible().catch(() => false)) shown.push(handle)
  }
  return shown
}

/**
 * The one button of the marked comment itself: never a reply's button nested
 * under it, which would answer someone else.
 */
export async function ownButton(page: Page, nonce: string, comment: string, control: Control) {
  const own: ElementHandle[] = []
  for (const handle of await visibleOnes(controls(page.locator(marked('target', nonce)), control))) {
    const belongs = await handle.evaluate((element, { comment, nonce }) => {
      let current = element as unknown as PageElement | null
      while (current) {
        if (current.getAttribute('data-oa-target') === nonce) return true
        if (current.matches(comment)) return false
        current = current.parentElement ?? (current.getRootNode() as { host?: PageElement }).host ?? null
      }
      return false
    }, { comment, nonce })
    if (belongs) own.push(handle)
  }
  if (own.length !== 1) throw new ScriptError('layout_changed', own.length ? 'More than one reply button on the comment' : 'No reply button under the comment')
  return own[0]!
}

/**
 * The reply box that opened for the marked comment: new since the click, and
 * inside the comment (not inside a reply nested in it) or in the element right
 * after it that holds no other comment. A post's own comment box never is.
 *
 * `beside`, only for sites whose outgoing reply is checked too
 * (`CommentSite.outgoing`), also takes the element right after one that holds
 * this comment and no other: some sites put the box next to a wrapper.
 */
export async function inlineBox(page: Page, nonce: string, comment: string, editor: string, { beside = false, named }: { beside?: boolean, named?: string | null } = {}) {
  for (let waited = 0; waited <= 15_000; waited += 500) {
    const tied = await page.locator(editor).evaluateAll((elements, { comment, nonce, beside, named }) => {
      const up = (node: PageElement) => node.parentElement ?? (node.getRootNode() as { host?: PageElement }).host ?? null
      const regionOf = (node: PageElement) => {
        let inItem = false
        for (let current: PageElement | null = node; current; current = up(current)) {
          if (current.getAttribute('data-oa-target') === nonce) return inItem ? null : current
          const before = current.previousElementSibling
          if (before && !current.matches(comment) && !current.querySelector(comment) && (before.getAttribute('data-oa-target') === nonce
            || (beside && before.querySelector(`[data-oa-target="${nonce}"]`) && [...before.querySelectorAll(comment)].length <= 1))) return current
          if (current.matches(comment)) inItem = true
        }
        return null
      }
      const fresh = (elements as unknown as PageElement[]).flatMap(node => {
        if (node.getAttribute('data-oa-old') !== null || !node.getClientRects().length) return []
        const region = regionOf(node)
        return region ? [{ node, region }] : []
      })
      // One box for every reply, elsewhere on the page, that names whom it now answers.
      if (!fresh.length && named) {
        const says = (elements as unknown as PageElement[]).filter(node => node.getClientRects().length
          && new RegExp(`(^|[^\\p{L}\\p{N}_.])${named.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}_]|$)`, 'iu').test(node.getAttribute('aria-label') ?? node.getAttribute('aria-placeholder') ?? ''))
        if (says.length === 1) fresh.push({ node: says[0]!, region: says[0]!.closest('[data-test-id="inline-comment-composer-container"]') ?? says[0]! })
      }
      if (fresh.length !== 1) return fresh.length
      fresh[0]!.node.setAttribute('data-oa-editor', nonce)
      fresh[0]!.region.setAttribute('data-oa-region', nonce)
      return 1
    }, { comment, nonce, beside, named: named ?? null })
    if (tied === 1) return page.locator(marked('editor', nonce))
    await page.waitForTimeout(500)
  }
  throw unconfirmed('No reply box opened under the comment')
}

/** The one dialog that opened with a reply box in it. */
export async function dialogBox(page: Page, nonce: string, editor: string) {
  const fresh = page.locator('[role="dialog"]').locator(editor)
  await fresh.first().waitFor({ timeout: 15_000 }).catch(() => undefined)
  const shown = await visibleOnes(fresh)
  const isNew = await Promise.all(shown.map(handle => handle.evaluate(element => (element as unknown as PageElement).getAttribute('data-oa-old') === null)))
  if (shown.length !== 1 || !isNew[0]) throw unconfirmed('No single reply dialog opened')
  await shown[0]!.evaluate((element, nonce) => {
    const node = element as unknown as PageElement
    node.setAttribute('data-oa-editor', nonce)
    for (let current = node.parentElement; current; current = current.parentElement) {
      if (current.getAttribute('role') !== 'dialog') continue
      current.setAttribute('data-oa-region', nonce)
      break
    }
  }, nonce)
  return page.locator(marked('editor', nonce))
}

/**
 * The send button of that reply box: in the smallest element that holds the
 * box and one, within the box's region, with no other reply box beside it.
 */
export async function boxSubmit(page: Page, nonce: string, editor: string, submit: Control) {
  await page.locator(editor).evaluateAll((elements) => {
    for (const element of elements as unknown as PageElement[]) if (element.getClientRects().length) element.setAttribute('data-oa-box', '1')
  })
  const box = await page.locator(marked('editor', nonce)).elementHandle()
  const chosen = await controls(page, submit).evaluateAll((elements, { editor, nonce }) => {
    const up = (node: PageElement) => node.parentElement ?? (node.getRootNode() as { host?: PageElement }).host ?? null
    const chain = (node: PageElement) => {
      const found: PageElement[] = []
      for (let current: PageElement | null = node; current; current = up(current)) found.push(current)
      return found
    }
    const editorChain = chain(editor as unknown as PageElement)
    const region = editorChain.findIndex(current => current.getAttribute('data-oa-region') === nonce)
    const nodes = (elements as unknown as PageElement[]).filter(node => node.getClientRects().length)
    // How far above the reply box each button is first held together with it; only within the region.
    const levels = nodes.map(node => {
      const own = new Set(chain(node))
      const level = editorChain.findIndex(current => own.has(current))
      return level >= 0 && level <= region ? level : Infinity
    })
    const nearest = Math.min(...levels)
    const closest = nodes.filter((_, index) => levels[index] === nearest)
    if (!Number.isFinite(nearest) || closest.length !== 1) return false
    // No second reply box within the same element: the button could be either's.
    if (editorChain[nearest]!.querySelector(`[data-oa-box]:not([data-oa-editor="${nonce}"])`)) return false
    closest[0]!.setAttribute('data-oa-submit', nonce)
    return true
  }, { editor: box, nonce })
  if (!chosen) throw unconfirmed('The reply box has no send button of its own')
  return page.locator(marked('submit', nonce))
}
