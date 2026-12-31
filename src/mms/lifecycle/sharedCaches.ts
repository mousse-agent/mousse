import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { plainFsPromises } from '../data/plainFs'
import type { LinkedFile } from './diskMeasure'

const { lstat } = plainFsPromises

/**
 * Space several worktrees' rebuildable folders hold together, as hard links of the same files (packages copied from one
 * worktree to the next that way, say). Deleting one of them frees none of it, and deleting them all frees it once. A file
 * with a name anywhere else (a package store, a folder Mousse did not make) stays whatever goes, so it counts for nothing.
 *
 * A measurement keeps a few lines per worktree about the files it met with names elsewhere ({@link linkedSets}), and every
 * run compares those of all worktrees ({@link sharedCaches}): one `lstat` for each line, and no folder is read again.
 */

/** Files in one worktree's rebuildable folders that also have names elsewhere. */
export interface LinkedSet {
  /** Which files they are: the same in every worktree that has just these. */
  id: string
  files: number
  /** Their names in this worktree's rebuildable folders, and all their names anywhere, when they were measured. */
  names: number
  links: number
  bytes: number
  /** One of them, from the worktree's top, and its names then: read again to tell how many names came or went since. */
  sample: { path: string; links: number }
}

/** Such files that have no name outside the worktrees that list them: deleting them in the last one frees `bytes`. */
export interface SharedSet { id: string; bytes: number }

/** From this size, the few largest files are a set each ({@link APART}), so one counts though those beside it are shared otherwise. */
const LARGE = 16 * 1024 * 1024
const APART = 4
/** The most sets one worktree keeps. The last holds all that is over, so every file is in one. */
const SETS = 16

/**
 * What the files a measurement of the worktree at `root` met with names left elsewhere are, in at most {@link SETS} sets.
 * Files with equally many names are likely held by the same worktrees, so they are one set, the large ones apart from the
 * small. The split depends only on the files, not on the order they were met in: worktrees that hold the same ones have
 * the same sets.
 */
export function linkedSets(root: string, linked: ReadonlyMap<number | bigint, LinkedFile>): LinkedSet[] {
  type Entry = { id: bigint; file: LinkedFile }
  const larger = (a: Entry, b: Entry): number => b.file.bytes - a.file.bytes || (a.id < b.id ? -1 : 1)
  const large: Entry[] = [], sets = new Map<string, Entry[]>(), apart = new Map<number, number>()
  const add = (key: string, entry: Entry): void => { const set = sets.get(key); if (set) set.push(entry); else sets.set(key, [entry]) }
  for (const [inode, file] of linked) {
    const entry = { id: BigInt(inode), file }
    if (file.bytes >= LARGE) large.push(entry); else add(`small ${file.links}`, entry)
  }
  for (const entry of large.sort(larger)) {
    const { links } = entry.file, before = apart.get(links) ?? 0
    apart.set(links, before + 1)
    add(before < APART ? `file ${entry.id}` : `large ${links}`, entry)
  }
  const bytesOf = (entries: readonly Entry[]): number => entries.reduce((sum, { file }) => sum + file.bytes, 0)
  const kept = [...sets.values()].map((entries) => ({ entries, bytes: bytesOf(entries), first: entries.reduce((a, b) => larger(a, b) < 0 ? a : b) }))
    .sort((a, b) => b.bytes - a.bytes || larger(a.first, b.first))
  if (kept.length > SETS) {
    const over = kept.splice(SETS - 1)
    kept.push({ entries: over.flatMap(({ entries }) => entries), bytes: over.reduce((sum, { bytes }) => sum + bytes, 0), first: over[0]!.first })
  }
  return kept.map(({ entries, bytes, first: { file } }) => ({
    id: createHash('sha256').update(new Uint8Array(BigUint64Array.from(entries, ({ id }) => id).sort().buffer)).digest('base64url').slice(0, 22),
    files: entries.length,
    names: entries.reduce((sum, entry) => sum + entry.file.names, 0),
    links: entries.reduce((sum, entry) => sum + entry.file.links, 0),
    bytes,
    sample: { path: relative(root, file.path).split(sep).join('/'), links: file.links }
  }))
}

/**
 * The sets these worktrees hold with no name anywhere else, for each worktree by its place in `worktrees`. The sample of
 * a set is read now (`read`, a test seam), so another holder of the set that came or went since the measurement counts.
 */
export async function sharedCaches(worktrees: ReadonlyArray<{ root: string; linked: readonly LinkedSet[] }>, read: (path: string) => Promise<BigIntStats> = (path) => lstat(path, { bigint: true })): Promise<SharedSet[][]> {
  const held = new Map<string, { links: number; names: number; bytes: number; by: number[] }>()
  for (const [index, { root, linked }] of worktrees.entries()) {
    const samples = await Promise.all(linked.map(({ sample }) => read(join(root, sample.path)).catch(() => undefined)))
    for (const [at, stat] of samples.entries()) {
      if (!stat?.isFile()) continue
      const { id, files, names, bytes, ...set } = linked[at]!
      // With the drive: two drives have files of the same numbers.
      const key = `${stat.dev}:${stat.ino}:${id}`
      const links = set.links + (Number(stat.nlink) - set.sample.links) * files
      const known = held.get(key)
      if (known) { known.names += names; known.links = Math.max(known.links, links); known.by.push(index) }
      else held.set(key, { links, names, bytes, by: [index] })
    }
  }
  const result: SharedSet[][] = worktrees.map(() => [])
  for (const [id, { links, names, bytes, by }] of held) if (names >= links) for (const index of by) result[index]!.push({ id, bytes })
  return result
}
