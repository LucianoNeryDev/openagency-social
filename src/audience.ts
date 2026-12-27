import { and, eq } from 'drizzle-orm'
import { channelTarget } from './channels.js'
import { adapterFor, type EngineContext } from './context.js'
import { channels } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { log } from './log.js'
import { driverFor, refusal, tryAgain } from './moderation.js'
import type { PlatformAudience } from './platforms/types.js'

/**
 * Who follows or watches a channel, in groups and never one by one
 * (docs/api.md#who-follows-or-watches-a-channel). Read from the platform each
 * time it is asked and never stored.
 */
export async function channelAudience(context: EngineContext, organizationId: string, channelId: string): Promise<{ audience: PlatformAudience }> {
  const [channel] = await context.db.select().from(channels).where(and(eq(channels.id, channelId), eq(channels.organizationId, organizationId))).limit(1)
  if (!channel) throw notFound('Channel')
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.audience || !adapter.limits(channel.kind).showsAudience) throw conflict('not_supported', 'The platform does not say who follows this channel')
  if (channel.status !== 'active') throw refusal('channel_inactive')
  const driver = await driverFor(context, channel)
  let found
  try {
    found = await adapter.audience(driver.app, { channel: channelTarget(channel), token: driver.token })
  } catch (error) {
    log('warn', 'audience not read', { channelId, error: error instanceof Error ? error.name : 'unknown' })
    throw tryAgain('The platform did not answer; try again')
  }
  if ('refused' in found) throw found.refused ? refusal('missing_permission', found.refused) : conflict('platform_refused', 'The platform did not allow it')
  return { audience: found }
}
