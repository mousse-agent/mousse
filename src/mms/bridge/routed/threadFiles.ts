import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { NetError } from '../../../shared/net'
import { formatAttachedFilesMarker, type AttachedFileEntry } from '../../../shared/attachedFilesMarker'
import { attachmentFileName } from '../../../shared/bots/personal/attachments'
import {
  THREAD_ATTACHMENTS_FOLDER,
  THREAD_ATTACHMENTS_KEEP_MS,
  THREAD_ATTACHMENTS_THREAD,
  THREAD_FILES_MAX,
  THREAD_FILES_MAX_BYTES,
  THREAD_FILE_NAME_MAX,
  THREAD_FILE_TYPES,
  threadFileExtension,
  type ThreadFileKind
} from '../../../shared/bridge/threadFiles'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { looksLikeSvg, readBotFilePage, type BotFilePage } from '../remote/botFiles'

/** `<temp>/mousse-attachments`, where every thread's attached files are kept. */
export function threadAttachmentsRoot(temp = tmpdir()): string {
  return join(temp, THREAD_ATTACHMENTS_FOLDER)
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

const refused = (code: string, message: string, details?: Record<string, unknown>): DomainRpcError =>
  new DomainRpcError(code, message, details)

/** Whether `bytes` are text: UTF-16 with a byte-order mark, or UTF-8 with no zero byte. */
function isText(bytes: Buffer): boolean {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return bytes.length % 2 === 0
  if (bytes.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

/** Whether a file's bytes are what its extension says (`ThreadFileKind`). */
export function bytesMatchKind(kind: ThreadFileKind, bytes: Buffer): boolean {
  const starts = (hex: string, at = 0) => bytes.length >= at + hex.length / 2 && bytes.subarray(at, at + hex.length / 2).equals(Buffer.from(hex, 'hex'))
  switch (kind) {
    case 'pdf':
      // The format lets a little come before the header.
      return bytes.subarray(0, 1024).includes('%PDF-')
    case 'zip':
      return starts('504b0304') || starts('504b0506')
    case 'ole':
      return starts('d0cf11e0a1b11ae1')
    case 'rtf':
      return bytes.subarray(0, 5).toString('latin1') === '{\\rtf'
    case 'gzip':
      return starts('1f8b')
    case '7z':
      return starts('377abcaf271c')
    case 'tar':
      return bytes.length >= 512 && bytes.subarray(257, 262).toString('latin1') === 'ustar'
    case 'text':
      return isText(bytes) && !looksLikeSvg(bytes, true)
    case 'mp4':
      return startsWithBox(bytes, ['ftyp'])
    case 'mov':
      // Newer QuickTime files start like MP4; older ones with their movie, media data or padding atom.
      return startsWithBox(bytes, ['ftyp', 'moov', 'mdat', 'wide'])
    case 'webm':
      // The EBML header, whose document type says WebM (not another Matroska file).
      return starts('1a45dfa3') && bytes.subarray(4, 64).includes('webm')
    case 'ogg':
      return bytes.subarray(0, 4).toString('latin1') === 'OggS'
  }
}

/**
 * Whether `bytes` start with an ISO base media / QuickTime box of one of `types` that fits in the file: a 32-bit
 * big-endian size of at least its 8-byte header, 1 for a 64-bit size after the type, or 0 for "to the end".
 */
function startsWithBox(bytes: Buffer, types: readonly string[]): boolean {
  if (bytes.length < 8 || !types.includes(bytes.subarray(4, 8).toString('latin1'))) return false
  const size = bytes.readUInt32BE(0)
  if (size === 0) return true
  if (size === 1) return bytes.length >= 16 && bytes.readBigUInt64BE(8) >= 16n && bytes.readBigUInt64BE(8) <= BigInt(bytes.length)
  return size >= 8 && size <= bytes.length
}

/** One file of a message as a device sent it, checked: its safe name and its bytes. */
export interface CheckedThreadFile {
  name: string
  bytes: Buffer
}

/**
 * The files of a routed send (`files`) checked, before anything is written: 1 to `THREAD_FILES_MAX` of them, each
 * `{ name, data }` with a name and base64 bytes, all together at most `THREAD_FILES_MAX_BYTES`, each of a type on
 * `THREAD_FILE_TYPES` by its name and holding what that type holds by its first bytes. Refusals are certain: nothing
 * has been kept when one is thrown.
 */
export function checkThreadFiles(value: unknown): CheckedThreadFile[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > THREAD_FILES_MAX)
    throw refused('invalid_params', `A message carries 1 to ${THREAD_FILES_MAX} files.`)
  const files: CheckedThreadFile[] = []
  let total = 0
  for (const file of value) {
    if (
      !file ||
      typeof file !== 'object' ||
      Array.isArray(file) ||
      Object.keys(file).sort().join() !== 'data,name' ||
      typeof file.name !== 'string' ||
      !file.name.trim() ||
      file.name.length > THREAD_FILE_NAME_MAX ||
      typeof file.data !== 'string' ||
      file.data.length % 4 !== 0 ||
      !BASE64.test(file.data)
    )
      throw refused('invalid_params', 'Each file is { name, data } with its bytes as base64.')
    // Counted from the base64 before any of it is decoded.
    total += (file.data.length / 4) * 3 - (file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0)
    if (total > THREAD_FILES_MAX_BYTES)
      throw refused('file_too_large', `The files of one message may be ${THREAD_FILES_MAX_BYTES / 1024 / 1024} MB together.`, { file: file.name })
    const name = attachmentFileName(file.name)
    const kind = THREAD_FILE_TYPES[threadFileExtension(name)]
    if (!kind) throw refused('file_unsupported', `${name} is not a type a thread takes from another device.`, { file: name })
    const bytes = Buffer.from(file.data, 'base64')
    if (!bytes.length) throw refused('file_unsupported', `${name} is empty.`, { file: name })
    if (!bytesMatchKind(kind, bytes)) throw refused('file_unsupported', `${name} doesn't hold what its name says.`, { file: name })
    files.push({ name, bytes })
  }
  return files
}

/** Removes thread folders in `root` untouched longer than `THREAD_ATTACHMENTS_KEEP_MS`, as a paste here does. */
async function sweep(root: string, now: number): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(root, entry)
    try {
      if (now - (await stat(path)).mtimeMs > THREAD_ATTACHMENTS_KEEP_MS) await rm(path, { recursive: true, force: true })
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

/** The files a message brought, written; `discard` removes them again when the message is refused. */
export interface KeptThreadFiles {
  entries: AttachedFileEntry[]
  discard(): Promise<void>
}

/**
 * Writes checked files to the thread's attachment folder (`<root>/<threadId>`), each under a new name of its own
 * (`<unique>-<name>`, never over another file), readable by this user only. Nothing is opened or run.
 */
export async function keepThreadFiles(
  threadId: string,
  files: readonly CheckedThreadFile[],
  options: { root?: string; now?: number } = {}
): Promise<KeptThreadFiles> {
  if (!THREAD_ATTACHMENTS_THREAD.test(threadId)) throw refused('invalid_params', 'That thread takes no files.')
  const root = options.root ?? threadAttachmentsRoot()
  await sweep(root, options.now ?? Date.now())
  const folder = join(root, threadId)
  const written: string[] = []
  const discard = async () => {
    await Promise.all(written.map((path) => rm(path, { force: true }).catch(() => undefined)))
  }
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    // A link put where the folder goes would send the files elsewhere.
    if (!(await lstat(folder)).isDirectory()) throw new Error('not a folder')
    const entries: AttachedFileEntry[] = []
    for (const file of files) {
      const path = join(folder, `${randomUUID().slice(0, 8)}-${file.name}`)
      await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600 })
      written.push(path)
      entries.push({ name: file.name, path })
    }
    return { entries, discard }
  } catch (error) {
    await discard()
    if (error instanceof DomainRpcError) throw error
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    throw refused('file_unavailable', code === 'ENOSPC' || code === 'EDQUOT' ? 'The computer has no room for these files.' : 'The computer could not keep these files.')
  }
}

/** A message's text with the marker that names its files, as the composer here writes it. */
export function withAttachedFiles(content: string, entries: readonly AttachedFileEntry[]): string {
  return [content.trim(), formatAttachedFilesMarker(entries)].filter(Boolean).join('\n\n')
}

/** The name a kept file was given (`<unique>-<name>`), without its unique start. */
const shownName = (stored: string): string => stored.replace(/^[0-9a-f]{8}-/, '')

/**
 * A page of a file in the thread's attachment folder, for another device: only a file directly in
 * `<root>/<threadId>` (a file pasted into the thread here, or one a device sent with a message), reached by its real
 * path, never through a link, never SVG, at most `REMOTE_BOT_FILE_BYTES`, in pages of `REMOTE_BOT_FILE_PAGE_BYTES`.
 */
export async function readThreadFilePage(threadId: string, path: string, offset = 0, root = threadAttachmentsRoot()): Promise<BotFilePage> {
  const missing = () => refused('file_not_found', 'That file is no longer on the computer.')
  if (!THREAD_ATTACHMENTS_THREAD.test(threadId) || !isAbsolute(path)) throw missing()
  const folder = join(root, threadId)
  let same: boolean
  try {
    same = (await realpath(dirname(path))) === (await realpath(folder))
  } catch {
    throw missing()
  }
  if (!same) throw missing()
  try {
    const page = await readBotFilePage(folder, basename(path), offset)
    return { ...page, name: shownName(page.name) }
  } catch (error) {
    if (!(error instanceof NetError)) throw error
    if (error.code === 'stream_unknown') throw missing()
    if (error.code === 'too_large') throw refused('file_too_large', error.message)
    if (error.code === 'bad_request') throw refused('invalid_params', 'offset is outside the file.')
    throw refused('file_refused', error.message)
  }
}
