import type { Page } from 'playwright-core'

// What a page is built of, for the logs, when it was not what a script knows:
// tags, roles, test IDs, class names and the names of data attributes. Never
// what it says: no text, no labels, no links and no attribute that holds an
// ID, because these pages show other people's comments and messages.

const maxLines = 400
const maxLine = 160
/** Path words that say which screen it is; everything else in an address may name a person. */
const screens = new Set(['in', 'status', 'post', 'messages', 'messaging', 'message', 'thread', 'feed', 'update', 'company', 'admin', 'inbox', 'conversation',
  'pin', 'comments', 'user', 'r', 'room', 'video', 'photo', 'login', 'home', 'chat', 'recent-activity', 'all', 't', 'i', 'flow', 'direct', 'published', 'page-posts',
  'checkpoint', 'challenge', 'authwall', 'compose', 'upload', 'submit', 'settings', 'notifications', 'search', 'explore', 'ideas', 'tiktokstudio', 'pin-builder'])

export interface PageOutline {
  /** The address with everything but known words hidden. */
  screen: string
  language: string
  /**
   * One line per kind of element under the same parent: its number, its
   * parent's, what it is, how many there are and how many of them show.
   */
  lines: string[]
}

export function screenOf(address: string) {
  const url = new URL(address)
  return `${url.host}${url.pathname.split('/').map(part => !part || screens.has(part.toLowerCase()) ? part : '*').join('/')}`
}

// The browser's types are not in this project's `lib`: only what the outline uses.
interface PageNode {
  tagName: string
  children: Iterable<PageNode>
  shadowRoot: PageNode | null
  isContentEditable?: boolean
  getAttribute(name: string): string | null
  getAttributeNames(): string[]
  getClientRects(): { length: number }
}

export async function outlineOf(page: Page): Promise<PageOutline> {
  const { language, lines } = await page.evaluate(({ maxLines, maxLine }) => {
    const document = (globalThis as unknown as { document: { documentElement: PageNode, body: PageNode & { innerText: string } } }).document
    // Some sites put the handle in a test ID (X's `UserAvatar-Container-<handle>`): every handle the page shows or links to is hidden.
    const names = new Set<string>()
    const skipped = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'SVG', 'PATH', 'BR'])
    const collect = (text: string) => {
      for (const match of text.matchAll(/(?:@|\/(?:in|company|user|u|r)\/)([\p{L}\p{N}_.-]{2,})/gu)) names.add(match[1]!.toLowerCase())
    }
    const visit = (node: PageNode, each: (node: PageNode) => void) => {
      each(node)
      for (const child of node.shadowRoot?.children ?? []) visit(child, each)
      for (const child of node.children) visit(child, each)
    }
    collect(document.body.innerText)
    visit(document.body, (node) => {
      const href = node.getAttribute('href')
      if (href) collect(href)
    })
    const code = (value: string) => {
      let hidden = value.replace(/^(UserAvatar-Container-).*/i, '$1*')
      for (const name of names) {
        for (let at = hidden.toLowerCase().indexOf(name); at >= 0; at = hidden.toLowerCase().indexOf(name)) hidden = `${hidden.slice(0, at)}*${hidden.slice(at + name.length)}`
      }
      return hidden.split(/([-:.\s/]+)/).map(part => /\d/.test(part) || /[^\x20-\x7e]/.test(part) || part.length > 40 ? '*' : part).join('')
    }
    const describe = (node: PageNode) => {
      let line = node.tagName.toLowerCase()
      let telling = line.includes('-') || ['button', 'textarea', 'input', 'form', 'article', 'main', 'time', 'h1', 'h2', 'iframe', 'dialog'].includes(line)
      for (const name of ['role', 'type', 'data-testid', 'data-e2e', 'data-test-id', 'slot']) {
        const value = node.getAttribute(name)
        if (value) {
          line += `[${name}=${code(value)}]`
          telling = true
        }
      }
      if (['', 'true', 'plaintext-only'].includes(node.getAttribute('contenteditable') ?? 'false')) {
        line += '[contenteditable]'
        telling = true
      }
      const others = node.getAttributeNames().filter(name => /^data-[a-z-]+$/.test(name) && !['data-testid', 'data-e2e', 'data-test-id'].includes(name)).slice(0, 4)
      if (others.length) line += `{${others.join(',')}}`
      if (node.getAttribute('aria-label')) line += '{aria-label}'
      const classes = (node.getAttribute('class') ?? '').split(/\s+/).filter(name => /^[a-z][a-z_-]{3,59}$/i.test(name) && code(name) === name).slice(0, 3)
      if (classes.length) line += classes.map(name => `.${name}`).join('')
      return telling || others.length || classes.length ? line.slice(0, maxLine) : null
    }
    const kinds = new Map<string, { number: number, parent: number, line: string, count: number, shown: number }>()
    const done = new Set<PageNode>()
    const walk = (node: PageNode, parent: number) => {
      if (skipped.has(node.tagName.toUpperCase()) || done.has(node)) return
      const line = describe(node)
      let current = parent
      if (line) {
        const key = `${parent} ${line}`
        let kind = kinds.get(key)
        if (!kind) {
          if (kinds.size >= maxLines) return
          kind = { number: kinds.size + 1, parent, line, count: 0, shown: 0 }
          kinds.set(key, kind)
        }
        kind.count += 1
        if (node.getClientRects().length > 0) kind.shown += 1
        current = kind.number
      }
      for (const child of node.shadowRoot?.children ?? []) walk(child, current)
      for (const child of node.children) walk(child, current)
    }
    // The content first, so a long menu cannot use up the lines.
    const first: PageNode[] = []
    visit(document.body, (node) => {
      if (first.length < 5 && (node.tagName === 'MAIN' || ['main', 'dialog'].includes(node.getAttribute('role') ?? ''))) first.push(node)
    })
    for (const node of [...first, document.body]) {
      walk(node, 0)
      done.add(node)
    }
    return { language: (document.documentElement.getAttribute('lang') ?? '').slice(0, 10),
      lines: [...kinds.values()].map(kind => `${kind.number}<${kind.parent} ${kind.line} x${kind.count}/${kind.shown}`) }
  }, { maxLines, maxLine })
  return { screen: screenOf(page.url()), language, lines }
}
