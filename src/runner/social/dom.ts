import { createHash } from 'node:crypto'
import type { Locator, Page } from 'playwright-core'
import { platformId } from '../../platforms/browser/protocol.js'

// Reading a page into records. A site is described with plain CSS, so a
// changed page is a one-line fix, and nothing from the page is ever run.

export interface Field {
  /** Inside the item (open shadow roots included); absent means the item itself. */
  selector?: string
  /** An attribute to read; the element's text otherwise. */
  attr?: string
  /** A regular expression whose first group is the value; no match, no value. */
  pattern?: RegExp
  /** Of several matches, the one with the longest text. */
  longest?: boolean
  /** `right` or `left`: which side of the item's middle the element sits on. */
  side?: boolean
}

export type Row<Key extends string> = Record<Key, string | null> & {
  /** Position among the items, for `page.locator(item).nth(index)`. */
  index: number
  /** The nearest item this one is nested in. */
  parentIndex: number | null
}

// The browser's types are not in this project's `lib`: only what the reading uses.
interface PageNode {
  parentElement: PageNode | null
  getRootNode(): unknown
  matches(selector: string): boolean
  children: Iterable<PageNode>
  shadowRoot: (PageNode & { textContent: string | null }) | null
  innerText?: string
  textContent: string | null
  getAttribute(name: string): string | null
  getBoundingClientRect(): { left: number, width: number }
}

export async function extract<Key extends string>(page: Page, item: string, fields: Record<Key, Field | Field[]>): Promise<Row<Key>[]> {
  const rules = Object.entries(fields as Record<string, Field | Field[]>).map(([name, field]) => [name,
    [field].flat().map(one => ({ ...one, pattern: one.pattern?.source, flags: one.pattern?.flags }))] as const)
  return await page.locator(item).evaluateAll((elements, { item, rules }) => {
    const nodes = elements as unknown as PageNode[]
    const parentOf = (node: PageNode): PageNode | null => node.parentElement ?? (node.getRootNode() as { host?: PageNode }).host ?? null
    const owner = (node: PageNode) => {
      let current: PageNode | null = node
      while (current && !current.matches(item)) current = parentOf(current)
      return current
    }
    // Every match below the node, through open shadow roots, leaving nested items' content to them.
    const within = (node: PageNode, selector: string) => {
      const found: PageNode[] = []
      const walk = (parent: PageNode) => {
        for (const child of parent.children) {
          if (child.matches(selector) && owner(child) === node) found.push(child)
          if (child.shadowRoot) walk(child.shadowRoot)
          walk(child)
        }
      }
      if (node.shadowRoot) walk(node.shadowRoot)
      walk(node)
      return found
    }
    const textOf = (element: PageNode) => (element.innerText || element.shadowRoot?.textContent || element.textContent || '').trim()
    return nodes.map((node, index) => {
      const row: Record<string, unknown> = { index, parentIndex: null }
      for (let parent = parentOf(node); parent; parent = parentOf(parent)) {
        if (!parent.matches(item)) continue
        row.parentIndex = nodes.indexOf(parent)
        break
      }
      for (const [name, alternatives] of rules) {
        row[name] = null
        for (const rule of alternatives) {
          const matches = rule.selector ? within(node, rule.selector) : [node]
          if (rule.longest) matches.sort((a, b) => textOf(b).length - textOf(a).length)
          let value: string | null = null
          for (const element of matches) {
            if (rule.side) {
              const box = element.getBoundingClientRect()
              const around = node.getBoundingClientRect()
              value = box.left + box.width / 2 > around.left + around.width / 2 ? 'right' : 'left'
            } else value = rule.attr ? element.getAttribute(rule.attr) : textOf(element)
            // Links carry IDs percent-encoded (a chat room's `!id:server`).
            if (rule.attr === 'href' && value) try { value = decodeURIComponent(value) } catch { /* kept as written */ }
            if (value !== null && rule.pattern) value = value.match(new RegExp(rule.pattern, rule.flags))?.[1] ?? null
            if (value) break
          }
          if (value) {
            row[name] = value
            break
          }
        }
      }
      return row
    })
  }, { item, rules }) as Row<Key>[]
}

/** An ID for what the page gives none: stable for the same content, never a platform's own. */
export function syntheticId(...parts: Array<string | null | undefined>) {
  return `h_${createHash('sha256').update(parts.map(part => part ?? '').join('\u0000')).digest('hex').slice(0, 32)}`
}

/** A platform's ID as the engine accepts it, or a synthetic one when it holds other characters. */
export function safeId(value: string) {
  return platformId.safeParse(value).success ? value : syntheticId(value)
}

export const squash = (value: string) => value.normalize('NFC').replace(/\s+/g, ' ').trim()

export const clip = (value: string | null, length: number) => value === null ? null : Array.from(value).slice(0, length).join('')

const units: Array<[RegExp, number]> = [
  [/^(s|sec|secs|seconds?|secondi?)$/, 1_000], [/^(m|min|mins|minutes?|minuti?)$/, 60_000], [/^(h|hr|hrs|hours?|ora|ore)$/, 3_600_000],
  [/^(d|days?|g|gg|giorni?)$/, 86_400_000], [/^(w|weeks?|sett|settimane?)$/, 7 * 86_400_000], [/^(mo|months?|mese|mesi)$/, 30 * 86_400_000],
  [/^(y|yr|years?|a|anni?|anno)$/, 365 * 86_400_000],
]

/** When something was written, from what a page shows: an ISO or Unix time, a date, or an age such as `3 h` or `2 sett`. Null when unreadable. */
export function parseWhen(value: string | null, now = new Date()): string | null {
  const shown = value?.trim().toLowerCase()
  if (!shown) return null
  if (/^\d{10}$|^\d{13}$/.test(shown)) return new Date(Number(shown) * (shown.length === 10 ? 1_000 : 1)).toISOString()
  if (/^\d{4}-\d{1,2}-\d{1,2}([t ]|$)/.test(shown)) {
    const at = Date.parse(value!.trim())
    return Number.isNaN(at) ? null : new Date(at).toISOString()
  }
  if (/^(now|just now|adesso|ora)$/.test(shown)) return now.toISOString()
  const age = shown.match(/^(\d{1,3})\s*([a-z]+)\.?(\s+(ago|fa))?$/)
  const unit = age && units.find(([pattern]) => pattern.test(age[2]!))
  return age && unit ? new Date(now.getTime() - Number(age[1]) * unit[1]).toISOString() : null
}

/** Clicks each "show more" the page offers, at most `times`, one at a time. */
export async function expand(page: Page, more: Locator, times = 3) {
  for (let round = 0; round < times; round++) {
    const button = more.first()
    if (!await button.isVisible().catch(() => false)) return
    await button.click({ timeout: 5_000 }).catch(() => undefined)
    await page.waitForTimeout(1_500)
  }
}

/** A record without the position it had on the page. */
export function unindexed<T extends { index: number }>(entry: T): Omit<T, 'index'> {
  const copy: Partial<T> = { ...entry }
  delete copy.index
  return copy as Omit<T, 'index'>
}
