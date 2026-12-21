/**
 * A signal that aborts when the first of `signals` does, with that one's reason, so the reason tells which came first
 * (a profile shutdown, or a caller that left). `AbortSignal.any` should give the same reason, but on Node 24.20 a
 * combined signal that nothing listens to works its reason out only when it is read, from the first aborted signal in
 * its list: a shutdown that then closes a phone's link reads as the phone leaving. Listening to each source fixes the
 * reason when the abort happens. `dispose` removes the listeners, so a long-lived source (the profile's lifetime) does
 * not keep this signal once the work using it is done.
 */
export function firstAbort(signals: readonly AbortSignal[]): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const listeners = new Map<AbortSignal, () => void>()
  const dispose = (): void => {
    for (const [source, listener] of listeners) source.removeEventListener('abort', listener)
    listeners.clear()
  }
  for (const source of signals) {
    if (source.aborted) {
      controller.abort(source.reason)
      dispose()
      break
    }
    const listener = (): void => {
      controller.abort(source.reason)
      dispose()
    }
    listeners.set(source, listener)
    source.addEventListener('abort', listener, { once: true })
  }
  return { signal: controller.signal, dispose }
}
