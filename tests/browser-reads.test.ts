import { describe, expect, it, vi } from 'vitest'
import { browserCommentInterval, matchStored, previewMatches } from '../src/browser-reads.js'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import { RunnerError, type RunnerAction, type RunnerClient } from '../src/platforms/browser/runner-client.js'
import { BrowserBlocked, type ReplyInput } from '../src/platforms/types.js'

const accountId = '6b1f4c0e-8a52-4d3c-9b7e-2f1a3c4d5e6f'
const browserAccount = { id: accountId, handle: 'bottega', sealed: { ephemeralPublicKey: Buffer.alloc(32, 1), nonce: Buffer.alloc(12, 2), ciphertext: Buffer.alloc(40, 3) } }
const channel = { id: 'c', kind: 'reddit_account' as const, externalId: 'bottega' }
const view = (state: RunnerAction['state'], extra: Partial<RunnerAction> = {}): RunnerAction => ({
  id: '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a', actionId: 'reply-r-1', kind: 'reply_comment', accountId, state, visible: false, ...extra })

function reddit(runner: Partial<Record<keyof RunnerClient, unknown>>, options = { pollMs: 0, sendWaitMs: 60_000, readWaitMs: 60_000 }) {
  return new BrowserAdapter(runner as unknown as RunnerClient, browserRules.reddit, options)
}

const input = (overrides: Partial<ReplyInput> = {}): ReplyInput => ({
  channel, token: '', browserAccount, attemptId: 'r-1', postExternalId: 't3_abc', targetExternalId: 't1_one', text: 'Grazie', ...overrides,
})

describe('a reply through the runner', () => {
  it('is submitted once by its try, and sent when the runner saw it', async () => {
    const submit = vi.fn().mockResolvedValue(view('succeeded', { visible: true, receipt: { externalId: 't1_two' } }))
    expect(await reddit({ submit }).reply!(null, input())).toEqual({ kind: 'sent', externalId: 't1_two' })
    expect(submit).toHaveBeenCalledOnce()
    expect(submit.mock.calls[0]![0]).toMatchObject({ actionId: 'reply-r-1', kind: 'reply_comment', content: 'Grazie',
      request: { postId: 't3_abc', commentId: 't1_one', notAfter: expect.any(String) } })
  })

  it('is failed only when nothing can have been made visible, and uncertain otherwise', async () => {
    const outcome = (submit: unknown, extra: Partial<ReplyInput> = {}) => reddit({ submit }).reply!(null, input(extra))
    expect(await outcome(vi.fn().mockRejectedValue(new RunnerError('unreachable', 'x')))).toMatchObject({ kind: 'failed', retryable: true })
    expect(await outcome(vi.fn().mockRejectedValue(new RunnerError('rejected', 'x')))).toMatchObject({ kind: 'failed', retryable: false, code: 'runner_outdated' })
    expect(await outcome(vi.fn().mockRejectedValue(new RunnerError('lost', 'x')))).toMatchObject({ kind: 'uncertain', code: 'runner_lost' })
    expect(await outcome(vi.fn().mockResolvedValue(view('uncertain', { visible: true, error: { code: 'script_error', detail: 'x' } }))))
      .toMatchObject({ kind: 'uncertain', code: 'script_error' })
    expect(await outcome(vi.fn().mockResolvedValue(view('failed', { error: { code: 'challenge', detail: 'x' } }))))
      .toMatchObject({ kind: 'failed', retryable: false, code: 'challenge' })
    const submit = vi.fn()
    expect(await outcome(submit, { deadlineInMs: () => 0 })).toMatchObject({ kind: 'failed', code: 'too_late' })
    expect(submit).not.toHaveBeenCalled()
  })

  it('is withdrawn when the runner does not get to it, and not while the withdrawal is unconfirmed', async () => {
    const queued = view('queued')
    const confirmed = reddit({ submit: vi.fn().mockResolvedValue(queued), get: vi.fn().mockResolvedValue(queued),
      cancel: vi.fn().mockResolvedValue(view('cancelled')) }, { pollMs: 1, sendWaitMs: -1, readWaitMs: 1 })
    expect(await confirmed.reply!(null, input())).toMatchObject({ kind: 'failed', retryable: true, code: 'runner_busy' })

    const get = vi.fn().mockResolvedValue(view('succeeded', { visible: true, receipt: { externalId: 't1_two' } }))
    const unconfirmed = reddit({ submit: vi.fn().mockResolvedValue(queued), get, cancel: vi.fn().mockRejectedValue(new RunnerError('lost', 'x')) },
      { pollMs: 1, sendWaitMs: -1, readWaitMs: 1 })
    expect(await unconfirmed.reply!(null, input())).toEqual({ kind: 'sent', externalId: 't1_two' })
  })

  it('says why a read could not be made', async () => {
    const read = (submit: unknown) => reddit({ submit }).responses!(null, { channel, token: '', browserAccount, externalId: 't3_abc' })
    await expect(read(vi.fn().mockRejectedValue(new RunnerError('rejected', 'x')))).rejects.toMatchObject({ code: 'runner_outdated' })
    await expect(read(vi.fn().mockResolvedValue(view('failed', { error: { code: 'challenge', detail: 'x' } })))).rejects.toBeInstanceOf(BrowserBlocked)
    expect(await reddit({}).responses!(null, { channel, token: '', browserAccount, externalId: 'runner:123' })).toMatchObject({ kind: 'unavailable' })
  })

  it('tells a browser that did not open from a page that did not go as expected', async () => {
    const failed = (detail: string, code = 'script_error') => vi.fn().mockResolvedValue(view('failed', { error: { code, detail } }))
    const read = (submit: unknown) => reddit({ submit }).responses!(null, { channel, token: '', browserAccount, externalId: 't3_abc' })
    const closed = 'browserType.launchPersistentContext: Target page, context or browser has been closed'
    await expect(read(failed(closed))).rejects.toMatchObject({ code: 'browser_failed' })
    await expect(read(failed('locator.click: Timeout 30000ms exceeded'))).rejects.toMatchObject({ code: 'script_error' })
    await expect(read(failed(closed, 'layout_changed'))).rejects.toMatchObject({ code: 'layout_changed' })
    // An approved answer is not sent again by itself.
    expect(await reddit({ submit: failed(closed) }).reply!(null, input())).toMatchObject({ kind: 'failed', retryable: false, code: 'browser_failed' })
    const seen = view('uncertain', { visible: true, error: { code: 'script_error', detail: closed } })
    expect(await reddit({ submit: vi.fn().mockResolvedValue(seen) }).reply!(null, input())).toMatchObject({ kind: 'uncertain', code: 'script_error' })
  })

  it('does not take the same words under another pin comment for this reply', async () => {
    const comment = (id: string, parentId: string | null, text: string, fromAccount = false) => ({ id, parentId, authorName: null, authorHandle: null, text, at: null, likes: null, fromAccount })
    const look = (comments: ReturnType<typeof comment>[]) => new BrowserAdapter({ find: async () => null,
      submit: async () => view('succeeded', { kind: 'read_comments', result: { kind: 'comments', comments } }) } as unknown as RunnerClient, browserRules.pinterest, { pollMs: 0 })
      .findReply!(null, { channel: { ...channel, kind: 'pinterest_account' }, token: '', browserAccount, attemptId: 'r-1', postExternalId: '987', targetExternalId: 'one',
        text: 'Grazie', since: new Date(), excludeExternalIds: [] })
    const elsewhere = [comment('one', null, 'Bello'), comment('two', null, 'Utile'), comment('mine', 'two', 'Grazie', true)]
    expect(await look(elsewhere)).toMatchObject({ kind: 'ambiguous' })
    expect(await look([comment('one', null, 'Bello'), comment('mine', 'one', 'Grazie', true)])).toMatchObject({ kind: 'found', externalId: 'mine' })
    expect(await look([comment('one', null, 'Bello')])).toEqual({ kind: 'not_found' })
  })

  it('has only what the site has', () => {
    const x = new BrowserAdapter({} as RunnerClient, browserRules.x)
    expect(x.reply).toBeDefined()
    expect(x.sendMessage).toBeUndefined()
    expect(x.messageRules).toBeUndefined()
  })
})

describe('telling what is new in a conversation', () => {
  const page = (...messages: Array<[string, boolean]>) => messages.map(([text, fromChannel]) => ({ externalId: '', fromChannel, text, sentAt: new Date(0), attachments: [] }))
  const stored = (...messages: Array<[string, boolean]>) => messages.map(([text, out]) => ({ externalId: `m_${text}`, direction: out ? 'out' as const : 'in' as const, text }))

  it('matches stored messages in order, so a repeated word is the new one', () => {
    expect([...matchStored(stored(['ciao', false], ['ok', true]), page(['ciao', false], ['ok', true], ['ok', false]))]).toEqual([0, 1])
    expect([...matchStored(stored(['ok', false]), page(['ok', false], ['ok', false]))]).toEqual([0])
    expect([...matchStored([], page(['ciao', false]))]).toEqual([])
  })

  it('knows the list\'s snippet of a stored message', () => {
    expect(previewMatches('You: Sì, fino alle…', 'Sì, fino alle 13.')).toBe(true)
    expect(previewMatches('E domani?', 'Sì, fino alle 13.')).toBe(false)
    expect(previewMatches(null, 'Sì')).toBe(false)
  })

  it('reads older posts\' comments less often', () => {
    const published = new Date('2030-01-01T00:00:00Z')
    const after = (hours: number) => browserCommentInterval(published, new Date(published.getTime() + hours * 3_600_000)) / 3_600_000
    expect([after(1), after(30), after(200)]).toEqual([4, 12, 48])
  })
})
