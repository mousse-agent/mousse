import { dirname } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as executionLease from '../../src/mms/queue/ThreadExecutionLease'
import { Reconciler } from '../../src/mms/run/Reconciler'
import type { EffectRecord } from '../../src/mms/run/types'
import { holdTurnStarts, kill, phase6Daemon, waitFor } from './phase6Fixture'
import { useSubagentWorld } from './subagentWorld'

describe('durable delivery of a queued subagent result (issue #142)', () => {
  const world = useSubagentWorld()

  /** A finished subagent whose result sits in a queue item, ready to drain. */
  const queued = async (parentReply?: Parameters<typeof world>[1]) => {
    const w = world(() => 'All modules look fine.', parentReply)
    w.steps['go'] = async (tools) => { w.out.first = await w.start(tools, 'API reviewer') }
    await w.say('go')
    await w.settled(w.out.first.childRunId)
    const [row] = w.d.engine.inbox.listPending(w.parent.id)
    const run = w.d.engine.listRuns(w.parent.id)[0]
    const effect = w.d.engine.outbox.enqueue({ threadId: w.parent.id, runId: run.runId, kind: 'turn.steer', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { runId: run.runId, threadId: w.parent.id, text: 'x', inboxIds: [row.inboxId] } })
    w.d.engine.inbox.markDelivered([row.inboxId], effect.effectId)
    const session = w.d.orch.getOrCreateSession(w.parent.id)
    session.turnAdmitted = true
    ;(w.d.orch as any).enqueueLateSteer(w.parent.id, 'x', { inboxIds: [row.inboxId], effectId: effect.effectId }, undefined, undefined, undefined, { starter: 'local' })
    // The steer is spent (its rows belong to the item); a pending one would hold up the control lane.
    w.d.engine.outbox.cancel(effect.effectId, new Date().toISOString(), 'test')
    const [item] = w.d.engine.queue.list(w.parent.id)
    expect(item.internal).toBe(true)
    expect(w.d.orch.listQueue(w.parent.id)).toEqual([])
    session.turnAdmitted = false
    const drain = () => new Promise<void>((onSettled) => {
      ;(w.d.orch as any).scheduleQueueDrain(session, { onSettled })
    })
    const noticeTurns = () => w.adapter.turns.filter((turn) => turn.threadId === w.parent.id && turn.prompt.includes('<mousse_notice kind="subagent_result"'))
    return { ...w, row, item, drain, noticeTurns }
  }

  it.each([
    { scenario: 'only retired rows', currentText: undefined },
    { scenario: 'a mix of retired and current rows', currentText: 'Current notice' }
  ])('checks an already-admitted queued notice with $scenario', async ({ currentText }) => {
    const w = await queued()
    const { store, inbox } = w.d.engine
    if (currentText) {
      const current = inbox.append({ starter: 'local', threadId: w.parent.id, kind: 'reconcile_notice', payload: { text: currentText } })
      inbox.markDelivered([current.inboxId], `queue:${w.item.id}`)
      w.d.engine.queue.mutate(w.parent.id, (items) => items.map((item) => (item.id === w.item.id ? { ...item, inboxIds: [w.row.inboxId, current.inboxId] } : item)))
    }
    const release = holdTurnStarts(w.d.engine, w.parent.id)
    const admitted = new Promise<string>((resolve) => {
      const unsubscribe = store.onEvent((event) => {
        if (event.type !== 'effect.status' || event.threadId !== w.parent.id) return
        const effect = event.payload as EffectRecord
        if (effect.kind !== 'turn.start' || !effect.runId || (effect.payload as { queueItemId?: string }).queueItemId !== w.item.id) return
        unsubscribe()
        resolve(effect.runId)
      })
    })
    const drained = w.drain()
    let runId: string
    try {
      runId = await admitted
      // The stored effect already includes the old text, as it would in a delivery written by an earlier build.
      store.db.statement("UPDATE inbox SET kind = 'pr_update' WHERE inbox_id = ?").run(w.row.inboxId)
    } finally {
      release()
    }
    await drained
    expect(w.noticeTurns()).toEqual([])
    expect(w.adapter.turns.filter((turn) => turn.threadId === w.parent.id).map((turn) => turn.prompt))
      .toEqual(currentText ? ['go', expect.stringContaining(currentText)] : ['go'])
    expect(w.d.engine.getRun(runId)?.status).toBe(currentText ? 'completed' : 'cancelled')
    expect(w.d.engine.queue.list(w.parent.id)).toEqual([])
  })

  it('a turn that loses the lease race leaves the rows with its item, which delivers them once when it drains again', async () => {
    const w = await queued()
    const directory = w.d.store.getThreadDir(w.parent.id)
    let writer: executionLease.ThreadLeaseHandle | null = null
    const acquire = executionLease.tryAcquireExecutionLease
    const race = vi.spyOn(executionLease, 'tryAcquireExecutionLease').mockImplementation((...args) => {
      if (args[0] === directory && args[1]?.source === 'orchestrator' && !writer) writer = acquire(directory, { source: 'git-operation' })
      return acquire(...args)
    })
    try {
      await w.drain()
      expect(writer).not.toBeNull()
      expect(w.noticeTurns()).toEqual([])
      expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: `queue:${w.item.id}` })
      expect(w.d.engine.queue.list(w.parent.id)[0]).toMatchObject({ id: w.item.id, state: 'pending' })
    } finally {
      race.mockRestore()
      if (writer) executionLease.releaseExecutionLeaseHandle(writer)
    }
    await waitFor(() => w.noticeTurns().length === 1, 'the item to drain again and deliver')
    await waitFor(() => w.d.engine.inbox.get(w.row.inboxId)!.status === 'acknowledged', 'the rows to be read')
    expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
    expect(w.d.engine.inbox.get(w.row.inboxId)!.payload).toMatchObject({ noticeShown: true })
    w.reconciler.runOnce()
    expect(w.noticeTurns()).toHaveLength(1)
    expect(w.d.engine.listRuns(w.parent.id).filter((run) => run.source === 'wake')).toEqual([])
  })

  it.each([
    // Its rows are still the item's: only the item can deliver them.
    { step: 'before its turn is recorded', at: 'startTurn', rows: 'delivered' },
    // Its rows went with the dead start: rule 4 delivers them, and the item, with nothing left to say, goes.
    { step: 'as its turn takes the message', at: 'acceptTurnUserInput', rows: 'pending' }
  ])('killed with the item claimed, $step: the result reaches the parent once after the restart', async ({ at, rows }) => {
    const w = await queued()
    const home = dirname(w.d.engine.store.db.directory)
    await kill(home, w.d, at, () => { void w.drain() })

    const restarted = phase6Daemon(home, [w.adapter], { pid: 2, orchestratorBoot: true })
    try {
      expect(restarted.engine.queue.list(w.parent.id).map((item) => item.state)).toEqual(['pending'])
      expect(restarted.engine.inbox.get(w.row.inboxId)!.status).toBe(rows)
      restarted.orch.scheduleStartupQueueRecovery()
      new Reconciler({ store: restarted.engine.store, outbox: restarted.engine.outbox, tools: restarted.engine.tools, capabilitiesFor: (id) => restarted.orch.capabilitiesForThread(id) }).runOnce()
      await waitFor(() => restarted.engine.inbox.get(w.row.inboxId)!.status === 'acknowledged' && restarted.engine.queue.list(w.parent.id).length === 0, 'the result to be read')
      expect(w.noticeTurns()).toHaveLength(1)
      expect(restarted.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
      expect(restarted.engine.listRuns(w.parent.id).filter((run) => run.status === 'queued')).toEqual([])
    } finally {
      await restarted.stop()
    }
  })

  // Earlier versions left a hidden message a killed daemon had claimed waiting for a Resend nobody was shown.
  it.each([
    { over: 'nobody has read it', turns: 1 },
    { over: 'the parent has read it since', turns: 0 },
    { over: 'the parent is archived', turns: 0 }
  ])('a result an earlier version left stuck, when $over: it runs $turns turns after the update', async ({ over, turns }) => {
    const w = await queued()
    const home = dirname(w.d.engine.store.db.directory)
    w.d.engine.queue.markProviderOwned(w.item.id, w.d.engine.queue.dispatch(w.item.id)!)
    w.d.engine.store.db.statement("UPDATE queue_messages SET state = 'uncertain'").run()
    if (over === 'the parent has read it since') w.d.engine.inbox.markAcknowledged([w.row.inboxId])
    if (over === 'the parent is archived') await w.d.orch.archiveThread(w.parent.id, true, { waitForStop: true })
    await w.d.crash()

    const updated = phase6Daemon(home, [w.adapter], { pid: 2, orchestratorBoot: true })
    try {
      const before = w.adapter.turns.length
      updated.orch.scheduleStartupQueueRecovery()
      new Reconciler({ store: updated.engine.store, outbox: updated.engine.outbox, tools: updated.engine.tools, capabilitiesFor: (id) => updated.orch.capabilitiesForThread(id) }).runOnce()
      if (over !== 'the parent is archived') await waitFor(() => updated.engine.queue.list(w.parent.id).length === 0, 'the item to go')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(w.noticeTurns()).toHaveLength(turns)
      expect(w.adapter.turns).toHaveLength(before + turns)
      expect(updated.engine.inbox.get(w.row.inboxId)!.status).toBe('acknowledged')
      // Brought back later, an archived thread's message has nothing left to say either.
      if (over === 'the parent is archived') {
        await updated.orch.archiveThread(w.parent.id, false)
        ;(updated.orch as any).scheduleQueueDrain(updated.orch.getOrCreateSession(w.parent.id))
        await waitFor(() => updated.engine.queue.list(w.parent.id).length === 0, 'the item to go')
        expect(w.adapter.turns).toHaveLength(before)
      }
    } finally {
      await updated.stop()
    }
  })

  it('a turn cut off by a shutdown gives the rows back, and rule 4 delivers them once after boot', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const w = await queued(async (input) => {
      if (input.prompt.startsWith('<mousse_notice kind="subagent_result"')) await gate
      return 'Parent done.'
    })
    const drained = w.drain()
    await waitFor(() => w.noticeTurns().length === 1, 'the delivery to reach the provider')
    const run = w.d.engine.getActiveRun(w.parent.id)!
    const [effect] = w.d.engine.outbox.listForRun(run.runId).filter((entry) => entry.kind === 'turn.start')
    const stopping = w.d.worker.stop()
    release()
    await stopping
    await drained
    // A shutdown leaves the run it cut off to the next boot (SPEC §12.9).
    expect(w.d.engine.getRun(run.runId)!.status).toBe('running')
    expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: effect.effectId })
    const home = dirname(w.d.engine.store.db.directory)
    await w.d.stop()

    const restarted = phase6Daemon(home, [w.adapter], { pid: 2, orchestratorBoot: true })
    try {
      expect(restarted.engine.getRun(run.runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } })
      // Delivering the notice again carries the cut-off turn on: no continuation of its own.
      expect(restarted.boot.continued).toEqual([])
      expect(restarted.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'pending' })
      const { store, outbox, tools } = restarted.engine
      const reconciler = new Reconciler({ store, outbox, tools, capabilitiesFor: (id) => restarted.orch.capabilitiesForThread(id) })
      const [wakeRunId] = reconciler.runOnce().wakes.wakes
      await waitFor(() => restarted.engine.getRun(wakeRunId)?.status === 'completed', 'the wake')
      expect(restarted.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'acknowledged' })
      expect(restarted.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
      expect(reconciler.runOnce().wakes.wakes).toEqual([])
      expect(restarted.engine.listRuns(w.parent.id).filter((run) => run.source === 'wake').map((run) => run.runId)).toEqual([wakeRunId])
      expect(w.noticeTurns()).toHaveLength(2)
    } finally {
      await restarted.stop()
    }
  })
})
