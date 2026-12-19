import { lstat, readdir, rm, rmdir, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { assertLifecyclePathAsync } from '../lifecycle/ResourceLifecycleStore'
import { walkOwnedContentAsync, type ContentEntry } from '../lifecycle/verifiedDelete'

/**
 * Ignored content in a thread's worktree, as storage cleanup judges it before retiring the worktree.
 *
 * - Rebuildable folders: what a package manager or a build makes again (`node_modules/`, `dist/`, caches). They do not
 *   keep a worktree, and they are neither copied nor restored: they are deleted with the worktree.
 * - Small ignored files (a task note, an `.env`, a scratch folder): copied into a kept copy before the worktree is
 *   retired, which Restore writes back.
 * - Anything larger, or what a copy cannot hold, keeps the worktree.
 */

/**
 * Folder names that count as rebuildable, matched against a folder's own name at any depth. A folder counts only when
 * Git reports the whole folder as ignored (`git ls-files --others --ignored --directory`), so nothing tracked is in it.
 * Kept to dependency folders, build outputs and tool caches; virtual environments and general caches are not listed.
 */
export const REBUILDABLE_FOLDER_NAMES: ReadonlySet<string> = new Set([
  // Dependencies
  'node_modules', 'bower_components', '.pnpm-store',
  // Build outputs
  'out', 'dist', 'build', 'target', '.next', '.nuxt', '.svelte-kit', '.angular', '.vite', '.parcel-cache', '.turbo',
  '.gradle', '.kotlin',
  // Test and tool caches
  'coverage', '.nyc_output', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'
])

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

/** Whether an entry of the listing is a rebuildable folder. */
export function isRebuildableFolderEntry(entry: string): boolean {
  if (!entry.endsWith('/')) return false
  const name = entry.slice(0, -1).split('/').pop() ?? ''
  return REBUILDABLE_FOLDER_NAMES.has(process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name)
}

/** The rebuildable folders of a listing, relative and without the trailing `/`. */
export function rebuildableFolders(entries: readonly string[]): string[] {
  return entries.filter(isRebuildableFolderEntry).map((entry) => entry.slice(0, -1))
}

/** What a look at ignored entries found: their size, or why a kept copy cannot take them. */
export type IgnoredMeasure = { files: number; bytes: number } | { tooLarge: true; files: number; bytes: number } | { refused: string }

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
    if (files > limits.files || bytes > limits.bytes) return { tooLarge: true, files, bytes }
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

/** A folder laid out as a bare repository (`HEAD`, `objects/`, `refs/`), as Git finds one without a `.git` name. */
function bareRepository(entries: readonly ContentEntry[]): ContentEntry | undefined {
  const kinds = new Map(entries.map((entry) => [entry.path, entry.kind]))
  const at = (folder: string, name: string): string => folder ? `${folder}/${name}` : name
  return entries.find((entry) => entry.kind === 'directory' && kinds.get(at(entry.path, 'HEAD')) === 'file' && kinds.get(at(entry.path, 'objects')) === 'directory' && kinds.get(at(entry.path, 'refs')) === 'directory')
}

/**
 * Deletes the rebuildable `folders` (relative to `root`, from {@link rebuildableFolders}). Links are never followed: a
 * folder that is a link or junction loses only the link, and a link inside a folder only itself. Every folder above one
 * must be a real folder inside `root`. Every folder is checked before any is removed, so a refusal leaves `root` whole:
 * a folder on another drive or mount than `root` is refused, and the verified walk (`walkOwnedContentAsync`) lists the
 * rest without reading any file, refusing to cross onto another drive or mount below it. A repository found in one (a
 * `.git` at any depth, or a folder laid out as a bare repository) is not something a build makes again, and is refused.
 */
export async function removeRebuildableFoldersAsync(root: string, folders: readonly string[]): Promise<void> {
  const rootDevice = (await lstat(root)).dev
  const removals: Array<{ path: string; link: boolean }> = []
  for (const folder of folders) {
    const path = resolve(root, folder)
    await assertLifecyclePathAsync(root, dirname(path))
    let stat
    try { stat = await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (stat.isSymbolicLink()) { removals.push({ path, link: true }); continue }
    if (!stat.isDirectory()) continue
    // The walk compares each entry with the folder it starts at, so that folder is compared with the worktree here.
    if (stat.dev !== rootDevice) throw new Error(`${folder} is on another drive or mount, which is not deleted`)
    const entries = await walkOwnedContentAsync(path, false, { digests: false, otherLinks: true, limits: { entries: Infinity, fileBytes: Infinity, bytes: Infinity } })
    const repository = entries.find((entry) => entry.path.split('/').includes('.git')) ?? bareRepository(entries)
    if (repository) throw new Error(`${repository.path ? `${folder}/${repository.path}` : folder} is another repository, which cannot be rebuilt`)
    removals.push({ path, link: false })
  }
  for (const { path, link } of removals) {
    if (!link) { await rm(path, { recursive: true, force: true, maxRetries: 3 }); continue }
    // A junction or a link to a folder is removed as a folder on Windows; the folder it names is left alone.
    try { await unlink(path) } catch (error) { if (!['EPERM', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; await rmdir(path) }
  }
}
