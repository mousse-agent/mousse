/**
 * What happens to the messages waiting in a thread's queue when its turn ends: every way a turn can end, for every kind
 * of turn. A Stop holds them, also after a restart; a shutdown starts nothing before the restart; after any other end
 * they run once, in order.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MmsRemoteBackend } from '../../src/mms/bridge/remote/MmsBackend'
import { RemoteApi } from '../../src/mms/bridge/remote/RemoteApi'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { systemClock } from '../../src/mms/net/clock'
import type { RpcContext } from '../../src/mms/net/contracts'
import type { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { UnseenDoneStore } from '../../src/mms/runtime/UnseenDoneStore'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { newId, type NodeId } from '../../src/shared/net/ids'
import type { TurnState } from '../../src/shared/types'
import type { WorkflowChatRun } from '../../src/shared/workflowChat'
import { queueWaitOf } from '../../src/renderer/components/QueuedMessages'
import { holdTurnStarts, piAdapter, waitFor, type ScriptedAdapter } from './phase6Fixture'
import { createOrchestrator } from './testOrchestrator'

vi.setConfig({ testTimeout: 30_000 })

const TURN = 'the turn'
const WORKFLOW = '/review'
const INVOCATION = '00000000-0000-4000-8000-000000000001'
type Method = 'orchestrator.send' | 'orchestrator.abort' | 'queue.enqueue'

describe('the queue once a turn has ended', () => {
  let home: string
  let store: ThreadDataStore
  let orch: OrchestratorService
  let adapter: ScriptedAdapter
  let api: RemoteApi
  let threadId: string
  /** What ran, in order: each prompt, and `/review` each time a workflow is started. Not the restart's own continuation. */
  let ran: string[]
  /** Every start of a workflow fails from here on. */
  let cannotStart: boolean
  /** Ends the turn under test: its provider's reply, or its workflow's start. */
  let finish: { resolve: () => void; reject: (error: Error) => void } | undefined

  /** A turn that is aborted still goes on until `finish`. */
  let slowToEnd: boolean
  /** Resolves when the test says so, and at once when the turn is aborted: nothing gives a Stop time to do the rest. */
  const untilFinished = (signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    finish = { resolve, reject }
    signal.addEventListener('abort', () => { if (!slowToEnd) resolve() }, { once: true })
  })

  const start = () => {
    adapter = piAdapter(async (input) => {
      // A message a restart kept from starting runs with a note in front of it.
      if (/^The Mousse daemon restarted before this turn started/.test(input.prompt)) ran.push(input.prompt.split('\n\n').at(-1)!)
      else if (!input.prompt.startsWith('The Mousse daemon restarted')) ran.push(input.prompt)
      if (input.prompt === TURN || input.prompt === 'before') await untilFinished(input.signal)
      return `reply to ${input.prompt}`
    })
    orch = createOrchestrator(home, store, [adapter])
    orch.setPersistCallback((id) => {
      if (!id) return
      const { agents, tasks } = store.loadThreadData(id)
      store.saveThreadData(id, { messages: orch.getMessages(id), agents, tasks, contextState: orch.getContextStateForSave(id) })
    })
    const run: WorkflowChatRun = { invocationId: INVOCATION, profileId: 'p', threadId, definitionId: 'd', revisionId: 'r', runId: 'run-1', title: 'Review', state: 'succeeded' }
    orch.setWorkflowChatExecutor({
      prepare: async (_thread, input) => ({ content: input.content, workflowInvocationId: INVOCATION }),
      // As the real one: stopped before it starts it refuses, once it starts it goes on to its answer.
      execute: async (_invocation, _thread, _original, signal) => {
        if (signal.aborted) throw new Error('Workflow start cancelled before admission')
        ran.push(WORKFLOW)
        if (!cannotStart) await untilFinished(signal)
        if (cannotStart) throw new Error('it broke')
        return run
      },
      observe: async () => ({ snapshot: { manifest: { state: 'succeeded' } } as never, aborted: false }),
      abandon: () => undefined
    } as never)
    api = new RemoteApi(new MmsRemoteBackend({ orchestrator: orch, threads: store } as never), systemClock)
  }

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-queue-ends-')))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager(), home)
    threadId = store.createThread('Queue').id
    ran = []
    finish = undefined
    cannotStart = false
    slowToEnd = false
    start()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    finish?.resolve()
    await orch.shutdown(5_000)
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  const restart = async () => {
    await orch.shutdown(5_000)
    start()
    orch.recoverAndDrainPendingQueues()
    orch.scheduleStartupQueueRecovery()
  }

  /** A call from the phone. `link` closes as the phone goes away. */
  const phone = (method: Method, params: Record<string, unknown>, link = new AbortController(), id = newId('rpc')) =>
    api.methods().find((entry) => entry.method === method)!.handle({ threadId, ...params }, {
      id, caller: { node: 'phone-1' as NodeId, user: 'owner' }, signal: link.signal, deadlineAt: Date.now() + 60_000
    } as unknown as RpcContext)

  const waiting = () => orch.listQueue(threadId).map((item) => [item.content, item.heldAfterStop === true])
  const idle = () => !orch.isActiveTurnRunning(threadId)
  /** Long enough for anything the end of a turn starts to have started. */
  const quiet = () => new Promise<void>((resolve) => setTimeout(resolve, 150))

  /** A turn that runs until `finish`, and what only its own phone can do to it. */
  interface Running { answer: Promise<unknown>; closeLink?: () => void; stopFromPhone: () => Promise<unknown> }
  const fromWindow = (answer: Promise<unknown>): Running => ({ answer, stopFromPhone: () => phone('orchestrator.abort', { run: newId('rpc') }) })
  const fromPhone = (content: string): Running => {
    const link = new AbortController()
    const run = newId('rpc')
    return {
      answer: phone('orchestrator.send', { content }, link, run),
      closeLink: () => link.abort(),
      stopFromPhone: () => phone('orchestrator.abort', { run })
    }
  }
  const workflowInput = { content: WORKFLOW, workflowInvocationId: INVOCATION }

  const TURNS: Record<string, { runs: string; begin: () => Promise<Running> }> = {
    'a turn from a window': { runs: TURN, begin: async () => fromWindow(orch.send(TURN, false, { threadId })) },
    'a turn from a phone': { runs: TURN, begin: async () => fromPhone(TURN) },
    'a workflow from a window': { runs: WORKFLOW, begin: async () => fromWindow(orch.send(workflowInput, false, { threadId })) },
    'a workflow from a phone': { runs: WORKFLOW, begin: async () => fromPhone(WORKFLOW) },
    'a workflow from the queue': {
      runs: WORKFLOW,
      begin: async () => {
        const before = orch.send('before', false, { threadId })
        await waitFor(() => ran.length === 1, 'the turn before the workflow')
        expect((await orch.send(workflowInput, false, { threadId, forceQueue: true })).queued).toBe(true)
        ran = []
        finish!.resolve()
        return fromWindow(before)
      }
    }
  }

  /** `typed` on the computer while the turn runs; `added` by a phone, which asks for the queue to go on. */
  const QUEUES: Record<string, string[]> = { 'one message typed': ['typed'], 'one typed and one added by a phone': ['typed', 'added'] }

  const runningWithQueue = async (turn: string, queue: string[]): Promise<Running> => {
    const { runs, begin } = TURNS[turn]!
    const running = await begin()
    running.answer.catch(() => undefined)
    await waitFor(() => ran.includes(runs), 'the turn to run')
    expect((await orch.send('typed', false, { threadId })).queued).toBe(true)
    if (queue.includes('added')) expect(await phone('queue.enqueue', { content: 'added' })).toMatchObject({ ok: true })
    expect(waiting()).toEqual(queue.map((content) => [content, false]))
    ran = []
    return running
  }

  const ended = async (running: Running) => {
    await running.answer.catch(() => undefined)
    await quiet()
  }
  const drained = async (expected: string[]) => {
    await waitFor(() => ran.length >= expected.length && idle(), 'the queue to drain', 3_000).catch(() => undefined)
    await quiet()
    expect(ran).toEqual(expected)
    expect(waiting()).toEqual([])
  }

  const STOPS: Record<string, (running: Running) => Promise<unknown>> = {
    'the window': async () => orch.stopThread(threadId, 'user'),
    'the phone': (running) => running.stopFromPhone()
  }
  const stopped = async (turn: string, queue: string[], by: string) => {
    const running = await runningWithQueue(turn, queue)
    await STOPS[by]!(running)
    await ended(running)
    await waitFor(idle, 'the stopped turn to end')
  }

  const cases = Object.keys(TURNS).flatMap((turn) => Object.keys(QUEUES).map((queue) => [turn, queue] as const))
  describe.each(cases)('%s, %s', (turn, queueName) => {
    const queue = QUEUES[queueName]!
    const held = queue.map((content) => [content, true])

    it.each(Object.keys(STOPS))('stopped from %s: all of it is held, also after a restart', async (by) => {
      await stopped(turn, queue, by)
      expect(ran).toEqual([])
      expect(waiting()).toEqual(held)

      await restart()
      await quiet()
      expect(ran).toEqual([])
      expect(waiting()).toEqual(held)
    })

    it.each(Object.keys(STOPS))('stopped from %s, then a new message: it runs first and the held ones follow', async (by) => {
      await stopped(turn, queue, by)
      await orch.send('new', false, { threadId })
      await drained(['new', ...queue])
    })

    it.each(Object.keys(STOPS))('stopped from %s, then Send now on a held message: it runs, and the rest follows', async (by) => {
      await stopped(turn, queue, by)
      orch.promoteQueueItem(threadId, orch.listQueue(threadId).at(-1)!.id)
      await drained([...queue].reverse())
    })

    it('completed: all of it runs once, in order', async () => {
      const running = await runningWithQueue(turn, queue)
      finish!.resolve()
      await ended(running)
      await drained(queue)
    })

    it('shut down: nothing runs before the restart, then all of it once, in order', async () => {
      const running = await runningWithQueue(turn, queue)
      await orch.shutdown(5_000)
      await ended(running)
      expect(ran).toEqual([])

      await restart()
      await drained(queue)
    })

    it.runIf(turn !== 'a workflow from the queue')('failed: all of it runs once, in order', async () => {
      const running = await runningWithQueue(turn, queue)
      finish!.reject(new Error('it broke'))
      await ended(running)
      await drained(queue)
    })

    it.runIf(turn.endsWith('from a phone'))('its phone\'s link closed: all of it runs once, in order', async () => {
      const running = await runningWithQueue(turn, queue)
      running.closeLink!()
      await ended(running)
      await drained(queue)
    })
  })

  it.each(['a turn from a phone', 'a workflow from a phone'])('%s whose link closed, stopped before it has ended: all of it is held', async (turn) => {
    slowToEnd = true
    const running = await runningWithQueue(turn, ['typed', 'added'])
    running.closeLink!()
    await orch.stopThread(threadId, 'user')
    finish!.resolve()
    await ended(running)
    await waitFor(idle, 'the stopped turn to end')
    expect(ran).toEqual([])
    expect(waiting()).toEqual([['typed', true], ['added', true]])
  })

  // The one end that asks for nothing: two messages that cannot start would take turns without end.
  it('a workflow from the queue that cannot start goes back to it, and is tried again only when the queue next runs', async () => {
    const running = await runningWithQueue('a workflow from the queue', ['typed'])
    cannotStart = true
    finish!.reject(new Error('it broke'))
    await ended(running)
    expect(ran).toEqual([])
    expect(waiting()).toEqual([[WORKFLOW, false], ['typed', false]])
    // Nothing holds the thread: the queue does not say that it waits for something.
    expect(orch.listQueue(threadId).map((item) => item.waitsFor)).toEqual([undefined, undefined])
    expect(queueWaitOf(orch.listQueue(threadId))).toBeNull()

    await phone('queue.enqueue', { content: 'added' })
    await quiet()
    expect(ran).toEqual([WORKFLOW])
    expect(waiting()).toEqual([[WORKFLOW, false], ['typed', false], ['added', false]])
  })

  it('a workflow from the queue that is stopped and then cannot start is held with the rest', async () => {
    const running = await runningWithQueue('a workflow from the queue', ['typed'])
    cannotStart = true
    await orch.stopThread(threadId, 'user')
    await ended(running)
    await waitFor(idle, 'the stopped turn to end')
    expect(waiting()).toEqual([[WORKFLOW, true], ['typed', true]])

    await restart()
    await quiet()
    expect(ran).toEqual([])
  })

  it.each([['typed', false], ['added with Queue', true]])('a workflow from the queue that is stopped and then cannot start lets a message %s after the Stop run', async (_how, forceQueue) => {
    slowToEnd = true
    const running = await runningWithQueue('a workflow from the queue', ['typed'])
    cannotStart = true
    await orch.stopThread(threadId, 'user')
    expect((await orch.send('new', false, { threadId, forceQueue })).queued).toBe(true)
    finish!.resolve()
    await ended(running)
    await waitFor(() => ran.length > 0 && idle(), 'the new message to run', 3_000).catch(() => undefined)
    await quiet()
    // Its turn lifts the hold, so the workflow is tried once more after it.
    expect(ran).toEqual(['new', WORKFLOW])
    expect(waiting()).toEqual([[WORKFLOW, false], ['typed', false]])
  })

  // It runs once the stop is over, lifts the hold, and goes back behind what the Stop held: that is next, not itself.
  it('a workflow sent after a Stop that cannot start lets what the Stop held run', async () => {
    slowToEnd = true
    const running = await runningWithQueue('a turn from a window', ['typed'])
    await orch.stopThread(threadId, 'user')
    await orch.send(workflowInput, false, { threadId, forceQueue: true })
    cannotStart = true
    finish!.resolve()
    await ended(running)
    await waitFor(() => ran.length >= 3 && idle(), 'the held message to run', 3_000).catch(() => undefined)
    await quiet()
    expect(ran).toEqual([WORKFLOW, 'typed', WORKFLOW])
    expect(waiting()).toEqual([[WORKFLOW, false]])
  })

  const AFTER_STOP: Record<string, () => Promise<unknown>> = {
    typed: () => orch.send('new', false, { threadId }),
    'sent to steer': () => orch.send('new', false, { threadId, steer: true }),
    'added by a phone': () => phone('queue.enqueue', { content: 'new' })
  }
  it.each(Object.keys(AFTER_STOP))('a message %s after a Stop runs first after a restart that comes before the stopped turn has ended', async (how) => {
    slowToEnd = true
    const running = await runningWithQueue('a turn from a window', ['typed'])
    await orch.stopThread(threadId, 'user')
    await AFTER_STOP[how]!()
    const down = orch.shutdown(5_000)
    finish!.resolve()
    await down
    await ended(running)
    expect(ran).toEqual([])

    await restart()
    await drained(['new', 'typed'])
  })

  it('a message on its way when Mousse shuts down runs first after the restart, also in a queue a Stop held', async () => {
    await stopped('a turn from a window', ['typed'], 'the window')
    // Its turn is still being set up.
    vi.spyOn(orch, 'waitForThreadFolders').mockImplementation(async (_thread, _folders, signal) => {
      await new Promise((resolve) => signal!.addEventListener('abort', resolve, { once: true }))
      return 'aborted'
    })
    expect(await phone('queue.enqueue', { content: 'new' })).toMatchObject({ ok: true })
    await waitFor(() => !idle(), 'the turn to be set up')

    await restart()
    await drained(['new', 'typed'])
  })

  const SENT: Record<string, () => Promise<unknown>> = {
    'from a window': () => orch.send('new', false, { threadId }),
    'from a phone': () => phone('orchestrator.send', { content: 'new' }),
    'from an agent': () => orch.send('new', false, { threadId, agent: { from: { threadId: 'elsewhere', title: 'Other' } } as never }),
    'from a schedule': () => orch.send('new', false, { threadId, schedule: { jobId: 'job', occurrenceKey: 'now' } }),
    'added by a phone': () => phone('queue.enqueue', { content: 'new' })
  }
  describe.each(Object.keys(SENT))('a message %s after a Stop, with its turn still being set up', (how) => {
    // The drive answers only when the test says so, whatever is stopped meanwhile.
    const settingUp = async () => {
      await stopped('a turn from a window', ['typed'], 'the window')
      let answer = () => {}
      const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementation(async () => {
        await new Promise<void>((resolve) => { answer = resolve })
        return 'aborted'
      })
      const sent = SENT[how]!().catch(() => undefined)
      await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
      return async (shutdown: boolean) => {
        const down = shutdown ? orch.shutdown(5_000) : undefined
        answer()
        await Promise.all([down, sent])
        await waitFor(idle, 'the turn to end')
      }
    }
    /** Nothing ran. A message that came from the queue is back in it, held with the rest; any other is not in it. */
    const nothingRan = async () => {
      await quiet()
      expect(ran).toEqual([])
      expect(waiting()).toEqual([['typed', true], ...(how === 'added by a phone' ? [['new', true]] : [])])
    }

    it('ends with a second Stop', async () => {
      const end = await settingUp()
      await orch.stopThread(threadId, 'user')
      await end(false)
      await nothingRan()
    })

    it('ends with a second Stop also when Mousse shuts down right after it', async () => {
      const end = await settingUp()
      await orch.stopThread(threadId, 'user')
      await end(true)
      await restart()
      await nothingRan()
    })

    it('runs after a restart when only the shutdown cut it off', async () => {
      const end = await settingUp()
      await end(true)
      await restart()
      await drained(['new', 'typed'])
    })
  })

  it.each([...Object.keys(SENT), 'that starts a workflow'])('a message %s stopped after it was admitted and before its setup began never runs, whatever its setup would find', async (how) => {
    await stopped('a turn from a window', ['typed'], 'the window')
    const shown = orch.getTurnState(threadId)
    const inner = orch as unknown as { runEngine: Parameters<typeof holdTurnStarts>[0]; effectWorker: { notify(): void }; recordRemoteRun(...args: unknown[]): Promise<string> }
    let letGo = () => {}
    if (how !== 'from a phone') letGo = holdTurnStarts(inner.runEngine, threadId)
    else {
      // Its turn does not wait for the worker: it is admitted while its run is written.
      const record = inner.recordRemoteRun.bind(inner)
      const held = new Promise<void>((resolve) => { letGo = resolve })
      vi.spyOn(inner, 'recordRemoteRun').mockImplementationOnce(async (...args) => { await held; return record(...args) })
    }
    const sent = (SENT[how] ?? (() => orch.send(workflowInput, false, { threadId })))().then(() => 'answered', (error: { code?: string }) => error.code)
    await waitFor(() => !idle(), 'the message to be admitted')
    await orch.stopThread(threadId, 'user')
    letGo()
    inner.effectWorker.notify()
    await waitFor(idle, 'the turn to end')
    await quiet()
    expect(ran).toEqual([])
    const queued = how === 'added by a phone'
    expect(waiting()).toEqual([['typed', true], ...(queued ? [['new', true]] : [])])
    // The phone's answer says itself that the message was stopped; a window's text goes back into its composer.
    expect(await sent).toEqual(queued || how === 'from a phone' ? 'answered' : 'thread_stopped')
    expect(orch.getTurnState(threadId)).toMatchObject({ phase: 'stopped', turnId: shown.turnId })
    // The Stop was for that message alone: the next one runs.
    ran = []
    void orch.send('later', false, { threadId })
    await drained(['later', 'typed', ...(queued ? ['new'] : [])])
  })

  it('a Stop of a thread that runs nothing starts none of the messages waiting there: they are held', async () => {
    orch.enqueueForThread(threadId, 'new', { starter: 'local' })
    orch.enqueueForThread(threadId, 'typed', { starter: 'local' })
    await orch.stopThread(threadId, 'user')
    await waitFor(idle, 'the thread to be idle')
    await quiet()
    expect(ran).toEqual([])
    expect(waiting()).toEqual([['new', true], ['typed', true]])
  })

  // Its own Stop cancels the phone's call; someone else's ends it as it ends a turn that runs.
  it.each([
    ['a window', 'the window', { code: 'thread_stopped' }],
    ['a window', 'the phone', { code: 'thread_stopped' }],
    ['a phone', 'the window', { text: '', silent: true, aborted: true }],
    ['a phone', 'the phone', { code: 'cancelled' }]
  ])('a message from %s that %s stops before its turn started ends as stopped, not as an error', async (from, by, expected) => {
    const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementation(async () => { await quiet(); return 'stopped' })
    for (const early of [false, true]) {
      drive.mockClear()
      const sent = from === 'a window' ? fromWindow(orch.send('new', false, { threadId })) : fromPhone('new')
      const answer = sent.answer.catch((error: { code?: string }) => ({ code: error.code }))
      await waitFor(() => drive.mock.calls.length > 0 || (early && !idle()), 'the turn to be set up')
      await STOPS[by]!(sent)
      expect(await answer).toEqual(expected)
      await waitFor(idle, 'the turn to end')
      expect(ran).toEqual([])
    }
  })

  it.each(['finished', 'stopped'])('a turn stopped before it started leaves the %s turn before it as it was', async (earlier) => {
    const before = orch.send('before', false, { threadId })
    await waitFor(() => ran.length === 1, 'the turn before')
    if (earlier === 'stopped') await orch.stopThread(threadId, 'user')
    else finish!.resolve()
    await before
    await waitFor(idle, 'the turn before to end')
    const { turnId } = orch.getTurnState(threadId)
    const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementation(async () => { await quiet(); return 'stopped' })
    const seen: unknown[] = []
    orch.on('turn-state', (state: TurnState) => seen.push([state.phase, state.turnId]))
    const announced: boolean[] = []
    const runtimes = new ThreadRuntimeManager()
    runtimes.attach({ threadStore: store, orchestrator: orch, ptyManager: new PtyManager(), questions: new UserQuestionService(), unseenDone: new UnseenDoneStore(home) })
    runtimes.on('activity', ({ state }: { state: string }) => { if (state === 'idle') announced.push(!orch.stoppedByPerson(threadId)) })
    const sent = orch.send('new', false, { threadId }).catch(() => undefined)
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    const started = seen.length
    await orch.stopThread(threadId, 'user')
    await sent
    await waitFor(idle, 'the turn to end')
    expect(seen.slice(started)).toEqual([earlier === 'stopped' ? ['stopped', turnId] : ['idle', null]])
    // The person did it: no notification says that the thread stopped.
    expect(announced).toEqual([false])
  })

  describe.each(['new', WORKFLOW])('%s from the queue, stopped while its turn is set up', (content) => {
    const find = (text: string) => orch.listQueue(threadId).find((entry) => entry.content === text)!
    const sendNow = (text: string) => expect(orch.promoteQueueItem(threadId, find(text).id)).toEqual({ ok: true })
    /** `content` and then `typed` waited behind a turn that ended; the turn of `content` was stopped in its setup. */
    const stoppedInSetup = async (down?: () => Promise<void>) => {
      const before = orch.send('before', false, { threadId })
      await waitFor(() => ran.length === 1, 'the turn before')
      expect((await orch.send(content === WORKFLOW ? workflowInput : content, false, { threadId, forceQueue: true })).queued).toBe(true)
      expect((await orch.send('typed', false, { threadId })).queued).toBe(true)
      let answer = () => {}
      const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve('stopped') }))
      ran = []
      finish!.resolve()
      await before
      await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
      await orch.stopThread(threadId, 'user')
      const gone = down?.()
      answer()
      await gone
      if (!down) await waitFor(idle, 'the turn to end')
      await quiet()
      expect(ran).toEqual([])
      expect(waiting()).toEqual([[content, true], ['typed', true]])
      ran = []
      if (content === WORKFLOW) void waitFor(() => ran.includes(WORKFLOW), 'the workflow', 3_000).then(() => finish!.resolve(), () => undefined)
    }

    it('is back in its place, held; Send now runs it, and the rest follows', async () => {
      await stoppedInSetup()
      sendNow(content)
      await drained([content, 'typed'])
    })

    it('waits also after a restart, and one that Mousse shut down for as it was stopped', async () => {
      await stoppedInSetup(restart)
      await restart()
      expect(waiting()).toEqual([[content, true], ['typed', true]])
      sendNow(content)
      await drained([content, 'typed'])
    })

    it('runs after a new message, before what waited behind it', async () => {
      await stoppedInSetup()
      void orch.send('later', false, { threadId })
      await drained(['later', content, 'typed'])
    })

    it('can be removed', async () => {
      await stoppedInSetup()
      orch.removeQueuedItem(threadId, find(content).id)
      sendNow('typed')
      await drained(['typed'])
    })

    it.skipIf(content === WORKFLOW)('can be edited', async () => {
      await stoppedInSetup()
      orch.editQueuedItem(threadId, find(content).id, { content: 'edited' }, { starter: 'local' })
      sendNow('edited')
      await drained(['edited', 'typed'])
    })
  })

  it('another agent\'s message stopped while its turn is set up is gone, as the ones a person\'s Stop finds waiting', async () => {
    const running = await runningWithQueue('a turn from a window', ['typed'])
    await orch.send('from an agent', false, { threadId, agent: { threadId: 'elsewhere', runId: 'run', title: 'Other' } as never })
    expect(waiting()).toEqual([['typed', false], ['from an agent', false]])
    orch.reorderQueue(threadId, [...orch.listQueue(threadId)].reverse().map((item) => item.id))
    let answer = () => {}
    const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve('stopped') }))
    finish!.resolve()
    await running.answer
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    await orch.stopThread(threadId, 'user')
    answer()
    await waitFor(idle, 'the turn to end')
    await quiet()
    expect(ran).toEqual([])
    expect(waiting()).toEqual([['typed', true]])
  })

  it('a held message sent with Send now runs next when the turn it was to join cannot be set up', async () => {
    const running = await runningWithQueue('a turn from a window', ['typed', 'added'])
    await orch.stopThread(threadId, 'user')
    await ended(running)
    let fail = (_error: Error) => {}
    const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    const sent = orch.send('new', false, { threadId }).catch(() => undefined)
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    orch.promoteQueueItem(threadId, orch.listQueue(threadId).find((item) => item.content === 'added')!.id)
    fail(new Error('it broke'))
    await sent
    await waitFor(() => ran.length > 0 && idle(), 'the message sent now to run', 3_000).catch(() => undefined)
    await quiet()
    // The rest waits for the message kept for Retry.
    expect(ran).toEqual(['added'])
    expect(waiting()).toEqual([['typed', false]])
    await orch.retrySetup(threadId, { starter: 'local' })
    await drained(['added', 'new', 'typed'])
  })

  it.each(['before', 'after'])('a message sent with Send now runs next also when an agent\'s message came %s it and the turn they waited for cannot be set up', async (came) => {
    const running = await runningWithQueue('a turn from a window', ['typed', 'added'])
    await orch.stopThread(threadId, 'user')
    await ended(running)
    let fail = (_error: Error) => {}
    const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    const sent = orch.send('new', false, { threadId }).catch(() => undefined)
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    const fromAgent = () => orch.send('from an agent', false, { threadId, agentFirst: true, agent: { threadId: 'elsewhere', runId: 'run', title: 'Other' } as never })
    if (came === 'before') await fromAgent()
    orch.promoteQueueItem(threadId, orch.listQueue(threadId).find((item) => item.content === 'added')!.id)
    if (came === 'after') await fromAgent()
    fail(new Error('it broke'))
    await sent
    await waitFor(() => ran.length > 0 && idle(), 'the message sent now to run', 3_000).catch(() => undefined)
    await quiet()
    // The agent's message waits for the message kept for Retry, as a person's does.
    expect(ran.map((prompt) => prompt.includes('from an agent') ? 'from an agent' : prompt)).toEqual(['added'])
    expect(waiting()).toEqual([['from an agent', false], ['typed', false]])
  })

  it('two messages sent with Send now both run when the turn they were to join cannot be set up', async () => {
    const running = await runningWithQueue('a turn from a window', ['typed', 'added'])
    await orch.stopThread(threadId, 'user')
    await ended(running)
    let fail = (_error: Error) => {}
    const drive = vi.spyOn(orch, 'waitForThreadFolders').mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    const sent = orch.send('new', false, { threadId }).catch(() => undefined)
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    for (const content of ['typed', 'added']) orch.promoteQueueItem(threadId, orch.listQueue(threadId).find((item) => item.content === content)!.id)
    fail(new Error('it broke'))
    await sent
    await waitFor(() => ran.length > 1 && idle(), 'both messages to run', 3_000).catch(() => undefined)
    await quiet()
    expect(ran).toEqual(['typed', 'added'])
    await orch.retrySetup(threadId, { starter: 'local' })
    await drained(['typed', 'added', 'new'])
  })

  it('messages sent or added after a Stop run in that order after a restart, then what the Stop held', async () => {
    slowToEnd = true
    const running = await runningWithQueue('a turn from a window', ['typed'])
    await orch.stopThread(threadId, 'user')
    for (const content of ['one', 'two', 'three']) expect(await phone('queue.enqueue', { content })).toMatchObject({ ok: true })
    const down = orch.shutdown(5_000)
    finish!.resolve()
    await down
    await ended(running)
    await restart()
    await drained(['one', 'two', 'three', 'typed'])
  })
})
