import { useLayoutEffect, useState } from 'react'
import { CORNER_CARD_WIDTH } from '../../lib/cornerCardWidth'

/** The narrowest the stack gets to fit beside a composer; with less room it goes above instead. */
export const TOAST_MIN_WIDTH = 272
/** The stack's distance from the window's right and bottom edges. */
const EDGE = 12
/** Space kept between the stack and what it avoids. */
const GAP = 8
/** Kept free above the stack: the title bar and a gap. */
const TOP = 48
/** The height a toast of a line or two takes: what ends above it (a new chat's composer mid-page) is not in the way. */
const TOAST_ROOM = 64
/** How long a change to the page settles before the place is read again: a side card moves the composer a frame late. */
const SETTLE_MS = 100
/** What has controls a toast must not cover: every message box, and the Changes tab's footer. */
const AVOID = '.chat-input-area, .changes-footer'

export interface ToastPlacement {
  /** At the window's corner, or raised above something there. */
  at: 'corner' | 'raised'
  bottom: number
  width: number
  maxHeight: number
}

/** Where the stack goes in a window of this size, given the visible boxes it must avoid. */
export function placeToasts(
  viewport: { width: number; height: number },
  boxes: readonly { top: number; right: number; bottom: number }[]
): ToastPlacement {
  const right = viewport.width - EDGE
  let width = Math.min(CORNER_CARD_WIDTH, right - EDGE)
  let bottom = EDGE
  for (const box of boxes) {
    if (box.bottom <= viewport.height - EDGE - TOAST_ROOM) continue
    const beside = Math.floor(right - GAP - box.right)
    if (beside >= TOAST_MIN_WIDTH) width = Math.min(width, beside)
    else bottom = Math.max(bottom, Math.ceil(viewport.height - box.top + GAP))
  }
  // Never so high that a toast leaves the window.
  bottom = Math.max(EDGE, Math.min(bottom, viewport.height - TOP - TOAST_ROOM))
  return { at: bottom > EDGE ? 'raised' : 'corner', bottom, width, maxHeight: Math.max(TOAST_ROOM, viewport.height - bottom - TOP) }
}

/** What is on screen to avoid: not a hidden pane, nor an inert one behind a dialog, Settings or another view. */
function toastObstacles(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(AVOID)].filter((element) =>
    !element.closest('[inert]') && element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false)
}

function readPlacement(obstacles = toastObstacles()): ToastPlacement {
  const boxes = obstacles.map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect }) => rect.width > 0 && rect.height > 0)
    // Its own padding beside the message box counts as free room.
    .map(({ element, rect }) => ({ top: rect.top, bottom: rect.bottom, right: rect.right - (parseFloat(getComputedStyle(element).paddingRight) || 0) }))
  return placeToasts({ width: window.innerWidth, height: window.innerHeight }, boxes)
}

/**
 * The stack's place, kept true while the caller is mounted. A composer moves without changing size when a panel opens
 * or is dragged, so any change to the page and the end of any motion reads it again, at most ten times a second.
 * Nothing runs while the page is still.
 */
export function useToastPlacement(): ToastPlacement {
  const [placement, setPlacement] = useState(() => readPlacement())
  useLayoutEffect(() => {
    let timer = 0
    const schedule = () => { timer ||= window.setTimeout(read, SETTLE_MS) }
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    const ends = ['transitionend', 'transitioncancel', 'animationend'] as const
    let watched: HTMLElement[] = []
    const read = () => {
      timer = 0
      const obstacles = toastObstacles()
      for (const element of watched) if (!obstacles.includes(element)) sizes?.unobserve(element)
      for (const element of obstacles) if (!watched.includes(element)) sizes?.observe(element)
      watched = obstacles
      // A composer sliding to its new width says nothing yet: its end reads again, so the stack never hops up and back.
      if (obstacles.some((element) => element.getAnimations?.().some((motion) => motion instanceof CSSTransition))) return
      const next = readPlacement(obstacles)
      setPlacement((current) => (current.bottom === next.bottom && current.width === next.width && current.maxHeight === next.maxHeight ? current : next))
    }
    read()
    const changes = new MutationObserver(schedule)
    changes.observe(document.body, { subtree: true, childList: true, attributeFilter: ['class', 'style', 'hidden', 'inert'] })
    window.addEventListener('resize', schedule)
    for (const end of ends) document.addEventListener(end, schedule)
    return () => {
      window.clearTimeout(timer)
      sizes?.disconnect()
      changes.disconnect()
      window.removeEventListener('resize', schedule)
      for (const end of ends) document.removeEventListener(end, schedule)
    }
  }, [])
  return placement
}
