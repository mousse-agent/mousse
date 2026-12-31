import {
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'
import { useTopLayerHost } from './topLayerHost'

/** Above settings overlays (1100–1200) and other UI chrome. */
export const FLOATING_LAYER_Z_INDEX = 50_000

export function FloatingPortal({ children }: { children: ReactNode }) {
  // Over a file shown full screen, inside it: the top layer would cover a menu on the page's body.
  const host = useTopLayerHost()
  if (typeof document === 'undefined') return null
  return createPortal(children, host ?? document.body)
}

export type FloatingPlacement =
  | 'above-start'
  | 'above-end'
  | 'below-start'
  | 'below-end'
  | 'right-start'
  | 'right-end'
  | 'left-start'
  | 'left-end'
  /** Beside the anchor, on its right and level with its top, growing upward where there is no room under it; with no room
   *  beside it, under it (or above it). */
  | 'beside'

export interface FloatingPositionOptions {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  placement?: FloatingPlacement
  gap?: number
  padding?: number
  /** Recompute when these values change (menu content size, etc.). */
  deps?: unknown[]
  /** Give the layer the anchor's width, so a menu never spills past the control that opened it. */
  matchAnchorWidth?: boolean
  /** An element around the anchor (the closest match) the layer stays inside, as it does the window, also as it grows. */
  within?: string
  /** The anchor was scrolled out of `within`. */
  onAnchorGone?: () => void
}

/**
 * Fixed viewport coordinates for a floating layer anchored to an element.
 * Clamps within the viewport so the menu is never clipped off-screen.
 */
export function useFloatingPosition({
  open,
  anchorRef,
  contentRef,
  placement = 'above-start',
  gap = 8,
  padding = 8,
  deps = [],
  matchAnchorWidth = false,
  within,
  onAnchorGone
}: FloatingPositionOptions): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({
    position: 'fixed',
    top: 0,
    left: 0,
    zIndex: FLOATING_LAYER_Z_INDEX,
    visibility: 'hidden'
  })

  useLayoutEffect(() => {
    if (!open) {
      setStyle({
        position: 'fixed',
        top: 0,
        left: 0,
        zIndex: FLOATING_LAYER_Z_INDEX,
        visibility: 'hidden'
      })
      return
    }

    let upward: boolean | undefined
    const update = () => {
      const anchor = anchorRef.current
      const content = contentRef.current
      if (!anchor || !content) return

      const anchorRect = anchor.getBoundingClientRect()
      // Set before measuring: the height depends on the width (wrapping, stacked columns).
      const width = matchAnchorWidth ? anchorRect.width : undefined
      if (width !== undefined) content.style.width = `${width}px`
      const contentRect = content.getBoundingClientRect()
      const room = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight }
      const around = within && anchor.closest(within)?.getBoundingClientRect()
      if (around) {
        if (anchorRect.bottom < around.top || anchorRect.top > around.bottom) return onAnchorGone?.()
        room.top = Math.max(room.top, around.top)
        room.left = Math.max(room.left, around.left)
        room.right = Math.min(room.right, around.right)
        room.bottom = Math.min(room.bottom, around.bottom)
      }
      const preferAbove = placement.startsWith('above')
      const preferBelow = placement.startsWith('below')
      const preferRight = placement.startsWith('right')
      const preferLeft = placement.startsWith('left')
      const preferEnd = placement.endsWith('end')
      const horizontal = preferRight || preferLeft

      let top: number
      let left: number

      if (placement === 'beside') {
        const fits = anchorRect.right + gap + contentRect.width <= room.right - padding
        left = fits ? anchorRect.right + gap : anchorRect.left
        top = fits ? anchorRect.top : anchorRect.bottom + gap
        // Beside it, it keeps the way it first grew: as it grows more, it moves only as far as it has to.
        if (upward === undefined || !fits) upward = top + contentRect.height > room.bottom - padding
        if (upward) top = (fits ? anchorRect.bottom : anchorRect.top - gap) - contentRect.height
      } else if (horizontal) {
        left = preferRight
          ? anchorRect.right + gap
          : anchorRect.left - contentRect.width - gap
        top = preferEnd
          ? anchorRect.bottom - contentRect.height
          : anchorRect.top

        // Flip horizontally if the preferred side doesn't fit.
        if (preferRight && left + contentRect.width > room.right - padding) {
          left = anchorRect.left - contentRect.width - gap
        } else if (preferLeft && left < room.left + padding) {
          left = anchorRect.right + gap
        }
      } else {
        top = preferAbove
          ? anchorRect.top - contentRect.height - gap
          : anchorRect.bottom + gap
        left = preferEnd
          ? anchorRect.right - contentRect.width
          : anchorRect.left

        // Flip vertically if the preferred side doesn't fit.
        if (preferAbove && top < room.top + padding) {
          top = anchorRect.bottom + gap
        } else if (preferBelow && top + contentRect.height > room.bottom - padding) {
          top = anchorRect.top - contentRect.height - gap
        }
      }

      // Clamp into viewport.
      top = Math.max(room.top + padding, Math.min(top, room.bottom - contentRect.height - padding))
      left = Math.max(room.left + padding, Math.min(left, room.right - contentRect.width - padding))

      setStyle({
        position: 'fixed',
        top,
        left,
        ...(width !== undefined ? { width } : {}),
        zIndex: FLOATING_LAYER_Z_INDEX,
        visibility: 'visible',
        // A layer that should be no wider than its anchor reads this in its CSS.
        '--floating-anchor-width': `${anchorRect.width}px`
      } as CSSProperties)
    }

    update()
    const frame = window.requestAnimationFrame(update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    const observer = within && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    if (contentRef.current) observer?.observe(contentRef.current)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      observer?.disconnect()
    }
  }, [open, placement, gap, padding, anchorRef, contentRef, matchAnchorWidth, within, onAnchorGone, ...deps])

  return style
}

export interface PinnedPopoverOptions {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  /** The tallest the layer may be; less where the window has less room. */
  maxHeight: number
  /** Below this much room on its side (and more on the other), the layer opens on the other side instead. */
  minHeight?: number
  gap?: number
  padding?: number
  /**
   * `above` (the default) or `below` the anchor, flipping only when `minHeight` does not fit there and the
   * other side has more room. `right`: beside the anchor, bottom edges aligned, growing upward (a rail item's menu).
   */
  side?: 'above' | 'below' | 'right'
  /** Above or below the anchor: `end` lines the layer's right edge up with the anchor's (a row's "…" at its end). */
  align?: 'start' | 'end'
  /** An element around the anchor (the closest match) whose size changes move the anchor, such as a pane's header. */
  watch?: string
}

/**
 * Fixed coordinates for a popover pinned above its anchor, start-aligned to it. The edge next to the
 * anchor is set (`bottom`), not the far one, so the layer grows and shrinks away from the anchor as
 * its content changes and never moves or covers it. The room it has is `--floating-max-height`; it
 * opens below only when even `minHeight` does not fit above. Positioned before the first paint, from
 * layout sizes (a scale animation on the layer does not skew them).
 */
export function usePinnedPopover({
  open,
  anchorRef,
  contentRef,
  maxHeight,
  minHeight = 220,
  gap = 6,
  padding = 8,
  side = 'above',
  align = 'start',
  watch
}: PinnedPopoverOptions): CSSProperties {
  const hidden: CSSProperties = { position: 'fixed', top: 0, left: 0, zIndex: FLOATING_LAYER_Z_INDEX, visibility: 'hidden' }
  const [style, setStyle] = useState<CSSProperties>(hidden)

  useLayoutEffect(() => {
    if (!open) {
      setStyle(hidden)
      return
    }
    let last = ''
    const update = () => {
      const anchor = anchorRef.current
      const content = contentRef.current
      if (!anchor || !content) return
      const rect = anchor.getBoundingClientRect()
      const viewportHeight = window.innerHeight
      const viewportWidth = window.innerWidth
      if (side === 'right') {
        const width = content.offsetWidth
        const bottom = Math.round(Math.max(padding, viewportHeight - rect.bottom))
        const next: CSSProperties & Record<'--floating-max-height', string> = {
          position: 'fixed',
          left: Math.round(Math.max(padding, Math.min(rect.right + gap, viewportWidth - width - padding))),
          bottom,
          zIndex: FLOATING_LAYER_Z_INDEX,
          transformOrigin: '0 100%',
          '--floating-max-height': `${Math.max(0, Math.floor(Math.min(maxHeight, viewportHeight - bottom - padding)))}px`
        }
        const key = JSON.stringify(next)
        if (key !== last) { last = key; setStyle(next) }
        return
      }
      const roomAbove = rect.top - gap - padding
      const roomBelow = viewportHeight - rect.bottom - gap - padding
      const needed = Math.min(minHeight, maxHeight)
      const above = side === 'below'
        ? roomBelow < needed && roomAbove > roomBelow
        : roomAbove >= needed || roomAbove >= roomBelow
      const room = Math.max(0, Math.floor(Math.min(maxHeight, above ? roomAbove : roomBelow)))
      const width = content.offsetWidth
      const start = align === 'end' ? rect.right - width : rect.left
      const left = Math.round(Math.max(padding, Math.min(start, viewportWidth - width - padding)))
      const originX = Math.round(Math.max(0, Math.min(width, rect.left + Math.min(rect.width, 40) / 2 - left)))
      const next: CSSProperties & Record<'--floating-max-height', string> = {
        position: 'fixed',
        left,
        ...(above ? { bottom: Math.round(viewportHeight - rect.top + gap) } : { top: Math.round(rect.bottom + gap) }),
        zIndex: FLOATING_LAYER_Z_INDEX,
        transformOrigin: `${originX}px ${above ? '100%' : '0'}`,
        '--floating-max-height': `${room}px`
      }
      const key = JSON.stringify(next)
      if (key === last) return
      last = key
      setStyle(next)
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    // The anchor moves when the composer around it changes size (a new thread's rows, a taller draft).
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    const anchor = anchorRef.current
    const watched = watch ? anchor?.closest<HTMLElement>(watch) : undefined
    for (const frame of new Set([anchor?.closest<HTMLElement>('.composer'), anchor?.closest<HTMLElement>('.chat-input-area'), anchor?.parentElement, watched])) {
      if (observer && frame) observer.observe(frame)
    }
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      observer?.disconnect()
    }
  }, [open, anchorRef, contentRef, maxHeight, minHeight, gap, padding, side, align, watch])

  return style
}

/**
 * A ref to the closest element around `ref`'s that matches `selector`, or `ref`'s own element when
 * none does; read when used. A composer's menus anchor to the whole composer so they open above it,
 * off the draft, however deep their button sits.
 */
export function useClosestAnchor(ref: RefObject<HTMLElement | null>, selector: string): RefObject<HTMLElement | null> {
  return useMemo(() => ({
    get current() {
      return ref.current?.closest<HTMLElement>(selector) ?? ref.current
    }
  }), [ref, selector])
}
