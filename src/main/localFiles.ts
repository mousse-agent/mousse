import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { dialog, shell, type BrowserWindow } from 'electron'
import { FILES_REMOVED_MARK, THREAD_SENT_FILES_FOLDER } from '../shared/bridge/threadFiles'
import type { LocalFilePreview } from '../shared/filePreview'
import type { FileStart } from '../shared/fileStart'
import { browsedRootRefusal } from '../mms/files/browsedRoot'
import { fileStart } from '../mms/files/fileStart'

/**
 * A file or folder of this computer that the window names by its path (a bot's file chip or picture): shown selected
 * in its folder, opened (a folder, in the file manager), or saved as a copy where the person picks. Each call takes
 * only an existing file or folder by its absolute path: never a device, a relative path or a path with a NUL in it.
 * Saving a copy takes a file only.
 */

/** What a path names on this computer. */
export type LocalPathKind = 'file' | 'folder'

/** What is said when nothing is at a path: its name, and why it may be gone. */
function missing(path: string): Error {
  return new Error(`Can't find ${basename(path) || path}. It may have been moved or deleted.`)
}

/** The path and what it names, when it is an existing file or folder by its absolute path; refused otherwise. */
async function localPath(path: unknown): Promise<{ path: string; kind: LocalPathKind }> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('Choose an absolute file path.')
  const info = await stat(path).catch(() => null)
  if (info?.isFile()) return { path, kind: 'file' }
  if (info?.isDirectory()) return { path, kind: 'folder' }
  throw missing(path)
}

/** The path when it names an existing file by its absolute path; refused otherwise, a folder in its own words. */
export async function assertLocalFile(path: unknown): Promise<string> {
  const found = await localPath(path)
  if (found.kind !== 'file') throw new Error('That is a folder, not a file.')
  return found.path
}

/** Shows the file or folder selected in File Explorer, Finder or the Files app. */
export async function showFileInFolder(path: unknown): Promise<void> {
  shell.showItemInFolder((await localPath(path)).path)
}

/** A folder macOS may run when opened (an app or another bundle): its name has an extension. */
const BUNDLE = /[^.]\.[A-Za-z0-9]+$/

/**
 * What a path a chip opens names. A folder is opened in the file manager here; a file is left to the window, which
 * shows it. Nothing is ever run: on macOS a folder that may be a bundle is shown selected in its folder instead.
 */
export async function openLocalPath(path: unknown, platform: NodeJS.Platform = process.platform): Promise<LocalPathKind> {
  const found = await localPath(path)
  if (found.kind === 'file') return 'file'
  if (platform === 'darwin' && BUNDLE.test(basename(found.path))) shell.showItemInFolder(found.path)
  else {
    const failure = await shell.openPath(found.path)
    if (failure) throw new Error(`Can't open ${basename(found.path) || found.path}.`)
  }
  return 'folder'
}

/**
 * Saves a copy of the file where the person picks in the system's save dialog, which starts in `folder` with the
 * file's own name. The path it was saved to, or null when the dialog was closed.
 */
export async function saveFileCopy(path: unknown, window: BrowserWindow | null, folder: string): Promise<string | null> {
  const source = await assertLocalFile(path)
  const options: Electron.SaveDialogOptions = { defaultPath: join(folder, basename(source)) }
  const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return null
  // Saving over the file itself leaves it as it is.
  if (resolve(picked.filePath) !== resolve(source)) await copyFile(source, picked.filePath)
  return picked.filePath
}

/**
 * A file's size and write time, for a preview that is read again only when the file changed; asked, also how it starts,
 * where the Files panel may read it too (on Windows never over a network path).
 */
export async function localFileStamp(path: unknown, start: unknown = false): Promise<{ size: number; mtimeMs: number; start?: FileStart }> {
  const file = await assertLocalFile(path)
  const info = await stat(file)
  const stamp = { size: info.size, mtimeMs: info.mtimeMs }
  if (start !== true || browsedRootRefusal(file)) return stamp
  const handle = await open(file, 'r')
  try {
    const words = await fileStart(handle, basename(file), info.size)
    return { ...stamp, ...(words ? { start: words } : {}) }
  } finally {
    await handle.close()
  }
}

/** Whether a file a person sent, kept with its thread at `path`, is gone because it was removed to free space (`archivedFiles.ts`). */
export async function threadFileRemoved(path: unknown): Promise<boolean> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return false
  const folder = dirname(dirname(dirname(path)))
  if (basename(folder) !== THREAD_SENT_FILES_FOLDER) return false
  const isThere = (at: string) => lstat(at).then(() => true, () => false)
  return !(await isThere(path)) && isThere(join(folder, FILES_REMOVED_MARK))
}

/**
 * A drawn preview of a file (a PDF's first page, a video's first frame), kept in the bot's files folder so a chat opened
 * again shows it without drawing it again. Only a bot's own files folder (`…/bots/files/<bot>`) keeps them, in a hidden
 * `.mousse-previews` folder there (the file lists skip it), each under a name made from the file's path, size and write
 * time: a changed file is drawn again, and its old preview is never shown for it.
 */
export type FilePreview = LocalFilePreview

/** The folder that keeps a bot's previews, by its files folder. */
export const PREVIEWS_FOLDER = '.mousse-previews'
const BOT_FILES_FOLDER = /[\\/]bots[\\/]files[\\/][^\\/]+[\\/]?$/
/** The most one kept preview may take. */
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

/** The most a kept preview's file may take: its picture as base64, and a few numbers. */
const MAX_KEPT_BYTES = Math.ceil(MAX_PREVIEW_BYTES / 3) * 4 + 1024

/** A file's size and write time, as the renderer read them (`localFileStamp`), that a preview was drawn from. */
type PreviewStamp = { size: number; mtimeMs: number }

const sameStamp = (expected: unknown, size: number, mtimeMs: number): boolean => {
  if (expected === undefined) return true
  const value = expected as Partial<PreviewStamp> | null
  return value?.size === size && value?.mtimeMs === mtimeMs
}

/**
 * Where the preview of the file at `path` is kept, or null when the file is no longer as `expected` says (it changed
 * after it was read): a preview drawn from it then is not the file's. The bot may write in its own folder, so a link
 * there (the previews folder, or a kept preview) is never followed.
 */
async function previewFile(folder: unknown, path: unknown, expected?: unknown): Promise<string | null> {
  if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0') || !BOT_FILES_FOLDER.test(folder)) throw new Error('Not a bot files folder.')
  const info = await stat(folder).catch(() => null)
  if (!info?.isDirectory()) throw new Error('Not a bot files folder.')
  const file = await assertLocalFile(path)
  const { size, mtimeMs } = await stat(file)
  if (!sameStamp(expected, size, mtimeMs)) return null
  const previews = join(folder, PREVIEWS_FOLDER)
  const kept = await lstat(previews).catch(() => null)
  if (kept && !kept.isDirectory()) throw new Error('Not a previews folder.')
  const key = createHash('sha256').update(`${resolve(file)}\n${size}\n${mtimeMs}`).digest('hex').slice(0, 40)
  return join(previews, `${key}.json`)
}

/**
 * A kept preview's text, or null when it is not a plain file or is larger than one that would be kept. Read through
 * one handle opened without following a link, and never more than that size, however the file changes meanwhile.
 */
async function readKept(kept: string): Promise<string | null> {
  const before = await lstat(kept).catch(() => null)
  if (!before?.isFile() || before.size > MAX_KEPT_BYTES) return null
  const handle = await open(kept, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null)
  if (!handle) return null
  try {
    if (!(await handle.stat()).isFile()) return null
    const buffer = Buffer.alloc(MAX_KEPT_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return length > MAX_KEPT_BYTES ? null : buffer.toString('utf8', 0, length)
  } catch {
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * The preview kept for the file at `path` as it is now (and as `expected` says, when given), or null when none is kept
 * (or it is unreadable, too large, or not a plain file).
 */
export async function readFilePreview(folder: unknown, path: unknown, expected?: unknown): Promise<FilePreview | null> {
  const kept = await previewFile(folder, path, expected)
  if (!kept) return null
  const text = await readKept(kept)
  if (text === null) return null
  try {
    const value = JSON.parse(text) as Partial<Record<keyof FilePreview, unknown>>
    if (typeof value.data !== 'string' || typeof value.width !== 'number' || typeof value.height !== 'number') return null
    if (value.mimeType !== 'image/jpeg' && value.mimeType !== 'image/png') return null
    const data = Buffer.from(value.data, 'base64')
    if (data.byteLength === 0 || data.byteLength > MAX_PREVIEW_BYTES) return null
    return {
      ...(typeof value.pages === 'number' ? { pages: value.pages } : {}),
      width: value.width, height: value.height, mimeType: value.mimeType,
      data: new Uint8Array(data)
    }
  } catch {
    return null
  }
}

/**
 * Keeps a preview of the file at `path` as it is now. A preview that is not a small JPEG or PNG is refused; one drawn
 * from the file as `expected` says, when it has changed since, is not kept. It is written beside its place and moved
 * there, so a link the bot left at that place is replaced, never written through.
 */
export async function writeFilePreview(folder: unknown, path: unknown, preview: unknown, expected?: unknown): Promise<void> {
  const value = preview as Partial<FilePreview> | null
  const data = value?.data
  if (!(data instanceof Uint8Array) || data.byteLength === 0 || data.byteLength > MAX_PREVIEW_BYTES) throw new Error('Not a preview.')
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8
  const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  if (!(value?.mimeType === 'image/jpeg' ? jpeg : value?.mimeType === 'image/png' ? png : false)) throw new Error('Not a preview.')
  const width = Number(value?.width)
  const height = Number(value?.height)
  if (!(width > 0 && height > 0)) throw new Error('Not a preview.')
  const pages = typeof value?.pages === 'number' && Number.isInteger(value.pages) && value.pages > 0 ? value.pages : undefined
  const kept = await previewFile(folder, path, expected)
  if (!kept) return
  await mkdir(dirname(kept), { recursive: true })
  const writing = `${kept}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(writing, JSON.stringify({ ...(pages ? { pages } : {}), width, height, mimeType: value!.mimeType, data: bytes.toString('base64') }), { flag: 'wx' })
    await rename(writing, kept)
  } catch (error) {
    await rm(writing, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Saves picture bytes (a video's frame) where the person picks, starting in `folder` with `name`. The path it was saved
 * to, or null when the dialog was closed.
 */
export async function savePictureBytes(bytes: unknown, name: unknown, window: BrowserWindow | null, folder: string): Promise<string | null> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('Nothing to save.')
  const safe = typeof name === 'string' ? basename(name).replace(/[\0<>:"/\\|?*]/g, '').trim() : ''
  const options: Electron.SaveDialogOptions = { defaultPath: join(folder, safe || 'frame.png'), filters: [{ name: 'PNG picture', extensions: ['png'] }] }
  const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return null
  await writeFile(picked.filePath, bytes)
  return picked.filePath
}
