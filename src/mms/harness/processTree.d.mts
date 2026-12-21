import type { execFile, spawnSync } from 'node:child_process'

export interface ProcessEntry {
  pid: number
  ppid: number
  pgid: number
  /** When it started (opaque, to the second; a reused pid differs). */
  started?: string
}

/** A row of the table `killProcessTree` reads; a list without groups or start times still works, with less found. */
export interface TreeEntry {
  pid: number
  ppid: number
  pgid?: number
  started?: string
}

/** Every process, read without blocking; undefined when `ps` cannot run. */
export function readProcessTable(run?: typeof execFile): Promise<ProcessEntry[] | undefined>

/** When `pid` started (opaque; a reused pid differs), or undefined when it is not running. Synchronous. */
export function readStartTime(pid: number, run?: typeof spawnSync): string | undefined

export function descendantsOf<T extends { pid: number; ppid: number }>(table: readonly T[], root: number): T[]

export function killProcessTree(pid: number | undefined, options?: {
  platform?: NodeJS.Platform
  run?: typeof execFile
  kill?: (target: number, signal: NodeJS.Signals | 0) => void
  /** The process list, read again at each step (default `readProcessTable`). */
  table?: () => Promise<readonly TreeEntry[] | undefined> | readonly TreeEntry[] | undefined
  /** Mousse's own pid: its group is never signalled. */
  self?: number
  /**
   * The child's handle: true once it exited (Node reaped it, so its pid may be another program's), false while it runs,
   * undefined when it cannot tell. Without one, the child is known by the latest table.
   */
  exited?: () => boolean | undefined
}): Promise<void>
