import { describe, expect, it } from 'vitest'
import { linkedMessage } from '../src/platforms/whatsapp/baileys.js'
import { linkedMessageId, linkedRecipientPattern } from '../src/platforms/whatsapp/linked.js'

const own = new Set(['393200000001'])
const key = { remoteJid: '393401234567@s.whatsapp.net', id: 'ABC', fromMe: false }
const base = { key, messageTimestamp: 1_893_492_000, pushName: 'Mario' }

describe('messages of a linked WhatsApp', () => {
  it('reads a text from a one-to-one chat', () => {
    expect(linkedMessage({ ...base, message: { conversation: 'Ciao' } }, own)).toEqual({ externalId: 'ABC', fromMe: false, text: 'Ciao', attachments: [],
      sentAt: new Date(1_893_492_000_000), customer: { userId: null, phone: '393401234567', name: 'Mario', username: null } })
  })

  it('keeps both addresses of a person WhatsApp names by a private ID', () => {
    const message = { ...base, key: { ...key, remoteJid: '99887766554433@lid', remoteJidAlt: '393401234567@s.whatsapp.net' }, message: { conversation: 'Ciao' } }
    expect(linkedMessage(message, own)?.customer).toMatchObject({ userId: '99887766554433@lid', phone: '393401234567' })
  })

  it('names the other person, not the owner, on what the owner wrote', () => {
    expect(linkedMessage({ ...base, key: { ...key, fromMe: true }, message: { conversation: 'Eccomi' } }, own))
      .toMatchObject({ fromMe: true, customer: { phone: '393401234567', name: null } })
  })

  it('flags media for a person, keeping the caption', () => {
    expect(linkedMessage({ ...base, message: { imageMessage: { caption: 'Questo?' } } }, own)).toMatchObject({ text: 'Questo?', attachments: [{ type: 'image' }] })
    expect(linkedMessage({ ...base, message: { pollCreationMessage: { name: 'x' } } }, own)).toMatchObject({ text: '', attachments: [{ type: 'unsupported' }] })
  })

  it.each([
    ['a group', '120363000000000000@g.us'],
    ['a status', 'status@broadcast'],
    ['a channel', '120363000000000000@newsletter'],
    ['the chat with itself', '393200000001@s.whatsapp.net'],
  ])('ignores %s', (_name, remoteJid) => {
    expect(linkedMessage({ ...base, key: { ...key, remoteJid }, message: { conversation: 'x' } }, own)).toBeNull()
  })

  it('ignores reactions and protocol traffic', () => {
    expect(linkedMessage({ ...base, message: { reactionMessage: { text: '👍' } } }, own)).toBeNull()
    expect(linkedMessage({ ...base, message: { protocolMessage: {} } }, own)).toBeNull()
    expect(linkedMessage({ ...base }, own)).toBeNull()
  })

  it('addresses phone numbers and private IDs only', () => {
    expect(['393401234567', '99887766554433@lid'].every(value => linkedRecipientPattern.test(value))).toBe(true)
    expect(['IT.123', '1@g.us', 'x@s.whatsapp.net'].some(value => linkedRecipientPattern.test(value))).toBe(false)
    expect(linkedMessageId('a')).toMatch(/^3EB0[0-9A-F]{18}$/)
    expect(linkedMessageId('a')).toBe(linkedMessageId('a'))
  })
})
