import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runXClient } from '../src/runner/x-comment.js'
import { postXComment, xStatus, type XTransport } from '../src/x-comment.js'

const now = new Date('2030-01-01T10:00:00Z')
const cutoff = new Date(now.getTime() - 7 * 86400_000)
const id = (date: Date) => (BigInt(date.getTime() - 1288834974657) << 22n).toString()
const input = { channelId: '11111111-1111-4111-8111-111111111111', handle: 'example', text: 'Una prova.\nSeconda riga.',
  targetUrl: `https://x.com/other/status/${id(new Date(now.getTime() - 1000))}` }
const url = `https://x.com/example/status/${id(now)}`
const send = (postComment: XTransport['postComment'], targetUrl = input.targetUrl) =>
  postXComment({ postComment }, { ...input, targetUrl }, now, cutoff)

describe('X engagement adapter', () => {
  it('passes the exact target and text once and validates the receipt', async () => {
    const post = vi.fn(async () => ({ url }))
    expect(await send(post)).toEqual({ kind: 'sent', externalId: id(now), url })
    expect(post.mock.calls).toEqual([[input.targetUrl, input.text]])
    expect(await send(async () => ({ url: input.targetUrl }))).toMatchObject({ kind: 'uncertain' })
    expect(xStatus('https://x.com.example.org/test/status/123456')).toBeNull()
  })
  it('refuses posts at or beyond seven days before contacting the client', async () => {
    const post = vi.fn()
    for (const age of [0, 1]) {
      expect(await send(post, `https://x.com/other/status/${id(new Date(cutoff.getTime() - age))}`)).toMatchObject({ code: 'target_too_old' })
    }
    expect(post).not.toHaveBeenCalled()
  })
  it.each(['login_challenge', 'captcha', 'two_factor', 'rate_limited'] as const)('stops on %s without retry', async (code) => {
    const post = vi.fn(async () => ({ code }))
    expect(await send(post)).toMatchObject({ kind: 'failed', code: 'needs_owner', retryable: false })
    expect(post).toHaveBeenCalledTimes(1)
  })
  it('pins the runner to the configured account and passes the request on stdin only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'x-client-'))
    try {
      const file = join(dir, 'client')
      await writeFile(file, `#!/bin/sh
read -r request
[ "$#" = 0 ] && [ "$request" = '${JSON.stringify(input)}' ] && [ -z "$UNRELATED" ] || exit 1
echo '{"code":"captcha"}'
`, { mode: 0o700 })
      const env = { X_COMMENT_CLIENT: file, X_COMMENT_HANDLE: input.handle, X_COMMENT_CHANNEL_ID: input.channelId, UNRELATED: 'unused' }
      expect(await runXClient({ ...input, handle: 'other' }, env)).toEqual({ code: 'client_unavailable' })
      expect(await runXClient(input, env)).toEqual({ code: 'captcha' })
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('reports a missing or non-executable client as unavailable, not as an uncertain send', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'x-client-'))
    try {
      const base = { X_COMMENT_HANDLE: input.handle, X_COMMENT_CHANNEL_ID: input.channelId }
      expect(await runXClient(input, { ...base, X_COMMENT_CLIENT: join(dir, 'missing') })).toEqual({ code: 'client_unavailable' })
      const file = join(dir, 'not-executable')
      await writeFile(file, '#!/bin/sh\n', { mode: 0o600 })
      expect(await runXClient(input, { ...base, X_COMMENT_CLIENT: file })).toEqual({ code: 'client_unavailable' })
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
  it('fails closed without a channel binding and discards thrown client details', async () => {
    expect(await runXClient(input, {})).toEqual({ code: 'client_unavailable' })
    const post = vi.fn(async () => { throw new Error('private diagnostic') })
    const result = await send(post)
    expect(result.kind).toBe('uncertain')
    expect(JSON.stringify(result)).not.toContain('private diagnostic')
    expect(post).toHaveBeenCalledTimes(1)
  })
})
