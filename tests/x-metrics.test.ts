import { describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import { collectXDayMetrics, mapTweetMetrics, parseXTokenFile, xHandle, XApiError } from '../src/x-metrics.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const context = { db: undefined, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map() }, providerSecrets: new Map(),
  now: () => new Date('2030-01-02T03:00:00Z') } as unknown as EngineContext

describe('X day metric mapping', () => {
  it('maps public counts and organic impressions and URL clicks, preferring the organic read', () => {
    expect(mapTweetMetrics({
      public_metrics: { retweet_count: 3, reply_count: 2, like_count: 10, quote_count: 1, bookmark_count: 4, impression_count: 999 },
      organic_metrics: { impression_count: 800, url_link_clicks: 7 },
      non_public_metrics: { impression_count: 850, url_link_clicks: 5 },
    })).toEqual({ impressions: 800, likes: 10, replies: 2, reposts: 3, quotes: 1, bookmarks: 4, urlClicks: 7 })
  })

  it('falls back to non-public and public impressions and leaves missing or odd numbers out', () => {
    expect(mapTweetMetrics({ public_metrics: { like_count: 2, impression_count: 120 }, non_public_metrics: { url_link_clicks: 1 } }))
      .toEqual({ impressions: 120, likes: 2, urlClicks: 1 })
    expect(mapTweetMetrics({ public_metrics: { like_count: -1, reply_count: 0 } })).toEqual({ replies: 0 })
    expect(mapTweetMetrics({})).toEqual({})
  })

  it('normalises handles and rejects a malformed token file naming only the field', () => {
    expect(xHandle('@LucianoNeryDev')).toBe('lucianonerydev')
    const file = parseXTokenFile(JSON.stringify({ clientId: 'cid', accounts: { '@LucianoNeryDev': { userId: '1', accessToken: 'a' } } }))
    expect(file.clientId).toBe('cid')
    expect(Object.keys(file.accounts)).toEqual(['lucianonerydev'])
    expect(() => parseXTokenFile(JSON.stringify({ accounts: { x: { userId: '' } } }))).toThrow(/Invalid X token file/)
  })

  it('skips cleanly when no token file is configured or the file is missing', async () => {
    await expect(collectXDayMetrics(context)).resolves.toMatchObject({ skipped: 'no_token_file', accounts: 0, posts: 0, failed: 0 })
    const dir = await mkdtemp(join(tmpdir(), 'x-metrics-'))
    try {
      await expect(collectXDayMetrics(context, { tokenFile: join(dir, 'absent.json') }))
        .resolves.toMatchObject({ skipped: 'token_file_missing', accounts: 0, posts: 0, failed: 0 })
      const bad = join(dir, 'bad.json')
      await writeFile(bad, '{"accounts":{"x":{"userId":"1"}}}')
      await expect(collectXDayMetrics(context, { tokenFile: bad })).resolves.toMatchObject({ failed: 1, accounts: 0 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('names the HTTP status of a refused X read', () => {
    expect(new XApiError(429, 'X API 429: Too Many Requests').status).toBe(429)
  })
})
