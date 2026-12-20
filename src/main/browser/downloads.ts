import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'

/** Maximum safe filename length (UTF-16 code units). */
const MAX_FILENAME_CHARS = 180
const MAX_COLLISION_ATTEMPTS = 1000
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

/**
 * Turns an untrusted browser download filename into a safe single path segment.
 * Never returns empty, `.`, `..`, dotfiles, separators, control chars, or Windows reserved names.
 */
export function safeDownloadFilename(raw: string): string {
  const leaf = String(raw ?? '')
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() ?? ''
  // Remove control chars, NUL, and characters forbidden on Windows/POSIX filesystems.
  const cleaned = Array.from(leaf)
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f && !'<>:"/\\|?*'.includes(ch))
    .join('')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download'
  const guarded = WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned
  if (guarded.length <= MAX_FILENAME_CHARS) return guarded
  const ext = extname(guarded)
  const safeExt = ext.length < MAX_FILENAME_CHARS / 2 ? ext : ''
  const stem = guarded.slice(0, MAX_FILENAME_CHARS - safeExt.length).replace(/[. ]+$/, '')
  return (stem || 'download') + safeExt
}

/** Validates and ensures a tab's download folder exists as a real non-symlink directory. */
export function ensureDownloadDir(dir: string): string | null {
  if (!dir || dir.includes('\0') || !isAbsolute(dir)) return null
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    return realpathSync(dir)
  } catch {
    return null
  }
}

function insideDir(dir: string, candidate: string): boolean {
  const rel = relative(dir, candidate)
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
}

/** Picks a non-colliding file path strictly inside `realDir`. */
export function pickDownloadPath(realDir: string, rawFilename: string): string {
  const safe = safeDownloadFilename(rawFilename)
  const first = resolve(join(realDir, safe))
  if (insideDir(realDir, first) && !existsSync(first)) return first
  const ext = extname(safe)
  const stem = ext ? safe.slice(0, -ext.length) : safe
  for (let i = 1; i <= MAX_COLLISION_ATTEMPTS; i++) {
    const suffix = ` (${i})`
    const maxStem = Math.max(1, MAX_FILENAME_CHARS - ext.length - suffix.length)
    const candidate = resolve(join(realDir, `${stem.slice(0, maxStem)}${suffix}${ext}`))
    if (insideDir(realDir, candidate) && !existsSync(candidate)) return candidate
  }
  const fallback = resolve(join(realDir, `${stem.slice(0, 64)}-${randomUUID().slice(0, 8)}${ext}`))
  return insideDir(realDir, fallback) ? fallback : resolve(join(realDir, `download-${randomUUID()}`))
}
