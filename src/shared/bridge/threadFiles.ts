/**
 * Files another of the user's devices (a paired phone or computer) sends with a message to a thread here: documents,
 * text, code, data and archives, beside the images a message already carries. They go up as the routed send's `files`
 * value (`orchestrator.send` version 11, `queue.enqueue` version 4), staged like images when large, and are written to
 * the thread's attachment folder, where a file pasted into the thread's composer is kept too. The message then names
 * each one by its path in an `[Attached files: …]` marker (`attachedFilesMarker.ts`), as a file attached here does, so
 * the thread's agent reads it the same way. No Node imports: `net.info` and the phone spec read these too.
 */

/** The key of a routed send that carries files. */
export const ROUTED_FILES_KEY = 'files'
/** The row versions that added `files`. */
export const ROUTED_FILES_SINCE = { 'orchestrator.send': 11, 'queue.enqueue': 4 } as const

/** Files in one message. */
export const THREAD_FILES_MAX = 10
/**
 * Bytes of all of one message's files together (before base64). As base64 in the JSON of one staged value they stay
 * under what one staged value holds (`ROUTED_STAGE_ITEM_BYTES`, 25 MiB).
 */
export const THREAD_FILES_MAX_BYTES = 18 * 1024 * 1024
/** The longest file name a device may give. */
export const THREAD_FILE_NAME_MAX = 255

/** Where a thread's attached files are kept: `<temp>/mousse-attachments/<threadId>/<unique>-<name>`. */
export const THREAD_ATTACHMENTS_FOLDER = 'mousse-attachments'
/** A thread's attachment folder untouched this long is removed: a week after its last file. */
export const THREAD_ATTACHMENTS_KEEP_MS = 7 * 24 * 60 * 60 * 1000
/** A thread id as a folder name: nothing that leaves the folder. */
export const THREAD_ATTACHMENTS_THREAD = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Whether `path`, as a message names it, is a file directly in the attachment folder of thread `threadId` (its id on its
 * own computer): `<…>/mousse-attachments/<threadId>/<file>`, absolute (a drive, a network share or a POSIX root). By its words
 * only; the thread's computer checks the real path before it reads anything (`thread.attachedFile`).
 */
export function isThreadAttachmentPath(threadId: string, path: string): boolean {
  const value = path.trim()
  // A drive (`C:\`), a network share (`\\server\share\`) or a POSIX root; nothing relative.
  const absolute = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+\\[^\\/]+\\/.test(value) || (value.startsWith('/') && !value.startsWith('//'))
  if (!THREAD_ATTACHMENTS_THREAD.test(threadId) || !absolute) return false
  const parts = value.split(/[\\/]+/)
  if (parts.length < 4) return false
  const [folder, thread, file] = parts.slice(-3)
  return folder === THREAD_ATTACHMENTS_FOLDER && thread === threadId && !!file && file !== '.' && file !== '..'
}

/**
 * What a file's first bytes must be for its extension: a PDF, a ZIP container (Office Open XML, OpenDocument, EPUB,
 * ZIP), an OLE container (older Office), RTF, gzip, 7-Zip, tar, or text (UTF-8 or UTF-16 with a byte-order mark, no
 * zero bytes, never SVG).
 */
export type ThreadFileKind = 'pdf' | 'zip' | 'ole' | 'rtf' | 'gzip' | '7z' | 'tar' | 'text'

const kinds = (kind: ThreadFileKind, extensions: string): Record<string, ThreadFileKind> =>
  Object.fromEntries(extensions.split(' ').map((extension) => [extension, kind]))

/**
 * The extensions a device may send, and what each must hold. Programs, installers, disk images, shortcuts, macro-enabled
 * Office files, script-host files Windows runs on a double-click, and SVG are not on it.
 */
export const THREAD_FILE_TYPES: Readonly<Record<string, ThreadFileKind>> = {
  ...kinds('pdf', 'pdf'),
  ...kinds('zip', 'docx xlsx pptx odt ods odp odg epub zip'),
  ...kinds('ole', 'doc xls ppt msg'),
  ...kinds('rtf', 'rtf'),
  ...kinds('gzip', 'gz tgz'),
  ...kinds('7z', '7z'),
  ...kinds('tar', 'tar'),
  ...kinds(
    'text',
    [
      // Text and documents as text
      'txt text md markdown mdx rst adoc org tex bib log',
      // Data
      'csv tsv json jsonl ndjson geojson xml yaml yml toml ini cfg conf env properties sql ics vcf srt vtt ipynb',
      // Web
      'html htm css scss sass less',
      // Code
      'js mjs cjs jsx ts mts cts tsx vue svelte py pyi rb go rs java kt kts scala swift c h cc cpp cxx hpp hh cs fs m mm',
      'php pl pm lua r dart ex exs erl hs clj elm zig nim jl sh bash zsh fish ps1 psm1 gradle graphql gql proto',
      'diff patch'
    ].join(' ')
  )
}

/** A file name's extension, lower case, or '' when it has none. */
export function threadFileExtension(name: string): string {
  return /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? ''
}

/** What `net.info` tells another device about the files a message to a thread here may carry. */
export interface ThreadFilesInfo {
  v: 1
  /** Files in one message. */
  maxFiles: number
  /** Bytes of all of one message's files together. */
  maxBytes: number
  /** The extensions taken, lower case, without the dot. */
  extensions: string[]
}

export function threadFilesInfo(): ThreadFilesInfo {
  return { v: 1, maxFiles: THREAD_FILES_MAX, maxBytes: THREAD_FILES_MAX_BYTES, extensions: Object.keys(THREAD_FILE_TYPES).sort() }
}
