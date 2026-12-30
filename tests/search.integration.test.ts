import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from 'h3/node'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import type { Database } from '../src/db/client.js'
import { channels, conversations, directMessages, jobs, postResponses, providerApps, type MessagingPlatform } from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { postgresFixture } from './fixtures/postgres.js'

// Looking for a person or for words in the stored conversations and comments.

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'
const token = 's'.repeat(48)

describe.skipIf(!required)('searching conversations and comments', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  let org: string
  let base: string
  let close: () => void
  const at = (minutes: number) => new Date(Date.parse('2030-01-01T10:00:00Z') + minutes * 60_000)

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values({ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' })
    const context = { db, adapters: new Map(), keyring: { activeKeyId: 'k1', keys: new Map() }, providerSecrets: new Map(), now: () => at(60) } as unknown as EngineContext
    const server = createServer(toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    close = () => server.close()
  }, 180_000)
  afterAll(async () => { close?.(); await fixture?.cleanup() }, 30_000)
  beforeEach(() => { org = `org-${randomUUID()}` })

  async function read(path: string, query: Record<string, string>, organizationId = org) {
    const result = await fetch(`${base}/v1/tenants/${organizationId}/${path}?${new URLSearchParams(query).toString()}`, { headers: { authorization: `Bearer ${token}` } })
    return { status: result.status, body: await result.json() as Record<string, unknown> }
  }
  async function channel(organizationId = org) {
    const [row] = await db.insert(channels).values({ organizationId, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page', externalId: randomUUID(), name: 'Bottega' }).returning()
    return row!
  }
  /** A conversation with its messages, a minute apart from `minute` on. */
  async function chat(channelId: string, minute: number, person: { platform?: MessagingPlatform, name?: string, username?: string, id?: string }, texts: Array<string | { text: string, deleted: true }>, organizationId = org) {
    const [row] = await db.insert(conversations).values({ organizationId, channelId, platform: person.platform ?? 'messenger', externalId: randomUUID(), participantName: person.name ?? null,
      participantUsername: person.username ?? null, participantExternalId: person.id ?? null, updatedTime: at(minute), lastMessageAt: at(minute + texts.length - 1) }).returning()
    await db.insert(directMessages).values(texts.map((value, index) => ({ organizationId, channelId, conversationId: row!.id, externalId: randomUUID(), direction: 'in' as const,
      text: typeof value === 'string' ? value : value.text, sentAt: at(minute + index), firstSeenAt: at(minute + index), deletedAt: typeof value === 'string' ? null : at(50) })))
    return row!.id
  }
  const found = (body: Record<string, unknown>) => (body.conversations as Array<{ id: string }>).map(value => value.id)

  it('finds a conversation by the person or by what was written, and says which message has the words', async () => {
    const { id } = await channel()
    const mario = await chat(id, 1, { name: 'Mario Rossi' }, ['Avete la torta al limone?', 'Anzi, il limone candito', 'Grazie'])
    const giulia = await chat(id, 10, { platform: 'instagram', username: 'giulia_rossi' }, ['Buongiorno'])
    const phone = await chat(id, 20, { platform: 'whatsapp', name: 'Ada', id: '393331234567' }, ['Ciao', { text: 'Sono Rossi, cancellato', deleted: true }])

    const rossi = await read('conversations', { search: ' ROSSI ' })
    expect(rossi).toMatchObject({ status: 200, body: { search: 'ROSSI', conversations: [{ id: giulia, match: null }, { id: mario, match: null, lastMessage: { text: 'Grazie' } }], next: null } })
    expect(found(rossi.body)).toEqual([giulia, mario])
    expect((await read('conversations', { search: 'limone' })).body.conversations).toEqual([expect.objectContaining({ id: mario,
      lastMessage: expect.objectContaining({ text: 'Grazie' }) as unknown, match: { id: expect.any(String) as unknown, direction: 'in', text: 'Anzi, il limone candito', sentAt: at(2).toISOString() } })])
    expect(found((await read('conversations', { search: '@giulia_' })).body)).toEqual([giulia])
    for (const number of ['+39 333 123 4567', '333 1234567', '(333) 123-45']) expect(found((await read('conversations', { search: number })).body), number).toEqual([phone])
    // Fewer digits are words like any others, and a deleted message is not searched.
    expect(found((await read('conversations', { search: '333' })).body)).toEqual([])
    expect(found((await read('conversations', { search: 'cancellato' })).body)).toEqual([])

    // Without a search nothing changes.
    const all = await read('conversations', {})
    expect(found(all.body)).toEqual([phone, giulia, mario])
    expect(all.body).not.toHaveProperty('search')
    expect((all.body.conversations as object[])[0]).not.toHaveProperty('match')
  })

  it('takes % and _ as themselves, goes on page by page, and stays in the channel and in the tenant', async () => {
    const { id } = await channel()
    const other = await channel()
    const sale = await chat(id, 1, { name: 'Uno' }, ['Lo sconto del 20% vale ancora?'])
    const wide = await chat(id, 5, { name: 'Due' }, ['Ne prendo 200'])
    const elsewhere = await chat(other.id, 9, { name: 'Tre' }, ['Sconto del 20% anche qui?'])
    const stranger = `org-${randomUUID()}`
    await chat((await channel(stranger)).id, 9, { name: 'Quattro' }, ['Il 20% altrove'], stranger)

    expect(found((await read('conversations', { search: '20%' })).body)).toEqual([elsewhere, sale])
    expect(found((await read('conversations', { search: '20%', channelId: id })).body)).toEqual([sale])
    expect(found((await read('conversations', { search: 'n_ prendo' })).body)).toEqual([])
    expect(found((await read('conversations', { search: 'prendo' })).body)).toEqual([wide])
    const first = await read('conversations', { search: '20%', limit: '1' })
    expect(found(first.body)).toEqual([elsewhere])
    const second = await read('conversations', { search: '20%', limit: '1', after: first.body.next as string })
    expect(found(second.body)).toEqual([sale])
    for (const search of ['', '   ', 'x'.repeat(101), 'a\u0000b']) expect((await read('conversations', { search })).status, JSON.stringify(search)).toBe(400)
  })

  it('finds comments by their text or author', async () => {
    const { id } = await channel()
    const [job] = await db.insert(jobs).values({ organizationId: org, postId: randomUUID(), revision: 1, channelId: id, payload: {} as never, payloadHash: 'x', publishAt: at(0), notBefore: at(0), state: 'published' }).returning()
    const comment = async (minute: number, text: string, author: { name?: string, handle?: string }, parent?: string) => {
      const [row] = await db.insert(postResponses).values({ organizationId: org, channelId: id, jobId: job!.id, externalId: `c-${minute}`, parentExternalId: parent ?? null, text, authorName: author.name ?? null,
        authorHandle: author.handle ?? null, publishedAt: at(minute), firstSeenAt: at(minute), updatedAt: at(minute) }).returning()
      return row!.id
    }
    const price = await comment(1, 'Quanto costa?', { name: 'Mario Rossi' })
    const praise = await comment(2, 'Che prezzo, costa pochissimo', { handle: 'rossi.ada' })
    await comment(3, 'Bella foto', { name: 'Luca' })
    const ids = async (search: string) => ((await read('responses', { search })).body.responses as Array<{ id: string }>).map(value => value.id)
    expect(await ids('COSTA')).toEqual([praise, price])
    expect(await ids('rossi')).toEqual([praise, price])
    expect(await ids('@rossi.ada')).toEqual([praise])
    expect(await ids('100%')).toEqual([])
    expect((await read('responses', { search: 'costa', limit: '1' })).body).toMatchObject({ search: 'costa', next: expect.any(String) as unknown })
    expect((await read('responses', { search: 'costa' }, `org-${randomUUID()}`)).body.responses).toEqual([])
    expect((await read('responses', {})).body).not.toHaveProperty('search')
    expect((await read('responses', {})).body).not.toHaveProperty('around')

    // The rest of the threads: what a found one answers, and what was answered to either.
    const answer = await comment(4, 'Venti euro', { name: 'Bottega' }, 'c-1')
    const thanks = await comment(5, 'Grazie!', { name: 'Mario Rossi' }, 'c-1')
    await comment(6, 'Anche a me', { name: 'Luca' }, 'c-3')
    const thread = async (search: string) => {
      const { body } = await read('responses', { search })
      return [body.responses, body.around].map(list => (list as Array<{ id: string }>).map(value => value.id))
    }
    expect(await thread('quanto')).toEqual([[price], [thanks, answer]])
    expect(await thread('venti')).toEqual([[answer], [thanks, price]])
    expect(await thread('rossi')).toEqual([[thanks, praise, price], [answer]])
    expect(await thread('pochissimo')).toEqual([[praise], []])
    expect(await thread('100%')).toEqual([[], []])
    await db.delete(jobs).where(eq(jobs.id, job!.id))
  })
})
