import { sql, type AnyColumn, type SQL } from 'drizzle-orm'

/** The longest search of the stored comments and conversations. */
export const maxSearchLength = 100

/** Whether the column contains the words as typed, whatever their case: `%` and `_` stand for themselves. */
export const contains = (column: AnyColumn, words: string): SQL => sql`${column} ilike ${`%${words.replace(/[\\%_]/g, '\\$&')}%`}`

/** A search for a person: `@name` finds the username, which is stored without the `@`. */
export const personWords = (search: string) => search.replace(/^@(?=.)/, '')

/** The digits of a search that is a phone number, however it is spaced; null for anything else. */
export const phoneDigits = (search: string) => /^\+?[\d\s().-]+$/.test(search) && search.replace(/\D/g, '').length >= 4 ? search.replace(/\D/g, '') : null
