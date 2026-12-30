import { EngineError } from './errors.js'

// Blocking a person and writing to them cannot overlap (docs/api.md#blocking-a-person):
// whatever reaches them (a message, a reaction, a correction) runs inside
// `whileReachable` and looks there whether they are blocked, and a block waits
// for what is already on its way. The engine runs once per database, so this
// lives in memory. Never one of the two inside the other for the same
// conversation: it would wait for itself.

const reaching = new Map<string, Set<Promise<unknown>>>()
const changing = new Map<string, Promise<unknown>>()

const tryAgain = (message: string) => new EngineError(503, 'platform_unavailable', message, undefined, 60)

function signal() {
  let end = () => {}
  const ended = new Promise<void>((resolve) => { end = resolve })
  return { ended, end }
}

/** How long a block waits for what is on its way, before it asks to be tried again. */
export const reachDrainMs = 5_000

/** Runs what may reach the person, after any block or unblock under way. */
export async function whileReachable<T>(conversationId: string, run: () => Promise<T>): Promise<T> {
  const key = conversationId.toLowerCase()
  // Another may have begun meanwhile. Nothing runs between the last look and the note below.
  while (changing.has(key)) await changing.get(key)
  const { ended, end } = signal()
  const others = reaching.get(key) ?? new Set()
  reaching.set(key, others.add(ended))
  try {
    return await run()
  } finally {
    others.delete(ended)
    if (!others.size) reaching.delete(key)
    end()
  }
}

/** Runs a block or an unblock while nothing is on its way to the person, in any of their conversations; one at a time. */
export async function whileNothingLeaves<T>(conversationIds: readonly string[], run: () => Promise<T>, drainMs = reachDrainMs): Promise<T> {
  const keys = conversationIds.map(id => id.toLowerCase())
  // All of them or none, in one turn: two of these never wait for each other.
  if (keys.some(key => changing.has(key))) throw tryAgain('This person is being blocked or unblocked now')
  const { ended, end } = signal()
  for (const key of keys) changing.set(key, ended)
  try {
    const under = keys.flatMap(key => [...reaching.get(key) ?? []])
    if (under.length) {
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<true>((done) => { timer = setTimeout(() => done(true), drainMs) })
      const timedOut = await Promise.race([Promise.all(under), late])
      clearTimeout(timer)
      if (timedOut === true) throw tryAgain('Something is on its way to this person; try again')
    }
    return await run()
  } finally {
    for (const key of keys) changing.delete(key)
    end()
  }
}
