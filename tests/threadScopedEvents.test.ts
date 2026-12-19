import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { piAdapter } from './run/phase6Fixture'
import { createOrchestrator, startOrchestratorWorker } from './run/testOrchestrator'
import { testHarness } from '../src/mms/run/testkit/harness'
import { ProfileDatabase } from '../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../src/mms/run/RunEngine'
import { RunStore } from '../src/mms/run/RunStore'
import type { ChatMessage } from '../src/shared/types'

describe('thread-scoped orchestrator conversation events', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let engine: RunEngine

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-scoped-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })) })
    orch = createOrchestrator(home, store, [], engine)
    startOrchestratorWorker(orch, engine)
  })

  afterEach(async () => {
    await orch.shutdown()
    orch.detachRunEngine()
    engine.store.db.close()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('keeps internal queue provenance durable but out of transcript presentation', () => {
    const thread = store.createThread('Internal')
    orch.bindThread(thread.id, [], undefined, [])
    const session = orch.getOrCreateSession(thread.id)
    const added: ChatMessage[] = []
    orch.on('thread-message', ({ message }: { message: ChatMessage }) => added.push(message))

    const internal = orch as unknown as {
      sessionAls: { run: <T>(session: unknown, fn: () => T) => T }
      acceptTurnUserInput: (
        session: unknown,
        content: string,
        images: undefined,
        display: boolean,
        runId: string | undefined,
        queueItemId: string
      ) => void
    }
    internal.sessionAls.run(session, () => {
      internal.acceptTurnUserInput(session, 'automatic report', undefined, false, undefined, 'internal-queue-id')
    })

    expect(orch.getMessages(thread.id)).toEqual([])
    expect(orch.getMessagesForPersistence(thread.id)).toEqual([
      expect.objectContaining({
        content: 'automatic report',
        hidden: true,
        queueItemId: 'internal-queue-id'
      })
    ])
    expect(added).toEqual([])
  })

  // Automatic notices (e.g. a complete_task outcome) are stored inbox rows on the thread that
  // produced them; reconciler rule 4 wakes that thread (SPEC §14.3).
  it('stores automatic notices in the inbox of their originating threads', async () => {
    const selected = store.createThread('Selected')
    const background = store.createThread('Background')
    orch.bindThread(selected.id, [], undefined, [])
    const internal = orch as unknown as {
      sessionAls: { run: <T>(session: unknown, fn: () => T) => T }
      postThreadNotice: (message: string) => void
    }
    internal.sessionAls.run(orch.getOrCreateSession(selected.id), () => internal.postThreadNotice('selected update'))
    internal.sessionAls.run(orch.getOrCreateSession(background.id), () => internal.postThreadNotice('background update'))

    const text = (threadId: string) => engine.inbox.listPending(threadId).map((row) => (row.payload as { text: string }).text)
    expect(text(selected.id)).toEqual(['selected update'])
    expect(text(background.id)).toEqual(['background update'])
    expect(engine.inbox.listPending(selected.id)[0].kind).toBe('reconcile_notice')
    expect(store.loadMessageQueue(selected.id)).toEqual([])
    expect(store.loadMessageQueue(background.id)).toEqual([])
  })

  it("ends a turn in a long thread by sending only the turn's rows, to merge, never the whole transcript", async () => {
    const thread = store.createThread('Long thread')
    const earlier: ChatMessage[] = Array.from({ length: 300 }, (_, index) => ({
      id: `old-${index}`,
      role: index % 2 ? 'assistant' : 'user',
      content: `earlier ${index}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    }))
    store.saveThreadData(thread.id, { messages: earlier, agents: [], tasks: [] })
    orch.setHarness(testHarness({ adapters: [piAdapter(() => 'the answer')], profileHome: home }))
    const syncs: Array<{ threadId: string; messages: ChatMessage[]; partial?: boolean; replace?: boolean }> = []
    orch.on('thread-messages', (payload) => syncs.push(payload))

    await orch.runRemoteTurn(thread.id, 'one more question', store)

    // The lists sent once the answer was written: the turn's end.
    const turnEnd = syncs.filter((sync) => sync.threadId === thread.id && sync.messages.some((message) => message.content === 'the answer'))
    expect(turnEnd).toHaveLength(1)
    expect(turnEnd[0]).toMatchObject({ partial: true })
    expect(turnEnd[0].replace).toBeUndefined()
    const sent = turnEnd[0].messages
    expect(sent.some((message) => message.id.startsWith('old-'))).toBe(false)
    expect(sent.some((message) => message.role === 'user' && message.content === 'one more question')).toBe(true)
    expect(sent.some((message) => message.role === 'assistant' && message.content === 'the answer')).toBe(true)
    // Every row the turn added is in it, so one lost on the way still shows.
    const added = orch.getMessages(thread.id).filter((message) => !message.id.startsWith('old-'))
    expect(sent.map((message) => message.id)).toEqual(added.map((message) => message.id))
  })
})
