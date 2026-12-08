import { describe, expect, it } from 'vitest'
import { accessEndsAt, accessExpiringWithinMs, accessState, accessView } from '../src/access.js'
import { fitsWindow, nextFreeTime } from '../src/jobs/publishing-limit.js'

const now = new Date('2030-01-01T10:00:00Z')
const at = (ms: number) => new Date(now.getTime() + ms)
const day = 24 * 60 * 60_000
const hour = 60 * 60_000

describe('access state', () => {
  const row = (expiresAt: Date | null, dataAccessExpiresAt: Date | null, accessCheckedAt: Date | null = now) => ({ accessExpiresAt: expiresAt, dataAccessExpiresAt, accessCheckedAt })

  it('is unknown until learned, and ok when the platform gives no end', () => {
    expect(accessState(row(null, null, null), now)).toBe('unknown')
    expect(accessState(row(at(day), null, null), now)).toBe('unknown')
    expect(accessState(row(null, null), now)).toBe('ok')
  })

  it('counts from the earlier end, expiring within 14 days and expired from the end itself', () => {
    expect(accessEndsAt(row(at(30 * day), at(20 * day)))).toEqual(at(20 * day))
    expect(accessState(row(at(30 * day), at(20 * day)), now)).toBe('ok')
    expect(accessState(row(null, at(accessExpiringWithinMs + 1)), now)).toBe('ok')
    expect(accessState(row(null, at(accessExpiringWithinMs)), now)).toBe('expiring')
    expect(accessState(row(at(1), at(90 * day)), now)).toBe('expiring')
    expect(accessState(row(now, null), now)).toBe('expired')
    expect(accessState(row(null, at(-1)), now)).toBe('expired')
  })

  it('shows the times as the API gives them', () => {
    expect(accessView(row(null, at(10 * day)), now)).toEqual({ expiresAt: null, dataAccessExpiresAt: at(10 * day).toISOString(), state: 'expiring',
      checkedAt: now.toISOString() })
    expect(accessView(row(null, null, null), now)).toEqual({ expiresAt: null, dataAccessExpiresAt: null, state: 'unknown', checkedAt: null })
  })
})

describe('Instagram publishing limit', () => {
  const t = now.getTime()
  const times = (count: number, start: number, step = 0) => Array.from({ length: count }, (_, index) => start + index * step)

  it('lets the hundredth post of a window in and refuses the hundred and first', () => {
    expect(fitsWindow(times(99, t - hour), t, 100, day)).toBe(true)
    expect(fitsWindow(times(100, t - hour), t, 100, day)).toBe(false)
  })

  it('counts a window of exactly 24 hours: a post 24 hours before has left it', () => {
    expect(fitsWindow(times(100, t - day), t, 100, day)).toBe(true)
    expect(fitsWindow(times(100, t - day + 1), t, 100, day)).toBe(false)
  })

  it('refuses a post that would take a later scheduled post over its limit', () => {
    // 99 posts an hour after `t`, one 22 hours before: `t`'s own window holds 2, the later one's would hold 101.
    const scheduled = [t - 22 * hour, ...times(99, t + hour)]
    expect(fitsWindow(scheduled, t, 100, day)).toBe(false)
    // 23 hours before, it has left the later post's window (`(end - 24 h, end]`).
    expect(fitsWindow([t - 23 * hour, ...times(99, t + hour)], t, 100, day)).toBe(true)
    // A post 23 hours before a full block is in none of the block's windows.
    expect(fitsWindow(times(100, t + hour), t - day + hour, 100, day)).toBe(true)
  })

  it('gives the next free time: when the oldest counted post leaves the window', () => {
    const published = times(100, t - 20 * hour, 60_000)
    expect(fitsWindow(published, t, 100, day)).toBe(false)
    const free = nextFreeTime(published, t, 100, day)
    expect(free).toBe(t - 20 * hour + day)
    expect(fitsWindow(published, free, 100, day)).toBe(true)
    expect(fitsWindow(published, free - 1, 100, day)).toBe(false)
  })

  it('gives a time after a block of later posts when the requested one sits before it', () => {
    const later = times(100, t + hour)
    const free = nextFreeTime(later, t, 100, day)
    expect(fitsWindow(later, free, 100, day)).toBe(true)
    expect(free).toBe(t + hour + day)
  })
})
