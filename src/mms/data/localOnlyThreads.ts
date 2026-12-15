import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Thread } from '../../shared/types'
import { isLocalOnlyThread } from '../../shared/threadLineage'

/** What a thread's folder says of it in its own `meta.json`, else null (no file, too big, unreadable). */
function folderMeta(location: string): Partial<Thread> | null {
  try {
    const path = join(location, 'meta.json')
    if (!existsSync(path)) return null
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1024 * 1024) return null
    const meta = JSON.parse(readFileSync(path, 'utf8')) as Partial<Thread> | null
    return meta && typeof meta === 'object' ? meta : null
  } catch {
    return null
  }
}

/**
 * Whether the thread whose folder is `location` is private (`Thread.localOnly`), read from its own
 * `meta.json`. For a thread that is not listed (in the trash), where `getThread` cannot answer. An
 * unreadable record counts as private: a caller from another device is refused rather than shown it.
 * `missing` is the answer when there is no `meta.json` at all: a thread deleted for good, or one in the
 * middle of a move. A check made for another device passes true, so such a record stays hidden.
 * It reads the folder alone: a check for another device uses `threadSharing`, which also follows the lineage.
 */
export function threadFolderIsLocalOnly(location: string, missing = false): boolean {
  try {
    if (!existsSync(join(location, 'meta.json'))) return missing
  } catch {
    return true
  }
  const meta = folderMeta(location)
  return meta ? isLocalOnlyThread({ localOnly: meta.localOnly, lineage: meta.lineage }) : true
}

/** The ids among `threads` that are private, with their lineage resolved against `threads` itself. */
export function localOnlyThreadIds(threads: readonly Thread[]): Set<string> {
  return new Set(threads.filter((thread) => isLocalOnlyThread(thread, threads)).map((thread) => thread.id))
}

/** What a thread is to another of the user's computers: one it may see, one hidden from it, or none this computer has. */
export type ThreadSharing = 'shared' | 'hidden' | 'absent'

/**
 * How another of the user's computers sees each thread here, listed, in the trash or being deleted alike
 * (`docs/plans/computer-ids.md`, "Honest failures"). Hidden: a private thread (`Thread.localOnly`), any thread below
 * one through its lineage root (`threadLineage.ts`), whether that root is listed or in the trash, and a personal bot's
 * (`Thread.botOwned`). A record whose folder can't be read (deleted for good, mid-move, unreadable) is hidden too, so
 * what it held stays hidden as long as it is kept. Absent: no listed thread and no lifecycle record.
 */
export function threadSharing(threads: {
  getThread(id: string): Thread | undefined
  lifecycleStore?: { get(id: string): { location: string } | undefined }
}): (threadId: string) => ThreadSharing {
  const metaOf = (id: string): Partial<Thread> | null | undefined => {
    const listed = threads.getThread(id)
    if (listed) return listed
    const record = threads.lifecycleStore?.get(id)
    return record ? folderMeta(record.location) : undefined
  }
  const hidden = (meta: Partial<Thread>, id: string): boolean => {
    if (meta.botOwned === true || meta.localOnly === true) return true
    const root = meta.lineage?.rootThreadId
    if (!root || root === id) return false
    const rootMeta = metaOf(root)
    // A root this computer has no record of says nothing; one it can't read counts as private.
    if (rootMeta === undefined) return false
    return rootMeta === null || rootMeta.localOnly === true || rootMeta.botOwned === true
  }
  return (threadId) => {
    const meta = metaOf(threadId)
    if (meta === undefined) return 'absent'
    if (meta === null || (meta.id !== undefined && meta.id !== threadId)) return 'hidden'
    return hidden(meta, threadId) ? 'hidden' : 'shared'
  }
}
