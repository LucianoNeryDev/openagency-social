import { z } from 'zod'
import { threadsLength } from './threads/length.js'

/** A poll under a post, the same on Threads and on Instagram: `poll_attachment` (threads/create-posts/polls and ig-user/media, read 2026-12-28). */
export const pollRules = { minOptions: 2, maxOptions: 4, optionMaxLength: 25 } as const
export const pollProblem = `poll is ${pollRules.minOptions} to ${pollRules.maxOptions} different answers of 1 to ${pollRules.optionMaxLength} characters`

/** Neither page says how an answer's length is counted: as a Threads post's, the stricter way. */
export const pollSchema = z.array(z.string().trim().min(1).refine(option => threadsLength(option) <= pollRules.optionMaxLength && !/\p{Cc}/u.test(option)))
  .min(pollRules.minOptions).max(pollRules.maxOptions).refine(options => new Set(options.map(option => option.toLowerCase())).size === options.length)

export const pollAttachment = (answers: readonly string[]) => JSON.stringify(Object.fromEntries(answers.map((answer, index) => [`option_${'abcd'[index]}`, answer])))
