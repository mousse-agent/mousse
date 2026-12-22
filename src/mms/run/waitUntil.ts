/**
 * One wait for something that changes elsewhere: it looks once, then again on every change and every `pollMs`, until it
 * has an answer, the time is up or the caller goes away. The wait is open until exactly one of these ends it.
 *
 * A look reads the profile's database, which can fail or be closed while the wait is open. Whichever look fails (the
 * poll, a change, the last one), the wait rejects with that error and nothing of it stays behind: an error thrown from a
 * timer would reach the service's handler for unexpected errors, which stops the service and every profile with it.
 */
export async function waitUntil<T>(options: {
  /** The answer, or undefined while the wait goes on. */
  look(): T | undefined
  /** The answer when the time is up or `signal` aborts. */
  last(): T
  /** Calls `again` after each change worth a look; returns what stops that. */
  subscribe(again: () => void): () => void
  pollMs: number
  timeoutMs: number
  signal?: AbortSignal
}): Promise<T> {
  const { look, last, signal } = options
  if (options.timeoutMs <= 0 || signal?.aborted) return last()
  const now = look()
  if (now !== undefined) return now
  return new Promise<T>((resolve, reject) => {
    let open = true
    const end = (settle: () => void): void => {
      open = false
      clearTimeout(timer)
      clearInterval(poll)
      unsubscribe()
      signal?.removeEventListener('abort', finish)
      settle()
    }
    const attempt = (read: () => T | undefined, final: boolean): void => {
      if (!open) return
      let value: T | undefined
      try {
        value = read()
      } catch (error) {
        end(() => reject(error))
        return
      }
      if (final || value !== undefined) end(() => resolve(value as T))
    }
    const again = (): void => attempt(look, false)
    const finish = (): void => attempt(last, true)
    const unsubscribe = options.subscribe(again)
    const poll = setInterval(again, options.pollMs)
    const timer = setTimeout(finish, options.timeoutMs)
    signal?.addEventListener('abort', finish, { once: true })
  })
}
