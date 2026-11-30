/**
 * Whether the pill's window is really hidden. Giving typing focus back (`releaseTypingFocus`) makes main hide the
 * focused window and show it again without activating it (`PillWindow.focusForTyping`), so the page sees "hidden" then
 * "visible". That blink is not the pill being hidden: voice chat and dictation must not end for it.
 */

/** How long after main answers a release a "visible" may still be on its way. Runs only around a release (rule 11). */
export const FOCUS_BLINK_MS = 250

let releasing = 0
const afterRelease = new Set<() => void>()

/**
 * Gives typing focus back to the app in front. While it runs, and for `FOCUS_BLINK_MS` after, a hidden window is
 * checked again before anything ends for it.
 */
export function releaseTypingFocus(): Promise<void> {
  releasing += 1
  return window.mousse.pill.focusForTyping(false).then(
    () => undefined,
    (error: unknown) => console.error('The pill could not give focus back:', error)
  ).finally(() => {
    setTimeout(() => {
      releasing -= 1
      if (releasing > 0) return
      const waiting = [...afterRelease]
      afterRelease.clear()
      for (const check of waiting) check()
    }, FOCUS_BLINK_MS)
  })
}

/** The pill can show what it opens: visible, or only blinking for a focus release. */
export function pillShown(): boolean {
  return document.visibilityState === 'visible' || releasing > 0
}

/**
 * Calls `onHidden` when the pill's window is hidden, but not for the blink of a focus release: a hide during one is
 * checked again once it is over. Returns a stop function.
 */
export function onPillHidden(onHidden: () => void): () => void {
  let stopped = false
  const check = () => {
    if (!stopped && document.visibilityState === 'hidden') onHidden()
  }
  const listener = () => {
    if (document.visibilityState !== 'hidden') return
    if (releasing > 0) afterRelease.add(check)
    else onHidden()
  }
  document.addEventListener('visibilitychange', listener)
  return () => {
    stopped = true
    afterRelease.delete(check)
    document.removeEventListener('visibilitychange', listener)
  }
}
