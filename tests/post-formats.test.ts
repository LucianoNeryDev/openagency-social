import { describe, expect, it } from 'vitest'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { checkFormat, postFormats, splitThread, textRule } from '../src/platforms/formats.js'
import { InstagramLoginAdapter } from '../src/platforms/instagram/adapter.js'
import { MetaAdapter } from '../src/platforms/meta/adapter.js'
import { storyMetricsMs } from '../src/platforms/meta/metrics.js'
import type { MediaFile, MediaInfo, PlatformAdapter, PublishInput, ResolvedProviderApp } from '../src/platforms/types.js'
import { YoutubeAdapter } from '../src/platforms/youtube/adapter.js'
import { postParts } from '../src/runner/scripts/common.js'
import { mediaFile } from './fixtures/media.js'
import { granted } from './fixtures/reservation.js'

/** YouTube's daily share, always granted: these tests are about formats. */
const reserve = async () => granted()

const app: ResolvedProviderApp = { id: 'meta-test', platform: 'meta', externalAppId: '111', secret: 'app-secret-123', settings: {} }

interface Call { method: string, url: URL, headers: Record<string, string>, body: FormData | URLSearchParams | undefined }
type Reply = (call: Call) => Response | Promise<Response>

function recorder(replies: Reply[]) {
  const calls: Call[] = []
  const fetcher = (async (input: URL | string | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(input)), headers: init?.headers as Record<string, string>,
      body: init?.body as FormData | URLSearchParams | undefined }
    calls.push(call)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected call ${call.method} ${call.url}`)
    return reply(call)
  }) as typeof fetch
  return { calls, fetcher }
}
const meta = (replies: Reply[]) => {
  const { calls, fetcher } = recorder(replies)
  return { calls, adapter: new MetaAdapter({ version: 'v26.0', redirectUri: 'https://example.test/cb', fetch: fetcher, containerPoll: { intervalMs: 0, attempts: 3 } }) }
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const graphError = (status: number, code: number, subcode?: number) => json({ error: { message: 'boom', code, ...(subcode ? { error_subcode: subcode } : {}) } }, status)
const timeout = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }

const info = (mimeType: string, extra: Partial<MediaInfo> = {}): MediaInfo => ({ id: mimeType, mimeType, sizeBytes: 100_000, width: null, height: null, ...extra })
const jpeg = (width = 1080, height = 1350) => info('image/jpeg', { width, height })
const png = () => info('image/png', { width: 1080, height: 1920 })
const mp4 = (extra: Partial<MediaInfo> = {}) => info('video/mp4', { width: 1080, height: 1920, durationMs: 20_000, videoCodec: 'avc1', audioCodec: 'mp4a', ...extra })
const landscape = (extra: Partial<MediaInfo> = {}) => mp4({ width: 1920, height: 1080, ...extra })

/** The error code a validation throws, or `ok`. */
function code(adapter: PlatformAdapter, kind: Parameters<PlatformAdapter['validateSettings']>[0], settings: Record<string, unknown>, media: MediaInfo[], content?: string) {
  try {
    adapter.validateSettings(kind, settings, media, content)
    return 'ok'
  } catch (error) {
    return (error as { code?: string }).code
  }
}

const file = (id: string, mimeType: string): MediaFile => ({ ...mediaFile(id, `${id}.${mimeType.split('/')[1]}`, mimeType, Buffer.from([0xff, 0xd8, 0xff, 1])),
  publicUrl: `https://dash-api.example.com/api/social/media/org/${id}?sig=1` })
const page = { id: 'c1', kind: 'facebook_page' as const, externalId: '1000000000000101' }
const igChannel = { id: 'c2', kind: 'instagram_account' as const, externalId: '17841400000000002' }
const input = (overrides: Partial<PublishInput> = {}): PublishInput => ({
  attemptId: 'attempt-1', channel: page, token: 'page-token-abc', content: 'Ciao Brescia', media: [], settings: {}, ...overrides,
})

describe('formats', () => {
  it('splits a thread on lines holding only ---, trimmed, without empty posts', () => {
    expect(splitThread('Uno\n---\nDue\n  ---  \n\nTre\n---\n---\n')).toEqual(['Uno', 'Due', 'Tre'])
    expect(splitThread('No --- split here\n----\nstill one')).toEqual(['No --- split here\n----\nstill one'])
    expect(splitThread('A\r\n---\r\nB')).toEqual(['A', 'B'])
  })

  it('names the formats of each kind and refuses others as unsupported_format', () => {
    expect(postFormats.instagram_account).toEqual(['feed', 'carousel', 'reel', 'story'])
    expect(postFormats.facebook_page).toEqual(['post', 'video', 'reel', 'story'])
    expect(() => checkFormat('youtube_channel', { format: 'short' })).not.toThrow()
    expect(() => checkFormat('youtube_channel', {})).not.toThrow()
    expect(() => checkFormat('youtube_channel', { format: 'story' })).toThrow(expect.objectContaining({ code: 'unsupported_format' }))
    expect(() => checkFormat('x_account', { format: 7 })).toThrow(expect.objectContaining({ code: 'unsupported_format' }))
  })

  it('checks a story for no text and a thread per post', () => {
    expect(textRule({})).toBe('whole')
    expect(textRule({ format: 'story' })).toBe('none')
    expect(textRule({ format: 'thread' })).toBe('parts')
  })

  it('lists the formats with each kind\'s limits', () => {
    expect(meta([]).adapter.limits('facebook_page').formats).toEqual(['post', 'video', 'reel', 'story'])
    expect(meta([]).adapter.limits('instagram_account').formats).toEqual(['feed', 'carousel', 'reel', 'story'])
    expect(new InstagramLoginAdapter({ version: 'v26.0' }).limits().formats).toEqual(['feed', 'carousel', 'reel', 'story'])
    expect(new YoutubeAdapter({ reserve }).limits().formats).toEqual(['video', 'short'])
    const runner = {} as RunnerClient
    expect(new BrowserAdapter(runner, browserRules.x).limits('x_account').formats).toEqual(['post', 'thread'])
    expect(new BrowserAdapter(runner, browserRules.linkedin).limits('linkedin_page').formats).toEqual(['post'])
    expect(new BrowserAdapter(runner, browserRules.tiktok).limits('tiktok_account')).toMatchObject({ maxMedia: 35, formats: ['video', 'photo'] })
  })
})

describe('Instagram formats', () => {
  const { adapter } = meta([])
  const ig = (settings: Record<string, unknown>, media: MediaInfo[]) => code(adapter, 'instagram_account', settings, media)

  it('validates feed, carousel, reel and story', () => {
    expect(ig({ format: 'feed' }, [jpeg()])).toBe('ok')
    expect(ig({ format: 'feed' }, [jpeg(), jpeg()])).toBe('unsupported_media')
    expect(ig({ format: 'feed' }, [mp4()])).toBe('unsupported_media')
    expect(ig({ format: 'carousel' }, [jpeg(), mp4(), jpeg()])).toBe('ok')
    expect(ig({ format: 'carousel' }, [mp4(), mp4()])).toBe('ok')
    expect(ig({ format: 'carousel' }, [jpeg()])).toBe('unsupported_media')
    expect(ig({ format: 'carousel' }, Array.from({ length: 11 }, () => jpeg()))).toBe('unsupported_media')
    expect(ig({ format: 'carousel' }, [jpeg(), mp4({ durationMs: 61_000 })])).toBe('video_too_long')
    expect(ig({ format: 'carousel' }, [jpeg(), png()])).toBe('unsupported_media')
    expect(ig({ format: 'reel', shareToFeed: false }, [mp4(), jpeg()])).toBe('ok')
    expect(ig({ format: 'reel' }, [jpeg()])).toBe('unsupported_media')
    expect(ig({ format: 'story' }, [jpeg(1080, 1920)])).toBe('ok')
    expect(ig({ format: 'story' }, [mp4()])).toBe('ok')
    expect(ig({ format: 'story' }, [mp4({ durationMs: 61_000 })])).toBe('video_too_long')
    expect(ig({ format: 'story' }, [jpeg(), jpeg()])).toBe('unsupported_media')
    expect(ig({ format: 'story' }, [png()])).toBe('unsupported_media')
    expect(ig({ format: 'gallery' }, [jpeg()])).toBe('unsupported_format')
  })

  it('takes a first comment on feed, carousel and reel, never on a story', () => {
    expect(ig({ firstComment: '#brescia #bottega' }, [jpeg()])).toBe('ok')
    expect(ig({ format: 'carousel', firstComment: 'Link in bio' }, [jpeg(), jpeg()])).toBe('ok')
    expect(ig({ format: 'reel', firstComment: 'Ciao' }, [mp4()])).toBe('ok')
    expect(ig({ format: 'story', firstComment: 'Ciao' }, [jpeg()])).toBe('invalid_settings')
    expect(ig({ format: 'story', shareToFeed: true }, [mp4()])).toBe('invalid_settings')
    expect(ig({ firstComment: 'x'.repeat(2_200) }, [jpeg()])).toBe('ok')
    expect(ig({ firstComment: 'x'.repeat(2_201) }, [jpeg()])).toBe('invalid_settings')
    expect(ig({ firstComment: '   ' }, [jpeg()])).toBe('invalid_settings')
    expect(ig({ format: 'feed', shareToFeed: true }, [jpeg()])).toBe('invalid_settings')
  })

  it('invites up to three accounts to a feed post, carousel or reel, never to a story', () => {
    const three = ['miniworlddev', 'Orb.Vora', 'pixel_legends']
    expect(ig({ collaborators: three }, [jpeg()])).toBe('ok')
    expect(ig({ format: 'carousel', collaborators: three }, [jpeg(), mp4()])).toBe('ok')
    expect(ig({ format: 'reel', collaborators: ['miniworlddev'], shareToFeed: false }, [mp4()])).toBe('ok')
    expect(ig({ format: 'story', collaborators: ['miniworlddev'] }, [jpeg()])).toBe('invalid_settings')
    for (const collaborators of [[], [...three, 'fourth'], ['same', 'SAME'], ['@name'], ['a name'], ['x'.repeat(31)], ['name', ''], 'name']) {
      expect(ig({ collaborators }, [jpeg()])).toBe('invalid_settings')
    }
    expect(() => adapter.validateSettings('instagram_account', { collaborators: ['@name'] }, [jpeg()])).toThrow('without @')
    expect(adapter.limits('instagram_account').maxCollaborators).toBe(3)
    expect(new InstagramLoginAdapter({ version: 'v26.0' }).limits().maxCollaborators).toBe(3)
    expect(adapter.limits('facebook_page')).not.toHaveProperty('maxCollaborators')
  })

  it('sends the invitations with the container that is published, not with a carousel\'s items', async () => {
    const ready = () => json({ status_code: 'FINISHED' })
    const settings = { collaborators: ['miniworlddev', 'orbvora'] }
    const invited = JSON.stringify(settings.collaborators)
    const sent = (call: { body?: unknown }) => (call.body as URLSearchParams).get('collaborators')
    const feed = meta([json({ id: '900' }), ready(), json({ id: '18000' }), json({})])
    await feed.adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg')], settings }))
    expect(sent(feed.calls[0]!)).toBe(invited)
    const reel = meta([json({ id: '900' }), ready(), json({ id: '18000' }), json({})])
    await reel.adapter.publish(app, input({ channel: igChannel, media: [file('v1', 'video/mp4')], settings }))
    expect(sent(reel.calls[0]!)).toBe(invited)
    const carousel = meta([json({ id: '901' }), json({ id: '902' }), ready(), ready(), json({ id: '903' }), ready(), json({ id: '18002' }), json({})])
    await carousel.adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg'), file('i2', 'image/jpeg')], settings }))
    expect([sent(carousel.calls[0]!), sent(carousel.calls[1]!), sent(carousel.calls[4]!)]).toEqual([null, null, invited])
  })

  it('tags people at a point of a single photo, and by name on a reel or a story', async () => {
    const at = { username: 'orb.vora', x: 0.25, y: 0.8 }
    const name = { username: 'orb.vora' }
    expect(ig({ userTags: [at] }, [jpeg()])).toBe('ok')
    expect(ig({ format: 'reel', userTags: [name] }, [mp4()])).toBe('ok')
    expect(ig({ format: 'story', userTags: [name] }, [jpeg()])).toBe('ok')
    // A photo needs the point, a reel and a story take none, a carousel takes no tags.
    expect(ig({ userTags: [name] }, [jpeg()])).toBe('invalid_settings')
    expect(ig({ format: 'reel', userTags: [at] }, [mp4()])).toBe('invalid_settings')
    expect(ig({ format: 'story', userTags: [at] }, [jpeg()])).toBe('invalid_settings')
    expect(ig({ format: 'carousel', userTags: [at] }, [jpeg(), jpeg()])).toBe('invalid_settings')
    expect(ig({ userTags: [at] }, [jpeg(), jpeg()])).toBe('invalid_settings')
    for (const userTags of [[], [{ ...at, x: 1.01 }], [{ ...at, y: -0.1 }], [at, { ...at, username: 'ORB.VORA' }], [{ ...at, username: '@orb' }], [{ ...at, id: 1 }],
      Array.from({ length: 21 }, (_, index) => ({ ...at, username: `name${index}` }))]) expect(ig({ userTags }, [jpeg()])).toBe('invalid_settings')
    expect(adapter.limits('instagram_account').maxUserTags).toBe(20)
    expect(new InstagramLoginAdapter({ version: 'v26.0' }).limits().maxUserTags).toBe(20)
    expect(adapter.limits('facebook_page')).not.toHaveProperty('maxUserTags')

    for (const [settings, media] of [[{ userTags: [at] }, file('i1', 'image/jpeg')], [{ format: 'reel', userTags: [name] }, file('v1', 'video/mp4')],
      [{ format: 'story', userTags: [name] }, file('i1', 'image/jpeg')]] as const) {
      const sent = meta([json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({})])
      expect(await sent.adapter.publish(app, input({ channel: igChannel, media: [media], settings }))).toMatchObject({ kind: 'published' })
      expect((sent.calls[0]!.body as URLSearchParams).get('user_tags')).toBe(JSON.stringify(settings.userTags))
    }
  })

  it('says the place of a photo, a carousel or a reel, on the container that is published', async () => {
    const location = { id: '101', name: 'Trattoria da Rosa' }
    for (const [settings, media] of [[{ location }, [jpeg()]], [{ location }, [jpeg(), jpeg()]], [{ format: 'reel', location }, [mp4()]]] as const) expect(ig(settings, [...media])).toBe('ok')
    expect(ig({ format: 'story', location }, [jpeg()])).toBe('invalid_settings')
    for (const wrong of ['101', { id: '101' }, { ...location, id: 'da-rosa' }, { ...location, name: ' ' }, { ...location, city: 'Reggio' }]) expect(ig({ location: wrong }, [jpeg()])).toBe('invalid_settings')
    // The reference names it for accounts linked to a Page.
    const login = new InstagramLoginAdapter({ version: 'v26.0' })
    expect(() => login.validateSettings('instagram_account', { location }, [jpeg()])).toThrow('linked to a Facebook Page')
    expect(login.limits()).not.toHaveProperty('takesLocation')
    expect(adapter.limits('instagram_account').takesLocation).toBe(true)
    expect(adapter.limits('facebook_page')).not.toHaveProperty('takesLocation')

    const sent = meta([json({ id: '901' }), json({ id: '902' }), json({ status_code: 'FINISHED' }), json({ status_code: 'FINISHED' }), json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({})])
    expect(await sent.adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg'), file('i2', 'image/jpeg')], settings: { location } }))).toMatchObject({ kind: 'published' })
    expect(sent.calls.flatMap(call => call.body instanceof URLSearchParams && call.body.has('location_id') ? [[call.body.get('media_type'), call.body.get('location_id')]] : []))
      .toEqual([['CAROUSEL', '101']])
    const photo = meta([json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({})])
    await photo.adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg')], settings: { location } }))
    expect((photo.calls[0]!.body as URLSearchParams).get('location_id')).toBe('101')
  })

  it('reads the linked Page as the account\'s own place, only with a point on the map', async () => {
    const at = { street: 'Via Roma 1', city: 'Reggio Emilia', latitude: 44.69, longitude: 10.63 }
    const read = async (page: object, channel: typeof igChannel = igChannel) => {
      const { adapter: reader, calls } = meta([json({ id: '101', name: 'Trattoria da Rosa', ...page })])
      return { place: await reader.place(app, { channel, token: 'page-token' }), calls }
    }
    const { place, calls } = await read({ location: at })
    expect(place).toEqual({ id: '101', name: 'Trattoria da Rosa', address: 'Via Roma 1, Reggio Emilia' })
    expect(new URL(calls[0]!.url).pathname).toBe('/v26.0/me')
    expect((await read({ location: { latitude: 44.69, longitude: 10.63 } })).place).toEqual({ id: '101', name: 'Trattoria da Rosa', address: null })
    for (const location of [undefined, { city: 'Reggio Emilia' }]) expect((await read({ location })).place).toBeNull()
  })

  it('plays a track of Instagram\'s library under a reel, tries it on others first, and says what the post is', async () => {
    const music = { id: '587784541076604', title: 'Birthday Wish', artist: 'Shuba' }
    const everything = { format: 'reel', music: { ...music, musicVolume: 80, videoVolume: 50 }, trial: 'manual', aiGenerated: true, paidPartnership: true }
    expect(ig(everything, [mp4()])).toBe('ok')
    // Without a format a video is a reel.
    expect(ig({ music }, [mp4()])).toBe('ok')
    for (const labels of [{ aiGenerated: true }, { paidPartnership: true }]) {
      for (const media of [[jpeg()], [jpeg(), jpeg()]]) expect(ig(labels, media)).toBe('ok')
      expect(ig({ format: 'story', ...labels }, [jpeg()])).toBe('invalid_settings')
    }
    for (const settings of [{ music }, { trial: 'manual' }]) expect(ig(settings, [jpeg()])).toBe('invalid_settings')
    for (const wrong of ['587', { id: '587' }, { ...music, id: 'birthday' }, { ...music, musicVolume: 0 }, { ...music, videoVolume: 101 }, { ...music, start: 3 }]) expect(ig({ music: wrong }, [mp4()])).toBe('invalid_settings')
    expect(ig({ trial: 'always' }, [mp4()])).toBe('invalid_settings')

    // Instagram's own login has neither the library nor the partnership label.
    const login = new InstagramLoginAdapter({ version: 'v26.0' })
    for (const settings of [{ music }, { paidPartnership: true }]) expect(() => login.validateSettings('instagram_account', settings, [mp4()])).toThrow('linked to a Facebook Page')
    expect(() => login.validateSettings('instagram_account', { trial: 'performance', aiGenerated: true }, [mp4()])).not.toThrow()
    expect(login.limits()).toMatchObject({ takesTrial: true, labels: ['aiGenerated'] })
    expect(login.limits()).not.toHaveProperty('takesMusic')
    expect(adapter.limits('instagram_account')).toMatchObject({ takesMusic: true, takesTrial: true, labels: ['aiGenerated', 'paidPartnership'] })
    for (const name of ['takesMusic', 'takesTrial']) expect(adapter.limits('facebook_page')).not.toHaveProperty(name)
    expect(adapter.limits('facebook_page')).toMatchObject({ labels: ['aiGenerated'] })

    const answers = () => [json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({})]
    const reel = meta(answers())
    await reel.adapter.publish(app, input({ channel: igChannel, media: [file('v1', 'video/mp4')], settings: everything }))
    expect(Object.fromEntries(reel.calls[0]!.body as URLSearchParams)).toMatchObject({ media_type: 'REELS', is_ai_generated: 'true', is_paid_partnership: 'true',
      audio_configuration: '{"audio_id":"587784541076604","audio_volume":80,"video_volume":50}', trial_params: '{"graduation_strategy":"MANUAL"}' })
    const plain = meta(answers())
    await plain.adapter.publish(app, input({ channel: igChannel, media: [file('v1', 'video/mp4')], settings: { aiGenerated: false } }))
    for (const name of ['is_ai_generated', 'is_paid_partnership', 'audio_configuration', 'trial_params']) expect((plain.calls[0]!.body as URLSearchParams).has(name)).toBe(false)
    // Instagram refuses the label on a carousel's items.
    const carousel = meta([json({ id: '901' }), json({ id: '902' }), json({ status_code: 'FINISHED' }), json({ status_code: 'FINISHED' }), ...answers()])
    await carousel.adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg'), file('i2', 'image/jpeg')], settings: { aiGenerated: true } }))
    expect(carousel.calls.flatMap(call => call.body instanceof URLSearchParams && call.body.has('is_ai_generated') ? [call.body.get('media_type')] : [])).toEqual(['CAROUSEL'])
  })

  it('asks a poll with the caption of an Instagram post, on what is published and never on a carousel\'s items', async () => {
    const poll = ['Sì', ' No, grazie ']
    for (const [settings, media] of [[{ poll }, [jpeg()]], [{ poll }, [jpeg(), jpeg()]], [{ format: 'reel', poll }, [mp4()]]] as const) expect(ig(settings, [...media])).toBe('ok')
    expect(ig({ format: 'story', poll }, [jpeg()])).toBe('invalid_settings')
    for (const wrong of [['a'], ['a', 'a'], ['a', 'b'.repeat(26)], ['a', 'b', 'c', 'd', 'e'], Array.from('abcd', letter => letter + '"'.repeat(24))]) expect(ig({ poll: wrong }, [jpeg()]), JSON.stringify(wrong)).toBe('invalid_settings')
    expect(() => adapter.validateSettings('instagram_account', { poll }, [jpeg()], ' ')).toThrow('needs the caption')
    expect(adapter.limits('instagram_account')).toMatchObject({ poll: { minOptions: 2, maxOptions: 4, optionMaxLength: 25 } })
    // Only Facebook's login has it.
    const login = new InstagramLoginAdapter({ version: 'v26.0' })
    expect(() => login.validateSettings('instagram_account', { poll }, [jpeg()])).toThrow('linked to a Facebook Page')
    for (const limits of [login.limits(), adapter.limits('facebook_page')]) expect(limits).not.toHaveProperty('poll')

    const ready = json({ status_code: 'FINISHED' })
    const end = () => [json({ id: '900' }), ready, json({ id: '18000' }), json({})]
    const attached = async (media: MediaFile[], before: Array<() => Response> = [], settings: Record<string, unknown> = { poll }) => {
      const { adapter: instagram, calls } = meta([...before, ...end()])
      expect((await instagram.publish(app, input({ channel: igChannel, media, settings }))).kind).toBe('published')
      return calls.flatMap(call => call.body instanceof URLSearchParams && call.body.has('poll_attachment') ? [[call.body.get('media_type'), call.body.get('poll_attachment')]] : [])
    }
    const sent = '{"option_a":"Sì","option_b":"No, grazie"}'
    expect(await attached([file('i1', 'image/jpeg')])).toEqual([[null, sent]])
    expect(await attached([file('v1', 'video/mp4')])).toEqual([['REELS', sent]])
    expect(await attached([file('i1', 'image/jpeg'), file('i2', 'image/jpeg')], [json({ id: '901' }), json({ id: '902' }), json({ status_code: 'FINISHED' }), json({ status_code: 'FINISHED' })])).toEqual([['CAROUSEL', sent]])
    expect(await attached([file('i1', 'image/jpeg')], [], {})).toEqual([])
  })

  it('searches Instagram\'s library, and leaves out a track out of shape', async () => {
    const found = { audio_id: '587784541076604', title: 'Birthday Wish', display_artist: 'Shuba', duration_in_ms: 153760, audio_type: 'music',
      download_url: 'https://scontent.example/a.mp3', on_platform_audio_preview_link: 'https://www.instagram.com/reels/audio/587784541076604', is_ads_eligible: false }
    const { adapter: reader, calls } = meta([json({ data: [found, { title: 'senza ID' }, { audio_id: '7', title: 'Audio originale', ig_username: 'cucina', download_url: 'http://plain.example/a.mp3', duration_in_ms: null }] })])
    expect(await reader.audio(app, { channel: igChannel, token: 'page-token', kind: 'music', query: 'compleanno' })).toEqual([
      { id: '587784541076604', title: 'Birthday Wish', artist: 'Shuba', durationMs: 153760, previewUrl: 'https://scontent.example/a.mp3', url: 'https://www.instagram.com/reels/audio/587784541076604' },
      { id: '7', title: 'Audio originale', artist: '@cucina', durationMs: null, previewUrl: null, url: null }])
    const asked = new URL(calls[0]!.url)
    expect(asked.pathname).toBe('/v26.0/ig_audio')
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({ audio_type: 'music', user_id: igChannel.externalId, search_query: 'compleanno' })
    // The popular ones, without words to look for.
    const popular = meta([json({ data: [] })])
    expect(await popular.adapter.audio(app, { channel: igChannel, token: 'page-token', kind: 'original_sound' })).toEqual([])
    expect(new URL(popular.calls[0]!.url).searchParams.has('search_query')).toBe(false)
  })

  it('publishes nothing when Instagram refuses an invited account', async () => {
    const { adapter, calls } = meta([json({ error: { message: 'Invalid user', type: 'OAuthException', code: 100 } }, 400)])
    expect(await adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg')], settings: { collaborators: ['nobody'] } })))
      .toMatchObject({ kind: 'failed', retryable: false })
    expect(calls).toHaveLength(1)
  })

  it('publishes a story without its caption, an image or a video', async () => {
    const image = meta([json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({ permalink: 'https://www.instagram.com/stories/b/1/' })])
    expect(await image.adapter.publish(app, input({ channel: igChannel, media: [file('s1', 'image/jpeg')], settings: { format: 'story' } })))
      .toEqual({ kind: 'published', externalId: '18000', url: 'https://www.instagram.com/stories/b/1/' })
    expect(Object.fromEntries(image.calls[0]!.body as URLSearchParams)).toMatchObject({ media_type: 'STORIES', image_url: file('s1', 'image/jpeg').publicUrl })
    expect((image.calls[0]!.body as URLSearchParams).has('caption')).toBe(false)

    const video = meta([json({ id: '901' }), json({ status_code: 'FINISHED' }), json({ id: '18001' }), json({})])
    await video.adapter.publish(app, input({ channel: igChannel, media: [file('v1', 'video/mp4')], settings: { format: 'story' } }))
    expect(Object.fromEntries(video.calls[0]!.body as URLSearchParams)).toMatchObject({ media_type: 'STORIES', video_url: file('v1', 'video/mp4').publicUrl })
  })

  it('publishes a carousel mixing images and videos, waiting for each item', async () => {
    const { adapter, calls } = meta([
      json({ id: '901' }), json({ id: '902' }), json({ status_code: 'FINISHED' }), json({ status_code: 'IN_PROGRESS' }), json({ status_code: 'FINISHED' }),
      json({ id: '903' }), json({ status_code: 'FINISHED' }), json({ id: '18002' }), json({}),
    ])
    const outcome = await adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg'), file('v1', 'video/mp4')], settings: { format: 'carousel' } }))
    expect(outcome).toEqual({ kind: 'published', externalId: '18002' })
    expect(Object.fromEntries(calls[0]!.body as URLSearchParams)).toMatchObject({ image_url: file('i1', 'image/jpeg').publicUrl, is_carousel_item: 'true' })
    expect(Object.fromEntries(calls[1]!.body as URLSearchParams)).toMatchObject({ media_type: 'VIDEO', video_url: file('v1', 'video/mp4').publicUrl, is_carousel_item: 'true' })
    expect(calls.slice(2, 5).map(call => call.url.pathname)).toEqual(['/v26.0/901', '/v26.0/902', '/v26.0/902'])
    expect(Object.fromEntries(calls[5]!.body as URLSearchParams)).toMatchObject({ media_type: 'CAROUSEL', children: '901,902', caption: 'Ciao Brescia' })
  })

  it('publishes an explicit feed post and reel as before', async () => {
    const feed = meta([json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({})])
    await feed.adapter.publish(app, input({ channel: igChannel, media: [file('i1', 'image/jpeg')], settings: { format: 'feed', firstComment: 'Ciao' } }))
    expect(Object.fromEntries(feed.calls[0]!.body as URLSearchParams)).toMatchObject({ image_url: file('i1', 'image/jpeg').publicUrl, caption: 'Ciao Brescia' })
    const reel = meta([json({ id: '900' }), json({ status_code: 'FINISHED' }), json({ id: '18000' }), json({})])
    await reel.adapter.publish(app, input({ channel: igChannel, media: [file('v1', 'video/mp4')], settings: { format: 'reel', shareToFeed: false } }))
    expect(Object.fromEntries(reel.calls[0]!.body as URLSearchParams)).toMatchObject({ media_type: 'REELS', share_to_feed: 'false' })
  })

  it('reconciles a story among the account\'s stories, by time, ignoring receipts other jobs hold', async () => {
    const since = new Date(Date.now() - 60 * 60_000)
    const at = (minutes: number) => new Date(since.getTime() + minutes * 60_000).toISOString()
    const reconcile = { attemptId: 'a', channel: igChannel, token: 't', content: 'ignored text', settings: { format: 'story' }, since, excludeExternalIds: ['1'] }
    const found = meta([json({ data: [{ id: '1', timestamp: at(1) }, { id: '2', timestamp: at(2) }, { id: '3', timestamp: at(-60) }] })])
    expect(await found.adapter.reconcile(app, reconcile)).toEqual({ kind: 'published', externalId: '2' })
    expect(found.calls[0]!.url.pathname).toBe('/v26.0/17841400000000002/stories')
    const two = meta([json({ data: [{ id: '4', timestamp: at(1) }, { id: '5', timestamp: at(2) }] })])
    expect(await two.adapter.reconcile(app, reconcile)).toMatchObject({ kind: 'ambiguous' })
    expect(await meta([json({ data: [] })]).adapter.reconcile(app, reconcile)).toEqual({ kind: 'not_found' })
    // Empty content matches any story: only one made within half an hour of the attempt counts, and one without a time never.
    expect(await meta([json({ data: [{ id: '6', timestamp: at(45) }, { id: '7' }] })]).adapter.reconcile(app, reconcile)).toEqual({ kind: 'not_found' })
    // A day after the attempt Instagram no longer lists the story: not finding it proves nothing.
    const dayOld = { ...reconcile, since: new Date(Date.now() - 25 * 60 * 60_000) }
    expect(await meta([json({ data: [] })]).adapter.reconcile(app, dayOld)).toMatchObject({ kind: 'ambiguous' })
  })

  it('comments first as the account, on graph.facebook.com and graph.instagram.com', async () => {
    const page = meta([json({ id: '17900' })])
    const comment = { channel: igChannel, token: 'page-token-abc', postExternalId: '18000', text: '#brescia' }
    expect(await page.adapter.firstComment(app, comment)).toEqual({ kind: 'sent', externalId: '17900' })
    expect(page.calls[0]!.method).toBe('POST')
    expect(page.calls[0]!.url.pathname).toBe('/v26.0/18000/comments')
    expect((page.calls[0]!.body as URLSearchParams).get('message')).toBe('#brescia')

    const { calls, fetcher } = recorder([json({ id: '17901' }), graphError(403, 10), timeout])
    const login = new InstagramLoginAdapter({ version: 'v26.0', fetch: fetcher })
    expect(await login.firstComment(null, comment)).toEqual({ kind: 'sent', externalId: '17901' })
    expect(calls[0]!.url.host).toBe('graph.instagram.com')
    expect(await login.firstComment(null, comment)).toMatchObject({ kind: 'failed', retryable: false })
    expect(await login.firstComment(null, comment)).toMatchObject({ kind: 'uncertain', code: 'response_lost' })
  })

  it('reads a story\'s numbers for its day, then marks them final', async () => {
    const publishedAt = new Date(Date.now() - 60 * 60_000)
    const fresh = meta([json({ data: [{ name: 'views', values: [{ value: 40 }] }, { name: 'reach', values: [{ value: 30 }] }, { name: 'shares', values: [{ value: 2 }] }, { name: 'total_interactions', values: [{ value: 50 }] }] })])
    const read = await fresh.adapter.metrics(app, { channel: igChannel, token: 't', externalId: '18000', format: 'story', publishedAt })
    expect(read).toEqual({ values: { views: 40, reach: 30, shares: 2, totalInteractions: 50 }, unavailable: ['likes', 'comments', 'saves'] })
    expect(fresh.calls.map(call => call.url.pathname)).toEqual(['/v26.0/18000/insights'])
    expect(fresh.calls[0]!.url.searchParams.get('metric')).toBe('views,reach,shares,total_interactions')

    const old = meta([])
    const expired = await old.adapter.metrics(app, { channel: igChannel, token: 't', externalId: '18000', format: 'story',
      publishedAt: new Date(Date.now() - storyMetricsMs - 1) })
    expect(expired).toMatchObject({ values: {}, final: true })
    expect(old.calls).toHaveLength(0)

    // Gone (code 100, subcode 33): final. A bare code 100 within the day is a failed read, counted like any other.
    const gone = meta([graphError(400, 100, 33), graphError(400, 100, 33), graphError(400, 100, 33), graphError(400, 100, 33)])
    expect(await gone.adapter.metrics(app, { channel: igChannel, token: 't', externalId: '18000', format: 'story', publishedAt }))
      .toMatchObject({ values: {}, final: true, unavailable: expect.arrayContaining(['views', 'reach', 'shares']) })
    const refused = meta([graphError(400, 100), graphError(400, 100), graphError(400, 100), graphError(400, 100)])
    await expect(refused.adapter.metrics(app, { channel: igChannel, token: 't', externalId: '18000', format: 'story', publishedAt })).rejects.toThrow()
    expect(await meta([graphError(403, 10)]).adapter.metrics(app, { channel: igChannel, token: 't', externalId: '18000', format: 'story', publishedAt }))
      .toEqual({ values: {}, unavailable: ['views', 'reach', 'shares', 'likes', 'comments', 'saves', 'totalInteractions'] })
    // Without a known publishing time a bare code 100 is not taken as the end of the day either.
    const unknown = meta([graphError(400, 100), graphError(400, 100), graphError(400, 100), graphError(400, 100)])
    await expect(unknown.adapter.metrics(app, { channel: igChannel, token: 't', externalId: '18000', format: 'story' })).rejects.toThrow()

  })
})

describe('Facebook formats', () => {
  const { adapter } = meta([])
  const fb = (settings: Record<string, unknown>, media: MediaInfo[]) => code(adapter, 'facebook_page', settings, media)

  it('validates post, video, reel and story', () => {
    expect(fb({}, [jpeg()])).toBe('ok')
    expect(fb({ format: 'post', link: 'https://bottega.example', firstComment: 'Ciao' }, [])).toBe('ok')
    expect(fb({ format: 'post' }, [mp4()])).toBe('unsupported_media')
    expect(fb({ format: 'video', title: 'Ep. 19' }, [landscape()])).toBe('ok')
    expect(fb({ format: 'video', title: 'x'.repeat(256) }, [landscape()])).toBe('invalid_settings')
    expect(fb({ format: 'video', link: 'https://bottega.example' }, [landscape()])).toBe('invalid_settings')
    expect(fb({ format: 'video' }, [jpeg()])).toBe('unsupported_media')
    expect(fb({ format: 'video' }, [mp4(), mp4()])).toBe('unsupported_media')
    expect(fb({ format: 'reel', firstComment: 'Ciao' }, [mp4()])).toBe('ok')
    expect(fb({ format: 'reel' }, [landscape()])).toBe('aspect_ratio')
    expect(fb({ format: 'reel' }, [mp4({ durationMs: 91_000 })])).toBe('video_too_long')
    expect(fb({ format: 'reel' }, [mp4({ durationMs: 2_000 })])).toBe('video_too_short')
    expect(fb({ format: 'reel', title: 'x' }, [mp4()])).toBe('invalid_settings')
    expect(fb({ format: 'story' }, [png()])).toBe('ok')
    expect(fb({ format: 'story' }, [mp4({ durationMs: 59_000 })])).toBe('ok')
    expect(fb({ format: 'story' }, [mp4({ durationMs: 61_000 })])).toBe('video_too_long')
    expect(fb({ format: 'story' }, [png(), png()])).toBe('unsupported_media')
    expect(fb({ format: 'story' }, [info('image/png', { sizeBytes: 11 * 1024 * 1024 })])).toBe('unsupported_media')
    expect(fb({ format: 'story', firstComment: 'Ciao' }, [png()])).toBe('invalid_settings')
    expect(fb({ format: 'carousel' }, [png()])).toBe('unsupported_format')
  })

  it('publishes a video from its signed URL with the content as description', async () => {
    const { adapter, calls } = meta([json({ id: '770' })])
    let marked = false
    const outcome = await adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'video', title: 'Ep. 19' },
      beforeVisible: async () => { marked = true } }))
    expect(outcome).toEqual({ kind: 'published', externalId: '770', url: 'https://www.facebook.com/1000000000000101/videos/770' })
    expect(marked).toBe(true)
    expect(calls[0]!.url.pathname).toBe('/v26.0/1000000000000101/videos')
    expect(Object.fromEntries(calls[0]!.body as URLSearchParams)).toMatchObject({ file_url: file('v1', 'video/mp4').publicUrl, description: 'Ciao Brescia', title: 'Ep. 19' })
    expect(await meta([timeout]).adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'video' } })))
      .toMatchObject({ kind: 'uncertain', code: 'response_lost' })
    expect(await meta([]).adapter.publish(app, input({ media: [{ ...file('v1', 'video/mp4'), publicUrl: undefined }], settings: { format: 'video' } })))
      .toMatchObject({ kind: 'failed', code: 'public_media_unavailable' })
  })

  it('publishes a reel in start, upload and finish phases; only finish is visible', async () => {
    const { adapter, calls } = meta([
      json({ video_id: '880', upload_url: 'https://rupload.facebook.com/video-upload/v26.0/880' }), json({ success: true }), json({ success: true }),
    ])
    let sentAt = -1
    const outcome = await adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'reel' },
      beforeVisible: async () => { sentAt = calls.length } }))
    expect(outcome).toEqual({ kind: 'published', externalId: '880', url: 'https://www.facebook.com/reel/880' })
    expect(calls.map(call => `${call.method} ${call.url.host}${call.url.pathname}`)).toEqual([
      'POST graph.facebook.com/v26.0/1000000000000101/video_reels', 'POST rupload.facebook.com/video-upload/v26.0/880',
      'POST graph.facebook.com/v26.0/1000000000000101/video_reels',
    ])
    expect(sentAt).toBe(2)
    expect((calls[0]!.body as URLSearchParams).get('upload_phase')).toBe('start')
    expect(calls[1]!.headers).toMatchObject({ Authorization: 'OAuth page-token-abc', file_url: file('v1', 'video/mp4').publicUrl })
    expect(calls[1]!.body).toBeUndefined()
    expect(Object.fromEntries(calls[2]!.body as URLSearchParams)).toMatchObject({ upload_phase: 'finish', video_id: '880', video_state: 'PUBLISHED',
      description: 'Ciao Brescia' })
    expect((calls[2]!.body as URLSearchParams).has('is_ai_generated')).toBe(false)
    const labelled = meta([json({ video_id: '883' }), json({ success: true }), json({ success: true })])
    expect(await labelled.adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'reel', aiGenerated: true } }))).toMatchObject({ kind: 'published' })
    expect((labelled.calls[2]!.body as URLSearchParams).get('is_ai_generated')).toBe('true')
    // A failed upload published nothing: tried again. A lost finish is uncertain.
    expect(await meta([json({ video_id: '881' }), graphError(500, 1)]).adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'reel' } })))
      .toMatchObject({ kind: 'failed', retryable: true })
    const lost = meta([json({ video_id: '882' }), json({ success: true }), timeout])
    expect(await lost.adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'reel' } }))).toMatchObject({ kind: 'uncertain' })
    // Without an upload URL on Meta's upload host, the documented path is used.
    expect(lost.calls[1]!.url.href.startsWith('https://rupload.facebook.com/video-upload/v26.0/882')).toBe(true)
  })

  it('publishes a photo story through an unpublished photo, and a video story in phases', async () => {
    const photo = meta([json({ id: '501' }), json({ success: true, post_id: '1000000000000101_77' })])
    expect(await photo.adapter.publish(app, input({ content: '', media: [file('p1', 'image/png')], settings: { format: 'story' } })))
      .toEqual({ kind: 'published', externalId: '1000000000000101_77' })
    expect(photo.calls.map(call => call.url.pathname)).toEqual(['/v26.0/1000000000000101/photos', '/v26.0/1000000000000101/photo_stories'])
    expect((photo.calls[0]!.body as FormData).get('published')).toBe('false')
    expect(Object.fromEntries(photo.calls[1]!.body as URLSearchParams)).toMatchObject({ photo_id: '501' })

    const video = meta([json({ video_id: '990' }), json({ success: true }), json({ success: true, post_id: '1000000000000101_78' })])
    expect(await video.adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'story' } })))
      .toEqual({ kind: 'published', externalId: '1000000000000101_78' })
    expect(video.calls.map(call => call.url.pathname)).toEqual(['/v26.0/1000000000000101/video_stories', '/video-upload/v26.0/990',
      '/v26.0/1000000000000101/video_stories'])
    const finish = Object.fromEntries(video.calls[2]!.body as URLSearchParams)
    expect(finish).toMatchObject({ upload_phase: 'finish', video_id: '990' })
    expect(finish).not.toHaveProperty('description')
    expect(await meta([json({ id: '502' }), json({ success: false })]).adapter.publish(app, input({ media: [file('p1', 'image/png')], settings: { format: 'story' } })))
      .toMatchObject({ kind: 'failed', code: 'rejected' })
    // Success without a post ID may have published the story: reconcile decides. Only success: false is a refusal.
    expect(await meta([json({ id: '503' }), json({ success: true })]).adapter.publish(app, input({ media: [file('p1', 'image/png')], settings: { format: 'story' } })))
      .toMatchObject({ kind: 'uncertain', code: 'missing_post_id' })
    expect(await meta([json({ video_id: '991' }), json({ success: true }), json({ success: true })])
      .adapter.publish(app, input({ media: [file('v1', 'video/mp4')], settings: { format: 'story' } }))).toMatchObject({ kind: 'uncertain', code: 'missing_post_id' })
    expect(await meta([json({ id: '504' }), json({})]).adapter.publish(app, input({ media: [file('p1', 'image/png')], settings: { format: 'story' } })))
      .toMatchObject({ kind: 'uncertain' })
  })

  it('reconciles videos, reels and stories on their own edges', async () => {
    const since = new Date('2026-12-14T10:00:00Z')
    const base = { attemptId: 'a', channel: page, token: 't', content: 'Ciao Brescia', since, excludeExternalIds: [] }
    const videos = meta([json({ data: [{ id: '770', description: 'Ciao Brescia', created_time: '2026-12-14T10:01:00+0000', permalink_url: '/bottega/videos/770/' }] })])
    expect(await videos.adapter.reconcile(app, { ...base, settings: { format: 'video' } }))
      .toEqual({ kind: 'published', externalId: '770', url: 'https://www.facebook.com/bottega/videos/770/' })
    expect(videos.calls[0]!.url.pathname).toBe('/v26.0/1000000000000101/videos')
    const reels = meta([json({ data: [{ id: '880', description: 'Other', created_time: '2026-12-14T10:01:00+0000' }] })])
    expect(await reels.adapter.reconcile(app, { ...base, settings: { format: 'reel' } })).toEqual({ kind: 'not_found' })
    expect(reels.calls[0]!.url.pathname).toBe('/v26.0/1000000000000101/video_reels')
    const recent = new Date(Math.floor((Date.now() - 60 * 60_000) / 1000) * 1000)
    const seconds = (minutes: number) => Math.floor(recent.getTime() / 1000) + minutes * 60
    const stories = meta([json({ data: [{ post_id: '1_9', creation_time: String(seconds(3)), status: 'PUBLISHED' }, { post_id: '1_8', creation_time: seconds(-60) },
      { post_id: '1_7', creation_time: seconds(40) }] })])
    expect(await stories.adapter.reconcile(app, { ...base, since: recent, settings: { format: 'story' } })).toEqual({ kind: 'published', externalId: '1_9' })
    expect(stories.calls[0]!.url.pathname).toBe('/v26.0/1000000000000101/stories')
    // A day on, Facebook no longer lists it: a person decides.
    expect(await meta([json({ data: [] })]).adapter.reconcile(app, { ...base, since: new Date(Date.now() - 25 * 60 * 60_000), settings: { format: 'story' } }))
      .toMatchObject({ kind: 'ambiguous' })
  })

  it('reads a video\'s numbers from the Video node and video_insights, and none for a story', async () => {
    const { adapter, calls } = meta([json({ reactions: { summary: { total_count: 5 } }, comments: { summary: { total_count: 2 } } }),
      json({ data: [{ name: 'blue_reels_play_count', values: [{ value: 300 }] }, { name: 'post_impressions_unique', values: [{ value: 250 }] }] })])
    expect(await adapter.metrics(app, { channel: page, token: 't', externalId: '880', format: 'reel' }))
      .toEqual({ values: { likes: 5, comments: 2, views: 300, reach: 250 }, unavailable: ['shares'] })
    expect(calls[1]!.url.pathname).toBe('/v26.0/880/video_insights')
    expect(calls[1]!.url.searchParams.get('metric')).toBe('blue_reels_play_count,post_impressions_unique')
    const story = meta([])
    expect(await story.adapter.metrics(app, { channel: page, token: 't', externalId: '1_9', format: 'story' })).toMatchObject({ values: {}, final: true })
    expect(story.calls).toHaveLength(0)
  })

  it('comments first as the Page on a post or a video', async () => {
    const { adapter, calls } = meta([json({ id: '1_77_5' })])
    expect(await adapter.firstComment(app, { channel: page, token: 'page-token-abc', postExternalId: '1_77', text: 'Link: https://bottega.example' }))
      .toEqual({ kind: 'sent', externalId: '1_77_5' })
    expect(calls[0]!.url.pathname).toBe('/v26.0/1_77/comments')
    expect((calls[0]!.body as URLSearchParams).get('message')).toBe('Link: https://bottega.example')
  })
})

describe('YouTube formats', () => {
  const adapter = new YoutubeAdapter({ reserve })
  const yt = (settings: Record<string, unknown>, media: MediaInfo[]) => code(adapter, 'youtube_channel', { title: 'Ep. 19', ...settings }, media, 'Descrizione')

  it('takes a vertical or square video of up to three minutes as a Short', () => {
    expect(yt({ format: 'short' }, [mp4({ durationMs: 180_000 })])).toBe('ok')
    expect(yt({ format: 'short' }, [mp4({ width: 1080, height: 1080 })])).toBe('ok')
    expect(yt({ format: 'short' }, [landscape()])).toBe('aspect_ratio')
    expect(yt({ format: 'short' }, [mp4({ durationMs: 180_001 })])).toBe('video_too_long')
    expect(yt({ format: 'video' }, [landscape({ durationMs: 600_000 })])).toBe('ok')
    expect(yt({ format: 'reel' }, [mp4()])).toBe('unsupported_format')
  })

  it('uploads a Short the same way as a video', async () => {
    const calls: Array<{ url: string, body: unknown }> = []
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body })
      if (calls.length === 1) return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=s1' } })
      return new Response(JSON.stringify({ id: 'dQw4w9WgXcQ' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const youtube = new YoutubeAdapter({ fetch: fetcher, reserve })
    const video = mediaFile('v1', 'short.mp4', 'video/mp4', Buffer.from('mp4-bytes'))
    const outcome = await youtube.publish(null, input({ channel: { id: 'c3', kind: 'youtube_channel', externalId: 'UCxxxxxxxxxxxxxxxxxxxxxx' }, token: 'ya29',
      media: [video], settings: { format: 'short', title: 'Ep. 19' } }))
    expect(outcome).toMatchObject({ kind: 'published', externalId: 'dQw4w9WgXcQ' })
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ snippet: { title: 'Ep. 19', description: 'Ciao Brescia' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } })
  })
})

describe('Browser formats', () => {
  const runner = {} as RunnerClient
  const x = new BrowserAdapter(runner, browserRules.x)
  const threads = new BrowserAdapter(runner, browserRules.threads)
  const tiktok = new BrowserAdapter(runner, browserRules.tiktok)
  const thread = (count: number, part = 'Post') => Array.from({ length: count }, (_, index) => `${part} ${index + 1}`).join('\n---\n')

  it('takes a thread of 2 to 25 posts, each within the platform\'s length', () => {
    expect(code(x, 'x_account', { format: 'thread' }, [], thread(2))).toBe('ok')
    expect(code(x, 'x_account', { format: 'thread' }, [], thread(25))).toBe('ok')
    expect(code(x, 'x_account', { format: 'thread' }, [], thread(26))).toBe('invalid_thread')
    expect(code(x, 'x_account', { format: 'thread' }, [], 'Only one post')).toBe('invalid_thread')
    // X's weighted length: 141 CJK characters weigh 282.
    expect(code(x, 'x_account', { format: 'thread' }, [], `Uno\n---\n${'漢'.repeat(141)}`)).toBe('content_too_long')
    expect(code(x, 'x_account', { format: 'thread' }, [], `Uno\n---\n${'漢'.repeat(140)}`)).toBe('ok')
    expect(code(threads, 'threads_account', { format: 'thread' }, [jpeg()], `${'a'.repeat(500)}\n---\nDue`)).toBe('ok')
    expect(code(threads, 'threads_account', { format: 'thread' }, [], `${'a'.repeat(501)}\n---\nDue`)).toBe('content_too_long')
    expect(code(x, 'x_account', { format: 'post' }, [], 'Ciao')).toBe('ok')
    expect(code(x, 'x_account', { format: 'video' }, [], 'Ciao')).toBe('unsupported_format')
  })

  it('takes TikTok photo posts of 1 to 35 images, and one video otherwise', () => {
    expect(code(tiktok, 'tiktok_account', { format: 'photo' }, [jpeg(), png()])).toBe('ok')
    expect(code(tiktok, 'tiktok_account', { format: 'photo' }, Array.from({ length: 35 }, () => jpeg()))).toBe('ok')
    expect(code(tiktok, 'tiktok_account', { format: 'photo' }, Array.from({ length: 36 }, () => jpeg()))).toBe('unsupported_media')
    expect(code(tiktok, 'tiktok_account', { format: 'photo' }, [mp4()])).toBe('unsupported_media')
    expect(code(tiktok, 'tiktok_account', { format: 'video' }, [mp4()])).toBe('ok')
    expect(code(tiktok, 'tiktok_account', {}, [jpeg()])).toBe('unsupported_media')
  })

  it('takes the single format of LinkedIn, Pinterest and Reddit, or none', () => {
    const linkedin = new BrowserAdapter(runner, browserRules.linkedin)
    const pinterest = new BrowserAdapter(runner, browserRules.pinterest)
    const reddit = new BrowserAdapter(runner, browserRules.reddit)
    expect(code(linkedin, 'linkedin_page', { format: 'post' }, [])).toBe('ok')
    expect(code(linkedin, 'linkedin_profile', { format: 'thread' }, [])).toBe('unsupported_format')
    expect(code(pinterest, 'pinterest_account', { format: 'pin', board: 'Idee' }, [jpeg()])).toBe('ok')
    expect(code(reddit, 'reddit_account', { format: 'post', subreddit: 'brescia', title: 'Ciao' }, [])).toBe('ok')
    expect(code(reddit, 'reddit_account', { format: 'pin', subreddit: 'brescia', title: 'Ciao' }, [])).toBe('unsupported_format')
  })

  it('splits a thread in the runner the way the engine checked it', () => {
    expect(postParts({ content: 'Uno\n---\nDue', format: 'thread' })).toEqual(['Uno', 'Due'])
    expect(postParts({ content: 'Uno\n---\nDue' })).toEqual(['Uno\n---\nDue'])
    expect(() => postParts({ content: 'Uno', format: 'thread' })).toThrow(expect.objectContaining({ code: 'invalid_thread' }))
  })
})
