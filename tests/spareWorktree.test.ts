import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { UndoService } from '../src/mms/actions/UndoService'
import { trustRepositoryPrograms } from '../src/mms/git/repoPrograms'
import { GIT_STOP_TIMING, gitStopProbe } from '../src/mms/git/runGitProcess'
import { writeRepoTrust } from '../src/mms/git/repoTrust'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { spareDrive } from '../src/mms/worktree/spareLimits'
import { clearInterruptedSpares, setSpareWorktrees, spareProbe, SPARE_TIMING, spelledTwice, tidySpares, type SpareStep } from '../src/mms/worktree/spareWorktree'
import { withCheckoutSlot } from '../src/mms/worktree/worktreeCheckout'
import { checkWorktreeFolder, forgetWorktreeFolders, refreshWorktreeFolders, setWorktreeFolders, worktreeContainers } from '../src/mms/worktree/worktreeLayout'
import { actionOptions } from './fixtures/gitFoundation'
import { crashChild } from './support/build'
import { pressed } from './support/userRequest'

/** Every move out of a spare into a worktree asks this first; it throws to make the move fail. */
const moves = vi.hoisted(() => ({ before: undefined as ((kind: 'folder' | 'file', from: string) => void | Promise<void>) | undefined, into: 0 }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  const inSpare = /[\\/]spare[\\/][^\\/]+[\\/]files[\\/]/
  const watched = async (kind: 'folder' | 'file', from: string, to: string): Promise<void> => {
    if (inSpare.test(to)) moves.into++
    if (inSpare.test(from)) await moves.before?.(kind, from)
  }
  return {
    ...real,
    rename: async (from: string, to: string) => { await watched('folder', from, to); return real.rename(from, to) },
    link: async (from: string, to: string) => { await watched('file', from, to); return real.link(from, to) }
  }
})
/** Runs before and after each Git command that clears a worktree before its files are checked out after all. */
const clearing = vi.hoisted(() => ({ before: undefined as ((args: string[]) => void) | undefined, after: undefined as ((args: string[]) => void) | undefined }))
vi.mock('../src/mms/workspace/checkoutProcess', async (original) => {
  const real = await original<typeof import('../src/mms/workspace/checkoutProcess')>()
  const clearUnindexedCheckoutFiles: typeof real.clearUnindexedCheckoutFiles = (worktree, admin, run) => real.clearUnindexedCheckoutFiles(worktree, admin, async (args, input) => {
    clearing.before?.(args)
    const output = await run(args, input)
    clearing.after?.(args)
    return output
  })
  return { ...real, clearUnindexedCheckoutFiles }
})
/** Set to say whether two folders are known to be on separate disks. */
const disks = vi.hoisted(() => ({ separate: undefined as boolean | undefined }))
vi.mock('../src/mms/worktree/checkoutSlots', async (original) => {
  const real = await original<typeof import('../src/mms/worktree/checkoutSlots')>()
  return { ...real, onSeparateDisks: async (one: string, other: string) => disks.separate ?? await real.onSeparateDisks(one, other) }
})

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
 * - timing: a thread while the spare is refreshed or built, or while another repository's is; a thread that goes on after a
 *   Stop, or is restored, meanwhile; a Stop while Git holds the index lock, Git that does not end, a lock of another command; Mousse killed at each step; a move that fails, at each entry, and what can go wrong after it; files someone
 *   writes in the worktree meanwhile, in every kind of folder; builds that always fail, and builds that another Mousse beats
 * - what else is in the spare folder: another running Mousse's work, folders Mousse did not make
 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let base: string, repo: string, home: string, previousHome: string | undefined, info: ReturnType<typeof vi.spyOn>
let threads = 0
const timing = { ...SPARE_TIMING }
const stopTiming = { ...GIT_STOP_TIMING }

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-spare-')))
  repo = join(base, 'repo'); home = join(base, 'home')
  mkdirSync(repo)
  // The computer's own settings are left out from the start. A spare is not used once they change, and Git asks a Git LFS
  // `process` there, even an empty one, instead of a test's `smudge` and `clean`.
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1'); vi.stubEnv('GIT_CONFIG_GLOBAL', join(base, 'none'))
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
  spareProbe.step = undefined; moves.before = undefined; clearing.before = clearing.after = undefined; disks.separate = undefined
  await setSpareWorktrees(false)
  Object.assign(SPARE_TIMING, timing); Object.assign(GIT_STOP_TIMING, stopTiming); gitStopProbe.alive = undefined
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
const spareAt = (commit: string, place?: string): Promise<void> => waitUntil(() => {
  const folder = place ?? spareBase()
  try { return JSON.parse(readFileSync(join(folder, 'ready', 'spare.json'), 'utf8')).made.commit === commit && readdirSync(folder).length === 1 } catch { return false }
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
/** What a chat's next message does first for a worktree that a Stop or a restart left unfinished. */
async function resume(directory: string, project: string): Promise<boolean> {
  const lease = tryAcquireExecutionLease(directory, { source: 'the next message' })!
  try { return await new ThreadWorkspaceManager(directory).resumeInterruptedProvision(project, lease) } finally { releaseExecutionLeaseHandle(lease) }
}
const processThere = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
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
/**
 * A stand-in for the Git LFS program that answers as `cat` does, after `first`.
 */
function gitLfs(first = ''): void {
  const bin = join(base, 'bin'); mkdirSync(bin); writeFileSync(join(bin, 'git-lfs'), `#!/bin/sh\n${first}\nexec cat\n`); chmodSync(join(bin, 'git-lfs'), 0o755)
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`)
}
/** Git LFS's own commands. `smudge` and `clean` go after them. */
function lfsFilter(smudge = '', clean = ''): void {
  gitLfs()
  write('.gitattributes', 'windows.txt text eol=crlf\napp/** filter=lfs\n')
  git(repo, 'config', 'filter.lfs.smudge', `git-lfs smudge -- %f${smudge}`); git(repo, 'config', 'filter.lfs.clean', `git-lfs clean -- %f${clean}`)
  commit('lfs'); trustRepositoryPrograms(repo)
}
/** A sparse checkout of `folders`. */
function sparseCheckout(...folders: string[]): void {
  write('.git/patterns', `${folders.join('\n')}\n`)
  git(repo, 'config', 'extensions.worktreeConfig', 'true'); git(repo, 'config', 'mousse.sparseCheckout', '.git/patterns')
}
/** A submodule in `modules/one`. A checkout makes an empty folder for it. */
function submodule(): void {
  write('.gitmodules', '[submodule "one"]\n\tpath = modules/one\n\turl = ../one\n'); write('modules/readme.txt', 'modules\n'); git(repo, 'add', '-A')
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(repo, 'rev-parse', 'HEAD')},modules/one`); git(repo, 'commit', '-qm', 'submodule')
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

const projectMoves: Array<{ name: string; move: () => void }> = [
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
    name: 'a sparse checkout', set: () => sparseCheckout('app', 'new')
  },
  { name: 'a split index and an untracked cache', set: () => { git(repo, 'config', 'core.splitIndex', 'true'); git(repo, 'config', 'core.untrackedCache', 'true') } },
  {
    name: 'Git LFS', set: () => lfsFilter()
  }
]

describe('a worktree made from a spare', () => {
  it.each(settings.flatMap(({ name, set }) => projectMoves.map((move) => ({ settings: name, set, since: move.name, move: move.move }))))('is the one a checkout makes, with $settings and $since since', async ({ set, move }) => {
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

  /**
   * A thread whose Git holds the index lock, once its files came from the spare. The filter Git waits for ends only when it
   * is killed. On Windows a file's new place is no change to Git, so it does not hold the lock there.
   */
  async function writingIndex() {
    const hold = join(base, 'hold'), filter = join(base, 'filter')
    gitLfs(`trap '' TERM; [ -e '${hold}' ] && echo $$ > '${filter}'; while [ -e '${hold}' ]; do sleep 0.05; done`)
    write('.gitattributes', 'windows.txt text eol=crlf\nroot.txt filter=lfs\n')
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f'); git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    commit('lfs'); trustRepositoryPrograms(repo)
    await withSpare()
    spareProbe.step = (step) => { if (step === 'claim-moved') writeFileSync(hold, '') }
    const { name, directory, manager } = newThread(), stop = new AbortController()
    const lease = tryAcquireExecutionLease(directory, { source: 'the thread' })!
    const stopped = manager.provision(name, 'main', repo, stop.signal, lease).then(() => 'made', (error: Error) => error.name)
    await waitUntil(() => existsSync(hold), 'the spare\'s files')
    const cwd = manager.load()!.worktreePath
    const lock = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'index.lock')
    await waitUntil(() => existsSync(lock) && existsSync(filter) && readFileSync(filter, 'utf8').endsWith('\n'), 'Git to write the index')
    const writer = () => (JSON.parse(readFileSync(join(directory, 'workspace-checkout.json'), 'utf8')) as { writer: { pid: number; locks?: string[] } }).writer
    // Git can be this far before Mousse has written down which process it is.
    await waitUntil(() => Boolean(writer().pid), 'the record of Git')
    /** What the next message does first, also after a restart: nothing here is known but what is on the disk. */
    const next = () => new ThreadWorkspaceManager(directory).resumeInterruptedProvision(repo, lease)
    return { manager, directory, lease, cwd, lock, stop: () => stop.abort(), stopped, writer, next, filter: Number(readFileSync(filter, 'utf8')), letGo: () => rmSync(hold, { force: true }) }
  }

  it.skipIf(process.platform === 'win32').each([{ how: 'ended', frozen: false }, { how: 'killed', frozen: true }])('is finished by the next message when Stop $how Git while it wrote the index', async ({ frozen }) => {
    const made = await writingIndex()
    if (frozen) process.kill(made.writer().pid, 'SIGSTOP')
    made.stop()
    expect(await made.stopped).toBe('AbortError')
    expect(() => process.kill(made.filter, 0)).toThrow('ESRCH')
    made.letGo()
    expect(await made.next()).toBe(true)
    releaseExecutionLeaseHandle(made.lease)
    expect(made.manager.load()!.lifecycle).toBe('ready')
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  it.skipIf(process.platform === 'win32')('is finished after a restart when Git had to be killed, and not while another command holds the lock', async () => {
    Object.assign(GIT_STOP_TIMING, { endWaitMs: 100, slowPollMs: 50 })
    const made = await writingIndex()
    // Git cannot end by itself. Mousse is as gone as it is in a restart: it never gets to clean up after the kill.
    gitStopProbe.alive = () => true
    process.kill(made.writer().pid, 'SIGSTOP')
    made.stop()
    await waitUntil(() => Boolean(made.writer().locks) && !processThere(made.writer().pid), 'the kill')
    made.letGo()
    expect(existsSync(made.lock)).toBe(true)

    // A damaged record is no record: the message is refused as for any other, and nothing is deleted.
    const file = join(made.directory, 'workspace-checkout.json'), saved = readFileSync(file, 'utf8')
    for (const locks of [1, {}, 'index.lock', [1]]) {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), writer: { ...made.writer(), locks } }))
      expect(await made.next()).toBe(false)
    }
    expect(existsSync(made.lock)).toBe(true)
    writeFileSync(file, saved)

    renameSync(made.lock, `${made.lock}.left`)
    const other = spawn('git', ['update-index', '--index-info'], { cwd: made.cwd, stdio: ['pipe', 'ignore', 'ignore'] })
    const ended = once(other, 'exit')
    await waitUntil(() => existsSync(made.lock), 'the other command\'s lock')
    expect(await made.next()).toBe(false)
    expect(existsSync(made.lock)).toBe(true)
    other.stdin.end()
    expect(await ended).toEqual([0, null])

    renameSync(`${made.lock}.left`, made.lock)
    expect(await made.next()).toBe(true)
    gitStopProbe.alive = undefined
    expect(await made.stopped).toBe('AbortError')
    releaseExecutionLeaseHandle(made.lease)
    expect(stateOf(made.cwd)).toEqual(await fresh())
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

  it('when someone wrote a file in the worktree before the first move, and no file is moved', async () => {
    await withSpare()
    const steps: SpareStep[] = []
    spareProbe.step = (step) => { steps.push(step); if (step === 'claim-written') writeFileSync(join(making(), 'mine.txt'), 'mine\n') }
    const made = await newThread().provision()
    expect([made.from, steps.includes('claim-moving'), git(made.cwd, 'status', '--porcelain')]).toEqual(['checkout', false, '?? mine.txt'])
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

  it('after a filter that Git LFS is only a part of', async () => {
    lfsFilter('; git log -1 --format=stamp:%s', ' | grep -v ^stamp:')
    await withSpare()
    SPARE_TIMING.afterMoveMs = 60_000
    write('root.txt', 'second\n'); commit('second')
    const made = await newThread().provision()
    expect([made.from, readFileSync(join(made.cwd, 'app', 'a.txt'), 'utf8')]).toEqual(['checkout', 'a\nstamp:second\n'])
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

/** The worktree of the thread that is being made. */
const making = (): string => join(dirname(spareBase()), 'threads', `t${threads}`, 'main')

describe('when a file cannot be moved into the worktree', () => {
  const entries = (): number => readdirSync(join(ready(), 'files')).length - 1
  /** Makes the moves of these kinds fail from the `nth` on; `failed` runs at each. */
  function failMoves({ nth = 1, kinds = ['folder', 'file'], failed }: { nth?: number; kinds?: Array<'folder' | 'file'>; failed?: () => void } = {}): { failed: number } {
    const count = { all: 0, failed: 0 }
    moves.into = 0
    moves.before = (kind) => {
      if (++count.all < nth || !kinds.includes(kind)) return
      count.failed++; failed?.()
      throw Object.assign(new Error('refused'), { code: 'EIO' })
    }
    return count
  }

  const projects: Array<{ name: string; set: () => void; windows?: boolean }> = [
    { name: 'plain files, links and modes', set: () => undefined, windows: true },
    { name: 'a CRLF file and automatic line endings', set: () => { write('kept.txt', 'one\r\ntwo\r\n'); commit('crlf'); write('.gitattributes', '* text=auto\n'); commit('auto') }, windows: true },
    { name: 'a file name with a line break', set: () => { write('two\nlines.txt', 'text\n'); commit('break') } },
    { name: 'a file name that starts with a quote', set: () => { write('"quoted.txt', 'text\n'); commit('quote') } },
    { name: 'a submodule', set: submodule, windows: true },
    { name: 'a sparse checkout', set: () => sparseCheckout('app', 'new'), windows: true },
    { name: 'a sparse checkout that expects files outside it', set: () => { sparseCheckout('app', 'new'); git(repo, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true') }, windows: true },
    { name: 'a trusted filter that depends on the commit', set: stampFilter },
    { name: 'Git LFS', set: () => lfsFilter() },
    { name: 'a split index and an untracked cache', set: () => { git(repo, 'config', 'core.splitIndex', 'true'); git(repo, 'config', 'core.untrackedCache', 'true') }, windows: true }
  ]
  it.each(projects.filter(({ windows }) => windows || process.platform !== 'win32').flatMap((project) => [
    { ...project, which: 'every folder', fail: () => failMoves({ kinds: ['folder'] }) },
    { ...project, which: 'everything', fail: () => failMoves() },
    // By then some folders and files are in the worktree.
    { ...project, which: 'everything from the fifth on', fail: () => failMoves({ nth: 5 }) }
  ]))('and $which cannot, the worktree is the one a checkout makes, in a project with $name', async ({ set, fail }) => {
    set()
    await withSpare()
    const count = fail()
    const made = await newThread().provision()
    moves.before = undefined
    expect(count.failed).toBeGreaterThan(0)
    expect(moves.into).toBe(0)
    expect(made.from).toBe('spare')
    const state = stateOf(made.cwd)
    expect(state.status).toBe('')
    expect(state).toEqual(await fresh())
  })

  it.each([
    // Two, as one can be the first to go.
    { what: 'a file cannot be copied either', step: 'claim-moving' as const, change: (folder: string) => { for (const name of ['run.sh', 'windows.txt']) rmSync(join(folder, 'files', name), { force: true }) } },
    ...process.platform === 'win32' ? [] : [{ what: 'a file deep in a folder cannot be copied either', step: 'claim-written' as const, change: (folder: string) => chmodSync(join(folder, 'files', 'app', 'deep', 'b.txt'), 0) }],
    { what: 'the index cannot be put in place', step: 'claim-moving' as const, change: (folder: string) => rmSync(join(folder, 'git', 'index'), { force: true }) }
  ])('and $what, the files are checked out', async ({ step, change }) => {
    await withSpare()
    failMoves()
    spareProbe.step = (at, folder) => { if (at === step) change(folder) }
    const made = await newThread().provision()
    expect(made.from).toBe('checkout')
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  it('a file edited while the worktree is cleared for the checkout stays, and the thread names it', async () => {
    await withSpare()
    // The files are in the worktree by then, and the index cannot follow.
    spareProbe.step = (at, folder) => { if (at === 'claim-moving') rmSync(join(folder, 'git', 'index'), { force: true }) }
    // One gets longer and one keeps its size.
    const mine = { 'app/a.txt': 'a\nmine\n', 'root.txt': 'mine\n' }
    let edited = 0
    clearing.after = ([command]) => {
      // Mousse has read every file as the commit's own, and has deleted none.
      if (command === 'hash-object') for (const [path, text] of Object.entries(mine)) { expect(readFileSync(join(making(), path), 'utf8')).toBe(readFileSync(join(repo, path), 'utf8')); writeFileSync(join(making(), path), text); edited++ }
    }
    await expect(newThread().provision()).rejects.toThrow(/app\/a\.txt[\s\S]*root\.txt/)
    expect(edited).toBe(2)
    for (const [path, text] of Object.entries(mine)) expect(readFileSync(join(making(), path), 'utf8')).toBe(text)
  })

  it('the checkout waits for the files that still move', async () => {
    write('app/slow.txt', 'slow\n'); commit('slow')
    await withSpare()
    let cleared: boolean | undefined
    clearing.before = () => { cleared ??= existsSync(join(making(), 'app', 'slow.txt')) }
    moves.before = async (kind, from) => {
      if (kind === 'folder') throw new Error('refused')
      // It cannot be copied either.
      if (basename(from) === 'a.txt') { rmSync(from); throw new Error('refused') }
      // Long enough for a checkout that does not wait.
      if (basename(from) === 'slow.txt') for (let i = 0; i < 200 && cleared === undefined; i++) await new Promise((resolve) => { setTimeout(resolve, 10) })
    }
    const made = await newThread().provision()
    expect([made.from, cleared]).toEqual(['checkout', true])
    moves.before = undefined
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  it.each([
    { what: 'a file', put: (path: string) => writeFileSync(path, 'mine\n') },
    { what: 'a link to another folder', put: (path: string) => symlinkSync(join(base, 'elsewhere'), path, 'junction') }
  ])('$what someone put in the place of a folder stays, nothing is written through it, and the thread says so', async ({ put }) => {
    mkdirSync(join(base, 'elsewhere'))
    await withSpare()
    failMoves({ failed: () => { if (!existsSync(join(making(), 'app'))) put(join(making(), 'app')) } })
    await expect(newThread().provision()).rejects.toThrow(/would be (?:overwritten|removed)|lose untracked files/)
    expect(lstatSync(join(making(), 'app')).isDirectory()).toBe(false)
    expect(readdirSync(join(base, 'elsewhere'))).toEqual([])
  })

  it.each([{ how: 'moved', fail: () => undefined }, { how: 'copied', fail: () => failMoves({ kinds: ['file'] }) }])('a file someone wrote between two moves stays, as their change, when files are $how', async ({ fail }) => {
    await withSpare()
    fail()
    // Those of these that have not moved yet, which is one at least.
    const mine: string[] = []
    spareProbe.step = (step, folder) => {
      if (step !== 'claim-moving' || mine.length) return
      mine.push(...['empty', 'windows.txt'].filter((name) => existsSync(join(folder, 'files', name))))
      for (const name of mine) writeFileSync(join(making(), name), 'mine\n')
    }
    const made = await newThread().provision()
    expect([made.from, mine.length > 0]).toEqual(['spare', true])
    for (const name of mine) expect(readFileSync(join(made.cwd, name), 'utf8')).toBe('mine\n')
    expect(git(made.cwd, 'diff', '--name-only').split('\n')).toEqual(mine)
    git(made.cwd, 'checkout', '--', ...mine)
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  it('a file someone wrote at the last moment stays, in the place of a file and of a folder', async () => {
    write('zz/one.txt', 'one\n'); commit('zz')
    await withSpare()
    // After Mousse looked, and before the system moves.
    moves.before = (_kind, from) => {
      const name = basename(from), to = join(making(), name)
      if (dirname(from).endsWith('files') && ['empty', 'windows.txt', 'zz'].includes(name) && !existsSync(to)) {
        if (name === 'zz') { mkdirSync(to); writeFileSync(join(to, 'one.txt'), 'mine\n') } else writeFileSync(to, 'mine\n')
      }
    }
    const made = await newThread().provision()
    moves.before = undefined
    expect(made.from).toBe('spare')
    for (const path of ['empty', 'windows.txt', 'zz/one.txt']) expect(readFileSync(join(made.cwd, path), 'utf8')).toBe('mine\n')
    git(made.cwd, 'checkout', '--', '.')
    expect(stateOf(made.cwd)).toEqual(await fresh())
  })

  it('every file someone wrote meanwhile stays: in a folder of the project, a submodule\'s folder and one outside the sparse checkout', async () => {
    submodule(); sparseCheckout('app', 'modules'); git(repo, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true')
    const expected = await fresh()
    await withSpare()
    const all = entries()
    for (let nth = 1; nth <= all; nth++) {
      const mine: string[] = []
      const writeMine = (): void => {
        for (const folder of ['app', 'app/deep', 'modules/one', 'other']) {
          const path = join(folder, `mine-${mine.length}.txt`)
          mkdirSync(join(making(), folder), { recursive: true }); writeFileSync(join(making(), path), path)
          mine.push(path)
        }
      }
      failMoves({ nth, failed: writeMine })
      const steps: SpareStep[] = []
      spareProbe.step = (step) => { steps.push(step); if (step === 'claim-moving' || step === 'claim-parts') writeMine() }
      const made = await newThread().provision()
      expect(made.cwd).toBe(making())
      expect([made.from, moves.into, steps.includes('claim-parts')]).toEqual(['spare', 0, true])
      spareProbe.step = undefined; moves.before = undefined
      expect(mine.length).toBeGreaterThan(8)
      for (const path of mine) expect(readFileSync(join(made.cwd, path), 'utf8')).toBe(path)
      for (const path of mine) rmSync(join(made.cwd, path))
      rmSync(join(made.cwd, 'other'), { recursive: true })
      expect(stateOf(made.cwd)).toEqual(expected)
      await spareAt(git(repo, 'rev-parse', 'HEAD'))
    }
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

  /** Another repository, whose checkouts write their file once `open` is called. */
  function slowRepository() {
    const path = join(base, 'slow'), gate = join(base, 'gate')
    mkdirSync(path)
    git(path, 'init', '-q', '-b', 'main'); git(path, 'config', 'user.name', 'Test'); git(path, 'config', 'user.email', 'test@example.test')
    // As Git LFS, the one filter a spare is refreshed with.
    gitLfs(`while [ ! -e '${gate.replaceAll('\\', '/')}' ]; do sleep 0.05; done`)
    git(path, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f'); git(path, 'config', 'filter.lfs.clean', 'cat')
    const change = (text: string): void => { writeFileSync(join(path, 'slow.txt'), text); git(path, 'add', '-A'); git(path, 'commit', '-qm', 'slow') }
    writeFileSync(join(path, '.gitattributes'), 'slow.txt filter=lfs\n'); change('slow\n'); trustRepositoryPrograms(path)
    let place = ''
    const thread = async (): Promise<string> => {
      const name = `t${++threads}`, directory = join(base, name)
      mkdirSync(directory)
      const { repositoryId } = await new ThreadWorkspaceManager(directory).provision(name, 'main', path)
      place = join(home, 'repositories', repositoryId, 'worktrees', 'spare')
      return (info.mock.calls.findLast(([line, detail]) => line === '[worktree] made' && (detail as { threadId: string }).threadId === name)![1] as { files: string }).files
    }
    const open = (): void => writeFileSync(gate, '')
    const close = (): void => rmSync(gate)
    /** The build of its spare writes files, and holds the drive's checkout slot. */
    const writing = (step = 'build'): Promise<void> => waitUntil(() => existsSync(place) && readdirSync(place).some((name) => name.startsWith(step) && existsSync(join(place, name, 'git', 'index.lock'))), 'the slow repository')
    return { path, change, thread, open, close, writing, place: () => place, ready: () => existsSync(join(place, 'ready')) }
  }
  /** One whose spare is being written. `builds` counts how often that began. */
  async function writingElsewhere() {
    const slow = slowRepository()
    const count = { builds: 0 }
    spareProbe.step = (step, folder) => { if (step === 'build-made' && folder.startsWith(slow.place()) && !count.builds++) slow.close() }
    slow.open(); await slow.thread()
    await slow.writing()
    return { ...slow, count }
  }

  it('makes way for a thread in another repository, which does not wait for it, and is built after it', async () => {
    const slow = await writingElsewhere()
    try {
      const made = newThread().provision()
      let settled = false
      void made.then(() => { settled = true })
      await waitUntil(() => settled, 'the thread, while the other repository\'s files wait')
      expect((await made).from).toBe('checkout')
      expect(slow.ready()).toBe(false)
    } finally { slow.open() }
    await waitUntil(slow.ready, 'the spare that made way')
    expect(await slow.thread()).toBe('spare')
  })

  it('makes way for a thread that goes on after a Stop, and is built once that has its files', async () => {
    const slow = slowRepository()
    let builds = 0
    spareProbe.step = (step) => { if (step === 'build-made') builds++ }
    const { name, directory, manager } = newThread(), stop = new AbortController()
    try {
      const stopped = manager.provision(name, 'main', slow.path, stop.signal).then(() => 'made', (error: Error) => error.name)
      // Its folder is there before Git has registered it.
      const thread = (): string => { try { return join(git(manager.load()!.worktreePath, 'rev-parse', '--absolute-git-dir'), 'index.lock') } catch { return '' } }
      await waitUntil(() => existsSync(thread()), 'the thread\'s files')
      stop.abort()
      expect(await stopped).toBe('AbortError')
      const lock = thread(), spare = join(home, 'repositories', manager.load()!.repositoryId, 'worktrees', 'spare')
      await waitUntil(() => existsSync(spare) && readdirSync(spare).some((build) => existsSync(join(spare, build, 'git', 'index.lock'))), 'the spare\'s files')
      expect(existsSync(lock)).toBe(false)

      const resumed = resume(directory, slow.path)
      await waitUntil(() => existsSync(lock), 'the thread, while the spare\'s files wait')
      await new Promise((resolve) => { setTimeout(resolve, 300) })
      expect(builds).toBe(1)
      slow.open()
      expect(await resumed).toBe(true)
      expect(readFileSync(join(manager.load()!.worktreePath, 'slow.txt'), 'utf8')).toBe('slow\n')
      await waitUntil(() => existsSync(join(spare, 'ready')), 'the spare')
      expect(builds).toBe(2)
    } finally { slow.open() }
  })

  it.each([
    { what: 'with a sparse checkout', set: () => sparseCheckout('app'), untrusted: false },
    { what: 'of a pull request from someone else', set: () => { git(repo, 'config', 'extensions.worktreeConfig', 'true') }, untrusted: true }
  ])('makes way for a restored worktree $what', async ({ set, untrusted }) => {
    set()
    const thread = newThread()
    const { cwd } = await thread.provision({ untrusted }, git(repo, 'rev-parse', 'HEAD'))
    rmSync(cwd, { recursive: true })
    const slow = await writingElsewhere()
    try {
      let restored = false
      const restore = thread.manager.restore(repo).then(() => { restored = true })
      await Promise.race([restore, waitUntil(() => restored, 'the worktree, while the other repository\'s files wait')])
      expect([existsSync(join(cwd, 'app', 'a.txt')), slow.ready()]).toEqual([true, false])
    } finally { slow.open() }
  })

  it('goes on when the thread needs no checkout there: with a spare of its own, or known to be on another disk', async () => {
    await withSpare()
    const slow = await writingElsewhere()
    try {
      expect((await newThread().provision()).from).toBe('spare')
      disks.separate = true
      const checkout = newThread().provision()
      await waitUntil(() => git(repo, 'worktree', 'list').split('\n').length === 4, 'the thread')
      await new Promise((resolve) => { setTimeout(resolve, 300) })
      slow.open()
      await checkout
    } finally { slow.open() }
    await waitUntil(slow.ready, 'the spare')
    expect(slow.count.builds).toBe(1)
  })

  it.each([{ takes: 'a moment, and goes on', ends: true }, { takes: 'long, and is built again', ends: false }])('that is only refreshed for another repository takes $takes', async ({ ends }) => {
    const slow = await writingElsewhere()
    slow.open(); await waitUntil(slow.ready, 'the spare')
    SPARE_TIMING.refreshEndMs = ends ? 30_000 : 100
    slow.close(); slow.change('changed\n'); await slow.writing('refresh')
    try {
      const made = newThread().provision()
      if (ends) {
        await waitUntil(() => existsSync(join(repo, '.git', 'worktrees')), 'the thread'); await new Promise((resolve) => { setTimeout(resolve, 300) })
        slow.open()
      }
      let settled = false
      void made.then(() => { settled = true })
      await waitUntil(() => settled, 'the thread')
      expect((await made).from).toBe('checkout')
    } finally { slow.open() }
    await spareAt(git(slow.path, 'rev-parse', 'HEAD'), slow.place())
    expect(slow.count.builds).toBe(ends ? 1 : 2)
  })

  it('goes on when a thread of its own repository waits for it', async () => {
    const slow = await writingElsewhere()
    const waiting = slow.thread()
    await new Promise((resolve) => { setTimeout(resolve, 500) })
    const other = newThread().provision()
    await new Promise((resolve) => { setTimeout(resolve, 500) })
    slow.open()
    expect(await waiting).toBe('spare')
    expect((await other).from).toBe('checkout')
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

describe('another Mousse on the same home', () => {
  /** Puts its ready spare there at `step`, as long as `times` says. */
  function beat(step: SpareStep, times: number): { steps: SpareStep[] } {
    const count = { steps: [] as SpareStep[] }
    spareProbe.step = (at) => {
      count.steps.push(at)
      if (at === step && times-- > 0) { mkdirSync(ready()); writeFileSync(join(ready(), 'theirs.txt'), 'theirs\n') }
    }
    return count
  }

  it('that was first with a spare does not count as a failed build', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { steps } = beat('build-written', 2)
    for (let n = 1; n <= 2; n++) {
      await newThread().provision()
      await waitUntil(() => steps.filter((step) => step === 'build-written').length === n && existsSync(ready()) && !left().length, 'the lost race')
      expect(readFileSync(join(ready(), 'theirs.txt'), 'utf8')).toBe('theirs\n')
      rmSync(ready(), { recursive: true })
    }
    await withSpare()
    expect(warned).not.toHaveBeenCalled()
  })

  it('that was first after a refresh leaves nothing to build', async () => {
    await withSpare()
    const { steps } = beat('refresh-written', 1)
    write('root.txt', 'moved\n'); commit('moved')
    await waitUntil(() => steps.includes('refresh-written') && !left().length, 'the lost race')
    await setSpareWorktrees(false)
    expect(readFileSync(join(ready(), 'theirs.txt'), 'utf8')).toBe('theirs\n')
    expect(steps).not.toContain('build-made')
  })
})

describe('two spellings of one name', () => {
  it.each([
    { before: ['app/a.txt'], changed: ['App/new.txt'], twice: true },
    { before: ['a.txt', 'A.txt'], changed: ['a.txt'], twice: true },
    { before: ['caf\u00e9/a.txt'], changed: ['cafe\u0301/b.txt'], twice: true },
    { before: ['b.txt'], changed: ['new/a.txt', 'NEW/a.txt'], twice: true },
    { before: ['app/a.txt', 'app/b.txt', 'app'], changed: ['app/a.txt', 'app/deep/c.txt'], twice: false },
    // Not touched by the change, so both came from one checkout.
    { before: ['x/a.txt', 'X/b.txt', 'app/a.txt'], changed: ['app/a.txt'], twice: false }
  ])('$before with $changed: $twice', async ({ before, changed, twice }) => {
    expect(await spelledTwice(before, changed)).toBe(twice)
  })

  it('are looked for in a very large project while other work goes on', async () => {
    let turns = 0
    const turn = setInterval(() => { turns++ }, 0)
    try { expect(await spelledTwice(Array.from({ length: 100_000 }, (_, n) => `folder-${n % 500}/deep/file-${n}.txt`), ['app/a.txt'])).toBe(false) } finally { clearInterval(turn) }
    expect(turns).toBeGreaterThan(5)
  })

  it('are not looked for when too many files changed', async () => {
    await withSpare()
    SPARE_TIMING.afterMoveMs = 60_000
    git(repo, 'mv', 'app/a.txt', 'app/A.txt'); for (let n = 0; n <= 1_000; n++) write(`many/${n}`, `${n}\n`)
    commit('many')
    expect((await newThread().provision()).from).toBe('checkout')
    expect(info.mock.calls.filter(([line]) => String(line).startsWith('[spare]'))).toEqual([['[spare] the files are checked out instead', { reason: 'Too many files changed since the spare was made.' }]])
  })
})

describe('the next start', () => {
  const CHILD = { format: 'esm' as const, packages: 'external' as const, banner: { js: 'import { createRequire as fixtureRequire } from "node:module"; const require = fixtureRequire(import.meta.url); const __dirname = import.meta.dirname; const __filename = import.meta.filename;' } }
  const steps: SpareStep[] = ['build-made', 'build-written', 'refresh-taken', 'refresh-written', 'claim-taken', 'claim-written', 'claim-parts', 'claim-moving', 'claim-moved', 'drop']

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
    // What someone wrote while it was made, which is how the child gets to this step.
    for (const folder of step === 'claim-parts' ? ['app', 'other'] : []) {
      expect(readFileSync(join(made.worktreePath, folder, 'mine.txt'), 'utf8')).toBe('mine\n')
      rmSync(join(made.worktreePath, folder, 'mine.txt'))
    }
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
