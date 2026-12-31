import type { BigIntStats, Stats } from 'node:fs'
import { join, resolve } from 'node:path'
import { plainFsPromises } from '../data/plainFs'

const { lstat, readdir } = plainFsPromises

export interface MeasureOptions {
  /**
   * `reclaim` counts only what removing the tree frees: a file with a hard link outside the tree frees nothing, and one
   * whose every link was met in it frees its space once. `linked` has the files whose other links were not met.
   * `usage` counts every file once per `dev:ino` across the shared `seen` set, so shared files are not doubled.
   * Both count the space the folders take themselves.
   */
  mode: 'reclaim' | 'usage'
  budgetMs: number
  /** Stop after looking at this many entries (files and folders). Bounds a walk whose clock cannot be trusted. */
  maxEntries?: number
  /** Ends the walk at the next entry. Used to let a move or removal go first and to stop at shutdown. */
  signal?: AbortSignal
  /** Hard-linked files already counted (usage mode). Only multi-link inodes are recorded. */
  seen?: Pick<Set<string>, 'has' | 'add'> & { delete?(key: string): boolean }
  /**
   * Hard-linked files with links not met yet, by file id (reclaim mode). Trees on one drive that go together are measured
   * with the same map: a file linked between them frees its space.
   */
  linked?: Map<number | bigint, LinkedFile>
  /** Folders to leave out, as `skipKey` values: another root measures them. */
  skip?: ReadonlySet<string>
  /** Leave out the space the folders take themselves, to compare with a size that knows only files (Git's). */
  filesOnly?: true
  /** Test seams. */
  platform?: NodeJS.Platform
  now?: () => number
  fs?: { lstat: typeof lstat; readdir: (path: string) => Promise<string[]> }
}

/** A hard-linked file: how many names it has, how many of them were met, and one of those. */
export interface LinkedFile { links: number; names: number; bytes: number; path: string }

export interface Measurement {
  bytes: number
  files: number
  /** Entries looked at (files and folders), whether or not they counted. */
  entries: number
  /** Windows reports logical size, which can differ from the space the files occupy. */
  estimated: boolean
  /** The walk ended early, so `bytes` is a lower bound of what the tree holds. */
  partial: boolean
  /** Entries that exist but could not be read (permissions, a lock, an over-long path) or whose folder was replaced during the walk. They make the figure a lower bound too. */
  unreadable: number
  /** Why the walk ended early on purpose: the time or entry budget, or the signal. Absent for a walk that finished or only met unreadable entries. */
  stopped?: 'time' | 'entries' | 'aborted'
}

/** The form a path takes in `MeasureOptions.skip`: absolute, and case-folded where the file system ignores case. */
export function skipKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const absolute = resolve(path)
  return platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Hard-linked files `reclaim` follows at once. Past it, one more counts as linked from outside, so the figure is only lower. */
const LINKED_FILES_MAX = 500_000

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code
const identity = (stat: Pick<BigIntStats, 'dev' | 'ino'>): string => `${stat.dev}:${stat.ino}`

/**
 * Sizes a tree with `lstat` only. Links and junctions are not followed, and a directory on another
 * device is skipped. POSIX counts allocated blocks: a sparse file counts what it occupies, a folder its
 * own listing, a link the block a long target takes. Windows counts files' logical size and says so. It
 * yields between directories and stops at the time or entry budget, or when the signal fires, instead
 * of running long.
 *
 * Nothing is opened, so a file another process has locked is still sized. An entry that disappears
 * during the walk (a cleanup removing it) is skipped without comment; one that cannot be read for
 * another reason is counted in `unreadable`. Long Windows paths work because Node addresses
 * absolute paths in the extended form.
 *
 * A folder is trusted only while it stays the same folder: its identity (device and 64-bit file id) is
 * read before it is listed and again after its entries were sized. If it was replaced in between, for
 * example by a junction, nothing it contributed is kept and it is counted as unreadable. Hard-link
 * identities use the 64-bit file id, which a plain number cannot hold on Windows.
 */
export async function measureTree(root: string, options: MeasureOptions): Promise<Measurement> {
  const now = options.now ?? Date.now
  const platform = options.platform ?? process.platform
  const windows = platform === 'win32'
  const seen = options.seen ?? new Set<string>()
  const ops = options.fs ?? { lstat, readdir: (path: string) => readdir(path) }
  const started = now()
  const result: Measurement = { bytes: 0, files: 0, entries: 0, estimated: false, partial: false, unreadable: 0 }
  const overBudget = (): boolean => now() - started >= options.budgetMs
  const stop = (reason: 'time' | 'entries' | 'aborted'): void => { result.partial = true; result.stopped ??= reason }
  const fail = (error: unknown): void => {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return
    result.unreadable += 1
    result.partial = true
  }
  const bigLstat = (path: string): Promise<BigIntStats> => ops.lstat(path, { bigint: true }) as Promise<BigIntStats>

  /** What one folder adds; kept apart until the folder is confirmed unchanged. `linked`: hard-linked files met in it (reclaim mode). */
  interface Local { bytes: number; files: number; estimated: boolean; added: string[]; linked: Array<{ id: number | bigint; links: number; bytes: number; path: string }> }
  const start = (bytes = 0): Local => ({ bytes, files: 0, estimated: false, added: [], linked: [] })
  const linked: NonNullable<MeasureOptions['linked']> = options.linked ?? new Map()
  const count = async (stat: Stats, path: string, into: Local): Promise<void> => {
    if (!stat.isFile()) return
    const bytes = windows ? stat.size : (stat.blocks ?? Math.ceil(stat.size / 512)) * 512
    if (windows) into.estimated = true
    if (stat.nlink > 1) {
      // Asked again only when a plain number cannot hold the file id.
      const id = Number.isSafeInteger(stat.ino) ? stat.ino : await bigLstat(path).then(({ ino }) => ino, () => stat.ino)
      if (options.mode === 'reclaim') { into.linked.push({ id, links: stat.nlink, bytes, path }); return }
      const key = `${stat.dev}:${id}`
      if (seen.has(key)) return
      seen.add(key)
      into.added.push(key)
    }
    into.files += 1
    into.bytes += bytes
  }
  const commit = (local: Local): void => {
    result.bytes += local.bytes
    result.files += local.files
    if (local.estimated) result.estimated = true
    for (const { id, links, bytes, path } of local.linked) {
      const known = linked.get(id)
      const names = (known?.names ?? 0) + 1
      if (names < links) {
        if (known) known.names = names
        else if (linked.size < LINKED_FILES_MAX) linked.set(id, { links, names, bytes, path })
        continue
      }
      linked.delete(id)
      result.bytes += bytes
      result.files += 1
    }
  }

  let rootStat: Stats
  try { rootStat = await ops.lstat(root) } catch (error) { fail(error); return result }
  result.entries += 1
  if (rootStat.isSymbolicLink()) return result
  if (!rootStat.isDirectory()) {
    const local = start()
    await count(rootStat, root, local)
    commit(local)
    return result
  }

  const pending = [root]
  while (pending.length) {
    if (options.signal?.aborted) { stop('aborted'); break }
    if (overBudget()) { stop('time'); break }
    const directory = pending.pop()!
    let before: BigIntStats
    try { before = await bigLstat(directory) } catch (error) { fail(error); continue }
    if (before.isSymbolicLink() || !before.isDirectory()) { result.unreadable += 1; result.partial = true; continue }
    let names: string[]
    try { names = await ops.readdir(directory) } catch (error) { fail(error); continue }
    const local = start(windows || options.filesOnly ? 0 : Number(before.blocks) * 512)
    const subdirectories: string[] = []
    for (let index = 0; index < names.length; index++) {
      if (options.signal?.aborted) { stop('aborted'); break }
      if (index % 256 === 255 && overBudget()) { stop('time'); break }
      if (options.maxEntries !== undefined && result.entries >= options.maxEntries) { stop('entries'); break }
      const path = join(directory, names[index])
      if (options.skip?.has(skipKey(path, platform))) continue
      let stat: Stats
      try { stat = await ops.lstat(path) } catch (error) { fail(error); continue }
      result.entries += 1
      if (stat.dev !== rootStat.dev) continue
      if (stat.isSymbolicLink()) { if (!windows) local.bytes += stat.blocks * 512 }
      else if (stat.isDirectory()) subdirectories.push(path)
      else await count(stat, path, local)
    }
    // The folder must still be the one that was approved; otherwise what was read may belong elsewhere.
    let unchanged = false
    try {
      const after = await bigLstat(directory)
      unchanged = !after.isSymbolicLink() && after.isDirectory() && identity(after) === identity(before)
    } catch { /* Gone or unreadable: not confirmed. */ }
    if (unchanged) {
      commit(local)
      pending.push(...subdirectories)
    } else {
      for (const key of local.added) seen.delete?.(key)
      result.unreadable += 1
      result.partial = true
    }
    if (result.stopped) break
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return result
}
