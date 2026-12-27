import { and, eq } from 'drizzle-orm'
import { channelTarget } from './channels.js'
import { adapterFor, type EngineContext } from './context.js'
import { channels } from './db/schema.js'
import { conflict, notFound } from './errors.js'
import { log } from './log.js'
import { driverFor, refusal, tryAgain } from './moderation.js'
import type { AudioKind, AudioTrack } from './platforms/types.js'

/**
 * Tracks of the platform's library, for a reel to play (docs/api.md#music-under-a-reel):
 * those found with `q`, or the popular ones without. Read from the platform
 * each time it is asked and never stored.
 */
export async function channelAudio(context: EngineContext, organizationId: string, channelId: string, input: { q?: string, kind: AudioKind }): Promise<{ tracks: AudioTrack[] }> {
  const [channel] = await context.db.select().from(channels).where(and(eq(channels.id, channelId), eq(channels.organizationId, organizationId))).limit(1)
  if (!channel) throw notFound('Channel')
  const adapter = adapterFor(context, channel.platform)
  if (!adapter.audio || !adapter.limits(channel.kind).takesMusic) throw conflict('not_supported', 'Posts of this channel take no music')
  if (channel.status !== 'active') throw refusal('channel_inactive')
  const driver = await driverFor(context, channel)
  try {
    return { tracks: await adapter.audio(driver.app, { channel: channelTarget(channel), token: driver.token, kind: input.kind, ...(input.q ? { query: input.q } : {}) }) }
  } catch (error) {
    log('warn', 'audio not read', { channelId, error: error instanceof Error ? error.name : 'unknown' })
    throw tryAgain('The platform did not answer; try again')
  }
}
