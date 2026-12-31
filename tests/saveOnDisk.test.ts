/**
 * A save survives a power loss (`saveOnDisk.ts`, `worktreeSave.ts`), on real repositories.
 *
 * What a power loss leaves is worked out from what was synced: the mock below notes each file's and folder's sync, and
 * `losePower` empties every file and drops every folder entry in the repository and the list that was written since and not
 * synced. The deleted files stay deleted, which is the worst the disk can do.
 *
 * Inputs that change the outcome:
 * - how many objects the save needs: few (each synced), many (one pack)
 * - who wrote them: the save, or a commit and a `git add` seconds before it
 * - where Git keeps refs: a file each, or reftable
 * - an object already there and empty, as an earlier power loss left it, which Git takes for written
 * - a sync that fails: of an object, the ref, a folder
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { bringBackSavedAsync, sweepWorktreeAsync } from '../src/mms/worktree/worktreeSave'
import { WorktreeList } from '../src/mms/worktree/WorktreeList'
import { fixtureGit as git, ownedHome } from './support/fixtureGit'

const disk = vi.hoisted(() => ({ synced: (_path: string): void => undefined, fails: (_path: string): boolean => false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const open = async (path: string, ...rest: []): Promise<FileHandle> => {
    const handle = await actual.open(path, ...rest)
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      if (disk.fails(path)) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
      await sync()
      disk.synced(path)
    }
    return handle
  }
  return { ...actual, open, default: { ...actual, open } }
})

const roots: string[] = []
const undo: Array<() => unknown> = []
afterEach(() => {
  disk.synced = () => undefined
  disk.fails = () => false
  for (const step of undo.splice(0)) step()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(init: string[] = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-ondisk-'))); roots.push(root)
  const home = join(root, 'home'), repo = join(root, 'repo'), path = join(home, 'repositories', 'r', 'worktrees', 'threads', 't1', 'main')
  mkdirSync(home); mkdirSync(repo)
  undo.push(ownedHome(home))
  git(repo, ['init', '-q', '-b', 'main', ...init]); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  writeFileSync(join(repo, 'a.txt'), 'first\n'); writeFileSync(join(repo, 'b.txt'), 'keep\n')
  git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base'])
  git(repo, ['worktree', 'add', '-q', '-b', 'feature', path])
  const list = new WorktreeList(home)
  const record = await list.register({ path, repositoryId: 'r', branch: 'feature', owner: { kind: 'thread', profileId: 'p1', threadId: 't1' } })
  const add = (target: string[]) => { git(repo, ['worktree', 'add', '-q', ...target]); return Promise.resolve() }
  return { root, home, repo, path, list, record, add }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

/** Work of an agent, committed, staged and not, with `files` untracked files. */
function work(path: string, files: number): void {
  writeFileSync(join(path, 'committed.txt'), 'committed just now\n'); git(path, ['add', '.']); git(path, ['commit', '-qm', 'just now'])
  writeFileSync(join(path, 'b.txt'), 'staged\n'); git(path, ['add', 'b.txt'])
  writeFileSync(join(path, 'b.txt'), 'staged, then changed\n')
  mkdirSync(join(path, 'notes'))
  for (let index = 0; index < files; index++) writeFileSync(join(path, 'notes', `${index}.md`), `note ${index}\n`)
  writeFileSync(join(path, 'run.sh'), '#!/bin/sh\n'); chmodSync(join(path, 'run.sh'), 0o755)
  symlinkSync('a.txt', join(path, 'alias'))
  writeFileSync(join(path, '.env'), 'SECRET=1\n')
}

function filesOf(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name), rel = relative(root, path)
    if (rel === '.git' || entry.isDirectory()) continue
    out[rel] = entry.isSymbolicLink() ? `link:${readlinkSync(path)}` : `${lstatSync(path).mode & 0o111 ? 'x:' : ''}${readFileSync(path, 'utf8')}`
  }
  return out
}

const entriesOf = (folder: string): Map<string, number> => new Map(readdirSync(folder).map((name) => [name, lstatSync(join(folder, name)).ino]))
const foldersIn = (top: string): string[] => [top, ...readdirSync(top, { recursive: true, withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))]

/** Watches the repository's Git folder and the list from now on; `losePower` then leaves only what is there now or was synced. */
function watchDisk(f: Fixture): { losePower: () => number } {
  const tops = [join(f.repo, '.git'), f.list.folder]
  const files = new Map<number, string>()
  // By its bytes: Git moves the times of an object it finds already there.
  const bytes = (path: string): string => readFileSync(path, 'latin1')
  const folders = new Map<number, Map<string, number>>()
  const note = (path: string): void => {
    const stat = statSync(path)
    if (stat.isDirectory()) folders.set(stat.ino, entriesOf(path))
    else files.set(stat.ino, bytes(path))
  }
  for (const top of tops) for (const folder of foldersIn(top)) {
    note(folder)
    for (const name of readdirSync(folder)) note(join(folder, name))
  }
  disk.synced = note
  return {
    losePower: () => {
      disk.synced = () => undefined
      let lost = 0
      const visit = (folder: string): void => {
        const kept = folders.get(statSync(folder).ino)
        for (const name of readdirSync(folder)) {
          const path = join(folder, name), stat = lstatSync(path)
          if (kept?.get(name) !== stat.ino) { rmSync(path, { recursive: true, force: true }); lost++ }
          else if (stat.isDirectory()) visit(path)
          else if (files.get(stat.ino) !== bytes(path)) { chmodSync(path, 0o644); truncateSync(path); lost++ }
        }
      }
      for (const top of tops) visit(top)
      return lost
    }
  }
}

const stopAt = (count: number) => { let removed = 0; return () => { if (++removed === count) throw Object.assign(new Error('stopped'), { code: 'EBUSY' }) } }

describe.skipIf(process.platform === 'win32')('a power loss while the folder is deleted', () => {
  const reftable = Number(/\d+\.(\d+)/.exec(git(tmpdir(), ['--version']))?.[1]) >= 45
  test.each([
    ['few objects', 3, []],
    ['many objects, in one pack', 150, []],
    ...(reftable ? [['refs in reftable, SHA-256 ids', 3, ['--ref-format=reftable', '--object-format=sha256']] as const] : [])
  ] as Array<[string, number, string[]]>)('loses nothing of the worktree, nor of what was committed right before (%s)', async (_name, files, init) => {
    const f = await fixture(init)
    const power = watchDisk(f)
    work(f.path, files)
    const before = filesOf(f.path), head = git(f.path, ['rev-parse', 'HEAD']), staged = git(f.path, ['diff', '--cached'])
    // Stopped with one file left: the notes and their folder, and the six other files, are gone.
    expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined, beforeRemove: stopAt(files + 8) })).toMatchObject({ kept: expect.stringContaining('in use') })
    const half = (await f.list.get(f.record.id))!.state
    if (half.kind !== 'sweeping') throw new Error(half.kind)
    expect(Object.keys(filesOf(half.aside))).toEqual(['.env'])
    // Some of what Git wrote was not needed, and is lost: the loss is real.
    expect(power.losePower()).toBeGreaterThan(0)

    const list = new WorktreeList(f.home)
    const back = await bringBackSavedAsync({ list, record: (await list.get(f.record.id))!, add: f.add })
    expect(back.state.kind).toBe('live')
    expect(filesOf(f.path)).toEqual(before)
    expect(git(f.path, ['rev-parse', 'HEAD'])).toBe(head)
    expect(git(f.path, ['diff', '--cached'])).toBe(staged)
  }, 60_000)

  test('the rename is on the disk before the first file goes, and a file written after the save before the delete goes on', async () => {
    const f = await fixture()
    work(f.path, 3)
    const power = watchDisk(f)
    const note = disk.synced
    let renamed = false
    disk.synced = (path) => { note(path); if (path === dirname(f.path) && !existsSync(f.path)) renamed = true }
    let removed = 0, late = ''
    const swept = await sweepWorktreeAsync({
      list: f.list, record: f.record, stillDue: () => undefined,
      beforeRemove: (path) => {
        // Otherwise a power loss could leave the folder back at its path with files missing, taken for one never renamed.
        if (++removed === 1) expect(renamed).toBe(true)
        // A program that still has the folder open writes over a file about to go; much later the power fails.
        if (removed === 2) { writeFileSync(path, 'written late\n'); late = path.split('/').slice(-2).join('/') }
        if (removed === 9) throw Object.assign(new Error('stopped'), { code: 'EBUSY' })
      }
    })
    expect(swept).toHaveProperty('kept')
    power.losePower()
    const list = new WorktreeList(f.home)
    await bringBackSavedAsync({ list, record: (await list.get(f.record.id))!, add: f.add })
    expect(filesOf(f.path)[late]).toBe('written late\n')
  }, 60_000)
})

test.each([3, 150])('an object an earlier power loss left empty, which Git takes for written, keeps the worktree as it is (%i files)', async (files) => {
  const f = await fixture()
  work(f.path, files)
  const id = git(f.path, ['hash-object', '--no-filters', 'notes/1.md']), object = join(f.repo, '.git', 'objects', id.slice(0, 2), id.slice(2))
  mkdirSync(dirname(object), { recursive: true }); writeFileSync(object, '')
  // Git says it wrote it.
  expect(git(f.path, ['hash-object', '-w', '--no-filters', 'notes/1.md'])).toBe(id)
  expect(statSync(object).size).toBe(0)
  const before = filesOf(f.path)
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toMatchObject({ cannot: expect.stringMatching(/^Cannot be saved: /) })
  expect(filesOf(f.path)).toEqual(before)
  expect((await f.list.get(f.record.id))!.state.kind).toBe('live')
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

test.each([3, 150])('an object that holds another file’s content, which Git packs as it is, keeps the worktree as it is (%i files)', async (files) => {
  const f = await fixture()
  work(f.path, files)
  const id = git(f.path, ['hash-object', '-w', '--no-filters', 'b.txt']), other = git(f.path, ['hash-object', '-w', '--no-filters', '.env'])
  const object = (of: string): string => join(f.repo, '.git', 'objects', of.slice(0, 2), of.slice(2))
  const damaged = readFileSync(object(other))
  rmSync(object(id), { force: true }); writeFileSync(object(id), damaged)
  const before = filesOf(f.path)
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toEqual({ cannot: `Cannot be saved: Git's copy of a file in it is damaged (object ${id})` })
  expect(filesOf(f.path)).toEqual(before)
})

test('an old commit whose copy of a file is damaged keeps the worktree, which has the only good one', async () => {
  const f = await fixture()
  writeFileSync(join(f.path, 'mine.txt'), 'committed long ago\n'); git(f.path, ['add', 'mine.txt'])
  vi.stubEnv('GIT_COMMITTER_DATE', new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString())
  try { git(f.path, ['commit', '-qm', 'mine']) } finally { vi.unstubAllEnvs() }
  const id = git(f.path, ['rev-parse', 'HEAD:mine.txt']), object = join(f.repo, '.git', 'objects', id.slice(0, 2), id.slice(2))
  rmSync(object, { force: true }); writeFileSync(object, '')
  expect(git(f.path, ['status', '--porcelain'])).toBe('')
  const before = filesOf(f.path)
  expect(await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })).toEqual({ cannot: `Cannot be saved: Git's copy of a file in it is damaged (object ${id})` })
  expect(filesOf(f.path)).toEqual(before)
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

// Windows syncs what it writes itself, and a folder never.
test.skipIf(process.platform === 'win32').each<[string, number, (path: string, f: Fixture) => boolean]>([
  ['an object', 3, (path) => /objects\/[0-9a-f]{2}\/[0-9a-f]+$/.test(path)],
  ['a folder of objects', 3, (path) => /objects\/[0-9a-f]{2}$/.test(path)],
  ['a pack', 150, (path) => path.endsWith('.pack')],
  ['the ref', 3, (path, f) => path.endsWith(`refs/mousse/saved/${f.record.id}`)],
  ['the record', 3, (path, f) => path.startsWith(f.list.folder) && path.endsWith('.tmp')]
])('a disk that fails to sync %s leaves the worktree as it is, and drops the save', async (_name, files, fails) => {
  const f = await fixture()
  work(f.path, files)
  const before = filesOf(f.path)
  let failed = 0
  disk.fails = (path) => { const fail = fails(path, f); if (fail) failed++; return fail }
  const swept = await sweepWorktreeAsync({ list: f.list, record: f.record, stillDue: () => undefined })
  expect(failed).toBeGreaterThan(0)
  expect('cannot' in swept ? swept.cannot : 'kept' in swept ? swept.kept : swept).toContain('EIO')
  expect(filesOf(f.path)).toEqual(before)
  expect((await f.list.get(f.record.id))!.state.kind).toBe('live')
  expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
})

test('a worktree is back, and its save goes, only once the files a bring back wrote are on the disk', async () => {
  const f = await fixture()
  work(f.path, 3)
  const saves = (): string => git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    for (const failing of [true, false]) {
      const record = (await f.list.get(f.record.id))!
      expect(await sweepWorktreeAsync({ list: f.list, record, stillDue: () => undefined })).toHaveProperty('saved')
      const synced = new Map<string, string>()
      disk.synced = (path) => { synced.set(path, f.list.peek(f.record.id)!.state.kind) }
      disk.fails = (path) => failing && path === join(f.path, 'notes', '1.md')
      await bringBackSavedAsync({ list: f.list, record: (await f.list.get(f.record.id))!, add: f.add })
      if (failing) {
        await vi.waitFor(() => expect(warned).toHaveBeenCalledWith(expect.stringContaining('its save stays'), expect.anything()))
        expect(saves()).not.toBe('')
      } else {
        await vi.waitFor(() => expect(saves()).toBe(''))
        const admin = git(f.path, ['rev-parse', '--absolute-git-dir'])
        for (const path of [...['b.txt', '.env', 'notes/2.md', 'notes', 'run.sh'].map((file) => join(f.path, file)), dirname(f.path), join(admin, 'index'), dirname(admin)]) expect([path, synced.get(path)]).toEqual([path, 'saved'])
      }
      expect(existsSync(join(f.path, 'notes', '1.md'))).toBe(true)
    }
  } finally { warned.mockRestore() }
}, 60_000)
