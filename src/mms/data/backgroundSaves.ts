import { resolve, sep } from 'node:path'

/**
 * Thread saves under way in the background (`ThreadDataStore.mutateThreadDataInBackground`), by thread folder, each
 * with what finishes it now: waits synchronously for the database worker's answer, takes it into memory and gives its
 * lock back. The save keeps its thread's data lock while the worker writes, so the event loop runs on; anything else in
 * this process that takes a gate or a lock inside that folder first finishes the save (`finishBackgroundSaveAt`), so
 * it never runs around a save still on its way, and never takes the held lock for its own (re-entrant) one.
 */
const pending = new Map<string, () => void>()

function key(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Registers the background save of the thread at `threadDir`; `finish` must unregister it before anything else. */
export function registerBackgroundSave(threadDir: string, finish: () => void): void {
  pending.set(key(threadDir), finish)
}

export function unregisterBackgroundSave(threadDir: string): void {
  pending.delete(key(threadDir))
}

/** Finishes the background save of the thread folder that holds `path` (or is it), if one is under way. */
export function finishBackgroundSaveAt(path: string): void {
  if (pending.size === 0) return
  const target = key(path)
  for (const [dir, finish] of pending) {
    if (target === dir || target.startsWith(dir + sep)) {
      finish()
      return
    }
  }
}

/** Finishes every background save under way (shutdown, closing a profile). */
export function finishAllBackgroundSaves(): void {
  for (const finish of [...pending.values()]) finish()
}

/** How many background saves are under way, for tests. */
export function backgroundSaveCount(): number {
  return pending.size
}
