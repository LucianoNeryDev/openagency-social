import { randomBytes, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EngineContext } from '../src/context.js'
import { readCredential, storeCredential } from '../src/credentials.js'
import { channelTokenContext, openToken, sealToken, type Keyring } from '../src/crypto/envelope.js'
import type { Database } from '../src/db/client.js'
import { channelCredentials, channels, providerApps, webhooks, whatsappLinkKeys } from '../src/db/schema.js'
import { keyUsage, resealAll } from '../src/keys.js'
import { createWebhook, rotateWebhookSecret, secretContext } from '../src/webhooks.js'
import { keyContext } from '../src/whatsapp-links.js'
import { postgresFixture } from './fixtures/postgres.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

describe.skipIf(!required)('token key rotation on PostgreSQL 17', () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>
  let db: Database
  const oldKey = randomBytes(32)
  const newKey = randomBytes(32)
  const before: Keyring = { activeKeyId: 'old-1', keys: new Map([['old-1', oldKey]]) }
  const during: Keyring = { activeKeyId: 'new-2', keys: new Map([['old-1', oldKey], ['new-2', newKey]]) }
  const after: Keyring = { activeKeyId: 'new-2', keys: new Map([['new-2', newKey]]) }
  const contextWith = (keyring: Keyring): EngineContext => ({ db, keyring, providerSecrets: new Map(), adapters: new Map() })

  beforeAll(async () => {
    fixture = await postgresFixture()
    db = fixture.db
    await db.insert(providerApps).values({ id: 'meta-agency', platform: 'meta', externalAppId: '111', ownerKind: 'agency', secretRef: 'meta-agency' })
  }, 120_000)
  afterAll(async () => { await fixture?.cleanup() }, 30_000)
  beforeEach(async () => {
    await fixture.migrator.query('truncate webhook_deliveries, webhooks, whatsapp_link_keys, channel_credentials, channels cascade')
  })

  /** A tenant with a channel grant, a webhook in the middle of a secret rotation and a linked-device session, all sealed with `keyring`. */
  async function seed(keyring: Keyring) {
    const context = contextWith(keyring)
    const org = `org-${randomUUID()}`
    const [channel] = await db.insert(channels).values({ organizationId: org, providerAppId: 'meta-agency', platform: 'meta', kind: 'facebook_page',
      externalId: String(randomBytes(6).readUIntBE(0, 6)), name: 'Example Shop' }).returning()
    await storeCredential(context, db, channel!.id, { accessToken: 'page-token-fictional', refreshToken: 'refresh-fictional', expiresAt: null })
    const { webhook } = await createWebhook(context, org, { url: 'https://hooks.example.com/social', eventTypes: ['post.published'], channelIds: null, description: null })
    await rotateWebhookSecret(context, org, webhook.id)
    const session = sealToken(keyring, 'linked-session-fictional', keyContext(channel!.id, 'creds'))
    await db.insert(whatsappLinkKeys).values({ channelId: channel!.id, name: 'creds', keyId: session.keyId, nonce: session.nonce, ciphertext: session.ciphertext })
    const secrets = await webhookSecrets(keyring, webhook.id)
    return { channelId: channel!.id, webhookId: webhook.id, secrets }
  }

  /** The webhook's current and previous secret, opened with `keyring`. */
  async function webhookSecrets(keyring: Keyring, id: string) {
    const [row] = await db.select().from(webhooks).where(eq(webhooks.id, id))
    return [openToken(keyring, { keyId: row!.secretKeyId, nonce: row!.secretNonce, ciphertext: row!.secretCiphertext }, secretContext(id)),
      openToken(keyring, { keyId: row!.previousSecretKeyId!, nonce: row!.previousSecretNonce!, ciphertext: row!.previousSecretCiphertext! }, secretContext(id))]
  }

  it('reports how many sealed values each key still holds', async () => {
    await seed(before)
    expect(await keyUsage(db)).toEqual([{ keyId: 'old-1', channelCredentials: 1, webhookSecrets: 2, whatsappLinkKeys: 1, total: 4 }])
  })

  it('seals every value again under the active key, so the retired key can be removed', async () => {
    const seeded = await seed(before)
    const result = await resealAll(contextWith(during))
    expect(result).toEqual({ activeKeyId: 'new-2', resealed: { channelCredentials: 1, webhookSecrets: 2, whatsappLinkKeys: 1 }, failed: [] })
    expect(await keyUsage(db)).toEqual([{ keyId: 'new-2', channelCredentials: 1, webhookSecrets: 2, whatsappLinkKeys: 1, total: 4 }])

    // Without the old key, everything still opens to the same plaintext.
    const context = contextWith(after)
    expect(await readCredential(context, db, seeded.channelId)).toMatchObject({ accessToken: 'page-token-fictional', refreshToken: 'refresh-fictional' })
    expect(await webhookSecrets(after, seeded.webhookId)).toEqual(seeded.secrets)
    const [session] = await db.select().from(whatsappLinkKeys).where(eq(whatsappLinkKeys.channelId, seeded.channelId))
    expect(openToken(after, session!, keyContext(seeded.channelId, 'creds'))).toBe('linked-session-fictional')

    // A second run finds nothing left to do.
    expect(await resealAll(contextWith(during))).toMatchObject({ resealed: { channelCredentials: 0, webhookSecrets: 0, whatsappLinkKeys: 0 }, failed: [] })
  })

  it('keeps each value bound to its own row', async () => {
    const seeded = await seed(before)
    await resealAll(contextWith(during))
    const [row] = await db.select().from(channelCredentials).where(eq(channelCredentials.channelId, seeded.channelId))
    expect(() => openToken(after, row!, channelTokenContext(randomUUID()))).toThrow()
  })

  it('names the rows it cannot open and leaves them as they were, sealing the rest', async () => {
    const seeded = await seed(before)
    const other = await seed(before)
    await db.update(channelCredentials).set({ keyId: 'lost-0' }).where(eq(channelCredentials.channelId, seeded.channelId))
    const result = await resealAll(contextWith(during))
    expect(result.failed).toEqual([{ table: 'channel_credentials', id: seeded.channelId, keyId: 'lost-0', reason: 'key_unavailable' }])
    expect(result.resealed).toEqual({ channelCredentials: 1, webhookSecrets: 4, whatsappLinkKeys: 2 })
    const [kept] = await db.select().from(channelCredentials).where(eq(channelCredentials.channelId, seeded.channelId))
    expect(kept!.keyId).toBe('lost-0')
    expect(await readCredential(contextWith(after), db, other.channelId)).toMatchObject({ accessToken: 'page-token-fictional' })
    expect((await db.select().from(webhooks)).every(row => row.secretKeyId === 'new-2' && row.previousSecretKeyId === 'new-2')).toBe(true)
  })
})
