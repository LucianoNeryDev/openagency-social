import { describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import { collectXDayMetrics, mapTweetMetrics, parseXTokenFile, tokenNeedsRefresh, writeTokenFile, xHandle, XApiError } from '../src/x-metrics.js'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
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

  it('treats an unreadable expiry as expired and keeps a missing one as is', () => {
    const now = new Date('2030-01-02T03:00:00Z')
    expect(tokenNeedsRefresh({ userId: '1', accessToken: 'a' }, now)).toBe(false)
    expect(tokenNeedsRefresh({ userId: '1', accessToken: 'a', expiresAt: 'garbage' }, now)).toBe(true)
    expect(tokenNeedsRefresh({ userId: '1', accessToken: 'a', expiresAt: '2030-01-02T03:00:30Z' }, now)).toBe(true)
    expect(tokenNeedsRefresh({ userId: '1', accessToken: 'a', expiresAt: '2030-01-02T05:00:00Z' }, now)).toBe(false)
  })

  it('names only the field when the token file is not JSON, never echoing its content', () => {
    expect(() => parseXTokenFile('{"accounts": {"x": "secret-token')).toThrow('Invalid X token file: not valid JSON')
    expect(() => parseXTokenFile('{"accounts": {"x": "secret-token')).not.toThrow(/secret-token/)
  })

  it('writes the token file as a mode-600 file and removes the temp file when the write fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'x-tokens-'))
    try {
      const path = join(dir, 'tokens.json')
      const file = { clientId: 'c', accounts: { example: { userId: '1', accessToken: 'a' } } }
      await writeTokenFile(path, file)
      expect((await stat(path)).mode & 0o777).toBe(0o600)
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(file)
      expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([])
      await mkdir(join(dir, 'blocked'))
      await expect(writeTokenFile(join(dir, 'blocked'), file)).rejects.toThrow()
      expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('names the HTTP status of a refused X read', () => {
    expect(new XApiError(429, 'X API 429: Too Many Requests').status).toBe(429)
  })
})
