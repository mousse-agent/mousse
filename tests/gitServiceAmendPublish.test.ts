import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withGitMutationLocks } from '../src/mms/actions/GitOperationCoordinator'
import { GitService } from '../src/mms/git/GitService'
import { userAction } from '../src/mms/git/gitPolicy'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'

/** The user's request a test passes to a GitService change. */
const USER = userAction('button', 'Test action')

const roots: string[] = []
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mousse-git-amend-')); roots.push(root)
  const origin = join(root, 'origin.git'), cwd = join(root, 'work')
  git(root, 'init', '--bare', '-b', 'main', origin)
  git(root, 'init', '-b', 'main', cwd)
  git(cwd, 'config', 'user.name', 'Amend fixture'); git(cwd, 'config', 'user.email', 'git-fixture@example.invalid')
  git(cwd, 'config', 'commit.gpgsign', 'false'); git(cwd, 'config', 'core.hooksPath', join(root, 'no-hooks'))
  git(cwd, 'config', 'push.default', 'simple')
  return { root, origin, cwd }
}
const commitFile = (cwd: string, name: string, message: string) => {
  writeFileSync(join(cwd, name), `${name}\n`); git(cwd, 'add', name); git(cwd, 'commit', '-m', message)
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('GitService amend', () => {
  it('amends an unpushed commit with new files and a new message', async () => {
    const { cwd } = fixture(); commitFile(cwd, 'a.txt', 'first')
    writeFileSync(join(cwd, 'b.txt'), 'b\n')
    await new GitService().commit(cwd, USER, 'first, reworded', { amend: true })
    expect(git(cwd, 'rev-list', '--count', 'HEAD')).toBe('1')
    expect(git(cwd, 'log', '-1', '--format=%s')).toBe('first, reworded')
    expect(git(cwd, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('refuses to amend a commit that is already pushed', async () => {
    const { cwd } = fixture(); git(cwd, 'remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    commitFile(cwd, 'a.txt', 'shared'); git(cwd, 'push', '-u', 'origin', 'main')
    const before = git(cwd, 'rev-parse', 'HEAD')
    await expect(new GitService().commit(cwd, USER, 'rewrite', { amend: true })).rejects.toMatchObject({ code: 'git_amend_pushed' })
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before)
  })

  it('refuses to amend a pushed commit on a new branch without an upstream', async () => {
    const { cwd, origin } = fixture(); git(cwd, 'remote', 'add', 'origin', origin)
    commitFile(cwd, 'a.txt', 'shared'); git(cwd, 'push', '-u', 'origin', 'main'); git(cwd, 'checkout', '-b', 'thread-worktree')
    await expect(new GitService().commit(cwd, USER, 'rewrite', { amend: true })).rejects.toMatchObject({ code: 'git_amend_pushed' })
    const [head] = await new GitService().getLog(cwd)
    expect(head).toMatchObject({ pushed: false, onRemote: true })
    commitFile(cwd, 'b.txt', 'local')
    const [local] = await new GitService().getLog(cwd)
    expect(local).toMatchObject({ pushed: false, onRemote: false })
  })
})

describe('GitService mutations', () => {
  it('runs changes to one folder one at a time', async () => {
    const { cwd, origin } = fixture(); git(cwd, 'remote', 'add', 'origin', origin)
    commitFile(cwd, 'a.txt', 'first'); git(cwd, 'push', '-u', 'origin', 'main')
    const service = new GitService()
    const writes = Array.from({ length: 4 }, (_, index) => {
      writeFileSync(join(cwd, `f${index}.txt`), `${index}\n`)
      return service.commit(cwd, USER, `commit ${index}`)
    })
    // Every commit after the first finds nothing left to stage, so only the first may succeed;
    // none may fail on Git's index lock, which concurrent `git add` runs would hit.
    const results = await Promise.allSettled(writes)
    const lockErrors = results.filter((result) => result.status === 'rejected' && /index\.lock/.test(String(result.reason)))
    expect(lockErrors).toEqual([])
    expect(git(cwd, 'status', '--porcelain')).toBe('')
  })

  it('pushes and fetches while another change holds the repository', async () => {
    const { cwd, origin } = fixture(); git(cwd, 'remote', 'add', 'origin', origin)
    commitFile(cwd, 'a.txt', 'first'); git(cwd, 'push', '-u', 'origin', 'main')
    commitFile(cwd, 'b.txt', 'second')
    const held = await acquireRepositoryLease(resolveRepositoryIdentity(cwd))
    try {
      await new GitService().push(cwd, USER)
      await new GitService().fetch(cwd, USER)
    } finally { held.release() }
    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(git(cwd, 'rev-parse', 'HEAD'))
  })
})

describe('Push and a rewrite of its branch', () => {
  /** A push that waits in its hook, with an unpushed commit on `main`. */
  async function pushing() {
    const { root, cwd, origin } = fixture(); git(cwd, 'remote', 'add', 'origin', origin)
    commitFile(cwd, 'a.txt', 'first'); git(cwd, 'push', '-u', 'origin', 'main'); commitFile(cwd, 'b.txt', 'second')
    const hooks = join(root, 'hooks'); mkdirSync(hooks)
    writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh\n: > '${hooks}/started'\nwhile [ ! -f '${hooks}/go' ]; do sleep 0.05; done\n`)
    chmodSync(join(hooks, 'pre-push'), 0o755); git(cwd, 'config', 'core.hooksPath', hooks)
    const push = new GitService().push(cwd, USER)
    while (!existsSync(join(hooks, 'started'))) await new Promise((resolve) => setTimeout(resolve, 20))
    return { root, cwd, origin, push, letGo: () => writeFileSync(join(hooks, 'go'), '') }
  }

  it('an amend from another profile waits for the push, however the folder is named', async () => {
    const { root, cwd, origin, push, letGo } = await pushing()
    const linked = join(root, 'linked'); symlinkSync(cwd, linked, 'junction')
    // Each profile has a service of its own.
    const amend = new GitService().commit(linked, USER, 'rewrite', { amend: true })
    void amend.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 600))
    letGo()
    await push
    await expect(amend).rejects.toMatchObject({ code: 'git_amend_pushed' })
    expect(git(origin, 'rev-parse', 'main')).toBe(git(cwd, 'rev-parse', 'main'))
  })

  it.each(['an amend', 'Undo last commit'])('%s that waited for the push refuses a branch it was not asked for', async (what) => {
    const { cwd, push, letGo } = await pushing()
    const service = new GitService()
    const rewrite = what === 'an amend' ? service.commit(cwd, USER, 'rewrite', { amend: true }) : service.undoLastCommit(cwd, USER, git(cwd, 'rev-parse', 'HEAD'))
    void rewrite.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 600))
    git(cwd, 'checkout', '-q', '-b', 'other'); commitFile(cwd, 'c.txt', 'third')
    const head = git(cwd, 'rev-parse', 'HEAD')
    letGo()
    await push
    await expect(rewrite).rejects.toMatchObject({ code: 'git_branch_changed' })
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(head)
  })
})

describe('GitService init', () => {
  it('makes a folder that is gone again only when the folder it was in is still there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-git-init-')); roots.push(root)
    const service = new GitService()
    // A removed worktree: its folder is gone, the one it was in is not.
    const removed = join(root, 'removed')
    await service.init(removed, USER)
    expect((await service.getStatus(removed)).isRepo).toBe(true)
    // A folder on a drive that is not connected: nothing above it is there, so nothing is made.
    const unplugged = join(root, 'unplugged-drive', 'project')
    await expect(service.init(unplugged, USER)).rejects.toMatchObject({ code: 'git_init_no_folder' })
    expect(existsSync(join(root, 'unplugged-drive'))).toBe(false)
  })
})

describe('GitService lease', () => {
  it('waits for the repository mutation lease, which every worktree shares', async () => {
    const { root, cwd } = fixture(); commitFile(cwd, 'a.txt', 'first')
    const linked = join(root, 'linked'); git(cwd, 'worktree', 'add', '-q', '-b', 'other', linked)
    // Another holder, here the lease taken through a linked worktree of the same repository.
    const held = await acquireRepositoryLease(resolveRepositoryIdentity(linked))
    writeFileSync(join(cwd, 'b.txt'), 'b\n')
    let done = false
    const committing = new GitService().commit(cwd, USER, 'second').then(() => { done = true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(done).toBe(false)
    held.release()
    await committing
    expect(git(cwd, 'log', '-1', '--format=%s')).toBe('second')
  })

  it('runs inside a Git action that already holds the lease instead of waiting on itself', async () => {
    const { root, cwd, origin } = fixture(); git(cwd, 'remote', 'add', 'origin', origin)
    commitFile(cwd, 'a.txt', 'first')
    const threadDir = join(root, 'thread'); mkdirSync(threadDir)
    await withGitMutationLocks(threadDir, cwd, 'test-push', () => new GitService().push(cwd, USER))
    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(git(cwd, 'rev-parse', 'HEAD'))
  })

  it('a step of an action that holds the lease goes ahead of a change in line for it', async () => {
    const { root, cwd } = fixture(); commitFile(cwd, 'a.txt', 'first')
    const threadDir = join(root, 'thread'); mkdirSync(threadDir)
    const service = new GitService()
    let held!: () => void
    const inLine = new Promise<void>((resolve) => { held = resolve }).then(() => service.createBranch(cwd, USER, 'later'))
    await withGitMutationLocks(threadDir, cwd, 'test-commit', async () => {
      held()
      await new Promise((resolve) => setTimeout(resolve, 300))
      writeFileSync(join(cwd, 'b.txt'), 'b\n')
      await service.commit(cwd, USER, 'second')
    })
    await inLine
    expect(git(cwd, 'log', '-1', '--format=%s', 'main')).toBe('second')
  }, 15_000)

  it('covers two service instances, as the desktop app and the background service run', async () => {
    const { cwd, origin } = fixture(); git(cwd, 'remote', 'add', 'origin', origin)
    commitFile(cwd, 'a.txt', 'first'); git(cwd, 'push', '-u', 'origin', 'main')
    const results = await Promise.allSettled(Array.from({ length: 4 }, (_, index) => {
      writeFileSync(join(cwd, `f${index}.txt`), `${index}\n`)
      return new GitService().commit(cwd, USER, `commit ${index}`)
    }))
    expect(results.filter((result) => result.status === 'rejected' && /index\.lock/.test(String(result.reason)))).toEqual([])
    expect(git(cwd, 'status', '--porcelain')).toBe('')
  })
})
