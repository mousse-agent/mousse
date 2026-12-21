import { afterEach, describe, expect, it, vi } from 'vitest'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { type StorageCleanupItem, type StorageCleanupReport, type StoragePolicy } from '../src/shared/storage'
import { measureTree } from '../src/mms/lifecycle/diskMeasure'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { buildResourceInventory } from '../src/mms/lifecycle/ResourceInventory'
import { ResourceLifecycleCoordinator } from '../src/mms/lifecycle/ResourceLifecycleCoordinator'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { IGNORED_COPY_LIMITS } from '../src/mms/worktree/ignoredContent'
import { cleanupMarkerPath, findNestedRepository, readCleanupMarker, StorageCleanupService } from '../src/mms/lifecycle/StorageCleanupService'
import { StoragePolicyStore } from '../src/mms/lifecycle/StoragePolicyStore'
import { StorageSweepClock } from '../src/mms/lifecycle/sweepClock'
import { WorktreeRetirementService } from '../src/mms/lifecycle/WorktreeRetirementService'
import { takeTrimNote, trimJournalPath } from '../src/mms/worktree/dependencyTrim'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { worktreeListFor } from '../src/mms/worktree/WorktreeList'
import { fixtureGit as git, ownedHome } from './support/fixtureGit'
import { acquireExecutionLease, getExecutionLeasePath, isExecutionLeaseHeld, leaseBusyMessage, readLeaseOwner, releaseExecutionLeaseHandle, tryAcquireExecutionLease, waitAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { registerThreadLifecycleGate } from '../src/mms/queue/ThreadLifecycleAdmission'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { committedGitTemplate } from './support/gitBase'
import { unverifiableThread } from './support/unverifiableThread'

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
  probeRemoval?: (worktreePath: string) => string | undefined
}

function fixture(options: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-storage-')); roots.push(root)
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
  const coordinator = new ResourceLifecycleCoordinator(store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {}, projectPurged: () => {} })
  const clockState = { offset: 0 }
  const now = () => Date.now() + clockState.offset
  const clock = new StorageSweepClock(store.root, now); clock.start()
  const policy = new StoragePolicyStore(store, clock)
  const thread = { id: 'task', name: 'Task one', projectId: 'project-1', createdAt: OLD.toISOString(), ...options.thread }
  const service = new StorageCleanupService({
    store, threads: { getThread: (id) => id === 'task' && options.listed !== false ? thread as never : undefined }, purge: coordinator.cleanup, policy, clock,
    idle: options.idle ?? (() => undefined), otherWork: options.otherWork, worktreeList: list, installationHome: options.installationHome ?? home, codeHost: options.codeHost, now, measure: options.measure, probeRemoval: options.probeRemoval
  })
  const f = { root, home, location, repo, repositoryId, worktree, branch, sha, store, coordinator, clock, clockState, policy, service, thread, now, list, admin }
  age(f)
  return f
}
type Fixture = ReturnType<typeof fixture>

/** Makes the worktree look unused for 90 days: Git's activity in it, the only time source here that is not injected. */
function age(f: Fixture) {
  for (const name of ['messages.json', 'workspace.json']) utimesSync(join(f.location, name), OLD, OLD)
  for (const file of [join(f.admin, 'index'), join(f.admin, 'logs', 'HEAD')]) if (existsSync(file)) utimesSync(file, OLD, OLD)
}
function setPolicy(f: Fixture, patch: { worktrees?: Partial<StoragePolicy['worktrees']>; browser?: Partial<StoragePolicy['browser']> } = {}): StoragePolicy {
  const policy: StoragePolicy = {
    schemaVersion: 1,
    // Trimming is off unless a test turns it on, so the removal rule's tests see only their own rows.
    worktrees: { removeDays: null, trimDays: null, subagentDays: null, ...patch.worktrees },
    browser: { captureDays: null, ...patch.browser }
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
const manifestPath = (f: Fixture) => new WorktreeRetirementService(f.store).pathFor('task', f.worktree)
const unused = (days = 30) => ({ worktrees: { removeDays: days } })

/** A trashed thread with plain task data, trashed long enough ago to be past a 30 day retention. */
async function trashed(f: Fixture, id: string, extra?: (location: string) => void) {
  const location = join(f.home, 'thread-data', id); mkdirSync(location, { recursive: true })
  writeFileSync(join(location, 'meta.json'), JSON.stringify({ id })); writeFileSync(join(location, 'messages.json'), '[]'); extra?.(location)
  f.store.registerTask({ taskId: id, location })
  await f.coordinator.trash({ taskId: id, operationId: `trash-${id}` })
  f.store.update(id, (record) => { record.trashedAt = new Date(Date.now() - 40 * DAY).toISOString() })
}
const enableTrash = (f: Fixture) => f.coordinator.cleanup.configure({ schemaVersion: 1, graceDays: 30, automaticPurge: true }, true)
const soleCopy = (id: string) => (location: string) => {
  mkdirSync(join(location, 'terminal-workspace')); writeFileSync(join(location, 'terminal-workspace', 'x.txt'), 'only copy')
  writeFileSync(join(location, 'terminal-workspace.json'), JSON.stringify({ schemaVersion: 1, kind: 'task-terminal-scratch', threadId: id, workspaceRelativePath: 'terminal-workspace' }))
}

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
})

describe('deleted threads and orphans', () => {
  it('ignores a trashed thread for the unused-worktree rule during cleanup', async () => {
    const f = fixture(); await f.coordinator.trash({ taskId: 'task', operationId: 'trash' })
    setPolicy(f, unused(1))
    const report = await f.service.run('manual')
    expect(report.items.filter((entry) => entry.rule !== 'worktree-orphan')).toEqual([])
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('lists an unused folder in a broken thread’s repository as possibly its own, naming the thread, and leaves both in place', async () => {
    const f = fixture(); setPolicy(f, unused())
    const broken = unverifiableThread(f.store, { id: 'broken', name: 'Fix prices', repo: join(f.root, 'other-repo'), how: 'recreated' })
    const mine = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'ghost', 'main'); mkdirSync(mine, { recursive: true }); writeFileSync(join(mine, 'file.txt'), 'who owns this')
    const theirs = join(f.home, 'repositories', broken.repositoryId, 'worktrees', 'threads', 'ghost', 'main'); mkdirSync(theirs, { recursive: true }); writeFileSync(join(theirs, 'file.txt'), 'maybe theirs')
    const report = await f.service.run('manual')
    const orphans = report.items.filter((entry) => entry.rule === 'worktree-orphan')
    expect(orphans).toHaveLength(2)
    expect(orphans).toContainEqual(expect.objectContaining({ outcome: 'kept', reason: 'No thread uses this worktree', label: 'threads/ghost', bytes: expect.any(Number) }))
    expect(orphans).toContainEqual(expect.objectContaining({ outcome: 'kept', reason: `Thread “Fix prices” has a worktree Mousse can’t check: ${broken.worktree}. It may still use this worktree.` }))
    expect(readFileSync(join(mine, 'file.txt'), 'utf8')).toBe('who owns this'); expect(readFileSync(join(theirs, 'file.txt'), 'utf8')).toBe('maybe theirs')
    expect(readFileSync(join(broken.worktree, 'a.txt'), 'utf8')).toBe('first\n')
  }, 60_000)

  it('skips the installation-wide ownership scan in orphanItems when every worktree folder is already claimed or empty, and still falls through for agent worktrees and malformed workspaces', async () => {
    const f = fixture(); setPolicy(f, unused())
    const orphanScan = () => (f.service as unknown as { orphanItems(): Promise<StorageCleanupItem[]> }).orphanItems()
    // 1. All worktree directories claimed by workspace.json -> 1 store.list() call only (no full ownership scan).
    const listSpy = vi.spyOn(f.store, 'list')
    expect(await orphanScan()).toEqual([])
    expect(listSpy).toHaveBeenCalledTimes(1)
    // 2. An empty leftover directory also skips the full ownership scan.
    listSpy.mockClear()
    const emptyLeftover = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'empty-leftover', 'main')
    mkdirSync(emptyLeftover, { recursive: true })
    expect(await orphanScan()).toEqual([])
    expect(listSpy).toHaveBeenCalledTimes(1)
    // 3. A directory claimed only via agents.json falls through to the full ownership scan and stays recognized as claimed.
    const agentTree = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'agents', 'agent-1')
    git(f.repo, ['worktree', 'add', '-b', 'mousse/agent/agent-1', agentTree])
    writeFileSync(join(f.location, 'agents.json'), JSON.stringify([{ id: 'agent-1', worktreePath: agentTree, branch: 'mousse/agent/agent-1', status: 'completed' }]))
    listSpy.mockClear()
    expect(await orphanScan()).toEqual([])
    expect(listSpy.mock.calls.length).toBeGreaterThan(1)
    // 4. A symlinked workspace.json is not fast-path trusted; orphanItems falls through and fails closed (throws).
    rmSync(join(f.location, 'agents.json'))
    rmSync(agentTree, { recursive: true, force: true })
    git(f.repo, ['worktree', 'prune'])
    const outside = join(f.root, 'outside-workspace.json')
    renameSync(join(f.location, 'workspace.json'), outside)
    symlinkSync(outside, join(f.location, 'workspace.json'), process.platform === 'win32' ? 'junction' : 'file')
    await expect(orphanScan()).rejects.toThrow(/Shared ownership cannot be proven/)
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

describe('trash through the storage run', () => {
  it('stops a manual drain when the trash clock is suspended', async () => {
    const f = fixture(); rmSync(join(f.location, 'workspace.json')); enableTrash(f); setPolicy(f)
    await trashed(f, 'late-1')
    writeFileSync(join(f.store.root, 'trash-clock.json'), JSON.stringify({ highWater: Date.now(), suspended: true }))
    const report = await f.service.run('manual')
    expect(report.items.find((entry) => entry.rule === 'trash')).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('paused') })
    expect(f.store.require('late-1').state).toBe('trashed')
  }, 60_000)
})

describe('plan', () => {
  const noRecord = (f: Fixture) => {
    const names = readdirSync(f.store.root)
    expect(names).not.toContain('storage-cleanup-last-run.json'); expect(names).not.toContain('storage-cleanup-history.jsonl')
  }

  it('is a dry run: it names what would be removed with its size and changes nothing', async () => {
    const f = fixture(); setPolicy(f, unused())
    const plan = await f.service.plan()
    expect(plan).toEqual([expect.objectContaining({ rule: 'worktree-unused', key: 'worktree:record-task', threadId: 'task', projectId: 'project-1', label: 'Task one', action: 'remove', reason: expect.stringMatching(/^Unused for \d+ days; saved and removed/), bytes: expect.any(Number) })])
    expect(plan[0]!.bytes).toBeGreaterThan(0)
    expect(existsSync(f.worktree)).toBe(true); expect(existsSync(cleanupMarkerPath(f.store, 'task'))).toBe(false); expect(isExecutionLeaseHeld(f.location)).toBe(false); noRecord(f)
  }, 60_000)

  it('lists overdue trash it would empty and the record it would keep, and empties nothing', async () => {
    const f = fixture(); rmSync(join(f.location, 'workspace.json')); enableTrash(f); setPolicy(f)
    await trashed(f, 'ok-1'); await trashed(f, 'sole', soleCopy('sole'))
    const plan = (await f.service.plan()).filter((entry) => entry.rule === 'trash')
    expect(plan.find((entry) => entry.threadId === 'ok-1')).toMatchObject({ action: 'remove', reason: 'Retention passed' })
    expect(plan.find((entry) => entry.threadId === 'sole')).toMatchObject({ action: 'keep', bytes: 0 })
    expect(f.store.require('ok-1').state).toBe('trashed'); expect(f.store.require('sole').state).toBe('trashed'); noRecord(f)
  }, 120_000)
})

/** Every file under `dir` with its content, so a test can prove that nothing was written. */
function treeContents(dir: string, out: Record<string, string> = {}, base = dir): Record<string, string> {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) treeContents(path, out, base)
    else out[path.slice(base.length)] = readFileSync(path, 'utf8')
  }
  return out
}
const holdRepositoryLease = (f: Fixture) => acquireRepositoryLease(resolveRepositoryIdentity(f.repo, { requireMutationCapability: true }))
const junctionType = process.platform === 'win32' ? 'junction' : 'dir'

describe('plan writes nothing', () => {
  it('does not stop a real run that follows: nothing is reserved while it runs', async () => {
    // On Windows the plan's reads can hold a folder open just as the run's rename check looks, which keeps the worktree as
    // in use; that check is not what this test is about, so it never reports files in use here.
    const f = fixture({ probeRemoval: () => undefined }); setPolicy(f, unused())
    const [plan, report] = await Promise.all([f.service.plan(), f.service.run('manual')])
    expect(plan).toBeDefined(); expect(item(report)).toMatchObject({ rule: 'worktree-unused', outcome: 'removed' })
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
    expect(item(a)).toMatchObject({ outcome: 'removed' })
  }, 60_000)
})

// ---- Browser captures ----

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

type SessionStates = Map<string, { open: boolean; threadId?: string }>
interface CaptureOptions {
  /** Ids of sessions that are still open. */
  open?: string[]
  /** Full control over what the browser reports about its sessions. */
  sessions?: (staleBefore: number) => SessionStates
  measure?: typeof measureTree
  removeFile?: (path: string) => void
  configured?: boolean
  /** The profile home is reached through a link (a moved home or a mapped drive): `<root>/linked/profile`, where `linked` is a junction to `<root>/real`. */
  linkedHome?: boolean
  /** A thread the cleanup service can name. */
  thread?: { id: string; name: string; projectId: string; createdAt: string }
}

/** A profile with no worktrees: just the lifecycle store, the policy, the clock and the capture folder. */
function captureFixture(options: CaptureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-captures-')); roots.push(root)
  let base = root
  if (options.linkedHome) {
    mkdirSync(join(root, 'real')); symlinkSync(join(root, 'real'), join(root, 'linked'), junctionType)
    base = join(root, 'linked')
  }
  const home = join(base, 'profile'); mkdirSync(home, { recursive: true }); owned.push(ownedHome(home))
  const store = new ResourceLifecycleStore({ profileId: 'test', profileHome: home })
  registerThreadLifecycleGate(home, store)
  const coordinator = new ResourceLifecycleCoordinator(store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {}, projectPurged: () => {} })
  const clockState = { offset: 0 }
  const now = () => Date.now() + clockState.offset
  const clock = new StorageSweepClock(store.root, now); clock.start()
  const policy = new StoragePolicyStore(store, clock)
  const workerRoot = join(home, 'browser', 'worker-artifacts'), profileDir = join(workerRoot, 'test')
  const sessions = options.sessions ?? (() => new Map(((options.open ?? []).map((id) => [id, { open: true }] as const))) as SessionStates)
  const service = new StorageCleanupService({
    store, threads: { getThread: (id) => options.thread && id === options.thread.id ? options.thread as never : undefined }, purge: coordinator.cleanup, policy, clock, idle: () => undefined, installationHome: home, now,
    measure: options.measure, removeFile: options.removeFile,
    ...(options.configured === false ? {} : { browserCaptures: { workerArtifactRoot: workerRoot, sessions } })
  })
  return { root, home, store, clock, clockState, policy, service, workerRoot, profileDir, now }
}
type CaptureFixture = ReturnType<typeof captureFixture>

/** A file in a session folder, last written `ageDays` ago. */
function capture(f: CaptureFixture, session: string, name: string, ageDays: number, content = 'png bytes'): string {
  const dir = join(f.profileDir, session); mkdirSync(dir, { recursive: true })
  const path = join(dir, name); writeFileSync(path, content)
  const time = new Date(Date.now() - ageDays * DAY); utimesSync(path, time, time)
  return path
}
const setCaptureDays = (f: CaptureFixture, captureDays: number | null) => f.policy.configure({ schemaVersion: 1, worktrees: { inactiveDays: null, removeMerged: false }, browser: { captureDays } }, true)
const captureItems = (report: StorageCleanupReport) => report.items.filter((entry) => entry.rule === 'browser-capture')
const captureHistory = (f: CaptureFixture) => readFileSync(join(f.store.root, 'storage-cleanup-history.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))

describe('browser capture rule', () => {
  it('removes a session folder that the deletion emptied and leaves the capture folders above it', async () => {
    const f = captureFixture(); setCaptureDays(f, 30)
    capture(f, 'session-a', `art_${uuid(1)}.png`, 40); capture(f, 'session-b', `art_${uuid(2)}.png`, 40)
    capture(f, 'session-b', `art_${uuid(3)}.png`, 1)
    await f.service.run('manual')
    expect(existsSync(join(f.profileDir, 'session-a'))).toBe(false); expect(existsSync(join(f.profileDir, 'session-b', `art_${uuid(3)}.png`))).toBe(true)
    expect(existsSync(f.profileDir)).toBe(true); expect(existsSync(f.workerRoot)).toBe(true)
  })

  it('leaves every other file alone, however old: not named like a capture, a different extension shape, or not a file', async () => {
    const f = captureFixture(); setCaptureDays(f, 30)
    const others = ['actions.jsonl', 'notes.png', 'art_not-a-uuid.png', `art_${uuid(4)}.png.bak`, `ART_${uuid(5)}.png`, `art_${uuid(6)}.toolongextension1`, `art_${uuid(10)}.pdf`, `art_${uuid(11)}.pdf.download`, `art_${uuid(12)}.png.download`, `copy_${uuid(7)}.png`].map((name) => capture(f, 'session-a', name, 90))
    const folder = join(f.profileDir, 'session-a', `art_${uuid(8)}.png`); mkdirSync(folder); writeFileSync(join(folder, 'inner.txt'), 'inside a folder named like a capture')
    const old = new Date(Date.now() - 90 * DAY); utimesSync(folder, old, old)
    const report = await f.service.run('manual')
    for (const path of others) expect(existsSync(path), path).toBe(true)
    expect(readFileSync(join(folder, 'inner.txt'), 'utf8')).toBe('inside a folder named like a capture')
    expect(captureItems(report)).toEqual([]); expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 })
  })

  it('deletes nothing when the open sessions cannot be read', async () => {
    const f = captureFixture({ sessions: () => { throw new Error('Browser automation inventory is corrupt') } }); setCaptureDays(f, 30)
    const old = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
    const report = await f.service.run('manual')
    expect(existsSync(old)).toBe(true); expect(captureItems(report)).toEqual([expect.objectContaining({ outcome: 'kept', reason: expect.stringContaining('could not be read') })])
  })

  it('touches nothing outside the worker capture folder: the artifact store and its index, other profiles and neighbouring folders', async () => {
    const f = captureFixture(); setCaptureDays(f, 30)
    const old = (path: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'kept'); const time = new Date(Date.now() - 90 * DAY); utimesSync(path, time, time); return path }
    const indexed = old(join(f.home, 'artifacts', uuid(1), 'blob')), metadata = old(join(f.home, 'artifacts', uuid(1), 'meta.json'))
    const index = old(join(f.home, 'browser', 'artifact-index', `${uuid(1)}.json`))
    const otherProfile = old(join(f.workerRoot, 'other-profile', 'session-a', `art_${uuid(2)}.png`))
    const userData = old(join(f.home, 'browser', 'user-data', 'session-a', `art_${uuid(3)}.png`))
    const directlyInProfile = old(join(f.profileDir, `art_${uuid(4)}.png`)), tooDeep = old(join(f.profileDir, 'session-a', 'nested', `art_${uuid(5)}.png`))
    const inside = capture(f, 'session-a', `art_${uuid(6)}.png`, 90)
    await f.service.run('manual')
    for (const path of [indexed, metadata, index, otherProfile, userData, directlyInProfile, tooDeep]) expect(existsSync(path), path).toBe(true)
    expect(existsSync(inside)).toBe(false)
  })

  it('does nothing without a configured capture folder, and when no capture folder exists yet', async () => {
    const unconfigured = captureFixture({ configured: false }); setCaptureDays(unconfigured, 30)
    const old = capture(unconfigured, 'session-a', `art_${uuid(1)}.png`, 90)
    expect(captureItems(await unconfigured.service.run('manual'))).toEqual([]); expect(existsSync(old)).toBe(true)
    const empty = captureFixture(); setCaptureDays(empty, 30)
    expect((await empty.service.run('manual')).counts).toEqual({ removed: 0, kept: 0, failed: 0 })
  })
})

describe('browser capture rule never follows links', () => {
  const external = (f: CaptureFixture) => {
    const folder = join(f.root, 'elsewhere'); mkdirSync(folder, { recursive: true })
    const path = join(folder, `art_${uuid(9)}.png`); writeFileSync(path, 'outside'); const time = new Date(Date.now() - 90 * DAY); utimesSync(path, time, time)
    return { folder, path }
  }

  it('skips a session folder that is a link and leaves its target alone', async () => {
    const f = captureFixture(); setCaptureDays(f, 30); const target = external(f)
    mkdirSync(f.profileDir, { recursive: true }); symlinkSync(target.folder, join(f.profileDir, 'session-link'), junctionType)
    const real = capture(f, 'session-real', `art_${uuid(1)}.png`, 90)
    const report = await f.service.run('manual')
    expect(existsSync(target.path)).toBe(true); expect(existsSync(real)).toBe(false)
    expect(captureItems(report)).toEqual([expect.objectContaining({ label: 'Browser session session-real', outcome: 'removed' })])
  })

  it('keeps everything when the profile folder, the capture folder or a folder above it is a link', async () => {
    for (const link of ['profile', 'root', 'ancestor'] as const) {
      const f = captureFixture(); setCaptureDays(f, 30); const target = external(f)
      const place = link === 'profile' ? f.profileDir : link === 'root' ? f.workerRoot : join(f.home, 'browser')
      const moved = join(f.root, `moved-${link}`)
      const inside = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
      renameSync(place, moved); symlinkSync(moved, place, junctionType)
      const report = await f.service.run('manual')
      expect(existsSync(inside.replace(place, moved)), link).toBe(true); expect(existsSync(target.path), link).toBe(true)
      expect(captureItems(report), link).toEqual([expect.objectContaining({ outcome: 'kept', reason: 'Outside the browser capture folder' })])
    }
  })

  it('does not delete through a file link', async () => {
    const f = captureFixture(); setCaptureDays(f, 30); const target = external(f)
    const link = join(f.profileDir, 'session-a', `art_${uuid(1)}.png`); mkdirSync(join(link, '..'), { recursive: true })
    try { symlinkSync(target.path, link, 'file') } catch { return } // Creating a file link needs a privilege on Windows.
    const report = await f.service.run('manual')
    expect(existsSync(target.path)).toBe(true); expect(captureItems(report)).toEqual([])
  })

  it('checks the session folder again right before deleting: one swapped for a link during the measurement is not followed', async () => {
    let swapped = false
    const moved = (f: CaptureFixture) => join(f.root, 'moved-session')
    const holder: { f?: CaptureFixture } = {}
    const f = captureFixture({ measure: async (path, options) => {
      if (!swapped) { swapped = true; const dir = join(holder.f!.profileDir, 'session-a'); renameSync(dir, moved(holder.f!)); symlinkSync(moved(holder.f!), dir, junctionType) }
      return measureTree(path, options)
    } })
    holder.f = f; setCaptureDays(f, 30)
    const inside = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
    const report = await f.service.run('manual')
    expect(existsSync(join(moved(f), basename(inside)))).toBe(true)
    expect(captureItems(report)).toEqual([expect.objectContaining({ outcome: 'failed', reason: 'The capture folder changed while it was being cleaned' })])
  })

  // An ancestor swapped for a link to a different folder that holds a file of the same name: a check that only
  // compares a folder with its current parent would pass, and the delete would land outside the capture folder.
  it.each(['profile folder', 'capture folder', 'browser folder'] as const)('stops when the %s is swapped for a link to another folder during the measurement, and that folder is untouched', async (level) => {
    const holder: { f?: CaptureFixture; external?: string; moved?: string } = {}
    let swapped = false
    const f = captureFixture({ measure: async (path, options) => {
      if (!swapped) {
        swapped = true
        const place = level === 'profile folder' ? holder.f!.profileDir : level === 'capture folder' ? holder.f!.workerRoot : join(holder.f!.home, 'browser')
        renameSync(place, holder.moved!); symlinkSync(holder.external!, place, junctionType)
      }
      return measureTree(path, options)
    } })
    holder.f = f; setCaptureDays(f, 30)
    const place = level === 'profile folder' ? f.profileDir : level === 'capture folder' ? f.workerRoot : join(f.home, 'browser')
    const inside = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
    holder.moved = join(f.root, 'moved'); holder.external = join(f.root, 'elsewhere')
    const lookalike = join(holder.external, relative(place, inside)); mkdirSync(join(lookalike, '..'), { recursive: true }); writeFileSync(lookalike, 'outside')
    const old = new Date(Date.now() - 90 * DAY); utimesSync(lookalike, old, old)
    const report = await f.service.run('manual')
    expect(existsSync(lookalike), level).toBe(true); expect(existsSync(join(lookalike, '..')), level).toBe(true)
    expect(existsSync(join(holder.moved, relative(place, inside))), level).toBe(true)
    expect(captureItems(report), level).toEqual([expect.objectContaining({ outcome: 'failed', reason: 'The capture folder changed while it was being cleaned' })])
    expect(report.bytesRecovered).toBe(0)
  })
})

/** The short 8.3 form of a path on Windows, or the path itself when the volume has no short names. */
function shortPath(path: string): string {
  try { return execSync(`for %I in ("${path}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim() || path } catch { return path }
}

describe('browser capture rule with a link above the profile home', () => {
  it('still deletes: the capture folder and the home are compared as canonical paths', async () => {
    const f = captureFixture({ linkedHome: true }); setCaptureDays(f, 30)
    expect(f.home).toContain(`${sep}linked${sep}`) // The raw path reaches the home through the link; the store's home is the resolved one.
    expect(f.store.profileHome).not.toContain(`${sep}linked${sep}`)
    const old = capture(f, 'session-a', `art_${uuid(1)}.png`, 90), recent = capture(f, 'session-a', `art_${uuid(2)}.png`, 1)
    const report = await f.service.run('manual')
    expect(existsSync(old)).toBe(false); expect(existsSync(recent)).toBe(true)
    expect(captureItems(report)).toEqual([expect.objectContaining({ outcome: 'removed', files: 1 })])
  })

  it('still refuses a link inside the capture tree when the home is reached through a link', async () => {
    const f = captureFixture({ linkedHome: true }); setCaptureDays(f, 30)
    const inside = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
    const moved = join(f.root, 'moved-browser'); renameSync(join(f.home, 'browser'), moved); symlinkSync(moved, join(f.home, 'browser'), junctionType)
    const report = await f.service.run('manual')
    expect(existsSync(join(moved, relative(join(f.home, 'browser'), inside)))).toBe(true)
    expect(captureItems(report)).toEqual([expect.objectContaining({ outcome: 'kept', reason: 'Outside the browser capture folder' })])
  })

  it.runIf(process.platform === 'win32')('still deletes when the capture folder is given as an 8.3 short path', async () => {
    const f = captureFixture(); setCaptureDays(f, 30)
    const short = shortPath(f.root)
    if (short.toLowerCase() === f.root.toLowerCase()) return // This volume has no short names, so there is no such path to test.
    const old = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
    const shortRoot = join(short, 'profile', 'browser', 'worker-artifacts')
    const service = new StorageCleanupService({ store: f.store, threads: { getThread: () => undefined }, purge: new ResourceLifecycleCoordinator(f.store, { drain: async () => {}, settleMutationOwnership: async () => {}, projectIndex: () => {}, projectPurged: () => {} }).cleanup, policy: f.policy, clock: f.clock, idle: () => undefined, installationHome: f.home, now: f.now, browserCaptures: { workerArtifactRoot: shortRoot, sessions: () => new Map() } })
    const report = await service.run('manual')
    expect(existsSync(old)).toBe(false); expect(captureItems(report)).toEqual([expect.objectContaining({ outcome: 'removed' })])
  })
})

describe('browser capture rule and the rest of the run', () => {
  it('waits while the clock is suspended, in a run and in the plan, and resumes when the policy is saved', async () => {
    const f = captureFixture(); setCaptureDays(f, 30)
    const old = capture(f, 'session-a', `art_${uuid(1)}.png`, 90)
    f.clockState.offset -= 10 * 60_000
    expect((await f.service.plan()).filter((entry) => entry.rule === 'browser-capture')).toEqual([])
    const report = await f.service.run('manual')
    expect(report.suspended).toMatch(/^Paused after the system clock moved backwards/); expect(captureItems(report)).toEqual([]); expect(existsSync(old)).toBe(true)
    setCaptureDays(f, 30) // Saving the policy resumes the time-based rules.
    expect(captureItems(await f.service.run('manual'))).toEqual([expect.objectContaining({ outcome: 'removed' })]); expect(existsSync(old)).toBe(false)
  })

  it('uses the policy it started with: one saved while a session is being measured stops the deletion', async () => {
    const holder: { f?: CaptureFixture } = {}
    let first = true
    const f = captureFixture({ measure: async (path, options) => { if (first) { first = false; setCaptureDays(holder.f!, null) } return measureTree(path, options) } })
    holder.f = f; setCaptureDays(f, 30)
    const a = capture(f, 'session-a', `art_${uuid(1)}.png`, 90), b = capture(f, 'session-b', `art_${uuid(2)}.png`, 90)
    const report = await f.service.run('manual')
    expect(existsSync(a)).toBe(true); expect(existsSync(b)).toBe(true)
    expect(captureItems(report)).toEqual([expect.objectContaining({ outcome: 'kept', reason: 'Settings changed since check' })])
  })
})

describe('browser capture files that cannot be deleted', () => {
  const busy = (code: string) => Object.assign(new Error(`${code}: resource busy or locked`), { code })

  it('keeps a capture another process holds open, retries it on the next run, and deletes the others', async () => {
    let locked: string | undefined
    const f = captureFixture({ removeFile: (path) => { if (path === locked) throw busy('EBUSY'); unlinkSync(path) } }); setCaptureDays(f, 30)
    locked = capture(f, 'session-a', `art_${uuid(1)}.png`, 90); const free = capture(f, 'session-a', `art_${uuid(2)}.png`, 90)
    const report = await f.service.run('manual')
    expect(existsSync(locked)).toBe(true); expect(existsSync(free)).toBe(false)
    expect(captureItems(report)).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: 'removed', files: 1 }),
      expect.objectContaining({ outcome: 'kept', bytes: 0, reason: '1 capture in use; tried again on the next run' })
    ]))
    expect(report.counts).toMatchObject({ removed: 1, kept: 1, failed: 0 }); expect(existsSync(join(f.profileDir, 'session-a'))).toBe(true)
    expect(captureHistory(f)).toEqual([expect.objectContaining({ outcome: 'removed' })]) // The kept one is not a deletion.
    locked = undefined
    expect(captureItems(await f.service.run('manual'))).toEqual([expect.objectContaining({ outcome: 'removed', files: 1 })])
    expect(existsSync(join(f.profileDir, 'session-a'))).toBe(false)
  })

  /** A process that opens the file with no sharing, which is what makes Windows refuse to delete it. */
  describe.runIf(process.platform === 'win32')('on Windows', () => {
    let child: ChildProcess | undefined
    afterEach(async () => {
      if (!child) return
      const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()))
      child.kill(); await exited; child = undefined
    })
    async function lockFile(path: string): Promise<void> {
      const script = `$stream = [System.IO.File]::Open('${path.replace(/'/g, "''")}', 'Open', 'Read', 'None'); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); Start-Sleep -Seconds 600`
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      await new Promise<void>((resolve, reject) => {
        child!.once('error', reject); child!.once('exit', () => reject(new Error('The lock holder exited early')))
        child!.stdout!.on('data', (chunk: Buffer) => { if (chunk.toString().includes('locked')) resolve() })
      })
    }

    it('keeps a capture that a process has open without sharing, deletes its neighbours, and deletes it once the process lets go', async () => {
      const f = captureFixture(); setCaptureDays(f, 30)
      const locked = capture(f, 'session-a', `art_${uuid(1)}.png`, 90), free = capture(f, 'session-a', `art_${uuid(2)}.png`, 90)
      await lockFile(locked)
      const report = await f.service.run('manual')
      expect(existsSync(locked)).toBe(true); expect(existsSync(free)).toBe(false)
      expect(captureItems(report)).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: 'removed', files: 1 }),
        expect.objectContaining({ outcome: 'kept', reason: '1 capture in use; tried again on the next run' })
      ]))
      expect(report.counts).toMatchObject({ failed: 0 })
      const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()))
      child!.kill(); await exited; child = undefined
      expect(captureItems(await f.service.run('manual'))).toEqual([expect.objectContaining({ outcome: 'removed', files: 1 })])
      expect(existsSync(locked)).toBe(false)
    }, 60_000)
  })
})

describe('browser sessions the worker lost', () => {
  it('asks the browser with the retention cutoff, and deletes the captures of a session it reports as closed', async () => {
    let cutoff: number | undefined
    const f = captureFixture({ sessions: (staleBefore) => { cutoff = staleBefore; return new Map([['session-gone', { open: false }], ['session-live', { open: true }]]) } }); setCaptureDays(f, 30)
    const gone = capture(f, 'session-gone', `art_${uuid(1)}.png`, 90), live = capture(f, 'session-live', `art_${uuid(2)}.png`, 90)
    const report = await f.service.run('manual')
    expect(Math.abs(cutoff! - (Date.now() - 30 * DAY))).toBeLessThan(60_000)
    expect(existsSync(gone)).toBe(false); expect(existsSync(live)).toBe(true)
    expect(captureItems(report)).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Browser session session-live', outcome: 'kept', reason: 'Session is not closed' })]))
  })
})

describe('a confirmed plan bounds the run', () => {
  const keysOf = (token: { keys: string[] }) => [...token.keys].sort()

  it('removes what the plan listed and nothing that became eligible after it', async () => {
    const f = fixture(); setPolicy(f, unused())
    // Used a moment ago, so the plan says nothing about it.
    await f.list.touch(f.worktree, f.now())
    const { plan, token } = await f.service.planWithToken()
    expect(plan.find((entry) => entry.threadId === 'task')).toBeUndefined()
    expect(token.keys).toEqual([])
    // Then it is found unused after all, which would make it eligible for an unbounded run.
    await f.list.register({ path: f.worktree, repositoryId: f.repositoryId, branch: f.branch, owner: { kind: 'thread', profileId: 'test', threadId: 'task' } }, OLD.getTime())
    const report = await f.service.run('manual', { plan: token })
    expect(item(report)).toBeUndefined(); expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 })
    expect(existsSync(f.worktree)).toBe(true)
    // The next ordinary run handles it.
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' }); expect(existsSync(f.worktree)).toBe(false)
  }, 90_000)

  it('empties only the trash the plan listed', async () => {
    const f = fixture(); enableTrash(f); setPolicy(f)
    await trashed(f, 'listed')
    const { token } = await f.service.planWithToken()
    expect(keysOf(token)).toEqual(['trash:listed'])
    // Past its retention only after the plan was made.
    await trashed(f, 'later')
    const report = await f.service.run('manual', { plan: token })
    expect(report.items.filter((entry) => entry.rule === 'trash').map((entry) => [entry.threadId, entry.outcome])).toEqual([['listed', 'removed']])
    expect(f.store.get('listed')?.state).toBe('purged'); expect(f.store.get('later')?.state).toBe('trashed')
    // An unbounded run does empty it.
    await f.service.run('manual'); expect(f.store.get('later')?.state).toBe('purged')
  }, 120_000)

  it('refuses a plan that has expired, and one made under other settings', async () => {
    const f = fixture(); setPolicy(f, unused())
    const { token } = await f.service.planWithToken()
    setPolicy(f, unused(45))
    await expect(f.service.run('manual', { plan: token })).rejects.toThrow(/Settings changed since the plan/)
    expect(existsSync(f.worktree)).toBe(true)
    const second = await f.service.planWithToken()
    f.clockState.offset += 11 * 60_000
    await expect(f.service.run('manual', { plan: second.token })).rejects.toThrow(/plan has expired/)
    expect(existsSync(f.worktree)).toBe(true)
    // A refused plan leaves the service free for the next run.
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
  }, 120_000)

  it('waits for a run in progress and is never merged into it', async () => {
    const f = fixture(); setPolicy(f, unused())
    const { token } = await f.service.planWithToken()
    const first = f.service.run('schedule')
    const planned = f.service.run('manual', { plan: token })
    expect(planned).not.toBe(first)
    const [scheduled, confirmed] = await Promise.all([first, planned])
    expect(scheduled.trigger).toBe('schedule')
    expect(confirmed.trigger).toBe('manual')
  }, 90_000)

  it('deletes only the browser sessions the plan listed', async () => {
    const f = captureFixture(); setCaptureDays(f, 30)
    const listed = capture(f, 'session-a', `art_${uuid(1)}.png`, 40)
    const { plan, token } = await f.service.planWithToken()
    expect(plan.find((entry) => entry.rule === 'browser-capture')).toMatchObject({ action: 'remove', key: 'capture:session-a' })
    const later = capture(f, 'session-b', `art_${uuid(2)}.png`, 40)
    const report = await f.service.run('manual', { plan: token })
    expect(existsSync(listed)).toBe(false); expect(existsSync(later)).toBe(true)
    expect(captureItems(report).map((entry) => entry.label)).toEqual(['Browser session session-a'])
  }, 60_000)
})

describe('the hourly run does not hold up the daemon', () => {
  /** Counts turns of the event loop: a request can only be answered when one comes round. */
  function watchLoop() {
    let turns = 0; let running = true
    const spin = () => { if (!running) return; turns++; setImmediate(spin) }
    setImmediate(spin)
    return { turns: () => turns, stop: () => { running = false; return turns } }
  }

  it('walks a big folder for another repository in slices, and still finds one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-walk-')); roots.push(root)
    for (let directory = 0; directory < 40; directory++) {
      mkdirSync(join(root, `d${directory}`)); for (let file = 0; file < 40; file++) writeFileSync(join(root, `d${directory}`, `f${file}.txt`), '')
    }
    const watch = watchLoop()
    expect(await findNestedRepository(root)).toEqual({ truncated: false })
    expect(watch.stop()).toBeGreaterThanOrEqual(2)
    mkdirSync(join(root, 'd7', 'inner', '.git'), { recursive: true })
    expect(await findNestedRepository(root)).toEqual({ nested: 'd7/inner', truncated: false })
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

    const plan = (await f.service.plan()).filter((entry) => entry.rule === 'worktree-trim')
    expect(plan).toEqual([expect.objectContaining({ threadId: 'task', key: 'worktree-trim:record-task', action: 'remove', reason: 'Unused for 90 days: node_modules' })])
    expect(plan[0]!.bytes).toBeGreaterThanOrEqual(10_000)
    expect(existsSync(join(f.worktree, 'node_modules', 'pkg', 'index.js'))).toBe(true)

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
