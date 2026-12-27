import { z } from 'zod'

/**
 * What a link's preview card shows. Bluesky reads no page for a post: whoever
 * writes it sends the card along. The official app asks this service of
 * Bluesky's for it, which opens the page and its picture itself, so the
 * engine opens no address someone typed in a post.
 */
const service = 'https://cardyb.bsky.app'
const timeoutMs = 10_000
const maxAnswerBytes = 200_000
/** The most `app.bsky.embed.external` takes as its picture. */
const maxImageBytes = 1_000_000

const answerSchema = z.object({ error: z.string().optional(), title: z.string().optional(), description: z.string().optional(), image: z.string().optional() })

export interface LinkCard {
  uri: string
  title: string
  description: string
  image?: { mimeType: string, bytes: Buffer }
}

const clip = (text: string, most: number) => {
  const characters = Array.from(text.replace(/\s+/g, ' ').trim())
  return characters.length > most ? `${characters.slice(0, most - 1).join('')}…` : characters.join('')
}

/** The answer's bytes, or null when it is not a success or is over `most`. */
async function read(fetcher: typeof fetch, url: URL, most: number) {
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok || !response.body) return null
  const parts: Buffer[] = []
  let size = 0
  for await (const part of response.body) {
    size += part.length
    if (size > most) return null
    parts.push(Buffer.from(part))
  }
  return { mimeType: response.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase() ?? '', bytes: Buffer.concat(parts) }
}

/** A link's card, or null when the page has no title or the service does not answer: a post goes out without one. */
export async function linkCard(fetcher: typeof fetch, uri: string): Promise<LinkCard | null> {
  try {
    const url = new URL('/v1/extract', service)
    url.searchParams.set('url', uri)
    const answer = await read(fetcher, url, maxAnswerBytes)
    if (!answer) return null
    const page = answerSchema.parse(JSON.parse(answer.bytes.toString('utf8')))
    const title = clip(page.title ?? '', 300)
    if (page.error || !title) return null
    const image = page.image && URL.canParse(page.image) && new URL(page.image).origin === service
      ? await read(fetcher, new URL(page.image), maxImageBytes).catch(() => null) : null
    return { uri, title, description: clip(page.description ?? '', 1_000), ...(image && /^image\/(jpeg|png|webp|gif)$/.test(image.mimeType) && image.bytes.length ? { image } : {}) }
  } catch {
    return null
  }
}
