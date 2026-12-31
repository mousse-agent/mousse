import { afterEach, describe, expect, it } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { measureTree, type LinkedFile, type MeasureOptions } from '../src/mms/lifecycle/diskMeasure'
import { linkedSets, sharedCaches } from '../src/mms/lifecycle/sharedCaches'
import { CacheTotal } from '../src/mms/lifecycle/storagePlan'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** Worktrees `a`, `b` and `c` and a folder `outside`, with files named by their places: one name each. */
function files(...all: string[][]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-shared-'))); roots.push(root)
  for (const folder of ['a', 'b', 'c', 'outside']) mkdirSync(join(root, folder, 'node_modules'), { recursive: true })
  for (const [index, [first, ...others]] of all.entries()) {
    const at = (place: string) => { const path = join(root, place.replace('/', '/node_modules/')); mkdirSync(dirname(path), { recursive: true }); return path }
    writeFileSync(at(first!), 'x'.repeat(5_000 * (index + 1)))
    for (const other of others) linkSync(at(first!), at(other))
  }
  return root
}
/** Files of 5 KB and more count as 16 MB each, the size from which a file is told apart. */
const large: MeasureOptions['fs'] = {
  lstat: (async (path: string, how?: never) => { const stat = await lstat(path, how); if (typeof stat.blocks === 'number' && stat.isFile()) Object.assign(stat, { size: LARGE, blocks: LARGE / 512 }); return stat }) as never,
  readdir: (path) => readdir(path)
}
const LARGE = 16 * 1024 * 1024
/** What a look at each worktree keeps, and which bytes each of them shares with the others alone. */
async function look(root: string, folders: string[], fs?: MeasureOptions['fs']) {
  const worktrees = await Promise.all(folders.map(async (folder) => {
    const linked = new Map<number | bigint, LinkedFile>()
    await measureTree(join(root, folder, 'node_modules'), { mode: 'reclaim', budgetMs: 10_000, linked, ...(fs ? { fs } : {}) })
    return { root: join(root, folder), linked: linkedSets(join(root, folder), linked) }
  }))
  return { worktrees, shared: async () => (await sharedCaches(worktrees)).map((sets) => sets.map(({ bytes }) => bytes)) }
}
/** What files of these sizes take. */
const bytesOf = async (...sizes: number[]) => {
  const root = files(...sizes.map((_size, index) => [`a/${index}`]))
  for (const [index, size] of sizes.entries()) writeFileSync(join(root, 'a', 'node_modules', String(index)), 'x'.repeat(size))
  return (await measureTree(join(root, 'a', 'node_modules'), { mode: 'reclaim', budgetMs: 10_000, filesOnly: true })).bytes
}

describe('files several worktrees hold as hard links', () => {
  it('count for those that hold them alone, once, whatever their names and however many', async () => {
    const root = files(['a/x', 'b/other/x', 'b/again'], ['a/y', 'b/y', 'c/y'], ['a/z', 'b/z', 'c/z'], ['a/one', 'a/two'])
    const { worktrees, shared } = await look(root, ['a', 'b', 'c'])
    // The three of 3 names are one set for `c`, and another for `a` and `b`, which hold one more: they cannot be told apart, so nothing is claimed.
    expect(worktrees.map(({ linked }) => linked.map(({ files, names }) => [files, names]))).toEqual([[[3, 3]], [[3, 4]], [[2, 2]]])
    expect(await shared()).toEqual([[], [], []])
    const same = await look(files(['a/x', 'b/other/x', 'b/again'], ['a/one', 'a/two'], ['a/y', 'b/y', 'c/y', 'c/z']), ['a', 'b', 'c'])
    const [x, y] = [await bytesOf(5_000), await bytesOf(15_000)]
    expect(await same.shared()).toEqual([[y, x], [y, x], [y]])
  })

  it('count for nobody while one name is anywhere else, as it is now and not as it was measured', async () => {
    const root = files(['a/x', 'b/x', 'outside/x'], ['a/y', 'b/y'])
    const { shared } = await look(root, ['a', 'b'])
    const [x, y] = [await bytesOf(5_000), await bytesOf(10_000)]
    expect(await shared()).toEqual([[y], [y]])
    rmSync(join(root, 'outside', 'node_modules', 'x'))
    expect(await shared()).toEqual([[y, x], [y, x]])
    linkSync(join(root, 'b', 'node_modules', 'y'), join(root, 'outside', 'node_modules', 'y'))
    expect(await shared()).toEqual([[x], [x]])
    // One of the two holders is gone: the file it named is only the other's now.
    rmSync(join(root, 'b', 'node_modules', 'x'))
    expect(await shared()).toEqual([[x], []])
    // Another profile's worktree is not among them.
    expect(await (await look(files(['a/x', 'b/x', 'c/x']), ['a', 'b'])).shared()).toEqual([[], []])
  })

  it('tells a large file from those beside it, which other worktrees hold', async () => {
    const root = files(['a/large', 'b/large'], ['a/small', 'c/small'])
    truncateSync(join(root, 'a', 'node_modules', 'large'), 0); writeFileSync(join(root, 'a', 'node_modules', 'large'), Buffer.alloc(16 * 1024 * 1024))
    const { shared } = await look(root, ['a', 'b', 'c'])
    expect(await shared()).toEqual([[LARGE, await bytesOf(10_000)], [LARGE], [await bytesOf(10_000)]])
  })

  // The inputs: more files than sets are kept for, each large, in folders that list them in another order; one, or every
  // one, with a name outside; one worktree with a larger file of its own from outside.
  it('count in full however many large files there are, but for those with a name outside', async () => {
    const many = 40, order = (index: number) => String(index).padStart(2, '0')
    const total = async (outside: (index: number) => boolean, ...others: string[][]) => {
      const root = files(...Array.from({ length: many }, (_none, index) => [`a/${order(index)}`, `b/deep/${order(many - index)}`, `c/${order((index * 7) % many)}`, ...(outside(index) ? [`outside/${index}`] : [])]), ...others)
      const { worktrees, shared } = await look(root, ['a', 'b', 'c'], large)
      expect(Math.max(...worktrees.map(({ linked }) => linked.length))).toBeLessThanOrEqual(16)
      const found = await shared()
      expect(found[1]).toEqual(found[0]); expect(found[2]).toEqual(found[0])
      return found[0]!.reduce((sum, bytes) => sum + bytes, 0) / LARGE
    }
    expect(await total(() => false)).toBe(many)
    expect(await total((index) => index === 20)).toBe(many - 1)
    expect(await total(() => true)).toBe(0)
    expect(await total(() => false, ['a/from-a-store', 'outside/from-a-store'])).toBe(many)
  })

  it('count in full however many different numbers of names they have, but for the set with a name outside', async () => {
    // File `n` has `n + 1` names in each of the two.
    const places = (index: number) => ['a', 'b'].flatMap((folder) => Array.from({ length: index + 1 }, (_none, name) => `${folder}/${index}-${name}`))
    const counts = Array.from({ length: 30 }, (_none, index) => index), all = await bytesOf(...counts.map((index) => 5_000 * (index + 1)))
    const root = files(...counts.map(places)), { worktrees, shared } = await look(root, ['a', 'b'])
    const sum = async () => (await shared()).map((sets) => sets.reduce((total, bytes) => total + bytes, 0))
    expect(worktrees.map(({ linked }) => linked.length)).toEqual([16, 16])
    expect(await sum()).toEqual([all, all])
    // The smallest is one of those kept together: they no longer count, and the others do.
    linkSync(join(root, 'a', 'node_modules', '0-0'), join(root, 'outside', 'node_modules', '0'))
    const { shared: after } = await look(root, ['a', 'b']), [left] = await after()
    expect(left).toHaveLength(15)
  })

  it('are told apart by their drive: the same file numbers on two drives count twice', async () => {
    const root = files(['a/x', 'b/x']), { worktrees } = await look(root, ['a', 'b'])
    const twin = worktrees.map(({ root: path, linked }) => ({ root: path.replace(root, '/other'), linked }))
    const read = async (path: string) => { const stat = await lstat(path.replace('/other', root), { bigint: true }); return Object.assign(stat, { dev: path.startsWith('/other') ? 2n : 1n }) }
    const shared = await sharedCaches([...worktrees, ...twin], read)
    const ids = shared.map((sets) => sets.map(({ id }) => id).join())
    expect([ids[0] === ids[1], ids[2] === ids[3], ids[0] === ids[2]]).toEqual([true, true, false])
    const total = new CacheTotal(shared.map((sets) => ({ facts: { lookedAt: 0, usedAt: 0, content: '', contentAt: 0, cache: { folders: ['node_modules'], bytes: 0, shared: sets } } })))
    expect(total.bytes).toBe(2 * await bytesOf(5_000))
  })
})
