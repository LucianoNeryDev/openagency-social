import { invalid } from './errors.js'
import { boxes, child, type Box } from './mp4.js'

/**
 * What is done to a video as it is uploaded, without touching its pictures or
 * sound:
 *
 * - A QuickTime file (`.mov`, what an iPhone records) becomes an MP4. Both
 *   hold the same H.264 or HEVC pictures and AAC sound in the same boxes; only
 *   the file's brand and a few boxes that describe the tracks differ.
 * - The notes the phone wrote beside the video go: the place it was taken,
 *   the phone's model, the time. A photo loses them when it is prepared.
 *
 * Every change keeps the length of what it replaces (what is dropped becomes
 * a `free` box of zeros), so the media data stays where the file says it is
 * and a file of 1 GB is never held: only the `moov` box is.
 */

/** A longer `moov` is not held: an MP4 is then stored as it is, a MOV refused. */
const maxMoovBytes = 64 * 1024 * 1024

/** What a phone or a camera records and every MP4 player reads. */
const movVideoCodecs = new Set(['avc1', 'avc3', 'hvc1', 'hev1'])
const movAudioCodec = 'mp4a'

/** Whether a file starts as a QuickTime movie. */
export function isQuickTime(head: Buffer) {
  return head.length >= 12 && head.toString('latin1', 4, 12) === 'ftypqt  '
}

function isIsoMedia(head: Buffer) {
  return head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp'
}

const refused = (reason: string) => invalid('unsupported_video', `This MOV cannot be made an MP4: ${reason}`)

/**
 * The file's chunks, changed as above on their way. Anything that is not a
 * video passes through. Chunks may come out longer than they came in.
 */
export async function* preparedVideo(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  /** Bytes not passed on yet; the first is at `base` in the file. */
  let held: Buffer = Buffer.alloc(0)
  let base = 0
  /** Where the next top-level box starts. */
  let next = 0
  let quickTime = false
  let looking: boolean | null = null
  for await (const chunk of chunks) {
    // A copy: what is changed below must not be the caller's memory.
    held = Buffer.concat([held, chunk])
    if (looking === null) {
      if (held.length < 16) continue
      looking = isIsoMedia(held)
      quickTime = isQuickTime(held)
    }
    let waiting = false
    while (looking) {
      const at = next - base
      if (at >= held.length) break
      const head = boxHead(held, at)
      if (!head) {
        waiting = true
        break
      }
      if (head.type === 'moov') {
        if (head.size > maxMoovBytes) {
          if (quickTime) throw refused('its index is too large')
          looking = false
          break
        }
        if (held.length - at < head.size) {
          waiting = true
          break
        }
        const moov: Box = { type: 'moov', start: at + head.bytes, end: at + head.size }
        if (quickTime) moovToMp4(held, moov)
        else dropNotes(held, moov)
        looking = false
        quickTime = false
        break
      }
      if (head.type === 'ftyp' && quickTime) {
        if (held.length - at < head.size) {
          waiting = true
          break
        }
        brandAsMp4(held, at + head.bytes, at + head.size)
      }
      // A size that makes no sense, or a box that runs to the end of the file: nothing more to find.
      if (head.size < head.bytes) looking = false
      else next += head.size
    }
    if (waiting) continue
    yield held
    base += held.length
    held = Buffer.alloc(0)
  }
  // A MOV cut before its index, or with none.
  if (quickTime) throw refused('it is incomplete')
  if (held.length) yield held
}

/** A box's type and size at `at`; undefined while its head has not arrived whole. A size of 0 runs to the end of the file. */
function boxHead(data: Buffer, at: number) {
  if (data.length - at < 8) return undefined
  const size = data.readUInt32BE(at)
  const type = data.toString('latin1', at + 4, at + 8)
  if (size !== 1) return { type, size, bytes: 8 }
  if (data.length - at < 16) return undefined
  return { type, size: Number(data.readBigUInt64BE(at + 8)), bytes: 16 }
}

/** `qt  ` becomes an MP4's brands, one for one. */
function brandAsMp4(data: Buffer, start: number, end: number) {
  data.write('mp42', start, 'latin1')
  data.writeUInt32BE(0, start + 4)
  for (let at = start + 8, first = true; at + 4 <= end; at += 4, first = false) data.write(first ? 'isom' : 'mp42', at, 'latin1')
}

/** Turns a box into free space of the same length: readers skip it, and nothing of it is left. */
function free(data: Buffer, box: Box) {
  data.write('free', box.start - (longSize(data, box) ? 12 : 4), 'latin1')
  data.fill(0, box.start, box.end)
}

/** Whether a box says its size in 64 bits: its type is then 12 bytes before its content, not 4. */
function longSize(data: Buffer, box: Box) {
  return data.toString('latin1', box.start - 4, box.start) !== box.type
}

/** An MP4's notes: the place (`©xyz`), the phone, the date, in `udta` and `meta`. */
function dropNotes(data: Buffer, moov: Box) {
  const isNote = (box: Box) => box.type === 'udta' || box.type === 'meta'
  for (const box of [...boxes(data, moov.start, moov.end)]) {
    if (isNote(box)) free(data, box)
    else if (box.type === 'trak') for (const inner of [...boxes(data, box.start, box.end)]) if (isNote(inner)) free(data, inner)
  }
}

interface Track { box: Box, mdia: Box, handler: string, codec: string }

function moovToMp4(data: Buffer, moov: Box) {
  const tracks: Track[] = []
  for (const box of [...boxes(data, moov.start, moov.end)]) {
    if (box.type === 'cmov') throw refused('its index is compressed')
    if (box.type === 'trak') tracks.push(readTrack(data, box))
    else if (box.type !== 'mvhd' && box.type !== 'mvex') free(data, box)
  }
  const pictures = tracks.filter(track => track.handler === 'vide')
  const sounds = tracks.filter(track => track.handler === 'soun')
  const video = pictures.find(track => movVideoCodecs.has(track.codec))
  if (!video) throw refused(pictures.length ? `its video is ${printable(pictures[0]!.codec)}, not H.264 or HEVC` : 'it has no video')
  // An iPhone's spatial recording has its sound twice, the second time as AAC for everyone else.
  const audio = sounds.find(track => track.codec === movAudioCodec)
  if (sounds.length && !audio) throw refused(`its sound is ${printable(sounds[0]!.codec)}, not AAC`)
  for (const track of tracks) {
    if (track === video || track === audio) trackToMp4(data, track)
    // Everything else is the phone's own: where it pointed, faces, depth.
    else free(data, track.box)
  }
}

const printable = (codec: string) => /^[\x21-\x7e][\x20-\x7e]{3}$/.test(codec) ? codec.trim() : 'unknown'

function readTrack(data: Buffer, box: Box): Track {
  const mdia = child(data, box, 'mdia')
  const hdlr = mdia && child(data, mdia, 'hdlr')
  const entry = mdia && firstEntry(data, mdia)
  if (!mdia || !hdlr || hdlr.end - hdlr.start < 12) return { box, mdia: mdia ?? box, handler: '', codec: '' }
  return { box, mdia, handler: data.toString('latin1', hdlr.start + 8, hdlr.start + 12), codec: entry?.type ?? '' }
}

function sampleTable(data: Buffer, mdia: Box) {
  const minf = child(data, mdia, 'minf')
  return { minf, stsd: minf && childOf(data, child(data, minf, 'stbl'), 'stsd') }
}

const childOf = (data: Buffer, parent: Box | undefined, type: string) => parent && child(data, parent, type)

/** The first sample description of a track, which names its codec. */
function firstEntry(data: Buffer, mdia: Box): Box | undefined {
  const { stsd } = sampleTable(data, mdia)
  return stsd && [...boxes(data, stsd.start + 8, stsd.end)][0]
}

function trackToMp4(data: Buffer, { box, mdia, handler }: Track) {
  for (const inner of [...boxes(data, box.start, box.end)]) {
    // Enabled: the AAC beside a spatial sound is the track a player should skip, and is now the only one.
    if (inner.type === 'tkhd') data[inner.start + 3]! |= 1
    else if (inner.type !== 'edts' && inner.type !== 'mdia') free(data, inner)
  }
  for (const inner of [...boxes(data, mdia.start, mdia.end)]) {
    if (inner.type === 'mdhd') {
      // QuickTime's own language numbers become "undetermined" in ISO 639-2.
      const at = inner.start + (data[inner.start] === 1 ? 32 : 20)
      if (at + 2 <= inner.end && data.readUInt16BE(at) < 0x400) data.writeUInt16BE(0x55c4, at)
    } else if (inner.type === 'hdlr') {
      // The component's type, maker and name: reserved in an MP4, but for a name that may be empty.
      data.fill(0, inner.start + 4, inner.start + 8)
      data.fill(0, inner.start + 12, inner.end)
    } else if (inner.type !== 'minf') {
      free(data, inner)
    }
  }
  const { minf, stsd } = sampleTable(data, mdia)
  if (!minf || !stsd) throw refused('its index is damaged')
  for (const inner of [...boxes(data, minf.start, minf.end)]) {
    if (inner.type === 'hdlr') free(data, inner)
    else if (inner.type === 'dinf') ownData(data, inner)
  }
  if (handler === 'soun') for (const entry of [...boxes(data, stsd.start + 8, stsd.end)]) soundEntryToMp4(data, entry)
}

/** The track's data is in this very file, said the way an MP4 says it. */
function ownData(data: Buffer, dinf: Box) {
  const dref = child(data, dinf, 'dref')
  if (!dref) throw refused('its index is damaged')
  for (const entry of [...boxes(data, dref.start + 8, dref.end)]) {
    if (entry.end - entry.start < 4 || !(data[entry.start + 3]! & 1)) throw refused('its media are in another file')
    data.write('url ', entry.start - 4, 'latin1')
    // An empty name: with the flag set, the address says nothing.
    data.fill(0, entry.start + 4, entry.end)
  }
}

/** The bytes of a sample entry before its own boxes: 8 of any entry, 20 of a sound one. */
const soundFields = 28
/** What QuickTime's second and third version of a sound entry add after them. */
const extraFields = [0, 16, 36]

/**
 * QuickTime describes AAC in a longer form, with the decoder's settings
 * (`esds`) inside a `wave` box. An MP4 has the short form with `esds` right
 * after it; what is left over becomes free space.
 */
function soundEntryToMp4(data: Buffer, entry: Box) {
  if (entry.type !== movAudioCodec) throw refused('its sound changes format midway')
  const version = entry.end - entry.start >= soundFields ? data.readUInt16BE(entry.start + 8) : -1
  const extra = extraFields[version]
  if (extra === undefined || entry.end - entry.start < soundFields + extra) throw refused('its sound is described in an unknown way')
  const inner: Box = { type: entry.type, start: entry.start + soundFields + extra, end: entry.end }
  const wave = child(data, inner, 'wave')
  const esds = child(data, inner, 'esds') ?? childOf(data, wave, 'esds')
  if (!esds) throw refused('its sound has no decoder settings')
  const settings = Buffer.from(data.subarray(esds.start - 8, esds.end))
  if (version === 2) {
    // The third version keeps the true values in its own fields.
    data.writeUInt16BE(Math.min(0xffff, data.readUInt32BE(entry.start + 40)), entry.start + 16)
    const rate = Math.round(data.readDoubleBE(entry.start + 32))
    data.writeUInt32BE(rate > 0 && rate <= 0xffff ? rate * 0x10000 : 0, entry.start + 24)
  }
  data.fill(0, entry.start + 8, entry.start + 16)
  data.writeUInt16BE(16, entry.start + 18)
  data.fill(0, entry.start + 20, entry.start + 24)
  const start = entry.start + soundFields
  const left = entry.end - start - settings.length
  if (left && left < 8) throw refused('its sound is described in an unknown way')
  settings.copy(data, start)
  data.fill(0, start + settings.length, entry.end)
  if (left) {
    data.writeUInt32BE(left, start + settings.length)
    data.write('free', start + settings.length + 4, 'latin1')
  }
}

/** A MOV's name with an MP4's ending: some platforms are sent the file's name. */
export function mp4Name(name: string) {
  return name.replace(/\.(mov|qt)$/i, '.mp4')
}
