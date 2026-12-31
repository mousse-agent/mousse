/**
 * Releasing idle threads from the daemon's memory (`docs/design/idle-thread-release.md`), end to end on a real
 * `OrchestratorService`, Run Engine and effect worker, with a provider stand-in whose turns can be held, steered and
 * stopped. The clock of the release is the test's: a sweep runs when the test calls it.
 *
 * A thread is released only when nothing is running, queued or waiting and disk already has everything; a send, Steer
 * or Stop that meets a release runs exactly once; reloads at once share one session; a thread a window shows stays
 * loaded; a failed or interrupted release loses nothing; and the kill switch turns it all off.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { getCliBuildOptions } from '../../scripts/build-cli.mjs'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import type { HarnessGateway } from '../../src/mms/harness/gateway'
import { MAX_PREPARED, MAX_RELEASES_PER_SWEEP, ThreadResidency } from '../../src/mms/orchestrator/ThreadResidency'
import type { ChatMessage } from '../../src/shared/types'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'
import { readOffers } from '../support/deliveryControl'

vi.setConfig({ testTimeout: 60_000 })

const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }
const MINUTE = 60_000

/** A provider whose turns take steers while they run, and hold until released or interrupted. */
class HoldingAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly prompts: string[] = []
  readonly steers: string[] = []
  /** The history each turn was given, by prompt. */
  readonly histories = new Map<string, string[]>()
  holdPrompts = new Set<string>()
  takeSteers = true
  /** Runs work as a timer, socket or process the last turn started would: in that turn's async context. */
  fromLastTurn!: ReturnType<typeof AsyncLocalStorage.snapshot>
  private readonly releases = new Map<string, () => void>()
  private readonly interrupts = new Set<() => void>()

  configured(): boolean {
    return true
  }

  release(prompt: string): void {
    this.holdPrompts.delete(prompt)
    this.releases.get(prompt)?.()
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    this.fromLastTurn = AsyncLocalStorage.snapshot()
    this.histories.set(input.prompt, [input.priorHistory ?? '', input.prompt].filter(Boolean))
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    let aborted = false
    const unregister = readOffers(ctl, (batch) => {
      if (!this.takeSteers || aborted) return false
      this.steers.push(batch.text)
      return true
    })
    if (this.holdPrompts.has(input.prompt)) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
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
    if (!aborted) await ctl.delivery.atBoundary()
    unregister()
    const text = aborted ? '' : `reply to ${input.prompt}`
    if (!aborted) {
      sink.text({ phase: 'complete', content: text, contentIndex: 0 })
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

describe('idle threads are released from memory and reload exactly as they were', () => {
  let home: string | undefined
  const previous = { home: process.env.MOUSSE_HOME }
  const daemons: Phase6Daemon[] = []

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined)
    if (previous.home === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previous.home
    if (home) {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* the OS cleans up */ }
    }
    home = undefined
  })

  /** A daemon over `home` that saves its sessions the way the profile does (`persistOrchestratorThread`). */
  const daemonAt = (dir: string, adapter: HoldingAdapter): Phase6Daemon => {
    const d = phase6Daemon(dir, [adapter])
    daemons.push(d)
    d.orch.setPersistCallback((threadId) => {
      if (!threadId || !d.store.getThread(threadId) || !d.orch.hasSession(threadId)) return
      d.store.mutateThreadData(threadId, () => ({
        messages: d.orch.liveMessagesForSave(threadId) as ChatMessage[],
        contextState: d.orch.getContextStateForSave(threadId) ?? null
      }))
    })
    return d
  }

  const world = () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-idle-release-'))
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new HoldingAdapter()
    const d = daemonAt(home, adapter)
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Idle', project.id)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    let clock = Date.parse('2026-11-10T12:00:00.000Z')
    d.orch.residency.now = () => clock
    const advance = (ms: number): void => {
      clock += ms
    }
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    const queue = () => d.engine.queue.list(thread.id)
    const pending = () => d.orch.listQueue(thread.id).map((item) => item.content)
    const loaded = () => d.orch.hasSession(thread.id)
    const hold = () => d.orch.releaseHoldReason(thread.id)
    /** Waits until the thread may be released (its turn, title and queue all done). */
    const settled = async (label: string): Promise<void> => {
      await waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && queue().length === 0 && d.engine.getActiveRun(thread.id) === null, label)
      await waitFor(() => hold() === undefined, `${label}: still held (${hold()})`)
    }
    /** Sweeps after the thread has been idle past the release time. */
    const sweepIdle = (): string[] => {
      advance(11 * MINUTE)
      return d.orch.residency.sweepNow()
    }
    const userMessages = () => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user').map((message) => message.content)
    const onDisk = () => d.store.loadThreadData(thread.id).messages.map((message) => `${message.role}:${message.content}`)
    return { d, adapter, thread, send, queue, pending, loaded, hold, settled, sweepIdle, advance, userMessages, onDisk }
  }

  const expectEachOnce = (adapter: HoldingAdapter, texts: string[]): void => {
    const delivered = [...adapter.prompts, ...adapter.steers]
    for (const text of texts) expect(delivered.filter((seen) => seen === text), text).toHaveLength(1)
    expect([...delivered].sort()).toEqual([...texts].sort())
  }

  it('releases a thread idle past the release time; the next send reloads it and runs once with the full history', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    const before = w.onDisk()
    expect(before).toEqual(['user:first', 'assistant:reply to first'])

    // Not yet idle long enough.
    w.advance(9 * MINUTE)
    expect(w.d.orch.residency.sweepNow()).toEqual([])
    expect(w.loaded()).toBe(true)
    expect(w.sweepIdle()).toEqual([w.thread.id])
    expect(w.loaded()).toBe(false)
    // The thread database cache let go of it too.
    expect(w.d.store.threadDbCacheStats().threads).toBe(0)

    await w.send('second')
    await w.settled('second turn')
    expect(w.adapter.prompts).toEqual(['first', 'second'])
    expect(w.adapter.histories.get('second')!.join('\n')).toContain('reply to first')
    expect(w.onDisk()).toEqual(['user:first', 'assistant:reply to first', 'user:second', 'assistant:reply to second'])
    expect(w.d.orch.residency.counters).toMatchObject({ released: 1, reloads: 1, staleUses: 0, failedReleases: 0 })
  })

  it('a thread leaves memory whole while something its turn started still runs, which goes on in the reloaded thread', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    const session = new WeakRef(w.d.orch.getOrCreateSession(w.thread.id))
    expect(w.sweepIdle()).toEqual([w.thread.id])
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    await waitFor(() => {
      collect()
      return session.deref() === undefined
    }, 'the released session is still held')

    const reloaded = await w.d.orch.ensureSessionLoaded(w.thread.id)
    expect(w.adapter.fromLastTurn(() => (w.d.orch as unknown as { session: unknown }).session)).toBe(reloaded)
  })

  it('release then reload gives the same transcript and context, moves no updatedAt and emits nothing', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    const session = w.d.orch.getOrCreateSession(w.thread.id)
    const messages = JSON.stringify(session.messages)
    const context = JSON.stringify({ measurement: session.contextMeasurement, cache: session.cacheObservation })
    const updatedAt = w.d.store.getThread(w.thread.id)!.updatedAt
    const emitted: string[] = []
    const emit = w.d.orch.emit.bind(w.d.orch)
    w.d.orch.emit = ((event: string, ...args: unknown[]) => {
      emitted.push(event)
      return emit(event, ...args)
    }) as typeof w.d.orch.emit
    // Window events come from the orchestrator and the thread store (`threads.touched`, `threads.updated`).
    const touched: string[] = []
    const storeEmit = w.d.store.emit.bind(w.d.store)
    w.d.store.emit = ((event: string, ...args: unknown[]) => {
      touched.push(event)
      return storeEmit(event, ...args)
    }) as typeof w.d.store.emit

    expect(w.sweepIdle()).toEqual([w.thread.id])
    expect(w.d.orch.residency.counters.unsavedAtRelease).toBe(0)
    const reloaded = await w.d.orch.ensureSessionLoaded(w.thread.id)
    expect(reloaded).not.toBe(session)
    expect(JSON.stringify(reloaded.messages)).toBe(messages)
    expect({ measurement: reloaded.contextMeasurement, cache: reloaded.cacheObservation }).toEqual(JSON.parse(context))
    expect(emitted).toEqual([])
    expect(touched).toEqual([])
    expect(w.d.store.getThread(w.thread.id)!.updatedAt).toBe(updatedAt)
    // The turn state a window reads is kept.
    expect(w.d.orch.getTurnState(w.thread.id).phase).not.toBe('streaming')
  })

  it('a prepared thread is loaded without a turn and stays for five minutes after the last call, past the cap on idle threads', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    w.sweepIdle()
    expect(w.loaded()).toBe(false)
    const residency = w.d.orch.residency
    residency.maxIdleLoaded = 0
    const warmed = vi.spyOn((w.d.orch as unknown as { harness: HarnessGateway }).harness, 'warm')
    w.d.orch.prepareThread(w.thread.id)
    // Before it returns, while the caller's access is the one just checked; the thread itself loads after.
    expect(warmed.mock.calls).toEqual([[MODEL.instanceId, w.thread.id]])
    expect(w.loaded()).toBe(false)
    await waitFor(() => w.loaded(), 'prepared')
    w.advance(4 * MINUTE)
    expect(residency.sweepNow()).toEqual([])
    // The last reply was played: the time starts again.
    w.d.orch.prepareThread(w.thread.id)
    await w.d.orch.ensureSessionLoaded(w.thread.id)
    w.advance(5 * MINUTE - 1)
    expect(residency.sweepNow()).toEqual([])
    w.advance(1)
    expect(residency.sweepNow()).toEqual([w.thread.id])
    // Nothing was sent, and a thread that is gone is not made.
    expect(w.adapter.prompts).toEqual(['first'])
    expect(w.onDisk()).toEqual(['user:first', 'assistant:reply to first'])
    w.d.orch.prepareThread('no-such-thread')
    expect(w.d.orch.hasSession('no-such-thread')).toBe(false)
    // Nor is an archived one loaded.
    w.d.store.setThreadArchived(w.thread.id, true)
    w.d.orch.prepareThread(w.thread.id)
    expect(residency.isHeld(w.thread.id)).toBe(false)
  })

  it('preparing a thread whose turn is running leaves that turn and its unfinished rows alone', async () => {
    const w = world()
    w.adapter.holdPrompts.add('long')
    const sent = w.send('long')
    await waitFor(() => w.adapter.prompts.length === 1, 'the turn to reach the provider')
    const session = w.d.orch.getOrCreateSession(w.thread.id)
    const open = { id: 'open-row', role: 'assistant', content: '', timestamp: '2026-11-10T12:00:00.000Z', activity: { type: 'command', toolCallId: 't1', toolName: 'Bash', status: 'running', startedAt: '2026-11-10T12:00:00.000Z' } } as unknown as ChatMessage
    session.messages.push(open)
    const before = JSON.stringify(session.messages)
    w.d.orch.prepareThread(w.thread.id)
    expect(await w.d.orch.ensureSessionLoaded(w.thread.id)).toBe(session)
    expect(JSON.stringify(session.messages)).toBe(before)
    expect(session.isTurnRunning()).toBe(true)
    session.messages.splice(session.messages.indexOf(open), 1)
    w.adapter.release('long')
    await sent
    await w.settled('the held turn')
    expect(w.adapter.prompts).toEqual(['long'])
  })

  it('preparing a thread nobody opened since a crash settles it as opening it does, sends nothing, and the next message runs', async () => {
    const rowOf = (id: string) => ({ id, role: 'assistant', content: '', timestamp: '2026-11-10T12:00:00.000Z', activity: { type: 'command', toolCallId: 't1', toolName: 'Bash', status: 'running', startedAt: '2026-11-10T12:00:00.000Z' } }) as unknown as ChatMessage
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    const opened = w.d.store.createThread('Opened', w.d.store.getThread(w.thread.id)!.projectId)
    w.sweepIdle()
    expect(w.loaded()).toBe(false)
    // What a crash leaves on disk: a command that was running, in a thread with no session.
    for (const id of [w.thread.id, opened.id]) w.d.store.mutateThreadData(id, (data) => ({ messages: [...data.messages, rowOf('cut')] }))
    const rowIn = (id: string) => w.d.store.loadThreadData(id).messages.find((message) => message.id === 'cut')!.activity as { status: string; interruptedBy?: string }
    const count = w.onDisk().length
    w.d.orch.getOrCreateSession(opened.id)
    w.d.orch.prepareThread(w.thread.id)
    await waitFor(() => w.loaded(), 'prepared')
    await waitFor(() => rowIn(w.thread.id).status !== 'running', 'the cut-off row to be settled')
    expect(rowIn(w.thread.id)).toMatchObject({ status: 'interrupted', interruptedBy: 'daemon_restart' })
    expect(rowIn(opened.id)).toMatchObject({ status: rowIn(w.thread.id).status, interruptedBy: rowIn(w.thread.id).interruptedBy })
    expect(w.onDisk()).toHaveLength(count)
    expect(w.adapter.prompts).toEqual(['first'])
    await w.send('second')
    await w.settled('second turn')
    expect(w.adapter.prompts).toEqual(['first', 'second'])
    expect(w.adapter.histories.get('second')!.join('\n')).toContain('reply to first')
  })

  it('holds only the last few prepared threads, whoever asks for more', () => {
    const loaded = Array.from({ length: MAX_PREPARED + 3 }, (_, at) => `t${at}`)
    const residency = new ThreadResidency({ loadedThreadIds: () => loaded, holdReason: () => undefined, releaseIfIdle: () => true }, { now: () => 0, maxIdleLoaded: 0, lruMinIdleMs: 0 })
    for (const id of loaded) residency.hold(id, 1000)
    // Asked for again, the oldest one left is the newest.
    residency.hold('t3', 1000)
    residency.hold('t0', 1000)
    expect(residency.sweepNow().sort()).toEqual(['t1', 't2', 't4'])
  })

  it('one sweep releases a bounded number of threads, and the next ones the rest', () => {
    const loaded = new Set(Array.from({ length: MAX_RELEASES_PER_SWEEP * 2 + 1 }, (_, i) => `thread-${i}`))
    let clock = 0
    const residency = new ThreadResidency({ loadedThreadIds: () => loaded, holdReason: () => undefined, releaseIfIdle: (id) => loaded.delete(id) }, { now: () => clock })
    for (const id of loaded) residency.touch(id)
    clock = 11 * MINUTE
    expect([1, 2, 3].map(() => residency.sweepNow().length)).toEqual([MAX_RELEASES_PER_SWEEP, MAX_RELEASES_PER_SWEEP, 1])
  })

  it('a send in the same tick as the sweep runs once, in either order', async () => {
    for (const order of ['microtask', 'immediate'] as const) {
      const w = world()
      await w.send('first')
      await w.settled('first turn')
      w.advance(11 * MINUTE)
      let sent: Promise<unknown>
      if (order === 'microtask') {
        queueMicrotask(() => w.d.orch.residency.sweepNow())
        sent = w.send('second')
      } else {
        sent = w.send('second')
        setImmediate(() => w.d.orch.residency.sweepNow())
      }
      await sent
      await w.settled('second turn')
      expect(w.adapter.prompts, order).toEqual(['first', 'second'])
      expect(w.d.engine.listRuns(w.thread.id)).toHaveLength(2)
      expect(w.onDisk(), order).toEqual(['user:first', 'assistant:reply to first', 'user:second', 'assistant:reply to second'])
      expect(w.d.orch.residency.counters.staleUses).toBe(0)
      await daemons.pop()!.stop()
      try { rmSync(home!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* the OS cleans up */ }
    }
  })

  it('a late Steer on a message that already ran, after a release, runs nothing twice', async () => {
    const w = world()
    w.adapter.holdPrompts.add('first')
    const first = w.send('first')
    await waitFor(() => w.adapter.prompts.includes('first'), 'first turn')
    const c = await w.send('C')
    w.adapter.release('first')
    await first
    await w.settled('queue drained')
    expect(w.sweepIdle()).toEqual([w.thread.id])
    // The message already ran; a late Steer click on it changes nothing and loads the thread to answer.
    let late: unknown
    try { late = w.d.orch.promoteQueueItem(w.thread.id, c.queueItem!.id) } catch (error) { late = error }
    expect(late).toBeInstanceOf(Error)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expectEachOnce(w.adapter, ['first', 'C'])
  })

  it('a sweep while a reload is reading the thread skips it', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    expect(w.sweepIdle()).toEqual([w.thread.id])
    const reload = w.d.orch.ensureSessionLoaded(w.thread.id)
    // A synchronous caller loads it meanwhile; the reload in the read worker has not finished.
    const sync = w.d.orch.getOrCreateSession(w.thread.id)
    expect(w.d.orch.residency.isWarming(w.thread.id)).toBe(true)
    expect(w.sweepIdle()).toEqual([])
    expect(w.hold()).toBe('reloading')
    expect(await reload).toBe(sync)
    expect(w.sweepIdle()).toEqual([w.thread.id])
  })

  it('a failed save at release leaves the thread loaded and loses nothing', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    // Something only memory has: a message not saved yet.
    w.d.orch.getOrCreateSession(w.thread.id).messages.push({ id: 'unsaved-1', role: 'user', content: 'not saved yet', timestamp: new Date().toISOString() } as ChatMessage)
    const save = w.d.store.mutateThreadData.bind(w.d.store)
    w.d.store.mutateThreadData = (() => { throw new Error('disk full') }) as typeof w.d.store.mutateThreadData
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(w.sweepIdle()).toEqual([])
    warn.mockRestore()
    expect(w.loaded()).toBe(true)
    expect(w.d.orch.residency.counters.failedReleases).toBe(1)
    w.d.store.mutateThreadData = save
    expect(w.sweepIdle()).toEqual([w.thread.id])
    expect(w.d.orch.residency.counters.unsavedAtRelease).toBe(2)
    expect(w.onDisk()).toContain('user:not saved yet')
  })

  it('each condition of the rule holds the thread on its own', async () => {
    const w = world()
    await w.send('first')
    await w.settled('first turn')
    const session = w.d.orch.getOrCreateSession(w.thread.id)
    const orch = w.d.orch as unknown as Record<string, Map<string, unknown> | Set<string>>
    const cases: Array<[string, () => () => void]> = [
      ['turnAdmitted', () => { session.turnAdmitted = true; return () => { session.turnAdmitted = false } }],
      ['drainAfterSettle', () => { session.drainAfterSettle = true; return () => { session.drainAfterSettle = false } }],
      ['abortRequested', () => { session.abortRequested = true; return () => { session.abortRequested = false } }],
      ['stopping', () => { session.stopping = true; return () => { session.stopping = false } }],
      ['setupStop', () => { session.setupStop = new AbortController(); return () => { session.setupStop = null } }],
      ['executionLease', () => { session.executionLease = {} as never; return () => { session.executionLease = null } }],
      ['failedConnectionRequest', () => { session.failedConnectionRequest = { content: 'retry' } as never; return () => { session.failedConnectionRequest = null } }],
      ['open activity row', () => {
        session.messages.push({ id: 'tool-1', role: 'assistant', content: '', activity: { status: 'running' }, timestamp: new Date().toISOString() } as unknown as ChatMessage)
        return () => { session.messages.pop() }
      }],
      ['queue on disk', () => {
        w.d.engine.queue.mutate(w.thread.id, () => [{ id: 'q1', threadId: w.thread.id, content: 'queued', createdAt: new Date().toISOString(), state: 'pending', intent: 'normal' } as never])
        return () => w.d.engine.queue.mutate(w.thread.id, () => [])
      }],
      ['compaction', () => { (orch.compactions as Map<string, unknown>).set(w.thread.id, new AbortController()); return () => { (orch.compactions as Map<string, unknown>).delete(w.thread.id) } }],
      ['title work', () => { (orch.titleWork as Map<string, unknown>).set(w.thread.id, Promise.resolve()); return () => { (orch.titleWork as Map<string, unknown>).delete(w.thread.id) } }],
      ['provider background', () => { (orch.providerBackground as Set<string>).add(w.thread.id); return () => { (orch.providerBackground as Set<string>).delete(w.thread.id) } }],
      ['scheduled turn', () => { (orch.scheduledTurnThreads as Set<string>).add(w.thread.id); return () => { (orch.scheduledTurnThreads as Set<string>).delete(w.thread.id) } }],
      ['startup drain', () => { (orch.startupDrainScheduled as Set<string>).add(w.thread.id); return () => { (orch.startupDrainScheduled as Set<string>).delete(w.thread.id) } }],
      ['warming', () => { w.d.orch.residency.beginWarm(w.thread.id); return () => w.d.orch.residency.endWarm(w.thread.id) }],
      ['viewed', () => { w.d.orch.setThreadViewed('window', w.thread.id, true); return () => w.d.orch.setThreadViewed('window', w.thread.id, false) }],
      ['question', () => {
        const asked = w.d.questions.requestAnswers([{ id: 'q', prompt: 'x', options: [{ id: 'a', label: 'A' }] }], w.thread.id).catch(() => undefined)
        void asked
        return () => w.d.questions.dismissAllForThread(w.thread.id)
      }]
    ]
    expect(w.hold()).toBeUndefined()
    for (const [name, apply] of cases) {
      const undo = apply()
      expect(w.hold(), name).toBeDefined()
      expect(w.sweepIdle(), name).toEqual([])
      expect(w.loaded(), name).toBe(true)
      undo()
      expect(w.hold(), `${name} undone`).toBeUndefined()
    }
    expect(w.sweepIdle()).toEqual([w.thread.id])
  })
})

/**
 * A real process kill at the release save's transaction boundary. The daemon runs in a child process
 * (`tests/support/idleReleaseCrashChild.ts`, bundled as the CLI is): thread A ran a turn and owes a save; thread B has a
 * turn held and a message queued behind it. A's release starts and the child kills itself (SIGKILL) right before or
 * right after the save's COMMIT. A daemon started on the same home then recovers.
 */
describe('a process killed inside a release', () => {
  let bundle: string
  let root: string
  const homes: string[] = []

  beforeAll(async () => {
    const repo = resolve(__dirname, '..', '..')
    // Beside the checkout, so the child resolves its packages from node_modules.
    root = join(repo, 'out', 'test-builds', `idle-release-crash-${process.pid}`)
    mkdirSync(root, { recursive: true })
    bundle = join(root, 'child.mjs')
    const options = getCliBuildOptions(repo)
    await build({ ...options, entryPoints: [join(repo, 'tests', 'support', 'idleReleaseCrashChild.ts')], outfile: bundle, sourcemap: false, logLevel: 'silent', plugins: [] })
  }, 180_000)

  afterAll(() => {
    for (const dir of [root, ...homes]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* the OS cleans up */ }
    }
  })

  const runChild = (args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_THREAD_DB_WORKER: 'inline' }
    for (const key of Object.keys(env)) if (key.startsWith('VITEST')) delete env[key]
    return spawnSync(process.execPath, [bundle, ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 })
  }

  for (const variant of ['before', 'after'] as const) {
    it(`killed just ${variant} the COMMIT: the queued message survives and runs once, no turn runs twice, and the transcript is whole`, () => {
      // Outside any repository: the child's test project must never resolve to this checkout's git repository.
      const home = mkdtempSync(join(tmpdir(), `mousse-idle-crash-${variant}-`))
      homes.push(home)
      const outside = spawnSync('git', ['-C', home, 'rev-parse', '--git-dir'], { encoding: 'utf-8' })
      expect(outside.status).not.toBe(0)
      const killed = runChild(['first', home, variant])
      expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '').toBe('')
      // A was releasable when the sweep ran, and the process died inside that release.
      expect(readFileSync(join(home, 'armed'), 'utf-8')).toBe('releasable')
      expect(existsSync(join(home, 'survived'))).toBe(false)
      expect(killed.status === 0).toBe(false)

      const restarted = runChild(['restart', home])
      expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', restarted.stderr).toBe('')
      expect(restarted.status).toBe(0)
      const result = JSON.parse(readFileSync(join(home, 'result.json'), 'utf-8')) as { a: string[]; b: string[]; bQueue: number; bRuns: Array<{ clientRequestId: string | null; status: string }>; bActive: boolean }
      // A: the last committed transcript. Before the COMMIT nothing of the release's save is on disk; after it, all is.
      expect(result.a).toEqual(variant === 'before' ? ['a-first', 'reply to a-first'] : ['a-first', 'reply to a-first', 'a-owed'])
      // B: the queued message survived the kill and ran once, after the restart.
      expect(result.bQueue).toBe(0)
      expect(result.b.filter((text) => text === 'b-queued')).toHaveLength(1)
      const prompts = readFileSync(join(home, 'prompts.log'), 'utf-8').trim().split('\n')
      expect(prompts.filter((line) => line === 'restart:b-queued')).toHaveLength(1)
      expect(prompts.filter((line) => line.endsWith(':b-queued'))).toHaveLength(1)
      // The turns the first process ran are not run again, the held one included.
      expect(prompts.filter((line) => line.startsWith('restart:')).map((line) => line.slice('restart:'.length))).toEqual(['b-queued'])
      // Exactly one run completed on B, the queued message's, and none is running.
      expect(result.bActive).toBe(false)
      expect(result.bRuns.filter((run) => run.status === 'completed')).toEqual([{ clientRequestId: 'b-2', status: 'completed' }])
    }, 120_000)
  }
})
