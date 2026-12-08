import { vi } from 'vitest'
import { PILL_FRAME_REACH, type PillContentBounds, type PillSizeRequest } from '../../src/shared/pill'

/**
 * The fixed frame main returns for the bead's size (`placeFrame`), in a page at zoom 1: the bead's box with
 * `PILL_FRAME_REACH` on each side. `side` puts the bead where menus and Quick chat open that way: 'above' at a screen's
 * bottom edge, so the frame stops there; 'below' in the middle of the screen.
 */
export function mainFrame(size: PillSizeRequest, side: 'above' | 'below' = 'above'): PillContentBounds {
  const width = size.beadSize + 2 * PILL_FRAME_REACH.x
  const height = size.beadSize + 2 * PILL_FRAME_REACH.y
  return { width, height, beadX: PILL_FRAME_REACH.x, beadY: side === 'above' ? height - size.beadSize : PILL_FRAME_REACH.y }
}

/** Where the capsule (the bead, hovered or not) is drawn in the window: the stage's place plus the capsule's in it. */
export function capsuleSpot(): { x: number; y: number } {
  const stage = document.querySelector<HTMLElement>('.pill-stage')!
  const capsule = stage.querySelector<HTMLElement>('.pill-capsule')!
  return { x: parseFloat(stage.style.left) + parseFloat(capsule.style.left), y: parseFloat(stage.style.top) + parseFloat(capsule.style.top) }
}

/** The box the page lays the current state out in, inside the frame. */
export function stageBox(): { left: number; top: number; width: number; height: number } {
  const { left, top, width, height } = document.querySelector<HTMLElement>('.pill-stage')!.style
  return { left: parseFloat(left), top: parseFloat(top), width: parseFloat(width), height: parseFloat(height) }
}

/** The rest of main's pill API the page calls for its frame and shape. */
export const pillFrameApi = () => ({
  onFrame: vi.fn((_cb: (frame: PillContentBounds) => void) => () => undefined),
  setShape: vi.fn(async () => undefined),
  setPointerThrough: vi.fn(async () => undefined)
})
