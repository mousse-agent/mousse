import { describe, expect, it, vi } from 'vitest'
import { isOutcomeUncertain, nextChanceOn, settleUncertainSend, UNCERTAIN_RETRY_DELAYS_MS } from '../../src/renderer/lib/uncertainSend'

describe('a send that the other computer did not confirm', () => {
  it('is told apart from a refusal by its code', () => {
    expect(isOutcomeUncertain({ code: 'outcome_uncertain', message: 'x' })).toBe(true)
    expect(isOutcomeUncertain({ code: 'computer_offline' })).toBe(false)
    expect(isOutcomeUncertain(new Error('x'))).toBe(false)
    expect(isOutcomeUncertain(undefined)).toBe(false)
  })

  it('reads the thread again before it says anything, and then drops the painted message of one that arrived', async () => {
    const order: string[] = []
    const outcome = await settleUncertainSend({
      refresh: async () => { order.push('refresh') },
      arrived: async () => { order.push('arrived'); return true },
      dropOptimistic: () => { order.push('drop') }
    })
    expect(outcome).toBe('arrived')
    expect(order).toEqual(['refresh', 'arrived', 'drop'])
  })

  it('says a message is missing when the thread read again does not have it, so the text can come back', async () => {
    const drop = vi.fn()
    expect(await settleUncertainSend({ refresh: async () => undefined, arrived: () => false, dropOptimistic: drop })).toBe('missing')
    expect(drop).toHaveBeenCalledTimes(1)
  })

  it('leaves everything as it is when the computer cannot be read again, because nothing is known', async () => {
    const drop = vi.fn()
    expect(await settleUncertainSend({ refresh: async () => { throw new Error('offline') }, arrived: () => false, dropOptimistic: drop })).toBe('unknown')
    expect(await settleUncertainSend({ refresh: async () => undefined, arrived: async () => { throw new Error('offline') }, dropOptimistic: drop })).toBe('unknown')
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

  it('stays unknown, with everything as it is, once `again` gives up', async () => {
    const drop = vi.fn()
    const again = vi.fn(async (attempt: number) => attempt < 2)
    expect(await settleUncertainSend({ refresh: async () => { throw new Error('offline') }, arrived: () => false, dropOptimistic: drop, again })).toBe('unknown')
    expect(again).toHaveBeenCalledTimes(3)
    expect(drop).not.toHaveBeenCalled()
  })
})

describe('the next chance to ask another computer', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'

  it('comes when that computer turns online, before the wait is over', async () => {
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    useComputersStore.setState({ statuses: { [NODE]: { kind: 'offline' } } } as never)
    vi.useFakeTimers()
    try {
      let ready: boolean | undefined
      void nextChanceOn(NODE, 0).then((value) => { ready = value })
      await vi.advanceTimersByTimeAsync(1000)
      expect(ready).toBeUndefined()
      useComputersStore.setState({ statuses: { [NODE]: { kind: 'online' } } } as never)
      await vi.advanceTimersByTimeAsync(0)
      expect(ready).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('comes after the wait for that try, and not at all once the tries run out', async () => {
    vi.useFakeTimers()
    try {
      let ready: boolean | undefined
      void nextChanceOn(NODE, 0).then((value) => { ready = value })
      await vi.advanceTimersByTimeAsync(UNCERTAIN_RETRY_DELAYS_MS[0]!)
      expect(ready).toBe(true)
      expect(await nextChanceOn(NODE, UNCERTAIN_RETRY_DELAYS_MS.length)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
