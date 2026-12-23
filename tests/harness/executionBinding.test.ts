/**
 * Execution bindings (provider abstraction plan §1): each attempt runs on one immutable binding
 * resolved when its turn starts and persisted with the attempt. Config and account changes apply to
 * later attempts only; a native session from another account or home is never resumed.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { decodeInstanceConfig } from '../../src/mms/harness/driver'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { ProviderAdapter, TurnInput, TurnResult } from '../../src/mms/harness/adapter'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectWorker } from '../../src/mms/run/EffectWorker'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import type { Harness } from '../../src/mms/harness/gateway'
import { getDefaultSettings } from '../../src/shared/settings'

/** A Claude-like runtime whose turns wait for `release()`; records forgotten sessions. */
class GatedClaude implements ProviderAdapter {
  constructor(readonly driver: 'claude' | 'codex' = 'claude') {}
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly turns: TurnInput[] = []
  private gates: Array<() => void> = []
  gated = false

  async startTurn(input: TurnInput, sink: Parameters<ProviderAdapter['startTurn']>[1], _ctl: unknown, host: Parameters<ProviderAdapter['startTurn']>[3]): Promise<TurnResult> {
    this.turns.push(input)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    if (this.gated) await new Promise<void>((resolve) => this.gates.push(resolve))
    host.context.headEntryIdAfterTurn('ok')
    return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [], providerRef }
  }

  release(): void {
    for (const gate of this.gates.splice(0)) gate()
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

describe('execution bindings', () => {
  let home: string
  let engine: RunEngine
  let worker: EffectWorker
  let orch: OrchestratorService
  let store: ThreadDataStore
  let adapter: GatedClaude
  let harness: Harness
  let forgotten: string[]
  let codexForgotten: string[]
  let codex: GatedClaude
  /** The models the codex runtime lists, first = what `default` runs. */
  let codexListing: string[]
  /** The account the instances report; `undefined` = signed in, identity unknown. */
  let subject: string | undefined
  let authChecks: number
  let clock: number
  /** The stored instance map, as the profile's config holds it. */
  let stored: unknown
  /** Moves the clock on between two turns. */
  const later = () => { clock += 1_000 }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-binding-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })) })
    orch = new OrchestratorService(
      engine,
      new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(),
      { get: () => getDefaultSettings() } as never, {} as never
    )
    orch.setThreadStore(store)
    adapter = new GatedClaude()
    codex = new GatedClaude('codex')
    forgotten = []
    codexForgotten = []
    codexListing = []
    subject = 'account-a'
    authChecks = 0
    clock = Date.now()
    stored = { claude: { driver: 'claude', enabled: true }, codex: { driver: 'codex', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const auth = async () => {
      authChecks += 1
      return { state: 'signed_in' as const, ...(subject ? { subject } : {}) }
    }
    const claude = adapterDriver(adapter, { runtime: { auth, forgetConversation: (threadId) => forgotten.push(threadId), signOut: async () => {} } })
    const codexDriver = adapterDriver(codex, {
      runtime: {
        auth,
        forgetConversation: (threadId) => codexForgotten.push(threadId),
        // As a managed Codex: `default` runs the first listed model, fixed at bind.
        concreteModel: (model) => (model === 'default' ? codexListing[0] : model)
      }
    })
    harness = testHarness({
      drivers: [{ ...claude, decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: false }) }, codexDriver],
      instances,
      profileHome: home,
      now: () => clock
    })
    orch.setHarness(harness)
    orch.recoverRunEngineOnBoot()
    worker = new EffectWorker({ outbox: engine.outbox, executors: orch.effectExecutors(), owner: engine.leaseOwner })
    worker.start()
    orch.attachEffectWorker(worker)
  })

  afterEach(async () => {
    adapter.release()
    await worker.stop()
    orch.attachEffectWorker(null)
    orch.detachRunEngine()
    engine.store.db.close()
    harness.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  const bindingOf = (runId: string) => engine.bindingForRun(runId)

  it('records one binding per attempt and reads it back after a restart', async () => {
    const thread = store.createThread('bound')
    orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    await orch.send('hi', false, { threadId: thread.id, clientRequestId: 'send-1' })
    const [run] = engine.listRuns(thread.id)
    expect(bindingOf(run.runId)).toEqual({
      instanceId: 'claude', driver: 'claude', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'sonnet',
      accountId: expect.stringMatching(/^[0-9a-f]{32}$/),
      policy: { approvals: 'ask', permissionMode: 'accept_edits', origin: 'interactive' },
      // The caps the attempt runs on, frozen with the binding.
      caps: expect.objectContaining({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', toolControl: 'approval_only' }),
      factsRevision: 0
    })
    // The account is a salted hash, never the vendor's id.
    expect(JSON.stringify(bindingOf(run.runId))).not.toContain('account-a')
    // A binding is immutable: a second write keeps the first.
    const attemptId = engine.getRun(run.runId)!.activeAttemptId!
    engine.store.setAttemptBinding(attemptId, { ...bindingOf(run.runId)!, model: 'opus' })
    expect(bindingOf(run.runId)?.model).toBe('sonnet')

    // Restart: a new store over the same database reads the binding.
    const reopened = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })) })
    try {
      expect(reopened.bindingForRun(run.runId)?.instanceId).toBe('claude')
      expect(reopened.store.getAttempt(attemptId)?.executionBinding?.model).toBe('sonnet')
    } finally {
      reopened.store.db.close()
    }
  })

  it('a message for a hidden model or a turned-off provider is refused before it is a run or a transcript entry', async () => {
    const thread = store.createThread('refused')
    expect(() => harness.resolveStored({ instanceId: 'claude', model: 'haiku:low' }, { purpose: 'composer', scope: { kind: 'device' } }))
      .toThrow('pass its reasoning effort separately')
    orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'haiku', effort: 'low' })
    await harness.instances.setModelPrefs('claude', { hide: ['haiku'] })
    await expect(orch.send('hi', false, { threadId: thread.id, clientRequestId: 'send-hidden' })).rejects.toMatchObject({ code: 'model_hidden' })
    await harness.instances.setEnabled('claude', false)
    await expect(orch.send('hi', false, { threadId: thread.id, clientRequestId: 'send-off' })).rejects.toMatchObject({ code: 'provider_instance_disabled' })
    expect(engine.listRuns(thread.id)).toEqual([])
    expect(orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user')).toEqual([])
    expect(adapter.turns).toEqual([])
  })

  it('a config change during an active turn applies to the next attempt only', async () => {
    const thread = store.createThread('config change')
    orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    adapter.gated = true
    const first = orch.send('one', false, { threadId: thread.id, clientRequestId: 'send-a' })
    await waitFor(() => adapter.turns.length === 1)
    await harness.instances.configure('claude', { env: { FOO: '1' } })
    const [active] = engine.listRuns(thread.id)
    expect(bindingOf(active.runId)?.configRevision).toBe(0)
    adapter.gated = false
    adapter.release()
    await first
    expect(bindingOf(active.runId)?.configRevision).toBe(0)

    await orch.send('two', false, { threadId: thread.id, clientRequestId: 'send-b' })
    const latest = engine.listRuns(thread.id)[0]
    expect(latest.runId).not.toBe(active.runId)
    expect(bindingOf(latest.runId)?.configRevision).toBe(1)
  })

  it('a native session from another account is not resumed: the next turn drops it and hands history over', async () => {
    const thread = store.createThread('account change')
    orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    await orch.send('one', false, { threadId: thread.id, clientRequestId: 'send-a' })
    expect(forgotten).toEqual([])
    // Signing out and in again moves the account generation on (once each).
    await harness.instances.signOut('claude')
    await harness.instances.signIn('claude')
    later()
    await orch.send('two', false, { threadId: thread.id, clientRequestId: 'send-b' })
    const [latest, previous] = engine.listRuns(thread.id)
    expect(bindingOf(previous.runId)?.accountGeneration).toBe(0)
    expect(bindingOf(latest.runId)?.accountGeneration).toBe(2)
    expect(forgotten).toEqual([thread.id])
    // The same account again: nothing is dropped.
    later()
    await orch.send('three', false, { threadId: thread.id, clientRequestId: 'send-c' })
    expect(forgotten).toEqual([thread.id])
  })

  it('an account the instance cannot identify never resumes a native session', async () => {
    const thread = store.createThread('unknown identity')
    orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    subject = undefined
    await orch.send('one', false, { threadId: thread.id, clientRequestId: 'send-a' })
    later()
    await orch.send('two', false, { threadId: thread.id, clientRequestId: 'send-b' })
    const [latest] = engine.listRuns(thread.id)
    expect(bindingOf(latest.runId)?.accountId).toBeUndefined()
    expect(forgotten).toEqual([thread.id])
  })

  it('two accounts of one agent listing the same model: a thread runs on the one it names, from its first turn and after a switch', async () => {
    stored = { ...(stored as Record<string, unknown>), 'claude:claude-2': { driver: 'claude', enabled: true } }
    const second = { instanceId: 'claude:claude-2', llmProvider: 'claude-subscription', model: 'sonnet' }
    // A new thread made on the second account.
    const fresh = store.createThread('made on the second')
    orch.setThreadModelOverride(fresh.id, second)
    await orch.send('one', false, { threadId: fresh.id, clientRequestId: 'fresh-1' })
    // A thread on the first account, switched to the second between two turns.
    const switched = store.createThread('switched to the second')
    orch.setThreadModelOverride(switched.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    await orch.send('one', false, { threadId: switched.id, clientRequestId: 'switched-1' })
    orch.setThreadModelOverride(switched.id, second)
    later()
    await orch.send('two', false, { threadId: switched.id, clientRequestId: 'switched-2' })

    expect(adapter.turns.map((turn) => [turn.instanceId, turn.model])).toEqual([['claude:claude-2', 'sonnet'], ['claude', 'sonnet'], ['claude:claude-2', 'sonnet']])
    const bound = (threadId: string) => engine.listRuns(threadId).sort((a, b) => a.ordinal - b.ordinal).map((run) => bindingOf(run.runId)?.instanceId)
    expect(bound(fresh.id)).toEqual(['claude:claude-2'])
    expect(bound(switched.id)).toEqual(['claude', 'claude:claude-2'])
  })

  it('a session made by another kind of agent is never resumed, even under the same instance id', async () => {
    const thread = store.createThread('same id, other agent')
    orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    await orch.send('one', false, { threadId: thread.id, clientRequestId: 'send-a' })
    // The same id now names another kind of agent (home, account and settings revision unchanged).
    stored = { claude: { driver: 'codex', enabled: true }, codex: { driver: 'codex', enabled: true } }
    later()
    await orch.send('two', false, { threadId: thread.id, clientRequestId: 'send-b' })
    const [latest, previous] = engine.listRuns(thread.id)
    expect([bindingOf(previous.runId)?.driver, bindingOf(latest.runId)?.driver]).toEqual(['claude', 'codex'])
    expect(bindingOf(latest.runId)?.instanceId).toBe('claude')
    expect(codex.turns).toHaveLength(1)
    // The new kind starts its own session with the history handed over: the other kind's session is dropped.
    expect(codexForgotten).toEqual([thread.id])
  })

  it('a replacement attempt runs its run binding (runtime and input) and records it, not the current selection', async () => {
    const thread = store.createThread('retry')
    orch.setThreadModelOverride(thread.id, { instanceId: 'codex', llmProvider: 'codex', model: 'mutable-model' })
    const bound = await harness.bind(harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'bound-model' }, { purpose: 'turn' }), { mode: 'agent' })
    let retryAttempt: string | undefined
    const bindingForRun = engine.bindingForRun.bind(engine)
    engine.bindingForRun = (runId) => {
      // The first attempt ran on `bound`; a retry had replaced it before the turn first looks at its binding.
      if (runId && !retryAttempt) {
        engine.store.setAttemptBinding(engine.store.createAttempt({ runId, reason: 'initial' }).attemptId, bound)
        retryAttempt = engine.store.createAttempt({ runId, reason: 'retry' }).attemptId
      }
      return bindingForRun(runId)
    }
    await orch.send('one', false, { threadId: thread.id, clientRequestId: 'send-a' })
    expect(codex.turns).toEqual([])
    expect(adapter.turns).toHaveLength(1)
    expect(adapter.turns[0]).toMatchObject({ instanceId: 'claude', model: 'bound-model', mode: 'agent' })
    expect(engine.store.getAttempt(retryAttempt!)?.executionBinding).toEqual(bound)
    expect(bound.policy).toEqual({ approvals: 'ask', permissionMode: 'ask', origin: 'interactive' })
  })
})

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
