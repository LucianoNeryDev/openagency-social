import type { Reservation } from '../../src/budget.js'

/** Half a Pacific day: far from the cut-off before midnight. */
export const halfDayMs = 12 * 3_600_000

/**
 * A granted reservation of YouTube's daily share, `dayEndsInMs` before its
 * day ends, whose `refund` calls `onRefund` the first time only (as the
 * database's does) and answers whether it gave anything back.
 */
export function granted(options: { dayEndsInMs?: number, resetsAt?: Date, onRefund?: () => void } = {}): Reservation {
  let used = false
  return { reserved: true, resetsAt: options.resetsAt ?? new Date('2030-01-02T08:00:00Z'), dayEndsInMs: options.dayEndsInMs ?? halfDayMs,
    refund: async () => {
      if (used) return false
      used = true
      options.onRefund?.()
      return true
    } }
}
