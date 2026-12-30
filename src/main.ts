import { createServer } from 'node:http'
import { toNodeHandler } from 'h3/node'
import { loadConfig } from './config.js'
import type { EngineContext } from './context.js'
import type { Platform } from './db/schema.js'
import type { PlatformAdapter } from './platforms/types.js'
import { createDatabase } from './db/client.js'
import { acquireEngineLock } from './db/engine-lock.js'
import { createEngineApp } from './http/app.js'
import { Worker } from './jobs/worker.js'
import { createLinkPreviewReader } from './link-preview.js'
import { checkPublicMediaUrl, mediaUploadTimeoutMs, publicMediaKey } from './media.js'
import { errorFields, log, registerLogSecrets } from './log.js'
import { RunnerClient } from './platforms/browser/runner-client.js'
import { BrowserAdapter } from './platforms/browser/adapter.js'
import { browserRules } from './platforms/browser/rules.js'
import { BlueskyAdapter } from './platforms/bluesky/adapter.js'
import { InstagramLoginAdapter } from './platforms/instagram/adapter.js'
import { GoogleBusinessAdapter } from './platforms/google-business/adapter.js'
import { LinkedInAdapter, withBrowser as linkedInWithBrowser } from './platforms/linkedin/adapter.js'
import { ThreadsAdapter, withBrowser as threadsWithBrowser } from './platforms/threads/adapter.js'
import { MetaAdapter } from './platforms/meta/adapter.js'
import { WhatsAppAdapter } from './platforms/whatsapp/adapter.js'
import { baileysTransport } from './platforms/whatsapp/baileys.js'
import { WhatsAppLinks } from './whatsapp-links.js'
import { TelegramAdapter } from './platforms/telegram/adapter.js'
import { DatabaseTelegramStore } from './telegram-store.js'
import { TelegramUpdates } from './telegram-updates.js'
import { TikTokAdapter, withBrowser as tiktokWithBrowser } from './platforms/tiktok/adapter.js'
import { YoutubeAdapter } from './platforms/youtube/adapter.js'
import { YoutubeReadShare } from './budget.js'
import { LiquidDecisionModel } from './answering/decision.js'
import { AnthropicDraftModel } from './answering/drafting.js'
import { ControlEventSender, controlEventKey, enableControlEvents } from './control-events.js'

const config = loadConfig()
// Before anything can queue one: without a control plane URL no event rows are written.
enableControlEvents(Boolean(config.controlPlaneEventsUrl))
registerLogSecrets([config.serviceToken, ...config.providerSecrets.values(), ...(config.runner ? [config.runner.token] : []),
  ...(config.anthropicApiKey ? [config.anthropicApiKey] : []), ...(config.liquidApiKey ? [config.liquidApiKey] : [])])
// One engine per database: its minute read budget and other quotas live in memory (YouTube's daily share is in the database). A deploy's old engine may still be stopping, so wait for it.
const engineLock = await acquireEngineLock(config.databaseUrl, { waitMs: config.database.engineLockWaitMs, onLost: error => {
  log('error', 'engine lock lost; stopping', errorFields(error))
  void shutdown('engine_lock_lost', 1)
} })
if (!engineLock) {
  log('error', 'another engine still holds this database; exiting', { waitedMs: config.database.engineLockWaitMs })
  process.exit(1)
}
const { db, pool } = createDatabase(config.databaseUrl, config.database)
// Every request to Google reserves its units here first, on a pooled connection of its own: no caller holds one across a request to Google (src/credentials.ts).
const youtubeShare = new YoutubeReadShare(db)
const runner = config.runner ? new RunnerClient(config.runner) : undefined
const threads = new ThreadsAdapter(config.threads.redirectUri ? { redirectUri: config.threads.redirectUri } : {})
const linkedin = new LinkedInAdapter({ version: config.linkedin.version, linkPreview: createLinkPreviewReader(), ...(config.linkedin.redirectUri ? { redirectUri: config.linkedin.redirectUri } : {}) })
const tiktok = new TikTokAdapter(config.tiktok.redirectUri ? { redirectUri: config.tiktok.redirectUri } : {})
const telegram = new TelegramAdapter({ store: new DatabaseTelegramStore(db), readerProblem: (channelId): string | null => context.telegramUpdates?.problem(channelId) ?? null,
  onRecordFailed: (channelId, error) => log('error', 'telegram message sent but not kept', { channelId, ...errorFields(error) }) })
const context: EngineContext = {
  db,
  ...(runner ? { runner } : {}),
  browserDailyReads: config.browserDailyReads,
  outsidePosts: config.outsidePosts,
  keyring: config.keyring,
  retention: config.retention,
  mediaQuotaBytes: config.mediaQuotaBytes,
  providerSecrets: config.providerSecrets,
  adapters: new Map<Platform, PlatformAdapter>([
    ['meta', new MetaAdapter({ version: config.meta.graphVersion, redirectUri: config.meta.redirectUri })],
    ['instagram', new InstagramLoginAdapter({ version: config.meta.graphVersion, ...(config.instagram.redirectUri ? { redirectUri: config.instagram.redirectUri } : {}) })],
    // WhatsApp numbers connect through the same Login for Business callback as Pages.
    ['whatsapp', new WhatsAppAdapter({ version: config.meta.graphVersion, redirectUri: config.meta.redirectUri,
      sendLinked: input => whatsappLinks.send(input), reactLinked: input => whatsappLinks.react(input), deleteLinked: input => whatsappLinks.revoke(input), editLinked: input => whatsappLinks.edit(input), blockLinked: input => whatsappLinks.block(input), addressesLinked: input => whatsappLinks.addresses(input),
      downloadLinked: input => whatsappLinks.download(input) })],
    ['youtube', new YoutubeAdapter({ ...(config.google.redirectUri ? { redirectUri: config.google.redirectUri } : {}), reserve: youtubeShare.reserver() })],
    ['google_business', new GoogleBusinessAdapter(config.googleBusiness.redirectUri ? { redirectUri: config.googleBusiness.redirectUri } : {})],
    ['bluesky', new BlueskyAdapter()],
    ['telegram', telegram],
    ['threads', threads],
    ['linkedin', linkedin],
    ['tiktok', tiktok],
    ...(runner ? Object.values(browserRules).map(rules => {
      const browser = new BrowserAdapter(runner, rules)
      return [rules.platform, rules.platform === 'threads' ? threadsWithBrowser(threads, browser)
        : rules.platform === 'linkedin' ? linkedInWithBrowser(linkedin, browser)
          : rules.platform === 'tiktok' ? tiktokWithBrowser(tiktok, browser) : browser] as const
    }) : []),
  ]),
  ...(config.xMetrics ? { xMetrics: config.xMetrics } : {}),
  ...(config.liquidApiKey ? { decisionModel: new LiquidDecisionModel({ apiKey: config.liquidApiKey }) } : {}),
  ...(config.anthropicApiKey ? { draftModel: new AnthropicDraftModel({ apiKey: config.anthropicApiKey }) } : {}),
  ...(config.publicMediaUrl ? { publicMedia: { baseUrl: config.publicMediaUrl, key: publicMediaKey(config.serviceToken), lifetimeMs: 60 * 60_000 } } : {}),
}

// Accounts linked by QR code connect from the engine itself (ADR 0007).
const whatsappLinks = new WhatsAppLinks(context, baileysTransport)
context.whatsappLinks = whatsappLinks
// Telegram tells a channel's bot its news once: the engine waits for it.
const telegramUpdates = new TelegramUpdates(context, telegram)
context.telegramUpdates = telegramUpdates

void checkPublicMediaUrl(config.publicMediaUrl)
const worker = new Worker(context, config.worker)
const server = createServer(toNodeHandler(createEngineApp(context, config.serviceToken, { worker: () => worker.health() })))
// Long enough for the largest video; only the dashboard API reaches this port.
server.requestTimeout = mediaUploadTimeoutMs
server.headersTimeout = 10_000
server.listen(config.port, config.host, () => log('info', 'engine listening', { host: config.host, port: config.port }))

if (config.worker.enabled) worker.start()
void whatsappLinks.start().catch((error: unknown) => log('error', 'whatsapp links did not start', errorFields(error)))
void telegramUpdates.start()
// Events to the control plane, after the commits that queued them (ADR 0005).
const controlEvents = config.controlPlaneEventsUrl
  ? new ControlEventSender(context, { url: config.controlPlaneEventsUrl, key: controlEventKey(config.serviceToken) }) : undefined
controlEvents?.start()
log('info', 'answering', { decisionModel: Boolean(context.decisionModel), draftModel: Boolean(context.draftModel), controlEvents: Boolean(controlEvents) })

let stopping = false
async function shutdown(reason: string, exitCode = 0) {
  if (stopping) return
  stopping = true
  log(exitCode ? 'error' : 'info', 'shutting down', { reason, graceMs: config.worker.shutdownGraceMs })
  // Whatever hangs below, the process ends a little after the grace.
  setTimeout(() => process.exit(exitCode || 1), config.worker.shutdownGraceMs + 10_000).unref()
  try {
    server.close()
    await worker.stop(config.worker.shutdownGraceMs)
    await whatsappLinks.stop()
    await telegramUpdates.stop()
    await controlEvents?.stop()
    await pool.end()
    await engineLock?.release()
  } catch (error) {
    log('error', 'shutdown step failed', errorFields(error))
  }
  process.exit(exitCode)
}
process.on('SIGTERM', signal => void shutdown(signal))
process.on('SIGINT', signal => void shutdown(signal))
process.on('unhandledRejection', error => log('error', 'unhandled rejection', errorFields(error)))
// Unknown state after an exception nothing caught: let the publishes in flight finish, then exit for the orchestrator to restart.
process.on('uncaughtException', error => {
  log('error', 'uncaught exception', errorFields(error))
  void shutdown('uncaught_exception', 1)
})
