/** Builds small MP4 files with the boxes src/mp4.ts reads, for tests. */
export function box(type: string, ...payload: Buffer[]) {
  const body = Buffer.concat(payload)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + body.length)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}

const u32 = (...values: number[]) => {
  const buffer = Buffer.alloc(4 * values.length)
  values.forEach((value, index) => buffer.writeInt32BE(value | 0, index * 4))
  return buffer
}

function mvhd(durationMs: number, timescale: number, version: 0 | 1) {
  const duration = Math.round(durationMs / 1000 * timescale)
  if (version === 1) {
    const times = Buffer.alloc(16)
    const length = Buffer.alloc(8)
    length.writeBigUInt64BE(BigInt(duration))
    return box('mvhd', Buffer.from([1, 0, 0, 0]), times, u32(timescale), length, Buffer.alloc(80))
  }
  return box('mvhd', Buffer.from([0, 0, 0, 0]), u32(0, 0, timescale, duration), Buffer.alloc(80))
}

function tkhd(width: number, height: number, rotate: boolean) {
  // Identity, or a quarter turn (a vertical phone video stored landscape).
  const matrix = rotate ? u32(0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000) : u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)
  return box('tkhd', Buffer.from([0, 0, 0, 3]), u32(0, 0, 1, 0, 0), Buffer.alloc(8), Buffer.alloc(8), matrix, u32(width * 0x10000, height * 0x10000))
}

function trak(handler: 'vide' | 'soun', codec: string, size?: { width: number, height: number, rotate: boolean }) {
  const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from(handler, 'latin1'), Buffer.alloc(13))
  const entry = Buffer.concat([u32(16), Buffer.from(codec, 'latin1'), Buffer.alloc(8)])
  const stsd = box('stsd', Buffer.alloc(4), u32(1), entry)
  return box('trak', ...(size ? [tkhd(size.width, size.height, size.rotate)] : []), box('mdia', hdlr, box('minf', box('stbl', stsd))))
}

export interface Mp4Options {
  durationMs?: number
  width?: number
  height?: number
  rotate?: boolean
  videoCodec?: string | null
  audioCodec?: string | null
  /** `moov` after the media data, as encoders write it without "fast start". */
  moovLast?: boolean
  mdatBytes?: number
  /** The first brand of its `ftyp`; `M4A ` is an iPhone's recording. */
  brand?: string
  /** The media data box with a 64-bit size. */
  largeMdat?: boolean
  timescale?: number
  version?: 0 | 1
}

export function mp4(options: Mp4Options = {}) {
  const { durationMs = 20_000, width = 1080, height = 1920, rotate = false, videoCodec = 'avc1', audioCodec = 'mp4a' } = options
  const tracks = [
    ...(videoCodec ? [trak('vide', videoCodec, { width, height, rotate })] : []),
    ...(audioCodec ? [trak('soun', audioCodec)] : []),
  ]
  const moov = box('moov', mvhd(durationMs, options.timescale ?? 600, options.version ?? 0), ...tracks)
  const data = Buffer.alloc(options.mdatBytes ?? 64, 7)
  const mdat = options.largeMdat
    ? Buffer.concat([u32(1), Buffer.from('mdat'), (() => { const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(16 + data.length)); return size })(), data])
    : box('mdat', data)
  const ftyp = box('ftyp', Buffer.from(options.brand ?? 'isom', 'latin1'), u32(512), Buffer.from('isomiso2avc1mp41', 'latin1'))
  return Buffer.concat(options.moovLast ? [ftyp, mdat, moov] : [ftyp, moov, mdat])
}

export interface MovOptions {
  videoCodec?: string | null
  /** The sound's codecs, one track each, and QuickTime's version of their description. */
  sounds?: Array<{ codec: string, version?: 0 | 1 | 2 }>
  moovFirst?: boolean
  mdatBytes?: number
  /** An `alis` reference to another file. */
  elsewhere?: boolean
}

/** The place an iPhone writes in a video, as `mov()` does in three places. */
export const movPlace = '+41.1171+016.8719'
/** The decoder settings of the sound `mov()` writes. */
export const movEsds = box('esds', Buffer.from('decoder settings'))

/** A QuickTime file as an iPhone records it: the phone's notes, a track of its own and AAC described the long way. */
export function mov(options: MovOptions = {}) {
  const { videoCodec = 'hvc1', sounds = [{ codec: 'mp4a', version: 1 }] } = options
  const latin = (text: string) => Buffer.from(text, 'latin1')
  const track = (handler: string, entry: Buffer, size = { width: 0, height: 0, rotate: false }) => box('trak',
    tkhd(size.width, size.height, size.rotate),
    box('tapt', Buffer.alloc(12)),
    box('tref', box('cdsc', u32(1))),
    box('udta', box('name', latin(movPlace))),
    box('mdia',
      box('mdhd', u32(0, 0, 0, 600, 1800, 0)),
      box('hdlr', u32(0), latin(`mhlr${handler}appl`), u32(0, 0), Buffer.from([4]), latin('Core')),
      box('minf',
        box('hdlr', u32(0), latin('dhlrurl appl'), u32(0, 0), Buffer.from([4]), latin('Core')),
        box('dinf', box('dref', u32(0, 1), box('alis', u32(options.elsewhere ? 0 : 1), ...(options.elsewhere ? [latin('disk')] : [])))),
        box('stbl', box('stsd', u32(0, 1), entry)))))
  const sound = ({ codec, version = 1 }: { codec: string, version?: 0 | 1 | 2 }) => {
    const head = Buffer.alloc(28)
    head.writeUInt16BE(1, 6)
    head.writeUInt16BE(version, 8)
    head.write('appl', 12, 'latin1')
    head.writeUInt16BE(version === 2 ? 3 : 2, 16)
    head.writeUInt16BE(16, 18)
    head.writeUInt16BE(0xfffe, 20)
    head.writeUInt32BE(version === 2 ? 0x10000 : 44_100 * 0x10000, 24)
    const longer = Buffer.alloc([0, 16, 36][version]!)
    if (version === 2) {
      longer.writeUInt32BE(72)
      longer.writeDoubleBE(48_000, 4)
      longer.writeUInt32BE(1, 12)
    }
    const settings = version === 0 ? movEsds : box('wave', box('frma', latin('mp4a')), box('mp4a', u32(0)), movEsds, box('\0\0\0\0'))
    return track('soun', box(codec, head, longer, settings, ...(version === 0 ? [] : [box('chan', Buffer.alloc(12))])))
  }
  const moov = box('moov',
    mvhd(3_000, 600, 0),
    ...(videoCodec ? [track('vide', box(videoCodec, Buffer.alloc(78)), { width: 1920, height: 1080, rotate: true })] : []),
    ...sounds.map(sound),
    track('meta', box('mebx', Buffer.alloc(8), latin(movPlace))),
    box('meta', latin(`com.apple.quicktime.location.ISO6709${movPlace}/`)))
  const media = [box('wide'), box('mdat', Buffer.alloc(options.mdatBytes ?? 64, 7))]
  return Buffer.concat([box('ftyp', latin('qt  '), u32(0), latin('qt  ')), ...(options.moovFirst ? [moov, ...media] : [...media, moov])])
}
