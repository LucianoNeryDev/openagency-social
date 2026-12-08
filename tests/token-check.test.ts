import { describe, expect, it } from 'vitest'
import { RateLimited } from '../src/platforms/types.js'
import { refusedRead } from '../src/token-check.js'

const http = (failure: Record<string, unknown>) => Object.assign(new Error('Graph GET /1 returned 400'), { failure: { kind: 'http', message: 'x', ...failure } })

describe('refusedRead', () => {
  it('names a definite 4xx refusal by its status and codes only', () => {
    expect(refusedRead(http({ status: 400, code: 100, subcode: 33, transient: false }))).toEqual({ status: 400, code: 100, subcode: 33 })
    expect(refusedRead(http({ status: 403, transient: false }))).toEqual({ status: 403 })
  })

  it('leaves transient failures, rate limits, server errors and anything else to the next pass', () => {
    expect(refusedRead(http({ status: 400, code: 2, transient: true }))).toBeNull()
    expect(refusedRead(http({ status: 429, transient: false }))).toBeNull()
    expect(refusedRead(http({ status: 500, transient: false }))).toBeNull()
    expect(refusedRead(Object.assign(new Error('lost'), { failure: { kind: 'lost' } }))).toBeNull()
    expect(refusedRead(new Error('socket hang up'))).toBeNull()
    expect(refusedRead(new RateLimited('slow down'))).toBeNull()
    expect(refusedRead(null)).toBeNull()
  })
})
