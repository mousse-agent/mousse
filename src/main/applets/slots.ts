/** What choosing which applets to release needs to know about a running one. */
export interface AppletSlotHolder {
  /** When its card went away from the screen; unset while it is on or near it. */
  parkedAt?: number
  /** When the person last pressed something in it; since then it may hold what they did there. */
  pressedAt?: number
}

/** Applets away from the screen that stay ready: the last to leave it, for a while, and the last that were used. */
const KEPT_LAST = 3
const KEPT_LAST_MS = 60_000
const KEPT_USED = 3

/**
 * Which running applets to release. One on or near the screen never is, however many there are: the window's height
 * bounds them. Of the others the last to leave stay for a while, so scrolling back and forth starts none again. A used
 * one stays longer, as what its page doesn't save is lost with it.
 */
export function appletsToRelease<T extends AppletSlotHolder>(running: T[], now: number): T[] {
  const spare = running
    .filter((item) => item.parkedAt !== undefined)
    .sort((a, b) => b.parkedAt! - a.parkedAt!)
    .filter((item, index) => index >= KEPT_LAST || now - item.parkedAt! > KEPT_LAST_MS)
  const used = spare
    .filter((item) => item.pressedAt !== undefined)
    .sort((a, b) => b.pressedAt! - a.pressedAt!)
    .slice(0, KEPT_USED)
  return spare.filter((item) => !used.includes(item))
}
