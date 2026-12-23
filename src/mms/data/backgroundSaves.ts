import { resolve, sep } from 'node:path'

/**
 * Thread saves under way in the background (`ThreadDataStore.mutateThreadDataInBackground`), by thread folder, each
 * with what finishes it now: waits synchronously for the database worker's answer and takes it into memory. The event
 * loop runs on while the worker writes; anything else that takes a gate or a lock inside that folder first finishes the
 * save (`finishBackgroundSaveAt`), so it never runs around a save still on its way. A finish returns whether the save is done: one whose own steps are running is not (they are what asked).
 */
const pending = new Map<string, () => boolean>()

/** One name per folder, however its path is spelled (Windows does not tell `C:` from `c:`). */
export function folderKey(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Registers the background save of the thread at `threadDir`. A later save of the thread replaces it and finishes it first. */
export function registerBackgroundSave(threadDir: string, finish: () => boolean): void {
  pending.set(folderKey(threadDir), finish)
}

/** Unregisters `finish`, unless a later save of the thread registered since (it finishes this one first). */
export function unregisterBackgroundSave(threadDir: string, finish: () => boolean): void {
  if (pending.get(folderKey(threadDir)) === finish) pending.delete(folderKey(threadDir))
}

/** What finishes the background save of the thread now, if one is under way. */
export function backgroundSaveAt(threadDir: string): (() => boolean) | undefined {
  return pending.get(folderKey(threadDir))
}

/** Finishes the background save of the thread folder that holds `path` (or is it), if one is under way. */
export function finishBackgroundSaveAt(path: string): void {
  if (pending.size === 0) return
  const target = folderKey(path)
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
