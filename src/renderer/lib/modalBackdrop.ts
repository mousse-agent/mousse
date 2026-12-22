import type { MouseEvent as ReactMouseEvent } from 'react'

/**
 * Spread on the dimmed layer behind every modal: a click there does nothing. A stray click (the second one of a
 * double-click, a drag that ends outside) must not throw away what the dialog holds, so only Escape, the close button
 * or an action inside closes a modal. The press leaves the focus where it was, or Escape and typing would stop
 * reaching the dialog. Menus and popovers are not modals: they close on a press outside.
 */
export const modalBackdrop = {
  onMouseDown: (event: ReactMouseEvent) => { if (event.target === event.currentTarget) event.preventDefault() },
  // Through a portal the click would go on to the component that opened the dialog.
  onClick: (event: ReactMouseEvent) => event.stopPropagation()
}
