import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Thread } from '../../shared/types'

/**
 * The `meta.json` of the thread whose folder is `location`, for a thread that is not listed (in the trash, or half
 * deleted), where `getThread` cannot answer. Undefined when it is missing, not a file, too large or unreadable.
 */
function folderMeta(location: string): Partial<Thread> | undefined {
  try {
    const path = join(location, 'meta.json')
    if (!existsSync(path)) return undefined
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<Thread>
  } catch {
    return undefined
  }
}

function metaExpired(meta: Partial<Thread> | undefined, now: number): boolean {
  if (typeof meta?.expiresAt !== 'string') return false
  const at = Date.parse(meta.expiresAt)
  return Number.isFinite(at) && at <= now
}

/**
 * Whether the thread whose folder is `location` has passed its own expiry (`Thread.expiresAt`), read from its
 * `meta.json`. An unreadable record has not expired: nothing is deleted on a guess.
 */
export function threadFolderExpired(location: string, now = Date.now()): boolean {
  return metaExpired(folderMeta(location), now)
}

/**
 * Whether the thread whose folder is `location` goes for good, never to Recently deleted: its own expiry passed
 * (`threadFolderExpired`), or it is an incognito chat or a thread below one (`Thread.incognito`). Its delete has the
 * expiry's authority. An unreadable record does neither.
 */
export function threadFolderGoesForGood(location: string, now = Date.now()): boolean {
  const meta = folderMeta(location)
  return meta?.incognito === true || metaExpired(meta, now)
}

/** Whether the thread whose folder is `location` is an incognito chat or a thread of one (`Thread.incognito`). */
export function threadFolderIncognito(location: string): boolean {
  return folderMeta(location)?.incognito === true
}

/** Whether the thread whose folder is `location` is an incognito chat itself, not a thread below one (`Thread.incognito`). */
export function threadFolderIncognitoRoot(location: string): boolean {
  const meta = folderMeta(location)
  return meta?.incognito === true && !meta.lineage
}

/** The root thread of the subagent thread whose folder is `location` (`Thread.lineage`), read from its `meta.json`. */
export function threadFolderRoot(location: string): string | undefined {
  const meta = folderMeta(location)
  const root = meta?.lineage?.rootThreadId
  return typeof root === 'string' && root !== meta?.id ? root : undefined
}
