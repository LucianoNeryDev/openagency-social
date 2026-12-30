import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import makeWASocket, { initAuthCreds, type SignalKeyStore, type SignalRepositoryWithLIDStore, type WASocket } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { changeBlock, relay } from '../src/platforms/whatsapp/baileys.js'
import { WriteRefusedError } from '../src/platforms/whatsapp/linked.js'

// Baileys itself, connected to a server that only listens: `relay` counts on
// when the library reads a message's extra parts, which an update could change,
// and on the event with which it hears the server's answer.

const recipient = '393401234567@s.whatsapp.net'
let server: Server
let wire: Duplex | undefined
let socket: WASocket
/** WebSocket frames the library wrote, and whether each left in the same turn as the last look. */
let frames: Array<{ sameTurn: boolean }>
let looking: boolean
let encrypting: Promise<void>
let encrypted: () => void
let asked: number

beforeEach(async () => {
  frames = []
  looking = false
  asked = 0
  encrypting = new Promise((resolve) => { encrypted = resolve })
  server = createServer()
  server.on('upgrade', (request, stream) => {
    wire = stream
    stream.on('error', () => {}).resume()
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    stream.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const none = async () => null
  const repository = {
    lidMapping: { getLIDForPN: none, getPNForLID: none, getLIDsForPNs: none, storeLIDPNMappings: async () => {} },
    validateSession: async () => ({ exists: true }),
    async encryptMessage() {
      asked++
      await encrypting
      return { type: 'msg', ciphertext: Buffer.from('sealed') }
    },
  } as unknown as SignalRepositoryWithLIDStore
  const keys: SignalKeyStore = { get: async () => ({}), set: async () => {} }
  const devices: Record<string, unknown> = Object.fromEntries(['393401234567', '393200000001'].map(user => [`${user}@s.whatsapp.net`, [{ user, server: 's.whatsapp.net', device: 0 }]]))
  const quiet = { level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} }
  socket = makeWASocket({ waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, logger: quiet, makeSignalRepository: () => repository,
    auth: { creds: { ...initAuthCreds(), me: { id: '393200000001:7@s.whatsapp.net' } }, keys },
    userDevicesCache: { get: async <T>(key: string) => devices[key] as T, set: async () => {}, del: async () => {}, flushAll: async () => {} } })
  const client = socket.ws as unknown as { isOpen: boolean, socket: { send: (...args: unknown[]) => void } }
  await vi.waitFor(() => expect(client.isOpen).toBe(true))
  const send = client.socket.send.bind(client.socket)
  client.socket.send = (...args) => {
    frames.push({ sameTurn: looking })
    send(...args)
  }
})
afterEach(async () => {
  // This server never says goodbye, which the library would wait for.
  wire?.destroy()
  await socket.end(undefined)
  await new Promise(resolve => server.close(resolve))
})

/** Hands over a text whose encryption waits, and says how many frames had left by then. */
async function sending(look: () => void, edit?: '1' | '7') {
  const work = relay(socket, recipient, { conversation: 'Ciao' }, '3EB0ABC', () => {
    looking = true
    queueMicrotask(() => { looking = false })
    look()
  }, edit)
  work.catch(() => {})
  await vi.waitFor(() => expect(asked).toBeGreaterThan(0))
  return { work, before: frames.length }
}

/** WhatsApp's server answers a message. */
const answer = (attrs: Record<string, string>) => socket.ws.emit(answered, { tag: 'ack', attrs: { class: 'message', from: recipient, ...attrs } })
const answered = 'CB:ack,class:message'
const kinds = [['a message', undefined], ['a correction', '1'], ['a deletion', '7']] as const

it.each(kinds)('looks for the last time once %s is prepared, in the same turn as the write', async (_name, edit) => {
  const look = vi.fn()
  const { work, before } = await sending(look, edit)
  expect(look).not.toHaveBeenCalled()
  encrypted()
  await vi.waitFor(() => expect(frames.length).toBeGreaterThan(before))
  answer({ id: '3EB0ABC' })
  await work
  expect(look).toHaveBeenCalledOnce()
  expect(frames[before]).toEqual({ sameTurn: true })
})

it('writes nothing when that look says no', async () => {
  const { work, before } = await sending(() => { throw new Error('Given up on') })
  encrypted()
  await expect(work).rejects.toThrow('Given up on')
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(frames).toHaveLength(before)
})

it.each(kinds)('is done with %s once the server took it, not once it was written', async (_name, edit) => {
  // The library listens for the same thing.
  const listening = socket.ws.listenerCount(answered)
  expect(listening).toBeGreaterThan(0)
  const { work, before } = await sending(() => {}, edit)
  let done = false
  void work.then(() => { done = true })
  encrypted()
  await vi.waitFor(() => expect(frames.length).toBeGreaterThan(before))
  answer({ id: 'another' })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(done).toBe(false)
  answer({ id: '3EB0ABC' })
  await work
  expect(socket.ws.listenerCount(answered)).toBe(listening)
})

it.each([['463', 'WhatsApp refused it (463)'], ['Mario Rossi', 'WhatsApp refused it'], ['463 Mario', 'WhatsApp refused it']])('repeats of a refusal only WhatsApp\'s own number: %s', async (error, said) => {
  const { work, before } = await sending(() => {})
  encrypted()
  await vi.waitFor(() => expect(frames.length).toBeGreaterThan(before))
  answer({ id: '3EB0ABC', error })
  await expect(work).rejects.toThrow(new WriteRefusedError(said))
  await expect(work).rejects.toBeInstanceOf(WriteRefusedError)
})

it('does not take an answer that never came for a refusal', async () => {
  const { work, before } = await sending(() => {})
  encrypted()
  await vi.waitFor(() => expect(frames.length).toBeGreaterThan(before))
  wire?.destroy()
  await expect(work).rejects.toThrow('The connection ended')
  await expect(work).rejects.not.toBeInstanceOf(WriteRefusedError)
})

describe('a block', () => {
  /** Asks the library for one, and says how WhatsApp's server answers it. */
  async function asking() {
    // The next number the library gives a request of its own.
    const tag = socket.generateMessageTag().replace(/\d+$/, last => String(Number(last) + 1))
    const before = frames.length
    const work = changeBlock(socket, '99887766554433@lid', 'unblock')
    work.catch(() => {})
    await vi.waitFor(() => expect(frames.length).toBeGreaterThan(before))
    return { work, reply: (content: unknown[]) => socket.ws.emit(`TAG:${tag}`, { tag: 'iq', attrs: { id: tag, type: content.length ? 'error' : 'result' }, content }) }
  }

  it('is done once the server says so', async () => {
    const { work, reply } = await asking()
    reply([])
    await work
  })

  it.each([['403', false], ['429', true], ['503', true]])('is refused when the server answers %s, in none of its words', async (code, passing) => {
    const { work, reply } = await asking()
    reply([{ tag: 'error', attrs: { code, text: 'Mario Rossi not allowed' } }])
    await expect(work).rejects.toMatchObject({ message: `WhatsApp refused it (${code})`, passing })
    await expect(work).rejects.toBeInstanceOf(WriteRefusedError)
  })

  it('stays open when the connection ends first', async () => {
    const { work } = await asking()
    wire?.destroy()
    await expect(work).rejects.not.toBeInstanceOf(WriteRefusedError)
  })
})
