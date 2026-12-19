import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { Session } from 'electron'

/**
 * A deleted bot's or thread's browser data goes (`browserPartition`): its cookies, storage and cache are cleared now,
 * and its partition folder is queued for removal at the next start, before any page can open in it (a live session
 * keeps files open). Only native browser partitions (`persist:browser-<sha256>`) are ever touched, so no other session
 * of the app is wiped by mistake. The caller closes the session's tabs first: a page still open could write again.
 */

/** What the purge needs from Electron and the disk (tests pass fakes). */
export interface PartitionPurgeDeps {
  /** Electron's `userData` folder: partitions live in its `Partitions` folder. */
  readonly userDataPath: string
  readonly fromPartition: (partition: string) => Pick<Session, 'clearStorageData' | 'clearCache' | 'clearAuthCache' | 'closeAllConnections'>
}

const QUEUE_FILE = 'browser-partition-purges.json'
const PARTITION = /^persist:browser-[0-9a-f]{64}$/

/** The folder Electron keeps a native browser partition in, or undefined for any other partition. */
export function browserPartitionDirectory(userDataPath: string, partition: string): string | undefined {
  if (!PARTITION.test(partition)) return undefined
  const root = resolve(userDataPath, 'Partitions')
  const dir = resolve(root, partition.slice('persist:'.length))
  return dir.startsWith(root + sep) ? dir : undefined
}

async function readQueue(userDataPath: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(userDataPath, QUEUE_FILE), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && PARTITION.test(item)) : []
  } catch {
    return []
  }
}

async function writeQueue(userDataPath: string, partitions: readonly string[]): Promise<void> {
  const file = join(userDataPath, QUEUE_FILE)
  if (partitions.length === 0) {
    await rm(file, { force: true })
    return
  }
  await mkdir(dirname(file), { recursive: true })
  // Written whole, then renamed over the old list: a crash mid-write never leaves half a list.
  await writeFile(`${file}.tmp`, JSON.stringify([...new Set(partitions)]), 'utf8')
  await rename(`${file}.tmp`, file)
}

/** One change of the list at a time per folder: two erases (or an erase and a reuse) never write over each other. */
const queueTurns = new Map<string, Promise<unknown>>()

function changeQueue<T>(userDataPath: string, change: (queued: string[]) => Promise<{ queue?: string[]; result: T }>): Promise<T> {
  const key = resolve(userDataPath)
  const turn = (queueTurns.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const { queue, result } = await change(await readQueue(userDataPath))
    if (queue) await writeQueue(userDataPath, queue)
    return result
  })
  queueTurns.set(key, turn)
  void turn.finally(() => { if (queueTurns.get(key) === turn) queueTurns.delete(key) }).catch(() => undefined)
  return turn
}

/**
 * A partition is in use again (a tab opened in it: its bot or thread came back): a removal still queued for its folder
 * is dropped, so the next start never takes what it holds from now on. Answers whether one was queued.
 */
export function keepBrowserPartition(userDataPath: string, partition: string): Promise<boolean> {
  if (!PARTITION.test(partition)) return Promise.resolve(false)
  return changeQueue(userDataPath, async (queued) => queued.includes(partition)
    ? { queue: queued.filter((item) => item !== partition), result: true }
    : { result: false })
}

/**
 * Erases one native browser partition: queued for its folder's removal first (if the app quits mid-clear, the next
 * start still removes it), then its open connections closed and its storage, cache and HTTP sign-ins (basic auth)
 * cleared, so nothing it signed in with still works in this run. A partition that was never used has no folder: nothing
 * is erased, and no session is made for it. Answers whether there was anything to erase.
 */
export async function eraseBrowserPartition(deps: PartitionPurgeDeps, partition: string): Promise<boolean> {
  const dir = browserPartitionDirectory(deps.userDataPath, partition)
  if (!dir) throw new Error('Not a browser partition')
  if (!existsSync(dir)) return false
  await changeQueue(deps.userDataPath, async (queued) => ({ queue: [...queued, partition], result: undefined }))
  const target = deps.fromPartition(partition)
  // Its open connections close first: a response still arriving could otherwise set a cookie again after the clear.
  await target.closeAllConnections()
  await target.clearStorageData()
  await target.clearCache()
  await target.clearAuthCache()
  return true
}

/** At start, before any browser session opens: removes the folders of partitions erased earlier. */
export function drainBrowserPartitionPurges(userDataPath: string): Promise<string[]> {
  return changeQueue(userDataPath, async (queued) => {
    const left: string[] = []
    const removed: string[] = []
    for (const partition of queued) {
      const dir = browserPartitionDirectory(userDataPath, partition)
      if (!dir) continue
      try {
        await rm(dir, { recursive: true, force: true })
        removed.push(partition)
      } catch {
        left.push(partition)
      }
    }
    return { queue: left, result: removed }
  })
}
