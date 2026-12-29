import { z } from 'zod'
import { channelTarget } from './channels.js'
import { adapterFor, type EngineContext } from './context.js'
import { conflict } from './errors.js'
import { log } from './log.js'
import { driverFor, recordRefusal, refusal } from './moderation.js'
import { jobWithChannel, postRefusal } from './published-posts.js'

export const readCollaboratorsSchema = z.strictObject({ organizationId: z.string().min(1).max(200) })

/**
 * Whether the accounts a published post invited as co-authors accepted
 * (docs/api.md#collaborators-on-instagram): asked of the platform each time
 * and never stored. `unlisted`: the platform does not name the account, which
 * may mean that it declined; it does not say.
 */
export async function readCollaborators(context: EngineContext, jobId: string, input: z.infer<typeof readCollaboratorsSchema>) {
  const { job, channel } = await jobWithChannel(context, jobId, input.organizationId)
  if (job.deletedAt) throw conflict('post_gone', 'The post was deleted')
  if (job.origin !== 'engine' || job.state !== 'published' || !job.receipt) throw conflict('not_published', 'Only a post published from here can be asked about', { state: job.state })
  const invited = z.array(z.string()).safeParse(job.payload.settings.collaborators).data ?? []
  const adapter = adapterFor(context, channel.platform)
  if (!invited.length || !adapter.collaborators || !adapter.limits(channel.kind).tellsCollaborators) throw refusal('not_supported')
  if (channel.status !== 'active') throw refusal('channel_inactive')
  const driver = await driverFor(context, channel)
  const outcome = await adapter.collaborators(driver.app, { channel: channelTarget(channel), token: driver.token, postExternalId: job.receipt.externalId })
  if (outcome.kind === 'failed') {
    // Any other refusal is about this read alone: it must not stop what else the channel does.
    if (outcome.reauth) await recordRefusal(context, channel, outcome)
    log('warn', 'collaborators not read', { channelId: channel.id, code: outcome.code })
    throw postRefusal(outcome)
  }
  const said = new Map(outcome.collaborators.map(({ username, status }) => [username.toLowerCase(), status]))
  return { collaborators: invited.map(username => ({ username, status: said.get(username.toLowerCase()) ?? 'unlisted' as const })) }
}
