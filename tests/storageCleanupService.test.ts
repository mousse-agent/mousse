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
    idle: options.idle ?? (() => undefined), otherWork: options.otherWork, installationHome: options.installationHome ?? home, codeHost: options.codeHost, now, measure: options.measure, probeRemoval: options.probeRemoval
  })
  const f = { root, home, location, repo, repositoryId, worktree, branch, sha, store, coordinator, clock, clockState, policy, service, thread, now }
  age(f)
  return f
}
type Fixture = ReturnType<typeof fixture>

/** Makes the thread look idle for 90 days: file times, the only time source here that is not injected. */
function age(f: Fixture) {
  for (const name of ['messages.json', 'workspace.json']) utimesSync(join(f.location, name), OLD, OLD)
}
function setPolicy(f: Fixture, patch: { worktrees?: Partial<StoragePolicy['worktrees']>; browser?: Partial<StoragePolicy['browser']> } = {}): StoragePolicy {
  const policy: StoragePolicy = {
    schemaVersion: 1,
    // Trimming is off unless a test turns it on, so the removal rules' tests see only their own rows.
    worktrees: { inactiveDays: null, removeMerged: false, trimDays: null, subagentDays: null, ...patch.worktrees },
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
const inactive = (days = 30) => ({ worktrees: { inactiveDays: days } })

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

describe('inactive rule', () => {
  it('removes a clean inactive worktree, keeps a recoverable manifest and a status note, and the thread restores', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const report = await f.service.run('manual')
    expect(item(report)).toMatchObject({ rule: 'worktree-inactive', outcome: 'removed', label: 'Task one', projectId: 'project-1' })
    expect(report.counts).toMatchObject({ removed: 1, failed: 0 }); expect(report.bytesRecovered).toBeGreaterThan(0)
    expect(existsSync(f.worktree)).toBe(false); expect(existsSync(manifestPath(f))).toBe(true)
    expect(readCleanupMarker(f.store, 'task')).toMatchObject({ rule: 'worktree-inactive' })
    expect(f.service.lastReport()).toEqual(report)
    const restored = await new ThreadWorkspaceManager(f.location).restore(f.repo)
    expect(restored.lifecycle).toBe('ready'); expect(readFileSync(join(f.worktree, 'a.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('first\n')
  }, 60_000)

  it('moves a retired worktree into the trash, and a later run deletes it only after an hour with no changes, keeping its files as a snapshot', async () => {
    const f = fixture(); setPolicy(f, inactive())
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    const trashed = JSON.parse(readFileSync(manifestPath(f), 'utf8'))
    expect(trashed).toMatchObject({ state: 'trashed' })
    expect(readFileSync(join(trashed.trashPath, 'a.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('first\n')
    // Something still writing there within the hour keeps it waiting.
    writeFileSync(join(trashed.trashPath, 'late.txt'), 'late\n')
    f.clockState.offset += HOUR / 2
    expect((await f.service.run('manual')).items.filter((entry) => entry.rule === 'trash')).toEqual([])
    expect(existsSync(trashed.trashPath)).toBe(true)
    f.clockState.offset += 2 * HOUR
    const report = await f.service.run('manual')
    expect(report.items.find((entry) => entry.rule === 'trash')).toMatchObject({ outcome: 'removed', threadId: 'task', label: 'Task one: worktree in the trash' })
    expect(existsSync(trashed.trashPath)).toBe(false)
    const retired = JSON.parse(readFileSync(manifestPath(f), 'utf8'))
    expect(retired.state).toBe('retired')
    const restored = await new ThreadWorkspaceManager(f.location).restore(f.repo)
    expect(restored.lifecycle).toBe('ready')
    expect(readFileSync(join(f.worktree, 'late.txt'), 'utf8')).toBe('late\n')
  }, 90_000)

  it('keeps a recent thread with the days it has been inactive', async () => {
    const f = fixture(); setPolicy(f, inactive())
    utimesSync(join(f.location, 'messages.json'), new Date(), new Date())
    const report = await f.service.run('manual')
    expect(item(report)).toMatchObject({ outcome: 'kept', reason: 'Inactive for 0 of 30 days' })
    expect(existsSync(f.worktree)).toBe(true); expect(report.counts.removed).toBe(0)
  }, 60_000)

  it('does not retire a worktree again an hour after it was restored', async () => {
    const f = fixture(); setPolicy(f, inactive())
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    await new ThreadWorkspaceManager(f.location).restore(f.repo) // rewrites workspace.json: activity
    f.clockState.offset += HOUR
    const report = await f.service.run('manual')
    expect(item(report)).toMatchObject({ outcome: 'kept', reason: 'Inactive for 0 of 30 days' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 90_000)

  it('keeps a worktree whose thread has pending work and says why', async () => {
    const f = fixture({ idle: () => 'A run is waiting to start' }); setPolicy(f, inactive())
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'A run is waiting to start' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('keeps a worktree whose thread holds the execution lease', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const lease = tryAcquireExecutionLease(f.location, { source: 'test' })!
    try { expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Thread is in use' }) }
    finally { releaseExecutionLeaseHandle(lease) }
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('keeps a worktree with an unfinished journal operation', async () => {
    const f = fixture(); setPolicy(f, inactive())
    writeFileSync(join(f.location, 'journal', '0000000000000003.json'), JSON.stringify({ schemaVersion: 1, sequence: 3, operationId: 'publish', operationType: 'publish', state: 'running' }))
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Workspace has an unfinished operation' })
  }, 60_000)

  it('keeps a worktree outside the managed folder', async () => {
    const f = fixture({ installationHome: join(tmpdir(), 'somewhere-else') }); setPolicy(f, inactive())
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Outside the managed worktree folder' })
  }, 60_000)

  it('keeps a worktree whose workspace has no integration target', async () => {
    const f = fixture(); setPolicy(f, inactive()); updateWorkspace(f, (workspace) => { delete workspace.integrationTarget }); age(f)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Integration target is unknown' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('counts a commit made in the worktree outside Mousse as an unpublished commit, and changes nothing', async () => {
    const f = fixture(); addRemote(f); setPolicy(f, inactive())
    commit(f, 'b.txt', 'second\n', false)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Has 1 unpublished commit' })
    expect(readFileSync(join(f.worktree, 'b.txt'), 'utf8')).toBe('second\n')
    expect(existsSync(manifestPath(f))).toBe(false); expect(existsSync(cleanupMarkerPath(f.store, 'task'))).toBe(false)
  }, 60_000)

  it('does not mind that the agent left the thread’s branch: the branch it is on is kept and comes back', async () => {
    const f = fixture(); setPolicy(f, inactive())
    git(f.worktree, ['switch', '-q', '-c', 'issue-1-work'])
    // The inventory that permanent deletion and shared-ownership proofs are built on does not fail closed either.
    expect((await buildResourceInventory(f.store, f.store.require('task'))).blockers).toEqual([])
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    expect(existsSync(f.worktree)).toBe(false)
    await new ThreadWorkspaceManager(f.location).restore(f.repo)
    expect(git(f.worktree, ['branch', '--show-current'])).toBe('issue-1-work')
  }, 60_000)
})

describe('content gates', () => {
  it('keeps it as "Default branch is unavailable" with no default branch metadata', async () => {
    const f = fixture(); setPolicy(f, inactive()); commit(f)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('Default branch is unavailable; run `git remote set-head') })
  }, 60_000)

  it('removes a worktree with uncommitted files: they are saved as a snapshot first, and come back with the worktree', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const head = git(f.worktree, ['rev-parse', 'HEAD'])
    // Everything a person leaves in a worktree: an edited file, a new one in a new folder, a deleted tracked file.
    writeFileSync(join(f.worktree, 'notes.txt'), 'mine\n'); mkdirSync(join(f.worktree, 'sub')); writeFileSync(join(f.worktree, 'sub', 'deep.txt'), 'deep\n'); rmSync(join(f.worktree, 'a.txt'))
    const files = git(f.worktree, ['status', '--porcelain', '--untracked-files=all'])
    expect(files).toContain('D a.txt')
    const report = await f.service.run('manual')
    expect(item(report)).toMatchObject({ outcome: 'removed' })
    expect(existsSync(f.worktree)).toBe(false)
    // The manifest pins the real HEAD and a snapshot of the files, whose parent is that HEAD.
    const manifest = new WorktreeRetirementService(f.store).load(manifestPath(f))
    expect(manifest).toMatchObject({ resultSha: head, snapshotRef: expect.stringMatching(/\/snapshot$/) })
    expect(git(f.repo, ['rev-parse', manifest.snapshotRef!])).toBe(manifest.snapshotSha)
    expect(git(f.repo, ['rev-parse', `${manifest.snapshotSha}^^`])).toBe(head)
    expect(git(f.repo, ['show', `${manifest.snapshotSha}:sub/deep.txt`])).toBe('deep')
    // Restoring brings back the same files at the same HEAD, uncommitted.
    const restored = await new ThreadWorkspaceManager(f.location).restore(f.repo)
    expect(restored.lifecycle).toBe('ready')
    expect(git(f.worktree, ['rev-parse', 'HEAD'])).toBe(head)
    expect(git(f.worktree, ['branch', '--show-current'])).toBe(f.branch)
    expect(git(f.worktree, ['status', '--porcelain', '--untracked-files=all'])).toBe(files)
    expect(readFileSync(join(f.worktree, 'notes.txt'), 'utf8')).toBe('mine\n'); expect(readFileSync(join(f.worktree, 'sub', 'deep.txt'), 'utf8')).toBe('deep\n')
    expect(existsSync(join(f.worktree, 'a.txt'))).toBe(false)
  }, 60_000)

  it('keeps what a snapshot cannot hold: staged changes, a merge in progress, conflicts', async () => {
    const f = fixture(); setPolicy(f, inactive())
    writeFileSync(join(f.worktree, 'staged.txt'), 'staged'); git(f.worktree, ['add', 'staged.txt'])
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Has staged changes (1 file)' })
    expect(existsSync(f.worktree)).toBe(true)
    git(f.worktree, ['reset', '-q']); rmSync(join(f.worktree, 'staged.txt'))
    // A merge left in progress, with a conflict.
    writeFileSync(join(f.worktree, 'a.txt'), 'thread\n'); git(f.worktree, ['commit', '-qam', 'thread'])
    git(f.repo, ['switch', '-q', '-c', 'side', f.sha]); writeFileSync(join(f.repo, 'a.txt'), 'side\n'); git(f.repo, ['commit', '-qam', 'side']); git(f.repo, ['switch', '-q', '-'])
    expect(() => git(f.worktree, ['merge', 'side'])).toThrow()
    age(f)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Has a merge in progress' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 90_000)

  it('keeps the worktree with the Git error when the default branch cannot be read', async () => {
    const f = fixture(); setPolicy(f, { worktrees: { removeMerged: true } }); commit(f)
    updateWorkspace(f, (workspace) => { (workspace.integrationTarget as { checkoutPath: string }).checkoutPath = f.root }); age(f)
    const kept = item(await f.service.run('manual'))
    expect(kept).toMatchObject({ outcome: 'kept' }); expect(kept!.reason).toMatch(/not a git repository|fatal/i)
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)
})

describe('merged rule', () => {
  it('removes a commit merged into the local default branch only (unpushed, name from the GitHub cache)', async () => {
    const codeHost = { cachedDefaultBranch: vi.fn() }
    const f = fixture({ codeHost }); codeHost.cachedDefaultBranch.mockReturnValue(defaultName(f))
    setPolicy(f, { worktrees: { removeMerged: true } }); commit(f)
    git(f.repo, ['merge', '--ff-only', '-q', f.branch])
    expect(item(await f.service.run('manual'))).toMatchObject({ rule: 'worktree-merged', outcome: 'removed' })
    expect(codeHost.cachedDefaultBranch).toHaveBeenCalledWith(f.repo); expect(existsSync(f.worktree)).toBe(false)
  }, 60_000)

  it('keeps a cherry-picked commit: only ancestry counts', async () => {
    const f = fixture(); addRemote(f); setPolicy(f, { worktrees: { removeMerged: true } }); const head = commit(f)
    writeFileSync(join(f.repo, 'other.txt'), 'other\n'); git(f.repo, ['add', '.']); git(f.repo, ['commit', '-q', '-m', 'other'])
    git(f.repo, ['cherry-pick', head])
    expect(git(f.repo, ['rev-parse', defaultName(f)])).not.toBe(head)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Has 1 unpublished commit' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('keeps a thread merge commit that has the same parents as the default branch merge plus one extra file', async () => {
    const f = fixture(); addRemote(f); setPolicy(f, { worktrees: { removeMerged: true } })
    const name = defaultName(f)
    git(f.repo, ['checkout', '-q', '-b', 'side']); writeFileSync(join(f.repo, 'side.txt'), 'side\n'); git(f.repo, ['add', '.']); git(f.repo, ['commit', '-q', '-m', 'side'])
    git(f.repo, ['checkout', '-q', name]); writeFileSync(join(f.repo, 'main.txt'), 'main\n'); git(f.repo, ['add', '.']); git(f.repo, ['commit', '-q', '-m', 'main'])
    const mainTip = git(f.repo, ['rev-parse', 'HEAD'])
    git(f.repo, ['merge', '--no-ff', '-q', '-m', 'merge side', 'side'])
    git(f.repo, ['update-ref', `refs/remotes/origin/${name}`, git(f.repo, ['rev-parse', 'HEAD'])])
    git(f.worktree, ['merge', '--ff-only', '-q', mainTip])
    git(f.worktree, ['merge', '--no-commit', '--no-ff', 'side'])
    writeFileSync(join(f.worktree, 'extra.txt'), 'extra\n'); git(f.worktree, ['add', '.']); git(f.worktree, ['commit', '-q', '-m', 'merge side plus extra'])
    updateWorkspace(f, (workspace) => { workspace.headSha = git(f.worktree, ['rev-parse', 'HEAD']) }); age(f)
    expect(git(f.worktree, ['rev-list', '--count', `${f.sha}..HEAD`])).toBe('3')
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Has 3 unpublished commits' })
    expect(readFileSync(join(f.worktree, 'extra.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('extra\n')
  }, 90_000)

  it('does not treat the primary checkout\'s current branch as the default branch', async () => {
    const f = fixture(); setPolicy(f, { worktrees: { removeMerged: true } }); const head = commit(f)
    git(f.repo, ['checkout', '-q', '-b', 'feature']); git(f.repo, ['merge', '--ff-only', '-q', head])
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('Default branch is unavailable') })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)
})

describe('leases and re-checks', () => {
  const holdRepository = (f: Fixture) => acquireRepositoryLease(resolveRepositoryIdentity(f.repo, { requireMutationCapability: true }))
  const cleanupHoldsThread = (f: Fixture) => vi.waitFor(() => expect(readLeaseOwner(getExecutionLeasePath(f.location))?.source).toBe('storage-cleanup'), { timeout: 20_000, interval: 20 })
  // A person replacing the folder while cleanup runs: Windows refuses to rename a folder a Git process is still
  // working in (EBUSY), so the person tries again a moment later.
  const renameWhenFree = (from: string, to: string) => vi.waitFor(() => renameSync(from, to), { timeout: 10_000, interval: 25 })

  it('takes no lease during the scan phase: a terminal or turn started then gets the thread', async () => {
    const seen: boolean[] = []
    let location = ''
    const f = fixture({ idle: () => {
      const lease = tryAcquireExecutionLease(location, { source: 'pty.create' })
      seen.push(Boolean(lease)); if (lease) releaseExecutionLeaseHandle(lease)
      return undefined
    } })
    location = f.location; setPolicy(f, inactive())
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    // First call: the scan phase, no lease held. Then the re-check, and the check right before the move: cleanup holds the thread.
    expect(seen).toEqual([true, false, false])
  }, 60_000)

  it('holds the thread while it waits for the repository: a terminal is refused with the cleanup message and a turn waits for it', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const repository = await holdRepository(f)
    let run: Promise<StorageCleanupReport>, turn: ReturnType<typeof waitAcquireExecutionLease>
    try {
      run = f.service.run('manual')
      await cleanupHoldsThread(f)
      expect(tryAcquireExecutionLease(f.location, { source: 'task-terminal' })).toBeNull()
      expect(leaseBusyMessage(readLeaseOwner(getExecutionLeasePath(f.location)), 'busy')).toBe('Cleanup is checking this thread; try again in a moment')
      expect(() => acquireExecutionLease(f.location, { source: 'orchestrator' })).toThrow('Cleanup is checking this thread; try again in a moment')
      turn = waitAcquireExecutionLease(f.location, { source: 'orchestrator', maxAttempts: 400 })
    } finally { repository.release() }
    expect(item(await run)).toMatchObject({ outcome: 'removed' })
    releaseExecutionLeaseHandle(await turn)
    expect(isExecutionLeaseHeld(f.location)).toBe(false)
  }, 60_000)

  it('re-checks HEAD under the leases: a commit during lease acquisition keeps the checkout', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const repository = await holdRepository(f)
    let run: Promise<StorageCleanupReport>
    try {
      run = f.service.run('manual'); await cleanupHoldsThread(f)
      writeFileSync(join(f.worktree, 'late.txt'), 'late\n'); git(f.worktree, ['add', '.']); git(f.worktree, ['commit', '-q', '-m', 'late'])
    } finally { repository.release() }
    expect(item(await run)).toMatchObject({ outcome: 'kept', reason: 'Commit changed since check' })
    expect(readFileSync(join(f.worktree, 'late.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('late\n')
  }, 60_000)

  it('re-checks the policy under the leases: a settings change during lease acquisition keeps the checkout', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const repository = await holdRepository(f)
    let run: Promise<StorageCleanupReport>
    try {
      run = f.service.run('manual'); await cleanupHoldsThread(f)
      setPolicy(f, inactive(60))
    } finally { repository.release() }
    expect(item(await run)).toMatchObject({ outcome: 'kept', reason: 'Settings changed since check' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('re-checks the policy right before the move: a settings change while the checkout is prepared keeps it', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const prepare = WorktreeRetirementService.prototype.prepare
    let prepared = 0
    const spy = vi.spyOn(WorktreeRetirementService.prototype, 'prepare').mockImplementation(async function (this: WorktreeRetirementService, input) {
      const manifest = await prepare.call(this, input)
      prepared += 1
      setPolicy(f, inactive(60))
      return manifest
    })
    let report: StorageCleanupReport
    try { report = await f.service.run('manual') } finally { spy.mockRestore() }
    expect(prepared).toBe(1)
    expect(item(report)).toMatchObject({ outcome: 'kept', reason: 'Settings changed since check' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('re-checks where the checkout is under the leases: one replaced by a link during lease acquisition is kept, and its target is not touched', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const repository = await holdRepository(f)
    const real = `${f.worktree}-real`
    let run: Promise<StorageCleanupReport>
    try {
      run = f.service.run('manual'); await cleanupHoldsThread(f)
      await renameWhenFree(f.worktree, real); symlinkSync(real, f.worktree, process.platform === 'win32' ? 'junction' : 'dir')
    } finally { repository.release() }
    try { expect(item(await run)).toMatchObject({ outcome: 'kept', reason: 'Worktree is a link' }) }
    finally { rmSync(f.worktree, { recursive: true, force: true }) }
    expect(existsSync(join(real, 'a.txt'))).toBe(true); expect(existsSync(cleanupMarkerPath(f.store, 'task'))).toBe(false)
  }, 60_000)

  it('re-checks pending work under the leases', async () => {
    let busy = false
    const f = fixture({ idle: () => busy ? 'A turn is running' : undefined }); setPolicy(f, inactive())
    const repository = await holdRepository(f)
    let run: Promise<StorageCleanupReport>
    try { run = f.service.run('manual'); await cleanupHoldsThread(f); busy = true } finally { repository.release() }
    expect(item(await run)).toMatchObject({ outcome: 'kept', reason: 'Thread became busy' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('keeps the worktree with the verifier\'s message when retirement refuses it', async () => {
    const f = fixture(); setPolicy(f, inactive())
    vi.spyOn(WorktreeRetirementService.prototype, 'retire').mockImplementation(() => { throw new Error('Workspace content changed after retirement preview') })
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Workspace content changed after retirement preview' })
    expect(existsSync(cleanupMarkerPath(f.store, 'task'))).toBe(false); expect(isExecutionLeaseHeld(f.location)).toBe(false)
  }, 60_000)
})

describe('another thread working in the worktree', () => {
  const OTHER = 'Another thread is working in this worktree'
  /**
   * `otherWork` is asked when the worktree is looked at (1), again under the leases (2) and right before the move (3).
   * Each row has the other thread start working there at one of those points; work that starts at any of them keeps it.
   * The last row is the control: with no one else in it, the same worktree is removed.
   */
  const rows: Array<{ name: string; from: number; kept: boolean }> = [
    { name: 'already working when it is looked at', from: 1, kept: true },
    { name: 'starts while cleanup takes the leases', from: 2, kept: true },
    { name: 'starts while the checkout is prepared to move', from: 3, kept: true },
    { name: 'nobody else works in it', from: Infinity, kept: false }
  ]
  const othersFrom = (from: number) => {
    const calls: Array<[string, string | undefined]> = []
    return { calls, otherWork: (path: string, except?: string) => { calls.push([path, except]); return calls.length >= from ? OTHER : undefined } }
  }

  it.each(rows)('inactive rule: $name', async ({ from, kept }) => {
    const others = othersFrom(from)
    const f = fixture({ otherWork: others.otherWork }); setPolicy(f, inactive())
    const report = await f.service.run('manual')
    if (kept) { expect(item(report)).toMatchObject({ outcome: 'kept', reason: OTHER }); expect(existsSync(f.worktree)).toBe(true); expect(existsSync(cleanupMarkerPath(f.store, 'task'))).toBe(false) }
    else { expect(item(report)).toMatchObject({ rule: 'worktree-inactive', outcome: 'removed' }); expect(existsSync(f.worktree)).toBe(false); expect(others.calls).toHaveLength(3) }
    // Asked about this worktree, leaving out the thread itself, whose own work `idle` covers.
    expect(others.calls[0]).toEqual([f.worktree, 'task'])
  }, 60_000)

  it('merged rule: keeps a merged worktree another thread works in, and removes it once nobody does', async () => {
    let other: string | undefined = OTHER
    const f = fixture({ otherWork: () => other }); addRemote(f); setPolicy(f, { worktrees: { removeMerged: true } }); commit(f)
    git(f.repo, ['merge', '--ff-only', '-q', f.branch])
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: OTHER })
    expect(existsSync(f.worktree)).toBe(true)
    other = undefined
    expect(item(await f.service.run('manual'))).toMatchObject({ rule: 'worktree-merged', outcome: 'removed' })
    expect(existsSync(f.worktree)).toBe(false)
  }, 60_000)
})

describe('deleted threads and orphans', () => {
  it('ignores a trashed thread for the inactive and merged rules during cleanup', async () => {
    const f = fixture(); await f.coordinator.trash({ taskId: 'task', operationId: 'trash' })
    setPolicy(f, { worktrees: { inactiveDays: 1, removeMerged: true } })
    const report = await f.service.run('manual')
    expect(report.items.filter((entry) => entry.rule !== 'worktree-orphan')).toEqual([])
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)

  it('lists an unused folder in a broken thread’s repository as possibly its own, naming the thread, and leaves both in place', async () => {
    const f = fixture(); setPolicy(f, inactive())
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
    const f = fixture(); setPolicy(f, inactive())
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
    const f = fixture(); setPolicy(f, inactive())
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
    const f = fixture(); setPolicy(f, inactive())
    const plan = await f.service.plan()
    expect(plan).toEqual([expect.objectContaining({ rule: 'worktree-inactive', threadId: 'task', projectId: 'project-1', label: 'Task one', action: 'remove', reason: expect.stringMatching(/^Inactive for \d+ days$/), bytes: expect.any(Number) })])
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
    const f = fixture({ probeRemoval: () => undefined }); setPolicy(f, inactive())
    const [plan, report] = await Promise.all([f.service.plan(), f.service.run('manual')])
    expect(plan).toBeDefined(); expect(item(report)).toMatchObject({ rule: 'worktree-inactive', outcome: 'removed' })
  }, 60_000)
})

describe('a manual run asked for during a scheduled one', () => {
  it('follows it as its own full run, and repeated requests share it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    const f = fixture({ measure: async (root, options) => { if (first) { first = false; await gate } return measureTree(root, options) } })
    setPolicy(f, inactive())
    const scheduled = f.service.run('schedule'), manual = f.service.run('manual'), again = f.service.run('manual')
    expect(manual).not.toBe(scheduled); expect(again).toBe(manual); expect(f.service.run('schedule')).toBe(scheduled)
    release()
    const [a, b] = await Promise.all([scheduled, manual])
    expect(a.trigger).toBe('schedule'); expect(b.trigger).toBe('manual')
    expect(item(a)).toMatchObject({ outcome: 'removed' })
  }, 60_000)
})

describe('use after the check', () => {
  it('re-checks inactivity under the leases: a thread used during lease acquisition is kept', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const repository = await holdRepositoryLease(f)
    let run: Promise<StorageCleanupReport>
    try {
      run = f.service.run('manual')
      await vi.waitFor(() => expect(readLeaseOwner(getExecutionLeasePath(f.location))?.source).toBe('storage-cleanup'), { timeout: 20_000, interval: 20 })
      const used = new Date(); utimesSync(join(f.location, 'messages.json'), used, used)
    } finally { repository.release() }
    expect(item(await run)).toMatchObject({ outcome: 'kept', reason: 'Thread was used since check' })
    expect(existsSync(f.worktree)).toBe(true)
  }, 60_000)
})

describe.runIf(process.platform === 'win32')('files in use keep a worktree where it is', () => {
  /** A process whose working directory is inside the worktree, which is what stops Git from deleting it. */
  async function holdFolder(f: Fixture): Promise<{ child: ChildProcess; release: () => Promise<void> }> {
    // The commit counts as published, so only where the files are decides the outcome.
    addRemote(f); mkdirSync(join(f.worktree, 'sub')); const head = commit(f, 'sub/x.txt', 'x\n')
    git(f.repo, ['update-ref', `refs/remotes/origin/${defaultName(f)}`, head])
    f.clockState.offset = 60 * DAY // The commit is recent; the thread is judged 60 days later.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: join(f.worktree, 'sub'), stdio: 'ignore', windowsHide: true })
    await new Promise<void>((resolve, reject) => { child.once('spawn', () => resolve()); child.once('error', reject) })
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    return { child, release: async () => { child.kill(); await exited } }
  }
  const history = (f: Fixture) => readFileSync(join(f.store.root, 'storage-cleanup-history.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))

  it('checks before removing: a folder a process is working in is kept as in use, untouched', async () => {
    const f = fixture(); setPolicy(f, inactive())
    const held = await holdFolder(f)
    try {
      expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: 'Files in this worktree are in use' })
      expect(existsSync(join(f.worktree, '.git'))).toBe(true); expect(existsSync(join(f.worktree, 'a.txt'))).toBe(true)
      expect(existsSync(join(f.store.root, 'storage-cleanup-history.jsonl'))).toBe(false); expect(isExecutionLeaseHeld(f.location)).toBe(false)
    } finally { await held.release() }
  }, 90_000)

  it('without the check, the move into the trash fails as a whole: the worktree is kept intact and nothing is half removed', async () => {
    const f = fixture({ probeRemoval: () => undefined }); setPolicy(f, inactive())
    const held = await holdFolder(f)
    try {
      expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('could not be moved to the trash') })
      expect(existsSync(join(f.worktree, '.git'))).toBe(true); expect(readFileSync(join(f.worktree, 'sub', 'x.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('x\n')
    } finally { await held.release() }
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
  }, 120_000)
})

describe('restore leaves a folder alone that is not a failed retirement', () => {
  it('a folder without .git whose retirement had finished is still refused, untouched', async () => {
    const f = fixture(); setPolicy(f, inactive())
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    mkdirSync(f.worktree); writeFileSync(join(f.worktree, 'mine.txt'), 'someone else')
    await expect(new ThreadWorkspaceManager(f.location).restore(f.repo)).rejects.toThrow('Workspace recovery is blocked')
    expect(readFileSync(join(f.worktree, 'mine.txt'), 'utf8')).toBe('someone else')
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
    const f = fixture(); setPolicy(f, inactive())
    // Used a moment ago, so the plan keeps it.
    const used = new Date(); utimesSync(join(f.location, 'messages.json'), used, used)
    const { plan, token } = await f.service.planWithToken()
    expect(plan.find((entry) => entry.threadId === 'task')).toMatchObject({ action: 'keep' })
    expect(token.keys).toEqual([])
    // Then it goes quiet, which would make it eligible for an unbounded run.
    age(f)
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
    const f = fixture(); setPolicy(f, inactive())
    const { token } = await f.service.planWithToken()
    setPolicy(f, inactive(45))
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
    const f = fixture(); setPolicy(f, inactive())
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

describe('profiles that were already in use keep what they had', () => {
  it('a scheduled run on an existing profile removes nothing that the old defaults kept', async () => {
    const f = fixture(); expect(f.policy.initialize(() => true)).toBe('existing')
    expect(f.policy.policy()).toEqual({ schemaVersion: 1, worktrees: { inactiveDays: null, removeMerged: false, trimDays: 3, subagentDays: 1 }, browser: { captureDays: null } })
    // Idle for 90 days, and merged: both new rules would remove it.
    addRemote(f); const head = commit(f); git(f.repo, ['update-ref', `refs/remotes/origin/${defaultName(f)}`, head])
    const report = await f.service.run('schedule')
    expect(report.items.filter((entry) => entry.outcome === 'removed')).toEqual([])
    expect(existsSync(f.worktree)).toBe(true)
    expect(f.policy.reviewPending()).toBe(true)
  }, 90_000)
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

describe('what keeps a worktree under the live rules', () => {
  // Ignored content, the inputs: Mousse control files (elsewhere); a small ignored file with exact bytes; a small ignored
  // folder; a rebuildable folder at the top and inside a dependency; a repository inside a rebuildable folder; a link out
  // of a rebuildable folder; more ignored files or bytes than a copy takes; an ignored folder holding another repository
  // (above); a file with other hard links; a deleted thread's worktree (kept for any ignored file, as before).
  const ignoredTree = (f: Fixture) => {
    // Ignored through the repository's own exclude file: a committed .gitignore would be a commit to publish.
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), '.task-notes.json\ntmp/\nnode_modules/\n')
    writeFileSync(join(f.worktree, '.task-notes.json'), '{"tier":5}\r\n')
    mkdirSync(join(f.worktree, 'tmp', 'deep'), { recursive: true }); writeFileSync(join(f.worktree, 'tmp', 'deep', 'notes.txt'), 'scratch')
    const dependency = join(f.worktree, 'node_modules', 'pkg', 'node_modules', 'dep'); mkdirSync(dependency, { recursive: true }); writeFileSync(join(dependency, 'index.js'), 'module.exports = 1\n')
    age(f)
  }

  it('retires a worktree with only small ignored files and rebuildable folders; Restore from the trash brings all of it back', async () => {
    const f = fixture(); setPolicy(f, inactive()); ignoredTree(f)
    // A dependency installed from Git is a repository of its own: it does not keep the worktree from the trash, where
    // nothing is deleted until the trash looks again.
    const fromGit = join(f.worktree, 'node_modules', 'from-git'); mkdirSync(fromGit, { recursive: true }); git(fromGit, ['init', '-q']); age(f)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    expect(existsSync(f.worktree)).toBe(false)
    await new ThreadWorkspaceManager(f.location).restore(f.repo)
    expect(readFileSync(join(f.worktree, '.task-notes.json'), 'utf8')).toBe('{"tier":5}\r\n')
    expect(readFileSync(join(f.worktree, 'tmp', 'deep', 'notes.txt'), 'utf8')).toBe('scratch')
    expect(existsSync(join(f.worktree, 'node_modules', 'pkg', 'node_modules', 'dep', 'index.js'))).toBe(true)
  }, 90_000)

  it('once the trash deletes it, Restore writes the small ignored files back byte for byte and leaves out what can be rebuilt; a link out of node_modules is not followed', async () => {
    const f = fixture(); setPolicy(f, inactive()); ignoredTree(f)
    const outside = join(f.root, 'shared-modules'); mkdirSync(outside); writeFileSync(join(outside, 'keep.js'), 'shared\n')
    symlinkSync(outside, join(f.worktree, 'node_modules', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    const { trashPath } = JSON.parse(readFileSync(manifestPath(f), 'utf8'))
    f.clockState.offset += 2 * HOUR
    expect((await f.service.run('manual')).items.find((entry) => entry.rule === 'trash')).toMatchObject({ outcome: 'removed', threadId: 'task' })
    expect(existsSync(trashPath)).toBe(false)
    expect(readFileSync(join(outside, 'keep.js'), 'utf8')).toBe('shared\n')
    expect((await new ThreadWorkspaceManager(f.location).restore(f.repo)).lifecycle).toBe('ready')
    expect(readFileSync(join(f.worktree, '.task-notes.json'), 'utf8')).toBe('{"tier":5}\r\n')
    expect(readFileSync(join(f.worktree, 'tmp', 'deep', 'notes.txt'), 'utf8')).toBe('scratch')
    expect(existsSync(join(f.worktree, 'node_modules'))).toBe(false)
  }, 120_000)

  it('leaves a worktree whole in the trash when a folder that looks rebuildable holds a repository, and Restore brings it all back', async () => {
    const f = fixture(); setPolicy(f, inactive())
    appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'out/\n')
    const repository = join(f.worktree, 'out', 'tool'); mkdirSync(repository, { recursive: true }); git(repository, ['init', '-q']); writeFileSync(join(repository, 'work.txt'), 'only copy'); age(f)
    expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'removed' })
    const { trashPath } = JSON.parse(readFileSync(manifestPath(f), 'utf8'))
    f.clockState.offset += 2 * HOUR
    expect((await f.service.run('manual')).items.find((entry) => entry.rule === 'trash')).toMatchObject({ outcome: 'kept', threadId: 'task', reason: expect.stringContaining('out/tool/.git is another repository') })
    expect(readFileSync(join(trashPath, 'out', 'tool', 'work.txt'), 'utf8')).toBe('only copy')
    await new ThreadWorkspaceManager(f.location).restore(f.repo)
    expect(readFileSync(join(f.worktree, 'out', 'tool', 'work.txt'), 'utf8')).toBe('only copy')
  }, 120_000)

  it.each([
    ['more files than a copy takes', { files: 2 }, (f: Fixture) => { for (const name of ['a', 'b', 'c']) writeFileSync(join(f.worktree, 'tmp', name), name) }, 'Has ignored files (tmp/), more than 2 files to keep a copy of'],
    ['more bytes than a copy takes', { bytes: 10 }, (f: Fixture) => { writeFileSync(join(f.worktree, 'tmp', 'big.bin'), Buffer.alloc(11)) }, 'Has ignored files (tmp/), more than 10 bytes to keep a copy of'],
    ['a file with other hard links', {}, (f: Fixture) => { writeFileSync(join(f.worktree, 'tmp', 'one'), 'x'); linkSync(join(f.worktree, 'tmp', 'one'), join(f.worktree, 'tmp', 'two')) }, expect.stringMatching(/^Has ignored files that cannot be copied \(tmp\/(one|two) has other hard links\)$/)]
  ])('keeps a worktree with %s, and its files', async (_name, limits, write, reason) => {
    const saved = { ...IGNORED_COPY_LIMITS }
    Object.assign(IGNORED_COPY_LIMITS, limits)
    try {
      const f = fixture(); setPolicy(f, inactive()); appendFileSync(join(f.repo, '.git', 'info', 'exclude'), 'tmp/\n'); mkdirSync(join(f.worktree, 'tmp')); write(f); age(f)
      expect(item(await f.service.run('manual'))).toMatchObject({ outcome: 'kept', reason })
      expect(readdirSync(join(f.worktree, 'tmp')).length).toBeGreaterThan(0)
    } finally { Object.assign(IGNORED_COPY_LIMITS, saved) }
  }, 60_000)

  it.each([
    ['a setup that never finished, folder gone', 'provisioning', false, undefined],
    ['a ready workspace, folder gone', 'ready', false, undefined],
    ['a setup that never finished, folder there', 'provisioning', true, 'Workspace is not ready']
  ])('%s', async (_name, lifecycle, folderThere, reason) => {
    const f = fixture(); setPolicy(f, inactive())
    updateWorkspace(f, (workspace) => { workspace.lifecycle = lifecycle; if (!folderThere) workspace.worktreePath = join(dirname(f.worktree), 'never-made') })
    age(f)
    const report = await f.service.run('manual')
    if (reason) expect(item(report)).toMatchObject({ outcome: 'kept', reason })
    else expect(item(report)).toBeUndefined()
    expect((await f.service.plan()).filter((entry) => entry.threadId === 'task').map((entry) => entry.reason)).toEqual(reason ? [reason] : [])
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
    // What a run that stopped after renaming a folder aside left behind.
    const leftover = join(f.worktree, 'node_modules.mousse-trim-0123456789ab')
    mkdirSync(join(leftover, 'old'), { recursive: true }); writeFileSync(join(leftover, 'old', 'index.js'), 'old')
    mkdirSync(dirname(trimJournalPath(f.store.root)), { recursive: true }); writeFileSync(trimJournalPath(f.store.root), JSON.stringify({ schemaVersion: 1, pending: [leftover] }))

    const plan = (await f.service.plan()).filter((entry) => entry.rule === 'worktree-trim')
    expect(plan).toEqual([expect.objectContaining({ threadId: 'task', key: 'worktree-trim:task', action: 'remove', reason: 'Unused for 90 days: node_modules' })])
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
    ['it was used 2 days ago', {}, (f: Fixture) => { const at = new Date(f.now() - 2 * DAY); utimesSync(join(f.location, 'messages.json'), at, at) }, undefined],
    ['the rule is off', {}, (f: Fixture) => { setPolicy(f, trim({ trimDays: null })) }, undefined]
  ])('keeps node_modules when %s', async (_name, options, change, row) => {
    const f = fixture(options as FixtureOptions); setPolicy(f, trim()); dependencies(f.worktree, f.repo); change(f)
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
    ['trims a subagent worktree unused for 2 days under a 1 day rule, not its thread under 3 days', 1, true],
    ['keeps a subagent worktree unused for 2 days under a 3 day rule', 3, false]
  ])('%s', async (_name, subagentDays, trimmed) => {
    const f = fixture(); setPolicy(f, trim({ subagentDays }))
    // A subagent of the thread, with a worktree of its own where Mousse makes one.
    const location = join(f.home, 'thread-data', 'sub'); mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'meta.json'), JSON.stringify({ id: 'sub', name: 'Subagent' })); writeFileSync(join(location, 'messages.json'), '[]')
    f.store.registerTask({ taskId: 'sub', location, parentTaskId: 'task' })
    const worktree = join(f.home, 'repositories', f.repositoryId, 'worktrees', 'threads', 'sub', 'main')
    git(f.repo, ['worktree', 'add', '-q', '-b', 'mousse/thread/sub/main', worktree])
    writeFileSync(join(location, 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId: 'sub', worktreePath: worktree, branch: 'mousse/thread/sub/main', repositoryId: f.repositoryId, retainedRef: 'refs/mousse/threads/sub/main', baseSha: f.sha, headSha: f.sha, lifecycle: 'ready' }))
    dependencies(worktree, f.repo); dependencies(f.worktree, f.repo)
    // Both last used now, as the clock sees it two days later.
    const now = new Date()
    for (const at of [f.location, location]) for (const name of ['messages.json', 'workspace.json']) utimesSync(join(at, name), now, now)
    f.clockState.offset = 2 * DAY
    const report = await f.service.run('schedule')
    expect(existsSync(join(worktree, 'node_modules'))).toBe(!trimmed)
    expect(existsSync(join(f.worktree, 'node_modules'))).toBe(true)
    expect(report.items.filter((entry) => entry.rule === 'worktree-trim').map((entry) => [entry.threadId, entry.outcome])).toEqual(trimmed ? [['sub', 'removed']] : [])
  }, 60_000)
})
