import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { QueuedMessage } from '../../shared/types'
import { QUEUE_IMAGES_MAX_DATA_CHARS } from '../../shared/imageLimits'
import { atomicWriteFileSync } from '../data/AtomicFs'

/**
 * Queued messages' images are kept in files in the thread's folder (`queue-images/`), not in the queue's rows
 * (`queue_messages` in run.db): a message may carry 80 MB of images. Each image file is written once, named by its
 * message, its place and its content; the row names it in the image's `dataFile`.
 *
 * Files are removed per message: when its row is deleted (removed, or consumed and written to the transcript), only
 * the files named after that message go. A file is written before the row that names it commits, so a file with no
 * row yet may be one another writer is about to commit: the orphan sweep (boot, trash) leaves young files alone.
 */

export const QUEUE_IMAGES_DIR = 'queue-images'
const IMAGE_FILE = /^([a-f0-9]{16})-\d{1,3}-[a-f0-9]{16}\.b64$/
/** An image file with no row is removed by the orphan sweep only once it is this old (see the header). */
export const QUEUE_IMAGE_ORPHAN_MIN_AGE_MS = 60 * 60_000

type StoredImage = { name: string; mimeType: string; data?: string; dataFile?: string }

function messageKey(itemId: string): string {
  return createHash('sha256').update(itemId).digest('hex').slice(0, 16)
}

/** An image's file name: its message, its place in it, and a fingerprint of its data (its length and both ends). */
export function queueImageFileName(itemId: string, index: number, data: string): string {
  const content = createHash('sha256').update(String(data.length)).update(data.slice(0, 4096)).update(data.slice(-4096)).digest('hex').slice(0, 16)
  return `${messageKey(itemId)}-${index}-${content}.b64`
}

/**
 * The message as its row holds it: every image's data written to its file (when not there already) and named by
 * `dataFile`. Returns the message to store and the files it names.
 */
export function storeMessageImages(threadDir: string, item: QueuedMessage): { item: QueuedMessage; files: Set<string> } {
  const files = new Set<string>()
  if (!item.images?.length) return { item, files }
  const dir = join(threadDir, QUEUE_IMAGES_DIR)
  const images = (item.images as StoredImage[]).map((image, index) => {
    if (typeof image.data !== 'string' || !image.data) {
      // Loaded without its file (it went missing): it keeps naming the file it had.
      if (image.dataFile && IMAGE_FILE.test(image.dataFile)) files.add(image.dataFile)
      return image
    }
    const file = queueImageFileName(item.id, index, image.data)
    files.add(file)
    const path = join(dir, file)
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true })
      atomicWriteFileSync(path, image.data)
    }
    return { name: image.name, mimeType: image.mimeType, dataFile: file }
  })
  return { item: { ...item, images } as QueuedMessage, files }
}

/** Removes the image files of one message, except those in `keep` (the files its row still names). */
export function deleteMessageImages(threadDir: string, itemId: string, keep: ReadonlySet<string> = new Set()): number {
  const prefix = `${messageKey(itemId)}-`
  let removed = 0
  for (const name of listImageFiles(threadDir)) {
    if (!name.startsWith(prefix) || keep.has(name)) continue
    if (unlinkImage(threadDir, name)) removed += 1
  }
  return removed
}

/**
 * Removes the image files whose message has no row (`liveIds`) and that are at least `minAgeMs` old: what a crash
 * between a file's write and its row's commit, or a removal whose cleanup failed, left behind.
 */
export function sweepOrphanQueueImages(threadDir: string, liveIds: Iterable<string>, now = Date.now(), minAgeMs = QUEUE_IMAGE_ORPHAN_MIN_AGE_MS): number {
  const live = new Set([...liveIds].map(messageKey))
  let removed = 0
  for (const name of listImageFiles(threadDir)) {
    const key = IMAGE_FILE.exec(name)?.[1]
    if (!key || live.has(key)) continue
    let age: number
    try {
      age = now - statSync(join(threadDir, QUEUE_IMAGES_DIR, name)).mtimeMs
    } catch {
      continue
    }
    if (age < minAgeMs) continue
    if (unlinkImage(threadDir, name)) removed += 1
  }
  return removed
}

function listImageFiles(threadDir: string): string[] {
  try {
    return readdirSync(join(threadDir, QUEUE_IMAGES_DIR)).filter((name) => IMAGE_FILE.test(name))
  } catch {
    return []
  }
}

function unlinkImage(threadDir: string, name: string): boolean {
  const path = join(threadDir, QUEUE_IMAGES_DIR, name)
  forget(path)
  try {
    unlinkSync(path)
    return true
  } catch {
    // Removed meanwhile, or held open: the orphan sweep tries again.
    return false
  }
}

/**
 * Image data read back from files, newest first, up to one full queue's worth: the queue is read often, and an
 * image file never changes once written (its name holds its content), so a read is reused.
 */
const readCache = new Map<string, string>()
let cachedChars = 0

function forget(path: string): void {
  const data = readCache.get(path)
  if (data === undefined) return
  readCache.delete(path)
  cachedChars -= data.length
}

function readImage(path: string): string | undefined {
  const hit = readCache.get(path)
  if (hit !== undefined) {
    readCache.delete(path)
    readCache.set(path, hit)
    return hit
  }
  let data: string
  try {
    data = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  readCache.set(path, data)
  cachedChars += data.length
  for (const [key, value] of readCache) {
    if (cachedChars <= QUEUE_IMAGES_MAX_DATA_CHARS || key === path) break
    readCache.delete(key)
    cachedChars -= value.length
  }
  return data
}

/** One image file's data, or undefined when it is gone. */
export function readQueueImageFile(threadDir: string, file: string): string | undefined {
  if (!IMAGE_FILE.test(file)) return undefined
  return readImage(join(threadDir, QUEUE_IMAGES_DIR, file))
}

/** The message as loaded from its row: each image named by `dataFile` given its data again (by name only if its file is gone). */
export function loadMessageImages(threadDir: string, item: QueuedMessage): QueuedMessage {
  if (!item.images?.some((image) => (image as StoredImage).dataFile)) return item
  const images = (item.images as StoredImage[]).map((image) => {
    if (!image.dataFile) return image
    const data = readQueueImageFile(threadDir, image.dataFile)
    return data !== undefined ? { name: image.name, mimeType: image.mimeType, data } : image
  })
  return { ...item, images } as QueuedMessage
}
