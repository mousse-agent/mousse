/**
 * Agents reaching other threads end to end (docs/run-engine/SPEC.md §15.1): a real `OrchestratorService`, Run Engine
 * and effect worker, with scripted adapters. Every agent reads and manages every thread; covers the read tools over the
 * real store, the thread that launched a thread, the agent action record, and the Mousse MCP server.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import type { DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'
import { MCP_ERROR_CODES } from '../../src/mms/run/mcp/MousseMcpServer'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

type Script = (input: TurnInput, host: AdapterHost) => Promise<string>

/** A provider stand-in whose script gets the turn's host (its delegation tools, its MCP bridge). */
class ScriptedAdapter implements ProviderAdapter {
  readonly turns: TurnInput[] = []
  constructor(readonly driver: ProviderDriverKind, readonly capabilities: ProviderCapabilities, private readonly script: Script) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push(input)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input, host)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    const native = this.capabilities.historyInjection === 'native'
    if (!native) host.context.nativeHistoryAfterTurn(text)
    return {
      text,
      aborted: false,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: native ? [...input.messages, { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() } as never] : [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

describe('agents and other threads (SPEC §15.1)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const profileHome = (): string => {
    home = mkdtempSync(join(tmpdir(), 'mousse-agent-access-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    return home
  }

  /** A pi parent in a project (and a Claude-shaped adapter for children); `onParent` runs inside its first turn. */
  const daemon = (
    onParent: (delegation: DelegationToolHost, d: Phase6Daemon, threadId: string) => Promise<void>,
    options: { onPiChild?: Script; pid?: number; dir?: string } = {}
  ) => {
    const dir = options.dir ?? profileHome()
    let created: Phase6Daemon | undefined
    const pi = new ScriptedAdapter('pi', PI_TEST_CAPABILITIES, async (input, host) => {
      if (input.prompt !== 'Delegate it') return options.onPiChild ? options.onPiChild(input, host) : 'Looked.'
      await onParent(host.tools.delegation!, created!, input.threadId)
      return 'Delegated.'
    })
    const claude = new ScriptedAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, async () => 'Done.')
    const d = phase6Daemon(dir, [pi, claude], { pid: options.pid })
    created = d
    stops.push(d.stop)
    const project = d.projects.openProject(join(dir, 'project'))
    return { d, pi, claude, project, dir }
  }

  describe('recordAgentAction', () => {
    it('writes an agent.action event without content and a transcript row naming the acting thread', async () => {
      const { d, project } = daemon(async () => undefined)
      const caller = d.store.createThread('Planner', project.id)
      const target = d.store.createThread('Target', project.id)
      const sent = await d.engine.dispatch({ kind: 'send', threadId: target.id, clientRequestId: 'target-run', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      const orch = d.orch as unknown as {
        recordAgentAction(target: { threadId: string; runId?: string }, actor: { kind: 'agent'; threadId: string; runId: string; toolCallId: string }, action: string, details?: Record<string, string | number | boolean | null>): void
      }
      orch.recordAgentAction({ threadId: target.id, runId: sent.runId }, { kind: 'agent', threadId: caller.id, runId: 'run-of-caller', toolCallId: 'mcp:call-1' }, 'sent_message', { summary: 'sent a message', length: 12 })
      const event = d.engine.listEvents(target.id).find((entry) => entry.type === 'agent.action')!
      expect(event).toMatchObject({ runId: sent.runId, payload: { action: 'sent_message', actorThreadId: caller.id, actorRunId: 'run-of-caller', toolCallId: 'mcp:call-1', summary: 'sent a message', length: 12 } })
      const row = d.orch.getMessages(target.id).find((message) => message.role === 'system')!
      expect(row.content).toBe(`Changed by an agent in thread «Planner» (${caller.id}): sent a message`)
      // The event is durable and visible to a lineage reader; it holds ids and counts only.
      expect(JSON.stringify(event.payload)).not.toMatch(/hello|secret/)
    })
  })
})
