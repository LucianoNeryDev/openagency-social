import type { EngineContext } from './context.js'
import type { channels } from './db/schema.js'
import type { DeletePostRules } from './platforms/types.js'

/** Which posts can be deleted on a channel now (src/post-deletion.ts): null where the platform has none, the channel is not active or its grant lacks the scope. */
export function deletablePosts(context: EngineContext, channel: Pick<typeof channels.$inferSelect, 'platform' | 'kind' | 'status' | 'providerAppId' | 'grantedScopes'>): DeletePostRules | null {
  const adapter = context.adapters.get(channel.platform)
  const rules = adapter?.deletePost && channel.providerAppId ? adapter.deletePostRules?.(channel.kind) ?? null : null
  if (!rules || channel.status !== 'active') return null
  return channel.grantedScopes && !channel.grantedScopes.includes(rules.permission) ? null : rules
}
