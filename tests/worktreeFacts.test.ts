/**
 * Ownership checks read a worktree's layout from its files when the worktree has exactly the layout
 * `git worktree add` writes and its owner is one Git trusts, and read pinned refs per repository instead of per ref.
 * These answers decide whether another thread's worktree is verified (its claims are exact) or unverified (it holds
 * its whole repository), so the file reader may only ever be more careful than Git: whatever Git refuses, or might,
 * must end unverified or go to Git, never "verified". Git is the oracle here: `rev-parse` and
 * `git worktree list --porcelain -z`, not Mousse's own registration reader.
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { standardLinkedWorktreeAsync, trustedCheckoutsAsync, verifyPinsAsync } from '../src/mms/lifecycle/worktreeFacts'
import type { WorktreeReconstructionManifest } from '../src/mms/lifecycle/WorktreeRetirementService'
import * as gitPrograms from '../src/mms/git/repoPrograms'

vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('node:child_process')>()
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) }
})

// Each case runs Git dozens of times to build its layouts; starting a process on Windows is slow.
vi.setConfig({ testTimeout: 180_000 })

const FIXTURE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const roots: string[] = []
const savedEnv = { owner: process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER, global: process.env.GIT_CONFIG_GLOBAL }
afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.GIT_TRACE2_EVENT
  for (const [name, value] of [['GIT_TEST_ASSUME_DIFFERENT_OWNER', savedEnv.owner], ['GIT_CONFIG_GLOBAL', savedEnv.global]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: FIXTURE_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
const gitVersion = (): number[] => (git(tmpdir(), '--version').match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number)
const relativePathsSupported = (): boolean => { const [major = 0, minor = 0] = gitVersion(); return major > 2 || major === 2 && minor >= 48 }
const repositoryIdOf = (commonDir: string): string => createHash('sha256').update(realpathSync(commonDir).toLowerCase()).digest('hex').slice(0, 32)

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-worktree-facts-')))
  roots.push(root)
  return root
}

function repository(root: string, name: string) {
  const main = join(root, name)
  mkdirSync(main, { recursive: true })
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'config', 'user.name', 'Facts fixture')
  git(main, 'config', 'user.email', 'facts@example.invalid')
  writeFileSync(join(main, 'base.txt'), 'base\n')
  git(main, 'add', '.')
  git(main, 'commit', '-qm', 'base')
  return { main, commonDir: join(main, '.git') }
}

const gitDirOf = (path: string): string => readFileSync(join(path, '.git'), 'utf8').trim().slice('gitdir: '.length)

it('leaves even an absolute worktree to Git when Git may refuse a repository extension', async () => {
  if (!relativePathsSupported()) return
  const root = tempRoot()
  const { main } = repository(root, 'repo')
  const absolute = join(root, 'absolute')
  git(main, 'worktree', 'add', '-q', '-b', 'absolute', absolute)
  git(main, 'worktree', 'add', '-q', '--relative-paths', '-b', 'relative', join(root, 'relative'))
  expect(await standardLinkedWorktreeAsync(absolute, async () => 2_047)).toBeUndefined()
  expect(await standardLinkedWorktreeAsync(absolute, async () => 2_048)).toBeDefined()
})

it.skipIf(process.platform !== 'win32')('defers trust on a Windows UNC path to Git', async () => {
  const root = tempRoot()
  const repo = repository(root, 'repo')
  const path = join(root, 'linked')
  git(repo.main, 'worktree', 'add', '-q', '-b', 'linked', path)
  const unc = '\\\\localhost\\' + path.replace(':', '$')
  vi.mocked(spawn).mockClear()
  expect(await trustedCheckoutsAsync([{ path: unc, gitDir: gitDirOf(path) }])).toEqual(new Set())
  expect(spawn).not.toHaveBeenCalled()
})

it.skipIf(process.platform === 'win32')('uses the effective owner of a real linked worktree', async () => {
  const root = tempRoot()
  const repo = repository(root, 'repo')
  const path = join(root, 'linked')
  git(repo.main, 'worktree', 'add', '-q', '-b', 'linked', path)
  vi.spyOn(process, 'getuid').mockReturnValue(process.geteuid!() + 1)
  expect(await trustedCheckoutsAsync([{ path, gitDir: gitDirOf(path) }])).toContain(path)
})

/** A manifest as retirement writes it, with only the fields the pin check reads. */
function manifest(commonDir: string, name: string, base: string, result: string, tree: string): WorktreeReconstructionManifest {
  const prefix = `refs/mousse/lifecycle/11111111-1111-4111-8111-111111111111/${'a'.repeat(36)}/${createHash('sha256').update(name).digest('hex').slice(0, 32)}-${'x'.repeat(40)}`
  return { commonDir, repositoryId: repositoryIdOf(commonDir), baseRef: `${prefix}/base`, baseSha: base, resultRef: `${prefix}/result`, resultSha: result, treeSha: tree } as WorktreeReconstructionManifest
}

/**
 * Rows: every pin holds; one manifest's ref moved; one manifest's ref is symbolic; a corrupt loose ref elsewhere in the
 * repository (Git warns and leaves it out); a recorded tree that is not the commit's; the wrong repository recorded.
 * Each manifest gets its own answer: one bad pin never makes the others unverified.
 */
it('reads every pin of a repository at once, and one bad ref fails only its own manifest', async () => {
  const root = tempRoot()
  const repo = repository(root, 'main')
  const head = git(repo.main, 'rev-parse', 'HEAD')
  const tree = git(repo.main, 'rev-parse', 'HEAD^{tree}')
  writeFileSync(join(repo.main, 'second.txt'), 'two\n'); git(repo.main, 'add', '.'); git(repo.main, 'commit', '-qm', 'second')
  const second = git(repo.main, 'rev-parse', 'HEAD')
  const pin = (m: WorktreeReconstructionManifest, base = head, result = head) => { git(repo.main, 'update-ref', m.baseRef, base); git(repo.main, 'update-ref', m.resultRef, result) }
  const good = Array.from({ length: 3 }, (_, i) => manifest(repo.commonDir, `good-${i}`, head, head, tree))
  for (const m of good) pin(m)
  const moved = manifest(repo.commonDir, 'moved', head, head, tree); pin(moved, head, second)
  const symbolic = manifest(repo.commonDir, 'symbolic', head, head, tree); pin(symbolic); git(repo.main, 'update-ref', '-d', symbolic.resultRef); git(repo.main, 'symbolic-ref', symbolic.resultRef, 'refs/heads/main')
  const corrupt = manifest(repo.commonDir, 'corrupt', head, head, tree); pin(corrupt)
  writeFileSync(join(repo.commonDir, ...corrupt.baseRef.split('/')), 'not a commit\n')
  const wrongTree = manifest(repo.commonDir, 'wrong-tree', head, head, second); pin(wrongTree)
  const wrongRepository = { ...manifest(repo.commonDir, 'wrong-repo', head, head, tree), repositoryId: 'f'.repeat(32) }
  const verdicts = await verifyPinsAsync([...good, moved, symbolic, corrupt, wrongTree, wrongRepository])
  for (const m of good) expect(verdicts.get(m)).toBeUndefined()
  expect(verdicts.get(moved)?.message).toMatch(/pin changed/)
  expect(verdicts.get(symbolic)?.message).toMatch(/Symbolic/)
  expect(verdicts.get(corrupt)).toBeInstanceOf(Error)
  expect(verdicts.get(wrongTree)?.message).toMatch(/result tree changed/)
  expect(verdicts.get(wrongRepository)?.message).toMatch(/identity/)
})
