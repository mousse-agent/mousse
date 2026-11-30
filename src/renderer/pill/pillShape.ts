import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { PillShapeRect } from '../../shared/pill'
import { BEAD_INSET } from './pillLayout'

/**
 * What the pill draws, in the page's CSS pixels: each part on the stage (the bead's ring, the capsule, a menu, a toast,
 * a bar), grown by the bead's inset so the parts' shadows and the pointer's slips stay on the pill, and kept inside the
 * stage. The window takes clicks only there; clicks anywhere else in its frame reach the apps underneath.
 */
export function pillShapeOf(stage: Element, pad = BEAD_INSET): PillShapeRect[] {
  const box = stage.getBoundingClientRect()
  const rects: PillShapeRect[] = []
  for (const part of Array.from(stage.children)) {
    const rect = part.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    const left = Math.max(box.left, rect.left - pad)
    const top = Math.max(box.top, rect.top - pad)
    const right = Math.min(box.right, rect.right + pad)
    const bottom = Math.min(box.bottom, rect.bottom + pad)
    if (right > left && bottom > top) rects.push({ x: left, y: top, width: right - left, height: bottom - top })
  }
  // A part inside another (the capsule at rest inside the bead's ring) adds nothing.
  return rects.filter((rect, index) => !rects.some((other, at) => at !== index && contains(other, rect) && (!contains(rect, other) || at < index)))
}

const contains = (outer: PillShapeRect, inner: PillShapeRect): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height

const shapeKey = (rects: readonly PillShapeRect[]): string =>
  rects.map(({ x, y, width, height }) => [x, y, width, height].map((value) => value.toFixed(2)).join(',')).join(';')

const inside = (rects: readonly PillShapeRect[], x: number, y: number): boolean =>
  rects.some((rect) => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height)

const report = (what: string) => (error: unknown) => console.error(`The pill could not ${what}:`, error)

/**
 * Keeps the window's clicks on what the stage draws. On Windows and Linux main shapes the window to the parts
 * (`pill.setShape`), sent again whenever they move or change size. macOS has no window shape: the window lets clicks
 * through while the pointer is off the parts and takes them while it is on one (`pill.setPointerThrough`), from the
 * moves macOS forwards to the page.
 */
export function usePillShape(stage: RefObject<HTMLElement | null>): void {
  const shape = useRef<PillShapeRect[]>([])
  const sentKey = useRef<string | null>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const through = useRef(true)
  const observer = useRef<ResizeObserver | null>(null)
  const mac = window.mousse.platform === 'darwin'

  const passThrough = (wanted: boolean) => {
    if (through.current === wanted) return
    through.current = wanted
    void window.mousse.pill.setPointerThrough(wanted).catch(report('pass clicks through'))
  }
  const hitTest = () => {
    const at = pointer.current
    if (at) passThrough(!inside(shape.current, at.x, at.y))
  }
  const update = () => {
    const element = stage.current
    if (!element) return
    shape.current = pillShapeOf(element)
    if (mac) return hitTest()
    const key = shapeKey(shape.current)
    if (key === sentKey.current) return
    sentKey.current = key
    void window.mousse.pill.setShape(shape.current).catch((error: unknown) => {
      if (sentKey.current === key) sentKey.current = null
      report('take its shape')(error)
    })
  }
  const latest = useRef(update)
  latest.current = update

  // After every render, before it paints: the parts may have opened, closed or moved.
  useLayoutEffect(() => {
    update()
    const element = stage.current
    if (!element || typeof ResizeObserver === 'undefined') return
    // A part can change size without this component rendering (a toast streaming a reply, the composer's lines).
    observer.current ??= new ResizeObserver(() => latest.current())
    observer.current.disconnect()
    observer.current.observe(element)
    for (const part of Array.from(element.children)) observer.current.observe(part)
  })
  useLayoutEffect(() => () => observer.current?.disconnect(), [])

  useLayoutEffect(() => {
    if (!mac) return
    const onMove = (event: MouseEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY }
      // A held button keeps the clicks here: the face is being dragged, or text selected.
      if (event.buttons !== 0 && !through.current) return
      hitTest()
    }
    document.addEventListener('mousemove', onMove)
    return () => document.removeEventListener('mousemove', onMove)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mac])
}
