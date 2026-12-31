import { join } from 'node:path'
import { plainFsPromises } from '../data/plainFs'

const { lstat, readdir } = plainFsPromises

/**
 * Ignored content in a thread's worktree, as storage cleanup judges it before retiring the worktree.
 *
 * - Small ignored files (a task note, an `.env`, a scratch folder): copied into a kept copy before the worktree is
 *   retired, which Restore writes back.
 * - Anything larger, or what a copy cannot hold, keeps the worktree.
 */

/** How much ignored content a kept copy takes before a worktree is retired; more keeps the worktree. Lowered by tests. */
export const IGNORED_COPY_LIMITS = { bytes: 16 * 1024 * 1024, files: 1_000 }

/** The arguments that list ignored entries, a wholly ignored folder as one entry ending in `/`. */
export const IGNORED_LISTING_ARGS: readonly string[] = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']

/**
 * The entries of an {@link IGNORED_LISTING_ARGS} listing. Git 2.53 can emit a directory entry alongside its ignored
 * descendants when the directory itself is not ignored (for example `build/\0build/.env\0` when only `.env` is ignored),
 * so directory entries that have any descendant entry in the same listing are dropped in favor of their children.
 */
export function parseIgnoredListing(stdout: string): string[] {
  const entries = stdout.split('\0').filter(Boolean)
  const parents = new Set<string>()
  for (const entry of entries) {
    const limit = entry.endsWith('/') ? entry.length - 1 : entry.length
    for (let slash = entry.indexOf('/'); slash >= 0 && slash < limit; slash = entry.indexOf('/', slash + 1)) {
      parents.add(entry.slice(0, slash + 1))
    }
  }
  return parents.size ? entries.filter((entry) => !entry.endsWith('/') || !parents.has(entry)) : entries
}

/** What a look at ignored entries found: their size, or why a kept copy cannot take them (`at`: the file that was too much). */
export type IgnoredMeasure = { files: number; bytes: number } | { tooLarge: true; at: string; files: number; bytes: number } | { refused: string }

/**
 * Counts the files and bytes under the ignored `entries` of `root` from `lstat`, without reading any file, and stops as
 * soon as they pass `limits`. A link counts as a file (a copy holds its target). What a copy cannot hold is refused: a
 * repository of its own, a file with other hard links, a socket or device.
 */
export async function measureIgnoredAsync(root: string, entries: readonly string[], limits = IGNORED_COPY_LIMITS): Promise<IgnoredMeasure> {
  let files = 0, bytes = 0
  const stack = entries.map((entry) => entry.replace(/\/$/, ''))
  while (stack.length) {
    const rel = stack.pop()!
    const stat = await lstat(join(root, rel))
    if (stat.isDirectory()) {
      for (const name of await readdir(join(root, rel))) {
        if (name === '.git') return { refused: `${rel}/ contains another repository` }
        stack.push(`${rel}/${name}`)
      }
      continue
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) return { refused: `${rel} is not a file or a link` }
    if (stat.isFile() && stat.nlink > 1) return { refused: `${rel} has other hard links` }
    files += 1; bytes += stat.size
    if (files > limits.files || bytes > limits.bytes) return { tooLarge: true, at: rel, files, bytes }
  }
  return { files, bytes }
}

/** A size in the units a person reads: `12 KB`, `57 MB`. */
export function sizeText(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB']
  let value = bytes, unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return unit === 0 ? `${bytes} bytes` : `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`
}
