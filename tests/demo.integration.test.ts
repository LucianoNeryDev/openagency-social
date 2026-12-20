import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { runDemo } from '../demo/walkthrough.js'

const required = process.env.REQUIRE_DATABASE_TESTS === 'true'

/** The committed transcript is what the walkthrough prints today: regenerate it with `pnpm -s demo > docs/demo/transcript.txt`. */
describe.skipIf(!required)('demo walkthrough on PostgreSQL 17', () => {
  it('prints the committed transcript', async () => {
    const lines: string[] = []
    await runDemo(line => lines.push(line))
    const transcript = await readFile(new URL('../docs/demo/transcript.txt', import.meta.url), 'utf8')
    expect(`${lines.join('\n')}\n`).toBe(transcript)
  }, 120_000)
})
