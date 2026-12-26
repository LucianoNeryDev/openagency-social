import type { MediaDownloadResult } from '../types.js'

/** Errors the stream once more than `max` bytes went through, whatever the headers said. */
export function byteLimit(max: number) {
  let seen = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > max) controller.error(new Error('Media larger than allowed'))
      else controller.enqueue(chunk)
    },
  })
}

/** Exactly as many bytes as announced: more or fewer fail the read, so a wrong length never passes for a whole file. */
export function exactLength(size: number) {
  let seen = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > size) controller.error(new Error('Media longer than announced'))
      else controller.enqueue(chunk)
    },
    flush(controller) {
      if (seen < size) controller.error(new Error('Media shorter than announced'))
    },
  })
}

/** Meta's own media hosts; an address elsewhere is never opened. */
const messageMediaHosts = /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com)$/
const maxRedirects = 3

const onMediaHost = (url: URL) => url.protocol === 'https:' && !url.port && messageMediaHosts.test(url.hostname)
/** Whether an address is a file of Meta's rather than a page. */
export const isMessageMedia = (address: string) => URL.canParse(address) && onMediaHost(new URL(address))

/** A file of a message at the address Meta just gave, which is signed: it is asked for without the account's token. */
export async function downloadSigned(fetcher: typeof fetch, address: string, options: { maxBytes: number, mimeType?: string | undefined }): Promise<MediaDownloadResult> {
  let url = new URL(address)
  for (let hop = 0; ; hop++) {
    if (!onMediaHost(url)) throw new Error('Unexpected media host')
    const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000) })
    const next = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (next !== null) {
      await response.body?.cancel()
      if (hop >= maxRedirects) throw new Error('Media download redirected too often')
      url = new URL(next, url)
      continue
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      if ([403, 404, 410].includes(response.status)) return { kind: 'unavailable', reason: 'gone' }
      throw new Error(`Media download returned ${response.status}`)
    }
    const length = Number(response.headers.get('content-length') ?? Number.NaN)
    if (Number.isFinite(length) && length > options.maxBytes) {
      await response.body.cancel()
      return { kind: 'unavailable', reason: 'too_large' }
    }
    const mimeType = (response.headers.get('content-type') ?? options.mimeType ?? 'application/octet-stream').split(';')[0]!.trim()
    // `content-length` counts the bytes on the wire: with an encoding, not those handed on.
    const sizeBytes = Number.isFinite(length) && !response.headers.get('content-encoding') ? length : null
    return { kind: 'ok', mimeType, sizeBytes, body: response.body.pipeThrough(byteLimit(options.maxBytes)) }
  }
}
