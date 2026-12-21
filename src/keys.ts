import { and, asc, eq, gt, ne, or, sql } from 'drizzle-orm'
import type { EngineContext } from './context.js'
import { channelTokenContext, openToken, sealToken, type SealedToken } from './crypto/envelope.js'
import type { Database } from './db/client.js'
import { channelCredentials, webhooks, whatsappLinkKeys } from './db/schema.js'
import { secretContext } from './webhooks.js'
import { keyContext } from './whatsapp-links.js'

// Values sealed with the token keyring (TOKEN_KEYS): channel grants, webhook
// secrets and linked-device sessions. Each records the key that sealed it, so
// a new active key only seals what is written from then on. `resealAll`
// seals every older value again under the active key; once `keyUsage` shows
// no value under a retired key, that key can leave TOKEN_KEYS
// (docs/deploy.md#rotating-the-token-key).

export interface KeyUsage {
  keyId: string
  channelCredentials: number
  /** Current and previous secrets each count once. */
  webhookSecrets: number
  whatsappLinkKeys: number
  total: number
}

/** How many sealed values each key holds, by key ID. */
export async function keyUsage(db: Database): Promise<KeyUsage[]> {
  const result = await db.execute<{ key_id: string, kind: string, count: number }>(sql`
    select key_id, 'channelCredentials' as kind, count(*)::int as count from ${channelCredentials} group by key_id
    union all select secret_key_id, 'webhookSecrets', count(*)::int from ${webhooks} group by secret_key_id
    union all select previous_secret_key_id, 'webhookSecrets', count(*)::int from ${webhooks} where previous_secret_key_id is not null group by previous_secret_key_id
    union all select key_id, 'whatsappLinkKeys', count(*)::int from ${whatsappLinkKeys} group by key_id`)
  const usage = new Map<string, KeyUsage>()
  for (const row of result.rows) {
    const entry = usage.get(row.key_id) ?? { keyId: row.key_id, channelCredentials: 0, webhookSecrets: 0, whatsappLinkKeys: 0, total: 0 }
    entry[row.kind as 'channelCredentials' | 'webhookSecrets' | 'whatsappLinkKeys'] += Number(row.count)
    entry.total += Number(row.count)
    usage.set(row.key_id, entry)
  }
  return [...usage.values()].sort((a, b) => a.keyId.localeCompare(b.keyId))
}

export interface ResealFailure {
  table: 'channel_credentials' | 'webhooks' | 'whatsapp_link_keys'
  /** The row: a channel ID, a webhook ID, or `<channel ID>:<name>`. */
  id: string
  keyId: string
  /** `key_unavailable`: TOKEN_KEYS lacks the key; `unreadable`: the key did not open it (tampered, or sealed for another row). */
  reason: 'key_unavailable' | 'unreadable'
}

export interface ResealResult {
  activeKeyId: string
  resealed: { channelCredentials: number, webhookSecrets: number, whatsappLinkKeys: number }
  failed: ResealFailure[]
}

/** Rows read per statement while looking for values under other keys. */
const pageSize = 200

/**
 * Seals every value held under a key other than the active one again under
 * the active key. One row per transaction, locked and checked again inside
 * it, so a running engine's own writes (a token renewal, a secret rotation,
 * a session update) are never lost: a row it changed meanwhile is simply
 * sealed as it now is, or skipped when it already uses the active key. A
 * value that cannot be opened is left untouched and named in `failed`.
 * Safe to run again; a second run finds nothing to do.
 */
export async function resealAll(context: EngineContext): Promise<ResealResult> {
  const active = context.keyring.activeKeyId
  const result: ResealResult = { activeKeyId: active, resealed: { channelCredentials: 0, webhookSecrets: 0, whatsappLinkKeys: 0 }, failed: [] }
  const reseal = (sealed: SealedToken, associatedData: string, failure: Omit<ResealFailure, 'reason' | 'keyId'>) => {
    if (!context.keyring.keys.has(sealed.keyId)) {
      result.failed.push({ ...failure, keyId: sealed.keyId, reason: 'key_unavailable' })
      return null
    }
    try {
      return sealToken(context.keyring, openToken(context.keyring, sealed, associatedData), associatedData)
    } catch {
      result.failed.push({ ...failure, keyId: sealed.keyId, reason: 'unreadable' })
      return null
    }
  }

  // Channel grants. The credential row alone is locked: a renewal locks the channel first, then this row, and waits here at most one row's work.
  for (let after = ''; ;) {
    const page = await context.db.select({ channelId: channelCredentials.channelId }).from(channelCredentials)
      .where(and(ne(channelCredentials.keyId, active), gt(sql`${channelCredentials.channelId}::text`, after)))
      .orderBy(asc(sql`${channelCredentials.channelId}::text`)).limit(pageSize)
    for (const { channelId } of page) {
      await context.db.transaction(async transaction => {
        const [row] = await transaction.select().from(channelCredentials).where(eq(channelCredentials.channelId, channelId)).for('update').limit(1)
        if (!row || row.keyId === active) return
        const sealed = reseal(row, channelTokenContext(channelId), { table: 'channel_credentials', id: channelId })
        if (!sealed) return
        await transaction.update(channelCredentials).set({ keyId: sealed.keyId, nonce: sealed.nonce, ciphertext: sealed.ciphertext })
          .where(eq(channelCredentials.channelId, channelId))
        result.resealed.channelCredentials++
      })
    }
    if (page.length < pageSize) break
    after = page.at(-1)!.channelId
  }

  // Webhook secrets: the current one and, during a rotation, the previous one, each under its own key.
  for (let after = ''; ;) {
    const page = await context.db.select({ id: webhooks.id }).from(webhooks)
      .where(and(or(ne(webhooks.secretKeyId, active), ne(webhooks.previousSecretKeyId, active)), gt(sql`${webhooks.id}::text`, after)))
      .orderBy(asc(sql`${webhooks.id}::text`)).limit(pageSize)
    for (const { id } of page) {
      await context.db.transaction(async transaction => {
        const [row] = await transaction.select().from(webhooks).where(eq(webhooks.id, id)).for('update').limit(1)
        if (!row) return
        const values: Partial<typeof webhooks.$inferInsert> = {}
        if (row.secretKeyId !== active) {
          const sealed = reseal({ keyId: row.secretKeyId, nonce: row.secretNonce, ciphertext: row.secretCiphertext }, secretContext(id), { table: 'webhooks', id })
          if (sealed) Object.assign(values, { secretKeyId: sealed.keyId, secretNonce: sealed.nonce, secretCiphertext: sealed.ciphertext })
        }
        if (row.previousSecretKeyId && row.previousSecretKeyId !== active && row.previousSecretNonce && row.previousSecretCiphertext) {
          const sealed = reseal({ keyId: row.previousSecretKeyId, nonce: row.previousSecretNonce, ciphertext: row.previousSecretCiphertext }, secretContext(id),
            { table: 'webhooks', id })
          if (sealed) Object.assign(values, { previousSecretKeyId: sealed.keyId, previousSecretNonce: sealed.nonce, previousSecretCiphertext: sealed.ciphertext })
        }
        if (!Object.keys(values).length) return
        await transaction.update(webhooks).set(values).where(eq(webhooks.id, id))
        result.resealed.webhookSecrets += ('secretKeyId' in values ? 1 : 0) + ('previousSecretKeyId' in values ? 1 : 0)
      })
    }
    if (page.length < pageSize) break
    after = page.at(-1)!.id
  }

  // Linked-device sessions, one key of one session at a time.
  for (let after = ''; ;) {
    const page = await context.db.select({ channelId: whatsappLinkKeys.channelId, name: whatsappLinkKeys.name }).from(whatsappLinkKeys)
      .where(and(ne(whatsappLinkKeys.keyId, active), gt(sql`${whatsappLinkKeys.channelId}::text || ':' || ${whatsappLinkKeys.name}`, after)))
      .orderBy(asc(sql`${whatsappLinkKeys.channelId}::text || ':' || ${whatsappLinkKeys.name}`)).limit(pageSize)
    for (const { channelId, name } of page) {
      await context.db.transaction(async transaction => {
        const where = and(eq(whatsappLinkKeys.channelId, channelId), eq(whatsappLinkKeys.name, name))
        const [row] = await transaction.select().from(whatsappLinkKeys).where(where).for('update').limit(1)
        if (!row || row.keyId === active) return
        const sealed = reseal(row, keyContext(channelId, name), { table: 'whatsapp_link_keys', id: `${channelId}:${name}` })
        if (!sealed) return
        await transaction.update(whatsappLinkKeys).set({ keyId: sealed.keyId, nonce: sealed.nonce, ciphertext: sealed.ciphertext }).where(where)
        result.resealed.whatsappLinkKeys++
      })
    }
    if (page.length < pageSize) break
    const last = page.at(-1)!
    after = `${last.channelId}:${last.name}`
  }
  return result
}
