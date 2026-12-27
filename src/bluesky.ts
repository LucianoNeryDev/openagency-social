import { z } from 'zod'
import { listChannels, storeConnectedAccount } from './channels.js'
import { adapterFor, blueskyApp, type EngineContext } from './context.js'
import { providerApps } from './db/schema.js'
import { EngineError } from './errors.js'
import { appPasswordPattern, type BlueskyAdapter } from './platforms/bluesky/adapter.js'

export const blueskyConnectSchema = z.strictObject({
  /** The handle, with or without its @, or the account's DID. */
  identifier: z.string().trim().transform(value => value.replace(/^@/, '')).pipe(z.string().min(3).max(253).regex(/^[\w.:%-]+$/)),
  /** Only an app password: the account's own never leaves the control plane's form, let alone the engine. */
  appPassword: z.string().trim().regex(appPasswordPattern, 'must be an app password (xxxx-xxxx-xxxx-xxxx)'),
})

/**
 * Connects a Bluesky account with an app password. It is used once, for the
 * session the engine then renews, and is neither stored nor logged. Every
 * channel hangs on the one built-in app: Bluesky has no apps to register.
 */
export async function connectBlueskyAccount(context: EngineContext, organizationId: string, input: z.infer<typeof blueskyConnectSchema>) {
  const adapter = adapterFor(context, 'bluesky') as Partial<BlueskyAdapter>
  if (!adapter.connectAccount) throw new EngineError(503, 'platform_unavailable', 'Bluesky is not available')
  const account = await adapter.connectAccount(input)
  const channelId = await context.db.transaction(async transaction => {
    await transaction.insert(providerApps).values(blueskyApp).onConflictDoNothing()
    return storeConnectedAccount(context, transaction, organizationId, blueskyApp.id, 'bluesky', account, 'channel.connected')
  })
  return { channels: await listChannels(context, organizationId, [channelId]) }
}
