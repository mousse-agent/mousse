import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Folders `lstat` reports on another device: a drive or mount inside a rebuildable folder, which a test cannot make for real. */
const otherDevice = new Set<string>()
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
    const stat = await actual.lstat(path, options as never)
    if (!otherDevice.has(resolve(String(path)))) return stat
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1 })
  }) as typeof actual.lstat
  return { ...actual, default: { ...actual, lstat }, lstat }
})

const { removeRebuildableFoldersAsync } = await import('../src/mms/worktree/ignoredContent')

const roots: string[] = []
afterEach(() => { otherDevice.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function worktree(): string {
  const root = mkdtempSync(join(tmpdir(), 'mousse-rebuildable-')); roots.push(root)
  mkdirSync(join(root, 'node_modules', 'pkg', 'lib'), { recursive: true }); writeFileSync(join(root, 'node_modules', 'pkg', 'lib', 'index.js'), 'x')
  return root
}

describe('deleting a rebuildable folder', () => {
  // The inputs: a plain folder; a mount inside it (another device); a repository inside it, deep or at its top.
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
})
