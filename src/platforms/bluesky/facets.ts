import { linksIn, trimEnd } from '../links.js'

/**
 * Bluesky does not find links, hashtags and mentions in a text by itself:
 * the client marks them (`app.bsky.richtext.facet`), by UTF-8 byte offsets.
 * Unmarked, they are plain words nobody can tap.
 */
export interface Facet {
  index: { byteStart: number, byteEnd: number }
  features: Array<{ $type: 'app.bsky.richtext.facet#link', uri: string } | { $type: 'app.bsky.richtext.facet#tag', tag: string } | { $type: 'app.bsky.richtext.facet#mention', did: string }>
}

const tag = /(?<![^\s(])[#＃](?!\uFE0F)([^\s#＃]+)/gu
const mention = /(?<![^\s(])@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)/giu
const maxTagLength = 64

/** The handles a text mentions, lower-cased, each once. */
export const mentionedHandles = (text: string) => [...new Set([...text.matchAll(mention)].map(match => match[1]!.toLowerCase()))]

/** `dids` gives the account of each mentioned handle; one that is not in it stays plain text. */
export function facetsOf(text: string, dids: ReadonlyMap<string, string> = new Map()): Facet[] {
  const bytes = (end: number) => Buffer.byteLength(text.slice(0, end))
  const found: Array<{ start: number, end: number, feature: Facet['features'][number] }> = []
  const add = (start: number, length: number, feature: Facet['features'][number]) => {
    // A hashtag inside a link's address is the link's.
    if (length && !found.some(other => start < other.end && start + length > other.start)) found.push({ start, end: start + length, feature })
  }
  for (const { index, shown, uri } of linksIn(text)) add(index, shown.length, { $type: 'app.bsky.richtext.facet#link', uri })
  for (const match of text.matchAll(mention)) {
    const did = dids.get(match[1]!.toLowerCase())
    if (did) add(match.index, match[0].length, { $type: 'app.bsky.richtext.facet#mention', did })
  }
  for (const match of text.matchAll(tag)) {
    const name = trimEnd(match[1]!)
    // "#1" is a number, not a hashtag.
    if (name && !/^\d+$/.test(name) && Array.from(name).length <= maxTagLength) add(match.index, 1 + name.length, { $type: 'app.bsky.richtext.facet#tag', tag: name })
  }
  return found.sort((a, b) => a.start - b.start).map(({ start, end, feature }) => ({ index: { byteStart: bytes(start), byteEnd: bytes(end) }, features: [feature] }))
}
