import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GitService } from '../src/mms/git/GitService'
import { userAction } from '../src/mms/git/gitPolicy'

const USER = userAction('button', 'Continue')
const roots: string[] = []

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_EDITOR: 'true' } }).trim()
}
function tryGit(cwd: string, ...args: string[]): void {
  try { git(cwd, ...args) } catch { /* stops on conflicts, as intended */ }
}
function commit(cwd: string, file: string, content: string, message = file): void {
  writeFileSync(join(cwd, file), content)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-m', message)
}

/** main and topic both change a.txt from the same base; topic has a second commit that changes it again. */
function repo(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'mousse-continue-'))
  roots.push(cwd)
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'user.name', 'Continue fixture')
  git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  git(cwd, 'config', 'commit.gpgsign', 'false')
  git(cwd, 'config', 'core.hooksPath', join(cwd, '.no-hooks'))
  commit(cwd, 'a.txt', 'base\n', 'base')
  git(cwd, 'checkout', '-q', '-b', 'topic')
  commit(cwd, 'a.txt', 'topic one\n', 'topic one')
  commit(cwd, 'a.txt', 'topic two\n', 'topic two')
  git(cwd, 'checkout', '-q', 'main')
  commit(cwd, 'a.txt', 'main\n', 'main change')
  return cwd
}

const resolve = (cwd: string, content: string) => {
  writeFileSync(join(cwd, 'a.txt'), content)
  git(cwd, 'add', 'a.txt')
}
const marker = (cwd: string, name: string) => existsSync(join(cwd, '.git', name))

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('GitService.continueInProgress', () => {
  it('carries a rebase on, and says so when it stops on the next commit’s conflict', async () => {
    const cwd = repo()
    git(cwd, 'checkout', '-q', 'topic')
    tryGit(cwd, 'rebase', 'main')
    resolve(cwd, 'topic one on main\n')

    // The second topic commit conflicts with the resolution of the first.
    const first = await new GitService().continueInProgress(cwd, USER, 'rebase')
    expect(first).toEqual({ result: 'conflicted' })
    expect(marker(cwd, 'rebase-merge')).toBe(true)

    resolve(cwd, 'topic two on main\n')
    expect(await new GitService().continueInProgress(cwd, USER, 'rebase')).toEqual({ result: 'done' })
    expect(marker(cwd, 'rebase-merge')).toBe(false)
    expect(git(cwd, 'log', '--format=%s', '-3').split('\n')).toEqual(['topic two', 'topic one', 'main change'])
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('topic two on main\n')
  })

  it('refuses while conflicts are unresolved, and when nothing of that kind is stopped', async () => {
    const cwd = repo()
    await expect(new GitService().continueInProgress(cwd, USER, 'merge')).rejects.toMatchObject({ code: 'git_continue_none' })
    tryGit(cwd, 'merge', 'topic')
    await expect(new GitService().continueInProgress(cwd, USER, 'merge')).rejects.toMatchObject({ code: 'git_continue_conflicted' })
    await expect(new GitService().continueInProgress(cwd, USER, 'rebase')).rejects.toMatchObject({ code: 'git_continue_none' })
    expect(marker(cwd, 'MERGE_HEAD')).toBe(true)
  })
})
