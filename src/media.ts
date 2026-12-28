import { errorFields, log } from './log.js'
import { createHash, createHmac, hkdfSync } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import type { Executor } from './db/client.js'
import { media, mediaChunks } from './db/schema.js'
import { EngineError, invalid, notFound } from './errors.js'
import type { MediaFile, MediaInfo, MessageFile } from './platforms/types.js'
import { Mp4Scanner } from './mp4.js'
import { isQuickTime, mp4Name, preparedVideo } from './video-file.js'

export const maxImageBytes = 10 * 1024 * 1024
export const maxVideoBytes = 1024 * 1024 * 1024
/** The one document stored: a PDF, for a message. The largest any channel takes is 25 MB. */
export const documentType = 'application/pdf'
export const maxDocumentBytes = 25 * 1024 * 1024
/** The one sound stored: an M4A (AAC in an MP4 without pictures), what phones and browsers record, for a message. */
export const audioType = 'audio/mp4'
export const maxAudioBytes = 25 * 1024 * 1024
export const maxMediaBytes = maxVideoBytes
/**
 * Files are stored and read one chunk at a time, so their size does not reach
 * the engine's memory. An image always fits in its first chunk. A multiple of
 * 256 KiB, the unit of YouTube's resumable upload.
 */
export const mediaChunkBytes = 16 * 1024 * 1024
/** How long an upload may take: the API's request timeout. */
export const mediaUploadTimeoutMs = 15 * 60_000

export function sniffMedia(data: Buffer): 'image/jpeg' | 'image/png' | 'video/mp4' | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  // ISO base media: a leading `ftyp` box with an MP4-family brand.
  if (data.length > 12 && data.toString('latin1', 4, 8) === 'ftyp' && /^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(data.toString('latin1', 8, 12))) return 'video/mp4'
  return null
}

/** The names an M4A goes by: the registered one, and those of iPhones and Firefox. */
const audioTypes = new Set([audioType, 'audio/x-m4a', 'audio/m4a'])

/**
 * What a file is by its first bytes: a photo, a video, a sound or a PDF. An MP4
 * starts the same with pictures as without: called a sound, it is held to that
 * once its index was read.
 */
function sniffFile(data: Buffer, declaredType: string) {
  const mimeType = sniffMedia(data)
  if (audioTypes.has(declaredType)) return mimeType === 'video/mp4' || data.toString('latin1', 4, 12) === 'ftypM4A ' ? audioType : null
  return mimeType ?? (data.toString('latin1', 0, 5) === '%PDF-' ? documentType : null)
}

/** Half of an emoji cannot be stored nor put in a header. */
const wellFormed = (text: string) => text.replace(/\p{Surrogate}/gu, '\ufffd')

/** A PDF's name as the person who gets it sees it: at most 200 characters, always with its ending, which some apps open it by. */
export function pdfName(name: string) {
  return `${wellFormed(name.replace(/\.pdf$/i, '').slice(0, 196))}.pdf`
}

/** A sound's name, always with the ending of what it is. */
const audioName = (name: string) => `${name.replace(/\.(m4a|mp4|aac)$/i, '').slice(0, 196)}.m4a`

/** The header that has a file saved under its own name, never opened as a page. */
export function savedAs(name: string) {
  const encoded = encodeURIComponent(wellFormed(name)).replace(/['()*]/g, letter => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="document.pdf"; filename*=UTF-8''${encoded}`
}

/** JPEG start-of-frame markers; C4, C8 and CC share the range but are not frames. */
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

/** Pixel size from the file header, or null when the header cannot be read. */
export function imageSize(data: Buffer, mimeType: 'image/jpeg' | 'image/png'): { width: number, height: number } | null {
  if (mimeType === 'image/png') {
    if (data.length < 24 || data.toString('latin1', 12, 16) !== 'IHDR') return null
    return positive(data.readUInt32BE(16), data.readUInt32BE(20))
  }
  let offset = 2
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) return null
    const marker = data[offset + 1]!
    if (marker === 0xff) {
      offset += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2
      continue
    }
    if (jpegFrames.has(marker)) return positive(data.readUInt16BE(offset + 7), data.readUInt16BE(offset + 5))
    offset += 2 + data.readUInt16BE(offset + 2)
  }
  return null
}

function positive(width: number, height: number) {
  return width > 0 && height > 0 ? { width, height } : null
}

/** What an upload may call a video: a phone's MOV is stored as an MP4, and is sent as either. */
const videoTypes = new Set(['video/mp4', 'video/quicktime'])
const unsupported = () => invalid('invalid_media', 'Only JPEG and PNG images, MP4 and MOV videos, M4A sounds and PDF documents are supported')

/** Whether a file of this type may be uploaded as `declaredType`. */
const declaredAs = (mimeType: string, declaredType: string) => mimeType === 'video/mp4' ? videoTypes.has(declaredType)
  : mimeType === audioType ? audioTypes.has(declaredType) : mimeType === declaredType

const maxBytesOf = (mimeType: string) => mimeType === 'video/mp4' ? maxVideoBytes : mimeType === documentType ? maxDocumentBytes : mimeType === audioType ? maxAudioBytes : maxImageBytes

const storedName = (name: string, mimeType: string) => mimeType === 'video/mp4' ? mp4Name(name) : mimeType === documentType ? pdfName(name) : mimeType === audioType ? audioName(name) : name

/** A media file of the declared type, or an error, by its first bytes. */
async function* checked(chunks: AsyncIterable<Buffer>, declaredType: string) {
  let first = true
  for await (const chunk of chunks) {
    if (first) {
      const mimeType = isQuickTime(chunk) ? 'video/mp4' : sniffFile(chunk, declaredType)
      if (!mimeType || !declaredAs(mimeType, declaredType)) throw unsupported()
      first = false
    }
    yield chunk
  }
}

async function* inChunks(body: Buffer | AsyncIterable<Uint8Array>, size: number) {
  let pending: Buffer[] = []
  let pendingBytes = 0
  for await (const piece of Buffer.isBuffer(body) ? [body] : body) {
    pending.push(Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength))
    pendingBytes += piece.byteLength
    if (pendingBytes < size) continue
    let joined = Buffer.concat(pending)
    while (joined.length >= size) {
      yield joined.subarray(0, size)
      joined = joined.subarray(size)
    }
    pending = joined.length ? [joined] : []
    pendingBytes = joined.length
  }
  if (pendingBytes) yield Buffer.concat(pending)
}

/**
 * Stores a file as it arrives; a MOV is stored as an MP4 and a video without
 * the place it was taken (src/video-file.ts). A refused or interrupted upload
 * leaves nothing behind.
 */
export async function storeMedia(context: EngineContext, organizationId: string, name: string, declaredType: string, body: Buffer | AsyncIterable<Uint8Array>) {
  return context.db.transaction(async transaction => {
    // The transaction waits for the client between chunks: a slow upload may take the whole request timeout.
    await transaction.execute(sql.raw(`set local idle_in_transaction_session_timeout = ${mediaUploadTimeoutMs + 60_000}`))
    // The tenant's quota counts what it stores now; this upload is counted as it arrives.
    const quota = context.mediaQuotaBytes ?? 0
    const [{ used } = { used: 0 }] = quota ? await transaction.select({ used: sql<number>`coalesce(sum(${media.sizeBytes}), 0)::bigint`.mapWith(Number) })
      .from(media).where(eq(media.organizationId, organizationId)) : []
    const overQuota = () => new EngineError(413, 'storage_quota_exceeded', 'The tenant\'s media storage is full; media of older posts are deleted over time',
      { usedBytes: used, quotaBytes: quota })
    if (quota && used >= quota) throw overQuota()
    const hash = createHash('sha256')
    let id: string | undefined
    let limit = 0
    let total = 0
    let position = 0
    let scanner: Mp4Scanner | undefined
    let sound = false
    // Cut again on the way out: a video's index is held back until it is whole.
    const prepared = preparedVideo(checked(inChunks(body, mediaChunkBytes), declaredType))
    for await (const chunk of inChunks(prepared, mediaChunkBytes)) {
      total += chunk.length
      if (!id) {
        const mimeType = sniffFile(chunk, declaredType)
        if (!mimeType) throw unsupported()
        limit = maxBytesOf(mimeType)
        sound = mimeType === audioType
        if (sound || mimeType === 'video/mp4') scanner = new Mp4Scanner()
        const size = mimeType === 'image/jpeg' || mimeType === 'image/png' ? imageSize(chunk, mimeType) : null
        const [row] = await transaction.insert(media).values({ organizationId, name: storedName(name, mimeType), mimeType, sizeBytes: 0, sha256: '', width: size?.width, height: size?.height }).returning({ id: media.id })
        id = row!.id
      }
      if (total > limit) throw invalid('invalid_media', 'Images may be up to 10 MB, PDFs and sounds up to 25 MB and videos up to 1 GB')
      if (quota && used + total > quota) throw overQuota()
      hash.update(chunk)
      scanner?.push(chunk)
      await transaction.insert(mediaChunks).values({ mediaId: id, position: position++, data: chunk })
    }
    if (!id) throw unsupported()
    // A video's details, so submit can refuse what the platform would refuse after processing it.
    const video = scanner?.details()
    if (sound && (!video || video.videoCodec || video.audioCodec !== 'mp4a')) throw invalid('invalid_media', 'A sound is an M4A file: AAC, without pictures')
    const [row] = await transaction.update(media).set({ sizeBytes: total, sha256: hash.digest('hex'), ...(video ? { width: video.width, height: video.height,
      durationMs: video.durationMs, videoCodec: video.videoCodec, audioCodec: video.audioCodec } : {}) }).where(eq(media.id, id))
      .returning({ id: media.id, name: media.name, mimeType: media.mimeType, sizeBytes: media.sizeBytes, width: media.width, height: media.height,
        durationMs: media.durationMs, videoCodec: media.videoCodec, audioCodec: media.audioCodec })
    await recordEvent(transaction, { organizationId, kind: 'media.stored', detail: { mediaId: id, sizeBytes: total } })
    return row!
  })
}

/** How far ahead a file may be kept: whoever still needs it asks again before. */
export const maxMediaKeepDays = 31

/**
 * Keeps files a draft, a post waiting for approval or a recurring post still uses, which the engine knows nothing of:
 * retention leaves them until `until`. A later date stays. Answers which are gone (or never were the tenant's).
 */
export async function keepMedia(context: EngineContext, organizationId: string, ids: string[], until: Date) {
  const now = clock(context).getTime()
  if (until.getTime() <= now || until.getTime() > now + maxMediaKeepDays * 86_400_000) {
    throw invalid('invalid_until', `until must be in the next ${maxMediaKeepDays} days`)
  }
  const unique = [...new Set(ids)]
  const kept = await context.db.update(media).set({ keptUntil: sql`greatest(${media.keptUntil}, ${until.toISOString()}::timestamptz)` })
    .where(and(eq(media.organizationId, organizationId), inArray(media.id, unique))).returning({ id: media.id })
  const found = new Set(kept.map(row => row.id))
  return { missing: unique.filter(id => !found.has(id)) }
}

/** Which of these files the tenant still has: one that retention deleted is left out. */
export async function listMedia(executor: Executor, organizationId: string, ids: string[]) {
  const rows = await executor.select({ id: media.id, name: media.name, mimeType: media.mimeType, sizeBytes: media.sizeBytes, width: media.width, height: media.height,
    durationMs: media.durationMs }).from(media).where(and(eq(media.organizationId, organizationId), inArray(media.id, ids)))
  return { media: ids.flatMap(id => rows.find(row => row.id === id) ?? []) }
}

/** Metadata of the tenant's media, in the order given. Throws when one is missing or foreign. */
export async function loadMediaInfo(executor: Executor, organizationId: string, ids: string[]): Promise<MediaInfo[]> {
  if (!ids.length) return []
  const rows = await executor.select({ id: media.id, mimeType: media.mimeType, sizeBytes: media.sizeBytes, width: media.width, height: media.height,
    durationMs: media.durationMs, videoCodec: media.videoCodec, audioCodec: media.audioCodec })
    // Locked for the submission's transaction, so retention cannot delete a file a new job is about to name (src/retention.ts).
    .from(media).where(and(eq(media.organizationId, organizationId), inArray(media.id, ids))).for('share')
  return ids.map(id => {
    const row = rows.find(value => value.id === id)
    if (!row) throw notFound('Media')
    return row
  })
}

/** A part of a file, its first and last byte included. */
export interface ByteRange { start: number, end: number }

/**
 * The part a `Range` header asks for, as a video player does to start in the
 * middle or to read the index at the end: iPhones and Safari play no video
 * from a server that has no ranges. Null for the whole file: without the
 * header, with one that is not understood and with several ranges, as
 * RFC 9110 allows. `unsatisfiable` when the file ends before it.
 */
export function byteRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  const asked = /^bytes=(\d{1,15})?-(\d{1,15})?$/.exec(header?.trim() ?? '')
  if (!asked || (asked[1] === undefined && asked[2] === undefined)) return null
  const last = asked[2] === undefined ? size - 1 : Number(asked[2])
  if (asked[1] === undefined) return last === 0 ? 'unsatisfiable' : { start: Math.max(0, size - last), end: size - 1 }
  const start = Number(asked[1])
  if (last < start && asked[2] !== undefined) return null
  return start >= size ? 'unsatisfiable' : { start, end: Math.min(last, size - 1) }
}

/** A part's bytes: only what it covers leaves the database. Every stored chunk but the last is `mediaChunkBytes` long. */
async function* mediaPart(executor: Executor, id: string, { start, end }: ByteRange) {
  const slice = (data: AnyPgColumn, from: number, length: number) => sql<Buffer>`substring(${data} from ${from + 1}::int for ${length}::int)`.mapWith(data)
  const [row] = await executor.select({ data: slice(media.data, start, end - start + 1) }).from(media).where(eq(media.id, id)).limit(1)
  if (row?.data) {
    yield row.data
    return
  }
  for (let position = Math.floor(start / mediaChunkBytes); position * mediaChunkBytes <= end; position++) {
    const first = Math.max(0, start - position * mediaChunkBytes)
    const last = Math.min(mediaChunkBytes - 1, end - position * mediaChunkBytes)
    const [chunk] = await executor.select({ data: slice(mediaChunks.data, first, last - first + 1) }).from(mediaChunks)
      .where(and(eq(mediaChunks.mediaId, id), eq(mediaChunks.position, position))).limit(1)
    if (!chunk) return
    yield chunk.data
  }
}

/** One file's bytes in order, read from the database as they are consumed. */
async function* mediaBytes(executor: Executor, id: string) {
  const [row] = await executor.select({ data: media.data }).from(media).where(eq(media.id, id)).limit(1)
  if (row?.data) {
    yield row.data
    return
  }
  for (let position = 0; ; position++) {
    const [chunk] = await executor.select({ data: mediaChunks.data }).from(mediaChunks).where(and(eq(mediaChunks.mediaId, id), eq(mediaChunks.position, position))).limit(1)
    if (!chunk) return
    yield chunk.data
  }
}

export async function loadMedia(executor: Executor, organizationId: string, ids: string[]): Promise<MediaFile[]> {
  if (!ids.length) return []
  const rows = await executor.select({ id: media.id, name: media.name, mimeType: media.mimeType, sizeBytes: media.sizeBytes, width: media.width, height: media.height }).from(media)
    .where(and(eq(media.organizationId, organizationId), inArray(media.id, ids)))
  return ids.map(id => {
    const row = rows.find(value => value.id === id)
    if (!row) throw notFound('Media')
    return { ...row, chunks: () => mediaBytes(executor, row.id) }
  })
}

export async function readMedia(executor: Executor, organizationId: string, id: string) {
  const [row] = await loadMedia(executor, organizationId, [id])
  return { ...row!, part: (range: ByteRange) => mediaPart(executor, id, range) }
}

/** The whole file in memory, for what a platform takes in one piece: images, and a message's short videos, sounds and documents. */
export async function mediaFileBytes(file: Pick<MediaFile, 'chunks'>) {
  const parts: Buffer[] = []
  for await (const part of file.chunks()) parts.push(part)
  return Buffer.concat(parts)
}

/** A stored photo, video, sound or PDF of a message whole, with its name and size, for a channel that takes its bytes; null when it is no longer stored. */
export async function messageFile(executor: Executor, organizationId: string, id: string): Promise<MessageFile | null> {
  const [row] = await executor.select({ name: media.name, mimeType: media.mimeType, width: media.width, height: media.height }).from(media)
    .where(and(eq(media.organizationId, organizationId), eq(media.id, id))).limit(1)
  if (!row) return null
  return { ...row, bytes: await mediaFileBytes({ chunks: () => mediaBytes(executor, id) }) }
}

/**
 * Signed, short-lived public URLs for media, served by the dashboard API.
 * Platforms such as Instagram fetch images from a URL, and the engine has no
 * public ingress. Both sides derive the key from the shared service token.
 */
export interface PublicMedia {
  baseUrl: string
  key: Buffer
  lifetimeMs: number
}

export function publicMediaKey(serviceToken: string) {
  return Buffer.from(hkdfSync('sha256', serviceToken, '', 'openagency-social media-url v1', 32))
}

export function mediaSignature(key: Buffer, organizationId: string, mediaId: string, expires: number) {
  return createHmac('sha256', key).update(`${organizationId}\n${mediaId}\n${expires}`).digest('base64url')
}

export function publicMediaUrl(publicMedia: PublicMedia, organizationId: string, mediaId: string, now: Date) {
  const expires = Math.floor((now.getTime() + publicMedia.lifetimeMs) / 1000)
  const url = new URL(`${publicMedia.baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(organizationId)}/${encodeURIComponent(mediaId)}`)
  url.searchParams.set('expires', String(expires))
  url.searchParams.set('signature', mediaSignature(publicMedia.key, organizationId, mediaId, expires))
  return url.href
}

/**
 * At start: PUBLIC_MEDIA_URL is where Instagram and the browser runner fetch
 * media, so an address that does not answer at all makes every such post fail
 * later. Any HTTP answer counts (the route wants a signature); only a network
 * failure is reported. Returns whether it answered.
 */
export async function checkPublicMediaUrl(baseUrl: string | undefined, fetcher: typeof fetch = fetch) {
  if (!baseUrl) {
    log('warn', 'PUBLIC_MEDIA_URL is not set: Instagram and browser posts with media are refused')
    return false
  }
  try {
    await fetcher(baseUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    return true
  } catch (error) {
    log('error', 'PUBLIC_MEDIA_URL does not answer: Instagram and browser posts with media will fail', { url: new URL(baseUrl).origin, ...errorFields(error) })
    return false
  }
}
