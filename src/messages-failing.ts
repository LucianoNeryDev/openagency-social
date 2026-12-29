import { and, eq, gte, inArray, isNotNull, isNull, like, or } from 'drizzle-orm'
import type { EngineContext } from './context.js'
import { channels, conversationChecks } from './db/schema.js'

/** An API that did not answer once or twice is asked again within minutes. */
const failuresToTell = 3
/** A runner that was away or busy is tried again after four hours. */
const siteFailuresToTell = 2
/** What says that the site's page is not the one the runner knows, or lists no messages: the next read is a day later and finds the same. First in a check's `lastError`. */
export const sitePageErrors = ['layout_changed', 'unsupported'] as const

/**
 * Which of these channels' direct messages are not being read now, so that an
 * empty inbox is not taken for a quiet one: a site whose page changed, or one
 * the runner could not read twice in a row, a platform that failed several
 * times in a row or says it lists none, or a Telegram bot whose messages go to
 * another program. A channel that needs a new login says so by itself.
 */
export async function messagesFailing(context: EngineContext, channelIds: string[]): Promise<Set<string>> {
  if (!channelIds.length) return new Set()
  const site = and(isNotNull(channels.browserAccountId), gte(conversationChecks.failureCount, 1),
    or(gte(conversationChecks.failureCount, siteFailuresToTell), ...sitePageErrors.map(code => like(conversationChecks.lastError, `${code.replace('_', '\\_')}:%`))))
  const refused = and(eq(conversationChecks.failureCount, 0), eq(conversationChecks.rateLimitCount, 0), isNotNull(conversationChecks.lastError))
  const rows = await context.db.select({ id: channels.id }).from(channels).innerJoin(conversationChecks, eq(conversationChecks.channelId, channels.id))
    .where(and(inArray(channels.id, channelIds), eq(channels.status, 'active'),
      or(site, and(isNull(channels.browserAccountId), or(gte(conversationChecks.failureCount, failuresToTell), refused)))))
  return new Set([...rows.map(row => row.id), ...channelIds.filter(id => context.telegramUpdates?.problem(id))])
}
