/**
 * A window's catch-up failed because its own connection to the service is not open (`window_not_connected`): reading
 * again at once fails the same way. The catch-up then waits for the connection to come back, which runs it at once,
 * and tries again by itself after 1 s, doubling up to 30 s, in case it never does. A connection back starts the wait
 * from 1 s again. Without this the window asked again on every update and every new connection, about every 100 ms,
 * and wrote three log lines each time (#3079).
 */
export const CONNECTION_WAIT_FIRST_MS = 1_000
export const CONNECTION_WAIT_MAX_MS = 30_000

export interface WindowConnectionWaitOptions {
  /** The wait for the window's connection is over: run its catch-up once. */
  onRetry: (windowId: number) => void
  firstMs?: number
  maxMs?: number
}

interface Waiting {
  attempts: number
  timer?: ReturnType<typeof setTimeout>
}

export class WindowConnectionWait {
  private readonly windows = new Map<number, Waiting>()
  private readonly firstMs: number
  private readonly maxMs: number

  constructor(private readonly options: WindowConnectionWaitOptions) {
    this.firstMs = options.firstMs ?? CONNECTION_WAIT_FIRST_MS
    this.maxMs = Math.max(this.firstMs, options.maxMs ?? CONNECTION_WAIT_MAX_MS)
  }

  /** The window's catch-up just failed because its connection is not open. Returns the wait before the next one. */
  failed(windowId: number): number {
    const previous = this.windows.get(windowId)
    if (previous?.timer) clearTimeout(previous.timer)
    const attempts = (previous?.attempts ?? 0) + 1
    const delay = Math.min(this.maxMs, this.firstMs * 2 ** Math.min(attempts - 1, 30))
    const waiting: Waiting = { attempts }
    this.windows.set(windowId, waiting)
    const timer = setTimeout(() => {
      if (this.windows.get(windowId) !== waiting) return
      waiting.timer = undefined
      this.options.onRetry(windowId)
    }, delay)
    ;(timer as { unref?: () => void }).unref?.()
    waiting.timer = timer
    return delay
  }

  /** Whether the window's catch-up waits for its connection: other asks join it instead of reading now. */
  waiting(windowId: number): boolean {
    return Boolean(this.windows.get(windowId)?.timer)
  }

  /**
   * The window's connection is open again, or its catch-up read what it needed: the wait ends, and a later failure
   * waits 1 s again. Returns whether a catch-up was waiting.
   */
  clear(windowId: number): boolean {
    const waiting = this.windows.get(windowId)
    if (waiting?.timer) clearTimeout(waiting.timer)
    this.windows.delete(windowId)
    return Boolean(waiting?.timer)
  }
}

/**
 * The same failure, over and over, is written once: the first time, and then not again until something else happens.
 * The line written then (a success, or another failure) carries `earlierRepeats`, the number of times the failure
 * before it happened again without a line.
 */
export class RepeatedFailures {
  private readonly runs = new Map<string, { key: string; repeats: number }>()

  /** A failure in `scope`. `write` is false for one identical to the last; else `earlierRepeats` ends the last run. */
  failed(scope: string, key: string): { write: boolean; earlierRepeats?: number } {
    const run = this.runs.get(scope)
    if (run?.key === key) {
      run.repeats += 1
      return { write: false }
    }
    this.runs.set(scope, { key, repeats: 0 })
    return { write: true, earlierRepeats: run?.repeats || undefined }
  }

  /** Something other than a failure happened in `scope`: the last failure's unwritten repeats, if any. */
  ended(scope: string): number | undefined {
    const run = this.runs.get(scope)
    this.runs.delete(scope)
    return run?.repeats || undefined
  }
}
