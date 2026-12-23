import type { Locator, Page } from 'playwright-core'
import { maxComments, type RunnerComment } from '../../platforms/browser/protocol.js'
import { ScriptError, type Script, type ScriptContext } from '../executor.js'
import { pressable, typeInto } from '../scripts/common.js'
import { assertUsable } from './checks.js'
import { unindexed, clip, extract, parseWhen, safeId, squash, syntheticId, type Field } from './dom.js'
import { visit, type SiteSession } from './session.js'

export interface SiteComment extends RunnerComment {
  /** Position among the site's comment elements. */
  index: number
}

export interface PostContext {
  postId: string
  handle: string
  target?: { kind: string, externalId: string }
  now: Date
}

export interface CommentReader {
  /** The comments the page shows (or loaded), oldest first where the site orders them so. */
  read(): Promise<SiteComment[]>
  /** The element of one of them, to answer under it. */
  element(comment: SiteComment): Locator
  /** Stops listening. */
  done?(): void
}

export interface CommentSite {
  url(post: PostContext): string
  /** Proves the page is the post's: missing means the layout changed, or the post is gone. */
  ready: string
  /** What it needs to know before reading the post (a Page's name). */
  prepare?(page: Page, post: PostContext): Promise<void>
  /** Starts reading before the page loads (some sites' comments arrive as data). */
  open(page: Page, post: PostContext): CommentReader
  /** Opens the comments and loads more, a bounded number of times. */
  load?(page: Page): Promise<void>
  replyButton(item: Locator, page: Page): Locator
  /** The box the reply is typed in, once the reply button was pressed. */
  editor(page: Page, item: Locator): Locator
  submit(page: Page, item: Locator): Locator
  /** The new reply's ID where the site announces it (a toast). */
  receipt?(page: Page): Promise<string | null>
  /** A receipt's address. */
  replyUrl?(post: PostContext, commentId: string): string
  /** Stops unless the reply would be written by the right account (a LinkedIn Page, not the person who administers it). */
  identity?(page: Page, item: Locator, post: PostContext): Promise<void>
}

function postContext(context: ScriptContext): PostContext {
  const { action } = context
  const postId = action.request?.postId
  if (!postId) throw new ScriptError('invalid_request', 'No post to read')
  return { postId, handle: action.account.handle, ...(action.target ? { target: action.target } : {}), now: new Date() }
}

async function openPost(session: SiteSession, site: CommentSite, context: ScriptContext) {
  const post = postContext(context)
  const page = await session.page(context)
  await site.prepare?.(page, post)
  const reader = site.open(page, post)
  try {
    await visit(page, site.url(post), site.ready)
    await site.load?.(page)
    await assertUsable(page)
  } catch (error) {
    reader.done?.()
    throw error
  }
  return { page, post, reader }
}

export function readComments(session: SiteSession, site: CommentSite): Script {
  return async (context) => {
    const { reader } = await openPost(session, site, context)
    try {
      const comments = (await reader.read()).slice(-maxComments).map(unindexed)
      return { result: { kind: 'comments', comments } }
    } finally {
      reader.done?.()
    }
  }
}

export function replyComment(session: SiteSession, site: CommentSite): Script {
  return async (context) => {
    const text = context.action.content
    if (!text.trim()) throw new ScriptError('invalid_request', 'Nothing to send')
    const opened = await openPost(session, site, context)
    try {
      return await reply(context, site, opened, text)
    } finally {
      opened.reader.done?.()
    }
  }
}

async function reply(context: ScriptContext, site: CommentSite, { page, post, reader }: Awaited<ReturnType<typeof openPost>>, text: string) {
  const before = await reader.read()
  const target = before.find(comment => comment.id === context.action.request?.commentId)
  if (!target) throw new ScriptError('comment_not_found', 'The comment is not on the page (removed, or further down than the runner reads)')

  const item = reader.element(target)
  const button = site.replyButton(item, page).first()
  if (!await button.isVisible({ timeout: 10_000 }).catch(() => false)) throw new ScriptError('layout_changed', 'No reply button under the comment')
  await button.click()
  const editor = site.editor(page, item).first()
  if (!await editor.waitFor({ timeout: 15_000 }).then(() => true, () => false)) throw new ScriptError('layout_changed', 'The reply box did not open')
  // Typing replaces whatever the site put there (a mention of the author): only the approved text is sent.
  // In comment and message boxes a plain Enter often sends what is typed so far.
  await typeInto(page, editor, text, 'Shift+Enter')
  if (squash(await editor.inputValue().catch(() => editor.innerText())) !== squash(text)) {
    throw new ScriptError('text_mismatch', 'The reply box does not hold exactly the approved text')
  }
  await site.identity?.(page, item, post)
  const submit = site.submit(page, item).first()
  for (let waited = 0; !await pressable(submit) && waited < 10_000; waited += 500) await page.waitForTimeout(500)
  if (!await pressable(submit) || !await submit.click({ trial: true, timeout: 10_000 }).then(() => true, () => false)) {
    throw new ScriptError('layout_changed', 'The send button cannot be pressed')
  }
  await assertUsable(page)

  context.visible()
  await submit.click()
  const known = new Set(before.map(comment => comment.id))
  for (let waited = 0; waited < 30_000; waited += 1_000) {
    await page.waitForTimeout(1_000)
    const mine = await site.receipt?.(page).catch(() => null)
      ?? (await reader.read().catch(() => [])).find(comment => !known.has(comment.id) && comment.fromAccount && squash(comment.text).endsWith(squash(text)))?.id
    if (mine) return { externalId: mine, ...(site.replyUrl ? { url: site.replyUrl(post, mine) } : {}) }
  }
  await assertUsable(page)
  throw new ScriptError('no_confirmation', 'The reply did not show up after sending')
}

/** Comments read from the page itself, one element each. */
export function domComments(page: Page, post: PostContext, options: {
  item: string
  fields: Record<'id' | 'handle' | 'text', Field | Field[]> & Partial<Record<'name' | 'at' | 'likes', Field | Field[]>>
  /** The platform ID from what the page shows; absent or null: the comment gets a synthetic one. */
  id?: (value: string) => string | null
  /** Whether the account wrote it; by default, its handle. */
  own?: (handle: string | null, name: string | null) => boolean
}): CommentReader {
  const own = options.own ?? (handle => handle !== null && handle.toLowerCase() === post.handle.toLowerCase())
  return {
    async read() {
      const rows = await extract(page, options.item, options.fields as Record<string, Field | Field[]>)
      const ids: Array<string | null> = []
      const comments: SiteComment[] = []
      for (const row of rows) {
        const text = clip(row.text ?? '', 5_000)!
        const handle = clip(row.handle ?? null, 200)
        const name = clip(row.name ?? null, 200)
        const parentId = row.parentIndex === null ? null : ids[row.parentIndex] ?? null
        const known = row.id ? options.id ? options.id(row.id) : row.id : null
        const id = known ? safeId(known) : text ? syntheticId('comment', post.postId, parentId, handle ?? name, squash(text)) : null
        ids[row.index] = id
        // The post itself is often the first element of the same shape.
        if (!id || !text || id === post.postId) continue
        const likes = row.likes && /^-?\d+$/.test(row.likes) ? Math.max(0, Number(row.likes)) : null
        comments.push({ id, parentId: parentId === post.postId ? null : parentId, authorName: name, authorHandle: handle, text, likes,
          at: parseWhen(row.at ?? null, post.now), fromAccount: own(handle, name), index: row.index })
      }
      return comments.filter((comment, index) => comments.findIndex(other => other.id === comment.id) === index)
    },
    element: comment => page.locator(options.item).nth(comment.index),
  }
}
