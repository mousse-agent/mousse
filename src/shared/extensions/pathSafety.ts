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

/** SHA-256 round constants (first 32 bits of the fractional parts of the cube roots of the first 64 primes). */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

/**
 * Lower-case hex SHA-256 of a string's UTF-8 bytes. Pure JS: `src/shared/` stays browser-safe (no `node:crypto`), and
 * session paths only need a few short hashes, so speed does not matter.
 */
export function sha256HexOfString(value: string): string {
  const bytes = new TextEncoder().encode(value)
  const bitLength = bytes.length * 8
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000))
  view.setUint32(padded.length - 4, bitLength >>> 0)
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!]
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i]! + w[i]!) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('')
}

const SESSION_SCOPE_KINDS: readonly ExtensionPanelScope[] = ['thread', 'bot', 'profile']
/** Sanity cap on an id (UTF-8 bytes) in a session path. Hashing keeps components short whatever the id length. */
const SESSION_ID_MAX_BYTES = 1024
/** Hex characters kept of each id hash (96 bits): short on Windows paths, collisions out of reach. */
const SESSION_HASH_HEX = 24

/**
 * The three path components of a panel session's snapshot file under `extensions/sessions/`:
 * `[ext-<24hex>, <24hex>, <scopeKind>-<24hex>.json]`, each hex a truncated SHA-256 of a domain-tagged id. Components
 * have a fixed short length (any valid extension id, up to 128 characters, fits Windows `MAX_PATH` budgets), differ
 * only in lower-case hex (case-insensitive volumes cannot merge two sessions) and never contain `:` or a reserved
 * name. Join them with the platform's path separator. Throws on an empty or absurdly long id or an unknown scope kind.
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
    return sha256HexOfString(`${label}\0${value}`).slice(0, SESSION_HASH_HEX)
  }
  return [`ext-${encode('extension id', extensionId)}`, encode('panel id', panelId), `${scopeKind}-${encode('scope id', scopeId)}.json`]
}
