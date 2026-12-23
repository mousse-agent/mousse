import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { UndoService } from '../src/mms/actions/UndoService'
import { trustRepositoryPrograms } from '../src/mms/git/repoPrograms'
import { writeRepoTrust } from '../src/mms/git/repoTrust'
import * as folderMove from '../src/mms/lifecycle/renameFolder'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { spareDrive } from '../src/mms/worktree/spareLimits'
import { clearInterruptedSpares, setSpareWorktrees, spareProbe, SPARE_TIMING, type SpareStep } from '../src/mms/worktree/spareWorktree'
import { withCheckoutSlot } from '../src/mms/worktree/worktreeCheckout'
import { checkWorktreeFolder, forgetWorktreeFolders, refreshWorktreeFolders, setWorktreeFolders, worktreeContainers } from '../src/mms/worktree/worktreeLayout'
import { actionOptions } from './fixtures/gitFoundation'
import { crashChild } from './support/build'
import { pressed } from './support/userRequest'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })

/**
 * A new thread's worktree takes the files of the repository's spare worktree (#765). It must be the worktree a checkout
 * makes, and hold nothing of anyone else's.
 *
 * Inputs:
 * - what the project did since the spare was made: nothing; added, changed, deleted and renamed files, links and
 *   executables; changed .gitattributes; a file or folder in other letter case; dropped the spare's commit
 * - settings: line endings, Git LFS, a filter that depends on the commit, trust given since, split and untracked-cache indexes, a sparse checkout; changed since
 * - what is in a ready spare: its commit's files only; a changed, extra, ignored file; an empty folder; made before the
 *   computer started
 * - timing: a thread while the spare is refreshed or built; Mousse killed at each step; a move that fails, and one that cannot be taken back; files someone writes in the worktree meanwhile;
 *   builds that always fail
 * - what else is in the spare folder: another running Mousse's work, folders Mousse did not make
 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let base: string, repo: string, home: string, previousHome: string | undefined, info: ReturnType<typeof vi.spyOn>
let threads = 0
const timing = { ...SPARE_TIMING }

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-spare-')))
  repo = join(base, 'repo'); home = join(base, 'home')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.test'); git(repo, 'config', 'core.autocrlf', 'false')
  write('root.txt', 'root\n'); write('app/a.txt', 'a\n'); write('app/deep/b.txt', 'b\n'); write('other/c.txt', 'c\n'); write('.gitignore', '.env\n'); write('empty', '')
  write('run.sh', '#!/bin/sh\n'); chmodSync(join(repo, 'run.sh'), 0o755)
  write('windows.txt', 'one\ntwo\n'); write('.gitattributes', 'windows.txt text eol=crlf\n')
  if (process.platform !== 'win32') { symlinkSync('app/a.txt', join(repo, 'link')); symlinkSync('nowhere', join(repo, 'dangling')) }
  commit('base')
  previousHome = process.env.MOUSSE_HOME; process.env.MOUSSE_HOME = home
  info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  Object.assign(SPARE_TIMING, { afterThreadMs: 0, afterMoveMs: 0 })
  vi.spyOn(spareDrive, 'free').mockResolvedValue(1000 * 1024 ** 3)
  await setSpareWorktrees(true)
})
afterEach(async () => {
  spareProbe.step = undefined
  await setSpareWorktrees(false)
  Object.assign(SPARE_TIMING, timing)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  forgetWorktreeFolders(home)
  if (previousHome === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previousHome
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function write(path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}
function commit(message: string): string {
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', message)
  return git(repo, 'rev-parse', 'HEAD')
}
const spareBase = (): string => join(home, 'repositories', readdirSync(join(home, 'repositories'))[0]!, 'worktrees', 'spare')
const ready = (): string => join(spareBase(), 'ready')
const left = (): string[] => existsSync(spareBase()) ? readdirSync(spareBase()).filter((name) => name !== 'ready') : []

async function waitUntil(met: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!met()) {
    if (Date.now() > deadline) throw new Error(`Waited too long for ${what}`)
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}
/** The ready spare is of `commit`, and everything before it is deleted. */
const spareAt = (commit: string): Promise<void> => waitUntil(() => {
  try { return JSON.parse(readFileSync(join(ready(), 'spare.json'), 'utf8')).made.commit === commit && !left().length } catch { return false }
}, 'the spare')

function newThread(name = `t${++threads}`) {
  const directory = join(base, name)
  mkdirSync(directory)
  const manager = new ThreadWorkspaceManager(directory)
  const provision = async (options?: Parameters<ThreadWorkspaceManager['provision']>[6], start?: string) => {
    const made = await manager.provision(name, 'main', repo, undefined, undefined, start, options)
    const log = info.mock.calls.findLast(([line, detail]) => line === '[worktree] made' && (detail as { threadId: string }).threadId === name)![1] as { files: string; waitedMs: number }
    return { cwd: made.worktreePath, from: log.files, waitedMs: log.waitedMs }
  }
  return { name, directory, manager, provision }
}
/** A thread that leaves a ready spare of the project's HEAD behind. */
async function withSpare(): Promise<void> {
  await newThread().provision()
  await spareAt(git(repo, 'rev-parse', 'HEAD'))
}

/** As a spare that has been there a while: Git reads files again only when they are as new as its index. */
function ageSpare(names: string[]): void {
  const files = join(ready(), 'files')
  for (const name of names) utimesSync(join(files, name), 1_000_000, 1_000_000)
  git(files, 'update-index', '-q', '--refresh')
}

/** Every file, folder and link with its mode and bytes, and all Git says about the worktree. */
function stateOf(cwd: string) {
  const tree: Record<string, string> = {}
  const visit = (folder: string, prefix: string): void => {
    for (const name of readdirSync(folder).sort()) {
      if (!prefix && name === '.git') continue
      const path = join(folder, name)
      const entry = lstatSync(path)
      if (entry.isDirectory()) { tree[`${prefix}${name}/`] = 'folder'; visit(path, `${prefix}${name}/`) }
      else tree[prefix + name] = entry.isSymbolicLink() ? `link ${readlinkSync(path)}` : `${(entry.mode & 0o777).toString(8)} ${readFileSync(path, 'latin1')}`
    }
  }
  visit(cwd, '')
  const admin = git(cwd, 'rev-parse', '--absolute-git-dir')
  return {
    tree, index: git(cwd, 'ls-files', '-s', '-v', '--debug').replace(/^ {2}(?:ctime|mtime|dev|uid|size).*\n?/gm, ''), status: git(cwd, 'status', '--porcelain', '--ignored'), head: git(cwd, 'rev-parse', 'HEAD'),
    branch: git(cwd, 'symbolic-ref', 'HEAD').replace(/[^/]+$/, ''), settings: git(cwd, 'config', '--list').split('\n').filter((line) => !line.startsWith('branch.')), // A split index has a second file, named by its times.
    gitFolder: [...new Set(readdirSync(admin).map((name) => name.replace(/^sharedindex\..*/, 'sharedindex')))].filter((name) => !['ORIG_HEAD', 'mousse'].includes(name)).sort()
  }
}
/** A trusted filter that writes the subject of the commit into every file in `app`. */
function stampFilter(): void {
  write('.gitattributes', 'windows.txt text eol=crlf\napp/** filter=stamp\n')
  git(repo, 'config', 'filter.stamp.smudge', 'cat; git log -1 --format=stamp:%s'); git(repo, 'config', 'filter.stamp.clean', 'grep -v ^stamp:')
  commit('first'); trustRepositoryPrograms(repo)
}
/** The worktree of the same commit that a checkout makes. */
async function fresh(start?: string) {
  await setSpareWorktrees(false)
  try {
    const made = await newThread().provision(undefined, start)
    expect(made.from).toBe('checkout')
    return stateOf(made.cwd)
  } finally { await setSpareWorktrees(true) }
}

const moves: Array<{ name: string; move: () => void }> = [
  { name: 'nothing', move: () => undefined },
  {
    name: 'added, changed, deleted and renamed files', move: () => {
      write('app/a.txt', 'changed\n'); write('new/file.txt', 'new\n'); write('windows.txt', 'three\nfour\n')
      rmSync(join(repo, 'other'), { recursive: true }); renameSync(join(repo, 'root.txt'), join(repo, 'app', 'root.txt'))
      if (process.platform !== 'win32') { rmSync(join(repo, 'link')); symlinkSync('new/file.txt', join(repo, 'link')); chmodSync(join(repo, 'run.sh'), 0o644) }
      commit('moved')
    }
  }
]
const settings: Array<{ name: string; set: () => void }> = [
  { name: 'plain settings', set: () => undefined },
  {
    name: 'a sparse checkout', set: () => {
      write('.git/patterns', 'app\nnew\n')
      git(repo, 'config', 'extensions.worktreeConfig', 'true'); git(repo, 'config', 'mousse.sparseCheckout', '.git/patterns')
    }
  },
  { name: 'a split index and an untracked cache', set: () => { git(repo, 'config', 'core.splitIndex', 'true'); git(repo, 'config', 'core.untrackedCache', 'true') } },
  {
    // Its commands, so its name is Git LFS's to Mousse; the program is a stand-in that answers as `cat` does.
    name: 'Git LFS', set: () => {
      const bin = join(base, 'bin'); mkdirSync(bin); writeFileSync(join(bin, 'git-lfs'), '#!/bin/sh\nexec cat\n'); chmodSync(join(bin, 'git-lfs'), 0o755)
      vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`)
      write('.gitattributes', 'windows.txt text eol=crlf\napp/** filter=lfs\n')
      for (const [key, value] of [['smudge', 'git-lfs smudge -- %f'], ['clean', 'git-lfs clean -- %f'], ['process', '']] as const) git(repo, 'config', `filter.lfs.${key}`, value)
      commit('lfs'); trustRepositoryPrograms(repo)
    }
  }
]

describe('a worktree made from a spare', () => {
  it.each(settings.flatMap(({ name, set }) => moves.map((move) => ({ settings: name, set, since: move.name, move: move.move }))))('is the one a checkout makes, with $settings and $since since', async ({ set, move }) => {
    set()
    await withSpare()
    // The project moves while nobody watches it, so the thread brings the spare up to date itself.
    SPARE_TIMING.afterMoveMs = 60_000
    move()
    const made = await newThread().provision()
    expect(made.from).toBe('spare')
    const state = stateOf(made.cwd)
    expect(Object.keys(state.tree).length).toBeGreaterThan(5)
    expect(state.status).toBe('')
    expect(state).toEqual(await fresh())
  })

  it('records a turn and undoes it, and leaves nothing in Git but the thread\'s own branch, worktree and ref', async () => {
    await withSpare()
    const thread = newThread()
    const { cwd, from } = await thread.provision()
    expect(from).toBe('spare')
    const before = stateOf(cwd)
    const { action } = await new ThreadActionService(thread.directory).runCheckpointedAction(actionOptions(cwd), () => { writeFileSync(join(cwd, 'new.txt'), 'new\n'); writeFileSync(join(cwd, 'root.txt'), 'edited\n') })
    expect(action.changedPaths.map((item) => item.path).sort()).toEqual(['new.txt', 'root.txt'])
    await pressed('Undo', () => new UndoService(thread.directory).undoLatest('main', cwd))
    expect(stateOf(cwd).tree).toEqual(before.tree)
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(3)
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n')).toHaveLength(3)
    expect(git(repo, 'worktree', 'list')).not.toMatch(/[\\/]spare[\\/]/)
  })

  it('starts at the thread\'s own commit, not the project\'s', async () => {
    const first = git(repo, 'rev-parse', 'HEAD')
    write('later.txt', 'later\n'); commit('later')
    await withSpare()
    const made = await newThread().provision(undefined, first)
    expect(made.from).toBe('spare')
    expect(existsSync(join(made.cwd, 'later.txt'))).toBe(false)
    expect(stateOf(made.cwd)).toEqual(await fresh(first))
  })

  it('has nothing another thread wrote', async () => {
    await withSpare()
    const { cwd, from } = await newThread().provision()
    expect(from).toBe('spare')
    writeFileSync(join(cwd, 'root.txt'), 'theirs\n'); writeFileSync(join(cwd, 'notes.txt'), 'theirs\n'); writeFileSync(join(cwd, '.env'), 'SECRET=theirs\n')
    await spareAt(git(repo, 'rev-parse', 'HEAD'))
    git(repo, 'worktree', 'remove', '--force', cwd)
    const next = await newThread().provision()
    expect(next.from).toBe('spare')
    expect(stateOf(next.cwd)).toEqual(await fresh())
  })

  it('is on the drive of the folder the person chose, beside the threads and not among them', async () => {
    const entry = await checkWorktreeFolder(join(base, 'chosen'), home)
    setWorktreeFolders(base, { worktreeFolder: entry, previousWorktreeFolders: [] })
    try {
      await refreshWorktreeFolders()
      const first = await newThread().provision()
      const folder = dirname(first.cwd)
      expect(dirname(folder)).toBe(entry.path)
      await waitUntil(() => existsSync(join(folder, 'spare', 'ready')), 'the spare in the chosen folder')
      const second = await newThread().provision()
      expect(second.from).toBe('spare')
      expect(stateOf(second.cwd).status).toBe('')
      expect(existsSync(join(home, 'repositories', 'worktrees', 'spare'))).toBe(false)
      expect((await worktreeContainers(home)).some(({ path }) => path.endsWith('spare'))).toBe(false)
    } finally { forgetWorktreeFolders(base) }
  })
})

describe('a checkout is used instead', () => {
  const unfit: Array<{ name: string; change: () => void }> = [
    { name: 'a changed file in the spare', change: () => writeFileSync(join(ready(), 'files', 'root.txt'), 'other\n') },
    { name: 'an extra file in the spare', change: () => writeFileSync(join(ready(), 'files', 'extra.txt'), '') },
    { name: 'an ignored file in the spare', change: () => writeFileSync(join(ready(), 'files', 'app', '.env'), 'SECRET=1\n') },
    { name: 'an empty folder in the spare', change: () => mkdirSync(join(ready(), 'files', 'app', 'none')) },
    {
      name: 'a spare from before the computer started', change: () => {
        const path = join(ready(), 'spare.json')
        const record = JSON.parse(readFileSync(path, 'utf8')); record.made.at = 1_000
        writeFileSync(path, JSON.stringify(record))
      }
    },
    {
      name: 'a changed .gitattributes', change: () => {
        ageSpare(['root.txt', 'windows.txt'])
        write('.gitattributes', 'root.txt text eol=crlf\n'); commit('attributes')
      }
    },
    { name: 'more changed files than a checkout is faster for', change: () => { for (let n = 0; n <= 1_000; n++) write(`many/${n}`, `${n}\n`); commit('many') } },
    { name: 'a folder in other letter case than the one it has', change: () => { write('.git/new', 'new\n'); git(repo, 'update-index', '--add', '--cacheinfo', `100644,${git(repo, 'hash-object', '-w', '.git/new')},App/new.txt`); git(repo, 'commit', '-qm', 'case') } },
    { name: 'a file renamed by case only', change: () => { git(repo, 'mv', 'app/a.txt', 'app/A.txt'); commit('case') } },
    { name: 'changed line ending settings', change: () => { git(repo, 'config', 'core.autocrlf', 'true') } },
    {
      name: 'a spare whose commit Git deleted', change: () => {
        write('root.txt', 'rewritten\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '--amend', '-m', 'rewritten')
        for (const ref of git(repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse').split('\n')) git(repo, 'update-ref', '-d', ref)
        for (const path of git(repo, 'worktree', 'list', '--porcelain').match(/^worktree .*/gm)!.slice(1)) git(repo, 'worktree', 'remove', '--force', path.slice(9))
        for (const branch of git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/mousse').split('\n')) git(repo, 'branch', '-qD', branch)
        git(repo, 'reflog', 'expire', '--expire=now', '--all'); git(repo, 'gc', '-q', '--prune=now')
      }
    }
  ]
  it.each(unfit)('after $name', async ({ change }) => {
    await withSpare()
    SPARE_TIMING.afterMoveMs = 60_000
    change()
    SPARE_TIMING.afterThreadMs = 3_600_000
    const made = await newThread().provision()
    expect(made.from).toBe('checkout')
    // The spare that did not fit is out of use. It is deleted later, or when Mousse stops: now the thread needs the drive.
    expect(existsSync(ready())).toBe(false)
    expect(left()).toHaveLength(1)
    await setSpareWorktrees(false)
    expect(left()).toEqual([])
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  const projects: Array<{ name: string; set: () => void; windows?: boolean }> = [
    { name: 'plain files and links', set: () => undefined, windows: true },
    { name: 'a CRLF file and automatic line endings', set: () => { write('kept.txt', 'one\r\ntwo\r\n'); commit('crlf'); write('.gitattributes', '* text=auto\n'); commit('auto') }, windows: true },
    { name: 'a file name with a line break', set: () => { write('two\nlines.txt', 'text\n'); commit('break') } },
    { name: 'a file name that starts with a quote', set: () => { write('"quoted.txt', 'text\n'); commit('quote') } }
  ]
  /** Makes the renames between a spare and a worktree fail as `fails` says, by their number and direction. */
  function failMoves(fails: (nth: number, back: boolean) => boolean): { out: number; back: number } {
    const rename = folderMove.renameFolderAsync
    const count = { out: 0, back: 0 }
    vi.spyOn(folderMove, 'renameFolderAsync').mockImplementation(async (from, to) => {
      const back = basename(dirname(to)) === 'files'
      if ((back || basename(dirname(from)) === 'files') && fails(back ? ++count.back : ++count.out, back)) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    return count
  }
  const entries = (): number => git(repo, 'ls-tree', '-z', '--name-only', 'HEAD').split('\0').filter(Boolean).length

  it.each(projects.filter(({ windows }) => windows || process.platform !== 'win32'))('when the last move fails, in a project with $name', async ({ set }) => {
    set()
    await withSpare()
    const last = entries()
    const count = failMoves((nth, back) => !back && nth === last)
    const made = await newThread().provision()
    expect(count).toEqual({ out: last, back: last - 1 })
    expect(made.from).toBe('checkout')
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  it('when a move fails and nothing can be moved back', async () => {
    await withSpare()
    const count = failMoves((nth, back) => back || nth === 4)
    const made = await newThread().provision()
    expect(count).toEqual({ out: 4, back: 1 })
    expect(made.from).toBe('checkout')
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  /** The worktree of the thread that is being made. */
  const making = (): string => git(repo, 'worktree', 'list', '--porcelain').match(/^worktree .*/gm)!.at(-1)!.slice(9)

  it.each([{ stuck: false, where: 'the worktree' }, { stuck: true, where: 'the spare, which is kept, when no file can be moved again' }])('when a move fails, and a file someone wrote in the worktree meanwhile stays in $where', async ({ stuck }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await withSpare()
    const last = entries()
    failMoves((nth, back) => {
      if (!back && nth === last) writeFileSync(join(making(), 'app', 'mine.txt'), 'mine\n')
      return !back && (nth === last || stuck && nth > last)
    })
    const made = await newThread().provision()
    expect(made.from).toBe('checkout')
    await setSpareWorktrees(false)
    await clearInterruptedSpares(home)
    expect(left()).toHaveLength(stuck ? 1 : 0)
    expect(readFileSync(join(stuck ? join(spareBase(), left()[0]!, 'files') : made.cwd, 'app', 'mine.txt'), 'utf8')).toBe('mine\n')
    expect(git(made.cwd, 'status', '--porcelain')).toBe(stuck ? '' : '?? app/mine.txt')
  })

  it('when someone wrote a file in the worktree before the first move, and no file is moved', async () => {
    await withSpare()
    const steps: SpareStep[] = []
    spareProbe.step = (step) => { steps.push(step); if (step === 'claim-written') writeFileSync(join(making(), 'mine.txt'), 'mine\n') }
    const made = await newThread().provision()
    expect([made.from, steps.includes('claim-moving'), git(made.cwd, 'status', '--porcelain')]).toEqual(['checkout', false, '?? mine.txt'])
  })

  it('never in place of a file someone wrote between two moves', async () => {
    await withSpare()
    // Folders sort before it, so it moves last.
    spareProbe.step = (step) => { if (step === 'claim-moving') writeFileSync(join(making(), 'windows.txt'), 'mine\n') }
    await expect(newThread().provision()).rejects.toThrow(/windows\.txt/)
    expect(readFileSync(join(making(), 'windows.txt'), 'utf8')).toBe('mine\n')
  })

  it('after a filter that depends on the commit, and the spare is built again instead of refreshed', async () => {
    stampFilter()
    await withSpare()
    // The spare's own commit: the filter writes the same in both.
    SPARE_TIMING.afterMoveMs = 60_000
    expect((await newThread().provision()).from).toBe('spare')
    await spareAt(git(repo, 'rev-parse', 'HEAD'))
    write('root.txt', 'second\n'); commit('second')
    const made = await newThread().provision()
    expect(made.from).toBe('checkout')
    expect(readFileSync(join(made.cwd, 'app', 'a.txt'), 'utf8')).toBe('a\nstamp:second\n')
    await spareAt(git(repo, 'rev-parse', 'HEAD'))
    SPARE_TIMING.afterMoveMs = 0
    write('root.txt', 'third\n')
    await spareAt(commit('third'))
    expect(readFileSync(join(ready(), 'files', 'app', 'a.txt'), 'utf8')).toBe('a\nstamp:third\n')
  })

  it('when the person\'s trust in a filter changed since, and the spare is built again', async () => {
    write('.gitattributes', 'app/** filter=shout\n')
    git(repo, 'config', 'filter.shout.smudge', 'tr a-z A-Z'); git(repo, 'config', 'filter.shout.clean', 'tr A-Z a-z')
    commit('filter'); trustRepositoryPrograms(repo)
    await withSpare()
    const trust = (): string => JSON.parse(readFileSync(join(ready(), 'spare.json'), 'utf8')).made.trust
    const old = trust()
    // Given again: the spare that waits is replaced, and fits the next thread.
    trustRepositoryPrograms(repo)
    write('staged.txt', 'staged\n'); git(repo, 'add', 'staged.txt')
    await waitUntil(() => { try { return trust() !== old } catch { return false } }, 'the spare to be built again')
    await spareAt(git(repo, 'rev-parse', 'HEAD'))
    expect((await newThread().provision()).from).toBe('spare')
    await spareAt(git(repo, 'rev-parse', 'HEAD'))
    ageSpare(['app/a.txt', 'app/deep/b.txt'])
    // Gone: a checkout refuses to write through the filter, so the files it wrote before are not handed out either.
    writeRepoTrust(join(repo, '.git'), {})
    await expect(newThread().provision()).rejects.toThrow(/filter shout failed/)
  })

  it('for a pull request from someone else, and while spares are off', async () => {
    git(repo, 'config', 'extensions.worktreeConfig', 'true')
    await withSpare()
    SPARE_TIMING.afterThreadMs = 60_000
    const pull = await newThread().provision({ untrusted: true }, git(repo, 'rev-parse', 'HEAD'))
    expect(pull.from).toBe('checkout')
    expect(existsSync(ready())).toBe(true)
    await setSpareWorktrees(false)
    expect((await newThread().provision()).from).toBe('checkout')
  })
})

describe('a spare that is being written', () => {
  /** Holds the work on a spare at `step` until the returned function is called. */
  function holdAt(step: SpareStep): { reached: Promise<void>; go: () => void } {
    let go!: () => void, reach!: () => void
    const wait = new Promise<void>((resolve) => { go = resolve })
    const reached = new Promise<void>((resolve) => { reach = resolve })
    spareProbe.step = async (at) => { if (at === step) { reach(); await wait } }
    return { reached, go }
  }

  it('is not handed out while it is refreshed: one thread waits for it and the next uses a checkout', async () => {
    await withSpare()
    const held = holdAt('refresh-taken')
    write('root.txt', 'moved\n'); const head = commit('moved')
    await held.reached
    const waiting = newThread().provision()
    // Registered, and now waiting.
    await waitUntil(() => git(repo, 'worktree', 'list').split('\n').length === 3, 'the waiting thread')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    let settled = false
    void waiting.then(() => { settled = true })
    const second = newThread().provision()
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(settled).toBe(false)
    held.go()
    const [first, other] = await Promise.all([waiting, second])
    expect(first.from).toBe('spare')
    expect(first.waitedMs).toBeGreaterThan(200)
    expect(other).toMatchObject({ from: 'checkout', waitedMs: 0 })
    for (const { cwd } of [first, other]) expect([git(cwd, 'rev-parse', 'HEAD'), readFileSync(join(cwd, 'root.txt'), 'utf8'), git(cwd, 'status', '--porcelain')]).toEqual([head, 'moved\n', ''])
  })

  it('makes way for a thread while it only waits for the drive', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const slot = { entered: () => {} }
    const entered = new Promise<void>((resolve) => { slot.entered = resolve })
    const first = newThread()
    const steps = holdAt('build-made')
    await first.provision()
    await steps.reached
    const holding = withCheckoutSlot(repo, async () => { slot.entered(); await held })
    await entered
    steps.go()
    await waitUntil(() => left().some((name) => name.startsWith('build-')), 'the build')
    const thread = newThread().provision()
    // Its folder goes while the drive is still taken, so the thread is next.
    await waitUntil(() => !left().length, 'the build to make way')
    release()
    await holding
    expect((await thread).from).toBe('checkout')
  })

  it('follows the project after a commit', async () => {
    await withSpare()
    write('root.txt', 'one\n'); await spareAt(commit('one'))
    write('app/a.txt', 'two\n'); await spareAt(commit('two'))
    expect([readFileSync(join(ready(), 'files', 'root.txt'), 'utf8'), readFileSync(join(ready(), 'files', 'app', 'a.txt'), 'utf8')]).toEqual(['one\n', 'two\n'])
  })
})

describe('a spare that cannot be built', () => {
  /** Counts the builds, and stops each at `build-made` for as long as `hold` returns a promise. */
  function countBuilds(hold?: () => Promise<void>): { builds: number } {
    const count = { builds: 0 }
    spareProbe.step = (step) => { if (step === 'build-made') { count.builds++; return hold?.() } }
    return count
  }
  const indexChange = async (n: number): Promise<void> => {
    write(`staged-${n}.txt`, `${n}\n`); git(repo, 'add', '-A')
    await new Promise((resolve) => { setTimeout(resolve, 400) })
  }

  it('is tried twice, and again once the settings change', async () => {
    // Never clean: Git would store this file with other line endings.
    write('kept.txt', 'one\r\n'); commit('crlf'); write('.gitattributes', 'kept.txt text\n'); git(repo, 'add', '.gitattributes'); git(repo, 'commit', '-qm', 'text')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const count = countBuilds()
    await newThread().provision()
    for (let n = 0; n < 5; n++) await indexChange(n)
    await newThread().provision()
    await indexChange(5)
    expect(count.builds).toBe(2)
    expect([existsSync(ready()), left()]).toEqual([false, []])
    git(repo, 'config', 'core.eol', 'lf')
    await newThread().provision()
    await waitUntil(() => count.builds === 3 && !left().length, 'a build with the new settings')
  })

  it('is tried again however often it makes way for a thread', async () => {
    let go = (): void => undefined
    let holding = true
    const count = countBuilds(() => holding ? new Promise<void>((resolve) => { go = resolve }) : Promise.resolve())
    await newThread().provision()
    for (let n = 1; n <= 3; n++) {
      await waitUntil(() => count.builds === n, 'the build')
      const release = go
      if (n === 3) holding = false
      const made = newThread().provision()
      await made
      release()
    }
    await spareAt(git(repo, 'rev-parse', 'HEAD'))
    expect(count.builds).toBe(4)
  })
})

describe('the next start', () => {
  const CHILD = { format: 'esm' as const, packages: 'external' as const, banner: { js: 'import { createRequire as fixtureRequire } from "node:module"; const require = fixtureRequire(import.meta.url); const __dirname = import.meta.dirname; const __filename = import.meta.filename;' } }
  const steps: SpareStep[] = ['build-made', 'build-written', 'refresh-taken', 'refresh-written', 'claim-taken', 'claim-written', 'claim-moving', 'claim-moved', 'drop']

  it.each(steps)('deletes what was left when Mousse was killed at %s, and the thread gets its worktree', async (step) => {
    const program = await crashChild('tests/run/spareChild.ts', CHILD)
    await newThread().provision()
    if (step.startsWith('build')) { await setSpareWorktrees(false); rmSync(spareBase(), { recursive: true, force: true }) }
    else { await spareAt(git(repo, 'rev-parse', 'HEAD')); await setSpareWorktrees(false) }
    const thread = newThread()
    const child = spawn(process.execPath, [program, step, thread.name, thread.directory, repo, ready()], { env: process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    const errors: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer) => { errors.push(chunk) })
    const [, signal] = await once(child, 'exit')
    expect(signal, Buffer.concat(errors).toString()).toBe('SIGKILL')
    expect(left().length).toBeGreaterThan(0)

    expect(await clearInterruptedSpares(home)).toBeGreaterThan(0)
    expect(left()).toEqual([])
    const lease = tryAcquireExecutionLease(thread.directory, { source: 'test restart' })!
    try { if (thread.manager.load()?.lifecycle === 'provisioning') expect(await thread.manager.resumeInterruptedProvision(repo, lease)).toBe(true) } finally { releaseExecutionLeaseHandle(lease) }
    const made = thread.manager.load()!
    expect(stateOf(made.worktreePath)).toEqual(await fresh(made.baseSha))
    // And spares work again.
    await setSpareWorktrees(true)
    await withSpare()
    expect((await newThread().provision()).from).toBe('spare')
  })

  it('keeps a ready spare, another running Mousse\'s work, and every folder Mousse did not make', async () => {
    await withSpare()
    await setSpareWorktrees(false)
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    try {
      const now = Date.now()
      const record = readFileSync(join(ready(), 'spare.json'), 'utf8')
      const name = (step: string, pid: number, at: number, tail: string) => `${step}-${pid}-0123abcd-${at.toString(36)}-${tail}`
      const make = (folder: string, text?: string) => {
        mkdirSync(join(spareBase(), folder)); writeFileSync(join(spareBase(), folder, 'keep.txt'), 'keep\n')
        if (text) writeFileSync(join(spareBase(), folder, 'spare.json'), text)
        return folder
      }
      const dead = 999_999_999
      const kept = [
        make(name('build', other.pid!, now + 1_000, 'aaaaaaaa'), record),
        make(name('build', dead, now, 'bbbbbbbb')),
        make(name('claim', dead, now, 'cccccccc'), record.replace(/"repositoryId": "[^"]+"/, '"repositoryId": "another"')),
        make('mine', record)
      ]
      const outside = join(base, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'keep.txt'), 'keep\n'); writeFileSync(join(outside, 'spare.json'), record)
      if (process.platform !== 'win32') { kept.push(name('drop', dead, now, 'dddddddd')); symlinkSync(outside, join(spareBase(), kept.at(-1)!)) }
      // Named by a process number that another program has since.
      mkdirSync(join(spareBase(), name('claim', other.pid!, now - 60_000, 'eeeeeeee'))); writeFileSync(join(spareBase(), name('claim', other.pid!, now - 60_000, 'eeeeeeee'), 'spare.json'), record)
      mkdirSync(join(spareBase(), name('build', dead, now, 'ffffffff')))
      // Killed while the record was written: the first one of a build, and the next one of a refresh, beside the old.
      const unfinished = 'spare.json.01234567-89ab-cdef-0123-456789abcdef.tmp'
      for (const [step, tail] of [['build', '11111111'], ['refresh', '22222222']] as const) {
        const folder = join(spareBase(), name(step, dead, now, tail)); mkdirSync(folder); writeFileSync(join(folder, unfinished), '{"schema')
        if (step === 'refresh') { writeFileSync(join(folder, 'spare.json'), record); mkdirSync(join(folder, 'files')) }
      }
      writeFileSync(join(spareBase(), kept[1]!, unfinished), '{"schema')

      expect(await clearInterruptedSpares(home)).toBe(4)
      expect(existsSync(join(spareBase(), kept[1]!, unfinished))).toBe(true)
      expect(left().sort()).toEqual([...kept].sort())
      for (const folder of kept) expect(readFileSync(join(spareBase(), folder, 'keep.txt'), 'utf8')).toBe('keep\n')
      expect(existsSync(join(outside, 'spare.json'))).toBe(true)
    } finally { other.kill('SIGKILL') }
    await setSpareWorktrees(true)
    expect((await newThread().provision()).from).toBe('spare')
  })
})
