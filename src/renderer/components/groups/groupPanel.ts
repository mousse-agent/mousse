import { createContext, useLayoutEffect, type KeyboardEvent, type RefObject } from 'react'

/** The channel that a panel lies over, where there is no room for both: the way back is named after it. */
export const OverChannel = createContext<string | undefined>(undefined)

/** Focuses the close button of a panel that opened, and gives focus back when it closes. */
export function usePanelFocus(close: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const previous = document.activeElement
    close.current?.focus()
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [close])
}

/** Escape closes the panel, and not when it was meant for a dialog opened from it. */
export function onPanelEscape(event: KeyboardEvent, close: () => void) {
  if (event.key !== 'Escape' || event.defaultPrevented || (event.target as HTMLElement).closest('[role="dialog"]')) return
  event.stopPropagation()
  close()
}
