import { expect, it } from 'vitest'
import type { PillContentBounds, PillSizeRequest } from '../../src/shared/pill'
import { pillLayoutIn } from '../../src/renderer/pill/pillStore'

/**
 * The page lays each state out inside the window's fixed frame. The bead must stay at its frame spot whatever the state,
 * or the pill shakes as it did when the window moved and resized at once; and nothing may be laid out past the frame,
 * where the window cannot draw.
 */
const frames: Record<string, PillContentBounds> = {
  middle: { width: 728, height: 936, beadX: 336, beadY: 440 },
  'bottom-right corner': { width: 728, height: 936, beadX: 672, beadY: 880 },
  'top-left corner': { width: 728, height: 936, beadX: 0, beadY: 0 },
  'right edge': { width: 728, height: 936, beadX: 500, beadY: 440 }
}
const requests: Record<string, PillSizeRequest> = {
  bead: { layout: 'bead', width: 56, height: 56, beadSize: 56 },
  capsule: { layout: 'composer', width: 207, height: 56, beadSize: 56 },
  More: { layout: 'menu', width: 207, height: 235, beadSize: 56 },
  composer: { layout: 'composer', width: 372, height: 56, beadSize: 56 },
  'composer and toast': { layout: 'menu', width: 372, height: 420, beadSize: 56 }
}

for (const [where, frame] of Object.entries(frames)) {
  for (const [state, request] of Object.entries(requests)) {
    it.each([1, 1.25, 1.5])(`${state}, bead in the ${where}: the bead stays at its spot, inside the frame (ratio %s)`, (ratio) => {
      const { left, top, content } = pillLayoutIn(frame, request, ratio)
      expect(left + content.beadX).toBe(frame.beadX)
      expect(top + content.beadY).toBe(frame.beadY)
      expect(left).toBeGreaterThanOrEqual(0)
      expect(top).toBeGreaterThanOrEqual(0)
      expect(left + content.width).toBeLessThanOrEqual(frame.width)
      expect(top + content.height).toBeLessThanOrEqual(frame.height)
      expect(content.width).toBeGreaterThanOrEqual(Math.min(request.width, frame.width))
    })
  }
}

it('opens menus on the side of the bead with room in the frame', () => {
  const more = requests.More!
  expect(pillLayoutIn(frames['bottom-right corner']!, more).content.menuSide).toBe('above')
  expect(pillLayoutIn(frames['top-left corner']!, more).content.menuSide).toBe('below')
})
