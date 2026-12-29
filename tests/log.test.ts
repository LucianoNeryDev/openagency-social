import { DrizzleQueryError } from 'drizzle-orm/errors'
import { expect, it } from 'vitest'
import { errorFields } from '../src/log.js'

it('logs a failed query without its values', () => {
  const cause = Object.assign(new Error('duplicate key value'), { code: '23505' })
  const error = new DrizzleQueryError('insert into "direct_messages" ("text") values ($1)', ['Sono allergica\nparams: alle noci'], cause)
  expect(errorFields(error)).toEqual({ error: 'Error', detail: 'Failed query: insert into "direct_messages" ("text") values ($1)', sqlState: '23505' })
  expect(errorFields(new Error('boom\nparams: kept'))).toEqual({ error: 'Error', detail: 'boom\nparams: kept' })
})
