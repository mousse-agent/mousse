import { afterEach, describe, expect, it, vi } from 'vitest'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
  otherWork?: (path: string, exceptThreadId?: string) => string | undefined
  codeHost?: { cachedDefaultBranch(cwd: string): string | undefined }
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
  const service = new StorageCleanupService({
    store, threads: { getThread: (id) => id === 'task' && options.listed !== false ? thread as never : undefined }, policy,
    idle: options.idle ?? (() => undefined), otherWork: options.otherWork, worktreeList: list, installationHome: options.installationHome ?? home, codeHost: options.codeHost, now, measure: options.measure, freeSpace: options.freeSpace, tidySpares: options.tidySpares
  })
  const f = { root, home, location, repo, repositoryId, worktree, branch, sha, store, coordinator, clockState, policy, service, thread, now, list, admin }
  age(f)
  return f
}
type Fixture = ReturnType<typeof fixture>

/** Makes the worktree look unused for 90 days: Git's activity in it, the only time source here that is not injected. */
function age(f: Fixture) {
  for (const name of ['messages.json', 'workspace.json']) utimesSync(join(f.location, name), OLD, OLD)
  for (const file of [join(f.admin, 'index'), join(f.admin, 'logs', 'HEAD')]) if (existsSync(file)) utimesSync(file, OLD, OLD)
}
function setPolicy(f: Fixture, patch: { worktrees?: Partial<StoragePolicy['worktrees']> } = {}): StoragePolicy {
  const policy: StoragePolicy = {
    schemaVersion: 1,
    // Trimming is off unless a test turns it on, so the removal rule's tests see only their own rows.
    worktrees: { removeDays: null, trimDays: null, subagentDays: null, lowDiskFreeGb: null, ...patch.worktrees }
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

    expect(item(await f.service.run('manual'), 'worktree-unused')).toMatchObject({ outcome: 'removed', reason: expect.stringMatching(/^Unused for 40 days; saved and removed/) })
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

  it('keeps one that cannot be saved where it is, trimmed, with the reason', async () => {
    const f = fixture(); setPolicy(f, { worktrees: { removeDays: 14, trimDays: 3 } })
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

  it('never trims, saves or removes one Git has locked', async () => {
    const f = fixture(); setPolicy(f, { worktrees: { removeDays: 14, trimDays: 3 } })
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n')
    mkdirSync(join(f.worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'), 'x')
    git(f.repo, ['worktree', 'lock', '--reason', 'on a removable drive', f.worktree])
    f.clockState.offset = 40 * DAY
    const report = await f.service.run('manual')
    expect(item(report, 'worktree-unused')).toMatchObject({ outcome: 'kept', reason: 'Locked in Git' })
    expect(item(report, 'worktree-trim')).toMatchObject({ outcome: 'kept', reason: 'Locked in Git' })
    expect(existsSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'))).toBe(true)
    expect((await f.list.get('record-task'))!.state.kind).toBe('live')
  }, 60_000)
})

describe('deleted threads and orphans', () => {
  it('ignores a trashed thread for the unused-worktree rule during cleanup', async () => {
    const f = fixture(); await f.coordinator.trash({ taskId: 'task', operationId: 'trash' })
    setPolicy(f, unused(1))
    const report = await f.service.run('manual')
    expect(report.items.filter((entry) => entry.rule !== 'worktree-orphan')).toEqual([])
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('lists a folder no record on the worktree list names, and leaves it in place', async () => {
    const f = fixture(); setPolicy(f, unused())
    const ghost = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'ghost', 'main'); mkdirSync(ghost, { recursive: true }); writeFileSync(join(ghost, 'file.txt'), 'who owns this')
    const report = await f.service.run('manual')
    expect(report.items.filter((entry) => entry.rule === 'worktree-orphan')).toEqual([expect.objectContaining({ outcome: 'kept', reason: 'No thread uses this worktree', label: 'threads/ghost', bytes: expect.any(Number) })])
    expect(readFileSync(join(ghost, 'file.txt'), 'utf8')).toBe('who owns this')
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
    const report = await f.service.run('manual')
    expect(report.items.filter((entry) => entry.rule === 'worktree-orphan').map(({ label }) => label).sort()).toEqual([`${basename(chosen)}/ghost`, 'threads/ghost'])
  }, 60_000)

  it('finds the folders it lists from the worktree list, reading no thread\'s records, whatever state the record is in', async () => {
    const f = fixture(); setPolicy(f, unused())
    const orphanScan = () => (f.service as unknown as { orphanItems(): Promise<StorageCleanupItem[]> }).orphanItems()
    const listSpy = vi.spyOn(f.store, 'list')
    const getSpy = vi.spyOn(f.store, 'get')
    // The thread's worktree is on the list; an empty leftover folder holds nothing.
    mkdirSync(join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'empty-leftover', 'main'), { recursive: true })
    expect(await orphanScan()).toEqual([])
    // Its record says lost or saved: still Mousse's own.
    await f.list.changeState('record-task', ['live'], { kind: 'lost', at: new Date().toISOString() })
    expect(await orphanScan()).toEqual([])
    expect(listSpy).not.toHaveBeenCalled()
    expect(getSpy).not.toHaveBeenCalled()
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

const junctionType = process.platform === 'win32' ? 'junction' : 'dir'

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
    expect(item(a)).toMatchObject({ outcome: 'removed' })
  }, 60_000)
})

describe('trim rule', () => {
  // The inputs: how long the worktree has been unused, either side of the thread's and the subagent's number of days; the
  // thread busy, or other work in its folder; the rule off. What a folder is (ignored whole, tracked, a link, another
  // drive or mount, an open file) is decided by `checkTrimFolders` and tested in dependencyTrim.test.ts.
  const trim = (worktrees: Partial<StoragePolicy['worktrees']> = {}) => ({ worktrees: { trimDays: 3, subagentDays: 1, ...worktrees } })
  /** An ignored node_modules with one package in it, and an ignored `.env` that is not on the drop list. */
  function dependencies(worktree: string, repo: string) {
    appendFileSync(join(repo, '.git', 'info', 'exclude'), 'node_modules/\n.env\n')
    mkdirSync(join(worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(worktree, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(10_000))
    writeFileSync(join(worktree, '.env'), 'TOKEN=1\n')
  }
  const state = (worktree: string) => ({ head: git(worktree, ['rev-parse', 'HEAD']), index: git(worktree, ['ls-files', '-s']), status: git(worktree, ['status', '--porcelain']), file: readFileSync(join(worktree, 'a.txt'), 'utf8'), env: readFileSync(join(worktree, '.env'), 'utf8') })

  it('trims node_modules of a worktree unused for 3 days, leaves everything else, and tells the next turn once', async () => {
    const f = fixture(); setPolicy(f, trim()); dependencies(f.worktree, f.repo)
    const before = state(f.worktree)
    // The test's own `git status` refreshed the index, which is activity: it is made old again.
    age(f)
    // What a run that stopped after renaming a folder aside left behind.
    const leftover = join(f.worktree, 'node_modules.mousse-trim-0123456789ab')
    mkdirSync(join(leftover, 'old'), { recursive: true }); writeFileSync(join(leftover, 'old', 'index.js'), 'old'); utimesSync(join(leftover, 'old', 'index.js'), OLD, OLD)
    mkdirSync(dirname(trimJournalPath(f.store.root)), { recursive: true }); writeFileSync(trimJournalPath(f.store.root), JSON.stringify({ schemaVersion: 1, pending: [leftover] }))

    const report = await f.service.run('schedule')
    expect(item(report, 'worktree-trim')).toMatchObject({ outcome: 'removed', label: 'Task one', reason: 'Unused for 90 days: node_modules' })
    expect(item(report, 'worktree-trim')!.bytes).toBeGreaterThanOrEqual(10_000)
    expect(existsSync(join(f.worktree, 'node_modules'))).toBe(false)
    expect(existsSync(leftover)).toBe(false)
    expect(existsSync(trimJournalPath(f.store.root))).toBe(false)
    expect(state(f.worktree)).toEqual(before)

    // The turn's own view of the worktree, which the fixture's record leaves out.
    updateWorkspace(f, (workspace) => { workspace.projectRelativeSubdirectory = '.'; workspace.conversationBranchId = 'main' })
    const resolver = (take: () => string | undefined) => new WorkspaceResolver(f.location, 'task', f.repo, 'worktree', undefined, take).resolve('agent', 'main')
    const day = new Date(f.now()).toISOString().slice(0, 10)
    expect((await resolver(() => takeTrimNote(f.store.root, 'task'))).workspaceNote).toBe(`Storage cleanup removed node_modules from this worktree on ${day} because it was unused for 3 days; reinstall dependencies before building.`)
    expect((await resolver(() => takeTrimNote(f.store.root, 'task'))).workspaceNote).toBeUndefined()
    // Nothing is left to trim, and the worktree was just used: the next run has nothing to say about it.
    expect(item(await f.service.run('schedule'), 'worktree-trim')).toBeUndefined()
  }, 60_000)

  it.each([
    ['the thread is busy', { idle: () => 'A run is waiting to start' }, () => undefined, { outcome: 'kept', reason: 'A run is waiting to start' }],
    ['another thread works in the folder', { otherWork: () => 'Another thread is working in this worktree' }, () => undefined, { outcome: 'kept', reason: 'Another thread is working in this worktree' }],
    ['it was used 2 days ago', {}, (f: Fixture) => f.list.touch(f.worktree, f.now() - 2 * DAY), undefined],
    ['the rule is off', {}, (f: Fixture) => { setPolicy(f, trim({ trimDays: null })) }, undefined]
  ])('keeps node_modules when %s', async (_name, options, change, row) => {
    const f = fixture(options as FixtureOptions); setPolicy(f, trim()); dependencies(f.worktree, f.repo); await change(f)
    const report = await f.service.run('schedule')
    if (row) expect(item(report, 'worktree-trim')).toMatchObject(row)
    else expect(item(report, 'worktree-trim')).toBeUndefined()
    expect(existsSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'))).toBe(true)
  }, 60_000)

  it('stops before the renames when the rule is turned off during the run', async () => {
    let f: Fixture | undefined
    // The thread's idle check under cleanup's own lease is the last step before the renames: the person saves Off then.
    f = fixture({ idle: () => { if (f && isExecutionLeaseHeld(f.location)) setPolicy(f, trim({ trimDays: null })); return undefined } })
    setPolicy(f, trim()); dependencies(f.worktree, f.repo)
    expect(item(await f.service.run('schedule'), 'worktree-trim')).toMatchObject({ outcome: 'kept', reason: 'Settings changed since check' })
    expect(existsSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'))).toBe(true)
  }, 60_000)

  it.each([
    ['trims, saves and removes a subagent worktree unused for 2 days under a 1 day rule, not its thread under 3 days', 1, true],
    ['keeps a subagent worktree unused for 2 days under a 3 day rule', 3, false]
  ])('%s', async (_name, subagentDays, removed) => {
    const f = fixture(); setPolicy(f, trim({ subagentDays }))
    // A subagent of the thread, with a worktree of its own where Mousse makes one.
    const location = join(f.home, 'thread-data', 'sub'); mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'meta.json'), JSON.stringify({ id: 'sub', name: 'Subagent' })); writeFileSync(join(location, 'messages.json'), '[]')
    f.store.registerTask({ taskId: 'sub', location, parentTaskId: 'task' })
    const worktree = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'sub', 'main')
    git(f.repo, ['worktree', 'add', '-q', '-b', 'mousse/thread/sub/main', worktree])
    writeFileSync(join(location, 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId: 'sub', worktreePath: worktree, branch: 'mousse/thread/sub/main', repositoryId: f.repositoryId, retainedRef: 'refs/mousse/threads/sub/main', baseSha: f.sha, headSha: f.sha, lifecycle: 'ready' }))
    await f.list.register({ path: worktree, repositoryId: f.repositoryId, branch: 'mousse/thread/sub/main', owner: { kind: 'subagent', profileId: 'test', threadId: 'sub', parentThreadId: 'task' } })
    dependencies(worktree, f.repo); dependencies(f.worktree, f.repo)
    // Both last used now, as the clock sees it two days later.
    await f.list.touch(f.worktree, Date.now())
    f.clockState.offset = 2 * DAY
    const report = await f.service.run('schedule')
    // The subagent setting is the days for trimming and removing alike: its worktree is saved and goes.
    expect(existsSync(worktree)).toBe(!removed)
    expect(existsSync(join(f.worktree, 'node_modules'))).toBe(true)
    expect(report.items.filter((entry) => entry.rule === 'worktree-unused' || entry.rule === 'worktree-trim').map((entry) => [entry.rule, entry.threadId, entry.outcome])).toEqual(removed ? [['worktree-unused', 'sub', 'removed']] : [])
  }, 60_000)
})

describe('low disk', () => {
  // The inputs: free space below the setting or not (a faked reading that grows by 3 GB for each worktree whose
  // node_modules is gone); how recently each worktree was used (the order, and under an hour); in use in another profile;
  // kept ready. Trimming itself (what a folder is) is tested in dependencyTrim.test.ts.
  const GB = 1024 ** 3
  /** Another thread of the profile with a worktree of its own, a node_modules in it, last used at `usedAt`. */
  async function another(f: Fixture, id: string, usedAt: number): Promise<string> {
    const location = join(f.home, 'thread-data', id); mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'meta.json'), JSON.stringify({ id, name: id }))
    f.store.registerTask({ taskId: id, location })
    const worktree = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', id, 'main'), branch = `mousse/thread/${id}/main`
    git(f.repo, ['worktree', 'add', '-q', '-b', branch, worktree])
    writeFileSync(join(location, 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId: id, worktreePath: worktree, branch, repositoryId: f.repositoryId, retainedRef: `refs/mousse/threads/${id}/main`, baseSha: f.sha, headSha: f.sha, lifecycle: 'ready' }))
    await f.list.register({ path: worktree, repositoryId: f.repositoryId, branch, owner: { kind: 'thread', profileId: 'test', threadId: id } }, usedAt)
    modules(worktree)
    const admin = git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir'])
    for (const file of [join(admin, 'index'), join(admin, 'logs', 'HEAD')]) utimesSync(file, new Date(usedAt), new Date(usedAt))
    return worktree
  }
  const modules = (worktree: string) => { mkdirSync(join(worktree, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(worktree, 'node_modules', 'pkg', 'index.js'), 'x') }
  const trimmed = (worktree: string) => !existsSync(join(worktree, 'node_modules'))
  function lowDisk(startGb: number, spareGb = 0) {
    const worktrees: string[] = []
    const reads: string[] = []
    let spares = 0
    const freeSpace = async (path: string) => { reads.push(path); return (startGb + (spares ? spareGb : 0) + 3 * worktrees.filter(trimmed).length) * GB }
    const f = fixture({ freeSpace, tidySpares: async () => { spares++ } })
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n')
    modules(f.worktree); worktrees.push(f.worktree)
    setPolicy(f, { worktrees: { lowDiskFreeGb: 10 } })
    return { f, worktrees, reads, tidied: () => spares }
  }

  it('deletes spare worktrees first: no thread\'s worktree is trimmed when that is enough', async () => {
    const enough = lowDisk(8, 2), more = lowDisk(8, 1)
    await enough.f.service.checkLowDisk(); await more.f.service.checkLowDisk()
    expect([enough, more].map(({ f }) => trimmed(f.worktree))).toEqual([false, true])
    const run = lowDisk(8, 2)
    await run.f.service.run('manual')
    expect([trimmed(run.f.worktree), run.tidied()]).toEqual([false, 1])
  }, 60_000)

  it('looks after the spare worktrees also when trimming on low disk space is off', async () => {
    const { f, tidied } = lowDisk(1)
    setPolicy(f)
    expect(await f.service.checkLowDisk()).toBeUndefined()
    expect([tidied(), trimmed(f.worktree)]).toEqual([1, false])
  }, 60_000)

  it('trims the least recently used worktrees until the drive has the setting free, then stops', async () => {
    const { f, worktrees } = lowDisk(5)
    const hour = 3_600_000
    // Last used 90 days ago (the fixture's thread), 5 hours, 3 days and 2 days ago, made in that order.
    worktrees.push(await another(f, 'five-hours', Date.now() - 5 * hour), await another(f, 'three-days', Date.now() - 72 * hour), await another(f, 'two-days', Date.now() - 48 * hour))
    const report = (await f.service.checkLowDisk())!
    expect(worktrees.map(trimmed)).toEqual([true, false, true, false])
    expect(report.items.map((entry) => [entry.threadId, entry.outcome, entry.reason])).toEqual([
      ['task', 'removed', 'Trimmed because the drive had less than 10 GB free: node_modules'],
      ['three-days', 'removed', 'Trimmed because the drive had less than 10 GB free: node_modules']
    ])
    // Trimmed only: nothing was saved or removed.
    expect(worktrees.every((worktree) => existsSync(join(worktree, 'a.txt')))).toBe(true)
    expect((await f.list.atPath(f.worktree))!.state.kind).toBe('trimmed')
  }, 60_000)

  it('trims a worktree again once a turn worked in it and its packages are back', async () => {
    const { f } = lowDisk(5)
    await f.service.checkLowDisk()
    expect(trimmed(f.worktree)).toBe(true)
    const id = (await f.list.atPath(f.worktree))!.id
    expect((await f.service.worktreeRows()).rows.find((row) => row.id === id)).toMatchObject({ group: 'trimmed' })

    // A turn an hour and a half ago, which installed the packages again.
    await f.list.touch(f.worktree, Date.now() - 90 * 60_000)
    modules(f.worktree)
    const row = (await f.service.worktreeRows()).rows.find((entry) => entry.id === id)!
    expect(row.group).toBe('live')
    expect(row.actions).toContain('trim')

    await f.service.checkLowDisk()
    expect(trimmed(f.worktree)).toBe(true)
  }, 60_000)

  it('skips a worktree in use in any profile, one kept ready and one used in the last hour, and then lets the drive be', async () => {
    const { f, worktrees, reads } = lowDisk(1)
    const busy = await another(f, 'busy', Date.now() - 48 * 3_600_000)
    const kept = await another(f, 'kept', Date.now() - 48 * 3_600_000)
    const recent = await another(f, 'recent', Date.now() - 30 * 60_000)
    worktrees.push(busy, kept, recent)
    f.list.addUseCheck('another-profile', (record) => record.path === busy ? 'A terminal is open in this worktree' : undefined)
    await f.list.setKeepReady((await f.list.atPath(kept))!.id, true)
    const report = (await f.service.checkLowDisk())!
    expect(worktrees.map(trimmed)).toEqual([true, false, false, false])
    expect(report.items.map((entry) => entry.threadId)).toEqual(['task'])
    // Still low with nothing left to trim: the next looks neither walk the worktrees nor report anything.
    expect((await f.service.checkLowDisk())!.items).toEqual([])
    const readsBefore = reads.length
    expect((await f.service.checkLowDisk())!.items).toEqual([])
    expect(reads.length).toBe(readsBefore)
  }, 60_000)

  it('does nothing but read free space once when the drive has room', async () => {
    const { f, worktrees, reads } = lowDisk(50)
    worktrees.push(await another(f, 'old', Date.now() - 72 * 3_600_000))
    const report = (await f.service.checkLowDisk())!
    expect(report.items).toEqual([])
    expect(worktrees.map(trimmed)).toEqual([false, false])
    // One read for the one volume both worktrees are on.
    expect(reads).toHaveLength(1)
    expect(worktrees).toContain(reads[0])
  }, 60_000)

  it('reports a worktree that cannot be looked at and goes on to trim the next one', async () => {
    const { f, worktrees } = lowDisk(5)
    // Used longest ago, but its thread's lifecycle record cannot be read.
    const broken = await another(f, 'broken', OLD.getTime() - 86_400_000)
    writeFileSync(f.store.recordPath('broken'), '{ not json')
    worktrees.push(broken)
    const report = (await f.service.checkLowDisk())!
    // The report lists removed rows first; the broken worktree came first in the pass.
    expect(report.items.map((entry) => [entry.threadId, entry.outcome, entry.reason])).toEqual([
      ['task', 'removed', 'Trimmed because the drive had less than 10 GB free: node_modules'],
      ['broken', 'kept', expect.stringContaining('Lifecycle source unreadable')]
    ])
    expect(worktrees.map(trimmed)).toEqual([true, false])
  }, 60_000)
})
