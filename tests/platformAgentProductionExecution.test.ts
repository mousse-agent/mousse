import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { LocalMmsClient, MmsProtocolServer } from '../src/mms/protocol'
import { AGENT_DEFINITION_CAPABILITY } from '../src/shared/agentPlatform'
import { defaultAgentSettings } from '../src/shared/agents/defaults'
import type { AgentModelRef } from '../src/shared/agents/types'
import { createAgentDefinitionsClient } from '../src/renderer/services/agentDefinitionsClient'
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
    if (isAbsolute(rel) || !rel.startsWith('mousse-agent-production-') || rel.includes('..')) throw new Error('Unexpected fixture root')
    rmSync(root, { recursive: true, force: true })
  }
})

async function fixture(outputs: AssistantMessage[]) {
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const root = mkdtempSync(join(tmpdir(), 'mousse-agent-production-')); roots.push(root)
  const homeDir = join(root, 'home')
  const main = await MousseMainService.create({ homeDir, repoRoot: root, requireOwnership: false, headless: true })
  const host = main.getInstallationHost()!
  const alice = host.manager.create({ displayName: 'Alice', slug: 'alice' })
  const bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
  const services = await main.getProfileServices(alice.id)
  const captured: Context[] = []
  const provider = services.providerAuth.models.getProviders().find((entry) => services.providerAuth.models.getModels(entry.id).length > 0)!
  const model = services.providerAuth.models.getModels(provider.id)[0]
  vi.spyOn(services.providerAuth, 'has').mockReturnValue(true)
  // Its stored sign-in: the gateway catalogue lists the models of signed-in instances.
  vi.spyOn(services.providerAuth.credentials, 'listProviderIds').mockReturnValue([provider.id])
  // The profile's Mousse MCP server, as far as the gateway sees it: a definition's app tools need a bearer.
  services.orchestrator.setMcpAttachment({ bearerForTurn: () => ({ url: 'http://127.0.0.1:9/mcp', token: 'fake-bearer', tokenHash: 'fake-hash' }), turnEnded: () => undefined, revokeThread: () => {} })
  // Definition turns run on the exact stand-in for Pi RPC, the profile's `pi:<provider>` instance; the
  // model's replies are `outputs` (or `setNext`).
  let custom: ((context: Context, signal: AbortSignal) => Promise<AssistantMessage>) | undefined
  const { instanceId } = installExactDefinitionRuntime({ orchestrator: services.orchestrator, providerId: provider.id, profileHome: services.getProfileHomeDir(), captured,
    next: async (context, signal) => {
      if (custom) return custom(context, signal)
      const next = outputs.shift()
      if (!next) throw new Error('fixture provider exhausted')
      return next
    } })
  const integrations = services.settings.get().integrations
  services.settings.set({ integrations: { ...integrations, tools: { enabled: true, enabledTools: ['read', 'write', 'question_ask', 'task_create'] } } })
  const server = new MmsProtocolServer({ mms: main, ownerToken: 'fixture-owner' })
  const endpoint = await server.start()
  const clients: LocalMmsClient[] = []
  const connect = async (profile: string) => {
    const rpc = new LocalMmsClient({ homeDir, endpoint, ownerToken: 'fixture-owner', requestedCapabilities: ['profiles-v1', AGENT_DEFINITION_CAPABILITY] })
    clients.push(rpc); await rpc.connect(); await rpc.request('profiles.bind', { profile })
    return { rpc, agents: createAgentDefinitionsClient(rpc) }
  }
  return { root, homeDir, main, alice, bob, services, captured, modelRef: { instanceId, providerId: provider.id, modelId: model.id }, connect,
    setNext: (next: typeof custom) => { custom = next }, close: async () => {
    await Promise.allSettled(clients.map((client) => client.close()))
    await server.stop(); await main.stop()
  } }
}

function settings(name: string, modelRef: AgentModelRef, approval: 'inherit' | 'always' = 'inherit') {
  const value = defaultAgentSettings({ name, slug: name.toLowerCase().replaceAll(' ', '-') })
  value.primaryModel.ref = modelRef
  value.context.includeProjectInstructions = false
  value.tools = { mode: 'explicit', allowlist: ['read', 'write', 'question_ask', 'task_create'] }
  value.approval.policy = approval
  value.recovery.retryCount = 0
  return value
}

describe('native Agent Editor Try Run production host', () => {
  it('uses the durable question channel for full reviewed approval and denies oversized hidden arguments', async () => {
    const f = await fixture([
      providerResponse([{ type: 'toolCall', id: 'write-approval', name: 'write', arguments: { path: 'approved.txt', content: 'reviewed bytes' } }], 'toolUse'),
      providerResponse([{ type: 'text', text: 'approved answer' }], 'stop')
    ])
    let running: Promise<unknown> | undefined
    let unsubscribe = () => {}
    try {
      const a = await f.connect(f.alice.id)
      const questionReady = new Promise<void>((resolve) => {
        unsubscribe = a.rpc.onEvent((event) => { if (event.type === 'questions.pending') resolve() })
      })
      await a.rpc.subscribe()
      const created = await a.agents.create({ profileId: f.alice.id, settings: settings('Approval Agent', f.modelRef, 'always'), systemPrompt: 'approve exactly' })
      const request = a.agents.tryRun({ profileId: f.alice.id, id: created.id, expectedDraftHash: created.draftHash, prompt: 'approve write' })
      running = request
      await Promise.race([questionReady, request.then((result) => {
        throw new Error(`Agent run ended before requesting approval: ${JSON.stringify(result)}`)
      })])
      const { pending } = await a.rpc.request<{ pending: Array<{ requestId: string; questions: Array<{ prompt: string }> }> }>('orchestrator.pendingQuestions', {})
      expect(pending).toHaveLength(1)
      expect(pending[0].questions[0].prompt).toContain('reviewed bytes')
      expect(pending[0].questions[0].prompt).toMatch(/Digest: [a-f0-9]{64}/)
      expect(await a.rpc.request('orchestrator.answerQuestions', { requestId: pending[0].requestId, answers: { approval: 'approve' } })).toEqual({ ok: true })
      const result = await request
      expect(result.status).toBe('completed')
      expect(existsSync(join(f.services.getProfileHomeDir(), 'agent-runs', result.runId!, 'workspace', 'approved.txt'))).toBe(true)
      const oversized = 'critical-tail'.padStart(7_000, 'x')
      const direct = (f.services.platform.agentRuns as unknown as { approveOwned(root: string, request: object): Promise<{ status: string }> }).approveOwned
      const runRoot = join(f.services.getProfileHomeDir(), 'agent-runs', result.runId!)
      const denied = await direct.call(f.services.platform.agentRuns, runRoot, { runId: result.runId, threadId: result.threadId,
        toolName: 'write', canonicalToolName: 'write', arguments: { path: 'hidden.txt', content: oversized }, argumentDigest: '0'.repeat(64), classification: 'write' })
      expect(denied).toMatchObject({ status: 'denied', reason: 'This tool call is too long to show for approval in full, so it was not run. Split it into shorter steps.' })
      expect((await a.rpc.request<{ pending: unknown[] }>('orchestrator.pendingQuestions', {})).pending).toEqual([])
    } finally {
      unsubscribe()
      f.services.platform.agentRuns.beginShutdown()
      await running?.catch(() => undefined)
      await f.close()
    }
  }, 30_000)

  it('the Try Run panel sees and answers its own run’s question; another window sees none and cannot answer it (#299)', async () => {
    const f = await fixture([
      providerResponse([{ type: 'toolCall', id: 'write-approval', name: 'write', arguments: { path: 'panel.txt', content: 'panel bytes' } }], 'toolUse'),
      providerResponse([{ type: 'text', text: 'panel answer' }], 'stop')
    ])
    let running: Promise<unknown> | undefined
    let unsubscribe = () => {}
    try {
      const a = await f.connect(f.alice.id), other = await f.connect(f.alice.id)
      const questionReady = new Promise<void>((resolve) => {
        unsubscribe = a.rpc.onEvent((event) => { if (event.type === 'questions.pending') resolve() })
      })
      await a.rpc.subscribe()
      const created = await a.agents.create({ profileId: f.alice.id, settings: settings('Panel Agent', f.modelRef, 'always'), systemPrompt: 'ask first' })
      const request = a.agents.tryRun({ profileId: f.alice.id, id: created.id, expectedDraftHash: created.draftHash, prompt: 'ask in the panel' })
      running = request
      await Promise.race([questionReady, request.then((result) => {
        throw new Error(`Agent run ended before asking: ${JSON.stringify(result)}`)
      })])
      const pending = await a.agents.tryRunPending!({ profileId: f.alice.id, id: created.id })
      expect(pending.runs).toHaveLength(1)
      expect(pending.runs[0]!.threadTitle).toBe('Try Agent: Panel Agent')
      expect(pending.runs[0]!.questions).toHaveLength(1)
      expect(pending.runs[0]!.questions[0]!.questions[0]!.prompt).toContain('panel bytes')
      const requestId = pending.runs[0]!.questions[0]!.requestId
      // Another window of the same profile neither sees nor answers this run's question.
      expect(await other.agents.tryRunPending!({ profileId: f.alice.id, id: created.id })).toEqual({ runs: [] })
      expect(await other.agents.tryRunAnswer!({ profileId: f.alice.id, id: created.id, requestId, answers: { approval: 'approve' } })).toEqual({ ok: false })
      expect(await a.agents.tryRunAnswer!({ profileId: f.alice.id, id: created.id, requestId, answers: { approval: 'approve' } })).toEqual({ ok: true })
      const result = await request
      expect(result.status).toBe('completed')
      expect(existsSync(join(f.services.getProfileHomeDir(), 'agent-runs', result.runId!, 'workspace', 'panel.txt'))).toBe(true)
      expect(await a.agents.tryRunPending!({ profileId: f.alice.id, id: created.id })).toEqual({ runs: [] })
    } finally {
      unsubscribe()
      f.services.platform.agentRuns.beginShutdown()
      await running?.catch(() => undefined)
      await f.close()
    }
  }, 30_000)
})
