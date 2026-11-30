import { describe, expect, it } from 'vitest'
import { placePill } from '../src/main/pill/pillPlacement'
import {
  BEAD_INSET, COMPOSER_WIDTH, beadDiameter, composerHeightOf, menuPlacement, quickChatPlacement, quickChatSizeRequest, restToastSizeRequest
} from '../src/renderer/pill/pillLayout'
import type { PillSize } from '../src/shared/pill'

/**
 * Quick chat's size requests placed by main's real `placePill`, at each corner of the screen: everything the renderer
 * draws fits the window main returns, and the face stays exactly where the bead was at rest.
 */
const AREA = { x: 0, y: 0, width: 1920, height: 1040 }
const corners = (box: number) => ({
  'top left': { x: 24, y: 24 },
  'top right': { x: AREA.width - box - 24, y: 24 },
  'bottom left': { x: 24, y: AREA.height - box - 24 },
  'bottom right': { x: AREA.width - box - 24, y: AREA.height - box - 24 },
  'right edge, middle': { x: AREA.width - box, y: 500 }
})
const sizes: Array<[PillSize, number]> = [['small', 48], ['medium', 56], ['large', 64]]

describe("Quick chat's layout as main places it", () => {
  for (const [size, box] of sizes) {
    for (const [corner, position] of Object.entries(corners(box))) {
      for (const [composer, toast] of [[0, 0], [120, 0], [0, 150], [176, 230]]) {
        it(`${size} bead, ${corner}, composer ${composer}, toast ${toast}`, () => {
          const placed = placePill(position, quickChatSizeRequest({ size, composerHeight: composer, toastHeight: toast }), [AREA])
          const { content, bounds } = placed
          const height = composerHeightOf(size, composer)
          const place = quickChatPlacement(content, size, composer, toast)
          const mirrored = content.beadX > 0
          // The composer and the toast are inside the window.
          expect(place.left).toBeGreaterThanOrEqual(0)
          expect(place.left + COMPOSER_WIDTH).toBeLessThanOrEqual(content.width)
          expect(place.composerTop).toBeGreaterThanOrEqual(0)
          expect(place.composerTop + height).toBeLessThanOrEqual(content.height)
          if (toast > 0) {
            expect(place.toastTop).toBeGreaterThanOrEqual(0)
            expect(place.toastTop + toast).toBeLessThanOrEqual(content.height)
          }
          // The face sits where the drawn bead sat at rest: 2 px in from the composer's edge, on the bead's line.
          const diameter = beadDiameter(size)
          const faceX = bounds.x + (mirrored ? place.left + COMPOSER_WIDTH - 2 - diameter : place.left + 2)
          const faceY = bounds.y + (content.menuSide === 'above' ? place.composerTop + height - 2 - diameter : place.composerTop + 2)
          expect({ x: faceX, y: faceY }).toEqual({ x: position.x + BEAD_INSET, y: position.y + BEAD_INSET })
        })
      }
    }
  }

  it('one line with no toast asks for the capsule size, and grows by what it adds', () => {
    expect(quickChatSizeRequest({ size: 'medium', composerHeight: 0, toastHeight: 0 })).toEqual({ layout: 'composer', width: 372, height: 56, beadSize: 56 })
    expect(quickChatSizeRequest({ size: 'medium', composerHeight: 400, toastHeight: 0 })).toMatchObject({ layout: 'menu', height: 176 + 12 })
    expect(quickChatSizeRequest({ size: 'medium', composerHeight: 0, toastHeight: 100 })).toMatchObject({ layout: 'menu', height: 56 + 8 + 100 })
  })

  it('a toast at rest sits beside the bead, inside the window, at each corner', () => {
    for (const [corner, position] of Object.entries(corners(56))) {
      const placed = placePill(position, restToastSizeRequest({ size: 'medium', expanded: false, modeButtons: 1, toastHeight: 140 }), [AREA])
      const { left, top } = menuPlacement(placed.content, 56, COMPOSER_WIDTH, 140)
      expect(left, corner).toBeGreaterThanOrEqual(0)
      expect(left + COMPOSER_WIDTH, corner).toBeLessThanOrEqual(placed.content.width)
      expect(top, corner).toBeGreaterThanOrEqual(0)
      expect(top + 140, corner).toBeLessThanOrEqual(placed.content.height)
    }
  })
})
