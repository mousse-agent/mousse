/**
 * Issue #142, delivery: every route that carries a subagent's result to its parent (a wake run, a
 * native steer, a steer that missed its turn and was queued) keeps the identity of the inbox rows
 * it carries. The text is rebuilt when the delivery runs, the rows follow the delivering run's
 * outcome, and a delivery that gives up is announced in the thread.
 */
import { describe, expect, it, vi } from 'vitest'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import type { EffectRecord } from '../../src/mms/run/types'
import { MAX_INBOX_REDELIVERIES, recoverWakesOnBoot, restoreUndeliveredRows } from '../../src/mms/run/delegation/wake'
import { scheduledReceiptId, webhookOccurrenceKey } from '../../src/mms/scheduled/ScheduledJobStore'
import type { AgentOrigin } from '../../src/shared/types'
import { waitFor } from './phase6Fixture'
import { useSubagentWorld } from './subagentWorld'

/** How a subagent result reaches the parent's model. */
const RESULT_NOTICE = '<mousse_notice kind="subagent_result"'

/** The result notice for task `delegationId`: one block, with the subagent's result quoted and its workspace said. */
function expectResultNotice(text: string, delegationId: string): void {
  expect(text.startsWith(`${RESULT_NOTICE} ref="${delegationId}">\n`)).toBe(true)
  expect(text.endsWith('\n</mousse_notice>')).toBe(true)
  expect(text).toContain('Subagent "API reviewer" (thread ')
  expect(text).toContain('<quoted from="subagent result">\nAll modules look fine.\n</quoted>')
  expect(text).toContain('It worked in your own folder, shared with you; Mousse merged nothing.')
}

describe('delivering a subagent result to its parent (issue #142)', () => {
  const world = useSubagentWorld()

  /** A parent that started one subagent that finished with `text`; its result is a pending inbox row. */
  const finished = async (text = 'All modules look fine.', parentReply?: Parameters<typeof world>[1]) => {
    const w = world(() => text, parentReply)
    w.steps['go'] = async (tools) => { w.out.first = await w.start(tools, 'API reviewer') }
    await w.say('go')
    await w.settled(w.out.first.childRunId)
    const [row] = w.d.engine.inbox.listPending(w.parent.id)
    return { ...w, row }
  }

  it('a wake run that completes acknowledges the row and the task it showed whole, without a task_status read', async () => {
    const { d, parent, out, reconciler, adapter, row } = await finished()
    const wakeRunId = reconciler.runOnce().wakes.wakes[0]
    await waitFor(() => d.engine.getRun(wakeRunId)?.status === 'completed', 'the wake run')
    const wake = adapter.turns.find((turn) => turn.threadId === parent.id && turn.prompt.startsWith(RESULT_NOTICE))!
    expectResultNotice(wake.prompt, out.first.delegationId)
    expect(d.engine.inbox.get(row.inboxId)!.status).toBe('acknowledged')
    expect(d.engine.delegations.get(out.first.delegationId)!.status).toBe('acknowledged')
    // The wake message tells the app what it reports, so the app never parses the text.
    const message = d.orch.getMessages(parent.id).find((entry) => entry.role === 'user' && entry.content.startsWith(RESULT_NOTICE))!
    expect(message.subagentNotice).toEqual([{ delegationId: out.first.delegationId, childThreadId: out.first.childThreadId, title: 'API reviewer', runStatus: 'completed', fullyShown: true }])
  })

  describe('a steer that carries notices', () => {
    /** A steer effect as rule 4 writes it, for the row, aimed at `runId`. */
    const steerFor = (w: Awaited<ReturnType<typeof finished>>, runId: string, text = 'stale text'): EffectRecord => {
      const effect = w.d.engine.outbox.enqueue({ threadId: w.parent.id, runId, kind: 'turn.steer', payload: { starter: w.row.starter, runId, threadId: w.parent.id, text, inboxIds: [w.row.inboxId] } })
      w.d.engine.inbox.markDelivered([w.row.inboxId], effect.effectId)
      return effect
    }

    it('a steer that missed its turn becomes a queued turn that keeps the rows\' identity: they follow that run and are read when it completes', async () => {
      const w = await finished()
      const run = w.d.engine.listRuns(w.parent.id)[0]
      const effect = steerFor(w, run.runId)
      // The steered run is over, so the steer cannot be taken by a live turn.
      expect(w.d.engine.getRun(run.runId)!.status).toBe('completed')
      ;(w.d.orch as any).executeTurnSteerEffect(effect)
      await waitFor(() => w.adapter.turns.some((turn) => turn.threadId === w.parent.id && turn.prompt.startsWith(RESULT_NOTICE)), 'the queued steer to run')
      const lateRun = w.d.engine.listRuns(w.parent.id).find((entry) => entry.source === 'steer-late')!
      await w.settled(lateRun.runId)
      await waitFor(() => w.d.engine.inbox.get(w.row.inboxId)!.status === 'acknowledged', 'the row to be read')
      expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
      const message = w.d.orch.getMessages(w.parent.id).find((entry) => entry.role === 'user' && entry.content.startsWith(RESULT_NOTICE))!
      expect(message.subagentNotice?.[0]).toMatchObject({ delegationId: w.out.first.delegationId, fullyShown: true })
    })

    it.each([
      ['its turn ended without reading', 'steer-followup'],
      ['came after its turn had ended', 'steer-late']
    ])('a message that %s runs as the work of the runs it comes from, whoever wrote in the thread last', async (_when, source) => {
      const w = await finished()
      const { engine, orch } = w.d
      const mine = engine.delegations.get(w.out.first.delegationId)!.parentRunId
      const hooked = engine.store.createRun({ starter: 'local', threadId: w.parent.id, source: 'schedule', clientRequestId: scheduledReceiptId('job-1', webhookOccurrenceKey('delivery-1')) }).runId
      engine.markTerminal(hooked, 'completed')
      const wakeUp = postNote(engine, 'wake-1', { kind: 'thread_wake', wakeId: 'w1', label: 'At 10:00', brief: 'Look again.', text: 'Look again.', attention: 'needed', setByRun: hooked }, w.parent.id, 'local').row
      /** The turn that delivers the notices of `rows`, or another agent's message, sent into the turn of a person's message `typed`. */
      const delivered = async (typed: string, rows: string[], origin?: AgentOrigin) => {
        const steer = () => {
          const { runId } = engine.listRuns(w.parent.id).find((run) => run.clientRequestId?.startsWith(`send:${typed}:`))!
          const effect = engine.outbox.enqueue({ threadId: w.parent.id, runId, kind: 'turn.steer', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { runId, threadId: w.parent.id, text: 'x', starter: origin ? 'local' : engine.inbox.get(rows[0]!)!.starter, ...(origin ? { origin, permissionMode: 'full' } : { inboxIds: rows }) } })
          engine.inbox.markDelivered(rows, effect.effectId)
          ;(orch as any).executeTurnSteerEffect(effect)
        }
        w.steps[typed] = async () => { if (source === 'steer-followup') steer() }
        await w.say(typed)
        if (source === 'steer-late') steer()
        const turn = () => engine.listRuns(w.parent.id)[0]!
        await waitFor(() => turn().source === source && turn().status === 'completed', 'the turn of the notices')
        return turn().outcome
      }
      expect(await delivered('typed', [w.row.inboxId])).toMatchObject({ noticeRuns: [mine], webhookRooted: false })
      expect(await delivered('typed again', [wakeUp.inboxId])).toMatchObject({ noticeRuns: [hooked], webhookRooted: true })
      expect(await delivered('typed last', [], { kind: 'agent', threadId: w.parent.id, runId: hooked })).toMatchObject({ sentByRun: hooked, webhookRooted: true })
    })
  })

  /** A queue item (`steer-late`) that carries the row, held in the queue by an admitted turn. */
  const queuedWithRow = async () => {
    const w = await finished()
    const run = w.d.engine.listRuns(w.parent.id)[0]
    const effect = w.d.engine.outbox.enqueue({ threadId: w.parent.id, runId: run.runId, kind: 'turn.steer', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { starter: w.row.starter, runId: run.runId, threadId: w.parent.id, text: 'x', inboxIds: [w.row.inboxId] } })
    w.d.engine.inbox.markDelivered([w.row.inboxId], effect.effectId)
    const session = w.d.orch.getOrCreateSession(w.parent.id)
    session.turnAdmitted = true
    ;(w.d.orch as any).enqueueLateSteer(w.parent.id, 'x', { inboxIds: [w.row.inboxId], effectId: effect.effectId }, undefined, undefined, undefined, undefined, { starter: 'local' })
    const [item] = w.d.engine.queue.list(w.parent.id)
    expect(item.internal).toBe(true)
    expect(w.d.orch.listQueue(w.parent.id)).toEqual([])
    return { ...w, item, session, effect }
  }

  describe('a row is delivered by one delivery at a time', () => {
    it('a queued steer drops the rows another delivery took over, and delivers only its own', async () => {
      const w = await finished()
      ;(w.d.orch as any).enqueueForThread(w.parent.id, { content: 'queued text' }, { starter: 'local', source: 'steer-late', inboxIds: [w.row.inboxId] })
      // The row went back to pending and a wake took it: the queue item no longer owns it.
      const wake = w.d.engine.outbox.enqueue({ threadId: w.parent.id, runId: w.d.engine.listRuns(w.parent.id)[0].runId, kind: 'turn.steer', payload: { text: 'x' } })
      w.d.engine.inbox.markDelivered([w.row.inboxId], wake.effectId)
      ;(w.d.orch as any).scheduleQueueDrain(w.d.orch.getOrCreateSession(w.parent.id))
      await waitFor(() => w.d.orch.listQueue(w.parent.id).length === 0, 'the queue to be drained')
      expect(w.adapter.turns.filter((turn) => turn.threadId === w.parent.id && turn.prompt.startsWith(RESULT_NOTICE))).toEqual([])
      expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: wake.effectId })
    })

    it('user queue mutations refuse an internal notice item, leaving it queued and owning its rows', async () => {
      const w = await queuedWithRow()
      expect(w.d.orch.removeQueuedItem(w.parent.id, w.item.id)).toBeNull()
      expect(() => w.d.orch.editQueuedItem(w.parent.id, w.item.id, { content: 'tampered' }, { starter: 'local' })).toThrow(/internal/)
      expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: `queue:${w.item.id}` })
      expect(w.d.engine.queue.list(w.parent.id).map((item) => item.id)).toEqual([w.item.id])
      expect(w.d.orch.listQueue(w.parent.id)).toEqual([])
      w.session.turnAdmitted = false
    })

    it('an internal queued result cannot be promoted to a steer by user queue mutations', async () => {
      const w = await queuedWithRow()
      expect(() => w.d.orch.promoteQueueItemToSteer(w.parent.id, w.item.id)).toThrow(/internal/)
      expect(w.d.engine.queue.list(w.parent.id).map((item) => [item.id, item.intent, item.internal])).toEqual([[w.item.id, 'normal', true]])
      expect(w.d.orch.listQueue(w.parent.id)).toEqual([])
      expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: `queue:${w.item.id}` })
      w.session.turnAdmitted = false
    })
  })

  describe('a steer that has not run when its run ends (the race)', () => {
    /** A parent turn held open; `release` lets it end (`fail`: with an error). */
    const heldTurn = async (outcome: 'completed' | 'failed', options: { executeNow?: boolean } = {}) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const w = await finished('All modules look fine.', undefined)
      w.steps['wait'] = async () => {
        await gate
        if (outcome === 'failed') throw new Error('provider error')
      }
      const turn = w.say('wait')
      turn.catch(() => undefined)
      await waitFor(() => w.d.engine.getActiveRun(w.parent.id) !== null, 'the parent turn to start')
      const run = w.d.engine.getActiveRun(w.parent.id)!
      // Not due for an hour unless asked: the test runs the executor itself, when it wants the steer to run.
      const steer = w.d.engine.outbox.enqueue({ threadId: w.parent.id, runId: run.runId, kind: 'turn.steer', ...(options.executeNow ? {} : { availableAt: new Date(Date.now() + 3_600_000).toISOString() }), payload: { starter: w.row.starter, runId: run.runId, threadId: w.parent.id, text: 'x', inboxIds: [w.row.inboxId] } })
      w.d.engine.inbox.markDelivered([w.row.inboxId], steer.effectId)
      return { ...w, run, steer, release: async () => { release(); await turn.catch(() => undefined) } }
    }
    const noticeTurns = (w: { adapter: { turns: Array<{ threadId: string; prompt: string }> }; parent: { id: string } }) =>
      w.adapter.turns.filter((turn) => turn.threadId === w.parent.id && turn.prompt.startsWith(RESULT_NOTICE))

    it('the run ends first: the result is not lost, and is delivered once when the steer runs', async () => {
      const w = await heldTurn('completed')
      await w.release()
      await w.settled(w.run.runId)
      // The steer has not run: nothing was delivered, so the row and the task are as they were.
      expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: w.steer.effectId })
      expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('result_available')
      ;(w.d.orch as any).executeTurnSteerEffect(w.steer)
      await waitFor(() => w.d.engine.inbox.get(w.row.inboxId)!.status === 'acknowledged', 'the result to be delivered')
      expect(noticeTurns(w)).toHaveLength(1)
      expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
      w.reconciler.runOnce()
      expect(w.d.engine.listRuns(w.parent.id).filter((run) => run.source === 'wake')).toEqual([])
      expect(noticeTurns(w)).toHaveLength(1)
    })
  })

  describe('an unread steer when its run ends (recovery)', () => {
    const held = async (outcome: 'completed' | 'failed' = 'completed', options: { manual?: boolean } = {}) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const w = await finished('All modules look fine.', undefined)
      w.steps['wait'] = async () => {
        await gate
        if (outcome === 'failed') throw new Error('provider error')
      }
      const turn = w.say('wait')
      turn.catch(() => undefined)
      await waitFor(() => w.d.engine.getActiveRun(w.parent.id) !== null, 'the parent turn to start')
      const run = w.d.engine.getActiveRun(w.parent.id)!
      // Due now: the effect worker runs the steer, and the live turn takes it without reading it (`manual`: the test runs it).
      const steer = w.d.engine.outbox.enqueue({ threadId: w.parent.id, runId: run.runId, kind: 'turn.steer', ...(options.manual ? { availableAt: new Date(Date.now() + 3_600_000).toISOString() } : {}), payload: { starter: w.row.starter, runId: run.runId, threadId: w.parent.id, text: 'x', inboxIds: [w.row.inboxId] } })
      w.d.engine.inbox.markDelivered([w.row.inboxId], steer.effectId)
      if (!options.manual) await waitFor(() => w.d.engine.outbox.get(steer.effectId)?.status === 'succeeded', 'the steer to run')
      return { ...w, run, steer, finish: async () => { release(); await turn.catch(() => undefined); await w.settled(run.runId) } }
    }
    const noticeTurns = (w: { adapter: { turns: Array<{ threadId: string; prompt: string }> }; parent: { id: string } }) =>
      w.adapter.turns.filter((turn) => turn.threadId === w.parent.id && turn.prompt.startsWith(RESULT_NOTICE))

    it('a crash after the run ended but before the turn settled loses nothing: the follow-up was queued as the provider finished, and the result arrives once', async () => {
      const w = await held()
      // The run's terminal write comes first and the turn's settlement after it; the process dies in between.
      let statusAtSettlement = ''
      vi.spyOn(w.d.orch as any, 'settleActiveTurn').mockImplementation((session: any, turn: any) => {
        statusAtSettlement = w.d.engine.getRun(w.run.runId)!.status
        if (session.activeTurn === turn) session.activeTurn = null
      })
      await w.finish()
      expect(statusAtSettlement).toBe('completed')
      // The unread steer was handed to its follow-up turn before the run's terminal write: the rows are its, not the steer's.
      expect(w.d.engine.inbox.get(w.row.inboxId)!.deliveredBy).not.toBe(w.steer.effectId)
      await waitFor(() => w.d.engine.inbox.get(w.row.inboxId)!.status === 'acknowledged', 'the follow-up to deliver the result')
      expect(noticeTurns(w)).toHaveLength(1)
      // Boot finds nothing to deliver again.
      w.d.engine.store.db.transaction(() => recoverWakesOnBoot(w.d.engine.store, w.d.engine.outbox, new Date().toISOString()))
      expect(w.reconciler.runOnce().wakes.wakes).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(noticeTurns(w)).toHaveLength(1)
      expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
    })

    it('unread steers go on in the order they arrived: the user\'s text before and after a result steer', async () => {
      const w = await held('completed', { manual: true })
      // A result is the work of the run that asked for it, so it keeps its place among that person's own.
      expect(w.row.starter).toBe('local')
      expect(w.d.orch.steerThread(w.parent.id, 'first plain', undefined, undefined, undefined, undefined, { starter: 'local' })).toBe(true)
      ;(w.d.orch as any).executeTurnSteerEffect(w.steer)
      expect(w.d.orch.steerThread(w.parent.id, 'last plain', undefined, undefined, undefined, undefined, { starter: 'local' })).toBe(true)
      await w.finish()
      await waitFor(() => w.adapter.turns.filter((turn) => turn.threadId === w.parent.id).length >= 5, 'the three follow-ups')
      expect(w.adapter.turns.filter((turn) => turn.threadId === w.parent.id).slice(2).map((turn) => (turn.prompt.startsWith(RESULT_NOTICE) ? 'result' : turn.prompt))).toEqual(['first plain', 'result', 'last plain'])
    })
  })

  describe('recording a queued result delivery', () => {
    it('retries a rolled-back turn start and acknowledges the row and task once', async () => {
      const w = await queuedWithRow()
      w.d.engine.outbox.cancel(w.effect.effectId, new Date().toISOString(), 'test')
      const failed = vi.fn()
      const redirect = w.d.engine.inbox.redirectDelivery.bind(w.d.engine.inbox)
      vi.spyOn(w.d.engine.inbox, 'redirectDelivery').mockImplementationOnce((...args) => {
        redirect(...args)
        failed()
        throw new Error('could not record ownership of the start effect')
      })
      const noticeTurns = () => w.adapter.turns.filter((turn) => turn.threadId === w.parent.id && turn.prompt.startsWith(RESULT_NOTICE))
      w.session.turnAdmitted = false
      ;(w.d.orch as any).scheduleQueueDrain(w.session)
      await waitFor(() => failed.mock.calls.length === 1 && w.d.engine.queue.list(w.parent.id)[0]?.state === 'pending', 'the failed delivery to return to the queue')

      const run = w.d.engine.listRuns(w.parent.id).find((entry) => entry.source === 'steer-late')!
      expect(run.status).toBe('queued')
      expect(w.d.engine.outbox.listForRun(run.runId)).toEqual([])
      expect(noticeTurns()).toEqual([])
      expect(w.d.engine.inbox.get(w.row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: `queue:${w.item.id}` })
      expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('result_available')

      ;(w.d.orch as any).scheduleQueueDrain(w.session)
      await waitFor(() => w.d.engine.inbox.get(w.row.inboxId)!.status === 'acknowledged', 'the rows to be acknowledged')
      expect(w.d.engine.getRun(run.runId)?.status).toBe('completed')
      expect(w.d.engine.queue.list(w.parent.id)).toEqual([])
      expect(w.d.orch.listQueue(w.parent.id)).toEqual([])
      expect(noticeTurns()).toHaveLength(1)
      expect(w.d.engine.delegations.get(w.out.first.delegationId)!.status).toBe('acknowledged')
      ;(w.d.orch as any).recoverQueuedRows()
      recoverWakesOnBoot(w.d.engine.store, w.d.engine.outbox, new Date().toISOString())
      expect(w.reconciler.runOnce().wakes.wakes).toEqual([])
      expect(w.d.engine.listRuns(w.parent.id).filter((run) => run.source === 'wake')).toEqual([])
    })
  })

  describe('a delivery that gives up', () => {
    it('is announced in the thread once, and the result stays readable', async () => {
      const { d, parent, row, out } = await finished()
      const run = d.engine.listRuns(parent.id)[0]
      const steer = () => d.engine.outbox.enqueue({ threadId: parent.id, runId: run.runId, kind: 'turn.steer', payload: { starter: row.starter, runId: run.runId, threadId: parent.id, text: 'x', inboxIds: [row.inboxId] } })
      let effect = steer()
      d.engine.inbox.markDelivered([row.inboxId], effect.effectId)
      // The row has been delivered, and come back, as often as a delivery may; the next failure is the last.
      for (let attempt = 0; attempt < MAX_INBOX_REDELIVERIES; attempt += 1) {
        d.engine.inbox.markPendingAgain([row.inboxId])
        effect = steer()
        d.engine.inbox.markDelivered([row.inboxId], effect.effectId)
      }
      d.engine.outbox.cancel(effect.effectId, new Date().toISOString(), 'test')
      d.engine.store.db.transaction(() => restoreUndeliveredRows(d.engine.store, d.engine.outbox))
      expect(d.engine.inbox.get(row.inboxId)).toMatchObject({ status: 'delivered', payload: { deliveryFailed: true } })
      await waitFor(() => d.orch.getMessages(parent.id).some((message) => message.role === 'system' && message.content.includes('could not be delivered')), 'the notice')
      d.engine.store.db.transaction(() => restoreUndeliveredRows(d.engine.store, d.engine.outbox))
      const notices = d.orch.getMessages(parent.id).filter((message) => message.role === 'system' && message.content.includes('could not be delivered'))
      expect(notices).toHaveLength(1)
      expect(notices[0].content).toContain('subagent "API reviewer"')
      expect(notices[0].content).toContain(out.first.delegationId)
      // The notice offers only what exists: reading the result.
      expect(notices[0].content).not.toMatch(/retry/i)
      expect((d.orch as any).taskStatus(parent.id, { delegationId: out.first.delegationId })).toMatchObject({ status: 'acknowledged', result: { runStatus: 'completed' } })
    })
  })
})
