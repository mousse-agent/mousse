import type { Thread } from '../../shared/types'

/**
 * Clears expired `{ mode: 'until', until }` hides (`Thread.hide`), including any whose wake time
 * passed while the daemon was not running, and schedules a timer for the earliest upcoming wake time.
 */
export interface ThreadHideDeps {
  listThreads(): readonly Thread[]
  /** Clears `hide` for `threadId` (leaving bot `hidden` untouched). */
  unhide(threadId: string): void
  /** Called once after a pass wakes one or more threads. */
  onWoke?(threadIds: readonly string[]): void
  now?(): number
  timers?: {
    setTimeout(run: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
  }
}

/** Cap sleep so clock adjustments are noticed within an hour. */
const MAX_SLEEP_MS = 60 * 60 * 1000

export class ThreadHideService {
  private timer: unknown
  private stopped = true

  constructor(private readonly deps: ThreadHideDeps) {}

  private get timers() {
    return this.deps.timers ?? {
      setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
      clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout)
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.pass()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined
  }

  reschedule(): void {
    if (this.stopped) return
    this.pass()
  }

  pass(): void {
    if (this.stopped) return
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined

    const now = this.now()
    const woke: string[] = []
    let next = Infinity

    for (const thread of this.deps.listThreads()) {
      const hide = thread.hide
      if (!hide || hide.mode !== 'until') continue
      const at = Date.parse(hide.until)
      if (!Number.isFinite(at) || at <= now) {
        this.deps.unhide(thread.id)
        woke.push(thread.id)
      } else if (at < next) {
        next = at
      }
    }

    if (woke.length > 0) this.deps.onWoke?.(woke)

    if (Number.isFinite(next)) {
      const delay = Math.min(Math.max(next - now, 1000), MAX_SLEEP_MS)
      this.timer = this.timers.setTimeout(() => {
        this.timer = undefined
        this.pass()
      }, delay)
    }
  }
}
