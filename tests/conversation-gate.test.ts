import { describe, expect, it } from 'vitest'
import { whileNothingLeaves, whileReachable } from '../src/conversation-gate.js'

const held = () => {
  let open = () => {}
  const until = new Promise<void>((resolve) => { open = resolve })
  return { until, open }
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5))

describe('what reaches a person, and blocking them', () => {
  it('never overlap: a block waits for what is on its way, and what comes meanwhile waits for the block', async () => {
    const order: string[] = []
    const [sending, blocking] = [held(), held()]
    const first = whileReachable('c1', async () => { order.push('send'); await sending.until; order.push('sent') })
    const other = whileReachable('c1', async () => { order.push('react') })
    const block = whileNothingLeaves(['C1'], async () => { order.push('block'); await blocking.until; order.push('blocked') })
    const later = whileReachable('c1', async () => { order.push('later') })
    await expect(whileNothingLeaves(['c1'], async () => {})).rejects.toMatchObject({ status: 503 })
    // Another conversation is not held up.
    await whileReachable('c2', async () => { order.push('elsewhere') })
    await settled()
    expect(order).toEqual(['send', 'react', 'elsewhere'])
    sending.open()
    await settled()
    expect(order.slice(3)).toEqual(['sent', 'block'])
    blocking.open()
    await Promise.all([first, other, block, later])
    expect(order.slice(5)).toEqual(['blocked', 'later'])
  })

  it('hold back every conversation of the person', async () => {
    const order: string[] = []
    const [sending, blocking] = [held(), held()]
    const send = whileReachable('c2', async () => { await sending.until; order.push('sent') })
    const block = whileNothingLeaves(['c1', 'c2'], async () => { order.push('block'); await blocking.until })
    const later = whileReachable('c1', async () => { order.push('later') })
    await expect(whileNothingLeaves(['c3', 'c2'], async () => {})).rejects.toMatchObject({ status: 503 })
    await whileReachable('c3', async () => { order.push('free') })
    await settled()
    expect(order).toEqual(['free'])
    sending.open()
    await settled()
    expect(order).toEqual(['free', 'sent', 'block'])
    blocking.open()
    await Promise.all([send, block, later])
    expect(order.at(-1)).toBe('later')
  })

  it('give up in time, and are free again after a failure', async () => {
    const sending = held()
    const send = whileReachable('c1', () => sending.until)
    await expect(whileNothingLeaves(['c1'], async () => 'done', 10)).rejects.toMatchObject({ status: 503, code: 'platform_unavailable' })
    sending.open()
    await send
    await expect(whileReachable('c1', async () => { throw new Error('lost') })).rejects.toThrow('lost')
    await expect(whileNothingLeaves(['c1'], async () => { throw new Error('refused') })).rejects.toThrow('refused')
    expect(await whileNothingLeaves(['c1'], async () => 'done')).toBe('done')
  })
})
