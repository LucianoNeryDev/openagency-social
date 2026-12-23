import { chromium, type Browser, type BrowserContext } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Action } from '../src/runner/actions.js'
import type { Profiles } from '../src/runner/browser.js'
import type { PlatformScripts, Script, ScriptContext } from '../src/runner/executor.js'
import { withSocial } from '../src/runner/social/index.js'
import { runnerResultSchema } from '../src/platforms/browser/protocol.js'
import type { BrowserPlatform } from '../src/db/schema.js'

// Reading and answering comments and messages against imitations of each
// site's pages, written from the runner's own selectors: they check the flows
// and their guards, and cannot prove the live selectors. Needs a Chromium:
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
    browser = await chromium.launch({ executablePath: executablePath!, headless: true })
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
      const fake = fakes[route.request().url()]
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

  describe('TikTok', () => {
    const video = 'https://www.tiktok.com/@bottega/video/7560000000000000001'
    const wire = { cid: '7001', text: 'Quanto costa?', create_time: 1_766_000_000, digg_count: 2, reply_id: '0', user: { unique_id: 'mario', nickname: 'Mario' } }
    // `opens` false: the reply control opens nothing, and only the post's own box is on the page.
    // `parent`: what the site says the sent reply sits under.
    const videoPage = ({ opens = true, parent = '7001' } = {}): Record<string, Fake> => ({
      [video]: page(`<span data-e2e="comment-icon"><strong data-e2e="comment-count">1</strong></span><div id="list"></div>`, `
        const send = async box => {
          window.sent = box.querySelector('[contenteditable]').innerText
          await fetch('/api/comment/publish/', { method: 'POST' })
          box.querySelector('[contenteditable]').innerText = ''
        }
        const boxHtml = '<div class="box"><div data-e2e="comment-input"><div contenteditable="true"></div></div><button data-e2e="comment-post">Pubblica</button></div>'
        document.querySelector('[data-e2e=comment-icon]').onclick = async () => {
          const data = await (await fetch('/api/comment/list/?aweme_id=1')).json()
          document.querySelector('#list').innerHTML = data.comments.map(c => '<div class="row"><a href="/@' + c.user.unique_id + '">' + c.user.nickname + '</a><p data-e2e="comment-level-1">' + c.text + '</p><span data-e2e="comment-reply-1">Rispondi</span></div>').join('') + boxHtml
          const own = document.querySelector('.box')
          own.querySelector('button').onclick = () => send(own)
          for (const row of document.querySelectorAll('.row')) row.querySelector('[data-e2e^=comment-reply]').onclick = () => {
            window.under = row.querySelector('p').innerText
            if (${opens}) {
              row.insertAdjacentHTML('afterend', boxHtml)
              const box = row.nextElementSibling
              box.querySelector('button').onclick = () => send(box)
              ${sendOnEnter}
            }
          }
        }`),
      'https://www.tiktok.com/api/comment/list/?aweme_id=1': { json: { comments: [wire] } },
      'https://www.tiktok.com/api/comment/publish/': { json: { comment: { cid: '7002', text: reply, reply_id: parent, user: { unique_id: 'bottega' } } } },
    })
    const fakes = videoPage()

    it('reads comments from the data the page loads', async () => {
      const done = await run('tiktok', fakes, 'read_comments', { request: { postId: '7560000000000000001' } })
      expect(done.outcome).toEqual({ result: { kind: 'comments', comments: [{ id: '7001', parentId: null, authorName: 'Mario', authorHandle: 'mario', text: 'Quanto costa?',
        at: new Date(1_766_000_000_000).toISOString(), likes: 2, fromAccount: false }] } })
    })

    it('answers under the comment', async () => {
      const done = await run('tiktok', fakes, 'reply_comment', { ...answer, request: { postId: '7560000000000000001', commentId: '7001' } })
      await sent(done, { externalId: '7002' })
    })

    it('does not send when the comment is gone', async () => {
      const done = await run('tiktok', fakes, 'reply_comment', { ...answer, request: { postId: '7560000000000000001', commentId: '6999' } })
      expect(done).toMatchObject({ code: 'comment_not_found', visible: false })
    })

    const inbox: Record<string, Fake> = {
      'https://www.tiktok.com/messages': page(`<div data-e2e="chat-list">
          <div data-e2e="chat-list-item"><a href="/@mario">a</a><p data-e2e="chat-list-item-nickname">Mario</p><span data-e2e="chat-list-item-content">Siete aperti?</span><span data-e2e="chat-list-item-unread">1</span></div>
        </div><div id="chat"></div>`, `
        document.querySelector('[data-e2e=chat-list-item]').onclick = () => {
          document.querySelector('#chat').innerHTML = '<div data-e2e="chat-header"><a href="/@mario">Mario</a></div>'
            + '<div data-e2e="chat-item"><a href="/@mario">a</a><p>Siete aperti?</p></div><div data-e2e="chat-item"><a href="/@bottega">a</a><p>Sì, fino alle 19.</p></div>'
            + '<div data-e2e="message-input-area"><div contenteditable="true"></div></div><span data-e2e="message-send">Invia</span>'
          ${sendOnEnter}
          document.querySelector('[data-e2e=message-send]').onclick = () => {
            const box = document.querySelector('[contenteditable]'); window.sent = box.innerText
            const item = document.createElement('div'); item.dataset.e2e = 'chat-item'; item.innerHTML = '<a href="/@bottega">a</a><p></p>'; item.querySelector('p').innerText = box.innerText
            document.querySelector('[data-e2e=message-input-area]').before(item); box.innerText = ''
          }
        }`),
    }

    it('lists conversations, reads one and answers it', async () => {
      const listed = await run('tiktok', inbox, 'read_conversations', { request: {} })
      expect(listed.outcome).toMatchObject({ result: { kind: 'conversations', conversations: [{ name: 'Mario', preview: 'Siete aperti?', unread: true }] } })
      const id = (listed.outcome as { result: { conversations: Array<{ id: string }> } }).result.conversations[0]!.id
      const read = await run('tiktok', inbox, 'read_messages', { request: { conversationId: id } })
      expect(read.outcome).toEqual({ result: { kind: 'messages', messages: [
        { id: null, fromAccount: false, text: 'Siete aperti?', at: null, attachments: [] },
        { id: null, fromAccount: true, text: 'Sì, fino alle 19.', at: null, attachments: [] },
      ] } })
      const done = await run('tiktok', inbox, 'send_message', { ...answer, request: { conversationId: id } })
      await sent(done, { externalId: 'sent:attempt-1' })
    })

    it('sends nothing to a conversation it cannot find', async () => {
      const done = await run('tiktok', inbox, 'send_message', { ...answer, request: { conversationId: 'h_00000000000000000000000000000000' } })
      expect(done).toMatchObject({ code: 'target_unconfirmed', visible: false })
    })

    it('leaves a check to a person and a lost session to a sign-in', async () => {
      const checked = await run('tiktok', { 'https://www.tiktok.com/messages': page('<h1>Security verification</h1>') }, 'read_conversations', { request: {} })
      expect(checked).toMatchObject({ code: 'challenge', visible: false })
      const out = await run('tiktok', inbox, 'send_message', { ...answer, request: { conversationId: 'h_1' } }, false)
      expect(out).toMatchObject({ code: 'signed_out', visible: false })
      const limited = await run('tiktok', { 'https://www.tiktok.com/messages': { status: 429, html: 'slow down' } }, 'read_conversations', { request: {} })
      expect(limited).toMatchObject({ code: 'rate_limited' })
    })
  })

  describe('X', () => {
    const post = 'https://x.com/bottega/status/1850000000000000001'
    const tweet = (handle: string, id: string, text: string, to = '', label = 'r') => `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${handle}"><span>${handle}</span></a></div>
      <a href="/${handle}/status/${id}"><time datetime="2026-12-01T10:00:00.000Z">1 dic</time></a>${to ? `<div>Replying to <a href="/${to}">@${to}</a></div>` : ''}<div data-testid="tweetText">${text}</div><button data-testid="reply" aria-label="${label}">r</button></article>`
    const focal = tweet('bottega', '1850000000000000001', 'Siamo aperti', '', '1 Replies. Reply')
    const mario = tweet('mario', '1850000000000000005', 'Anche domenica?', 'bottega')
    const dialogScript = (addressee: string) => `
      document.addEventListener('click', e => {
        const b = e.target.closest('[data-testid=reply]')
        if (!b) return
        window.under = b.closest('article').querySelector('[data-testid=tweetText]').innerText
        document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><div>Replying to <a>@${addressee}</a></div><div data-testid="tweetTextarea_0" contenteditable="true"></div><button data-testid="tweetButton">Rispondi</button></div>')
        ${sendOnEnter}
        document.querySelector('[data-testid=tweetButton]').onclick = () => { window.sent = document.querySelector('[contenteditable]').innerText; document.querySelector('[role=dialog]').remove()
          document.body.insertAdjacentHTML('beforeend', '<div data-testid="toast"><a href="/bottega/status/1850000000000000008">Vedi</a></div>') }
      })`
    const fakes: Record<string, Fake> = { [post]: page(focal + mario, dialogScript('mario')) }

    it('reads replies to the post, not the post', async () => {
      const done = await run('x', fakes, 'read_comments', { request: { postId: '1850000000000000001' } })
      expect(done.outcome).toEqual({ result: { kind: 'comments', comments: [{ id: '1850000000000000005', parentId: null, authorName: 'mario', authorHandle: 'mario',
        text: 'Anche domenica?', at: '2026-12-01T10:00:00.000Z', likes: null, fromAccount: false }] } })
    })

    it('answers the reply and takes the new ID from the toast', async () => {
      const done = await run('x', fakes, 'reply_comment', { ...answer, request: { postId: '1850000000000000001', commentId: '1850000000000000005' } })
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
    const container = (handle: string, code: string, text: string, to = '') => `<div data-pressable-container="true"><a href="/@${handle}">${handle}</a><a href="/@${handle}/post/${code}"><time>1 g</time></a>
      ${to ? `<span dir="auto">Replying to <a href="/@${to}">${to}</a></span>` : ''}<div><span dir="auto">${text}</span></div><div role="button"><svg aria-label="Rispondi" width="16" height="16"></svg></div></div>`
    const fakes: Record<string, Fake> = {
      'https://www.threads.com/@bottega/post/DQpost': page(container('bottega', 'DQpost', 'Siamo aperti') + container('mario', 'DQmario', 'A che ora chiudete?', 'bottega'), `
        for (const b of document.querySelectorAll('[data-pressable-container] [role=button]')) b.onclick = () => {
          document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><a href="/@mario">mario</a><span>A che ora chiudete?</span><div contenteditable="true"></div><div role="button" id="post">Pubblica</div></div>')
          ${sendOnEnter}
          document.querySelector('#post').onclick = () => { window.sent = document.querySelector('[contenteditable]').innerText; document.querySelector('[role=dialog]').remove()
            document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(container('bottega', 'DQmine', '', 'mario'))}); document.querySelector('[data-pressable-container]:last-of-type div > span[dir=auto]').innerText = window.sent }
        }`),
      'https://www.threads.com/messages': page('<a href="/messages/t/555"><span dir="auto">Mario</span><time datetime="2026-12-01T10:00:00.000Z">1 g</time></a>'),
      'https://www.threads.com/messages/t/555': page(`<div role="row" style="display:flex;width:600px"><div dir="auto">Ciao!</div></div>
        <div role="row" style="display:flex;width:600px;justify-content:flex-end"><div dir="auto">Eccoci</div></div>
        <div role="textbox" contenteditable="true"></div><div role="button" aria-label="Invia">→</div>`, `${sendOnEnter}
        document.querySelector('[role=button]').onclick = () => { const box = document.querySelector('[role=textbox]'); window.sent = box.innerText
          const row = document.createElement('div'); row.setAttribute('role', 'row'); row.style.cssText = 'display:flex;width:600px;justify-content:flex-end'; row.innerHTML = '<div dir="auto"></div>'
          row.firstChild.innerText = box.innerText; box.before(row); box.innerText = '' }`),
    }

    it('reads and answers a reply', async () => {
      const read = await run('threads', fakes, 'read_comments', { request: { postId: 'DQpost' } })
      expect(read.outcome).toMatchObject({ result: { comments: [{ id: 'DQmario', authorHandle: 'mario', text: 'A che ora chiudete?', fromAccount: false }] } })
      const done = await run('threads', fakes, 'reply_comment', { ...answer, request: { postId: 'DQpost', commentId: 'DQmario' } })
      await sent(done, { externalId: 'DQmine', url: 'https://www.threads.com/t/DQmine' })
    })

    it('tells the two sides of a chat apart and answers it', async () => {
      const read = await run('threads', fakes, 'read_messages', { request: { conversationId: '555' } })
      expect(read.outcome).toMatchObject({ result: { messages: [{ fromAccount: false, text: 'Ciao!' }, { fromAccount: true, text: 'Eccoci' }] } })
      await sent(await run('threads', fakes, 'send_message', { ...answer, request: { conversationId: '555' } }), { externalId: 'sent:attempt-1' })
    })
  })

  describe('Pinterest', () => {
    const fakes: Record<string, Fake> = {
      'https://www.pinterest.com/pin/987654321/': page(`<div data-test-id="closeup-body"><div data-test-id="comment-item"><a href="/mario_r/">m</a><span data-test-id="comment-author">Mario</span>
        <span data-test-id="comment-text">Bellissimo, dove si compra?</span><button data-test-id="comment-reply-button">Rispondi</button></div></div>`, `
        document.querySelector('[data-test-id=comment-reply-button]').onclick = () => {
          const comment = document.querySelector('[data-test-id=comment-item]')
          comment.insertAdjacentHTML('afterend', '<div><div data-test-id="comment-editor"><div contenteditable="true"></div></div><button aria-label="Pubblica">✓</button></div>')
          ${sendOnEnter}
          const region = comment.nextElementSibling
          region.querySelector('button').onclick = () => { window.sent = region.querySelector('[contenteditable]').innerText
            region.innerHTML = '<div data-test-id="comment-item"><a href="/bottega/">b</a><span data-test-id="comment-text"></span></div>'
            region.querySelector('[data-test-id=comment-text]').innerText = window.sent }
        }`),
      'https://www.pinterest.com/': page('<div data-test-id="nav-messages">M</div>', `
        document.querySelector('[data-test-id=nav-messages]').onclick = () => {
          document.body.insertAdjacentHTML('beforeend', '<div data-test-id="inbox"><div data-test-id="conversation-item"><a href="/mario_r/">m</a><p data-test-id="conversation-name">Mario</p></div></div>')
          document.querySelector('[data-test-id=conversation-item]').onclick = () => {
            document.body.insertAdjacentHTML('beforeend', '<div data-test-id="conversation-header"><a href="/mario_r/">Mario</a></div><div data-test-id="message-list"><div data-test-id="message-item" style="display:flex;width:400px"><span data-test-id="message-text">Ciao</span></div></div><textarea name="message"></textarea><button aria-label="Invia">→</button>')
            ${sendOnEnter}
            document.querySelector('[aria-label=Invia]').onclick = () => { const box = document.querySelector('textarea'); window.sent = box.value
              const row = document.createElement('div'); row.dataset.testId = 'message-item'; row.style.cssText = 'display:flex;width:400px;justify-content:flex-end'; row.innerHTML = '<span data-test-id="message-text" style="white-space:pre-wrap"></span>'
              row.firstChild.innerText = box.value; document.querySelector('[data-test-id=message-list]').append(row); box.value = '' }
          }
        }`),
    }

    it('reads a comment that has no ID and answers it', async () => {
      const read = await run('pinterest', fakes, 'read_comments', { request: { postId: '987654321' } })
      const [comment] = (read.outcome as { result: { comments: Array<{ id: string, fromAccount: boolean }> } }).result.comments
      expect(comment!.id).toMatch(/^h_[0-9a-f]{32}$/)
      const done = await run('pinterest', fakes, 'reply_comment', { ...answer, request: { postId: '987654321', commentId: comment!.id } })
      expect(done.code).toBeUndefined()
      expect(done.outcome).toMatchObject({ externalId: expect.stringMatching(/^h_/) })
    })

    it('opens the messages panel, reads and answers', async () => {
      const listed = await run('pinterest', fakes, 'read_conversations', { request: {} })
      const [conversation] = (listed.outcome as { result: { conversations: Array<{ id: string }> } }).result.conversations
      await sent(await run('pinterest', fakes, 'send_message', { ...answer, request: { conversationId: conversation!.id } }), { externalId: 'sent:attempt-1' })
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
    const room = 'https://chat.reddit.com/room/!abc:reddit.com'
    const chat: Record<string, Fake> = {
      'https://chat.reddit.com/': page('<div id="host"></div>', shadow('<rs-rooms-nav><rs-rooms-nav-room><a href="/room/!abc%3Areddit.com"><span class="room-name">mario</span></a><span class="last-message">Ciao</span></rs-rooms-nav-room></rs-rooms-nav>')),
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

  // Each of these put an answer on the wrong thing, reported one that was never
  // made, or read what was not there, before the checks they hold in place.
  describe('certainty of the target', () => {
    const slow = { timeout: 90_000 }
    const nothingSent = async (done: Awaited<ReturnType<typeof run>>, code: string) => {
      expect(done).toMatchObject({ code, visible: false })
      expect(await done.read('sent')).toBeUndefined()
    }

    const video = 'https://www.tiktok.com/@bottega/video/7560000000000000001'
    const wire = (cid: string, text: string, handle = 'mario') => ({ cid, text, create_time: 1_766_000_000, reply_id: '0', user: { unique_id: handle, nickname: handle } })
    // As the site: a box for the post itself, and, when `opens`, one under the comment answered.
    const tiktok = ({ comments = [wire('7001', 'Quanto costa?')], opens = true, parent = '7001' } = {}): Record<string, Fake> => ({
      [video]: page(`<span data-e2e="comment-icon">c</span><div id="list"></div>`, `
        const boxHtml = '<div class="box"><div data-e2e="comment-input"><div contenteditable="true"></div></div><button data-e2e="comment-post">Pubblica</button></div>'
        const send = async box => { window.sent = box.querySelector('[contenteditable]').innerText; await fetch('/api/comment/publish/', { method: 'POST' }); box.querySelector('[contenteditable]').innerText = '' }
        document.querySelector('[data-e2e=comment-icon]').onclick = async () => {
          const data = await (await fetch('/api/comment/list/?aweme_id=1')).json()
          document.querySelector('#list').innerHTML = data.comments.map(c => '<div class="row"><a href="/@' + c.user.unique_id + '">' + c.user.nickname + '</a><p data-e2e="comment-level-1">' + c.text + '</p><span data-e2e="comment-reply-1">Rispondi</span></div>').join('') + boxHtml
          const own = document.querySelector('.box')
          own.querySelector('button').onclick = () => { window.topLevel = true; send(own) }
          for (const row of document.querySelectorAll('.row')) row.querySelector('[data-e2e^=comment-reply]').onclick = () => {
            window.under = row.querySelector('p').innerText
            if (!${opens}) return
            row.insertAdjacentHTML('afterend', boxHtml)
            row.nextElementSibling.querySelector('button').onclick = () => send(row.nextElementSibling)
          }
        }`),
      'https://www.tiktok.com/api/comment/list/?aweme_id=1': { json: { comments, total: comments.length } },
      'https://www.tiktok.com/api/comment/publish/': { json: { comment: { cid: '7009', text: reply, reply_id: parent, user: { unique_id: 'bottega' } } } },
    })
    const onTikTok = { ...answer, request: { postId: '7560000000000000001', commentId: '7001' } }

    it('never types a TikTok reply into the post\'s own box', slow, async () => {
      await nothingSent(await run('tiktok', tiktok({ opens: false }), 'reply_comment', onTikTok), 'target_unconfirmed')
    })

    it('does not report a TikTok reply that the site filed as a comment of its own', slow, async () => {
      const done = await run('tiktok', tiktok({ parent: '0' }), 'reply_comment', onTikTok)
      expect(done).toMatchObject({ code: 'no_confirmation', visible: true })
    })

    it('takes the TikTok comment by its whole text, and none when two are alike', slow, async () => {
      const longer = wire('7000', 'Prezzo e orari?')
      const done = await run('tiktok', tiktok({ comments: [longer, wire('7001', 'Prezzo')] }), 'reply_comment', onTikTok)
      expect(done.outcome).toEqual({ externalId: '7009' })
      expect(await done.read('under')).toBe('Prezzo')
      await nothingSent(await run('tiktok', tiktok({ comments: [wire('7001', 'Prezzo'), wire('7005', 'Prezzo')] }), 'reply_comment', onTikTok), 'target_unconfirmed')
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
      const pin = { 'https://www.pinterest.com/pin/987654321/': page(`<div data-test-id="closeup-body"><div data-test-id="comment-item"><a href="/mario_r/">m</a><span data-test-id="comment-text">Dove si compra?</span><button data-test-id="comment-reply-button">Rispondi</button></div></div>
        <div data-test-id="comment-editor"><div contenteditable="true"></div></div><button aria-label="Pubblica">✓</button>`, `
        document.querySelector('[aria-label=Pubblica]').onclick = () => { window.sent = document.querySelector('[contenteditable]').innerText }`) }
      const read = await run('pinterest', pin, 'read_comments', { request: { postId: '987654321' } })
      const id = (read.outcome as { result: { comments: Array<{ id: string }> } }).result.comments[0]!.id
      await nothingSent(await run('pinterest', pin, 'reply_comment', { ...answer, request: { postId: '987654321', commentId: id } }), 'target_unconfirmed')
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

    const xPost = 'https://x.com/bottega/status/1850000000000000001'
    const tweet = (handle: string, id: string, text: string, { to = 'bottega', label = 'r' } = {}) => `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${handle}"><span>${handle}</span></a></div>
      <a href="/${handle}/status/${id}"><time datetime="2026-12-01T10:00:00.000Z">1 dic</time></a>${to ? `<div>Replying to <a href="/${to}">@${to}</a></div>` : ''}<div data-testid="tweetText">${text}</div><button data-testid="reply" aria-label="${label}">r</button></article>`
    const focal = (label = '1 Replies. Reply') => tweet('bottega', '1850000000000000001', 'Siamo aperti', { to: '', label })
    const xDialog = (addressee: string) => `document.addEventListener('click', e => {
      const b = e.target.closest('[data-testid=reply]')
      if (!b) return
      window.under = b.closest('article').querySelector('[data-testid=tweetText]').innerText
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><div>Replying to <a>@${addressee}</a></div><div data-testid="tweetTextarea_0" contenteditable="true"></div><button data-testid="tweetButton">Rispondi</button></div>')
      document.querySelector('[data-testid=tweetButton]').onclick = () => { window.sent = document.querySelector('[contenteditable]').innerText; document.querySelector('[role=dialog]').remove()
        document.body.insertAdjacentHTML('beforeend', '<div data-testid="toast"><a href="/bottega/status/1850000000000000008">Vedi</a></div>') } })`
    const toMario = { ...answer, request: { postId: '1850000000000000001', commentId: '1850000000000000005' } }
    const mario = tweet('mario', '1850000000000000005', 'Anche domenica?')

    it('presses no one else\'s reply button when the timeline shifts', slow, async () => {
      // A post slides in above the comment right after the runner has read the timeline.
      const shifting = { [xPost]: page(focal() + mario, `${xDialog('carlo')}
        const text = document.querySelectorAll('[data-testid=tweetText]')[1]
        let shifted = false
        Object.defineProperty(text, 'innerText', { get() {
          if (!shifted) { shifted = true; setTimeout(() => document.querySelectorAll('article')[0].insertAdjacentHTML('afterend', ${JSON.stringify(tweet('carlo', '1850000000000000006', 'Comprate da me'))})) }
          return text.textContent } })`) }
      const done = await run('x', shifting, 'reply_comment', toMario)
      await nothingSent(done, 'target_unconfirmed')
      expect(await done.read('under')).toBeUndefined()
    })

    it('sends nothing from a dialog that answers someone else', slow, async () => {
      await nothingSent(await run('x', { [xPost]: page(focal() + mario, xDialog('carlo')) }, 'reply_comment', toMario), 'target_unconfirmed')
    })

    it('reads only what answers the post on X: no recommendation, no ad', async () => {
      const done = await run('x', { [xPost]: page(focal() + mario
        + tweet('spam', '1850000000000000011', 'Guardate qui', { to: 'altri' })
        + `<div data-testid="placementTracking">${tweet('ads', '1850000000000000012', 'Offerta')}</div>`
        + tweet('promo', '1850000000000000013', 'Offerta 2') .replace('<button', '<span>Ad</span><br><button')
        + '<h2>Discover more</h2>' + tweet('eve', '1850000000000000014', 'Altro post')) }, 'read_comments', { request: { postId: '1850000000000000001' } })
      expect((done.outcome as { result: { comments: Array<{ authorHandle: string }> } }).result.comments.map(comment => comment.authorHandle)).toEqual(['mario'])
    })

    it('reads only what answers the post on Threads', async () => {
      const thread = (handle: string, code: string, text: string, to = '') => `<div data-pressable-container="true"><a href="/@${handle}">${handle}</a><a href="/@${handle}/post/${code}"><time>1 g</time></a>
        ${to ? `<span dir="auto">Replying to <a href="/@${to}">${to}</a></span>` : ''}<div><span dir="auto">${text}</span></div></div>`
      const done = await run('threads', { 'https://www.threads.com/@bottega/post/DQpost': page(thread('bottega', 'DQpost', 'Siamo aperti') + thread('mario', 'DQmario', 'Sì', 'bottega')
        + thread('spam', 'DQspam', 'Guardate qui') + '<h2>Related threads</h2>' + thread('eve', 'DQeve', 'Altro thread', 'bottega')) }, 'read_comments', { request: { postId: 'DQpost' } })
      expect(done.outcome).toMatchObject({ result: { comments: [{ id: 'DQmario', text: 'Sì' }] } })
      expect((done.outcome as { result: { comments: unknown[] } }).result.comments).toHaveLength(1)
    })

    it('never takes a page it no longer reads for one with no comments', slow, async () => {
      const read = (count: string, extra = '') => run('reddit', { 'https://www.reddit.com/comments/1abc2de/': page(`<shreddit-post ${count}></shreddit-post>${extra}<shreddit-remark>Ciao</shreddit-remark>`) },
        'read_comments', { request: { postId: 't3_1abc2de' } })
      expect(await read('comment-count="2"')).toMatchObject({ code: 'layout_changed' })
      expect(await read('')).toMatchObject({ code: 'layout_changed' })
      expect((await read('comment-count="0"')).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
      expect((await read('', '<p>No comments yet</p>')).outcome).toEqual({ result: { kind: 'comments', comments: [] } })
      // X says how many replies there are; a reply it no longer labels is not "none".
      expect(await run('x', { [xPost]: page(focal() + tweet('mario', '1850000000000000005', 'Anche domenica?', { to: '' })) }, 'read_comments', { request: { postId: '1850000000000000001' } }))
        .toMatchObject({ code: 'layout_changed' })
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

    // A chat whose header links to `who`, and whose list row links to `row` (or to nothing).
    const chat = (row: string, who: string, name = 'Ann', script = ''): Record<string, Fake> => ({
      'https://www.tiktok.com/messages': page(`<div data-e2e="chat-list"><div data-e2e="chat-list-item">${row ? `<a href="/@${row}">a</a>` : ''}<p data-e2e="chat-list-item-nickname">${name}</p></div></div><div id="chat"></div>`, `
        document.querySelector('[data-e2e=chat-list-item]').onclick = () => {
          document.querySelector('#chat').innerHTML = '<div data-e2e="chat-header"><p data-e2e="chat-nickname">${who === 'anna' ? 'Anna' : name}</p>${who ? `<a href="/@${who}">p</a>` : ''}</div>'
            + '<div data-e2e="chat-item"><a href="/@${who}">a</a><p>Ciao</p></div><div data-e2e="message-input-area"><div contenteditable="true"></div></div><span data-e2e="message-send">Invia</span>'
          document.querySelector('[data-e2e=message-send]').onclick = () => { window.sent = document.querySelector('[contenteditable]').innerText; document.querySelector('[contenteditable]').innerText = '' }
          ${script}
        }`),
    })
    const firstId = async (platform: BrowserPlatform, fakes: Record<string, Fake>) =>
      ((await run(platform, fakes, 'read_conversations', { request: {} })).outcome as { result: { conversations: Array<{ id: string }> } }).result.conversations[0]!.id

    it('sends nothing to a conversation that only a display name identifies', slow, async () => {
      const unnamed = chat('', 'anna')
      await nothingSent(await run('tiktok', unnamed, 'send_message', { ...answer, request: { conversationId: await firstId('tiktok', unnamed) } }), 'target_unconfirmed')
      const thread = 'https://www.linkedin.com/messaging/'
      const list = { [thread]: page(`<div class="msg-conversations-container"><ul><li class="msg-conversation-listitem"><h3>Mario</h3></li></ul></div><div id="chat"></div>`, `
        document.querySelector('li').onclick = () => { document.querySelector('#chat').innerHTML = '<div class="msg-thread"><h2>Mario</h2></div><ul class="msg-s-message-list"><li class="msg-s-message-list__event"><div class="msg-s-event-listitem msg-s-event-listitem--other"><p class="msg-s-event-listitem__body">Ciao</p></div></li></ul><div class="msg-form__contenteditable" contenteditable="true"></div><button class="msg-form__send-button">Invia</button>'
          document.querySelector('button').onclick = () => { window.sent = 'x' } }`) }
      const id = await firstId('linkedin', list)
      expect((await run('linkedin', list, 'read_messages', { request: { conversationId: id } })).code).toBeUndefined()
      await nothingSent(await run('linkedin', list, 'send_message', { ...answer, request: { conversationId: id } }), 'target_unconfirmed')
    })

    it('sends nothing when the open header names someone else, or the address is not the one asked for', slow, async () => {
      const other = chat('ann', 'anna')
      await nothingSent(await run('tiktok', other, 'send_message', { ...answer, request: { conversationId: await firstId('tiktok', other) } }), 'target_unconfirmed')
      await nothingSent(await run('linkedin', { 'https://www.linkedin.com/messaging/thread/2-abc/': page(`<ul class="msg-s-message-list"><li class="msg-s-message-list__event"><div class="msg-s-event-listitem msg-s-event-listitem--other"><p class="msg-s-event-listitem__body">Ciao</p></div></li></ul>
        <div class="msg-form__contenteditable" contenteditable="true"></div><button class="msg-form__send-button">Invia</button>`, `history.replaceState(null, '', '/messaging/thread/2-abcd/')
        document.querySelector('button').onclick = () => { window.sent = 'x' }`) }, 'send_message', { ...answer, request: { conversationId: '2-abc' } }), 'conversation_not_found')
    })

    it('sends nothing while a second conversation is open over the page', slow, async () => {
      const bubble = chat('ann', 'ann', 'Ann', `document.body.insertAdjacentHTML('beforeend', '<div data-e2e="message-input-area"><div contenteditable="true"></div></div>')`)
      await nothingSent(await run('tiktok', bubble, 'send_message', { ...answer, request: { conversationId: await firstId('tiktok', bubble) } }), 'target_unconfirmed')
    })

    it('does not take older history loading late for the message just sent', slow, async () => {
      // The message is swallowed, and an old one with the same words loads at the top.
      const late = chat('ann', 'ann', 'Ann', `document.querySelector('[data-e2e=message-send]').onclick = () => { const box = document.querySelector('[contenteditable]'); window.sent = box.innerText
        const old = document.createElement('div'); old.dataset.e2e = 'chat-item'; old.innerHTML = '<a href="/@bottega">a</a><p></p>'; old.querySelector('p').innerText = box.innerText
        document.querySelector('[data-e2e=chat-item]').before(old); box.innerText = '' }`)
      const done = await run('tiktok', late, 'send_message', { ...answer, request: { conversationId: await firstId('tiktok', late) } })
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
