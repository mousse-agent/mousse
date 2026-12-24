import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadJournal } from '../../src/mms/data/ThreadJournal'
import { readCheckoutProcess, saveCheckoutProcess, type CheckoutProcessRecord } from '../../src/mms/workspace/checkoutProcess'
import { ThreadWorkspaceManager } from '../../src/mms/workspace/ThreadWorkspaceManager'
import { WorkspaceResolver } from '../../src/mms/workspace/WorkspaceResolver'
import { releaseExecutionLeaseHandle, waitAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import { setSpareWorktrees } from '../../src/mms/worktree/spareWorktree'
import * as lifecycle from '../../src/mms/lifecycle/lifecycleGit'
import { spareDrive } from '../../src/mms/worktree/spareLimits'
import * as checkout from '../../src/mms/worktree/worktreeCheckout'

/** Runs right before Mousse removes a worktree's folder, once. */
const removing = vi.hoisted((): { folder?: (path: string) => void } => ({}))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  const rmdir: typeof real.rmdir = async (path, options) => {
    const { folder } = removing
    removing.folder = undefined
    folder?.(String(path))
    await real.rmdir(path, options)
  }
  return { ...real, rmdir }
})

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/**
 * A provision that ends while `git worktree add` registers the worktree (#3959). The chat's next message must run in a
 * worktree, and nothing Mousse cannot prove it made may change.
 *
 * Inputs:
 * - where Git was: every file it writes, in its order; before it started; after it ended but before Mousse recorded it
 * - how it ended: Git failed, a Stop, Mousse killed with Git's process recorded, and killed before that was recorded
 * - whose: marked by Mousse; not marked (an older Mousse, or a Git without `--reason`); another person's folder,
 *   worktree, lock or branch at the same name; files or work put into Mousse's own
 * - the chat: plain; prepared before Send; for a pull request; one that gets a ready-made worktree
 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let base: string, repo: string, home: string, directory: string, manager: ThreadWorkspaceManager, previousHome: string | undefined

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-registration-')))
  repo = join(base, 'repo'); home = join(base, 'home'); directory = join(base, 'thread')
  for (const dir of [repo, directory]) mkdirSync(dir)
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.test')
  writeFileSync(join(repo, 'root.txt'), 'root\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  previousHome = process.env.MOUSSE_HOME; process.env.MOUSSE_HOME = home
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  manager = new ThreadWorkspaceManager(directory)
})
afterEach(async () => {
  vi.restoreAllMocks()
  removing.folder = undefined
  await setSpareWorktrees(false)
  if (previousHome === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previousHome
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/** What Git has written when it ends at each step, in its order: the registration's files, then what is in the folder. */
const STEPS = {
  'before Git ran': {},
  'an empty registration': { admin: [] },
  'an empty lock': { admin: ['locked'], emptyLock: true },
  'the lock': { admin: ['locked'] },
  'the folder': { admin: ['locked'], folder: [] },
  'gitdir': { admin: ['locked', 'gitdir'], folder: [] },
  'an empty .git file': { admin: ['locked', 'gitdir'], folder: ['.git'], emptyDotGit: true },
  'the .git file': { admin: ['locked', 'gitdir'], folder: ['.git'] },
  'commondir': { admin: ['locked', 'gitdir', 'commondir'], folder: ['.git'] },
  'the lock of HEAD': { admin: ['locked', 'gitdir', 'commondir', 'refs', 'HEAD.lock'], folder: ['.git'] },
  'HEAD': { admin: ['locked', 'gitdir', 'commondir', 'refs', 'HEAD'], folder: ['.git'] },
  'everything': { admin: ['locked', 'gitdir', 'commondir', 'refs', 'HEAD', 'logs'], folder: ['.git'] }
} satisfies Record<string, { admin?: string[]; folder?: string[]; emptyLock?: true; emptyDotGit?: true }>
type Step = { admin?: string[]; folder?: string[]; emptyLock?: true; emptyDotGit?: true }

type End = 'a failure or Stop' | 'a kill' | 'a kill before Git\'s process was recorded'

const registrations = (): string => join(repo, '.git', 'worktrees')
const registered = (): string[] => existsSync(registrations()) ? readdirSync(registrations()).sort() : []
const branches = (): string[] => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort()

/** A provision that ends with Git at `step`. `before` runs just before Git starts and `after` once it ended. */
async function endAt(step: Step, end: End, options: { marked?: boolean; provision?: Parameters<ThreadWorkspaceManager['provision']>[6]; start?: string; before?: (path: string) => void; after?: (path: string, adminDir: string) => void } = {}) {
  const register = checkout.registerWorktree
  const stopped = vi.spyOn(checkout, 'registerWorktree').mockImplementationOnce(async (input) => {
    const path = input.add[0]!
    options.before?.(path)
    if (step.admin) {
      await register({ ...input, run: checkout.worktreeGit })
      const adminDir = join(registrations(), basename(path))
      // Without a mark, Git's own text is in the lock while it works.
      if (step.emptyLock) writeFileSync(join(adminDir, 'locked'), '')
      else if (options.marked === false) writeFileSync(join(adminDir, 'locked'), 'initializing\n')
      if (step.admin.includes('HEAD.lock')) writeFileSync(join(adminDir, 'HEAD.lock'), '')
      if (step.emptyDotGit) writeFileSync(join(path, '.git'), '')
      for (const name of readdirSync(adminDir)) if (!step.admin.includes(name)) rmSync(join(adminDir, name), { recursive: true })
      if (!step.folder) rmSync(path, { recursive: true })
      else if (!step.folder.length) rmSync(join(path, '.git'))
      options.after?.(path, adminDir)
    }
    throw new Error('Git ended')
  })
  // A killed Mousse writes no outcome.
  const append = ThreadJournal.prototype.append
  const journal = vi.spyOn(ThreadJournal.prototype, 'append').mockImplementation(function (this: ThreadJournal, entry) {
    if (end.startsWith('a kill') && entry.state === 'failed') throw new Error('Mousse was killed')
    return append.call(this, entry)
  })
  await expect(manager.provision('task', 'main', repo, undefined, undefined, options.start, options.provision)).rejects.toThrow()
  stopped.mockRestore(); journal.mockRestore()
  const record = JSON.parse(readFileSync(join(directory, 'workspace-checkout.json'), 'utf8')) as CheckoutProcessRecord
  const gone = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }))
  const writer: Record<End, CheckoutProcessRecord['writer']> = {
    'a failure or Stop': { kind: 'stopped', at: Date.now() },
    'a kill': { kind: 'running', pid: gone, at: Date.now() },
    'a kill before Git\'s process was recorded': { kind: 'starting' }
  }
  saveCheckoutProcess(directory, { ...record, writer: writer[end] })
  const metadata = manager.load()!
  expect(metadata.lifecycle).toBe('provisioning')
  return metadata
}

/** What the chat's next message does before its turn starts. */
async function nextMessage() {
  const lease = await waitAcquireExecutionLease(directory, { source: 'test' })
  try {
    return await new WorkspaceResolver(directory, 'task', repo, 'worktree').resolve('agent', 'main', undefined, lease)
  } finally { releaseExecutionLeaseHandle(lease) }
}

/** The chat has a working worktree of its own, which nothing keeps locked. */
async function runs(commit = git(repo, 'rev-parse', 'HEAD')) {
  const context = await nextMessage()
  const metadata = manager.load()!
  expect(metadata.lifecycle).toBe('ready')
  expect(context.workspacePath).toBe(metadata.worktreePath)
  expect(readFileSync(join(metadata.worktreePath, 'root.txt'), 'utf8')).toBe('root\n')
  expect(git(metadata.worktreePath, 'status', '--porcelain')).toBe('')
  expect(git(metadata.worktreePath, 'rev-parse', 'HEAD')).toBe(commit)
  expect(git(metadata.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(metadata.branch)
  expect(existsSync(join(git(metadata.worktreePath, 'rev-parse', '--absolute-git-dir'), 'locked'))).toBe(false)
  return metadata
}

/** Everything under a folder, with each file's content. */
function contents(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  return Object.fromEntries(readdirSync(path, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name), 'utf8')]))
}

/** Every step for one end; how it ended decides nothing else than whether Git may still run. */
const ENDINGS: Array<[string, End]> = [
  ...Object.keys(STEPS).map((name): [string, End] => [name, 'a failure or Stop']),
  ...['before Git ran', 'the lock', 'the folder', 'HEAD'].flatMap((name): Array<[string, End]> => [[name, 'a kill'], [name, 'a kill before Git\'s process was recorded']])
]

describe('the next message runs', () => {
  it.each(ENDINGS)('when Git was at "%s" at %s', async (name, end) => {
    const step = (STEPS as Record<string, Step>)[name]!
    const stopped = await endAt(step, end)
    const before = { registration: contents(join(registrations(), basename(stopped.worktreePath))), folder: contents(stopped.worktreePath) }
    const made = await runs()

    const mayRun = end === 'a kill before Git\'s process was recorded'
    const proven = Boolean(step.admin?.length) && !step.emptyLock
    if (mayRun) {
      // Git may still be at work there.
      expect(made.worktreePath).not.toBe(stopped.worktreePath)
      expect(contents(join(registrations(), basename(stopped.worktreePath)))).toEqual(before.registration)
      expect(contents(stopped.worktreePath)).toEqual(before.folder)
      expect(branches()).toEqual([made.branch, stopped.branch, 'main'].sort())
      return
    }
    // Only an empty folder, which nothing says who made, is left and not used.
    const emptyFolder = step.folder?.length === 0
    expect(made.worktreePath === stopped.worktreePath).toBe(!emptyFolder)
    if (emptyFolder) expect(readdirSync(stopped.worktreePath)).toEqual([])
    else expect(branches()).toEqual([made.branch, 'main'].sort())
    expect(registered()).toHaveLength(!step.admin || proven ? 1 : 2)
  })
})

describe('a chat that is blocked already', () => {
  it.each(['the lock', 'gitdir', 'commondir', 'HEAD', 'everything'] as const)('runs again and keeps what an older Mousse left at "%s"', async (name) => {
    const stopped = await endAt(STEPS[name], 'a failure or Stop', { marked: false })
    const adminDir = join(registrations(), basename(stopped.worktreePath))
    const before = { registration: contents(adminDir), folder: contents(stopped.worktreePath) }
    await runs()
    expect(contents(adminDir)).toEqual(before.registration)
    if ('folder' in STEPS[name]) expect(contents(stopped.worktreePath)).toEqual(before.folder)
  })

  it('runs again when the clearing itself was cut short', async () => {
    await endAt(STEPS.HEAD, 'a kill')
    const record = readFileSync(join(directory, 'workspace.json'))
    expect(await manager.reconcileFailedProvision(repo)).toBe(true)
    writeFileSync(join(directory, 'workspace.json'), record)
    await runs()
  })

  it('finishes a removal that was cut short', async () => {
    const stopped = await endAt({ admin: ['locked'] }, 'a kill')
    expect(readdirSync(join(registrations(), basename(stopped.worktreePath)))).toEqual(['locked'])
    await runs()
    expect(registered()).toHaveLength(1)
  })
})

describe('what Mousse cannot prove it made stays', () => {
  it('a file put into its own half-made worktree', async () => {
    const stopped = await endAt(STEPS.everything, 'a failure or Stop', { after: (path) => writeFileSync(join(path, 'mine.txt'), 'mine') })
    const made = await runs()
    expect(made.worktreePath).not.toBe(stopped.worktreePath)
    expect(readFileSync(join(stopped.worktreePath, 'mine.txt'), 'utf8')).toBe('mine')
    expect(git(stopped.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(stopped.branch)
  })

  it('work committed in its own half-made worktree', async () => {
    const stopped = await endAt(STEPS.everything, 'a failure or Stop', { after: (path) => { git(path, 'reset', '-q'); git(path, 'commit', '-qm', 'mine', '--allow-empty') } })
    const mine = git(stopped.worktreePath, 'rev-parse', 'HEAD')
    await runs()
    expect(git(repo, 'rev-parse', stopped.branch)).toBe(mine)
    expect(git(stopped.worktreePath, 'rev-parse', 'HEAD')).toBe(mine)
  })

  it('a ref someone set in its own half-made worktree', async () => {
    const stopped = await endAt(STEPS.everything, 'a failure or Stop', { after: (path) => git(path, 'update-ref', 'refs/worktree/mine', 'HEAD') })
    await runs()
    expect(git(stopped.worktreePath, 'rev-parse', 'refs/worktree/mine')).toBe(git(repo, 'rev-parse', 'HEAD'))
  })

  it('a file written into its own half-made worktree while it is removed', async () => {
    const stopped = await endAt(STEPS.everything, 'a failure or Stop')
    removing.folder = (path) => writeFileSync(join(path, 'mine.txt'), 'mine')
    await runs()
    expect(readFileSync(join(stopped.worktreePath, 'mine.txt'), 'utf8')).toBe('mine')
    expect(git(stopped.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(stopped.branch)
  })

  describe('its own half-made worktree that Mousse cannot see', () => {
    /** The registration and the branch stay as they were, and the chat runs elsewhere. */
    const staysAsItWas = async (stopped: { worktreePath: string; branch: string }, seenAgain: () => void) => {
      const adminDir = join(registrations(), basename(stopped.worktreePath))
      const before = { registration: contents(adminDir), commit: git(repo, 'rev-parse', stopped.branch) }
      const made = await runs()
      seenAgain()
      expect(made.worktreePath).not.toBe(stopped.worktreePath)
      expect(made.branch).not.toBe(stopped.branch)
      expect(contents(adminDir)).toEqual(before.registration)
      expect(git(repo, 'rev-parse', stopped.branch)).toBe(before.commit)
      return made
    }

    it.each([['with a file in it', false], ['that Git was told about', true], ['at the .git file', false]] as const)('moved, %s', async (name, repaired) => {
      const stopped = await endAt(name === 'at the .git file' ? STEPS['the .git file'] : STEPS.everything, 'a failure or Stop')
      const moved = join(base, 'moved')
      renameSync(stopped.worktreePath, moved)
      writeFileSync(join(moved, 'mine.txt'), 'mine')
      if (repaired) git(repo, 'worktree', 'repair', moved)
      const made = await staysAsItWas(stopped, () => undefined)
      if (name === 'at the .git file') return
      // A commit made in it stays on its own branch.
      git(moved, 'reset', '-q'); git(moved, 'add', 'mine.txt'); git(moved, 'commit', '-qm', 'mine')
      expect(git(repo, 'rev-parse', stopped.branch)).toBe(git(moved, 'rev-parse', 'HEAD'))
      expect(git(repo, 'rev-parse', made.branch)).toBe(git(repo, 'rev-parse', 'HEAD'))
    })

    it('on a disk that is not there, or replaced by an empty folder', async () => {
      const stopped = await endAt(STEPS.everything, 'a failure or Stop', { after: (path) => writeFileSync(join(path, 'mine.txt'), 'mine') })
      const away = join(base, 'away')
      renameSync(stopped.worktreePath, away)
      mkdirSync(stopped.worktreePath)
      await staysAsItWas(stopped, () => { rmSync(stopped.worktreePath, { recursive: true }); renameSync(away, stopped.worktreePath) })
      expect(git(stopped.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(stopped.branch)
      expect(readFileSync(join(stopped.worktreePath, 'mine.txt'), 'utf8')).toBe('mine')
    })

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('that cannot be read', async () => {
      const stopped = await endAt(STEPS.everything, 'a failure or Stop', { after: (path) => writeFileSync(join(path, 'mine.txt'), 'mine') })
      chmodSync(stopped.worktreePath, 0)
      try {
        await staysAsItWas(stopped, () => chmodSync(stopped.worktreePath, 0o755))
      } finally { chmodSync(stopped.worktreePath, 0o755) }
      expect(git(stopped.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(stopped.branch)
    })
  })

  it('its unused branch, with a Git that would keep the message waiting', async () => {
    const stopped = await endAt(STEPS['before Git ran'], 'a failure or Stop')
    const read = lifecycle.lifecycleReadAsync
    vi.spyOn(lifecycle, 'lifecycleReadAsync').mockImplementation(async (cwd, args, ...rest) => args[0] === 'version' ? 'git version 2.30.9\n' : read(cwd, args, ...rest))
    const remove = vi.spyOn(lifecycle, 'deleteVerifiedBranchAsync')
    await runs()
    expect(remove).not.toHaveBeenCalled()
    expect(branches()).toContain(stopped.branch)
  })

  it('a branch that moved on', async () => {
    const stopped = await endAt(STEPS['the lock'], 'a failure or Stop')
    const mine = git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'mine')
    git(repo, 'update-ref', `refs/heads/${stopped.branch}`, mine)
    await runs()
    expect(git(repo, 'rev-parse', stopped.branch)).toBe(mine)
  })

  it('a branch someone made again under the same name', async () => {
    const stopped = await endAt(STEPS['the lock'], 'a failure or Stop')
    git(repo, 'branch', '-D', stopped.branch); git(repo, 'branch', stopped.branch)
    await runs()
    expect(branches()).toContain(stopped.branch)
  })

  it('a folder a person made at the same moment', async () => {
    const stopped = await endAt({}, 'a failure or Stop', { before: (path) => { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'mine.txt'), 'mine') } })
    const made = await runs()
    expect(made.worktreePath).not.toBe(stopped.worktreePath)
    expect(contents(stopped.worktreePath)).toEqual({ [join(stopped.worktreePath, 'mine.txt')]: 'mine' })
  })

  it('a worktree a person made at the same moment, locked or not', async () => {
    const stopped = await endAt({}, 'a failure or Stop', { before: (path) => { git(repo, 'worktree', 'add', '-q', '--lock', '-b', 'theirs', path) } })
    const adminDir = join(registrations(), basename(stopped.worktreePath))
    const before = contents(adminDir)
    const made = await runs()
    expect(made.worktreePath).not.toBe(stopped.worktreePath)
    expect(contents(adminDir)).toEqual(before)
    expect(git(stopped.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe('theirs')
    expect(git(stopped.worktreePath, 'status', '--porcelain')).toBe('')
  })

  it('another repository\'s worktree at the path, registered there under the same name', async () => {
    const other = join(base, 'other')
    mkdirSync(other); git(other, 'init', '-q', '-b', 'main'); git(other, '-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'other', '--allow-empty')
    const stopped = await endAt(STEPS['the lock'], 'a failure or Stop')
    git(other, 'worktree', 'add', '-q', '-b', 'theirs', stopped.worktreePath)
    expect(basename(git(stopped.worktreePath, 'rev-parse', '--absolute-git-dir'))).toBe(basename(stopped.worktreePath))
    const made = await runs()
    expect(made.worktreePath).not.toBe(stopped.worktreePath)
    expect(git(stopped.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe('theirs')
    // Mousse's own registration named no folder, so it is gone.
    expect(registered()).toEqual([basename(made.worktreePath)])
  })
})

it('a chat prepared before Send runs too', async () => {
  await endAt(STEPS.HEAD, 'a failure or Stop', { provision: { prepared: {} } })
  await runs()
  expect(manager.load()!.prepared).toBeUndefined()
})

it('a pull request\'s chat stays on the pull request\'s commit, with its safety', async () => {
  git(repo, 'config', 'extensions.worktreeConfig', 'true')
  const pull = git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'pull')
  await endAt(STEPS.HEAD, 'a kill', { start: pull, provision: { untrusted: true } })
  const made = await runs(pull)
  expect(made.untrusted).toBe(true)
})

it('a chat that gets a ready-made worktree runs, and takes the lock off', async () => {
  // Enough free space for a ready-made worktree, whatever this disk has.
  vi.spyOn(spareDrive, 'free').mockResolvedValue(1000 * 1024 ** 3)
  await setSpareWorktrees(true)
  const first = join(base, 'first')
  mkdirSync(first)
  await new ThreadWorkspaceManager(first).provision('first', 'main', repo)
  const spare = (): boolean => readdirSync(join(home, 'repositories')).some((name) => existsSync(join(home, 'repositories', name, 'worktrees', 'spare', 'ready', 'spare.json')))
  await vi.waitFor(() => { expect(spare()).toBe(true) }, { timeout: 30_000, interval: 20 })
  await endAt(STEPS.HEAD, 'a failure or Stop')
  await runs()
  const made = vi.mocked(console.info).mock.calls.findLast(([line]) => line === '[worktree] made')![1] as { threadId: string; files: string }
  expect(made).toMatchObject({ threadId: 'task', files: 'spare' })
})

it('takes the lock off when Mousse was killed after it recorded the registration', async () => {
  const populate = vi.spyOn(checkout, 'populateWorktree').mockRejectedValueOnce(new Error('killed'))
  await expect(manager.provision('task', 'main', repo)).rejects.toThrow()
  populate.mockRestore()
  const last = [...new ThreadJournal(directory).latestByOperation().values()].find((entry) => entry.operationType === 'workspace-provision')!
  const record = (await readCheckoutProcess(directory, last.operationId))!
  writeFileSync(join(record.registration!.adminDir, 'locked'), `mousse: provision ${last.operationId}\n`)
  const stopped = manager.load()!
  expect((await runs()).worktreePath).toBe(stopped.worktreePath)
})

it('registers without the mark when Git does not know --reason', async () => {
  const path = join(home, 'repositories', 'one', 'worktrees', 'threads', 'old', 'main')
  git(repo, 'branch', 'old')
  const asked: string[][] = []
  await checkout.registerWorktree({
    cwd: repo, add: [path, 'old'], mark: 'mousse: provision one',
    run: async (cwd, args, input, observer) => {
      asked.push(args)
      if (args.includes('--reason')) throw Object.assign(new Error('unknown option'), { status: 129 })
      return checkout.worktreeGit(cwd, args, input, observer)
    }
  })
  expect(asked).toHaveLength(2)
  expect(git(path, 'symbolic-ref', '--short', 'HEAD')).toBe('old')
})
