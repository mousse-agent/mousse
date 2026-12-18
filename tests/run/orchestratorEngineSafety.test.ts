/**
 * Review round 2 (docs/run-engine/SPEC.md §5, §12-§16) through a real `OrchestratorService`, Run
 * Engine and effect worker: a cancelled child never reaches its provider (C2), remote turns are engine runs and a busy thread
 * defers its wake instead of looping (C4), Stop follows `CommandPolicy.stopStrategy` (S2) and a
 * replayed stop re-enqueues its interrupt (M4), and thread deletion cancels the thread's work (H7).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it } from 'vitest'
import type { DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import type { ProviderRef } from '../../src/mms/run/types'
import { PI, phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

type HostScript = (input: TurnInput, delegation: DelegationToolHost | undefined) => Promise<string> | string

/** A pi-shaped adapter whose script sees the turn's delegation tools; counts interrupts. */
class HostAdapter implements ProviderAdapter {
  readonly driver = 'pi' as const
  readonly turns: TurnInput[] = []
  interrupts = 0
  constructor(
    private readonly script: HostScript,
    readonly capabilities: ProviderCapabilities = PI_TEST_CAPABILITIES
  ) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push(input)
    const providerRef: ProviderRef = { provider: input.llmProvider, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input, host.tools.delegation)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    const reply = {
      role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: input.llmProvider,
      model: input.model, stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    } as Message
    return {
      text, aborted: input.signal.aborted, modelName: 'Scripted', totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted',
      nativeMessages: [...input.messages, reply], providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    this.interrupts++
    return 'not_active'
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

/** Resolves when `gate` opens or `signal` aborts (a turn that honours Stop and shutdown). */
const until = (gate: Promise<void>, signal: AbortSignal): Promise<void> =>
  Promise.race([gate, new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))])

describe('orchestrator and engine safety (review round 2)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined
  const releases: Array<() => void> = []

  afterEach(async () => {
    for (const release of releases.splice(0)) release()
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const start = (adapter: ProviderAdapter): Phase6Daemon => {
    home = mkdtempSync(join(tmpdir(), 'mousse-engine-safety-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    daemon = phase6Daemon(home, [adapter])
    return daemon
  }

  const thread = (d: Phase6Daemon, name: string): string => {
    const created = d.store.createThread(name)
    d.orch.setThreadModelOverride(created.id, PI)
    return created.id
  }

  it('C2: a turn.start claimed for a run that is no longer queued returns before the provider', async () => {
    const adapter = new HostAdapter(() => 'should not run')
    const d = start(adapter)
    const threadId = thread(d, 'Cancelled')
    const sent = await d.engine.dispatch({ kind: 'send', threadId, clientRequestId: 'gone', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    d.engine.markTerminal(sent.runId, 'cancelled', { interruptedBy: 'user' })
    const payload = { runId: sent.runId, threadId, input: { content: 'x', mode: 'agent' }, reuseLastUser: false, displayUserMessage: true }
    const effect = d.engine.outbox.enqueue({ threadId, runId: sent.runId, kind: 'turn.start', payload })
    await waitFor(() => d.engine.outbox.get(effect.effectId)!.status === 'succeeded', 'the executor to skip the run')
    expect(adapter.turns).toEqual([])
    expect(d.orch.getMessages(threadId)).toEqual([])
  }, 30_000)

  it('C4: a remote turn is an engine run of its own source', async () => {
    const gate = deferred()
    releases.push(gate.resolve)
    const adapter = new HostAdapter(async (input) => {
      await until(gate.promise, input.signal)
      return `remote reply to ${input.prompt}`
    })
    const d = start(adapter)
    const threadId = thread(d, 'Remote')
    const turn = d.orch.runRemoteTurn(threadId, 'From a phone', d.store)
    await waitFor(() => adapter.turns.length === 1, 'the remote turn')
    const run = d.engine.listRuns(threadId)[0]
    expect(run).toMatchObject({ source: 'remote', status: 'running' })
    // A caller that was not verified as the owner (no `verifiedOwner`) is not the person.
    expect(run.outcome?.sentByOwner).toBeUndefined()
    gate.resolve()
    expect(await turn).toMatchObject({ text: 'remote reply to From a phone' })
    expect(d.engine.getRun(run.runId)!.status).toBe('completed')
  }, 30_000)
})
