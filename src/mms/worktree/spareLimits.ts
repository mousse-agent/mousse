import { readFile, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteJsonAsync } from '../data/AtomicFs'
import { worktreeGit, type WorktreeGit } from './worktreeCheckout'

/**
 * What spare worktrees may take of a computer (`spareWorktree.ts`), and what is remembered of each repository for it.
 */
const GB = 1024 ** 3
export const SPARE_LIMITS = {
  /** A repository whose files take more than this gets no spare. */
  spareBytes: GB,
  /** All spares on one drive together, the most recently used repositories first. */
  driveBytes: 2 * GB,
  /** A spare is built only when this much stays free on its drive. */
  leaveFreeBytes: 20 * GB,
  /** With less than this free, the spares on the drive are deleted, before anything else is trimmed or removed. */
  lowFreeBytes: 10 * GB,
  /** A repository that got no new worktree for this long has no spare. */
  unusedMs: 7 * 86_400_000
}

/** Free space and device of the drive `path` is on. Tests put their own here. */
export const spareDrive = {
  free: async (path: string): Promise<number> => { const { bavail, bsize } = await statfs(path); return bavail * bsize },
  device: async (path: string): Promise<string> => String((await stat(path)).dev)
}

/** A repository that got a new worktree lately. */
export interface SpareUse {
  /** Its `spare` folder where its last new worktree went. */
  base: string
  commonDir: string
  checkout: string
  top: string
  lastUsedAt: number
  /** The space its files took when that was counted last. */
  bytes?: number
  /** The same, when that is too much for a spare. */
  tooLargeBytes?: number
}
export type SpareUses = Record<string, SpareUse>

const usesPath = (home: string): string => join(home, 'spare-worktrees.json')
const isUse = (value: unknown): value is SpareUse => {
  const use = value as SpareUse | null
  return typeof use === 'object' && use !== null && [use.base, use.commonDir, use.checkout, use.top].every((path) => typeof path === 'string') && Number.isFinite(use.lastUsedAt)
}

/** By repository id. A file that cannot be read counts as empty: each repository is there again after its next new thread. */
export async function readSpareUses(home: string): Promise<SpareUses> {
  try {
    const { repositories } = JSON.parse(await readFile(usesPath(home), 'utf8')) as { repositories: Record<string, unknown> }
    return Object.fromEntries(Object.entries(repositories).filter((entry): entry is [string, SpareUse] => isUse(entry[1])))
  } catch { return {} }
}

let changing: Promise<unknown> = Promise.resolve()
/** Changes what is remembered, one change after another. */
export function changeSpareUses(home: string, change: (uses: SpareUses) => void): Promise<void> {
  const done = changing.then(async () => {
    const uses = await readSpareUses(home)
    const before = JSON.stringify(uses)
    change(uses)
    if (JSON.stringify(uses) !== before) await atomicWriteJsonAsync(usesPath(home), { schemaVersion: 1, repositories: uses })
  })
  changing = done.catch(() => undefined)
  return done
}

export const inUse = (use: Pick<SpareUse, 'lastUsedAt'>, now = Date.now()): boolean => now - use.lastUsedAt < SPARE_LIMITS.unusedMs

/** The spares that stay on one drive: the most recently used ones that fit together. */
export function sparesThatFit<T extends { bytes: number; lastUsedAt: number }>(spares: readonly T[]): Set<T> {
  let bytes = 0
  return new Set([...spares].sort((a, b) => b.lastUsedAt - a.lastUsedAt).filter((spare) => {
    if (bytes + spare.bytes > SPARE_LIMITS.driveBytes) return false
    bytes += spare.bytes
    return true
  }))
}

/** A drive gives a file whole blocks. */
const BLOCK = 4096
const onDisk = (bytes: number): number => Math.ceil(bytes / BLOCK) * BLOCK
/** A Git LFS pointer is a small file that names the size of the file that is written in its place. */
const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:ext-.*\n)*oid sha256:[0-9a-f]{64}\nsize (\d+)$/gm
const POINTER_BYTES = { from: 100, to: 1024 }

/**
 * The space a checkout of `commit` would take in the worktree at `files`, without writing any of it: in a sparse checkout
 * only its own paths, and with Git LFS the files themselves. Throws when an object is not on this computer (a partial
 * clone), as asking for it would download it. Git before 2.41 cannot name a sparse checkout's paths: all of them count then.
 */
export async function checkoutBytes(files: string, commit: string, run: WorktreeGit = worktreeGit): Promise<number> {
  const git = async (args: string[], input?: string): Promise<string> => String(await run(files, ['-c', 'protocol.allow=never', ...args], input))
  const setting = (args: string[]): Promise<string> => git(['config', ...args]).then((value) => value.trim(), () => '')
  const [listing, sparse, lfs] = await Promise.all([
    git(['ls-tree', '-r', '-z', commit]), setting(['--bool', '--get', 'core.sparseCheckout']), setting(['--get-regexp', '^filter\\.lfs\\.(smudge|process)$'])
  ])
  let blobs = [...listing.matchAll(/(\d+) blob ([0-9a-f]+)\t([^\0]*)\0/g)].map(([, , id, path]) => ({ id: id!, path: path! }))
  if (sparse === 'true' && blobs.length) {
    const own = await git(['sparse-checkout', 'check-rules', '-z'], `${blobs.map(({ path }) => path).join('\0')}\0`).then((paths) => new Set(paths.split('\0')), () => undefined)
    if (own) blobs = blobs.filter(({ path }) => own.has(path))
  }
  if (!blobs.length) return 0
  const ids = (list: ReadonlyArray<{ id: string }>): string => `${list.map(({ id }) => id).join('\n')}\n`
  const sizes = (await git(['cat-file', '--batch-check=%(objectsize)'], ids(blobs))).trim().split('\n').map(Number)
  if (sizes.length !== blobs.length || !sizes.every(Number.isFinite)) throw new Error('The size of a file is not known.')
  let bytes = sizes.reduce((sum, size) => sum + onDisk(size), 0)
  if (/ .*git-lfs (?!.*--skip)/.test(lfs)) {
    const small = blobs.filter((_, index) => sizes[index]! >= POINTER_BYTES.from && sizes[index]! < POINTER_BYTES.to)
    if (small.length) for (const [, size] of (await git(['cat-file', '--batch'], ids(small))).matchAll(POINTER)) bytes += onDisk(Number(size)) - BLOCK
  }
  return bytes
}
