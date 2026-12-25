import { startOrchestratorWorker } from '../run/testOrchestrator'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentDefinitionRegistry } from '../../src/mms/agentDefinitions/AgentDefinitionRegistry'
import { AgentResolver } from '../../src/mms/agentDefinitions/AgentResolver'
import { StaticAgentIntegrationLookup, StaticAgentModelLookup } from '../../src/mms/agentDefinitions/lookups'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { tryAcquireExecutionLease, releaseExecutionLeaseHandle } from '../../src/mms/queue/ThreadExecutionLease'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { defaultAgentSettings } from '../../src/shared/agents/defaults'
import type { AgentExecutionRequest, AgentRuntimeToolApprovalCallback } from '../../src/shared/agents/execution'
import type { AgentRuntimeKind, ResolvedAgentDefinition } from '../../src/shared/agents/types'
import { getDefaultSettings } from '../../src/shared/settings'
import { providerResponse } from '../fixtures/agent-platform/agent-runtime-policy/helpers'
import { APPROVAL_ONLY_INSTANCE } from '../fixtures/agent-platform/exactDefinitionRuntime'
import { createDefinitionEngine, ENGINE_MODEL, type DefinitionEngine } from '../fixtures/agent-platform/definitionEngines'
import type { Harness } from '../../src/mms/harness/gateway'

// PR 4 §6 / §16 `definitionService`, through the real AgentExecutionService, orchestrator, gateway
// and run engine, on a stand-in for Pi RPC with evidence (a runtime with its own loop that earned
// `exact`). The Claude Code-like instance only asks for approval, as Claude Code and Codex do.

const PROVIDER = 'fixture'
const MODEL = ENGINE_MODEL
/** A second provider, for a fallback on another model. */
const OTHER = 'other'
const call = (name: string, args: Record<string, unknown>, id = `${name}-1`) => providerResponse([{ type: 'toolCall', id, name, arguments: args }], 'toolUse')
const say = (text: string) => providerResponse([{ type: 'text', text }], 'stop')
const mcpServer = { bearerForTurn: () => ({ url: 'http://127.0.0.1:9/mcp', token: 'fake-bearer', tokenHash: 'fake-hash' }), turnEnded: () => undefined, revokeThread: () => {} }

describe('definitions through the gateway', () => {
  let home: string
  let work: string
  let engine: RunEngine
  let orch: OrchestratorService
  let store: ThreadDataStore
  let registry: AgentDefinitionRegistry
  let resolver: AgentResolver
  let defs: DefinitionEngine
  let harness: Harness
  let settings: ReturnType<typeof getDefaultSettings>
  const profileId = 'profile-defs'
  let clock: number
  const now = () => new Date(clock).toISOString()

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-defsvc-')))
    process.env.MOUSSE_HOME = home
    work = join(home, 'work')
    mkdirSync(work)
    store = new ThreadDataStore(new ProjectManager())
    defs = await createDefinitionEngine([PROVIDER, OTHER])
    settings = getDefaultSettings()
    settings.integrations.skills.enabled = false
    clock = Date.now()
    engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })), now })
    orch = new OrchestratorService(engine, new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(), { get: () => settings } as never, defs.providerAuth)
    orch.setThreadStore(store)
    // A running Mousse MCP server: every turn gets a bearer (a definition's app tools need one).
    orch.setMcpAttachment(mcpServer)
    harness = defs.install(orch, home)
    startOrchestratorWorker(orch, engine)
    registry = new AgentDefinitionRegistry({ profileId, profileRoot: join(home, 'profile') })
    const integrations = new StaticAgentIntegrationLookup({ builtinToolIds: ['read', 'write', 'edit', 'question_ask', 'bash', 'thread_read', 'git_status', 'git_diff'] })
    const entry = (instanceId?: string) => ({ ref: { providerId: PROVIDER, modelId: MODEL, ...(instanceId ? { instanceId } : {}) }, available: true, efforts: [], speeds: [], contexts: [], capabilities: ['tools'], unavailableReasons: [] })
    resolver = new AgentResolver({ registry, integrationLookup: integrations, modelLookup: new StaticAgentModelLookup([entry(), entry(`pi:${PROVIDER}`), entry(APPROVAL_ONLY_INSTANCE), entry('stubborn'), { ...entry(`pi:${OTHER}`), ref: { providerId: OTHER, modelId: MODEL, instanceId: `pi:${OTHER}` } }] as never) })
  })

  afterEach(async () => {
    await orch.shutdown()
    orch.detachRunEngine()
    engine.store.db.close()
    harness.stop()
    await defs.close()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  function publish(runtimeKind: AgentRuntimeKind, instanceId: string, mutate: (settings: ReturnType<typeof defaultAgentSettings>) => void = () => {}) {
    const settings = defaultAgentSettings({ name: 'Reviewer', slug: `reviewer-${runtimeKind}-${instanceId.replace(/\W/g, '')}` })
    settings.primaryModel.ref = { providerId: PROVIDER, modelId: MODEL, instanceId }
    settings.tools = { mode: 'explicit', allowlist: ['read', 'write', 'question_ask'] }
    mutate(settings)
    const draft = registry.createDraft({ runtimeKind, settings, systemPrompt: 'DEFINITION_SYSTEM_PROMPT' })
    const published = registry.publish(draft.id, draft.draftHash, { integrationLookup: new StaticAgentIntegrationLookup({ builtinToolIds: ['read', 'write', 'edit', 'question_ask', 'bash', 'thread_read', 'git_status', 'git_diff'] }) })
    return { id: draft.id, revision: published.revision }
  }

  function request(resolved: ResolvedAgentDefinition, threadId: string, extra: Partial<AgentExecutionRequest> = {}): AgentExecutionRequest {
    return {
      profileId, resolved, threadId, projectPath: work, input: 'review the work', source: 'editor', starter: 'local',
      host: { workspaceRoots: [work], ...extra.host },
      context: { profileId, threadId, definitionId: resolved.definitionId, history: [], selectedFiles: [], memory: { scope: resolved.settings.memory.scope, entries: [] } },
      ...extra
    } as AgentExecutionRequest
  }

  function revisionBytes(revision: string): Map<string, string> {
    const files = new Map<string, string>()
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (path.includes(revision)) files.set(path, readFileSync(path, 'utf8'))
      }
    }
    walk(join(home, 'profile'))
    return files
  }

  it('refuses a stored Claude Code-kind definition on an instance that only asks for approval, with pointers', async () => {
    const stored = publish('claude-code', APPROVAL_ONLY_INSTANCE)
    const before = revisionBytes(stored.revision)
    const resolved = resolver.resolve({ definitionId: stored.id, revision: stored.revision })
    const thread = store.createThread('refused')
    const result = await orch.runAgentDefinition(request(resolved, thread.id))
    expect(result).toMatchObject({ status: 'failed', runtimeKind: 'claude-code', error: { code: 'SETTINGS_UNSUPPORTED' } })
    expect(result.error!.message).toMatch(/can't enforce this agent's workspace and tool limits/)
    expect(result.error!.details).toMatchObject({ code: 'policy_unenforceable', missing: ['toolControl'], pointers: ['/settings/tools/mode', '/settings/workspace/mode'] })
    // Nothing ran: no turn, no run record.
    expect(defs.turns).toEqual([])
    expect(engine.listRuns(thread.id)).toEqual([])
    expect(revisionBytes(stored.revision)).toEqual(before)
  })

  it('beats for its run while the model is quiet, so the reconciler leaves a live definition alone', async () => {
    const { Reconciler } = await import('../../src/mms/run/Reconciler')
    ;(orch as unknown as { definitionHeartbeatMs: number }).definitionHeartbeatMs = 20
    const stored = publish('mousse', `pi:${PROVIDER}`)
    const resolved = resolver.resolve({ definitionId: stored.id, revision: stored.revision })
    const thread = store.createThread('quiet model')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    defs.setNext(async () => { await gate; return say('late answer') })
    const pending = orch.runAgentDefinition(request(resolved, thread.id))
    try {
      await vi.waitFor(() => expect(defs.turns).toHaveLength(1))
      const runId = engine.listRuns(thread.id)[0]!.runId
      // 15 s of silence, a beat, then 15 s more: 30 s since the start, 15 s since the last beat.
      clock += 15_000
      await vi.waitFor(() => expect(engine.getRun(runId)?.heartbeatAt).toBe(now()))
      clock += 15_000
      new Reconciler({ store: engine.store, outbox: engine.outbox, tools: engine.tools, now }).runOnce()
      expect(engine.getRun(runId)?.status).toBe('running')
    } finally {
      release()
    }
    expect((await pending).status).toBe('completed')
  })

  it('a beat that cannot read the run leaves the turn running, and nothing reaches the service (#3768)', async () => {
    ;(orch as unknown as { definitionHeartbeatMs: number }).definitionHeartbeatMs = 20
    const stored = publish('mousse', `pi:${PROVIDER}`)
    const resolved = resolver.resolve({ definitionId: stored.id, revision: stored.revision })
    const thread = store.createThread('unreadable for a moment')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    defs.setNext(async () => { await gate; return say('late answer') })
    const uncaught: unknown[] = []
    const previous = process.listeners('uncaughtException')
    process.removeAllListeners('uncaughtException')
    process.on('uncaughtException', (error) => { uncaught.push(error) })
    const pending = orch.runAgentDefinition(request(resolved, thread.id))
    try {
      await vi.waitFor(() => expect(defs.turns).toHaveLength(1))
      const read = vi.spyOn(engine, 'getRun').mockImplementation(() => { throw new Error('disk I/O error') })
      await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1))
      read.mockRestore()
    } finally {
      release()
      process.removeAllListeners('uncaughtException')
      for (const listener of previous) process.on('uncaughtException', listener)
    }
    expect((await pending).status).toBe('completed')
    expect(uncaught).toEqual([])
  })

  it('a run that ends while its approval is pending runs nothing after the approval, and reports no answer', async () => {
    // The runtime's gate checks the run is still active after the approval, as Pi's does.
    const stored = publish('mousse', `pi:${PROVIDER}`, (settings) => { settings.approval.policy = 'always' })
    const resolved = resolver.resolve({ definitionId: stored.id, revision: stored.revision })
    const thread = store.createThread('ended during approval')
    // The approval is answered right after the run was ended elsewhere, well before any heartbeat.
    const approve: AgentRuntimeToolApprovalCallback = async (approval) => {
      const runId = engine.listRuns(thread.id)[0]!.runId
      engine.markTerminal(runId, 'interrupted', { interruptedBy: 'provider', error: 'no terminal event' })
      return { status: 'approved', digest: approval.argumentDigest }
    }
    defs.outputs.push(call('write', { path: 'after-end-in-approval.txt', content: 'x' }), say('done'))
    const result = await orch.runAgentDefinition(request(resolved, thread.id, { host: { workspaceRoots: [work], approveToolRequest: approve } }))
    expect(existsSync(join(work, 'after-end-in-approval.txt'))).toBe(false)
    expect(result.status).toBe('cancelled')
    expect(result.text).toBe('')
    expect(engine.listRuns(thread.id)[0]!.status).toBe('interrupted')
  })

  it('a Stop during a definition run also stops an ordinary turn admitted on the thread, and a Stop for one run spares the other', () => {
    const thread = store.createThread('two stops')
    const session = (orch as unknown as { getOrCreateSession(id: string): { turnAdmitted: boolean; abortRequested: boolean } }).getOrCreateSession(thread.id)
    const stops = (orch as unknown as { definitionStops: Map<string, Set<{ abort: AbortController; runIds: Set<string>; admitted: boolean }>> }).definitionStops
    const definition = { abort: new AbortController(), runIds: new Set(['run:definition']), admitted: false }
    stops.set(thread.id, new Set([definition]))
    // An ordinary turn is admitted and still starting.
    session.turnAdmitted = true
    try {
      // A Stop for the definition's record stops only the definition.
      expect(orch.abortActiveTurn(thread.id, { runId: 'run:definition' })).toBe(true)
      expect(definition.abort.signal.aborted).toBe(true)
      expect(session.abortRequested).toBe(false)
      // A thread Stop also reaches the admitted turn.
      const again = { abort: new AbortController(), runIds: new Set(['run:definition-2']), admitted: false }
      stops.set(thread.id, new Set([again]))
      expect(orch.abortActiveTurn(thread.id)).toBe(true)
      expect(again.abort.signal.aborted).toBe(true)
      expect(session.abortRequested).toBe(true)
    } finally {
      stops.delete(thread.id)
      session.turnAdmitted = false
      session.abortRequested = false
    }
  })

  it('an owned lease that another holds fails the turn as busy, and never queues it', async () => {
    const stored = publish('mousse', `pi:${PROVIDER}`)
    const resolved = resolver.resolve({ definitionId: stored.id, revision: stored.revision })
    const thread = store.createThread('busy')
    const held = tryAcquireExecutionLease(store.getThreadDir(thread.id), { source: 'test' })!
    try {
      defs.outputs.push(say('must not run'))
      const result = await orch.runAgentDefinition(request(resolved, thread.id))
      expect(result).toMatchObject({ status: 'failed' })
      expect(result.error!.message).toMatch(/running other work/)
      expect(defs.turns).toEqual([])
      expect(orch.listQueue(thread.id)).toEqual([])
    } finally {
      releaseExecutionLeaseHandle(held)
    }
  })
})
