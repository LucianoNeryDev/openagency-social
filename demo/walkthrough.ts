/**
 * A walk through the engine with synthetic data only: two fictional tenants,
 * a simulated platform (demo/simulated-adapter.ts) and a disposable
 * PostgreSQL 17 database. It drives the real HTTP API and the real worker,
 * reconcile, webhook and key-rotation code, and prints what each step
 * returned. No platform, network service or real account is involved.
 *
 * Run it with `pnpm demo` (docs/demo.md); tests/demo.integration.test.ts
 * checks that docs/demo/transcript.txt is what it prints.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the walkthrough reads the API's JSON answers untyped, as a script would */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from 'h3/node'
import type { EngineContext } from '../src/context.js'
import { providerApps } from '../src/db/schema.js'
import { createEngineApp } from '../src/http/app.js'
import { claimNext, executeClaimed } from '../src/jobs/worker.js'
import { keyUsage, resealAll } from '../src/keys.js'
import { deliverDueWebhooks } from '../src/webhooks.js'
import type { WebhookRequest } from '../src/webhook-sender.js'
import { postgresFixture } from '../tests/fixtures/postgres.js'
import { SimulatedPlatform } from './simulated-adapter.js'

// Every identifier below is invented for the demo.
const bakery = 'demo-tenant-bakery'
const club = 'demo-tenant-cycling-club'
const providerAppId = 'demo-meta-app'

let now: Date
let write: (line: string) => void
const advance = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000)
  print(`   (clock moves ${minutes} min to ${now.toISOString()})`)
}

// IDs are random on every run; the transcript names them in order of appearance so two runs read the same.
let names = new Map<string, string>()
const stable = (text: string) => text
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
    if (!names.has(id)) names.set(id, `<id-${names.size + 1}>`)
    return names.get(id)!
  })
  .replace(/whsec_[A-Za-z0-9+/=]+/g, 'whsec_<not shown>')
  .replace(/"state":"[A-Za-z0-9_-]{32,}"/g, '"state":"<state>"')
const print = (line = '') => write(stable(line))
const section = (title: string) => print(`\n== ${title}`)

/** Runs the walkthrough on a new database and passes each line of the transcript to `output`. */
export async function runDemo(output: (line: string) => void) {
  write = output
  names = new Map()
  now = new Date('2030-03-04T08:00:00Z')
  const fixture = await postgresFixture()
  const server = createServer()
  try {
    // Seed: one provider app (the agency's own), with a made-up app ID and secret.
    await fixture.db.insert(providerApps).values({ id: providerAppId, platform: 'meta', externalAppId: '000000000000001', ownerKind: 'agency', secretRef: providerAppId })
    const platform = new SimulatedPlatform()
    platform.now = () => now
    const outbox: WebhookRequest[] = []
    const context: EngineContext = {
      db: fixture.db,
      adapters: new Map([['meta', platform]]),
      keyring: { activeKeyId: 'demo-key-1', keys: new Map([['demo-key-1', randomBytes(32)]]) },
      providerSecrets: new Map([[providerAppId, 'synthetic-app-secret']]),
      // Receivers are not contacted: the demo keeps each signed request and checks it as a receiver would.
      webhookSender: async request => { outbox.push(request); return { kind: 'delivered', status: 204 } },
      now: () => now,
    }
    const token = randomBytes(24).toString('hex')
    server.on('request', toNodeHandler(createEngineApp(context, token)))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    async function call(method: string, path: string, body?: unknown, show: (value: any) => unknown = value => value) {
      const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) })
      const value = await response.json() as any
      print(`-> ${method} ${path}${body ? ` ${JSON.stringify(body)}` : ''}`)
      print(`<- ${response.status} ${JSON.stringify(response.ok ? show(value) : value)}`)
      return value
    }
    const jobsOf = async (organizationId: string, postId: string) => (await call('GET', `/v1/jobs?organizationId=${organizationId}&postId=${postId}`, undefined,
      value => value.jobs.map((job: any) => ({ id: job.id, state: job.state, attemptCount: job.attemptCount, receipt: job.receipt, lastError: job.lastError })))).jobs
    async function work() {
      const claimed = await claimNext(context)
      if (!claimed) { print('   worker: nothing due'); return }
      const outcome = await executeClaimed(context, claimed)
      print(`   worker: claimed job ${claimed.jobId}, attempt ${claimed.attemptId} -> ${JSON.stringify(outcome)}`)
    }

    section('1. Two fictional tenants connect a page each (OAuth answered by the simulated platform)')
    for (const [organizationId, name] of [[bakery, 'Example Bakery (fictional)'], [club, 'Example Cycling Club (fictional)']] as const) {
      platform.accounts = [{ kind: 'facebook_page', externalId: `${organizationId}-page`, name, token: `synthetic-token-${organizationId}`, tokenExpiresAt: null }]
      const { state } = await call('POST', '/v1/connect/start', { organizationId, providerAppId }, value => ({ authorizeUrl: value.authorizeUrl.replace(/state=.*/, 'state=<state>') }))
      await call('POST', '/v1/connect/finish', { organizationId, state, code: 'synthetic-code' },
        value => ({ channels: value.channels.map((channel: any) => ({ id: channel.id, name: channel.name, kind: channel.kind, status: channel.status })) }))
    }
    const [bakeryPage] = (await call('GET', `/v1/tenants/${bakery}/channels`, undefined, value => value.channels.map((channel: any) => channel.id))).channels
    print('   The page tokens are sealed with AES-256-GCM; the API never returns them.')

    section('2. The bakery subscribes a webhook (the secret is returned once)')
    const { secret, webhook } = await call('POST', `/v1/tenants/${bakery}/webhooks`, { url: 'https://hooks.example.com/bakery', eventTypes: ['post.published', 'post.uncertain', 'post.failed'] },
      value => ({ webhook: { id: value.webhook.id, url: value.webhook.url, eventTypes: value.webhook.eventTypes }, secret: value.secret }))

    section('3. Submit an approved post, then the same revision again (idempotent)')
    const post = (postId: string, content: string) => ({ organizationId: bakery, postId, revision: 1, approvedByUserId: 'demo-editor', approvedAt: now.toISOString(),
      publishAt: new Date(now.getTime() + 30 * 60_000).toISOString(), content, channels: [{ channelId: bakeryPage.id }] })
    const created = (value: any) => ({ created: value.created, jobs: value.jobs.map((job: any) => ({ id: job.id, state: job.state, publishAt: job.publishAt })) })
    await call('POST', '/v1/jobs', post('spring-menu', 'Our spring menu starts Monday.'), created)
    await call('POST', '/v1/jobs', post('spring-menu', 'Our spring menu starts Monday.'), created)
    print('   Same revision, different text: refused rather than silently replaced.')
    await call('POST', '/v1/jobs', post('spring-menu', 'Our spring menu starts Tuesday.'), created)

    section('4. The platform rate-limits the first try; the job waits and is retried')
    platform.script = ['rate_limited']
    advance(30)
    await work()
    await jobsOf(bakery, 'spring-menu')
    await work()
    advance(platform.retryAfterMinutes)
    await work()
    await jobsOf(bakery, 'spring-menu')

    section('5. A request that was sent but never answered becomes uncertain, and is never retried by itself')
    await call('POST', '/v1/jobs', post('opening-hours', 'Open until 19:00 on Saturdays.'), created)
    platform.script = ['timeout_after_send']
    advance(30)
    await work()
    const [uncertain] = await jobsOf(bakery, 'opening-hours')
    print('   Reconcile asks the platform whether the post exists. Too early: the platform may not show it yet.')
    await call('POST', `/v1/jobs/${uncertain.id}/reconcile`, { organizationId: bakery }, value => ({ result: value.result, detail: value.detail }))
    advance(16)
    platform.found = { kind: 'published', externalId: 'sim-found-1', url: 'https://platform.invalid/posts/sim-found-1' }
    await call('POST', `/v1/jobs/${uncertain.id}/reconcile`, { organizationId: bakery }, value => ({ result: value.result, receipt: value.job.receipt }))

    section('6. When reconcile cannot tell, a person decides')
    await call('POST', '/v1/jobs', post('new-bread', 'Rye loaves are back.'), created)
    platform.script = ['timeout_after_send']
    advance(30)
    await work()
    const [second] = await jobsOf(bakery, 'new-bread')
    platform.found = { kind: 'ambiguous', detail: 'Simulated: two posts share this caption' }
    advance(16)
    await call('POST', `/v1/jobs/${second.id}/reconcile`, { organizationId: bakery }, value => ({ result: value.result, detail: value.detail }))
    await call('POST', `/v1/jobs/${second.id}/resolve`, { organizationId: bakery, outcome: 'published', externalId: 'sim-checked-by-hand', resolvedByUserId: 'demo-editor' },
      value => ({ state: value.job.state, receipt: value.job.receipt }))
    print(`   The simulated platform received ${platform.sent} visible requests for 3 posts: none was sent twice.`)

    section('7. The other tenant sees none of it')
    await jobsOf(club, 'spring-menu')
    await call('POST', `/v1/jobs/${uncertain.id}/reconcile`, { organizationId: club })
    await call('POST', '/v1/jobs', { ...post('borrowed-page', 'Hello from another tenant'), organizationId: club })
    await call('GET', `/v1/tenants/${club}/webhooks/${webhook.id}/deliveries`)

    section('8. Webhooks: signed deliveries, checked as a receiver would')
    await deliverDueWebhooks(context)
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
    const verify = (request: WebhookRequest, body: string) => {
      const expected = Buffer.from(`v1,${createHmac('sha256', key).update(`${request.headers['webhook-id']}.${request.headers['webhook-timestamp']}.${body}`).digest('base64')}`)
      return request.headers['webhook-signature']!.split(' ').some(value => value.length === expected.length && timingSafeEqual(Buffer.from(value), expected))
    }
    print(`   ${outbox.length} requests to https://hooks.example.com/bakery (none sent to the network):`)
    for (const request of outbox) {
      const event = JSON.parse(request.body)
      const item = event.data?.items?.[0] ?? event.data
      print(`   ${event.type} post=${item.postId} ${item.externalId ? `externalId=${item.externalId}` : `code=${item.code}`} signature valid: ${verify(request, request.body)}`)
    }
    const tampered = outbox[0]!.body.replace('published', 'failed')
    print(`   The first body with one word changed: signature valid: ${verify(outbox[0]!, tampered)}`)

    section('9. Key rotation: add a new token key, make it active, reseal, retire the old one')
    print(`   before: ${JSON.stringify(await keyUsage(fixture.db))}`)
    context.keyring = { activeKeyId: 'demo-key-2', keys: new Map([...context.keyring.keys, ['demo-key-2', randomBytes(32)]]) }
    print(`   reseal: ${JSON.stringify(await resealAll(context))}`)
    print(`   after:  ${JSON.stringify(await keyUsage(fixture.db))}`)
    context.keyring = { activeKeyId: 'demo-key-2', keys: new Map([['demo-key-2', context.keyring.keys.get('demo-key-2')!]]) }
    print('   With only demo-key-2 left, the engine still publishes with the resealed page token:')
    await call('POST', '/v1/jobs', post('after-rotation', 'Fresh focaccia at 7.'), created)
    advance(30)
    await work()
  } finally {
    server.close()
    await fixture.cleanup()
  }
}
