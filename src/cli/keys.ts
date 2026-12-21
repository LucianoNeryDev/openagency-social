import { loadConfig } from '../config.js'
import type { EngineContext } from '../context.js'
import { createDatabase } from '../db/client.js'
import { keyUsage, resealAll } from '../keys.js'

// Operator command for the token keyring (TOKEN_KEYS, TOKEN_KEY_ACTIVE). It prints key IDs and counts, never a key or a value.
//   keys status    sealed values per key ID
//   keys reseal    seal every value under the active key; exits 1 when a value could not be opened
// After a reseal shows no value under a retired key, remove that key from TOKEN_KEYS (docs/deploy.md#rotating-the-token-key).
const [command] = process.argv.slice(2)
if (command !== 'status' && command !== 'reseal') {
  console.error('usage: keys status | keys reseal')
  process.exit(2)
}
const config = loadConfig()
const { db, pool } = createDatabase(config.databaseUrl)
const context: EngineContext = { db, keyring: config.keyring, providerSecrets: config.providerSecrets, adapters: new Map() }
let failed = false
try {
  if (command === 'reseal') {
    const result = await resealAll(context)
    console.log(`active key ${result.activeKeyId}: resealed ${result.resealed.channelCredentials} channel credentials, ${result.resealed.webhookSecrets} webhook secrets, `
      + `${result.resealed.whatsappLinkKeys} linked-device session keys`)
    for (const failure of result.failed) console.error(`not resealed: ${failure.table} ${failure.id} (key ${failure.keyId}, ${failure.reason})`)
    failed = result.failed.length > 0
  }
  console.log('key id  channel credentials  webhook secrets  linked-device keys  total')
  for (const row of await keyUsage(db)) {
    const active = row.keyId === config.keyring.activeKeyId ? ' (active)' : config.keyring.keys.has(row.keyId) ? '' : ' (not in TOKEN_KEYS)'
    console.log(`${row.keyId}${active}  ${row.channelCredentials}  ${row.webhookSecrets}  ${row.whatsappLinkKeys}  ${row.total}`)
  }
} finally {
  await pool.end()
}
process.exit(failed ? 1 : 0)
