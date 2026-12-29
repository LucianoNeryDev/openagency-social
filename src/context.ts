import type { RetentionSettings } from './retention.js'
import { eq } from 'drizzle-orm'
import type { Keyring } from './crypto/envelope.js'
import type { Database, Executor } from './db/client.js'
import { events, providerApps, type Platform } from './db/schema.js'
import { EngineError } from './errors.js'
import type { PublicMedia } from './media.js'
import type { RunnerClient } from './platforms/browser/runner-client.js'
import type { PlatformAdapter, ResolvedProviderApp } from './platforms/types.js'
import type { WebhookSender } from './webhook-sender.js'
import type { DecisionModel } from './answering/decision.js'
import type { DraftModel } from './answering/drafting.js'
import type { TelegramUpdates } from './telegram-updates.js'
import type { WhatsAppLinks } from './whatsapp-links.js'

export interface EngineContext {
  db: Database
  keyring: Keyring
  adapters: Map<Platform, PlatformAdapter>
  providerSecrets: Map<string, string>
  /** Absent when the dashboard does not serve media publicly; URL-based platforms then cannot publish images. */
  publicMedia?: PublicMedia
  /** The browser runner, when configured. */
  runner?: RunnerClient
  /** Reads a day per browser account (src/browser-pacing.ts); the default where absent, 0 for none. */
  browserDailyReads?: number
  /** Whether the comments of posts made outside the engine are read too (src/outside-posts.ts). */
  outsidePosts?: boolean
  /** Sends webhook requests; the public-HTTPS-only sender when absent. */
  webhookSender?: WebhookSender
  /** The decision model (Liquid AI); without it every decision is `skipped`. */
  decisionModel?: DecisionModel
  /** The drafting model (Anthropic); without it nothing is drafted. Neither model has tools. */
  draftModel?: DraftModel
  /** WhatsApp accounts linked by QR code (ADR 0007). */
  whatsappLinks?: WhatsAppLinks
  /** What the bots of Telegram channels are told (src/telegram-updates.ts). */
  telegramUpdates?: TelegramUpdates
  /** X owned reads for our own posts (src/x-metrics.ts); absent without X_METRICS_TOKEN_FILE. */
  xMetrics?: { tokenFile: string }
  now?: () => Date
  /** How long media, jobs and events are kept (src/retention.ts); the defaults where absent. */
  retention?: Partial<RetentionSettings>
  /** Bytes of media one tenant may store; unlimited when absent or 0. */
  mediaQuotaBytes?: number
}

export const clock = (context: EngineContext) => context.now?.() ?? new Date()

export function adapterFor(context: EngineContext, platform: Platform) {
  const adapter = context.adapters.get(platform)
  if (!adapter) throw new EngineError(503, 'platform_unavailable', `Platform ${platform} is not configured`)
  return adapter
}

/** Bluesky has no apps to register: its channels share this one, made with the first of them. */
export const blueskyApp = { id: 'bluesky', platform: 'bluesky', externalAppId: 'bsky.social', ownerKind: 'agency', secretRef: 'none', mode: 'live' } as const

/** Nor has Telegram: a channel's bot is its owner's own (src/telegram.ts). */
export const telegramApp = { id: 'telegram', platform: 'telegram', externalAppId: 'api.telegram.org', ownerKind: 'agency', secretRef: 'none', mode: 'live' } as const
const withoutSecret: readonly Platform[] = [blueskyApp.platform, telegramApp.platform]

export async function resolveProviderApp(context: EngineContext, executor: Executor, id: string): Promise<ResolvedProviderApp & { ownerKind: 'agency' | 'tenant', ownerOrganizationId: string | null }> {
  const [app] = await executor.select().from(providerApps).where(eq(providerApps.id, id)).limit(1)
  if (!app) throw new EngineError(404, 'not_found', 'Provider app not found')
  const secret = context.providerSecrets.get(app.secretRef) ?? ''
  if (!secret && !withoutSecret.includes(app.platform)) throw new EngineError(503, 'provider_secret_missing', `Secret for provider app ${app.id} is not configured`)
  return { id: app.id, platform: app.platform, externalAppId: app.externalAppId, secret, settings: app.settings,
    ownerKind: app.ownerKind, ownerOrganizationId: app.ownerOrganizationId }
}

export async function recordEvent(executor: Executor, value: { organizationId: string, kind: string, jobId?: string, channelId?: string, detail?: Record<string, unknown> }) {
  await executor.insert(events).values({ organizationId: value.organizationId, kind: value.kind, jobId: value.jobId, channelId: value.channelId, detail: value.detail ?? {} })
}
