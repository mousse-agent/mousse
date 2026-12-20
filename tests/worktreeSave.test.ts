/**
 * Save, then delete, and bring back (`worktreeSave.ts`) on real repositories.
 *
 * Inputs that change the outcome:
 * - file kinds: a changed tracked file, an untracked file in a new folder, a staged change, a small ignored file, an
 *   executable bit, a link, `node_modules` (trimmed, never saved)
 * - stops: after `sweeping` with the folder half deleted; a file written after the save
 * - the branch: still at the saved commit (comes back on it), moved on (comes back detached); never deleted
 * - can't save: a merge in progress
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { finishSweepAsync, bringBackSavedAsync, sweepWorktreeAsync } from '../src/mms/worktree/worktreeSave'
import { WorktreeList, worktreeListFor } from '../src/mms/worktree/WorktreeList'
import { takeSnapshotAsync } from '../src/mms/actions/snapshots'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { fixtureGit as git, ownedHome } from './support/fixtureGit'

const roots: string[] = []
const undo: Array<() => unknown> = []
afterEach(() => {
  for (const step of undo.splice(0)) step()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A repository, a worktree of it on branch `feature`, and a list that records the worktree. */
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-wtsave-'))); roots.push(root)
  const home = join(root, 'home'), repo = join(root, 'repo'), path = join(home, 'repositories', 'r', 'worktrees', 'threads', 't1', 'main')
  mkdirSync(home); mkdirSync(repo)
  undo.push(ownedHome(home))
  git(repo, ['init', '-q', '-b', 'main']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\n')
  writeFileSync(join(repo, 'a.txt'), 'first\n'); writeFileSync(join(repo, 'b.txt'), 'keep\n'); writeFileSync(join(repo, 'gone.txt'), 'deleted later\n')
  git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base'])
  git(repo, ['worktree', 'add', '-q', '-b', 'feature', path])
  const list = new WorktreeList(home)
  const record = await list.register({ path, repositoryId: 'r', branch: 'feature', owner: { kind: 'thread', profileId: 'p1', threadId: 't1' } })
  const add = (target: string[]) => { git(repo, ['worktree', 'add', '-q', ...target]); return Promise.resolve() }
  return { root, home, repo, path, list, record, add }
}

/** Every file and link under `root` (not `.git`), with its bytes or target and whether it is executable. */
function filesOf(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name), rel = relative(root, path)
      if (rel === '.git') continue
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`
      else if (stat.isDirectory()) walk(path)
      else out[rel] = `${stat.mode & 0o111 ? 'x:' : ''}${readFileSync(path, 'utf8')}`
    }
  }
  walk(root)
  return out
}

/** A worktree with every kind of change: tracked, untracked, staged, ignored, executable, link, and node_modules. */
function dirty(path: string): void {
  writeFileSync(join(path, 'a.txt'), 'changed, not staged\n')
  writeFileSync(join(path, 'b.txt'), 'staged change\n'); git(path, ['add', 'b.txt'])
  writeFileSync(join(path, 'b.txt'), 'staged, then changed again\n')
  rmSync(join(path, 'gone.txt'))
  mkdirSync(join(path, 'notes')); writeFileSync(join(path, 'notes', 'todo.md'), 'untracked\n')
  writeFileSync(join(path, 'run.sh'), '#!/bin/sh\necho hi\n'); chmodSync(join(path, 'run.sh'), 0o755)
  symlinkSync('a.txt', join(path, 'alias'))
  writeFileSync(join(path, '.env'), 'SECRET=1\n')
}

test('a saved and deleted worktree comes back with the same files, staged state, branch and commit, and its branch was free meanwhile', async () => {
  const f = await fixture()
  dirty(f.path)
  const before = filesOf(f.path)
  const head = git(f.path, ['rev-parse', 'HEAD'])
  const staged = git(f.path, ['diff', '--cached', '--name-status'])

  const swept = await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })
  expect(swept).toMatchObject({ saved: { state: { kind: 'saved' } } })
  expect(existsSync(f.path)).toBe(false)
  // Git no longer registers it, so the branch is free; the branch itself is kept.
  expect(git(f.repo, ['worktree', 'list', '--porcelain'])).not.toContain(f.path)
  expect(git(f.repo, ['rev-parse', 'refs/heads/feature'])).toBe(head)
  expect(readdirSync(join(f.path, '..'))).toEqual([])
  git(f.repo, ['checkout', '-q', 'feature']); git(f.repo, ['checkout', '-q', 'main'])

  const back = await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
  expect(back.state.kind).toBe('live')
  expect(filesOf(f.path)).toEqual(before)
  expect(git(f.path, ['rev-parse', 'HEAD'])).toBe(head)
  expect(git(f.path, ['branch', '--show-current'])).toBe('feature')
  expect(git(f.path, ['diff', '--cached', '--name-status'])).toBe(staged)
  // The save's ref goes once the worktree is back.
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

test('a delete stopped half way loses nothing, and a file written after the save is kept and comes back', async () => {
  const f = await fixture()
  dirty(f.path)
  let removed = 0
  const stop = (): void => { if (++removed === 3) throw Object.assign(new Error('stopped'), { code: 'EBUSY' }) }
  const swept = await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined, beforeRemove: stop })
  expect(swept).toMatchObject({ kept: expect.stringContaining('in use') })
  const half = (await f.list.get(f.record.id))!
  expect(half.state.kind).toBe('sweeping')
  if (half.state.kind !== 'sweeping') return
  // Written into what is left after the save: the delete keeps it.
  writeFileSync(join(half.state.aside, 'a.txt'), 'written after the save\n')

  expect(await finishSweepAsync({ list: f.list, record: half })).toMatchObject({ saved: { state: { kind: 'saved' } } })
  expect(existsSync(half.state.aside)).toBe(false)
  await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
  expect(readFileSync(join(f.path, 'a.txt'), 'utf8')).toBe('written after the save\n')
  expect(readFileSync(join(f.path, 'notes', 'todo.md'), 'utf8')).toBe('untracked\n')
})

test('it comes back detached at the saved commit when its branch moved on, and a merge in progress cannot be saved', async () => {
  const f = await fixture()
  dirty(f.path)
  const head = git(f.path, ['rev-parse', 'HEAD'])
  await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })
  git(f.repo, ['branch', '-f', 'feature', 'main~0'])
  writeFileSync(join(f.repo, 'c.txt'), 'c\n'); git(f.repo, ['add', 'c.txt']); git(f.repo, ['commit', '-qm', 'more']); git(f.repo, ['branch', '-f', 'feature', 'HEAD'])
  await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
  expect(git(f.path, ['rev-parse', 'HEAD'])).toBe(head)
  expect(git(f.path, ['branch', '--show-current'])).toBe('')

  git(f.path, ['checkout', '-q', '--', '.'])
  git(f.path, ['reset', '-q', '--hard'])
  git(f.path, ['checkout', '-q', '-b', 'side'])
  writeFileSync(join(f.path, 'a.txt'), 'side\n'); git(f.path, ['commit', '-qam', 'side'])
  git(f.path, ['checkout', '-q', '--detach', 'main'])
  writeFileSync(join(f.path, 'a.txt'), 'main side\n'); git(f.path, ['commit', '-qam', 'main side'])
  try { git(f.path, ['merge', 'side']) } catch { /* A conflict leaves the merge in progress. */ }
  const record = (await f.list.get(f.record.id))!
  expect(await sweepWorktreeAsync({ list: f.list, record, stillDue: () => undefined })).toMatchObject({ cannot: expect.stringMatching(/merge|conflict/i) })
  expect(statSync(f.path).isDirectory()).toBe(true)
  expect((await f.list.get(f.record.id))!.state.kind).toBe('live')
})

test('a worktree deleted outside Mousse (lost) is rebuilt for the next turn from the thread\'s latest turn snapshot', async () => {
  const f = await fixture()
  const previous = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = f.home
  try {
    const thread = join(f.home, 'profiles', 'p1', 'thread-data', 'repositories', 'project', 'lost-thread'); mkdirSync(thread, { recursive: true })
    writeFileSync(join(thread, 'meta.json'), JSON.stringify({ id: 'lost-thread' }))
    const manager = new ThreadWorkspaceManager(thread)
    const made = await manager.provision('lost-thread', 'main', f.repo)
    // A turn wrote a file and its snapshot became the thread's latest.
    writeFileSync(join(made.worktreePath, 'turn.txt'), 'written in a turn\n')
    const snapshot = await takeSnapshotAsync(made.worktreePath, { reason: 'turn' })
    git(f.repo, ['update-ref', made.retainedRef, snapshot.sha])
    // Deleted by hand; the start-up check finds it lost.
    rmSync(made.worktreePath, { recursive: true, force: true })
    const list = worktreeListFor(f.home)
    await list.check()
    expect((await list.atPath(made.worktreePath))!.state.kind).toBe('lost')

    const context = await new WorkspaceResolver(thread, 'lost-thread', f.repo, 'worktree').resolve('agent', 'main')
    expect(context.workspacePath).toBe(made.worktreePath)
    expect(readFileSync(join(made.worktreePath, 'turn.txt'), 'utf8')).toBe('written in a turn\n')
    expect((await list.atPath(made.worktreePath))!.state.kind).toBe('live')
  } finally {
    if (previous === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previous
  }
})
