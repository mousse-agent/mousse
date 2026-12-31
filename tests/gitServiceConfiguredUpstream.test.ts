import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitService } from '../src/mms/git/GitService'
import { userAction } from '../src/mms/git/gitPolicy'

/** The user's request a test passes to a GitService change. */
const USER = userAction('button', 'Test action')

const roots: string[] = []
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'mousse-upstream-regression-'))
  roots.push(root)
  const origin = join(root, 'origin.git')
  const upstream = join(root, 'upstream.git')
  const cwd = join(root, 'work')
  git(root, 'init', '--bare', origin)
  git(root, 'init', '--bare', upstream)
  git(root, 'init', '-b', 'main', cwd)
  git(cwd, 'config', 'user.name', 'Git regression fixture')
  git(cwd, 'config', 'user.email', 'git-fixture@example.invalid')
  // Prevent host signing/hooks/push defaults from influencing this fixture.
  git(cwd, 'config', 'commit.gpgsign', 'false')
  git(cwd, 'config', 'core.hooksPath', join(root, 'no-hooks'))
  git(cwd, 'config', 'push.default', 'upstream')
  git(cwd, 'remote', 'add', 'origin', origin)
  git(cwd, 'remote', 'add', 'team', upstream)
  writeFileSync(join(cwd, 'base.txt'), 'base\n')
  git(cwd, 'add', 'base.txt')
  git(cwd, 'commit', '-m', 'baseline')
  const base = git(cwd, 'rev-parse', 'HEAD')
  git(cwd, 'push', 'origin', 'HEAD:main')
  git(cwd, 'push', 'team', 'HEAD:release')
  git(cwd, 'checkout', '-b', 'feature')
  git(cwd, 'branch', '--set-upstream-to=team/release')
  writeFileSync(join(cwd, 'local.txt'), 'local change\n')
  git(cwd, 'add', 'local.txt')
  git(cwd, 'commit', '-m', 'local result')
  const local = git(cwd, 'rev-parse', 'HEAD')
  return { cwd, origin, upstream, base, local }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('GitService configured upstream and push behavior', () => {
  it('labels commits against the configured upstream even with an origin same-name branch', async () => {
    const fixture = repo()
    git(fixture.cwd, 'push', 'origin', 'HEAD:feature')
    const service = new GitService()
    const log = await service.getLog(fixture.cwd)
    expect(log.find((commit) => commit.hash === fixture.local)?.pushed).toBe(false)
    expect(log.find((commit) => commit.hash === fixture.base)?.pushed).toBe(true)
  })

  it('pushes to the configured differently named upstream without changing tracking', async () => {
    const fixture = repo()
    await new GitService().push(fixture.cwd, USER)
    expect(git(fixture.upstream, 'rev-parse', 'refs/heads/release')).toBe(fixture.local)
    expect(git(fixture.cwd, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('team/release')
    expect(() => git(fixture.origin, 'rev-parse', '--verify', 'refs/heads/feature')).toThrow()
  })

  it('honors branch pushRemote and push.default=current rather than rewriting upstream', async () => {
    const fixture = repo()
    git(fixture.cwd, 'config', 'branch.feature.pushRemote', 'team')
    git(fixture.cwd, 'config', 'push.default', 'current')
    await new GitService().push(fixture.cwd, USER)
    expect(git(fixture.upstream, 'rev-parse', 'refs/heads/feature')).toBe(fixture.local)
    expect(git(fixture.upstream, 'rev-parse', 'refs/heads/release')).toBe(fixture.base)
    expect(git(fixture.cwd, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('team/release')
  })

  it.each([
    ['its upstream', {}, 'upstream', 'refs/heads/release'],
    ["a pull request's branch", { toRemote: 'origin', toBranch: 'pr-branch' }, 'origin', 'refs/heads/pr-branch']
  ] as const)('sends the branch it was asked to send to %s when the folder switches to another one meanwhile', async (_name, target, remote, ref) => {
    const fixture = repo()
    // A tag of the same name must not be what is sent either.
    git(fixture.cwd, 'tag', 'feature', fixture.base)
    git(fixture.cwd, 'branch', 'elsewhere', fixture.base)
    const service = new GitService()
    const read = service.currentBranch.bind(service)
    vi.spyOn(service, 'currentBranch').mockImplementation(async (cwd) => {
      const branch = await read(cwd)
      git(cwd, 'checkout', '-q', 'elsewhere')
      return branch
    })
    await service.push(fixture.cwd, USER, { expectedBranch: 'feature', ...target })
    expect(git(fixture.cwd, 'branch', '--show-current')).toBe('elsewhere')
    expect(git(fixture[remote], 'rev-parse', ref)).toBe(fixture.local)
  })

  it('says what the server took and where, and nothing when it had that already', async () => {
    const fixture = repo()
    const service = new GitService()
    const elsewhere = { toRemote: 'origin', toBranch: 'pr-branch' }
    expect(await service.push(fixture.cwd, USER, elsewhere)).toEqual({ remote: 'origin', branch: 'pr-branch', commit: fixture.local })
    expect(await service.push(fixture.cwd, USER, elsewhere)).toBeNull()
    expect(await service.push(fixture.cwd, USER)).toEqual({ remote: 'team', branch: 'release', commit: fixture.local })
    expect(await service.push(fixture.cwd, USER)).toBeNull()
  })

  it('publishes an unpublished branch the folder has already left', async () => {
    const fixture = repo()
    git(fixture.cwd, 'branch', '--unset-upstream', 'feature')
    // What the folder is on now tracks a local branch, which says nothing about the branch that is sent.
    git(fixture.cwd, 'checkout', '-q', '-b', 'elsewhere', '--track', 'main')
    await new GitService().push(fixture.cwd, USER, { expectedBranch: 'feature' })
    expect(git(fixture.origin, 'rev-parse', 'refs/heads/feature')).toBe(fixture.local)
    expect(git(fixture.cwd, 'rev-parse', '--abbrev-ref', 'feature@{upstream}')).toBe('origin/feature')
  })

  it.each([
    ['of one branch take turns', 'feature', 1],
    ['of two branches run side by side', 'main', 2]
  ])('two pushes at once from two profiles, %s', async (_name, second, together) => {
    const fixture = repo()
    const hooks = join(fixture.cwd, '..', 'hooks')
    mkdirSync(hooks)
    writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh\n: > "started-$$"\nwhile [ ! -f go ]; do sleep 0.05; done\n`, { mode: 0o755 })
    git(fixture.cwd, 'config', 'core.hooksPath', hooks)
    const running = () => readdirSync(fixture.cwd).filter((name) => name.startsWith('started-')).length
    // Each profile has a service of its own.
    const pushes = ['feature', second].map((expectedBranch) => new GitService().push(fixture.cwd, USER, { expectedBranch }))
    const ended = Promise.allSettled(pushes)
    try {
      await vi.waitFor(() => expect(running()).toBe(together), 10_000)
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(running()).toBe(together)
    } finally { writeFileSync(join(fixture.cwd, 'go'), '') }
    expect((await ended).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(running()).toBe(2)
    expect(git(fixture.upstream, 'rev-parse', 'refs/heads/release')).toBe(fixture.local)
  })

  it('refuses a detached HEAD, which has no branch to send', async () => {
    const fixture = repo()
    git(fixture.cwd, 'checkout', '-q', '--detach')
    await expect(new GitService().push(fixture.cwd, USER, { expectedBranch: 'feature' })).rejects.toMatchObject({ code: 'git_detached_head' })
    expect(git(fixture.upstream, 'rev-parse', 'refs/heads/release')).toBe(fixture.base)
  })
})

describe('GitService push to a named remote and branch', () => {
  it('publishes HEAD under the given branch of the given remote, whatever pushRemote and the upstream say', async () => {
    const fixture = repo()
    // The branch is configured to publish to `team`, and tracks team/release; the target is origin's pr-branch.
    git(fixture.cwd, 'config', 'branch.feature.pushRemote', 'team')
    git(fixture.cwd, 'config', 'push.default', 'current')
    await new GitService().push(fixture.cwd, USER, { toRemote: 'origin', toBranch: 'pr-branch' })
    expect(git(fixture.origin, 'rev-parse', 'refs/heads/pr-branch')).toBe(fixture.local)
    expect(() => git(fixture.origin, 'rev-parse', '--verify', 'refs/heads/feature')).toThrow()
    expect(git(fixture.upstream, 'rev-parse', 'refs/heads/release')).toBe(fixture.base)
    expect(() => git(fixture.upstream, 'rev-parse', '--verify', 'refs/heads/feature')).toThrow()
    // No upstream is set: the branch keeps the one it had, so a push after the link is gone cannot follow it to the pull request's branch.
    expect(git(fixture.cwd, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('team/release')
    writeFileSync(join(fixture.cwd, 'more.txt'), 'more\n')
    git(fixture.cwd, 'add', 'more.txt')
    git(fixture.cwd, 'commit', '-m', 'more')
    await new GitService().push(fixture.cwd, USER, { toRemote: 'origin', toBranch: 'pr-branch' })
    expect(git(fixture.origin, 'rev-parse', 'refs/heads/pr-branch')).toBe(git(fixture.cwd, 'rev-parse', 'HEAD'))
  })

  it('refuses a branch that is gone, or that is not checked out, before any push to a pull request\'s branch', async () => {
    const fixture = repo()
    git(fixture.cwd, 'branch', 'left')
    await expect(new GitService().push(fixture.cwd, USER, { expectedBranch: 'left', toRemote: 'origin', toBranch: 'pr-branch' })).rejects.toMatchObject({ code: 'git_branch_changed' })
    await expect(new GitService().push(fixture.cwd, USER, { expectedBranch: 'other', toRemote: 'origin', toBranch: 'pr-branch' })).rejects.toMatchObject({ code: 'git_branch_changed' })
    expect(() => git(fixture.origin, 'rev-parse', '--verify', 'refs/heads/pr-branch')).toThrow()
    // The branch the caller expects is accepted.
    await new GitService().push(fixture.cwd, USER, { expectedBranch: 'feature', toRemote: 'origin', toBranch: 'pr-branch' })
    expect(git(fixture.origin, 'rev-parse', 'refs/heads/pr-branch')).toBe(fixture.local)
  })

  it('never force-pushes: a branch that moved on is refused', async () => {
    const fixture = repo()
    git(fixture.cwd, 'push', 'origin', 'HEAD:refs/heads/pr-branch')
    git(fixture.cwd, 'reset', '--hard', 'HEAD~1')
    writeFileSync(join(fixture.cwd, 'other.txt'), 'other\n')
    git(fixture.cwd, 'add', 'other.txt')
    git(fixture.cwd, 'commit', '-m', 'diverged')
    await expect(new GitService().push(fixture.cwd, USER, { toRemote: 'origin', toBranch: 'pr-branch' })).rejects.toMatchObject({ code: 'git_push_rejected' })
    expect(git(fixture.origin, 'rev-parse', 'refs/heads/pr-branch')).toBe(fixture.local)
  })

  it.each([
    ['a remote the folder does not have', { toRemote: 'nope', toBranch: 'pr-branch' }, 'git_no_remote'],
    ['a remote that reads as an option', { toRemote: '--receive-pack=x', toBranch: 'pr-branch' }, 'git_no_remote'],
    ['a branch that reads as an option', { toRemote: 'origin', toBranch: '--force' }, 'git_branch_invalid'],
    ['a branch name Git refuses', { toRemote: 'origin', toBranch: 'bad..name' }, 'git_branch_invalid'],
    ['a remote without a branch', { toRemote: 'origin' }, 'git_branch_invalid'],
    ['a branch without a remote', { toBranch: 'pr-branch' }, 'git_branch_invalid']
  ])('refuses %s without pushing', async (_name, target, code) => {
    const fixture = repo()
    await expect(new GitService().push(fixture.cwd, USER, target)).rejects.toMatchObject({ code })
    expect(git(fixture.origin, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main')
  })
})

/** `main` tracks origin/main; `peer` is a second clone that moves the remote on. */
function synced() {
  const root = mkdtempSync(join(tmpdir(), 'mousse-sync-')); roots.push(root)
  const origin = join(root, 'origin.git'), cwd = join(root, 'work'), peer = join(root, 'peer')
  git(root, 'init', '--bare', '-b', 'main', origin)
  const configure = (dir: string) => {
    git(dir, 'config', 'user.name', 'Sync fixture'); git(dir, 'config', 'user.email', 'git-fixture@example.invalid')
    git(dir, 'config', 'commit.gpgsign', 'false'); git(dir, 'config', 'core.hooksPath', join(root, 'no-hooks'))
    git(dir, 'config', 'pull.rebase', 'false')
  }
  git(root, 'clone', origin, cwd); configure(cwd)
  writeFileSync(join(cwd, 'shared.txt'), 'one\n'); git(cwd, 'add', '-A'); git(cwd, 'commit', '-m', 'one'); git(cwd, 'push', '-u', 'origin', 'main')
  git(root, 'clone', origin, peer); configure(peer)
  const remoteCommit = (name: string, text: string, message: string) => {
    writeFileSync(join(peer, name), text); git(peer, 'add', '-A'); git(peer, 'commit', '-m', message); git(peer, 'push', 'origin', 'main')
  }
  const localCommit = (name: string, text: string, message: string) => {
    writeFileSync(join(cwd, name), text); git(cwd, 'add', '-A'); git(cwd, 'commit', '-m', message)
  }
  return { root, origin, cwd, peer, remoteCommit, localCommit }
}

describe('GitService fetch and pull', () => {
  it('pull is fast-forward only: diverged branches report git_pull_diverged and change nothing', async () => {
    const { cwd, remoteCommit, localCommit } = synced(), service = new GitService()
    remoteCommit('remote.txt', 'r\n', 'remote'); localCommit('local.txt', 'l\n', 'local')
    const head = git(cwd, 'rev-parse', 'HEAD')
    // pull.rebase=false is configured on purpose: the strategy is the caller's choice, not the user's config.
    await expect(service.pull(cwd, USER)).rejects.toMatchObject({ code: 'git_pull_diverged' })
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect((await service.getStatus(cwd)).inProgress).toBeNull()
  })

  it('pull with merge or rebase that stops on a conflict returns conflicted, shows it in status and can be aborted', async () => {
    for (const strategy of ['merge', 'rebase'] as const) {
      const { cwd, remoteCommit, localCommit } = synced(), service = new GitService()
      remoteCommit('shared.txt', 'remote edit\n', 'remote'); localCommit('shared.txt', 'local edit\n', 'local')
      const head = git(cwd, 'rev-parse', 'HEAD')
      await expect(service.pull(cwd, USER, { strategy })).resolves.toEqual({ result: 'conflicted' })
      const status = await service.getStatus(cwd)
      expect(status.inProgress).toBe(strategy)
      expect(status.changes).toEqual([{ path: 'shared.txt', status: 'conflicted', staged: false }])
      const owner = mkdtempSync(join(tmpdir(), 'mousse-keep-owner-')); roots.push(owner)
      await service.abortInProgress(cwd, USER, strategy, { owner })
      expect((await service.getStatus(cwd)).inProgress).toBeNull()
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
      expect(git(cwd, 'status', '--porcelain')).toBe('')
    }
  })

  it('pull while a merge already waits is an error, not a new conflict', async () => {
    const { cwd, remoteCommit, localCommit } = synced(), service = new GitService()
    remoteCommit('shared.txt', 'remote edit\n', 'remote'); localCommit('shared.txt', 'local edit\n', 'local')
    await expect(service.pull(cwd, USER, { strategy: 'merge' })).resolves.toEqual({ result: 'conflicted' })
    await expect(service.pull(cwd, USER, { strategy: 'merge' })).rejects.toMatchObject({ code: 'git_pull_failed' })
    expect((await service.getStatus(cwd)).inProgress).toBe('merge')
  })

  it('pull refuses to overwrite uncommitted changes', async () => {
    const { cwd, remoteCommit } = synced()
    remoteCommit('shared.txt', 'remote edit\n', 'remote'); writeFileSync(join(cwd, 'shared.txt'), 'dirty\n')
    await expect(new GitService().pull(cwd, USER)).rejects.toMatchObject({ code: 'git_pull_dirty' })
    expect(readFileSync(join(cwd, 'shared.txt'), 'utf8')).toBe('dirty\n')
  })
})
