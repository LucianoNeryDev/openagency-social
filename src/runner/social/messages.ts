import type { Page } from 'playwright-core'
import { maxConversations, maxMessages, type RunnerConversation, type RunnerMessage } from '../../platforms/browser/protocol.js'
import { ScriptError, type Script, type ScriptContext } from '../executor.js'
import { pressable, typeInto } from '../scripts/common.js'
import { assertUsable } from './checks.js'
import { unindexed, clip, extract, parseWhen, safeId, squash, syntheticId, type Field } from './dom.js'
import { visit, type SiteSession } from './session.js'

export interface InboxTarget {
  handle: string
  target?: { kind: string, externalId: string }
}

export interface MessageSite {
  inboxUrl(inbox: InboxTarget): string
  /** The inbox path the page must stay on: a Page's inbox must never turn into the member's own. */
  path?(inbox: InboxTarget): string
  /** Presses into the inbox where it has no address of its own. */
  openInbox?(page: Page): Promise<void>
  /** Proves the inbox is there, also when empty. */
  inbox: string
  /** A conversation in the list. `id` comes from a link or attribute where the site has one. */
  conversation: { item: string, fields: { id?: Field | Field[], name: Field | Field[], username?: Field, preview?: Field, at?: Field | Field[], unread?: Field } }
  /** A conversation's own address, where it has one. */
  threadUrl?(id: string, inbox: InboxTarget): string
  /** Proves a conversation is open. */
  thread: string
  /** The open conversation's title, to check it is the one asked for. */
  title?: string
  message: {
    item: string
    /** `own` is what `ownWhen` judges: by default, any value on a message the account wrote. */
    fields: { id?: Field, text: Field | Field[], own: Field | Field[], at?: Field | Field[], image?: Field, video?: Field }
    ownWhen?: (value: string, inbox: InboxTarget) => boolean
    /** Sites that name the author once for a run of messages: the rows below it have the same one. */
    grouped?: boolean
  }
  composer: string
  send: string
}

function inboxTarget(context: ScriptContext): InboxTarget {
  return { handle: context.action.account.handle, ...(context.action.target ? { target: context.action.target } : {}) }
}

async function openInbox(page: Page, site: MessageSite, inbox: InboxTarget) {
  await visit(page, site.inboxUrl(inbox), site.openInbox ? 'body' : site.inbox)
  if (site.openInbox) {
    await site.openInbox(page)
    if (!await page.locator(site.inbox).first().waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
      await assertUsable(page)
      throw new ScriptError('layout_changed', 'The inbox did not open (or this account has no messages)')
    }
  }
  const path = site.path?.(inbox)
  if (path && !new URL(page.url()).pathname.startsWith(path)) throw new ScriptError('unsupported', 'This account has no inbox there')
}

interface ListedConversation extends RunnerConversation {
  index: number
}

async function conversations(page: Page, site: MessageSite, now = new Date()): Promise<ListedConversation[]> {
  const { item, fields } = site.conversation
  // The list fills after the inbox shows.
  await page.locator(item).first().waitFor({ timeout: 8_000 }).catch(() => undefined)
  const rows = await extract(page, item, fields as Record<string, Field | Field[]>)
  const listed = rows.slice(0, maxConversations).flatMap(row => {
    const name = clip(row.name ?? null, 200)
    const username = row.username ?? null
    const id = row.id ? safeId(row.id) : username || name ? syntheticId('conversation', username ?? name) : null
    if (!id) return []
    return [{ id, name, username, preview: clip(row.preview ?? null, 500), at: parseWhen(row.at ?? null, now), unread: Boolean(row.unread), index: row.index }]
  })
  // Two conversations that cannot be told apart are left out: answering one could reach the other person.
  return listed.filter(conversation => listed.filter(other => other.id === conversation.id).length === 1)
}

async function openConversation(page: Page, site: MessageSite, inbox: InboxTarget, id: string) {
  if (site.threadUrl && !id.startsWith('h_')) {
    await visit(page, site.threadUrl(id, inbox), site.thread)
    if (!decodeURIComponent(page.url()).includes(id)) throw new ScriptError('conversation_not_found', 'The site did not open that conversation')
    return
  }
  await openInbox(page, site, inbox)
  const found = (await conversations(page, site)).find(conversation => conversation.id === id)
  if (!found) throw new ScriptError('conversation_not_found', 'The conversation is not among the newest ones')
  await page.locator(site.conversation.item).nth(found.index).click()
  if (!await page.locator(site.thread).first().waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
    await assertUsable(page)
    throw new ScriptError('layout_changed', 'The conversation did not open')
  }
  if (site.title && found.name) {
    const title = page.locator(site.title).filter({ hasText: found.name }).first()
    if (!await title.waitFor({ timeout: 10_000 }).then(() => true, () => false)) {
      throw new ScriptError('conversation_not_found', 'The open conversation is not the one asked for')
    }
  }
}

async function messages(page: Page, site: MessageSite, inbox: InboxTarget, now = new Date()): Promise<RunnerMessage[]> {
  const { item, fields, ownWhen, grouped } = site.message
  await page.locator(item).first().waitFor({ timeout: 8_000 }).catch(() => undefined)
  const rows = await extract(page, item, fields as Record<string, Field | Field[]>)
  if (grouped) for (const [index, row] of rows.entries()) row.own ??= rows[index - 1]?.own ?? null
  return rows.flatMap(row => {
    const text = clip(row.text ?? '', 5_000)!
    const attachments: RunnerMessage['attachments'] = [...(row.image ? [{ type: 'image' as const }] : []), ...(row.video ? [{ type: 'video' as const }] : [])]
    if (!text && !attachments.length) return []
    return [{ id: row.id ? safeId(row.id) : null, fromAccount: row.own ? ownWhen?.(row.own, inbox) ?? true : false, text, at: parseWhen(row.at ?? null, now), attachments }]
  }).slice(-maxMessages)
}

export function readConversations(session: SiteSession, site: MessageSite): Script {
  return async (context) => {
    const page = await session.page(context)
    await openInbox(page, site, inboxTarget(context))
    await assertUsable(page)
    const listed = (await conversations(page, site)).map(unindexed)
    return { result: { kind: 'conversations', conversations: listed } }
  }
}

function conversationId(context: ScriptContext) {
  const id = context.action.request?.conversationId
  if (!id) throw new ScriptError('invalid_request', 'No conversation')
  return id
}

export function readMessages(session: SiteSession, site: MessageSite): Script {
  return async (context) => {
    const id = conversationId(context)
    const page = await session.page(context)
    await openConversation(page, site, inboxTarget(context), id)
    await assertUsable(page)
    return { result: { kind: 'messages', messages: await messages(page, site, inboxTarget(context)) } }
  }
}

export function sendMessage(session: SiteSession, site: MessageSite): Script {
  return async (context) => {
    const text = context.action.content
    if (!text.trim()) throw new ScriptError('invalid_request', 'Nothing to send')
    const id = conversationId(context)
    const page = await session.page(context)
    await openConversation(page, site, inboxTarget(context), id)
    await assertUsable(page)
    const composer = page.locator(site.composer).first()
    if (!await composer.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
      // A message request not accepted yet, a locked chat or a new layout: nothing to type into.
      throw new ScriptError('unsupported', 'This conversation takes no message from the site')
    }
    const sent = async () => (await messages(page, site, inboxTarget(context))).filter(message => message.fromAccount && squash(message.text).endsWith(squash(text)))
    const before = await sent()
    // In a chat a plain Enter sends what is typed so far.
    await typeInto(page, composer, text, 'Shift+Enter')
    if (squash(await composer.inputValue().catch(() => composer.innerText())) !== squash(text)) {
      throw new ScriptError('text_mismatch', 'The message box does not hold exactly the approved text')
    }
    const send = page.locator(site.send).first()
    for (let waited = 0; !await pressable(send) && waited < 10_000; waited += 500) await page.waitForTimeout(500)
    if (!await pressable(send) || !await send.click({ trial: true, timeout: 10_000 }).then(() => true, () => false)) {
      throw new ScriptError('layout_changed', 'The send button cannot be pressed')
    }

    context.visible()
    await send.click()
    for (let waited = 0; waited < 30_000; waited += 1_000) {
      await page.waitForTimeout(1_000)
      const after = await sent().catch(() => [])
      if (after.length > before.length) return { externalId: after.at(-1)!.id ?? `sent:${context.action.actionId}`.slice(0, 200) }
    }
    await assertUsable(page)
    throw new ScriptError('no_confirmation', 'The message did not show up after sending')
  }
}
