/**
 * PR 6 §4 "Execution", "Forward guard" and "Ordinary sends to bot threads are refused": the
 * `turn.start` executor runs a bot payload only through the bot engine, refuses a payload kind it
 * does not know instead of casting it to a send, and every ordinary way into a bot thread (send,
 * queue, steer, the generic Continue) is refused with `bot_thread_read_only`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import type { BotTurnDispatcher, PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import type { BotTurnPayload, EffectRecord } from '../../src/mms/run/types'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'

let home: string
let db: ProfileDatabase
let engine: RunEngine
let outbox: EffectOutbox
let orch: OrchestratorService
let settled: Array<{ payload: BotTurnPayload; outcome: { text?: string } }>
let prepared: BotTurnPayload[]
let runTurn: ReturnType<typeof vi.fn>

const execute = (effect: EffectRecord) =>
  (orch as unknown as { executeTurnStartEffect(effect: EffectRecord, signal: AbortSignal): Promise<void> }).executeTurnStartEffect(effect, new AbortController().signal)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-bot-executor-'))
  db = new ProfileDatabase({ profileHome: home })
  const store = new RunStore(db)
  outbox = new EffectOutbox(store)
  engine = new RunEngine({ store, outbox, tools: new ToolInvocations(store), pid: 1 })
  orch = new OrchestratorService(engine, new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(), { get: () => getDefaultSettings() } as never, {} as never)
  settled = []
  prepared = []
  runTurn = vi.fn(async () => ({ message: 'should not run', actions: [] }))
  ;(orch as unknown as { runTurnOnSession: unknown }).runTurnOnSession = runTurn
  const dispatcher: BotTurnDispatcher = {
    prepare: (payload) => {
      prepared.push(payload)
      return { refused: 'The bot\'s permissions were revoked or changed.', code: 'bot_grant_revoked' }
    },
    settle: (payload, outcome) => { settled.push({ payload, outcome }) },
    ownerOf: (threadId) => (threadId.startsWith('bot-') ? 'Site editor' : undefined)
  }
  orch.setBotDispatcher(dispatcher)
  // The bots' port, as the profile attaches it beside the dispatcher: without one every bot turn is cancelled.
  engine.setBotPort({ authorizeSubagent: () => ({ ok: true }), reserveSubagent: () => {}, onSubagentSettled: () => true })
})

afterEach(() => {
  orch.detachRunEngine()
  db.close()
  rmSync(home, { recursive: true, force: true })
})

const queuedBotRun = async (threadId = 'bot-thread') => {
  const sent = await engine.sendWithStart({ kind: 'send', starter: 'local', threadId, clientRequestId: `${threadId}:d1`, source: 'bot' },
    (runId): BotTurnPayload => ({ kind: 'bot', runId, threadId, activationId: 'act-1', dispatchN: 1 }))
  if (sent.status !== 'accepted') throw new Error('rejected')
  return outbox.listForRun(sent.runId).find((effect) => effect.kind === 'turn.start')!
}

describe('the turn.start executor', () => {
  it('a bot payload whose grant no longer holds is refused: the run is cancelled and no turn starts', async () => {
    const effect = await queuedBotRun()
    await execute(effect)
    expect(prepared).toHaveLength(1)
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.getRun(effect.runId!)).toMatchObject({ status: 'cancelled', outcome: { error: 'bot_grant_revoked' } })
    expect(settled.map((entry) => entry.payload.runId)).toEqual([effect.runId])
  })

  it('without a bot engine, a bot payload is cancelled, never run as a send', async () => {
    orch.setBotDispatcher(null)
    const effect = await queuedBotRun()
    await execute(effect)
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.getRun(effect.runId!)).toMatchObject({ status: 'cancelled', outcome: { error: 'bots_unavailable' } })
  })

  it.each([
    ['an unknown kind', 't', { kind: 'bot2', input: { content: 'run me', mode: 'agent' } }],
    ['a retired integration effect on a bot thread', 'bot-thread', { kind: 'integration', delegationId: 'd-1' }]
  ] as const)('refuses %s before calling a provider', async (_name, threadId, payload) => {
    const sent = await engine.sendWithStart({ kind: 'send', starter: 'local', threadId, clientRequestId: 'unknown-1', source: 'gui' },
      (runId) => ({ ...payload, runId, threadId }))
    if (sent.status !== 'accepted') throw new Error('rejected')
    await execute(outbox.listForRun(sent.runId).find((effect) => effect.kind === 'turn.start')!)
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.getRun(sent.runId)).toMatchObject({ status: 'cancelled', outcome: { error: 'unknown_turn_payload' } })
  })
})

describe('a prepared bot turn', () => {
  const prepare = (history: 'none' | 'cleared' | 'thread' = 'none'): BotTurnDispatcher['prepare'] => (payload) => ({
    activationId: payload.activationId,
    dispatchN: payload.dispatchN,
    prompt: 'Fix the footer',
    selection: { instanceId: 'pi:openrouter', model: 'some/model' },
    policy: { approvals: 'grants', approve: 'host', tools: { allow: ['read'] }, authority: { kind: 'bot', digest: 'd' } },
    authority: { time: { signal: new AbortController().signal } } as never,
    scratch: join(home, 'scratch'),
    skills: [],
    history
  })
  type Session = { messages: Array<Record<string, unknown>> }
  const session = (threadId = 'bot-thread') => (orch as unknown as { getOrCreateSession(threadId: string): Session }).getOrCreateSession(threadId)

  it.each([
    ['its main turn', 1],
    ['a continuation recovered at startup', 2]
  ] as const)('without the bot port, %s is cancelled before the bots prepare anything, and never runs', async (_name, dispatchN) => {
    const prepareSpy = vi.fn(prepare())
    orch.setBotDispatcher({ prepare: prepareSpy, settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    engine.setBotPort(null)
    const sent = await engine.sendWithStart({ kind: 'send', starter: 'local', threadId: 'bot-thread', clientRequestId: `bot-thread:d${dispatchN}`, source: 'bot' },
      (runId): BotTurnPayload => ({ kind: 'bot', runId, threadId: 'bot-thread', activationId: 'act-1', dispatchN }))
    if (sent.status !== 'accepted') throw new Error('rejected')
    await execute(outbox.listForRun(sent.runId).find((effect) => effect.kind === 'turn.start')!)
    expect(prepareSpy).not.toHaveBeenCalled()
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.getRun(sent.runId)).toMatchObject({ status: 'cancelled', outcome: { error: 'bot_port_missing' } })
    expect(settled.map((entry) => entry.payload.runId)).toEqual([sent.runId])
  })

  it('runs as a bot turn on the activation thread, and settles with the final message', async () => {
    orch.setBotDispatcher({ prepare: prepare(), settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    runTurn.mockImplementation(async () => ({ message: 'Footer fixed.', actions: [] }))
    const effect = await queuedBotRun()
    await execute(effect)
    expect(runTurn).toHaveBeenCalledTimes(1)
    const [, input, , , opts] = runTurn.mock.calls[0] as [unknown, { content: string }, boolean, boolean, { source: string; runId: string; bot: { prompt: string } }]
    expect(input).toMatchObject({ content: 'Fix the footer', mode: 'agent' })
    expect(opts).toMatchObject({ source: 'bot', runId: effect.runId, bot: { prompt: 'Fix the footer' } })
    expect(settled).toEqual([{ payload: expect.objectContaining({ runId: effect.runId }), outcome: { text: 'Footer fixed.', written: [] } }])
  })

  it("the turn's own steer source is the engine's: the turn's delivery takes its notes, never the thread's queue", async () => {
    const offered = ['The owner added: only cordless.']
    const steer = {
      attached: vi.fn(), accepted: vi.fn(), handedBack: vi.fn(), compacted: vi.fn(),
      peek: () => offered[0],
      take: () => (offered.length ? { text: offered.shift()!, token: 'act-1:d1:s1' } : undefined)
    }
    orch.setBotDispatcher({ prepare: (payload) => ({ ...prepare()(payload) as object, steer }) as never, settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    runTurn.mockImplementation(async () => ({ message: 'Done.', actions: [] }))
    await execute(await queuedBotRun())
    // The turn gets the engine's own source: its `DeliveryController` offers each note it takes, by the engine's token.
    const opts = (runTurn.mock.calls[0] as unknown[])[4] as { bot: { steer?: unknown } }
    expect(opts.bot.steer).toBe(steer)
    expect(offered).toEqual(['The owner added: only cordless.'])
  })

  it('a failed turn settles with no words, except a turn cap, which hands back what it said last', async () => {
    orch.setBotDispatcher({ prepare: prepare(), settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    runTurn.mockImplementationOnce(async () => ({ message: '[provider_failed] It broke.', actions: [], error: { code: 'provider_failed', message: 'It broke.' } }))
    await execute(await queuedBotRun('bot-a'))
    runTurn.mockImplementationOnce(async () => ({ message: '[provider_turn_cap] Claude Code reached the most steps one turn may take.', actions: [], error: { code: 'provider_turn_cap', message: 'Claude Code reached the most steps one turn may take.' }, partial: 'Two picks so far.' }))
    await execute(await queuedBotRun('bot-b'))
    expect(settled.map((entry) => entry.outcome)).toEqual([{ written: [] }, { text: 'Two picks so far.', written: [] }])
  })

  it("an owner's chat turn logs its wait from the owner's message, not from its run's request", async () => {
    const askedAt = new Date(Date.now() - 10 * 60_000).toISOString()
    orch.setBotDispatcher({ prepare: (payload) => ({ ...(prepare()(payload) as PreparedBotTurn), lane: 'chat', askedAt }), settle: () => undefined, ownerOf: () => 'Site editor' })
    // The real turn this time: it ends before any provider, and logs its start line as it ends.
    ;(orch as unknown as { runTurnOnSession: unknown }).runTurnOnSession = (OrchestratorService.prototype as unknown as { runTurnOnSession: unknown }).runTurnOnSession
    const lines: string[] = []
    vi.spyOn(console, 'info').mockImplementation((line: unknown) => { if (String(line).startsWith('[turn-boundary] ')) lines.push(String(line)) })
    await execute(await queuedBotRun())
    const start = lines.map((line) => JSON.parse(line.slice('[turn-boundary] '.length)) as { edge: string; waitedMs?: number }).find((line) => line.edge === 'start')
    expect(start?.waitedMs).toBeGreaterThanOrEqual(10 * 60_000)
  })

  it('a thread that already has history fails with bot_state_invalid before anything is sent', async () => {
    orch.setBotDispatcher({ prepare: prepare(), settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    const effect = await queuedBotRun()
    const session = (orch as unknown as { getOrCreateSession(threadId: string): { messages: unknown[] } }).getOrCreateSession('bot-thread')
    session.messages.push({ role: 'user', content: 'ZEBRA-7731' })
    await execute(effect)
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.getRun(effect.runId!)).toMatchObject({ status: 'cancelled', outcome: { error: 'bot_state_invalid' } })
  })

  it('a chat activation\'s first turn runs on the home thread once its context was cleared: the transcript stays, none of it is sent (Bot Phase 1 §5.3.2)', async () => {
    orch.setBotDispatcher({ prepare: prepare('cleared'), settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    runTurn.mockImplementation(async () => ({ message: 'Hello again.', actions: [] }))
    const effect = await queuedBotRun()
    const home = session()
    home.messages.push(
      { id: 'u1', role: 'user', content: 'ZEBRA-7731', timestamp: new Date().toISOString() },
      { id: 'c1', role: 'assistant', kind: 'context_cleared', content: 'Context cleared', timestamp: new Date().toISOString() }
    )
    await execute(effect)
    expect(runTurn).toHaveBeenCalledTimes(1)
    expect(settled).toEqual([{ payload: expect.objectContaining({ runId: effect.runId }), outcome: { text: 'Hello again.', written: [] } }])
  })

  it('a "cleared" turn whose home context still holds history is refused before anything is sent', async () => {
    orch.setBotDispatcher({ prepare: prepare('cleared'), settle: (payload, outcome) => { settled.push({ payload, outcome }) }, ownerOf: () => 'Site editor' })
    const effect = await queuedBotRun()
    session().messages.push({ id: 'u1', role: 'user', content: 'ZEBRA-7731', timestamp: new Date().toISOString() })
    await execute(effect)
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.getRun(effect.runId!)).toMatchObject({ status: 'cancelled', outcome: { error: 'bot_state_invalid' } })
  })
})

describe('bot turn setup', () => {
  it('the bot’s role and instructions are its system text, and its app tools never ask a person', async () => {
    const internals = orch as unknown as {
      getOrCreateSession(threadId: string): unknown
      registerAppTurn(session: unknown, runId: string, mode: string, continuation: boolean, bot?: unknown): { turn: { approvals?: string; bot?: unknown } }
      completeAppTurn(turn: unknown, input: Record<string, unknown>): Promise<{ bot?: unknown; instructions(mcp: boolean): { sessionInstructions: string; turnPreamble: string } }>
      appToolTurns: { get(runId: string): { approvals?: string } | undefined }
    }
    const authority = { skills: new Set<string>(), appTools: new Set(['permission_ask', 'memory_save']), time: { signal: new AbortController().signal } }
    const registered = internals.registerAppTurn(internals.getOrCreateSession('bot-thread'), 'run-bot', 'agent', false, { authority, skills: [] })
    const app = await internals.completeAppTurn(registered.turn, { promptRuntime: false, userContent: 'go', instanceId: 'pi:x', model: 'm', approvals: 'never', botInstructions: 'You are ZEBRA-REVIEWER.' })
    expect(app.bot).toBe(authority)
    expect(internals.appToolTurns.get('run-bot')?.approvals).toBe('never')
    // Its own instructions only, as its system text (where a compaction keeps them): no orchestration or applet
    // guidance about tools its grant never holds, and not in the turn's message.
    expect(app.instructions(true).sessionInstructions).toBe('You are ZEBRA-REVIEWER.')
    expect(app.instructions(true).turnPreamble).not.toContain('ZEBRA-REVIEWER')
  })
})

describe('ordinary sends to bot threads', () => {
  const readOnly = { code: 'bot_thread_read_only', message: 'This thread belongs to the bot Site editor. Use the Bots tab to continue it.' }

  it('send, continue, queue and steer are refused with bot_thread_read_only', async () => {
    await expect(orch.send({ content: 'hello', mode: 'agent' }, false, { threadId: 'bot-thread' })).rejects.toMatchObject(readOnly)
    await expect(orch.send({ content: 'continue', mode: 'agent' }, false, { threadId: 'bot-thread', continuationOfRunId: 'run-1' })).rejects.toMatchObject(readOnly)
    expect(() => orch.enqueueForThread('bot-thread', { content: 'later', mode: 'agent' }, { starter: 'local' })).toThrow(expect.objectContaining(readOnly))
    expect(() => orch.steerActiveTurn('nudge', 'bot-thread', 'local')).toThrow(expect.objectContaining(readOnly))
    const effect = await queuedBotRun('bot-steer')
    await expect(orch.steerRun(effect.runId!, 'nudge', 'steer-1', undefined, undefined, { starter: 'local' })).rejects.toMatchObject(readOnly)
    expect(runTurn).not.toHaveBeenCalled()
  })

  it('protocol steer without a run id, and Retry, are refused; nothing is steered into a bot turn', () => {
    expect(() => orch.steerThreadOrEnqueue('bot-thread', 'nudge', { starter: 'local' })).toThrow(expect.objectContaining(readOnly))
    expect(orch.steerThread('bot-thread', 'wake notice', undefined, undefined, undefined, { starter: 'local' })).toBe(false)
    expect(() => orch.retryLastConnection('bot-thread')).toThrow(expect.objectContaining(readOnly))
    expect(runTurn).not.toHaveBeenCalled()
  })

  it('every turn start on a bot thread outside its dispatch is refused, and its run cancelled', async () => {
    const sent = await engine.dispatch({ kind: 'send', starter: 'local', threadId: 'bot-thread', clientRequestId: 'plain-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('rejected')
    const real = (OrchestratorService.prototype as unknown as { runTurnOnSession: (...args: unknown[]) => Promise<unknown> }).runTurnOnSession
    const session = (orch as unknown as { getOrCreateSession(threadId: string): unknown }).getOrCreateSession('bot-thread')
    await expect(real.call(orch, session, { content: 'hello', mode: 'agent' }, false, true, { runId: sent.runId })).rejects.toMatchObject(readOnly)
    expect(engine.getRun(sent.runId)).toMatchObject({ status: 'cancelled', outcome: { error: 'bot_thread_read_only' } })
  })

  it('a refused turn that was handed the thread’s admission and a queue claim releases both', async () => {
    const real = (OrchestratorService.prototype as unknown as { runTurnOnSession: (...args: unknown[]) => Promise<unknown> }).runTurnOnSession
    const session = (orch as unknown as { getOrCreateSession(threadId: string): { turnAdmitted: boolean; admissionRunId?: string } }).getOrCreateSession('bot-thread')
    session.turnAdmitted = true
    session.admissionRunId = 'run-x'
    const release = vi.fn()
    ;(orch as unknown as { releaseSessionClaim: unknown }).releaseSessionClaim = release
    await expect(real.call(orch, session, { content: 'queued', mode: 'agent' }, false, true, { admissionHeld: true, queueItemId: 'q-1', claimOwnerToken: 'tok' })).rejects.toMatchObject(readOnly)
    expect(session.turnAdmitted).toBe(false)
    expect(session.admissionRunId).toBeUndefined()
    expect(release).toHaveBeenCalledWith(session, 'q-1', 'tok')
  })

  it('a wake effect on a bot thread is cancelled before the provider is called', async () => {
    const sent = await engine.dispatch({ kind: 'send', starter: 'local', threadId: 'bot-thread', clientRequestId: 'wake-1', source: 'wake' })
    if (sent.status !== 'accepted') throw new Error('rejected')
    const payload = { kind: 'wake', threadId: 'bot-thread', runId: sent.runId, inboxIds: [] }
    const effect = outbox.enqueue({ threadId: 'bot-thread', runId: sent.runId, kind: 'turn.start', payload })
    await execute(effect)
    expect(engine.getRun(sent.runId)).toMatchObject({ status: 'cancelled', outcome: { error: 'bot_thread_read_only' } })
    expect(runTurn).not.toHaveBeenCalled()
  })
})

describe('a bot subagent in the turn executor', () => {
  /** The bots' side of the port: it allows every start, and records a result only when `records` says so. */
  const port = { records: false, settled: [] as string[] }
  beforeEach(() => {
    port.records = false
    port.settled = []
    engine.setBotPort({
      authorizeSubagent: () => ({ ok: true }),
      reserveSubagent: () => {},
      onSubagentSettled: (_root, _thread, outcome) => {
        if (port.records) port.settled.push(outcome.childRunId)
        return port.records
      }
    })
  })

  /** A work's running main turn on `bot-work`, and a subagent it started on `sub-1`. */
  const delegated = async () => {
    const sent = await engine.dispatch({ kind: 'send', starter: 'local', threadId: 'bot-work', clientRequestId: 'bot-work:d1', source: 'bot' })
    if (sent.status !== 'accepted') throw new Error('rejected')
    engine.markStarting(sent.runId)
    engine.markRunning(sent.runId)
    const accepted = await engine.requestBotDelegation({
      parentThreadId: 'bot-work', parentRunId: sent.runId, childThreadId: 'sub-1', newChild: true, clientRequestId: 'botsub:1',
      prompt: 'Find the prices.', instanceId: 'pi:x', model: 'm', bot: { botId: 'b1', rootActivationId: 'act-1', readOnly: false }, subagent: { title: 'Prices' }
    })
    return { parentRunId: sent.runId, accepted, effect: outbox.listForRun(accepted.childRunId).find((effect) => effect.kind === 'turn.start')! }
  }

  it('a wake that holds its result leaves the row for the bot port: never acknowledged by the wake, acknowledged once the bots record it', async () => {
    const { parentRunId, accepted } = await delegated()
    engine.markStarting(accepted.childRunId)
    engine.markRunning(accepted.childRunId)
    engine.markTerminal(accepted.childRunId, 'completed', undefined, { resultText: 'Prices: 199.' })
    engine.markTerminal(parentRunId, 'completed')
    const [row] = engine.inbox.listPending('bot-work')
    const wake = await engine.dispatch({ kind: 'send', starter: 'local', threadId: 'bot-work', clientRequestId: 'wake-1', source: 'wake' })
    if (wake.status !== 'accepted') throw new Error('rejected')
    engine.inbox.markDelivered([row!.inboxId], 'wake-effect')
    await execute(outbox.enqueue({ threadId: 'bot-work', runId: wake.runId, kind: 'turn.start', payload: { kind: 'wake', threadId: 'bot-work', runId: wake.runId, inboxIds: [row!.inboxId] } }))
    expect(runTurn).not.toHaveBeenCalled()
    expect(engine.inbox.get(row!.inboxId)!.status).toBe('pending')
    port.records = true
    expect(engine.deliverBotResults()).toEqual([row!.inboxId])
    expect(port.settled).toEqual([accepted.childRunId])
    expect(engine.inbox.get(row!.inboxId)!.status).toBe('acknowledged')
  })
})
