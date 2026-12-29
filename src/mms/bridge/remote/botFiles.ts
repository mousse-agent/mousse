import { constants } from 'node:fs'
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { constants as zlib, gunzipSync } from 'node:zlib'
import { NetError } from '../../../shared/net'
import type { PictureInfo } from '../../../shared/pictureInfo'
import { REPLY_IMAGE_MAX_BYTES } from '../../../shared/replyImages'
import type { PictureInfos } from '../../pictures/PictureInfos'
import type { PictureThumbs } from '../../pictures/PictureThumbs'
import { BOT_FOLDER_MAX_ENTRIES, BOT_FOLDER_MAX_NAME_BYTES, REMOTE_BOT_FILE_BYTES, REMOTE_BOT_FILE_PAGE_BYTES, botFileRef, isBotFileRef, isBotFolderRef, isSvgName, type BotFolderEntry, type BotFolderListing } from '../../../shared/bots/personal/remoteFiles'
import { shownInOwnWords, type PictureFiles } from '../../bots/chat/messagePictures'

/** The types a file's name says, for files that are not raster images. Never SVG. */
const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  heic: 'image/heic',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  mov: 'video/quicktime'
}
const IMAGE_NAMES = /\.(png|jpe?g|gif|webp)$/i
const extensionOf = (name: string): string => /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? ''

/** A file's type by its name, as a message's file is described to another device; `image` for PNG, JPEG, GIF and WebP. */
export function remoteFileType(name: string): { mime: string; image?: true } {
  const extension = extensionOf(name)
  if (IMAGE_NAMES.test(name.trim())) return { mime: extension === 'jpg' ? 'image/jpeg' : `image/${extension}`, image: true }
  if (isSvgName(name)) return { mime: 'application/octet-stream' }
  return { mime: TYPES[extension] ?? 'application/octet-stream' }
}

/** The type an image's first bytes say it is; undefined for anything that is not a PNG, JPEG, GIF or WebP. */
export function sniffImage(head: Buffer): string | undefined {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return undefined
}

/** How much of a file's start is read to tell whether it is SVG (`looksLikeSvg`). */
export const SVG_SNIFF_BYTES = 64 * 1024
/** How much of a gzip file is unpacked to see what it holds: at most about 4 MiB comes out of it. */
const GZIP_SNIFF_BYTES = 4 * 1024

/** Bytes as text: UTF-8, or UTF-16 by its byte-order mark or by the zero bytes of its first character. */
function asText(bytes: Buffer): string {
  const swapped = (from: Buffer): Buffer => {
    const copy = Buffer.from(from.subarray(0, from.length - (from.length % 2)))
    return copy.swap16()
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8')
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return swapped(bytes.subarray(2)).toString('utf16le')
  if (bytes.length >= 2 && bytes[0] !== 0 && bytes[1] === 0) return bytes.toString('utf16le')
  if (bytes.length >= 2 && bytes[0] === 0 && bytes[1] !== 0) return swapped(bytes).toString('utf16le')
  return bytes.toString('utf8')
}

/**
 * What the first element of markup is, past white space, the XML declaration, processing instructions, comments and a
 * doctype: `svg` (with or without a namespace prefix, `<x:svg`), or a doctype that names SVG; `other` for anything else
 * (text, another element, binary bytes); `open` when the text ends before an element starts.
 */
function rootOf(text: string): 'svg' | 'other' | 'open' {
  let at = 0
  for (;;) {
    while (at < text.length && /[\s﻿]/.test(text[at]!)) at += 1
    if (at >= text.length) return 'open'
    if (text[at] !== '<') return 'other'
    if (text.startsWith('<?', at)) {
      const end = text.indexOf('?>', at + 2)
      if (end < 0) return 'open'
      at = end + 2
      continue
    }
    if (text.startsWith('<!--', at)) {
      const end = text.indexOf('-->', at + 4)
      if (end < 0) return 'open'
      at = end + 3
      continue
    }
    const head = text.slice(at, at + 512)
    if (/^<!doctype/i.test(head)) {
      if (/^<!doctype\s+([\w.-]+:)?svg\b/i.test(head)) return 'svg'
      // A doctype's own declarations (`[ … ]`) can hold a `>`.
      const close = text.indexOf('>', at)
      const open = text.indexOf('[', at)
      const from = open >= 0 && (close < 0 || open < close) ? text.indexOf(']', open) : at
      const end = from < 0 ? -1 : text.indexOf('>', from)
      if (end < 0) return 'open'
      at = end + 1
      continue
    }
    return /^<([A-Za-z_][\w.-]*:)?svg(?:[\s>/]|$)/i.test(head) ? 'svg' : 'other'
  }
}

/**
 * Whether a file is SVG, whatever its name says, from its first bytes (`SVG_SNIFF_BYTES` of them, or the whole file):
 * markup whose first element is `<svg` or `<x:svg`, or whose doctype is SVG, in UTF-8 or UTF-16, past a byte-order
 * mark, white space and comments; a gzip file is unpacked first (an `.svgz` under any name). `whole`: `start` is the
 * whole file. A start that is all white space and comments, of a file that goes on past it, counts as SVG: what it
 * hides is not read.
 */
export function looksLikeSvg(start: Buffer, whole: boolean): boolean {
  if (start[0] === 0x1f && start[1] === 0x8b) {
    let unpacked: Buffer
    try {
      unpacked = gunzipSync(start.subarray(0, GZIP_SNIFF_BYTES), { finishFlush: zlib.Z_SYNC_FLUSH, maxOutputLength: 8 * 1024 * 1024 })
    } catch {
      // Not readable as gzip: nothing shows it as a picture either.
      return false
    }
    const root = rootOf(asText(unpacked.subarray(0, SVG_SNIFF_BYTES)))
    return root === 'svg' || (root === 'open' && !(whole && start.length <= GZIP_SNIFF_BYTES && unpacked.length <= SVG_SNIFF_BYTES))
  }
  const root = rootOf(asText(start.subarray(0, SVG_SNIFF_BYTES)))
  return root === 'svg' || (root === 'open' && !(whole && start.length <= SVG_SNIFF_BYTES))
}

/** A file's place in a bot's files folder, as the window of another device works it out too. */
export { botFileRef } from '../../../shared/bots/personal/remoteFiles'

/** One page of a file of a bot's files folder, as `bots.chat.file` answers it. */
export interface BotFilePage {
  name: string
  mime: string
  size: number
  offset: number
  dataB64: string
  /** A PNG, JPEG, GIF or WebP by its first bytes. */
  image?: true
  /** The first page of a picture, when asked (`describe`, `width`): what it is (`PictureInfo`), for a viewer whose message did not say. */
  info?: PictureInfo
  /**
   * The pages are of the picture drawn smaller (`width` asked, `PictureThumbs`), a WebP of this size, drawn from the
   * original whose hash is `of`; absent when they are the file itself.
   */
  thumb?: { width: number; height: number; of: string }
  /** Asked (`version`): the opened file's device, inode, size and write time. */
  version?: string
}

/** What a newer device asks of a picture's pages (`bots.chat.file` version 2). */
export interface BotFilePageAsk {
  infos?: PictureInfos
  thumbs?: PictureThumbs
  /** The width of the box it shows the picture in: its pages are of the picture drawn that wide, when that is smaller. */
  width?: number
  /** Its first page says what the picture is (`info`). */
  describe?: boolean
  /** The largest file read. Default `REMOTE_BOT_FILE_BYTES`, a thread's file; a bot's may be `REMOTE_BOT_LARGE_FILE_BYTES`. */
  limit?: number
  /** The page says which file it was read from and which version (`version`), as the opened file says. */
  version?: boolean
  /** Only a picture (PNG, JPEG, GIF or WebP by its bytes): any other file is refused as no picture. */
  pictureOnly?: boolean
}

const gone = (): never => {
  throw new NetError('stream_unknown', 'This file is no longer on the computer.')
}

/**
 * Whether `path` is inside `root` and not `root` itself, both real paths as `realpath` gives them. A root that already
 * ends with the separator (a drive root, `F:\`, or `/`) is not given a second one.
 */
export function strictlyInside(root: string, path: string): boolean {
  const base = root.endsWith(sep) ? root : root + sep
  return path.length > base.length && path.startsWith(base)
}

/**
 * Opens `path` to read, only while it is the plain file inside `root` that was checked: both are real paths (`realpath`,
 * which reads links the way the system does, Windows junctions too). A link put at the name since is not followed
 * (`O_NOFOLLOW` where the system has it), and the open file must be the one at the name (the same device and inode, the
 * name's real path unchanged), so nothing swapped in between the check and the open is read. A file with other names
 * (a hard link, which can be a file outside the folder) is refused. Undefined for a file that is not there (any more).
 */
export async function openInside(root: string, path: string): Promise<{ handle: FileHandle; size: number; version: string } | undefined> {
  if (!strictlyInside(root, path)) return undefined
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return undefined
  }
  try {
    const [opened, named, real] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true }), realpath(path)])
    if (!opened.isFile() || !named.isFile() || named.ino !== opened.ino || named.dev !== opened.dev || real !== path) {
      await handle.close()
      return undefined
    }
    if (opened.nlink > 1n) {
      await handle.close()
      throw new NetError('conflict', 'This file has other names on the computer, so it doesn’t open on another device.', { details: { reason: 'linked' } })
    }
    // Which file was opened, and which version of it: device, inode, size and write time.
    return { handle, size: Number(opened.size), version: `${opened.dev}:${opened.ino}:${opened.size}:${opened.mtimeNs}` }
  } catch (error) {
    await handle.close().catch(() => undefined)
    if (error instanceof NetError) throw error
    return undefined
  }
}

const svgRefused = (): never => {
  throw new NetError('conflict', 'SVG files don’t open on another device.', { details: { reason: 'svg' } })
}

/**
 * The file at `ref` inside `folder` (a bot's files folder), opened for another device. Only a file inside the folder:
 * the path is relative and plain (`isBotFileRef`), the file it reaches after links are followed must still be inside,
 * and it is opened only as that file (`openInside`), so `..`, an absolute path, a link out, a link swapped in and a
 * hard link all read as a file that is not there (undefined) or are refused. Never SVG by name (`svgRefused`). The
 * caller reads the open file only, and closes it.
 */
export async function openBotFile(folder: string, ref: string): Promise<{ handle: FileHandle; size: number; version: string; name: string } | undefined> {
  if (!isBotFileRef(ref)) return undefined
  let root: string
  let real: string
  try {
    root = await realpath(folder)
    real = await realpath(join(root, ...ref.split('/')))
  } catch {
    return undefined
  }
  if (!strictlyInside(root, real)) return undefined
  const name = basename(ref)
  if (isSvgName(name) || isSvgName(real)) svgRefused()
  const opened = await openInside(root, real)
  return opened ? { ...opened, name } : undefined
}

/** How a picture of a bot's files folder that another device may read is kept in `PictureInfos`: by its place there. */
export const botFileKey = (folder: string, ref: string): string => `bot-file:${folder}\n${ref}`

/**
 * The picture at `ref` inside `folder` described for another device (`PictureInfo`), read only through the checks of
 * `openBotFile`: a link out of the folder, a file with other names or an SVG is not described, and what was described
 * of it before is forgotten, so neither a size nor a hash of a file outside ever reaches that device. `passed` hears
 * where it is kept once the checks let it through, before its hash is read.
 */
export async function describeBotFile(folder: string, ref: string, infos: PictureInfos, passed?: (key: string) => void): Promise<PictureInfo | undefined> {
  const key = botFileKey(folder, ref)
  const opened = await openBotFile(folder, ref).catch(() => undefined)
  if (!opened) {
    infos.forget(key)
    return undefined
  }
  passed?.(key)
  try {
    return await infos.ofOpened(key, opened.handle)
  } finally {
    await opened.handle.close().catch(() => undefined)
  }
}

/**
 * The files a message of bot `botId` names, as another device may be told of them: the ones in the bot's files folder
 * (`folder`), and a picture anywhere that the bot's own words in that message show (`shownInOwnWords`, read with
 * `readShownPicture`). Each is described through `describeBotFile` at the place that device reads it from, so what it
 * is told is what it would read. Any other file is not described for it at all. One of these serves one read of messages.
 */
export function devicePictureFiles(folder: string, botId: string, infos: PictureInfos): PictureFiles {
  /** Where each file this read's checks let through is kept in `infos`. */
  const passed = new Map<string, string>()
  return {
    file: async (path, message) => {
      const pass = (key: string): void => void passed.set(path, key)
      const ref = botFileRef(path, botId)
      if (ref) return describeBotFile(folder, ref, infos, pass)
      return message && shownInOwnWords(message, path) ? describeBotFile(dirname(path), basename(path), infos, pass) : undefined
    },
    // Never from memory alone: a file described before may have become a link out since, so only one checked in this
    // read has its size told before its hash is known.
    known: (path) => {
      const key = passed.get(path)
      return key === undefined ? undefined : infos.peek(key)
    }
  }
}

/** Another device is told of no file at all (a source that can't say where the bot's files are). */
export const NO_PICTURE_FILES: PictureFiles = { file: async () => undefined, known: () => undefined }

/**
 * The checks every read of an opened bot file passes, a page (`readBotFilePage`) or the whole file (`openBotFileWhole`):
 * at most `ask.limit`, never SVG by content (`looksLikeSvg`), only a picture when `ask.pictureOnly`. Answers what its
 * bytes say it is: `image` for PNG, JPEG, GIF and WebP, and the type a device is told.
 */
async function checkOpenedFile(
  opened: { handle: FileHandle; size: number; name: string },
  ask: Pick<BotFilePageAsk, 'limit' | 'pictureOnly'>
): Promise<{ image?: string; mime: string }> {
  const { handle, size, name } = opened
  if (size > (ask.limit ?? REMOTE_BOT_FILE_BYTES)) throw new NetError('too_large', `${name} is too large to open here. Open it on the computer.`)
  const head = Buffer.alloc(Math.min(SVG_SNIFF_BYTES, size))
  if (head.length) await handle.read(head, 0, head.length, 0)
  if (looksLikeSvg(head, head.length === size)) svgRefused()
  const image = sniffImage(head)
  if (ask.pictureOnly && !image) throw new NetError('conflict', `${name} is not a picture.`, { details: { reason: 'not_picture' } })
  // A name that says picture on bytes that are not one is no picture.
  const named = remoteFileType(name)
  return { ...(image ? { image } : {}), mime: image ?? (named.image ? 'application/octet-stream' : named.mime) }
}

/** A bot file opened whole for one stream on the bulk lane (`openBotFileWhole`). The caller reads it, then closes it. */
export interface WholeBotFile {
  name: string
  mime: string
  size: number
  /** Exactly `length` bytes from `at`: a file cut short since it was opened is refused, never sent short. */
  read(at: number, length: number): Promise<Buffer>
  close(): Promise<void>
}

/**
 * The whole file at `ref` inside `folder`, opened for one stream (`mousse.blob` `{ t: 'botFile' }`) with exactly the
 * checks of `readBotFilePage` (`openBotFile`, `checkOpenedFile`): only inside the folder, never SVG, at most `ask.limit`.
 * Read from the one file opened, so a file swapped in meanwhile is never what is sent.
 */
export async function openBotFileWhole(folder: string, ref: string, ask: Pick<BotFilePageAsk, 'limit' | 'pictureOnly'> = {}): Promise<WholeBotFile> {
  const opened = await openBotFile(folder, ref)
  if (!opened) return gone()
  const { handle, size, name } = opened
  try {
    const { mime } = await checkOpenedFile(opened, ask)
    return {
      name,
      mime,
      size,
      read: async (at, length) => {
        const part = Buffer.alloc(length)
        const { bytesRead } = length ? await handle.read(part, 0, length, at) : { bytesRead: 0 }
        if (bytesRead !== length) throw new NetError('conflict', `${name} changed on the computer while it was being read.`, { details: { reason: 'changed' } })
        return part
      },
      close: () => handle.close().catch(() => undefined)
    }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

/** A picture a message of the bot shows by its full path (`shownFileRef`), opened whole as `readShownPicture` reads it. */
export async function openShownPictureWhole(path: string): Promise<WholeBotFile> {
  if (!isAbsolute(path)) return gone()
  return openBotFileWhole(dirname(path), basename(path), { limit: REPLY_IMAGE_MAX_BYTES, pictureOnly: true })
}

/**
 * A page of the file at `ref` inside `folder` (a bot's files folder), for another device, opened only through
 * `openBotFile`. Never SVG, by name or by content (`looksLikeSvg`); at most `ask.limit`; read in pages of
 * `REMOTE_BOT_FILE_PAGE_BYTES` from `offset`. Its description and its drawing smaller are read from the same open file.
 */
export async function readBotFilePage(folder: string, ref: string, offset = 0, ask: BotFilePageAsk = {}): Promise<BotFilePage> {
  const opened = await openBotFile(folder, ref)
  if (!opened) {
    ask.infos?.forget(botFileKey(folder, ref))
    return gone()
  }
  const { handle, size, name } = opened
  const version = ask.version ? { version: opened.version } : {}
  try {
    if (offset > size && size <= (ask.limit ?? REMOTE_BOT_FILE_BYTES)) throw new NetError('bad_request')
    const { image, mime } = await checkOpenedFile(opened, ask)
    const key = botFileKey(folder, ref)
    const info = image && offset === 0 && (ask.describe || ask.width) ? await ask.infos?.ofOpened(key, handle) : undefined
    // Drawn as wide as the box that shows it: a few pages instead of the whole file.
    const thumb = image && ask.width ? await ask.thumbs?.ofOpened(key, handle, ask.width, size) : undefined
    if (thumb) {
      if (offset > thumb.data.length) throw new NetError('bad_request')
      return {
        name,
        mime: 'image/webp',
        size: thumb.data.length,
        offset,
        dataB64: thumb.data.subarray(offset, offset + REMOTE_BOT_FILE_PAGE_BYTES).toString('base64'),
        image: true,
        ...(info ? { info } : {}),
        thumb: { width: thumb.width, height: thumb.height, of: thumb.of },
        ...version
      }
    }
    const part = Buffer.alloc(Math.min(REMOTE_BOT_FILE_PAGE_BYTES, size - offset))
    const { bytesRead } = part.length ? await handle.read(part, 0, part.length, offset) : { bytesRead: 0 }
    return {
      name,
      mime,
      size,
      offset,
      dataB64: part.subarray(0, bytesRead).toString('base64'),
      ...(image ? { image: true as const } : {}),
      ...(info ? { info } : {}),
      ...version
    }
  } finally {
    await handle.close()
  }
}

const folderGone = (): never => {
  throw new NetError('stream_unknown', 'This folder is no longer on the computer.')
}

/** A folder of a bot's files folder that can't be listed safely here: refused, with why. */
const folderUnsafe = (busy = false): never => {
  throw new NetError(
    'conflict',
    busy
      ? 'This folder is in use on its computer, so it can’t be listed from here right now. Try again in a moment.'
      : 'This folder can’t be listed safely from another device on this computer.',
    { details: { reason: busy ? 'folder_busy' : 'folder_unsafe' } }
  )
}

type FolderId = { dev: bigint; ino: bigint; ctime: bigint }
const sameId = (a: Pick<FolderId, 'dev' | 'ino'>, b: Pick<FolderId, 'dev' | 'ino'>) => a.dev === b.dev && a.ino === b.ino
/** The same folders at the same places, none of them moved or changed since (a folder moved away and back has a new ctime). */
const unchanged = (a: FolderId[], b: FolderId[]) => a.length === b.length && a.every((id, index) => sameId(id, b[index]!) && id.ctime === b[index]!.ctime)

/**
 * The folder at `ref` inside `root`, walked a part at a time without following links: `root` and each part a plain
 * folder, never a link. Each part's identity, in order; undefined when one is not a plain folder (or is gone).
 */
async function walkFolder(root: string, ref: string): Promise<{ dir: string; ids: FolderId[] } | undefined> {
  const ids: FolderId[] = []
  let dir = root
  for (const part of ['', ...(ref ? ref.split('/') : [])]) {
    if (part) dir = join(dir, part)
    try {
      const info = await lstat(dir, { bigint: true })
      if (!info.isDirectory()) return undefined
      ids.push({ dev: info.dev, ino: info.ino, ctime: info.ctimeNs })
    } catch {
      return undefined
    }
  }
  return { dir, ids }
}

/** One entry of a folder as read through its handle: its kind, and its size and other names when they could be read bound too. */
export interface BoundEntry { name: string; kind: 'file' | 'directory' | 'other'; size?: number; nlink?: number }

/**
 * Reads the folder at `ref` inside the files folder `root`, bound to the folder that was checked, never to whatever its
 * name leads to by the time it is read. The folder is walked without following links, then opened, and the handle must be
 * that folder. Linux reads it through the handle (`/proc/self/fd`): names, kinds, sizes and other names. macOS reads its
 * names, kinds and sizes by name between two walks of its place, told only when every folder on it is the same one with
 * the same ctime after as before (a folder moved away and back has a new one), and so does Windows; a folder that keeps
 * changing meanwhile is refused as in use. Any other system is refused (`folderUnsafe`) rather than read by name.
 */
export async function readBoundFolder(root: string, ref: string, platform: NodeJS.Platform = process.platform): Promise<BoundEntry[]> {
  const bound = await openBoundFolder(root, ref, platform)
  try {
    return await bound.read()
  } finally {
    await bound.close()
  }
}

/** A folder opened for `readBoundFolder`: read it, then close it. Its own step, so a check can act between the two. */
export async function openBoundFolder(root: string, ref: string, platform: NodeJS.Platform = process.platform): Promise<{ read(): Promise<BoundEntry[]>; close(): Promise<void> }> {
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') return folderUnsafe()
  const walked = await walkFolder(root, ref)
  if (!walked) return folderGone()
  let handle: FileHandle | undefined
  try {
    // Windows opens a folder with no flag for it (and has no O_NOFOLLOW): the identity check below binds it.
    if (platform === 'win32') handle = await open(walked.dir, constants.O_RDONLY)
    else handle = await open(walked.dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return folderGone()
  }
  const held = handle
  const close = () => held.close().catch(() => undefined)
  try {
    const opened = await held.stat({ bigint: true })
    // The folder opened is the one the walk found there: nothing swapped in between.
    if (!opened.isDirectory() || !sameId(opened, walked.ids.at(-1)!)) return folderGone()
  } catch (error) {
    await close()
    throw error
  }
  return { read: () => readHeld(held, root, ref, walked, platform), close }
}

/** The entries of a held folder (`openBoundFolder`), each read through the handle where the system allows. */
async function readHeld(handle: FileHandle, root: string, ref: string, walked: { dir: string; ids: FolderId[] }, platform: NodeJS.Platform): Promise<BoundEntry[]> {
  const described = async (folder: string, name: string): Promise<BoundEntry | undefined> => {
    try {
      const info = await lstat(join(folder, name))
      return { name, kind: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other', ...(info.isFile() ? { size: info.size, nlink: info.nlink } : {}) }
    } catch {
      return undefined // Gone meanwhile.
    }
  }
  if (platform === 'linux') {
    const base = `/proc/self/fd/${handle.fd}`
    let named: string
    try {
      named = await readlink(base)
    } catch {
      return folderUnsafe()
    }
    if (named !== walked.dir) return folderGone()
    const entries: BoundEntry[] = []
    for (const name of await readdir(base)) {
      const entry = await described(base, name)
      if (entry) entries.push(entry)
    }
    return entries
  }
  // macOS and Windows name no folder by its handle (`/dev/fd` refuses a folder; Windows has no such path), so the folder
  // is read by name between two walks of its place: every folder on it the same one, with the same ctime, after as
  // before. Moving one away and back (to put another at its place meanwhile) gives it a new ctime, so a read that saw
  // anything else is not told; one that keeps seeing changes is refused as in use.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await walkFolder(root, ref)
    if (!before || before.dir !== walked.dir || !sameId(before.ids.at(-1)!, walked.ids.at(-1)!)) return folderGone()
    const entries: BoundEntry[] = []
    try {
      for (const name of await readdir(walked.dir)) {
        const entry = await described(walked.dir, name)
        if (entry) entries.push(entry)
      }
    } catch {
      return folderGone()
    }
    const after = await walkFolder(root, ref)
    if (after && unchanged(before.ids, after.ids)) return entries
  }
  return folderUnsafe(true)
}

/**
 * One folder of a bot's files folder (`folder`) for another device: `ref` is its place there ('' for the folder itself).
 * The place is plain (`isBotFolderRef`), and every part of it is a plain folder, never a link; the folder is read bound to
 * the one checked (`readBoundFolder`), on Linux, macOS and Windows alike, so a folder or link swapped in meanwhile tells
 * nothing, and where that can't be done it is refused. Only plain files and folders are named, each at a full place
 * `isBotFileRef` takes: a link is never named, and a file with other names (a hard link, which may be a file outside) is
 * left out, as the reader refuses it. An SVG or a file over the
 * read limit is named, and opening it says why it can't be shown. Folders first, then by name; at most
 * `BOT_FOLDER_MAX_ENTRIES` and `BOT_FOLDER_MAX_NAME_BYTES` of names, else `more`. A bot that has no files folder yet has
 * an empty one.
 */
export async function listBotFolder(folder: string, ref: string, platform: NodeJS.Platform = process.platform): Promise<BotFolderListing> {
  if (!isBotFolderRef(ref)) return folderGone()
  let root: string
  try {
    root = await realpath(folder)
  } catch {
    if (ref === '') return { entries: [] }
    return folderGone()
  }
  const entries: BotFolderEntry[] = []
  for (const item of await readBoundFolder(root, ref, platform)) {
    // Its full place must still be one a device can name (`MAX_BOT_FILE_PATH`), or it could not be opened.
    if (!isBotFileRef(item.name) || item.name.includes('/') || !isBotFileRef(ref ? `${ref}/${item.name}` : item.name)) continue
    if (item.kind === 'directory') entries.push({ name: item.name, kind: 'directory' })
    else if (item.kind === 'file' && item.nlink === 1) entries.push({ name: item.name, kind: 'file', ...(item.size !== undefined ? { size: item.size } : {}) })
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })))
  const kept: BotFolderEntry[] = []
  let bytes = 0
  for (const entry of entries) {
    bytes += Buffer.byteLength(entry.name) + 32
    if (kept.length >= BOT_FOLDER_MAX_ENTRIES || bytes > BOT_FOLDER_MAX_NAME_BYTES) break
    kept.push(entry)
  }
  return { entries: kept, ...(kept.length < entries.length ? { more: true as const } : {}) }
}

/**
 * A page of a picture a message of the bot shows by its full path on this computer (`path`, outside its files folder;
 * `shownFileRef`), for another device, once the caller has checked that the message shows it (`shownInOwnWords`). Read
 * as a file of its own folder is (`readBotFilePage`): the plain file at that path, never through a link, never SVG,
 * and only a picture, at most `REPLY_IMAGE_MAX_BYTES`. A path that is not a full one is not there.
 */
export function readShownPicture(path: string, offset = 0, ask: Omit<BotFilePageAsk, 'pictureOnly' | 'limit'> = {}): Promise<BotFilePage> {
  if (!isAbsolute(path)) return gone()
  return readBotFilePage(dirname(path), basename(path), offset, { ...ask, limit: REPLY_IMAGE_MAX_BYTES, pictureOnly: true })
}
