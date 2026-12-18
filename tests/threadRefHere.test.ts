import { afterEach, describe, expect, it } from 'vitest'
import { NO_COMPUTERS, useComputersStore } from '../src/renderer/lib/computers'
import { useAppStore } from '../src/renderer/stores/appStore'
import type { Thread } from '../src/shared/types'

/**
 * A link copied on this computer names its thread by this computer's id (`cmp_<this computer>:<id>`). Read back here,
 * with networking on or off, it is that thread: the composer chips a pasted one with its title, as it does a plain link.
 */

const self = 'cmp_t09fxvrp83kvtzbt05b5zsr6aw'
const other = 'cmp_aaaaaaaaaaaaaaaaaaaaaaaaaa'

afterEach(() => {
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState({ threads: [] })
})

describe('a reference pasted into a private thread', () => {
  it('is refused when it names another computer, and allowed when it names a thread here', async () => {
    const { threadReferenceRefusal } = await import('../src/renderer/lib/threadReference')
    useAppStore.setState({ threads: [{ id: 'thread-1', name: 'Here' } as Thread] })
    useComputersStore.setState({ ...NO_COMPUTERS, selfComputer: self as never })
    expect(threadReferenceRefusal(`${other}:thread-9`, { privateThread: true })).toBe('A private thread can’t reach threads on your other computers.')
    expect(threadReferenceRefusal(`${self}:thread-1`, { privateThread: true })).toBeNull()
    expect(threadReferenceRefusal(`${other}:thread-9`, { privateThread: false })).toBeNull()
  })
})
