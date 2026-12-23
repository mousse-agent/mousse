import { describe, expect, it, vi } from 'vitest'
import { nextChanceOn, settleUncertainSend } from '../../src/renderer/lib/uncertainSend'

/** Stops the asking after the first try, so a test sees what one try says. */
const once = async (): Promise<boolean> => false

describe('a send that the other computer did not confirm', () => {
  it('reads the thread again before it says anything, and then drops the painted message of one that arrived', async () => {
    const order: string[] = []
    const outcome = await settleUncertainSend({
      refresh: async () => { order.push('refresh') },
      arrived: async () => { order.push('arrived'); return true },
      dropOptimistic: () => { order.push('drop') },
      again: once
    })
    expect(outcome).toBe('arrived')
    expect(order).toEqual(['refresh', 'arrived', 'drop'])
  })

  it('says a message is missing when the thread read again does not have it, so the text can come back', async () => {
    const drop = vi.fn()
    expect(await settleUncertainSend({ refresh: async () => undefined, arrived: () => false, dropOptimistic: drop, again: once })).toBe('missing')
    expect(drop).toHaveBeenCalledTimes(1)
  })

  it('leaves everything as it is when the computer cannot be read again, because nothing is known', async () => {
    const drop = vi.fn()
    expect(await settleUncertainSend({ refresh: async () => { throw new Error('offline') }, arrived: () => false, dropOptimistic: drop, again: once })).toBe('unknown')
    expect(await settleUncertainSend({ refresh: async () => undefined, arrived: async () => { throw new Error('offline') }, dropOptimistic: drop, again: once })).toBe('unknown')
    expect(drop).not.toHaveBeenCalled()
  })
})

describe('a send whose computer could not be read', () => {
  it('is asked about again while `again` says so, and settles on what the next read says', async () => {
    const drop = vi.fn()
    const refresh = vi.fn().mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const again = vi.fn(async () => true)
    expect(await settleUncertainSend({ refresh, arrived: () => false, dropOptimistic: drop, again })).toBe('missing')
    expect(again.mock.calls).toEqual([[0], [1]])
    expect(drop).toHaveBeenCalledTimes(1)
  })
})

describe('the next chance to ask another computer', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'

  it('comes when that computer turns online, before the wait is over', async () => {
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    useComputersStore.setState({ statuses: { [NODE]: { kind: 'offline' } } } as never)
    vi.useFakeTimers()
    try {
      let ready = false
      void nextChanceOn(NODE, 0).then(() => { ready = true })
      await vi.advanceTimersByTimeAsync(1000)
      expect(ready).toBe(false)
      useComputersStore.setState({ statuses: { [NODE]: { kind: 'online' } } } as never)
      await vi.advanceTimersByTimeAsync(0)
      expect(ready).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still comes after a computer has been away for a day, and for a thread on this computer', async () => {
    vi.useFakeTimers()
    try {
      let ready = 0
      void nextChanceOn(NODE, 5_000).then(() => { ready += 1 })
      void nextChanceOn(undefined, 5_000).then(() => { ready += 1 })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ready).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
