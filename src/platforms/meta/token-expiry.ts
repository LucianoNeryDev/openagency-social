import { z } from 'zod'
import type { AccessExpiry, ResolvedProviderApp } from '../types.js'
import type { GraphCall, GraphClient } from './graph.js'

/**
 * `debug_token`'s ends of a grant, in Unix seconds: `expires_at` for the
 * token (0 when it does not expire: a Page token from a long-lived user
 * token, a system user's token) and `data_access_expires_at` for Meta's
 * 90-day data access (0 when it does not apply).
 * https://developers.facebook.com/docs/graph-api/reference/debug_token/
 */
export const tokenExpiryFields = {
  expires_at: z.number().int().nonnegative().optional(),
  data_access_expires_at: z.number().int().nonnegative().optional(),
}
const debugSchema = z.object({ data: z.object(tokenExpiryFields) })

const fromUnix = (seconds: number | undefined) => seconds ? new Date(seconds * 1000) : null

/** The grant's ends as `debug_token` gave them; `tokenExpires: false` for a token known not to expire (a Page token). */
export function tokenExpiry(data: { expires_at?: number | undefined, data_access_expires_at?: number | undefined }, options: { tokenExpires?: boolean } = {}): AccessExpiry {
  return { expiresAt: options.tokenExpires === false ? null : fromUnix(data.expires_at), dataAccessExpiresAt: fromUnix(data.data_access_expires_at) }
}

/**
 * Reads a token's ends with the app's own token: one call, made with
 * `call` (the daily check's budget). Undefined when Meta does not answer;
 * the check itself already proved the token works.
 */
export async function readTokenExpiry(graph: GraphClient, app: ResolvedProviderApp, token: string, call: Pick<GraphCall, 'onRequest'> = {}) {
  try {
    const debug = debugSchema.parse(await graph.request('GET', '/debug_token', { token: `${app.externalAppId}|${app.secret}`, query: { input_token: token }, ...call }))
    return tokenExpiry(debug.data)
  } catch {
    return undefined
  }
}
