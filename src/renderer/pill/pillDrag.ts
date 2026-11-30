import { useRef, type PointerEvent } from 'react'
import { usePillStore } from './pillStore'

/**
 * How far the pointer moves on the bot's face, in the page's CSS pixels, before a press becomes a drag: about 4 DIP at
 * the page's usual zoom. A shorter press is a click.
 */
export const FACE_DRAG_THRESHOLD = 4

// Where the pointer is on screen. Main reads it from here: under Xwayland its own cursor point stays put during a drag.
const screenPoint = (event: PointerEvent) => ({ x: event.screenX, y: event.screenY })

const report = (what: string) => (error: unknown) => console.error(`The pill could not ${what}:`, error)

/**
 * Makes the bot's face both a button and a handle. Pressing it and moving past the threshold drags the pill: the page
 * holds the pointer, and main moves the window with it until the button is released. A drag needs no native
 * drag region, which would take the face's clicks. A press that does not move is the face's click.
 */
export function useFaceDrag(enabled: boolean, onClick: () => void) {
  const press = useRef<{ x: number; y: number; screen: { x: number; y: number }; dragging: boolean } | null>(null)
  // The click that follows a drag's release is the drag's, not the face's.
  const dragged = useRef(false)

  const end = () => {
    const held = press.current
    press.current = null
    if (!held?.dragging) return
    void window.mousse.pill.dragEnd()
      .then((content) => usePillStore.setState({ content }))
      .catch(report('finish moving'))
  }

  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      dragged.current = false
      if (!enabled || event.button !== 0 || !event.isPrimary) return
      press.current = { x: event.clientX, y: event.clientY, screen: screenPoint(event), dragging: false }
      // The window moves under the pointer; holding it keeps the moves and the release coming here.
      event.currentTarget.setPointerCapture?.(event.pointerId)
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const held = press.current
      // Not the pressed pointer's id: under Xwayland, Chromium gives the moves of one held mouse a new id part way.
      if (!held || !event.isPrimary) return
      if (!held.dragging) {
        // Until the drag starts the window stays put, so the page's coordinates measure the pointer's own move.
        if (Math.hypot(event.clientX - held.x, event.clientY - held.y) < FACE_DRAG_THRESHOLD) return
        held.dragging = true
        dragged.current = true
        // Main holds the bead where it was pressed, so it catches up with the pointer at once.
        void window.mousse.pill.dragStart(held.screen).catch(report('start moving'))
      }
      void window.mousse.pill.dragMove(screenPoint(event)).catch(report('move'))
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onClick() {
      if (dragged.current) {
        dragged.current = false
        return
      }
      onClick()
    }
  }
}
