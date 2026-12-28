/**
 * Phase 6 harness (docs/run-engine/SPEC.md §16): a real `OrchestratorService`, Run Engine and effect
 * worker over a temporary profile, with scripted adapters standing in for the providers. Callers set
 * `MOUSSE_HOME` to `home` before building it (threads, projects and worktrees live there).
 */
import { cpSync, existsSync, renameSync, rmSync } from 'node:fs'
import type { Message } from '@earendil-works/pi-ai'
import { vi } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { HarnessDriver } from '../../src/mms/harness/driver'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES, ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type {
  AdapterHost,
  ProviderAdapter,
  ProviderCapabilities,
  TurnControl,
  TurnInput,
  TurnResult,
  TurnSink
} from '../../src/mms/harness/adapter'
import { ProfileDatabase, type ProfileDatabaseFault } from '../../src/mms/run/db/ProfileDatabase'
import { EffectWorker } from '../../src/mms/run/EffectWorker'
import { RunEngine, type BootReport } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import type { ProviderRef } from '../../src/mms/run/types'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings, normalizeRunSettings, type RunSettings } from '../../src/shared/settings'

/** Model selections the scripted adapters serve. */
export const PI = { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-replay' }
export const CLAUDE = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' }

/** What a scripted adapter saw for one turn. */
export interface SeenTurn {
  threadId: string
  prompt: string
  messages: Array<{ role: string; content: unknown }>
  headEntryId?: string | null
  priorHistory?: string
  cwd: string | null
}

export type Script = (input: TurnInput, host: AdapterHost) => Promise<string> | string

/** A provider stand-in: replies come from `script`; the capability manifest is the real adapter's. */
export class ScriptedAdapter implements ProviderAdapter {
  readonly turns: SeenTurn[] = []
  readonly forkCalls: Array<{ ref: ProviderRef; atTurnOrdinal: number }> = []
  /** Thrown by the next turn instead of replying. */
  failNext: Error | null = null

  constructor(
    readonly driver: ProviderDriverKind,
    readonly capabilities: ProviderCapabilities,
    private readonly script: Script,
    /** A session id to report in the provider ref (native-fork tests). */
    private readonly sessionId?: string
  ) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push({
      threadId: input.threadId,
      prompt: input.prompt,
      messages: (input.messages ?? []).map((message) => ({ role: message.role, content: message.content })),
      headEntryId: input.headEntryId,
      priorHistory: input.priorHistory,
      cwd: input.cwd
    })
    const providerRef: ProviderRef = { instanceId: input.instanceId, provider: input.llmProvider, model: input.model, ...(this.sessionId ? { sessionId: this.sessionId } : {}) }
    sink.providerRef(providerRef)
    if (this.failNext) {
      const failure = this.failNext
      this.failNext = null
      throw failure
    }
    const text = await this.script(input, host)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return {
      text,
      aborted: false,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }

  async forkSession(ref: ProviderRef, atTurnOrdinal: number): Promise<ProviderRef | null> {
    this.forkCalls.push({ ref, atTurnOrdinal })
    return null
  }
}

/** A pi-shaped adapter (as Pi's RPC engine runs; `caps` may change it). */
export const piAdapter = (script: Script, caps: Partial<ProviderCapabilities> = {}, sessionId?: string): ScriptedAdapter =>
  new ScriptedAdapter('pi', { ...PI_TEST_CAPABILITIES, ...caps }, script, sessionId)

/** A Claude-subscription-shaped adapter (weak containment). */
export const claudeAdapter = (script: Script): ScriptedAdapter =>
  new ScriptedAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, script)

/** The real Claude adapter over a provider service of the test's own, told where each run ended as the real driver is. */
export const claudeDriverOver = (service: ClaudeSubscriptionProviderService): HarnessDriver =>
  adapterDriver(new ClaudeSubscriptionAdapter(() => service), { runtime: { commitConversation: (threadId, headEntryId) => service.commitConversation(threadId, headEntryId) } })

export async function waitFor(cond: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** One daemon over `home`: orchestrator, engine and effect worker with the given adapters. */
export function phase6Daemon(home: string, adapters: ProviderAdapter[], options: { pid?: number; instances?: ProviderInstanceService; drivers?: HarnessDriver[]; runs?: Partial<RunSettings>; fault?: ProfileDatabaseFault; orchestratorBoot?: boolean } = {}) {
  const projects = new ProjectManager()
  const store = new ThreadDataStore(projects)
  // The returned `settings` is the daemon's live settings object: a test may change it while the daemon runs.
  const settings = { ...getDefaultSettings(), provider: { ...getDefaultSettings().provider, ...PI }, runs: normalizeRunSettings(options.runs) }
  // Each daemon has its own questions, as each process has: waiting callbacks never outlive a daemon.
  const questions = new UserQuestionService()
  const engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home, ...(options.fault ? { fault: options.fault } : {}) })), pid: options.pid ?? 1 })
  const orch = new OrchestratorService(
    engine,
    new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(),
    { get: () => settings } as never, {} as never,
    undefined, undefined, undefined, undefined, undefined, projects,
    // Recovering as the profile does, with its threads from the start as there: what the last daemon left is read at once.
    { questions, ...(options.orchestratorBoot ? { threadStore: store } : {}) }
  )
  orch.setThreadStore(store)
  orch.setHarness(testHarness({ adapters, ...(options.drivers ? { drivers: options.drivers } : {}), ...(options.instances ? { instances: options.instances } : {}), profileHome: home }))
  // `orchestratorBoot`: recover as the profile does (`recoverRunEngineOnBoot`, the engine's boot plus the orchestrator's).
  let boot!: BootReport
  if (options.orchestratorBoot) {
    const reconcile = engine.reconcileOnBoot.bind(engine)
    engine.reconcileOnBoot = (...args) => (boot = reconcile(...args))
    orch.recoverRunEngineOnBoot()
  } else boot = engine.reconcileOnBoot()
  const worker = new EffectWorker({ outbox: engine.outbox, executors: orch.effectExecutors(), owner: engine.leaseOwner, begun: orch.turnsBegun })
  worker.start()
  orch.attachEffectWorker(worker)
  let stopped = false
  const halt = async (clean: boolean): Promise<void> => {
    if (stopped) return
    stopped = true
    // A process that dies cannot cancel the effects it admitted but never claimed.
    if (!clean) orch.attachEffectWorker(null)
    await worker.stop()
    if (clean) engine.shutdown()
    orch.detachRunEngine()
    engine.store.db.close()
  }
  /**
   * Ends like a profile stop (`MmsProfileServices.stopRunEngine`): the worker stops, the
   * orchestrator drains its live turns, then the epoch closes cleanly.
   */
  const shutdown = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    await orch.shutdown()
    orch.attachEffectWorker(null)
    engine.shutdown()
    orch.detachRunEngine()
    engine.store.db.close()
  }
  return {
    orch, engine, store, projects, boot, worker, questions, settings,
    /** Ends like a crash: the daemon epoch stays open. */
    crash: () => halt(false),
    stop: () => halt(true),
    shutdown
  }

}

export type Phase6Daemon = ReturnType<typeof phase6Daemon>

/**
 * Kills `daemon`: what is on the disk now, or as it first calls `at` (a method of its orchestrator, which `reach` leads
 * to), is all it leaves in `home`. `crash` alone lets what still runs settle its messages first.
 */
export async function kill(home: string, daemon: Phase6Daemon, at?: string, reach?: () => unknown): Promise<void> {
  const left = `${home}-at-kill`
  const copy = (): void => { if (!existsSync(left)) cpSync(home, left, { recursive: true }) }
  if (at) {
    vi.spyOn(daemon.orch as any, at).mockImplementation(() => {
      copy()
      throw new Error('killed')
    })
    reach?.()
    await waitFor(() => existsSync(left), `the kill at ${at}`)
  } else copy()
  await daemon.crash()
  rmSync(home, { recursive: true, force: true })
  renameSync(left, home)
}

/** Holds a thread's turn lane while its real worker is still accepting effects. */
export function holdTurnStarts(engine: RunEngine, threadId: string): () => void {
  const blocker = engine.outbox.enqueue({
    threadId, kind: 'turn.start',
    availableAt: new Date(Date.now() + 3_600_000).toISOString(),
    payload: {}
  })
  return () => { engine.outbox.cancel(blocker.effectId, new Date().toISOString(), 'test') }
}
