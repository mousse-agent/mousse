/**
 * Save, then delete, and bring back (`worktreeSave.ts`) on real repositories.
 *
 * Inputs that change the outcome:
 * - file kinds: a changed tracked file, an untracked file in a new folder, a staged change, a small ignored file, an
 *   executable bit, a link, mixed line endings, paths starting with whitespace or a quote, `node_modules` (trimmed, never saved)
 * - stops: at every step from the save to `saved` (`stops` below); a file written after the save. What a power loss
 *   leaves of the save itself is in saveOnDisk.test.ts.
 * - the path meanwhile: free, or taken by a folder, an empty folder, a file, a link or a worktree of the repository
 * - others at the same time: a commit or a staged change during the save, the repository's lease, a second finish
 * - the branch: still at the saved commit (comes back on it), moved on (comes back detached); never deleted
 * - can't save: a merge in progress, a folder whose files may not be deleted, a submodule's repository, too many bytes
 */
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentityAsync } from '../src/mms/git/RepositoryIdentity'
import { finishSweepAsync, folderIdAsync, bringBackSavedAsync, releaseUnusedWorktreeAsync, saveWorktreeAsync, sweepWorktreeAsync } from '../src/mms/worktree/worktreeSave'
import { resolveOwnedThreadWorkspace } from '../src/mms/workspace/WorkflowWorkspace'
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
  // The save's ref goes once the worktree is back, and its files on the disk.
  await vi.waitFor(() => expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe(''))
})

test.each<[string, (path: string) => void]>([
  ['made executable', (path) => chmodSync(join(path, 'a.txt'), 0o755)],
  ['made executable, staged', (path) => { chmodSync(join(path, 'a.txt'), 0o755); git(path, ['add', 'a.txt']) }],
  ['no longer executable', (path) => chmodSync(join(path, 'tool.sh'), 0o644)],
  ['no longer executable, staged, then executable again', (path) => { chmodSync(join(path, 'tool.sh'), 0o644); git(path, ['add', 'tool.sh']); chmodSync(join(path, 'tool.sh'), 0o755) }],
  ['executable and edited', (path) => { chmodSync(join(path, 'a.txt'), 0o755); writeFileSync(join(path, 'a.txt'), 'edited\n') }],
  ['a link with the same bytes', (path) => { rmSync(join(path, 'name')); symlinkSync('a.txt', join(path, 'name')) }],
  ['a file with a link’s bytes', (path) => { rmSync(join(path, 'alias')); writeFileSync(join(path, 'alias'), 'a.txt') }],
  ['a link to another file', (path) => { rmSync(join(path, 'alias')); symlinkSync('b.txt', join(path, 'alias')) }],
  ['a folder where a link to one was', (path) => { rmSync(join(path, 'docs')); mkdirSync(join(path, 'docs')); writeFileSync(join(path, 'docs', 'page.md'), 'mine\n') }],
  ['a link where a folder was', (path) => { rmSync(join(path, 'shared'), { recursive: true }); symlinkSync('docs', join(path, 'shared')) }]
])('a tracked file that is %s comes back so', async (_what, change) => {
  const f = await fixture()
  writeFileSync(join(f.path, 'tool.sh'), '#!/bin/sh\n'); chmodSync(join(f.path, 'tool.sh'), 0o755)
  writeFileSync(join(f.path, 'name'), 'a.txt'); symlinkSync('a.txt', join(f.path, 'alias'))
  mkdirSync(join(f.path, 'shared')); writeFileSync(join(f.path, 'shared', 'page.md'), 'shared\n'); symlinkSync('shared', join(f.path, 'docs'))
  git(f.path, ['add', '.']); git(f.path, ['commit', '-qm', 'more'])
  change(f.path)
  const state = () => ({ files: filesOf(f.path), status: git(f.path, ['status', '--porcelain=v1']), index: git(f.path, ['ls-files', '-s']) })
  const before = state()
  expect(before.status).not.toBe('')
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toHaveProperty('saved')
  await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
  expect(state()).toEqual(before)
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

/**
 * A worktree whose HEAD has files Git writes with other line endings than they were committed with. `mixed.txt` and
 * `other.txt` were committed with both kinds before `.gitattributes` came: what Git writes for them does not read as
 * HEAD's version again. `plain.txt`, `sub/plain.txt` and `z.txt` do.
 */
async function lineEndings() {
  const f = await fixture()
  for (const name of ['mixed.txt', 'other.txt']) writeFileSync(join(f.path, name), 'a\r\nb\nc\r\n')
  mkdirSync(join(f.path, 'sub')); for (const name of ['plain.txt', 'sub/plain.txt', 'z.txt']) writeFileSync(join(f.path, name), 'a\nb\n')
  git(f.path, ['add', '.']); git(f.path, ['commit', '-qm', 'files'])
  writeFileSync(join(f.path, '.gitattributes'), '*.txt text eol=crlf\n'); git(f.path, ['add', '.gitattributes']); git(f.path, ['commit', '-qm', 'attributes'])
  // As a new worktree has them.
  for (const name of git(f.path, ['ls-files', '*.txt']).split('\n')) rmSync(join(f.path, name))
  git(f.path, ['checkout', '-q', 'HEAD', '--', '.'])
  expect(readFileSync(join(f.path, 'mixed.txt'), 'utf8')).toBe('a\r\nb\r\nc\r\n')
  expect(git(f.path, ['hash-object', 'mixed.txt'])).not.toBe(git(f.path, ['rev-parse', 'HEAD:mixed.txt']))
  const state = () => ({ files: filesOf(f.path), status: git(f.path, ['status', '--porcelain=v1']), index: git(f.path, ['ls-files', '-s']), staged: git(f.path, ['diff', '--cached']) })
  const sweep = async () => expect(await sweepWorktreeAsync({ list: f.list, record: (await f.list.get(f.record.id))!, stillDue: () => undefined })).toHaveProperty('saved')
  const back = async (add = f.add) => bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add })
  const refs = () => git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])
  return { ...f, state, sweep, back, refs, edit: (name: string, text = 'a\r\nb\r\nc\r\nMY EDIT\r\n') => writeFileSync(join(f.path, name), text) }
}

test.each<[string, (f: Awaited<ReturnType<typeof lineEndings>>) => void]>([
  ['edited', (f) => f.edit('mixed.txt')],
  ['edited and deleted under names starting with whitespace or a quote', (f) => {
    const folder = process.platform === 'win32' ? ' dir' : '\tdir'
    mkdirSync(join(f.path, folder))
    git(f.path, ['mv', 'mixed.txt', ' run.txt'])
    git(f.path, ['mv', 'other.txt', `${folder}/gone.txt`])
    if (process.platform !== 'win32') git(f.path, ['mv', 'plain.txt', '"quoted.txt'])
    git(f.path, ['commit', '-qm', 'rename'])
    f.edit(' run.txt')
    if (process.platform !== 'win32') f.edit('"quoted.txt')
    rmSync(join(f.path, folder, 'gone.txt'))
  }],
  ['edited and staged, then edited again', (f) => { f.edit('mixed.txt'); git(f.path, ['add', 'mixed.txt']); f.edit('mixed.txt', 'a\r\nagain\n') }],
  ['deleted, and one edited', (f) => { rmSync(join(f.path, 'mixed.txt')); f.edit('other.txt') }],
  ['executable', (f) => chmodSync(join(f.path, 'mixed.txt'), 0o755)],
  ['a link', (f) => { rmSync(join(f.path, 'mixed.txt')); symlinkSync('other.txt', join(f.path, 'mixed.txt')) }],
  ['edited, with .gitattributes deleted', (f) => { f.edit('mixed.txt'); f.edit('plain.txt'); rmSync(join(f.path, '.gitattributes')) }],
  ['edited, with .gitattributes changed', (f) => { f.edit('mixed.txt'); f.edit('plain.txt'); f.edit('.gitattributes', '# none\n') }]
])('a file Git writes with other bytes than it reads back, %s, comes back so, each time', async (_what, change) => {
  const f = await lineEndings()
  change(f)
  const before = f.state()
  for (let round = 1; round <= 2; round++) {
    await f.sweep()
    expect(existsSync(f.path)).toBe(false)
    await f.back()
    expect(f.state(), `round ${round}`).toEqual(before)
    expect(f.refs()).toBe('')
  }
})

test('a bring back cut short goes on with such files, and leaves the one a person changed since', async () => {
  const f = await lineEndings()
  for (const name of ['mixed.txt', 'other.txt', 'plain.txt']) f.edit(name)
  const before = f.state()
  await f.sweep()
  // Cut short right after Git made the folder.
  await f.add([f.path, 'feature'])
  await f.back()
  expect(f.state()).toEqual(before); expect(f.refs()).toBe('')

  await f.sweep(); await f.add([f.path, 'feature'])
  f.edit('other.txt', 'a\r\nb\r\nmine\r\n')
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try { await f.back() } finally { warned.mockRestore() }
  expect(f.state().files).toEqual({ ...before.files, 'other.txt': 'a\r\nb\r\nmine\r\n' })
  expect(git(f.repo, ['cat-file', 'blob', `${f.refs().split(' ')[0]}:other.txt`])).toContain('MY EDIT')
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each<[string, (f: Awaited<ReturnType<typeof lineEndings>>) => void]>([
  ['changes', (f) => f.edit('.gitattributes', '# none\n')], ['does not have', (f) => rmSync(join(f.path, '.gitattributes'))]
])('a bring back cut short while it writes knows HEAD\'s files by HEAD\'s .gitattributes, which the save %s', async (_what, change) => {
  const f = await lineEndings()
  for (const name of ['mixed.txt', 'plain.txt', 'sub/plain.txt', 'z.txt']) f.edit(name)
  change(f)
  const before = f.state()
  await f.sweep()
  // The files before `sub` are written, that one cannot be, and those after it are not.
  await expect(f.back((target) => f.add(target).then(() => chmodSync(join(f.path, 'sub'), 0o555)))).rejects.toThrow('EACCES')
  chmodSync(join(f.path, 'sub'), 0o755)
  expect(filesOf(f.path)).toMatchObject({ 'mixed.txt': before.files['mixed.txt'], 'z.txt': 'a\r\nb\r\n' })
  await f.back()
  expect(f.state()).toEqual(before); expect(f.refs()).toBe('')
})

test('what a person changed after a bring back was cut short stays, and so does the save, which has what they replaced', async () => {
  const f = await fixture()
  symlinkSync('a.txt', join(f.path, 'alias')); mkdirSync(join(f.path, 'folder')); writeFileSync(join(f.path, 'folder', 'x.txt'), 'x\n')
  git(f.path, ['add', '.']); git(f.path, ['commit', '-qm', 'more'])
  // Saved: two edits, a link to another file, and a file where a folder was.
  writeFileSync(join(f.path, 'a.txt'), 'saved a\n'); writeFileSync(join(f.path, 'b.txt'), 'saved b\n'); writeFileSync(join(f.path, 'gone.txt'), 'saved gone\n')
  rmSync(join(f.path, 'alias')); symlinkSync('b.txt', join(f.path, 'alias'))
  rmSync(join(f.path, 'folder'), { recursive: true }); writeFileSync(join(f.path, 'folder'), 'saved folder\n')
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toHaveProperty('saved')
  const saved = (await f.list.get(f.record.id))!
  // Cut short right after Git made the folder, with HEAD's files in it. Then the person works in it.
  await f.add([f.path, 'feature'])
  chmodSync(join(f.path, 'a.txt'), 0o755); writeFileSync(join(f.path, 'b.txt'), 'mine\n')
  rmSync(join(f.path, 'alias')); symlinkSync('gone.txt', join(f.path, 'alias')); writeFileSync(join(f.path, 'folder', 'mine.txt'), 'mine\n')
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try { expect(await bringBackSavedAsync({ list: f.list, record: saved, add: f.add })).toMatchObject({ state: { kind: 'live' } }) }
  finally { warned.mockRestore() }
  expect(filesOf(f.path)).toMatchObject({ 'a.txt': 'x:first\n', 'b.txt': 'mine\n', alias: 'link:gone.txt', 'folder/mine.txt': 'mine\n', 'gone.txt': 'saved gone\n' })
  const save = git(f.repo, ['for-each-ref', '--format=%(objectname)', 'refs/mousse/saved/'])
  expect(git(f.repo, ['show', `${save}:b.txt`])).toBe('saved b')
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

/** What each step of a sweep leaves on disk when the service stops right after it, from the save to right before `saved`. */
const stops: Array<[string, 'live' | 'sweeping', (f: Awaited<ReturnType<typeof fixture>>, aside: string) => void]> = [
  ['the save, before the record says so', 'live', () => undefined],
  ['the record, before the rename', 'sweeping', () => undefined],
  ['the rename, before the first file goes', 'sweeping', (f, aside) => renameSync(f.path, aside)],
  ['all files but the .git file', 'sweeping', (f, aside) => { renameSync(f.path, aside); for (const name of readdirSync(aside)) if (name !== '.git') rmSync(join(aside, name), { recursive: true }) }],
  ['the folder, before Git unregisters it', 'sweeping', (f) => rmSync(f.path, { recursive: true })],
  ['Git\'s registration, before the record says saved', 'sweeping', (f) => { rmSync(f.path, { recursive: true }); git(f.repo, ['worktree', 'remove', f.path]) }]
]

test.each(stops)('a stop right after %s is finished at the next start, and every file comes back', async (name, state, leave) => {
  const f = await fixture()
  dirty(f.path)
  const before = filesOf(f.path), staged = git(f.path, ['diff', '--cached'])
  const saved = await saveWorktreeAsync(f.path, f.record.id)
  if ('cannot' in saved) throw new Error(saved.cannot)
  const aside = join(dirname(f.path), '.main.sweep-0a0a0a0a')
  if (state === 'sweeping') await f.list.changeState(f.record.id, ['live'], { kind: 'sweeping', at: new Date().toISOString(), save: saved.save, aside, folder: await folderIdAsync(f.path), commonDir: saved.commonDir })
  leave(f, aside)

  const list = new WorktreeList(f.home)
  const found = (await list.get(f.record.id))!
  expect(found.state.kind).toBe(state)
  if (state === 'sweeping') {
    const finished = await finishSweepAsync({ list, record: found })
    // A folder never renamed is still the worktree, with nothing deleted.
    expect(finished).toHaveProperty(name === 'the record, before the rename' ? 'restored' : 'saved')
    expect(readdirSync(dirname(f.path))).toEqual('restored' in finished ? ['main'] : [])
  }
  const now = (await list.get(f.record.id))!
  if (now.state.kind === 'live') {
    expect(filesOf(f.path)).toEqual(before)
    expect(await sweepWorktreeAsync({ list, record: now, stillDue: () => undefined })).toHaveProperty('saved')
  }
  await bringBackSavedAsync({ list, record: (await list.get(f.record.id))!, add: f.add })
  expect(filesOf(f.path)).toEqual(before)
  expect(git(f.path, ['diff', '--cached'])).toBe(staged)
  expect(git(f.path, ['branch', '--show-current'])).toBe('feature')
}, 60_000)

test('a stop right before the rename leaves the worktree to the person, who goes on working in it, and nothing of that is undone', async () => {
  const f = await fixture()
  dirty(f.path)
  const saved = await saveWorktreeAsync(f.path, f.record.id)
  if ('cannot' in saved) throw new Error(saved.cannot)
  await f.list.changeState(f.record.id, ['live'], { kind: 'sweeping', at: new Date().toISOString(), save: saved.save, aside: join(dirname(f.path), '.main.sweep-0a0a0a0a'), folder: await folderIdAsync(f.path), commonDir: saved.commonDir })
  writeFileSync(join(f.path, 'c.txt'), 'committed since\n'); git(f.path, ['add', 'c.txt']); git(f.path, ['commit', '-qm', 'since'])
  git(f.path, ['checkout', '-q', '--', 'a.txt']); rmSync(join(f.path, 'run.sh'))
  writeFileSync(join(f.path, 'b.txt'), 'staged since\n'); git(f.path, ['add', 'b.txt']); writeFileSync(join(f.path, 'b.txt'), 'and changed\n')
  const before = [filesOf(f.path), git(f.path, ['status', '--porcelain']), git(f.path, ['diff', '--cached']), git(f.path, ['rev-parse', 'HEAD'])]

  const back = await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: () => Promise.reject(new Error('it is there')) })
  expect(back.state.kind).toBe('live')
  expect([filesOf(f.path), git(f.path, ['status', '--porcelain']), git(f.path, ['diff', '--cached']), git(f.path, ['rev-parse', 'HEAD'])]).toEqual(before)
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

test.each<[string, (path: string, elsewhere: string) => void]>([
  ['a folder', (path) => { mkdirSync(join(path, 'build'), { recursive: true }); writeFileSync(join(path, 'build', 'a.txt'), 'made by a build\n') }],
  ['an empty folder', (path) => mkdirSync(path)],
  ['a file', (path) => writeFileSync(path, 'a file\n')],
  ['a link', (path, elsewhere) => symlinkSync(elsewhere, path, 'junction')]
])('%s made at the path during the delete does not stop it, and is renamed beside the worktree that comes back', async (name, make) => {
  const f = await fixture()
  dirty(f.path)
  const before = filesOf(f.path)
  const elsewhere = join(f.root, 'elsewhere'); mkdirSync(elsewhere); writeFileSync(join(elsewhere, 'theirs.txt'), 'theirs\n')
  // Another worktree whose folder is out of reach for now: unregistering this one must not forget it.
  const away = join(f.root, 'away'); git(f.repo, ['worktree', 'add', '-q', '-b', 'away', away]); renameSync(away, `${away}-unplugged`)
  let made = false
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined, beforeRemove: () => { if (!made) { made = true; make(f.path, elsewhere) } } })).toHaveProperty('saved')
  const listed = git(f.repo, ['worktree', 'list', '--porcelain'])
  expect(listed).not.toContain(f.path)
  expect(listed).toContain(away)
  const beside = (path: string) => lstatSync(path).isDirectory() ? filesOf(path) : lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path, 'utf8')
  const theirs = beside(f.path)

  const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const moved: string[] = []
  try {
    await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add, movedAside: (to) => { moved.push(to) } })
    if (name !== 'an empty folder') expect(warned).toHaveBeenCalledWith(expect.any(String), { path: f.path, kept: moved[0] })
  } finally { warned.mockRestore() }
  expect(filesOf(f.path)).toEqual(before)
  expect(readdirSync(dirname(f.path)).map((entry) => join(dirname(f.path), entry)).sort()).toEqual([f.path, ...moved].sort())
  expect(moved).toHaveLength(name === 'an empty folder' ? 0 : 1)
  if (moved[0]) expect(beside(moved[0])).toEqual(theirs)
  expect(readFileSync(join(elsewhere, 'theirs.txt'), 'utf8')).toBe('theirs\n')
}, 60_000)

test('a worktree the person added at the path during the delete keeps its registration and its files', async () => {
  const f = await fixture()
  dirty(f.path)
  const before = filesOf(f.path)
  let made = false
  const swept = await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined, beforeRemove: () => { if (!made) { made = true; git(f.repo, ['worktree', 'add', '-q', '--force', '-b', 'theirs', f.path]) } } })
  expect(swept).toMatchObject({ kept: expect.stringContaining(f.path) })
  expect(git(f.path, ['branch', '--show-current'])).toBe('theirs')
  expect(readFileSync(join(f.path, 'a.txt'), 'utf8')).toBe('first\n')
  // The worktree there lacks what the delete took, which is only in the save: it stays saved, and comes back on use.
  expect(await finishSweepAsync({ list: f.list, record: (await f.list.get(f.record.id))! })).toHaveProperty('saved')
  expect(git(f.path, ['branch', '--show-current'])).toBe('theirs')
  writeFileSync(join(f.path, 'theirs.txt'), 'theirs\n')
  await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: () => Promise.reject(new Error('it is there')) })
  expect(filesOf(f.path)).toEqual({ ...before, 'theirs.txt': 'theirs\n' })
})

test('a worktree of a project with a submodule comes back with its files, and again after a second time', async () => {
  const f = await fixture()
  // Git leaves a submodule as an empty folder in a new worktree.
  git(f.path, ['update-index', '--add', '--cacheinfo', `160000,${git(f.repo, ['rev-parse', 'HEAD'])},sub`]); git(f.path, ['commit', '-qm', 'a submodule'])
  mkdirSync(join(f.path, 'sub'))
  dirty(f.path)
  const before = filesOf(f.path), status = git(f.path, ['status', '--porcelain'])
  for (let time = 1; time <= 2; time++) {
    expect(await sweepWorktreeAsync({ list: f.list, record: (await f.list.get(f.record.id))!, stillDue: () => undefined })).toHaveProperty('saved')
    await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
    expect(filesOf(f.path)).toEqual(before)
    expect(git(f.path, ['status', '--porcelain'])).toBe(status)
    expect(readdirSync(join(f.path, 'sub'))).toEqual([])
    await vi.waitFor(() => expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe(''))
  }
})

// Each would be found only once the folder is half deleted, or not at all.
test.each<[string, string, boolean, (f: Awaited<ReturnType<typeof fixture>>) => void]>([
  ['a folder whose files may not be deleted', 'Mousse may not delete files in locked/ro', process.platform === 'win32' || process.getuid?.() === 0, (f) => {
    mkdirSync(join(f.path, 'empty'), { mode: 0o555 })
    mkdirSync(join(f.path, 'locked', 'ro'), { recursive: true }); writeFileSync(join(f.path, 'locked', 'ro', 'x.txt'), 'x'); chmodSync(join(f.path, 'locked', 'ro'), 0o555)
    undo.push(() => chmodSync(join(f.path, 'locked', 'ro'), 0o755))
  }],
  ["a submodule's repository, its files taken out", 'Contains another repository (a submodule)', false, (f) => { mkdirSync(join(git(f.path, ['rev-parse', '--absolute-git-dir']), 'modules', 'sub'), { recursive: true }) }]
])('%s keeps the worktree whole', async (_name, cannot, skipped, make) => {
  if (skipped) return
  const f = await fixture()
  dirty(f.path); make(f)
  const before = filesOf(f.path)
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toEqual({ cannot })
  expect(filesOf(f.path)).toEqual(before)
  expect((await f.list.get(f.record.id))!.state.kind).toBe('live')
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

test('files that are hard links of each other go in one delete', async () => {
  const f = await fixture()
  for (let pair = 0; pair < 8; pair++) { writeFileSync(join(f.path, `one-${pair}.txt`), `pair ${pair}\n`); linkSync(join(f.path, `one-${pair}.txt`), join(f.path, `two-${pair}.txt`)) }
  const before = filesOf(f.path)
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toHaveProperty('saved')
  await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
  expect(filesOf(f.path)).toEqual(before)
})

test.each<[string, (path: string) => void]>([
  ['a commit', (path) => { git(path, ['add', 'notes']); git(path, ['commit', '-qm', 'made meanwhile']) }],
  ['a staged change', (path) => { git(path, ['add', 'a.txt']) }],
  ['another branch', (path) => { git(path, ['checkout', '-q', '-b', 'other']) }]
])('%s made while the files were being saved, which the save does not hold, keeps the worktree', async (_name, change) => {
  const f = await fixture()
  dirty(f.path)
  const swept = await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined, afterSave: async () => { change(f.path); return undefined } })
  expect(swept).toEqual({ kept: 'The worktree changed while it was being saved' })
  expect((await f.list.get(f.record.id))!.state.kind).toBe('live')
  expect(readFileSync(join(f.path, 'notes', 'todo.md'), 'utf8')).toBe('untracked\n')
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

test('while the files are deleted, another operation gets the repository, and a second finish of the same worktree is refused', async () => {
  const f = await fixture()
  dirty(f.path)
  const events: string[] = []
  const identity = await resolveRepositoryIdentityAsync(f.repo)
  let other: Promise<void> | undefined, second: ReturnType<typeof finishSweepAsync> | undefined
  const swept = await sweepWorktreeAsync({
    list: f.list, record: f.record, stillDue: () => undefined,
    beforeRemove: () => {
      events.push('removed')
      other ??= acquireRepositoryLease(identity).then((lease) => { events.push('leased'); setImmediate(() => { events.push('released'); lease.release() }) })
      second ??= f.list.get(f.record.id).then((record) => finishSweepAsync({ list: f.list, record: record! }))
    }
  })
  await other
  expect(swept).toHaveProperty('saved')
  expect(events.indexOf('leased')).toBeGreaterThan(0)
  expect(events.indexOf('leased')).toBeLessThan(events.lastIndexOf('removed'))
  expect(await second).toEqual({ kept: 'It is being saved or brought back now' })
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

/** A thread of profile p1 in the fixture's home, with a worktree its provision made. */
async function threadWorktree(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const thread = join(f.home, 'profiles', 'p1', 'thread-data', 'repositories', 'project', id); mkdirSync(thread, { recursive: true })
  writeFileSync(join(thread, 'meta.json'), JSON.stringify({ id }))
  const made = await new ThreadWorkspaceManager(thread).provision(id, 'main', f.repo)
  return { thread, made }
}

test('a worktree nobody claimed is released with its empty save, but one with an edit Git was told to ignore keeps its save', async () => {
  const untouched = (path: string) => async () => git(path, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching']) === '' ? undefined : 'written to'
  // Untouched: saved, deleted, and the empty save and the record go.
  const clean = await fixture()
  const released = await releaseUnusedWorktreeAsync({ list: clean.list, path: clean.path, commonDir: join(clean.repo, '.git'), filters: true, untouched: untouched(clean.path), stillDue: () => undefined })
  expect(released).toEqual({ released: true })
  expect(existsSync(clean.path)).toBe(false)
  expect(await clean.list.get(clean.record.id)).toBeUndefined()
  expect(git(clean.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
  // An edit in a file marked assume-unchanged, which Git's status does not show: the save holds it and stays.
  const f = await fixture()
  git(f.path, ['update-index', '--assume-unchanged', 'a.txt'])
  writeFileSync(join(f.path, 'a.txt'), 'edited, status says nothing\n')
  expect(await untouched(f.path)()).toBeUndefined()
  const kept = await releaseUnusedWorktreeAsync({ list: f.list, path: f.path, commonDir: join(f.repo, '.git'), filters: true, untouched: untouched(f.path), stillDue: () => undefined })
  expect(kept).toHaveProperty('saved')
  const record = (await f.list.get(f.record.id))!
  expect(record.state.kind).toBe('saved')
  const commit = record.state.kind === 'saved' ? record.state.save.commit : ''
  expect(git(f.repo, ['cat-file', 'blob', `${commit}:a.txt`])).toBe('edited, status says nothing')
})

describe('with the fixture as the Mousse home', () => {
  const previous = process.env.MOUSSE_HOME
  afterEach(() => { if (previous === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previous })

  test.each([
    ['found lost by the start-up check', 'checked'],
    ['deleted while the service runs', 'running'],
    ['with no record: an older version retired it, or it was deleted before the list', 'unlisted']
  ] as const)('a worktree deleted outside Mousse (%s) is rebuilt for the next turn from the thread\'s latest turn snapshot', async (_name, how) => {
    const f = await fixture()
    process.env.MOUSSE_HOME = f.home
    const { thread, made } = await threadWorktree(f, 'lost-thread')
    // A turn wrote a file and its snapshot became the thread's latest.
    writeFileSync(join(made.worktreePath, 'turn.txt'), 'written in a turn\n')
    const snapshot = await takeSnapshotAsync(made.worktreePath, { reason: 'turn' })
    git(f.repo, ['update-ref', made.retainedRef, snapshot.sha])
    rmSync(made.worktreePath, { recursive: true, force: true })
    const list = worktreeListFor(f.home)
    if (how === 'checked') await list.check()
    if (how === 'unlisted') await list.forget((await list.atPath(made.worktreePath))!.id)
    expect((await list.atPath(made.worktreePath))?.state.kind).toBe(how === 'checked' ? 'lost' : how === 'running' ? 'live' : undefined)

    const context = await new WorkspaceResolver(thread, 'lost-thread', f.repo, 'worktree').resolve('agent', 'main')
    expect(context.workspacePath).toBe(made.worktreePath)
    expect(readFileSync(join(made.worktreePath, 'turn.txt'), 'utf8')).toBe('written in a turn\n')
    expect((await list.atPath(made.worktreePath))!.state.kind).toBe('live')
  })

  test('a thread whose worktree path was taken meanwhile gets its worktree back, and is told where the other folder is', async () => {
    const f = await fixture()
    process.env.MOUSSE_HOME = f.home
    const { thread, made } = await threadWorktree(f, 'taken-thread')
    writeFileSync(join(made.worktreePath, 'notes.md'), 'kept\n')
    const list = worktreeListFor(f.home)
    expect(await sweepWorktreeAsync({ list, record: (await list.atPath(made.worktreePath))!, stillDue: () => undefined })).toHaveProperty('saved')
    mkdirSync(made.worktreePath); writeFileSync(join(made.worktreePath, 'editor.json'), '{}')
    const notices: string[] = []
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try { await new ThreadWorkspaceManager(thread).restore(f.repo, undefined, undefined, ({ text }) => { notices.push(text) }) } finally { warned.mockRestore() }
    expect(readFileSync(join(made.worktreePath, 'notes.md'), 'utf8')).toBe('kept\n')
    expect(existsSync(join(made.worktreePath, 'editor.json'))).toBe(false)
    const beside = readdirSync(dirname(made.worktreePath)).map((name) => join(dirname(made.worktreePath), name)).find((path) => existsSync(join(path, 'editor.json')))!
    expect(notices).toEqual([expect.stringContaining(beside)])
  })

  test('a workflow on a thread whose worktree was saved brings it back before using it', async () => {
    const f = await fixture()
    process.env.MOUSSE_HOME = f.home
    const { made } = await threadWorktree(f, 'workflow-thread')
    writeFileSync(join(made.worktreePath, 'notes.md'), 'kept\n')
    const list = worktreeListFor(f.home)
    expect(await sweepWorktreeAsync({ list, record: (await list.atPath(made.worktreePath))!, stillDue: () => undefined })).toHaveProperty('saved')
    const thread = { id: 'workflow-thread', projectId: 'project' }
    const owner = { profileId: 'p1', threads: { getThread: () => thread, getThreadDir: () => join(f.home, 'profiles', 'p1', 'thread-data', 'repositories', 'project', 'workflow-thread') }, projects: { getProject: () => ({ id: 'project', path: f.repo }) } }
    const workspace = await resolveOwnedThreadWorkspace(owner as never, { profileId: 'p1', threadId: 'workflow-thread', projectId: 'project' })
    expect(workspace.workspacePath).toBe(made.worktreePath)
    expect(readFileSync(join(made.worktreePath, 'notes.md'), 'utf8')).toBe('kept\n')
  })
})

test('a bring back stopped after Git registered the worktree, before its files, is finished with every file', async () => {
  const f = await fixture()
  dirty(f.path)
  const before = filesOf(f.path)
  await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })
  // What a stop between registering and writing the files leaves: the worktree registered, its folder empty.
  git(f.repo, ['worktree', 'add', '-q', '--no-checkout', f.path, 'feature'])
  const back = await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: () => Promise.reject(new Error('already added')) })
  expect(back.state.kind).toBe('live')
  expect(filesOf(f.path)).toEqual(before)
})

test('a worktree with more changed bytes than a bring back can write is not saved, and leaves nothing in the repository', async () => {
  const f = await fixture()
  writeFileSync(join(f.path, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1))
  const objects = git(f.repo, ['count-objects'])
  expect(await saveWorktreeAsync(f.path, f.record.id, 1024 * 1024)).toEqual({ cannot: 'Cannot save: more than 1 MB of changed files' })
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
  expect(git(f.repo, ['count-objects'])).toBe(objects)
  expect(statSync(join(f.path, 'big.bin')).size).toBe(2 * 1024 * 1024)
})

test('names the ignored folder that is more than a save holds, not one that fits', async () => {
  const f = await fixture()
  writeFileSync(join(f.path, '.env'), 'SECRET=1\n')
  writeFileSync(join(f.repo, '.git', 'info', 'exclude'), 'assets-raw/\n')
  mkdirSync(join(f.path, 'assets-raw')); writeFileSync(join(f.path, 'assets-raw', 'photo.raw'), Buffer.alloc(17 * 1024 * 1024))
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toEqual({ cannot: 'Has more ignored files than can be saved (assets-raw/; at most 1000 files and 16 MB)' })
  expect(statSync(f.path).isDirectory()).toBe(true)
})
