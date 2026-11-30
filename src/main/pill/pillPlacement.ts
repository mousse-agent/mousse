import { createHash } from 'node:crypto'
import type { Rectangle } from 'electron'
import type { PillContentBounds, PillPosition, PillSizeRequest } from '../../shared/pill'

const DEFAULT_INSET = 24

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

export { pixelGrid, placeFrame, placePill, type PillArea } from '../../shared/pillPlacement'
