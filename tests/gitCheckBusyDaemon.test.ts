/**
 * The check before each of Mousse's own Git commands (the central Git check, the Git directory, the repository's
 * programs) waits on file reads. On a daemon whose main thread is busy, every such wait costs a whole turn of the event
 * loop, so the number of waits one after another is what a command pays: nine to fourteen of them made each command
 * of a checkpoint take about 280 ms on a saturated daemon (#1244). The turns are counted with a loop that keeps the
 * main thread busy, as a daemon serving several turns does.
 *
 * That the check still sees a change made since its last answer is covered where each part is: a config written since
 * (`repoProgramsAsync.test.ts`), a `.git` file pointed elsewhere after the async check answered the same command
 * (`gitPolicyGitFolderCache.test.ts`), and planted programs that still do not run (`gitNoRepoPrograms.test.ts`).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { operationInProgressAsync } from '../src/mms/actions/git'
import { clearGitCheckReadAhead } from '../src/mms/git/gitPolicy'
import { clearGitFolderCache } from '../src/mms/git/gitFolderCache'
import { clearRepoProgramCache } from '../src/mms/git/repoPrograms'
import { folderAccess } from '../src/mms/files/folderAccess'

let root: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function repository(name: string): string {
  const path = join(root, name)
  mkdirSync(path)
  git(path, 'init', '-q', '-b', 'main')
  writeFileSync(join(path, 'a.txt'), 'a\n')
  git(path, 'add', 'a.txt')
  git(path, 'commit', '-q', '-m', 'first')
  return path
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-git-check-busy-')))
  clearRepoProgramCache()
  clearGitFolderCache()
  clearGitCheckReadAhead()
  folderAccess.reset()
})

afterEach(() => {
  clearRepoProgramCache()
  clearGitFolderCache()
  clearGitCheckReadAhead()
  folderAccess.reset()
  rmSync(root, { recursive: true, force: true })
})

describe('the Git operation waiting in a checkout, read with one Git command', () => {
  /** Leaves `operation` unfinished in `path`, with a conflict where it stops on one. */
  function start(path: string, operation: 'merge' | 'revert' | 'cherry-pick' | 'rebase-merge' | 'rebase-apply' | 'none', home: string): void {
    if (operation === 'none') return
    const side = `${home}-side`
    git(path, 'switch', '-q', '-c', side)
    writeFileSync(join(path, 'a.txt'), 'side\n')
    git(path, 'commit', '-q', '-am', 'side')
    git(path, 'switch', '-q', home)
    writeFileSync(join(path, 'a.txt'), 'main\n')
    git(path, 'commit', '-q', '-am', 'main')
    const run = (...args: string[]): void => { expect(() => git(path, ...args)).toThrow() }
    if (operation === 'merge') run('merge', '-q', side)
    if (operation === 'revert') run('revert', '--no-edit', `${home}~1`)
    if (operation === 'cherry-pick') run('cherry-pick', side)
    if (operation === 'rebase-merge') run('rebase', '-q', '--merge', side)
    if (operation === 'rebase-apply') run('rebase', '-q', '--apply', side)
  }

  const rows = [
    { operation: 'none', expected: undefined },
    { operation: 'merge', expected: 'merge' },
    { operation: 'revert', expected: 'revert' },
    { operation: 'cherry-pick', expected: 'cherry-pick' },
    { operation: 'rebase-merge', expected: 'rebase' },
    { operation: 'rebase-apply', expected: 'rebase' }
  ] as const

  for (const { operation, expected } of rows) {
    it(`${operation}: in the main checkout and in a linked worktree`, async () => {
      const main = repository('main')
      start(main, operation, 'main')
      expect(await operationInProgressAsync(main)).toBe(expected)
      const base = repository('base')
      const linked = join(root, 'linked')
      git(base, 'worktree', 'add', '-q', '-b', 'thread', linked)
      start(linked, operation, 'thread')
      expect(await operationInProgressAsync(linked)).toBe(expected)
      // The worktree's operation is its own: the checkout it was made from has none.
      expect(await operationInProgressAsync(base)).toBeUndefined()
    })
  }
})
