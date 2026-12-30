import { describe, expect, it } from 'vitest'
import { conflict, databaseTroubleOf } from '../src/errors.js'

const coded = (code: string, message = 'refused') => Object.assign(new Error(message), { code })
/** As drizzle hands it on. */
const wrapped = (cause: Error) => new Error('Failed query: update', { cause })

describe('what a database refuses only for now', () => {
  it.each(['40P01', '40001', '55P03', '57014', '57P01', '53300', '08006', 'ECONNRESET', 'EPIPE'])('is worth another try: %s', (code) => {
    expect(databaseTroubleOf(wrapped(coded(code)))).toBe(true)
  })
  it.each(['Connection terminated unexpectedly', 'timeout exceeded when trying to connect'])('is worth another try: %s', (message) => {
    expect(databaseTroubleOf(wrapped(new Error(message)))).toBe(true)
  })
  it.each([['a taken key', wrapped(coded('23505'))], ['a wrong column', wrapped(coded('42703'))], ['a mistake here', new TypeError('x is undefined')],
    ['a decision here', conflict('message_gone', 'Gone')], ['nothing', undefined]])('is not tried again for %s', (_name, error) => {
    expect(databaseTroubleOf(error)).toBe(false)
  })
})
