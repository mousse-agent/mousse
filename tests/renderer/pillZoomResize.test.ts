// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { resetPillStore, startPillSizing } from '../../src/renderer/pill/pillStore'
import type { PillContentBounds, PillSizeRequest } from '../../src/shared/pill'

/**
 * Main sizes the pill window for the page's zoom. When the main window's zoom reaches the pill page (one host in
 * development), the page's request in CSS pixels stays the same, so the pill must ask again for main to resize.
 */
const queries: Array<{ media: string; listeners: Set<() => void> }> = []
function fakeMatchMedia(media: string) {
  const query = { media, listeners: new Set<() => void>() }
  queries.push(query)
  return {
    media,
    matches: true,
    addEventListener: (_type: string, listener: () => void) => query.listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => query.listeners.delete(listener)
  }
}

/** The page's pixel ratio changes, as a zoom from the main window does: the query for the old ratio stops matching. */
function changeRatio(ratio: number) {
  const current = queries.at(-1)!
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: ratio })
  for (const listener of [...current.listeners]) listener()
}

afterEach(() => {
  queries.length = 0
  resetPillStore()
})

it('asks main again for the same size when the page zoom changes, until sizing stops', async () => {
  vi.stubGlobal('matchMedia', fakeMatchMedia)
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 })
  const resize = vi.fn(async (size: PillSizeRequest): Promise<PillContentBounds> =>
    ({ width: size.width, height: size.height, beadX: 0, beadY: 0 }))
  const stop = startPillSizing(resize)
  expect(resize).toHaveBeenCalledTimes(1)

  changeRatio(1.5 * 1.2 ** 1.5)
  expect(resize).toHaveBeenCalledTimes(2)
  expect(resize.mock.calls[1][0]).toEqual(resize.mock.calls[0][0])
  // It watches the new ratio, so a second zoom asks again too.
  changeRatio(1.5)
  expect(resize).toHaveBeenCalledTimes(3)

  stop()
  changeRatio(2)
  expect(resize).toHaveBeenCalledTimes(3)
  vi.unstubAllGlobals()
})
