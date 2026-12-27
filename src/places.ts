import { and, eq } from 'drizzle-orm'
import { channelTarget } from './channels.js'
import { adapterFor, type EngineContext } from './context.js'
import { channels } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { log } from './log.js'
import { driverFor, refusal, tryAgain } from './moderation.js'
import type { Place } from './platforms/types.js'

/**
 * The account's own place, for a post to say it is at (docs/api.md#the-place-of-an-instagram-post).
 * Read from the platform each time it is asked and never stored: an address
 * changed there is right here at once. Null when the account has none.
 */
export async function channelPlace(context: EngineContext, organizationId: string, channelId: string): Promise<{ place: Place | null }> {
  const [channel] = await context.db.select().from(channels).where(and(eq(channels.id, channelId), eq(channels.organizationId, organizationId))).limit(1)
  if (!channel) throw notFound('Channel')
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.place || !adapter.limits(channel.kind).takesLocation) throw conflict('not_supported', 'Posts of this channel say no place')
  if (channel.status !== 'active') throw refusal('channel_inactive')
  const driver = await driverFor(context, channel)
  try {
    return { place: await adapter.place(driver.app, { channel: channelTarget(channel), token: driver.token }) }
  } catch (error) {
    log('warn', 'place not read', { channelId, error: error instanceof Error ? error.name : 'unknown' })
    throw tryAgain('The platform did not answer; try again')
  }
}
