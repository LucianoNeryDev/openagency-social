import { and, arrayOverlaps, eq, inArray, or } from 'drizzle-orm'
import type { Executor } from './db/client.js'
import { conversations } from './db/schema.js'
import { advisoryLock } from './exactly-once.js'

// One person can have two conversations on a WhatsApp number: one kept under
// their phone number and one under WhatsApp's private ID, from before a
// message named both. What reaches one reaches the other, so a block is about
// both (src/person-block.ts, `storeChange` in src/whatsapp.ts). That two
// addresses are one person's a message says by naming both, or WhatsApp's own
// list when they are blocked: what it said then is kept with the conversations.

/** Every address a conversation says its person has. */
export const addressesOf = (row: Pick<typeof conversations.$inferSelect, 'externalId' | 'participantExternalId' | 'personAddresses'>) =>
  [row.externalId, row.participantExternalId, ...row.personAddresses ?? []].filter((address): address is string => Boolean(address))

/** The channel's conversations that reach whoever has one of `addresses`, by the addresses each one names. */
export async function samePerson(executor: Executor, channelId: string, addresses: ReadonlyArray<string | null>) {
  const known = new Set(addresses.filter((address): address is string => Boolean(address)))
  for (;;) {
    if (!known.size) return []
    const before = known.size
    const rows = await executor.select().from(conversations).where(and(eq(conversations.channelId, channelId),
      or(inArray(conversations.externalId, [...known]), inArray(conversations.participantExternalId, [...known]), arrayOverlaps(conversations.personAddresses, [...known]))))
    for (const row of rows) for (const address of addressesOf(row)) known.add(address)
    if (known.size === before) return rows
  }
}

/** The same, held until the transaction ends; always in the same order, so two of these never wait for each other. */
export async function holdPerson(transaction: Executor, channelId: string, addresses: ReadonlyArray<string | null>) {
  const ids = (await samePerson(transaction, channelId, addresses)).map(row => row.id)
  if (!ids.length) return []
  return transaction.select().from(conversations).where(inArray(conversations.id, ids)).orderBy(conversations.id).for('update')
}

/**
 * Holds the addresses themselves until the transaction ends, also those no
 * conversation has yet: a message that adds one and a block of the person come
 * one after the other, and the second sees what the first did. Taken before
 * any conversation is held, always in the same order.
 */
export async function holdAddresses(transaction: Executor, channelId: string, addresses: ReadonlyArray<string | null>) {
  const known = new Set(addresses.filter((address): address is string => Boolean(address)))
  for (const address of [...known].sort()) {
    await advisoryLock(transaction, `conversation-person:${channelId}:${address}`)
  }
}
