import { createHash } from 'node:crypto'
import type { Rectangle } from 'electron'
import type { PillContentBounds, PillPosition, PillSizeRequest } from '../../shared/pill'

const DEFAULT_INSET = 24

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max))

export function pillLayoutKey(displays: readonly { bounds: Rectangle; scaleFactor: number }[]): string {
  const layout = displays.map(({ bounds: { x, y, width, height }, scaleFactor }) =>
    [x, y, width, height, scaleFactor].join(',')).sort().join('|')
  return createHash('sha256').update(layout).digest('hex')
}

export function defaultPillPosition(workArea: Rectangle, beadSize: number): PillPosition {
  return { x: workArea.x + workArea.width - beadSize - DEFAULT_INSET, y: workArea.y + DEFAULT_INSET }
}

/**
 * The page's request in window DIPs. The renderer measures in CSS pixels, and the page can be zoomed: Chromium keeps
 * zoom per host, so the main window's zoom also reaches the pill page when both load from one dev server. Rounding up
 * keeps the zoomed page inside the window.
 */
export function requestInWindow(size: PillSizeRequest, zoom: number): PillSizeRequest {
  const dip = (css: number): number => Math.ceil(css * zoom - 0.001)
  return { layout: size.layout, width: dip(size.width), height: dip(size.height), beadSize: dip(size.beadSize) }
}

/** The window's content in the page's CSS pixels, the units the renderer lays out in. */
export function contentInPage(content: PillContentBounds, zoom: number): PillContentBounds {
  const css = (dip: number): number => dip / zoom
  return {
    ...content,
    width: css(content.width),
    height: css(content.height),
    beadX: css(content.beadX),
    beadY: css(content.beadY)
  }
}

/** A display's work area, with its scale factor when known. */
export type PillArea = Rectangle & { scaleFactor?: number }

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
 * Keep the bead on the display nearest its center, including displays left or above the primary. At a fractional scale
 * the bead and the window's edges snap to whole device pixels: otherwise each window size rounds differently and the
 * bead moves by a pixel whenever the pill grows or shrinks.
 */
export function placePill(position: PillPosition, size: PillSizeRequest, workAreas: readonly PillArea[]) {
  const centerX = position.x + size.beadSize / 2
  const centerY = position.y + size.beadSize / 2
  const distance = ({ x, y, width, height }: Rectangle): number =>
    (centerX - clamp(centerX, x, x + width)) ** 2 + (centerY - clamp(centerY, y, y + height)) ** 2
  const area = workAreas.reduce((nearest, candidate) => distance(candidate) < distance(nearest) ? candidate : nearest)
  const right = area.x + area.width
  const bottom = area.y + area.height
  const beadSize = Math.min(size.beadSize, area.width, area.height)
  const grid = pixelGrid(area.scaleFactor)
  const down = (value: number): number => Math.floor(value / grid + 1e-9) * grid
  const up = (value: number): number => Math.ceil(value / grid - 1e-9) * grid
  // On the grid and still inside the work area.
  const snap = (value: number, min: number, max: number): number => clamp(Math.round(value / grid) * grid, up(min), Math.max(up(min), down(max)))
  const x = snap(clamp(position.x, area.x, right - beadSize), area.x, right - beadSize)
  const y = snap(clamp(position.y, area.y, bottom - beadSize), area.y, bottom - beadSize)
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
