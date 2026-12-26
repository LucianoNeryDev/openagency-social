import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { imageSize, sniffMedia } from './media.js'
import { isPublicAddress, publicOnlyLookup, publicUrlProblem, systemResolver, type Resolver } from './public-address.js'

/** What a page says of itself for whoever links to it (Open Graph, else its title and description). */
export interface LinkPreview {
  title: string
  description: string
  /** A JPEG or PNG whose size could be read. */
  image?: { mimeType: 'image/jpeg' | 'image/png', width: number, height: number, bytes: Buffer }
}

/** Null when the page gives no title, cannot be read or is not public. It never throws. */
export type LinkPreviewReader = (url: string) => Promise<LinkPreview | null>

/** The rest of a page is not read: YouTube's says its title after 800 KB, most within a few. */
const maxPageBytes = 2 * 1024 * 1024
const maxPictureBytes = 5 * 1024 * 1024
const maxRedirects = 3
/** The longest tag read: a page's are far shorter. */
const maxTagLength = 5_000

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', agrave: 'à', egrave: 'è', eacute: 'é', igrave: 'ì', ograve: 'ò', ugrave: 'ù',
  Agrave: 'À', Egrave: 'È', Eacute: 'É', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', ndash: '–', mdash: '—', hellip: '…', euro: '€', middot: '·', bull: '•' }

function decoded(text: string) {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return entities[name] ?? whole
    const code = decimal ? Number(decimal) : parseInt(hex!, 16)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
  }).replace(/\s+/g, ' ').trim()
}

const clip = (text: string, most: number) => {
  const characters = Array.from(text)
  return characters.length > most ? `${characters.slice(0, most - 1).join('').trimEnd()}…` : text
}

/** Where a tag that starts at `from` ends, past any `>` inside quotes; -1 when it does not within `maxTagLength`. */
function tagEnd(html: string, from: number) {
  let quote = ''
  for (let at = from; at < Math.min(html.length, from + maxTagLength); at++) {
    const character = html[at]!
    if (quote) {
      if (character === quote) quote = ''
    } else if (character === '"' || character === '\'') quote = character
    else if (character === '>') return at
  }
  return -1
}

/** The page's meta tags by `property` or `name`, the first of each, and its title. Read by hand: it goes through a page once, whatever is in it. */
export function pageMeta(html: string) {
  const values = new Map<string, string>()
  // Looked for in the page itself: lowercasing it all moves what follows a letter that grows (`İ`).
  const find = (what: string, from: number) => {
    const pattern = new RegExp(what, 'gi')
    pattern.lastIndex = from
    return pattern.exec(html)?.index ?? -1
  }
  for (let at = find('<meta', 0); at !== -1;) {
    const end = tagEnd(html, at + 5)
    if (end !== -1) {
      const attributes = new Map<string, string>()
      for (const [, name, double, single, bare] of html.slice(at + 5, end).matchAll(/([a-zA-Z:-]{1,40})\s{0,10}=\s{0,10}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) attributes.set(name!.toLowerCase(), double ?? single ?? bare ?? '')
      const name = (attributes.get('property') ?? attributes.get('name') ?? '').toLowerCase()
      const content = decoded(attributes.get('content') ?? '')
      if (name && content && !values.has(name)) values.set(name, content)
    }
    at = find('<meta', end === -1 ? at + maxTagLength : end)
  }
  const open = find('<title', 0)
  const start = open === -1 ? -1 : tagEnd(html, open + 6)
  const close = start === -1 ? -1 : find('</title', start)
  return { values, title: close === -1 ? '' : decoded(html.slice(start + 1, Math.min(close, start + maxTagLength))) }
}

/** The page's text in the encoding it says it is in. */
function pageText(bytes: Buffer, contentType: string) {
  const label = /charset=["']?([\w-]{1,40})/i.exec(contentType)?.[1] ?? /<meta[^>]{0,200}charset=["']?([\w-]{1,40})/i.exec(bytes.subarray(0, 4_096).toString('latin1'))?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return bytes.toString('utf8')
  }
}

/**
 * Reads the page a post links to, for the platforms that make no preview of
 * their own. Someone typed the address, so only public ones are reached, as
 * for webhooks: HTTPS on its usual port, resolved and checked at every step
 * of a redirect, with nothing of the engine's in the request.
 */
export function createLinkPreviewReader(options: { timeoutMs?: number,
  /** Tests only: where host names lead, which addresses and ports may be reached, and the CA of a local server. */
  resolver?: Resolver, allowAddress?: (address: string) => boolean, anyPort?: boolean, ca?: string } = {}): LinkPreviewReader {
  const lookup = publicOnlyLookup(options.resolver ?? systemResolver, options.allowAddress ?? isPublicAddress)

  const open = (url: URL, accept: string, signal: AbortSignal) => new Promise<IncomingMessage>((resolve, reject) => {
    if (publicUrlProblem(url.href) || (url.port && !options.anyPort)) return reject(new Error('Not a public address'))
    request(url, { lookup, agent: false, signal, ...(options.ca ? { ca: options.ca } : {}),
      headers: { accept, 'accept-encoding': 'identity', 'accept-language': 'it, en;q=0.8', 'user-agent': 'OpenAgency-Social-LinkPreview/1' } }, resolve).on('error', reject).end()
  })

  /** At most `most` bytes: what is over is left unread when `cut`, and refused otherwise. */
  async function read(address: string, accept: string, most: number, cut: boolean, signal: AbortSignal) {
    let url = new URL(address)
    for (let step = 0; step <= maxRedirects; step++) {
      if (url.protocol === 'http:') url.protocol = 'https:'
      url.hash = ''
      const response = await open(url, accept, signal)
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.destroy()
        url = new URL(response.headers.location, url)
        continue
      }
      if (status !== 200 || (response.headers['content-encoding'] ?? 'identity') !== 'identity') {
        response.destroy()
        return null
      }
      const parts: Buffer[] = []
      let size = 0
      for await (const part of response as AsyncIterable<Buffer>) {
        parts.push(part)
        size += part.length
        if (size > most) break
      }
      if (size > most && !cut) return null
      return { url, type: response.headers['content-type'] ?? '', bytes: Buffer.concat(parts) }
    }
    return null
  }

  async function picture(address: string, signal: AbortSignal): Promise<LinkPreview['image']> {
    const file = await read(address, 'image/jpeg, image/png', maxPictureBytes, false, signal).catch(() => null)
    const mimeType = file && sniffMedia(file.bytes)
    if (!file || !mimeType || mimeType === 'video/mp4') return undefined
    const size = imageSize(file.bytes, mimeType)
    return size ? { mimeType, ...size, bytes: file.bytes } : undefined
  }

  return async (address) => {
    try {
      const signal = AbortSignal.timeout(options.timeoutMs ?? 15_000)
      const page = await read(address, 'text/html', maxPageBytes, true, signal)
      if (!page || !/^(text\/html|application\/xhtml\+xml)\b/i.test(page.type)) return null
      const { values, title } = pageMeta(pageText(page.bytes, page.type))
      const said = (...names: string[]) => names.map(name => values.get(name)).find(Boolean) ?? ''
      const name = said('og:title', 'twitter:title') || title
      if (!name) return null
      const source = said('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src')
      const image = source && URL.canParse(source, page.url.href) ? await picture(new URL(source, page.url).href, signal) : undefined
      return { title: clip(name, 190), description: clip(said('og:description', 'twitter:description', 'description'), 500), ...(image ? { image } : {}) }
    } catch {
      return null
    }
  }
}
