import type { LifecycleAdmission } from '../../shared/resourceLifecycle'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { finishBackgroundSaveAt } from '../data/backgroundSaves'

/** Structural port keeps low-level filesystem helpers independent of the lifecycle store. */
export interface ThreadLifecycleGate {
  enableCleanupWriter?(): void
  findByLocation(path: string): { taskId: string; location: string } | undefined
  captureAdmission(taskId: string, expectedLocation?: string): LifecycleAdmission
  assertAdmission(admission: LifecycleAdmission): void
  withPathAdmission<T>(path: string, kind: 'execution' | 'write', work: () => T): T
  /** `withPathAdmission` for several paths, every gate taken in one loop rather than nested. */
  withPathsAdmission?<T>(paths: readonly string[], kind: 'execution' | 'write', work: () => T): T
}

/** Raise the durable minimum writer before adding contracts that Phase 1 binaries cannot honor. */
export function enableVersionedLifecycleWriter(path: string): void {
  const gate = gateFor(path)
  if (!gate) return // Explicit unmanaged library/test storage has no older managed writer.
  const record = gate.findByLocation(path)
  if (!record) { gate.withPathAdmission(path, 'write', () => undefined); return }
  if (!gate.enableCleanupWriter) throw new Error('Lifecycle admission cannot establish the required writer version.')
  gate.enableCleanupWriter()
}

const gates = new Map<string, ThreadLifecycleGate>()

export function registerThreadLifecycleGate(profileHome: string, gate: ThreadLifecycleGate): void {
  gates.set(resolve(profileHome), gate)
}

function gateFor(path: string): ThreadLifecycleGate | undefined {
  const absolute = resolve(path)
  // Personal profile roots can be nested beneath the installation home.
  const roots = [...gates.keys()].sort((a, b) => b.length - a.length)
  const registeredRoot = roots.find((root) => {
    const child = relative(root, absolute)
    return child === '' || (!child.startsWith('..') && !isAbsolute(child))
  })
  // Supported low-level clients must initialize the profile authority before
  // opening managed paths. Never treat a durable managed home as legacy storage.
  let ancestor = absolute
  while (true) {
    if (ancestor === registeredRoot) return gates.get(registeredRoot)
    if (existsSync(join(ancestor, 'lifecycle', 'manifest.json'))) {
      const child = relative(ancestor, absolute).split(/[\\/]/)[0]
      if (child === 'thread-data' || child === 'trash') {
        throw new Error('Lifecycle-managed storage requires initialized profile admission')
      }
      return undefined
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  return undefined
}

/**
 * The gate is held only for synchronous filesystem work, never across an await. A background save of the thread on its
 * way is finished first (`backgroundSaves.ts`), so no work in its folder runs around it.
 */
export function withThreadLifecyclePath<T>(path: string, kind: 'execution' | 'write', work: () => T): T {
  finishBackgroundSaveAt(path)
  const gate = gateFor(path)
  return gate ? gate.withPathAdmission(path, kind, work) : work()
}

/** `withThreadLifecyclePath` for several paths of one profile: their gates are taken in a loop, not nested. */
export function withThreadLifecyclePaths<T>(paths: readonly string[], kind: 'execution' | 'write', work: () => T): T {
  if (paths.length === 0) return work()
  for (const path of paths) finishBackgroundSaveAt(path)
  const gate = gateFor(paths[0]!)
  if (!gate) {
    if (paths.every((path) => !gateFor(path))) return work()
  } else if (gate.withPathsAdmission && paths.every((path) => gateFor(path) === gate)) {
    return gate.withPathsAdmission(paths, kind, work)
  }
  const take = (index: number): T => index === paths.length ? work() : withThreadLifecyclePath(paths[index]!, kind, () => take(index + 1))
  return take(0)
}

/** Capture once before waiting, so trash/restore cannot revive an old queued writer. */
export function captureThreadLifecyclePath(path: string): () => void {
  const gate = gateFor(path)
  const record = gate?.findByLocation(path)
  if (!gate || !record) return () => undefined
  const admission = gate.captureAdmission(record.taskId, record.location)
  return () => gate.assertAdmission(admission)
}

/** Read-only access to the registered authority; callers must retain its admission checks. */
export function getThreadLifecycleGate(path: string): ThreadLifecycleGate | undefined { return gateFor(path) }
