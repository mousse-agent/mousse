/**
 * One thread's activity change, sent keyed by its id, updates that thread's entry in the window's store: the result is
 * what a whole map with the same change would give, and a repeat renders nothing.
 */
import { describe, expect, it } from 'vitest'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ThreadActivitySnapshot, ThreadActivityState } from '../../src/shared/types'

describe('keyed thread activity changes', () => {
  const start: ThreadActivitySnapshot = { a: 'processing', b: 'completed' }
  // Each row: a change, and the map main holds after it (what a whole-map push would carry).
  const rows: Array<[string, ThreadActivityState, ThreadActivitySnapshot]> = [
    ['a', 'completed', { a: 'completed', b: 'completed' }],
    ['b', 'idle', { a: 'processing' }],
    ['c', 'awaiting_input', { a: 'processing', b: 'completed', c: 'awaiting_input' }],
    ['c', 'idle', { a: 'processing', b: 'completed' }]
  ]

  it.each(rows)('thread %s becoming %s matches the whole map', (threadId, state, whole) => {
    useAppStore.getState().setThreadActivity(start)
    useAppStore.getState().setThreadActivityEntry(threadId, state)
    const keyed = useAppStore.getState().threadActivity
    useAppStore.getState().setThreadActivity(start)
    useAppStore.getState().setThreadActivity(whole)
    expect(keyed).toEqual(useAppStore.getState().threadActivity)
  })

  it('leaves the store as it is when the change repeats what it holds', () => {
    useAppStore.getState().setThreadActivity(start)
    const held = useAppStore.getState()
    useAppStore.getState().setThreadActivityEntry('a', 'processing')
    useAppStore.getState().setThreadActivityEntry('z', 'idle')
    expect(useAppStore.getState()).toBe(held)
  })
})
