import { afterEach, describe, expect, it } from 'vitest'
import { cancelQueuedWakes } from '../../src/mms/run/delegation/wake'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('Inbox (SPEC §14.1)', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  it('moves pending → delivered → acknowledged and never back from acknowledged', () => {
    f = delegationFixture()
    const row = f.engine.inbox.append({ starter: 'local', threadId: 't', kind: 'reconcile_notice', payload: { text: 'one' } })
    expect(f.engine.inbox.markDelivered([row.inboxId]).map((next) => next.status)).toEqual(['delivered'])
    expect(f.engine.inbox.listPending('t')).toEqual([])
    expect(f.engine.inbox.markDelivered([row.inboxId])).toEqual([])
    expect(f.engine.inbox.markPendingAgain([row.inboxId]).map((next) => next.status)).toEqual(['pending'])
    expect(f.engine.inbox.markAcknowledged([row.inboxId]).map((next) => next.status)).toEqual(['acknowledged'])
    expect(f.engine.inbox.markPendingAgain([row.inboxId])).toEqual([])
    expect(f.engine.inbox.markDelivered([row.inboxId])).toEqual([])
    expect(f.engine.inbox.get(row.inboxId)!.status).toBe('acknowledged')
    expect(() => f!.engine.inbox.markDelivered(['missing'])).toThrow('Unknown inbox row')
  })

  it('finds the open questions of subagents without reading every row', () => {
    f = delegationFixture()
    const { db } = f.engine.store
    const statement = db.statement.bind(db)
    let sql = ''
    db.statement = (query) => { sql = query; return statement(query) }
    f.engine.inbox.listOpenChildQuestions()
    db.statement = statement
    const plan = db.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail))
    expect(plan.filter((step) => step.startsWith('SCAN') && !step.includes('COVERING INDEX'))).toEqual([])
  })

  describe('a paused thread (SPEC §14.3)', () => {
    /** A parent whose subagent finished, with the wake run rule 4 made for it: its row is delivered by the wake's `turn.start`. */
    const wakeOfFinishedChild = async (fixture: DelegationFixture) => {
      const parent = await fixture.runningRun('parent')
      const child = await fixture.delegate(parent.runId, 'call-1')
      fixture.finish(child.childRunId)
      fixture.engine.markTerminal(parent.runId, 'completed')
      const [wakeRunId] = fixture.reconciler.runOnce().wakes.wakes
      const [row] = fixture.engine.inbox.listForThread('parent')
      return { wakeRunId, row }
    }

    it('releaseRunDeliveries gives back the rows a run delivered, uncounted, and only those', async () => {
      f = delegationFixture()
      const { wakeRunId, row } = await wakeOfFinishedChild(f)
      const other = f.engine.inbox.append({ starter: 'local', threadId: 'parent', kind: 'reconcile_notice', payload: { text: 'unrelated' } })
      f.engine.inbox.markDelivered([other.inboxId], 'queue:somebody-else')
      expect(f.engine.inbox.get(row.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: `effect:${wakeRunId}:turn.start:1` })

      expect(f.engine.inbox.releaseRunDeliveries(wakeRunId)).toEqual([row.inboxId])

      expect(f.engine.inbox.get(row.inboxId)).toMatchObject({ status: 'pending', deliveredBy: null, payload: { releases: 1 } })
      expect(f.engine.inbox.pendingCount(row.inboxId, 'parent')).toBe(1)
      expect(f.engine.inbox.get(other.inboxId)).toMatchObject({ status: 'delivered', deliveredBy: 'queue:somebody-else' })
      expect(f.engine.inbox.releaseRunDeliveries(wakeRunId)).toEqual([])
    })

    it('releaseRunDeliveries leaves a steer the model has not read alone', async () => {
      f = delegationFixture()
      const run = await f.runningRun('parent')
      const row = f.engine.inbox.append({ starter: 'local', threadId: 'parent', kind: 'reconcile_notice', payload: { text: 'steer' } })
      const steer = f.outbox.enqueue({ threadId: 'parent', runId: run.runId, kind: 'turn.steer', payload: {} })
      f.engine.inbox.markDelivered([row.inboxId], steer.effectId)

      expect(f.engine.inbox.releaseRunDeliveries(run.runId)).toEqual([])
      f.engine.inbox.markSteerTaken([row.inboxId], steer.effectId)
      expect(f.engine.inbox.releaseRunDeliveries(run.runId)).toEqual([row.inboxId])
    })

    it('cancelQueuedWakes cancels a wake that has not been claimed: run, effect and delivered rows', async () => {
      f = delegationFixture()
      const { wakeRunId, row } = await wakeOfFinishedChild(f)
      const effectId = `effect:${wakeRunId}:turn.start:1`

      expect(cancelQueuedWakes(f.store, f.outbox, f.now(), 'elsewhere')).toEqual([])
      expect(cancelQueuedWakes(f.store, f.outbox, f.now(), 'parent')).toEqual([wakeRunId])

      expect(f.engine.getRun(wakeRunId)).toMatchObject({ status: 'cancelled' })
      expect(f.outbox.get(effectId)).toMatchObject({ status: 'cancelled', lastError: 'thread_paused' })
      expect(f.engine.inbox.get(row.inboxId)).toMatchObject({ status: 'pending', deliveredBy: null })
      expect(f.store.listEvents('parent').find((event) => event.type === 'reconcile.wake_cancelled')!.payload).toMatchObject({ runId: wakeRunId, reason: 'thread_paused' })
      expect(cancelQueuedWakes(f.store, f.outbox, f.now(), 'parent')).toEqual([])
    })

    it('cancelQueuedWakes leaves a wake that is already claimed to its executor', async () => {
      f = delegationFixture()
      const { wakeRunId, row } = await wakeOfFinishedChild(f)
      // The child's own `turn.start` is older and goes first; claim until the wake's is running.
      let claimed = f.outbox.claimNext('owner', f.now())
      while (claimed && claimed.runId !== wakeRunId) claimed = f.outbox.claimNext('owner', f.now())
      expect(claimed).toMatchObject({ runId: wakeRunId, status: 'running' })

      expect(cancelQueuedWakes(f.store, f.outbox, f.now(), 'parent')).toEqual([])

      expect(f.engine.getRun(wakeRunId)!.status).toBe('queued')
      expect(f.engine.inbox.get(row.inboxId)!.status).toBe('delivered')
    })
  })

  it.each(['pr_update', 'unrecognized_kind'])('keeps stored %s rows out of reads, wake scheduling and retry', (kind) => {
    f = delegationFixture()
    const { inbox, outbox, store } = f.engine
    const run = store.createRun({ starter: 'local', threadId: 'busy', source: 'gui' })
    const effect = outbox.enqueue({ threadId: 'busy', runId: run.runId, kind: 'turn.steer', payload: {} })
    outbox.cancel(effect.effectId, f.now(), 'missed')
    const queuedWake = store.createRun({ starter: 'local', threadId: 'idle', source: 'wake' })
    const wakeEffect = outbox.enqueue({
      threadId: 'idle', runId: queuedWake.runId, kind: 'turn.start',
      payload: { kind: 'wake', threadId: 'idle', runId: queuedWake.runId, inboxIds: ['old-wake'] }
    })
    const insert = store.db.statement(
      'INSERT INTO inbox(inbox_id, thread_id, kind, payload, status, created_at, delivered_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    try {
      // The current schema permits the retired kind. A newer schema could permit another kind too.
      store.db.database.exec('PRAGMA ignore_check_constraints = ON')
      insert.run('old-pending', 'idle', kind, '{}', 'pending', f.now(), null)
      insert.run('old-delivered', 'busy', kind, '{}', 'delivered', f.now(), effect.effectId)
      insert.run('old-wake', 'idle', kind, '{}', 'delivered', f.now(), wakeEffect.effectId)
    } finally {
      store.db.database.exec('PRAGMA ignore_check_constraints = OFF')
    }
    const current = inbox.append({ starter: 'local', threadId: 'busy', kind: 'reconcile_notice', payload: { text: 'current' } })
    expect(inbox.getMany(['old-pending', current.inboxId, 'old-delivered'])).toEqual([current])
    expect(inbox.listForThread('busy')).toEqual([current])
    expect(inbox.listThreadsWithPending()).toEqual(['busy'])
    expect(f.reconciler.runOnce().wakes).toEqual({
      wakes: [expect.any(String)], steers: [], restored: [], cancelled: [queuedWake.runId]
    })
    expect(f.engine.getRun(queuedWake.runId)?.status).toBe('cancelled')
    expect(store.db.statement("SELECT status FROM inbox WHERE inbox_id = 'old-delivered'").get()).toEqual({ status: 'delivered' })
  })
})
