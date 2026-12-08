import { createHmac, randomBytes } from 'node:crypto'
import { constants, copyFileSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { atomicWriteFileSync } from '../data/AtomicFs'

/**
 * How Mousse reads and writes a provider's own settings file (Claude Code's `settings.json`,
 * Codex's `config.toml`), whatever its format:
 *
 * - A file that is a symbolic link (a dotfiles checkout) is edited where it points, so the link stays.
 * - An edit names the revision it was made on; a file changed on disk since is refused.
 * - Before the first edit of an existing file, a copy is kept beside it (`.mousse-bak`), never
 *   overwritten afterwards.
 * - The file is replaced atomically and keeps its permission bits; a new file is its owner's only.
 * - Refusals are worded for the person and never carry a value.
 */

export const SETTINGS_BACKUP_SUFFIX = '.mousse-bak'

/** A refusal Mousse words itself: safe to show the person, and never carrying the value. */
export class SettingsFileError extends Error {}

export const MAX_SETTING_VALUE = 4096
const controlChars = /[\u0000-\u001f\u007f]/

export function plainText(what: string) {
  return (value: string): string | undefined => {
    if (!value.trim()) return `${what} can't be empty.`
    if (value.length > MAX_SETTING_VALUE) return `${what} is too long.`
    if (controlChars.test(value)) return `${what} can't contain line breaks or control characters.`
    return undefined
  }
}

export function secretText(what: string) {
  return (value: string): string | undefined => plainText(what)(value) ?? (/\s/.test(value) ? `${what} can't contain spaces.` : undefined)
}

export function urlText(value: string): string | undefined {
  const problem = plainText('The URL')(value)
  if (problem) return problem
  if (/\s/.test(value)) return "The URL can't contain spaces."
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Use an http:// or https:// URL.'
    if (!url.hostname) return 'Enter a full URL, like https://api.example.com.'
  } catch {
    return 'Enter a full URL, like https://api.example.com.'
  }
  return undefined
}

export function choiceText(what: string, options: readonly string[]) {
  return (value: string): string | undefined => (options.includes(value) ? undefined : `${what} must be one of ${options.join(', ')}.`)
}

/** "•••• 1a2b": the last four characters of a long secret, none of a short one. */
export function maskSecret(value: string): string {
  return value.length >= 12 ? `•••• ${value.slice(-4)}` : '••••'
}

/**
 * The file an edit of `path` writes: the file itself, or where it points when it is a symbolic link
 * (replacing the link with a copy would cut it off from its dotfiles). Anything but a regular file
 * (a folder, a device) is refused.
 */
export function settingsWriteTarget(path: string): string {
  const name = basename(path)
  let target = path
  try {
    if (lstatSync(path).isSymbolicLink()) target = realpathSync(path)
  } catch (error) {
    // A missing file is created; a link to a missing file is not followed anywhere.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (target !== path) throw new SettingsFileError(`This ${name} is a link to a file that is not there, so Mousse leaves it alone.`)
      return path
    }
    throw error
  }
  try {
    if (!statSync(target).isFile()) throw new SettingsFileError(`This ${name} is not a file, so Mousse leaves it alone.`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return target
}

// Revisions are keyed per run of the service, so the value sent to a window says nothing about the
// file's contents (it holds secrets) beyond "same as before".
const REVISION_KEY = randomBytes(32)

/** The revision of a file's text ("none" for a missing file): an edit made on another is refused. */
export function settingsRevision(text: string | undefined): string {
  return text === undefined ? 'none' : createHmac('sha256', REVISION_KEY).update(text).digest('hex').slice(0, 24)
}

/** The file's text, or undefined when there is none. */
export function readSettingsText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export interface SettingsWriteDeps {
  writeAtomic?: (path: string, text: string, mode: number) => void
  copyFile?: (from: string, to: string) => void
}

/** The file's permission bits, kept by the rewrite; a new file is readable by its owner only. */
function modeOf(path: string): number {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return 0o600
  }
}

/** The first copy of the file is kept; a copy that is already there (even a racing one) stays. */
function keepFirstCopy(path: string, copy: (from: string, to: string) => void): void {
  try {
    copy(path, `${path}${SETTINGS_BACKUP_SUFFIX}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/**
 * Replaces `target` (from `settingsWriteTarget`) with `next`. `existed` is whether there was a file
 * before: an existing one gets its one-time copy first.
 */
export function writeSettingsText(target: string, next: string, existed: boolean, deps: SettingsWriteDeps = {}): void {
  if (existed) keepFirstCopy(target, deps.copyFile ?? ((from, to) => copyFileSync(from, to, constants.COPYFILE_EXCL)))
  const mode = modeOf(target)
  ;(deps.writeAtomic ?? ((file, contents, fileMode) => atomicWriteFileSync(file, contents, { mode: fileMode })))(target, next, mode)
}
