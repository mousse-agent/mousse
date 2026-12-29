/** Something moving toward its target (a bubble's height, a chat's way to its end), in px and px/ms, as of `last` (a frame's time). */
export interface Spring { x: number; v: number; last: number }

/**
 * Moves `spring` toward `target` up to `now`, in steps of at most 4 ms so it stays stable. `tau`: its time constant, in ms
 * (it is critically damped, so it never swings past). A frame drawn late counts as one frame, not more: it moves on as far
 * as one frame would take it instead of catching up in a jump. True once it rests.
 */
export function stepSpring(spring: Spring, target: number, now: number, tau: number): boolean {
  const w = 1 / tau
  for (let left = Math.min(now - spring.last, 17); left > 0; left -= 4) {
    const h = Math.min(4, left)
    spring.v += (w * w * (target - spring.x) - 2 * w * spring.v) * h
    spring.x += spring.v * h
  }
  spring.last = now
  return Math.abs(target - spring.x) < 0.1 && Math.abs(spring.v) < 0.002
}
