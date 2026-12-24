import type { Locator, Page } from 'playwright-core'
import { isSyntheticId, maxConversations, maxMessages, type RunnerConversation, type RunnerMessage } from '../../platforms/browser/protocol.js'
import { ScriptError, type Script, type ScriptContext } from '../executor.js'
import { pressable, typeInto } from '../scripts/common.js'
import { assertUsable } from './checks.js'
import { unindexed, clip, extract, markSeen, parseWhen, safeId, squash, syntheticId, type Field } from './dom.js'
import { visit, type SiteSession } from './session.js'
import { unconfirmed, visibleOnes } from './target.js'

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
  /** Proves the inbox is there with conversations in it; an empty one says so (`noMessages`). */
  inbox: string
  /** What an empty inbox says, where it is not the usual "no messages". */
  empty?: RegExp
  /**
   * A conversation in the list. `id` is the site's own, from a link or
   * attribute that names the conversation or the person: without one the
   * conversation can be read and never answered.
   */
  conversation: { item: string, fields: { id?: Field | Field[], name: Field | Field[], username?: Field, preview?: Field, at?: Field | Field[], unread?: Field },
    /**
     * Set for sites whose list may say only a display name: how many of the
     * newest conversations are opened, one by one, to read their ID from the
     * address, or from the header who they are with. The older ones, and any that does not open, are left
     * out: under an ID made from the name they would be taken for new ones.
     */
    openToIdentify?: number
    /** The site's ID in the characters an ID may hold, where that is not lossy. */
    encodeId?(id: string): string }
  /** Conversations with an address of their own: it, and which conversation an address names. */
  address?: { url(id: string, inbox: InboxTarget): string, id(url: URL): string | null }
  /** The others: what in the open conversation's header links to the person. */
  header?: { selector: string, pattern: RegExp }
  /** Proves a conversation is open. */
  thread: string
  /** The open conversation's title, to check a conversation read by name is the one asked for. */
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

const noMessages = /^\s*(you have )?(no (messages|conversations|chats)( yet)?|your inbox is empty|(ancora )?nessun messaggio|nessuna conversazione|non hai (ancora )?messaggi|la tua casella( di posta)? è vuota)\b/i
/** How long before the send a message's time may say it was written: clocks differ, and sites round. */
const clockSlackMs = 5 * 60_000

function inboxTarget(context: ScriptContext): InboxTarget {
  return { handle: context.action.account.handle, ...(context.action.target ? { target: context.action.target } : {}) }
}

/** What the page says when the inbox is empty. */
const emptyText = (page: Page, site: MessageSite) => site.empty ? page.getByText(noMessages).or(page.getByText(site.empty)) : page.getByText(noMessages)
const saysEmpty = (page: Page, site: MessageSite) => emptyText(page, site).first().isVisible().catch(() => false)

function onInbox(page: Page, site: MessageSite, inbox: InboxTarget) {
  const path = site.path?.(inbox)
  if (path && !new URL(page.url()).pathname.startsWith(path)) throw new ScriptError('unsupported', 'This account has no inbox there')
}

async function openInbox(page: Page, site: MessageSite, inbox: InboxTarget) {
  await visit(page, site.inboxUrl(inbox), 'body')
  // A page without the inbox may be the site's own check, said in a heading.
  if (!await page.locator(site.inbox).count()) await assertUsable(page, null, { headings: true })
  await site.openInbox?.(page)
  if (!await page.locator(site.inbox).or(emptyText(page, site)).first().waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
    await assertUsable(page, null, { headings: true })
    onInbox(page, site, inbox)
    throw new ScriptError('layout_changed', 'The inbox did not open (or this account has no messages)')
  }
  onInbox(page, site, inbox)
}

interface ListedConversation extends RunnerConversation {
  index: number
}

async function conversations(page: Page, site: MessageSite, now = new Date()): Promise<ListedConversation[]> {
  const { item, fields, encodeId } = site.conversation
  // The list fills after the inbox shows.
  await page.locator(item).first().waitFor({ timeout: 8_000 }).catch(() => undefined)
  const rows = await extract(page, item, fields as Record<string, Field | Field[]>)
  const listed = rows.slice(0, maxConversations).flatMap(row => {
    const name = clip(row.name ?? null, 200)
    const username = row.username ?? null
    const id = row.id ? safeId(encodeId?.(row.id) ?? row.id) : username || name ? syntheticId('conversation', username ?? name) : null
    if (!id) return []
    return [{ id, name, username, preview: clip(row.preview ?? null, 500), at: parseWhen(row.at ?? null, now), unread: Boolean(row.unread), index: row.index }]
  })
  // Nothing read is believed only when the site says there is nothing: a selector it no longer matches also reads as nothing.
  if (!listed.length && (rows.length || !await saysEmpty(page, site))) {
    throw new ScriptError('layout_changed', 'No conversation was read, and the page does not say there are none')
  }
  // Two conversations that cannot be told apart are left out: answering one could reach the other person.
  return listed.filter(conversation => listed.filter(other => other.id === conversation.id).length === 1)
}

/** Whether an answer can be sure of reaching the person this ID stands for. */
const answerable = (site: MessageSite, id: string) => !isSyntheticId(id) && Boolean(site.address || site.header)

/** Every profile the open conversation's header links to. */
async function headerIds(page: Page, header: NonNullable<MessageSite['header']>) {
  const links = await page.locator(header.selector).evaluateAll(elements => elements.map(element =>
    (element as unknown as { getAttribute(name: string): string | null }).getAttribute('href') ?? ''))
  return [...new Set(links.map(link => link.match(header.pattern)?.[1] ?? '').filter(Boolean))]
}

/**
 * Stops unless what is open is the conversation asked for, and the only one:
 * by its address or the person its header links to, never by a name alone
 * when something is to be sent.
 */
async function confirmOpen(page: Page, site: MessageSite, inbox: InboxTarget, id: string, name: string | null) {
  // A chat bubble over the page has a box of its own, and its messages look the same.
  if ((await visibleOnes(page.locator(site.composer))).length > 1) throw unconfirmed('More than one conversation is open on the page')
  if (answerable(site, id)) {
    if (site.address) {
      onInbox(page, site, inbox)
      if (site.address.id(new URL(page.url())) !== id) throw new ScriptError('conversation_not_found', 'The site did not open that conversation')
      return
    }
    for (let waited = 0; waited < 10_000; waited += 500) {
      const ids = await headerIds(page, site.header!)
      if (ids.length === 1 && safeId(site.conversation.encodeId?.(ids[0]!) ?? ids[0]!) === id) return
      await page.waitForTimeout(500)
    }
    throw unconfirmed('The open conversation\'s header does not name the person asked for')
  }
  // Read by name only: the header must be exactly it.
  if (!name || !site.title) throw unconfirmed('Nothing says whose conversation is open')
  const titles = page.locator(site.title)
  await titles.first().waitFor({ timeout: 10_000 }).catch(() => undefined)
  const shown = await titles.allInnerTexts()
  if (!shown.some(title => squash(title) === squash(name))) throw unconfirmed('The open conversation is not the one asked for')
}

/** Presses a conversation in the list: pinned before the click, because a new message moves rows. */
async function pressRow(page: Page, site: MessageSite, found: ListedConversation) {
  await page.locator('[data-oa-row]').evaluateAll(elements => {
    for (const element of elements as unknown as Array<{ removeAttribute(name: string): void }>) element.removeAttribute('data-oa-row')
  })
  const row = page.locator(site.conversation.item).nth(found.index)
  await row.evaluate(element => (element as unknown as { setAttribute(name: string, value: string): void }).setAttribute('data-oa-row', '1'))
  if ((await conversations(page, site)).find(conversation => conversation.id === found.id)?.index !== found.index) {
    throw unconfirmed('The list moved while the conversation was picked')
  }
  await page.locator('[data-oa-row]').click()
}

/**
 * Opens a conversation the list knows by name only, and returns the ID its
 * address has, or that of the person its header links to. The title must be
 * that name first: until then the rest is still the previous conversation's.
 * Null: a group, whose header links to nobody. Undefined: the chat did not
 * open, or its header names several.
 */
async function identify(page: Page, site: MessageSite, listed: ListedConversation) {
  const found = (await conversations(page, site)).find(conversation => conversation.id === listed.id)
  const { title: titles, address, header } = site
  if (!found?.name || !titles || !(address || header)) return undefined
  const titled = async () => (await page.locator(titles).allInnerTexts()).some(title => squash(title) === squash(found.name!))
  const shown = () => address?.id(new URL(page.url())) ?? null
  // The inbox opens with its newest conversation: that one's address does not change.
  const before = { id: shown(), titled: await titled() }
  let last: string | null = null
  await pressRow(page, site, found)
  for (let waited = 0; waited < 8_000; waited += 400) {
    await page.waitForTimeout(400)
    if (!await titled()) {
      last = null
      continue
    }
    if (address) {
      // Title and address change apart: one still the previous conversation's, or seen once, is not believed.
      const id = shown()
      if (id && id === last) return { id: safeId(id), username: null }
      last = id && (id !== before.id || before.titled) ? id : null
      continue
    }
    const ids = await headerIds(page, header!)
    if (!ids.length) return null
    return ids.length === 1 ? { id: safeId(site.conversation.encodeId?.(ids[0]!) ?? ids[0]!), username: ids[0]! } : undefined
  }
  await assertUsable(page, null, { headings: true })
  return undefined
}

/** Names learned by opening conversations, so the right one is opened first next time. */
const identified = new WeakMap<object, Map<string, string>>()

function namesOf(page: Page) {
  const names = identified.get(page.context()) ?? new Map<string, string>()
  identified.set(page.context(), names)
  return names
}

/** Opens the newest conversations until one is with the person asked for. */
async function openIdentified(page: Page, site: MessageSite, id: string) {
  const names = namesOf(page)
  const likely = names.get(id)
  const newest = (await conversations(page, site)).slice(0, site.conversation.openToIdentify)
  for (const conversation of [...newest.filter(one => one.name === likely), ...newest.filter(one => one.name !== likely)]) {
    if ((await identify(page, site, conversation))?.id !== id) continue
    names.set(id, conversation.name!)
    return conversation.name
  }
  throw new ScriptError('conversation_not_found', 'The conversation is not among the newest ones')
}

/** Opens a conversation and returns the check that it is still the one. */
async function openConversation(page: Page, site: MessageSite, inbox: InboxTarget, id: string) {
  let name: string | null = null
  if (site.address && !isSyntheticId(id)) {
    await visit(page, site.address.url(id, inbox), site.thread)
  } else {
    await openInbox(page, site, inbox)
    if (site.conversation.openToIdentify && !isSyntheticId(id)) name = await openIdentified(page, site, id)
    else {
      const found = (await conversations(page, site)).find(conversation => conversation.id === id)
      if (!found) throw new ScriptError('conversation_not_found', 'The conversation is not among the newest ones')
      name = found.name
      await pressRow(page, site, found)
    }
    if (!await page.locator(site.thread).first().waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
      await assertUsable(page, null, { headings: true })
      throw new ScriptError('layout_changed', 'The conversation did not open')
    }
  }
  const confirm = () => confirmOpen(page, site, inbox, id, name)
  await confirm()
  return confirm
}

type PageMessage = RunnerMessage & { seen: boolean }

async function messages(page: Page, site: MessageSite, inbox: InboxTarget, now = new Date()): Promise<PageMessage[]> {
  const { item, fields, ownWhen, grouped } = site.message
  await page.locator(item).first().waitFor({ timeout: 8_000 }).catch(() => undefined)
  const rows = await extract(page, item, fields as Record<string, Field | Field[]>)
  if (grouped) for (const [index, row] of rows.entries()) row.own ??= rows[index - 1]?.own ?? null
  const read = rows.flatMap(row => {
    const text = clip(row.text ?? '', 5_000)!
    const attachments: RunnerMessage['attachments'] = [...(row.image ? [{ type: 'image' as const }] : []), ...(row.video ? [{ type: 'video' as const }] : [])]
    if (!text && !attachments.length) return []
    return [{ id: row.id ? safeId(row.id) : null, fromAccount: row.own ? ownWhen?.(row.own, inbox) ?? true : false, text, at: parseWhen(row.at ?? null, now), attachments, seen: row.seen }]
  }).slice(-maxMessages)
  // A conversation in the list has a message in it.
  if (!read.length) throw new ScriptError('layout_changed', 'No message was read in the conversation')
  return read
}

const withoutMarks = ({ seen, ...message }: PageMessage): RunnerMessage => {
  void seen
  return message
}

export function readConversations(session: SiteSession, site: MessageSite): Script {
  return async (context) => {
    const page = await session.page(context)
    await openInbox(page, site, inboxTarget(context))
    await assertUsable(page)
    let listed = await conversations(page, site)
    if (site.conversation.openToIdentify) {
      const newest = listed.slice(0, site.conversation.openToIdentify)
      listed = []
      for (const conversation of newest) {
        if (!isSyntheticId(conversation.id)) {
          listed.push(conversation)
          continue
        }
        const person = await identify(page, site, conversation)
        if (person === undefined) continue
        if (person && conversation.name) namesOf(page).set(person.id, conversation.name)
        listed.push({ ...conversation, ...person })
      }
      if (newest.length && !listed.length) throw new ScriptError('layout_changed', 'No conversation could be opened to learn who it is with')
    }
    return { result: { kind: 'conversations', conversations: listed.map(unindexed) } }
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
    return { result: { kind: 'messages', messages: (await messages(page, site, inboxTarget(context))).map(withoutMarks) } }
  }
}

/** The one box or button on the screen: with two, it could be another conversation's. */
async function onlyOne(page: Page, locator: Locator, what: string) {
  for (let waited = 0; waited <= 15_000; waited += 500) {
    const shown = await visibleOnes(locator)
    if (shown.length === 1) return shown[0]!
    if (shown.length > 1) throw unconfirmed(`More than one ${what} on the page`)
    await page.waitForTimeout(500)
  }
  return null
}

const signature = (message: RunnerMessage) => message.id ?? `${message.fromAccount}:${message.text}`

export function sendMessage(session: SiteSession, site: MessageSite): Script {
  return async (context) => {
    const text = context.action.content
    if (!text.trim()) throw new ScriptError('invalid_request', 'Nothing to send')
    const id = conversationId(context)
    // A conversation known by a name alone could be another person's of the same name.
    if (!answerable(site, id)) throw unconfirmed('The site gives nothing that identifies this person, so nothing is sent to them')
    const inbox = inboxTarget(context)
    const page = await session.page(context)
    const confirm = await openConversation(page, site, inbox, id)
    await assertUsable(page)
    if (!await onlyOne(page, page.locator(site.composer), 'message box')) {
      // A message request not accepted yet, a locked chat or a new layout: nothing to type into.
      throw new ScriptError('unsupported', 'This conversation takes no message from the site')
    }
    const composer = page.locator(site.composer).locator('visible=true')
    // In a chat a plain Enter sends what is typed so far.
    await typeInto(page, composer, text, 'Shift+Enter')
    const held = async () => squash(await composer.inputValue({ timeout: 2_000 }).catch(() => composer.innerText({ timeout: 2_000 })))
    if (await held() !== squash(text)) throw new ScriptError('text_mismatch', 'The message box does not hold exactly the approved text')
    const send = page.locator(site.send).locator('visible=true')
    for (let waited = 0; !await pressable(send) && waited < 10_000; waited += 500) await page.waitForTimeout(500)
    if (!await onlyOne(page, send, 'send button') || !await pressable(send) || !await send.click({ trial: true, timeout: 10_000 }).then(() => true, () => false)) {
      throw new ScriptError('layout_changed', 'The send button cannot be pressed')
    }

    // What is in the thread now: the send is proven only by a new message after all of it.
    await markSeen(page, site.message.item)
    const before = await messages(page, site, inbox)
    const known = new Set(before.flatMap(message => message.id ?? []))
    const tail = before.slice(-3).map(signature)
    await confirm()
    const started = Date.now()

    context.visible()
    await send.click()
    for (let waited = 0; waited < 30_000; waited += 1_000) {
      await page.waitForTimeout(1_000)
      // A box still holding the text has not sent it.
      if (await held().catch(() => null) !== '') continue
      const after = await messages(page, site, inbox).catch((): PageMessage[] => [])
      const last = after.at(-1)
      // Older history loading late adds at the top: only the end of the thread counts, and what was there must lead to it.
      if (!last || last.seen || !last.fromAccount || squash(last.text) !== squash(text)) continue
      if (last.id && known.has(last.id)) continue
      if (last.at && Date.parse(last.at) < started - clockSlackMs) continue
      if (after.slice(-tail.length - 1, -1).map(signature).join('\n') !== tail.join('\n')) continue
      return { externalId: last.id ?? `sent:${context.action.actionId}`.slice(0, 200) }
    }
    await assertUsable(page)
    throw new ScriptError('no_confirmation', 'The message did not show up after sending')
  }
}
