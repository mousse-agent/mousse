/**
 * The keys of a file viewer, pure so they can be checked without a window: Control (Command on a Mac) with + or =, -
 * and 0 zoom the file; F turns full screen on and off; Escape leaves full screen.
 */

export type ViewerZoomKey = 'in' | 'out' | 'reset'

type KeyLike = { key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey?: boolean; repeat?: boolean; target?: EventTarget | null }

/** Whether the platform names its command key Command (a Mac). */
export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

/** The zoom key pressed, if any: Control on Windows and Linux, Command on a Mac, as the app's own zoom keys. */
export function viewerZoomKey(event: KeyLike, mac = isMacPlatform()): ViewerZoomKey | undefined {
  if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey) return undefined
  if (event.code === 'Equal' || event.code === 'NumpadAdd' || event.key === '+' || event.key === '=') return 'in'
  if (event.code === 'Minus' || event.code === 'NumpadSubtract' || event.key === '-') return 'out'
  if (event.code === 'Digit0' || event.code === 'Numpad0' || event.key === '0') return 'reset'
  return undefined
}

/** Whether a key press belongs to a text field or the code editor, which keep their own keys. */
export function typingTarget(target: EventTarget | null | undefined): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .monaco-editor'))
}

/** A video or sound player's own controls keep their keys. */
const mediaTarget = (target: EventTarget | null | undefined): boolean =>
  typeof HTMLElement !== 'undefined' && target instanceof HTMLElement && Boolean(target.closest('video, audio'))

/** Whether the press is F alone, outside a text field and a player: full screen on or off. */
export function isFullScreenKey(event: KeyLike): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat) return false
  if (event.key !== 'f' && event.key !== 'F') return false
  return !typingTarget(event.target) && !mediaTarget(event.target)
}

/** A control's tooltip with its shortcut: `Zoom in (Ctrl+=)`, `Zoom in (⌘+)` on a Mac. */
export function withShortcut(label: string, shortcut: 'in' | 'out' | 'reset' | 'full' | 'exit', mac = isMacPlatform()): string {
  const keys = shortcut === 'in' ? (mac ? '⌘+' : 'Ctrl+=') : shortcut === 'out' ? (mac ? '⌘−' : 'Ctrl+-') : shortcut === 'reset' ? (mac ? '⌘0' : 'Ctrl+0') : shortcut === 'full' ? 'F' : 'Esc'
  return `${label} (${keys})`
}

/**
 * Turns Control (or Command) and the wheel, or a pinch on a touchpad (which Chromium sends as the same), into zoom
 * steps: a wheel notch is about 100, a pinch many small deltas that add up to a step. Returns the step to take now.
 */
export function wheelZoomStepper(threshold = 50): (deltaY: number, deltaMode?: number) => 1 | -1 | 0 {
  let pending = 0
  return (deltaY, deltaMode = 0) => {
    // Lines or pages: one notch is one step.
    const delta = deltaMode === 0 ? deltaY : Math.sign(deltaY) * threshold
    if (Math.sign(delta) !== Math.sign(pending)) pending = 0
    pending += delta
    if (Math.abs(pending) < threshold) return 0
    const step = pending < 0 ? 1 : -1
    pending = 0
    return step
  }
}
