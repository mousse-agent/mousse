/**
 * A window's cheap check reads a thread's turn with `thread.snapshot` `statusOnly`: the answer has the turn, the
 * activity and the transcript's mark, and builds nothing else. The mark equals the one a full answer carries while
 * nothing changed, and changes with any change a window would show. It is read from the session's revision: a status
 * read never walks the messages, however long the thread is.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { testHarness } from '../src/mms/run/testkit/harness'
import { piAdapter } from './run/phase6Fixture'
import type { ChatMessage } from '../src/shared/types'

const message = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'assistant', content, timestamp: '2026-12-01T12:00:00.000Z', ...extra }) as ChatMessage

describe('thread.snapshot statusOnly', () => {
  let home: string
  let mms: MousseMainService
  const ctx = () => ({ mms, globalSequence: () => 7 })

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-status-only-')))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    // Startup queue recovery loads every unsettled thread's session; let it finish before the test makes threads.
    await new Promise((resolve) => setTimeout(resolve, 100))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it('answers the turn, activity and transcript mark without building the rest of a snapshot', async () => {
    const thread = mms.threads.createThread('Shown', undefined, undefined, { started: true })
    mms.threads.mutateThreadData(thread.id, () => ({ messages: [message('u1', 'Fix it', { role: 'user' }), message('a1', 'Done')] }))
    mms.orchestrator.getOrCreateSession(thread.id)
    const full = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id }) as { messagesMark?: string; messages: ChatMessage[] }
    expect(full.messages.map((row) => row.id)).toEqual(['u1', 'a1'])

    // The expensive parts of a snapshot: none of them may run for a status read.
    const builders = [
      vi.spyOn(mms.threadRuntimes, 'getOrHydrate'),
      vi.spyOn(mms.ptyManager, 'list'),
      vi.spyOn(mms.questions, 'listShownForThread'),
      vi.spyOn(mms.threads, 'loadMessageQueue')
    ]
    const status = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as Record<string, unknown>
    for (const builder of builders) expect(builder).not.toHaveBeenCalled()
    expect(Object.keys(status).sort()).toEqual(['activeTurn', 'activity', 'messagesMark', 'revision', 'turnHeld', 'turnState'])
    expect(typeof status.activity).toBe('string')
    expect(status).toMatchObject({ activeTurn: { active: false, running: false }, turnState: { threadId: thread.id, phase: 'idle' }, revision: 7 })
    // Nothing changed since the full read: the window that holds that transcript is current.
    expect(status.messagesMark).toBe(full.messagesMark)
  })

  it('gives no mark for a thread that is not loaded, so a window reads it in full', async () => {
    const thread = mms.threads.createThread('Unloaded', undefined, undefined, { started: true })
    expect(mms.orchestrator.hasSession(thread.id)).toBe(false)
    const status = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as Record<string, unknown>
    expect(status.messagesMark).toBeUndefined()
    expect(mms.orchestrator.hasSession(thread.id)).toBe(false)
  })

  it('reads no message of a long thread, and a full read does', async () => {
    const thread = mms.threads.createThread('Long', undefined, undefined, { started: true })
    const rows = Array.from({ length: 2000 }, (_, index) => message(`m${index}`, `line ${index} `.repeat(20), { role: index % 2 ? 'assistant' : 'user' }))
    mms.threads.mutateThreadData(thread.id, () => ({ messages: rows }))
    mms.orchestrator.getOrCreateSession(thread.id)
    const full = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id }) as { messagesMark?: string }
    // Every message the session holds counts the fields read from it from here on.
    let reads = 0
    const session = (mms.orchestrator as unknown as { loadedSession(id: string): { messages: ChatMessage[] } }).loadedSession(thread.id)
    const counted = session.messages.map((row) => new Proxy(row, { get(target, key, receiver) { reads += 1; return Reflect.get(target, key, receiver) } }))
    for (let index = 0; index < counted.length; index += 1) session.messages[index] = counted[index]

    const status = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as Record<string, unknown>
    expect(reads).toBe(0)
    expect(status.messagesMark).toBe(full.messagesMark)
    // The probe sees reads: a full answer walks the messages it sends.
    await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, newest: 50 })
    expect(reads).toBeGreaterThan(0)
  })

  it('changes the mark when a value a loaded transcript shows becomes a secret, and the next full read masks it', async () => {
    const value = 'sk-test-Q7r2Vb9Lm4Xc8Np1'
    const thread = mms.threads.createThread('Pasted', undefined, undefined, { started: true })
    mms.threads.mutateThreadData(thread.id, () => ({ messages: [message('u1', `use ${value}`, { role: 'user' })] }))
    mms.orchestrator.getOrCreateSession(thread.id)
    const held = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id }) as { messagesMark?: string; messages: ChatMessage[] }
    expect(held.messages[0].content).toContain(value)

    mms.secretVault.store('TEST_KEY', value, { keep: 'thread', threadId: thread.id })
    const status = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as { messagesMark?: string }
    expect(status.messagesMark).not.toBe(held.messagesMark)
    const full = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id }) as { messagesMark?: string; messages: ChatMessage[] }
    expect(full.messages[0].content).not.toContain(value)

    // Using or deleting a secret masks nothing new: the window keeps the transcript it holds.
    const settled = (await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as { messagesMark?: string }).messagesMark
    expect(settled).toBe(full.messagesMark)
    mms.secretVault.markUsed('TEST_KEY')
    mms.secretVault.delete('TEST_KEY')
    expect((await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as { messagesMark?: string }).messagesMark).toBe(settled)
  })

  it('keeps the mark when the steer poll reads the queue again and finds it unchanged', async () => {
    const thread = mms.threads.createThread('Polled', undefined, undefined, { started: true })
    mms.orchestrator.getOrCreateSession(thread.id)
    const orchestrator = mms.orchestrator as unknown as { loadedSession(id: string): object; refreshSessionQueueFromDisk(session: object, opts?: { poll?: boolean }): void }
    const session = orchestrator.loadedSession(thread.id)
    orchestrator.refreshSessionQueueFromDisk(session)
    const before = mms.orchestrator.transcriptMark(thread.id)
    orchestrator.refreshSessionQueueFromDisk(session, { poll: true })
    expect(mms.orchestrator.transcriptMark(thread.id)).toBe(before)
  })

  it('changes the mark with every message and queue change a window is sent, and keeps it while nothing changes', async () => {
    const provider = mms.providerAuth.models.getProviders().find((item) => mms.providerAuth.models.getModels(item.id).length)!
    const model = mms.providerAuth.models.getModels(provider.id)[0]
    vi.spyOn(mms.providerAuth, 'has').mockReturnValue(true)
    vi.spyOn(mms.providerAuth.models, 'getAuth').mockResolvedValue({ apiKey: 'synthetic' } as never)
    const settings = mms.settings.get()
    mms.settings.set({ provider: { llmProvider: provider.id, model: model.id }, integrations: {
      ...settings.integrations, tools: { enabled: false, enabledTools: [] },
      skills: { ...settings.integrations.skills, enabled: false }, mcp: { ...settings.integrations.mcp, enabled: false }
    } })
    const thread = mms.threads.createThread('Marked')
    const markNow = async () => (await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id, transcript: false, statusOnly: true }) as { messagesMark?: string }).messagesMark

    // While the turn runs, the person queues a message, edits it and takes it back out.
    const queueSteps: Array<() => void> = []
    mms.orchestrator.setHarness(testHarness({ adapters: [piAdapter(async () => {
      const item = mms.orchestrator.enqueueForThread(thread.id, { content: 'and then this' }, { source: 'gui' })
      queueSteps.push(() => mms.orchestrator.editQueuedItem(thread.id, item.id, { content: 'and then THIS' }))
      queueSteps.push(() => { mms.orchestrator.removeQueuedItem(thread.id, item.id) })
      for (const step of queueSteps) step()
      return 'Done.'
    })], profileHome: mms.getProfileHomeDir() }))

    // Every event that tells a window the transcript or queue changed comes with a mark it has not seen.
    const seen: string[] = []
    let unmarked = 0
    const heard = (event: { threadId?: string }) => {
      if (event.threadId !== thread.id) return
      const mark = mms.orchestrator.transcriptMark(thread.id)
      if (!mark) { unmarked += 1; return }
      seen.push(mark)
    }
    const events = ['thread-message', 'thread-message-updated', 'thread-messages', 'queue-updated'] as const
    for (const name of events) mms.orchestrator.on(name, heard)
    try {
      await dispatchMethod(ctx(), 'orchestrator.send', { threadId: thread.id, content: 'First prompt.', mode: 'agent' })
    } finally {
      for (const name of events) mms.orchestrator.off(name, heard)
    }
    expect(queueSteps).toHaveLength(2)
    expect(unmarked).toBe(0)
    // Added the prompt and the reply, updated the reply, and three queue changes at least.
    expect(seen.length).toBeGreaterThanOrEqual(6)
    for (let index = 1; index < seen.length; index += 1) expect(seen[index]).not.toBe(seen[index - 1])

    // Nothing changes: the status read and a full read agree, and keep agreeing.
    const settled = await markNow()
    const full = await dispatchMethod(ctx(), 'thread.snapshot', { threadId: thread.id }) as { messagesMark?: string; messages: ChatMessage[] }
    expect(full.messages.map((row) => row.content)).toEqual(['First prompt.', 'Done.'])
    expect(full.messagesMark).toBe(settled)
    expect(await markNow()).toBe(settled)

    // A message removed outside a turn (Undo hides the turn and resends the transcript) changes it too.
    const history = await dispatchMethod(ctx(), 'actions.list', { threadId: thread.id }) as { journalGeneration: number; undoTarget?: { turnId: string } }
    await dispatchMethod(ctx(), 'actions.undoLatest', { threadId: thread.id, expectedJournalGeneration: history.journalGeneration, expectedTurnId: history.undoTarget!.turnId })
    expect(mms.orchestrator.getMessages(thread.id).filter((row) => !row.hidden)).toEqual([])
    expect(await markNow()).not.toBe(settled)
  }, 60_000)
})
