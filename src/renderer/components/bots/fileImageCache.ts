import { fileLocation } from '../../utils/filesBrowse'
import { SHOWN_IMAGE_TYPES } from './imageSources'

/**
 * The pictures of image files a bot's chat (or a thread) shows, kept for the window. Plain module, no components, so
 * the bots store can hand it the composer's pictures of a message just sent.
 */

export type FileImage = {
  url?: string
  failed?: true
  /** The file's size and write time when it was read; absent when unknown. */
  stamp?: string
  /** The composer's picture of the file just sent, shown until the file itself is read. */
  provisional?: true
  /**
   * The content hashes messages give the file (`PictureInfo.hash`) that a read of it since was asked for: a hash not
   * among them reads the file itself once (`loadFileImage`), even when its size and write time look the same.
   */
  versions?: ReadonlySet<string>
}

/**
 * Each path's picture, kept for the window. A file can be written again at the same path (a bot saving a new
 * picture over its last one), so each new look at a path checks the file's size and write time and rereads it only
 * when they changed; the picture already shown stays until the new one is read.
 */
export const fileImages = new Map<string, FileImage>()
/** Checks and reads in flight; a path's next look after one ends checks again. */
const loading = new Map<string, Promise<void>>()
/** Content hashes asked for at each path and not read for yet: the next read there reads the file itself for them. */
const asking = new Map<string, Set<string>>()
/** The hashes the read under way at each path reads for: asked for again meanwhile, they join it. */
const readingFor = new Map<string, ReadonlySet<string>>()
export const listeners = new Set<() => void>()

/** A read that failed is tried again after these waits (the file may be still being written, or the daemon busy). */
const RETRY_DELAYS_MS = [500, 1500, 4000]
const retries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>()

const stampOf = (file: { size: number; mtimeMs?: number }) => (typeof file.mtimeMs === 'number' ? `${file.size}:${file.mtimeMs}` : undefined)

/** The picture of an image file of this computer, once read; undefined while it is read or when it can't be. */
export function botFileImageUrl(path: string): string | undefined {
  return fileImages.get(path)?.url
}

/**
 * Reads an image file through the Files panel's preview path; only PNG, JPEG, GIF and WebP become a picture. A path
 * read before is read again only when its size or write time changed since, or when `version` (the content hash the
 * message showing it gives) is one no read of it was asked for yet: the file may have been written again within the
 * same write time. Each hash is read for once, so two messages showing the same path with other hashes never take
 * turns reading it.
 */
export function loadFileImage(path: string, version?: string): Promise<void> {
  if (version) askFileImageVersion(path, version)
  const known = loading.get(path)
  // A read under way that began before this hash was asked for may have the older bytes: the one after it reads again.
  if (known) return version && asking.get(path)?.has(version) ? known.then(() => loading.get(path)) : known
  /** The hashes a failed read was for: they wait for its retries, not for the next read at once. */
  let carried: ReadonlySet<string> = new Set()
  const done = (image: FileImage) => {
    const was = fileImages.get(path)
    fileImages.set(path, image)
    for (const listener of listeners) listener()
    // The old picture goes once everything showing it has been told about the new one.
    if (was?.url && was.url !== image.url) URL.revokeObjectURL(was.url)
  }
  const at = fileLocation(path)
  const read = (async () => {
    const was = fileImages.get(path)
    const fresh = !!asking.get(path)?.size
    if (!fresh) {
      // A picture read without a write time (an older daemon) can't be checked: it stays, as it always did.
      if (was?.url && !was.stamp && !was.provisional) return
      if (was?.stamp) {
        const stamp = await window.mousse.fs.assetStamp(at.path, undefined, null, at.root).then(stampOf, () => undefined)
        if (stamp === was.stamp) return
      }
    }
    // The hashes this read is for: those asked for from here on wait for the next one.
    const asked: ReadonlySet<string> = asking.get(path) ?? new Set<string>()
    asking.delete(path)
    readingFor.set(path, asked)
    try {
      const asset = await window.mousse.fs.readAsset(at.path, undefined, null, at.root)
      const stamp = stampOf(asset)
      // The hashes read for before stay while the file is the same; other bytes on disk start over.
      const kept = was?.stamp && stamp && was.stamp !== stamp ? [] : [...(was?.versions ?? [])]
      const versions = new Set([...kept, ...asked])
      const extra = versions.size ? { versions } : {}
      if (!SHOWN_IMAGE_TYPES.has(asset.mimeType)) return done({ failed: true, stamp, ...extra })
      const bytes = Uint8Array.from(asset.data)
      retries.delete(path)
      done({ url: URL.createObjectURL(new Blob([bytes.buffer], { type: asset.mimeType })), stamp, ...extra })
    } catch {
      // Not read for those hashes after all: they wait for the next read (a retry, or the next look), which reads the
      // file itself for them.
      carried = asked
      const waiting = asking.get(path) ?? new Set<string>()
      for (const version of asked) waiting.add(version)
      if (waiting.size) asking.set(path, waiting)
      // A picture already shown stays when the file can't be read again (gone, or the read failed); its name shows
      // otherwise. Either way it is tried again a few times, and on each new look.
      if (!was?.url) done({ failed: true })
      retryLater(path)
    }
  })().finally(() => {
    loading.delete(path)
    readingFor.delete(path)
    // Hashes asked for while it was read, that it did not read for: read for them now. The ones a failed read was for
    // wait for its retries (`retryLater`) and the next look instead.
    if ([...(asking.get(path) ?? [])].some((version) => !carried.has(version))) void loadFileImage(path)
  })
  loading.set(path, read)
  return read
}

/**
 * Notes `version`, a content hash a message showing the file at `path` gives, without reading it now: the next read of
 * the file reads it itself for that hash (`loadFileImage`). A hash already read for is left.
 */
export function askFileImageVersion(path: string, version: string): void {
  if (fileImages.get(path)?.versions?.has(version) || readingFor.get(path)?.has(version)) return
  const waiting = asking.get(path) ?? new Set<string>()
  waiting.add(version)
  asking.set(path, waiting)
}

/**
 * Checks the picture of `path` again now that the file there is known to have other bytes (a copy here of another
 * computer's file, read again), once any look under way has ended. A path not shown yet is left to its first look.
 */
export function recheckFileImage(path: string): void {
  void (loading.get(path) ?? Promise.resolve()).then(() => {
    if (fileImages.has(path)) return loadFileImage(path)
  })
}

function retryLater(path: string): void {
  const retry = retries.get(path) ?? { attempt: 0 }
  if (retry.timer || retry.attempt >= RETRY_DELAYS_MS.length) return
  retry.timer = setTimeout(() => {
    retry.timer = undefined
    retry.attempt += 1
    void loadFileImage(path)
  }, RETRY_DELAYS_MS[retry.attempt])
  retries.set(path, retry)
}

/**
 * Shows `url`, the composer's picture of an image just sent, as the file at `path` until the file is read, so the
 * picture stays in place from sending to sent. Takes the URL over: it is revoked when the file's own picture replaces
 * it, or at once when the path already has a picture.
 */
export function adoptFilePreview(path: string, url: string): void {
  if (!path || fileImages.get(path)?.url) {
    URL.revokeObjectURL(url)
    return
  }
  fileImages.set(path, { url, provisional: true })
  for (const listener of listeners) listener()
}

/** Forgets the pictures read so far. Tests start clean. */
export function resetBotFileImages(): void {
  for (const image of fileImages.values()) if (image.url) URL.revokeObjectURL(image.url)
  for (const retry of retries.values()) clearTimeout(retry.timer)
  fileImages.clear()
  loading.clear()
  asking.clear()
  readingFor.clear()
  retries.clear()
}
