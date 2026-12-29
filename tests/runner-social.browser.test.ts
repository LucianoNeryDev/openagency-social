import { chromium, type Browser, type BrowserContext } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Action } from '../src/runner/actions.js'
import type { Profiles } from '../src/runner/browser.js'
import type { PlatformScripts, Script, ScriptContext } from '../src/runner/executor.js'
import { outlineOf } from '../src/runner/outline.js'
import { withSocial } from '../src/runner/social/index.js'
import { mediaNumber } from '../src/platforms/browser/own-posts.js'
import { runnerResultSchema } from '../src/platforms/browser/protocol.js'
import type { BrowserPlatform } from '../src/db/schema.js'

// Reading and answering comments and messages against imitations of each
// site's pages. TikTok's, Threads' and Pinterest's follow the markup and data
// of the live sites as read on 2026-12-23; X's follows its known data, and
// LinkedIn's and Reddit's the runner's own selectors. They check the flows and
// their guards, and cannot prove the live sites. Needs a Chromium:
// RUNNER_TEST_CHROMIUM=<path>.
const executablePath = process.env.RUNNER_TEST_CHROMIUM

type Fake = { html: string } | { json: unknown } | { status: number, html?: string }
const page = (body: string, script = ''): Fake => ({ html: `<!doctype html><html><meta charset="utf-8"><body>${body}<script>${script}</script></body></html>` })

// A comment or message box: Enter would send what is typed so far.
const sendOnEnter = `for (const box of document.querySelectorAll('[contenteditable], textarea')) box.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.sentEarly = true } })`

const cookies: Record<BrowserPlatform, { name: string, url: string }> = {
  tiktok: { name: 'sessionid', url: 'https://www.tiktok.com' }, x: { name: 'auth_token', url: 'https://x.com' },
  linkedin: { name: 'li_at', url: 'https://www.linkedin.com' }, threads: { name: 'sessionid', url: 'https://www.threads.com' },
  pinterest: { name: '_auth', url: 'https://www.pinterest.com' }, reddit: { name: 'reddit_session', url: 'https://www.reddit.com' },
}

const unused = async () => {}

describe.skipIf(!executablePath)('runner comments and messages against fake pages', () => {
  let browser: Browser
  beforeAll(async () => {
    // No name resolves: what the fakes do not answer must never reach a real site.
    browser = await chromium.launch({ executablePath: executablePath!, headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  })
  const opened: BrowserContext[] = []
  afterEach(async () => {
    await Promise.all(opened.splice(0).map(context => context.close()))
  })
  afterAll(async () => {
    await browser?.close()
  })

  async function run(platform: BrowserPlatform, fakes: Record<string, Fake>, kind: keyof PlatformScripts, overrides: Partial<Action> = {}, signedIn = true) {
    const context = await browser.newContext()
    opened.push(context)
    if (signedIn) await context.addCookies([{ ...cookies[platform], value: 'session' }])
    await context.route('**/*', route => {
      const url = route.request().url()
      const fake = fakes[url] ?? fakes[url.split('?')[0]!]
      if (!fake) return route.fulfill({ status: 404, body: '' })
      if ('json' in fake) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(fake.json) })
      return route.fulfill({ status: 'status' in fake ? fake.status : 200, contentType: 'text/html', body: fake.html ?? '' })
    })
    const tab = await context.newPage()
    const profiles = { page: async () => tab } as unknown as Profiles
    let visible = false
    const action = { id: 'a', actionId: 'attempt-1', kind, state: 'running', createdAt: '', updatedAt: '', content: '', media: [], settings: {},
      account: { id: '6b1f4c0e-8a52-4d3c-9b7e-2f1a3c4d5e6f', platform, handle: 'bottega', sealed: { ephemeralPublicKey: '', nonce: '', ciphertext: '' } }, ...overrides } as Action
    const script: ScriptContext = { action, secret: {}, files: [], visible: () => { visible = true },
      needHuman: async (reason) => { throw new Error(`needs a person: ${reason}`) } }
    const scripts = withSocial(platform, { login: unused as Script, publish_post: unused as Script }, profiles)
    const read = async (name: string) => tab.evaluate(`window.${name}`)
    try {
      const outcome = await scripts[kind]!(script)
      if (outcome && 'result' in outcome) runnerResultSchema.parse(outcome.result)
      return { outcome, visible, read, code: undefined }
    } catch (error) {
      const code = (error as { code?: string }).code
      if (!code) throw error
      return { outcome: undefined, visible, read, code }
    }
  }

  it('outlines a page without anything it says or anyone it names', async () => {
    const context = await browser.newContext()
    opened.push(context)
    const tab = await context.newPage()
    await tab.setContent(`<html lang="it"><body><nav class="menu-bar"><a href="/mario_rossi">Profilo di Mario</a></nav>
      <main><article data-testid="tweet" data-id="998877"><div data-testid="UserAvatar-Container-mario_rossi"></div>
      <span>@mario_rossi</span><a href="/in/anna-bianchi" data-testid="card-anna-bianchi">Anna Bianchi</a><p class="comment-body css-1x2y3z">Il mio numero è 333 1234567</p>
      <button data-testid="reply" aria-label="Rispondi a Mario Rossi">Rispondi</button></article>
      <article data-testid="tweet" data-id="998878"><button data-testid="reply" style="display:none">Rispondi</button></article>
      <div contenteditable="true" role="textbox">bozza segreta</div><input type="text" value="valore segreto" placeholder="Scrivi a Mario"></main>
      <x-chat></x-chat><script>document.querySelector('x-chat').attachShadow({ mode: 'open' }).innerHTML = '<textarea name="message">testo segreto</textarea>'</script></body></html>`)
    const outline = await outlineOf(tab)
    expect(outline.language).toBe('it')
    const all = outline.lines.join('\n')
    expect(all).toMatch(/article\[data-testid=tweet\]\{data-id\} x2\/2/)
    expect(all).toMatch(/button\[data-testid=reply\]\{aria-label\} x1\/1/)
    expect(all).toMatch(/button\[data-testid=reply\] x1\/0/)
    expect(all).toMatch(/div\[role=textbox\]\[contenteditable\]/)
    expect(all).toContain('[data-testid=UserAvatar-Container-*]')
    expect(all).toContain('p.comment-body')
    expect(all).toMatch(/x-chat x1/)
    expect(all).toMatch(/textarea/)
    expect(all).not.toMatch(/mario|rossi|anna|bianchi|segret|333|9988|rispondi|profilo/i)
  })

  const reply = 'Ciao Mario,\nti scriviamo in privato.'
  const answer = { content: reply }
  // What a send test expects: the approved text, whole, and nothing sent before the visible step.
  async function sent(done: Awaited<ReturnType<typeof run>>, receipt: Record<string, unknown>) {
    expect(done.code).toBeUndefined()
    expect(done.visible).toBe(true)
    expect(done.outcome).toEqual(receipt)
    expect(await done.read('sentEarly')).toBeUndefined()
    expect(String(await done.read('sent')).replace(/\n+/g, '\n')).toBe(reply)
  }

  // TikTok's comments: the post's own box, and under a comment its own reply box with names of its own.
  // `opens` false: the reply control opens nothing. `filed`: what the page sends the reply under. `parent`: what the site answers.
  const tiktokVideo = 'https://www.tiktok.com/@bottega/video/7560000000000000001'
  const tiktokComment = (cid: string, text: string, handle = 'mario') => ({ cid, text, create_time: 1_766_000_000, digg_count: 2, reply_id: '0', user: { unique_id: handle, nickname: 'Mario' } })
  const tiktokPage = ({ comments = [tiktokComment('7001', 'Quanto costa?')], opens = true, filed = '7001', parent = '7001' } = {}): Record<string, Fake> => ({
    [tiktokVideo]: page('<span data-e2e="comment-icon"><strong data-e2e="comment-count">1</strong></span><div id="list"></div>', `
      const send = async (box, query) => {
        const editor = box.querySelector('[contenteditable]')
        window.sent = editor.innerText
        try { await fetch('/api/comment/publish/?' + query, { method: 'POST' }); editor.innerText = '' } catch { window.failed = true }
      }
      document.querySelector('[data-e2e=comment-icon]').onclick = async () => {
        const data = await (await fetch('/api/comment/list/?aweme_id=1')).json()
        document.querySelector('#list').innerHTML = data.comments.map(c => '<div class="object"><div class="row"><a href="/@' + c.user.unique_id + '"><p data-e2e="comment-username-1">' + c.user.nickname + '</p></a><span data-e2e="comment-level-1"><p>' + c.text + '</p></span><span data-e2e="comment-reply-1" role="button">Rispondi</span></div><div class="replies"></div></div>').join('')
          + '<div class="own"><div data-e2e="comment-input"><div data-e2e="comment-text"><div contenteditable="true"></div></div></div><div data-e2e="comment-post" role="button">Pubblica</div></div>'
        const own = document.querySelector('.own')
        own.querySelector('[data-e2e=comment-post]').onclick = () => { window.topLevel = true; send(own, 'text=x') }
        for (const row of document.querySelectorAll('.row')) row.querySelector('[data-e2e=comment-reply-1]').onclick = () => {
          window.under = row.querySelector('[data-e2e=comment-level-1]').innerText
          if (!${opens}) return
          row.insertAdjacentHTML('afterend', '<div class="box"><div data-e2e="comment-reply-input"><div data-e2e="comment-reply-text"><div contenteditable="true"></div></div></div><div data-e2e="comment-reply-post" role="button">Pubblica</div></div>')
          const box = row.nextElementSibling
          box.querySelector('[data-e2e=comment-reply-post]').onclick = () => send(box, 'reply_id=${filed}&reply_to_reply_id=0&text=x')
          ${sendOnEnter}
        }
      }`),
    'https://www.tiktok.com/api/comment/list/': { json: { comments, total: comments.length } },
    'https://www.tiktok.com/api/comment/publish/': { json: { comment: { cid: '7002', text: reply, reply_id: parent, user: { unique_id: 'bottega' } } } },
  })
  const onTikTok = { ...answer, request: { postId: '7560000000000000001', commentId: '7001' } }

  // TikTok's messages: the list says display names only, and the open chat's header, drawn a moment later, links to the person.
  const tiktokInbox = (people: Array<{ name: string, handle?: string | undefined }>, { swallow = '', extra = '' } = {}): Record<string, Fake> => ({
    'https://www.tiktok.com/messages': page(`<div data-e2e="dm-new-conversation-list">${people.map(({ name }, index) => `<div data-e2e="dm-new-conversation-item" data-index="${index}"><div data-e2e="dm-new-conversation-avatar"><img alt=""></div>
        <div><p data-e2e="dm-new-conversation-nickname">${name}</p><div><span>Siete aperti?</span><span>3h</span></div></div>${index ? '' : '<span data-e2e="dm-new-conversation-unread">1</span>'}</div>`).join('')}</div><div id="chat"></div>`, `
      const people = ${JSON.stringify(people)}
      const bubble = (text, mine) => '<div data-e2e="dm-new-chat-item" style="display:flex;width:600px;justify-content:' + (mine ? 'flex-end' : 'flex-start') + '"><div data-e2e="dm-new-message-text" style="white-space:pre-wrap">' + text + '</div></div>'
      for (const row of document.querySelectorAll('[data-e2e=dm-new-conversation-item]')) row.onclick = () => setTimeout(() => {
        const { name, handle } = people[row.dataset.index]
        window.opened = (window.opened ?? '') + name + ';'
        const title = '<div><p data-e2e="dm-new-chat-nickname">' + name + '</p>' + (handle ? '<p>@' + handle + '</p>' : '') + '</div>'
        document.querySelector('#chat').innerHTML = '<div data-e2e="dm-new-chatbox"><div>' + (handle ? '<a href="/@' + handle + '"><img alt=""></a><a href="/@' + handle + '">' + title + '</a>' : title) + '</div><div data-e2e="dm-new-message-list">' + bubble('Siete aperti?') + bubble('Sì, fino alle 19.', true) + '</div>'
          + '<div data-e2e="dm-new-input-editor"><div contenteditable="true"></div></div></div>${extra}'
        ${sendOnEnter}
        // The send button is there only while there is something to send.
        const editor = document.querySelector('[data-e2e=dm-new-input-editor] [contenteditable]')
        editor.oninput = () => {
          document.querySelector('[data-e2e=dm-new-send-btn]')?.remove()
          if (!editor.innerText.trim()) return
          editor.parentElement.insertAdjacentHTML('afterend', '<div data-e2e="dm-new-send-btn" role="button">Invia</div>')
          document.querySelector('[data-e2e=dm-new-send-btn]').onclick = () => {
            window.sent = editor.innerText; window.to = handle
            const list = document.querySelector('[data-e2e=dm-new-message-list]')
            ${swallow || `list.insertAdjacentHTML('beforeend', bubble('', true)); list.lastElementChild.firstElementChild.innerText = editor.innerText`}
            editor.innerText = ''
          }
        }
      }, 700)`),
  })
  const listedIds = async (platform: BrowserPlatform, fakes: Record<string, Fake>) =>
    ((await run(platform, fakes, 'read_conversations', { request: {} })).outcome as { result: { conversations: Array<{ id: string }> } }).result.conversations.map(one => one.id)

  // X: the page draws posts, and its data says which answers which.
  const xPost = 'https://x.com/bottega/status/1850000000000000001'
  const tweet = (handle: string, id: string, text: string) => `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${handle}"><span>${handle}</span></a></div>
    <a href="/${handle}/status/${id}"><time datetime="2026-12-01T10:00:00.000Z">1 dic</time></a><div data-testid="tweetText">${text}</div><button data-testid="reply">r</button></article>`
  const xData = (handle: string, id: string, text: string, to: string | null, replies = 0) => ({ tweet_results: { result: { rest_id: id,
    core: { user_results: { result: { core: { screen_name: handle, name: handle } } } },
    legacy: { full_text: to ? `@bottega ${text}` : text, display_text_range: [to ? 9 : 0, Array.from(text).length + (to ? 9 : 0)], created_at: 'Tue Dec 01 10:00:00 +0000 2026',
      favorite_count: 3, reply_count: replies, ...(to ? { in_reply_to_status_id_str: to } : {}) } } } })
  const xFocal = (replies = 1) => ({ entryId: 'tweet-1850000000000000001', content: { itemContent: xData('bottega', '1850000000000000001', 'Siamo aperti', null, replies) } })
  const xThread = (...items: unknown[]) => ({ entryId: 'conversationthread-1', content: { items: items.map(itemContent => ({ item: { itemContent } })) } })
  const xDetail = (...entries: unknown[]): Fake => ({ json: { data: { threaded_conversation_with_injections_v2: { instructions: [{ type: 'TimelineAddEntries', entries }] } } } })
  const xMario = xThread(xData('mario', '1850000000000000005', 'Anche domenica?', '1850000000000000001'))
  const xLoad = "fetch('/i/api/graphql/q1/TweetDetail?variables=x');"
  // `addressee`: whom the dialog says it answers. `filed`: what the page sends the reply under.
  const xDialog = (addressee = 'mario', filed = '1850000000000000005') => `${xLoad} document.addEventListener('click', e => {
      const b = e.target.closest('[data-testid=reply]')
      if (!b) return
      window.under = b.closest('article').querySelector('[data-testid=tweetText]').innerText
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><div>Replying to <a>@${addressee}</a></div><div data-testid="tweetTextarea_0" contenteditable="true"></div><button data-testid="tweetButton">Rispondi</button></div>')
      ${sendOnEnter}
      document.querySelector('[data-testid=tweetButton]').onclick = async () => { window.sent = document.querySelector('[contenteditable]').innerText
        try { await fetch('/i/api/graphql/q2/CreateTweet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variables: { tweet_text: window.sent, reply: { in_reply_to_tweet_id: '${filed}', exclude_reply_user_ids: [] } } }) }) }
        catch { window.failed = true; return }
        document.querySelector('[role=dialog]').remove()
        document.body.insertAdjacentHTML('beforeend', '<div data-testid="toast"><a href="/bottega/status/1850000000000000008">Vedi</a></div>') } })`
  const xPage = (script = xDialog(), extra = ''): Record<string, Fake> => ({
    [xPost]: page(tweet('bottega', '1850000000000000001', 'Siamo aperti') + tweet('mario', '1850000000000000005', 'Anche domenica?') + extra, script),
    'https://x.com/i/api/graphql/q1/TweetDetail': xDetail(xFocal(), xMario),
    'https://x.com/i/api/graphql/q2/CreateTweet': { json: { data: { create_tweet: { tweet_results: xData('bottega', '1850000000000000008', reply, '1850000000000000005').tweet_results } } } },
  })
  const toMario = { ...answer, request: { postId: '1850000000000000001', commentId: '1850000000000000005' } }

  // Threads: replies in the page's data under the post's number; on the screen a related thread looks the same.
  const threadBlock = (handle: string, code: string, text: string) => `<div data-pressable-container="true"><a href="/@${handle}">${handle}</a><a href="/@${handle}/post/${code}"><time datetime="2026-12-01T10:00:00.000Z">1 g</time></a>
    <div><span dir="auto">${text}</span></div><div role="button" tabindex="0" class="like"><svg title="Mi piace" width="16" height="16"></svg></div><div role="button" tabindex="0" class="reply"><svg title="Commenta" width="16" height="16"></svg></div></div>`
  const threadNode = (handle: string, code: string, text: string) => ({ node: { code, pk: mediaNumber(code), id: `${mediaNumber(code)}_1`, user: { username: handle, full_name: handle }, caption: { text }, taken_at: 1_766_000_000, like_count: 1,
    text_post_app_info: { is_reply: true, direct_reply_count: 0 } } })
  const threadsUrl = 'https://www.threads.com/@bottega/post/DQpost'
  const threadsData = (replies: unknown[][], count = replies.length) => `<script type="application/json" data-sjs>${JSON.stringify({ require: [['x', { result: { data: { media: { id: `${mediaNumber('DQpost')}_1`, pk: mediaNumber('DQpost'), code: 'DQpost',
    text_post_app_info: { direct_reply_count: count, direct_replies: { edges: replies.map(edges => ({ node: { posts: { edges } } })) } } }, related: { edges: [threadNode('eve', 'DQeve', 'Altro thread')] } } } }]] })}</script>`
  const threadsPage = ({ filed = 'DQmario' } = {}): Record<string, Fake> => ({
    [threadsUrl]: page(threadBlock('bottega', 'DQpost', 'Siamo aperti') + threadBlock('mario', 'DQmario', 'A che ora chiudete?') + threadBlock('carlo', 'DQcarlo', 'Alle 19') + '<h2>Thread correlati</h2>' + threadBlock('eve', 'DQeve', 'Altro thread')
      + threadsData([[threadNode('mario', 'DQmario', 'A che ora chiudete?'), threadNode('carlo', 'DQcarlo', 'Alle 19')]]), `
      for (const b of document.querySelectorAll('.reply')) b.onclick = () => {
        const block = b.closest('[data-pressable-container]')
        window.under = block.querySelector('span[dir=auto]').innerText
        document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><a href="/@mario">mario</a><span>' + window.under + '</span><div contenteditable="true"></div><div role="button" id="post">Pubblica</div></div>')
        ${sendOnEnter}
        document.querySelector('#post').onclick = async () => { window.sent = document.querySelector('[contenteditable]').innerText
          try { await fetch('/api/v1/media/configure_text_only_post/', { method: 'POST', body: new URLSearchParams({ caption: window.sent, text_post_app_info: JSON.stringify({ reply_id: '${mediaNumber(filed)}_1' }) }) }) }
          catch { window.failed = true; return }
          document.querySelector('[role=dialog]').remove() }
      }`),
    'https://www.threads.com/api/v1/media/configure_text_only_post/': { json: { media: threadNode('bottega', 'DQmine', reply).node, status: 'ok' } },
  })
  const onThreads = { ...answer, request: { postId: 'DQpost', commentId: 'DQmario' } }

  // Pinterest: comments without an ID on the page, replies nested in the comment they answer.
  // `box`: a box opens under the comment, or the one box of the Pin says whom it answers, or nothing happens.
  const pinUrl = 'https://www.pinterest.com/pin/987654321/'
  const pinComment = (id: string, username: string, text: string) => ({ type: 'aggregatedcomment', id, text, created_at: 'Tue, 01 Dec 2026 10:00:00 +0000', user: { id: '1', username, first_name: 'Mario', full_name: 'Mario Rossi' }, comment_count: 0, reaction_counts: { 1: 2 } })
  const pinComposer = (label: string) => `<div data-test-id="inline-comment-composer-container"><div data-test-id="comment-editor-container"><div data-test-id="editor-with-mentions"><div contenteditable="true" role="textbox" aria-label="${label}"></div></div></div><button data-test-id="comment-composer-post-button">✓</button></div>`
  const pinPage = ({ comments = [pinComment('5001', 'mario_r', 'Bellissimo, dove si compra?')], box = 'inline' as 'inline' | 'single' | 'none', filed = '5001' } = {}): Record<string, Fake> => ({
    [pinUrl]: page(`<div data-test-id="closeup-body"><div data-test-id="aggregated-comment-list"></div><div id="pin">${pinComposer('Aggiungi un commento')}</div></div>`, `
      const wire = () => { for (const box of document.querySelectorAll('[data-test-id=inline-comment-composer-container]')) box.querySelector('button').onclick = async () => {
        window.sent = box.querySelector('[contenteditable]').innerText
        const reply = window.answering
        try { await fetch('/resource/AggregatedComment' + (reply ? 'Reply' : '') + 'Resource/create/', { method: 'POST', body: new URLSearchParams({ source_url: '/pin/987654321/', data: JSON.stringify({ options: { objectId: reply ? '${filed}' : '987654321', pinId: '987654321', text: window.sent }, context: {} }) }) }) }
        catch { window.failed = true; return }
        box.querySelector('[contenteditable]').innerText = '' }
        ${sendOnEnter} }
      wire()
      fetch('/resource/UnifiedCommentsResource/get/?data=' + encodeURIComponent('{"options":{"aggregated_pin_id":"1"}}')).then(r => r.json()).then(body => {
        document.querySelector('[data-test-id=aggregated-comment-list]').innerHTML = body.resource_response.data.map(c => '<div data-test-id="commentThread-comment" role="group"><div data-test-id="comment-avatar-container"><a href="/' + c.user.username + '/">M</a></div><div><span><a href="/' + c.user.username + '/">' + c.user.username + '</a> <span>' + c.text + '</span></span></div><div data-test-id="comment-reply-button-container"><button>Rispondi</button></div></div>').join('')
        for (const comment of document.querySelectorAll('[data-test-id=commentThread-comment]')) comment.querySelector('[data-test-id=comment-reply-button-container] button').onclick = () => {
          if ('${box}' === 'none') return
          window.answering = true
          if ('${box}' === 'single') { document.querySelector('#pin [contenteditable]').setAttribute('aria-label', 'Rispondi a ' + comment.querySelector('a').getAttribute('href').replaceAll('/', '')); return }
          comment.insertAdjacentHTML('beforeend', ${JSON.stringify(pinComposer('Rispondi'))}); wire()
        }
      })`),
    'https://www.pinterest.com/resource/UnifiedCommentsResource/get/': { json: { resource_response: { data: comments } } },
    'https://www.pinterest.com/resource/AggregatedCommentReplyResource/create/': { json: { resource_response: { data: pinComment('5002', 'bottega', reply) } } },
    'https://www.pinterest.com/resource/AggregatedCommentResource/create/': { json: { resource_response: { data: pinComment('5002', 'bottega', reply) } } },
  })
  const onPin = { ...answer, request: { postId: '987654321', commentId: '5001' } }

  describe('TikTok', () => {
    it('reads comments from the data the page loads', async () => {
      const done = await run('tiktok', tiktokPage(), 'read_comments', { request: { postId: '7560000000000000001' } })
      expect(done.outcome).toEqual({ result: { kind: 'comments', comments: [{ id: '7001', parentId: null, authorName: 'Mario', authorHandle: 'mario', text: 'Quanto costa?',
        at: new Date(1_766_000_000_000).toISOString(), likes: 2, fromAccount: false }] } })
    })

    it('answers under the comment, in the comment\'s own box', async () => {
      const done = await run('tiktok', tiktokPage(), 'reply_comment', onTikTok)
      await sent(done, { externalId: '7002' })
      expect(await done.read('topLevel')).toBeUndefined()
    })

    it('does not send when the comment is gone', async () => {
      const done = await run('tiktok', tiktokPage(), 'reply_comment', { ...answer, request: { postId: '7560000000000000001', commentId: '6999' } })
      expect(done).toMatchObject({ code: 'comment_not_found', visible: false })
    })

    const inbox = tiktokInbox([{ name: 'Mario', handle: 'mario' }, { name: 'Gruppo' }, { name: 'Anna', handle: 'anna.b' }])

    it('lists conversations by the person their header links to, reads one and answers it', { timeout: 60_000 }, async () => {
      const listed = await run('tiktok', inbox, 'read_conversations', { request: {} })
      // The group links to nobody: it is listed, and never answered.
      expect(listed.outcome).toMatchObject({ result: { kind: 'conversations', conversations: [
        { id: 'mario', name: 'Mario', username: 'mario', preview: 'Siete aperti?', unread: true },
        { id: expect.stringMatching(/^h_/), name: 'Gruppo', username: null }, { id: 'anna.b', name: 'Anna', username: 'anna.b', unread: false }] } })
      const read = await run('tiktok', inbox, 'read_messages', { request: { conversationId: 'mario' } })
      expect(read.outcome).toEqual({ result: { kind: 'messages', messages: [
        { id: null, fromAccount: false, text: 'Siete aperti?', at: null, attachments: [] },
        { id: null, fromAccount: true, text: 'Sì, fino alle 19.', at: null, attachments: [] },
      ] } })
      const done = await run('tiktok', inbox, 'send_message', { ...answer, request: { conversationId: 'anna.b' } })
      await sent(done, { externalId: 'sent:attempt-1' })
      expect(await done.read('to')).toBe('anna.b')
    })

    it('leaves out conversations it does not open rather than give them another ID', { timeout: 90_000 }, async () => {
      const many = tiktokInbox(Array.from({ length: 11 }, (_, index) => ({ name: `Cliente ${index}`, handle: index === 1 ? undefined : `cliente${index}` })))
      const ids = await listedIds('tiktok', many)
      expect(ids).toHaveLength(10)
      expect(ids.filter(id => id.startsWith('h_'))).toHaveLength(1)
      expect(ids).not.toContain('cliente10')
    })

    it('reads an empty inbox that says so in its own words', async () => {
      const empty = await run('tiktok', { 'https://www.tiktok.com/messages': page('<p>Le tue chat si troveranno qui</p>') }, 'read_conversations', { request: {} })
      expect(empty.outcome).toEqual({ result: { kind: 'conversations', conversations: [] } })
    })

    it('sends nothing to a conversation it cannot find', async () => {
      const done = await run('tiktok', inbox, 'send_message', { ...answer, request: { conversationId: 'h_00000000000000000000000000000000' } })
      expect(done).toMatchObject({ code: 'target_unconfirmed', visible: false })
    })

    it('leaves a check to a person and a lost session to a sign-in', async () => {
      const checked = await run('tiktok', { 'https://www.tiktok.com/messages': page('<h1>Security verification</h1>') }, 'read_conversations', { request: {} })
      expect(checked).toMatchObject({ code: 'challenge', visible: false })
      const out = await run('tiktok', inbox, 'send_message', { ...answer, request: { conversationId: 'mario' } }, false)
      expect(out).toMatchObject({ code: 'signed_out', visible: false })
      const limited = await run('tiktok', { 'https://www.tiktok.com/messages': { status: 429, html: 'slow down' } }, 'read_conversations', { request: {} })
      expect(limited).toMatchObject({ code: 'rate_limited' })
    })
  })

  describe('X', () => {
    it('reads replies to the post, not the post', async () => {
      const done = await run('x', xPage(), 'read_comments', { request: { postId: '1850000000000000001' } })
      expect(done.outcome).toEqual({ result: { kind: 'comments', comments: [{ id: '1850000000000000005', parentId: null, authorName: 'mario', authorHandle: 'mario', text: 'Anche domenica?',
        at: '2026-12-01T10:00:00.000Z', likes: 3, fromAccount: false }] } })
    })

    it('answers the reply and takes the new ID from the site\'s answer', async () => {
      const done = await run('x', xPage(), 'reply_comment', toMario)
      await sent(done, { externalId: '1850000000000000008', url: 'https://x.com/bottega/status/1850000000000000008' })
      expect(await done.read('under')).toBe('Anche domenica?')
    })

    it('has no direct messages', () => {
      expect(Object.keys(withSocial('x', { login: unused as Script, publish_post: unused as Script }, {} as Profiles)).sort())
        .toEqual(['login', 'publish_post', 'read_activity', 'read_comments', 'reply_comment'])
    })
  })

  describe('LinkedIn', () => {
    const post = 'urn:li:activity:7390000000000000000'
    const comment = (id: string, who: string, name: string, text: string, children = '') => `<article class="comments-comment-entity" data-id="urn:li:comment:(activity:7390000000000000000,${id})">
      <a class="comments-comment-meta__description-container" href="https://www.linkedin.com/in/${who}/"><span class="comments-comment-meta__description-title">${name}</span></a>
      <span class="comments-comment-item__main-content">${text}</span><button class="comments-comment-social-bar__reply-action-button">Rispondi</button>${children}</article>`
    const feed = (avatar: string) => page(`<div class="feed-shared-update-v2" data-urn="${post}">
      <div class="comments-comment-box"><div contenteditable="true"></div></div>${comment('1', 'mario', 'Mario Rossi', 'Fate consegne?', comment('2', 'anna', 'Anna', 'Seguo'))}</div>`, `
      document.querySelector('.comments-comment-social-bar__reply-action-button').onclick = (e) => {
        e.target.insertAdjacentHTML('afterend', '<div class="comments-comment-box"><img alt="Foto di ${avatar}"><div contenteditable="true"></div><button class="comments-comment-box__submit-button">Rispondi</button></div>')
        const box = e.target.nextElementSibling
        ${sendOnEnter}
        box.querySelector('button').onclick = () => { window.sent = box.querySelector('[contenteditable]').innerText
          box.insertAdjacentHTML('beforebegin', '<article class="comments-comment-entity" data-id="urn:li:comment:(activity:7390000000000000000,9)"><a class="comments-comment-meta__description-container" href="/in/bottega/">'
            + '<span class="comments-comment-meta__description-title">Bottega Srl</span></a><span class="comments-comment-item__main-content"></span></article>')
          box.previousElementSibling.querySelector('.comments-comment-item__main-content').innerText = window.sent; box.remove() }
      }`)
    const profile = { [`https://www.linkedin.com/feed/update/${post}/`]: feed('Luca') }
    const admin = page('<h1>Bottega Srl</h1>')
    const asPage = { target: { kind: 'linkedin_page' as const, externalId: '4242' }, ...answer, request: { postId: post, commentId: 'urn:li:comment:activity:7390000000000000000:1' } }

    it('reads comments and their replies', async () => {
      const done = await run('linkedin', profile, 'read_comments', { request: { postId: post } })
      expect(done.outcome).toMatchObject({ result: { comments: [
        { id: 'urn:li:comment:activity:7390000000000000000:1', parentId: null, authorName: 'Mario Rossi', authorHandle: 'mario', text: 'Fate consegne?', fromAccount: false },
        { id: 'urn:li:comment:activity:7390000000000000000:2', parentId: 'urn:li:comment:activity:7390000000000000000:1', authorHandle: 'anna', text: 'Seguo' },
      ] } })
    })

    it('answers as the member', async () => {
      const done = await run('linkedin', profile, 'reply_comment', { ...answer, request: asPage.request })
      await sent(done, { externalId: 'urn:li:comment:activity:7390000000000000000:9' })
    })

    it('answers as a Page only when the reply box shows the Page', async () => {
      const url = `https://www.linkedin.com/feed/update/${post}/?actorCompanyId=4242`
      const pages = (avatar: string) => ({ [url]: feed(avatar), 'https://www.linkedin.com/company/4242/admin/': admin })
      const person = await run('linkedin', pages('Luca'), 'reply_comment', asPage)
      expect(person).toMatchObject({ code: 'identity_unconfirmed', visible: false })
      expect(await person.read('sent')).toBeUndefined()
      await sent(await run('linkedin', pages('Bottega Srl'), 'reply_comment', asPage), { externalId: 'urn:li:comment:activity:7390000000000000000:9' })
    })

    const thread = 'https://www.linkedin.com/messaging/thread/2-abc/'
    const list = `<div class="msg-conversations-container"><ul><li class="msg-conversation-listitem"><a href="/messaging/thread/2-abc/">
      <h3 class="msg-conversation-listitem__participant-names">Mario Rossi</h3></a><p class="msg-conversation-card__message-snippet">Buongiorno</p><time>10:30</time></li></ul></div>`
    const messaging: Record<string, Fake> = {
      'https://www.linkedin.com/messaging/': page(list),
      [thread]: page(`${list}<ul class="msg-s-message-list"><li class="msg-s-message-list__event"><div class="msg-s-event-listitem msg-s-event-listitem--other" data-event-urn="urn:li:msg:1"><p class="msg-s-event-listitem__body">Buongiorno</p></div></li></ul>
        <div class="msg-form__contenteditable" contenteditable="true"></div><button class="msg-form__send-button">Invia</button>`, `${sendOnEnter}
        document.querySelector('button').onclick = () => { const box = document.querySelector('[contenteditable]'); window.sent = box.innerText
          document.querySelector('.msg-s-message-list').insertAdjacentHTML('beforeend', '<li class="msg-s-message-list__event"><div class="msg-s-event-listitem" data-event-urn="urn:li:msg:2"><p class="msg-s-event-listitem__body"></p></div></li>')
          document.querySelector('li:last-child .msg-s-event-listitem__body').innerText = box.innerText; box.innerText = '' }`),
    }

    it('reads and answers a message', async () => {
      const listed = await run('linkedin', messaging, 'read_conversations', { request: {} })
      expect(listed.outcome).toMatchObject({ result: { conversations: [{ id: '2-abc', name: 'Mario Rossi', preview: 'Buongiorno', unread: false }] } })
      const read = await run('linkedin', messaging, 'read_messages', { request: { conversationId: '2-abc' } })
      expect(read.outcome).toEqual({ result: { kind: 'messages', messages: [{ id: 'urn:li:msg:1', fromAccount: false, text: 'Buongiorno', at: null, attachments: [] }] } })
      await sent(await run('linkedin', messaging, 'send_message', { ...answer, request: { conversationId: '2-abc' } }), { externalId: 'urn:li:msg:2' })
    })

    it('never turns a Page inbox into the member\'s own', async () => {
      const redirect: Record<string, Fake> = { 'https://www.linkedin.com/company/4242/admin/inbox/': page(list, `history.replaceState(null, '', '/messaging/')`) }
      const done = await run('linkedin', redirect, 'read_conversations', { target: asPage.target, request: {} })
      expect(done).toMatchObject({ code: 'unsupported' })
    })
  })

  describe('Threads', () => {
    const fakes: Record<string, Fake> = {
      'https://www.threads.com/messages': page('<a href="/messages/t/555"><span dir="auto">Mario</span><time datetime="2026-12-01T10:00:00.000Z">1 g</time></a>'),
      'https://www.threads.com/messages/t/555': page(`<div role="row" style="display:flex;width:600px"><div dir="auto">Ciao!</div></div>
        <div role="row" style="display:flex;width:600px;justify-content:flex-end"><div dir="auto">Eccoci</div></div>
        <div role="textbox" contenteditable="true"></div><div role="button" aria-label="Invia">→</div>`, `${sendOnEnter}
        document.querySelector('[role=button]').onclick = () => { const box = document.querySelector('[role=textbox]'); window.sent = box.innerText
          const row = document.createElement('div'); row.setAttribute('role', 'row'); row.style.cssText = 'display:flex;width:600px;justify-content:flex-end'; row.innerHTML = '<div dir="auto"></div>'
          row.firstChild.innerText = box.innerText; box.before(row); box.innerText = '' }`),
    }

    it('reads replies and the answers under them, and answers one', async () => {
      const read = await run('threads', threadsPage(), 'read_comments', { request: { postId: 'DQpost' } })
      expect((read.outcome as { result: { comments: unknown[] } }).result.comments).toEqual([
        { id: 'DQmario', parentId: null, authorHandle: 'mario', authorName: 'mario', text: 'A che ora chiudete?', at: new Date(1_766_000_000_000).toISOString(), likes: 1, fromAccount: false },
        { id: 'DQcarlo', parentId: 'DQmario', authorHandle: 'carlo', authorName: 'carlo', text: 'Alle 19', at: new Date(1_766_000_000_000).toISOString(), likes: 1, fromAccount: false }])
      const done = await run('threads', threadsPage(), 'reply_comment', onThreads)
      await sent(done, { externalId: 'DQmine', url: 'https://www.threads.com/t/DQmine' })
      expect(await done.read('under')).toBe('A che ora chiudete?')
    })

    it('tells the two sides of a chat apart and answers it', async () => {
      const read = await run('threads', fakes, 'read_messages', { request: { conversationId: '555' } })
      expect(read.outcome).toMatchObject({ result: { messages: [{ fromAccount: false, text: 'Ciao!' }, { fromAccount: true, text: 'Eccoci' }] } })
      await sent(await run('threads', fakes, 'send_message', { ...answer, request: { conversationId: '555' } }), { externalId: 'sent:attempt-1' })
    })
  })

  describe('Pinterest', () => {
    it('reads comments from the data the page loads and answers one', async () => {
      const read = await run('pinterest', pinPage(), 'read_comments', { request: { postId: '987654321' } })
      expect(read.outcome).toEqual({ result: { kind: 'comments', comments: [{ id: '5001', parentId: null, authorName: 'Mario Rossi', authorHandle: 'mario_r', text: 'Bellissimo, dove si compra?',
        at: '2026-12-01T10:00:00.000Z', likes: 2, fromAccount: false }] } })
      await sent(await run('pinterest', pinPage(), 'reply_comment', onPin), { externalId: '5002' })
      expect((await run('pinterest', pinPage({ comments: [] }), 'read_comments', { request: { postId: '987654321' } })).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
    })

    it('answers in the Pin\'s one box once it names the author', async () => {
      await sent(await run('pinterest', pinPage({ box: 'single' }), 'reply_comment', onPin), { externalId: '5002' })
    })

    it('reads conversations by their address and answers one, where any Enter sends', async () => {
      const row = (id: string, name: string, preview: string) => `<a href="/conversation/${id}/"><div data-test-id="conversation-list-item"><div><svg width="10" height="10"></svg></div><div><div><div><div>${name}</div></div><div><div>3h</div></div></div><div><div>${preview}</div></div></div></div></a>`
      const fakes: Record<string, Fake> = {
        'https://www.pinterest.com/inbox/messages/': page(row('4001', 'Mario', 'Ciao') + row('4002', 'Anna', 'Grazie')),
        'https://www.pinterest.com/conversation/4001/': page(`<div data-test-id="messages-container">
          <div data-test-id="message-item-container" style="display:flex;width:500px"><div style="display:flex"><div><img src="https://i.pinimg.com/75x75_RS/a.jpg" alt=""></div><div><div><div>Ciao</div></div></div></div></div></div>
          <div id="keys"><textarea id="messageDraft"></textarea></div><button data-test-id="send-message-to-conversation">↑</button>`, `
          document.querySelector('#keys').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); window.sentEarly = true } }
          document.querySelector('button').onclick = () => { const box = document.querySelector('textarea'); window.sent = box.value
            document.querySelector('[data-test-id=messages-container]').insertAdjacentHTML('beforeend', '<div data-test-id="message-item-container" style="display:flex;width:500px"><div style="flex-grow:1"></div><div><div><div style="white-space:pre-wrap"></div></div></div></div>')
            document.querySelector('[data-test-id=message-item-container]:last-child > div:last-child > div > div').innerText = box.value; box.value = '' }`),
      }
      const listed = await run('pinterest', fakes, 'read_conversations', { request: {} })
      expect(listed.outcome).toMatchObject({ result: { conversations: [{ id: '4001', name: 'Mario', preview: 'Ciao' }, { id: '4002', name: 'Anna', preview: 'Grazie' }] } })
      const read = await run('pinterest', fakes, 'read_messages', { request: { conversationId: '4001' } })
      expect(read.outcome).toEqual({ result: { kind: 'messages', messages: [{ id: null, fromAccount: false, text: 'Ciao', at: null, attachments: [] }] } })
      await sent(await run('pinterest', fakes, 'send_message', { ...answer, request: { conversationId: '4001' } }), { externalId: 'sent:attempt-1' })
      expect((await run('pinterest', { 'https://www.pinterest.com/inbox/messages/': page('<h2>Avvia una conversazione</h2>') }, 'read_conversations', { request: {} })).outcome)
        .toEqual({ result: { kind: 'conversations', conversations: [] } })
    })
  })

  describe('Reddit', () => {
    const comment = (id: string, author: string, text: string, children = '') => `<shreddit-comment thingid="${id}" author="${author}" score="3"><div slot="comment">${text}</div>
      <faceplate-timeago ts="2026-12-01T10:00:00.000Z"></faceplate-timeago><button>Reply</button>${children}</shreddit-comment>`
    const post: Record<string, Fake> = {
      'https://www.reddit.com/comments/1abc2de/': page(`<shreddit-post comment-count="2"></shreddit-post>${comment('t1_aaa', 'mario', 'Consegnate?', comment('t1_bbb', 'anna', 'Anch\'io'))}`, `
        const button = document.querySelector('shreddit-comment button')
        button.onclick = () => { const item = button.parentElement
          button.insertAdjacentHTML('afterend', '<div class="composer"><div contenteditable="true"></div><button slot="submit-button">Comment</button></div>')
          ${sendOnEnter}
          const box = item.querySelector('.composer')
          box.querySelector('button').onclick = () => { window.sent = box.querySelector('[contenteditable]').innerText; box.remove()
            item.insertAdjacentHTML('beforeend', '<shreddit-comment thingid="t1_ccc" author="bottega"><div slot="comment"></div></shreddit-comment>')
            item.querySelector('[thingid=t1_ccc] [slot=comment]').innerText = window.sent }
        }`),
    }

    it('reads the comment tree and answers a comment', async () => {
      const read = await run('reddit', post, 'read_comments', { request: { postId: 't3_1abc2de' } })
      expect(read.outcome).toMatchObject({ result: { comments: [
        { id: 't1_aaa', parentId: null, authorHandle: 'mario', text: 'Consegnate?', likes: 3, at: '2026-12-01T10:00:00.000Z' },
        { id: 't1_bbb', parentId: 't1_aaa', authorHandle: 'anna' },
      ] } })
      const done = await run('reddit', post, 'reply_comment', { ...answer, request: { postId: 't3_1abc2de', commentId: 't1_aaa' } })
      await sent(done, { externalId: 't1_ccc', url: 'https://www.reddit.com/comments/1abc2de/comment/ccc/' })
    })

    // Chat is built from web components: everything below lives in shadow roots.
    const shadow = (html: string) => `const host = document.querySelector('#host'); const root = host.attachShadow({ mode: 'open' }); root.innerHTML = ${JSON.stringify(html)}`
    const room = 'https://www.reddit.com/chat/room/!abc:reddit.com'
    const chat: Record<string, Fake> = {
      'https://www.reddit.com/chat/': page('<div id="host"></div>', shadow('<rs-rooms-nav><rs-rooms-nav-room><a href="/room/!abc%3Areddit.com"><span class="room-name">mario</span></a><span class="last-message">Ciao</span></rs-rooms-nav-room></rs-rooms-nav>')),
      [room]: page('<div id="host"></div>', `${shadow(`<rs-timeline-event data-id="$1"><span class="user-name">mario</span><div class="room-message-text">Ciao</div></rs-timeline-event>
          <rs-timeline-event data-id="$2"><div class="room-message-text">Ci siete?</div></rs-timeline-event>
          <rs-message-composer><textarea></textarea><button type="submit">Send</button></rs-message-composer>`)}
        const box = root.querySelector('textarea')
        box.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.sentEarly = true } })
        root.querySelector('button').onclick = () => { window.sent = box.value
          const event = document.createElement('rs-timeline-event'); event.dataset.id = '$3'; event.innerHTML = '<span class="user-name">bottega</span><div class="room-message-text"></div>'
          event.querySelector('div').textContent = box.value; root.querySelector('rs-message-composer').before(event); box.value = '' }`),
    }

    it('reads chat through shadow roots, naming each run\'s author, and answers', async () => {
      const listed = await run('reddit', chat, 'read_conversations', { request: {} })
      expect(listed.outcome).toMatchObject({ result: { conversations: [{ id: 'abc:reddit.com', name: 'mario', preview: 'Ciao' }] } })
      const read = await run('reddit', chat, 'read_messages', { request: { conversationId: 'abc:reddit.com' } })
      expect(read.outcome).toMatchObject({ result: { messages: [{ fromAccount: false, text: 'Ciao' }, { fromAccount: false, text: 'Ci siete?' }] } })
      // Matrix event IDs carry a `$`, which no ID may: they are kept as a stable digest.
      expect((read.outcome as { result: { messages: Array<{ id: string }> } }).result.messages[0]!.id).toMatch(/^h_/)
      const done = await run('reddit', chat, 'send_message', { ...answer, request: { conversationId: 'abc:reddit.com' } })
      expect(done.code).toBeUndefined()
      expect(done.visible).toBe(true)
      expect(await done.read('sent')).toBe(reply)
    })
  })

  describe('newer markup', () => {
    it('answers a LinkedIn comment known only by its URN, in the box that opened on it', { timeout: 60_000 }, async () => {
      const post = 'urn:li:activity:7390000000000000000'
      const comment = (id: string, who: string, text: string) => `<article class="_a1b2" data-id="urn:li:comment:(activity:7390000000000000000,${id})"><a href="/in/${who}/"><span aria-hidden="true">${who}</span></a>
        <span class="comments-comment-item__main-content">${text}</span><button aria-label="Rispondi al commento di ${who}">Rispondi</button></article>`
      const html = page(`<div role="article" data-urn="${post}"><form><div contenteditable="true" role="textbox"></div><button type="submit">Pubblica</button></form>
        <div>${comment('1', 'mario', 'Fate consegne?')}${comment('2', 'anna', 'Seguo')}</div></div>`, `
        document.querySelector('form button').onclick = (e) => { e.preventDefault(); window.topLevel = true }
        for (const item of document.querySelectorAll('article')) item.querySelector('button').onclick = () => {
          window.under = item.dataset.id
          item.insertAdjacentHTML('beforeend', '<form><div contenteditable="true" role="textbox"></div><button type="submit">Rispondi</button></form>')
          const box = item.querySelector('form')
          ${sendOnEnter}
          box.querySelector('button').onclick = (e) => { e.preventDefault(); window.sent = box.querySelector('[contenteditable]').innerText
            box.outerHTML = '<article data-id="urn:li:comment:(activity:7390000000000000000,9)"><a href="/in/bottega/"><span aria-hidden="true">Bottega</span></a><span class="comments-comment-item__main-content"></span></article>'
            item.querySelector(':scope article .comments-comment-item__main-content').innerText = window.sent }
        }`)
      const pages = { [`https://www.linkedin.com/feed/update/${post}/`]: html }
      const read = await run('linkedin', pages, 'read_comments', { request: { postId: post } })
      expect(read.outcome).toMatchObject({ result: { comments: [{ authorName: 'mario', authorHandle: 'mario', text: 'Fate consegne?' }, { authorName: 'anna' }] } })
      const done = await run('linkedin', pages, 'reply_comment', { ...answer, request: { postId: post, commentId: 'urn:li:comment:activity:7390000000000000000:1' } })
      await sent(done, { externalId: 'urn:li:comment:activity:7390000000000000000:9' })
      expect(await done.read('under')).toBe('urn:li:comment:(activity:7390000000000000000,1)')
      expect(await done.read('topLevel')).toBeUndefined()
    })

    it('answers a LinkedIn comment where replies stand beside it and each comment is three nested elements', { timeout: 120_000 }, async () => {
      const post = 'urn:li:activity:7390000000000000000'
      const comment = (id: string, who: string, text: string) => {
        const key = `componentkey="replaceableComment_urn:li:comment:(urn:li:activity:7390000000000000000,${id})"`
        return `<div ${key}><div ${key}><div ${key}><a href="/in/${who}/"><span aria-hidden="true">${who}</span></a>
          <p><span data-testid="expandable-text-box">${text}</span></p><button aria-label="Reply to ${who}'s comment">Reply</button></div></div></div>`
      }
      // `late`: what shows up is this older reply of the same words.
      const html = (late?: string) => page(`<main><div componentkey="expandedXFeedType_FEED_DETAIL"><span data-testid="expandable-text-box">Il post</span></div>
        <form><div contenteditable="true" role="textbox"></div><button type="submit">Comment</button></form>
        <div data-testid="x-commentList-FeedType_FEED_DETAIL">${comment('1', 'mario', 'Fate consegne?')}${comment('2', 'anna', 'Seguo')}</div></main>`, `
        const answers = ${JSON.stringify(comment(late ?? 'NEW', 'bottega', 'TESTO'))}.replaceAll('NEW', String(BigInt(Date.now()) << 22n))
        document.querySelector('form button').onclick = (e) => { e.preventDefault(); window.topLevel = true }
        for (const button of document.querySelectorAll('[aria-label^=Reply]')) button.onclick = () => {
          const item = button.closest('[componentkey]').parentElement.parentElement
          window.under = item.querySelector('a').innerText
          button.insertAdjacentHTML('afterend', '<form><div contenteditable="true" role="textbox"></div><button type="submit">Reply</button></form>')
          const box = button.nextElementSibling
          ${sendOnEnter}
          box.querySelector('button').onclick = (e) => { e.preventDefault(); window.sent = box.querySelector('[contenteditable]').innerText
            box.outerHTML = ''
            item.insertAdjacentHTML('afterend', answers)
            item.nextElementSibling.querySelector('[data-testid]').innerText = window.sent }
        }`)
      const pages = (late?: string) => ({ [`https://www.linkedin.com/feed/update/${post}/`]: html(late) })
      const read = await run('linkedin', pages(), 'read_comments', { request: { postId: post } })
      expect((read.outcome as { result: { comments: unknown[] } }).result.comments).toMatchObject([
        { id: 'urn:li:comment:activity:7390000000000000000:1', authorHandle: 'mario', authorName: 'mario', text: 'Fate consegne?' },
        { id: 'urn:li:comment:activity:7390000000000000000:2', authorHandle: 'anna', text: 'Seguo' }])
      const done = await run('linkedin', pages(), 'reply_comment', { ...answer, request: { postId: post, commentId: 'urn:li:comment:activity:7390000000000000000:1' } })
      await sent(done, { externalId: expect.stringMatching(/^urn:li:comment:activity:7390000000000000000:\d{19}$/) as unknown as string })
      expect(await done.read('under')).toBe('mario')
      expect(await done.read('topLevel')).toBeUndefined()
      expect(await run('linkedin', pages('7390000000000000001'), 'reply_comment', { ...answer, request: { postId: post, commentId: 'urn:li:comment:activity:7390000000000000000:1' } }))
        .toMatchObject({ code: 'no_confirmation', visible: true })
    })

    // The inbox opens with its newest conversation. `late`: the title follows the address after a while.
    const linkless = (people: Array<{ name: string, thread: string }>, { late = 0, stuck = '' } = {}) => ({
      'https://www.linkedin.com/messaging/': page(`<div class="msg__list-detail"><ul>${people.map(one => `<li class="msg-conversation-listitem"><div><h3>${one.name}</h3><p class="msg-conversation-card__message-snippet-body message-snippet">Ciao</p></div></li>`).join('')}</ul>
        <div class="msg-thread"><h2></h2></div></div>`, `
        const people = ${JSON.stringify(people)}
        const show = (one, wait) => { if (one.name !== ${JSON.stringify(stuck)}) history.replaceState(null, '', '/messaging/thread/' + one.thread + '/'); setTimeout(() => { document.querySelector('h2').innerText = one.name }, wait) }
        show(people[0], 0)
        document.querySelectorAll('li').forEach((item, index) => { item.onclick = () => show(people[index], ${late}) })`),
    })

    it('learns LinkedIn conversations from their address when the list has no links', { timeout: 60_000 }, async () => {
      const inbox = linkless([{ name: 'Mario', thread: '2-m==' }, { name: 'Anna', thread: '2-a==' }], { late: 900 })
      const listed = await run('linkedin', inbox, 'read_conversations', { request: {} })
      expect((listed.outcome as { result: { conversations: unknown[] } }).result.conversations).toMatchObject([
        { id: '2-m::', name: 'Mario', preview: 'Ciao' }, { id: '2-a::', name: 'Anna' }])
    })

    it('leaves out a conversation whose address still is the previous one\'s', { timeout: 60_000 }, async () => {
      const inbox = linkless([{ name: 'Mario', thread: '2-m==' }, { name: 'Anna', thread: '2-a==' }], { stuck: 'Anna' })
      const listed = await run('linkedin', inbox, 'read_conversations', { request: {} })
      expect((listed.outcome as { result: { conversations: Array<{ name: string }> } }).result.conversations.map(one => one.name)).toEqual(['Mario'])
    })

    it('knows a Reddit room by its attribute and an author by the label', async () => {
      const inbox = page('<rs-rooms-nav-room room="!abc:reddit.com"><a href="#"><span class="room-name">mario</span></a></rs-rooms-nav-room>')
      const listed = await run('reddit', { 'https://www.reddit.com/chat/': inbox }, 'read_conversations', { request: {} })
      expect(listed.outcome).toMatchObject({ result: { conversations: [{ id: 'abc:reddit.com', name: 'mario' }] } })
      const event = (id: string, who: string, text: string) => `<rs-timeline-event data-id="$${id}"><div class="room-message" aria-label="${who} said ${text}"><div class="room-message-text">${text}</div></div></rs-timeline-event>`
      const room = page(`${event('1', 'mario', 'Ciao')}${event('2', 'bottega', 'Eccoci')}<rs-message-composer><textarea></textarea></rs-message-composer>`)
      const read = await run('reddit', { 'https://www.reddit.com/chat/room/!abc:reddit.com': room }, 'read_messages', { request: { conversationId: 'abc:reddit.com' } })
      expect(read.outcome).toMatchObject({ result: { messages: [{ fromAccount: false, text: 'Ciao' }, { fromAccount: true, text: 'Eccoci' }] } })
    })
  })

  // Each of these put an answer on the wrong thing, reported one that was never
  // made, or read what was not there, before the checks they hold in place.
  describe('certainty of the target', () => {
    const slow = { timeout: 90_000 }
    const nothingSent = async (done: Awaited<ReturnType<typeof run>>, code: string) => {
      expect(done).toMatchObject({ code, visible: false })
      expect(await done.read('sent')).toBeUndefined()
    }

    it('never types a TikTok reply into the post\'s own box', slow, async () => {
      await nothingSent(await run('tiktok', tiktokPage({ opens: false }), 'reply_comment', onTikTok), 'target_unconfirmed')
    })

    it('does not report a TikTok reply that the site filed as a comment of its own', slow, async () => {
      const done = await run('tiktok', tiktokPage({ parent: '0' }), 'reply_comment', onTikTok)
      expect(done).toMatchObject({ code: 'no_confirmation', visible: true })
    })

    it('takes the TikTok comment by its whole text, and none when two are alike', slow, async () => {
      const longer = tiktokComment('7000', 'Prezzo e orari?')
      const done = await run('tiktok', tiktokPage({ comments: [longer, tiktokComment('7001', 'Prezzo')] }), 'reply_comment', onTikTok)
      expect(done.outcome).toEqual({ externalId: '7002' })
      expect(await done.read('under')).toBe('Prezzo')
      await nothingSent(await run('tiktok', tiktokPage({ comments: [tiktokComment('7001', 'Prezzo'), tiktokComment('7005', 'Prezzo')] }), 'reply_comment', onTikTok), 'target_unconfirmed')
    })

    it('stops a reply the page is about to file under anything else', slow, async () => {
      // The page looks right in every way: only the request it makes says where the reply would go.
      const reached: string[] = []
      const watched = (fakes: Record<string, Fake>, url: string) => ({ ...fakes, get [url]() { reached.push(url); return { json: {} } } })
      for (const [platform, fakes, url, action] of [
        ['tiktok', tiktokPage({ filed: '0' }), 'https://www.tiktok.com/api/comment/publish/', onTikTok],
        ['tiktok', tiktokPage({ filed: '7009' }), 'https://www.tiktok.com/api/comment/publish/', onTikTok],
        ['x', xPage(xDialog('mario', '1850000000000000001')), 'https://x.com/i/api/graphql/q2/CreateTweet', toMario],
        ['threads', threadsPage({ filed: 'DQpost' }), 'https://www.threads.com/api/v1/media/configure_text_only_post/', onThreads],
        ['pinterest', pinPage({ filed: '5009' }), 'https://www.pinterest.com/resource/AggregatedCommentReplyResource/create/', onPin],
      ] as const) {
        const done = await run(platform, watched(fakes, url), 'reply_comment', action)
        expect(done, platform).toMatchObject({ code: 'target_unconfirmed', visible: true })
      }
      expect(reached).toEqual([])
    })

    const urn = 'urn:li:activity:7390000000000000000'
    const liComment = (id: string, text: string, who = 'mario') => `<article class="comments-comment-entity" data-id="urn:li:comment:(activity:7390000000000000000,${id})">
      <a href="/in/${who}/"><span class="comments-comment-meta__description-title">${who}</span></a><span class="comments-comment-item__main-content">${text}</span>
      <button class="comments-comment-social-bar__reply-action-button">Rispondi</button></article>`
    const postBox = `<div class="comments-comment-box" id="own"><div contenteditable="true"></div><button class="comments-comment-box__submit-button">Commenta</button></div>`
    const toLinkedIn = { ...answer, request: { postId: urn, commentId: 'urn:li:comment:activity:7390000000000000000:1' } }
    const linkedin = (script: string): Record<string, Fake> => ({
      [`https://www.linkedin.com/feed/update/${urn}/`]: page(`<div class="feed-shared-update-v2">${postBox}<div id="list">${liComment('1', 'Fate consegne?')}</div></div>`, script),
    })

    it('never types a LinkedIn reply into the post\'s own box', slow, async () => {
      // The reply button opens nothing: the only box is the post's.
      await nothingSent(await run('linkedin', linkedin(`document.querySelector('#own button').onclick = () => { window.sent = document.querySelector('[contenteditable]').innerText
        document.querySelector('#list').insertAdjacentHTML('beforeend', '<article class="comments-comment-entity" data-id="urn:li:comment:(activity:7390000000000000000,9)"><a href="/in/bottega/">b</a><span class="comments-comment-item__main-content"></span></article>')
        document.querySelector('#list article:last-child .comments-comment-item__main-content').innerText = window.sent; document.querySelector('[contenteditable]').innerText = '' }`), 'reply_comment', toLinkedIn), 'target_unconfirmed')
    })

    it('never types a Pinterest reply into the pin\'s own box', slow, async () => {
      await nothingSent(await run('pinterest', pinPage({ box: 'none' }), 'reply_comment', onPin), 'target_unconfirmed')
    })

    it('does not take an older reply that loads late for the one just sent', slow, async () => {
      // The box swallows the reply, and the history brings an old answer with the same words.
      const done = await run('linkedin', linkedin(`document.querySelector('.comments-comment-social-bar__reply-action-button').onclick = e => {
        e.target.insertAdjacentHTML('afterend', '<div class="comments-reply-box"><div contenteditable="true"></div><button class="comments-comment-box__submit-button">Rispondi</button></div>')
        const box = e.target.nextElementSibling
        box.querySelector('button').onclick = () => { window.sent = box.querySelector('[contenteditable]').innerText; box.remove()
          document.querySelector('#list').insertAdjacentHTML('beforeend', '<article class="comments-comment-entity" data-id="urn:li:comment:(activity:7390000000000000000,8)"><a href="/in/bottega/">b</a><span class="comments-comment-item__main-content"></span></article>')
          document.querySelector('#list article:last-child .comments-comment-item__main-content').innerText = window.sent } }`), 'reply_comment', toLinkedIn)
      expect(done).toMatchObject({ code: 'no_confirmation', visible: true })
    })

    it('presses no one else\'s reply button when the timeline shifts', slow, async () => {
      // The article is redrawn as someone else's right after the runner has picked it.
      const shifting = xPage(`${xDialog('carlo')}
        const picked = document.querySelectorAll('article')[1]
        new MutationObserver(() => { if (picked.dataset.oaTarget) picked.querySelector('a:has(time)').setAttribute('href', '/carlo/status/1850000000000000006') }).observe(picked, { attributes: true })`)
      const done = await run('x', shifting, 'reply_comment', toMario)
      await nothingSent(done, 'target_unconfirmed')
      expect(await done.read('under')).toBeUndefined()
    })

    it('sends nothing from a dialog that answers someone else', slow, async () => {
      await nothingSent(await run('x', xPage(xDialog('carlo')), 'reply_comment', toMario), 'target_unconfirmed')
    })

    it('reads only what answers the post on X: no recommendation, no ad, and answers to answers', async () => {
      const done = await run('x', { ...xPage(xLoad), 'https://x.com/i/api/graphql/q1/TweetDetail': xDetail(xFocal(),
        xThread(xData('mario', '1850000000000000005', 'Anche domenica?', '1850000000000000001'), xData('bottega', '1850000000000000007', 'Sì', '1850000000000000005')),
        xThread(xData('spam', '1850000000000000011', 'Guardate qui', '1700000000000000000')),
        xThread({ ...xData('ads', '1850000000000000012', 'Offerta', '1850000000000000001'), promotedMetadata: {} }),
        { entryId: 'tweetdetailrelatedtweets-1', content: { items: [{ item: { itemContent: xData('eve', '1850000000000000014', 'Altro post', '1850000000000000001') } }] } }) }, 'read_comments', { request: { postId: '1850000000000000001' } })
      expect(done.outcome).toMatchObject({ result: { comments: [{ authorHandle: 'mario', parentId: null }, { authorHandle: 'bottega', parentId: '1850000000000000005', fromAccount: true }] } })
      expect((done.outcome as { result: { comments: unknown[] } }).result.comments).toHaveLength(2)
    })

    it('never takes a page it no longer reads for one with no comments', slow, async () => {
      const read = (count: string, extra = '') => run('reddit', { 'https://www.reddit.com/comments/1abc2de/': page(`<shreddit-post ${count}></shreddit-post>${extra}<shreddit-remark>Ciao</shreddit-remark>`) },
        'read_comments', { request: { postId: 't3_1abc2de' } })
      expect(await read('comment-count="2"')).toMatchObject({ code: 'layout_changed' })
      expect(await read('')).toMatchObject({ code: 'layout_changed' })
      expect((await read('comment-count="0"')).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
      expect((await read('', '<p>No comments yet</p>')).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
      // X and Threads say how many replies there are: replies the data no longer brings are not "none".
      const x = (replies: number) => run('x', { [xPost]: page(tweet('bottega', '1850000000000000001', 'Siamo aperti'), xLoad), 'https://x.com/i/api/graphql/q1/TweetDetail': xDetail(xFocal(replies)) }, 'read_comments', { request: { postId: '1850000000000000001' } })
      expect(await x(2)).toMatchObject({ code: 'layout_changed' })
      expect((await x(0)).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
      const threads = (count: number) => run('threads', { [threadsUrl]: page(threadBlock('bottega', 'DQpost', 'Siamo aperti') + threadsData([], count)) }, 'read_comments', { request: { postId: 'DQpost' } })
      expect(await threads(2)).toMatchObject({ code: 'layout_changed' })
      expect((await threads(0)).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
      expect(await run('pinterest', { [pinUrl]: page('<div data-test-id="closeup-body"><div data-test-id="commentThread-comment">Ciao</div></div>') }, 'read_comments', { request: { postId: '987654321' } })).toMatchObject({ code: 'layout_changed' })
    })

    it('never takes an inbox or a thread it no longer reads for an empty one', slow, async () => {
      const inbox = (body: string) => ({ 'https://www.linkedin.com/messaging/': page(`<div class="msg-conversations-container">${body}</div>`) })
      const listed = (body: string) => run('linkedin', inbox(body), 'read_conversations', { request: {} })
      expect(await listed('<ul><li class="msg-new-item">Mario</li></ul>')).toMatchObject({ code: 'layout_changed' })
      expect((await listed('<p>No messages yet</p>')).outcome).toEqual({ result: { kind: 'conversations', conversations: [] } })
      // The navigation's own link is not an inbox.
      expect(await run('threads', { 'https://www.threads.com/messages': page('<a href="/messages" aria-label="Messages">M</a>') }, 'read_conversations', { request: {} }))
        .toMatchObject({ code: 'layout_changed' })
      expect(await run('linkedin', { 'https://www.linkedin.com/messaging/thread/2-abc/': page('<ul class="msg-s-message-list"><li class="msg-new-event">Ciao</li></ul>') },
        'read_messages', { request: { conversationId: '2-abc' } })).toMatchObject({ code: 'layout_changed' })
    })

    it('takes a post titled like a notice for a post', async () => {
      const done = await run('reddit', { 'https://www.reddit.com/comments/1abc2de/': page('<shreddit-post comment-count="0"><h1 slot="title">Security check: rate limit and captcha</h1></shreddit-post>') },
        'read_comments', { request: { postId: 't3_1abc2de' } })
      expect(done.outcome).toEqual({ result: { kind: 'comments', comments: [] } })
    })

    it('sends nothing to a conversation that only a display name identifies', slow, async () => {
      const unnamed = tiktokInbox([{ name: 'Ann' }])
      await nothingSent(await run('tiktok', unnamed, 'send_message', { ...answer, request: { conversationId: (await listedIds('tiktok', unnamed))[0]! } }), 'target_unconfirmed')
      const thread = 'https://www.linkedin.com/messaging/'
      const list = { [thread]: page(`<div class="msg-conversations-container"><ul><li class="msg-conversation-listitem"><h3>Mario</h3></li></ul></div><div id="chat"></div>`, `
        document.querySelector('li').onclick = () => { document.querySelector('#chat').innerHTML = '<div class="msg-thread"><h2>Mario</h2></div><ul class="msg-s-message-list"><li class="msg-s-message-list__event"><div class="msg-s-event-listitem msg-s-event-listitem--other"><p class="msg-s-event-listitem__body">Ciao</p></div></li></ul><div class="msg-form__contenteditable" contenteditable="true"></div><button class="msg-form__send-button">Invia</button>'
          document.querySelector('button').onclick = () => { window.sent = 'x' } }`) }
      // Opened, it still has no address: it is not listed, and an ID made from a name is never answered.
      expect((await run('linkedin', list, 'read_conversations', { request: {} })).code).toBe('layout_changed')
      await nothingSent(await run('linkedin', list, 'send_message', { ...answer, request: { conversationId: `h_${'0'.repeat(32)}` } }), 'target_unconfirmed')
    })

    it('sends nothing when the open header names someone else, or the address is not the one asked for', slow, async () => {
      // Listed as `ann`; now the chat of that name is with `anna`.
      const other = tiktokInbox([{ name: 'Ann', handle: 'anna' }, { name: 'Bea', handle: 'bea' }])
      await nothingSent(await run('tiktok', other, 'send_message', { ...answer, request: { conversationId: 'ann' } }), 'conversation_not_found')
      await nothingSent(await run('linkedin', { 'https://www.linkedin.com/messaging/thread/2-abc/': page(`<ul class="msg-s-message-list"><li class="msg-s-message-list__event"><div class="msg-s-event-listitem msg-s-event-listitem--other"><p class="msg-s-event-listitem__body">Ciao</p></div></li></ul>
        <div class="msg-form__contenteditable" contenteditable="true"></div><button class="msg-form__send-button">Invia</button>`, `history.replaceState(null, '', '/messaging/thread/2-abcd/')
        document.querySelector('button').onclick = () => { window.sent = 'x' }`) }, 'send_message', { ...answer, request: { conversationId: '2-abc' } }), 'conversation_not_found')
    })

    it('sends nothing while a second conversation is open over the page', slow, async () => {
      const bubble = tiktokInbox([{ name: 'Ann', handle: 'ann' }], { extra: '<div data-e2e="message-input-area"><div contenteditable="true">x</div></div>' })
      await nothingSent(await run('tiktok', bubble, 'send_message', { ...answer, request: { conversationId: 'ann' } }), 'target_unconfirmed')
    })

    it('does not take older history loading late for the message just sent', slow, async () => {
      // The message is swallowed, and an old one with the same words loads at the top.
      const late = tiktokInbox([{ name: 'Ann', handle: 'ann' }], { swallow: `list.insertAdjacentHTML('afterbegin', bubble('', true)); list.firstElementChild.firstElementChild.innerText = editor.innerText` })
      const done = await run('tiktok', late, 'send_message', { ...answer, request: { conversationId: 'ann' } })
      expect(done).toMatchObject({ code: 'no_confirmation', visible: true })
    })
  })

  it('reads the account\'s own newest posts', async () => {
    const done = await run('x', { 'https://x.com/bottega': page(`<div data-testid="UserName"><span>Bottega</span></div><div data-testid="UserDescription">Siti web</div>
      <article data-testid="tweet"><a href="/bottega/status/1850000000000000001"><time datetime="2026-12-01T10:00:00.000Z">1 dic</time></a><div data-testid="tweetText">Siamo aperti</div></article>`) }, 'read_activity', { request: {} })
    expect(done.outcome).toEqual({ result: { kind: 'activity', profile: { name: 'Bottega', description: 'Siti web' },
      posts: [{ id: '1850000000000000001', text: 'Siamo aperti', url: 'https://x.com/bottega/status/1850000000000000001', at: '2026-12-01T10:00:00.000Z' }] } })
  })
})
