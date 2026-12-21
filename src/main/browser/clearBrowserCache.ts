import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Session } from 'electron'

/**
 * Settings → Storage → Disk usage → "Clear browser cache": empties the cache of the profile's browser sessions that are
 * on disk (its threads' and bots' partitions, `profileBrowserPartitions`, each a folder in Electron's `Partitions`), and
 * nothing else. Another profile's sessions are not touched. Sign-ins, cookies, local storage and the rest of each site's
 * data stay, so no page has to be signed in to again.
 */

/** What the clear needs from Electron and the disk (tests pass fakes). */
export interface ClearBrowserCacheDeps {
  /** Electron's `userData` folder: the sessions live in its `Partitions` folder. */
  readonly userDataPath: string
  /** The profile's partitions (`profileBrowserPartitions`); only those that are on disk are cleared. */
  readonly partitions: readonly string[]
  readonly fromPartition: (partition: string) => Pick<Session, 'clearCache' | 'clearCodeCaches' | 'clearStorageData'>
}

/** A partition folder Electron made for a `persist:` name: plain letters, digits, dots, dashes and underscores. */
const PARTITION_FOLDER = /^[A-Za-z0-9._-]{1,200}$/

/** The `persist:` partitions whose folders are in `Partitions`. */
export async function persistedPartitions(userDataPath: string): Promise<string[]> {
  let entries
  try { entries = await readdir(join(userDataPath, 'Partitions'), { withFileTypes: true }) } catch { return [] }
  return entries.filter((entry) => entry.isDirectory() && PARTITION_FOLDER.test(entry.name)).map((entry) => `persist:${entry.name}`).sort()
}

/**
 * Clears each partition's caches: the HTTP cache, compiled scripts, GPU shaders and pages' service worker caches.
 * Cookies, HTTP sign-ins, local and session storage, IndexedDB and service worker registrations are not touched. One
 * partition that fails does not stop the others. Answers how many were cleared and how many failed.
 */
export async function clearBrowserCache(deps: ClearBrowserCacheDeps): Promise<{ cleared: number; failed: number }> {
  let cleared = 0
  let failed = 0
  const profile = new Set(deps.partitions)
  for (const partition of (await persistedPartitions(deps.userDataPath)).filter((name) => profile.has(name))) {
    try {
      const session = deps.fromPartition(partition)
      await session.clearCache()
      await session.clearCodeCaches({})
      await session.clearStorageData({ storages: ['cachestorage', 'shadercache'] })
      cleared += 1
    } catch {
      failed += 1
    }
  }
  return { cleared, failed }
}
