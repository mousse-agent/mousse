/**
 * Issue #469: a remote subagent's task in the Run Engine. Its child run here is a stand-in with no
 * `turn.start`: a `remote_subagents` row binds it to the run on another computer, a restart leaves it
 * alone, and its terminal write publishes to the parent exactly as a local child run's does.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import type { RemoteDelegationTarget } from '../../src/mms/run/RunEngine'
import { RemoteSubagentRecords } from '../../src/mms/run/delegation/remoteSubagents'
import type { RunStore } from '../../src/mms/run/RunStore'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const REMOTE: RemoteDelegationTarget = {
  node: 'node-mac',
  prompt: 'Run the macOS tests',
  permissionMode: 'accept_edits',
  worktree: true,
  projectId: 'far-project',
  instanceId: null,
  model: null,
  deadlineAt: null
}

describe('remote subagent tasks in the engine (issue #469)', () => {
  let f: DelegationFixture
  afterEach(() => f?.dispose())

  it('a remote task commits a stand-in run with its binding and no turn.start', async () => {
    f = delegationFixture()
    f.engine.reconcileOnBoot()
    const parent = await f.runningRun('parent')
    const accepted = await f.delegate(parent.runId, 'call-1', { remote: REMOTE, title: 'Mac tester' })
    expect(f.engine.getRun(accepted.childRunId)).toMatchObject({ status: 'queued', source: 'delegation' })
    expect(f.outbox.listForRun(accepted.childRunId)).toEqual([])
    expect(f.engine.remoteSubagents.get(accepted.delegationId)).toMatchObject({
      childRunId: accepted.childRunId,
      node: 'node-mac',
      state: 'starting',
      permissionMode: 'accept_edits',
      worktree: true,
      projectId: 'far-project',
      remoteThreadId: null
    })
    // A retry replays the first task and binds nothing new.
    expect(await f.delegate(parent.runId, 'call-1', { remote: REMOTE, title: 'Mac tester' })).toMatchObject({ delegationId: accepted.delegationId, replayed: true })
    expect(f.engine.remoteSubagents.listForChildThread(accepted.childThreadId)).toHaveLength(1)
  })

  it('a restart leaves the stand-in waiting: its run goes on on the other computer', async () => {
    f = delegationFixture()
    const home = f.profileHome
    f.engine.reconcileOnBoot()
    const parent = await f.runningRun('parent')
    const remote = await f.delegate(parent.runId, 'call-remote', { remote: REMOTE })
    const local = await f.delegate(parent.runId, 'call-local')
    f.dispose(true)

    f = delegationFixture({ profileHome: home, pid: 2 })
    const boot = f.engine.reconcileOnBoot()
    // The local child whose turn.start died publishes its failure; the remote one is still running.
    expect(boot.orphanedChildren).toEqual([local.childRunId])
    expect(f.engine.getRun(remote.childRunId)!.status).toBe('queued')
    expect(f.engine.delegations.get(remote.delegationId)!.status).toBe('running')
    // The reconciler does not restart or cancel a queued run that never had a turn.start.
    f.reconciler.runOnce()
    expect(f.engine.getRun(remote.childRunId)!.status).toBe('queued')
  })

  it('a follow-up is a task of its own on the same far thread, replayed by its request id', async () => {
    f = delegationFixture()
    f.engine.reconcileOnBoot()
    const parent = await f.runningRun('parent')
    const first = await f.delegate(parent.runId, 'call-1', { remote: REMOTE, title: 'Mac tester' })
    f.engine.remoteSubagents.update(first.delegationId, { remoteThreadId: 'far-thread', remoteRunId: 'far-run-1', state: 'running' })
    await f.engine.settleRemoteRun(first.childRunId, 'completed', undefined, 'First answer')
    f.engine.remoteSubagents.update(first.delegationId, { state: 'done' })
    const request = {
      childThreadId: first.childThreadId,
      clientRequestId: `followup:${parent.runId}:call-2`,
      delegation: { parentThreadId: 'parent', parentRunId: parent.runId, prompt: 'Now the iOS tests', wake: 'always' as const, workspace: 'isolated' as const },
      remote: { ...REMOTE, prompt: 'Now the iOS tests', remoteThreadId: 'far-thread' }
    }
    const next = await f.engine.requestRemoteFollowUp(request)
    expect(next.replayed).toBe(false)
    expect(next.delegationId).not.toBe(first.delegationId)
    expect(f.engine.getRun(next.childRunId)).toMatchObject({ status: 'queued', threadId: first.childThreadId })
    expect(f.engine.remoteSubagents.get(next.delegationId)).toMatchObject({ remoteThreadId: 'far-thread', remoteRunId: null, state: 'starting' })
    expect(await f.engine.requestRemoteFollowUp(request)).toMatchObject({ delegationId: next.delegationId, replayed: true })
    expect(f.engine.remoteSubagents.listForChildThread(first.childThreadId)).toHaveLength(2)
  })

  // A stand-in has no turn of its own: whatever reaches it must not start one, end its task or answer for it.
  describe('nothing but its computer\'s run speaks for a remote task', () => {
    const working = async () => {
      f = delegationFixture()
      f.engine.reconcileOnBoot()
      const parent = await f.runningRun('parent')
      const task = await f.delegate(parent.runId, 'call-1', { remote: REMOTE, title: 'Mac tester' })
      f.engine.remoteSubagents.update(task.delegationId, { remoteThreadId: 'far-thread', remoteRunId: 'far-run-1', state: 'running' })
      return { parent, task }
    }
    /** A turn a stand-in got before it could not: run by an older version, it is in the store. */
    const strayTurn = (threadId: string) => {
      const run = f.store.createRun({ starter: 'local', threadId, source: 'wake', clientRequestId: 'wake:stray' })
      f.engine.markStarting(run.runId)
      return f.engine.markRunning(run.runId)
    }

    it('a note left on its stand-in starts no turn there', async () => {
      const { task } = await working()
      postNote(f.engine, 'note-1', { kind: 'agent_note', senderThreadId: 'parent', senderRunId: 'r', senderTitle: null, senderAccess: 'agent', from: 'parent', text: 'use v2', attention: 'needed' }, task.childThreadId, 'local')
      f.reconciler.runOnce()
      expect(f.store.listRuns(task.childThreadId).map((run) => run.runId)).toEqual([task.childRunId])
      // Nor does it hold the task's result back.
      await f.engine.settleRemoteRun(task.childRunId, 'completed', undefined, 'All 40 tests pass.')
      expect(f.engine.delegations.get(task.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'All 40 tests pass.' } })
    })

    it('a Stop of another turn on its stand-in leaves the task running; one of the subagent still ends it', async () => {
      const { task } = await working()
      const stray = strayTurn(task.childThreadId)
      expect(f.engine.stopSubtree({ threadId: task.childThreadId, runId: stray.runId, reason: 'agent' })).toMatchObject({ status: 'stopped', delegations: [], cancelledRuns: [], activeRuns: [{ runId: stray.runId }] })
      expect(f.engine.getRun(task.childRunId)!.status).toBe('queued')
      expect(f.engine.delegations.get(task.delegationId)!.status).toBe('running')
      expect(f.engine.stopSubtree({ threadId: task.childThreadId, reason: 'agent' })).toMatchObject({ status: 'stopped', delegations: [task.delegationId] })
      expect(f.engine.getRun(task.childRunId)!.status).toBe('cancelled')
    })

    it('its result is what that computer sent, never the words of another turn on its stand-in', async () => {
      const { task } = await working()
      const stray = strayTurn(task.childThreadId)
      f.engine.markTerminal(stray.runId, 'completed', undefined, 'I have no such file here.')
      await f.engine.settleRemoteRun(task.childRunId, 'completed', undefined, 'All 40 tests pass.')
      expect(f.engine.delegations.get(task.delegationId)).toMatchObject({ status: 'result_available', result: { runId: task.childRunId, text: 'All 40 tests pass.' } })
    })
  })
})

// A read-only task on another computer is stored as such (version 33, `read_only`). One an older version started
// through Plan mode was never held read-only there, so it reads as such and is never started or continued again.
describe('a read-only remote task, and one from before', () => {
  it('reads an older Plan-mode task as the older kind, and a new read-only task as held read-only', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-remote-read-only-'))
    const db = new ProfileDatabase({ profileHome: home })
    try {
      db.migrate(RUN_MIGRATIONS.filter((migration) => migration.version <= 32))
      const insert = db.database.prepare(
        `INSERT INTO remote_subagents(delegation_id, child_thread_id, child_run_id, node, prompt, permission_mode, chat_mode, worktree, state, created_at, updated_at)
         VALUES(?, 'child', ?, 'node-mac', 'p', 'ask', ?, 0, 'done', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`
      )
      insert.run('old-plan', 'run-old-plan', 'plan')
      insert.run('old-agent', 'run-old-agent', 'agent')
      db.migrate(RUN_MIGRATIONS)
      const records = new RemoteSubagentRecords({ db } as unknown as RunStore)
      expect(records.get('old-plan')).toMatchObject({ readOnly: false, legacyReadOnly: true })
      expect(records.get('old-agent')).toMatchObject({ readOnly: false, legacyReadOnly: false })
      records.create({ delegationId: 'new', childThreadId: 'child-2', childRunId: 'run-new', ...REMOTE, worktree: false, readOnly: true })
      expect(records.get('new')).toMatchObject({ readOnly: true, legacyReadOnly: false, worktree: false })
      records.create({ delegationId: 'new-agent', childThreadId: 'child-3', childRunId: 'run-new-agent', ...REMOTE })
      expect(records.get('new-agent')).toMatchObject({ readOnly: false, legacyReadOnly: false })
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})