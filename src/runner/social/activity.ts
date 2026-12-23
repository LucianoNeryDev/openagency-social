import { maxPosts } from '../../platforms/browser/protocol.js'
import type { Script } from '../executor.js'
import { assertUsable } from './checks.js'
import { clip, extract, parseWhen, safeId, type Field } from './dom.js'
import { visit, type SiteSession } from './session.js'

export interface ActivitySite {
  /** The account's own page. */
  url(handle: string, target?: { kind: string, externalId: string }): string
  ready: string
  name: string
  description?: string
  post: { item: string, fields: { id: Field | Field[], text?: Field | Field[], url?: Field, at?: Field | Field[] } }
}

export function readActivity(session: SiteSession, site: ActivitySite): Script {
  return async (context) => {
    const page = await session.page(context)
    await visit(page, site.url(context.action.account.handle, context.action.target), site.ready)
    await assertUsable(page)
    const read = async (selector: string) => clip((await page.locator(selector).first().innerText({ timeout: 2_000 }).catch(() => '')).trim() || null, 2_000)
    await page.locator(site.post.item).first().waitFor({ timeout: 8_000 }).catch(() => undefined)
    const rows = await extract(page, site.post.item, site.post.fields as Record<string, Field | Field[]>)
    const posts = rows.flatMap(row => {
      if (!row.id) return []
      const url = row.url ? new URL(row.url, page.url()).toString() : null
      return [{ id: safeId(row.id), text: clip(row.text ?? null, 2_000), url, at: parseWhen(row.at ?? null) }]
    }).slice(0, maxPosts)
    return { result: { kind: 'activity', profile: { name: clip(await read(site.name), 200), description: site.description ? await read(site.description) : null }, posts } }
  }
}
