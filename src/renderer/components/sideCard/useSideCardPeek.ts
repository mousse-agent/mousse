import { useEffect, type RefObject } from 'react'
import { useHoverPeek } from '../../hooks/useHoverPeek'

/** How close to the window's right edge (px) counts as the edge: the pane's margin, so its scrollbar stays free. */
const EDGE_PX = 8

/** Something opened from the card, or being typed in it, that would be lost with it. */
function inUse(card: HTMLElement | null): boolean {
  if (!card) return false
  return document.querySelector('.side-card-git-popover') !== null
    || card.querySelector('[aria-haspopup][aria-expanded="true"]') !== null
    || (card.contains(document.activeElement) && document.activeElement!.matches('input, textarea'))
}

/**
 * Whether the closed side card shows because the pointer rests at the window's right edge. It stays while the pointer is
 * anywhere in the card's column, so the way from the edge up to the card does not close it, and while something opened
 * from it is in use. The window is listened to instead of a strip in the pane: on Linux the window's resize handles
 * cover the edge, and a strip would take presses meant for what is under it.
 */
export function useSideCardPeek(enabled: boolean, cardRef: RefObject<HTMLElement | null>): boolean {
  const { open, show, rest, scheduleClose, cancelIntent } = useHoverPeek(enabled)

  useEffect(() => {
    if (!enabled) return
    // Where the pointer counts: the edge while closed, the card's column while open.
    let inside = open
    const move = (event: PointerEvent) => {
      // A drag (a selection, the window's edge) neither opens nor closes it.
      if (event.pointerType !== 'mouse' || event.buttons !== 0) return
      const card = cardRef.current
      if (open && !card) return
      const now = open && card
        ? inCardColumn(event, card) || inUse(card)
        : event.clientX >= window.innerWidth - EDGE_PX && overWorkspace(event)
      if (now === inside) return
      inside = now
      if (!now) scheduleClose()
      else if (open) show()
      else rest()
    }
    const leave = () => {
      if (!inside || inUse(cardRef.current)) return
      inside = false
      scheduleClose()
    }
    // Over, too: the pointer moving onto a frame (an applet) sends no more moves here.
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerover', move)
    document.addEventListener('pointerdown', cancelIntent)
    document.documentElement.addEventListener('pointerleave', leave)
    return () => {
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerover', move)
      document.removeEventListener('pointerdown', cancelIntent)
      document.documentElement.removeEventListener('pointerleave', leave)
    }
  }, [enabled, open, cardRef, show, rest, scheduleClose, cancelIntent])

  return open
}

/** Over the thread's pane at or right of the card's left edge, whatever the card's height. */
function inCardColumn(event: PointerEvent, card: HTMLElement): boolean {
  // offsetWidth, not the card's rect: it slides in from beyond the edge.
  const pane = card.parentElement!.getBoundingClientRect()
  return event.clientX >= pane.right - card.offsetWidth && event.clientY >= pane.top && event.clientY <= pane.bottom
}

/** What the pointer meets, under the window's own resize handles, is the workspace: not the title bar or a dialog. */
function overWorkspace(event: PointerEvent): boolean {
  const met = document.elementsFromPoint(event.clientX, event.clientY).find((element) => !element.closest('.linux-window-resize-handles'))
  return Boolean(met?.closest('.app-workspace'))
}
