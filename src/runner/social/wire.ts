import type { Page, Response } from 'playwright-core'
import type { CommentReader, PostContext, SiteComment } from './comments.js'
import { clip, safeId, squash } from './dom.js'
import { marked, unconfirmed } from './target.js'

// Comments taken from the data a page loads to show them, for the sites that
// say there what the screen does not: IDs, parents, and whether something is a
// reply at all or a recommendation shaped like one. Nothing is requested
// beyond what opening the page does.

export interface WireComment {
  id: string
  /** The comment it answers; null when it answers the post. */
  parentId: string | null
  authorHandle: string | null
  authorName: string | null
  text: string
  at: string | null
  likes: number | null
}

export interface WireRules {
  /** The answers that bring comments, by address. */
  list: RegExp
  /** Data the page itself carries: a selector of its JSON scripts. */
  embedded?: string
  /** The post's comments in one answer; other things in it are left out. */
  parse(body: unknown, post: PostContext, url: string): WireComment[]
  /** How many comments the post has, where the data says so. */
  total?(body: unknown, post: PostContext): number | null
  /** The site's answer to a send: the new comment, with what it was filed under. */
  sent?: { url: RegExp, parse(body: unknown, post: PostContext, request: { url: string, body: string }): WireComment | null }
  /** Marks the elements that are this comment and returns how many there are. */
  locate(page: Page, comment: SiteComment, nonce: string): Promise<number>
  /** What the page shows of comments: any of it without data means the data changed. */
  shown: string
  /** How many comments the page says there are. */
  count?(page: Page): Promise<number | null>
}

export const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
export const string = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null
export const count = (value: unknown): number | null => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

/** A value reached through nested keys, or undefined. */
export function at(value: unknown, ...path: Array<string | number>): unknown {
  let current: unknown = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string | number, unknown>)[key]
  }
  return current
}

/** Every object in the data, outermost first. Bounded: a page's data is large, never endless. */
export function* objects(root: unknown): Generator<Record<string, unknown>> {
  const queue: unknown[] = [root]
  for (let seen = 0; queue.length && seen < 400_000; seen++) {
    const value = queue.pop()
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) queue.push(value[index])
    } else if (typeof value === 'object' && value !== null) {
      yield value as Record<string, unknown>
      for (const child of Object.values(value).reverse()) if (typeof child === 'object' && child !== null) queue.push(child)
    }
  }
}

/** One JSON document, or several a line each. */
function documents(text: string): unknown[] {
  const parse = (part: string) => {
    try {
      return [JSON.parse(part) as unknown]
    } catch {
      return []
    }
  }
  const whole = parse(text)
  return whole.length ? whole : text.split('\n').filter(line => line.trim()).flatMap(parse)
}

export const instant = (value: unknown): string | null => {
  const date = typeof value === 'number' ? new Date(value * 1_000) : typeof value === 'string' && value ? new Date(value) : null
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null
}

export function wireComments(page: Page, post: PostContext, rules: WireRules): CommentReader {
  const found = new Map<string, WireComment>()
  const sent = new Map<string, WireComment>()
  const pending: Array<Promise<void>> = []
  let total: number | null = null
  let embedded = false

  const take = (body: unknown, url: string) => {
    for (const comment of rules.parse(body, post, url)) if (comment.text) found.set(comment.id, comment)
    total = rules.total?.(body, post) ?? total
  }
  const listen = (response: Response) => {
    const url = response.url()
    const isSend = rules.sent?.url.test(url) ?? false
    if (!response.ok() || (!isSend && !rules.list.test(url))) return
    pending.push(response.text().then(text => {
      for (const body of documents(text)) {
        if (!isSend) take(body, url)
        const mine = isSend ? rules.sent!.parse(body, post, { url, body: response.request().postData() ?? '' }) : null
        if (mine) sent.set(mine.id, mine)
      }
    }).catch(() => undefined))
  }
  page.on('response', listen)

  /** Waits for what has arrived, including what arrives meanwhile. */
  async function settle() {
    for (let done = 0; done < pending.length;) {
      const upTo = pending.length
      await Promise.all(pending.slice(done))
      done = upTo
    }
  }

  const alike = (one: WireComment, other: SiteComment) => one.authorHandle === other.authorHandle && squash(one.text) === squash(other.text)

  return {
    async read() {
      await settle()
      if (rules.embedded && !embedded) {
        embedded = true
        const scripts = await page.locator(rules.embedded).evaluateAll(elements => elements.map(element => (element as unknown as { textContent: string | null }).textContent ?? ''))
        for (const script of scripts) for (const body of documents(script)) take(body, page.url())
      }
      const own = post.handle.toLowerCase()
      return [...found.values()].map((wire): SiteComment => ({
        id: safeId(wire.id), parentId: wire.parentId ? safeId(wire.parentId) : null, authorName: clip(wire.authorName, 200), authorHandle: clip(wire.authorHandle, 200),
        text: clip(wire.text, 5_000)!, at: wire.at, likes: wire.likes, fromAccount: wire.authorHandle?.toLowerCase() === own, index: 0,
      })).sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
    },
    async pin(comment, nonce) {
      if (!comment.authorHandle) throw unconfirmed('The comment names no author')
      if ([...found.values()].filter(wire => alike(wire, comment)).length !== 1) throw unconfirmed('Two comments on the page cannot be told apart')
      // Long lists hold only what is on the screen: look further down, a bounded number of times.
      for (let round = 0; ; round++) {
        const elements = await rules.locate(page, comment, nonce)
        if (elements === 1) return
        if (elements > 1 || round === 12) throw unconfirmed('The page does not single out the comment')
        // From the top: reading the comments has already scrolled past some.
        await page.mouse.wheel(0, round === 0 ? -100_000 : 600)
        await page.waitForTimeout(700)
      }
    },
    async verify(comment, nonce) {
      const element = page.locator(marked('target', nonce))
      if (await element.count() !== 1) return false
      await element.evaluate(node => (node as unknown as { removeAttribute(name: string): void }).removeAttribute('data-oa-target'))
      return await rules.locate(page, comment, nonce) === 1
    },
    async count() {
      await settle()
      const says = total ?? await rules.count?.(page) ?? null
      // Comments on the screen that the data did not bring: "none" would be a lie.
      return says === 0 && await page.locator(rules.shown).count() ? null : says
    },
    ...(rules.sent ? { async receipt(target: SiteComment, text: string) {
      await settle()
      const mine = [...sent.values()].find(wire => wire.parentId !== null && safeId(wire.parentId) === target.id && squash(wire.text) === squash(text))
      return mine ? safeId(mine.id) : null
    } } : {}),
    done: () => { page.off('response', listen) },
  }
}

/** Scrolls so that the page loads more of a long list, a bounded number of times. */
export async function scrollDown(page: Page, times = 3) {
  for (let round = 0; round < times; round++) {
    await page.mouse.wheel(0, 900)
    await page.waitForTimeout(1_200)
  }
  await page.mouse.wheel(0, -900 * times)
  await page.waitForTimeout(500)
}
