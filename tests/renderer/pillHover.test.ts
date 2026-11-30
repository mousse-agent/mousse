import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HOVER_CLOSE_DELAY, HOVER_OPEN_DELAY, resetPillStore, usePillStore } from '../../src/renderer/pill/pillStore'

/**
 * The pill's hover buttons open and close on a short delay, so the window does not resize under a pointer that only
 * passes across the bead or slips off its edge for a moment.
 */
beforeEach(() => {
  vi.useFakeTimers()
  resetPillStore()
})
afterEach(() => {
  resetPillStore()
  vi.useRealTimers()
})

const store = () => usePillStore.getState()

it('opens only once the pointer rests on the bead', () => {
  store().hoverIn()
  vi.advanceTimersByTime(HOVER_OPEN_DELAY - 1)
  expect(store().hovered).toBe(false)
  vi.advanceTimersByTime(1)
  expect(store().hovered).toBe(true)
})

it('does not open for a pointer passing across the bead', () => {
  store().hoverIn()
  vi.advanceTimersByTime(60)
  store().hoverOut()
  vi.advanceTimersByTime(1000)
  expect(store().hovered).toBe(false)
})

it('stays open while the pointer slips off the edge and back', () => {
  store().hoverIn(true)
  for (let slip = 0; slip < 5; slip++) {
    store().hoverOut()
    vi.advanceTimersByTime(HOVER_CLOSE_DELAY - 30)
    store().hoverIn()
    expect(store().hovered).toBe(true)
  }
  vi.advanceTimersByTime(1000)
  expect(store().hovered).toBe(true)
})

it('closes the buttons and an open menu once the pointer stays away', () => {
  store().hoverIn(true)
  store().toggleMenu('more')
  store().hoverOut()
  vi.advanceTimersByTime(HOVER_CLOSE_DELAY - 1)
  expect(store()).toMatchObject({ hovered: true, menu: 'more' })
  vi.advanceTimersByTime(1)
  expect(store()).toMatchObject({ hovered: false, menu: null })
})

it('opens at once for keyboard focus', () => {
  store().hoverIn(true)
  expect(store().hovered).toBe(true)
})

it('forgets a pending hover when the mode changes', () => {
  store().hoverIn()
  store().setMode('quickChat')
  vi.advanceTimersByTime(1000)
  expect(store().hovered).toBe(false)
})
