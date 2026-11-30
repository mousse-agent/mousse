/**
 * Whether the pill's window is really hidden. Giving typing focus back (`releaseTypingFocus`) makes main hide the
 * focused window and show it again without activating it (`PillWindow.focusForTyping`), so the page sees "hidden" then
 * "visible". That blink is not the pill being hidden: voice chat and dictation must not end for it.
 */

/** How long after main answers a release a "visible" may still be on its way. */
export const FOCUS_BLINK_MS = 250

interface Watcher {
  /** Something runs that a real hide must end. */
  active: () => boolean
  check: () => void
}

let releasing = 0
const watchers = new Set<Watcher>()
const afterRelease = new Set<Watcher>()

function releaseOver(): void {
  releasing -= 1
  if (releasing > 0) return
  const waiting = [...afterRelease]
  afterRelease.clear()
  for (const watcher of waiting) watcher.check()
}

/**
 * Gives typing focus back to the app in front. While it runs, a hidden window is checked again before anything ends
 * for it. When something is running then, the check waits `FOCUS_BLINK_MS` more for a late "visible"; otherwise no
 * timer is left behind (rule 11).
 */
export function releaseTypingFocus(): Promise<void> {
  releasing += 1
  return window.mousse.pill.focusForTyping(false).then(
    () => undefined,
    (error: unknown) => console.error('The pill could not give focus back:', error)
  ).finally(() => {
    const waiting = afterRelease.size > 0 || [...watchers].some((watcher) => watcher.active())
    if (waiting) setTimeout(releaseOver, FOCUS_BLINK_MS)
    else releaseOver()
  })
}

/** The pill can show what it opens: visible, or only blinking for a focus release. */
export function pillShown(): boolean {
  return document.visibilityState === 'visible' || releasing > 0
}

/**
 * Calls `onHidden` when the pill's window is hidden while `active()`, but not for the blink of a focus release: a hide
 * during one is checked again once it is over. Returns a stop function.
 */
export function onPillHidden(onHidden: () => void, active: () => boolean): () => void {
  const watcher: Watcher = {
    active,
    check: () => {
      if (document.visibilityState === 'hidden' && active()) onHidden()
    }
  }
  const listener = () => {
    if (document.visibilityState !== 'hidden' || !active()) return
    if (releasing > 0) afterRelease.add(watcher)
    else onHidden()
  }
  watchers.add(watcher)
  document.addEventListener('visibilitychange', listener)
  return () => {
    watchers.delete(watcher)
    afterRelease.delete(watcher)
    document.removeEventListener('visibilitychange', listener)
  }
}
