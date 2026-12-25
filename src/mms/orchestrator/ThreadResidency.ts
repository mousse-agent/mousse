/**
 * Which threads stay loaded in the daemon's memory (`docs/design/idle-thread-release.md`).
 *
 * A thread is loaded once something needs its session (a turn, a send, a model change) and stays loaded while it is
 * used. This keeps, per loaded thread, when it was last used, and releases a thread that has been idle for
 * `IDLE_RELEASE_MS`, or, past `MAX_IDLE_LOADED` idle threads, the least recently used one idle for `LRU_MIN_IDLE_MS`.
 * Whether a thread may be released at all is the host's rule (`releaseIfIdle`), checked and acted on in one
 * synchronous step. A thread a window shows stays loaded however long it is idle.
 *
 * A released thread reloads from its thread database through the path every thread takes after a restart, so a
 * release changes nothing on disk and nothing a window sees.
 */

/** A loaded thread idle this long is released. */
export const IDLE_RELEASE_MS = 10 * 60_000
/** At most this many idle threads stay loaded; the least recently used of the others are released. */
export const MAX_IDLE_LOADED = 8
/** A thread is released for the cap above only once it has been idle this long. */
export const LRU_MIN_IDLE_MS = 60_000
/** How often idle threads are looked for. */
export const IDLE_SWEEP_MS = 60_000
/** A sweep releases at most this many threads (about 2 ms each) in its one synchronous step; the next takes the rest. */
export const MAX_RELEASES_PER_SWEEP = 50
/** A thread someone is about to talk to (`OrchestratorService.prepareThread`) stays loaded this long after they last said so. */
export const PREPARED_HOLD_MS = 5 * 60_000
/** At most this many threads are held that way; past it the one held longest ago is an ordinary idle thread again. */
export const MAX_PREPARED = 4

export interface ResidencyHost {
  /** Threads with a session now (the bound one excluded). */
  loadedThreadIds(): Iterable<string>
  /** Why the thread must stay loaded, or undefined when it may be released now. Cheap, synchronous, no side effects. */
  holdReason(threadId: string): string | undefined
  /** Checks the rule again, saves what is owed and drops the session, in one synchronous step. True when released. */
  releaseIfIdle(threadId: string): boolean
  /** After each sweep: drops what is cached of threads no session holds and nothing used for `idleMs` before `now`. */
  releaseIdleData?(idleMs: number, now: number): void
  /** After each sweep: drops the per-thread runtimes (`ThreadRuntimeManager`) nothing holds or used for `idleMs`. */
  releaseIdleRuntimes?(idleMs: number, now: number): void
}

/** See `ThreadResidency.onViewChange`. */
export type ViewChangeListener = (threadId: string, viewed: boolean, cause: 'left' | 'connection-closed') => void

export interface ResidencyOptions {
  now?: () => number
  idleReleaseMs?: number
  maxIdleLoaded?: number
  lruMinIdleMs?: number
  sweepMs?: number
}

export interface ResidencyCounters {
  /** Threads released. */
  released: number
  /** Released threads loaded again. */
  reloads: number
  /** Releases that had to save first (a save was owed). */
  unsavedAtRelease: number
  /** Uses of a released session that had to be re-resolved by id; should stay 0. */
  staleUses: number
  /** Releases refused because the save failed or left something unsaved. */
  failedReleases: number
}

export class ThreadResidency {
  private readonly lastUse = new Map<string, number>()
  private readonly warming = new Map<string, number>()
  private readonly released = new Set<string>()
  /** Threads kept loaded until a time (`hold`), by thread. */
  private readonly held = new Map<string, number>()
  /** Threads a window shows, by the window connections that show them. */
  private readonly viewers = new Map<string, Set<string>>()
  private readonly viewed = new Map<string, Set<string>>()
  private readonly watchedLifetimes = new WeakSet<AbortSignal>()
  private readonly viewListeners = new Set<ViewChangeListener>()
  private timer: ReturnType<typeof setInterval> | null = null
  now: () => number
  idleReleaseMs: number
  maxIdleLoaded: number
  lruMinIdleMs: number
  readonly sweepMs: number
  readonly counters: ResidencyCounters = { released: 0, reloads: 0, unsavedAtRelease: 0, staleUses: 0, failedReleases: 0 }
  private warnedStale = false

  constructor(private readonly host: ResidencyHost, options: ResidencyOptions = {}) {
    this.now = options.now ?? Date.now
    this.idleReleaseMs = options.idleReleaseMs ?? IDLE_RELEASE_MS
    this.maxIdleLoaded = options.maxIdleLoaded ?? MAX_IDLE_LOADED
    this.lruMinIdleMs = options.lruMinIdleMs ?? LRU_MIN_IDLE_MS
    this.sweepMs = options.sweepMs ?? IDLE_SWEEP_MS
  }

  /** Starts the sweep (an unref'd timer). */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.sweepNow(), this.sweepMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** The thread was used now: a session read, a send, a page of a loaded thread. */
  touch(threadId: string): void {
    this.lastUse.set(threadId, this.now())
  }

  /** A session was created for the thread; counts a reload when it had been released. */
  loaded(threadId: string): void {
    this.touch(threadId)
    if (this.released.delete(threadId)) this.counters.reloads += 1
  }

  /** A reload is reading the thread off the event loop; the thread is not released meanwhile. */
  beginWarm(threadId: string): void {
    this.warming.set(threadId, (this.warming.get(threadId) ?? 0) + 1)
  }

  endWarm(threadId: string): void {
    const count = (this.warming.get(threadId) ?? 0) - 1
    if (count > 0) this.warming.set(threadId, count)
    else this.warming.delete(threadId)
    this.touch(threadId)
  }

  isWarming(threadId: string): boolean {
    return (this.warming.get(threadId) ?? 0) > 0
  }

  /** Keeps the thread loaded for `ms` from now, whatever the cap on idle threads. Only the last `MAX_PREPARED` are held. */
  hold(threadId: string, ms: number): void {
    this.held.delete(threadId)
    this.held.set(threadId, this.now() + ms)
    if (this.held.size > MAX_PREPARED) this.held.delete(this.held.keys().next().value!)
  }

  isHeld(threadId: string): boolean {
    const until = this.held.get(threadId)
    if (until === undefined) return false
    if (until > this.now()) return true
    this.held.delete(threadId)
    return false
  }

  /**
   * A window shows the thread (`focused`), or stopped showing it. A window's views end with its connection
   * (`lifetime` aborts when it closes or switches profile).
   */
  setViewed(connectionId: string, threadId: string, focused: boolean, lifetime?: AbortSignal): void {
    const wasViewed = this.isViewed(threadId)
    if (focused) {
      if (lifetime?.aborted) return
      let viewers = this.viewers.get(threadId)
      if (!viewers) this.viewers.set(threadId, (viewers = new Set()))
      viewers.add(connectionId)
      let threads = this.viewed.get(connectionId)
      if (!threads) this.viewed.set(connectionId, (threads = new Set()))
      threads.add(threadId)
      if (lifetime && !this.watchedLifetimes.has(lifetime)) {
        this.watchedLifetimes.add(lifetime)
        lifetime.addEventListener('abort', () => this.connectionClosed(connectionId), { once: true })
      }
    } else {
      this.viewers.get(threadId)?.delete(connectionId)
      if (this.viewers.get(threadId)?.size === 0) this.viewers.delete(threadId)
      this.viewed.get(connectionId)?.delete(threadId)
    }
    // Showing or leaving a thread is a use: it stays for the full idle time after a window leaves it.
    this.touch(threadId)
    if (wasViewed !== this.isViewed(threadId)) this.notifyView(threadId, !wasViewed, 'left')
  }

  connectionClosed(connectionId: string): void {
    const released: Array<{ threadId: string; stillViewed: boolean }> = []
    for (const threadId of this.viewed.get(connectionId) ?? []) {
      this.viewers.get(threadId)?.delete(connectionId)
      const stillViewed = (this.viewers.get(threadId)?.size ?? 0) > 0
      if (!stillViewed) this.viewers.delete(threadId)
      released.push({ threadId, stillViewed })
      this.touch(threadId)
    }
    this.viewed.delete(connectionId)
    for (const { threadId, stillViewed } of released) this.notifyView(threadId, stillViewed, 'connection-closed')
  }

  /**
   * Calls `listener` when a thread goes from no window showing it to one (`viewed`), or back. `cause` says how the last
   * window let go: it left the thread, or its connection closed (it may reconnect and show it again). A connection that
   * closes is told for every thread it showed, also one another window still shows (`viewed` true), so what is owed to
   * a window that may come back is known. Returns the unsubscribe.
   */
  onViewChange(listener: ViewChangeListener): () => void {
    this.viewListeners.add(listener)
    return () => { this.viewListeners.delete(listener) }
  }

  private notifyView(threadId: string, viewed: boolean, cause: 'left' | 'connection-closed'): void {
    for (const listener of this.viewListeners) {
      try {
        listener(threadId, viewed, cause)
      } catch (error) {
        console.warn('a thread view listener failed', error instanceof Error ? error.message : String(error))
      }
    }
  }

  isViewed(threadId: string): boolean {
    return (this.viewers.get(threadId)?.size ?? 0) > 0
  }

  /** The session was dropped. */
  noteReleased(threadId: string): void {
    this.lastUse.delete(threadId)
    this.released.add(threadId)
    this.counters.released += 1
  }

  /** A thread that is gone (deleted, restored) is forgotten. */
  forget(threadId: string): void {
    this.lastUse.delete(threadId)
    this.held.delete(threadId)
    this.released.delete(threadId)
  }

  /** Code used a released session; it is re-resolved by id. Should never happen. */
  noteStaleUse(threadId: string): void {
    this.counters.staleUses += 1
    if (this.warnedStale) return
    this.warnedStale = true
    console.warn('a released thread\'s session was used after its release; it was loaded again', { threadId })
  }

  /** Releases what is due now; returns the threads released. Tests call it directly. */
  sweepNow(): string[] {
    const now = this.now()
    const out: string[] = []
    const idle: Array<{ threadId: string; since: number }> = []
    for (const threadId of [...this.host.loadedThreadIds()]) {
      if (out.length >= MAX_RELEASES_PER_SWEEP) break
      if (this.isWarming(threadId) || this.isViewed(threadId) || this.isHeld(threadId)) continue
      if (this.host.holdReason(threadId) !== undefined) continue
      let since = this.lastUse.get(threadId)
      if (since === undefined) {
        // Loaded before this knew of it: its idle time starts now.
        this.lastUse.set(threadId, now)
        since = now
      }
      if (now - since >= this.idleReleaseMs) {
        if (this.host.releaseIfIdle(threadId)) out.push(threadId)
        continue
      }
      idle.push({ threadId, since })
    }
    // Past the cap of idle threads kept, the least recently used ones go once idle a while.
    idle.sort((a, b) => a.since - b.since)
    let over = idle.length - this.maxIdleLoaded
    for (const { threadId, since } of idle) {
      if (over <= 0 || out.length >= MAX_RELEASES_PER_SWEEP) break
      if (now - since < this.lruMinIdleMs) break
      if (this.host.releaseIfIdle(threadId)) {
        out.push(threadId)
        over -= 1
      }
    }
    try {
      this.host.releaseIdleData?.(this.idleReleaseMs, now)
    } catch (error) {
      console.warn('idle thread data could not be dropped', error instanceof Error ? error.message : String(error))
    }
    try {
      this.host.releaseIdleRuntimes?.(this.idleReleaseMs, now)
    } catch (error) {
      console.warn('idle thread runtimes could not be dropped', error instanceof Error ? error.message : String(error))
    }
    return out
  }
}
