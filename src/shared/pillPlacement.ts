import type { PillContentBounds, PillPosition, PillSizeRequest } from './pill'

/** A rectangle in DIPs (Electron's `Rectangle`, without importing Electron into the page). */
type Rect = { x: number; y: number; width: number; height: number }

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max))

/** A display's work area, with its scale factor when known. */
export type PillArea = Rect & { scaleFactor?: number }

/**
 * The smallest step in DIPs that is a whole number of device pixels at `scale`: 2 at 150%, 4 at 125% and 175%, 1 at
 * whole scales. Bounds on this grid map to pixels exactly, so Chromium has nothing to round.
 */
export function pixelGrid(scale = 1): number {
  for (let step = 1; step <= 8; step++) {
    if (Math.abs(step * scale - Math.round(step * scale)) < 1e-6) return step
  }
  return 1
}

/**
 * The bead on the display nearest its center (including displays left or above the primary), snapped to whole device
 * pixels and kept inside that display's work area, with the grid helpers both placements share.
 */
function placeBead(position: PillPosition, beadSizeWanted: number, workAreas: readonly PillArea[]) {
  const centerX = position.x + beadSizeWanted / 2
  const centerY = position.y + beadSizeWanted / 2
  const distance = ({ x, y, width, height }: Rect): number =>
    (centerX - clamp(centerX, x, x + width)) ** 2 + (centerY - clamp(centerY, y, y + height)) ** 2
  const area = workAreas.reduce((nearest, candidate) => distance(candidate) < distance(nearest) ? candidate : nearest)
  const right = area.x + area.width
  const bottom = area.y + area.height
  const beadSize = Math.min(beadSizeWanted, area.width, area.height)
  const grid = pixelGrid(area.scaleFactor)
  const down = (value: number): number => Math.floor(value / grid + 1e-9) * grid
  const up = (value: number): number => Math.ceil(value / grid - 1e-9) * grid
  // On the grid and still inside the work area.
  const snap = (value: number, min: number, max: number): number => clamp(Math.round(value / grid) * grid, up(min), Math.max(up(min), down(max))) + 0
  const x = snap(clamp(position.x, area.x, right - beadSize), area.x, right - beadSize)
  const y = snap(clamp(position.y, area.y, bottom - beadSize), area.y, bottom - beadSize)
  return { area, right, bottom, beadSize, grid, down, up, snap, x, y }
}

/**
 * The pill's window: a fixed frame reaching `reach` past the bead's box on each side, inside the work area. Everything
 * the pill shows (the hover capsule, menus, toasts, Quick chat and the bars) is laid out inside it by the page, so
 * nothing the pill does at the bead's place moves or resizes the window. The bead keeps its spot in the frame until it
 * is dragged; near an edge the frame stops at the edge and the bead sits off its centre.
 */
export function placeFrame(position: PillPosition, beadSizeWanted: number, reach: { x: number; y: number }, workAreas: readonly PillArea[]) {
  const { area, right, bottom, beadSize, down, up, snap, x, y } = placeBead(position, beadSizeWanted, workAreas)
  const width = Math.max(beadSize, Math.min(beadSize + 2 * up(reach.x), down(area.width)))
  const height = Math.max(beadSize, Math.min(beadSize + 2 * up(reach.y), down(area.height)))
  const left = snap(x - up(reach.x), area.x, right - width)
  const top = snap(y - up(reach.y), area.y, bottom - height)
  return {
    position: { x, y },
    bounds: { x: left, y: top, width, height },
    content: { width, height, beadX: x - left, beadY: y - top } satisfies PillContentBounds
  }
}

/**
 * Where one part of the pill goes around the bead, in an area: the side with more room, the bead kept where it is. The
 * page places each of its layouts this way inside the fixed frame (`placeFrame`). At a fractional scale its edges snap
 * to whole device pixels.
 */
export function placePill(position: PillPosition, size: PillSizeRequest, workAreas: readonly PillArea[]) {
  const { area, right, bottom, beadSize, grid, down, up, x, y } = placeBead(position, size.beadSize, workAreas)
  const width = Math.min(size.width, area.width)
  const leftGap = x - area.x
  const rightGap = right - x - beadSize
  const topGap = y - area.y
  const bottomGap = bottom - y - beadSize
  const nearestHorizontalEdge = Math.min(leftGap, rightGap)
  const nearestVerticalEdge = Math.min(topGap, bottomGap)
  const verticalToast = size.layout === 'toast' && nearestVerticalEdge <= nearestHorizontalEdge
  const menu = size.layout === 'menu'
  const growsDown = bottomGap >= topGap
  const height = Math.min(size.height, menu ? beadSize + Math.max(topGap, bottomGap) : area.height)
  const windowX = clamp(verticalToast ? x - Math.floor((width - beadSize) / 2) : rightGap >= leftGap ? x : x - width + beadSize,
    area.x, right - width)
  const windowY = clamp(menu || verticalToast ? growsDown ? y : y - height + beadSize : y - Math.floor((height - beadSize) / 2),
    area.y, bottom - height)
  const menuSide: PillContentBounds['menuSide'] = growsDown ? 'below' : 'above'
  // The window grows out to the grid on each side, within the work area.
  const left = Math.max(down(windowX), up(area.x))
  const top = Math.max(down(windowY), up(area.y))
  const snappedWidth = Math.min(up(windowX + width), Math.max(left + grid, down(right))) - left
  const snappedHeight = Math.min(up(windowY + height), Math.max(top + grid, down(bottom))) - top

  return {
    position: { x, y },
    bounds: { x: left, y: top, width: snappedWidth, height: snappedHeight },
    content: { width: snappedWidth, height: snappedHeight, beadX: x - left, beadY: y - top, ...(menu && { menuSide }) }
  }
}
