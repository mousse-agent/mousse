/**
 * Issue #3979: a message a Stop left held never starts by itself, so it does not block editing a prompt, switching to
 * another version, Undo or Redo. It stays in the queue, and no turn sends it into the changed conversation: only the
 * person does. A message that starts by itself still blocks them.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationBranchService } from '../src/mms/actions/ConversationBranchService'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { HELD_BACK_ERROR, holdForChangedHistory, normalizeQueuedMessages, releaseStopHold } from '../src/mms/queue/ThreadMessageQueue'
import { testHarness } from '../src/mms/run/testkit/harness'
import type { ConversationBranch } from '../src/shared/threadActions'
import type { PromptHistory, RestoreReview } from '../src/shared/promptHistory'
import type { QueuedMessage, ScheduledJob } from '../src/shared/types'
import { gitFoundationFixture } from './fixtures/gitFoundation'
import { piAdapter } from './run/phase6Fixture'
import { PI_TEST_CAPABILITIES } from './support/piStub'

describe('changing the conversation while a stopped message waits', { timeout: 60_000 }, () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  /** What the agent was asked, in order. */
  let asked: string[]
  beforeEach(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    vi.spyOn(mms.orchestrator, 'capabilitiesForThread').mockReturnValue(PI_TEST_CAPABILITIES as never)
    asked = []
    const provider = mms.providerAuth.models.getProviders().find((item) => mms.providerAuth.models.getModels(item.id).length > 0)!
    mms.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: mms.providerAuth.models.getModels(provider.id)[0].id } })
    mms.orchestrator.setHarness(testHarness({ adapters: [piAdapter((input) => {
      const prompt = input.prompt.trim().split('\n').at(-1)!
      asked.push(prompt)
      if (prompt !== 'Slow') { writeFileSync(join(input.cwd!, 'value.txt'), `${prompt}\n`); return `Did ${prompt}` }
      return new Promise<string>((resolve) => input.signal.addEventListener('abort', () => resolve(''), { once: true }))
    })], profileHome: mms.getProfileHomeDir() }))
  }, 30_000)
  afterEach(async () => { vi.restoreAllMocks(); await mms.stop(); f.dispose() })

  /** A thread with finished turns for `done`, then a turn that was stopped with "Later" waiting behind it. */
  const stoppedWithLater = async (...done: string[]) => {
    const thread = mms.threads.createThread('Held', mms.projects.openProject(f.repo).id)
    const call = <T>(method: string, params: Record<string, unknown> = {}) => dispatchMethod({ mms, globalSequence: () => 0 }, method, { threadId: thread.id, ...params }) as Promise<T>
    const idle = () => vi.waitFor(() => expect(mms.orchestrator.isActiveTurnRunning(thread.id)).toBe(false), 20_000)
    const send = async (content: string, more: Record<string, unknown> = {}) => { await call('orchestrator.send', { content, mode: 'agent', ...more }); await idle() }
    const queue = () => mms.runEngine.queue.list(thread.id)
    const history = () => call<PromptHistory & { actions: Array<{ id: string; turnId: string }> }>('actions.list')
    for (const content of done) await send(content)
    const slow = call('orchestrator.send', { content: 'Slow', mode: 'agent' })
    await vi.waitFor(() => expect(asked).toContain('Slow'), 20_000)
    await call('orchestrator.send', { content: 'Later', mode: 'agent' })
    await mms.orchestrator.stopThread(thread.id, 'user')
    await Promise.resolve(slow).catch(() => undefined)
    await idle()
    await vi.waitFor(() => expect(queue()).toMatchObject([{ content: 'Later', heldAfterStop: true }]))
    /** Held by the Stop alone again, as before any change, so the next change has to hold it itself. */
    const heldByStopOnly = () => { mms.runEngine.queue.mutate(thread.id, (items) => items.map(({ heldForChangedHistory: _held, ...item }) => item)) }
    return { thread, call, send, queue, history, idle, heldByStopOnly }
  }
  /** Long enough for a queue that goes on to start its next turn. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400))

  it('an edited prompt goes, and neither its turn nor the next one sends the held message; Send now does, once', async () => {
    const { call, send, queue, history, idle } = await stoppedWithLater('First')
    const { branch } = await call<{ branch: ConversationBranch }>('actions.fork', { actionId: (await history()).actions[0].id, at: 'start', activate: true, name: 'Edited' })
    await send('First, edited', { conversationBranchId: branch.id })
    await settle()
    expect(asked).toEqual(['First', 'Slow', 'First, edited'])
    expect(queue()).toMatchObject([{ content: 'Later', state: 'pending', heldAfterStop: true, heldForChangedHistory: true }])

    await send('Next')
    await settle()
    expect(asked).toEqual(['First', 'Slow', 'First, edited', 'Next'])

    // Back on the first version it waits there too.
    await call('actions.activateBranch', { conversationBranchId: 'main' })
    await settle()
    expect(asked).toHaveLength(4)
    expect(mms.orchestrator.promoteQueueItem(queue()[0].threadId, queue()[0].id)).toEqual({ ok: true })
    await vi.waitFor(() => expect(asked).toContain('Later'), 20_000)
    await idle()
    expect(queue()).toEqual([])
    expect(asked.filter((prompt) => prompt === 'Later')).toHaveLength(1)
  })

  it('Undo and Redo go ahead and leave the message held', async () => {
    const { call, send, queue, history, heldByStopOnly } = await stoppedWithLater('First')
    // A stopped turn has no Undo of its own; the edited prompt's finished turn has.
    const { branch } = await call<{ branch: ConversationBranch }>('actions.fork', { actionId: (await history()).actions[0].id, at: 'start', activate: true, name: 'Edited' })
    await send('First, edited', { conversationBranchId: branch.id })
    const before = await history()
    expect(before.undoTarget).toBeDefined()
    heldByStopOnly()
    const undo = (reviewedDiffSha?: string) => call<Partial<RestoreReview>>('actions.undoLatest', { expectedJournalGeneration: before.undoTarget!.journalGeneration, reviewedDiffSha })
    const review = await undo()
    if (review.diffSha) await undo(review.diffSha)
    expect(asked).toHaveLength(3)
    const undone = await history()
    expect(undone.redoTarget).toBeDefined()
    expect(queue()).toMatchObject([{ content: 'Later', heldAfterStop: true, heldForChangedHistory: true }])
    heldByStopOnly()
    await call('actions.redo', { expectedJournalGeneration: undone.redoTarget!.journalGeneration })
    expect(queue()).toMatchObject([{ content: 'Later', heldAfterStop: true, heldForChangedHistory: true }])
    expect((await history()).undoTarget).toBeDefined()

    await send('Next')
    await settle()
    expect(asked).toEqual(['First', 'Slow', 'First, edited', 'Next'])
    expect(queue()).toMatchObject([{ content: 'Later', heldAfterStop: true, heldForChangedHistory: true }])
  })

  it('nothing changes when the queue cannot be saved: not the version, not the conversation', async () => {
    const { thread, call, send, queue, history, heldByStopOnly } = await stoppedWithLater('First')
    const versions = async () => [(await history()).actions.length, new ConversationBranchService(mms.threads.getThreadDir(thread.id)!).list().map((branch) => [branch.id, branch.lifecycle])]
    const before = [await versions(), mms.orchestrator.getMessages(thread.id)]
    const full = vi.spyOn(mms.runEngine.queue, 'mutate').mockImplementation(() => { throw new Error('disk full') })
    const edit = async () => call<{ branch: ConversationBranch }>('actions.fork', { actionId: (await history()).actions[0].id, at: 'start', activate: true, name: 'Edited' })
    await expect(edit()).rejects.toThrow('disk full')
    expect([await versions(), mms.orchestrator.getMessages(thread.id)]).toEqual(before)
    full.mockRestore()
    expect(queue()[0].heldForChangedHistory).toBeUndefined()

    // The same for a switch: here back to the first version, with a message held on the edited one.
    const { branch } = await edit()
    await send('First, edited', { conversationBranchId: branch.id })
    heldByStopOnly()
    const edited = [await versions(), mms.orchestrator.getMessages(thread.id)]
    vi.spyOn(mms.runEngine.queue, 'mutate').mockImplementation(() => { throw new Error('disk full') })
    await expect(call('actions.activateBranch', { conversationBranchId: 'main' })).rejects.toThrow('disk full')
    expect([await versions(), mms.orchestrator.getMessages(thread.id)]).toEqual(edited)
  })

  it('a repeating job whose message is held this way ends that run, and Run now starts a new one', async () => {
    const { thread, call, queue, history, idle } = await stoppedWithLater('First')
    const { job } = await call<{ job: ScheduledJob }>('scheduled.create', { input: { name: 'Nightly', prompt: 'Check', schedule: { kind: 'interval', minutes: 1440, display: 'every day' }, threadId: thread.id } })
    const slow = call('orchestrator.send', { content: 'Slow', mode: 'agent' })
    await vi.waitFor(() => expect(asked.filter((prompt) => prompt === 'Slow')).toHaveLength(2), 20_000)
    await call('scheduled.run', { id: job.id })
    await vi.waitFor(() => expect(queue().at(-1)?.origin?.kind).toBe('schedule'), 20_000)
    await mms.orchestrator.stopThread(thread.id, 'user')
    await Promise.resolve(slow).catch(() => undefined)
    await idle()
    // Held by the Stop, its run waits with it.
    await expect(call('scheduled.run', { id: job.id })).rejects.toThrow('already has a run waiting in the queue')

    await call('actions.fork', { actionId: (await history()).actions[0].id, at: 'start', activate: true, name: 'Edited' })
    // The scheduler looks once a minute; here at once.
    mms.scheduled.wake()
    await vi.waitFor(() => expect(mms.scheduled.getJob(job.id)).toMatchObject({ pendingOccurrence: undefined, lastError: HELD_BACK_ERROR }), 20_000)
    await call('scheduled.run', { id: job.id })
    await vi.waitFor(() => { mms.scheduled.wake(); expect(mms.scheduled.getJob(job.id)?.lastStatus).toBe('ok') }, { timeout: 20_000, interval: 300 })
    expect(queue().filter((entry) => entry.heldForChangedHistory).map((entry) => entry.origin?.kind ?? 'person')).toEqual(['person', 'schedule'])
  })

  it('/clear leaves the message held: no turn sends it into the cleared context', async () => {
    const { call, send, queue } = await stoppedWithLater('First')
    await call('threads.clearContext')
    await send('Next')
    await settle()
    expect(asked).toEqual(['First', 'Slow', 'Next'])
    expect(queue()).toMatchObject([{ content: 'Later', heldForChangedHistory: true }])
  })

  it('a message that starts by itself still blocks the edit and Undo', async () => {
    const { thread, call, queue, history } = await stoppedWithLater('First')
    mms.runEngine.queue.mutate(thread.id, releaseStopHold)
    const { actions, undoTarget, undoUnavailableReason } = await history()
    expect([undoTarget, undoUnavailableReason]).toEqual([undefined, 'Wait for active or queued work to finish.'])
    await expect(call('actions.fork', { actionId: actions[0].id, at: 'start', activate: true })).rejects.toMatchObject({ code: 'thread_busy' })
    expect(queue()).toMatchObject([{ content: 'Later' }])
    expect(queue()[0].heldForChangedHistory).toBeUndefined()
  })
})

describe('what a changed conversation holds in the queue', () => {
  const item = (id: string, order: number, more: Partial<QueuedMessage> = {}): QueuedMessage =>
    ({ id, threadId: 't', content: id, enqueuedAt: '2026-01-01T00:00:00.000Z', order, intent: 'normal', state: 'pending', ...more })
  const held = (items: QueuedMessage[]) => items.filter((entry) => entry.heldForChangedHistory).map((entry) => entry.id)

  it('keeps what a Stop holds through the next turn and a restart, and lets internal work go on', () => {
    const items = holdForChangedHistory([item('a', 1, { heldAfterStop: true }), item('notice', 2, { heldAfterStop: true, internal: true }), item('b', 3)])
    expect(held(items)).toEqual(['a'])
    const released = releaseStopHold(normalizeQueuedMessages(JSON.parse(JSON.stringify(items))))
    expect(released.filter((entry) => entry.heldAfterStop).map((entry) => entry.id)).toEqual(['a'])
    expect(held(released)).toEqual(['a'])
  })

  it('holds what waits behind a message kept for Retry, which the edited prompt’s turn would let go', () => {
    const failure = { reason: 'No folder', at: '2026-01-01T00:00:00.000Z', retryable: true } as Parameters<typeof holdForChangedHistory>[1]
    expect(held(holdForChangedHistory([item('a', 1), item('now', 2, { sentNow: true })], failure))).toEqual(['a'])
    expect(held(holdForChangedHistory([item('a', 1)], { ...failure!, passed: true }))).toEqual([])
    expect(held(holdForChangedHistory([item('a', 1)]))).toEqual([])
  })
})
