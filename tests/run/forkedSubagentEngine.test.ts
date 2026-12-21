/**
 * Issue #3456 in the run engine: a forked subagent a person starts (`origin: 'direct'`) runs on its own, and a
 * subagent's takeaway waits for its parent's next sent message without closing the parent's queue.
 *
 * Inputs: who started the fork (a person, an agent); the parent's fork run (finished, stopped by a person, running);
 * whether the parent is itself a subagent; the turn that meets a takeaway (sent, continued, a wake); a takeaway
 * replaced, removed before, while, or after a turn takes it; a turn that took it stopped or failed; a takeaway from a
 * thread that is not a subagent.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { DIRECT_FORK_DELEGATION_PREFIX, subagentForkOf } from '../../src/mms/run/delegation/forkedSubagent'
import { buildSubagentView } from '../../src/mms/run/delegation/subagentView'
import { transferModeOf } from '../../src/mms/run/delegation/sources'
import type { DelegationFork } from '../../src/mms/run/RunEngine'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const fork = (sourceRunId: string, sourceRunOrdinal: number, origin: 'direct' | 'agent' = 'direct'): DelegationFork => ({
  origin,
  sourceThreadId: 'parent',
  sourceRunId,
  sourceRunOrdinal,
  headEntryId: 'm-head',
  instanceId: 'pi:openai',
  model: 'gpt-x',
  readOnly: true,
  forkedAt: '2026-12-01T00:00:00.000Z'
})

describe('forked subagents in the run engine (issue #3456)', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  /** A finished parent run, as a person's review forks after it. */
  const finishedParent = async (fx: DelegationFixture, threadId = 'parent') => {
    const run = await fx.runningRun(threadId)
    return fx.finish(run.runId, 'parent answer')
  }

  it('a person\'s review starts after a finished run: no parent turn, a fork transfer into the child, pinned model', async () => {
    f = delegationFixture()
    const parent = await finishedParent(f)
    const runsBefore = f.engine.listRuns('parent').length
    const accepted = await f.engine.requestDelegation({
      parentThreadId: 'parent', parentRunId: parent.runId, clientRequestId: 'fork-1', prompt: 'Review this', instanceId: 'pi:openai', model: 'gpt-x',
      workspace: 'shared', readOnly: true, wake: 'always', fork: fork(parent.runId, parent.ordinal)
    })
    expect(accepted.delegationId.startsWith(DIRECT_FORK_DELEGATION_PREFIX)).toBe(true)
    expect(f.engine.listRuns('parent')).toHaveLength(runsBefore)
    expect(f.engine.delegations.get(accepted.delegationId)).toMatchObject({ provider: 'pi:openai', model: 'gpt-x', parentRunId: parent.runId })
    const [transfer] = f.engine.transfers.listPending(accepted.childThreadId, 'fork')
    expect(subagentForkOf(transfer!)).toMatchObject({ origin: 'direct', headEntryId: 'm-head', delegationId: accepted.delegationId, instanceId: 'pi:openai', model: 'gpt-x' })
    // The child's own first turn claims it, as a fork's first message does.
    expect(f.engine.claimPendingTransfers({ threadId: accepted.childThreadId, attemptId: 'a-child', mode: 'submit' }).map((entry) => entry.transferId)).toEqual([transfer!.transferId])
  })

  it('a fork after a run a person stopped is allowed; after a running run it is refused and nothing is created', async () => {
    f = delegationFixture()
    const stopped = await f.runningRun('parent')
    f.engine.markTerminal(stopped.runId, 'interrupted', { interruptedBy: 'user' })
    await expect(f.engine.requestDelegation({
      parentThreadId: 'parent', parentRunId: stopped.runId, clientRequestId: 'fork-ok', prompt: 'Review', workspace: 'shared', wake: 'always', fork: fork(stopped.runId, stopped.ordinal)
    })).resolves.toMatchObject({ replayed: false })
    const running = await f.runningRun('parent')
    await expect(f.engine.requestDelegation({
      parentThreadId: 'parent', parentRunId: running.runId, clientRequestId: 'fork-running', prompt: 'Review', workspace: 'shared', wake: 'always', fork: fork(running.runId, running.ordinal)
    })).rejects.toMatchObject({ reason: 'run_not_forkable' })
    expect(f.store.getReceipt('fork-running')).toBeNull()
    expect(f.engine.delegations.listForParentThread('parent')).toHaveLength(1)
  })

  it('a person\'s review never reaches, wakes or holds its parent; an agent\'s fork reports as every subagent does', async () => {
    for (const origin of ['direct', 'agent'] as const) {
      f = delegationFixture()
      // The parent is itself a subagent of `root`, so a hold would keep its own task from publishing.
      const root = await f.runningRun('root')
      const parentTask = await f.delegate(root.runId, 'call-parent')
      f.engine.markStarting(parentTask.childRunId)
      const parentRun = f.engine.markRunning(parentTask.childRunId)
      const review = await f.engine.requestDelegation({
        parentThreadId: parentTask.childThreadId,
        parentRunId: origin === 'direct' ? parentTask.childRunId : parentRun.runId,
        clientRequestId: `fork-${origin}`, prompt: 'Review', workspace: 'shared', wake: 'always',
        fork: { ...fork(parentTask.childRunId, parentRun.ordinal, origin), sourceThreadId: parentTask.childThreadId }
      }).catch((error: unknown) => error)
      if (origin === 'direct') {
        // A direct fork needs a finished run. The parent's run ends while its own agent subagent still works, so its
        // task to root is held; then a person forks a review after that run.
        expect(review).toMatchObject({ reason: 'run_not_forkable' })
        const helper = await f.delegate(parentTask.childRunId, 'call-helper')
        f.finish(parentTask.childRunId, 'parent result')
        expect(f.engine.delegations.get(parentTask.delegationId)!.status).toBe('running')
        const direct = await f.engine.requestDelegation({
          parentThreadId: parentTask.childThreadId, parentRunId: parentTask.childRunId, clientRequestId: 'fork-direct-2', prompt: 'Review', workspace: 'shared', wake: 'always',
          fork: { ...fork(parentTask.childRunId, parentRun.ordinal), sourceThreadId: parentTask.childThreadId }
        })
        // The helper is stopped: with only the review still running, the parent's task publishes to root.
        await f.engine.cancelDelegation(helper.delegationId)
        expect(f.engine.delegations.get(parentTask.delegationId)!.status).toBe('result_available')
        f.finish(direct.childRunId, 'review text')
        expect(f.engine.delegations.get(direct.delegationId)).toMatchObject({ status: 'acknowledged', result: { runStatus: 'completed', text: 'review text' } })
        expect(f.engine.inbox.listForThread(parentTask.childThreadId)).toEqual([])
        expect(f.reconciler.runOnce().wakes.wakes.filter((runId) => f!.engine.getRun(runId)?.threadId === parentTask.childThreadId)).toEqual([])
      } else {
        const agentFork = review as { childRunId: string; delegationId: string }
        f.finish(agentFork.childRunId, 'review text')
        expect(f.engine.delegations.get(agentFork.delegationId)!.status).toBe('result_available')
        expect(f.engine.inbox.listForThread(parentTask.childThreadId).map((row) => row.kind)).toEqual(['child_result'])
      }
      f.dispose()
      f = undefined
    }
  })

  it('a person\'s follow-up on their review in its side panel is a review task too: it never reaches or holds the parent', async () => {
    f = delegationFixture()
    // The parent is a subagent of `root` whose task is held by a helper of its own, as above.
    const root = await f.runningRun('root')
    const parentTask = await f.delegate(root.runId, 'call-parent')
    f.engine.markStarting(parentTask.childRunId)
    const parentRun = f.engine.markRunning(parentTask.childRunId)
    const helper = await f.delegate(parentTask.childRunId, 'call-helper')
    f.finish(parentTask.childRunId, 'parent result')
    const review = await f.engine.requestDelegation({
      parentThreadId: parentTask.childThreadId, parentRunId: parentTask.childRunId, clientRequestId: 'fork-direct', prompt: 'Review', workspace: 'shared', wake: 'always',
      fork: { ...fork(parentTask.childRunId, parentRun.ordinal), sourceThreadId: parentTask.childThreadId }
    })
    f.finish(review.childRunId, 'first review')
    // The person asks the review more from its side panel.
    const sent = await f.engine.dispatch({ kind: 'send', threadId: review.childThreadId, clientRequestId: 'side-panel-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    const followUp = f.engine.delegations.listForChildThread(review.childThreadId).find((task) => task.childRunId === sent.runId)!
    expect(followUp.delegationId.startsWith(DIRECT_FORK_DELEGATION_PREFIX)).toBe(true)
    await f.engine.cancelDelegation(helper.delegationId)
    expect(f.engine.delegations.get(parentTask.delegationId)!.status).toBe('result_available')
    f.finish(sent.runId, 'second review')
    expect(f.engine.delegations.get(followUp.delegationId)!.status).toBe('acknowledged')
    expect(f.engine.inbox.listForThread(parentTask.childThreadId)).toEqual([])
  })

  it('a takeaway waits for the parent\'s next sent message, leaves its queue open, and is taken once', async () => {
    f = delegationFixture()
    const parent = await finishedParent(f)
    const child = await f.delegate((await f.runningRun('parent')).runId, 'call-1')
    const attached = await f.engine.attachTakeaway({ parentThreadId: 'parent', childThreadId: child.childThreadId, text: 'Use a bounded LRU', model: 'gpt-x', clientRequestId: 'take-1' })
    expect(attached.replayed).toBe(false)
    // Not a merge-back: the parent's queue stays open.
    expect(f.engine.pendingMergeBack('parent')).toBeNull()
    expect(f.engine.pendingTakeaways('parent').map((entry) => entry.payload.text)).toEqual(['Use a bounded LRU'])
    // A retry returns the same takeaway.
    expect((await f.engine.attachTakeaway({ parentThreadId: 'parent', childThreadId: child.childThreadId, text: 'other', clientRequestId: 'take-1' }))).toMatchObject({ replayed: true, transfer: { transferId: attached.transfer.transferId } })
    // A continue or a wake leaves it; the next sent message takes it, once.
    expect(f.engine.claimPendingTransfers({ threadId: 'parent', attemptId: 'a-continue', mode: 'continue' })).toEqual([])
    expect(f.engine.claimPendingTransfers({ threadId: 'parent', attemptId: 'a-wake', mode: 'join' })).toEqual([])
    // The parent's row says it waits until a turn takes it, and again when that turn ends without it (stopped, failed).
    const waiting = () => buildSubagentView({ delegations: f!.engine.delegations, inbox: f!.engine.inbox, store: f!.store, thread: (id) => ({ name: id }), hasPendingQuestion: () => false }, 'parent')[0]!.pendingTakeaway
    expect(waiting()).toMatchObject({ transferId: attached.transfer.transferId, text: 'Use a bounded LRU' })
    f.engine.claimPendingTransfers({ threadId: 'parent', attemptId: 'a-stopped', mode: 'submit' })
    expect(waiting()).toBeUndefined()
    f.engine.transfers.releaseClaimsForAttempt('a-stopped')
    expect(waiting()).toMatchObject({ transferId: attached.transfer.transferId })
    const claimed = f.engine.claimPendingTransfers({ threadId: 'parent', attemptId: 'a-send', mode: 'submit' })
    expect(claimed.map((entry) => entry.transferId)).toEqual([attached.transfer.transferId])
    expect(await f.engine.cancelTakeaway({ parentThreadId: 'parent', transferId: attached.transfer.transferId })).toEqual({ cancelled: false, code: 'delivering' })
    f.engine.transfers.acknowledgeClaimed({ transferIds: [attached.transfer.transferId], attemptId: 'a-send', runId: parent.runId })
    expect(f.engine.claimPendingTransfers({ threadId: 'parent', attemptId: 'a-next', mode: 'submit' })).toEqual([])
    expect(await f.engine.cancelTakeaway({ parentThreadId: 'parent', transferId: attached.transfer.transferId })).toEqual({ cancelled: false, code: 'already_delivered' })
  })

  it('a new takeaway replaces the one not taken yet; one removed is never delivered; a non-subagent is refused', async () => {
    f = delegationFixture()
    const child = await f.delegate((await f.runningRun('parent')).runId, 'call-1')
    const first = await f.engine.attachTakeaway({ parentThreadId: 'parent', childThreadId: child.childThreadId, text: 'draft', clientRequestId: 't1' })
    const second = await f.engine.attachTakeaway({ parentThreadId: 'parent', childThreadId: child.childThreadId, text: 'final', clientRequestId: 't2' })
    expect(f.engine.transfers.get(first.transfer.transferId)!.status).toBe('superseded')
    expect(await f.engine.cancelTakeaway({ parentThreadId: 'parent', transferId: second.transfer.transferId })).toEqual({ cancelled: true })
    expect(f.engine.claimPendingTransfers({ threadId: 'parent', attemptId: 'a1', mode: 'submit' })).toEqual([])
    expect(await f.engine.cancelTakeaway({ parentThreadId: 'elsewhere', transferId: second.transfer.transferId })).toEqual({ cancelled: false, code: 'not_found' })
    await expect(f.engine.attachTakeaway({ parentThreadId: 'parent', childThreadId: 'stranger', text: 'x', clientRequestId: 't3' })).rejects.toMatchObject({ reason: 'not_a_subagent' })
  })

  // Each source is its own promise about who may take a pending transfer (only a sent message does).
  it.each([
    ['gui', 'submit'], ['cli', 'submit'], ['remote', 'submit'], ['delegation', 'submit'], ['schedule', 'submit'],
    ['resume', 'continue'], ['resume_now', 'continue'],
    ['wake', 'join'], ['steer-late', 'join'], ['steer-followup', 'join'], ['provider-continuation', 'join'], ['goal', 'join'], ['thread-notice', 'join']
  ] as const)('a turn of source %s claims transfers as %s', (source, mode) => {
    expect(transferModeOf(source)).toBe(mode)
  })

  it.each(['gui', 'cli', 'internal'])('a Continue after a restart or an approval (%s, continuing a run) leaves transfers', (source) => {
    expect(transferModeOf(source, { continuationOf: 'run:thread:t:ordinal:3' })).toBe('continue')
  })
})
