/** Whole seconds left until `expiresAt` (ms), never negative. */
export const secondsLeft = (expiresAt: number, now = Date.now()) =>
  Math.max(0, Math.ceil((expiresAt - now) / 1000))

/** A countdown as minutes and seconds, such as `4:05`. */
export const formatCountdown = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
