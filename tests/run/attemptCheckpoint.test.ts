import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunStore } from '../../src/mms/run/RunStore'
import { RunEngine } from '../../src/mms/run/RunEngine'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeEngine() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-attempt-checkpoint-'))
  roots.push(home)
  const db = new ProfileDatabase({ profileHome: home })
  const store = new RunStore(db)
  const engine = new RunEngine({ store, heartbeatMs: 100 })
  return { home, db, store, engine }
}

function startRun(engine: RunEngine, threadId: string, clientRequestId: string) {
  const created = engine.store.createRun({ starter: 'local', threadId, source: 'gui', clientRequestId })
  engine.markStarting(created.runId)
  const running = engine.markRunning(created.runId)
  return running
}

describe('attempt-checkpoint publication and compaction', () => {
  it('publishes and reads latestCheckpoint across completed and interrupted runs', () => {
    const { engine, db } = makeEngine()
    try {
      const r1 = startRun(engine, 't1', 'c1')
      engine.publishCheckpoint({
        runId: r1.runId,
        attemptId: r1.activeAttemptId!,
        expectedEpoch: r1.epoch,
        checkpoint: {
          provider: 'claude-subscription',
          instanceId: 'claude',
          sessionId: 'sess-1',
          model: 'opus',
          headEntryId: 'msg-2',
          runtimeKey: 'cred:a|cwd:/repo',
          nativeCutId: 'uuid-2',
          preambleHash: 'h1'
        }
      })
      engine.markTerminal(r1.runId, 'completed')

      const clean = engine.latestCheckpoint('t1', 'claude')
      expect(clean).toMatchObject({
        runId: r1.runId,
        runStatus: 'completed',
        providerRef: {
          sessionId: 'sess-1',
          headEntryId: 'msg-2',
          runtimeKey: 'cred:a|cwd:/repo',
          nativeCutId: 'uuid-2',
          preambleHash: 'h1'
        }
      })

      const r2 = startRun(engine, 't1', 'c2')
      engine.publishCheckpoint({
        runId: r2.runId,
        attemptId: r2.activeAttemptId!,
        expectedEpoch: r2.epoch,
        checkpoint: {
          provider: 'claude-subscription',
          instanceId: 'claude',
          sessionId: 'sess-1',
          headEntryId: 'msg-3',
          runtimeKey: 'cred:a|cwd:/repo'
        }
      })
      engine.markTerminal(r2.runId, 'interrupted', { interruptedBy: 'user' })

      const interrupted = engine.latestCheckpoint('t1', 'claude')
      expect(interrupted?.runStatus).toBe('interrupted')
      expect(interrupted?.providerRef.headEntryId).toBe('msg-3')
    } finally {
      db.close()
    }
  })

  it('rejects late checkpoint publication after Stop or epoch mismatch', () => {
    const { engine, db } = makeEngine()
    try {
      const r1 = startRun(engine, 't1', 'c1')
      engine.publishCheckpoint({
        runId: r1.runId,
        attemptId: r1.activeAttemptId!,
        expectedEpoch: r1.epoch,
        checkpoint: { provider: 'claude-subscription', instanceId: 'claude', sessionId: 'sess-1', headEntryId: 'msg-1', runtimeKey: 'k1' }
      })
      engine.markTerminal(r1.runId, 'interrupted', { interruptedBy: 'user' })

      expect(() => engine.publishCheckpoint({
        runId: r1.runId,
        attemptId: r1.activeAttemptId!,
        expectedEpoch: r1.epoch,
        checkpoint: { provider: 'claude-subscription', instanceId: 'claude', sessionId: 'sess-late', headEntryId: 'msg-2', runtimeKey: 'k1' }
      })).toThrow(/closed|stale/)

      expect(engine.latestCheckpoint('t1', 'claude')?.providerRef.sessionId).toBe('sess-1')
    } finally {
      db.close()
    }
  })

  it('publishes replacement sessionId atomically on compaction and rejects replacement if stopped mid-compaction', async () => {
    const { engine, db } = makeEngine()
    try {
      const r1 = startRun(engine, 't1', 'c1')
      engine.publishCheckpoint({
        runId: r1.runId,
        attemptId: r1.activeAttemptId!,
        expectedEpoch: r1.epoch,
        checkpoint: { provider: 'claude-subscription', instanceId: 'claude', sessionId: 'sess-1', headEntryId: 'msg-10', runtimeKey: 'k1', preambleHash: 'p1' }
      })
      engine.markTerminal(r1.runId, 'completed')

      // Compaction returns a replacement session ID (Claude scenario); headEntryId & runtimeKey are preserved.
      const compacted = await engine.runCompaction(
        { starter: 'local', threadId: 't1', instanceId: 'claude', clientRequestId: 'compact-1' },
        async ({ prior }) => {
          expect(prior?.sessionId).toBe('sess-1')
          return { provider: 'claude-subscription', instanceId: 'claude', sessionId: 'sess-2' }
        }
      )
      expect(compacted.status).toBe('compacted')
      expect(compacted.checkpoint).toMatchObject({
        sessionId: 'sess-2',
        headEntryId: 'msg-10',
        runtimeKey: 'k1',
        preambleHash: 'p1'
      })
      expect(engine.latestCheckpoint('t1', 'claude')?.providerRef.sessionId).toBe('sess-2')

      // Compaction interrupted in SQLite before returning a replacement session ID: late result is rejected!
      const stopped = await engine.runCompaction(
        { starter: 'local', threadId: 't1', instanceId: 'claude', clientRequestId: 'compact-2' },
        async ({ run }) => {
          // Simulate concurrent Stop ending the compact run in SQLite while provider finishes.
          engine.markTerminal(run.runId, 'interrupted', { interruptedBy: 'user' })
          return { provider: 'claude-subscription', instanceId: 'claude', sessionId: 'sess-obsolete' }
        }
      )
      expect(stopped.status).toBe('stopped')
      expect(stopped.checkpoint).toBeNull()
      expect(engine.latestCheckpoint('t1', 'claude')?.providerRef.sessionId).toBe('sess-2')

      // Returning null leaves checkpoint unchanged.
      const unchanged = await engine.runCompaction(
        { starter: 'local', threadId: 't1', instanceId: 'claude', clientRequestId: 'compact-3' },
        async () => null
      )
      expect(unchanged.status).toBe('unchanged')
      expect(engine.latestCheckpoint('t1', 'claude')?.providerRef.sessionId).toBe('sess-2')
    } finally {
      db.close()
    }
  })
})

describe('multi-transfer admission, join immunity, and crash recovery', () => {
  it('claims all pending merge-backs on submit only, ignores join/continue, and releases claims on failure or boot', () => {
    const { engine, db } = makeEngine()
    try {
      const tA = engine.transfers.create({
        type: 'merge_back',
        sourceThreadId: 'fork-a',
        targetThreadId: 'parent',
        sourceRunOrdinal: 2,
        payload: { forkThreadId: 'fork-a', fromOrdinal: 1, toOrdinal: 2 }
      })
      const tB = engine.transfers.create({
        type: 'merge_back',
        sourceThreadId: 'fork-b',
        targetThreadId: 'parent',
        sourceRunOrdinal: 3,
        payload: { forkThreadId: 'fork-b', fromOrdinal: 1, toOrdinal: 3 }
      })

      expect(engine.pendingMergeBacks('parent').map((t) => t.transferId)).toEqual([tA.transferId, tB.transferId])

      // Autonomous join wake must NOT claim or consume pending merge-backs.
      const joinRun = startRun(engine, 'parent', 'join-1')
      expect(engine.claimPendingTransfers({ threadId: 'parent', attemptId: joinRun.activeAttemptId!, mode: 'join' })).toEqual([])
      expect(engine.claimPendingTransfers({ threadId: 'parent', attemptId: joinRun.activeAttemptId!, mode: 'continue' })).toEqual([])
      engine.markTerminal(joinRun.runId, 'completed')
      expect(engine.pendingMergeBacks('parent')).toHaveLength(2)

      // Failed submit claims both, then releases both automatically on terminal failure.
      const failedRun = startRun(engine, 'parent', 'submit-fail')
      const failedClaimed = engine.claimPendingTransfers({ threadId: 'parent', attemptId: failedRun.activeAttemptId!, mode: 'submit' })
      expect(failedClaimed.map((t) => t.transferId)).toEqual([tA.transferId, tB.transferId])
      engine.markTerminal(failedRun.runId, 'failed', { error: 'boom' })
      expect(engine.pendingMergeBacks('parent').every((t) => t.payload.claimedByAttemptId === undefined)).toBe(true)

      // Crash recovery (reconcileOnBoot) also releases stranded claims.
      const crashedRun = startRun(engine, 'parent', 'submit-crash')
      engine.claimPendingTransfers({ threadId: 'parent', attemptId: crashedRun.activeAttemptId!, mode: 'submit' })
      engine.reconcileOnBoot()
      expect(engine.pendingMergeBacks('parent').every((t) => t.payload.claimedByAttemptId === undefined)).toBe(true)

      // Successful submit claims BOTH and acknowledges BOTH atomically inside publishCheckpoint.
      const okRun = startRun(engine, 'parent', 'submit-ok')
      const claimed = engine.claimPendingTransfers({ threadId: 'parent', attemptId: okRun.activeAttemptId!, mode: 'submit' })
      expect(claimed.map((t) => t.transferId)).toEqual([tA.transferId, tB.transferId])
      engine.publishCheckpoint({
        runId: okRun.runId,
        attemptId: okRun.activeAttemptId!,
        expectedEpoch: okRun.epoch,
        checkpoint: { provider: 'claude-subscription', instanceId: 'claude', sessionId: 'sess-p', headEntryId: 'msg-p' },
        consumeTransferIds: claimed.map((t) => t.transferId)
      })
      engine.markTerminal(okRun.runId, 'completed')

      expect(engine.pendingMergeBacks('parent')).toEqual([])
      expect(engine.transfers.get(tA.transferId)?.status).toBe('consumed')
      expect(engine.transfers.get(tB.transferId)?.status).toBe('consumed')
    } finally {
      db.close()
    }
  })
})
