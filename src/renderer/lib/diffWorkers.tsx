import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { WorkerPoolContext, useWorkerPool } from '@pierre/diffs/react'
import { WorkerPoolManager } from '@pierre/diffs/worker'

/** One for the file on screen, one so a long file that was left does not hold it up: a started file can't be stopped. */
const WORKERS = 2
/** Files whose colours are kept, so going back to one shows them at once. */
const KEPT = 8
/** How long the workers and those colours stay after the last diff closed. */
const LINGER_MS = 60_000

let pool: WorkerPoolManager | null = null
let users = 0
let ending: ReturnType<typeof setTimeout> | undefined

function sharedPool(): WorkerPoolManager {
  return pool ??= new WorkerPoolManager(
    { workerFactory: () => new Worker(new URL('@pierre/diffs/worker/worker.js', import.meta.url), { type: 'module' }), poolSize: WORKERS, totalASTLRUCacheSize: KEPT },
    // The WebAssembly engine takes a third of the JavaScript one's time.
    { theme: { dark: 'github-dark', light: 'github-light' }, preferredHighlighter: 'shiki-wasm' }
  )
}

function endPool(): void {
  pool?.terminate()
  pool = null
}

/**
 * Colours the diffs inside it in workers: they show at once in plain text and take their colours when those are ready.
 * On the page's own thread a file of 18,000 lines held everything up for most of a minute.
 */
export function DiffWorkers({ children }: { children: ReactNode }) {
  const [shared] = useState(sharedPool)
  useEffect(() => {
    clearTimeout(ending)
    users++
    return () => {
      if (--users === 0) ending = setTimeout(endPool, LINGER_MS)
    }
  }, [])
  return <WorkerPoolContext.Provider value={shared}>{children}</WorkerPoolContext.Provider>
}

/** Whether a diff can be drawn yet. One mounted sooner is drawn empty first, and its scroller then jumps to its end. */
export function useDiffWorkersReady(): boolean {
  const shared = useWorkerPool()
  return useSyncExternalStore(
    (changed) => shared?.subscribeToStatChanges(changed) ?? (() => undefined),
    () => !shared || shared.isInitialized() || !shared.isWorkingPool()
  )
}
