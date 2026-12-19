/**
 * Steer (Send now) on a queued message, end to end: a real `OrchestratorService`, Run Engine and effect worker, with a
 * provider stand-in that takes steers while its turn runs, the way Claude's live turn and Pi do (drain, then
 * acknowledge). Messages A, B and C are queued behind a running turn and C is steered: exactly C joins the turn, A
 * and B run after it in order, every message reaches the provider exactly once, and nothing that was not sent
 * appears. Also when Steer is clicked twice, when the turn ends as Steer lands, after Stop, and while the queue
 * drains.
 */
import { AsyncResource } from 'node:async_hooks'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isModelDeliveredMessage } from '../../src/mms/orchestrator/sliceRecentExchanges'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { mutateDurableQueue, readDurableQueue } from '../../src/mms/queue/durableQueue'
import { markSteerNow, promoteQueuedMessageToSteer } from '../../src/mms/queue/ThreadMessageQueue'
import { STEER_SETTLE_MS, type SteerDelivery } from '../../src/mms/run/CommandPolicy'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { QueueCommands } from '../../src/mms/run/QueueCommands'
import { RunEngine, steerNowCommandKey } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import type { ActivityPatch } from '../../src/shared/agentActivity'
import type { ChatImageAttachment, ChatMessage, QueuedMessage } from '../../src/shared/types'
import { holdTurnStarts, phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { FIRST_SEND_BINDING_CAPABILITY } from '../../src/mms/protocol/types'
import { TINY_PNG } from '../support/imageData'

vi.setConfig({ testTimeout: 60_000 })

const NL = String.fromCharCode(10)
const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }

/** A provider whose turns take steers while they run, and hold until released or interrupted. */
class SteeringAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  /** Every prompt a turn started with, in order. */
  readonly prompts: string[] = []
  /** Every steer text a turn took, in order. */
  readonly steers: string[] = []
  /** The images each drain handed over with its text, in drain order (none: an empty list). */
  readonly steerImages: ChatImageAttachment[][] = []
  /** The images each turn started with, by prompt. */
  readonly promptImages = new Map<string, ChatImageAttachment[]>()
  /** Whether a turn whose prompt is this text is held until `release`. */
  holdPrompts = new Set<string>()
  /** Whether turns take steers at all (a turn that never reads one leaves it to the orchestrator). */
  takeSteers = true
  /**
   * Whether a taken steer is also reported read. When false the turn takes the text (`steerTaken`) and never reports
   * it read (`steerAccepted`), as a provider whose turn ends before the steered message reached its model.
   */
  acceptSteers = true
  /** Every steer text a turn took without reporting it read, in order. */
  readonly takenUnread: string[] = []
  /**
   * What a turn does with the next steer it drains, once: `drop` keeps it and never takes it or hands it back (Pi
   * when its native steer arrives after its last step); `taken` takes it and hands it back; `accepted` takes it,
   * reports it read, and then hands it back anyway (a provider bug); `returnFails` never takes it and hands it back,
   * and when the hand-back throws the turn ends all the same (Pi at a normal turn end). Turns take no more steers
   * after it.
   */
  oneDrain: 'drop' | 'taken' | 'accepted' | 'returnFails' | undefined
  /** Every error a hand-back threw under `oneDrain: 'returnFails'`. */
  readonly returnErrors: unknown[] = []
  /** Every steer text drained under `oneDrain`. */
  readonly drainedOnce: string[] = []
  private readonly releases = new Map<string, () => void>()
  private readonly interrupts = new Set<() => void>()
  /** The runs started, by prompt. */
  readonly runs = new Map<string, string>()

  configured(): boolean {
    return true
  }

  release(prompt: string): void {
    this.holdPrompts.delete(prompt)
    this.releases.get(prompt)?.()
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    this.promptImages.set(input.prompt, input.images ?? [])
    this.runs.set(input.prompt, input.runId)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    let aborted = false
    const take = (): void => {
      if (!this.takeSteers || aborted) return
      const entry = ctl.drainSteerEntry ? ctl.drainSteerEntry() : undefined
      const text = entry ? entry.text : ctl.drainSteer()
      if (!text) return
      this.steerImages.push(entry?.images ?? [])
      if (this.oneDrain) {
        const mode = this.oneDrain
        this.oneDrain = undefined
        this.takeSteers = false
        this.drainedOnce.push(text)
        if (mode === 'drop') return
        if (mode === 'returnFails') {
          try {
            ctl.returnSteer?.(text, entry?.token)
          } catch (error) {
            this.returnErrors.push(error)
          }
          return
        }
        ctl.steerTaken?.(entry?.token)
        if (mode === 'accepted') {
          this.steers.push(text)
          sink.steerAccepted(text)
        }
        ctl.returnSteer?.(text, entry?.token)
        return
      }
      if (!this.acceptSteers) {
        this.takenUnread.push(text)
        ctl.steerTaken?.(entry?.token)
        return
      }
      this.steers.push(text)
      ctl.steerTaken?.(entry?.token)
      sink.steerAccepted(text)
    }
    if (this.holdPrompts.has(input.prompt)) {
      await new Promise<void>((resolve) => {
        const timer = setInterval(take, 5)
        const done = (): void => {
          clearInterval(timer)
          this.releases.delete(input.prompt)
          this.interrupts.delete(onInterrupt)
          resolve()
        }
        const onInterrupt = (): void => {
          aborted = true
          done()
        }
        this.releases.set(input.prompt, done)
        this.interrupts.add(onInterrupt)
        if (input.signal.aborted) onInterrupt()
        else input.signal.addEventListener('abort', onInterrupt, { once: true })
      })
    }
    take()
    const text = aborted ? '' : `reply to ${input.prompt}`
    if (!aborted) {
      sink.text({ phase: 'complete', content: text, contentIndex: 0 })
      host.context.headEntryIdAfterTurn(text)
    }
    return {
      text,
      aborted,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    const listeners = [...this.interrupts]
    for (const listener of listeners) listener()
    return listeners.length ? 'interrupted' : 'not_active'
  }
}

describe('Steer on a queued message runs exactly that message, exactly once', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const world = (withProject = true, firstSendPending = false) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-steer-once-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new SteeringAdapter()
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Steer', withProject ? project.id : undefined, undefined,
      firstSendPending ? { started: true, firstSendPending: true } : undefined)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    const queue = () => readDurableQueue(d.store, thread.id)
    const pending = () => d.orch.listQueue(thread.id).map((item) => item.content)
    const userMessages = () => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user').map((message) => message.content)
    /** The person's messages as the transcript shows them (hidden copies left out). */
    const shownUserMessages = () => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && !message.hidden).map((message) => message.content)
    // The open thread as the app keeps it: a message added is merged by id, an update merges by id, and only a full
    // replacement removes rows.
    const app = new Map<string, ChatMessage>()
    d.orch.on('thread-message', (event: { threadId: string; message: ChatMessage }) => {
      if (event.threadId === thread.id) app.set(event.message.id, event.message)
    })
    d.orch.on('thread-messages', (event: { threadId: string; messages: ChatMessage[]; replace?: boolean }) => {
      if (event.threadId !== thread.id) return
      if (event.replace) app.clear()
      for (const message of event.messages) app.set(message.id, message)
    })
    /** The person's messages the open thread shows. */
    const appUserMessages = () => [...app.values()].filter((message) => message.role === 'user' && !message.hidden).map((message) => message.content)
    const idle = async (label: string): Promise<void> => {
      await waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && queue().length === 0 && d.engine.getActiveRun(thread.id) === null, label)
      // Nothing more starts once the queue is empty.
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    /** A running first turn with A, B and C queued behind it. */
    const queuedBehindTurn = async () => {
      adapter.holdPrompts.add('first')
      const first = send('first')
      await waitFor(() => adapter.prompts.includes('first'), 'first turn')
      const a = await send('A')
      const b = await send('B')
      const c = await send('C')
      for (const queued of [a, b, c]) expect(queued.queued).toBe(true)
      expect(pending()).toEqual(['A', 'B', 'C'])
      return { first, a: a.queueItem!, b: b.queueItem!, c: c.queueItem! }
    }
    return { d, adapter, thread, send, queue, pending, userMessages, shownUserMessages, appUserMessages, idle, queuedBehindTurn }
  }

  /** Each text reached the provider once: as a turn's prompt or as a steer, never both, never twice. */
  const expectEachOnce = (adapter: SteeringAdapter, texts: string[]): void => {
    const delivered = [...adapter.prompts, ...adapter.steers]
    for (const text of texts) expect(delivered.filter((seen) => seen === text), text).toHaveLength(1)
    expect([...delivered].sort()).toEqual([...texts].sort())
  }

  it('steers exactly C into the running turn; A and B stay queued in order and each runs once', async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.steers.length > 0, 'steer taken')
    expect(w.adapter.steers).toEqual(['C'])
    expect(w.pending()).toEqual(['A', 'B'])

    w.adapter.release('first')
    await first
    await w.idle('queue drained')

    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    expect(w.adapter.steers).toEqual(['C'])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
    expect(w.userMessages()).toEqual(['first', 'C', 'A', 'B'])
  })

  it('messages steered one after another reach the model together, in order, as one input', async () => {
    const w = world()
    const { first, a, b, c } = await w.queuedBehindTurn()

    for (const item of [c, a, b]) expect(w.d.orch.promoteQueueItem(w.thread.id, item.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.steers.length > 0, 'steers taken')
    expect(w.adapter.steers).toEqual(['C' + NL + 'A' + NL + 'B'])
    expect(w.pending()).toEqual([])

    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.adapter.prompts).toEqual(['first'])
    expectEachOnce(w.adapter, ['first', 'C' + NL + 'A' + NL + 'B'])
    // One after another in the transcript, inside the first turn: one group.
    const shown = w.d.orch.getOrCreateSession(w.thread.id).messages.filter((message) => message.role === 'user' && !message.hidden)
    expect(shown.map((message) => [message.content, Boolean(message.steered)])).toEqual([['first', false], ['C', true], ['A', true], ['B', true]])
  })

  it('a second Steer click on the same message changes nothing', async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    // Before and after the turn took it.
    let second: unknown
    try { second = w.d.orch.promoteQueueItem(w.thread.id, c.id) } catch (error) { second = error }
    await waitFor(() => w.adapter.steers.length > 0, 'steer taken')
    let third: unknown
    try { third = w.d.orch.promoteQueueItem(w.thread.id, c.id) } catch (error) { third = error }
    // The second click finds the message already on its way; after the turn read it, it is gone from the queue.
    expect(second).toEqual({ ok: true })
    expect(third).toBeInstanceOf(Error)
    expect(w.pending()).toEqual(['A', 'B'])

    w.adapter.release('first')
    await first
    await w.idle('queue drained')

    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    expect(w.adapter.steers).toEqual(['C'])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
  })

  it('a steer the turn never reads before it ends runs once as its own turn, first, and A and B follow in order', async () => {
    const w = world()
    w.adapter.takeSteers = false
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    // The turn ends as the steer lands, without reading it.
    w.adapter.release('first')
    await first
    w.adapter.takeSteers = true
    await w.idle('queue drained')

    expect(w.adapter.steers).toEqual([])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
    // A message sent now goes first: C runs before A and B, which keep their order.
    expect(w.adapter.prompts).toEqual(['first', 'C', 'A', 'B'])
    // C shows once: as the prompt of its own turn, not also inside the turn that never read it.
    expect(w.shownUserMessages()).toEqual(['first', 'C', 'A', 'B'])
  })

  it('a steer the provider took but never reported read is not lost when the turn ends: it runs once, as the next turn', async () => {
    const w = world()
    w.adapter.acceptSteers = false
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.takenUnread.length > 0, 'steer taken')
    expect(w.adapter.takenUnread).toEqual(['C'])
    // The turn ends with C taken and never reported read.
    w.adapter.acceptSteers = true
    w.adapter.release('first')
    await first
    await w.idle('queue drained')

    expect(w.adapter.steers).toEqual([])
    expect(w.adapter.prompts).toEqual(['first', 'C', 'A', 'B'])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
    // C shows once: as the prompt of its own turn, not also inside the turn that never reported it read.
    expect(w.shownUserMessages()).toEqual(['first', 'C', 'A', 'B'])
    // And so does the open thread, without reopening it.
    expect(w.appUserMessages()).toEqual(['first', 'C', 'A', 'B'])
  })

  it('a steer the provider took and then handed back runs once, as the next turn, not also as its text', async () => {
    const w = world()
    w.adapter.oneDrain = 'taken'
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.drainedOnce.length > 0, 'steer taken and handed back')
    w.adapter.release('first')
    await first
    w.adapter.takeSteers = true
    await w.idle('queue drained')

    expect(w.adapter.steers).toEqual([])
    expect(w.adapter.prompts).toEqual(['first', 'C', 'A', 'B'])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
    expect(w.shownUserMessages()).toEqual(['first', 'C', 'A', 'B'])
    expect(w.appUserMessages()).toEqual(['first', 'C', 'A', 'B'])
  })

  it('a steer handed back after the turn accepted it is not run again', async () => {
    const w = world()
    w.adapter.oneDrain = 'accepted'
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.drainedOnce.length > 0, 'steer accepted and handed back')
    w.adapter.release('first')
    await first
    await w.idle('queue drained')

    expect(w.adapter.steers).toEqual(['C'])
    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
    expect(w.shownUserMessages()).toEqual(['first', 'C', 'A', 'B'])
  })

  it('a steer another process accepted and saved, then died before dropping, is dropped here, not run again', async () => {
    const w = world()
    w.adapter.takeSteers = false
    const { first, c } = await w.queuedBehindTurn()
    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    mutateDurableQueue(w.d.store, w.thread.id, (items) => promoteQueuedMessageToSteer(items, c.id, { steerRunId: runId }).items)
    // On disk, C's steer message is saved as accepted (the other process's write); this process's memory never saw it.
    const load = w.d.store.loadThreadData.bind(w.d.store)
    vi.spyOn(w.d.store, 'loadThreadData').mockImplementation((threadId: string) => {
      const data = load(threadId)
      if (threadId !== w.thread.id) return data
      return {
        ...data,
        messages: [
          ...data.messages,
          { id: 'peer-steer-c', role: 'user', content: 'C', timestamp: new Date().toISOString(), steered: true, steerItemId: c.id, steerAccepted: true, hidden: true }
        ]
      }
    })
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.some((m) => m.steerItemId === c.id && m.steerAccepted)).toBe(false)

    w.adapter.release('first')
    await first
    await w.idle('queue drained')

    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    expect(w.adapter.steers).toEqual([])
    expect(w.shownUserMessages()).toEqual(['first', 'A', 'B'])
    // Nothing from disk is copied into this process's memory.
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.some((m) => m.steerItemId === c.id && m.steerAccepted)).toBe(false)
  })

  it('a failure while returning leftover steers ends the drain as failed and claims nothing; the next drain runs them', async () => {
    const w = world()
    w.adapter.takeSteers = false
    const { first, c } = await w.queuedBehindTurn()
    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    mutateDurableQueue(w.d.store, w.thread.id, (items) => promoteQueuedMessageToSteer(items, c.id, { steerRunId: runId }).items)
    const failures: Array<{ threadId: string; error: string }> = []
    w.d.orch.on('queue-drain-failed', (event: { threadId: string; error: string }) => void failures.push(event))
    // The queue lock times out, a read fails, or a save throws.
    const orch = w.d.orch as unknown as { returnOrphanedSteers: (session: unknown) => void; scheduleQueueDrain: (session: unknown, opts?: { onSettled?: (result: string) => void }) => void }
    const failing = vi.spyOn(orch, 'returnOrphanedSteers').mockImplementation(() => { throw new Error('queue lock timed out') })

    w.adapter.release('first')
    await first
    await waitFor(() => failures.length > 0, 'drain failed')
    expect(failures[0]).toMatchObject({ threadId: w.thread.id, error: 'queue lock timed out' })
    // The caller hears the failure (the startup pump frees its slot on it).
    const settled: string[] = []
    orch.scheduleQueueDrain(w.d.orch.getOrCreateSession(w.thread.id), { onSettled: (result) => void settled.push(result) })
    expect(settled).toEqual(['failed'])
    expect(w.adapter.prompts).toEqual(['first'])
    expect(w.queue().map((item) => item.content)).toEqual(['A', 'B', 'C'])

    failing.mockRestore()
    w.adapter.takeSteers = true
    orch.scheduleQueueDrain(w.d.orch.getOrCreateSession(w.thread.id))
    await w.idle('queue drained')
    expect(w.adapter.prompts).toEqual(['first', 'C', 'A', 'B'])
  })

  it('Steer after Stop sends C first, as the next turn, and A and B follow once each', async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()

    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    await w.d.orch.abortRun(runId, 'stop-1', w.thread.id)
    let outcome: unknown
    try { outcome = w.d.orch.promoteQueueItem(w.thread.id, c.id) } catch (error) { outcome = error }
    await first
    await w.idle('queue drained')

    expect(w.adapter.steers).toEqual([])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
    if (outcome instanceof Error) expect(w.adapter.prompts).toEqual(['first', 'A', 'B', 'C'])
    else expect(w.adapter.prompts).toEqual(['first', 'C', 'A', 'B'])
    expect(w.shownUserMessages().filter((text) => text === 'C')).toHaveLength(1)
  })

  it('a steer typed in the composer is not lost by a Stop: it waits first in the queue, shown there, not in the stopped turn', async () => {
    const w = world()
    const { first } = await w.queuedBehindTurn()
    w.adapter.takeSteers = false
    expect(w.d.orch.steerThreadOrEnqueueExternal(w.thread.id, 'Z', { source: 'gui-steer' })).toMatchObject({ steered: true })
    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    await w.d.orch.abortRun(runId, 'stop-1', w.thread.id)
    await first
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id), 'stopped turn ended')
    expect(w.shownUserMessages()).toEqual(['first'])
    expect(w.d.orch.listQueue(w.thread.id).map((item) => [item.content, item.state])).toEqual([['Z', 'pending'], ['A', 'pending'], ['B', 'pending'], ['C', 'pending']])
    expect(w.adapter.steers).toEqual([])
    expect(w.adapter.prompts).toEqual(['first'])
  })

  describe('Steer sent with its message', () => {
    /** A turn held in its setup (the wait for its folders) until `release`, with the run it will be. */
    const settingUp = async (w: ReturnType<typeof world>, prompt = 'first', send = () => w.send(prompt)) => {
      let release!: (result: 'ready' | 'stopped') => void
      const held = new Promise<'ready' | 'stopped'>((resolve) => { release = resolve })
      const folders = vi.spyOn(w.d.orch, 'waitForThreadFolders').mockReturnValueOnce(held)
      w.adapter.holdPrompts.add(prompt)
      const first = send()
      // The test that owns the gate observes the result; a failure before it opens the gate must still clean up.
      void first.catch(() => undefined)
      await waitFor(() => folders.mock.calls.length > 0, 'turn is waiting before workspace setup')
      const runId = w.d.orch.getOrCreateSession(w.thread.id).admissionRunId!
      return { first, runId, release: (result: 'ready' | 'stopped' = 'ready') => { release(result); folders.mockRestore() } }
    }
    /** What a connection sends: the protocol's `orchestrator.send`. A window here is a GUI connection. */
    const fromConnection = (w: ReturnType<typeof world>, clientType: 'gui' | 'mcp', params: Record<string, unknown>) =>
      dispatchMethod({ mms: { orchestrator: w.d.orch, threads: w.d.store, runEngine: w.d.engine, settings: { get: () => w.d.settings },
        providerInstances: { overrideFor: (model: typeof MODEL) => model } },
        globalSequence: () => 0, connection: { id: `${clientType}-1`, clientType, capabilities: new Set(clientType === 'gui' ? [FIRST_SEND_BINDING_CAPABILITY] : []) }
      } as unknown as HandlerContext, 'orchestrator.send', { threadId: w.thread.id, mode: 'agent', ...params }) as ReturnType<typeof w.send>
    const fromWindow = (w: ReturnType<typeof world>, params: Record<string, unknown>) => fromConnection(w, 'gui', params)

    it('waits first, shows as sending next on every read, is saved with its run, and joins that run once as it runs', async () => {
      const w = world(false)
      const { first, runId, release } = await settingUp(w)
      await w.send('A')
      const announcements: QueuedMessage[] = []
      w.d.orch.on('queue-updated', ({ items }: { items: QueuedMessage[] }) => {
        const steer = items.find((item) => item.clientRequestId === 'steer-s')
        if (steer) announcements.push(steer)
      })
      const request = { content: 'S', clientRequestId: 'steer-s', steer: true, steerRunId: runId }
      const steered = await fromWindow(w, request)
      expect(steered).toMatchObject({ queued: true, steerApplied: true, queueItem: { content: 'S', sendsNext: true } })
      expect(announcements[0]).toMatchObject({ sendsNext: true, steerOnStart: { runId } })
      expect(w.d.engine.store.getReceipt('steer-s')).toMatchObject({ threadId: w.thread.id, result: { steerRunId: runId } })
      expect(await fromWindow(w, request)).toMatchObject({ queued: true, steerApplied: true, queueItem: { id: steered.queueItem!.id } })
      // Every read says so (a window that opens the thread later), and the run it joins is saved with it.
      expect(w.d.orch.queueSnapshot(w.thread.id).items.map((item) => [item.content, item.sendsNext])).toEqual([['S', true], ['A', undefined]])
      expect(w.queue().find((item) => item.content === 'S')?.steerOnStart).toEqual({ runId })
      // A second Send now on it changes nothing.
      expect(w.d.orch.promoteQueueItem(w.thread.id, steered.queueItem!.id)).toEqual({ ok: true })

      release()
      await waitFor(() => w.adapter.steers.includes('S'), 'steer joined the turn')
      expect(w.adapter.prompts).toEqual(['first'])
      w.adapter.release('first')
      await first
      await w.idle('queue drained')
      expect(w.adapter.prompts).toEqual(['first', 'A'])
      expectEachOnce(w.adapter, ['first', 'S', 'A'])
    })

    it('delivers an earlier composer Steer before a later queue Send now during setup', async () => {
      const w = world(false)
      const { first, runId, release } = await settingUp(w)
      try {
        const later = await fromWindow(w, { content: 'Later', clientRequestId: 'later' })
        await fromWindow(w, { content: 'Earlier', clientRequestId: 'earlier', steer: true, steerRunId: runId })
        expect(w.d.orch.promoteQueueItem(w.thread.id, later.queueItem!.id)).toEqual({ ok: true })
        release()
        await waitFor(() => w.adapter.steers.length > 0, 'both steers reached the provider')
        expect(w.adapter.steers).toEqual(['Earlier' + NL + 'Later'])
      } finally {
        release()
        w.adapter.release('first')
        await first
      }
      await w.idle('both steers settled')
      expectEachOnce(w.adapter, ['first', 'Earlier' + NL + 'Later'])
    })

    it('recovers a saved Steer held by a Stop committed before the journal marker', async () => {
      const w = world(false)
      holdTurnStarts(w.d.engine, w.thread.id)
      const { runId } = await w.d.orch.send('first', false, {
        threadId: w.thread.id, clientRequestId: 'first', awaitMode: 'ack'
      })
      const commands = w.d.store.getQueueJournal()!.commands
      const mark = vi.spyOn(commands, 'markApplied').mockImplementationOnce(() => {
        // The queue write finished. Commit Stop in the engine and cut power before either queue write can follow.
        expect(w.d.store.loadMessageQueue(w.thread.id)).toEqual([expect.objectContaining({ content: 'S', steerOnStart: { runId } })])
        expect(w.d.engine.stopSubtree({ threadId: w.thread.id, reason: 'user' }).status).toBe('stopped')
        throw new Error('interrupted before journal marker')
      })
      try {
        await expect(fromWindow(w, { content: 'S', clientRequestId: 'steer-s', steer: true, steerRunId: runId }))
          .resolves.toMatchObject({ accepted: true })
        expect(w.d.store.loadMessageQueue(w.thread.id)[0]?.heldAfterStop).toBeUndefined()
        expect(commands.listUnfinished(w.thread.id)).toHaveLength(1)
      } finally {
        mark.mockRestore()
      }

      await w.d.crash()
      const adapter = new SteeringAdapter()
      const restarted = phase6Daemon(home!, [adapter], { orchestratorBoot: true })
      daemon = restarted
      restarted.orch.recoverQueueCommandsOnBoot()
      await restarted.orch.recoverStartupQueues()
      expect(restarted.orch.queueSnapshot(w.thread.id).items).toEqual([
        expect.objectContaining({ content: 'S', heldAfterStop: true, steerMissed: true })
      ])
      expect(adapter.prompts).toEqual([])
      expect(adapter.steers).toEqual([])

      restarted.orch.setThreadModelOverride(w.thread.id, MODEL)
      await restarted.orch.send('Continue', false, { threadId: w.thread.id, clientRequestId: 'continue' })
      await waitFor(() => restarted.orch.queueSnapshot(w.thread.id).items.length === 0 &&
        !restarted.orch.isActiveTurnRunning(w.thread.id), 'the held steer ran after Continue')
      expect(adapter.prompts).toEqual(['Continue', 'S'])
    })

    it('replays a delivered Steer after its queue row is consumed and the acknowledgement was lost', async () => {
      const w = world(false)
      const { first, runId, release } = await settingUp(w)
      const request = { content: 'S', clientRequestId: 'steer-s', steer: true, steerRunId: runId }
      await fromWindow(w, request)
      release()
      await waitFor(() => w.adapter.steers.includes('S') && w.queue().length === 0, 'provider consumed the steer')
      await expect(fromWindow(w, request)).resolves.toMatchObject({ replayed: true, steerApplied: true, runId })
      w.adapter.release('first')
      await first
      await w.idle('queue drained')
      expectEachOnce(w.adapter, ['first', 'S'])
    })

    it.each(['replay', 'restart'] as const)('recovers the message and attachments after admission before the queue write (%s)', async (recovery) => {
      const w = world(false)
      // The restart path leaves the acknowledged first turn waiting in its durable start effect.
      // The replay path keeps an executor running but holds it before it can accept the steer.
      const setting = recovery === 'replay' ? await settingUp(w) : undefined
      if (!setting) holdTurnStarts(w.d.engine, w.thread.id)
      const runId = setting?.runId ?? (await w.d.orch.send('first', false, {
        threadId: w.thread.id, clientRequestId: 'first', awaitMode: 'ack'
      })).runId
      expect(runId).toBeTruthy()
      const shot = { mimeType: 'image/png', data: TINY_PNG, name: 'shot.png' }
      const request = { content: 'S', images: [shot], clientRequestId: 'steer-s', steer: true, steerRunId: runId }
      // Cut the service off between the real admission transaction and the first queue write.
      const dispatch = w.d.engine.dispatch.bind(w.d.engine)
      const cut = vi.spyOn(w.d.engine, 'dispatch').mockImplementationOnce(async (...args) => {
        await dispatch(...args)
        throw new Error('interrupted after admission')
      })
      try {
        await expect(fromWindow(w, request)).rejects.toThrow('interrupted after admission')
        expect(w.d.engine.store.getReceipt('steer-s')).toMatchObject({ status: 'accepted' })
        expect(w.queue()).toEqual([])
      } finally {
        cut.mockRestore()
      }

      if (setting) {
        const reply = await fromWindow(w, request).finally(setting.release)
        expect(reply).toMatchObject({ replayed: true, steerApplied: true })
        await waitFor(() => w.adapter.steers.includes('S'), 'replayed steer delivered')
        expect(w.adapter.steerImages[0]).toEqual([expect.objectContaining(shot)])
        w.adapter.release('first')
        await setting.first
        await w.idle('replayed steer settled')
        expectEachOnce(w.adapter, ['first', 'S'])
      } else {
        await w.d.crash()
        const adapter = new SteeringAdapter()
        const restarted = phase6Daemon(home!, [adapter], { orchestratorBoot: true })
        daemon = restarted
        restarted.orch.recoverQueueCommandsOnBoot()
        expect(restarted.orch.queueSnapshot(w.thread.id).items).toEqual([
          expect.objectContaining({ content: 'S', images: [expect.objectContaining(shot)], steerOnStart: { runId } })
        ])
        expect(restarted.store.getThread(w.thread.id)?.startedAt).toBeTruthy()
        restarted.orch.setThreadModelOverride(w.thread.id, MODEL)
        await restarted.orch.recoverStartupQueues()
        await waitFor(() => !restarted.orch.isActiveTurnRunning(w.thread.id) &&
          restarted.orch.queueSnapshot(w.thread.id).items.length === 0, 'recovered queue settled')
        expect([...adapter.prompts, ...adapter.steers].filter((text) => text === 'S'),
          restarted.orch.getTurnState(w.thread.id).error).toHaveLength(1)
        expect(adapter.promptImages.get('S') ?? adapter.steerImages[0]).toEqual([expect.objectContaining(shot)])
      }
    })

    it.each(['setup failure', 'Stop'] as const)('reports the missed Steer and preserves its queue after %s', async (end) => {
      const w = world(false)
      let finish!: (result: 'stopped' | Error) => void
      const setup = new Promise<'stopped' | Error>((resolve) => { finish = resolve })
      vi.spyOn(w.d.orch, 'waitForThreadFolders').mockImplementationOnce(async () => {
        const result = await setup
        if (result instanceof Error) throw result
        return result
      })
      const first = w.send('first').catch(() => undefined)
      await waitFor(() => Boolean(w.d.orch.getOrCreateSession(w.thread.id).admissionRunId), 'turn admitted')
      const runId = w.d.orch.getOrCreateSession(w.thread.id).admissionRunId!
      const updates: QueuedMessage[] = []
      w.d.orch.on('queue-updated', ({ items }: { items: QueuedMessage[] }) => updates.push(...items))
      await fromWindow(w, { content: 'S', clientRequestId: 'steer-s', steer: true, steerRunId: runId })
      if (end === 'Stop') await w.d.orch.stopThread(w.thread.id, 'user')
      finish(end === 'Stop' ? 'stopped' : new Error('setup failed'))
      await first
      expect(updates.find((item) => item.clientRequestId === 'steer-s' && item.steerMissed)).toBeDefined()
      if (end === 'Stop') {
        await w.d.orch.recoverStartupQueues()
        expect(w.adapter.prompts).toEqual([])
        expect(w.d.orch.queueSnapshot(w.thread.id).items).toEqual([
          expect.objectContaining({ content: 'S', heldAfterStop: true, steerMissed: true })
        ])
        await w.send('Continue')
        await w.idle('the held message ran once released')
        expect(w.adapter.prompts).toEqual(['Continue', 'S'])
      } else {
        await w.idle('missed steer ran as a follow-up')
        expect(w.adapter.prompts).toEqual(['S'])
        expect(w.adapter.steers).toEqual([])
      }
    })

    it('is taken only by the run it was sent for: another run that meets it leaves it queued, said as not steered', async () => {
      const w = world(false)
      const { first, release } = await settingUp(w)
      const steered = await fromWindow(w, { content: 'S', clientRequestId: 'steer-s', steer: true, steerRunId: 'previous-run' })
      expect(steered).toMatchObject({ queued: true, queueItem: { steerMissed: true } })
      expect(steered.steerApplied).toBeUndefined()
      release()
      await waitFor(() => w.adapter.prompts.includes('first'), 'first turn runs')
      expect(w.adapter.steers).toEqual([])
      expect(w.d.orch.queueSnapshot(w.thread.id).items.map((item) => [item.content, item.steerMissed])).toEqual([['S', true]])
      w.adapter.release('first')
      await first
      await w.idle('queue drained')
      expectEachOnce(w.adapter, ['first', 'S'])
    })

    it('a connection that is not a person (an agent) cannot steer with its message', async () => {
      const w = world(false)
      const { first, release } = await settingUp(w)
      const sent = await fromConnection(w, 'mcp', { content: 'S', clientRequestId: 'steer-s', steer: true })
      expect(sent.queued).toBe(true)
      expect(sent.steerApplied).toBeUndefined()
      release()
      w.adapter.release('first')
      await first
      await w.idle('queue drained')
      expect(w.adapter.steers).toEqual([])
    })
  })

  it('Steer on C while the queue drains A runs every message once', async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()
    w.adapter.holdPrompts.add('A')

    // The first turn ends: the queue starts draining A.
    w.adapter.release('first')
    await first
    await waitFor(() => w.adapter.prompts.includes('A'), 'A runs')
    expect(w.pending()).toEqual(['B', 'C'])

    // C is steered into A's turn.
    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.steers.length > 0, 'steer taken')
    expect(w.adapter.steers).toEqual(['C'])
    expect(w.pending()).toEqual(['B'])
    w.adapter.release('A')
    await w.idle('queue drained')

    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    expectEachOnce(w.adapter, ['first', 'A', 'B', 'C'])
  })
})

type Drain = { text: string; token: string }

/**
 * A provider whose held turn leaves every drain, take, hand-back and acceptance to the test, the way Claude, Codex and
 * Pi take steers asynchronously and can have several drains outstanding. However its turn ends (a reply, a Stop, a
 * failure or a crash of its process), it hands back each drain it has not taken, as their `returnSteer`, `handBack` and
 * `died` paths do.
 */
class ManualSteerAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly prompts: string[] = []
  /** Every steer text the provider accepted, in order. */
  readonly accepted: string[] = []
  holdPrompts = new Set<string>()
  /** The turn's end hands back drains it took and did not accept too, as Claude Code's does for a steer it never read. */
  handBackTaken = false
  turn: {
    prompt: string; ctl: TurnControl; sink: TurnSink; drains: Drain[]; taken: Set<string>; end: (how: 'reply' | 'fail' | 'crash') => void
    /** Runs `fn` in the turn's own async context, as the provider's callbacks run. */
    run: <T>(fn: () => T) => T
  } | undefined

  configured(): boolean {
    return true
  }

  drain(): Drain {
    const turn = this.turn!
    const entry = turn.run(() => turn.ctl.drainSteerEntry!())
    if (!entry) throw new Error('nothing to drain')
    turn.drains.push(entry)
    return entry
  }

  take(entry: Drain): void {
    const turn = this.turn!
    turn.taken.add(entry.token)
    turn.run(() => turn.ctl.steerTaken!(entry.token))
  }

  /** Hands `entry` back by its token. */
  giveBack(entry: Drain): void {
    const turn = this.turn!
    turn.drains = turn.drains.filter((drain) => drain !== entry)
    turn.run(() => turn.ctl.returnSteer!(entry.text, entry.token))
  }

  /** Reports `text` accepted under `token`, as an adapter does. */
  report(text: string, token: string): void {
    const turn = this.turn!
    turn.run(() => turn.sink.steerAccepted(text, token))
  }

  /** The model read `entry`: taken, then accepted under `token` (its own unless the test passes another). */
  accept(entry: Drain, token = entry.token): void {
    const turn = this.turn!
    if (!turn.taken.has(entry.token)) this.take(entry)
    turn.drains = turn.drains.filter((drain) => drain !== entry)
    this.accepted.push(entry.text)
    this.report(entry.text, token)
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    let how: 'reply' | 'fail' | 'crash' | 'stop' = 'reply'
    if (this.holdPrompts.has(input.prompt)) {
      const inTurn = AsyncResource.bind((fn: () => unknown) => fn())
      const turn = {
        prompt: input.prompt, ctl, sink, drains: [] as Drain[], taken: new Set<string>(), end: (_how: 'reply' | 'fail' | 'crash') => {},
        run: <T>(fn: () => T): T => inTurn(fn) as T
      }
      how = await new Promise((resolve) => {
        turn.end = resolve
        if (input.signal.aborted) resolve('stop')
        else input.signal.addEventListener('abort', () => resolve('stop'), { once: true })
        this.turn = turn
      })
      if (this.turn === turn) this.turn = undefined
      for (const entry of turn.drains.splice(0)) if (!turn.taken.has(entry.token) || this.handBackTaken) ctl.returnSteer!(entry.text, entry.token)
      if (how === 'fail' || how === 'crash') throw new Error(`provider ${how}`)
    }
    const aborted = how === 'stop'
    const text = aborted ? '' : `reply to ${input.prompt}`
    if (!aborted) {
      sink.text({ phase: 'complete', content: text, contentIndex: 0 })
      host.context.headEntryIdAfterTurn(text)
    }
    return {
      text, aborted, modelName: 'Scripted', totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

/**
 * Acceptance per token (docs/design/steer-and-interruptions.md §2.6): each drain is accepted by its own token, with its
 * text, so accepting one drain never acknowledges another that is still outstanding.
 */
describe('A steer is accepted by its own drain token', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const world = () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-steer-token-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new ManualSteerAdapter()
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Steer', project.id)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    /** The durable queue as `[content, state]`. */
    const queue = () => readDurableQueue(d.store, thread.id).map((item) => [item.content, item.state])
    const shownUserMessages = () => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && !message.hidden).map((message) => message.content)
    /** How many times `text` is a model-visible user message in the thread transcript. */
    const inContext = (text: string) => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && isModelDeliveredMessage(message) && message.content.includes(text)).length
    const acceptedIds = () => d.orch.getOrCreateSession(thread.id).messages.filter((m) => m.steerItemId && m.steerAccepted === true).map((m) => m.steerItemId!)
    const idle = async (label: string): Promise<void> => {
      await waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && readDurableQueue(d.store, thread.id).length === 0 && d.engine.getActiveRun(thread.id) === null, label)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    /** A held turn `prompt` with `texts` queued behind it. */
    const heldTurn = async (prompt: string, texts: string[]) => {
      adapter.holdPrompts.add(prompt)
      const running = send(prompt)
      await waitFor(() => adapter.turn?.prompt === prompt, `turn ${prompt}`)
      const items: Record<string, string> = {}
      for (const text of texts) {
        const queued = await send(text)
        expect(queued.queued).toBe(true)
        items[text] = queued.queueItem!.id
      }
      return { running, items }
    }
    /** Steers `text` and drains it alone, under its own token. */
    const steerAndDrain = (items: Record<string, string>, text: string): Drain => {
      expect(d.orch.promoteQueueItem(thread.id, items[text])).toEqual({ ok: true })
      const entry = adapter.drain()
      expect(entry.text).toBe(text)
      return entry
    }
    /** Two drains outstanding, then only A accepted. */
    const twoDrainsOneAccepted = async () => {
      const { running, items } = await heldTurn('first', ['A', 'B'])
      const a = steerAndDrain(items, 'A')
      const b = steerAndDrain(items, 'B')
      expect(a.token).not.toBe(b.token)
      adapter.accept(a)
      return { running, items, a, b }
    }
    return { d, adapter, thread, send, queue, shownUserMessages, inContext, acceptedIds, idle, heldTurn, steerAndDrain, twoDrainsOneAccepted }
  }

  /** Right after A's acceptance: A is saved and gone from the queue; B is still the queue's `steering` item, unaccepted. */
  const expectOnlyAAccepted = (w: ReturnType<typeof world>, items: Record<string, string>): void => {
    expect(w.queue()).toEqual([['B', 'steering']])
    expect(w.acceptedIds()).not.toContain(items.B)
    expect(w.inContext('A')).toBe(1)
    expect(w.inContext('B')).toBe(0)
  }

  it('A and B drained separately, A accepted, then Stop: B is back first in the queue, once, and A stays read', async () => {
    const w = world()
    const { running, items } = await w.twoDrainsOneAccepted()
    expectOnlyAAccepted(w, items)

    await w.d.orch.abortRun(w.d.engine.getActiveRun(w.thread.id)!.runId, 'stop-1', w.thread.id)
    await running
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id), 'stopped turn ended')
    expect(w.queue()).toEqual([['B', 'pending']])
    expect(w.shownUserMessages()).toEqual(['first', 'A'])

    // The person sends again: B runs once, as its own turn, and A never runs again.
    expect(w.d.orch.promoteQueueItem(w.thread.id, items.B)).toEqual({ ok: true })
    await w.idle('B ran')
    expect(w.adapter.prompts).toEqual(['first', 'B'])
    expect(w.adapter.accepted).toEqual(['A'])
    expect(w.inContext('A')).toBe(1)
  })

  it('an acceptance with a token already accepted, or another turn\'s token, changes nothing', async () => {
    const w = world()
    const { running, items, a } = await w.twoDrainsOneAccepted()
    // A second acceptance of A: the text is not saved twice, and B is not acknowledged with it.
    w.adapter.report(a.text, a.token)
    expectOnlyAAccepted(w, items)
    const firstTurnToken = a.token
    w.adapter.turn!.end('reply')
    await running
    // The unread B runs as its own turn after the first; a new turn then gets C.
    await waitFor(() => w.adapter.prompts.includes('B'), 'B runs')
    await w.idle('B ran')
    expect(w.adapter.prompts).toEqual(['first', 'B'])

    const second = await w.heldTurn('second', ['C'])
    const c = w.steerAndDrain(second.items, 'C')
    // The first turn's token names nothing in this turn: C stays unread.
    w.adapter.accept(c, firstTurnToken)
    expect(w.queue()).toEqual([['C', 'steering']])
    expect(w.acceptedIds()).not.toContain(second.items.C)
    expect(w.inContext('C')).toBe(0)
    // Its own token accepts it.
    w.adapter.report(c.text, c.token)
    expect(w.queue()).toEqual([])
    expect(w.inContext('C')).toBe(1)

    w.adapter.turn!.end('reply')
    await second.running
    await w.idle('second done')
    expect(w.adapter.prompts).toEqual(['first', 'B', 'second'])
    expect(w.inContext('A')).toBe(1)
  })

  it('a drain the provider took and handed back, while another was accepted by its token, is restored whole and runs once', async () => {
    const w = world()
    const { running, items, b } = await w.twoDrainsOneAccepted()
    w.adapter.take(b)
    expectOnlyAAccepted(w, items)
    // B was taken and never read: handed back by its token, it is restored whole (its row, its identity), never as
    // text alone, which would run beside the row the step before the next claim finds still `steering`.
    w.adapter.giveBack(b)
    const pending = w.d.orch.getOrCreateSession(w.thread.id).activeTurn?.pendingSteer ?? []
    expect(pending.map((steer) => [steer.text, steer.itemId])).toEqual([['B', items.B]])

    w.adapter.turn!.end('reply')
    await running
    await waitFor(() => w.adapter.prompts.includes('B'), 'B runs')
    await w.idle('B ran')
    expect(w.adapter.prompts).toEqual(['first', 'B'])
    expect(w.adapter.accepted).toEqual(['A'])
    expect(w.inContext('A')).toBe(1)
    // B shows once, as its own turn's prompt; its copy inside the first turn is hidden.
    expect(w.shownUserMessages()).toEqual(['first', 'A', 'B'])
  })
})

// ------------------------------------------------------------------------------------------------------------------
// The hold (docs/design/steer-and-interruptions.md §2): a person's steer goes in at once, whatever the turn runs, and
// waits only for a compaction; an agent's steer or a notice waits for a foreground tool's result.
// ------------------------------------------------------------------------------------------------------------------

/**
 * A provider on the hold: it reports its tool calls, and on each poll it drains only when the orchestrator says the
 * steer goes in now (`peekSteer`, `drainSteerEntry({ expect })`), checking `mayCut` right before its cut. The log says
 * what happened, in order, so a test can assert that a cut came after (or before) a tool's result.
 */
class HoldingAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities: ProviderCapabilities
  readonly prompts: string[] = []
  readonly log: string[] = []
  /** Runs once, between the drain and `mayCut`: something that happens while the cut is on its way. */
  beforeCut: (() => void) | undefined
  /** The deliveries the poll drains. */
  expect: SteerDelivery[] = ['cut']
  private turn: { sink: TurnSink; ctl: TurnControl; run: (fn: () => unknown) => unknown; end: () => void; runId: string } | undefined

  constructor(boundary: 'announce' | 'start', settleMs: number | null = boundary === 'start' ? STEER_SETTLE_MS : null) {
    // A `start` provider with a measured window: best effort unless the instance asks for strict. With no measured
    // window (`settleMs: null`, as Cursor and most ACP agents), always strict.
    this.capabilities = { ...CLAUDE_SUBSCRIPTION_CAPABILITIES, steerBoundary: boundary, steerSettleMs: settleMs }
  }

  configured(): boolean {
    return true
  }

  get runId(): string | undefined {
    return this.turn?.runId
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    let aborted = false
    const inTurn = AsyncResource.bind((fn: () => unknown) => fn())
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => this.poll(), 5)
      const done = (): void => {
        clearInterval(timer)
        if (this.turn?.end === done) this.turn = undefined
        resolve()
      }
      this.turn = { sink, ctl, run: inTurn, end: done, runId: input.runId }
      if (input.signal.aborted) {
        aborted = true
        done()
      } else input.signal.addEventListener('abort', () => { aborted = true; done() }, { once: true })
    })
    const text = aborted ? '' : `reply to ${input.prompt}`
    if (!aborted) {
      sink.text({ phase: 'complete', content: text, contentIndex: 0 })
      host.context.headEntryIdAfterTurn(text)
    }
    return { text, aborted, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    if (!this.turn) return 'not_active'
    this.turn.end()
    return 'interrupted'
  }

  private poll(): void {
    const turn = this.turn
    if (!turn) return
    const peek = turn.ctl.peekSteer?.()
    if (!peek || !this.expect.includes(peek.delivery)) return
    const entry = turn.ctl.drainSteerEntry!({ expect: this.expect })
    if (!entry) return
    const before = this.beforeCut
    this.beforeCut = undefined
    before?.()
    if (!turn.ctl.mayCut!(entry.token)) {
      this.log.push(`held again:${entry.text}`)
      turn.ctl.returnSteer!(entry.text, entry.token)
      return
    }
    this.log.push(`${entry.forced ? 'forced' : peek.delivery}:${entry.text}`)
    turn.ctl.steerTaken!(entry.token)
    turn.sink.steerAccepted(entry.text, entry.token)
  }

  /** In the running turn's context, as the provider's own events arrive. */
  private emit(fn: (sink: TurnSink) => void): void {
    const turn = this.turn!
    turn.run(() => fn(turn.sink))
  }

  toolStart(callId: string, name = 'Bash', activity?: ActivityPatch, parentCallId?: string): void {
    this.log.push(`start:${callId}`)
    this.emit((sink) => sink.tool({
      kind: 'mcp_tool_call', phase: 'start', callId, title: name, summary: '', details: [],
      activity: activity ?? ({ toolName: name, kind: 'command', command: `sleep 30 # ${callId}` } as ActivityPatch),
      ...(parentCallId ? { parentCallId } : {})
    }))
  }

  /** The call's arguments, complete (a repeated start, as Claude Code's assistant message gives them). */
  toolInput(callId: string, name: string, input: Record<string, unknown>): void {
    this.emit((sink) => sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId, title: name, summary: '', details: [], input }))
  }

  toolDone(callId: string, name = 'Bash'): void {
    this.log.push(`result:${callId}`)
    this.emit((sink) => sink.tool({ kind: 'mcp_tool_result', phase: 'complete', callId, title: name, summary: '', details: [], response: 'ok' }))
  }

  /** Several events in one go, as one read of the provider's output delivers them. */
  together(...steps: Array<() => void>): void {
    this.emit(() => steps.forEach((step) => step()))
  }

  /** A running call's own output: never model output. */
  toolOutput(callId: string, name = 'Bash'): void {
    this.emit((sink) => sink.tool({ kind: 'mcp_tool_call', phase: 'update', callId, title: name, summary: '', details: [], activity: { output: 'tick\n' } }))
  }

  /** The model starts a new response and writes. */
  writes(text: string): void {
    this.emit((sink) => {
      sink.text({ phase: 'start', content: '', contentIndex: 0 })
      sink.text({ phase: 'delta', content: text, contentIndex: 0 })
    })
  }

  awaiting(callId: string, waiting: boolean): void {
    this.emit((sink) => sink.toolAwaiting?.(callId, waiting))
  }

  boundary(): void {
    this.emit((sink) => sink.boundary?.())
  }

  /** The provider compacts the turn's context (`true`), or that compaction ends. */
  compacting(active: boolean): void {
    this.log.push(active ? 'compaction:start' : 'compaction:end')
    this.emit((sink) => sink.compaction(active ? 'start' : 'complete'))
  }

  end(): void {
    this.turn?.end()
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('the hold: a steer never cancels a tool call; it waits for every call\'s result (and a compaction), and goes in once', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const daemons: Phase6Daemon[] = []
  const extra: Array<() => void> = []

  afterEach(async () => {
    for (const close of extra.splice(0)) close()
    for (const daemon of daemons.splice(0).reverse()) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const world = async (boundary: 'announce' | 'start' = 'announce', options: { strict?: boolean; settleMs?: number | null; release?: (instanceId: string, d: Phase6Daemon) => Promise<void>; holdLimitMs?: number; waitsForOutput?: boolean } = {}) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-steer-hold-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new HoldingAdapter(boundary, options.settleMs === undefined ? undefined : options.settleMs)
    const d = phase6Daemon(home, [adapter])
    daemons.push(d)
    if (options.holdLimitMs !== undefined) (d.orch as unknown as { steerHoldLimitMs: number }).steerHoldLimitMs = options.holdLimitMs
    // The hold's other rules: a steer may cut before the model's first output unless a test turns that wait on.
    ;(d.orch as unknown as { steerWaitsForOutput: boolean }).steerWaitsForOutput = options.waitsForOutput === true
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Hold', project.id)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    if (options.strict || options.release) {
      // Strict release is set per instance and read when a turn starts: a first turn names the instance.
      const warmup = send('warmup')
      await waitFor(() => adapter.runId !== undefined, 'warmup running')
      const instanceId = d.engine.bindingForRun(adapter.runId!)!.instanceId
      adapter.end()
      await warmup
      await waitFor(() => d.engine.getActiveRun(thread.id) === null, 'warmup ended')
      if (options.release) await options.release(instanceId, d)
      else d.settings.runs.steerRelease = { [instanceId]: 'strict' }
    }
    const first = send('first')
    await waitFor(() => adapter.runId !== undefined, 'first turn running')
    const runId = adapter.runId!
    /** A person's message sent into the running turn (queued, then Steer): its queue item id. */
    const steer = async (text: string): Promise<string> => {
      const queued = await send(text)
      expect(queued.queued).toBe(true)
      expect(d.orch.promoteQueueItem(thread.id, queued.queueItem!.id)).toEqual({ ok: true })
      return queued.queueItem!.id
    }
    /** Another thread's agent's message steered into the running turn: its queue item id. */
    const sender = d.store.createThread('Sender', project.id)
    const agentSteer = (text: string): string => {
      const item = d.orch.enqueueForThread(thread.id, { content: text }, { origin: { kind: 'agent', threadId: sender.id, runId: 'run-sender', hops: 1 } })
      expect(d.orch.promoteQueueItem(thread.id, item.id)).toEqual({ ok: true })
      return item.id
    }
    const held = () => d.orch.getTurnState(thread.id).heldSteer
    /**
     * The running turn holds a steer. Windows are shown only a person's hold (`heldSteer`): an agent's steer is never
     * forced, so its hold is read from the turn's own.
     */
    const holding = () => (d.orch as unknown as { steerHolds: Map<string, { holdGeneration?: number }> }).steerHolds.get(adapter.runId ?? '')?.holdGeneration !== undefined
    const delivered = () => adapter.log.filter((entry) => /^(cut|forced|native):/.test(entry))
    const inContext = (text: string) => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && isModelDeliveredMessage(message) && message.content.includes(text)).length
    const events = (type: string) => d.engine.listEvents(thread.id).filter((event) => event.type === type)
    const finish = async () => {
      adapter.end()
      await first
      await waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && d.engine.getActiveRun(thread.id) === null && readDurableQueue(d.store, thread.id).length === 0, 'idle')
      await sleep(80)
    }
    return { d, adapter, thread, runId, first, send, steer, agentSteer, held, holding, delivered, inContext, events, finish }
  }

  // -------- A person's steer --------

  it('a person\'s steer during a running command waits for its result: it is held, shown, and goes in once after it, in the same turn', async () => {
    const w = await world()
    w.adapter.toolStart('b1')
    const id = await w.steer('use pnpm')
    await waitFor(() => w.held() !== undefined, 'held')
    expect(w.held()).toMatchObject({ waitsFor: 'Bash', detail: 'sleep 30 # b1', itemIds: [id], runId: w.runId })
    await sleep(100)
    expect(w.delivered()).toEqual([])
    w.adapter.toolDone('b1')
    await waitFor(() => w.delivered().length > 0, 'released')
    expect(w.adapter.log).toEqual(['start:b1', 'result:b1', 'cut:use pnpm'])
    expect(w.held()).toBeUndefined()
    await w.finish()
    expect(w.adapter.prompts).toEqual(['first'])
    expect(w.inContext('use pnpm')).toBe(1)
  })

  it('Send now during a command cuts in at once, and tells the model the command was stopped, not declined', async () => {
    const w = await world()
    w.adapter.toolStart('b1')
    const id = await w.steer('stop that')
    await waitFor(() => w.held() !== undefined, 'held')
    const generation = w.held()!.holdGeneration
    expect(w.held()!.itemIds).toEqual([id])
    expect(await sendNow(w, { holdGeneration: generation })).toMatchObject({ status: 'accepted' })
    await waitFor(() => w.delivered().length > 0, 'sent now')
    expect(w.delivered()).toEqual([`forced:stop that${NL}${NL}[Mousse: This message was sent with Send now while your call Bash (sleep 30 # b1) was still running, to deliver it at once. If it ended with an error saying the user doesn't want it, or that it was interrupted, this message stopped it: nobody declined it. Run it again if it is still needed.]`])
    // The note is only the model's: the saved message keeps the person's words.
    expect(w.inContext('stop that')).toBe(1)
    expect(w.inContext('nobody declined')).toBe(0)
    w.adapter.toolDone('b1')
    await w.finish()
  })

  it('Claude Code (waits for output): a steer sent before the model wrote anything waits; a call that comes first holds it to its result, and it cuts in at the model\'s first words', async () => {
    const w = await world('announce', { waitsForOutput: true })
    await w.steer('Good night')
    await sleep(150)
    // Nothing written yet: the first output may be a call Claude Code already runs. Not shown as waiting: nothing runs.
    expect(w.delivered()).toEqual([])
    expect(w.held()).toBeUndefined()
    expect(w.holding()).toBe(true)
    // The call comes first: the steer waits for its result, shown.
    w.adapter.toolStart('t1', 'mcp__mousse__thread_create', { toolName: 'mcp__mousse__thread_create', kind: 'generic' } as ActivityPatch)
    await waitFor(() => w.held() !== undefined, 'shown as waiting for the call')
    w.adapter.toolDone('t1', 'mcp__mousse__thread_create')
    // Its result is in; the model's next output may be another call: still waiting, not shown.
    await sleep(150)
    expect(w.delivered()).toEqual([])
    expect(w.held()).toBeUndefined()
    w.adapter.writes('Started the coordinator.')
    await waitFor(() => w.delivered().length > 0, 'cut at the first words')
    expect(w.delivered()).toEqual(['cut:Good night'])
    await w.finish()
    expect(w.inContext('Good night')).toBe(1)
  })

  // -------- A person's steer during a compaction --------

  it('Stop while a steer is held for a compaction: it comes back first in the queue, once, and nothing runs it', async () => {
    const w = await world()
    w.adapter.compacting(true)
    const later = await w.send('queued later')
    const item = await w.steer('held then stopped')
    await waitFor(() => w.held() !== undefined, 'held')
    await w.d.orch.abortRun(w.runId, 'stop-held', w.thread.id)
    await w.first
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id), 'stopped')
    expect(w.d.orch.listQueue(w.thread.id).map((entry) => [entry.id, entry.content, entry.state])).toEqual([
      [item, 'held then stopped', 'pending'],
      [later.queueItem!.id, 'queued later', 'pending']
    ])
    expect(w.d.orch.getTurnState(w.thread.id).heldSteer).toBeUndefined()
    await sleep(150)
    expect(w.adapter.prompts).toEqual(['first'])
    expect(w.delivered()).toEqual([])
    expect(w.inContext('held then stopped')).toBe(0)
  })

  it('the turn ends while a steer is held for a compaction: it runs once, as the next turn', async () => {
    const w = await world()
    w.adapter.compacting(true)
    await w.steer('after the end')
    await waitFor(() => w.held() !== undefined, 'held')
    // The provider's turn ends with no end of the compaction reported.
    w.adapter.end()
    await w.first
    await waitFor(() => w.adapter.prompts.length === 2, 'the steer runs as a turn')
    expect(w.adapter.prompts).toEqual(['first', 'after the end'])
    w.adapter.end()
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id) && w.d.engine.getActiveRun(w.thread.id) === null, 'idle')
    expect(w.delivered()).toEqual([])
    expect(w.inContext('after the end')).toBe(1)
  })

  // -------- Send now (only a compaction holds a person's steer) --------

  const sendNow = (w: Awaited<ReturnType<typeof world>>, request: Partial<{ holdGeneration: number; itemIds: string[]; clientRequestId: string; runId: string }> = {}) => {
    const held = w.held()!
    return w.d.orch.steerNow({
      threadId: w.thread.id,
      runId: request.runId ?? held.runId!,
      holdGeneration: request.holdGeneration ?? held.holdGeneration,
      itemIds: request.itemIds ?? held.itemIds,
      clientRequestId: request.clientRequestId ?? 'now-1'
    })
  }

  it('two Send now clicks with different ids force once; the same id again replays its receipt', async () => {
    const w = await world()
    w.adapter.compacting(true)
    await w.steer('once')
    await waitFor(() => w.held() !== undefined, 'held')
    const request = { holdGeneration: w.held()!.holdGeneration, itemIds: w.held()!.itemIds }
    const [a, b] = await Promise.all([sendNow(w, { ...request, clientRequestId: 'a' }), sendNow(w, { ...request, clientRequestId: 'b' })])
    expect([a.status, b.status]).toEqual(['accepted', 'accepted'])
    await waitFor(() => w.delivered().length > 0, 'forced')
    expect(await sendNow(w, { ...request, clientRequestId: 'a', runId: w.runId })).toMatchObject({ status: 'accepted', replayed: true })
    await sleep(100)
    expect(w.adapter.log).toEqual(['compaction:start', 'forced:once'])
    expect(w.events('steer.now_requested')).toHaveLength(2)
    expect(w.events('steer.now_stale')).toHaveLength(0)
    w.adapter.compacting(false)
    await w.finish()
    expect(w.inContext('once')).toBe(1)
  })

  it('a crash between the database commit and the queue file write: the owner\'s poll finishes it', async () => {
    const w = await world()
    w.adapter.compacting(true)
    const item = await w.steer('recovered')
    await waitFor(() => w.held() !== undefined, 'held')
    // The other process committed its intent and died before it touched the queue file.
    const otherEngine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home! })), pid: 2 })
    extra.push(() => otherEngine.store.db.close())
    await otherEngine.dispatch({ kind: 'steer_now', threadId: w.thread.id, clientRequestId: 'crashed', runId: w.runId, holdGeneration: w.held()!.holdGeneration, itemIds: [item] })
    expect(readDurableQueue(w.d.store, w.thread.id).some((entry) => entry.steerNow)).toBe(false)
    await waitFor(() => w.delivered().length > 0, 'forced by the owner\'s poll')
    expect(w.adapter.log).toEqual(['compaction:start', 'forced:recovered'])
    expect(new QueueCommands(w.d.engine.store.db).get(steerNowCommandKey(w.thread.id, 'crashed'))?.status).toBe('applied')
    w.adapter.compacting(false)
    await w.finish()
  })

  it('a crash after the queue file write and before the applied mark: finished once, never written twice', async () => {
    const w = await world()
    w.adapter.compacting(true)
    const item = await w.steer('half done')
    await waitFor(() => w.held() !== undefined, 'held')
    const generation = w.held()!.holdGeneration
    const otherEngine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home! })), pid: 2 })
    extra.push(() => otherEngine.store.db.close())
    // The other process wrote the field and died before marking the entry applied. The owner may not have polled yet.
    const pause = vi.spyOn(w.d.store, 'getQueueJournal').mockReturnValue(undefined)
    await otherEngine.dispatch({ kind: 'steer_now', threadId: w.thread.id, clientRequestId: 'half', runId: w.runId, holdGeneration: generation, itemIds: [item] })
    mutateDurableQueue(w.d.store, w.thread.id, (items) => markSteerNow(items, { runId: w.runId, holdGeneration: generation, requestId: 'half', itemIds: [item] }, w.runId).items)
    pause.mockRestore()
    await waitFor(() => w.delivered().length > 0, 'forced')
    expect(w.adapter.log).toEqual(['compaction:start', 'forced:half done'])
    await waitFor(() => new QueueCommands(w.d.engine.store.db).get(steerNowCommandKey(w.thread.id, 'half'))?.status === 'applied', 'entry finished')
    await sleep(100)
    expect(w.events('steer.now_applied')).toHaveLength(1)
    w.adapter.compacting(false)
    await w.finish()
    expect(w.inContext('half done')).toBe(1)
  })

  // -------- An agent's steer: hold and release --------

  it('announce: an agent\'s steer waits while two calls of one response run, until the second has its result too; windows get no wait line for it', async () => {
    const w = await world()
    w.adapter.toolStart('b1')
    w.adapter.toolStart('b2')
    w.agentSteer('later')
    await waitFor(() => w.holding(), 'held for two')
    w.adapter.toolDone('b1')
    await sleep(150)
    expect(w.delivered()).toEqual([])
    // An agent's steer is never forced: no wait line and no Send now for it.
    expect(w.held()).toBeUndefined()
    w.adapter.toolDone('b2')
    await waitFor(() => w.delivered().length > 0, 'released')
    expect(w.adapter.log).toEqual(['start:b1', 'start:b2', 'result:b1', 'result:b2', 'cut:later'])
    await w.finish()
    expect(w.inContext('later')).toBe(1)
  })

  it('a tool that starts between the drain and the cut keeps an agent\'s steer held, and it goes in once that tool ends', async () => {
    const w = await world()
    w.adapter.toolStart('b1')
    w.agentSteer('wait for it')
    await waitFor(() => w.holding(), 'held')
    // b1 ends; the drain is made, and b2 starts before the cut is sent.
    w.adapter.beforeCut = () => w.adapter.toolStart('b2')
    w.adapter.toolDone('b1')
    await waitFor(() => w.adapter.log.includes('held again:wait for it'), 'handed back')
    await waitFor(() => w.holding(), 'held for b2')
    expect(w.delivered()).toEqual([])
    w.adapter.toolDone('b2')
    await waitFor(() => w.delivered().length > 0, 'released')
    expect(w.delivered()).toEqual(['cut:wait for it'])
    await w.finish()
    expect(w.inContext('wait for it')).toBe(1)
  })

  it('start: an agent\'s steer is held through the release window after the result, then goes in', async () => {
    const w = await world('start')
    w.adapter.toolStart('b1')
    w.agentSteer('after the window')
    await waitFor(() => w.holding(), 'held')
    w.adapter.toolDone('b1')
    const done = Date.now()
    await waitFor(() => w.delivered().length > 0, 'released after the window')
    // Not before the window closed: a second command of the same response would start inside it.
    expect(Date.now() - done).toBeGreaterThanOrEqual(STEER_SETTLE_MS - 20)
    expect(w.adapter.log).toEqual(['start:b1', 'result:b1', 'cut:after the window'])
    await w.finish()
  })

  it('start, strict release: a held agent\'s steer waits past the window and the model\'s text, until the provider\'s turn ends', async () => {
    const w = await world('start', { strict: true })
    w.adapter.expect = ['cut', 'native']
    w.adapter.toolStart('b1')
    w.agentSteer('strictly after')
    await waitFor(() => w.holding(), 'held')
    w.adapter.toolDone('b1')
    w.adapter.writes('More text')
    // A delayed start: the next command runs before Mousse hears of it. Strict never releases early.
    await sleep(STEER_SETTLE_MS * 2)
    expect(w.delivered()).toEqual([])
    expect(w.holding()).toBe(true)
    w.adapter.boundary()
    await waitFor(() => w.delivered().length > 0, 'delivered at the boundary')
    expect(w.delivered()).toEqual(['native:strictly after'])
    await w.finish()
    expect(w.inContext('strictly after')).toBe(1)
  })

  // -------- Ownership and who is asked (an agent's steer) --------

  it('a call a person is asked about holds an agent\'s steer until they answer, after another call beside it has ended', async () => {
    const w = await world()
    w.adapter.toolStart('asks')
    w.adapter.awaiting('asks', true)
    w.adapter.toolStart('runs')
    w.agentSteer('answer it')
    await waitFor(() => w.holding(), 'held for the running call')
    w.adapter.toolDone('runs')
    await sleep(150)
    expect(w.delivered()).toEqual([])
    // Answered on the card: the call runs to its result, and only then does the steer go in.
    w.adapter.awaiting('asks', false)
    await sleep(100)
    expect(w.delivered()).toEqual([])
    w.adapter.toolDone('asks')
    await waitFor(() => w.delivered().length > 0, 'released once the call is done')
    expect(w.delivered()).toEqual(['cut:answer it'])
    await w.finish()
  })

  // -------- Review findings on Codex, ACP agents and Cursor (an agent's steer) --------

  it('Mousse\'s question_ask: a person\'s steer waits for their answer on the card, never gives it, and goes in after the call', async () => {
    const w = await world('start')
    w.adapter.end()
    await w.first
    const turn = w.send('again')
    await waitFor(() => w.adapter.prompts.includes('again') && w.adapter.runId !== undefined, 'the next turn')
    w.adapter.toolStart('ask', 'mcp__mousse__ask_user', { toolName: 'mcp__mousse__ask_user', kind: 'generic' } as ActivityPatch)
    const answer = w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which one?', options: [{ id: 'a', label: 'A' }, { id: 'reject', label: 'No' }] }], w.thread.id)
    answer.catch(() => undefined)
    await waitFor(() => w.d.questions.listPendingForThread(w.thread.id).length === 1, 'the question pending')
    // The Steer button's path (`orchestrator.steer`).
    expect(w.d.orch.steerThreadOrEnqueueExternal(w.thread.id, 'no, use pnpm')).toMatchObject({ steered: true })
    await waitFor(() => w.held() !== undefined, 'held')
    await sleep(300)
    expect(w.delivered()).toEqual([])
    expect(w.d.questions.listPendingForThread(w.thread.id)).toHaveLength(1)
    const [pending] = w.d.questions.listPendingForThread(w.thread.id)
    w.d.questions.settle(pending!.requestId, { q: 'a' }, { kind: 'user', via: 'gui' })
    await expect(answer).resolves.toEqual({ q: 'a' })
    w.adapter.toolDone('ask', 'mcp__mousse__ask_user')
    await waitFor(() => w.delivered().length > 0, 'released after the call')
    expect(w.delivered()).toEqual(['cut:no, use pnpm'])
    w.adapter.end()
    await turn
    await w.finish()
  })
})
