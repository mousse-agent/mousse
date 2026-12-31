import { createHash } from 'node:crypto'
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

/** Files in one worktree's rebuildable folders that also have names elsewhere, all of them equally many. */
export interface LinkedSet {
  /** Which files they are: the same in every worktree that has just these. */
  id: string
  files: number
  /** Their names in this worktree's rebuildable folders. */
  names: number
  bytes: number
  /** The largest, from the worktree's top: read again to tell how many names each has by now. */
  sample: string
}

/** Such files that have no name outside the worktrees that list them: deleting them in the last one frees `bytes`. */
export interface SharedSet { id: string; bytes: number }

/** A file this large is told apart from all others, so it counts though the files beside it are shared otherwise. */
const LARGE = 16 * 1024 * 1024
/** How many sets one worktree keeps, the largest first. What the others hold is left out, so the figure is only lower. */
const SETS = 16

/** What the files a measurement of the worktree at `root` met with names left elsewhere are, in at most {@link SETS} sets. */
export function linkedSets(root: string, linked: ReadonlyMap<number | bigint, LinkedFile>): LinkedSet[] {
  const sets = new Map<string, Array<{ id: bigint; file: LinkedFile }>>()
  for (const [inode, file] of linked) {
    const id = BigInt(inode), key = file.bytes >= LARGE ? `file ${id}` : `names ${file.links}`
    const set = sets.get(key)
    if (set) set.push({ id, file }); else sets.set(key, [{ id, file }])
  }
  return [...sets.values()].map((set): LinkedSet => {
    const largest = set.reduce((a, b) => b.file.bytes > a.file.bytes || b.file.bytes === a.file.bytes && b.id < a.id ? b : a)
    return {
      id: createHash('sha256').update(new Uint8Array(BigUint64Array.from(set, ({ id }) => id).sort().buffer)).digest('base64url').slice(0, 22),
      files: set.length,
      names: set.reduce((sum, { file }) => sum + file.names, 0),
      bytes: set.reduce((sum, { file }) => sum + file.bytes, 0),
      sample: relative(root, largest.file.path).split(sep).join('/')
    }
  }).sort((a, b) => b.bytes - a.bytes).slice(0, SETS)
}

/**
 * The sets these worktrees hold with no name anywhere else, for each worktree by its place in `worktrees`. The sample of
 * a set is read now, so another holder that came or went since the measurement counts.
 */
export async function sharedCaches(worktrees: ReadonlyArray<{ root: string; linked: readonly LinkedSet[] }>): Promise<SharedSet[][]> {
  const held = new Map<string, { links: number; names: number; set: LinkedSet; by: number[] }>()
  for (const [index, { root, linked }] of worktrees.entries()) {
    const samples = await Promise.all(linked.map(({ sample }) => lstat(join(root, sample), { bigint: true }).catch(() => undefined)))
    for (const [at, stat] of samples.entries()) {
      if (!stat?.isFile()) continue
      const set = linked[at]!, key = `${stat.dev}:${stat.ino}:${set.id}`
      const known = held.get(key)
      if (known) { known.names += set.names; known.by.push(index) }
      else held.set(key, { links: Number(stat.nlink), names: set.names, set, by: [index] })
    }
  }
  const result: SharedSet[][] = worktrees.map(() => [])
  for (const { links, names, set, by } of held.values()) {
    if (names >= links * set.files) for (const index of by) result[index]!.push({ id: set.id, bytes: set.bytes })
  }
  return result
}
