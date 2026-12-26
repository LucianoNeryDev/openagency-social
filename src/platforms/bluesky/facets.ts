/**
 * Bluesky does not find links, hashtags and mentions in a text by itself:
 * the client marks them (`app.bsky.richtext.facet`), by UTF-8 byte offsets.
 * Unmarked, they are plain words nobody can tap.
 */
export interface Facet {
  index: { byteStart: number, byteEnd: number }
  features: Array<{ $type: 'app.bsky.richtext.facet#link', uri: string } | { $type: 'app.bsky.richtext.facet#tag', tag: string } | { $type: 'app.bsky.richtext.facet#mention', did: string }>
}

// A bare domain is a link only with an ending people use in posts, so that "e.g." or "file.txt" is not.
const endings = 'com|net|org|it|eu|io|co|dev|app|me|tv|info|biz|shop|store|online|site|ly|gl|uk|de|fr|es|pt|nl|ch|at|us|ca|br|ai|news|blog|social'
const link = new RegExp(`(?<![\\p{L}\\p{N}_@./-])(?:https?://[^\\s<>"]+|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${endings})(?![\\p{L}\\p{N}_-])(?:[/?#][^\\s<>"]*)?)`, 'giu')
const tag = /(?<![^\s(])[#＃](?!\uFE0F)([^\s#＃]+)/gu
const mention = /(?<![^\s(])@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)/giu
const maxTagLength = 64

/** A match without the punctuation that closes the sentence, or the bracket it stands in. */
function trimEnd(value: string) {
  let end = value.length
  while (end > 0) {
    const last = value[end - 1]!
    if ('.,;:!?\'"…'.includes(last) || (last === ')' && !value.slice(0, end).includes('('))) end--
    else break
  }
  return value.slice(0, end)
}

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
  for (const match of text.matchAll(link)) {
    const shown = trimEnd(match[0])
    const uri = /^https?:\/\//i.test(shown) ? shown : `https://${shown}`
    if (URL.canParse(uri)) add(match.index, shown.length, { $type: 'app.bsky.richtext.facet#link', uri })
  }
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
