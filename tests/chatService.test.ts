import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { AgentChatService, chatMentions } from '../src/mms/chats/AgentChatService'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { createMmsChatResourceService } from '../src/mms/chats/resources/createMmsChatResourceService'
import { ChatStore } from '../src/mms/chats/ChatStore'
import { AgentDefinitionRegistry } from '../src/mms/agentDefinitions/AgentDefinitionRegistry'
import { AgentResolver } from '../src/mms/agentDefinitions/AgentResolver'
import { StaticAgentIntegrationLookup, StaticAgentModelLookup } from '../src/mms/agentDefinitions/lookups'
import { defaultAgentSettings } from '../src/shared/agents/defaults'
import type { AgentExecutionRequest } from '../src/shared/agents/execution'
import { AgentRegistry } from '../src/mms/agents/AgentRegistry'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { ProfileDatabase } from '../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../src/mms/run/RunEngine'
import { RunStore } from '../src/mms/run/RunStore'
import { TaskQueue } from '../src/mms/tasks/TaskQueue'
import { PtyManager } from '../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../src/shared/settings'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { registerChatMethods, validateChatParams } from '../src/mms/chats/registerMethods'
import { CHAT_CAPABILITY } from '../src/shared/chats'
import { providerResponse } from './fixtures/agent-platform/agent-runtime-policy/helpers'
import { installExactDefinitionRuntime } from './fixtures/agent-platform/exactDefinitionRuntime'
import { startOrchestratorWorker } from './run/testOrchestrator'
import { tryAcquireExecutionLease, releaseExecutionLeaseHandle } from '../src/mms/queue/ThreadExecutionLease'

const roots: string[] = []
const services: AgentChatService[] = []
const runtimes: Array<() => Promise<void>> = []
const previousHome = process.env.MOUSSE_HOME
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()))
  for (const stop of runtimes.splice(0)) await stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
})
/** A running Mousse MCP server, as far as the gateway sees it: every turn gets a bearer. */
const mcpServer = { bearerForTurn: () => ({ url: 'http://127.0.0.1:9/mcp', token: 'fake-bearer', tokenHash: 'fake-hash' }), turnEnded: () => undefined, revokeThread: () => {} }
function fixture(outputs: Array<string | AssistantMessage> = ['done'], override?: (request: AgentExecutionRequest) => Promise<any>) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-chats-')); roots.push(root)
  const profileId = randomUUID()
  const registry = new AgentDefinitionRegistry({ profileId, profileRoot: root })
  const lookup = new StaticAgentIntegrationLookup({ builtinToolIds: ['read', 'write'] })
  const models = new StaticAgentModelLookup([{ ref: { providerId: 'fixture-provider', modelId: 'fixture-model', instanceId: 'pi:fixture-provider' }, available: true,
    efforts: [], speeds: [], contexts: [], capabilities: ['tools'], unavailableReasons: [] }])
  const resolver = new AgentResolver({ registry, integrationLookup: lookup, modelLookup: models })
  const createAgent = (slug: string, publish = true) => {
    const settings = defaultAgentSettings({ name: slug.toUpperCase(), slug, purpose: `${slug} purpose` })
    settings.primaryModel.ref = { providerId: 'fixture-provider', modelId: 'fixture-model', instanceId: 'pi:fixture-provider' }
    settings.recovery.retryCount = 0
    const draft = registry.createDraft({ settings, systemPrompt: `You are ${slug}.` })
    if (publish) registry.publish(draft.id, draft.draftHash, { integrationLookup: lookup })
    return draft.id
  }
  const alice = createAgent('alice'), bob = createAgent('bob')
  const projects = new ProjectManager(root), threads = new ThreadDataStore(projects, root, { profileId })
  projects.setThreadStore(threads)
  const questions = new UserQuestionService()
  const captured: Context[] = [], requests: AgentExecutionRequest[] = []
  // Replies run as definition turns through the real orchestrator, gateway and run engine, on the
  // exact stand-in for Pi RPC.
  process.env.MOUSSE_HOME = root
  const settings = getDefaultSettings()
  settings.integrations.skills.enabled = false
  const engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: root })) })
  const orch = new OrchestratorService(engine, new AgentRegistry(), new TaskQueue(), new WorktreeManager(root), new PtyManager(), { get: () => settings } as never, {} as never)
  orch.setThreadStore(threads)
  orch.setMcpAttachment(mcpServer)
  const { harness } = installExactDefinitionRuntime({ orchestrator: orch, providerId: 'fixture-provider', profileHome: root, captured,
    outputs: outputs.map((text) => typeof text === 'string' ? providerResponse([{ type: 'text', text }], 'stop') : text) })
  startOrchestratorWorker(orch, engine)
  runtimes.push(async () => { await orch.shutdown(); orch.detachRunEngine(); engine.store.db.close(); harness.stop() })
  const options = { services: { profileId, getProfileHomeDir: () => root, projects, threads, questions,
    events: { emit: vi.fn() }, orchestrator: {
      recordAgentDefinitionMessages: vi.fn(), runAgentDefinition: async (request: AgentExecutionRequest) => {
        requests.push(request)
        return override ? override(request) : orch.runAgentDefinition(request)
      }
    } } as any, registry, resolverFor: vi.fn(() => resolver) }
  const service = new AgentChatService(options); services.push(service)
  return { root, profileId, registry, resolver, createAgent, alice, bob, projects, threads, questions, captured, requests, options, service }
}

 describe('daemon-owned agent chats', () => {
  it('stops circular agent mentions and rejects references outside group membership', async () => {
    const f = fixture(['@bob continue', '@alice again'])
    const group = await f.service.create({ kind: 'group', name: 'Loop', agentIds: [f.alice, f.bob] })
    expect(() => f.service.send({ chatId: group.id, text: '@unknown hello' })).toThrow(/not an agent in this chat/)
    expect(f.service.get(group.id).messages).toHaveLength(0)
    f.service.send({ chatId: group.id, text: '@alice begin' })
    await f.service.waitForIdle()
    expect(f.requests).toHaveLength(2)
    expect(f.service.get(group.id).run).toMatchObject({ state: 'failed', error: expect.stringContaining('loop') })
    expect(chatMentions('email alice@example.com, ask @alice and @BOB')).toEqual(['alice', 'bob'])
  })

  it('holds actual ownership after cancellation until the provider settles and releases it safely', async () => {
    let finish!: (result: any) => void
    const f = fixture([], (request) => new Promise((resolve) => { finish = resolve }))
    const chat = await f.service.create({ kind: 'direct', agentIds: [f.alice] })
    f.service.send({ chatId: chat.id, text: 'wait' })
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    const runId = f.service.get(chat.id).run!.id
    expect(() => f.service.send({ chatId: chat.id, text: 'second' })).toThrow(/response/)
    expect(() => f.service.cancel({ chatId: chat.id, runId: randomUUID() })).toThrow(/no longer current/)
    f.service.cancel({ chatId: chat.id, runId })
    expect(f.requests[0]!.signal!.aborted).toBe(true)
    expect(f.service.getActiveCount()).toBe(1)
    expect(tryAcquireExecutionLease(f.threads.getThreadDir(chat.threadId))).toBeNull()
    expect(() => f.service.assertLifecycleIdle(new Set([chat.threadId]))).toThrow(/active/)
    finish({ status: 'cancelled', text: '', history: [], usage: { elapsedMs: 0 } })
    await f.service.waitForIdle()
    expect(f.service.get(chat.id).run?.state).toBe('cancelled')
    const lease = tryAcquireExecutionLease(f.threads.getThreadDir(chat.threadId))!
    expect(lease).toBeTruthy(); releaseExecutionLeaseHandle(lease)
  })
  it('closes admission and waits for actual work on shutdown', async () => {
    const f = fixture([], async (request) => {
      await new Promise((resolve) => request.signal!.addEventListener('abort', resolve, { once: true }))
      return { status: 'cancelled', text: '', history: [], usage: { elapsedMs: 0 } }
    })
    const chat = await f.service.create({ kind: 'direct', agentIds: [f.alice] })
    f.service.send({ chatId: chat.id, text: 'wait' })
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.service.beginShutdown()
    expect(() => f.service.send({ chatId: chat.id, text: 'new' })).toThrow(/shutting down/)
    await f.service.dispose()
    expect(f.service.getActiveCount()).toBe(0)
    expect(f.service.get(chat.id).run?.state).toBe('cancelled')
  })
  it('marks abandoned durable responses interrupted on restart without replaying them', async () => {
    const f = fixture()
    const chat = await f.service.create({ kind: 'direct', agentIds: [f.alice] })
    const store = new ChatStore(f.root, f.profileId), record = store.read(chat.id)
    record.conversation.run = { id: randomUUID(), state: 'running', startedAt: new Date().toISOString() }
    store.write(record)
    const restarted = new AgentChatService(f.options); services.push(restarted)
    expect(restarted.get(chat.id).run?.state).toBe('interrupted')
    expect(f.requests).toHaveLength(0)
  })
  it('uses one existing task worktree for project agent execution and shared resources, including project instructions', async () => {
    const f = fixture(['project response'])
    const repo = join(f.root, 'repo'); mkdirSync(repo)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
    git('init'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture')
    writeFileSync(join(repo, 'tracked.txt'), 'tracked'); git('add', 'tracked.txt'); git('commit', '-m', 'fixture')
    writeFileSync(join(repo, 'AGENTS.md'), 'PROJECT CHAT AGENT RULES')
    const project = f.projects.openProject(repo)
    const group = await f.service.create({ kind: 'group', name: 'Project group', agentIds: [f.alice, f.bob], projectId: project.id })
    const binding = f.service.resourceBinding(group.id)
    expect(binding.workspaceRoot).not.toBe(repo)
    expect(existsSync(join(binding.workspaceRoot, 'tracked.txt'))).toBe(true)
    expect(readFileSync(join(binding.workspaceRoot, 'AGENTS.md'), 'utf8')).toBe('PROJECT CHAT AGENT RULES')
    f.service.send({ chatId: group.id, text: '@alice inspect' })
    await f.service.waitForIdle()
    expect(f.requests[0]!.projectPath).toBe(binding.workspaceRoot)
    expect(f.captured[0]!.systemPrompt).toContain('PROJECT CHAT AGENT RULES')
  })
  it.each(['write', 'commit', 'failed'] as const)('checkpoints project agent %s changes before another chat run or shared file edit', async (kind) => {
    let executions = 0
    const f = fixture([], async (request) => {
      const file = join(request.projectPath!, 'tracked.txt')
      writeFileSync(file, `Agent change ${++executions}`)
      if (kind === 'commit') execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-am', 'Agent authored change'], { cwd: request.projectPath, stdio: 'pipe' })
      // The binding remains readable while the admitted agent has changed HEAD.
      expect(f.service.resourceBinding(group.id).workspaceRoot).toBe(request.projectPath)
      return { status: kind === 'failed' ? 'failed' : 'completed', text: 'Changed the file', usage: { elapsedMs: 1 } }
    })
    const repo = join(f.root, 'repo'); mkdirSync(repo)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
    git('init'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture')
    writeFileSync(join(repo, 'tracked.txt'), 'Original'); git('add', 'tracked.txt'); git('commit', '-m', 'fixture')
    const project = f.projects.openProject(repo)
    const group = await f.service.create({ kind: 'group', name: 'Project group', agentIds: [f.alice], projectId: project.id })
    for (const text of ['First change', 'Second change']) {
      f.service.send({ chatId: group.id, text })
      await f.service.waitForIdle()
      expect(f.service.get(group.id).run?.state).toBe(kind === 'failed' ? 'failed' : 'completed')
      expect((await new ThreadWorkspaceManager(f.threads.getThreadDir(group.threadId)).verify()).lifecycle).toBe('ready')
    }
    const binding = f.service.resourceBinding(group.id)
    // Each run is a private snapshot; the agent's uncommitted edit stays uncommitted in the worktree.
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: binding.workspaceRoot, encoding: 'utf8' })).toBe(kind === 'commit' ? '' : ' M tracked.txt\n')
    const actions = new ThreadActionService(f.threads.getThreadDir(group.threadId)).list()
    expect(actions).toHaveLength(2)
    expect(actions.every(action => action.actor?.kind === 'agent' && action.changedPaths.some(change => change.path === 'tracked.txt') && action.state === (kind === 'failed' ? 'failed' : 'completed'))).toBe(true)
    f.options.services.platform = { browser: { listPublicSessions: () => [] } }
    const resources = createMmsChatResourceService(f.options.services, id => f.service.resourceBinding(id))
    try {
      const context = { profileId: f.profileId, groupId: group.id, clientId: 'viewer', participantId: 'self' }
      const before = await resources.fileRead(context, 'tracked.txt')
      expect(await resources.fileWrite(context, before.path, 'Human edit after agent', before.revision)).toMatchObject({ status: 'saved' })
      expect(readFileSync(join(repo, 'tracked.txt'), 'utf8')).toBe('Original')
      expect((await new ThreadWorkspaceManager(f.threads.getThreadDir(group.threadId)).verify()).lifecycle).toBe('ready')
    } finally { await resources.dispose() }
  }, 20_000)
  it('rejects tampered, cross-profile or symlinked chat storage', async () => {
    const f = fixture(), chat = await f.service.create({ kind: 'direct', agentIds: [f.alice] })
    const path = join(f.root, 'chats', `${chat.id}.json`)
    const record = JSON.parse(readFileSync(path, 'utf8')); record.profileId = 'other-profile'
    writeFileSync(path, JSON.stringify(record))
    expect(() => f.service.get(chat.id)).toThrow(/ownership/)
    const target = join(f.root, 'symlink-target.json'); writeFileSync(target, '{}')
    rmSync(path); symlinkSync(target, path)
    expect(() => f.service.get(chat.id)).toThrow(/regular file/)
  })
  it('authorizes only the exact live participant execution for shared browser access, including DMs', async () => {
    let finish!: (result: any) => void
    const f = fixture([], () => new Promise((resolve) => { finish = resolve }))
    const chat = await f.service.create({ kind: 'direct', agentIds: [f.alice] })
    f.service.send({ chatId: chat.id, text: 'browser' })
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    const request = f.requests[0]!
    const context = { profileId: f.profileId, threadId: chat.threadId, runId: request.runId,
      actor: { kind: 'agent', definitionId: f.alice, definitionRevision: request.resolved.revision }, source: 'gui' } as any
    expect(f.service.assertBrowserExecution(context)).toMatchObject({ chatId: chat.id, threadId: chat.threadId })
    expect(() => f.service.assertBrowserExecution({ ...context, profileId: 'wrong' })).toThrow(/profile/)
    expect(() => f.service.assertBrowserExecution({ ...context, runId: randomUUID() })).toThrow(/active chat agent/)
    expect(() => f.service.assertBrowserExecution({ ...context, actor: { ...context.actor, definitionId: f.bob } })).toThrow(/active chat agent/)
    // A second service over the same chats leaves the live response alone instead of refusing to start.
    const second = new AgentChatService(f.options); services.push(second)
    expect(second.get(chat.id).run?.state).toBe('running')
    finish({ status: 'completed', text: 'done', history: [], usage: { elapsedMs: 0 } })
    await f.service.waitForIdle()
    expect(() => f.service.assertBrowserExecution(context)).toThrow(/active chat agent/)
  })

  it('hydrates live tool approvals on chat reload and performs a real provider write only after exact approval', async () => {
    const f = fixture([
      providerResponse([{ type: 'toolCall', id: 'chat-write', name: 'write', arguments: { path: 'hello.txt', content: 'approved contents' } }], 'toolUse'),
      'I wrote the file'
    ])
    const draft = f.registry.get(f.alice)
    const updated = f.registry.saveDraft(f.alice, { expectedDraftHash: draft.draftHash,
      settings: { approval: { ...draft.settings.approval, policy: 'always' } } })
    f.registry.publish(f.alice, updated.draftHash)
    const group = await f.service.create({ kind: 'group', name: 'Writer', agentIds: [f.alice, f.bob] })
    const workspace = f.service.resourceBinding(group.id).workspaceRoot
    f.service.send({ chatId: group.id, text: '@alice write hello.txt' })
    await vi.waitFor(() => expect(f.service.get(group.id).pendingQuestions).toHaveLength(1))
    expect(existsSync(join(workspace, 'hello.txt'))).toBe(false)
    const pending = f.service.get(group.id).pendingQuestions![0]!
    expect(pending.questions[0]!.prompt).toContain('approved contents')
    expect(readFileSync(join(f.root, 'chats', `${group.id}.json`), 'utf8')).not.toContain('pendingQuestions')
    expect(f.questions.submitAnswers(pending.requestId, { approval: 'approve' })).toBe(true)
    await f.service.waitForIdle()
    expect(readFileSync(join(workspace, 'hello.txt'), 'utf8')).toBe('approved contents')
    expect(f.service.get(group.id).pendingQuestions).toEqual([])
    expect(f.service.get(group.id).run?.state).toBe('completed')
  })
})

describe('chat public RPC admission', () => {
  it('validates exact keys, identities, member counts, names and message bounds', () => {
    expect(() => validateChatParams('chats.create', { kind: 'group', agentIds: [randomUUID()] })).toThrow(/name/)
    expect(() => validateChatParams('chats.send', { chatId: randomUUID(), text: 'hi', participantId: 'agent' })).toThrow(/Unexpected field/)
    expect(() => validateChatParams('chats.send', { chatId: randomUUID(), text: 'hi', clientMessageId: '__proto__' })).toThrow(/idempotency/)
    expect(() => validateChatParams('chats.send', { chatId: randomUUID(), text: 'x'.repeat(256 * 1024 + 1) })).toThrow(/message/)
    expect(() => validateChatParams('chats.create', { kind: 'direct', agentIds: [randomUUID(), randomUUID()] })).toThrow(/distinct/)
    expect(() => validateChatParams('chats.create', { kind: 'direct', agentIds: [randomUUID()], projectId: randomUUID() })).toThrow(/Only groups/)
    expect(validateChatParams('chats.create', { kind: 'group', name: 'Project group', agentIds: [randomUUID()], projectId: randomUUID() })).toMatchObject({ kind: 'group', projectId: expect.any(String) })
  })
  it('binds methods to admitted profiles and capability without accepting spoofed profile or executor fields', async () => {
    const f = fixture(), domains = new DomainHandlerRegistry()
    registerChatMethods(domains, () => f.service)
    const ctx = { connection: { id: 'fixture', binding: { profileId: f.profileId, epoch: 1 }, capabilities: new Set([CHAT_CAPABILITY]) } } as any
    expect(await domains.dispatch(ctx, 'chats.snapshot', {})).toMatchObject({ agents: expect.any(Array), devices: expect.any(Array) })
    await expect(domains.dispatch(ctx, 'chats.snapshot', { profileId: 'other-profile' })).rejects.toMatchObject({ code: 'profile_mismatch' })
    await expect(domains.dispatch({ connection: { ...ctx.connection, capabilities: new Set() } } as any, 'chats.snapshot', {})).rejects.toMatchObject({ code: 'capability_required' })
    await expect(domains.dispatch(ctx, 'chats.create', { kind: 'direct', agentIds: [f.alice], cwd: '/tmp' })).rejects.toMatchObject({ code: 'unknown_field' })
  })
})
