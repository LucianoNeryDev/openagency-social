import { describe, expect, it } from 'vitest'
import { CallBudget, youtubeCost, youtubeCutoffSeconds, youtubeShareUnits } from '../src/budget.js'
import { googleTimeoutMs } from '../src/platforms/youtube/google.js'
import { newestThreads } from '../src/platforms/meta/responses.js'
import type { PlatformResponse } from '../src/platforms/types.js'
import { decodeCursor, encodeCursor, nextResponseCheck, pickDueChecks, responseCheckInterval, responseRetryDelayMs } from '../src/responses.js'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const published = new Date('2030-01-01T00:00:00Z')
const at = (ms: number) => new Date(published.getTime() + ms)

describe('response check cadence', () => {
  it('slows down as the post ages and stops after 90 days', () => {
    expect(responseCheckInterval('meta', published, at(0))).toBe(2 * minute)
    expect(responseCheckInterval('meta', published, at(day - 1))).toBe(2 * minute)
    expect(responseCheckInterval('meta', published, at(day))).toBe(10 * minute)
    expect(responseCheckInterval('meta', published, at(7 * day - 1))).toBe(10 * minute)
    expect(responseCheckInterval('meta', published, at(7 * day))).toBe(hour)
    expect(responseCheckInterval('meta', published, at(30 * day))).toBe(6 * hour)
    expect(responseCheckInterval('meta', published, at(90 * day - 1))).toBe(6 * hour)
    expect(responseCheckInterval('meta', published, at(90 * day))).toBeNull()
  })

  it('checks about every 30 seconds while watched, never slower than the cadence', () => {
    const now = at(10 * day)
    expect(nextResponseCheck('meta', published, now, null)).toEqual(new Date(now.getTime() + hour))
    expect(nextResponseCheck('meta', published, now, new Date(now.getTime() + minute))).toEqual(new Date(now.getTime() + 30_000))
    // An expired watch no longer counts.
    expect(nextResponseCheck('meta', published, now, now)).toEqual(new Date(now.getTime() + hour))
    expect(nextResponseCheck('meta', published, at(91 * day), new Date(at(91 * day).getTime() + minute))).toBeNull()
  })

  it('reads YouTube more slowly, watched or not, to spare the project quota', () => {
    expect(responseCheckInterval('youtube', published, at(0))).toBe(10 * minute)
    expect(responseCheckInterval('youtube', published, at(day))).toBe(30 * minute)
    expect(responseCheckInterval('youtube', published, at(7 * day))).toBe(3 * hour)
    expect(responseCheckInterval('youtube', published, at(30 * day))).toBe(12 * hour)
    expect(responseCheckInterval('youtube', published, at(90 * day))).toBeNull()
    const now = at(hour)
    expect(nextResponseCheck('youtube', published, now, new Date(now.getTime() + minute))).toEqual(new Date(now.getTime() + 2 * minute))
  })

  it('picks watched posts first, up to three per channel, and one per channel otherwise', () => {
    const rows = [
      { id: 1, channelId: 'a', watched: true }, { id: 2, channelId: 'a', watched: true }, { id: 3, channelId: 'a', watched: true },
      { id: 4, channelId: 'a', watched: true }, { id: 5, channelId: 'b', watched: false }, { id: 6, channelId: 'b', watched: false },
      { id: 7, channelId: 'c', watched: false },
    ]
    expect(pickDueChecks(rows, 8).map(row => row.id)).toEqual([1, 2, 3, 5, 7])
    expect(pickDueChecks(rows, 2).map(row => row.id)).toEqual([1, 2])
  })

  it('backs off failures from 2 minutes to at most 6 hours', () => {
    expect([1, 2, 3, 4].map(responseRetryDelayMs)).toEqual([2 * minute, 4 * minute, 8 * minute, 16 * minute])
    expect(responseRetryDelayMs(20)).toBe(6 * hour)
  })
})

describe('call budget', () => {
  const meta = { platform: 'meta', providerAppId: 'meta-agency' }
  it('allows a burst, then about one call a second', () => {
    let now = 0
    const budget = new CallBudget(60, 10, () => now)
    expect(Array.from({ length: 12 }, () => budget.take(meta)).filter(Boolean)).toHaveLength(10)
    now += 1_000
    expect(budget.take(meta)).toBe(true)
    expect(budget.take(meta)).toBe(false)
    now += 60_000
    expect(Array.from({ length: 20 }, () => budget.take(meta)).filter(Boolean)).toHaveLength(10)
  })

  it('spends the further requests of a read even past zero, so the next read waits', () => {
    let now = 0
    const budget = new CallBudget(60, 10, () => now)
    expect(budget.take(meta)).toBe(true)
    // A five-request read: the first was taken, four more are spent.
    for (let call = 0; call < 4; call++) budget.spend(meta)
    expect(Array.from({ length: 10 }, () => budget.take(meta)).filter(Boolean)).toHaveLength(5)
    for (let call = 0; call < 3; call++) budget.spend(meta)
    // Three calls of debt: about four seconds before the next call.
    now += 3_500
    expect(budget.take(meta)).toBe(false)
    now += 600
    expect(budget.take(meta)).toBe(true)
  })

  it('counts each provider app on its own, and the channels without one together', async () => {
    let now = 0
    const budget = new CallBudget(60, 2, () => now)
    const other = { platform: 'meta', providerAppId: 'meta-client' }
    const browser = { platform: 'x', providerAppId: null }
    expect(await budget.leftOut()).toEqual({ apps: [], platforms: [] })
    expect([budget.take(meta), budget.take(meta), budget.take(meta)]).toEqual([true, true, false])
    expect(await budget.leftOut()).toEqual({ apps: ['meta-agency'], platforms: [] })
    expect([budget.take(other), budget.take(browser), budget.take(browser), budget.take({ providerAppId: null })]).toEqual([true, true, true, false])
    expect(await budget.leftOut()).toEqual({ apps: ['meta-agency', null], platforms: [] })
    // Debt is the app's own too.
    budget.spend(meta)
    now += 1_000
    expect([budget.take(meta), budget.take(browser), budget.take(other)]).toEqual([false, true, true])
  })
})

describe('YouTube daily share', () => {
  const google = (path: string) => new URL(`https://www.googleapis.com${path}`)

  it('charges Google\'s costs to the share: a unit for each read, 50 for a reply or a thumbnail, nothing for uploads or the token endpoint', () => {
    for (const path of ['/youtube/v3/channels', '/youtube/v3/playlistItems', '/youtube/v3/videos', '/youtube/v3/commentThreads', '/youtube/v3/comments']) {
      expect(youtubeShareUnits('GET', google(path)), path).toBe(1)
    }
    expect(youtubeShareUnits('GET', new URL('https://youtube.googleapis.com/youtube/v3/videos'))).toBe(1)
    // comments.insert, commentThreads.insert and thumbnails.set: 50 units each, from the share.
    expect(youtubeCost('POST', google('/youtube/v3/comments'))).toEqual({ method: 'comments.insert', bucket: 'share', units: 50 })
    expect(youtubeCost('POST', google('/youtube/v3/commentThreads'))).toEqual({ method: 'commentThreads.insert', bucket: 'share', units: 50 })
    expect(youtubeCost('POST', google('/upload/youtube/v3/thumbnails/set'))).toEqual({ method: 'thumbnails.set', bucket: 'share', units: 50 })
    expect(youtubeShareUnits('POST', google('/youtube/v3/comments'))).toBe(50)
    expect(youtubeShareUnits('POST', google('/upload/youtube/v3/thumbnails/set'))).toBe(50)
    expect(youtubeShareUnits('POST', google('/youtube/v3/comments/setModerationStatus'))).toBe(50)
    expect(youtubeShareUnits('DELETE', google('/youtube/v3/comments'))).toBe(50)
    expect(youtubeShareUnits('DELETE', google('/youtube/v3/videos'))).toBe(50)
    // Any other Data API write is charged as one, so nothing goes uncounted.
    expect(youtubeShareUnits('PUT', google('/youtube/v3/videos'))).toBe(50)
    // videos.insert has its own bucket at Google (1 a call, 100 calls a day): nothing from the share, for the insert or its session.
    expect(youtubeCost('POST', google('/upload/youtube/v3/videos'))).toEqual({ method: 'videos.insert', bucket: 'upload', units: 1 })
    expect(youtubeShareUnits('POST', google('/upload/youtube/v3/videos'))).toBe(0)
    expect(youtubeShareUnits('PUT', google('/upload/youtube/v3/videos'))).toBe(0)
    // The OAuth token endpoint is outside the Data API quota.
    expect(youtubeCost('POST', new URL('https://oauth2.googleapis.com/token'))).toEqual({ method: 'oauth2.token', bucket: 'none', units: 0 })
    expect(youtubeShareUnits('POST', new URL('https://oauth2.googleapis.com/token'))).toBe(0)
    // YouTube Analytics has its own quota: no unit of the Data API share.
    expect(youtubeCost('GET', new URL('https://youtubeanalytics.googleapis.com/v2/reports'))).toEqual({ method: 'youtubeanalytics.reports', bucket: 'none', units: 0 })
    expect(youtubeShareUnits('GET', new URL('https://youtubeanalytics.googleapis.com/v2/reports'))).toBe(0)
  })

  it('gives up on a request well before the day\'s cut-off ends', () => {
    expect(googleTimeoutMs).toBe(30_000)
    expect(googleTimeoutMs).toBeLessThan(youtubeCutoffSeconds * 1000)
  })

  it('leaves out only a platform whose daily share has no unit left', async () => {
    let left = true
    const youtube = { platform: 'youtube', providerAppId: 'google-agency' }
    const budget = new CallBudget(1_000_000, 1_000_000, () => 0, { youtube: { hasUnitLeft: async () => left, usedUp: async () => left ? [] : 'all' } })
    expect(await budget.allows(youtube)).toBe(true)
    left = false
    expect(await budget.allows(youtube)).toBe(false)
    // Other platforms are not held back by YouTube's share, and the minute bucket is untouched by the check.
    expect(await budget.allows({ platform: 'meta', providerAppId: 'meta-agency' })).toBe(true)
    expect(await budget.leftOut()).toEqual({ apps: [], platforms: ['youtube'] })
    expect(budget.take(youtube)).toBe(true)
  })

  it('asks the daily share of the channel\'s own app', async () => {
    const budget = new CallBudget(60, 10, () => 0, { youtube: { hasUnitLeft: async app => app !== 'google-agency', usedUp: async () => ['google-agency'] } })
    expect(await budget.allows({ platform: 'youtube', providerAppId: 'google-agency' })).toBe(false)
    expect(await budget.allows({ platform: 'youtube', providerAppId: 'google-client' })).toBe(true)
    expect(await budget.leftOut()).toEqual({ apps: ['google-agency'], platforms: [] })
  })
})

describe('Instagram thread cut', () => {
  const at = (minutes: number) => new Date(Date.parse('2030-01-01T00:00:00Z') + minutes * 60_000)
  const entry = (externalId: string, minutes: number, parentExternalId: string | null = null): PlatformResponse => ({ externalId, parentExternalId,
    authorName: null, authorHandle: 'anna', text: externalId, likeCount: null, replyCount: null, publishedAt: at(minutes), url: null })
  const ids = (responses: PlatformResponse[]) => responses.map(response => response.externalId)

  it('keeps an old comment with its new reply, and drops the oldest threads instead', () => {
    const read = [entry('a', 0), entry('a1', 10, 'a'), entry('b', 5), entry('c', 6), entry('d', 7)]
    // Cutting by time alone would keep a1 without a.
    expect(ids(newestThreads(read, 3))).toEqual(['a1', 'd', 'a'])
  })

  it('keeps the comment and the newest replies of the thread that does not fit', () => {
    const read = [entry('x', 1), entry('x1', 2, 'x'), entry('x2', 3, 'x'), entry('x3', 4, 'x'), entry('y', 0)]
    expect(ids(newestThreads(read, 2))).toEqual(['x3', 'x'])
    expect(ids(newestThreads(read, 1))).toEqual(['x'])
    expect(ids(newestThreads(read, 10))).toEqual(['x3', 'x2', 'x1', 'x', 'y'])
  })

  it('ranks replies whose comment is missing from the read as one thread', () => {
    expect(ids(newestThreads([entry('r1', 3, 'gone'), entry('r2', 4, 'gone'), entry('z', 5)], 2))).toEqual(['z', 'r2'])
  })
})

describe('responses cursor', () => {
  it('round-trips and refuses anything else', () => {
    const id = '0b0d5f3e-9c1a-4f6e-8a2b-1c2d3e4f5a6b'
    const cursor = encodeCursor(new Date('2030-01-01T10:00:00.123Z'), id)
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeCursor(cursor)).toEqual({ firstSeenAt: new Date('2030-01-01T10:00:00.123Z'), id })
    for (const bad of ['nope', Buffer.from('{"t":"x","id":"y"}').toString('base64url')]) expect(() => decodeCursor(bad)).toThrow('The cursor is not valid')
  })
})
