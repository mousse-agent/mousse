/**
 * The composer's `/clear` and `/compact` under the real orchestrator and Run Engine, with an ACP agent
 * that keeps its own sessions: what the agent is sent after each.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentRegistry } from '../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { acpDriver } from '../src/mms/harness/drivers/acp'
import { piDriver } from '../src/mms/harness/drivers/pi'
import { createHarnessGateway } from '../src/mms/harness/gateway'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'
import { ProfileDatabase } from '../src/mms/run/db/ProfileDatabase'
import { EffectWorker } from '../src/mms/run/EffectWorker'
import { RunEngine } from '../src/mms/run/RunEngine'
import { RunStore } from '../src/mms/run/RunStore'
import { inProcessAgent } from '../src/mms/run/testkit/acpAgent'
import { TaskQueue } from '../src/mms/tasks/TaskQueue'
import { PtyManager } from '../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../src/shared/settings'
import { createNativeContext, nativeAgentAssistantMessage, userMessage } from '../src/mms/orchestrator/nativeContext'
import type { ChatMessage } from '../src/shared/types'
import { mutateDurableQueue } from '../src/mms/queue/durableQueue'
import { enqueueMessage } from '../src/mms/queue/ThreadMessageQueue'
import { getQueueHoldPath, readQueueHold, requestQueueHoldStop } from '../src/mms/queue/queueHold'
import { dispatchMethod } from '../src/mms/protocol/handlers'

const cleanups: Array<() => void | Promise<void>> = []
/** While set, the agent holds each reply until it settles: its turn keeps running. */
let replyGate: Promise<void> | undefined
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  replyGate = undefined
})

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-context-commands-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  cleanups.push(() => {
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
  })

  // Each session/new opens a new native session; every prompt is recorded with the session it went to.
  const sessions: string[] = []
  const prompts: Array<{ sessionId: string; text: string }> = []
  const agent = inProcessAgent((app) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'echo-agent', version: '0.0.1' }, agentCapabilities: {}, authMethods: [] }))
      .onRequest(methods.agent.session.new, () => {
        const sessionId = `native-${sessions.length + 1}`
        sessions.push(sessionId)
        return { sessionId }
      })
      .onRequest(methods.agent.session.prompt, async (c) => {
        const text = c.params.prompt.map((block) => (block as { text?: string }).text ?? '').join('\n')
        prompts.push({ sessionId: c.params.sessionId, text })
        await replyGate
        await c.client.notify(methods.client.session.update, { sessionId: c.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply ${prompts.length}` } } })
        return { stopReason: 'end_turn' as const }
      })
  })

  const projects = new ProjectManager()
  const store = new ThreadDataStore(projects)
  const selection = { instanceId: 'acp:echo', llmProvider: '', model: 'default' }
  const settings = { ...getDefaultSettings(), provider: { ...getDefaultSettings().provider, ...selection }, permissions: { defaultMode: 'full' as const } }
  const engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })), heartbeatMs: 50 })
  const orch = new OrchestratorService(
    engine,
    new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(),
    { get: () => settings } as never, {} as never, undefined, undefined, undefined, undefined, undefined, projects
  )
  orch.setThreadStore(store)
  orch.recoverRunEngineOnBoot()
  const worker = new EffectWorker({ outbox: engine.outbox, executors: orch.effectExecutors(), owner: engine.leaseOwner })
  worker.start()
  orch.attachEffectWorker(worker)
  const harness = createHarnessGateway({
    profileHome: home,
    installationHome: home,
    instanceMap: new ProviderInstanceService(),
    questions: new UserQuestionService(),
    shellPath: async () => ({ entries: [], source: 'failed' }),
    drivers: [piDriver(), acpDriver({ connect: (_context, request) => agent.connect(request), pty: { available: () => false } })]
  })
  harness.instanceMap.setEntry('acp:echo', { driver: 'acp', enabled: true, config: { displayName: 'Echo agent', binaryPath: process.execPath } })
  orch.setHarness(harness)
  cleanups.push(async () => {
    await worker.stop()
    orch.attachEffectWorker(null)
    orch.detachRunEngine()
    engine.store.db.close()
    harness.stop()
  })

  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const project = projects.openProject(workspace)
  const thread = store.createThread('commands', project.id, workspace)
  let sends = 0
  const send = async (text: string) => {
    const response = await orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    expect(response.error).toBeUndefined()
  }
  return { orch, thread, sessions, prompts, send, harness, store, engine }
}

/** A thread long enough that Mousse's own cut would compact it. */
function longThread(orch: OrchestratorService, threadId: string) {
  const native = []
  const shown: ChatMessage[] = []
  for (let index = 0; index < 12; index += 1) {
    const question = `question ${index} ${'q'.repeat(12_000)}`
    const answer = `answer ${index} ${'a'.repeat(12_000)}`
    native.push(userMessage(question), nativeAgentAssistantMessage(answer, 'default', 'acp'))
    shown.push(
      { id: `u${index}`, role: 'user', content: question, timestamp: new Date().toISOString() },
      { id: `a${index}`, role: 'assistant', content: answer, timestamp: new Date().toISOString() }
    )
  }
  orch.replaceConversationState(threadId, shown, createNativeContext(native))
  return orch.getNativeContext(threadId)
}
/** The runtime's compaction never finishes on its own; it rejects once stopped. */
const hangs = (harness: { canCompactConversation: () => boolean; compactConversation: (request: { signal: AbortSignal }) => Promise<unknown> }) => {
  harness.canCompactConversation = () => true
  harness.compactConversation = (request) => new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
}
const lastRow = (orch: OrchestratorService, threadId: string) => orch.getMessagesForPersistence(threadId).at(-1)
const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('/compact beside work in progress', () => {
  type Setup = Awaited<ReturnType<typeof setup>>
  /** `threads.compact` as a window, the CLI or `/compact` sends it. */
  const compactRequest = ({ orch, store, engine }: Setup, threadId: string) =>
    dispatchMethod({ mms: { threads: store, orchestrator: orch, runEngine: engine }, globalSequence: () => 0 } as never, 'threads.compact', { threadId })
  /** The runtime's compaction, recorded. */
  const recordRuntime = ({ harness }: Setup) => {
    const runtime = vi.fn(async () => ({ provider: 'acp', instanceId: 'acp:echo', sessionId: 's-compacted', headEntryId: null }))
    ;(harness as unknown as { canCompactConversation: () => boolean }).canCompactConversation = () => true
    ;(harness as unknown as { compactConversation: typeof runtime }).compactConversation = runtime
    return runtime
  }
  /** Nothing of a compaction started: no row, the runtime not asked, the history as it was. */
  const nothingStarted = ({ orch }: Setup, threadId: string, revision: number, runtime: ReturnType<typeof recordRuntime>) => {
    expect(orch.getMessagesForPersistence(threadId).some((message) => message.kind === 'context_compaction')).toBe(false)
    expect(runtime).not.toHaveBeenCalled()
    expect(orch.getNativeContext(threadId).revision).toBe(revision)
  }

  it('is refused while a turn runs on the thread: nothing starts, and the turn ends as it would', async () => {
    const s = await setup()
    longThread(s.orch, s.thread.id)
    const runtime = recordRuntime(s)
    let reply!: () => void
    replyGate = new Promise((resolve) => { reply = resolve })
    const turn = s.send('keep working')
    await until(() => s.prompts.length === 1)
    const { revision } = s.orch.getNativeContext(s.thread.id)

    await expect(compactRequest(s, s.thread.id)).rejects.toMatchObject({ code: 'thread_busy', message: 'Wait for the turn to finish before compacting.' })
    await expect(s.orch.compactConversationContext(s.thread.id)).rejects.toThrow('Wait for the turn to finish before compacting.')
    nothingStarted(s, s.thread.id, revision, runtime)

    reply()
    await turn
    expect(s.orch.getMessagesForPersistence(s.thread.id).at(-1)).toMatchObject({ role: 'assistant', content: 'reply 1' })
  }, 30_000)

  /**
   * The parent's turn ended after delegating; where its subagent's run stands decides. Only a subagent doing work holds
   * the compaction back: one paused on a usage limit may stay so for hours.
   */
  const SUBAGENT_RUNS: Array<{ status: 'queued' | 'running' | 'paused' | 'cancelled'; compacts: boolean }> = [
    { status: 'queued', compacts: false },
    { status: 'running', compacts: false },
    { status: 'paused', compacts: true },
    { status: 'cancelled', compacts: true }
  ]
  it.each(SUBAGENT_RUNS)('with a subagent whose run is $status: compacts = $compacts', async ({ status, compacts }) => {
    const s = await setup()
    const { revision } = longThread(s.orch, s.thread.id)
    const runtime = recordRuntime(s)
    const child = s.store.createThread('Reviewer', s.thread.projectId)
    s.engine.delegations.createLineage({ threadId: child.id, parentThreadId: s.thread.id, parentRunId: 'run-parent', relationship: 'subagent' })
    const childRun = s.engine.store.createRun({ threadId: child.id, source: 'delegation' })
    s.engine.delegations.create({ parentRunId: 'run-parent', parentThreadId: s.thread.id, childThreadId: child.id, childRunId: childRun.runId, prompt: 'Review it', wake: 'always' })
    if (status !== 'queued')
      s.engine.store.casRunStatus({ runId: childRun.runId, expectedEpoch: childRun.epoch, status, ...(status === 'cancelled' ? { patch: { completedAt: new Date().toISOString() } } : {}) })

    if (compacts) {
      await expect(compactRequest(s, s.thread.id)).resolves.toEqual({ outcome: 'native' })
      expect(runtime).toHaveBeenCalledOnce()
      return
    }
    const refusal = "Wait for this thread's subagents to finish before compacting."
    await expect(compactRequest(s, s.thread.id)).rejects.toMatchObject({ code: 'thread_busy', message: refusal })
    await expect(s.orch.compactConversationContext(s.thread.id)).rejects.toThrow(refusal)
    nothingStarted(s, s.thread.id, revision, runtime)
  }, 30_000)
})

describe('/compact that is stopped or runs out of time', () => {
  it('keeps the full history when a person stops it: no local cut, and the row says so', async () => {
    const { orch, thread, harness } = await setup()
    const before = longThread(orch, thread.id)
    hangs(harness as never)
    const running = orch.compactConversationContext(thread.id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(lastRow(orch, thread.id)).toMatchObject({ kind: 'context_compaction', streaming: true, compaction: { manual: true } })
    expect(orch.stopCompaction(thread.id)).toBe(true)
    expect(await running).toBe('stopped')
    const after = orch.getNativeContext(thread.id)
    expect(after.revision).toBe(before.revision)
    expect(after.activeStartIndex).toBe(before.activeStartIndex)
    expect(after.compaction).toBeUndefined()
    expect(lastRow(orch, thread.id)).toMatchObject({ content: 'Compaction stopped · full history kept', streaming: false, compaction: { manual: true, kept: 'stopped' } })
    // Nothing runs any more: a second Stop has nothing to stop.
    expect(orch.stopCompaction(thread.id)).toBe(false)
  }, 30_000)

  it('stops the same way at the time limit, and with a thread Stop', async () => {
    const { orch, thread, harness } = await setup()
    const before = longThread(orch, thread.id)
    hangs(harness as never)
    ;(orch as unknown as { nativeCompactTimeoutMs: number }).nativeCompactTimeoutMs = 30
    expect(await orch.compactConversationContext(thread.id)).toBe('stopped')
    expect(orch.getNativeContext(thread.id).revision).toBe(before.revision)
    expect(lastRow(orch, thread.id)).toMatchObject({ content: 'Compaction stopped · full history kept', compaction: { kept: 'stopped' } })

    ;(orch as unknown as { nativeCompactTimeoutMs: number }).nativeCompactTimeoutMs = 60_000
    const running = orch.compactConversationContext(thread.id)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await orch.stopThread(thread.id, 'user')).ok).toBe(true)
    expect(await running).toBe('stopped')
    expect(orch.getNativeContext(thread.id).compaction).toBeUndefined()
  }, 30_000)
})

describe('a compaction row a restart cut short', () => {
  it('is settled when the thread loads: interrupted, full history kept', async () => {
    const { orch, store } = await setup()
    const thread = store.createThread('interrupted')
    const row: ChatMessage = { id: 'compacting', role: 'assistant', kind: 'context_compaction', content: 'Compacting context…', streaming: true, compaction: { manual: true }, timestamp: new Date().toISOString() }
    store.mutateThreadData(thread.id, () => ({ messages: [{ id: 'u1', role: 'user', content: 'hi', timestamp: new Date().toISOString() }, row] }))
    const settled = { content: 'Compaction interrupted · full history kept', streaming: false, compaction: { manual: true, kept: 'interrupted' } }
    expect(orch.getMessagesForPersistence(thread.id).at(-1)).toMatchObject(settled)
    expect(store.loadThreadData(thread.id).messages.at(-1)).toMatchObject(settled)
  }, 30_000)
})

describe('a message sent while the context compacts', () => {
  /** The runtime's compaction, finished by the test: `true` (the runtime compacted), `false` (no active session), or an error. */
  const controlled = (harness: { canCompactConversation: () => boolean; compactConversation: (request: { signal: AbortSignal }) => Promise<unknown> }) => {
    let finish!: (result: boolean | Error) => void
    harness.canCompactConversation = () => true
    harness.compactConversation = (request) => new Promise((resolve, reject) => {
      finish = (result) => (result instanceof Error
        ? reject(result)
        : resolve(result ? { provider: 'acp', instanceId: 'acp:echo', sessionId: 's-compacted', headEntryId: null } : null))
      request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    return (result: boolean | Error) => finish(result)
  }
  /** `threads.compact`: the compaction is its own run, and the queue goes on once that run has ended. */
  const compactNow = (orch: OrchestratorService, engine: RunEngine, threadId: string) =>
    engine.runLocalAction({ threadId, source: 'compact' }, () => orch.compactConversationContext(threadId))
      .finally(() => orch.drainQueueAfterCompaction(threadId))
      .then((ran) => ran.result)
  const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms))
  const sentWith = (prompts: Array<{ text: string }>, text: string) => prompts.find((prompt) => prompt.text.includes(text))
  /** Whether the thread's context is still the full history: no compaction recorded, nothing cut. */
  const fullHistory = (orch: OrchestratorService, threadId: string, before: { activeStartIndex?: number }) => {
    const context = orch.getNativeContext(threadId)
    return context.compaction === undefined && context.activeStartIndex === before.activeStartIndex
  }
  /** Every way the queue may be drained, each of which must leave a held queue alone. */
  const drainEverywhere = (orch: OrchestratorService, threadId: string) => {
    const internal = orch as unknown as { scheduleQueueDrain: (session: unknown) => void }
    internal.scheduleQueueDrain(orch.getOrCreateSession(threadId))
    orch.drainQueueAfterCompaction(threadId)
    orch.recoverAndDrainPendingQueues()
  }

  it('waits in the queue, from every drain, and goes with the compacted context once the compaction is done', async () => {
    const { orch, thread, harness, engine, prompts, store } = await setup()
    longThread(orch, thread.id)
    const finish = controlled(harness as never)
    const compaction = compactNow(orch, engine, thread.id)
    await until(() => lastRow(orch, thread.id)?.kind === 'context_compaction')
    // The hold is saved with the queue, for every process that drains it.
    expect(readQueueHold(store.getThreadDir(thread.id))).toMatchObject({ kind: 'compaction', ownerPid: process.pid })

    const response = await orch.send('sent while compacting', false, { threadId: thread.id, clientRequestId: 'held-1' })
    expect(response).toMatchObject({ queued: true, queueItem: { content: 'sent while compacting' } })
    drainEverywhere(orch, thread.id)
    await settle()
    expect(prompts).toHaveLength(0)
    expect(orch.listQueue(thread.id).map((item) => item.content)).toEqual(['sent while compacting'])
    expect(lastRow(orch, thread.id)).toMatchObject({ kind: 'context_compaction', streaming: true })

    finish(true)
    expect(await compaction).toBe('native')
    expect(existsSync(getQueueHoldPath(store.getThreadDir(thread.id)))).toBe(false)
    await until(() => Boolean(sentWith(prompts, 'sent while compacting')))
    expect(orch.listQueue(thread.id)).toEqual([])
  }, 30_000)

  it('refuses /compact on providers without native compaction, and never falls back to synthetic compaction on false or error', async () => {
    const { orch, thread, harness } = await setup()
    const before = longThread(orch, thread.id)
    // ACP has no native compactConversation: reported in usage and refused directly.
    expect((await orch.getContextUsage('', thread.id)).canCompact).toBe(false)
    await expect(orch.compactConversationContext(thread.id)).rejects.toThrow('Compaction is not supported for this provider.')

    // Native provider returns null (nothing to compact yet): unchanged, no synthetic compaction.
    ;(harness as unknown as { canCompactConversation: () => boolean }).canCompactConversation = () => true
    ;(harness as unknown as { compactConversation: () => Promise<null> }).compactConversation = async () => null
    expect((await orch.getContextUsage('', thread.id)).canCompact).toBe(true)
    expect(await orch.compactConversationContext(thread.id)).toBe('unchanged')
    expect(fullHistory(orch, thread.id, before)).toBe(true)

    // Native provider throws: fails visibly, no synthetic compaction fallback.
    ;(harness as unknown as { compactConversation: () => Promise<null> }).compactConversation = async () => { throw new Error('provider compact failed') }
    await expect(orch.compactConversationContext(thread.id)).rejects.toThrow('provider compact failed')
    expect(fullHistory(orch, thread.id, before)).toBe(true)
  }, 30_000)

  it('renews its saved hold while it runs, and stops when the hold was lifted elsewhere', async () => {
    const { orch, thread, harness, engine, store } = await setup()
    const before = longThread(orch, thread.id)
    controlled(harness as never)
    ;(orch as unknown as { queueHoldRenewMs: number }).queueHoldRenewMs = 20
    let now = Date.now()
    ;(orch as unknown as { queueHoldClock: () => number }).queueHoldClock = () => now
    const compaction = compactNow(orch, engine, thread.id)
    await until(() => lastRow(orch, thread.id)?.kind === 'context_compaction')
    const dir = store.getThreadDir(thread.id)
    const set = readQueueHold(dir)!
    now += 10_000
    await until(() => readQueueHold(dir)?.renewedAt === new Date(now).toISOString())
    expect(readQueueHold(dir)!.since).toBe(set.since)

    // Another process found it out of date (this one hung) and lifted it; its queue may have gone on.
    rmSync(getQueueHoldPath(dir))
    expect(await compaction).toBe('stopped')
    expect(fullHistory(orch, thread.id, before)).toBe(true)
  }, 30_000)

  it('stops when another process asks it to through the hold (Send now there), and keeps the full history', async () => {
    const { orch, thread, harness, engine, store } = await setup()
    const before = longThread(orch, thread.id)
    controlled(harness as never)
    ;(orch as unknown as { queueHoldRenewMs: number }).queueHoldRenewMs = 20
    const compaction = compactNow(orch, engine, thread.id)
    await until(() => lastRow(orch, thread.id)?.kind === 'context_compaction')
    const dir = store.getThreadDir(thread.id)
    expect(requestQueueHoldStop(dir, readQueueHold(dir)!.id)).toBe('requested')
    expect(await compaction).toBe('stopped')
    expect(lastRow(orch, thread.id)).toMatchObject({ content: 'Compaction stopped · full history kept', compaction: { kept: 'stopped' } })
    expect(fullHistory(orch, thread.id, before)).toBe(true)
    expect(existsSync(getQueueHoldPath(dir))).toBe(false)
  }, 30_000)

  it('does not take a result that ends right after a stop was asked for, or after its hold was lifted elsewhere, before any renewal', async () => {
    for (const ending of ['stop asked', 'hold lifted'] as const) {
      for (const runtimeCompacted of [true, false]) {
        const { orch, thread, harness, engine, store } = await setup()
        const before = longThread(orch, thread.id)
        const finish = controlled(harness as never)
        const forget = vi.fn()
        ;(harness as unknown as { forgetConversation: typeof forget }).forgetConversation = forget
        // No renewal runs in between: the check happens as the result is taken.
        ;(orch as unknown as { queueHoldRenewMs: number }).queueHoldRenewMs = 60_000
        const compaction = compactNow(orch, engine, thread.id)
        await until(() => lastRow(orch, thread.id)?.kind === 'context_compaction')
        const dir = store.getThreadDir(thread.id)
        if (ending === 'stop asked') expect(requestQueueHoldStop(dir, readQueueHold(dir)!.id)).toBe('requested')
        else rmSync(getQueueHoldPath(dir))
        finish(runtimeCompacted)
        expect(await compaction).toBe('stopped')
        expect(lastRow(orch, thread.id)).toMatchObject({ content: 'Compaction stopped · full history kept', compaction: { kept: 'stopped' } })
        expect(fullHistory(orch, thread.id, before)).toBe(true)
        // The runtime's compacted session is dropped: the next turn starts a new one with the full history.
        expect(forget.mock.calls).toEqual(runtimeCompacted ? [[{ threadId: thread.id, instanceId: 'acp:echo' }]] : [])
        expect(existsSync(getQueueHoldPath(dir))).toBe(false)
      }
    }
  }, 60_000)

  it('Send now on the first held message stops the compaction, cuts nothing, and sends that message first with the full history', async () => {
    const { orch, thread, harness, engine, prompts } = await setup()
    const before = longThread(orch, thread.id)
    controlled(harness as never)
    const compaction = compactNow(orch, engine, thread.id)
    await until(() => lastRow(orch, thread.id)?.kind === 'context_compaction')
    await orch.send('first held', false, { threadId: thread.id, clientRequestId: 'first' })
    await orch.send('second held', false, { threadId: thread.id, clientRequestId: 'second' })
    const [first] = orch.listQueue(thread.id)

    expect(orch.promoteQueueItemToSteer(thread.id, first!.id)).toBe(true)
    expect(await compaction).toBe('stopped')
    expect(orch.getMessagesForPersistence(thread.id).find((message) => message.kind === 'context_compaction'))
      .toMatchObject({ content: 'Compaction stopped · full history kept', compaction: { kept: 'stopped' } })

    await until(() => Boolean(sentWith(prompts, 'second held')))
    expect(prompts[0]!.text).toContain('first held')
    expect(fullHistory(orch, thread.id, before)).toBe(true)
    expect(prompts[0]!.text).not.toContain('second held')
  }, 30_000)
})

describe('a compaction hold found at startup', () => {
  /** The thread as a daemon left it: a queued message, a compaction row still running, and the hold saved for it. */
  const leftBehind = (store: ThreadDataStore, threadId: string, owner: { pid: number; instance: string }, renewedAt = Date.now()) => {
    mutateDurableQueue(store, threadId, (items) => enqueueMessage(items, { threadId, content: 'queued before the restart', intent: 'normal', source: 'gui' }).items)
    store.mutateThreadData(threadId, () => ({
      messages: [
        { id: 'u1', role: 'user', content: 'hello', timestamp: new Date().toISOString() },
        { id: 'compacting', role: 'assistant', kind: 'context_compaction', content: 'Compacting context…', streaming: true, compaction: { manual: true }, timestamp: new Date().toISOString() }
      ],
      llmContext: createNativeContext([userMessage('hello')])
    }))
    writeFileSync(getQueueHoldPath(store.getThreadDir(threadId)), JSON.stringify({ kind: 'compaction', id: 'compacting', since: new Date(renewedAt).toISOString(), renewedAt: new Date(renewedAt).toISOString(), ownerPid: owner.pid, ownerInstance: owner.instance }))
  }

  it('of a daemon that is gone: the row is settled as interrupted, the hold lifts and the queue drains', async () => {
    const { orch, thread, store, prompts } = await setup()
    // A process that has exited.
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    leftBehind(store, thread.id, { pid: gone, instance: 'earlier-daemon' })
    orch.recoverAndDrainPendingQueues()
    await until(() => prompts.some((prompt) => prompt.text.includes('queued before the restart')))
    expect(store.loadThreadData(thread.id).messages.find((message) => message.id === 'compacting'))
      .toMatchObject({ content: 'Compaction interrupted · full history kept', streaming: false })
    expect(existsSync(getQueueHoldPath(store.getThreadDir(thread.id)))).toBe(false)
  }, 30_000)
})
