import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { MmsWorkflowAgents } from '../src/mms/platform/MmsWorkflowAgents'
import { defaultAgentSettings } from '../src/shared/agents/defaults'
import { permissionModeFixed } from '../src/shared/permissionMode'
import { answerApproval, handleApprovalCommand, type ApprovalClient } from '../src/cli/interactive/approvals'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { ExecutionActor, ExecutionContext, ExecutionPolicyLayer, ExecutionPolicySnapshot } from '../src/shared/execution/types'
import type { StartWorkflowRequest, WorkflowBundle, WorkflowRunManifest } from '../src/shared/workflows'
import { providerResponse } from './fixtures/agent-platform/agent-runtime-policy/helpers'
import { installExactDefinitionRuntime } from './fixtures/agent-platform/exactDefinitionRuntime'

const roots: string[] = []
const previousHome = process.env.MOUSSE_HOME
afterEach(() => {
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  for (const root of roots.splice(0)) {
    const rel = relative(realpathSync(tmpdir()), realpathSync(root))
    if (isAbsolute(rel) || !rel.startsWith('mousse-workflow-agents-') || rel.includes('..')) throw new Error('Unexpected fixture root')
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function fixture() {
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const root = mkdtempSync(join(tmpdir(), 'mousse-workflow-agents-')); roots.push(root)
  const homeDir = join(root, 'home')
  const main = await MousseMainService.create({ homeDir, repoRoot: root, headless: true })
  const host = main.getInstallationHost()!
  const alice = host.manager.create({ displayName: 'Alice', slug: 'alice' })
  const bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
  const services = await main.getProfileServices(alice.id)
  await services.start()
  const captured: Context[] = []
  const outputs: AssistantMessage[] = []
  const provider = services.providerAuth.models.getProviders().find((entry) => services.providerAuth.models.getModels(entry.id).length > 0)!
  const model = services.providerAuth.models.getModels(provider.id)[0]
  const modelRef = { instanceId: `pi:${provider.id}`, providerId: provider.id, modelId: model.id }
  vi.spyOn(services.providerAuth, 'has').mockReturnValue(true)
  // Its stored sign-in: the gateway catalogue lists the models of signed-in instances.
  vi.spyOn(services.providerAuth.credentials, 'listProviderIds').mockReturnValue([provider.id])
  // Definition turns run on the exact stand-in for Pi RPC, the profile's `pi:<provider>` instance; the
  // model's replies are `outputs` (or `setNext`).
  let custom: ((context: Context, signal: AbortSignal) => Promise<AssistantMessage>) | undefined
  const { harness } = installExactDefinitionRuntime({ orchestrator: services.orchestrator, providerId: provider.id, profileHome: services.getProfileHomeDir(), captured,
    next: async (context, signal) => {
      if (custom) return custom(context, signal)
      const next = outputs.shift()
      if (!next) throw new Error('fixture provider exhausted')
      return next
    } })
  const integrations = services.settings.get().integrations
  services.settings.set({
    provider: { instanceId: modelRef.instanceId, llmProvider: modelRef.providerId, model: modelRef.modelId },
    integrations: { ...integrations, tools: { enabled: true, enabledTools: ['read', 'write', 'question_ask', 'task_create'] } }
  })
  const thread = services.threads.createThread('Workflow agent fixture')
  let manifestOverride: WorkflowRunManifest | undefined
  const agents = new MmsWorkflowAgents(services, async (context) => {
    if (manifestOverride) return manifestOverride
    return (await services.platform.workflowRuns.runtime.get(context.runId!, { profileId: context.profileId })).manifest
  })
  services.platform.workflowRuns.configureAdapters({ agent: agents.agent })
  return {
    root, main, alice, bob, services, captured, outputs, modelRef, thread, agents, harness,
    setNext: (next: typeof custom) => { custom = next },
    setManifest: (manifest: WorkflowRunManifest | undefined) => { manifestOverride = manifest },
    close: async () => { agents.dispose(); await main.stop() }
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

function agentSettings(name: string, modelRef: { instanceId: string; providerId: string; modelId: string }, allowlist = ['read', 'write']) {
  const value = defaultAgentSettings({ name, slug: name.toLowerCase().replaceAll(' ', '-') + '-' + randomUUID().slice(0, 8) })
  value.primaryModel.ref = modelRef
  value.context.includeProjectInstructions = false
  value.context.includeCurrentThread = false
  value.context.selectedFiles = []
  value.context.attachmentPolicy = 'none'
  value.context.sources = []
  value.tools = { mode: 'explicit', allowlist }
  value.approval.policy = 'inherit'
  value.recovery.retryCount = 0
  value.memory.scope = 'thread'
  return value
}

function workflowBundle(node: WorkflowBundle['manifest']['nodes'][number]): WorkflowBundle {
  return {
    assets: [],
    manifest: {
      schemaVersion: 1,
      id: randomUUID(),
      name: 'Agent adapter fixture',
      slug: 'agent-adapter-' + randomUUID().slice(0, 8),
      entryNodeId: 'start',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object', additionalProperties: true },
      permissions: { capabilities: ['model.invoke'] },
      nodes: [
        { id: 'start', type: 'start', version: 1, config: {} },
        node,
        { id: 'end', type: 'end', version: 1, config: {}, inputs: { result: { ref: 'node', nodeId: node.id, pointer: '' } } }
      ],
      edges: [
        { from: 'start', port: 'next', to: node.id },
        { from: node.id, port: 'success', to: 'end' }
      ]
    }
  }
}

function publishWorkflow(f: Fixture, node: WorkflowBundle['manifest']['nodes'][number]) {
  const saved = f.services.platform.workflowDefinitions.saveDraft({ bundle: workflowBundle(node) })
  return f.services.platform.workflowDefinitions.publish({
    definitionId: saved.definitionId,
    expectedDraftSemanticHash: saved.semanticHash,
    expectedHeadRevisionId: null
  })
}

function startRequest(f: Fixture, record: ReturnType<typeof publishWorkflow>, extra: Partial<StartWorkflowRequest> = {}): StartWorkflowRequest {
  return {
    profileId: f.alice.id,
    threadId: f.thread.id,
    requestId: randomUUID(),
    definitionId: record.definitionId,
    revisionId: record.head!.revisionId,
    actor: { kind: 'workflow', definitionId: record.definitionId, definitionRevision: record.semanticHash },
    source: 'gui',
    starter: 'local',
    input: {},
    installationPolicy: {
      allowedTools: ['workflow.node', 'workflow.agent'],
      allowedCapabilities: ['model.invoke'],
      allowedEffects: ['pure', 'read', 'write', 'external', 'unknown']
    },
    ...extra
  }
}

function policyOf(f: Fixture, extra: ExecutionPolicyLayer = {}): ExecutionPolicySnapshot {
  return f.services.platform.workflowRuns.policy.snapshot(f.alice.id, {
    allowedTools: ['workflow.node', 'workflow.agent', 'read', 'write'],
    allowedCapabilities: ['model.invoke', 'human.input'],
    allowedEffects: ['pure', 'read', 'write', 'external', 'unknown'],
    ...extra
  })
}

function runningManifest(f: Fixture, request: StartWorkflowRequest, policy: ExecutionPolicySnapshot, runId = randomUUID()): WorkflowRunManifest {
  const actor: ExecutionActor = request.actor
  return {
    schemaVersion: 1,
    runId,
    requestId: request.requestId,
    profileId: request.profileId,
    threadId: request.threadId,
    projectId: request.projectId,
    definitionId: request.definitionId!,
    revisionId: request.revisionId!,
    semanticHash: request.revisionId!,
    slug: 'agent-adapter-fixture',
    policySnapshotId: policy.id,
    cancellationId: randomUUID(),
    actor,
    source: request.source,
    starter: request.starter,
    state: 'running',
    journalSeq: 1,
    limits: {},
    budgets: { elapsedMs: 0, toolCalls: 0, tokens: 0, cost: 0, artifactBytes: 0, maxElapsedMs: 30 * 60_000, maxToolCalls: 100, maxArtifactBytes: 50 * 1024 * 1024 },
    depth: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
}

function contextOf(manifest: WorkflowRunManifest): ExecutionContext {
  return {
    profileId: manifest.profileId,
    projectId: manifest.projectId,
    threadId: manifest.threadId,
    turnId: manifest.runId,
    runId: manifest.runId,
    actor: manifest.actor,
    source: manifest.source,
    policySnapshotId: manifest.policySnapshotId,
    cancellationId: manifest.cancellationId
  }
}

async function waitState(f: Fixture, runId: string, expected: string) {
  let snapshot = await f.services.platform.workflowRuns.runtime.get(runId, { profileId: f.alice.id })
  await vi.waitFor(async () => {
    snapshot = await f.services.platform.workflowRuns.runtime.get(runId, { profileId: f.alice.id })
    if (snapshot.manifest.state === 'failed' && expected !== 'failed') throw new Error(snapshot.manifest.terminalError ?? 'failed')
    expect(snapshot.manifest.state).toBe(expected)
  }, { timeout: 15_000, interval: 25 })
  return snapshot
}

describe('production workflow Agent/Instruction adapter', () => {
  it('pins a user agent revision and ignores later draft/head mutation', async () => {
    const f = await fixture()
    try {
      f.outputs.push(providerResponse([{ type: 'text', text: '{"summary":"user-ok"}' }], 'stop'))
      const created = f.services.platform.agentDefinitions.createDraft({
        settings: agentSettings('Pinned Workflow Agent', f.modelRef),
        systemPrompt: 'PINNED_SYSTEM'
      })
      const published = f.services.platform.agentDefinitions.publish(created.id, created.draftHash)
      const record = publishWorkflow(f, {
        id: 'agent',
        type: 'agent',
        version: 1,
        config: {
          agent: { kind: 'user', definitionId: created.id },
          instructions: 'Return { summary: "user-ok" }',
          outputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] }
        }
      })
      const request = startRequest(f, record)
      const prepared = await f.agents.prepare(request, record)
      expect(prepared.bindings.pins[0]).toMatchObject({
        kind: 'user', definitionId: created.id, revision: published.revision, runtimeKind: 'mousse'
      })
      expect(prepared.installationPolicy.allowedTools).toEqual(expect.arrayContaining(['workflow.agent', 'read', 'write']))
      f.services.platform.agentDefinitions.saveDraft(created.id, {
        expectedDraftHash: created.draftHash,
        settings: agentSettings('Pinned Workflow Agent', f.modelRef),
        systemPrompt: 'CHANGED_DRAFT'
      })
      const changed = f.services.platform.agentDefinitions.get(created.id)
      f.services.platform.agentDefinitions.publish(created.id, changed.draftHash)
      const started = await f.services.platform.workflowRuns.start({
        profileId: f.alice.id, definitionId: record.definitionId, requestId: request.requestId!, input: {}, threadId: f.thread.id
      }, { source: 'gui', connectionId: 'owned-window' })
      const snapshot = await waitState(f, started.manifest.runId, 'succeeded')
      expect(snapshot.result).toEqual({ summary: 'user-ok' })
      expect(JSON.stringify(f.captured[0])).toContain('PINNED_SYSTEM')
      expect(JSON.stringify(f.captured[0])).not.toContain('CHANGED_DRAFT')
    } finally { await f.close() }
  }, 30_000)

  /** Starts a workflow with one agent of its own, from the command line, in the fixture's empty thread; new threads start in Full. */
  const startInEmptyThread = async (f: Fixture) => {
    f.services.settings.set({ permissions: { ...f.services.settings.get().permissions, defaultMode: 'full' } })
    f.outputs.push(providerResponse([{ type: 'text', text: '{"summary":"ok"}' }], 'stop'))
    const created = f.services.platform.agentDefinitions.createDraft({ settings: agentSettings('Own Rules', f.modelRef), systemPrompt: 'OWN' })
    f.services.platform.agentDefinitions.publish(created.id, created.draftHash)
    const record = publishWorkflow(f, { id: 'agent', type: 'agent', version: 1, config: { agent: { kind: 'user', definitionId: created.id }, instructions: 'Return a summary' } })
    return f.services.platform.workflowRuns.start({
      profileId: f.alice.id, definitionId: record.definitionId, requestId: randomUUID(), input: {}, threadId: f.thread.id
    }, { source: 'cli', connectionId: 'cli', starter: 'local' })
  }

  it('fixes the mode of an empty thread it is started in, and runs in that', async () => {
    const f = await fixture()
    try {
      expect(permissionModeFixed(f.services.threads.getThread(f.thread.id)!)).toBe(false)
      const started = await startInEmptyThread(f)
      const target = f.services.threads.getThread(f.thread.id)!
      expect(permissionModeFixed(target)).toBe(true)
      expect([started.manifest.permissionMode, target.permissionMode]).toEqual(['full', 'full'])
      await waitState(f, started.manifest.runId, 'succeeded')
    } finally { await f.close() }
  }, 30_000)

  it('saves the thread of an agent with its own definition in the mode its turn runs in', async () => {
    const f = await fixture()
    try {
      await waitState(f, (await startInEmptyThread(f)).manifest.runId, 'succeeded')
      const own = f.services.threads.listAllThreads().find((thread) => thread.name.startsWith('Workflow agent ') && thread.id !== f.thread.id)!
      const run = f.services.runEngine.listRuns(own.id).at(-1)!
      expect(own.permissionMode).toBe(f.services.runEngine.bindingForRun(run.runId)!.policy.permissionMode)
    } finally { await f.close() }
  }, 30_000)

  it('a workflow in an Ask thread asks there before its agent writes a file, however long, and the CLI answers it (#338)', async () => {
    const f = await fixture()
    try {
      const { orchestrator, questions, threads } = f.services
      threads.updateThreadMeta(f.thread.id, { permissionMode: 'ask' })
      const write = (path: string) => providerResponse([{ type: 'toolCall', id: randomUUID(), name: 'write', arguments: { path, content: 'Written.\n'.repeat(1000) } }], 'toolUse')
      f.outputs.push(write('refused.md'), write('allowed.md'), providerResponse([{ type: 'text', text: 'Done' }], 'stop'))
      const written = () => readdirSync(f.services.getProfileHomeDir(), { recursive: true }).map(String).filter((path) => path.endsWith('.md')).map((path) => path.split('/').at(-1))
      const record = publishWorkflow(f, { id: 'agent', type: 'agent', version: 1, config: { agent: { kind: 'main' }, instructions: 'Write the notes.' } })
      await orchestrator.send(await f.services.platform.workflowChat.prepare(f.thread.id, { content: `/${record.compiled.slug}`, requestId: randomUUID() }, 'gui', 'local'), false, { threadId: f.thread.id, source: 'gui' })
      const [{ runId }] = await f.services.platform.workflowRuns.runtime.list({ profileId: f.alice.id })
      /** The next question on the thread, or none once the run ended without one. */
      const asked = () => vi.waitFor(async () => {
        const [card] = questions.listShownForThread(f.thread.id)
        if (!card) expect((await f.services.platform.workflowRuns.runtime.get(runId, { profileId: f.alice.id })).manifest.state).toMatch(/succeeded|failed/)
        return card
      }, { timeout: 10_000, interval: 25 })

      const first = await asked()
      expect({ asked: first?.questions[0]!.prompt, written: written() }).toEqual({ asked: 'Allow the agent to write this file?\nrefused.md', written: [] })
      const cli: ApprovalClient = { request: (method, params) => dispatchMethod({ mms: f.services } as unknown as HandlerContext, method as never, params) as never }
      // Only a person answers it, an answer to another question is none, and a looser thread does not loosen the run that already started.
      expect(questions.settle(first!.requestId, { approval: 'approve' }, { kind: 'agent', threadId: f.thread.id } as never)).toMatchObject({ ok: false, reason: 'person_only' })
      await expect(cli.request('orchestrator.answerQuestions', { requestId: first!.requestId, answers: { permission: 'approve' } })).rejects.toThrow('Pick Allow this action or Reject')
      threads.updateThreadMeta(f.thread.id, { permissionMode: 'full' })
      expect(await handleApprovalCommand('/deny', cli, f.thread.id)).toBe('Answered: reject')

      const second = await asked()
      expect({ asked: second?.questions[0]!.prompt, written: written() }).toEqual({ asked: 'Allow the agent to write this file?\nallowed.md', written: [] })
      expect(JSON.stringify(f.captured.at(-1))).toContain('The user rejected this write call')
      expect(await answerApproval(cli, second!.requestId, 'approve')).toEqual({ ok: true })
      expect(await asked()).toBeUndefined()
      expect((await f.services.platform.workflowRuns.runtime.get(runId, { profileId: f.alice.id })).manifest.state).toBe('succeeded')
      expect(written()).toEqual(['allowed.md'])
    } finally { await f.close() }
  }, 30_000)

  it('denies forged or isolated execution context and a foreign profile', async () => {
    const f = await fixture()
    try {
      const record = publishWorkflow(f, { id: 'instruction', type: 'instruction', version: 1, config: { text: 'Stay isolated.' } })
      const request = startRequest(f, record)
      await f.agents.prepare(request, record)
      const policy = policyOf(f)
      const manifest = runningManifest(f, request, policy)
      f.setManifest(manifest)
      const context = contextOf(manifest)
      const invoke = {
        policy, agent: { kind: 'main' as const }, instructions: 'Stay isolated.', input: {}, signal: new AbortController().signal, idempotencyKey: randomUUID()
      }
      await expect(f.agents.agent.invoke({ ...invoke, context: { ...context, threadId: randomUUID() } })).rejects.toMatchObject({ code: 'thread_unavailable' })
      await expect(f.agents.agent.invoke({ ...invoke, context: { ...context, turnId: randomUUID() } })).rejects.toMatchObject({ code: 'profile_mismatch' })
      await expect(f.agents.agent.invoke({ ...invoke, context: { ...context, profileId: f.bob.id } })).rejects.toMatchObject({ code: 'profile_mismatch' })
      f.setManifest({ ...manifest, state: 'waiting-approval' })
      await expect(f.agents.agent.invoke({ ...invoke, context })).rejects.toMatchObject({ code: 'capability_denied' })
      expect(f.captured).toEqual([])
    } finally { await f.close() }
  }, 30_000)

  it('cancels an in-flight native call without inventing success', async () => {
    const f = await fixture()
    try {
      f.setNext((_context, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(providerResponse([], 'aborted')), { once: true })))
      const record = publishWorkflow(f, { id: 'instruction', type: 'instruction', version: 1, config: { text: 'Wait.' } })
      const request = startRequest(f, record)
      await f.agents.prepare(request, record)
      const policy = policyOf(f)
      const manifest = runningManifest(f, request, policy)
      f.setManifest(manifest)
      const controller = new AbortController()
      const pending = f.agents.agent.invoke({
        context: contextOf(manifest), policy, agent: { kind: 'main' }, instructions: 'Wait.', input: {}, signal: controller.signal, idempotencyKey: randomUUID()
      })
      await vi.waitFor(() => expect(f.captured.length).toBe(1), { timeout: 8_000, interval: 15 })
      controller.abort()
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    } finally { await f.close() }
  }, 30_000)

  it('replays a duplicate invocation and treats unknown-effect as non-replayable', async () => {
    const f = await fixture()
    try {
      f.outputs.push(providerResponse([{ type: 'text', text: '{"summary":"once"}' }], 'stop', 6, 0.01))
      const record = publishWorkflow(f, { id: 'instruction', type: 'instruction', version: 1, config: { text: 'Do it once.' } })
      const request = startRequest(f, record)
      await f.agents.prepare(request, record)
      const policy = policyOf(f)
      const manifest = runningManifest(f, request, policy)
      f.setManifest(manifest)
      const invoke = {
        context: contextOf(manifest), policy, agent: { kind: 'main' as const }, instructions: 'Do it once.', input: { n: 1 },
        signal: new AbortController().signal, idempotencyKey: randomUUID()
      }
      const first = await f.agents.agent.invoke(invoke)
      expect(first.output).toEqual({ summary: 'once' })
      expect(first.tokens).toBe(6)
      const second = await f.agents.agent.invoke(invoke)
      expect(second).toEqual(first)
      expect(f.captured).toHaveLength(1)

      const crashKey = randomUUID()
      vi.spyOn(f.services.orchestrator, 'runAgentDefinition').mockRejectedValueOnce(new Error('crash after dispatch'))
      await expect(f.agents.agent.invoke({ ...invoke, idempotencyKey: crashKey })).rejects.toThrow(/crash after dispatch/)
      const providerCalls = f.captured.length
      await expect(f.agents.agent.invoke({ ...invoke, idempotencyKey: crashKey })).rejects.toMatchObject({ code: 'unknown_effect' })
      expect(f.captured).toHaveLength(providerCalls)
    } finally { await f.close() }
  }, 30_000)

  it('narrows advertised tools to the inherited workflow policy', async () => {
    const f = await fixture()
    try {
      f.outputs.push(providerResponse([{ type: 'text', text: '{"summary":"read-only"}' }], 'stop'))
      const created = f.services.platform.agentDefinitions.createDraft({
        settings: agentSettings('Policy Agent', f.modelRef, ['read', 'write']),
        systemPrompt: 'Use only granted tools.'
      })
      f.services.platform.agentDefinitions.publish(created.id, created.draftHash)
      const record = publishWorkflow(f, {
        id: 'agent',
        type: 'agent',
        version: 1,
        config: { agent: { kind: 'user', definitionId: created.id }, instructions: 'Summarize without writing.' }
      })
      const request = startRequest(f, record)
      await f.agents.prepare(request, record)
      const policy = policyOf(f, {
        allowedTools: ['workflow.node', 'workflow.agent', 'read'],
        allowedEffects: ['pure', 'read'],
        allowedCapabilities: ['model.invoke']
      })
      const manifest = runningManifest(f, request, policy)
      f.setManifest(manifest)
      const result = await f.agents.agent.invoke({
        context: contextOf(manifest), policy, agent: { kind: 'user', definitionId: created.id },
        instructions: 'Summarize without writing.', input: {}, signal: new AbortController().signal, idempotencyKey: randomUUID()
      })
      expect(result.output).toEqual({ summary: 'read-only' })
      const names = f.captured[0]!.tools!.map((tool) => tool.name)
      expect(names).toContain('read')
      expect(names).not.toContain('write')
    } finally { await f.close() }
  }, 30_000)
})
