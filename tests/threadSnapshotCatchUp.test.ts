/**
 * A reader of a loaded thread takes `thread.snapshot`, then catches up with `thread.changesSince` from its `seq`
 * (`docs/thread-storage.md`: removals first, then each message replaces the one with its id or is added). Claim: once
 * the session's own changes are saved, what the reader holds is what the thread database holds. Nothing committed is
 * lost, nothing removed stays, and no message shows twice.
 *
 * Inputs. Writers: the loaded session (its own saves, as the profile makes them), another writer of the same database
 * (another process; here a second store with its own cache), and the same store written around the session (a
 * scheduled result is delivered this way). Changes: a message added, a held message edited, a held message removed.
 * The session's own state at that moment: nothing unsaved, a held message replaced or changed in place and not saved,
 * one changed while its save is being written, an unchanged copy saved. Shapes: a row the session repaired when it
 * loaded (a compaction left streaming), two rows sharing an id. Order: a session save landing after the snapshot read
 * the database and before it answered.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import type { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { ThreadRuntimeManager } from '../src/mms/runtime/ThreadRuntimeManager'
import { UnseenDoneStore } from '../src/mms/runtime/UnseenDoneStore'
import { PtyManager } from '../src/mms/terminals/PtyManager'
import type { ChatMessage } from '../src/shared/types'
import { createOrchestrator } from './run/testOrchestrator'

type Snapshot = { messages: ChatMessage[]; seq?: number; epoch?: number }
type Changes = { messages: ChatMessage[]; removed: string[]; reset: boolean; seq: number; epoch: number }

const at = (second: number): string => new Date(Date.UTC(2026, 11, 21, 12, 0, second)).toISOString()
const m1: ChatMessage = { id: 'm1', role: 'user', content: 'first', timestamp: at(0) }
const m2: ChatMessage = { id: 'm2', role: 'user', content: 'second', timestamp: at(1) }

interface Fixture {
  store: ThreadDataStore
  orch: OrchestratorService
  id: string
  /** Saves the session's transcript as the profile does. */
  persist: () => void
  /** Another writer of the same database: a second store with its own cache. */
  elsewhere: () => ThreadDataStore
}

describe('thread.snapshot then thread.changesSince on a loaded thread', () => {
  let home: string
  let previousHome: string | undefined
  let fixture: Fixture
  let ctx: never

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-snapshot-catch-up-')))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const store = new ThreadDataStore(new ProjectManager())
    const orch = createOrchestrator(home, store)
    const questions = new UserQuestionService()
    const ptyManager = new PtyManager()
    const runtimes = new ThreadRuntimeManager()
    runtimes.attach({ threadStore: store, orchestrator: orch, ptyManager, questions, unseenDone: new UnseenDoneStore(home) })
    ctx = { mms: { threads: store, threadRuntimes: runtimes, orchestrator: orch, questions, ptyManager, runEngine: (orch as unknown as { runEngine: unknown }).runEngine }, globalSequence: () => 1 } as never
    const id = store.createThread('Catch-up', undefined, undefined, { started: true }).id
    fixture = {
      store,
      orch,
      id,
      persist: () => { store.mutateThreadData(id, () => orch.transcriptForSave(id)) },
      elsewhere: () => {
        store.flushStandaloneIndex()
        return new ThreadDataStore(new ProjectManager())
      }
    }
  })

  afterEach(() => {
    fixture.store.closeThreadStorage()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })

  /** A reader as `docs/thread-storage.md` describes it: removals first, then each message replaces its id or is added. */
  class Reader {
    messages: ChatMessage[] = []
    cursor: { seq: number; epoch?: number } = { seq: 0 }

    async open(): Promise<void> {
      const snapshot = await dispatchMethod(ctx, 'thread.snapshot', { threadId: fixture.id }) as Snapshot
      expect(snapshot.seq).toBeTypeOf('number')
      this.messages = snapshot.messages
      this.cursor = { seq: snapshot.seq!, epoch: snapshot.epoch }
      await this.catchUp()
    }

    async catchUp(): Promise<void> {
      const changes = await dispatchMethod(ctx, 'thread.changesSince', { threadId: fixture.id, ...this.cursor }) as Changes
      expect(changes.reset).toBe(false)
      const gone = new Set(changes.removed)
      this.messages = this.messages.filter((message) => !gone.has(message.id))
      for (const message of changes.messages) {
        const index = this.messages.findIndex((held) => held.id === message.id)
        if (index >= 0) this.messages[index] = message
        else this.messages.push(message)
      }
      this.cursor = { seq: changes.seq, epoch: changes.epoch }
    }

    shown(): Array<[string, string]> {
      return this.messages.map((message) => [message.id, String(message.content)])
    }
  }

  /** What the thread database holds, read by a store that never held the thread. */
  function stored(): Array<[string, string]> {
    return fixture.elsewhere().loadThreadData(fixture.id).messages.filter((message) => !message.hidden).map((message) => [message.id, String(message.content)])
  }

  /** The session gets m1 and saves it, as a turn does. */
  function start(): void {
    const session = fixture.orch.getOrCreateSession(fixture.id)
    session.messages = [...session.messages, { ...m1 }]
    fixture.persist()
  }

  const editElsewhere = (content: string): void => {
    fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: current.messages.map((m) => (m.id === 'm1' ? { ...m, content } : m)) }))
  }

  // Each row: what happens after the session saved m1, whether the session then holds a change not saved yet, and what
  // the database holds at the end (after the session saved that change, when it had one).
  const rows: Array<[string, () => void | Promise<void>, { unsaved: boolean; end: Array<[string, string]> }]> = [
    ['another writer adds a message', () => {
      fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: [...current.messages, m2] }))
    }, { unsaved: false, end: [['m1', 'first'], ['m2', 'second']] }],
    ['another writer adds a message, then the session saves', () => {
      fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: [...current.messages, m2] }))
      fixture.persist()
    }, { unsaved: false, end: [['m1', 'first'], ['m2', 'second']] }],
    ['the same store adds a message around the session', () => {
      fixture.store.mutateThreadData(fixture.id, (current) => ({ messages: [...current.messages, m2] }))
    }, { unsaved: false, end: [['m1', 'first'], ['m2', 'second']] }],
    ['another writer edits a held message', () => editElsewhere('first, edited'), { unsaved: false, end: [['m1', 'first, edited']] }],
    ['another writer edits a message after the session saved an unchanged copy of it', () => {
      const session = fixture.orch.getOrCreateSession(fixture.id)
      session.messages = session.messages.map((m) => ({ ...m }))
      fixture.persist()
      editElsewhere('first, edited')
    }, { unsaved: false, end: [['m1', 'first, edited']] }],
    ['another writer removes a held message', () => {
      fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: current.messages.filter((m) => m.id !== 'm1') }))
    }, { unsaved: false, end: [] }],
    ['another writer edits a message the session replaced and has not saved', () => {
      const session = fixture.orch.getOrCreateSession(fixture.id)
      session.messages = session.messages.map((m) => (m.id === 'm1' ? { ...m, content: 'first, unsaved' } : m))
      editElsewhere('first, edited')
    }, { unsaved: true, end: [['m1', 'first, unsaved']] }],
    ['another writer edits a message the session changed in place and has not saved', () => {
      fixture.orch.getOrCreateSession(fixture.id).messages[0]!.content = 'first, unsaved'
      editElsewhere('first, edited')
    }, { unsaved: true, end: [['m1', 'first, unsaved']] }],
    ['another writer edits a message the session changed while its save was being written', async () => {
      const held = fixture.orch.getOrCreateSession(fixture.id).messages[0]!
      held.content = 'first, saving'
      await fixture.store.mutateThreadDataInBackground(fixture.id, () => {
        const patch = fixture.orch.transcriptForSave(fixture.id)
        // Right after the save worked out what to write and sent it, before the write is answered.
        void Promise.resolve().then(() => { held.content = 'first, unsaved' })
        return patch
      })
      editElsewhere('first, edited')
    }, { unsaved: true, end: [['m1', 'first, unsaved']] }]
  ]

  it.each(rows)('the reader ends with the stored transcript when %s', async (_name, change, expected) => {
    start()
    await change()
    expect(fixture.orch.getMessages(fixture.id).map((m) => m.id)).toEqual(['m1'])
    const reader = new Reader()
    await reader.open()
    // A change the session has not saved reaches the reader once the session saves it.
    if (expected.unsaved) {
      fixture.persist()
      await reader.catchUp()
    }
    expect(stored()).toEqual(expected.end)
    expect(reader.shown()).toEqual(expected.end)
  })

  // The cursor moves with the session's own saves: a reader is not sent again what the session already showed it.
  it('after the session saves, catching up from its snapshot sends nothing again', async () => {
    start()
    const snapshot = await dispatchMethod(ctx, 'thread.snapshot', { threadId: fixture.id }) as Snapshot
    const changes = await dispatchMethod(ctx, 'thread.changesSince', { threadId: fixture.id, seq: snapshot.seq, epoch: snapshot.epoch }) as Changes
    expect(snapshot.messages.map((m) => m.id)).toEqual(['m1'])
    expect(changes.messages).toEqual([])
  })

  // Past a few hundred rows changed since the session last matched the database, the read checks the session's ids
  // instead of sending every changed row.
  it('a reader gets every message when many were added around the session', async () => {
    start()
    const added = Array.from({ length: 300 }, (_, i): ChatMessage => ({ id: `x${i}`, role: 'user', content: `added ${i}`, timestamp: at(10) }))
    fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: [...current.messages, ...added] }))
    const reader = new Reader()
    await reader.open()
    expect(reader.shown()).toHaveLength(301)
    expect(reader.shown()).toEqual(stored())
  })

  it('a row the session repaired when it loaded goes when another writer removes it', async () => {
    // A compaction a stopped daemon left streaming: loading the session settles it and saves that.
    fixture.store.mutateThreadData(fixture.id, () => ({
      messages: [{ ...m1 }, { id: 'c1', role: 'assistant', kind: 'context_compaction', streaming: true, content: 'Compacting…', timestamp: at(2) } as ChatMessage]
    }))
    fixture.orch.getOrCreateSession(fixture.id)
    expect(stored().map(([id]) => id)).toEqual(['m1', 'c1'])
    fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: current.messages.filter((m) => m.id !== 'c1') }))
    const reader = new Reader()
    await reader.open()
    expect(reader.shown()).toEqual(stored())
    expect(stored()).toEqual([['m1', 'first']])
  })

  it('two rows sharing an id leave nothing behind when another writer removes them', async () => {
    const session = fixture.orch.getOrCreateSession(fixture.id)
    session.messages = [{ ...m1 }, { id: 'dup', role: 'user', content: 'one', timestamp: at(1) }, { id: 'dup', role: 'user', content: 'two', timestamp: at(2) }]
    fixture.persist()
    fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: current.messages.filter((m) => m.id !== 'dup') }))
    const reader = new Reader()
    await reader.open()
    expect(stored()).toEqual([['m1', 'first']])
    expect(reader.shown()).toEqual(stored())
  })

  it('a message the session lacks, edited by another writer after the snapshot read it while the session saves, arrives edited', async () => {
    start()
    fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: [...current.messages, m2] }))
    const read = fixture.store.readTranscriptAgainst.bind(fixture.store)
    let raced = false
    fixture.store.readTranscriptAgainst = async (...args) => {
      const result = await read(...args)
      if (!raced) {
        raced = true
        fixture.elsewhere().mutateThreadData(fixture.id, (current) => ({ messages: current.messages.map((m) => (m.id === 'm2' ? { ...m, content: 'second, edited' } : m)) }))
        fixture.persist()
      }
      return result
    }
    const reader = new Reader()
    await reader.open()
    expect(raced).toBe(true)
    expect(stored()).toEqual([['m1', 'first'], ['m2', 'second, edited']])
    expect(reader.shown()).toEqual(stored())
  })

  it('a session save landing while the snapshot reads the database shows once, as saved', async () => {
    start()
    const read = fixture.store.readTranscriptAgainst.bind(fixture.store)
    let saved = false
    fixture.store.readTranscriptAgainst = async (...args) => {
      const result = await read(...args)
      // After the database was read, before the snapshot answers: the session changes m1 and saves it.
      if (!saved) {
        saved = true
        fixture.orch.getOrCreateSession(fixture.id).messages[0]!.content = 'first, saved later'
        fixture.persist()
      }
      return result
    }
    const reader = new Reader()
    await reader.open()
    expect(saved).toBe(true)
    expect(reader.shown()).toEqual([['m1', 'first, saved later']])
    expect(reader.shown()).toEqual(stored())
  })
})
