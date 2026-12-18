import { describe, expect, it } from 'vitest'
import { listGeneration, threadListPayload } from '../src/main/mms/protocolEventBridge'
import { isOlderThreadList, threadRowAction } from '../src/shared/types'

describe('a thread list reaches the window with its version', () => {
  const rows = [{ id: 'a' }]
  it('keeps the service version of a push or a threads.list reply, and sends a list without one as before', () => {
    expect(threadListPayload({ threads: rows, version: { epoch: 'e', seq: 3 } })).toEqual({ threads: rows, version: { epoch: 'e', seq: 3, generation: listGeneration('e') } })
    // A reorder's reply carries the whole list as `all`.
    expect(threadListPayload({ threads: [], all: rows, version: { epoch: 'e', seq: 4 } }, 'all')).toEqual({ threads: rows, version: { epoch: 'e', seq: 4, generation: listGeneration('e') } })
    expect(threadListPayload({ threads: rows })).toEqual(rows)
    expect(threadListPayload(rows)).toEqual(rows)
    expect(threadListPayload({ threads: rows, version: { epoch: 3 } })).toEqual(rows)
  })

  it('numbers service stores in the order it first sees them, so a replaced store is always older', () => {
    const first = listGeneration('store-first-' + Math.random())
    const second = listGeneration('store-second-' + Math.random())
    expect(second).toBeGreaterThan(first)
    expect(isOlderThreadList({ epoch: 'x', seq: 99, generation: first }, { epoch: 'y', seq: 1, generation: second })).toBe(true)
    expect(isOlderThreadList({ epoch: 'y', seq: 1, generation: second }, { epoch: 'x', seq: 99, generation: first })).toBe(false)
  })
})

describe("one thread's row reaches the window and the notifications with its version", () => {
  it('applies a row the list held does not have yet, drops one it has, and reads again without a list of the same service', () => {
    const held = { epoch: 'e', seq: 5, generation: 1 }
    expect(threadRowAction({ epoch: 'e', seq: 6, generation: 1 }, held)).toBe('apply')
    expect(threadRowAction({ epoch: 'e', seq: 5, generation: 1 }, held)).toBe('drop')
    expect(threadRowAction({ epoch: 'e', seq: 4, generation: 1 }, held)).toBe('drop')
    // A retired service's late row.
    expect(threadRowAction({ epoch: 'd', seq: 90, generation: 0 }, held)).toBe('drop')
    // A restarted service's row, and a row with no list held.
    expect(threadRowAction({ epoch: 'f', seq: 1, generation: 2 }, held)).toBe('refresh')
    expect(threadRowAction({ epoch: 'e', seq: 6, generation: 1 }, undefined)).toBe('refresh')
  })
})
