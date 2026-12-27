import { describe, expect, it } from 'vitest'
import { EngineError } from '../src/errors.js'
import { checkVideo } from '../src/platforms/video.js'

const rules = { platform: 'Fake', maxBytes: 2_097_152, minMs: 3_000, maxMs: 60_000, videoCodecs: new Set(['avc1']), audioCodecs: new Set(['mp4a']) }
const video = { id: 'a', mimeType: 'video/mp4', sizeBytes: 1_000, width: 1080, height: 1920, durationMs: 10_000, videoCodec: 'avc1', audioCodec: 'mp4a' }

describe('a video a platform does not take', () => {
  it.each([
    [{ sizeBytes: 2_097_153 }, 'video_too_large', { maxBytes: 2_097_152 }],
    [{ durationMs: 2_999 }, 'video_too_short', { minMs: 3_000 }],
    [{ durationMs: 60_001 }, 'video_too_long', { maxMs: 60_000 }],
    [{ videoCodec: 'av01' }, 'unsupported_codec', undefined],
    [{ audioCodec: 'opus' }, 'unsupported_codec', undefined],
  ])('is refused with the limit: %o', (change, code, detail) => {
    let refused: unknown
    try { checkVideo({ ...video, ...change }, rules) } catch (error) { refused = error }
    expect(refused).toBeInstanceOf(EngineError)
    expect(refused).toMatchObject({ status: 400, code })
    expect((refused as EngineError).detail).toEqual(detail)
  })
  it('is taken within the limits, and when its length was never read', () => {
    expect(() => checkVideo(video, rules)).not.toThrow()
    expect(() => checkVideo({ ...video, durationMs: null, videoCodec: null, audioCodec: null }, rules)).not.toThrow()
  })
})
