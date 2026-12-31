import type { BigIntStats } from 'node:fs'
import { lstat, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { FILES_REMOVED_MARK, THREAD_ATTACHMENTS_FOLDER, THREAD_SENT_FILES_FOLDER } from '../../shared/bridge/threadFiles'
import { SHOWN_FILES_FOLDER } from '../../shared/handedFiles'
import type { ArchivedThreadFiles } from '../../shared/storage'
import type { Thread } from '../../shared/types'
import type { ThreadDataStore } from '../data/ThreadDataStore'

/**
 * Settings → Storage → "Remove from archived threads": the files kept with archived threads (`keepCopy.ts`), a person's
 * and an agent's. Nothing else of a thread goes, and no other thread's files.
 */

type Threads = Pick<ThreadDataStore, 'listAllThreads' | 'getThread' | 'getThreadDir'>

interface KeptFile {
  threadId: string
  /** `sent-files` or `shown-files` in the thread's folder, where the mark goes. */
  top: string
  path: string
  info: BigIntStats
}

/** When a thread was archived, by itself or with the thread at the top of its subagents (as `threads.delete` takes it). */
const archivedAt = (thread: Thread | undefined, threads: Threads): string | undefined =>
  thread && (thread.archivedAt ?? (thread.lineage && threads.getThread(thread.lineage.rootThreadId)?.archivedAt) ?? undefined)

/** What is in a folder of a thread's files; nothing when it is a link, or a folder on the way is. */
async function entriesOf(folder: string) {
  try {
    return (await realpath(folder)) === folder ? await readdir(folder, { withFileTypes: true }) : []
  } catch {
    return []
  }
}

/** The files kept with a thread archived `since`. One put there later is a message's being sent now, which brings the thread back. */
async function filesOf(threadId: string, threadDir: string, since: string): Promise<KeptFile[]> {
  const home = await realpath(threadDir).catch(() => undefined)
  if (!home) return []
  const [sent, shown] = [join(home, THREAD_SENT_FILES_FOLDER), join(home, SHOWN_FILES_FOLDER)]
  const folders = [
    { top: sent, folder: join(sent, THREAD_ATTACHMENTS_FOLDER, threadId) },
    ...(await entriesOf(shown)).filter((entry) => entry.isDirectory()).map((entry) => ({ top: shown, folder: join(shown, entry.name) }))
  ]
  const files: KeptFile[] = []
  for (const { top, folder } of folders) {
    for (const entry of await entriesOf(folder)) {
      if (!entry.isFile()) continue
      const path = join(folder, entry.name)
      const info = await lstat(path, { bigint: true }).catch(() => undefined)
      if (info && Number(info.mtimeMs) <= Date.parse(since)) files.push({ threadId, top, path, info })
    }
  }
  return files
}

/** The files to remove: each whose space comes back. One a fork that is not archived has too (a second name) stays. */
async function removable(threads: Threads): Promise<KeptFile[]> {
  const files: KeptFile[] = []
  for (const thread of threads.listAllThreads()) {
    const since = archivedAt(thread, threads)
    if (since) files.push(...await filesOf(thread.id, threads.getThreadDir(thread.id), since))
  }
  const names = new Map<string, number>()
  for (const file of files) names.set(idOf(file), (names.get(idOf(file)) ?? 0) + 1)
  return files.filter((file) => BigInt(names.get(idOf(file))!) >= file.info.nlink)
}

const idOf = ({ info }: KeptFile): string => `${info.dev}:${info.ino}`

/** The space of `files`, one with several names once, as Disk usage counts files (`measureTree`), without the folders they are in. */
function sizeOf(files: readonly KeptFile[]): ArchivedThreadFiles {
  const once = new Map(files.map((file) => [idOf(file), file.info]))
  const bytes = [...once.values()].reduce((sum, info) => sum + Number(process.platform === 'win32' ? info.size : info.blocks * 512n), 0)
  return { bytes, files: once.size }
}

/** What `removeArchivedFiles` would remove. */
export async function archivedFiles(threads: Threads): Promise<ArchivedThreadFiles> {
  return sizeOf(await removable(threads))
}

/**
 * Removes the files of archived threads for good and answers what went. The mark goes first, so whenever this stops,
 * a file that is gone says why. A thread brought back meanwhile keeps the rest of its files, and so does a file in use.
 */
export async function removeArchivedFiles(threads: Threads): Promise<ArchivedThreadFiles> {
  const removed: KeptFile[] = []
  for (const file of await removable(threads)) {
    if (!archivedAt(threads.getThread(file.threadId), threads)) continue
    try {
      await writeFile(join(file.top, FILES_REMOVED_MARK), '', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
      await rm(file.path)
      removed.push(file)
    } catch (error) {
      console.warn('a file of an archived thread could not be removed', { threadId: file.threadId, error: (error as NodeJS.ErrnoException).code ?? String(error) })
    }
    // An agent's file has a folder of its own.
    if (dirname(dirname(file.path)) === file.top) await rmdir(dirname(file.path)).catch(() => undefined)
  }
  return sizeOf(removed)
}
