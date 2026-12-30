import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { toNodeHandler } from 'h3/node'
import { z } from 'zod'
import { runnerPublicKeyFor } from '../crypto/sealed.js'
import { errorFields, log, registerLogSecrets } from '../log.js'
import { ActionStore } from './actions.js'
import { Profiles } from './browser.js'
import { Executor } from './executor.js'
import { createRunnerApp } from './http.js'
import { downloadMedia } from './media.js'
import { outlineOf } from './outline.js'
import { linkedinScripts } from './scripts/linkedin.js'
import { pinterestScripts } from './scripts/pinterest.js'
import { redditScripts } from './scripts/reddit.js'
import { threadsScripts } from './scripts/threads.js'
import { tiktokScripts } from './scripts/tiktok.js'
import { xScripts } from './scripts/x.js'
import { withSocial } from './social/index.js'

const singleLine = z.string().min(1).refine(value => !/[\r\n]/.test(value))
const config = z.object({
  // A private address only the engine can reach (loopback by default).
  RUNNER_HOST: z.string().default('127.0.0.1'),
  RUNNER_PORT: z.coerce.number().int().min(1).max(65_535).default(3430),
  RUNNER_TOKEN: singleLine.refine(value => value.length >= 32),
  RUNNER_PRIVATE_KEY: singleLine,
  // Browser profiles and actions.json; a persistent volume.
  RUNNER_DATA_DIR: z.string().min(1).default('/var/lib/openagency-social-runner'),
  RUNNER_NTFY_URL: z.url({ protocol: /^https$/ }).optional(),
  CHROMIUM_PATH: z.string().optional(),
  // Where a person reaches the noVNC screen, shown by the dashboard. Only a link: the runner does not serve it.
  RUNNER_TAKEOVER_URL: z.preprocess(value => value === '' ? undefined : value, z.url({ protocol: /^https?$/ }).optional()),
}).parse(process.env)
registerLogSecrets([config.RUNNER_TOKEN, config.RUNNER_PRIVATE_KEY])
const dataDir = config.RUNNER_DATA_DIR

mkdirSync(join(dataDir, 'profiles'), { recursive: true, mode: 0o700 })
const store = new ActionStore(join(dataDir, 'actions.json'))
const profiles = new Profiles(join(dataDir, 'profiles'), config.CHROMIUM_PATH)
const executor = new Executor({
  store,
  runnerPrivateKey: config.RUNNER_PRIVATE_KEY,
  scripts: { tiktok: withSocial('tiktok', tiktokScripts(profiles), profiles), x: withSocial('x', xScripts(profiles), profiles),
    linkedin: withSocial('linkedin', linkedinScripts(profiles), profiles), threads: withSocial('threads', threadsScripts(profiles), profiles),
    pinterest: withSocial('pinterest', pinterestScripts(profiles), profiles), reddit: withSocial('reddit', redditScripts(profiles), profiles) },
  interrupt: () => profiles.close(),
  outline: async (action) => {
    const page = profiles.current(action.account.id)
    return page && outlineOf(page)
  },
  download: action => downloadMedia(action),
  // An ntfy topic. Never carries credentials or screenshots.
  notify: async (message) => {
    if (!config.RUNNER_NTFY_URL) return
    await fetch(config.RUNNER_NTFY_URL, { method: 'POST', body: message, signal: AbortSignal.timeout(10_000) })
  },
})
let ready = false
const wake = () => void (ready && executor.tick().catch(error => log('error', 'runner tick failed', errorFields(error))))
const timer = setInterval(wake, 2_000)

const server = createServer(toNodeHandler(createRunnerApp(store, config.RUNNER_TOKEN, wake, profiles,
  { publicKey: runnerPublicKeyFor(config.RUNNER_PRIVATE_KEY), ...(config.RUNNER_TAKEOVER_URL ? { takeoverUrl: config.RUNNER_TAKEOVER_URL } : {}) })))
server.requestTimeout = 30_000
server.listen(config.RUNNER_PORT, config.RUNNER_HOST, () => {
  // With the port ours, no other runner is at work here.
  const cleared = profiles.clearStaleLocks()
  if (cleared) log('warn', 'stale browser profile locks removed', { profiles: cleared })
  ready = true
  log('info', 'runner listening', { host: config.RUNNER_HOST, port: config.RUNNER_PORT })
})

async function shutdown(signal: string) {
  log('info', 'runner shutting down', { signal })
  clearInterval(timer)
  executor.stop()
  server.close()
  await profiles.close()
  process.exit(0)
}
process.on('SIGTERM', signal => void shutdown(signal))
process.on('SIGINT', signal => void shutdown(signal))
process.on('unhandledRejection', error => log('error', 'unhandled rejection', errorFields(error)))
