import { describe, expect, it } from 'vitest'
import { proto, WAMessageStubType } from 'baileys'
import { linkedChange, linkedMessage, linkedReaction, quotedContent } from '../src/platforms/whatsapp/baileys.js'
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
    expect(linkedMessage({ ...base, message: { invoiceMessage: { note: 'x' } } }, own)).toMatchObject({ text: '', attachments: [{ type: 'unsupported' }] })
  })

  it('keeps where a file is and its key apart from the attachment', () => {
    const mediaKey = new Uint8Array(32).fill(7)
    const file = { mimetype: 'application/pdf; charset=x', fileName: 'listino.pdf', directPath: '/v/t62/file', mediaKey }
    expect(linkedMessage({ ...base, message: { documentMessage: file } }, own)).toMatchObject({
      attachments: [{ type: 'file', name: 'listino.pdf', mediaId: 'linked', mimeType: 'application/pdf' }],
      media: { type: 'document', directPath: '/v/t62/file', mediaKey: Buffer.from(mediaKey).toString('base64'), mimeType: 'application/pdf' } })
    // A key of another length, or a path that is no path, leaves the kind alone.
    for (const broken of [{ ...file, mediaKey: new Uint8Array(3) }, { ...file, directPath: 'https://example.com/x' },
      { ...file, directPath: `/${'é'.repeat(1_500)}` }, { ...file, directPath: `/${'"'.repeat(1_500)}` }, { ...file, directPath: `/${'a'.repeat(2_000)}` }]) {
      const message = linkedMessage({ ...base, message: { documentMessage: broken } }, own)!
      expect(message.attachments).toEqual([{ type: 'file', name: 'listino.pdf' }])
      expect(message.media).toBeUndefined()
    }
    expect(linkedMessage({ ...base, message: { audioMessage: { ...file, mimetype: '<script>' } } }, own)!.media!.mimeType).toBe('application/octet-stream')
    // A player reads videos and voice messages in parts, which takes their length; other files come whole without one.
    const video = (fileLength: number | null) => linkedMessage({ ...base, message: { videoMessage: { ...file, mimetype: 'video/mp4', fileLength } } }, own)!.media
    expect(video(5_000)).toMatchObject({ type: 'video', sizeBytes: 5_000 })
    for (const length of [null, 0, -5]) expect(video(length)).not.toHaveProperty('sizeBytes')
    expect(linkedMessage({ ...base, message: { documentMessage: { ...file, fileLength: 5_000 } } }, own)!.media).not.toHaveProperty('sizeBytes')
  })

  it('says which message it answers, but not for an answer to a status', () => {
    const answer = (contextInfo: proto.IContextInfo) => linkedMessage({ ...base, message: { extendedTextMessage: { text: 'Sì', contextInfo } } }, own)!
    expect(answer({ stanzaId: 'XYZ', participant: '393200000001@s.whatsapp.net' })).toMatchObject({ text: 'Sì', replyToExternalId: 'XYZ' })
    expect(answer({ stanzaId: 'XYZ', remoteJid: 'status@broadcast' })).not.toHaveProperty('replyToExternalId')
    expect(answer({ stanzaId: 'X'.repeat(401) })).not.toHaveProperty('replyToExternalId')
    expect(answer({ isForwarded: true })).not.toHaveProperty('replyToExternalId')
    expect(linkedMessage({ ...base, message: { ephemeralMessage: { message: { imageMessage: { caption: 'Così', contextInfo: { stanzaId: 'XYZ' } } } } } }, own))
      .toMatchObject({ text: 'Così', replyToExternalId: 'XYZ' })
  })

  it('carries what it quotes: the words, or the kind of the file', () => {
    expect(quotedContent({ text: 'Aperti?', attachmentType: null })).toEqual({ conversation: 'Aperti?' })
    expect(quotedContent({ text: 'Questo?', attachmentType: 'image' })).toEqual({ imageMessage: { caption: 'Questo?' } })
    expect(quotedContent({ text: '', attachmentType: 'audio' })).toEqual({ audioMessage: {} })
    expect(quotedContent({ text: '', attachmentType: 'location' })).toEqual({ conversation: '' })
  })

  it('takes an album as its photos, and knows the copy of a photo sent in high definition', () => {
    const read = (message: proto.IMessage) => linkedMessage({ ...base, message }, own)
    const imageMessage = { mimetype: 'image/jpeg', directPath: '/v/t62/file', mediaKey: new Uint8Array(32) }
    const { AssociationType } = proto.MessageAssociation
    const associated = (associationType: number) => ({ messageContextInfo: { messageAssociation: { associationType, parentMessageKey: key } } })
    expect(read({ albumMessage: { expectedImageCount: 5 } })).toBeNull()
    expect(read({ imageMessage, ...associated(AssociationType.MEDIA_ALBUM) })).toMatchObject({ attachments: [{ type: 'image', mediaId: 'linked' }] })
    expect(read({ imageMessage, ...associated(AssociationType.MEDIA_ALBUM) })).not.toHaveProperty('copyOf')
    // The copy comes wrapped, or as it is, with the mark beside it or on the wrapper; whether it is stored depends on the first one.
    for (const copy of [{ associatedChildMessage: { message: { imageMessage } }, ...associated(AssociationType.HD_IMAGE_DUAL_UPLOAD) },
      { associatedChildMessage: { message: { imageMessage, ...associated(AssociationType.HD_IMAGE_DUAL_UPLOAD) } } },
      { videoMessage: { mimetype: 'video/mp4' }, ...associated(AssociationType.HD_VIDEO_DUAL_UPLOAD) }]) expect(read(copy)).toMatchObject({ copyOf: 'ABC', attachments: [{}] })
    expect(read({ pinInChatMessage: { key } })).toBeNull()
  })

  it('names a poll, an event and an invitation to a group', () => {
    const read = (message: proto.IMessage) => linkedMessage({ ...base, message }, own)!.attachments
    const poll = { name: 'Quando passi?', options: [{ optionName: 'Lunedì' }, { optionName: 'Martedì' }] }
    expect(read({ pollCreationMessage: poll })).toEqual([{ type: 'poll', name: 'Quando passi? (Lunedì / Martedì)' }])
    expect(read({ pollCreationMessageV3: { name: 'Quando?' } })).toEqual([{ type: 'poll', name: 'Quando?' }])
    expect(read({ eventMessage: { name: 'Degustazione' } })).toEqual([{ type: 'event', name: 'Degustazione' }])
    expect(read({ groupInviteMessage: {} })).toEqual([{ type: 'group_invite' }])
    expect(read({ lottieStickerMessage: { message: { stickerMessage: {} } } })).toEqual([{ type: 'sticker' }])
  })

  it('says where a place is and how to reach a contact', () => {
    const read = (message: proto.IMessage) => linkedMessage({ ...base, message }, own)!.attachments
    const at = { degreesLatitude: 45.46421234, degreesLongitude: 9.19 }
    expect(read({ locationMessage: { ...at, name: 'Bottega', address: 'Via Roma 1, Milano' } })).toEqual([{ type: 'location', name: 'Bottega, Via Roma 1, Milano (45.464212, 9.19)' }])
    expect(read({ liveLocationMessage: at })).toEqual([{ type: 'location', name: '45.464212, 9.19' }])
    expect(read({ locationMessage: { degreesLatitude: 0, degreesLongitude: 0 } })).toEqual([{ type: 'location' }])
    const vcard = (...lines: string[]) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\r\n')
    const anna = { displayName: 'Anna Rossi', vcard: vcard('FN:Anna Rossi', 'item1.TEL;type=CELL;waid=393401234567:+39 340 123 4567', 'item1.X-ABLabel:Cellulare', 'TEL:+393401234567', 'NOTE:TEL 000', 'TELEX:123456') }
    expect(read({ contactMessage: anna })).toEqual([{ type: 'contacts', name: 'Anna Rossi, +39 340 123 4567' }])
    expect(read({ contactsArrayMessage: { contacts: [anna, { displayName: 'Piero', vcard: vcard('FN:Piero') }] } })).toEqual([{ type: 'contacts', name: 'Anna Rossi, +39 340 123 4567; Piero' }])
    expect(read({ contactMessage: {} })).toEqual([{ type: 'contacts' }])
    // Many contacts: whole ones, as many as fit.
    const many = read({ contactsArrayMessage: { contacts: Array.from({ length: 30 }, () => anna) } })[0]!.name!
    expect(many.length).toBeLessThanOrEqual(200)
    expect(many).toMatch(/4567$/)
  })

  it('shows only the kind of what may be opened once', () => {
    const imageMessage = { mimetype: 'image/jpeg', directPath: '/v/t62/file', mediaKey: new Uint8Array(32) }
    for (const message of [{ viewOnceMessage: { message: { imageMessage } } }, { viewOnceMessageV2: { message: { imageMessage } } },
      { ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage } } } } }, { imageMessage: { ...imageMessage, viewOnce: true } }]) {
      const found = linkedMessage({ ...base, message }, own)!
      expect(found.attachments).toEqual([{ type: 'image' }])
      expect(found.media).toBeUndefined()
    }
    expect(linkedMessage({ ...base, message: { ephemeralMessage: { message: { imageMessage } } } }, own)!.media).toBeDefined()
  })

  it.each([
    ['a group', '120363000000000000@g.us'],
    ['a status', 'status@broadcast'],
    ['a channel', '120363000000000000@newsletter'],
    ['the chat with itself', '393200000001@s.whatsapp.net'],
  ])('ignores %s', (_name, remoteJid) => {
    expect(linkedMessage({ ...base, key: { ...key, remoteJid }, message: { conversation: 'x' } }, own)).toBeNull()
  })

  it('reads an edit and a deletion as changes of the earlier message', () => {
    const customer = { userId: null, phone: '393401234567', name: null, username: null }
    const edited = (message: proto.IMessage) => ({ message: { editedMessage: { message } } })
    expect(linkedChange({ key, update: edited({ conversation: 'Alle 6' }) }, own)).toEqual({ externalId: 'ABC', fromMe: false, customer, text: 'Alle 6' })
    expect(linkedChange({ key, update: edited({ imageMessage: { caption: 'Questo' } }) }, own)).toMatchObject({ text: 'Questo' })
    expect(linkedChange({ key: { ...key, fromMe: true }, update: { message: null, messageStubType: WAMessageStubType.REVOKE } }, own))
      .toEqual({ externalId: 'ABC', fromMe: true, customer, text: null })
    // A delivery report, an edit of something unknown, and anything from a group change nothing.
    expect(linkedChange({ key, update: { status: 3 } }, own)).toBeNull()
    expect(linkedChange({ key, update: edited({ pollCreationMessage: { name: 'x' } }) }, own)).toBeNull()
    expect(linkedChange({ key: { ...key, remoteJid: '120363000000000000@g.us' }, update: { messageStubType: WAMessageStubType.REVOKE } }, own)).toBeNull()
  })

  it('reads the person\'s reaction to a message, and that they took it away', () => {
    const customer = { userId: null, phone: '393401234567', name: null, username: null }
    const target = { ...key, id: 'SENT', fromMe: true }
    expect(linkedReaction({ key: target, reaction: { key, text: '❤️' } }, own)).toEqual({ externalId: 'SENT', customer, emoji: '❤️' })
    expect(linkedReaction({ key: target, reaction: { key, text: '' } }, own)).toEqual({ externalId: 'SENT', customer, emoji: null })
    // The account's own, one in a group, and what is no emoji.
    expect(linkedReaction({ key: target, reaction: { key: { ...key, fromMe: true }, text: '❤️' } }, own)).toBeNull()
    expect(linkedReaction({ key: target, reaction: { key: { ...key, remoteJid: '120363000000000000@g.us' }, text: '❤️' } }, own)).toBeNull()
    expect(linkedReaction({ key: target, reaction: { key, text: 'ciao' } }, own)).toBeNull()
  })

  it('does not take reactions and protocol traffic for messages', () => {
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
