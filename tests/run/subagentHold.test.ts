/**
 * Issue #142, nested results: a delegation P -> C stays `running` after C's run ended for as long as
 * C is busy, and publishes once, from C's latest conversational run, when it is not. The predicate
 * (`childBusy`), the one publishing function (`settleWaitingDelegations`) and every trigger that
 * re-evaluates it, driven on the real engine, outbox and reconciler over a fake clock. The same rule
 * through a real orchestrator and scripted providers is `subagentHoldIntegration.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Delegations } from '../../src/mms/run/Delegations'
import { childBusy, childBusyInputs, childHoldReasons, currentRun, pickCurrentRun } from '../../src/mms/run/delegation/hold'
import { buildSubagentView, runStandingOf } from '../../src/mms/run/delegation/subagentView'
import { MAX_INBOX_REDELIVERIES } from '../../src/mms/run/delegation/wake'
import { EFFECT_LEASE_GRACE_MS } from '../../src/mms/run/EffectOutbox'
import { EFFECT_KIND_SPEC, type ChildResultPayload } from '../../src/mms/run/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const OWNER = '1:1'

describe('a subagent\'s result waits for its own subagents (issue #142)', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  /** P (idle) -> C (its run just ended, text 'C started G') -> G (running); the tasks are P->C and C->G. */
  const nested = async () => {
    f = delegationFixture()
    const parentRun = await f.runningRun('parent')
    const pc = await f.delegate(parentRun.runId, 'pc')
    f.engine.markStarting(pc.childRunId)
    f.engine.markRunning(pc.childRunId)
    const cg = await f.delegate(pc.childRunId, 'cg')
    f.engine.markTerminal(parentRun.runId, 'completed')
    f.finish(pc.childRunId, 'C started G')
    // C's first `turn.start` never runs in this fixture; it would block C's wake effect in the thread's lane.
    for (const effect of f.outbox.listForThread(pc.childThreadId)) f.outbox.cancel(effect.effectId, f.now(), 'test')
    return { f, parentRun, pc, cg }
  }

  const task = (id: string) => f!.engine.delegations.get(id)!
  const parentRows = () => f!.engine.inbox.listForThread('parent').filter((row) => row.kind === 'child_result')
  /** The wake run rule 4 made for `threadId`, started the way the executor starts it. */
  const wakeRunning = (threadId: string) => {
    const wakeRunId = f!.reconciler.runOnce().wakes.wakes.find((id) => f!.engine.getRun(id)!.threadId === threadId)!
    expect(wakeRunId).toBeTruthy()
    f!.engine.markStarting(wakeRunId)
    f!.engine.markRunning(wakeRunId)
    return wakeRunId
  }
  const wakeEffect = (runId: string) => f!.outbox.listForRun(runId).find((effect) => effect.kind === 'turn.start')!
  /** Claims `effectId` for the executor: the child runs' own start effects never run here and would be claimed first. */
  const claim = (threadId: string) => {
    for (const effect of f!.outbox.listPending()) {
      if (effect.threadId !== threadId && effect.kind === 'turn.start' && (effect.payload as { kind?: string })?.kind !== 'wake') f!.outbox.cancel(effect.effectId, f!.now(), 'test')
    }
    return f!.outbox.claimNext(OWNER, f!.now(), { lanes: ['turn'] })
  }
  /** Puts P -> C back to `running` as if C's end had been held, to read what settling does with the state `arrange` leaves. */
  const holdBy = async (arrange: (x: DelegationFixture, threadId: string) => void) => {
    f = delegationFixture()
    let background = true
    f.store.setProviderBackgroundWork(() => background)
    const parentRun = await f.runningRun('parent')
    const pc = await f.delegate(parentRun.runId, 'pc')
    f.finish(pc.childRunId, 'result')
    expect(task(pc.delegationId).status).toBe('running')
    background = false
    arrange(f, pc.childThreadId)
    return pc
  }

  describe('two-level nesting P -> C -> G', () => {
    it('C\'s result publishes only after G\'s result was consumed by a run of C that committed', async () => {
      const { pc, cg } = await nested()
      // C ended its turn while G runs: nothing is published, the parent hears nothing.
      expect(task(pc.delegationId).status).toBe('running')
      expect(parentRows()).toEqual([])
      expect(f!.reconciler.runOnce().wakes.wakes).toEqual([])

      // G finishes: its result is C's to read, so C is still busy and P still waits.
      f!.finish(cg.childRunId, 'G result')
      expect(task(cg.delegationId).status).toBe('result_available')
      expect(task(pc.delegationId).status).toBe('running')
      expect(parentRows()).toEqual([])

      // C is woken for it; the wake run ends with C's final text, but its wake effect is still in flight.
      const wakeRunId = wakeRunning(pc.childThreadId)
      f!.engine.markTerminal(wakeRunId, 'completed', undefined, { resultText: 'C final' })
      expect(f!.engine.inbox.listForThread(pc.childThreadId).map((row) => row.status)).toEqual(['acknowledged'])
      expect(task(pc.delegationId).status).toBe('running')

      // The wake effect settles: now nothing keeps C busy, and P's task publishes once, with C's last words.
      f!.outbox.cancel(wakeEffect(wakeRunId).effectId, f!.now(), 'settled')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { runStatus: 'completed', text: 'C final', runId: wakeRunId } })
      expect(parentRows()).toHaveLength(1)
      expect((parentRows()[0].payload as ChildResultPayload).result.text).toBe('C final')
      // And once: further passes change nothing, and the parent is woken for it once.
      f!.reconciler.runOnce()
      f!.engine.settleAllWaitingDelegations()
      expect(parentRows()).toHaveLength(1)
      expect(f!.engine.listRuns('parent').filter((run) => run.source === 'wake')).toHaveLength(1)
    })

    it('G cancelled while C is idle: C has nothing left to read, so P hears C\'s last words', async () => {
      const { pc, cg } = await nested()
      await f!.engine.cancelDelegation(cg.delegationId)
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C started G' } })
    })

    it('G failing is a notice C must read first', async () => {
      const { pc, cg } = await nested()
      f!.engine.markStarting(cg.childRunId)
      f!.engine.markTerminal(cg.childRunId, 'failed', { error: 'boom' })
      expect(task(pc.delegationId).status).toBe('running')
      expect(f!.engine.inbox.listByStatus(pc.childThreadId, 'pending')).toHaveLength(1)
    })

    it('a task that was never held publishes in the terminal write, exactly as before', async () => {
      f = delegationFixture()
      const parentRun = await f.runningRun('parent')
      const pc = await f.delegate(parentRun.runId, 'pc')
      f.finish(pc.childRunId, 'plain result')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { runStatus: 'completed', text: 'plain result', runId: pc.childRunId } })
      expect(parentRows()).toHaveLength(1)
    })
  })

  describe('what keeps a child busy', () => {
    it.each([
      ['a queued run of C', (x: DelegationFixture, threadId: string) => { x.store.createRun({ starter: 'local', threadId, source: 'gui' }) }, true],
      ['a running run of C', (x: DelegationFixture, threadId: string) => { const run = x.store.createRun({ starter: 'local', threadId, source: 'gui' }); x.engine.markStarting(run.runId); x.engine.markRunning(run.runId) }, true],
      ['a pending inbox row', (x: DelegationFixture, threadId: string) => { x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }) }, true],
      ['a delivered inbox row', (x: DelegationFixture, threadId: string) => { const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markDelivered([row.inboxId], 'effect:nowhere') }, true],
      ['a delivered row a queue item owns', (x: DelegationFixture, threadId: string) => { const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markDelivered([row.inboxId], 'queue:item-1') }, true],
      ['a delivered row with no owner (detached by a Stop, or from before owners)', (x: DelegationFixture, threadId: string) => { const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markDelivered([row.inboxId], 'queue:item-1'); x.engine.inbox.detachDelivery([row.inboxId], 'queue:item-1') }, false],
      ['a delivered row whose effect belongs to a run that is still live', (x: DelegationFixture, threadId: string) => { const run = x.store.createRun({ starter: 'local', threadId, source: 'gui' }); x.engine.markStarting(run.runId); x.engine.markRunning(run.runId); const e = x.outbox.enqueue({ threadId, runId: run.runId, kind: 'turn.steer', payload: { runId: run.runId, threadId, text: 't' } }); x.outbox.cancel(e.effectId, x.now(), 'spent'); const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markDelivered([row.inboxId], e.effectId) }, true],
      ['a delivered row whose effect belongs to a run the user stopped', (x: DelegationFixture, threadId: string) => { const run = x.store.createRun({ starter: 'local', threadId, source: 'gui' }); x.engine.markStarting(run.runId); x.engine.markRunning(run.runId); const e = x.outbox.enqueue({ threadId, runId: run.runId, kind: 'turn.steer', payload: { runId: run.runId, threadId, text: 't' } }); x.outbox.cancel(e.effectId, x.now(), 'spent'); const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markDelivered([row.inboxId], e.effectId); x.engine.markTerminal(run.runId, 'interrupted', { interruptedBy: 'user' }) }, false],
      ['an acknowledged inbox row', (x: DelegationFixture, threadId: string) => { const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markAcknowledged([row.inboxId]) }, false],
      ['an exhausted delivered row', (x: DelegationFixture, threadId: string) => { const row = x.engine.inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: 'n' } }); x.engine.inbox.markDelivered([row.inboxId], 'effect:nowhere'); x.engine.inbox.patchPayload(row.inboxId, { deliveryFailed: true, attempts: 4, lastError: 'x' }) }, false],
      ['a pending wake effect', (x: DelegationFixture, threadId: string) => { x.outbox.enqueue({ threadId, kind: 'turn.start', payload: { kind: 'wake', threadId, runId: 'r', inboxIds: [] } }) }, true],
      ['a pending steer effect', (x: DelegationFixture, threadId: string) => { x.outbox.enqueue({ threadId, kind: 'turn.steer', payload: { runId: 'r', threadId, text: 't' } }) }, true],
      ['a pending effect that is not a delivery', (x: DelegationFixture, threadId: string) => { x.outbox.enqueue({ threadId, kind: 'turn.interrupt', payload: { runId: 'r', threadId } }) }, false],
      ['a cancelled wake effect', (x: DelegationFixture, threadId: string) => { const e = x.outbox.enqueue({ threadId, kind: 'turn.start', payload: { kind: 'wake', threadId, runId: 'r', inboxIds: [] } }); x.outbox.cancel(e.effectId, x.now(), 'done') }, false],
      ['nothing', () => undefined, false]
    ])('%s: the task is held: %s', async (_name, arrange, held) => {
      const pc = await holdBy(arrange)
      expect(childBusy(f!.store, pc.childThreadId)).toBe(held)
      f!.engine.settleAllWaitingDelegations()
      expect(task(pc.delegationId).status === 'running').toBe(held)
    })

    it('an outbound delegation of C that is still running holds it, and leaving running releases it', async () => {
      const { pc, cg } = await nested()
      expect(childBusy(f!.store, pc.childThreadId)).toBe(true)
      await f!.engine.cancelDelegation(cg.delegationId)
      expect(childBusy(f!.store, pc.childThreadId)).toBe(false)
    })

    it('provider background work (input 4) holds the task until the host says it ended', async () => {
      f = delegationFixture()
      let background = true
      f.store.setProviderBackgroundWork(() => background)
      const parentRun = await f.runningRun('parent')
      const pc = await f.delegate(parentRun.runId, 'pc')
      f.finish(pc.childRunId, 'turn text')
      expect(task(pc.delegationId).status).toBe('running')
      expect(childBusy(f.store, pc.childThreadId)).toBe(true)
      background = false
      f.store.settleHold(pc.childThreadId)
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'turn text' } })
    })

    it('says every cause that holds C, where the busy inputs stop at the first, and the row and task_status name them', async () => {
      const { pc } = await nested()
      f!.store.setThreadBackgroundWork((id) => id === pc.childThreadId)
      f!.store.setProviderBackgroundWork((id) => id === pc.childThreadId)
      // The hold needs one cause, so it reads past the open subagent no further.
      expect(childBusyInputs(f!.store, pc.childThreadId)).toMatchObject({ runningOutboundDelegation: true, threadBackgroundWork: false, providerBackgroundWork: false })
      expect(childHoldReasons(f!.store, pc.childThreadId)).toEqual(['subagents', 'background_work', 'provider_background_work'])
      const view = buildSubagentView({ delegations: f!.engine.delegations, inbox: f!.engine.inbox, store: f!.store, thread: (id) => ({ name: id }), hasPendingQuestion: () => false }, 'parent')
      expect(view[0]).toMatchObject({
        state: 'waiting',
        holdReasons: ['subagents', 'background_work', 'provider_background_work'],
        currentRun: { runId: pc.childRunId, status: 'completed' }
      })
      expect(view[0].tasks[0].outcome).toBe('waiting_for_subagents')
      // Without its subagent it still waits, and says on what: a reading of the first cause alone would not.
      f!.store.setThreadBackgroundWork(() => false)
      expect(childHoldReasons(f!.store, pc.childThreadId)).toEqual(['subagents', 'provider_background_work'])
      f!.store.setProviderBackgroundWork(() => false)
      expect(childHoldReasons(f!.store, pc.childThreadId)).toEqual(['subagents'])
    })

    it('a run\'s standing says a pause, a continued run and why it failed or was interrupted, never from its age', () => {
      const run = (status: string, outcome: object | null) => runStandingOf({ runId: 'r', status: status as never, outcome: outcome as never })
      expect(run('paused', { pause: { reason: 'usage_limit', until: '2026-12-20T00:00:00.000Z', estimated: false, count: 1, autoResume: true } }))
        .toEqual({ runId: 'r', status: 'paused', pausedUntil: '2026-12-20T00:00:00.000Z', autoResume: true })
      expect(run('running', { continuationOf: 'r0', resumedFromPause: 'auto' })).toEqual({ runId: 'r', status: 'running', continues: 'r0', resumedBy: 'auto' })
      expect(run('failed', { error: 'boom' }).endReason).toBe('boom')
      expect(run('interrupted', { interruptedBy: 'daemon_restart', restartCause: 'crash' }).endReason).toBe('interrupted by a restart (crash)')
      expect(run('interrupted', { interruptedBy: 'user' }).endReason).toBe('stopped by a person')
      expect(run('completed', null)).toEqual({ runId: 'r', status: 'completed' })
      expect(run('running', null)).toEqual({ runId: 'r', status: 'running' })
    })

    it('the current run is the one that executes, then a paused one, then the oldest queued, never just the oldest live', () => {
      const run = (runId: string, ordinal: number, status: string) => ({ runId, ordinal, status: status as never })
      // Resume now runs the continuation (3) ahead of a message held during the pause (2).
      expect(pickCurrentRun([run('held', 2, 'queued'), run('continuation', 3, 'running'), run('paused', 1, 'interrupted')])?.runId).toBe('continuation')
      expect(pickCurrentRun([run('held', 2, 'queued'), run('paused', 1, 'paused')])?.runId).toBe('paused')
      expect(pickCurrentRun([run('second', 3, 'queued'), run('first', 2, 'queued'), run('done', 1, 'completed')])?.runId).toBe('first')
      expect(pickCurrentRun([run('older', 1, 'failed'), run('latest', 2, 'completed')])?.runId).toBe('latest')
      expect(pickCurrentRun([])).toBeUndefined()
    })

    it('the current run is picked in the query: only that run is loaded, however long the queue', async () => {
      f = delegationFixture()
      const working = await f.runningRun('busy')
      for (let n = 0; n < 15; n += 1) f.store.createRun({ starter: 'local', threadId: 'busy', source: 'gui', clientRequestId: `held-${n}` })
      const loads = vi.spyOn(f.store, 'getRun')
      expect(currentRun(f.store, 'busy')?.runId).toBe(working.runId)
      expect(loads.mock.calls).toEqual([[working.runId]])
      // A paused run comes before the queue, an older queued run before a newer one.
      f.engine.pauseRun({ runId: working.runId, pause: { reason: 'usage_limit', until: '2026-12-20T00:00:00.000Z', estimated: false, count: 1, autoResume: false } })
      loads.mockClear()
      expect(currentRun(f.store, 'busy')).toMatchObject({ runId: working.runId, status: 'paused' })
      expect(loads).toHaveBeenCalledTimes(1)
      f.engine.endPause(working.runId, 'cancel')
      const queued = f.store.listRuns('busy').filter((run) => run.status === 'queued').sort((a, b) => a.ordinal - b.ordinal)
      expect(currentRun(f.store, 'busy')?.runId).toBe(queued[0]!.runId)
      loads.mockRestore()
    })

    it('a run Resume now handed to its continuation did not fail: it has no end reason', () => {
      const pause = { reason: 'usage_limit', until: '2026-12-20T00:00:00.000Z', estimated: false, count: 1, autoResume: true }
      for (const endedBy of ['resume', 'resume_now'])
        expect(runStandingOf({ runId: 'r', status: 'interrupted', outcome: { interruptedBy: 'provider', pause: { ...pause, endedBy } } as never })).toEqual({ runId: 'r', status: 'interrupted' })
      expect(runStandingOf({ runId: 'r', status: 'interrupted', outcome: { interruptedBy: 'provider' } as never }).endReason).toBe('interrupted by its provider')
    })

    it('a provider callback that throws is no background work', async () => {
      f = delegationFixture()
      f.store.setProviderBackgroundWork(() => { throw new Error('adapter exploded') })
      const parentRun = await f.runningRun('parent')
      const pc = await f.delegate(parentRun.runId, 'pc')
      f.finish(pc.childRunId, 'turn text')
      expect(task(pc.delegationId).status).toBe('result_available')
    })
  })

  describe('which run\'s result a task publishes', () => {
    const run = (x: DelegationFixture, threadId: string, source: string, end: (id: string) => void, started = true) => {
      const created = x.store.createRun({ starter: 'local', threadId, source, clientRequestId: `${source}:${Math.random()}` })
      if (started) {
        x.engine.markStarting(created.runId)
        x.engine.markRunning(created.runId)
      }
      end(created.runId)
      return created.runId
    }
    /** C's first run completed with 'result' (see `holdBy`); then `later` happens, and the task publishes. */
    const publishedAfter = async (later: (x: DelegationFixture, threadId: string) => void) => {
      const pc = await holdBy((x, threadId) => {
        x.store.setProviderBackgroundWork(() => true)
        later(x, threadId)
        x.store.setProviderBackgroundWork(() => false)
      })
      f!.store.settleHold(pc.childThreadId)
      return task(pc.delegationId)
    }

    it('a wake that failed without text, after an earlier success: failed, with its error', async () => {
      const published = await publishedAfter((x, threadId) => run(x, threadId, 'wake', (id) => x.engine.markTerminal(id, 'failed', { error: 'provider unavailable' })))
      expect(published).toMatchObject({ status: 'failed', result: { runStatus: 'failed', error: 'provider unavailable' } })
      expect(published.result!.text).toBeUndefined()
    })

    it('an integration run or a local action is never the result', async () => {
      const published = await publishedAfter((x, threadId) => {
        run(x, threadId, 'integration', (id) => x.engine.markTerminal(id, 'interrupted', { interruptedBy: 'user' }))
        run(x, threadId, 'undo', (id) => x.engine.markTerminal(id, 'completed', undefined, { resultText: 'undone' }))
      })
      expect(published).toMatchObject({ status: 'result_available', result: { text: 'result' } })
    })

    it('a queued message the user removed is the outcome of its own task, and not of an earlier one', async () => {
      f = delegationFixture()
      f.store.setProviderBackgroundWork(() => true)
      const parentRun = await f.runningRun('parent')
      const a = await f.delegate(parentRun.runId, 'a')
      f.finish(a.childRunId, 'first answer')
      const sent = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: a.childThreadId, clientRequestId: 'b', source: 'gui', prompt: 'b' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      const b = f.engine.delegations.getByChildRun(sent.runId)!
      f.engine.markTerminal(sent.runId, 'cancelled', { interruptedBy: 'user' })
      expect([task(a.delegationId).status, task(b.delegationId).status]).toEqual(['running', 'running'])
      f.store.setProviderBackgroundWork(() => false)
      f.store.settleHold(a.childThreadId)
      expect(task(a.delegationId).result).toMatchObject({ runStatus: 'completed', text: 'first answer' })
      expect(task(b.delegationId)).toMatchObject({ status: 'failed', result: { runStatus: 'cancelled', runId: sent.runId } })
    })
  })

  describe('re-evaluation at the shared boundaries', () => {
    it('effect lease reclaim: C held only by a wake effect whose lease expired is re-evaluated and settled', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      const wakeRunId = wakeRunning(pc.childThreadId)
      const claimed = claim(pc.childThreadId)
      expect(claimed?.effectId).toBe(wakeEffect(wakeRunId).effectId)
      f!.engine.markTerminal(wakeRunId, 'completed', undefined, { resultText: 'C final' })
      expect(task(pc.delegationId).status).toBe('running')
      // The executor died with the effect still running: its lease runs out, rule 1 reclaims it.
      f!.advance(EFFECT_KIND_SPEC['turn.start'].timeoutMs + EFFECT_LEASE_GRACE_MS + 1_000)
      const report = f!.reconciler.runOnce()
      expect(report.expiredLeases).toEqual([claimed!.effectId])
      expect(f!.outbox.get(claimed!.effectId)!.status).toBe('failed')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C final' } })
    })

    it('a wake effect that goes back to pending after its lease expires keeps holding, until rule 4 cancels the wake whose rows were read', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      const wakeRunId = wakeRunning(pc.childThreadId)
      f!.store.db.statement(`UPDATE effects SET max_attempts = 3 WHERE effect_id = ?`).run(wakeEffect(wakeRunId).effectId)
      expect(claim(pc.childThreadId)?.effectId).toBe(wakeEffect(wakeRunId).effectId)
      f!.engine.markTerminal(wakeRunId, 'completed', undefined, { resultText: 'C final' })
      f!.advance(EFFECT_KIND_SPEC['turn.start'].timeoutMs + EFFECT_LEASE_GRACE_MS + 1_000)
      f!.outbox.reclaimExpired(f!.now())
      expect(f!.outbox.get(wakeEffect(wakeRunId).effectId)!.status).toBe('pending')
      expect(task(pc.delegationId).status).toBe('running')
      // The wake would deliver rows the run already read: rule 4 cancels it, which ends the hold.
      f!.reconciler.runOnce()
      expect(f!.outbox.get(wakeEffect(wakeRunId).effectId)!.status).toBe('cancelled')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C final' } })
    })

    it('failed wake: the rows come back, the task waits through the retries, and a delivery that gives up fails it with that error', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      for (let attempt = 0; attempt <= MAX_INBOX_REDELIVERIES + 1; attempt += 1) {
        const wakes = f!.reconciler.runOnce().wakes.wakes.filter((id) => f!.engine.getRun(id)!.threadId === pc.childThreadId)
        if (wakes.length) {
          f!.engine.markStarting(wakes[0])
          f!.engine.markRunning(wakes[0])
          f!.engine.markTerminal(wakes[0], 'failed', { error: 'provider unavailable' })
          f!.outbox.cancel(wakeEffect(wakes[0]).effectId, f!.now(), 'provider unavailable')
          expect(task(pc.delegationId).status).toBe('running')
        }
        f!.advance(60_000)
      }
      f!.reconciler.runOnce()
      const [row] = f!.engine.inbox.listForThread(pc.childThreadId)
      expect(row.payload).toMatchObject({ deliveryFailed: true })
      const given = task(pc.delegationId)
      expect(given.status).toBe('failed')
      expect(given.result!.error).toMatch(/could not be delivered after \d+ attempts: provider unavailable/)
      expect(parentRows()).toHaveLength(1)
    })
  })

  describe('under the delivery ownership rules (one owner per row)', () => {
    it('a row given back without a failure (Inbox.release) keeps holding, counts no attempt, and ends in a re-evaluation', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      const [row] = f!.engine.inbox.listByStatus(pc.childThreadId, 'pending')
      f!.engine.inbox.markDelivered([row.inboxId], 'queue:item-1')
      expect(f!.engine.inbox.pendingCount(row.inboxId, pc.childThreadId)).toBe(1)
      expect(f!.engine.inbox.release([row.inboxId], 'queue:item-1')).toEqual([row.inboxId])
      expect(f!.engine.inbox.get(row.inboxId)!.status).toBe('pending')
      expect(f!.engine.inbox.pendingCount(row.inboxId, pc.childThreadId)).toBe(1)
      expect(task(pc.delegationId).status).toBe('running')
      // The rows went back for rule 4: the wake delivers them and the task publishes after it.
      const wakeRunId = wakeRunning(pc.childThreadId)
      f!.engine.markTerminal(wakeRunId, 'completed', undefined, { resultText: 'C final' })
      f!.outbox.cancel(wakeEffect(wakeRunId).effectId, f!.now(), 'settled')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C final' } })
    })

    it('a legacy steer row (master-shaped: succeeded steer, completed run, no steerHeldBy or steerTakenBy) is consumed: it does not hold the task', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      const live = f!.store.createRun({ starter: 'local', threadId: pc.childThreadId, source: 'gui' })
      f!.engine.markStarting(live.runId)
      f!.engine.markRunning(live.runId)
      const steerId = f!.reconciler.runOnce().wakes.steers[0]
      f!.outbox.claimNext(OWNER, f!.now(), { lanes: ['control'] })
      f!.outbox.succeed(steerId, OWNER, f!.now())
      // Nothing marked the steer: an older version delivered it, and its run ended without a way to read it.
      expect(f!.engine.inbox.listForThread(pc.childThreadId)[0].payload).not.toHaveProperty('steerHeldBy')
      expect(task(pc.delegationId).status).toBe('running')
      f!.engine.markTerminal(live.runId, 'completed', undefined, { resultText: 'C turn' })
      const [row] = f!.engine.inbox.listForThread(pc.childThreadId)
      expect(row.status).toBe('delivered')
      // The delivery rules leave it alone, and so does the hold: the task publishes.
      expect(f!.reconciler.runOnce().wakes.restored).toEqual([])
      expect(childBusy(f!.store, pc.childThreadId)).toBe(false)
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C turn' } })
    })

    it('a steer that succeeded but was never read, on a run that completed, holds until the row is restored and delivered again', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      const live = f!.store.createRun({ starter: 'local', threadId: pc.childThreadId, source: 'gui' })
      f!.engine.markStarting(live.runId)
      f!.engine.markRunning(live.runId)
      const steerId = f!.reconciler.runOnce().wakes.steers[0]
      expect(steerId).toBeTruthy()
      f!.outbox.claimNext(OWNER, f!.now(), { lanes: ['control'] })
      f!.outbox.succeed(steerId, OWNER, f!.now())
      // The live turn held the steer (`steerThread` marks it) but ended before the model read it.
      f!.engine.inbox.markSteerHeld(f!.engine.inbox.listForThread(pc.childThreadId).map((row) => row.inboxId), steerId)
      // The turn ended without reading the steer: its rows are not acknowledged, and they still count.
      f!.engine.markTerminal(live.runId, 'completed', undefined, { resultText: 'C turn' })
      expect(f!.engine.inbox.listForThread(pc.childThreadId).map((row) => row.status)).toEqual(['delivered'])
      expect(task(pc.delegationId).status).toBe('running')
      // Restoring them (rule 4) is a trigger: the rows are pending, so the task keeps waiting, and the wake ends it.
      const wakeRunId = wakeRunning(pc.childThreadId)
      expect(f!.engine.inbox.listForThread(pc.childThreadId).map((row) => row.status)).toEqual(['delivered'])
      f!.engine.markTerminal(wakeRunId, 'completed', undefined, { resultText: 'C final' })
      f!.outbox.cancel(wakeEffect(wakeRunId).effectId, f!.now(), 'settled')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C final' } })
    })

    it('internal steer-followup runs are result runs: the subagent answers a notice through one', async () => {
      const pc = await holdBy((x, threadId) => {
        const run = x.store.createRun({ starter: 'local', threadId, source: 'steer-followup' })
        x.engine.markStarting(run.runId)
        x.engine.markRunning(run.runId)
        x.engine.markTerminal(run.runId, 'completed', undefined, { resultText: 'answered the steer' })
      })
      f!.store.settleHold(pc.childThreadId)
      expect(task(pc.delegationId).result).toMatchObject({ text: 'answered the steer' })
    })
  })

  describe('never held forever', () => {
    it('a steer whose run the user stopped does not hold the task either', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      // C is running a turn when G's result arrives and a native steer carries it.
      const live = f!.store.createRun({ starter: 'local', threadId: pc.childThreadId, source: 'gui' })
      f!.engine.markStarting(live.runId)
      f!.engine.markRunning(live.runId)
      const steer = f!.reconciler.runOnce().wakes.steers[0]
      expect(steer).toBeTruthy()
      f!.engine.markTerminal(live.runId, 'interrupted', { interruptedBy: 'user' })
      f!.outbox.cancel(steer, f!.now(), 'stopped')
      expect(f!.engine.inbox.listForThread(pc.childThreadId).map((row) => row.status)).toEqual(['delivered'])
      expect(task(pc.delegationId).status).not.toBe('running')
    })

    it('task_cancel reaches a held task: it is still running, and settling never publishes the cancelled task', async () => {
      const { pc, cg } = await nested()
      expect(task(pc.delegationId).status).toBe('running')
      const cancelled = await f!.engine.cancelDelegation(pc.delegationId)
      expect(cancelled).toEqual([cg.delegationId, pc.delegationId])
      expect(task(pc.delegationId)).toMatchObject({ status: 'cancelled', result: null })
      expect(parentRows()).toEqual([])
      f!.engine.settleAllWaitingDelegations()
      expect(task(pc.delegationId).status).toBe('cancelled')
    })

    it('a stopped or deleted thread acknowledges its rows and ends the tasks waiting on it', async () => {
      const { pc, cg } = await nested()
      f!.finish(cg.childRunId, 'G result')
      expect(task(pc.delegationId).status).toBe('running')
      f!.engine.stopSubtree({ threadId: pc.childThreadId, reason: 'thread_deleted', clearQueue: true })
      expect(task(pc.delegationId).status).toBe('cancelled')
      expect(f!.engine.inbox.listForThread(pc.childThreadId).map((row) => row.status)).toEqual(['acknowledged'])
    })
  })

  describe('restart with held delegations', () => {
    it('settles after recovery: the grandchild the restart cut off reaches C as a failure, C is woken, then P hears once', async () => {
      const { f: before, pc, cg } = await nested()
      expect(task(pc.delegationId).status).toBe('running')
      const home = before.profileHome
      before.dispose(true)
      f = delegationFixture({ profileHome: home, pid: 2 })
      const boot = f.engine.reconcileOnBoot()
      expect(boot.orphanedChildren).toEqual([cg.childRunId])
      // The grandchild's failure is C's to read, so P's task is still held through boot.
      expect(task(cg.delegationId).status).toBe('failed')
      expect(task(pc.delegationId).status).toBe('running')
      const wakeRunId = wakeRunning(pc.childThreadId)
      f.engine.markTerminal(wakeRunId, 'completed', undefined, { resultText: 'C after restart' })
      f.outbox.cancel(wakeEffect(wakeRunId).effectId, f.now(), 'settled')
      expect(task(pc.delegationId)).toMatchObject({ status: 'result_available', result: { text: 'C after restart' } })
      expect(parentRows()).toHaveLength(1)
    })
  })

  it('a settlement that throws outside a transaction keeps the other queued threads for the next call', async () => {
    f = delegationFixture()
    f.store.setProviderBackgroundWork(() => true)
    const parentRun = await f.runningRun('parent')
    const a = await f.delegate(parentRun.runId, 'a')
    const b = await f.delegate(parentRun.runId, 'b')
    f.finish(a.childRunId, 'a answer')
    f.finish(b.childRunId, 'b answer')
    f.store.setProviderBackgroundWork(() => false)
    const publish = vi.spyOn(Delegations.prototype, 'publish').mockImplementationOnce(() => { throw new Error('boom') })
    // B's thread is queued first and its settlement throws; A's was still waiting its turn.
    ;(f.store as unknown as { settleQueue: Set<string> }).settleQueue.add(b.childThreadId)
    expect(() => f!.store.settleHold(a.childThreadId)).toThrow('boom')
    publish.mockRestore()
    expect([task(a.delegationId).status, task(b.delegationId).status]).toEqual(['running', 'running'])
    f.store.settleHold(b.childThreadId)
    expect([task(a.delegationId).status, task(b.delegationId).status]).toEqual(['result_available', 'result_available'])
  })
})
