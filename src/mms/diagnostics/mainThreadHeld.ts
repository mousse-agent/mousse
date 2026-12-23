/**
 * A lower bound on how long this process's main thread has been held, summed: the stall watch's heartbeat
 * (`daemonStallWatch.ts`), due every `intervalMs`, adds how late each beat came once that is over `LATE_MS`, so a hold
 * under about `intervalMs + LATE_MS` (300 ms) counts as 0 and each counted hold reads up to `intervalMs` (250 ms) short.
 * A turn's boundary (`turnBoundary.ts`)
 * reads it at each mark, with a hold still under way counted up to then, so a hold counts in the phase it fell in.
 * Undefined where no heartbeat runs. No timer of its own; nothing waits for it.
 */

const LATE_MS = 50

let beat: { at: number; intervalMs: number; heldMs: number } | undefined

/** The heartbeat, due every `intervalMs`, came now; the first one starts the count. */
export function mainThreadBeat(intervalMs: number, now = performance.now()): void {
  if (!beat) beat = { at: now, intervalMs, heldMs: 0 }
  beat.heldMs += lateBy(beat, now)
  beat.at = now
}

/** The heartbeat stopped: nothing is counted until one starts again. */
export function mainThreadBeatStopped(): void {
  beat = undefined
}

/** At least how many milliseconds the main thread was held since the heartbeat started, up to `now`; undefined where none runs. */
export function mainThreadHeldMs(now = performance.now()): number | undefined {
  return beat && beat.heldMs + lateBy(beat, now)
}

function lateBy(last: { at: number; intervalMs: number }, now: number): number {
  const late = now - last.at - last.intervalMs
  return late > LATE_MS ? late : 0
}
