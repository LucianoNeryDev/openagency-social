import { describe, expect, it, vi } from 'vitest'
import { BrowserAdapter } from '../src/platforms/browser/adapter.js'
import { codeOf, mediaNumber, ownPost, postAddresses } from '../src/platforms/browser/own-posts.js'
import { browserRules } from '../src/platforms/browser/rules.js'
import type { RunnerClient } from '../src/platforms/browser/runner-client.js'
import { showsCaption } from '../src/post-addresses.js'

const at = Date.parse('2026-12-20T10:00:00Z')
const tiktokId = (BigInt(at / 1_000) << 32n).toString()
const xId = (BigInt(at - 1_288_834_974_657) << 22n).toString()
const threadsCode = codeOf((BigInt(at - 1_314_220_021_721) << 23n).toString())

describe('what a post\'s address says', () => {
  it('tells when it was made', () => {
    expect(postAddresses.tiktok.writtenAt(tiktokId)).toBe(at)
    expect(postAddresses.x.writtenAt(xId)).toBe(at)
    expect(postAddresses.threads.writtenAt(threadsCode)).toBe(at)
    expect(postAddresses.linkedin.writtenAt(`urn:li:activity:${BigInt(at) << 22n}`)).toBe(at)
    expect(codeOf(mediaNumber(threadsCode)!)).toBe(threadsCode)
    for (const { writtenAt } of Object.values(postAddresses)) expect(writtenAt('not an id')).toBeNull()
  })

  it('tells whose it is, where it names the account', () => {
    expect(ownPost('x', 'Bottega', 'https://x.com/bottega/status/12')).toBe(true)
    expect(ownPost('x', 'bottega', 'https://x.com/mario/status/12')).toBe(false)
    expect(ownPost('threads', '@bottega', 'https://www.threads.com/@bottega/post/DQ')).toBe(true)
    expect(ownPost('threads', 'bottega', 'https://www.threads.com/@bottega2/post/DQ')).toBe(false)
    expect(ownPost('tiktok', 'bottega', 'https://www.tiktok.com/@bottega/photo/12?is=1')).toBe(true)
    expect(ownPost('tiktok', 'bottega', null)).toBe(false)
    // These addresses name nobody.
    expect(ownPost('reddit', 'bottega', null)).toBe(true)
    expect(ownPost('linkedin', 'bottega', null)).toBe(true)
  })

  it('leaves out what the account reposted, and dates a post by its ID', async () => {
    const posts = [{ id: tiktokId, text: 'Pane fresco', url: `https://www.tiktok.com/@bottega/video/${tiktokId}`, at: null },
      { id: '7', text: 'Altrui', url: 'https://www.tiktok.com/@mario/video/7', at: null }]
    const submit = vi.fn().mockResolvedValue({ id: 'r', actionId: 'a', kind: 'read_activity', accountId: 'x', state: 'succeeded', visible: false,
      result: { kind: 'activity', profile: { name: 'Bottega', description: null }, posts } })
    const adapter = new BrowserAdapter({ submit } as unknown as RunnerClient, browserRules.tiktok, { pollMs: 0 })
    const read = await adapter.accountActivity!(null, { channel: { id: 'c', kind: 'tiktok_account', externalId: 'bottega' }, token: '',
      browserAccount: { id: 'x', handle: 'bottega', sealed: { ephemeralPublicKey: Buffer.alloc(32), nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(40) } } } as never)
    expect(read.posts).toEqual([expect.objectContaining({ externalId: tiktokId, publishedAt: new Date(at) })])
  })
})

describe('a caption as a site shows it', () => {
  const caption = 'Pane fresco ogni mattina dalle sette, anche la domenica: passate a trovarci in via Roma'
  it('matches whole, cut short, or with the site\'s words after it', () => {
    expect(showsCaption(caption, caption)).toBe(true)
    expect(showsCaption(`${caption.slice(0, 70)}…`, caption)).toBe(true)
    expect(showsCaption('Ciao created by Bottega with original sound', 'Ciao')).toBe(true)
  })
  it('does not match other words, too few of them, or none', () => {
    expect(showsCaption('Pane fresco', caption)).toBe(false)
    expect(showsCaption(`Altro. ${caption}`, caption)).toBe(false)
    expect(showsCaption('created by Bottega', '')).toBe(false)
    expect(showsCaption(null, caption)).toBe(false)
  })
})
