import { describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { ChannelKind, Platform } from '../src/db/schema.js'
import { InstagramLoginAdapter } from '../src/platforms/instagram/adapter.js'
import { MetaAdapter } from '../src/platforms/meta/adapter.js'
import { ThreadsAdapter } from '../src/platforms/threads/adapter.js'
import { TikTokAdapter } from '../src/platforms/tiktok/adapter.js'
import type { PlatformAdapter } from '../src/platforms/types.js'
import { YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { askedScopes, defaultScopes } from '../src/provider-scopes.js'
import { missingReads as missing } from '../src/reply-availability.js'

const fetcher = (async () => { throw new Error('Nothing is asked of a platform') }) as typeof fetch
const adapters = new Map<Platform, PlatformAdapter>([
  ['meta', new MetaAdapter({ version: 'v26.0', redirectUri: 'https://example.test/cb', fetch: fetcher })],
  ['instagram', new InstagramLoginAdapter({ version: 'v26.0', fetch: fetcher })],
  ['threads', new ThreadsAdapter({ fetch: fetcher })],
  ['tiktok', new TikTokAdapter({ fetch: fetcher })],
  ['youtube', new YoutubeAdapter({ fetch: fetcher, reserve: async () => { throw new Error('No quota is spent') } })],
])
const context = { adapters } as unknown as EngineContext
const channel = (platform: Platform, kind: ChannelKind, grantedScopes: string[] | null, values = {}) =>
  ({ platform, kind, grantedScopes, status: 'active' as const, providerAppId: 'app', browserAccountId: null, refusedScopes: [] as string[], ...values })
const missingReads = (of: typeof context, value: ReturnType<typeof channel>, settings: { scopes?: string[], configId?: string } = {}) => missing(of, value, askedScopes(value.platform, settings))
const without = (platform: Platform, ...scopes: string[]) => defaultScopes[platform]!.filter(scope => !scopes.some(name => scope.endsWith(name)))

describe('permissions a login left out of what reading takes', () => {
  const kinds: Array<[Platform, ChannelKind]> = [['meta', 'facebook_page'], ['meta', 'instagram_account'], ['instagram', 'instagram_account'],
    ['threads', 'threads_profile'], ['tiktok', 'tiktok_display'], ['youtube', 'youtube_channel']]

  it.each(kinds)('misses nothing on %s %s when the login gave all that is asked for', (platform, kind) => {
    expect(missingReads(context, channel(platform, kind, [...defaultScopes[platform]!]))).toBeNull()
  })

  it('names them by what they are missing for', () => {
    expect(missingReads(context, channel('meta', 'facebook_page', without('meta', 'pages_read_engagement'))))
      .toEqual({ statistics: ['pages_read_engagement'], comments: ['pages_read_engagement'] })
    expect(missingReads(context, channel('meta', 'facebook_page', without('meta', 'read_insights')))).toEqual({ statistics: ['read_insights'] })
    expect(missingReads(context, channel('meta', 'instagram_account', without('meta', 'instagram_manage_comments')))).toEqual({ comments: ['instagram_manage_comments'] })
    expect(missingReads(context, channel('instagram', 'instagram_account', without('instagram', 'manage_insights')))).toEqual({ statistics: ['instagram_business_manage_insights'] })
    expect(missingReads(context, channel('threads', 'threads_profile', without('threads', 'threads_read_replies')))).toEqual({ comments: ['threads_read_replies'] })
    expect(missingReads(context, channel('tiktok', 'tiktok_display', without('tiktok', 'video.list')))).toEqual({ statistics: ['video.list'] })
    // By the last part of a Google scope, as people know it.
    expect(missingReads(context, channel('youtube', 'youtube_channel', without('youtube', 'yt-analytics.readonly')))).toEqual({ statistics: ['yt-analytics.readonly'] })
  })

  it('asks for nothing the app does not ask for: connecting again would not bring it', () => {
    const scopes = without('meta', 'read_insights')
    const pinned = channel('meta', 'facebook_page', without('meta', 'read_insights', 'pages_read_user_content'))
    expect(missingReads(context, pinned, { scopes })).toEqual({ comments: ['pages_read_user_content'] })
    expect(missingReads(context, pinned)).toEqual({ statistics: ['read_insights'], comments: ['pages_read_user_content'] })
    // A Login for Business configuration decides what is asked for, whatever is pinned.
    expect(missingReads(context, pinned, { scopes, configId: '1' })).toEqual(missingReads(context, pinned))
  })

  it('says nothing where it does not know, or where nothing is read with a login\'s permissions', () => {
    expect(missingReads(context, channel('meta', 'facebook_page', null))).toBeNull()
    expect(missingReads(context, channel('meta', 'facebook_page', []))).toBeNull()
    expect(missingReads(context, channel('meta', 'facebook_page', ['pages_show_list'], { status: 'needs_reauth' }))).toBeNull()
    expect(missingReads(context, channel('tiktok', 'tiktok_account', ['any'], { providerAppId: null, browserAccountId: 'account' }))).toBeNull()
    expect(missingReads(context, channel('bluesky', 'bluesky_account', ['any']))).toBeNull()
  })
})
