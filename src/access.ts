import { and, eq, isNotNull, ne, or, sql } from 'drizzle-orm'
import { clock, recordEvent, type EngineContext } from './context.js'
import { queueControlEvent } from './control-events.js'
import type { Executor } from './db/client.js'
import { channels, type AccessState } from './db/schema.js'
import { errorFields, log } from './log.js'
import type { AccessExpiry } from './platforms/types.js'
import { emitWebhookEvents } from './webhooks.js'

// How long a channel's access to its platform lasts: Meta's user tokens
// (about 60 days, WhatsApp's user-token connect) and Meta's data access (90
// days after the person last used the app), and a Google refresh token that
// Google says ends (`refresh_token_expires_in`). The control plane is told
// before it runs out, so a person can connect the channel again in time.

/** Access that ends within this long is `expiring`: two weeks' warning. */
export const accessExpiringWithinMs = 14 * 24 * 60 * 60_000
/** How often the worker looks for channels whose state moved with the clock. */
export const accessStateIntervalMs = 60 * 60_000
const perPass = 500

type ChannelRow = typeof channels.$inferSelect
type AccessColumns = Pick<ChannelRow, 'accessExpiresAt' | 'dataAccessExpiresAt' | 'accessCheckedAt'>

/** The earlier of the two ends; null when the platform gives neither. */
export function accessEndsAt(row: Pick<ChannelRow, 'accessExpiresAt' | 'dataAccessExpiresAt'>) {
  const ends = [row.accessExpiresAt, row.dataAccessExpiresAt].filter((value): value is Date => value !== null)
  return ends.length ? new Date(Math.min(...ends.map(value => value.getTime()))) : null
}

/**
 * `unknown` until the engine has learned the grant's ends, `expired` once
 * the earlier one has passed, `expiring` within 14 days of it, else `ok`
 * (also when the platform gives no end).
 */
export function accessState(row: AccessColumns, now: Date): AccessState {
  if (!row.accessCheckedAt) return 'unknown'
  const end = accessEndsAt(row)
  if (!end) return 'ok'
  if (end.getTime() <= now.getTime()) return 'expired'
  return end.getTime() - now.getTime() <= accessExpiringWithinMs ? 'expiring' : 'ok'
}

export interface AccessView {
  expiresAt: string | null
  dataAccessExpiresAt: string | null
  state: AccessState
  checkedAt: string | null
}

export function accessView(row: AccessColumns, now: Date): AccessView {
  return { expiresAt: row.accessExpiresAt?.toISOString() ?? null, dataAccessExpiresAt: row.dataAccessExpiresAt?.toISOString() ?? null,
    state: accessState(row, now), checkedAt: row.accessCheckedAt?.toISOString() ?? null }
}

/** SQL: the channel's access has not run out (true while unknown or without an end). */
export function accessUsable(now: Date) {
  return sql<boolean>`coalesce(least(${channels.accessExpiresAt}, ${channels.dataAccessExpiresAt}) > ${now.toISOString()}::timestamptz, true)`
}

/**
 * Stores what the platform just said about the grant's ends, or, with
 * `undefined`, only that the grant was proved now (the ends stay as they
 * were). `null` forgets them: a new grant whose ends are not known. Then
 * announces a change of state.
 */
export async function recordAccess(executor: Executor, channelId: string, expiry: AccessExpiry | null | undefined, now: Date) {
  const values = expiry === undefined ? { accessCheckedAt: now }
    : expiry === null ? { accessExpiresAt: null, dataAccessExpiresAt: null, accessCheckedAt: null }
      : { accessExpiresAt: expiry.expiresAt, dataAccessExpiresAt: expiry.dataAccessExpiresAt, accessCheckedAt: now }
  await executor.update(channels).set(values).where(eq(channels.id, channelId))
  return syncAccessState(executor, channelId, now)
}

/**
 * Compares the channel's access state with the one last announced, under a
 * row lock, and announces a change: `channels.changed` to the control plane
 * (ADR 0005), `channel.access.changed` to the tenant's webhooks, an event,
 * and one log line. A disabled channel's state is kept quietly.
 */
export async function syncAccessState(executor: Executor, channelId: string, now: Date) {
  const [row] = await executor.select().from(channels).where(eq(channels.id, channelId)).for('update').limit(1)
  if (!row) return false
  const state = accessState(row, now)
  if (state === row.accessState) return false
  await executor.update(channels).set({ accessState: state }).where(eq(channels.id, channelId))
  if (row.status === 'disabled') return false
  const access = accessView(row, now)
  await recordEvent(executor, { organizationId: row.organizationId, kind: 'channel.access_changed', channelId,
    detail: { state, previousState: row.accessState, expiresAt: access.expiresAt, dataAccessExpiresAt: access.dataAccessExpiresAt } })
  await queueControlEvent(executor, 'channels.changed', row.organizationId, now)
  await emitWebhookEvents(executor, { organizationId: row.organizationId, type: 'channel.access.changed', channelId, occurredAt: now,
    items: [{ channelId, platform: row.platform, kind: row.kind, name: row.name, access, previousState: row.accessState }] })
  if (state === 'expired') log('warn', 'channel access expired: posts on it fail and its reads are skipped until it is connected again', { channelId })
  else log('info', 'channel access changed', { channelId, state, previousState: row.accessState })
  return true
}

/**
 * The clock moves states on without any read: `ok` becomes `expiring`, then
 * `expired`. A database-only pass over the channels whose ends are known,
 * or whose announced state is not `unknown`.
 */
export async function refreshAccessStates(context: EngineContext) {
  const now = clock(context)
  const rows = await context.db.select().from(channels)
    .where(and(ne(channels.status, 'disabled'), or(isNotNull(channels.accessExpiresAt), isNotNull(channels.dataAccessExpiresAt), ne(channels.accessState, 'unknown'))))
    .limit(5_000)
  let changed = 0
  for (const row of rows.filter(value => accessState(value, now) !== value.accessState).slice(0, perPass)) {
    try {
      if (await context.db.transaction(transaction => syncAccessState(transaction, row.id, now))) changed++
    } catch (error) {
      log('warn', 'access state not updated', { channelId: row.id, ...errorFields(error) })
    }
  }
  return { changed }
}
