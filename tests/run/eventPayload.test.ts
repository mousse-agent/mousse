import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { readRunResultText } from '../../src/mms/run/delegation/hold'
import { Delegations } from '../../src/mms/run/Delegations'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { PACK_MIN_BYTES, payloadText, restoreTextPayloads } from '../../src/mms/run/eventPayload'
import { eventsPass } from '../../src/mms/run/forgetInBatches'
import { forgetThreadText } from '../../src/mms/run/forgetThreadText'
import { Inbox } from '../../src/mms/run/Inbox'
import { RunStore } from '../../src/mms/run/RunStore'
import type { Starter } from '../../src/shared/accessByPerson'

/**
 * Inputs that change what happens to an event: its type (listed, or not), its size (each side of the threshold), its text
 * (repetitive, beyond ASCII, or nothing to gain), the row's age (before the column, or after), a damaged value, and who
 * opens the database (this build, one before the column, one again after going back).
 */
const long = (word: string) => `${word} words 字🙂 "quoted"\n`.repeat(200)
const BEFORE = RUN_MIGRATIONS.filter((migration) => migration.version <= 40)

describe('large run events are stored compressed', () => {
  let home: string
  let db: ProfileDatabase
  let failing = false

  const connect = () => (db = new ProfileDatabase({ profileHome: home, checkpointIntervalMs: 0, fault: (point) => { if (failing && point === 'transaction.beforeCommit') throw new Error('disk gone') } }))
  const open = () => { connect(); return new RunStore(db) }
  const reopen = () => { db.close(); return open() }
  const rows = () => db.database.prepare('SELECT * FROM thread_events ORDER BY seq').all()
  const packed = () => rows().filter((row) => row.packed instanceof Uint8Array)

  beforeEach(() => { failing = false; home = mkdtempSync(join(tmpdir(), 'mousse-event-payload-')) })
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }) })

  it.each([
    ['attempt.status', 'a long text', { status: 'running', text: long('kept') }, true],
    ['effect.status', 'a long text', { payload: { text: long('kept') } }, true],
    ['delegation.status', 'a long text', { result: { text: long('kept') } }, true],
    ['inbox.status', 'a long text', { inboxId: 'i', status: 'pending', payload: { text: long('kept') } }, true],
    ['effect.status', 'one byte under the threshold', { text: 'x'.repeat(PACK_MIN_BYTES - 12) }, false],
    ['effect.status', 'the threshold', { text: 'x'.repeat(PACK_MIN_BYTES - 11) }, true],
    ['run.status', 'a long text SQL may read', { status: 'starting', text: long('kept') }, false],
    ['run.result', 'a long final reply', { text: long('kept') }, false],
    ['agent.action', 'a long text SQL may read', { action: 'created_thread', text: long('kept') }, false]
  ])('%s with %s reads back whole after a restart', (type, _what, payload, compressed) => {
    const store = open()
    store.appendEvent({ threadId: 't', type, payload })
    expect(packed()).toHaveLength(compressed ? 1 : 0)
    expect(reopen().listEvents('t').map((event) => event.payload)).toEqual([payload])
  })

  it('a subagent’s long final reply, a wait’s answer, is still found', () => {
    const store = open()
    const run = store.createRun({ starter: 'local', threadId: 't', source: 'gui' })
    store.appendEvent({ threadId: 't', runId: run.runId, type: 'run.result', payload: { text: long('reply') } })
    expect(readRunResultText(store, 't', run.runId)).toBe(long('reply'))
  })

  it('a long notice’s deliveries are still counted', () => {
    const inbox = new Inbox(open())
    const row = inbox.append({ starter: 'local', threadId: 't', kind: 'reconcile_notice', payload: { text: long('notice') } })
    expect(packed()).toHaveLength(1)
    expect(inbox.pendingCount(row.inboxId, 't')).toBe(1)
    // A write that leaves the status as it was is not a delivery.
    inbox.patchPayload(row.inboxId, { noticeShown: true })
    expect(packed()).toHaveLength(2)
    expect(inbox.pendingCount(row.inboxId, 't')).toBe(1)
  })

  it('an event whose transaction fails leaves nothing behind, and the next one is stored', () => {
    const store = open()
    failing = true
    expect(() => store.appendEvent({ threadId: 't', type: 'effect.status', payload: { text: long('lost') } })).toThrow()
    failing = false
    store.appendEvent({ threadId: 't', type: 'effect.status', payload: { text: long('kept') } })
    expect(reopen().listEvents('t').map((event) => event.payload)).toEqual([{ text: long('kept') }])
  })

  describe('deleting a thread for good', () => {
    const holding = (text: string) => rows().filter((row) => payloadText(row).includes(text) || String(row.payload).includes(text)).length

    it('takes its text out of compressed events, and leaves other threads’ alone', async () => {
      const store = open()
      const outbox = new EffectOutbox(store)
      const inbox = new Inbox(store)
      for (const [threadId, word] of [['gone', 'secret'], ['kept', 'other']] as const) {
        const { runId } = store.createRun({ starter: 'local', threadId, source: 'gui' })
        outbox.recordDone({ threadId, runId, kind: 'turn.steer', payload: { text: long(word) } })
        inbox.append({ starter: 'local', threadId, kind: 'reconcile_notice', payload: { text: long(word) } })
      }
      const others = holding('other words')
      expect([holding('secret words'), others, packed().length]).toEqual([3, 3, 6])

      // A batch smaller than one event still finishes.
      const run = { batch: { rows: 2, bytes: 1 } }
      await outbox.forgetThread('gone', run)
      await forgetThreadText(store, 'gone', run)

      expect([holding('secret words'), holding('other words')]).toEqual([0, others])
      expect(packed().map((row) => row.thread_id)).toEqual(['kept', 'kept', 'kept'])
    })

    it.each(['a codec this build does not know', 'cut short'])('takes a notice about it out of its parent’s events when that one is %s, and leaves the parent’s own', async (damage) => {
      const store = open()
      const inbox = new Inbox(store)
      const about = inbox.append({ starter: 'local', threadId: 'parent', kind: 'reconcile_notice', payload: { kind: 'child_lacks', childThreadId: 'gone', tool: long('secret') } })
      const own = inbox.append({ starter: 'local', threadId: 'parent', kind: 'reconcile_notice', payload: { text: long('other') } })
      db.database.exec(`UPDATE thread_events SET packed = ${damage === 'cut short' ? 'substr(packed, 1, 40)' : "CAST(x'09' || substr(packed, 2) AS BLOB)"}`)
      await forgetThreadText(store, 'gone')
      const left = rows().filter((row) => row.type === 'inbox.status')
      expect(left.map((row) => [JSON.parse(String(row.payload)).inboxId, row.packed instanceof Uint8Array])).toEqual([[about.inboxId, false], [own.inboxId, true]])
    })

    it('takes a task’s damaged result out of its parent’s events, and leaves the parent’s other task’s', async () => {
      const store = open()
      const delegations = new Delegations(store, new Inbox(store))
      const task = (childThreadId: string, word: string) => {
        const childRunId = store.createRun({ starter: 'local', threadId: childThreadId, source: 'delegation' }).runId
        const created = delegations.create({ parentThreadId: 'parent', parentRunId: 'run:thread:parent:ordinal:1', childThreadId, childRunId, prompt: 'brief', wake: 'always' })
        return delegations.publish(created, { runStatus: 'completed', runId: childRunId, text: long(word) }).delegationId
      }
      const gone = task('gone', 'secret')
      const other = task('other', 'other')
      db.database.exec('UPDATE thread_events SET packed = substr(packed, 1, 40)')
      await forgetThreadText(store, 'gone')
      const left = rows().filter((row) => row.type === 'delegation.status' && String(row.payload).includes(gone))
      expect(left.length).toBeGreaterThan(0)
      expect(left.every((row) => row.packed === null)).toBe(true)
      expect(packed().filter((row) => row.type === 'delegation.status').map((row) => JSON.parse(String(row.payload)).delegationId)).toEqual([other])
    })

    it('blanks a compressed event that cannot be read', async () => {
      const store = open()
      const { runId } = store.createRun({ starter: 'local', threadId: 'gone', source: 'gui' })
      new EffectOutbox(store).recordDone({ threadId: 'gone', runId, kind: 'turn.steer', payload: { text: long('secret') } })
      db.database.prepare("UPDATE thread_events SET packed = substr(packed, 1, 40) WHERE packed IS NOT NULL").run()
      expect(() => store.listEvents('gone')).toThrow()
      await new EffectOutbox(store).forgetThread('gone')
      expect(packed()).toHaveLength(0)
      expect(store.listEvents('gone').length).toBeGreaterThan(1)
    })
  })

  it('a batch of a delete takes one more large event only while what the events hold fits it', async () => {
    const store = open()
    const { runId } = store.createRun({ starter: 'local', threadId: 'gone', source: 'gui' })
    for (const word of ['a', 'b', 'c']) new EffectOutbox(store).recordDone({ threadId: 'gone', runId, kind: 'turn.steer', payload: { text: word.repeat(600_000) } })
    const pass = eventsPass(db, 'gone', 'effect.status', 'payload', () => ({ forgotten: true }))
    const batches: number[] = []
    for (let cursor: unknown, done = false; !done;) {
      const result = pass.step(cursor, { rows: 200, bytes: 1_000_000 })
      batches.push(result.changed)
      cursor = result.next
      done = result.done
    }
    // Each holds 600 kB, so no two share a batch, however little they take compressed.
    expect(batches.filter(Boolean).length).toBeGreaterThanOrEqual(3)
    expect(Math.max(...batches)).toBe(1)
    expect(packed()).toHaveLength(0)
  })

  describe('builds from before the column', () => {
    const events = [{ text: long('first') }, { text: 'short' }, { text: long('second') }]
    const asBefore = () => { db.close(); connect().migrate(BEFORE) }
    const readBefore = () => db.database.prepare('SELECT payload FROM thread_events ORDER BY seq').all().map((row) => JSON.parse(String(row.payload)))

    it('their events stay as they are after the upgrade and read back', () => {
      connect().migrate(BEFORE)
      db.database.prepare("INSERT INTO thread_events(thread_id, type, payload, created_at) VALUES('t', 'effect.status', ?, '2026-12-01')").run(JSON.stringify(events[0]))
      const store = reopen()
      store.appendEvent({ threadId: 't', type: 'effect.status', payload: events[2] })
      expect(rows().map((row) => row.packed === null)).toEqual([true, false])
      expect(store.listEvents('t').map((event) => event.payload)).toEqual([events[0], events[2]])
    })

    it('they refuse the database, open it after it went back with nothing lost, and it upgrades again', () => {
      const store = open()
      for (const payload of events) store.appendEvent({ threadId: 't', type: 'effect.status', payload })
      expect(asBefore).toThrow(expect.objectContaining({ code: 'downgrade_unsupported' }))

      reopen()
      db.database.prepare("INSERT INTO moved_commands VALUES('t', 'c1', 't1', 'npm test', NULL, NULL, 1, NULL, NULL)").run()
      expect(restoreTextPayloads(db)).toBe(2)
      asBefore()
      expect(db.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'moved_commands'").get()!.n).toBe(0)
      expect(readBefore()).toEqual(events)
      expect(reopen().listEvents('t').map((event) => event.payload)).toEqual(events)
    })

    it('who started a run or a notice: not known for older rows, gone again after going back, and nothing else changes', () => {
      connect().migrate(RUN_MIGRATIONS.filter((migration) => migration.version <= 42))
      const raw = (sql: string) => db.database.prepare(sql).all().map(({ starter: _starter, ...row }) => row)
      const kept = () => [raw('SELECT * FROM runs ORDER BY ordinal'), raw('SELECT * FROM inbox ORDER BY inbox_id')]
      db.database.prepare("INSERT INTO runs(run_id, thread_id, ordinal, status, source, requested_at) VALUES('run-old', 't', 1, 'completed', 'gui', '2026-12-01')").run()
      db.database.prepare("INSERT INTO inbox(inbox_id, thread_id, kind, payload, status, created_at) VALUES('note-old', 't', 'reconcile_notice', '{}', 'pending', '2026-12-01')").run()

      const store = reopen()
      expect(store.getRun('run-old')!.starter).toBe('unknown')
      expect(new Inbox(store).get('note-old')!.starter).toBe('unknown')
      const starter = `nod_${'7'.repeat(26)}` as Starter
      const { runId } = store.createRun({ starter, threadId: 't', source: 'gui' })
      const { inboxId } = new Inbox(store).append({ starter, threadId: 't', kind: 'reconcile_notice', payload: { text: 'new' } })
      const again = reopen()
      expect(again.getRun(runId)!.starter).toBe(starter)
      expect(new Inbox(again).get(inboxId)!.starter).toBe(starter)

      const before = kept()
      restoreTextPayloads(db)
      asBefore()
      expect(kept()).toEqual(before)
      for (const table of ['runs', 'inbox'])
        expect(db.database.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, 'starter')).toBeUndefined()

      const upgraded = reopen()
      expect(db.userVersion()).toBe(44)
      expect(upgraded.getRun(runId)!.starter).toBe('unknown')
      expect(new Inbox(upgraded).get(inboxId)!.starter).toBe('unknown')
    })

    it('going back past a damaged event changes nothing', () => {
      const store = open()
      for (const payload of events) store.appendEvent({ threadId: 't', type: 'effect.status', payload })
      db.database.prepare('UPDATE thread_events SET packed = substr(packed, 1, 40) WHERE seq = 3').run()
      const before = rows()
      expect(() => restoreTextPayloads(db)).toThrow()
      expect(rows()).toEqual(before)
      expect(db.userVersion()).toBe(44)
    })
  })
})
