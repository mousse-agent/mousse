import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { describeRecovery, liveCheckpointTest } from '../src/mms/workspace/workspaceRecovery'
import { getExecutionLeasePath, releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { ManagedConflictService } from '../src/mms/actions/ManagedConflictService'
import { abortKeptNotice, keptCopyRestoreCommand } from '../src/mms/actions/keptCopies'
import { threadPreservedIndex } from '../src/mms/actions/preservedFiles'
import { tryGit } from '../src/mms/actions/git'
import { mergeIdentityAsync } from '../src/mms/actions/leftMerge'
import { readFileSync, rmSync } from 'node:fs'
import { cancelPendingIntegrations } from '../src/mms/agents/ChildAgentIntegrationService'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { git } from './fixtures/gitFoundation'

/** A repository with one commit, a thread directory, and an own Mousse home for the worktree. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mousse-recovery-test-'))
  const repo = join(root, 'primary')
  const home = join(root, 'home')
  const thread = join(root, 'thread')
  for (const dir of [repo, home, thread]) mkdirSync(dir)
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.name', 'Recovery Test')
  git(repo, 'config', 'user.email', 'recovery@example.test')
  git(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'value.txt'), 'base\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  const baseSha = git(repo, 'rev-parse', 'HEAD')
  const previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  return {
    root, repo, thread, baseSha,
    commit(cwd: string, value: string, path = 'value.txt') {
      writeFileSync(join(cwd, path), value)
      git(cwd, 'add', '--', path)
      git(cwd, 'commit', '-qm', 'fixture change')
      return git(cwd, 'rev-parse', 'HEAD')
    },
    dispose() {
      if (previousHome === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = previousHome
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
}

let f: ReturnType<typeof fixture>
beforeEach(() => { f = fixture() })
afterEach(() => f.dispose())

const status = async (threadDirectory = f.thread) => describeRecovery(threadDirectory, await new ThreadWorkspaceManager(threadDirectory).verify())
const mergeHead = (cwd: string) => tryGit(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'])

/** A real `git merge` an older version started in `cwd`, stopped on a conflict: its HEAD before, and what it merges. */
function stoppedMerge(cwd: string, side: string) {
  const back = git(cwd, 'branch', '--show-current')
  git(cwd, 'switch', '-q', '-c', side); f.commit(cwd, `${side}\n`)
  const theirs = git(cwd, 'rev-parse', 'HEAD')
  git(cwd, 'switch', '-q', back); f.commit(cwd, `ours ${side}\n`)
  const before = git(cwd, 'rev-parse', 'HEAD')
  expect(() => git(cwd, 'merge', '-q', '--no-edit', side)).toThrow()
  expect(mergeHead(cwd).stdout).toBe(theirs)
  return { before, theirs }
}

/** The record an upgrade leaves for a subagent merge an older version stopped in the worktree. */
async function leftIntegration(threadDirectory: string, cwd: string) {
  const { before, theirs } = stoppedMerge(cwd, 'old-worker')
  const journal = new ThreadJournal(threadDirectory)
  journal.append({ operationId: 'old', operationType: 'child-integration', state: 'prepared', expectedPreState: { preMergeSha: before, workerHeadSha: theirs }, details: { request: { agentId: 'worker', operationId: 'old', expectedWorkerHead: theirs, threadWorkspace: cwd } } })
  journal.append({ operationId: 'old', operationType: 'child-integration', state: 'recovery_required', details: { preMergeSha: before, workerHeadSha: theirs } })
  expect(await cancelPendingIntegrations(threadDirectory, cwd)).toEqual([expect.objectContaining({ operationId: 'old', mergeInProgress: cwd })])
  return { before }
}

describe('what a thread is waiting on', () => {
  it('pauses the thread for an operation that is waiting, with what Git said and not the command line', async () => {
    await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    new ThreadJournal(f.thread).append({
      operationId: 'undo-1', operationType: 'undo', state: 'recovery_required',
      details: { error: "Error: Command failed: git -c core.fsmonitor=false -c core.hooksPath=/dev/null read-tree -u\nerror: Entry 'value.txt' not uptodate. Cannot merge.\n" }
    })
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('recovery_required')
    expect(await status()).toEqual({ kind: 'paused', reason: "error: Entry 'value.txt' not uptodate. Cannot merge.", operationId: 'undo-1', operationType: 'undo' })
  })

  it('pauses nothing when Git cannot read a worktree that no operation of Mousse\'s own left so: its turns run in the project folder', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    rmSync(join(workspace.worktreePath, '.git'))
    writeFileSync(join(workspace.worktreePath, '.git'), 'gitdir: /nowhere\n')
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('recovery_required')
    expect(await status()).toBeUndefined()
  })

  it('reports a merge an earlier version left in the worktree, without pausing the thread, until it is aborted', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    const { before } = await leftIntegration(f.thread, workspace.worktreePath)
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    expect(await status()).toEqual({
      kind: 'merge',
      reason: `A merge from an earlier version of Mousse is still in progress in ${workspace.worktreePath}. Abort it, or finish it with Git.`,
      folder: workspace.worktreePath, operationId: 'old', operationType: 'child-integration'
    })
    await new ManagedConflictService(f.thread).abort(workspace.worktreePath, 'old')
    expect(mergeHead(workspace.worktreePath).ok).toBe(false)
    expect(git(workspace.worktreePath, 'rev-parse', 'HEAD')).toBe(before)
    expect(await status()).toBeUndefined()
  })

  it('stops reporting that merge once it is finished with Git, and never reports a merge someone else started', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    const cwd = workspace.worktreePath
    await leftIntegration(f.thread, cwd)
    git(cwd, 'merge', '--abort')
    expect(await status()).toBeUndefined()
    // A merge the agent starts later in the same folder is the agent's, not the one recorded.
    stoppedMerge(cwd, 'agent-side')
    expect(await status()).toBeUndefined()
  })

  it('never offers a merge started again by hand, even of the same commit at the same HEAD, and Abort leaves its edits alone', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    const cwd = workspace.worktreePath
    const { before } = await leftIntegration(f.thread, cwd)
    expect(await status()).toMatchObject({ kind: 'merge' })
    // The person aborts the old merge, starts the same merge again at the same HEAD, and resolves part of it.
    git(cwd, 'merge', '--abort')
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before)
    expect(() => git(cwd, 'merge', '-q', '--no-edit', 'old-worker')).toThrow()
    writeFileSync(join(cwd, 'value.txt'), 'resolved by hand\n')
    expect(await status()).toBeUndefined()
    // Abort through any path refuses, clears the record and leaves the merge and the edit as they are.
    await expect(new ManagedConflictService(f.thread).abort(cwd, 'old')).rejects.toThrow(/not the one an earlier version left/)
    expect(readFileSync(join(cwd, 'value.txt'), 'utf8')).toBe('resolved by hand\n')
    expect(mergeHead(cwd).ok).toBe(true)
    expect(new ThreadJournal(f.thread).latestByOperation().get('old')).toMatchObject({ state: 'cancelled', details: { mergeNoLongerRecorded: true } })
    expect(await status()).toBeUndefined()
  })

  it('keeps what the abort writes over, edits in conflicted files included, as a copy of the thread’s, before aborting the recorded merge', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    const cwd = workspace.worktreePath
    await leftIntegration(f.thread, cwd)
    // Editing a conflicted file and adding a new one does not make it another merge, but Abort must not lose them.
    writeFileSync(join(cwd, 'value.txt'), 'half resolved\r\n')
    writeFileSync(join(cwd, 'notes.txt'), 'notes\n')
    expect(await status()).toMatchObject({ kind: 'merge', operationId: 'old' })
    const { preservedRef, kept } = await new ManagedConflictService(f.thread).abort(cwd, 'old')
    expect(preservedRef).toMatch(/^refs\/mousse\/preserved\/[0-9a-f-]{36}-[0-9a-f]{12}$/)
    expect(threadPreservedIndex(f.thread).owns(preservedRef)).toBe(true)
    expect([...new ThreadJournal(f.thread).latestByOperation().values()].find((entry) => entry.operationType === 'git-abort')).toMatchObject({ state: 'completed', details: { ref: preservedRef } })
    expect(mergeHead(cwd).ok).toBe(false)
    // The edit comes back byte for byte with the command the notice shows; the new file was never touched.
    expect(abortKeptNotice('merge', kept, 'posix')).toContain(`${keptCopyRestoreCommand(preservedRef, 'value.txt', 'posix')}`)
    execFileSync('sh', ['-c', keptCopyRestoreCommand(preservedRef, 'value.txt', 'posix')], { cwd: kept.top })
    expect(readFileSync(join(cwd, 'value.txt')).equals(Buffer.from('half resolved\r\n'))).toBe(true)
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('notes\n')
    expect(new ThreadJournal(f.thread).latestByOperation().get('old')).toMatchObject({ details: { conflictAborted: true, preservedRef } })
  })

  it('never offers a left merge whose record does not say which merge it was', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    const cwd = workspace.worktreePath
    const { theirs } = stoppedMerge(cwd, 'unrecorded')
    new ThreadJournal(f.thread).append({ operationId: 'older', operationType: 'child-integration', state: 'cancelled', details: { mergeInProgress: cwd, workerHeadSha: theirs } })
    expect(await status()).toBeUndefined()
  })

  it('never offers a left merge that Abort would refuse, such as one recorded without the HEAD it started from', async () => {
    const workspace = await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    const cwd = workspace.worktreePath
    const { theirs } = stoppedMerge(cwd, 'no-base')
    new ThreadJournal(f.thread).append({ operationId: 'no-base', operationType: 'child-integration', state: 'cancelled', details: { mergeInProgress: cwd, mergeIdentity: (await mergeIdentityAsync(cwd)), workerHeadSha: theirs } })
    expect(await status()).toBeUndefined()
    await expect(new ManagedConflictService(f.thread).abort(cwd, 'no-base')).rejects.toThrow('Conflict HEAD changed outside the selected operation.')
    expect(mergeHead(cwd).ok).toBe(true)
  })

  describe('a turn still recording its end-of-turn checkpoint', () => {
    /** What `workspace.getStatus` reads: verify and describe, both told which records a live writer is finishing. */
    const liveStatus = async () => {
      const inFlight = liveCheckpointTest(f.thread)
      return describeRecovery(f.thread, await new ThreadWorkspaceManager(f.thread).verify(undefined, { inFlight }), { inFlight })
    }
    const checkpointing = (state: 'prepared' | 'git_applied' | 'recovery_required', operationType = 'action-checkpoint') =>
      new ThreadJournal(f.thread).append({ operationId: 'turn-end', operationType, state, ...(state === 'recovery_required' ? { details: { error: 'Error: snapshot failed' } } : {}) })

    it('is not a pause while its turn holds the thread lease, in either in-flight state', async () => {
      await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
      const lease = tryAcquireExecutionLease(f.thread, { source: 'test-turn' })!
      try {
        checkpointing('prepared')
        expect(await liveStatus()).toBeUndefined()
        expect((await new ThreadWorkspaceManager(f.thread).verify(undefined, { inFlight: liveCheckpointTest(f.thread) })).lifecycle).toBe('ready')
        checkpointing('git_applied', 'change-checkpoint')
        expect(await liveStatus()).toBeUndefined()
        // Turn admission and recovery never pass the test: for them it is still waiting.
        expect(new ThreadWorkspaceManager(f.thread).hasPendingOperation()).toBe(true)
        expect(await status()).toMatchObject({ kind: 'paused', operationId: 'turn-end' })
      } finally {
        releaseExecutionLeaseHandle(lease)
      }
      // The lease is free and the record never finished: a leftover.
      expect(await liveStatus()).toEqual({ kind: 'paused', reason: 'The change-checkpoint operation did not finish.', operationId: 'turn-end', operationType: 'change-checkpoint' })
    })

    it('is a pause when the lease was left by an earlier instance of the daemon (a crash or a restart)', async () => {
      await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
      const at = new Date().toISOString()
      writeFileSync(getExecutionLeasePath(f.thread), JSON.stringify({ pid: process.pid, token: 'before-restart', processInstanceId: 'an-earlier-instance', acquiredAt: at, heartbeatAt: at }))
      checkpointing('prepared')
      expect(await liveStatus()).toEqual({ kind: 'paused', reason: 'The action-checkpoint operation did not finish.', operationId: 'turn-end', operationType: 'action-checkpoint' })
    })

    it('is a pause when it failed, even while the lease is held', async () => {
      await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
      const lease = tryAcquireExecutionLease(f.thread, { source: 'test-turn' })!
      try {
        checkpointing('prepared')
        checkpointing('recovery_required')
        expect(await liveStatus()).toEqual({ kind: 'paused', reason: 'snapshot failed', operationId: 'turn-end', operationType: 'action-checkpoint' })
      } finally {
        releaseExecutionLeaseHandle(lease)
      }
    })

    it('never hides another operation that waits, while the lease is held', async () => {
      await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
      const lease = tryAcquireExecutionLease(f.thread, { source: 'test-turn' })!
      try {
        new ThreadJournal(f.thread).append({ operationId: 'revert-1', operationType: 'code-revert', state: 'prepared' })
        expect(await liveStatus()).toMatchObject({ kind: 'paused', operationId: 'revert-1' })
      } finally {
        releaseExecutionLeaseHandle(lease)
      }
    })
  })

  it('reports a Publish that did not finish, without pausing the thread', async () => {
    await new ThreadWorkspaceManager(f.thread).provision('task', 'main', f.repo)
    new ThreadJournal(f.thread).append({ operationId: 'publish-1', operationType: 'publish', state: 'prepared' })
    expect((await new ThreadWorkspaceManager(f.thread).verify()).lifecycle).toBe('ready')
    expect(await status()).toEqual({ kind: 'publish', reason: 'A Publish did not finish.', operationId: 'publish-1', operationType: 'publish' })
  })
})
