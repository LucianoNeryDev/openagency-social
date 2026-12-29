import { z } from 'zod'
import type { PollResults } from '../db/schema.js'
import { threadsLength } from './threads/length.js'

/** A poll under a post, the same on Threads and on Instagram: `poll_attachment` (threads/create-posts/polls and ig-user/media, read 2026-12-28). */
export const pollRules = { minOptions: 2, maxOptions: 4, optionMaxLength: 25 } as const
export const pollProblem = `poll is ${pollRules.minOptions} to ${pollRules.maxOptions} different answers of 1 to ${pollRules.optionMaxLength} characters`

/** Neither page says how an answer's length is counted: as a Threads post's, the stricter way. */
export const pollSchema = z.array(z.string().trim().min(1).refine(option => threadsLength(option) <= pollRules.optionMaxLength && !/\p{Cc}/u.test(option)))
  .min(pollRules.minOptions).max(pollRules.maxOptions).refine(options => new Set(options.map(option => option.toLowerCase())).size === options.length)

export const pollAttachment = (answers: readonly string[]) => JSON.stringify(Object.fromEntries(answers.map((answer, index) => [`option_${'abcd'[index]}`, answer])))

const letters = ['a', 'b', 'c', 'd'] as const
/** The fields that say how a Threads poll went (threads/create-posts/polls, "Media retrieval", read 2026-12-28). */
export const pollResultFields = `poll_attachment{${[...letters.map(letter => `option_${letter}`), ...letters.map(letter => `option_${letter}_votes_percentage`), 'total_votes', 'expiration_timestamp'].join(',')}}`

const share = z.number().min(0).max(100).nullish().catch(null)
const text = z.string().min(1).nullish().catch(null)
const resultsSchema = z.object({ poll_attachment: z.object({
  option_a: text, option_b: text, option_c: text, option_d: text,
  option_a_votes_percentage: share, option_b_votes_percentage: share, option_c_votes_percentage: share, option_d_votes_percentage: share,
  total_votes: z.number().int().min(0).nullish().catch(null), expiration_timestamp: z.string().nullish().catch(null),
}) })

/**
 * How a poll went, from `poll_attachment`; null when the answer holds none, or
 * leaves out a share while people may have voted: no made-up 0%.
 * The page calls a share a "percentage" and shows 0.10 to 0.55 for one poll,
 * adding up to 1, without naming the range: shares that add up to far more
 * than 1 are read as parts of 100.
 */
export function pollResults(payload: unknown): PollResults | null {
  const parsed = resultsSchema.safeParse(payload)
  if (!parsed.success) return null
  const poll = parsed.data.poll_attachment
  const options = letters.flatMap(letter => {
    const answer = poll[`option_${letter}`]
    return answer ? [{ text: answer, share: poll[`option_${letter}_votes_percentage`] ?? (poll.total_votes === 0 ? 0 : NaN) }] : []
  })
  if (options.length < pollRules.minOptions || options.some(option => Number.isNaN(option.share))) return null
  const parts = options.reduce((total, option) => total + option.share, 0) > 1.5 ? 100 : 1
  const closes = poll.expiration_timestamp ? Date.parse(poll.expiration_timestamp) : NaN
  return { options: options.map(option => ({ text: option.text, share: Math.min(1, Math.round(option.share / parts * 10_000) / 10_000) })),
    votes: poll.total_votes ?? null, closesAt: Number.isFinite(closes) ? new Date(closes).toISOString() : null }
}
