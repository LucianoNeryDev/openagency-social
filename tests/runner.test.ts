import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import { describe, expect, it, vi } from 'vitest'
import { runnerKeyPair, sealSecret } from '../src/crypto/sealed.js'
import { ActionStore, actionRequestSchema, actionView, type ActionRequest } from '../src/runner/actions.js'
import { Profiles } from '../src/runner/browser.js'
import { Executor, ScriptError, type Script, type ScriptContext } from '../src/runner/executor.js'
import { screenOf } from '../src/runner/outline.js'
import { totp } from '../src/runner/totp.js'

const runner = runnerKeyPair()
const accountId = '6b1f4c0e-8a52-4d3c-9b7e-2f1a3c4d5e6f'
const sealed = sealSecret(runner.publicKey, accountId, JSON.stringify({ username: 'studio.esempio', password: 'pw' }))
const request = (overrides: Partial<ActionRequest> = {}): ActionRequest => ({
  actionId: 'attempt-1', kind: 'publish_post', content: 'Ciao Brescia', media: [], settings: {},
  account: { id: accountId, platform: 'tiktok', handle: 'studio.esempio', sealed: {
    ephemeralPublicKey: sealed.ephemeralPublicKey.toString('base64'), nonce: sealed.nonce.toString('base64'), ciphertext: sealed.ciphertext.toString('base64') } },
  ...overrides,
})
const file = () => join(mkdtempSync(join(tmpdir(), 'runner-')), 'actions.json')

function executor(store: ActionStore, script: Script, download?: () => Promise<{ files: string[], cleanup: () => Promise<void> }>) {
  const notify = vi.fn().mockResolvedValue(undefined)
  const cleanup = vi.fn().mockResolvedValue(undefined)
  const instance = new Executor({ store, runnerPrivateKey: runner.privateKey, scripts: { tiktok: { publish_post: script } },
    download: download ?? (async () => ({ files: ['/tmp/a.mp4'], cleanup })), notify, takeoverMs: 50, pollMs: 5 })
  return { instance, notify, cleanup }
}

describe('page outlines', () => {
  const outline = { screen: 'www.linkedin.com/feed/update/*', language: 'it', lines: Array.from({ length: 51 }, (_, index) => `${index + 1}<0 button x1/1`) }
  async function logged(code: string, read: () => Promise<typeof outline | null>) {
    const store = new ActionStore(file())
    const action = store.submit(request())
    const lines: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
      lines.push(String(line))
      return true
    })
    try {
      await new Executor({ store, runnerPrivateKey: runner.privateKey, scripts: { tiktok: { publish_post: async () => { throw new ScriptError(code, 'x') } } },
        download: async () => ({ files: [], cleanup: async () => {} }), notify: async () => {}, outline: read }).tick()
    } finally {
      write.mockRestore()
    }
    expect(store.get(action.id)).toMatchObject({ state: 'failed', error: { code } })
    return lines.map(line => JSON.parse(line) as { message: string, part?: string, lines?: string[] }).filter(line => line.message.startsWith('runner page outline'))
  }

  it('logs what an unknown page is built of, in parts', async () => {
    const parts = await logged('layout_changed', async () => outline)
    expect(parts.map(part => [part.part, part.lines?.length])).toEqual([['1/2', 50], ['2/2', 1]])
  })

  it('logs nothing for a failure that says nothing about the page', async () => {
    const read = vi.fn(async () => outline)
    expect(await logged('signed_out', read)).toEqual([])
    expect(read).not.toHaveBeenCalled()
  })

  it('keeps the outcome when the page cannot be read', async () => {
    expect((await logged('layout_changed', async () => { throw new Error('closed') })).map(line => line.message)).toEqual(['runner page outline failed'])
  })

  it('names the screen without the people in its address', () => {
    expect(screenOf('https://x.com/mario_rossi/status/1870000000000000000?s=20')).toBe('x.com/*/status/*')
    expect(screenOf('https://www.linkedin.com/in/mario-rossi/recent-activity/all/')).toBe('www.linkedin.com/in/*/recent-activity/all/')
  })
})

describe('runner actions', () => {
  it('deduplicates by engine attempt and never exposes the sealed secret', () => {
    const store = new ActionStore(file())
    const first = store.submit(request())
    expect(store.submit(request({ content: 'other' })).id).toBe(first.id)
    expect(JSON.stringify(actionView(first))).not.toContain(sealed.ciphertext.toString('base64'))
  })

  it('runs a script with the opened secret and records the receipt', async () => {
    const store = new ActionStore(file())
    const action = store.submit(request())
    const { instance, cleanup } = executor(store, async (context) => {
      expect(context.secret).toEqual({ username: 'studio.esempio', password: 'pw' })
      expect(context.files).toEqual(['/tmp/a.mp4'])
      context.visible()
      return { externalId: '7400000000000000000', url: 'https://www.tiktok.com/@studio.esempio/video/7400000000000000000' }
    })
    await instance.tick()
    expect(store.get(action.id)).toMatchObject({ state: 'succeeded', receipt: { externalId: '7400000000000000000' } })
    expect(cleanup).toHaveBeenCalled()
  })

  it('fails a media download it could not finish as media_download_failed, without running the script', async () => {
    const store = new ActionStore(file())
    const action = store.submit(request())
    const script = vi.fn()
    await executor(store, script, async () => { throw new TypeError('fetch failed') }).instance.tick()
    expect(store.get(action.id)).toMatchObject({ state: 'failed', error: { code: 'media_download_failed', detail: 'fetch failed' } })
    expect(script).not.toHaveBeenCalled()
  })

  it('fails before the visible step and is uncertain after it', async () => {
    const before = new ActionStore(file())
    const one = before.submit(request())
    await executor(before, async () => { throw new ScriptError('upload_failed', 'no') }).instance.tick()
    expect(before.get(one.id)).toMatchObject({ state: 'failed', error: { code: 'upload_failed' } })

    const after = new ActionStore(file())
    const two = after.submit(request())
    await executor(after, async (context) => { context.visible(); throw new Error('lost') }).instance.tick()
    expect(after.get(two.id)).toMatchObject({ state: 'uncertain', error: { code: 'script_error' } })
  })

  it('says it restarted when it is stopped at work, and starts nothing more', async () => {
    const stopped = async (script: (stop: () => void, context: ScriptContext) => void) => {
      const store = new ActionStore(file())
      const action = store.submit(request())
      const next = store.submit(request({ actionId: 'attempt-2' }))
      const { instance } = executor(store, async (context) => { script(() => instance.stop(), context) })
      await instance.tick()
      await instance.tick()
      expect(store.get(next.id)!.state).toBe('queued')
      return actionView(store.get(action.id)!)
    }
    expect(await stopped((stop) => { stop(); throw new Error('Target page, context or browser has been closed') }))
      .toMatchObject({ state: 'failed', visible: false, error: { code: 'runner_restarted' } })
    expect(await stopped((stop, context) => { stop(); context.visible() })).toMatchObject({ state: 'failed', visible: false, error: { code: 'runner_restarted' } })
    expect(await stopped((stop, context) => { context.visible(); stop(); throw new Error('closed') })).toMatchObject({ state: 'uncertain', visible: true })
  })

  it('waits for a person and gives up after the takeover window', async () => {
    const store = new ActionStore(file())
    const resolved = store.submit(request())
    let ready = false
    const { instance, notify } = executor(store, async (context) => {
      setTimeout(() => { ready = true }, 10)
      await context.needHuman('captcha', async () => ready)
    })
    await instance.tick()
    expect(store.get(resolved.id)!.state).toBe('succeeded')
    expect(notify.mock.calls[0]![0]).toContain('captcha')

    const stuck = store.submit(request({ actionId: 'attempt-2' }))
    await executor(store, async (context) => { await context.needHuman('login checkpoint', async () => false) }).instance.tick()
    expect(store.get(stuck.id)).toMatchObject({ state: 'failed', error: { code: 'takeover_timeout' } })
  })

  it('survives a restart: unstarted work stays queued, interrupted work settles', () => {
    const path = file()
    const store = new ActionStore(path)
    const queued = store.submit(request({ actionId: 'a' }))
    const early = store.submit(request({ actionId: 'b' }))
    const late = store.submit(request({ actionId: 'c' }))
    store.update(early.id, { state: 'running' })
    store.update(late.id, { state: 'needs_human', visibleAt: new Date().toISOString(), takeover: { reason: 'x', since: '' } })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toHaveLength(3)
    const reopened = new ActionStore(path)
    expect(reopened.get(queued.id)!.state).toBe('queued')
    expect(reopened.get(early.id)).toMatchObject({ state: 'failed', error: { code: 'runner_restarted' } })
    expect(reopened.get(late.id)).toMatchObject({ state: 'uncertain' })
    expect(reopened.get(late.id)!.takeover).toBeUndefined()
  })

  it('cancels only queued actions', () => {
    const store = new ActionStore(file())
    const queued = store.submit(request({ actionId: 'a' }))
    const running = store.submit(request({ actionId: 'b' }))
    store.update(running.id, { state: 'running' })
    expect(store.cancel(queued.id)!.state).toBe('cancelled')
    expect(store.cancel(running.id)!.state).toBe('running')
  })
})

describe('runner reads and answers', () => {
  const read = (actionId: string, overrides: Partial<ActionRequest> = {}) =>
    request({ actionId, kind: 'read_comments', content: '', request: { postId: '1' }, ...overrides })
  const reply = (actionId: string, overrides: Partial<ActionRequest> = {}) =>
    request({ actionId, kind: 'reply_comment', request: { postId: '1', commentId: '2' }, ...overrides })
  function social(store: ActionStore, script: Script) {
    const notify = vi.fn().mockResolvedValue(undefined)
    const instance = new Executor({ store, runnerPrivateKey: runner.privateKey, scripts: { tiktok: { read_comments: script, reply_comment: script } },
      download: async () => ({ files: [], cleanup: async () => {} }), notify })
    return { instance, notify }
  }

  it('runs publishing first, then a person signing in, then approved answers, then reads', () => {
    const store = new ActionStore(file())
    for (const action of [read('read'), reply('reply'), request({ actionId: 'login', kind: 'login' }), request({ actionId: 'post' })]) store.submit(action)
    const order: string[] = []
    for (let next = store.next(); next; next = store.next()) {
      order.push(next.actionId)
      store.update(next.id, { state: 'running' })
    }
    expect(order).toEqual(['post', 'login', 'reply', 'read'])
  })

  it('returns what a read found, and forgets it after half an hour', async () => {
    let now = new Date('2026-12-01T10:00:00.000Z')
    const path = file()
    const store = new ActionStore(path, () => now)
    const action = store.submit(read('read'))
    await social(store, async () => ({ result: { kind: 'comments', comments: [] } })).instance.tick()
    expect(actionView(store.get(action.id)!)).toMatchObject({ state: 'succeeded', result: { kind: 'comments', comments: [] }, receipt: undefined })
    now = new Date('2026-12-01T10:31:00.000Z')
    store.submit(read('later'))
    expect(store.get(action.id)!.result).toBeUndefined()
    expect(readFileSync(path, 'utf8')).not.toContain('"result"')
  })

  it('never shows a person a read or an answer: it fails with `challenge` and tells them', async () => {
    const store = new ActionStore(file())
    const action = store.submit(reply('reply'))
    const { instance, notify } = social(store, async (context) => { await context.needHuman('captcha', async () => true) })
    await instance.tick()
    expect(store.get(action.id)).toMatchObject({ state: 'failed', error: { code: 'challenge' } })
    expect(notify).toHaveBeenCalledOnce()
  })

  it('refuses the visible step of a send the engine gave up on, or one past its deadline', async () => {
    const store = new ActionStore(file())
    const abandoned = store.submit(reply('one'))
    await social(store, async (context) => { expect(store.cancel(abandoned.id)!.state).toBe('running'); context.visible() }).instance.tick()
    expect(store.get(abandoned.id)).toMatchObject({ state: 'failed', error: { code: 'abandoned' } })
    expect(store.get(abandoned.id)!.visibleAt).toBeUndefined()

    const script = vi.fn()
    const late = store.submit(reply('two', { request: { postId: '1', commentId: '2', notAfter: '2000-01-01T00:00:00.000Z' } }))
    await social(store, script).instance.tick()
    expect(store.get(late.id)).toMatchObject({ state: 'failed', error: { code: 'too_late' } })
    expect(script).not.toHaveBeenCalled()

    const slow = store.submit(reply('three', { request: { postId: '1', commentId: '2', notAfter: new Date(Date.now() + 30).toISOString() } }))
    await social(store, async (context) => { await new Promise(resolve => setTimeout(resolve, 60)); context.visible() }).instance.tick()
    expect(store.get(slow.id)).toMatchObject({ state: 'failed', error: { code: 'too_late' } })
  })

  it('refuses a request it does not know, so an older engine or runner fails cleanly', () => {
    expect(actionRequestSchema.safeParse(reply('one', { request: { postId: '../x' } })).success).toBe(false)
    expect(actionRequestSchema.safeParse({ ...reply('one'), request: { postId: '1', url: 'https://example.com' } }).success).toBe(false)
    expect(actionRequestSchema.safeParse({ ...reply('one'), kind: 'delete_post' }).success).toBe(false)
  })
})

describe('totp', () => {
  // RFC 6238 test vector: seed "12345678901234567890", SHA-1, T = 59 s.
  it('matches the RFC 6238 vector', () => {
    expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082')
    expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1_111_111_109_000)).toBe('081804')
  })
})

describe('runner profiles', () => {
  it('removes an account\'s profile directory and nothing beside it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'profiles-'))
    const other = '7c2a5d1f-9b63-4e4d-8c8f-3a2b4d5e6f70'
    for (const id of [accountId, other]) {
      mkdirSync(join(directory, id, 'Default'), { recursive: true })
      writeFileSync(join(directory, id, 'Default', 'Cookies'), 'session')
    }
    const profiles = new Profiles(directory)
    await profiles.remove(accountId)
    expect(existsSync(join(directory, accountId))).toBe(false)
    expect(existsSync(join(directory, other, 'Default', 'Cookies'))).toBe(true)
    await profiles.remove(accountId)
    await expect(profiles.remove('../x')).rejects.toThrow('Invalid account ID')
  })

  it('drops the locks a killed Chromium left, and nothing else of the profile', () => {
    const directory = mkdtempSync(join(tmpdir(), 'profiles-'))
    const other = '7c2a5d1f-9b63-4e4d-8c8f-3a2b4d5e6f70'
    for (const id of [accountId, other]) {
      mkdirSync(join(directory, id, 'Default'), { recursive: true })
      writeFileSync(join(directory, id, 'Default', 'Cookies'), 'session')
    }
    // As Chromium makes them: links whose target is no file. The host has another name since.
    symlinkSync('compute-old-22476', join(directory, accountId, 'SingletonLock'))
    symlinkSync('1234567890', join(directory, accountId, 'SingletonCookie'))
    symlinkSync('/tmp/gone/SingletonSocket', join(directory, accountId, 'SingletonSocket'))
    writeFileSync(join(directory, 'note.txt'), 'not a profile')
    const profiles = new Profiles(directory)
    expect(profiles.clearStaleLocks()).toBe(1)
    expect(readdirSync(join(directory, accountId))).toEqual(['Default'])
    expect(readFileSync(join(directory, accountId, 'Default', 'Cookies'), 'utf8')).toBe('session')
    expect(profiles.clearStaleLocks()).toBe(0)
  })

  const otherAccount = '7c2a5d1f-9b63-4e4d-8c8f-3a2b4d5e6f70'
  function fakeContext(close: () => Promise<void> = async () => undefined) {
    return { close, pages: () => [], browser: () => null, newPage: vi.fn() } as unknown as BrowserContext
  }

  it('clears the lock of a dead browser before opening its profile again', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'profiles-'))
    mkdirSync(join(directory, accountId, 'Default'), { recursive: true })
    writeFileSync(join(directory, accountId, 'Default', 'Cookies'), 'session')
    // Left by a browser that exited 21 on a lock it could not attribute to a dead process.
    symlinkSync('runner-3126', join(directory, accountId, 'SingletonLock'))
    symlinkSync('1234567890', join(directory, accountId, 'SingletonCookie'))
    symlinkSync('/tmp/gone/SingletonSocket', join(directory, accountId, 'SingletonSocket'))
    const seen: string[][] = []
    const launch = vi.fn(async (dir: string) => {
      seen.push(readdirSync(dir))
      return fakeContext()
    })
    const profiles = new Profiles(directory, undefined, launch)
    await profiles.context(accountId)
    expect(seen).toEqual([['Default']])
    expect(readFileSync(join(directory, accountId, 'Default', 'Cookies'), 'utf8')).toBe('session')
    await profiles.context(accountId)
    expect(launch).toHaveBeenCalledTimes(1)
    await profiles.close()
  })

  it('runs profile operations one at a time, closing before the next launch', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'profiles-'))
    const order: string[] = []
    let active = 0
    let most = 0
    const step = async (name: string) => {
      active++
      most = Math.max(most, active)
      order.push(name)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
    }
    const launch = vi.fn(async (dir: string) => {
      const name = dir === join(directory, accountId) ? 'A' : 'B'
      await step(`launch ${name}`)
      return fakeContext(async () => { await step(`close ${name}`) })
    })
    const profiles = new Profiles(directory, undefined, launch)
    await Promise.all([profiles.context(accountId), profiles.context(otherAccount), profiles.close(), profiles.context(accountId)])
    expect(most).toBe(1)
    expect(launch).toHaveBeenCalledTimes(3)
    expect(order).toEqual(['launch A', 'close A', 'launch B', 'close B', 'launch A'])
  })

  it('opens one browser when two actions ask for the same profile at once', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'profiles-'))
    const launch = vi.fn(async () => fakeContext())
    const profiles = new Profiles(directory, undefined, launch)
    const [one, two] = await Promise.all([profiles.context(accountId), profiles.context(accountId)])
    expect(one).toBe(two)
    expect(launch).toHaveBeenCalledTimes(1)
    await profiles.close()
  })
})

describe('runner API', () => {
  const token = 'r'.repeat(40)
  async function serve() {
    const { createServer } = await import('node:http')
    const { toNodeHandler } = await import('h3/node')
    const { createRunnerApp } = await import('../src/runner/http.js')
    const store = new ActionStore(file())
    const wake = vi.fn()
    const profiles = { remove: vi.fn().mockResolvedValue(undefined) }
    const server = createServer(toNodeHandler(createRunnerApp(store, token, wake, profiles, { publicKey: 'test' })))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    return { base, wake, store, profiles, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
  }

  it('needs the token, accepts actions once and never returns the secret', async () => {
    const { base, wake, close } = await serve()
    try {
      const post = (headers: Record<string, string>, body: unknown) => fetch(`${base}/v1/actions`, { method: 'POST', headers, body: JSON.stringify(body) })
      expect((await post({}, request())).status).toBe(401)
      const accepted = await post({ authorization: `Bearer ${token}` }, request())
      expect(accepted.status).toBe(202)
      const view = await accepted.json() as { id: string, state: string }
      expect(view.state).toBe('queued')
      expect(wake).toHaveBeenCalled()
      expect(await (await fetch(`${base}/v1/info`, { headers: { authorization: `Bearer ${token}` } })).json()).toEqual({ publicKey: 'test' })
      expect((await fetch(`${base}/v1/info`)).status).toBe(401)
      const again = await (await post({ authorization: `Bearer ${token}` }, request())).json() as { id: string }
      expect(again.id).toBe(view.id)
      const read = await fetch(`${base}/v1/actions/${view.id}`, { headers: { authorization: `Bearer ${token}` } })
      expect(await read.text()).not.toContain(sealed.ciphertext.toString('base64'))
      expect((await post({ authorization: `Bearer ${token}` }, { ...request(), extra: true })).status).toBe(400)
      expect((await fetch(`${base}/v1/actions/${view.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(200)
    } finally {
      await close()
    }
  })

  it('removes an erased account: its actions with the sealed login, then its profile; 409 while it acts', async () => {
    const { base, store, profiles, close } = await serve()
    const remove = () => fetch(`${base}/v1/accounts/${accountId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })
    try {
      expect((await fetch(`${base}/v1/accounts/${accountId}`, { method: 'DELETE' })).status).toBe(401)
      const running = store.submit(request())
      store.submit(request({ actionId: 'attempt-2', kind: 'login' }))
      store.update(running.id, { state: 'running' })
      expect((await remove()).status).toBe(409)
      expect(profiles.remove).not.toHaveBeenCalled()
      store.update(running.id, { state: 'succeeded' })
      const removed = await remove()
      expect(removed.status).toBe(200)
      expect(await removed.json()).toEqual({ removed: true, actions: 2 })
      expect(profiles.remove).toHaveBeenCalledWith(accountId)
      expect(store.get(running.id)).toBeUndefined()
      // Again: nothing left, still removed.
      expect(await (await remove()).json()).toEqual({ removed: true, actions: 0 })
      expect((await fetch(`${base}/v1/accounts/not-a-uuid`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status).toBe(400)
    } finally {
      await close()
    }
  })
})
