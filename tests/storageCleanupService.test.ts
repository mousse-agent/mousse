import { afterEach, describe, expect, it, vi } from 'vitest'
import { execSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { type StorageCleanupItem, type StorageCleanupReport, type StoragePolicy } from '../src/shared/storage'
import { measureTree } from '../src/mms/lifecycle/diskMeasure'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { IGNORED_COPY_LIMITS } from '../src/mms/worktree/ignoredContent'
import { StorageCleanupService } from '../src/mms/lifecycle/StorageCleanupService'
import { StoragePolicyStore } from '../src/mms/lifecycle/StoragePolicyStore'
import * as dependencyTrim from '../src/mms/worktree/dependencyTrim'
import { takeTrimNote, trimJournalPath } from '../src/mms/worktree/dependencyTrim'
import type { OutsideUse } from '../src/mms/worktree/outsideUse'
import { unclaimedFolders } from '../src/mms/worktree/storagePage'
import * as verifiedDelete from '../src/mms/lifecycle/verifiedDelete'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { worktreeListFor } from '../src/mms/worktree/WorktreeList'
import { sweepWorktreeAsync } from '../src/mms/worktree/worktreeSave'
import { checkWorktreeFolder, forgetWorktreeFolders, placeThreadWorktree, refreshWorktreeFolders, setWorktreeFolders } from '../src/mms/worktree/worktreeLayout'
import { fixtureGit as git, ownedHome } from './support/fixtureGit'
import { acquireExecutionLease, isExecutionLeaseHeld, releaseExecutionLeaseHandle, tryAcquireExecutionLease, waitAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { registerThreadLifecycleGate } from '../src/mms/queue/ThreadLifecycleAdmission'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { committedGitTemplate } from './support/gitBase'

const DAY = 86_400_000
const HOUR = 3_600_000
const OLD = new Date(Date.now() - 90 * DAY)
const roots: string[] = []
const owned: Array<() => void> = []
afterEach(() => { vi.restoreAllMocks(); for (const undo of owned.splice(0)) undo(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

// A base commit made 90 days ago, so the commit time of HEAD does not count as recent activity.
const copyBase = committedGitTemplate((repo) => {
  const run = (...args: string[]) => git(repo, args)
  run('init', '-q'); run('config', 'user.email', 'test@example.com'); run('config', 'user.name', 'Test'); run('config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, 'a.txt'), 'first\n'); run('add', '.')
  const previous = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE }
  process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = OLD.toISOString()
  try { run('commit', '-q', '-m', 'base') } finally {
    if (previous.author === undefined) delete process.env.GIT_AUTHOR_DATE; else process.env.GIT_AUTHOR_DATE = previous.author
    if (previous.committer === undefined) delete process.env.GIT_COMMITTER_DATE; else process.env.GIT_COMMITTER_DATE = previous.committer
  }
})

interface FixtureOptions {
  installationHome?: string
  /** False: the live thread index does not list the thread (its project was removed), as `getThread` then answers. */
  listed?: boolean
  idle?: (taskId: string) => string | undefined
  otherWork?: (path: string) => string | undefined
  outsideUse?: () => Promise<OutsideUse>
  thread?: Record<string, unknown>
  measure?: typeof measureTree
  freeSpace?: (path: string) => Promise<number | undefined>
  tidySpares?: () => Promise<void>
}

function fixture(options: FixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-storage-'))); roots.push(root)
  const home = join(root, 'profile'), location = join(home, 'thread-data', 'task'); mkdirSync(location, { recursive: true }); owned.push(ownedHome(home))
  writeFileSync(join(location, 'meta.json'), JSON.stringify({ id: 'task' })); writeFileSync(join(location, 'messages.json'), '[]')
  const store = new ResourceLifecycleStore({ profileId: 'test', profileHome: home }); store.registerTask({ taskId: 'task', location })
  registerThreadLifecycleGate(home, store)
  const repo = join(root, 'repo'); mkdirSync(repo); copyBase(repo)
  const repositoryId = resolveRepositoryIdentity(repo).key
  const worktree = join(home, 'repositories', repositoryId, 'worktrees', 'threads', 'task', 'main'); mkdirSync(join(worktree, '..'), { recursive: true })
  const branch = 'mousse/thread/task/main'; git(repo, ['worktree', 'add', '-q', '-b', branch, worktree])
  const sha = git(repo, ['rev-parse', 'HEAD']), retainedRef = 'refs/mousse/threads/task/main'; git(repo, ['update-ref', retainedRef, sha])
  const workspace = { schemaVersion: 1, threadId: 'task', worktreePath: worktree, branch, repositoryId, retainedRef, baseSha: sha, headSha: sha, integrationTarget: { baseSha: sha, checkoutPath: repo }, lifecycle: 'ready' }
  writeFileSync(join(location, 'workspace.json'), JSON.stringify(workspace))
  // Its record on the installation's worktree list, last used 90 days ago, as the list's start-up check would add it.
  mkdirSync(join(home, 'worktree-list'))
  writeFileSync(join(home, 'worktree-list', 'record-task.json'), JSON.stringify({ schemaVersion: 1, id: 'record-task', path: worktree, repositoryId, branch, owner: { kind: 'thread', profileId: 'test', threadId: 'task' }, lastUsedAt: OLD.toISOString(), keepReady: false, state: { kind: 'live' } }))
  const list = worktreeListFor(home)
  const admin = git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir'])
  mkdirSync(join(location, 'journal'))
  writeFileSync(join(location, 'journal', '0000000000000001.json'), JSON.stringify({ schemaVersion: 1, sequence: 1, operationId: 'provision', operationType: 'workspace-provision', state: 'planned', expectedPreState: { branch, worktreePath: worktree } }))
  writeFileSync(join(location, 'journal', '0000000000000002.json'), JSON.stringify({ schemaVersion: 1, sequence: 2, operationId: 'provision', operationType: 'workspace-provision', state: 'completed' }))
  const coordinator = new ResourceLifecycleCoordinator(store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {} })
  const clockState = { offset: 0 }
  const now = () => Date.now() + clockState.offset
  const policy = new StoragePolicyStore(store)
  const thread = { id: 'task', name: 'Task one', projectId: 'project-1', createdAt: OLD.toISOString(), ...options.thread }
  // What the profile answers for its worktrees (`MmsProfileServices.worktreeInUse`).
  list.addUseCheck('default', ({ owner, path }) => (owner.kind === 'dispatch' ? undefined : options.idle?.(owner.threadId)) ?? options.otherWork?.(path))
  const service = new StorageCleanupService({
    store, threads: { getThread: (id) => id === 'task' && options.listed !== false ? thread as never : undefined }, policy,
    worktreeList: list, installationHome: options.installationHome ?? home, now, measure: options.measure, outsideUse: options.outsideUse ?? (async () => ({ in: () => undefined })), freeSpace: options.freeSpace, tidySpares: options.tidySpares
  })
  const f = { root, home, location, repo, repositoryId, worktree, branch, sha, store, coordinator, clockState, policy, service, thread, now, list, admin }
  age(f)
  return f
}
type Fixture = ReturnType<typeof fixture>

/** Makes a worktree look unused since `at`: the time of its last Git activity, and of its files and rebuildable folders. */
function age(f: { location: string; admin: string; worktree: string }, at = OLD) {
  const log = join(f.admin, 'logs', 'HEAD')
  if (existsSync(log)) writeFileSync(log, readFileSync(log, 'utf8').replace(/> \d+ /g, `> ${Math.floor(at.getTime() / 1000)} `))
  for (const file of ['a.txt', 'node_modules', 'notes.txt'].map((name) => join(f.worktree, name))) if (existsSync(file)) utimesSync(file, at, at)
}
function setPolicy(f: Fixture, patch: { worktrees?: Partial<StoragePolicy['worktrees']> } = {}): StoragePolicy {
  const policy: StoragePolicy = {
    schemaVersion: 1,
    // Trimming is off unless a test turns it on, so the removal rule's tests see only their own rows.
    worktrees: { removeDays: null, subagentDays: null, cacheGb: null, lowDiskFreeGb: null, ...patch.worktrees }
  }
  return f.policy.configure(policy, true)
}
function updateWorkspace(f: Fixture, change: (workspace: Record<string, unknown>) => void) {
  const path = join(f.location, 'workspace.json'), workspace = JSON.parse(readFileSync(path, 'utf8')); change(workspace)
  writeFileSync(path, JSON.stringify(workspace))
}
/** A commit in the thread worktree, recorded in `workspace.json` the way a recorded operation would. */
function commit(f: Fixture, file = 'b.txt', content = 'second\n', record = true): string {
  // Committed 90 days ago, like the file times, so the commit is not the recent activity that keeps a worktree.
  writeFileSync(join(f.worktree, file), content); git(f.worktree, ['add', '.']); process.env.GIT_COMMITTER_DATE = OLD.toISOString()
  try { git(f.worktree, ['commit', '-q', '-m', file]) } finally { delete process.env.GIT_COMMITTER_DATE }
  const head = git(f.worktree, ['rev-parse', 'HEAD'])
  if (record) updateWorkspace(f, (workspace) => { workspace.headSha = head })
  age(f)
  return head
}
const defaultName = (f: Fixture) => git(f.repo, ['symbolic-ref', '--short', 'HEAD'])
/** origin/HEAD and origin/<default> at the current default tip, as a clone leaves them. */
function addRemote(f: Fixture) {
  const name = defaultName(f)
  git(f.repo, ['remote', 'add', 'origin', f.repo])
  git(f.repo, ['update-ref', `refs/remotes/origin/${name}`, git(f.repo, ['rev-parse', name])])
  git(f.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${name}`])
}
const item = (report: StorageCleanupReport, rule?: StorageCleanupItem['rule']) => report.items.find((entry) => entry.threadId === 'task' && (!rule || entry.rule === rule))
const unused = (days = 30) => ({ worktrees: { removeDays: days } })

describe('unused worktrees are saved, removed, and come back', () => {
  // The inputs: unused past the setting or not (the clock 40 days ahead makes files written now 40 days old); in use in
  // another profile (its check on the list), or not; a save that cannot be made (a merge in progress), after the trim.
  // The save's contents and its stops are tested on real repositories in worktreeSave.test.ts.
  const previousHome = process.env.MOUSSE_HOME
  afterEach(() => { if (previousHome === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previousHome })

  it('is kept while another profile uses it, then saved and removed with its branch kept, and the next turn brings it back with its files', async () => {
    const f = fixture(); setPolicy(f, unused(14))
    process.env.MOUSSE_HOME = f.home
    writeFileSync(join(f.worktree, 'a.txt'), 'changed\n'); writeFileSync(join(f.worktree, 'new.txt'), 'untracked\n')
    writeFileSync(join(f.worktree, 'staged.txt'), 'staged\n'); git(f.worktree, ['add', 'staged.txt'])
    f.clockState.offset = 40 * DAY
    const drop = f.list.addUseCheck('another-profile', (record) => record.path === f.worktree ? 'A terminal is open in this worktree' : undefined)
    expect(item(await f.service.run('manual'), 'worktree-unused')).toMatchObject({ outcome: 'kept', reason: 'A terminal is open in this worktree' })
    expect(existsSync(f.worktree)).toBe(true)
    drop()

    expect(item(await f.service.run('manual'), 'worktree-unused')).toMatchObject({ outcome: 'removed', reason: 'Unused for 40 days; saved, and it comes back when the thread is used' })
    expect(existsSync(f.worktree)).toBe(false)
    expect(git(f.repo, ['rev-parse', `refs/heads/${f.branch}`])).toBe(f.sha)
    expect((await f.list.get('record-task'))!.state.kind).toBe('saved')

    // The thread's next turn.
    updateWorkspace(f, (workspace) => { workspace.projectRelativeSubdirectory = '.'; workspace.conversationBranchId = 'main' })
    const context = await new WorkspaceResolver(f.location, 'task', f.repo, 'worktree').resolve('agent', 'main')
    expect(context.workspacePath).toBe(f.worktree)
    expect(readFileSync(join(f.worktree, 'a.txt'), 'utf8')).toBe('changed\n')
    expect(readFileSync(join(f.worktree, 'new.txt'), 'utf8')).toBe('untracked\n')
    expect(git(f.worktree, ['diff', '--cached', '--name-only'])).toBe('staged.txt')
    expect(git(f.worktree, ['branch', '--show-current'])).toBe(f.branch)
    expect((await f.list.get('record-task'))!.state.kind).toBe('live')
  }, 60_000)

  it('leaves the repository to others while it trims the dependency folders and while it deletes the worktree', async () => {
    const f = fixture(); setPolicy(f, unused(14))
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n')
    mkdirSync(join(f.worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'), 'x')
    f.clockState.offset = 40 * DAY
    // What a new thread in this repository does meanwhile, at the start of each: it gets the lease, or this throws.
    const identity = resolveRepositoryIdentity(f.repo)
    const leased: string[] = []
    const another = async (during: string): Promise<void> => { (await acquireRepositoryLease(identity, { maxWaitMs: 1_000 })).release(); leased.push(during) }
    const deleteAside = dependencyTrim.deleteAside, deleteVerified = verifiedDelete.deleteVerifiedAsync
    vi.spyOn(dependencyTrim, 'deleteAside').mockImplementation(async (...args) => { await another('trim'); return deleteAside(...args) })
    vi.spyOn(verifiedDelete, 'deleteVerifiedAsync').mockImplementation(async (input) => { await another('delete'); return deleteVerified(input) })
    expect(item(await f.service.run('manual'), 'worktree-unused')).toMatchObject({ outcome: 'removed' })
    expect(leased).toEqual(['trim', 'delete'])
    expect(existsSync(f.worktree)).toBe(false)
    expect(git(f.repo, ['worktree', 'list', '--porcelain'])).not.toContain(f.worktree)
  }, 60_000)

  it('stays when the person keeps it ready, or turns the rule off, after the run checked it and before it goes', async () => {
    // The look for programs outside Mousse is the run's last check; the save follows, then the delete.
    let meanwhile = async (): Promise<unknown> => undefined
    const f = fixture({ outsideUse: async () => { await meanwhile(); return { in: () => undefined } } }); setPolicy(f, unused(14))
    f.clockState.offset = 40 * DAY
    meanwhile = () => f.list.setKeepReady('record-task', true)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Kept ready' })
    await f.list.setKeepReady('record-task', false)
    meanwhile = async () => setPolicy(f)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Settings changed since check' })
    expect(existsSync(join(f.worktree, 'a.txt'))).toBe(true)
    expect((await f.list.get('record-task'))!.state.kind).toBe('live')
    expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
  }, 60_000)

  it('stays when a program outside Mousse starts to work in it while it is trimmed and saved', async () => {
    let looks = 0
    const f = fixture({ outsideUse: async () => { const during = ++looks > 1; return { in: () => during ? 'bash is running in this folder' : undefined } } }); setPolicy(f, unused(14))
    f.clockState.offset = 40 * DAY
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'bash is running in this folder' })
    expect(readFileSync(join(f.worktree, 'a.txt'), 'utf8')).toBe('first\n')
    expect((await f.list.get('record-task'))!.state.kind).toBe('live')
    expect(git(f.repo, ['for-each-ref', 'refs/mousse/saved/'])).toBe('')
  }, 60_000)

  it('keeps one that cannot be saved where it is, trimmed, with the reason', async () => {
    const f = fixture(); setPolicy(f, unused(14))
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n')
    mkdirSync(join(f.worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'), 'x')
    // A merge stopped on a conflict.
    git(f.worktree, ['checkout', '-q', '-b', 'side']); writeFileSync(join(f.worktree, 'a.txt'), 'side\n'); git(f.worktree, ['commit', '-qam', 'side'])
    git(f.worktree, ['checkout', '-q', f.branch]); writeFileSync(join(f.worktree, 'a.txt'), 'mine\n'); git(f.worktree, ['commit', '-qam', 'mine'])
    try { git(f.worktree, ['merge', 'side']) } catch { /* The conflict leaves the merge in progress. */ }
    f.clockState.offset = 40 * DAY
    const report = await f.service.run('manual')
    expect(item(report, 'worktree-unused')).toMatchObject({ outcome: 'kept', reason: expect.stringMatching(/merge in progress|conflicts/) })
    expect(item(report, 'worktree-trim')).toMatchObject({ outcome: 'removed' })
    expect(existsSync(join(f.worktree, 'node_modules'))).toBe(false)
    expect(readFileSync(join(f.worktree, 'a.txt'), 'utf8')).toContain('<<<<<<<')
    expect((await f.list.get('record-task'))!.state.kind).toBe('trimmed')
  }, 60_000)

  it('is removed without the ignored folders a person confirmed, a clone among them, or stays with all of them', async () => {
    const f = fixture(); setPolicy(f, unused(14))
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'clones/\ndata/\nphotos/\n')
    for (const [folder, name] of [['clones/lib', 'x.txt'], ['data', 'db'], ['photos', 'photo.raw']] as const) { mkdirSync(join(f.worktree, folder), { recursive: true }); writeFileSync(join(f.worktree, folder, name), 'x') }
    git(join(f.worktree, 'clones', 'lib'), ['init', '-q']); truncateSync(join(f.worktree, 'photos', 'photo.raw'), 17 * 1024 * 1024)
    f.clockState.offset = 40 * DAY
    await f.service.run('manual')
    const row = async () => (await f.service.worktreeRows()).rows.find(({ id }) => id === 'record-task')!
    expect(await row()).toMatchObject({ group: 'cannot-save', actions: expect.arrayContaining(['remove']) })
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(join(f.worktree, 'data'), 0o555)
      await expect(f.service.removeWorktree('record-task', (await row()).confirm!)).rejects.toThrow('Mousse may not delete files in data')
      expect(readdirSync(f.worktree).sort()).toEqual(expect.arrayContaining(['a.txt', 'clones', 'data', 'photos']))
      chmodSync(join(f.worktree, 'data'), 0o755)
    }
    await f.service.removeWorktree('record-task', (await row()).confirm!)
    expect((await f.list.get('record-task'))!.state.kind).toBe('saved')
    expect(existsSync(f.worktree)).toBe(false)
  }, 60_000)

  it.each(['node_modules/custom', 'build/node_modules/custom', 'build/data'])('keeps one with a checkout of its own in %s, where a person works, and does not trim that either', async (at) => {
    const f = fixture({ freeSpace: async () => 0 }); setPolicy(f, { worktrees: { removeDays: 14, lowDiskFreeGb: 10 } })
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\nbuild/\n')
    const checkout = join(f.worktree, at)
    mkdirSync(checkout, { recursive: true }); writeFileSync(join(f.worktree, 'package.json'), '{}'); writeFileSync(join(checkout, '..', 'index.js'), 'x')
    git(checkout, ['init', '-q']); writeFileSync(join(checkout, 'draft.txt'), 'the only copy\n')
    f.clockState.offset = 40 * DAY
    expect(item(await f.service.run('manual'), 'worktree-unused')).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('contains another repository') })
    // The low disk rule and the page's Trim.
    f.clockState.offset = 60 * DAY
    await f.service.checkLowDisk()
    expect(await f.service.trimWorktree('record-task')).toBe(`Nothing to trim: ${at} is a Git checkout.`)
    expect(readFileSync(join(checkout, 'draft.txt'), 'utf8')).toBe('the only copy\n')
    expect(existsSync(join(checkout, '.git', 'HEAD'))).toBe(true)
    expect((await f.list.get('record-task'))!.state.kind).toBe('live')
  }, 60_000)

  it('never trims, saves or removes one Git has locked', async () => {
    const f = fixture(); setPolicy(f, unused(14))
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n')
    mkdirSync(join(f.worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'), 'x')
    git(f.repo, ['worktree', 'lock', '--reason', 'on a removable drive', f.worktree])
    f.clockState.offset = 40 * DAY
    const report = await f.service.run('manual')
    expect(item(report, 'worktree-unused')).toMatchObject({ outcome: 'kept', reason: 'Locked in Git' })
    expect(item(report, 'worktree-trim')).toBeUndefined()
    expect(existsSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'))).toBe(true)
    expect((await f.list.get('record-task'))!.state.kind).toBe('live')
  }, 60_000)
})

describe('deleted threads and orphans', () => {
  it('ignores a trashed thread for the unused-worktree rule during cleanup', async () => {
    const f = fixture(); await f.coordinator.trash({ taskId: 'task', operationId: 'trash' })
    setPolicy(f, unused(1))
    const report = await f.service.run('manual')
    expect(report.items.filter((entry) => entry.outcome === 'removed')).toEqual([])
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  const unclaimed = async (f: Fixture) => (await f.service.worktreeRows()).rows.filter((row) => row.group === 'unclaimed')
  it('lists a folder no record on the worktree list names, and leaves it in place', async () => {
    const f = fixture(); setPolicy(f, unused())
    const ghost = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'ghost'); mkdirSync(join(ghost, 'main'), { recursive: true }); writeFileSync(join(ghost, 'main', 'file.txt'), 'who owns this')
    // An empty leftover folder holds nothing, and a worktree that is saved now is still Mousse's own.
    mkdirSync(join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'empty'), { recursive: true })
    await f.service.run('manual')
    expect((await f.list.get('record-task'))!.state.kind).toBe('saved')
    expect(await unclaimed(f)).toEqual([expect.objectContaining({ label: 'threads/ghost', bytes: expect.any(Number), actions: ['remove'] })])
    expect(readFileSync(join(ghost, 'main', 'file.txt'), 'utf8')).toBe('who owns this')
  }, 60_000)

  it('lists no spare worktree, in Mousse\'s own folder and in one the person chose', async () => {
    const f = fixture(); setPolicy(f, unused())
    const entry = await checkWorktreeFolder(join(f.root, 'chosen'), f.home)
    setWorktreeFolders(f.home, { worktreeFolder: entry, previousWorktreeFolders: [] }); owned.push(() => forgetWorktreeFolders(f.home)); await refreshWorktreeFolders()
    const placed = await placeThreadWorktree({ home: f.home, folder: entry.path, repositoryId: f.repositoryId, projectName: 'repo', threadId: 'x', conversationBranchId: 'main', branch: 'mousse/x' })
    await refreshWorktreeFolders()
    const own = join(f.home, 'repositories', f.repositoryId, 'worktrees'), chosen = dirname(placed.path)
    // Not blind: the folders beside them that nothing names are listed.
    for (const folder of [join(own, 'spare', 'ready', 'files'), join(chosen, 'spare', 'ready', 'files'), join(own, 'threads', 'ghost'), join(chosen, 'ghost')]) {
      mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'file.txt'), 'x')
    }
    await f.service.run('manual')
    expect((await unclaimed(f)).map(({ label }) => label).sort()).toEqual([`${basename(chosen)}/ghost`, 'threads/ghost'])
  }, 60_000)

  it('saves and removes a deleted thread\'s worktree whatever the settings, and waits while another thread works in it', async () => {
    let busy: string | undefined = 'Another thread is working in this worktree'
    const f = fixture({ otherWork: () => busy })
    setPolicy(f)
    writeFileSync(join(f.worktree, 'notes.txt'), 'only here\n')
    await f.list.handToDeletedThread('test', 'task', { threadId: 'task', name: 'Deleted task' })
    const kept = await f.service.run('manual')
    expect(deletedRows(kept)).toEqual([expect.objectContaining({ outcome: 'kept', reason: busy, label: 'Deleted task' })])
    expect(existsSync(f.worktree)).toBe(true)
    busy = undefined
    const removed = await f.service.run('manual')
    expect(deletedRows(removed)).toEqual([expect.objectContaining({ outcome: 'removed', label: 'Deleted task' })])
    expect(existsSync(f.worktree)).toBe(false)
    expect((await f.list.get('record-task'))!.state.kind).toBe('saved')
    // Saved work stays until the person forgets it: no run takes it.
    expect(deletedRows(await f.service.run('manual'))).toEqual([])
    expect((await f.list.get('record-task'))!.state.kind).toBe('saved')
  }, 60_000)
})

const deletedRows = (run: StorageCleanupReport) => run.items.filter((entry) => entry.rule === 'worktree-deleted')

describe('worktrees whose thread is gone', () => {
  it('saves and removes a thread\'s worktree once its thread is being deleted, though it was never handed over', async () => {
    const f = fixture(); setPolicy(f)
    // A stop came between the thread's delete and the hand-over of its worktree.
    f.store.update('task', (record) => { record.state = 'deleting' })
    const report = await f.service.run('schedule')
    expect(deletedRows(report)).toEqual([expect.objectContaining({ outcome: 'removed' })])
    expect((await f.list.get('record-task'))!.state.kind).toBe('saved')
    expect(existsSync(f.worktree)).toBe(false)
  }, 60_000)

  it('finishes a save and delete a stop cut short, with every rule off and without the deleted thread\'s lease', async () => {
    const f = fixture(); setPolicy(f)
    writeFileSync(join(f.worktree, 'notes.txt'), 'only here\n')
    let removed = 0
    const swept = await sweepWorktreeAsync({ list: f.list, record: (await f.list.get('record-task'))!, stillDue: () => undefined, beforeRemove: () => { if (++removed === 2) throw Object.assign(new Error('stopped'), { code: 'EBUSY' }) } })
    expect(swept).toMatchObject({ kept: expect.any(String) })
    const half = (await f.list.get('record-task'))!
    expect(half.state.kind).toBe('sweeping')
    // What is left of it is Mousse's own, not a folder somebody made.
    mkdirSync(join(f.worktree, '..', 'other')); writeFileSync(join(f.worktree, '..', 'other', 'file.txt'), 'x')
    expect((await unclaimedFolders(f.home, [f.worktree])).map(({ label }) => label)).toEqual(['threads/task/other'])
    // The thread is deleted, and something still holds its folder's lease: the delete does not need it.
    const held = tryAcquireExecutionLease(f.location, { source: 'another holder' })!
    f.store.update('task', (record) => { record.state = 'purged' })
    try {
      await f.service.run('schedule')
      expect((await f.list.get('record-task'))!.state.kind).toBe('saved')
      if (half.state.kind === 'sweeping') expect(existsSync(half.state.aside)).toBe(false)
    } finally { releaseExecutionLeaseHandle(held) }
  }, 60_000)
})

describe('scheduling', () => {
  it('coalesces concurrent runs into one', async () => {
    const f = fixture(); setPolicy(f, unused())
    const first = f.service.run('manual'), second = f.service.run('schedule'), third = f.service.run('manual')
    expect(second).toBe(first); expect(third).toBe(first)
    const report = await first
    expect(report.trigger).toBe('manual'); expect(item(report)).toMatchObject({ outcome: 'removed' })
    const next = f.service.run('manual'); expect(next).not.toBe(first); await next
  }, 60_000)
})

describe('a manual run asked for during a scheduled one', () => {
  it('follows it as its own full run, and repeated requests share it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    const f = fixture({ measure: async (root, options) => { if (first) { first = false; await gate } return measureTree(root, options) } })
    setPolicy(f, unused())
    const scheduled = f.service.run('schedule'), manual = f.service.run('manual'), again = f.service.run('manual')
    expect(manual).not.toBe(scheduled); expect(again).toBe(manual); expect(f.service.run('schedule')).toBe(scheduled)
    release()
    const [a, b] = await Promise.all([scheduled, manual])
    expect(a.trigger).toBe('schedule'); expect(b.trigger).toBe('manual')
    // The schedule waits for a second look; the person does not.
    expect(item(a)).toBeUndefined(); expect(item(b)).toMatchObject({ outcome: 'removed' })
  }, 60_000)
})

const GB = 1024 ** 3
/** An ignored node_modules with one package in it, last changed at `at`. */
function modules(worktree: string, at = OLD) {
  mkdirSync(join(worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(worktree, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(10_000))
  utimesSync(join(worktree, 'node_modules'), at, at)
}
const trimmed = (worktree: string) => !existsSync(join(worktree, 'node_modules'))
const ignoreModules = (f: Fixture) => appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n.env\n')
/** What a trim frees, as if each node_modules held `gb`. */
const holding = (gb: number): typeof measureTree => async (root, options) => {
  const measured = await measureTree(root, options)
  return /node_modules[^/\\]*$/.test(root) && measured.files ? { ...measured, bytes: gb * GB } : measured
}
/** Another thread of the profile, or a subagent of the fixture's, with a worktree of its own and a node_modules in it, last used at `usedAt`. */
async function another(f: Fixture, id: string, usedAt: number, kind: 'thread' | 'subagent' = 'thread'): Promise<string> {
  const location = join(f.home, 'thread-data', id); mkdirSync(location, { recursive: true })
  writeFileSync(join(location, 'meta.json'), JSON.stringify({ id, name: id }))
  f.store.registerTask({ taskId: id, location, ...(kind === 'subagent' ? { parentTaskId: 'task' } : {}) })
  const worktree = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', id, 'main'), branch = `mousse/thread/${id}/main`
  git(f.repo, ['worktree', 'add', '-q', '-b', branch, worktree])
  writeFileSync(join(location, 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId: id, worktreePath: worktree, branch, repositoryId: f.repositoryId, retainedRef: `refs/mousse/threads/${id}/main`, baseSha: f.sha, headSha: f.sha, lifecycle: 'ready' }))
  await f.list.register({ path: worktree, repositoryId: f.repositoryId, branch, owner: kind === 'thread' ? { kind, profileId: 'test', threadId: id } : { kind, profileId: 'test', threadId: id, parentThreadId: 'task' } }, usedAt)
  modules(worktree, new Date(usedAt))
  age({ location, worktree, admin: git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir']) }, new Date(usedAt))
  return worktree
}
const rows = (report: StorageCleanupReport) => report.items.map((entry) => [entry.rule, entry.threadId, entry.outcome])
const row = async (f: Fixture, id = 'record-task') => (await f.service.worktreeRows()).rows.find((entry) => entry.id === id)!

describe('what counts as use', () => {
  // The bug these replay: `git gc` rewrites every worktree's HEAD log and `git status` rewrites its index, so by their file
  // times no worktree ever became old. What a look reads is tested on its own in worktreeActivity.test.ts.
  it('saves and removes a worktree on its day though Git maintenance and other tools\' `git status` run in it every day', async () => {
    const f = fixture(); setPolicy(f, unused(14))
    const start = Date.now()
    await f.list.touch(f.worktree, start); age(f, new Date(start))
    const outcomes: string[] = []
    for (let day = 0; day <= 15 && existsSync(f.worktree); day++) {
      f.clockState.offset = start + day * DAY + HOUR - Date.now()
      git(f.repo, ['gc', '-q']); utimesSync(join(f.worktree, 'a.txt'), new Date(), new Date()); execSync('git status', { cwd: f.worktree, stdio: 'ignore' })
      expect(Date.now() - statSync(join(f.admin, 'logs', 'HEAD')).mtimeMs).toBeLessThan(60_000)
      await f.service.run('schedule')
      outcomes.push((await row(f)).reason)
    }
    expect(outcomes).toHaveLength(15)
    expect(outcomes.slice(0, 2)).toEqual(['Saved and removed in 14 days unless used', 'Saved and removed in 13 days unless used'])
    expect(outcomes[14]).toMatch(/^Saved \d{4}-\d\d-\d\d; it comes back when the thread is used$/)
  }, 60_000)

  it('starts the days again for an edit, a commit or an install made outside Mousse', async () => {
    const f = fixture({ measure: holding(1) }); setPolicy(f, unused(14)); ignoreModules(f)
    f.clockState.offset = 0
    const uses: Array<[string, () => void]> = [
      ['an edit', () => writeFileSync(join(f.worktree, 'a.txt'), 'edited\n')],
      ['the edit put back', () => { writeFileSync(join(f.worktree, 'a.txt'), 'first\n'); utimesSync(join(f.worktree, 'a.txt'), OLD, OLD) }],
      ['a commit', () => { writeFileSync(join(f.worktree, 'b.txt'), 'b\n'); git(f.worktree, ['add', '.']); git(f.worktree, ['commit', '-qm', 'b']) }],
      ['an install', () => modules(f.worktree, new Date())]
    ]
    await f.service.run('schedule')
    for (const [name, use] of uses) {
      use()
      f.clockState.offset += 10 * DAY
      await f.service.run('schedule')
      expect(existsSync(f.worktree), name).toBe(true)
      expect((await row(f)).reason, name).toMatch(/^Saved and removed in \d+ days? unless used$/)
    }
  }, 60_000)

  it('leaves a worktree that changed between the look and its turn', async () => {
    let f: Fixture | undefined
    // The look at the second worktree is the last thing before the first is removed: an edit lands in the first then.
    f = fixture({ outsideUse: async () => ({ in: () => undefined }) }); setPolicy(f, unused(14))
    const late = f.list.observe.bind(f.list)
    vi.spyOn(f.list, 'observe').mockImplementation(async (id) => { if (id !== 'record-task') writeFileSync(join(f!.worktree, 'a.txt'), 'edited meanwhile\n'); return late(id) })
    await another(f, 'other', Date.now())
    const report = await f.service.run('manual')
    expect(item(report, 'worktree-unused')).toMatchObject({ outcome: 'kept', reason: 'It was used since it was checked' })
    expect(readFileSync(join(f.worktree, 'a.txt'), 'utf8')).toBe('edited meanwhile\n')
  }, 60_000)
})

describe('scheduled removals', () => {
  it('waits until an earlier look saw the same files, takes the longest unused first and ten per run, and "Clean up now" takes the rest', async () => {
    const f = fixture(); setPolicy(f, unused(14)); ignoreModules(f)
    const others: string[] = []
    for (let index = 0; index < 11; index++) others.push(await another(f, `old-${index}`, OLD.getTime() + (index + 1) * DAY))
    const left = () => [f.worktree, ...others].filter((path) => existsSync(path)).length
    // The first look has nothing to compare with.
    expect((await f.service.run('schedule')).counts.removed).toBe(0)
    expect(await row(f)).toMatchObject({ group: 'due', reason: 'Unused for 90 days; saved and removed soon' })
    f.clockState.offset = HOUR
    expect((await f.service.run('schedule')).counts.removed).toBe(10)
    expect([f.worktree, ...others].map((path) => existsSync(path))).toEqual([...Array(10).fill(false), true, true])
    expect((await f.service.run('manual')).counts.removed).toBe(2)
    expect(left()).toBe(0)
  }, 120_000)

  it('says on the page why one could not go, leaves it alone for six hours, then tries again', async () => {
    let outside: string | undefined = 'node is running in it'
    const f = fixture({ outsideUse: async () => ({ in: (folder) => folder === f.worktree ? outside : undefined }) }); setPolicy(f, unused(14))
    await f.service.run('schedule')
    f.clockState.offset = HOUR
    expect(item(await f.service.run('schedule'))).toMatchObject({ outcome: 'kept', reason: 'node is running in it' })
    expect(await row(f)).toMatchObject({ group: 'due', reason: 'Not removed yet: node is running in it' })
    outside = undefined
    f.clockState.offset = 3 * HOUR
    expect(item(await f.service.run('schedule'))).toBeUndefined()
    f.clockState.offset = 8 * HOUR
    expect(item(await f.service.run('schedule'))).toMatchObject({ outcome: 'removed' })
  }, 60_000)
})

describe('the page', () => {
  it('shows what the last run found, also after a restart, and reads neither Git nor any folder for it', async () => {
    const f = fixture({ measure: holding(12) }); setPolicy(f, { worktrees: { removeDays: 14, cacheGb: 10 } }); ignoreModules(f)
    const before = await f.service.worktreeRows()
    expect(before.rows.map(({ reason, bytes }) => [reason, bytes])).toEqual([['Not checked yet', undefined]])
    expect(before.lastCheck).toBeUndefined()
    await another(f, 'other', Date.now() - 2 * DAY)
    await f.service.run('schedule')
    const shown = await f.service.worktreeRows()
    expect(shown.rows.map((entry) => [entry.id === 'record-task' ? 'task' : entry.threadId, entry.group, entry.reason])).toEqual([
      ['task', 'due', 'Unused for 90 days; saved and removed soon'],
      // Trimmed by that run: the other one goes anyway.
      ['other', 'trimmed', expect.stringMatching(/^Trimmed \d{4}-\d\d-\d\d\. Saved and removed in 12 days unless used$/)]
    ])
    expect(shown.lastCheck).toMatchObject({ trimmed: { count: 1, bytes: 12 * GB }, removed: { count: 0 } })

    // A service started again, whose Git, walks and disk are out of reach.
    const measure = vi.fn(), again = new StorageCleanupService({ store: f.store, threads: { getThread: () => f.thread as never }, policy: f.policy, worktreeList: f.list, installationHome: join(f.root, 'nowhere'), now: f.now, measure: measure as never, outsideUse: () => { throw new Error('looked outside') } })
    const path = process.env.PATH; process.env.PATH = ''
    const observe = vi.spyOn(f.list, 'observe')
    renameSync(join(f.home, 'repositories'), join(f.home, 'repositories-away'))
    try {
      const restarted = await again.worktreeRows()
      expect(restarted.rows.map(({ group, reason, bytes }) => [group, reason, bytes])).toEqual(shown.rows.map(({ group, reason, bytes }) => [group, reason, bytes]))
      expect(restarted.lastCheck).toEqual(shown.lastCheck)
    } finally { process.env.PATH = path; renameSync(join(f.home, 'repositories-away'), join(f.home, 'repositories')) }
    expect(measure).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled()
  }, 60_000)

  it('trims the row a person picks though it was used just now, and nothing that is in use, kept ready or already trimmed', async () => {
    // The inputs: something in Mousse or outside it uses the folder, Keep ready, something to trim or nothing.
    let busy: string | undefined, outside: string | undefined
    const f = fixture({ measure: holding(3), otherWork: () => busy, outsideUse: async () => ({ in: () => outside }) }); setPolicy(f); ignoreModules(f)
    modules(f.worktree, new Date()); await f.list.touch(f.worktree, f.now())
    const refused = async (why: string) => { await expect(f.service.trimWorktree('record-task')).rejects.toThrow(why); expect(trimmed(f.worktree)).toBe(false) }
    busy = 'A terminal is open in this worktree'; await refused(busy); busy = undefined
    outside = 'node is running in this folder'; await refused(outside); outside = undefined
    await f.service.keepWorktreeReady('record-task', true); await refused('It is kept ready'); await f.service.keepWorktreeReady('record-task', false)

    expect(await f.service.trimWorktree('record-task')).toBeUndefined()
    expect(trimmed(f.worktree)).toBe(true); expect(readFileSync(join(f.worktree, 'a.txt'), 'utf8')).toBeTruthy()
    expect(await row(f)).toMatchObject({ group: 'trimmed' })
    await f.service.run('schedule')
    expect((await f.service.worktreeRows()).lastCheck).toMatchObject({ trimmed: { count: 1, bytes: 3 * GB } })
    expect(await f.service.trimWorktree('record-task')).toBe('Nothing to trim.')
  }, 60_000)
})

describe('the limit for rebuildable folders', () => {
  // The inputs: what they hold together, over the limit or not (each node_modules measured as 6 GB); how long each worktree
  // has been unused; the thread busy, other work in its folder or a program outside Mousse; the rule off, before or during the
  // run. Which are chosen is tested in storagePlan.test.ts; what a folder is, in dependencyTrim.test.ts.
  const limit = { worktrees: { cacheGb: 10 } }
  const state = (worktree: string) => ({ head: git(worktree, ['rev-parse', 'HEAD']), index: git(worktree, ['ls-files', '-s']), status: git(worktree, ['status', '--porcelain']), file: readFileSync(join(worktree, 'a.txt'), 'utf8'), env: readFileSync(join(worktree, '.env'), 'utf8') })
  async function two(options: FixtureOptions = {}) {
    const f = fixture({ measure: holding(6), ...options }); setPolicy(f, limit); ignoreModules(f)
    modules(f.worktree); writeFileSync(join(f.worktree, '.env'), 'TOKEN=1\n'); age(f)
    return { f, newer: await another(f, 'newer', Date.now() - 2 * DAY) }
  }

  it('trims the one unused longest, leaves everything else in it, and tells its next turn once', async () => {
    const { f, newer } = await two()
    const before = state(f.worktree)
    // What a run that stopped after renaming a folder aside left behind.
    const leftover = join(f.worktree, 'node_modules.mousse-trim-0123456789ab')
    mkdirSync(join(leftover, 'old'), { recursive: true }); writeFileSync(join(leftover, 'old', 'index.js'), 'old')
    mkdirSync(dirname(trimJournalPath(f.store.root)), { recursive: true }); writeFileSync(trimJournalPath(f.store.root), JSON.stringify({ schemaVersion: 1, pending: [leftover] }))

    const report = await f.service.run('schedule')
    expect(rows(report)).toEqual([['worktree-trim', 'task', 'removed']])
    expect(item(report)).toMatchObject({ label: 'Task one', bytes: 6 * GB, reason: 'Rebuildable folders were over the 10 GB limit: node_modules' })
    expect([trimmed(f.worktree), trimmed(newer)]).toEqual([true, false])
    expect(existsSync(leftover)).toBe(false)
    expect(existsSync(trimJournalPath(f.store.root))).toBe(false)
    expect(state(f.worktree)).toEqual(before)
    expect((await f.service.worktreeRows()).cacheBytes).toBe(6 * GB)

    // The turn's own view of the worktree, which the fixture's record leaves out.
    updateWorkspace(f, (workspace) => { workspace.projectRelativeSubdirectory = '.'; workspace.conversationBranchId = 'main' })
    const resolver = (take: () => string | undefined) => new WorkspaceResolver(f.location, 'task', f.repo, 'worktree', undefined, take).resolve('agent', 'main')
    expect((await resolver(() => takeTrimNote(f.store.root, 'task'))).workspaceNote).toMatch(/^Storage cleanup removed node_modules from this worktree on .* 10 GB/)
    expect((await resolver(() => takeTrimNote(f.store.root, 'task'))).workspaceNote).toBeUndefined()
    // Under the limit now: the next run has nothing to say.
    expect(rows(await f.service.run('schedule'))).toEqual([])
  }, 60_000)

  it.each([
    ['the thread is busy', { idle: (id) => id === 'task' ? 'A run is waiting to start' : undefined }, () => undefined],
    ['another thread works in the folder', { otherWork: (path) => path.includes('newer') ? undefined : 'Another thread is working in this worktree' }, () => undefined],
    ['the rule is off', {}, (f: Fixture) => { setPolicy(f) }]
  ] as Array<[string, FixtureOptions, (f: Fixture) => void]>)('keeps node_modules of the longest unused when %s', async (_name, options, change) => {
    const { f } = await two(options); change(f)
    await f.service.run('schedule')
    expect(trimmed(f.worktree)).toBe(false)
  }, 60_000)

  it('leaves one a program outside Mousse works in, and takes the next one instead', async () => {
    const { f, newer } = await two({ outsideUse: async () => ({ in: (folder) => folder.includes('newer') ? undefined : 'node is running in it' }) })
    expect(item(await f.service.run('schedule'))).toMatchObject({ outcome: 'kept', reason: 'node is running in it' })
    expect([trimmed(f.worktree), trimmed(newer)]).toEqual([false, true])
  }, 60_000)

  it('counts one that is due to be removed for as long as it is there: refused, another goes instead; waiting for its turn, it is trimmed', async () => {
    const due = { worktrees: { cacheGb: 10, removeDays: 14 } }
    const refused = await two({ outsideUse: async () => ({ in: (folder) => folder.includes('newer') ? undefined : 'node is running in it' }) }); setPolicy(refused.f, due)
    expect(rows(await refused.f.service.run('manual'))).toEqual([['worktree-unused', 'task', 'kept'], ['worktree-trim', 'newer', 'removed']])
    expect([trimmed(refused.f.worktree), trimmed(refused.newer)]).toEqual([false, true])
    expect((await refused.f.service.worktreeRows()).cacheBytes).toBe(6 * GB)
    // The first look has nothing to compare with, so the removal waits for the next run.
    const waiting = await two(); setPolicy(waiting.f, due)
    expect(rows(await waiting.f.service.run('schedule'))).toEqual([['worktree-trim', 'task', 'removed']])
    expect([existsSync(join(waiting.f.worktree, 'a.txt')), trimmed(waiting.newer)]).toEqual([true, false])
  }, 60_000)

  it('counts what several hold together once and trims for it, and counts nothing another folder holds too', async () => {
    // Every file counts as 1 GB. Three worktrees with 1 GB each of their own and nine files they share.
    const each: typeof measureTree = (root, options) => measureTree(root, { ...options, filesOnly: true, fs: {
      lstat: (async (path: string, how?: never) => { const stat = await lstat(path, how); if (typeof stat.blocks === 'number' && stat.isFile()) Object.assign(stat, { size: GB, blocks: GB / 512 }); return stat }) as never, readdir: (path) => readdir(path)
    } })
    const f = fixture({ measure: each }); setPolicy(f); ignoreModules(f)
    const all = [f.worktree, await another(f, 'b', Date.now() - 3 * DAY), await another(f, 'c', Date.now() - 2 * DAY)]
    const outside = join(f.root, 'outside'); mkdirSync(outside); modules(f.worktree)
    for (let index = 0; index < 9; index++) {
      const file = join(outside, `shared-${index}`); writeFileSync(file, 'x')
      for (const worktree of all) linkSync(file, join(worktree, 'node_modules', 'pkg', `shared-${index}`))
    }
    for (const [index, worktree] of all.entries()) utimesSync(join(worktree, 'node_modules'), OLD, new Date(OLD.getTime() + index * DAY))
    const held = async () => { await f.service.run('schedule'); return (await f.service.worktreeRows()).cacheBytes / GB }
    setPolicy(f, limit)
    expect(await held()).toBe(3)
    // The other holder of all but one lets go. Nothing in the worktrees changed, so they are not measured again.
    setPolicy(f)
    for (const name of readdirSync(outside).slice(1)) rmSync(join(outside, name))
    expect(await held()).toBe(11)
    // A row says what deleting that one frees, its two files outside node_modules with it.
    const { rows: listed, totalBytes } = await f.service.worktreeRows()
    expect([listed.map(({ bytes }) => bytes! / GB), totalBytes / GB]).toEqual([[3, 3, 3], 9 + 8])
    linkSync(join(f.worktree, 'node_modules', 'pkg', 'shared-1'), join(outside, 'again'))
    expect(await held()).toBe(10)
    rmSync(outside, { recursive: true })
    expect(await held()).toBe(12)

    // Over 10 GB: what they share goes only with the last of them.
    setPolicy(f, limit)
    const report = await f.service.run('schedule')
    expect(all.map(trimmed)).toEqual([true, true, true])
    expect(report.items.map(({ bytes }) => bytes / GB)).toEqual([1, 1, 10])
    expect((await f.service.worktreeRows()).cacheBytes).toBe(0)
  }, 60_000)

  it('tries one that could not go again at once when a person asks, and not on the schedule', async () => {
    let outside: string | undefined = 'node is running in it'
    const { f } = await two({ outsideUse: async () => ({ in: () => outside }) })
    await f.service.run('schedule'); outside = undefined
    expect(rows(await f.service.run('schedule'))).toEqual([])
    expect(trimmed(f.worktree)).toBe(false)
    await f.service.run('manual')
    expect(trimmed(f.worktree)).toBe(true)
  }, 60_000)

  it('stops before the renames when the rule is turned off during the run', async () => {
    let f: Fixture | undefined
    // The thread's idle check under cleanup's own lease is the last step before the renames: the person saves Off then.
    f = (await two({ idle: () => { if (f && isExecutionLeaseHeld(f.location)) setPolicy(f); return undefined } })).f
    expect(item(await f.service.run('schedule'), 'worktree-trim')).toMatchObject({ outcome: 'kept', reason: 'Settings changed since check' })
    expect(trimmed(f.worktree)).toBe(false)
  }, 60_000)
})

describe('subagent worktrees', () => {
  it.each([[1, true], [3, false]])('one unused for 2 days under a %i day rule: removed %s, its thread\'s stays', async (subagentDays, removed) => {
    const f = fixture(); setPolicy(f, { worktrees: { removeDays: 14, subagentDays } }); ignoreModules(f)
    const worktree = await another(f, 'sub', Date.now() - 2 * DAY, 'subagent')
    await f.list.touch(f.worktree, Date.now() - 2 * DAY)
    expect(rows(await f.service.run('manual'))).toEqual(removed ? [['worktree-unused', 'sub', 'removed']] : [])
    expect([existsSync(worktree), existsSync(f.worktree)]).toEqual([!removed, true])
  }, 60_000)
})

describe('low disk', () => {
  // The inputs: free space below the setting or not (a faked reading that grows by `each` GB for each worktree whose
  // node_modules is gone, itself measured as 3 GB); how recently each worktree was used (the order, and under an hour); in use
  // in another profile; kept ready. Trimming itself (what a folder is) is tested in dependencyTrim.test.ts.
  const setting = { worktrees: { lowDiskFreeGb: 10 } }
  async function lowDisk(startGb: number, { spareGb = 0, each = 3 } = {}) {
    const worktrees: string[] = []
    const reads: string[] = []
    let spares = 0
    const freeSpace = async (path: string) => { reads.push(path); return (startGb + (spares ? spareGb : 0) + each * worktrees.filter(trimmed).length) * GB }
    const f = fixture({ freeSpace, measure: holding(3), tidySpares: async () => { spares++ } })
    ignoreModules(f); modules(f.worktree); worktrees.push(f.worktree)
    /** A run with the rule off, so the look that follows has something to go by. */
    const look = async () => { setPolicy(f); await f.service.run('manual'); setPolicy(f, setting); spares = 0; reads.length = 0 }
    await look()
    return { f, worktrees, reads, look, tidied: () => spares }
  }

  it('deletes spare worktrees first: no thread\'s worktree is trimmed when that is enough', async () => {
    const enough = await lowDisk(8, { spareGb: 2 }), more = await lowDisk(8, { spareGb: 1 })
    await enough.f.service.checkLowDisk(); await more.f.service.checkLowDisk()
    expect([enough, more].map(({ f }) => trimmed(f.worktree))).toEqual([false, true])
    const run = await lowDisk(8, { spareGb: 2 })
    await run.f.service.run('manual')
    expect([trimmed(run.f.worktree), run.tidied()]).toEqual([false, 1])
  }, 60_000)

  it('looks after the spare worktrees also when trimming on low disk space is off', async () => {
    const { f, tidied } = await lowDisk(1)
    setPolicy(f)
    expect(await f.service.checkLowDisk()).toBeUndefined()
    expect([tidied(), trimmed(f.worktree)]).toEqual([1, false])
  }, 60_000)

  it('trims the least recently used worktrees until the drive has the setting free, then stops, and the last full check stays on the page', async () => {
    const { f, worktrees, look } = await lowDisk(5)
    // Last used 90 days ago (the fixture's thread), 5 hours, 3 days and 2 days ago, made in that order.
    worktrees.push(await another(f, 'five-hours', Date.now() - 5 * HOUR), await another(f, 'three-days', Date.now() - 72 * HOUR), await another(f, 'two-days', Date.now() - 48 * HOUR))
    await look()
    const checked = (await f.service.worktreeRows()).lastCheck!.at
    const report = (await f.service.checkLowDisk())!
    expect(worktrees.map(trimmed)).toEqual([true, false, true, false])
    expect(report.items.map((entry) => [entry.threadId, entry.outcome, entry.reason])).toEqual([
      ['task', 'removed', 'The drive had less than 10 GB free: node_modules'],
      ['three-days', 'removed', 'The drive had less than 10 GB free: node_modules']
    ])
    // Trimmed only: nothing was saved or removed.
    expect(worktrees.every((worktree) => existsSync(join(worktree, 'a.txt')))).toBe(true)
    expect((await f.list.atPath(f.worktree))!.state.kind).toBe('trimmed')
    expect((await f.service.worktreeRows()).lastCheck).toEqual({ at: checked, trimmed: { count: 2, bytes: 6 * GB }, removed: { count: 0, bytes: 0 } })
  }, 60_000)

  it('leaves packages installed since the last check', async () => {
    const { f } = await lowDisk(5)
    modules(f.worktree, new Date())
    expect((await f.service.checkLowDisk())!.items.map(({ outcome, reason }) => [outcome, reason])).toEqual([['kept', 'It was used since it was checked']])
    expect(trimmed(f.worktree)).toBe(false)
  }, 60_000)

  it('stops after two trims that give almost nothing back, and lets the drive be for an hour', async () => {
    const { f, worktrees, look } = await lowDisk(5, { each: 0.1 })
    for (let index = 0; index < 4; index++) worktrees.push(await another(f, `t${index}`, OLD.getTime() + (index + 1) * DAY))
    await look()
    await f.service.checkLowDisk()
    expect(worktrees.map(trimmed)).toEqual([true, true, false, false, false])
    expect((await f.service.checkLowDisk())!.items).toEqual([])
    f.clockState.offset = 61 * 60_000
    expect((await f.service.checkLowDisk())!.items).toHaveLength(2)
  }, 60_000)

  it('trims a worktree again once a turn worked in it and its packages are back', async () => {
    const { f, look } = await lowDisk(5, { each: 0 })
    await f.service.checkLowDisk()
    expect(trimmed(f.worktree)).toBe(true)
    expect(await row(f)).toMatchObject({ group: 'trimmed' })
    // A turn an hour and a half ago, which installed the packages again.
    await f.list.touch(f.worktree, Date.now() - 90 * 60_000)
    modules(f.worktree, new Date(Date.now() - 90 * 60_000))
    await look()
    expect(await row(f)).toMatchObject({ group: 'live', actions: expect.arrayContaining(['trim']) })
    f.clockState.offset = 61 * 60_000
    await f.service.checkLowDisk()
    expect(trimmed(f.worktree)).toBe(true)
  }, 60_000)

  it('skips a worktree in use in any profile, one kept ready and one used in the last hour, and then lets the drive be', async () => {
    const { f, worktrees, reads, look } = await lowDisk(1)
    const busy = await another(f, 'busy', Date.now() - 48 * HOUR)
    const kept = await another(f, 'kept', Date.now() - 48 * HOUR)
    const recent = await another(f, 'recent', Date.now() - HOUR / 2)
    worktrees.push(busy, kept, recent)
    f.list.addUseCheck('another-profile', (record) => record.path === busy ? 'A terminal is open in this worktree' : undefined)
    await f.list.setKeepReady((await f.list.atPath(kept))!.id, true)
    await look()
    expect(rows((await f.service.checkLowDisk())!)).toEqual([['worktree-trim', 'task', 'removed']])
    expect(worktrees.map(trimmed)).toEqual([true, false, false, false])
    // Still low with nothing left to trim: the next look reads and reports nothing.
    const readsBefore = reads.length
    expect((await f.service.checkLowDisk())!.items).toEqual([])
    expect(reads.length).toBe(readsBefore)
  }, 60_000)

  it('does nothing but read free space once when the drive has room', async () => {
    const { f, worktrees, reads, look } = await lowDisk(50)
    worktrees.push(await another(f, 'old', Date.now() - 72 * HOUR))
    await look()
    expect((await f.service.checkLowDisk())!.items).toEqual([])
    expect(worktrees.map(trimmed)).toEqual([false, false])
    // One read for the one volume both worktrees are on.
    expect(reads).toHaveLength(1)
    expect(worktrees).toContain(reads[0])
  }, 60_000)

  it('passes over a worktree that cannot be looked at, says so, and goes on to trim the next one', async () => {
    const { f, worktrees, look } = await lowDisk(5)
    // Used longest ago, but its thread's lifecycle record cannot be read.
    const broken = await another(f, 'broken', OLD.getTime() - DAY)
    writeFileSync(f.store.recordPath('broken'), '{ not json')
    worktrees.push(broken)
    await look()
    expect(rows((await f.service.checkLowDisk())!)).toEqual([['worktree-trim', 'task', 'removed']])
    expect(worktrees.map(trimmed)).toEqual([true, false])
    expect((await f.service.worktreeRows()).rows.find((entry) => entry.threadId === 'broken')).toMatchObject({ reason: expect.stringMatching(/Lifecycle source unreadable/) })
  }, 60_000)
})
