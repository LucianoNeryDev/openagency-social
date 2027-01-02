import { and, eq, inArray, isNotNull, lte, notExists, sql } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { clock, resolveProviderApp, type EngineContext } from './context.js'
import { lockControls } from './channels.js'
import { readCredential } from './credentials.js'
import { bulkLimits, raiseLimits, type Executor } from './db/client.js'
import {
  answeringSettings, attempts, brandDayRollups, browserAccounts, browserPacing, channelActivity, channelCredentials, channelMetrics, channelMetricSamples, channels, controlEvents,
  conversationChecks, conversations, directMessages, inboundDrafts, jobs, learnedAnswers, media, mediaChunks, mentionChecks, mentions, oauthStates, outgoingMessageCancellations,
  outgoingMessages, postImports, postMetrics, postMetricDays, postMetricSamples, postResponses, providerApps, publishingControls, replies, replyCancellations, responseChecks,
  runnerProfileRemovals, telegramComments, telegramPosts, webhookDeliveries, webhooks, whatsappLinkKeys, youtubeAppQuotaDays, type Platform,
} from './db/schema.js'
import { conflict, databaseTroubleOf, sqlStateOf } from './errors.js'
import { errorFields, log } from './log.js'
import { RunnerError } from './platforms/browser/runner-client.js'
import type { ChannelCredential, ResolvedProviderApp } from './platforms/types.js'

/**
 * Every table erasure empties of a tenant's rows, by SQL name, in the order
 * it deletes them (children before the rows they reference). The answer
 * counts rows under these names. tests/erasure.test.ts fails when a table of
 * src/db/schema.ts that holds tenant data is missing here.
 */
export const erasedTables = [
  'webhook_deliveries', 'webhooks', 'inbound_drafts', 'learned_answers', 'outgoing_messages', 'outgoing_message_cancellations', 'direct_messages',
  'conversations', 'conversation_checks', 'replies', 'reply_cancellations', 'post_responses', 'response_checks', 'post_metric_days', 'post_metric_samples', 'post_metrics', 'post_imports',
  'brand_day_rollups', 'channel_metric_samples', 'channel_metrics', 'channel_activity', 'mentions', 'mention_checks', 'attempts', 'jobs', 'media_chunks', 'media', 'channel_credentials', 'telegram_comments', 'telegram_posts', 'whatsapp_link_keys', 'channels',
  'browser_pacing', 'browser_accounts', 'oauth_states', 'youtube_app_quota_days', 'provider_apps', 'answering_settings', 'publishing_controls', 'control_events', 'events',
] as const
export type ErasedTable = typeof erasedTables[number]

/** Tables of src/db/schema.ts that hold no tenant data, and why. */
export const notTenantTables: Record<string, string> = {
  runner_profile_removals: 'browser account IDs of erased tenants, without the organization, kept only until the runner confirms the removal',
  youtube_quota_days: 'YouTube read units reserved per day before they were counted per provider app, not counted per tenant',
}

/** Unsettled work of a tenant, by kind; an empty object when nothing is about to go out. */
export type TenantBusy = Partial<Record<'jobs' | 'replies' | 'messages', number>>

/**
 * What blocks an erasure, the same rule as Portal's organization deletion:
 * a job queued (scheduled at any time, or waiting for a retry), running or
 * uncertain, or with an attempt still open; a comment reply or direct
 * message queued, sending or uncertain. Cancel them or let them settle.
 */
export async function tenantBusy(executor: Executor, organizationId: string): Promise<TenantBusy> {
  const result = await executor.execute<{ jobs: number, replies: number, messages: number }>(sql`select
    (select count(*)::int from ${jobs} where ${jobs.organizationId} = ${organizationId} and (${jobs.state} in ('queued', 'running', 'uncertain')
      or exists (select 1 from ${attempts} where ${attempts.jobId} = ${jobs.id} and ${attempts.finishedAt} is null))) as jobs,
    (select count(*)::int from ${replies} where ${replies.organizationId} = ${organizationId} and ${replies.state} in ('queued', 'sending', 'uncertain')) as replies,
    (select count(*)::int from ${outgoingMessages} where ${outgoingMessages.organizationId} = ${organizationId}
      and ${outgoingMessages.state} in ('queued', 'sending', 'uncertain')) as messages`)
  const row = result.rows[0]
  return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value)]).filter(([, value]) => Number(value) > 0)) as TenantBusy
}

export interface TenantErasure {
  organizationId: string
  /** Rows deleted in all. Zero for an unknown or already erased tenant. */
  rows: number
  deleted: Record<ErasedTable, number>
  /** Browser profiles on the runner: removed now, or queued for the worker to remove (runner unreachable or busy). */
  runnerProfiles: { removed: number, queued: number }
}

/**
 * Deletes everything the engine holds for one tenant, in one transaction:
 * channels with their sealed credentials and browser logins, jobs with their
 * attempts, receipts and statistics, comments, replies, conversations and
 * messages, AI decisions and drafts, learned answers, answering settings,
 * webhooks and their deliveries, control events, media with their bytes,
 * pause and limits, oauth states, the provider apps the tenant owns (unless
 * a channel or state of another tenant still uses one), and the tenant's
 * events. Refused with `409 tenant_busy` while work is in flight.
 *
 * The browser profiles of the tenant's runner accounts live on the runner's
 * volume: their removal is queued in the same transaction, asked of the
 * runner right after the commit, and retried by the worker until the runner
 * confirms. Idempotent: an unknown or erased tenant answers zero counts.
 */
export async function eraseTenant(context: EngineContext, organizationId: string): Promise<TenantErasure> {
  const { deleted, accountIds, linkedIds, revocations } = await context.db.transaction(async transaction => {
    // Every row of the tenant in one transaction: past the runtime role's 30 s for a large tenant.
    await raiseLimits(transaction, bulkLimits)
    // Submissions of jobs, replies and messages take the same lock; the channel locks hold back
    // any other writer that references a channel (a sync, a draft) until this commits.
    await lockControls(transaction, organizationId)
    await transaction.select({ id: channels.id }).from(channels).where(eq(channels.organizationId, organizationId)).for('update')
    const busy = await tenantBusy(transaction, organizationId)
    if (Object.keys(busy).length) throw conflict('tenant_busy', 'Work is still on its way out: cancel it or wait for it to settle', { busy })
    const accountIds = (await transaction.select({ id: browserAccounts.id }).from(browserAccounts)
      .where(eq(browserAccounts.organizationId, organizationId)).for('update')).map(row => row.id)
    const linkedIds = (await transaction.select({ id: channels.id }).from(channels)
      .where(and(eq(channels.organizationId, organizationId), eq(channels.kind, 'whatsapp_linked')))).map(row => row.id)
    // Where the platform can revoke a grant, the login goes with the erased rows (DP §III.D.4):
    // read the credentials before they are deleted, and revoke them after the commit.
    const revocations: Array<{ platform: Platform, app: ResolvedProviderApp | null, credential: ChannelCredential }> = []
    const oauthChannels = await transaction.select({ id: channels.id, platform: channels.platform, providerAppId: channels.providerAppId }).from(channels)
      .where(and(eq(channels.organizationId, organizationId), isNotNull(channels.providerAppId)))
    for (const channel of oauthChannels) {
      if (!context.adapters.get(channel.platform)?.revoke) continue
      try {
        const credential = await readCredential(context, transaction, channel.id, true)
        let app: ResolvedProviderApp | null = null
        if (channel.providerAppId) {
          try {
            app = await resolveProviderApp(context, transaction, channel.providerAppId)
          } catch (error) {
            if (sqlStateOf(error) || databaseTroubleOf(error)) throw error
            log('warn', 'erasure: provider app for revoke not resolved', { organizationId, channelId: channel.id, platform: channel.platform, ...errorFields(error) })
          }
        }
        revocations.push({ platform: channel.platform, app, credential })
      } catch (error) {
        if (sqlStateOf(error) || databaseTroubleOf(error)) throw error
        log('warn', 'erasure: channel credential read for revoke failed', { organizationId, channelId: channel.id, platform: channel.platform, ...errorFields(error) })
      }
    }
    const deleted = await deleteTenantRows(transaction, organizationId)
    if (accountIds.length) {
      await transaction.insert(runnerProfileRemovals).values(accountIds.map(browserAccountId => ({ browserAccountId, nextAttemptAt: clock(context) })))
        .onConflictDoNothing()
    }
    return { deleted, accountIds, linkedIds, revocations }
  })
  // Their rows are gone: the platform grants are revoked, and the devices removed from the accounts.
  for (const pending of revocations) {
    const adapter = context.adapters.get(pending.platform)
    try {
      if (!adapter?.revoke) throw new Error(`Platform ${pending.platform} adapter is not loaded`)
      await adapter.revoke(pending.app, pending.credential)
    } catch (error) {
      log('warn', 'channel credential revoke after erasure failed', { organizationId, platform: pending.platform, ...errorFields(error) })
    }
  }
  for (const channelId of linkedIds) {
    await context.whatsappLinks?.unlink(channelId).catch((error: unknown) => log('error', 'whatsapp unlink after erasure failed', { organizationId, ...errorFields(error) }))
  }
  await context.telegramUpdates?.refresh()
  // The erasure is committed: a failure here leaves the removals queued for the worker, not a failed answer.
  const removed = accountIds.length ? await removeRunnerProfiles(context, accountIds).then(result => result.removed, (error: unknown) => {
    log('error', 'runner profile removal after erasure failed', { organizationId, ...errorFields(error) })
    return 0
  }) : 0
  const rows = Object.values(deleted).reduce((sum, value) => sum + value, 0)
  const erasure = { organizationId, rows, deleted, runnerProfiles: { removed, queued: accountIds.length - removed } }
  // Counts only: never a row's content.
  log('info', 'tenant erased', { organizationId, rows, deleted: Object.fromEntries(Object.entries(deleted).filter(([, value]) => value > 0)),
    runnerProfiles: erasure.runnerProfiles })
  return erasure
}

async function deleteTenantRows(transaction: Executor, organizationId: string) {
  const deleted = Object.fromEntries(erasedTables.map(name => [name, 0])) as Record<ErasedTable, number>
  const ofTenant = (column: PgColumn) => eq(column, organizationId)
  const tenantJobs = transaction.select({ id: jobs.id }).from(jobs).where(ofTenant(jobs.organizationId))
  const tenantMedia = transaction.select({ id: media.id }).from(media).where(ofTenant(media.organizationId))
  const tenantChannels = transaction.select({ id: channels.id }).from(channels).where(ofTenant(channels.organizationId))
  const ownUnusedApp = and(eq(providerApps.ownerOrganizationId, organizationId),
    notExists(transaction.select({ id: channels.id }).from(channels).where(eq(channels.providerAppId, providerApps.id))),
    notExists(transaction.select({ id: oauthStates.stateHash }).from(oauthStates).where(eq(oauthStates.providerAppId, providerApps.id))))
  const steps: Record<Exclude<ErasedTable, 'events'>, () => Promise<{ rowCount: number | null }>> = {
    webhook_deliveries: () => transaction.delete(webhookDeliveries).where(ofTenant(webhookDeliveries.organizationId)),
    webhooks: () => transaction.delete(webhooks).where(ofTenant(webhooks.organizationId)),
    inbound_drafts: () => transaction.delete(inboundDrafts).where(ofTenant(inboundDrafts.organizationId)),
    learned_answers: () => transaction.delete(learnedAnswers).where(ofTenant(learnedAnswers.organizationId)),
    outgoing_messages: () => transaction.delete(outgoingMessages).where(ofTenant(outgoingMessages.organizationId)),
    outgoing_message_cancellations: () => transaction.delete(outgoingMessageCancellations).where(ofTenant(outgoingMessageCancellations.organizationId)),
    direct_messages: () => transaction.delete(directMessages).where(ofTenant(directMessages.organizationId)),
    conversations: () => transaction.delete(conversations).where(ofTenant(conversations.organizationId)),
    conversation_checks: () => transaction.delete(conversationChecks).where(ofTenant(conversationChecks.organizationId)),
    replies: () => transaction.delete(replies).where(ofTenant(replies.organizationId)),
    reply_cancellations: () => transaction.delete(replyCancellations).where(ofTenant(replyCancellations.organizationId)),
    post_responses: () => transaction.delete(postResponses).where(ofTenant(postResponses.organizationId)),
    post_imports: () => transaction.delete(postImports).where(ofTenant(postImports.organizationId)),
    response_checks: () => transaction.delete(responseChecks).where(ofTenant(responseChecks.organizationId)),
    brand_day_rollups: () => transaction.delete(brandDayRollups).where(ofTenant(brandDayRollups.organizationId)),
    post_metric_days: () => transaction.delete(postMetricDays).where(ofTenant(postMetricDays.organizationId)),
    post_metric_samples: () => transaction.delete(postMetricSamples).where(ofTenant(postMetricSamples.organizationId)),
    post_metrics: () => transaction.delete(postMetrics).where(ofTenant(postMetrics.organizationId)),
    channel_metric_samples: () => transaction.delete(channelMetricSamples).where(ofTenant(channelMetricSamples.organizationId)),
    channel_metrics: () => transaction.delete(channelMetrics).where(ofTenant(channelMetrics.organizationId)),
    channel_activity: () => transaction.delete(channelActivity).where(ofTenant(channelActivity.organizationId)),
    mentions: () => transaction.delete(mentions).where(ofTenant(mentions.organizationId)),
    mention_checks: () => transaction.delete(mentionChecks).where(ofTenant(mentionChecks.organizationId)),
    attempts: () => transaction.delete(attempts).where(inArray(attempts.jobId, tenantJobs)),
    jobs: () => transaction.delete(jobs).where(ofTenant(jobs.organizationId)),
    // The bytes: chunks, and the inline `data` of files stored before chunks, go with their rows.
    media_chunks: () => transaction.delete(mediaChunks).where(inArray(mediaChunks.mediaId, tenantMedia)),
    media: () => transaction.delete(media).where(ofTenant(media.organizationId)),
    channel_credentials: () => transaction.delete(channelCredentials).where(inArray(channelCredentials.channelId, tenantChannels)),
    telegram_comments: () => transaction.delete(telegramComments).where(ofTenant(telegramComments.organizationId)),
    telegram_posts: () => transaction.delete(telegramPosts).where(ofTenant(telegramPosts.organizationId)),
    whatsapp_link_keys: () => transaction.delete(whatsappLinkKeys).where(inArray(whatsappLinkKeys.channelId, tenantChannels)),
    channels: () => transaction.delete(channels).where(ofTenant(channels.organizationId)),
    browser_pacing: () => transaction.delete(browserPacing).where(ofTenant(browserPacing.organizationId)),
    browser_accounts: () => transaction.delete(browserAccounts).where(ofTenant(browserAccounts.organizationId)),
    oauth_states: () => transaction.delete(oauthStates).where(ofTenant(oauthStates.organizationId)),
    // The YouTube units its own provider apps reserved per day.
    youtube_app_quota_days: () => transaction.delete(youtubeAppQuotaDays).where(inArray(youtubeAppQuotaDays.providerAppId,
      transaction.select({ id: providerApps.id }).from(providerApps).where(ownUnusedApp))),
    // A provider app the tenant owns; its secret stays in PROVIDER_APP_SECRETS until the operator removes it.
    provider_apps: () => transaction.delete(providerApps).where(ownUnusedApp),
    answering_settings: () => transaction.delete(answeringSettings).where(ofTenant(answeringSettings.organizationId)),
    publishing_controls: () => transaction.delete(publishingControls).where(ofTenant(publishingControls.organizationId)),
    control_events: () => transaction.delete(controlEvents).where(ofTenant(controlEvents.organizationId)),
  }
  for (const name of erasedTables) {
    if (name === 'events') {
      // The event log is append-only for the runtime role; this database function deletes one tenant's events (migration 0028).
      const result = await transaction.execute<{ deleted: number }>(sql`select public.erase_tenant_events(${organizationId}) as deleted`)
      deleted.events = Number(result.rows[0]?.deleted ?? 0)
      continue
    }
    deleted[name] = (await steps[name]()).rowCount ?? 0
  }
  return deleted
}

/** Waits between asks of the runner for one profile: 15 minutes, doubling to a day. It is never given up. */
export function profileRemovalDelayMs(attemptCount: number) {
  return Math.min(15 * 60_000 * 2 ** Math.max(attemptCount - 1, 0), 86_400_000)
}

/**
 * Asks the runner to remove the given (or every due) queued profile, and
 * drops each one it confirms. One it cannot reach, or that is acting, waits
 * for the next pass. Without a runner nothing is asked and the queue stays.
 */
export async function removeRunnerProfiles(context: EngineContext, accountIds?: string[], limit = 20) {
  const runner = context.runner
  if (!runner) return { removed: 0, pending: accountIds?.length ?? 0 }
  const now = clock(context)
  const due = await context.db.select().from(runnerProfileRemovals)
    .where(accountIds ? inArray(runnerProfileRemovals.browserAccountId, accountIds) : lte(runnerProfileRemovals.nextAttemptAt, now))
    .orderBy(runnerProfileRemovals.nextAttemptAt).limit(accountIds ? accountIds.length : limit)
  let removed = 0
  for (const row of due) {
    let error: string
    try {
      if (await runner.removeAccount(row.browserAccountId)) {
        await context.db.delete(runnerProfileRemovals).where(eq(runnerProfileRemovals.browserAccountId, row.browserAccountId))
        removed++
        continue
      }
      error = 'account_busy'
    } catch (caught) {
      error = caught instanceof RunnerError ? `runner_${caught.kind}` : 'runner_error'
      log('warn', 'runner profile removal failed', { browserAccountId: row.browserAccountId, attempts: row.attemptCount + 1, ...errorFields(caught) })
    }
    await context.db.update(runnerProfileRemovals).set({ attemptCount: row.attemptCount + 1, lastError: error,
      nextAttemptAt: new Date(now.getTime() + profileRemovalDelayMs(row.attemptCount + 1)) })
      .where(eq(runnerProfileRemovals.browserAccountId, row.browserAccountId))
  }
  return { removed, pending: due.length - removed }
}
