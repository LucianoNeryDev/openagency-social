import { createHmac, randomBytes } from 'node:crypto'
import { request } from 'node:https'
import { BlockedAddress, isPublicAddress, publicOnlyLookup, publicUrlProblem, systemResolver, type Resolver } from './public-address.js'

/** A webhook request is given this long, connection to last byte read. */
export const webhookTimeoutMs = 10_000
/** At most this much of a receiver's answer is read; the rest is dropped. */
const maxResponseBytes = 1_024

export interface WebhookRequest {
  url: string
  headers: Record<string, string>
  body: string
}

export type WebhookResult =
  | { kind: 'delivered', status: number }
  | { kind: 'failed', status: number | null, error: string }

export type WebhookSender = (request: WebhookRequest) => Promise<WebhookResult>

/** `whsec_` and 32 random bytes, base64: the Standard Webhooks secret form. */
export function newWebhookSecret() {
  return `whsec_${randomBytes(32).toString('base64')}`
}

/**
 * Standard Webhooks signature: base64 HMAC-SHA256 over `<id>.<timestamp>.<body>`,
 * keyed with the decoded secret. One `v1,<signature>` per secret, space separated.
 */
export function signWebhook(secrets: string[], id: string, timestamp: number, body: string) {
  return secrets.map(secret => {
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
    return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`
  }).join(' ')
}

/**
 * POSTs a webhook over HTTPS. Redirects are not followed; a 2xx is
 * delivered, anything else (or no answer within the timeout) failed. Only
 * the status and a short, clipped part of the answer are kept.
 */
export function createWebhookSender(options: { timeoutMs?: number,
  /** Tests only: where host names lead, which addresses may be reached, and the CA of a local server. */
  resolver?: Resolver, allowAddress?: (address: string) => boolean, ca?: string } = {}): WebhookSender {
  const timeoutMs = options.timeoutMs ?? webhookTimeoutMs
  const lookup = publicOnlyLookup(options.resolver ?? systemResolver, options.allowAddress ?? isPublicAddress)
  return target => new Promise(resolve => {
    const problem = publicUrlProblem(target.url)
    if (problem) return resolve({ kind: 'failed', status: null, error: `url ${problem}` })
    const url = new URL(target.url)
    let settled = false
    const finish = (result: WebhookResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const outgoing = request(url, {
      method: 'POST', lookup, timeout: timeoutMs, agent: false, ...(options.ca ? { ca: options.ca } : {}),
      headers: { ...target.headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(target.body), 'user-agent': 'OpenAgency-Social-Webhooks/1' },
    }, response => {
      const status = response.statusCode ?? 0
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        if (size < maxResponseBytes) chunks.push(chunk)
        size += chunk.length
        if (size >= maxResponseBytes) response.destroy()
      })
      const done = () => {
        if (status >= 200 && status < 300) return finish({ kind: 'delivered', status })
        const answer = Buffer.concat(chunks).toString('utf8').slice(0, 200).replace(/[\r\n\t]+/g, ' ').trim()
        finish({ kind: 'failed', status, error: status >= 300 && status < 400 ? 'redirect not followed' : answer ? `HTTP ${status}: ${answer}` : `HTTP ${status}` })
      }
      response.on('end', done)
      response.on('close', done)
      response.on('error', done)
    })
    const timer = setTimeout(() => {
      outgoing.destroy()
      finish({ kind: 'failed', status: null, error: 'timeout' })
    }, timeoutMs)
    outgoing.on('timeout', () => outgoing.destroy(new Error('timeout')))
    outgoing.on('error', error => finish({ kind: 'failed', status: null,
      error: error instanceof BlockedAddress ? error.message : `request failed: ${(error as NodeJS.ErrnoException).code ?? error.message}`.slice(0, 200) }))
    outgoing.end(target.body)
  })
}
