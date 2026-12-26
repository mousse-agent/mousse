import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Person } from '../../shared/accessByPerson'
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

/** What a thread is to another of the user's computers: one it may see, one hidden from it, or none this computer has. */
export type ThreadSharing = 'shared' | 'hidden' | 'absent'

/** What `threadSharing` reads: the listed threads and their lifecycle records. */
export interface ThreadSharingSource {
  getThread(id: string): Thread | undefined
  lifecycleStore?: { get(id: string): { location: string } | undefined }
}

/** Reads a thread's record once, listed or not: undefined when this computer has none, null when it can't be read. */
function recordsOf(threads: ThreadSharingSource): (id: string, row?: Partial<Thread>) => Partial<Thread> | null | undefined {
  const metas = new Map<string, Partial<Thread> | null | undefined>()
  return (id, row) => {
    if (metas.has(id)) return metas.get(id)
    let meta: Partial<Thread> | null | undefined = row
    if (!meta)
      try {
        const listed = threads.getThread(id)
        if (listed) meta = listed
        else {
          const record = threads.lifecycleStore?.get(id)
          meta = record ? folderMeta(record.location) : undefined
        }
      } catch {
        meta = null
      }
    metas.set(id, meta)
    return meta
  }
}

/**
 * How another of the user's computers, or a phone, sees each thread here, listed, in the trash or being deleted
 * alike (`docs/plans/computer-ids.md`, "Honest failures"). The one check every path that answers them uses. Hidden: a
 * private thread (`Thread.localOnly`), any thread below one through its lineage root (`threadLineage.ts`), whether that
 * root is listed or in the trash, and a personal bot's (`Thread.botOwned`). A thread whose record can't be read (a
 * malformed `meta.json`, a folder deleted for good, mid-move) is hidden too, and so is one whose root can't be read:
 * it fails closed, so what it held stays hidden as long as it is kept. Absent: no listed thread and no lifecycle record.
 * Answers are kept for the life of the returned function: make one per request. A caller that already holds the
 * thread's listed row passes it, so only its lineage root is read.
 */
export function threadSharing(threads: ThreadSharingSource): (threadId: string, row?: Partial<Thread>) => ThreadSharing {
  const metaOf = recordsOf(threads)
  const hidden = (meta: Partial<Thread>, id: string): boolean => {
    if (meta.botOwned === true || meta.localOnly === true) return true
    const root = meta.lineage?.rootThreadId
    if (!root || root === id) return false
    const rootMeta = metaOf(root)
    // A root this computer has no record of says nothing (it may be on another computer); one it can't read counts
    // as private.
    if (rootMeta === undefined) return false
    return rootMeta === null || rootMeta.localOnly === true || rootMeta.botOwned === true
  }
  return (threadId, row) => {
    const meta = metaOf(threadId, row)
    if (meta === undefined) return 'absent'
    if (meta === null || (meta.id !== undefined && meta.id !== threadId)) return 'hidden'
    return hidden(meta, threadId) ? 'hidden' : 'shared'
  }
}

/** Whether another computer or a phone may see a thread: `threadSharing` says it is shared. Make one per request. */
export function otherComputersSee(threads: ThreadSharingSource): (threadId: string, row?: Partial<Thread>) => boolean {
  const sharing = threadSharing(threads)
  return (threadId, row) => sharing(threadId, row) === 'shared'
}

/**
 * What a person may see here: `otherComputersSee`, and for somebody who may only read also the projects they were given.
 * A subagent follows the thread at the top of its family, whatever project it says itself. For a reader a thread whose
 * family can't be followed to its top is hidden, and in no project, as is the automation manager. Make one per request.
 */
export function personSees(threads: ThreadSharingSource) {
  const see = otherComputersSee(threads)
  const recordOf = recordsOf(threads)
  /** The project the thread's family is in, null for none; undefined when the family's top can't be found. */
  const projectOf = (threadId: string, row?: Partial<Thread>): string | null | undefined => {
    const passed = new Set<string>()
    for (let id = threadId, own = row; !passed.has(id); own = undefined) {
      passed.add(id)
      const record = recordOf(id, own)
      if (!record || record.localOnly || record.botOwned || (record.id !== undefined && record.id !== id)) return undefined
      // The automation manager, and what an agent of another computer started below its own thread there.
      if (record.automationManager || (!record.lineage && record.startedFrom?.agent?.subagent)) return undefined
      const root = record.lineage?.rootThreadId
      if (!record.lineage || root === id) return record.projectId ?? null
      if (!root) return undefined
      id = root
    }
    return undefined
  }
  const sees = (person: Person, threadId: string, row?: Partial<Thread>): boolean => {
    if (person.level === 'off' || !see(threadId, row)) return false
    if (person.level === 'full') return true
    const project = projectOf(threadId, row)
    return project !== undefined && (person.projects === null || person.projects.includes(project))
  }
  return { sees, projectOf }
}
