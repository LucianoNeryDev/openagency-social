import type { EngineContext } from './context.js'
import type { channels } from './db/schema.js'
import type { PostChangeRules } from './platforms/types.js'

export type PostChange = 'deletePost' | 'editPost'

/** Which posts can be deleted (src/post-deletion.ts) or edited (src/post-editing.ts) on a channel now: null where the platform has none, the channel is not active or its grant lacks the scope. */
export function changeablePosts(context: EngineContext, channel: Pick<typeof channels.$inferSelect, 'platform' | 'kind' | 'status' | 'providerAppId' | 'grantedScopes'>, change: PostChange): PostChangeRules | null {
  const adapter = context.adapters.get(channel.platform)
  const rules = adapter?.[change] && channel.providerAppId ? adapter.postChangeRules?.(channel.kind) ?? null : null
  if (!rules || channel.status !== 'active') return null
  return channel.grantedScopes && !channel.grantedScopes.includes(rules.permission) ? null : rules
}
