import { describe, expect, it } from 'vitest'
import { RetentionHeartbeat, retentionStaleAfterMs } from '../src/retention.js'

describe('the retention heartbeat', () => {
  const start = Date.parse('2026-12-10T08:00:00Z')

  it('is off without a worker, ok after a start and a pass, stale after three intervals without one', () => {
    const heartbeat = new RetentionHeartbeat()
    expect(heartbeat.report(start)).toEqual({ retention: 'off', retentionLastSucceededAt: null })
    heartbeat.start(start)
    // A worker that just started has had no time to run a pass yet.
    expect(heartbeat.report(start + retentionStaleAfterMs)).toEqual({ retention: 'ok', retentionLastSucceededAt: null })
    expect(heartbeat.report(start + retentionStaleAfterMs + 1).retention).toBe('stale')
    heartbeat.succeeded(new Date(start + 60_000))
    expect(heartbeat.report(start + 2 * 60_000)).toEqual({ retention: 'ok', retentionLastSucceededAt: '2026-12-10T08:01:00.000Z' })
    expect(heartbeat.report(start + 60_000 + retentionStaleAfterMs + 1).retention).toBe('stale')
  })

  it('is failing from a failed pass until one succeeds', () => {
    const heartbeat = new RetentionHeartbeat()
    heartbeat.start(start)
    heartbeat.succeeded(new Date(start + 1_000))
    heartbeat.failed(new Date(start + 2_000))
    expect(heartbeat.report(start + 3_000).retention).toBe('failing')
    heartbeat.succeeded(new Date(start + 4_000))
    expect(heartbeat.report(start + 5_000).retention).toBe('ok')
  })
})
