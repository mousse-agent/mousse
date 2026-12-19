import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WorktreeManager } from '../src/mms/worktree/WorktreeManager'
import { cleanupRecordFor } from '../src/mms/worktree/verifiedCleanup'
import { ownedHome } from './support/fixtureGit'
import { canCreateSymlinks } from './support/symlinks'

// Any read of the large file is refused and noted, so the test shows whether cleanup reads it at all. A path with
// `coarse` in its name has its times rounded to whole milliseconds, as a FAT or HFS+ volume gives them.
const reads = vi.hoisted(() => ({ target: '', attempted: false }))
const coarse = vi.hoisted(() => (path: unknown, stat: unknown): unknown => {
  const value = stat as { mtimeNs?: unknown; ctimeNs?: bigint } | undefined
  if (!String(path).includes('coarse') || !value || typeof value.mtimeNs !== 'bigint') return stat
  const rounded = Object.assign(Object.create(Object.getPrototypeOf(value)), value) as { mtimeNs: bigint; ctimeNs: bigint }
  rounded.mtimeNs -= rounded.mtimeNs % 1_000_000n
  rounded.ctimeNs -= rounded.ctimeNs % 1_000_000n
  return rounded
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const guard = <T extends (...args: never[]) => unknown>(original: T): T => ((...args: Parameters<T>) => {
    if (reads.target && String(args[0]) === reads.target) { reads.attempted = true; return Promise.reject(new Error('read of the large file')) }
    return original(...args)
  }) as T
  const lstat = ((path: string, options?: unknown) => (actual.lstat as (p: string, o?: unknown) => Promise<unknown>)(path, options).then((stat) => coarse(path, stat))) as typeof actual.lstat
  return { ...actual, readFile: guard(actual.readFile), open: guard(actual.open), lstat }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const lstatSync = ((path: string, options?: unknown) => coarse(path, (actual.lstatSync as (p: string, o?: unknown) => unknown)(path, options))) as typeof actual.lstatSync
  return { ...actual, default: { ...actual, lstatSync }, lstatSync }
})

const roots: string[] = []
const owned: Array<() => void> = []
afterEach(() => {
  vi.unstubAllEnvs()
  reads.target = ''
  for (const undo of owned.splice(0)) undo()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const keptBytes = (cwd: string, ref: string, path: string): Buffer => execFileSync('git', ['cat-file', 'blob', `${ref}:${path}`], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
const SYMLINKS = canCreateSymlinks()

function setup() {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null'); vi.stubEnv('MOUSSE_GIT_POLICY', 'refuse')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-cleanup-large-')))
  roots.push(root)
  const cwd = join(root, 'repo'), home = join(root, 'home'), owner = join(root, 'owner')
  mkdirSync(cwd); mkdirSync(home); mkdirSync(owner)
  owned.push(ownedHome(home))
  git(cwd, 'init', '-q', '-b', 'main'); git(cwd, 'config', 'user.name', 'Audit'); git(cwd, 'config', 'user.email', 'audit@example.invalid')
  git(cwd, 'config', 'commit.gpgsign', 'false'); git(cwd, 'config', 'core.hooksPath', '/dev/null')
  writeFileSync(join(cwd, 'base.txt'), 'base\n'); writeFileSync(join(cwd, '.gitignore'), 'ignored/\n')
  git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base')
  return { cwd, home, owner, manager: new WorktreeManager(cwd, home) }
}

it.each(['large.bin', 'coarse-large.bin'])('refuses a worktree whose ignored %s is over the copy limit from its size, before reading it', async (name) => {
  const { cwd, owner, manager } = setup()
  const info = await manager.createWorktree('large-agent', cwd)
  mkdirSync(join(info.path, 'ignored'))
  const large = join(info.path, 'ignored', name)
  // Sparse: 3 GiB by `lstat`, nothing on disk.
  writeFileSync(large, ''); execFileSync('truncate', ['-s', String(3 * 1024 ** 3), large])
  if (name.includes('coarse')) expect(lstatSync(large, { bigint: true }).mtimeNs % 1_000_000n).toBe(0n)
  reads.target = large
  const result = await manager.cleanupValidatedAgentWorktree(info, { safeCheckout: true, keepIgnored: { owner } })
  expect(result).toMatchObject({ success: false, kept: { code: 'keep_copy_too_large', reason: expect.stringContaining(`ignored/${name}`) } })
  expect(reads.attempted).toBe(false)
  expect(lstatSync(large).size).toBe(3 * 1024 ** 3)
})

it('a confirmed delete whose ignored file has coarse times resumes and finishes', async () => {
  const { cwd, owner, manager } = setup()
  const info = await manager.createWorktree('coarse-agent', cwd, undefined, undefined, { safeCheckout: true })
  mkdirSync(join(info.path, 'ignored')); writeFileSync(join(info.path, 'ignored', 'coarse.bin'), 'build output with coarse times\n')
  expect(lstatSync(join(info.path, 'ignored', 'coarse.bin'), { bigint: true }).ctimeNs % 1_000_000n).toBe(0n)
  const crashed = await manager.cleanupValidatedAgentWorktree(info, { safeCheckout: true, keepIgnored: { owner, deleteIgnored: true }, beforeRemove: () => { throw new Error('The process ended') } })
  expect(crashed).toMatchObject({ success: false, error: 'The process ended' })
  const deleting = join(dirname(info.path), readdirSync(dirname(info.path)).find((entry) => entry.startsWith('.deleting-'))!)
  const result = await manager.cleanupValidatedAgentWorktree({ path: deleting, branch: info.branch, repositoryRoot: cwd }, { safeCheckout: true })
  expect(result).toMatchObject({ success: true })
  expect(existsSync(deleting)).toBe(false)
})

it('skips a >2 GiB sparse rebuildable folder without copying or counting it, preserves user files and symlink targets, and removes it only after rename', async () => {
  const { cwd, home, owner, manager } = setup()
  writeFileSync(join(cwd, '.gitignore'), 'ignored/\nnode_modules/\n'); git(cwd, 'add', '.gitignore'); git(cwd, 'commit', '-qm', 'ignore node_modules')
  const info = await manager.createWorktree('rebuildable-agent', cwd)
  const outside = join(dirname(cwd), 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'keep.txt'), 'outside target\n')
  mkdirSync(join(info.path, 'ignored')); writeFileSync(join(info.path, 'ignored', 'note.txt'), 'user note\n')
  mkdirSync(join(info.path, 'node_modules', 'pkg'), { recursive: true })
  const large = join(info.path, 'node_modules', 'pkg', 'big.bin')
  writeFileSync(large, ''); execFileSync('truncate', ['-s', String(3 * 1024 ** 3), large])
  if (SYMLINKS) symlinkSync(outside, join(info.path, 'node_modules', 'linked'))
  reads.target = large

  let presentBeforeDelete = false
  const result = await manager.cleanupValidatedAgentWorktree(info, { safeCheckout: true, keepIgnored: { owner, record: (step) => {
    if (step.phase === 'deleting') presentBeforeDelete = existsSync(large)
  } } })

  expect(result).toMatchObject({ success: true, copy: { files: 1 } })
  expect(presentBeforeDelete).toBe(true)
  expect(reads.attempted).toBe(false)
  expect(existsSync(info.path)).toBe(false)
  expect(keptBytes(cwd, result.copy!.ref, 'ignored/note.txt').toString()).toBe('user note\n')
  expect(git(cwd, 'ls-tree', '-r', '--name-only', result.copy!.ref).split('\n').some((path) => path.startsWith('node_modules/'))).toBe(false)
  expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside target\n')
  expect(readdirSync(join(home, 'worktree-cleanups')).filter((name) => name.endsWith('.json'))).toEqual([])
})

it('keeps rebuildable folders intact in the live worktree when a user file exceeds the copy limit or the worktree is locked', async () => {
  const { cwd, owner, manager } = setup()
  writeFileSync(join(cwd, '.gitignore'), 'ignored/\nnode_modules/\n'); git(cwd, 'add', '.gitignore'); git(cwd, 'commit', '-qm', 'ignore node_modules')
  const info = await manager.createWorktree('rebuildable-refused', cwd)
  mkdirSync(join(info.path, 'node_modules', 'pkg'), { recursive: true })
  const rebuildable = join(info.path, 'node_modules', 'pkg', 'big.bin')
  writeFileSync(rebuildable, ''); execFileSync('truncate', ['-s', String(3 * 1024 ** 3), rebuildable])
  mkdirSync(join(info.path, 'ignored'))
  const userLarge = join(info.path, 'ignored', 'user.bin')
  writeFileSync(userLarge, ''); execFileSync('truncate', ['-s', String(3 * 1024 ** 3), userLarge])
  reads.target = rebuildable

  const tooLarge = await manager.cleanupValidatedAgentWorktree(info, { safeCheckout: true, keepIgnored: { owner } })
  expect(tooLarge).toMatchObject({ success: false, kept: { ignoredFiles: 1, code: 'keep_copy_too_large', reason: expect.stringContaining('ignored/user.bin') } })
  expect(reads.attempted).toBe(false)
  expect(existsSync(rebuildable)).toBe(true)

  rmSync(userLarge)
  writeFileSync(join(info.path, 'ignored', 'note.txt'), 'user note\n')
  git(cwd, 'worktree', 'lock', '--reason', 'busy', info.path)
  const locked = await manager.cleanupValidatedAgentWorktree(info, { safeCheckout: true, keepIgnored: { owner } })
  expect(locked).toMatchObject({ success: false, kept: { ignoredFiles: 1, code: 'worktree_locked' } })
  expect(existsSync(rebuildable)).toBe(true)
  expect(readFileSync(join(info.path, 'ignored', 'note.txt'), 'utf8')).toBe('user note\n')
})

it('resumes a crash with a >2 GiB sparse rebuildable folder still on disk without reading or copying it, keeping late user writes', async () => {
  const { cwd, home, owner, manager } = setup()
  writeFileSync(join(cwd, '.gitignore'), 'ignored/\nnode_modules/\n'); git(cwd, 'add', '.gitignore'); git(cwd, 'commit', '-qm', 'ignore node_modules')
  const info = await manager.createWorktree('rebuildable-resume', cwd)
  mkdirSync(join(info.path, 'ignored')); writeFileSync(join(info.path, 'ignored', 'note.txt'), 'user note\n')
  mkdirSync(join(info.path, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(info.path, 'node_modules', 'pkg', 'big.bin'), ''); execFileSync('truncate', ['-s', String(3 * 1024 ** 3), join(info.path, 'node_modules', 'pkg', 'big.bin')])
  const crashed = await manager.cleanupValidatedAgentWorktree(info, { safeCheckout: true, keepIgnored: { owner }, beforeRemove: () => { throw new Error('The process ended') } })
  expect(crashed).toMatchObject({ success: false, error: 'The process ended' })

  // Recreate the exact post-rename, pre-rebuildable-removal state on disk.
  const deleting = join(dirname(info.path), readdirSync(dirname(info.path)).find((entry) => entry.startsWith('.deleting-'))!)
  const record = (await cleanupRecordFor(home, deleting))!
  expect(record.rebuildableFolders).toEqual(['node_modules'])
  mkdirSync(join(deleting, 'node_modules', 'pkg'), { recursive: true })
  const large = join(deleting, 'node_modules', 'pkg', 'big.bin')
  writeFileSync(large, ''); execFileSync('truncate', ['-s', String(3 * 1024 ** 3), large])
  writeFileSync(join(deleting, 'ignored', 'after.bin'), 'late user bytes\n')
  reads.target = large

  const resumed = await manager.cleanupValidatedAgentWorktree({ path: deleting, branch: info.branch, repositoryRoot: cwd }, { safeCheckout: true })
  expect(resumed).toMatchObject({ success: true, copy: { files: 1 } })
  expect(reads.attempted).toBe(false)
  expect(existsSync(deleting)).toBe(false)
  expect(keptBytes(cwd, resumed.copy!.ref, 'ignored/note.txt').toString()).toBe('user note\n')
  expect(resumed.late!.some((copy) => { try { return keptBytes(cwd, copy.ref, 'ignored/after.bin').toString() === 'late user bytes\n' } catch { return false } })).toBe(true)
})
