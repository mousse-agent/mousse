/**
 * Path rules for extension packages, applied to every ZIP entry and every file of a sideloaded folder before anything
 * is written, and to package-relative paths a manifest names. The rules are the union of what is unsafe on Windows,
 * macOS and Linux, so a package that passes unpacks the same everywhere. Pure and browser-safe: no Node imports.
 */
import type { ExtensionPanelScope } from './types'

/** Most entries one package may hold. */
export const EXTENSION_ARCHIVE_MAX_ENTRIES = 2000
/** Most uncompressed bytes one package may unpack to. */
export const EXTENSION_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
/** Longest package-relative path, in characters. */
export const EXTENSION_ARCHIVE_MAX_PATH_LENGTH = 1024
/** Longest single path segment, in characters. */
export const EXTENSION_ARCHIVE_MAX_SEGMENT_LENGTH = 255

export type ArchivePathRejection =
  | 'empty'
  | 'too-long'
  | 'nul-byte'
  | 'control-character'
  | 'absolute'
  | 'unc'
  | 'drive-letter'
  | 'alternate-data-stream'
  | 'invalid-character'
  | 'empty-segment'
  | 'dot-segment'
  | 'traversal'
  | 'reserved-device-name'
  | 'trailing-dot-or-space'
  | 'duplicate'
  | 'file-directory-conflict'
  | 'too-many-entries'

export type ArchivePathValidation =
  | {
      ok: true
      /** Forward slashes, no trailing slash. */
      path: string
      /** The raw entry ended in a slash (a ZIP directory entry). */
      isDirectory: boolean
    }
  | { ok: false; reason: ArchivePathRejection; path: string }

/** Windows device names, reserved with or without an extension and in any case. */
const RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'CONIN$',
  'CONOUT$',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
  // Windows also reserves the superscript-digit forms.
  'COM¹',
  'COM²',
  'COM³',
  'LPT¹',
  'LPT²',
  'LPT³'
])

/** Characters Windows refuses in a file name (`:` is reported separately as an alternate data stream). */
const WINDOWS_INVALID_CHARACTERS = /[<>"|?*]/

/** Whether a single path segment is a Windows reserved device name (`nul`, `Com1.txt`, `LPT9.tar.gz`, …). */
export function isWindowsReservedName(segment: string): boolean {
  const stem = segment.split('.')[0]!.replace(/[ ]+$/, '').toUpperCase()
  return RESERVED_DEVICE_NAMES.has(stem)
}

/**
 * Validates one package-relative path. Backslashes count as separators. A single trailing slash marks a directory
 * entry; anything else that would resolve outside the package root, differently on another OS, or to a device is
 * refused.
 */
export function validateArchiveEntryPath(rawPath: string): ArchivePathValidation {
  const reject = (reason: ArchivePathRejection): ArchivePathValidation => ({ ok: false, reason, path: rawPath })
  if (typeof rawPath !== 'string' || rawPath.length === 0) return reject('empty')
  if (rawPath.length > EXTENSION_ARCHIVE_MAX_PATH_LENGTH) return reject('too-long')
  if (rawPath.includes('\0')) return reject('nul-byte')
  if (/[\u0001-\u001f\u007f]/.test(rawPath)) return reject('control-character')
  if (/^[\\/]{2}/.test(rawPath)) return reject('unc')
  if (/^[\\/]/.test(rawPath)) return reject('absolute')
  if (/^[A-Za-z]:/.test(rawPath)) return reject('drive-letter')
  if (rawPath.includes(':')) return reject('alternate-data-stream')
  if (WINDOWS_INVALID_CHARACTERS.test(rawPath)) return reject('invalid-character')

  let path = rawPath.replace(/\\/g, '/')
  const isDirectory = path.endsWith('/')
  if (isDirectory) path = path.slice(0, -1)
  if (path.length === 0) return reject('empty')

  for (const segment of path.split('/')) {
    if (segment.length === 0) return reject('empty-segment')
    if (segment === '..') return reject('traversal')
    if (segment === '.') return reject('dot-segment')
    if (segment.length > EXTENSION_ARCHIVE_MAX_SEGMENT_LENGTH) return reject('too-long')
    if (/[. ]$/.test(segment)) return reject('trailing-dot-or-space')
    if (isWindowsReservedName(segment)) return reject('reserved-device-name')
  }
  return { ok: true, path, isDirectory }
}

export interface ArchiveEntriesValidation {
  ok: boolean
  /** Normalized accepted entries, in input order (empty when `ok` is false). */
  entries: Array<{ path: string; isDirectory: boolean }>
  errors: Array<{ path: string; reason: ArchivePathRejection }>
}

/**
 * The key two paths collide under on any supported filesystem: Unicode NFC (macOS stores NFD) and case-folded
 * (Windows and default macOS volumes ignore case).
 */
function collisionKey(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/**
 * Validates a whole package listing: every path on its own, then case-insensitive duplicates and a file that is also
 * used as a directory (`a` and `a/b`). Duplicate directory entries are tolerated; duplicate files are not.
 */
export function validateArchiveEntries(rawPaths: readonly string[]): ArchiveEntriesValidation {
  const errors: ArchiveEntriesValidation['errors'] = []
  if (rawPaths.length > EXTENSION_ARCHIVE_MAX_ENTRIES) {
    return { ok: false, entries: [], errors: [{ path: '', reason: 'too-many-entries' }] }
  }
  const entries: ArchiveEntriesValidation['entries'] = []
  const kinds = new Map<string, boolean>()
  for (const raw of rawPaths) {
    const result = validateArchiveEntryPath(raw)
    if (!result.ok) {
      errors.push({ path: raw, reason: result.reason })
      continue
    }
    const key = collisionKey(result.path)
    const seenAsDirectory = kinds.get(key)
    if (seenAsDirectory !== undefined) {
      if (seenAsDirectory && result.isDirectory) continue
      errors.push({ path: raw, reason: seenAsDirectory !== result.isDirectory ? 'file-directory-conflict' : 'duplicate' })
      continue
    }
    kinds.set(key, result.isDirectory)
    entries.push({ path: result.path, isDirectory: result.isDirectory })
  }
  // A file's path may not be an ancestor of any other entry.
  for (const entry of entries) {
    const segments = collisionKey(entry.path).split('/')
    for (let depth = 1; depth < segments.length; depth++) {
      const ancestor = segments.slice(0, depth).join('/')
      if (kinds.get(ancestor) === false) errors.push({ path: entry.path, reason: 'file-directory-conflict' })
    }
  }
  return errors.length > 0 ? { ok: false, entries: [], errors } : { ok: true, entries, errors }
}

/** Lower-case hex of a string's UTF-8 bytes: deterministic, reversible, and free of `:`, separators and device names. */
function hexEncode(value: string): string {
  return Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('')
}

const SESSION_SCOPE_KINDS: readonly ExtensionPanelScope[] = ['thread', 'bot', 'profile']
/** Longest id (in UTF-8 bytes) accepted in a session path; hex doubles it, staying under one segment's limit. */
const SESSION_ID_MAX_BYTES = 120

/**
 * The three path components of a panel session's snapshot file under `extensions/sessions/`:
 * `[<extHex>, <panelHex>, <scopeKind>-<scopeIdHex>.json]`. Every id is hex-encoded, so two distinct sessions never map
 * to one file (even on case-insensitive volumes) and no component contains `:` or a reserved name. Join them with the
 * platform's path separator. Throws on an empty or oversized id or an unknown scope kind.
 */
export function safeSessionStoragePath(
  extensionId: string,
  panelId: string,
  scopeKind: ExtensionPanelScope,
  scopeId: string
): [string, string, string] {
  if (!SESSION_SCOPE_KINDS.includes(scopeKind)) throw new Error(`Unknown panel scope kind: ${String(scopeKind)}`)
  const encode = (label: string, value: string): string => {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`Panel session ${label} is empty`)
    if (new TextEncoder().encode(value).length > SESSION_ID_MAX_BYTES) throw new Error(`Panel session ${label} is too long`)
    return hexEncode(value)
  }
  return [encode('extension id', extensionId), encode('panel id', panelId), `${scopeKind}-${encode('scope id', scopeId)}.json`]
}
