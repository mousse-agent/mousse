/**
 * Files a model hands the person (`files_attach`, docs/plans/handed-files.md): a record on the reply of the turn that
 * handed them, never words the window has to read a path out of. Browser-safe.
 */

import { MAX_STAGED_FILE_BYTES } from './attachedFilesMarker'
import { asPictureInfo, type PictureInfo } from './pictureInfo'

/** The largest handed file a window of another computer previews; a larger one it only saves (Save as…). */
export const HANDED_FILE_PREVIEW_BYTES = 25 * 1024 * 1024
/**
 * The largest piece of a file over `HANDED_FILE_PREVIEW_BYTES` that `thread.handedFile` reads: such a file is only
 * saved, a piece at a time. A window from before Save as… read in pieces asks for 8 MiB pieces to preview a file
 * whole, so it is still refused one, as it always was.
 */
export const HANDED_FILE_LARGE_PIECE_BYTES = 1024 * 1024

/** What a handed file is, from its first bytes and then its extension: the chip's icon. */
export type HandedFileType = 'image' | 'pdf' | 'text' | 'document' | 'other'

/**
 * A file of a reply as it was when the reply was written: one its agent handed over (`HandedFile`), or a picture the
 * reply shows by its path (`ChatMessage.shownPictures`). `handedFiles/read.ts` reads both.
 */
export interface FileRecord {
  /** What the chip reads: the file's name, or a short label the model gave. */
  name: string
  /** The full path on the computer that ran the turn. */
  path: string
  size: number
  /** With `size`, what tells a later read that the file changed, and so to read the kept copy. */
  modifiedAt: string
  /**
   * Where `path` led when it was handed, every link followed. A later read refuses the path once it leads elsewhere
   * (a link put in its place, or in place of a folder on the way). Absent on records written before it was kept.
   */
  realPath?: string
  /**
   * The copy kept with the thread, as `<hash>/<name>` in its `SHOWN_FILES_FOLDER`. Absent when none was kept: a file in a
   * folder of sign-ins and keys, one over `MAX_STAGED_FILE_BYTES`, or no room on the disk.
   */
  kept?: string
  /** The person's own last save of the file at `path`, through Mousse: read there while it is that version. */
  edited?: { size: number; modifiedAt: string }
}

/**
 * A picture a reply shows by its path (`ChatMessage.shownPictures`), with the size it shows at, so a window gives it its
 * place before a byte of it comes. Absent on records written before it was kept.
 */
export interface ShownPicture extends FileRecord, Partial<Pick<PictureInfo, 'width' | 'height'>> {}

export interface HandedFile extends FileRecord {
  /** `hf_<uuid>`, unique in its thread. */
  id: string
  type: HandedFileType
  caption?: string
}

/** Where in a thread's own folder the copies of files its agent handed over are, one folder per content. */
export const SHOWN_FILES_FOLDER = 'shown-files'
const KEPT = /^[0-9a-f]{8}\/(?!\.{1,2}$)[^\\/\0]+$/
/** Whether `path` is such a copy: it is shown, never edited, so it stays as it was handed over. */
export const isShownFilePath = (path: string): boolean => /[\\/]shown-files[\\/][0-9a-f]{8}[\\/][^\\/]+$/.test(path)

/** What is said of a handed file that is gone: with why, when it was too large for a copy. */
export const handedFileGoneText = (gone: string, size = 0): string => (size > MAX_STAGED_FILE_BYTES ? `${gone} It was too large to keep.` : gone)

/**
 * What a handed file is now, against its record: `ready` to open (where it was while unchanged, else the kept copy, else
 * as it is now), `gone` (none of these: deleted, its worktree removed, or its path now leading to another file), or, to
 * another computer, `unavailable` (in a place that computer may never read, such as a credentials folder, whatever is there).
 */
export type HandedFileState = 'ready' | 'gone' | 'unavailable'

/** A handed file as `thread.handedFileStates` answers it. `path`, for a window of the thread's own computer: what to open. */
export interface HandedFileNow {
  id: string
  state: HandedFileState
  path?: string
  /** With `gone`: its copy was removed to free space (`archivedFiles.ts`). */
  removed?: true
}

/** Files one reply holds. */
export const MAX_HANDED_FILES = 10
export const MAX_HANDED_FILE_NAME_CHARS = 120
export const MAX_HANDED_FILE_CAPTION_CHARS = 120
export const MAX_HANDED_FILE_PATH_CHARS = 4096

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'html', 'htm', 'css', 'svg', 'log',
  'ini', 'cfg', 'conf', 'sql', 'sh', 'ps1', 'bat', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php'
])
const DOCUMENT_EXTENSIONS = new Set(['doc', 'docx', 'odt', 'rtf', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'epub'])

function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/**
 * A file's type from its first bytes (`head`, at least 12 when the file has them) and its name. A picture or a PDF is
 * one only by its bytes, so a renamed file is never shown as one; an SVG is text.
 */
export function handedFileType(name: string, head: Uint8Array): HandedFileType {
  const at = (index: number, ...values: number[]) => values.every((value, offset) => head[index + offset] === value)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) || at(0, 0xff, 0xd8, 0xff)
    || (at(0, 0x47, 0x49, 0x46, 0x38) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61)
    || (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50))) return 'image'
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return 'pdf'
  const extension = extensionOf(name)
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  if (DOCUMENT_EXTENSIONS.has(extension)) return 'document'
  return 'other'
}

const TYPES: readonly HandedFileType[] = ['image', 'pdf', 'text', 'document', 'other']

/** One record as stored, or undefined for anything else (a reply written by an older or damaged store). */
function asFileRecord(value: unknown): FileRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const file = value as Record<string, unknown>
  if (typeof file.name !== 'string' || !file.name || typeof file.path !== 'string' || !file.path) return undefined
  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0 || typeof file.modifiedAt !== 'string') return undefined
  const edited = file.edited as HandedFile['edited'] | null
  return {
    name: file.name, path: file.path, size: file.size, modifiedAt: file.modifiedAt,
    ...(typeof file.realPath === 'string' && file.realPath ? { realPath: file.realPath } : {}),
    ...(typeof file.kept === 'string' && KEPT.test(file.kept) ? { kept: file.kept } : {}),
    ...(typeof edited?.size === 'number' && typeof edited.modifiedAt === 'string' ? { edited: { size: edited.size, modifiedAt: edited.modifiedAt } } : {})
  }
}

function asHandedFile(value: unknown): HandedFile | undefined {
  const record = asFileRecord(value)
  const file = value as Record<string, unknown>
  if (!record || typeof file.id !== 'string') return undefined
  return {
    id: file.id, ...record, type: TYPES.includes(file.type as HandedFileType) ? (file.type as HandedFileType) : 'other',
    ...(typeof file.caption === 'string' && file.caption ? { caption: file.caption } : {})
  }
}

/** The pictures kept with a reply (`ChatMessage.shownPictures`), each well-formed one. */
export const shownPicturesOf = (value: unknown): ShownPicture[] => (Array.isArray(value) ? value.flatMap((item) => {
  const record = asFileRecord(item)
  const size = asPictureInfo(item)
  return record ? [{ ...record, ...(size ? { width: size.width, height: size.height } : {}) }] : []
}) : [])

/** The handed files of a reply as the window shows them: each well-formed one, at most `MAX_HANDED_FILES`. */
export function handedFilesOf(value: unknown): HandedFile[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_HANDED_FILES).flatMap((item) => {
    const file = asHandedFile(item)
    return file ? [file] : []
  })
}
