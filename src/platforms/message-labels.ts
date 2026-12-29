import type { MessageAttachment } from '../db/schema.js'

// What a place or a contact somebody sent says in a chat: one line, as the
// attachment's `name`. Written by whoever sent it.

const maxLength = 200
const clip = (value: string, length: number) => Array.from(value.replace(/\s+/g, ' ')).slice(0, length).join('').trim()
const labelled = (type: string, name: string): MessageAttachment => name ? { type, name } : { type }

export interface SentPlace {
  name?: string | null
  address?: string | null
  latitude?: number | null
  longitude?: number | null
}

/** "Duomo, Piazza del Duomo, Milano (45.4642, 9.19)"; the coordinates alone where the place has no name. They come last, for a map to open. */
export function placeAttachment({ name, address, latitude, longitude }: SentPlace): MessageAttachment {
  const inRange = (value: number | null | undefined, limit: number): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit
  // Both zero is how an app that does not know writes it.
  const known = inRange(latitude, 90) && inRange(longitude, 180) && (latitude !== 0 || longitude !== 0)
  const coordinates = known ? `${Number(latitude.toFixed(6))}, ${Number(longitude.toFixed(6))}` : ''
  const place = clip([name, address].filter(Boolean).join(', '), maxLength - 30)
  return labelled('location', place && coordinates ? `${place} (${coordinates})` : place || coordinates)
}

export interface SentContact {
  name?: string | null
  phones: ReadonlyArray<string | null | undefined>
}

const phonesPerContact = 3

/** "Mario Rossi, +39 340 1234567; Anna": whole contacts, as many as fit. */
export function contactsAttachment(contacts: readonly SentContact[]): MessageAttachment {
  let label = ''
  for (const contact of contacts) {
    const phones = new Map<string, string>()
    for (const phone of contact.phones) {
      const digits = phone?.replace(/\D/g, '') ?? ''
      if (digits.length >= 3 && digits.length <= 20 && !phones.has(digits) && phones.size < phonesPerContact) phones.set(digits, clip(phone!.replace(/[^\d+()./ -]/g, ''), 30))
    }
    const line = [clip(contact.name ?? '', 80), ...phones.values()].filter(Boolean).join(', ')
    if (!line) continue
    const longer = label ? `${label}; ${line}` : line
    if (Array.from(longer).length > maxLength) break
    label = longer
  }
  return labelled('contacts', label)
}

/** The phone numbers of a vCard, as written there. */
export function vcardPhones(vcard: string | null | undefined) {
  return [...(vcard ?? '').slice(0, 20_000).matchAll(/^(?:[\w-]{1,30}\.)?TEL(?=[;:])[^:\r\n]{0,200}:([^\r\n]{1,100})/gim)].map(match => match[1]!.replace(/^tel:/i, ''))
}
