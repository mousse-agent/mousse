import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { join, resolve, sep } from 'node:path'

/** Folders `lstat` reports on another device, with everything below them: a drive or mount, which a test cannot make for real. */
const otherDevice = new Set<string>()
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
    const stat = await actual.lstat(path, options as never)
    const at = resolve(String(path))
    if (![...otherDevice].some((mount) => at === mount || at.startsWith(mount + sep))) return stat
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1 })
  }) as typeof actual.lstat
  return { ...actual, default: { ...actual, lstat }, lstat }
})

const { parseIgnoredListing, rebuildableFolders, removeRebuildableFoldersAsync } = await import('../src/mms/worktree/ignoredContent')

const roots: string[] = []
afterEach(() => { otherDevice.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function worktree(): string {
  const root = mkdtempSync(join(tmpdir(), 'mousse-rebuildable-')); roots.push(root)
  mkdirSync(join(root, 'node_modules', 'pkg', 'lib'), { recursive: true }); writeFileSync(join(root, 'node_modules', 'pkg', 'lib', 'index.js'), 'x')
  return root
}

describe('deleting a rebuildable folder', () => {
  // The inputs: a plain folder; a mount inside it, or the folder itself a mount (another device); a repository inside it,
  // deep or at its top, with a .git or bare; a refusal of a later folder after an earlier one passed.
  it('deletes a folder that holds only what a build makes', async () => {
    const root = worktree()
    await removeRebuildableFoldersAsync(root, ['node_modules'])
    expect(existsSync(join(root, 'node_modules'))).toBe(false)
  })

  it('refuses to cross onto another drive or mount inside it, and deletes nothing', async () => {
    const root = worktree()
    const mounted = join(root, 'node_modules', 'pkg', 'mounted'); mkdirSync(mounted); writeFileSync(join(mounted, 'data.txt'), 'on another disk')
    otherDevice.add(resolve(mounted))
    await expect(removeRebuildableFoldersAsync(root, ['node_modules'])).rejects.toThrow('crosses a filesystem boundary')
    expect(existsSync(join(mounted, 'data.txt'))).toBe(true)
    expect(existsSync(join(root, 'node_modules', 'pkg', 'lib', 'index.js'))).toBe(true)
  })

  it.each([
    ['deep inside it', ['out', 'vendor', 'tool'], 'out/vendor/tool/.git is another repository'],
    ['at its top', ['out'], 'out/.git is another repository']
  ])('refuses a folder with a repository %s, and deletes nothing', async (_where, at, message) => {
    const root = worktree()
    const repository = join(root, ...at); mkdirSync(join(repository, '.git'), { recursive: true }); writeFileSync(join(repository, 'work.txt'), 'only copy')
    await expect(removeRebuildableFoldersAsync(root, ['out'])).rejects.toThrow(message)
    expect(existsSync(join(repository, 'work.txt'))).toBe(true)
  })

  it('refuses a folder that is itself a mount, and deletes nothing', async () => {
    const root = worktree()
    otherDevice.add(resolve(join(root, 'node_modules')))
    await expect(removeRebuildableFoldersAsync(root, ['node_modules'])).rejects.toThrow('node_modules is on another drive or mount')
    expect(existsSync(join(root, 'node_modules', 'pkg', 'lib', 'index.js'))).toBe(true)
  })

  it('refuses a folder holding a bare repository, and deletes nothing', async () => {
    const root = worktree()
    const mirror = join(root, 'out', 'mirror.git'); mkdirSync(join(root, 'out'))
    execFileSync('git', ['init', '-q', '--bare', mirror])
    await expect(removeRebuildableFoldersAsync(root, ['out'])).rejects.toThrow('out/mirror.git is another repository')
    expect(existsSync(join(mirror, 'HEAD'))).toBe(true)
  })

  it('checks every folder before it deletes any: a refusal of the second leaves the first in place', async () => {
    const root = worktree()
    mkdirSync(join(root, 'out', 'tool', '.git'), { recursive: true })
    await expect(removeRebuildableFoldersAsync(root, ['node_modules', 'out'])).rejects.toThrow('out/tool/.git is another repository')
    expect(existsSync(join(root, 'node_modules', 'pkg', 'lib', 'index.js'))).toBe(true)
  })
})

describe('normalizing Git ignored listings', () => {
  it.each([
    ['drops a parent directory entry when a file child is also listed (.env only inside build/)', 'build/\0build/.env\0', ['build/.env'], []],
    ['drops a parent directory entry when a glob child is listed (build/*)', 'build/\0build/a\0build/b\0', ['build/a', 'build/b'], []],
    ['drops a parent directory entry when a rebuildable subdirectory is listed (node_modules/ only inside build/)', 'build/\0build/node_modules/\0', ['build/node_modules/'], ['build/node_modules']],
    ['drops nested ancestor directory entries when a deeper child is listed', 'a/\0a/build/\0a/build/.env\0', ['a/build/.env'], []],
    ['keeps an explicitly ignored rebuildable directory with no descendant entries', 'build/\0', ['build/'], ['build']],
    ['keeps a directory entry when a sibling only shares the same string prefix', 'build/\0build-2/file.txt\0', ['build/', 'build-2/file.txt'], ['build']]
  ])('%s', (_name, stdout, expectedEntries, expectedRebuildable) => {
    const entries = parseIgnoredListing(stdout)
    expect(entries).toEqual(expectedEntries)
    expect(rebuildableFolders(entries)).toEqual(expectedRebuildable)
  })
})
