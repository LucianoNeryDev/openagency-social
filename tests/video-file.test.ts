import { describe, expect, it } from 'vitest'
import { sniffMedia } from '../src/media.js'
import { boxes, videoDetails, type Box } from '../src/mp4.js'
import { isQuickTime, mp4Name, preparedVideo } from '../src/video-file.js'
import { box, mov, movEsds, movPlace, mp4, type MovOptions } from './fixtures/mp4.js'

async function prepared(file: Buffer, chunkBytes = file.length) {
  const before = Buffer.from(file)
  const parts: Buffer[] = []
  for await (const part of preparedVideo((async function* () {
    for (let at = 0; at < file.length; at += chunkBytes) yield file.subarray(at, at + chunkBytes)
  })())) parts.push(part)
  expect(file.equals(before), 'the caller\'s bytes are left alone').toBe(true)
  return Buffer.concat(parts)
}

const refusal = (options: MovOptions) => prepared(mov(options)).then(() => null, (error: { code: string, message: string }) => [error.code, error.message.replace(/^.*: /, '')])

/** Every box of the file as `parent/child` paths, `free` ones left out. */
function paths(data: Buffer) {
  const found: string[] = []
  const inside = new Set(['moov', 'trak', 'mdia', 'minf', 'dinf', 'stbl'])
  const walk = (start: number, end: number, parent: string) => {
    for (const inner of boxes(data, start, end)) {
      if (inner.type === 'free') continue
      found.push(parent + inner.type)
      if (inside.has(inner.type)) walk(inner.start, inner.end, `${parent + inner.type}/`)
    }
  }
  walk(0, data.length, '')
  return found
}

function find(data: Buffer, ...names: string[]) {
  let at: Box = { type: '', start: 0, end: data.length }
  for (const name of names) at = [...boxes(data, at.start, at.end)].find(inner => inner.type === name)!
  return at
}

describe('a MOV made an MP4', () => {
  it('keeps the media where they are and says what an MP4 says', async () => {
    const file = mov()
    expect([isQuickTime(file), sniffMedia(file)]).toEqual([true, null])
    const result = await prepared(file)
    expect([isQuickTime(result), sniffMedia(result), result.length]).toEqual([false, 'video/mp4', file.length])
    expect(result.toString('latin1', 8, 20)).toBe('mp42\0\0\0\0isom')
    expect(videoDetails(result)).toEqual({ durationMs: 3000, width: 1080, height: 1920, videoCodec: 'hvc1', audioCodec: 'mp4a' })
    const mdat = find(file, 'mdat')
    expect(find(result, 'mdat')).toEqual(mdat)
    expect(result.subarray(mdat.start, mdat.end).equals(file.subarray(mdat.start, mdat.end))).toBe(true)
    const track = ['moov/trak', 'moov/trak/tkhd', 'moov/trak/mdia', 'moov/trak/mdia/mdhd', 'moov/trak/mdia/hdlr', 'moov/trak/mdia/minf', 'moov/trak/mdia/minf/dinf',
      'moov/trak/mdia/minf/dinf/dref', 'moov/trak/mdia/minf/stbl', 'moov/trak/mdia/minf/stbl/stsd']
    expect(paths(result)).toEqual(['ftyp', 'wide', 'mdat', 'moov', 'moov/mvhd', ...track, ...track])
    for (const gone of [movPlace, 'location', 'mhlr', 'Core', 'alis', 'wave', 'appl', 'mebx']) expect(result.includes(gone), gone).toBe(false)
  })

  it('comes out the same however the bytes arrive, with the index first or last', async () => {
    for (const moovFirst of [false, true]) {
      const file = mov({ moovFirst, mdatBytes: 3_000 })
      const whole = await prepared(file)
      for (const size of [1, 7, 100, 1024]) expect((await prepared(file, size)).equals(whole), `${moovFirst} ${size}`).toBe(true)
    }
  })

  it('describes the sound the short way, from each of QuickTime\'s versions', async () => {
    for (const [version, channels, rate] of [[0, 2, 44_100], [1, 2, 44_100], [2, 1, 48_000]] as const) {
      const file = mov({ videoCodec: 'avc1', sounds: [{ codec: 'mp4a', version }] })
      const result = await prepared(file)
      const entry = result.lastIndexOf('mp4a') + 4
      expect(result.readUInt16BE(entry + 6), 'the data reference').toBe(1)
      expect(result.subarray(entry + 8, entry + 16)).toEqual(Buffer.alloc(8))
      expect([result.readUInt16BE(entry + 16), result.readUInt16BE(entry + 18), result.readUInt32BE(entry + 20), result.readUInt32BE(entry + 24) / 0x10000]).toEqual([channels, 16, 0, rate])
      expect(result.subarray(entry + 28, entry + 28 + movEsds.length).equals(movEsds)).toBe(true)
    }
  })

  it('keeps the AAC of a spatial recording, and a video without sound', async () => {
    const spatial = await prepared(mov({ sounds: [{ codec: 'apac' }, { codec: 'mp4a' }] }))
    expect(videoDetails(spatial)?.audioCodec).toBe('mp4a')
    expect(paths(spatial).filter(path => path === 'moov/trak')).toHaveLength(2)
    expect(videoDetails(await prepared(mov({ sounds: [] })))).toMatchObject({ videoCodec: 'hvc1', audioCodec: null })
  })

  it('refuses what would need encoding again, saying why', async () => {
    expect(await refusal({ videoCodec: 'apch' })).toEqual(['unsupported_video', 'its video is apch, not H.264 or HEVC'])
    expect(await refusal({ sounds: [{ codec: 'sowt' }] })).toEqual(['unsupported_video', 'its sound is sowt, not AAC'])
    expect(await refusal({ videoCodec: null })).toEqual(['unsupported_video', 'it has no video'])
    expect(await refusal({ elsewhere: true })).toEqual(['unsupported_video', 'its media are in another file'])
    const file = mov()
    for (const length of [40, file.length - 10]) await expect(prepared(file.subarray(0, length)), String(length)).rejects.toMatchObject({ code: 'unsupported_video' })
  })

  it('takes the ending of its name along', () => {
    expect(['IMG_0042.MOV', 'gita.mov', 'clip.mp4', 'senza nome'].map(mp4Name)).toEqual(['IMG_0042.mp4', 'gita.mp4', 'clip.mp4', 'senza nome'])
  })
})

describe('an MP4', () => {
  it('loses the place it was taken and nothing else', async () => {
    const file = mp4({ moovLast: true })
    const notes = Buffer.concat([box('udta', box('\u00a9xyz', Buffer.from(movPlace))), box('meta', Buffer.from(movPlace))])
    const at = find(file, 'moov')
    const noted = Buffer.concat([file.subarray(0, at.end), notes])
    noted.writeUInt32BE(at.end - at.start + 8 + notes.length, at.start - 8)
    const result = await prepared(noted, 50)
    expect([noted.includes(movPlace), result.includes(movPlace), result.length]).toEqual([true, false, noted.length])
    expect(videoDetails(result)).toEqual(videoDetails(file))
    expect(result.subarray(at.start, at.end).equals(file.subarray(at.start, at.end))).toBe(true)
  })

  it('passes unchanged without notes, cut short or damaged, and so does what is no video', async () => {
    const file = mp4({ moovLast: true })
    for (const data of [file, mp4({ largeMdat: true }), file.subarray(0, file.length - 10), Buffer.from('not a video, only words'), Buffer.from('short'),
      Buffer.concat([box('ftyp', Buffer.from('isom')), Buffer.from([0, 0, 0, 3, 1, 2, 3, 4, 5])])]) {
      for (const size of [3, data.length]) expect((await prepared(data, size)).equals(data)).toBe(true)
    }
  })

  it('never fails on garbage in the index', async () => {
    for (let seed = 0; seed < 200; seed++) {
      const random = box('moov', Buffer.from(Array.from({ length: 300 }, (_, index) => (seed * 31 + index * 17) % 256)))
      const iso = Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0')), random])
      expect(await prepared(iso)).toHaveLength(iso.length)
      await expect(prepared(Buffer.concat([box('ftyp', Buffer.from('qt  \0\0\0\0')), random]))).rejects.toMatchObject({ code: 'unsupported_video' })
    }
  })
})
