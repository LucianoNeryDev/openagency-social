import { randomUUID } from 'node:crypto'
import type { Locator, Page, Route } from 'playwright-core'
import { maxComments, type RunnerComment } from '../../platforms/browser/protocol.js'
import { ScriptError, type Script, type ScriptContext } from '../executor.js'
import { pressable, typeInto } from '../scripts/common.js'
import { assertUsable } from './checks.js'
import { unindexed, clip, extract, markSeen, parseWhen, safeId, squash, syntheticId, type Field } from './dom.js'
import { visit, type SiteSession } from './session.js'
import { boxSubmit, dialogBox, inlineBox, marked, ownButton, unconfirmed, type Control } from './target.js'

export interface SiteComment extends RunnerComment {
  /** Position among the site's comment elements. */
  index: number
  /** How its element sits, during a send (./dom.ts). */
  seen?: boolean
  place?: 'self' | 'inside' | 'after' | 'before' | null
  inRegion?: boolean
  mark?: string | null
}

export interface PostContext {
  postId: string
  handle: string
  target?: { kind: string, externalId: string }
  now: Date
}

export interface CommentReader {
  /** The comments the page shows (or loaded), oldest first where the site orders them so. May repeat an ID. */
  read(): Promise<SiteComment[]>
  /** Marks the element of exactly this comment; stops when the page does not single one out. */
  pin(comment: SiteComment, nonce: string): Promise<void>
  /** Whether the marked element still holds this comment. */
  verify(comment: SiteComment, nonce: string): Promise<boolean>
  /** How many comments the site itself says the post has; null when it does not say. */
  count?(): Promise<number | null>
  /** Set where only the site's own answer to the send proves it: the new reply's ID, once it says so. */
  receipt?(target: SiteComment, text: string): Promise<string | null>
  /** Stops listening. */
  done?(): void
}

/** A request the page is about to make; `body` is its JSON or form fields. */
export interface OutgoingRequest {
  url: string
  body: unknown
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
  /** What one comment is on the page. */
  item: string
  replyButton: Control
  /** The boxes a reply is typed in. */
  editor: string
  submit: Control
  /**
   * Set for sites that reply in a dialog: whether the open dialog says it
   * answers this comment. Elsewhere the box must open on the comment itself.
   */
  dialog?(dialog: Locator, target: SiteComment): Promise<boolean>
  /** Set for sites that may show a reply after its comment, not in it, with nothing that says whose it is. */
  repliesBeside?: boolean
  /** For sites with one box for every reply: whom it names once it answers this comment. */
  named?(target: SiteComment): string | null
  /**
   * What a request about to leave the page would post under: undefined when it
   * posts nothing, the comment's ID (any of its forms the site uses) when it
   * is a reply, nothing when it is a comment of its own. The runner stops one
   * that would land anywhere but under the comment asked for.
   */
  outgoing?(request: OutgoingRequest): string[] | undefined
  /** The new reply's ID where the site announces it (a toast). */
  receipt?(page: Page): Promise<string | null>
  /** A receipt's address. */
  replyUrl?(post: PostContext, commentId: string): string
  /** Whether a reply to a reply lands beside it, under the same comment. */
  twoLevels?: boolean
  /** Stops unless the reply would be written by the right account (a LinkedIn Page, not the person who administers it). */
  identity?(page: Page, box: Locator, post: PostContext): Promise<void>
}

const noComments = /^\s*(there are )?(no comments( yet)?|no replies( yet)?|be the first to (comment|reply)|(ancora )?nessun commento|non ci sono (ancora )?commenti|nessuna risposta|commenta per prim[oa])\b/i
/** How long before the send a reply's time may say it was written: clocks differ, and sites round. */
const clockSlackMs = 5 * 60_000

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

const unique = <T extends { id: string }>(comments: T[]) => comments.filter((comment, index) => comments.findIndex(other => other.id === comment.id) === index)

export function readComments(session: SiteSession, site: CommentSite): Script {
  return async (context) => {
    const { page, reader } = await openPost(session, site, context)
    try {
      const comments = unique(await reader.read()).slice(-maxComments).map(comment => {
        const { mark, ...rest } = unindexed(comment)
        void mark
        return rest
      })
      // Nothing read is believed only when the page agrees: a selector the site no longer matches also reads as nothing.
      if (!comments.length) {
        const count = await reader.count?.() ?? null
        if (count !== 0 && !(count === null && await page.getByText(noComments).first().isVisible().catch(() => false))) {
          throw new ScriptError('layout_changed', 'No comment was read, and the page does not say there are none')
        }
      }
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
  const matches = (await reader.read()).filter(comment => comment.id === context.action.request?.commentId)
  if (!matches[0]) throw new ScriptError('comment_not_found', 'The comment is not on the page (removed, or further down than the runner reads)')
  if (matches.length > 1) throw unconfirmed('Two comments on the page cannot be told apart')
  const target = matches[0]

  const nonce = randomUUID()
  await reader.pin(target, nonce)
  const still = async () => {
    if (!await reader.verify(target, nonce)) throw unconfirmed('The page moved: the element no longer holds the comment')
  }
  const button = await ownButton(page, nonce, site.item, site.replyButton)
  await markSeen(page, site.editor, 'data-oa-old')
  await still()
  await button.click({ timeout: 10_000 })

  let editor: Locator
  if (site.dialog) {
    editor = await dialogBox(page, nonce, site.editor)
    if (!await site.dialog(page.locator(marked('region', nonce)), target)) throw unconfirmed('The reply dialog does not say it answers this comment')
  } else {
    editor = await inlineBox(page, nonce, site.item, site.editor, { beside: Boolean(site.outgoing), named: site.named?.(target) })
  }
  // Typing replaces whatever the site put there (a mention of the author): only the approved text is sent.
  // In comment and message boxes a plain Enter often sends what is typed so far.
  await typeInto(page, editor, text, 'Shift+Enter')
  const held = async () => squash(await editor.inputValue({ timeout: 2_000 }).catch(() => editor.innerText({ timeout: 2_000 })))
  if (await held() !== squash(text)) throw new ScriptError('text_mismatch', 'The reply box does not hold exactly the approved text')
  await site.identity?.(page, editor, post)
  const submit = await boxSubmit(page, nonce, site.editor, site.submit)
  for (let waited = 0; !await pressable(submit) && waited < 10_000; waited += 500) await page.waitForTimeout(500)
  if (!await pressable(submit) || !await submit.click({ trial: true, timeout: 10_000 }).then(() => true, () => false)) {
    throw new ScriptError('layout_changed', 'The send button cannot be pressed')
  }
  await assertUsable(page)
  if (!site.dialog) await still()

  // What is on the page now: a reply that shows up later without being new is history loading, not this send.
  const known = new Set((await reader.read()).map(comment => comment.id))
  await markSeen(page, site.item)
  const stale = await site.receipt?.(page).catch(() => null) ?? null
  const started = Date.now()

  const confirmSent = async () => {
    const wanted = squash(text)
    const addressed = (value: string) => value === wanted
      || Boolean(target.authorHandle) && value === `@${target.authorHandle} ${wanted}`
    const under = (comment: SiteComment) => comment.parentId === target.id || comment.place === 'inside' || comment.inRegion === true
      || Boolean(site.twoLevels && target.parentId && comment.parentId === target.parentId)
      // A dialog's reply lands in the flat list, after what it answers.
      || Boolean(site.dialog && comment.place === 'after')
      // Only with its time, checked below: an older one of the same words may load late.
      || Boolean(site.repliesBeside && comment.place === 'after' && comment.at)
    const closed = async () => !await editor.isVisible().catch(() => false) || await held().catch(() => null) === ''
    for (let waited = 0; waited < 30_000; waited += 1_000) {
      await page.waitForTimeout(1_000)
      if (guard?.stopped()) throw unconfirmed('The site was about to post the reply somewhere else: it was stopped')
      let mine: string | null = null
      if (reader.receipt) mine = await reader.receipt(target, text).catch(() => null)
      if (!mine && (!reader.receipt || site.receipt)) {
        const announced = await site.receipt?.(page).catch(() => null) ?? null
        if (announced && announced !== stale) mine = announced
        // A box still holding the text has not sent it.
        else if (!reader.receipt && await closed()) {
          mine = (await reader.read().catch((): SiteComment[] => [])).find(comment => comment.fromAccount && !comment.seen && !known.has(comment.id)
            && addressed(squash(comment.text)) && under(comment)
            && (!comment.at || Date.parse(comment.at) >= started - clockSlackMs))?.id ?? null
        }
      }
      if (mine) return { externalId: mine, ...(site.replyUrl ? { url: site.replyUrl(post, mine) } : {}) }
    }
    await assertUsable(page)
    throw new ScriptError('no_confirmation', 'The reply did not show up after sending')
  }

  const guard = site.outgoing ? await guardSend(page, site.outgoing, target) : null
  try {
    context.visible()
    await submit.click()
    return await confirmSent()
  } finally {
    await guard?.stop()
  }
}

/** A request's body as data: JSON, or form fields. */
function bodyOf(text: string | null): unknown {
  if (!text) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return Object.fromEntries(new URLSearchParams(text))
  }
}

/** Holds back a send that would land anywhere but under the comment asked for. */
async function guardSend(page: Page, outgoing: NonNullable<CommentSite['outgoing']>, target: SiteComment) {
  let stopped = false
  const check = async (route: Route) => {
    const request = route.request()
    const parents = request.method() === 'POST' ? outgoing({ url: request.url(), body: bodyOf(request.postData()) }) : undefined
    if (parents === undefined || parents.map(safeId).includes(target.id)) return route.fallback()
    stopped = true
    return route.abort()
  }
  const all = '**/*'
  await page.route(all, check)
  return {
    stopped: () => stopped,
    async stop() {
      // The page may try a stopped send again: it is gone before the check is.
      if (stopped) await page.goto('about:blank').catch(() => undefined)
      await page.unroute(all, check).catch(() => undefined)
    },
  }
}

/** Comments read from the page itself, one element each. */
export function domComments(page: Page, post: PostContext, options: {
  item: string
  fields: Record<'id' | 'handle' | 'text', Field | Field[]> & Partial<Record<'name' | 'at' | 'likes', Field | Field[]>>
  /** The platform ID from what the page shows; absent or null: the comment gets a synthetic one. */
  id?: (value: string) => string | null
  /** When it was written, where the platform's ID says so. */
  when?: (id: string) => string | null
  /** Whether the account wrote it; by default, its handle. */
  own?: (handle: string | null, name: string | null) => boolean
  count?: () => Promise<number | null>
}): CommentReader {
  const own = options.own ?? (handle => handle !== null && handle.toLowerCase() === post.handle.toLowerCase())
  const item = options.item
  async function read() {
    const rows = await extract(page, item, options.fields as Record<string, Field | Field[]>)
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
        at: options.when?.(id) ?? parseWhen(row.at ?? null, post.now), fromAccount: own(handle, name), index: row.index,
        seen: row.seen, place: row.place, inRegion: row.inRegion, mark: row.mark })
    }
    return comments
  }
  const same = (one: SiteComment, other: SiteComment) => one.id === other.id && one.text === other.text && one.authorHandle === other.authorHandle
    && one.authorName === other.authorName
  return {
    read,
    async pin(comment, nonce) {
      await page.locator(item).nth(comment.index).evaluate((element, nonce) =>
        (element as unknown as { setAttribute(name: string, value: string): void }).setAttribute('data-oa-target', nonce), nonce)
      if (!await this.verify(comment, nonce)) throw unconfirmed('The page moved while the comment was picked')
    },
    async verify(comment, nonce) {
      const found = (await read()).filter(one => one.mark === nonce)
      return found.length === 1 && same(found[0]!, comment)
    },
    ...(options.count ? { count: options.count } : {}),
  }
}

/** A number the page shows about its comments, from an element's text or attribute. */
export async function shownCount(page: Page, selector: string, pattern = /^\s*(\d[\d.,]*)/, attr?: string) {
  const element = page.locator(selector).first()
  if (!await element.count()) return null
  const value = attr ? await element.getAttribute(attr, { timeout: 1_000 }).catch(() => null) : await element.innerText({ timeout: 1_000 }).catch(() => null)
  const found = value?.match(pattern)?.[1]
  return found === undefined ? null : Number(found.replace(/[.,]/g, ''))
}
