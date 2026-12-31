import { afterEach, describe, expect, it } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { measureTree, type LinkedFile } from '../src/mms/lifecycle/diskMeasure'
import { linkedSets, sharedCaches } from '../src/mms/lifecycle/sharedCaches'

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
/** What a look at each worktree keeps, and which bytes each of them shares with the others alone. */
async function look(root: string, ...folders: string[]) {
  const worktrees = await Promise.all(folders.map(async (folder) => {
    const linked = new Map<number | bigint, LinkedFile>()
    await measureTree(join(root, folder, 'node_modules'), { mode: 'reclaim', budgetMs: 10_000, linked })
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
    const { worktrees, shared } = await look(root, 'a', 'b', 'c')
    // The three of 3 names are one set for `c`, and another for `a` and `b`, which hold one more: they cannot be told apart, so nothing is claimed.
    expect(worktrees.map(({ linked }) => linked.map(({ files, names }) => [files, names]))).toEqual([[[3, 3]], [[3, 4]], [[2, 2]]])
    expect(await shared()).toEqual([[], [], []])
    const same = await look(files(['a/x', 'b/other/x', 'b/again'], ['a/one', 'a/two'], ['a/y', 'b/y', 'c/y', 'c/z']), 'a', 'b', 'c')
    const [x, y] = [await bytesOf(5_000), await bytesOf(15_000)]
    expect(await same.shared()).toEqual([[y, x], [y, x], [y]])
  })

  it('count for nobody while one name is anywhere else, as it is now and not as it was measured', async () => {
    const root = files(['a/x', 'b/x', 'outside/x'], ['a/y', 'b/y'])
    const { shared } = await look(root, 'a', 'b')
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
    expect(await (await look(files(['a/x', 'b/x', 'c/x']), 'a', 'b')).shared()).toEqual([[], []])
  })

  it('tells a large file from those beside it, which other worktrees hold', async () => {
    const root = files(['a/large', 'b/large'], ['a/small', 'c/small'])
    truncateSync(join(root, 'a', 'node_modules', 'large'), 0); writeFileSync(join(root, 'a', 'node_modules', 'large'), Buffer.alloc(16 * 1024 * 1024))
    const { shared } = await look(root, 'a', 'b', 'c')
    expect(await shared()).toEqual([[16 * 1024 * 1024, await bytesOf(10_000)], [16 * 1024 * 1024], [await bytesOf(10_000)]])
  })
})
