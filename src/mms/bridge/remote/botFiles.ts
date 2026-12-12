import { constants } from 'node:fs'
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { constants as zlib, gunzipSync } from 'node:zlib'
import { NetError } from '../../../shared/net'
import type { PictureInfo } from '../../../shared/pictureInfo'
import type { PictureInfos } from '../../pictures/PictureInfos'
import type { PictureThumbs } from '../../pictures/PictureThumbs'
import { BOT_FOLDER_MAX_ENTRIES, BOT_FOLDER_MAX_NAME_BYTES, REMOTE_BOT_FILE_BYTES, REMOTE_BOT_FILE_PAGE_BYTES, botFileRef, isBotFileRef, isBotFolderRef, isSvgName, type BotFolderEntry, type BotFolderListing } from '../../../shared/bots/personal/remoteFiles'
import type { PictureFiles } from '../../bots/chat/messagePictures'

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
 * of it before is forgotten, so neither a size nor a hash of a file outside ever reaches that device.
 */
export async function describeBotFile(folder: string, ref: string, infos: PictureInfos): Promise<PictureInfo | undefined> {
  const key = botFileKey(folder, ref)
  const opened = await openBotFile(folder, ref).catch(() => undefined)
  if (!opened) {
    infos.forget(key)
    return undefined
  }
  try {
    return await infos.ofOpened(key, opened.handle)
  } finally {
    await opened.handle.close().catch(() => undefined)
  }
}

/**
 * The files a message of bot `botId` names, as another device may be told of them: only the ones in the bot's files
 * folder (`folder`), each described through `describeBotFile` at the place that device reads it from, so what it is
 * told is what it would read, and only once that read is done. Any other file is not described for it at all.
 */
export function devicePictureFiles(folder: string, botId: string, infos: PictureInfos): PictureFiles {
  return {
    file: async (path) => {
      const ref = botFileRef(path, botId)
      return ref ? describeBotFile(folder, ref, infos) : undefined
    },
    // Never from memory alone: a file described before may have become a link out since, and only a checked read can
    // say. A picture not described in time goes without, in the fixed box its window keeps for it.
    known: () => undefined
  }
}

/** Another device is told of no file at all (a source that can't say where the bot's files are). */
export const NO_PICTURE_FILES: PictureFiles = { file: async () => undefined, known: () => undefined }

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
    if (size > (ask.limit ?? REMOTE_BOT_FILE_BYTES)) throw new NetError('too_large', `${name} is too large to open here. Open it on the computer.`)
    if (offset > size) throw new NetError('bad_request')
    const head = Buffer.alloc(Math.min(SVG_SNIFF_BYTES, size))
    if (head.length) await handle.read(head, 0, head.length, 0)
    if (looksLikeSvg(head, head.length === size)) svgRefused()
    const image = sniffImage(head)
    // A name that says picture on bytes that are not one is no picture.
    const named = remoteFileType(name)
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
      mime: image ?? (named.image ? 'application/octet-stream' : named.mime),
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

/**
 * One folder of a bot's files folder (`folder`) for another device: `ref` is its place there ('' for the folder itself).
 * Held as `openBotFile` holds a file: the place is plain (`isBotFolderRef`), and the folder it reaches after links are
 * followed must be the files folder or inside it. That folder is then read through a handle to it, not by its name again
 * (Linux), or read by name and checked again to be the same folder at the same place (macOS, Windows), so one swapped in
 * meanwhile tells nothing. Only plain files and folders are named, each at a full place `isBotFileRef` takes: a link is
 * never named, wherever it leads, and a file with other names (a hard link, which may be a file outside) is left out,
 * size and all, as the reader refuses it. An SVG or a file over the read limit is named, and opening it says why it
 * can't be shown. Folders first, then by name; at most `BOT_FOLDER_MAX_ENTRIES` and `BOT_FOLDER_MAX_NAME_BYTES` of
 * names, else `more`. A bot that has no files folder yet has an empty one.
 */
export async function listBotFolder(folder: string, ref: string): Promise<BotFolderListing> {
  if (!isBotFolderRef(ref)) return folderGone()
  let root: string
  try {
    root = await realpath(folder)
  } catch {
    if (ref === '') return { entries: [] }
    return folderGone()
  }
  let dir = root
  if (ref) {
    try {
      dir = await realpath(join(root, ...ref.split('/')))
    } catch {
      return folderGone()
    }
    if (!strictlyInside(root, dir)) return folderGone()
  }
  // The folder is read through a handle to the one checked, never by its name again, where the system lets it be named
  // by that handle (`/proc/self/fd` on Linux): a folder or link swapped in after the check is not what is read. Elsewhere
  // it is read by name and checked again afterwards to be the same folder at the same place.
  // Windows opens no folder as a file: it is read by name there, and checked again below.
  let handle: FileHandle | undefined
  let opened
  try {
    if (process.platform !== 'win32') {
      handle = await open(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
      opened = await handle.stat({ bigint: true })
    } else opened = await stat(dir, { bigint: true })
  } catch {
    await handle?.close().catch(() => undefined)
    return folderGone()
  }
  try {
    if (!opened.isDirectory()) return folderGone()
    let base = dir
    if (handle) {
      const byHandle = `/proc/self/fd/${handle.fd}`
      let named: string | undefined
      try {
        named = await readlink(byHandle)
      } catch {
        // No `/proc` (macOS): read by name, checked again below.
      }
      // The folder opened is not the one checked (swapped in between): nothing of it is told.
      if (named !== undefined && named !== dir) return folderGone()
      if (named !== undefined) base = byHandle
    }
    let names: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>
    try {
      names = await readdir(base, { withFileTypes: true })
    } catch {
      return folderGone()
    }
    const entries: BotFolderEntry[] = []
    for (const item of names) {
      // Its full place must still be one a device can name (`MAX_BOT_FILE_PATH`), or it could not be opened.
      if (!isBotFileRef(item.name) || item.name.includes('/') || !isBotFileRef(ref ? `${ref}/${item.name}` : item.name)) continue
      // A link is never named, wherever it leads: only what is itself a file or folder here.
      if (!item.isFile() && !item.isDirectory()) continue
      let info
      try {
        info = await lstat(join(base, item.name))
      } catch {
        continue
      }
      if (info.isDirectory()) entries.push({ name: item.name, kind: 'directory' })
      // A file with other names may be the same file as one outside the folder: the reader refuses it, and nothing of it
      // (not even its size) is told.
      else if (info.isFile() && info.nlink === 1) entries.push({ name: item.name, kind: 'file', size: info.size })
    }
    if (base === dir) {
      // Read by name: still the folder that was opened, at the place that was checked.
      try {
        const now = await stat(dir, { bigint: true })
        const at = ref ? await realpath(join(root, ...ref.split('/'))) : await realpath(folder)
        if (now.dev !== opened.dev || now.ino !== opened.ino || at !== dir) return folderGone()
      } catch {
        return folderGone()
      }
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
  } finally {
    await handle?.close().catch(() => undefined)
  }
}
