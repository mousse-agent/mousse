import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { MmsRemoteBackend } from '../../src/mms/bridge/remote/MmsBackend'
import { RemoteApi } from '../../src/mms/bridge/remote/RemoteApi'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, TurnBridge, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { systemClock } from '../../src/mms/net/clock'
import type { RpcContext } from '../../src/mms/net/contracts'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import { SPOKEN_REPLY_PREAMBLE, stripSpokenSteerPreamble, withSpokenSteerPreamble } from '../../src/mms/run/spokenReply'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { newId, type NodeId } from '../../src/shared/net/ids'
import type { Thread } from '../../src/shared/types'

interface ScriptedTurn {
  input: TurnInput
  sink: TurnSink
  ctl: TurnControl
  host: AdapterHost
  bridge: TurnBridge
}

class ScriptedAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly turns: ScriptedTurn[] = []

  constructor(private readonly script: (turn: ScriptedTurn, index: number) => Promise<string> | string) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const bridge = host.bridge
    if (!bridge) throw new Error('expected a turn bridge')
    const turn: ScriptedTurn = { input, sink, ctl, host, bridge }
    const index = this.turns.push(turn) - 1
    const providerRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(turn, index)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    host.context.nativeHistoryAfterTurn(text)
    return {
      text,
      aborted: false,
      modelName: 'scripted',
      totalResponseTimeMs: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('read-aloud instruction for voice mode turns and steers', () => {
  let home: string
  let mms: MousseMainService
  let previousHome: string | undefined

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-spoken-reply-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  })

  afterEach(async () => {
    await mms?.stop()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  const setup = async (script: (turn: ScriptedTurn, index: number) => Promise<string> | string) => {
    const adapter = new ScriptedAdapter(script)
    const harness = testHarness({ adapters: [adapter], profileHome: home })
    mms.harness = harness
    mms.orchestrator.setHarness(harness)
    await mms.start()
    const guiCtx: HandlerContext = {
      mms,
      globalSequence: () => 0,
      connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() }
    }
    const { thread } = (await dispatchMethod(guiCtx, 'threads.create', { name: 'Voice check' })) as { thread: Thread }
    mms.orchestrator.setThreadModelOverride(thread.id, { llmProvider: 'claude-subscription', model: 'scripted-model' })
    return { adapter, guiCtx, thread }
  }

  it('adds the read-aloud instruction to spoken turns and leaves typed turns and visible text untouched', async () => {
    const { adapter, guiCtx, thread } = await setup(() => 'Done.')

    await dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'What is the build status?',
      spoken: true
    })
    await dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Show the full table of timings.'
    })

    expect(adapter.turns).toHaveLength(2)
    const [spokenTurn, typedTurn] = adapter.turns
    expect(spokenTurn.bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)
    expect(spokenTurn.input.prompt).toBe('What is the build status?')
    expect(typedTurn.bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(typedTurn.input.prompt).toBe('Show the full table of timings.')

    const userMessages = mms.threads.loadThreadData(thread.id).messages.filter((m) => m.role === 'user')
    expect(userMessages.map((m) => m.content)).toEqual([
      'What is the build status?',
      'Show the full table of timings.'
    ])
    for (const row of userMessages) expect(row).not.toHaveProperty('spoken')
  })

  it('preserves spoken on queue.enqueue and omits it on typed queue.enqueue', async () => {
    const firstRunning = deferred()
    const releaseFirst = deferred()
    const { adapter, guiCtx, thread } = await setup(async (_turn, index) => {
      if (index === 0) {
        firstRunning.resolve()
        await releaseFirst.promise
      }
      return 'Done.'
    })

    const firstTurn = dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Initial typed turn'
    })
    await firstRunning.promise

    await dispatchMethod(guiCtx, 'queue.enqueue', {
      threadId: thread.id,
      content: 'Read me the summary',
      spoken: true
    })
    await dispatchMethod(guiCtx, 'queue.enqueue', {
      threadId: thread.id,
      content: 'Write a detailed report'
    })
    const queued = mms.threads.loadMessageQueue(thread.id)
    expect(queued[0]).toMatchObject({ content: 'Read me the summary', spoken: true })
    expect(queued[1]).toMatchObject({ content: 'Write a detailed report' })
    expect(queued[1]).not.toHaveProperty('spoken')

    releaseFirst.resolve()
    await firstTurn
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(3), { timeout: 10_000 })

    expect(adapter.turns[0].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[1].bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[2].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)

    const userMessages = mms.threads.loadThreadData(thread.id).messages.filter((m) => m.role === 'user')
    expect(userMessages.map((m) => m.content)).toEqual([
      'Initial typed turn',
      'Read me the summary',
      'Write a detailed report'
    ])
  })

  it('prefixes spoken steers into a typed turn without leaking into transcript or native history, and leaves typed steers untouched', async () => {
    const firstRunning = deferred()
    const steerReady = deferred()
    const typedSteerReady = deferred()
    const drainedTexts: string[] = []

    const { adapter, guiCtx, thread } = await setup(async (turn, index) => {
      if (index === 0) {
        firstRunning.resolve()
        await steerReady.promise
        const spokenEntry = turn.ctl.drainSteerEntry?.()
        expect(spokenEntry).toBeDefined()
        drainedTexts.push(spokenEntry!.text)
        turn.sink.steerAccepted(spokenEntry!.text, spokenEntry!.token)

        await typedSteerReady.promise
        const typedEntry = turn.ctl.drainSteerEntry?.()
        expect(typedEntry).toBeDefined()
        drainedTexts.push(typedEntry!.text)
        turn.sink.steerAccepted(typedEntry!.text, typedEntry!.token)
      }
      return 'All set.'
    })

    const runningTurn = dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Start the long check'
    })
    await firstRunning.promise

    await dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Actually just tell me if tests passed',
      steer: true,
      spoken: true
    })
    steerReady.resolve()
    await vi.waitFor(() => expect(drainedTexts).toHaveLength(1))

    await dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Also print the raw JSON',
      steer: true
    })
    typedSteerReady.resolve()
    await runningTurn

    expect(adapter.turns[0].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(drainedTexts[0]).toBe(withSpokenSteerPreamble('Actually just tell me if tests passed'))
    expect(drainedTexts[1]).toBe('Also print the raw JSON')
    expect(drainedTexts[1]).not.toContain(SPOKEN_REPLY_PREAMBLE)

    const data = mms.threads.loadThreadData(thread.id)
    const userMessages = data.messages.filter((m) => m.role === 'user').map((m) => m.content)
    expect(userMessages).toEqual([
      'Start the long check',
      'Actually just tell me if tests passed',
      'Also print the raw JSON'
    ])
    const nativeUserTexts = (data.llmContext?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((part) => (part.type === 'text' ? part.text : '')).join('')))
    expect(nativeUserTexts).toContain('Actually just tell me if tests passed')
    expect(nativeUserTexts.every((text) => !text.includes(SPOKEN_REPLY_PREAMBLE))).toBe(true)
  })

  it('keeps spoken when a spoken steer is handed back and runs as the next turn', async () => {
    const firstRunning = deferred()
    const steerQueued = deferred()

    const { adapter, guiCtx, thread } = await setup(async (turn, index) => {
      if (index === 0) {
        firstRunning.resolve()
        await steerQueued.promise
        const entry = turn.ctl.drainSteerEntry?.()
        expect(entry?.text).toBe(withSpokenSteerPreamble('Tell me the result out loud'))
        turn.ctl.returnSteer?.(entry!.text, entry!.token)
      }
      return 'Finished.'
    })

    const firstTurn = dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Run the migration'
    })
    await firstRunning.promise

    await dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Tell me the result out loud',
      steer: true,
      spoken: true
    })
    steerQueued.resolve()
    await firstTurn

    await vi.waitFor(() => expect(adapter.turns).toHaveLength(2), { timeout: 10_000 })
    expect(adapter.turns[0].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[1].bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[1].input.prompt).toBe('Tell me the result out loud')

    const userMessages = mms.threads.loadThreadData(thread.id).messages.filter((m) => m.role === 'user' && !m.hidden)
    expect(userMessages.map((m) => m.content)).toEqual(['Run the migration', 'Tell me the result out loud'])
  })

  it('supports spoken sends, enqueues, and steers over phone RemoteApi while keeping older phones without spoken working', async () => {
    const remoteTurnOpen = deferred()
    const remoteSteerSent = deferred()
    const remoteTypedSteerSent = deferred()
    const drainedRemoteSteers: string[] = []

    const { adapter, thread } = await setup(async (turn, index) => {
      if (index === 2) {
        remoteTurnOpen.resolve()
        await remoteSteerSent.promise
        const spokenSteer = turn.ctl.drainSteerEntry?.()
        expect(spokenSteer).toBeDefined()
        drainedRemoteSteers.push(spokenSteer!.text)
        turn.sink.steerAccepted(spokenSteer!.text, spokenSteer!.token)

        await remoteTypedSteerSent.promise
        const typedSteer = turn.ctl.drainSteerEntry?.()
        expect(typedSteer).toBeDefined()
        drainedRemoteSteers.push(typedSteer!.text)
        turn.sink.steerAccepted(typedSteer!.text, typedSteer!.token)
      }
      return 'Phone reply.'
    })

    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    const call = (method: string, params: Record<string, unknown>, id = newId('rpc')) => {
      const context = {
        id,
        caller: { node: 'phone-1' as NodeId, user: 'owner' },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000
      } as unknown as RpcContext
      return api.methods().find((entry) => entry.method === method)!.handle(params, context)
    }

    // Newer phone sending a spoken message
    await call('orchestrator.send', { threadId: thread.id, content: 'Spoken from phone', spoken: true })
    // Older phone omitting `spoken`
    await call('orchestrator.send', { threadId: thread.id, content: 'Typed from older phone' })

    // Running remote typed turn steered first by a spoken steer, then by an older-phone typed steer
    const runRpcId = newId('rpc')
    const remoteRun = call('orchestrator.send', { threadId: thread.id, content: 'Check logs' }, runRpcId)
    await remoteTurnOpen.promise

    await expect(
      call('orchestrator.steer', { threadId: thread.id, run: runRpcId, text: 'Keep it brief', spoken: true })
    ).resolves.toEqual({ ok: true })
    remoteSteerSent.resolve()
    await vi.waitFor(() => expect(drainedRemoteSteers).toHaveLength(1))

    await expect(
      call('orchestrator.steer', { threadId: thread.id, run: runRpcId, text: 'Show full trace' })
    ).resolves.toEqual({ ok: true })
    remoteTypedSteerSent.resolve()
    await remoteRun

    // Phone queue.enqueue: spoken and legacy typed (while a turn is running so they drain cleanly after it)
    const lease = tryAcquireExecutionLease(mms.threads.getThreadDir(thread.id), { source: 'git-operation' })!
    try {
      await expect(
        call('queue.enqueue', { threadId: thread.id, content: 'Queued spoken from phone', spoken: true })
      ).resolves.toMatchObject({ ok: true })
      await expect(
        call('queue.enqueue', { threadId: thread.id, content: 'Queued typed from older phone' })
      ).resolves.toMatchObject({ ok: true })
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(5), { timeout: 10_000 })

    expect(adapter.turns[0].bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[1].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[2].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[3].bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)
    expect(adapter.turns[4].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)

    expect(drainedRemoteSteers[0]).toBe(withSpokenSteerPreamble('Keep it brief'))
    expect(drainedRemoteSteers[1]).toBe('Show full trace')
  })

  it('runs a phone steer its provider never took as the next turn, spoken or typed, instead of dropping it', async () => {
    const turnOpen = deferred()
    const steersSent = deferred()
    const { adapter, thread } = await setup(async (_turn, index) => {
      if (index === 0) {
        turnOpen.resolve()
        // A provider that reads steers only between turns (OpenCode's `queue_only`) never drains them.
        await steersSent.promise
      }
      return 'Phone reply.'
    })

    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    const call = (method: string, params: Record<string, unknown>, id = newId('rpc')) => {
      const context = {
        id,
        caller: { node: 'phone-1' as NodeId, user: 'owner' },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000
      } as unknown as RpcContext
      return api.methods().find((entry) => entry.method === method)!.handle(params, context)
    }

    const runRpcId = newId('rpc')
    const remoteRun = call('orchestrator.send', { threadId: thread.id, content: 'Check logs' }, runRpcId)
    await turnOpen.promise
    await expect(call('orchestrator.steer', { threadId: thread.id, run: runRpcId, text: 'Keep it brief', spoken: true })).resolves.toEqual({ ok: true })
    steersSent.resolve()
    await remoteRun
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(2), { timeout: 10_000 })
    expect(adapter.turns[1].input.prompt).toBe('Keep it brief')
    expect(adapter.turns[1].bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)

    // An older phone's steer, without `spoken`, runs too, as a typed turn.
    const nextOpen = deferred()
    const nextSent = deferred()
    adapter.turns.length = 0
    const script = adapter as unknown as { script: (turn: ScriptedTurn, index: number) => Promise<string> | string }
    script.script = async (_turn, index) => {
      if (index === 0) {
        nextOpen.resolve()
        await nextSent.promise
      }
      return 'Phone reply.'
    }
    const nextRpcId = newId('rpc')
    const nextRun = call('orchestrator.send', { threadId: thread.id, content: 'Check again' }, nextRpcId)
    await nextOpen.promise
    await expect(call('orchestrator.steer', { threadId: thread.id, run: nextRpcId, text: 'Show the trace' })).resolves.toEqual({ ok: true })
    nextSent.resolve()
    await nextRun
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(2), { timeout: 10_000 })
    expect(adapter.turns[1].input.prompt).toBe('Show the trace')
    expect(adapter.turns[1].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)

    const userMessages = mms.threads.loadThreadData(thread.id).messages.filter((m) => m.role === 'user').map((m) => m.content)
    expect(userMessages).toEqual(['Check logs', 'Keep it brief', 'Check again', 'Show the trace'])
  })

  it('supports spoken orchestrator.steer with and without runId, and keeps spoken when an itemless phone steer is handed back', async () => {
    const firstOpen = deferred()
    const firstSteerSent = deferred()
    const secondSteerSent = deferred()
    const remoteOpen = deferred()
    const remoteSteerSent = deferred()
    const drained: string[] = []

    const { adapter, guiCtx, thread } = await setup(async (turn, index) => {
      if (index === 0) {
        firstOpen.resolve()
        await firstSteerSent.promise
        const byRun = turn.ctl.drainSteerEntry?.()
        expect(byRun).toBeDefined()
        drained.push(byRun!.text)
        turn.sink.steerAccepted(byRun!.text, byRun!.token)

        await secondSteerSent.promise
        const withoutRun = turn.ctl.drainSteerEntry?.()
        expect(withoutRun).toBeDefined()
        drained.push(withoutRun!.text)
        turn.sink.steerAccepted(withoutRun!.text, withoutRun!.token)
      } else if (index === 1) {
        remoteOpen.resolve()
        await remoteSteerSent.promise
        const returned = turn.ctl.drainSteerEntry?.()
        expect(returned?.text).toBe(withSpokenSteerPreamble('Read the status after that'))
        turn.ctl.returnSteer?.(returned!.text, returned!.token)
      }
      return 'Done.'
    })

    const firstTurn = dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Start typed work'
    })
    await firstOpen.promise

    const activeRunId = mms.runEngine.getActiveRun(thread.id)!.runId
    await dispatchMethod(guiCtx, 'orchestrator.steer', {
      threadId: thread.id,
      runId: activeRunId,
      text: 'Summarize out loud',
      spoken: true
    })
    firstSteerSent.resolve()
    await vi.waitFor(() => expect(drained).toHaveLength(1))

    await dispatchMethod(guiCtx, 'orchestrator.steer', {
      threadId: thread.id,
      text: 'Skip the tables',
      spoken: true
    })
    secondSteerSent.resolve()
    await firstTurn

    expect(drained).toEqual([
      withSpokenSteerPreamble('Summarize out loud'),
      withSpokenSteerPreamble('Skip the tables')
    ])

    // Phone RemoteApi itemless spoken steer handed back by provider -> runs as follow-up turn with SPOKEN_REPLY_PREAMBLE.
    const api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
    const call = (method: string, params: Record<string, unknown>, id = newId('rpc')) => {
      const context = {
        id,
        caller: { node: 'phone-1' as NodeId, user: 'owner' },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000
      } as unknown as RpcContext
      return api.methods().find((entry) => entry.method === method)!.handle(params, context)
    }

    const runRpcId = newId('rpc')
    const remoteTurn = call('orchestrator.send', { threadId: thread.id, content: 'Run check' }, runRpcId)
    await remoteOpen.promise
    await expect(
      call('orchestrator.steer', { threadId: thread.id, run: runRpcId, text: 'Read the status after that', spoken: true })
    ).resolves.toEqual({ ok: true })
    remoteSteerSent.resolve()
    await remoteTurn

    expect(mms.threads.loadMessageQueue(thread.id)).toContainEqual(
      expect.objectContaining({ content: 'Read the status after that', spoken: true, source: 'steer-followup' })
    )
    // Trigger queue drain (remote turns set suppressAutoQueueDrain): the returned spoken steer runs with SPOKEN_REPLY_PREAMBLE.
    await dispatchMethod(guiCtx, 'orchestrator.send', {
      threadId: thread.id,
      content: 'Follow-up typed turn'
    })
    await vi.waitFor(() => expect(adapter.turns).toHaveLength(4), { timeout: 10_000 })
    const spokenFollowUp = adapter.turns.find((turn) => turn.input.prompt === 'Read the status after that')
    const typedFollowUp = adapter.turns.find((turn) => turn.input.prompt === 'Follow-up typed turn')
    expect(adapter.turns[1].bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
    expect(spokenFollowUp?.bridge.turnPreamble).toContain(SPOKEN_REPLY_PREAMBLE)
    expect(typedFollowUp?.bridge.turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
  })

  it('strips the spoken steer prefix only when present', () => {
    expect(stripSpokenSteerPreamble(withSpokenSteerPreamble('Hello'))).toEqual({ text: 'Hello', spoken: true })
    expect(stripSpokenSteerPreamble('Hello')).toEqual({ text: 'Hello', spoken: false })
  })
})
