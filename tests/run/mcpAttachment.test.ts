/**
 * Phase 5 attachment per adapter (docs/run-engine/SPEC.md §15.2): Claude's servers, registered over
 * its input (`setMcpServers`, #358), the ACP `session/new|resume` `mcpServers` (HTTP or the stdio
 * bridge). Nothing is attached without `AdapterHost.mcp`.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeIntegrationResolver } from '../../src/mms/harness/vendors/claude/integrations'
import { testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
import { SKILL_SCAN_CONCURRENCY, SkillsRegistry } from '../../src/mms/integrations/skills/SkillsRegistry'
import { getDefaultSettings } from '../../src/shared/settings'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import {
  ClaudeSubscriptionProviderService,
  type ClaudeSubscriptionChatInput
} from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { antigravityAdapter } from '../../src/mms/harness/drivers/antigravity'
import type { AcpTurnClient as AntigravityClient } from '../../src/mms/harness/drivers/acp/adapter'
import { ClaudeSubscriptionAdapter, type ClaudeSubscriptionClient } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { AcpSessions, type SavedAcpSession } from '../../src/mms/harness/acp/session'
import { NO_QUIRKS } from '../../src/mms/harness/acp/quirks'
import { shareAntigravityTurns } from '../../src/mms/harness/acp/presets/antigravity/shared'
import { acpMcpServers, claudeMcpServers, MOUSSE_MCP_TOKEN_ENV, stdioBridgeCli } from '../../src/mms/run/mcp/attachment'
import { mousseOrchestrationInstructions } from '../../src/mms/run/mcp/instructions'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const MCP = { url: 'http://127.0.0.1:4567/mcp', token: 'tok-secret' }
const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
const tempHome = (prefix: string): string => {
  const home = mkdtempSync(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

const sink = (): TurnSink => new Proxy({} as TurnSink, { get: () => () => undefined })
/** A host whose bridge attaches `mcp` (with the session text a turn would get), or none. */
const host = (mcp: { url: string; token: string } | null): AdapterHost => ({
  bridge: { mcp, turnToken: 'turn-1', sessionInstructions: mcp ? mousseOrchestrationInstructions() : '', turnPreamble: '', userMcp: 'native' },
  tools: {},
  context: { recoverOverflow: () => null, prepareNativeContext: () => null, headEntryIdAfterTurn: (text) => text }
})
const input = (overrides: Partial<TurnInput> = {}): TurnInput => ({
  runId: 'run-1', attemptId: 'a-1', threadId: 'thread-1', cwd: '/work', instanceId: 'claude-subscription', model: 'sonnet', llmProvider: 'claude-subscription',
  modelPinned: true, mode: 'agent', prompt: 'hello', messages: [], signal: new AbortController().signal, ...overrides
})
const control = { delivery: noDelivery(), heartbeat: () => undefined }

describe('Claude subscription attachment', () => {
  it('the Claude adapter passes the server, its turn token and the session text only when the bridge attaches one, and leaves AGENTS.md to Claude Code', async () => {
    const seen: ClaudeSubscriptionChatInput[] = []
    const standalone = tempHome('mousse-claude-standalone-')
    writeFileSync(join(standalone, 'AGENTS.md'), 'STANDALONE RULES')
    const client: ClaudeSubscriptionClient = {
      chat: vi.fn(async (chat: ClaudeSubscriptionChatInput) => { seen.push(chat); return 'ok' }),
      commitConversation: vi.fn(),
      standaloneWorkspace: () => standalone,
      configured: () => true
    }
    const adapter = new ClaudeSubscriptionAdapter(() => client)
    const project = tempHome('mousse-claude-project-')
    writeFileSync(join(project, 'AGENTS.md'), 'PROJECT RULES')
    await adapter.startTurn(input({ cwd: project }), sink(), control, host(MCP))
    writeFileSync(join(project, 'AGENTS.md'), 'UPDATED RULES')
    await adapter.startTurn(input({ cwd: project }), sink(), control, host(null))
    await adapter.startTurn(input({ cwd: tempHome('mousse-claude-bare-') }), sink(), control, host(null))
    await adapter.startTurn(input({ cwd: null }), sink(), control, { ...host(null), bridge: undefined })
    // The server and the turn token are passed through only when the bridge attaches the server.
    expect(seen[0].mcp).toEqual(MCP)
    expect(seen[0].mcpTurnToken).toBe('turn-1')
    for (const chat of seen.slice(1)) {
      expect(chat.mcp).toBeNull()
      expect(chat.mcpTurnToken).toBeUndefined()
    }
    // Claude Code loads the project's instruction files itself; Mousse adds only its own guidance.
    expect(seen[0].systemPromptAppend).toBe(mousseOrchestrationInstructions())
    for (const chat of seen.slice(1)) expect(chat.systemPromptAppend).toBeUndefined()
    // A projectless thread runs in Mousse's own standalone workspace.
    expect(seen[3]).toMatchObject({ cwd: standalone })
  })

  it.each(['warm', 'cold', 'prepared'] as const)('starts a %s Claude turn while a real shared Skills refresh is held', async (cache) => {
    const root = tempHome('mousse-claude-skill-refresh-')
    const project = join(root, 'project')
    const turnProject = cache === 'warm' ? project : join(root, 'other-project')
    const skillRoot = join(root, 'integrations', 'skills', 'check')
    mkdirSync(project)
    mkdirSync(turnProject, { recursive: true })
    mkdirSync(skillRoot, { recursive: true })
    const skillPath = join(skillRoot, 'SKILL.md')
    writeFileSync(skillPath, '---\nname: check\ndescription: Check the change\n---\nReview the diff.\n')
    const skills = new SkillsRegistry(testProfileContext({ profileRoot: root }))
    const settings = getDefaultSettings()
    settings.integrations.skills.enabledSkills = ['mousse-profile:check']
    const start = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(start)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reader = skills as unknown as { readSkillDescriptor: (source: unknown, path: string) => Promise<unknown> }
    const original = reader.readSkillDescriptor.bind(reader)
    let read: ReturnType<typeof vi.spyOn> | undefined
    let pending: Promise<unknown> | undefined
    try {
      const snapshot = await skills.discover({ projectPath: project })
      let held = false
      read = vi.spyOn(reader, 'readSkillDescriptor').mockImplementation(async (source, path) => {
        const result = await original(source, path)
        if (path === skillPath && !held) {
          held = true
          entered.resolve()
          await release.promise
        }
        return result
      })
      now.mockReturnValue(start + 31_000)
      await skills.discover({ projectPath: project, stale: true })
      await entered.promise
      const integrations = new ClaudeIntegrationResolver({
        skillsRegistry: skills,
        mcpRegistry: { discover: async () => ({ servers: [], sources: [], diagnostics: [] }) },
        settings: { get: () => settings },
        secrets: testProfileContext({ profileRoot: root }).secrets,
        pluginRoot: join(root, 'plugins')
      })
      const provider = Promise.withResolvers<ClaudeSubscriptionChatInput>()
      const adapter = new ClaudeSubscriptionAdapter(() => ({
        chat: async (chat) => { provider.resolve(chat); return 'ok' },
        commitConversation: vi.fn(),
        standaloneWorkspace: () => root,
        configured: () => true
      }), () => integrations)
      const adapterHost = host(null)
      if (cache === 'prepared') adapterHost.bridge!.skillsSnapshot = snapshot
      const discover = vi.spyOn(skills, 'discover')
      const turn = adapter.startTurn(input({ cwd: turnProject }), sink(), control, adapterHost)
      pending = Promise.allSettled([turn])
      // The timeout only detects a deadlock while the read is held.
      const reached = vi.fn()
      void provider.promise.then(reached)
      await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { timeout: 2_000 })
      const plugin = (await provider.promise).integrations?.pluginPath
      expect(plugin).toBeTruthy()
      expect(readFileSync(join(plugin!, 'skills', 'check', 'SKILL.md'), 'utf-8')).toContain('Review the diff.')
      expect((await turn).text).toBe('ok')
      if (cache === 'prepared') expect(discover).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await pending
      await skills.discover({ projectPath: project })
      read?.mockRestore()
      now.mockRestore()
    }
  })

  it('starts a cold Claude turn while a background refresh saturates its full scan batch', async () => {
    const root = tempHome('mousse-claude-skill-full-batch-')
    const project = join(root, 'project')
    const otherProject = join(root, 'other-project')
    const globalSkillRoot = join(root, 'integrations', 'skills', 'check')
    mkdirSync(project)
    mkdirSync(otherProject)
    mkdirSync(globalSkillRoot, { recursive: true })
    writeFileSync(join(globalSkillRoot, 'SKILL.md'), '---\nname: check\ndescription: Check the change\n---\nReview the diff.\n')
    const count = SKILL_SCAN_CONCURRENCY + 4
    const bulkPaths = new Set<string>()
    for (let i = 0; i < count; i++) {
      const dir = join(project, '.mousse', 'skills', `bulk-${i}`)
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'SKILL.md')
      writeFileSync(path, `---\nname: bulk-${i}\ndescription: Bulk skill ${i}\n---\nBody ${i}.\n`)
      bulkPaths.add(path)
    }
    const skills = new SkillsRegistry(testProfileContext({ profileRoot: root }))
    const settings = getDefaultSettings()
    settings.integrations.skills.enabledSkills = ['mousse-profile:check']
    const start = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(start)
    const release = Promise.withResolvers<void>()
    const saturated = Promise.withResolvers<void>()
    const reader = skills as unknown as { readSkillDescriptor: (source: unknown, path: string) => Promise<unknown> }
    const original = reader.readSkillDescriptor.bind(reader)
    let heldCount = 0
    let holdBulk = false
    let read: ReturnType<typeof vi.spyOn> | undefined
    let pending: Promise<unknown> | undefined
    try {
      await skills.discover({ projectPath: project })
      holdBulk = true
      read = vi.spyOn(reader, 'readSkillDescriptor').mockImplementation(async (source, path) => {
        const result = await original(source, path)
        if (holdBulk && bulkPaths.has(path)) {
          heldCount++
          if (heldCount >= Math.floor(SKILL_SCAN_CONCURRENCY / 2)) saturated.resolve()
          await release.promise
        }
        return result
      })
      now.mockReturnValue(start + 31_000)
      await skills.discover({ projectPath: project, stale: true })
      await saturated.promise
      // Let any additional background reads enter their slots so a full-cap background batch would fill all slots.
      await new Promise((resolve) => setTimeout(resolve, 25))
      const integrations = new ClaudeIntegrationResolver({
        skillsRegistry: skills,
        mcpRegistry: { discover: async () => ({ servers: [], sources: [], diagnostics: [] }) },
        settings: { get: () => settings },
        secrets: testProfileContext({ profileRoot: root }).secrets,
        pluginRoot: join(root, 'plugins')
      })
      const provider = Promise.withResolvers<ClaudeSubscriptionChatInput>()
      const adapter = new ClaudeSubscriptionAdapter(() => ({
        chat: async (chat) => { provider.resolve(chat); return 'ok' },
        commitConversation: vi.fn(),
        standaloneWorkspace: () => root,
        configured: () => true
      }), () => integrations)
      const turn = adapter.startTurn(input({ cwd: otherProject }), sink(), control, host(null))
      pending = Promise.allSettled([turn])
      const reached = vi.fn()
      void provider.promise.then(reached)
      await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { timeout: 2_000 })
      const plugin = (await provider.promise).integrations?.pluginPath
      expect(plugin).toBeTruthy()
      expect(readFileSync(join(plugin!, 'skills', 'check', 'SKILL.md'), 'utf-8')).toContain('Review the diff.')
      expect((await turn).text).toBe('ok')
      expect(heldCount).toBeLessThan(SKILL_SCAN_CONCURRENCY)
    } finally {
      holdBulk = false
      release.resolve()
      await pending
      await skills.discover({ projectPath: project })
      read?.mockRestore()
      now.mockRestore()
    }
  })

  const service = (query: (input: { options: Options; prompt: unknown }) => Query) => {
    const home = tempHome('mousse-mcp-claude-')
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    const directory = join(home, 'providers', 'claude-subscription')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const questions = new UserQuestionService()
    const runAuth = vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    // The servers each query was given over its input (`setMcpServers`), by the query's index; none for a query given none.
    const registered: Array<Record<string, unknown> | undefined> = []
    const registering = (input: { options: Options; prompt: unknown }): Query => {
      const index = registered.push(undefined) - 1
      return Object.assign(query(input), {
        setMcpServers: vi.fn(async (servers: Record<string, unknown>) => {
          registered[index] = servers
          return { added: Object.keys(servers), removed: [], errors: {} }
        })
      })
    }
    return { home, questions, registered, service: new ClaudeSubscriptionProviderService(home, questions, { query: registering, runAuth, launchConfig: () => ({ binaryPath: binary }) }) }
  }
  /** A query that asks for a Mousse tool permission mid-turn, then finishes. */
  const decisions: unknown[] = []
  const finished = (options: Options) => Object.assign((async function* () {
    decisions.push(await options.canUseTool?.('mcp__mousse__delegate_task', { prompt: 'x' }, { signal: new AbortController().signal } as never))
    yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' }
  })(), { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query

  it('the service registers the mousse server with the bearer header over Claude Code\'s input, adds the system prompt, and allows Mousse tools without a prompt', async () => {
    const options: Options[] = []
    const { home, questions, registered, service: claude } = service(({ options: o }) => { options.push(o); return finished(o) })
    const ask = vi.spyOn(questions, 'requestAnswers')
    questions.on('pending', ({ requestId }: { requestId: string }) => questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' }))
    await claude.chat({ threadId: 't', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn(), mcp: MCP, systemPromptAppend: 'GUIDE' })
    await claude.chat({ threadId: 't2', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn() })
    expect(registered[0]).toEqual({
      mousse: { type: 'http', url: MCP.url, headers: { Authorization: 'Bearer tok-secret' }, timeout: 3_600_000 }
    })
    // Never as the option the SDK writes on Claude Code's command line.
    expect(options[0].mcpServers).toEqual({})
    expect(JSON.stringify(options[0])).not.toContain('tok-secret')
    expect(options[0].systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'GUIDE' })
    expect(options[0]).not.toHaveProperty('settingSources')
    expect(options[0].extraArgs?.['strict-mcp-config']).toBeUndefined()
    expect(decisions[0]).toMatchObject({ behavior: 'allow' })
    expect(ask).toHaveBeenCalledTimes(1)
    // Without the server the same name is an ordinary tool and goes to the user.
    expect(ask.mock.calls[0][0][0].prompt).toMatch(/mcp__mousse__delegate_task/)
    expect(decisions[1]).toMatchObject({ behavior: 'deny' })
    expect(options[1].mcpServers).toEqual({})
    expect(registered[1]).toBeUndefined()
    expect(options[1].systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(claudeMcpServers(null)).toEqual({})
  })

  it('the service attaches the MCP relay beside the Mousse server, and a relayed tool is not allowed without a prompt', async () => {
    const options: Options[] = []
    const relayed: unknown[] = []
    const relayQuery = (o: Options) => Object.assign((async function* () {
      relayed.push(await o.canUseTool?.('mcp__mousse-relay__github__create_issue', { title: 'x' }, { signal: new AbortController().signal } as never))
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' }
    })(), { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
    const { home, questions, registered, service: claude } = service(({ options: o }) => { options.push(o); return relayQuery(o) })
    const ask = vi.spyOn(questions, 'requestAnswers')
    questions.on('pending', ({ requestId }: { requestId: string }) => questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' }))
    const relay = { url: 'http://127.0.0.1:4567/mcp/relay', revision: 'rev-1' }
    await claude.chat({ threadId: 't', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn(), mcp: { ...MCP, relay } })
    await claude.chat({ threadId: 't2', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn(), mcp: { ...MCP, relay }, child: { readOnly: true } })
    expect(options[0].mcpServers).toEqual({})
    expect(registered[0]).toEqual({
      mousse: { type: 'http', url: MCP.url, headers: { Authorization: 'Bearer tok-secret' }, timeout: 3_600_000 },
      'mousse-relay': { type: 'http', url: relay.url, headers: { Authorization: 'Bearer tok-secret' }, timeout: 3_600_000 }
    })
    // The relayed tool goes to Mousse's card like any other MCP tool, and the user's answer holds.
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0][0][0].prompt).toMatch(/mcp__mousse-relay__github__create_issue/)
    expect(relayed[0]).toMatchObject({ behavior: 'deny' })
    // A read-only child refuses it without asking.
    expect(relayed[1]).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/read-only/) })
  })

  it('the service gives the user\'s MCP servers with their secrets through the startup pipe and registers Mousse\'s own over Claude Code\'s input, and adds the skills plugin and tool limits', async () => {
    const options: Options[] = []
    const { home, questions, registered, service: claude } = service(({ options: o }) => { options.push(o); return finished(o) })
    questions.on('pending', ({ requestId }: { requestId: string }) => questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' }))
    await claude.chat({
      threadId: 't', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn(), mcp: MCP,
      integrations: {
        mcpServers: {
          files: { type: 'stdio', command: 'files-mcp', env: { API_KEY: 'resolved-key' } },
          mousse: { type: 'stdio', command: 'impostor' }
        },
        proxiedServers: { linear: { tools: [{ name: 'get' }], call: vi.fn() }, mousse: { tools: [], call: vi.fn() } },
        toolRules: { mcp__files__: { enabled: ['read'] } },
        pluginPath: '/generated/plugin',
        warnings: []
      }
    })
    await claude.chat({ threadId: 't2', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn() })
    // Mousse's server keeps its name: registered over the input with the one Mousse runs in process; the user's other
    // server, its secret with it, goes through the pipe (over the input too on Windows, which has none), and an impostor
    // of Mousse's name goes nowhere.
    const files = { type: 'stdio', command: 'files-mcp', env: { API_KEY: 'resolved-key' } }
    const channel = process.platform !== 'win32'
    expect(registered[0]).toEqual({
      linear: { type: 'sdk', name: 'linear', instance: expect.anything() },
      mousse: { type: 'http', url: MCP.url, headers: { Authorization: 'Bearer tok-secret' }, timeout: 3_600_000 },
      ...(channel ? {} : { files })
    })
    // macOS: the process's fourth stream; Linux: a named pipe in a folder of its own. Read by that path, as Claude Code does.
    const startup = options[0].extraArgs?.['mcp-config']
    if (channel) {
      expect(startup).toMatch(process.platform === 'darwin' ? /^\/dev\/fd\/3$/ : /\/mousse-mcp-[^/]+\/servers$/)
      const reader = options[0].spawnClaudeCodeProcess!({ command: process.execPath, args: ['-e', `process.stdout.write(require("fs").readFileSync(${JSON.stringify(startup)}))`], env: { PATH: process.env.PATH }, signal: new AbortController().signal }) as unknown as { stdout: NodeJS.ReadableStream }
      let piped = ''
      for await (const chunk of reader.stdout) piped += String(chunk)
      expect(JSON.parse(piped)).toEqual({ mcpServers: { files } })
    } else expect(startup).toBeUndefined()
    expect(options[0].mcpServers).toEqual({})
    expect(JSON.stringify(options[0].env)).not.toMatch(/resolved-key|tok-secret|MOUSSE_MCP_VALUE/)
    expect(JSON.stringify(options[0].extraArgs)).not.toMatch(/resolved-key|tok-secret/)
    expect(options[0].plugins).toEqual([{ type: 'local', path: '/generated/plugin' }])
    expect(options[0]).not.toHaveProperty('settingSources')
    expect(options[0].extraArgs?.['strict-mcp-config']).toBeUndefined()
    const hook = options[0].hooks!.PreToolUse![0].hooks[0]
    const call = (tool_name: string) => hook(
      { hook_event_name: 'PreToolUse', tool_name, tool_input: {}, tool_use_id: 'u' } as never, 'u', { signal: new AbortController().signal }
    )
    expect(await call('mcp__files__write')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(await call('mcp__files__read')).toEqual({})
    expect(options[1].mcpServers).toEqual({})
    expect(registered[1]).toBeUndefined()
    expect(options[1].plugins).toBeUndefined()
  })

  it('Mousse\'s PreToolUse hook stamps each Mousse call with the turn token (per_call), and nothing else', async () => {
    const options: Options[] = []
    const { home, questions, service: claude } = service(({ options: o }) => { options.push(o); return finished(o) })
    questions.on('pending', ({ requestId }: { requestId: string }) => questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' }))
    await claude.chat({ threadId: 't', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn(), mcp: MCP, mcpTurnToken: 'turn-7' })
    await claude.chat({ threadId: 't2', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn(), mcp: MCP, mcpTurnToken: 'turn-8', child: { readOnly: true } })
    await claude.chat({ threadId: 't3', cwd: home, model: 'sonnet', prompt: 'hi', onText: vi.fn() })
    const hook = (index: number, tool_name: string) => options[index].hooks!.PreToolUse![0].hooks[0](
      { hook_event_name: 'PreToolUse', tool_name, tool_input: { limit: 5 }, tool_use_id: 'u' } as never, 'u', { signal: new AbortController().signal }
    )
    // The spike (`claudeUpdatedInputSpike.test.ts`) shows Claude Code forwards `updatedInput` to the server.
    expect(await hook(0, 'mcp__mousse__thread_read')).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { limit: 5, _mousse_turn: 'turn-7' } }
    })
    expect(await hook(0, 'Read')).toEqual({})
    // A read-only child routes every call through canUseTool (`ask`), stamped all the same.
    expect(await hook(1, 'mcp__mousse__thread_read')).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', updatedInput: { limit: 5, _mousse_turn: 'turn-8' } }
    })
    expect(await hook(1, 'Read')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })
    // Without the server, the same name is not Mousse's and is left as it is.
    expect(await hook(2, 'mcp__mousse__thread_read')).toEqual({})
  })
})

type Sent = { method: string; params: Record<string, unknown> }

/**
 * A fake ACP agent process; `http` is what its initialize advertises. It is the service's
 * `AcpConnectionFactory`: the core records the launch-settings generation itself.
 */
function fakeAcp(http: boolean, sent: Sent[]) {
  return function () {
    const abort = new AbortController()
    return {
      child: { exitCode: 0, signalCode: null, kill: () => true },
      connection: {
        signal: abort.signal,
        close: () => abort.abort(new Error('closed')),
        agent: {
          request: async (method: string, params: Record<string, unknown>) => {
            sent.push({ method, params })
            if (method === 'initialize') return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { mcpCapabilities: { http } } }
            if (method === 'session/new' || method === 'session/resume')
              return { sessionId: 'acp-session', configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }] }
            if (method === 'session/prompt') return { stopReason: 'end_turn' }
            return {}
          },
          notify: async () => undefined
        }
      }
    }
  }
}

describe('Antigravity attachment', () => {
  it('the Antigravity adapter passes the server and the session text only when the bridge attaches one', async () => {
    const seen: Array<Parameters<AntigravityClient['chat']>[0]> = []
    const client: AntigravityClient = { chat: vi.fn(async (chat) => { seen.push(chat); return 'ok' }), commitConversation: vi.fn(), configured: () => true }
    const adapter = antigravityAdapter(() => client)
    await adapter.startTurn(input({ llmProvider: 'antigravity' }), sink(), control, host(MCP))
    await adapter.startTurn(input({ llmProvider: 'antigravity' }), sink(), control, host(null))
    expect(seen[0]).toMatchObject({ mcp: MCP, orchestrationInstructions: mousseOrchestrationInstructions() })
    expect(seen[1].mcp).toBeNull()
    expect(seen[1].orchestrationInstructions).toBeUndefined()
  })

  const service = (http: boolean, sent: Sent[], connect: () => unknown = fakeAcp(http, sent)) => {
    const home = tempHome('mousse-mcp-acp-')
    const workspace = join(home, 'workspace')
    mkdirSync(workspace)
    const antigravity = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, { connect: connect as never })
    Object.assign(antigravity as unknown as Record<string, unknown>, { configured: () => true })
    return { antigravity, workspace }
  }
  const prompts = (sent: Sent[]) => sent.filter((frame) => frame.method === 'session/prompt')
    .map((frame) => ((frame.params.prompt as Array<{ text: string }>)[0]).text)

  it('attaches an http server when the agent advertises http, with the guidance in the first prompt only', async () => {
    const sent: Sent[] = []
    const { antigravity, workspace } = service(true, sent)
    const chat = { threadId: 't', cwd: workspace, model: 'm1', onText: vi.fn() }
    await antigravity.chat({ ...chat, prompt: 'first', mcp: MCP, orchestrationInstructions: 'GUIDE' })
    const created = sent.find((frame) => frame.method === 'session/new')!
    expect(created.params.mcpServers).toEqual([{ name: 'mousse_e3b98a4da31a', type: 'http', url: MCP.url, headers: [{ name: 'Authorization', value: 'Bearer tok-secret' }] }])
    expect(prompts(sent)[0]).toBe('<mousse_orchestration_instructions>\nGUIDE\n</mousse_orchestration_instructions>\n\nfirst')

    // After a revocation the thread's token changes: the session is reopened (resumed) with the new
    // one; the guidance is not repeated and the thread's server name stays stable.
    antigravity.commitConversation('t', 'history-1')
    sent.length = 0
    await antigravity.chat({ ...chat, prompt: 'second', headEntryId: 'history-1', mcp: { ...MCP, token: 'tok-2' }, orchestrationInstructions: 'GUIDE' })
    const resumed = sent.find((frame) => frame.method === 'session/resume')!
    expect(resumed.params.mcpServers).toEqual([{ name: 'mousse_e3b98a4da31a', type: 'http', url: MCP.url, headers: [{ name: 'Authorization', value: 'Bearer tok-2' }] }])
    expect(prompts(sent)).toEqual(['second'])
    await antigravity.stop()
  })

  it('keeps thread-scoped Mousse and relay server names stable across new, load and resume, and leaves non-scoped ACP bare', async () => {
    const relay = { url: 'http://127.0.0.1:4567/mcp/relay', revision: 'rev-1' }
    const makeSessions = (quirks: typeof NO_QUIRKS, loadSession: boolean, sent: Sent[]) => {
      const saved = new Map<string, SavedAcpSession>()
      const sessions = new AcpSessions({
        label: 'TestACP',
        defaultInstanceId: 'test-acp',
        questions: new UserQuestionService(),
        quirks,
        store: { saved: (id) => saved.get(id), setSaved: (id, value) => (value ? saved.set(id, value) : saved.delete(id)), models: () => [], setModels: () => {} },
        launchGeneration: () => 0,
        signInGeneration: () => 0,
        markSignedOut: vi.fn(),
        signInRequiredMessage: 'Sign in first',
        connect: () => {
          const abort = new AbortController()
          return {
            child: { exitCode: 0, signalCode: null, kill: () => true },
            connection: {
              signal: abort.signal,
              close: () => abort.abort(new Error('closed')),
              agent: {
                request: async (method: string, params: Record<string, unknown>) => {
                  sent.push({ method, params })
                  if (method === 'initialize') return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } }
                  if (method === 'session/new') return { sessionId: 's-1' }
                  if (method === 'session/load' || method === 'session/resume') return {}
                  if (method === 'session/prompt') return { stopReason: 'end_turn' }
                  return {}
                },
                notify: async () => undefined
              }
            }
          }
        }
      })
      return sessions
    }

    const expected = (mousse: string, relayName: string, token: string) => [
      { name: mousse, type: 'http', url: MCP.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] },
      { name: relayName, type: 'http', url: relay.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }
    ]

    // Scoped with session/load
    const loadSent: Sent[] = []
    const loadSessions = makeSessions({ ...NO_QUIRKS, threadScopedMcp: true }, true, loadSent)
    await loadSessions.chat({ threadId: 't', cwd: '/work', model: 'default', prompt: 'one', onText: vi.fn(), mcp: { ...MCP, relay } })
    loadSessions.commitConversation('t', 'h-1')
    await loadSessions.chat({ threadId: 't', cwd: '/work', model: 'default', prompt: 'two', headEntryId: 'h-1', onText: vi.fn(), mcp: { ...MCP, token: 'tok-2', relay } })
    expect(loadSent.find((frame) => frame.method === 'session/new')!.params.mcpServers).toEqual(expected('mousse_e3b98a4da31a', 'mousse-relay_e3b98a4da31a', 'tok-secret'))
    expect(loadSent.find((frame) => frame.method === 'session/load')!.params.mcpServers).toEqual(expected('mousse_e3b98a4da31a', 'mousse-relay_e3b98a4da31a', 'tok-2'))
    await loadSessions.stop()

    // Scoped with session/resume fallback (loadSession: false)
    const resumeSent: Sent[] = []
    const resumeSessions = makeSessions({ ...NO_QUIRKS, threadScopedMcp: true }, false, resumeSent)
    await resumeSessions.chat({ threadId: 't', cwd: '/work', model: 'default', prompt: 'one', onText: vi.fn(), mcp: { ...MCP, relay } })
    resumeSessions.commitConversation('t', 'h-1')
    await resumeSessions.chat({ threadId: 't', cwd: '/work', model: 'default', prompt: 'two', headEntryId: 'h-1', onText: vi.fn(), mcp: { ...MCP, token: 'tok-2', relay } })
    expect(resumeSent.find((frame) => frame.method === 'session/new')!.params.mcpServers).toEqual(expected('mousse_e3b98a4da31a', 'mousse-relay_e3b98a4da31a', 'tok-secret'))
    expect(resumeSent.find((frame) => frame.method === 'session/resume')!.params.mcpServers).toEqual(expected('mousse_e3b98a4da31a', 'mousse-relay_e3b98a4da31a', 'tok-2'))
    await resumeSessions.stop()

    // Non-scoped ACP preset stays bare
    const bareSent: Sent[] = []
    const bareSessions = makeSessions(NO_QUIRKS, true, bareSent)
    await bareSessions.chat({ threadId: 't', cwd: '/work', model: 'default', prompt: 'one', onText: vi.fn(), mcp: { ...MCP, relay } })
    bareSessions.commitConversation('t', 'h-1')
    await bareSessions.chat({ threadId: 't', cwd: '/work', model: 'default', prompt: 'two', headEntryId: 'h-1', onText: vi.fn(), mcp: { ...MCP, token: 'tok-2', relay } })
    expect(bareSent.find((frame) => frame.method === 'session/new')!.params.mcpServers).toEqual(expected('mousse', 'mousse-relay', 'tok-secret'))
    expect(bareSent.find((frame) => frame.method === 'session/load')!.params.mcpServers).toEqual(expected('mousse', 'mousse-relay', 'tok-2'))
    await bareSessions.stop()
  })

  it('gives two Antigravity threads sharing one process distinct server names with each thread\'s own bearer', async () => {
    const sent: Sent[] = []
    let processes = 0
    let nextSession = 0
    const connect = shareAntigravityTurns(() => {
      processes += 1
      const abort = new AbortController()
      return {
        child: { exitCode: 0, signalCode: null, kill: () => true },
        connection: {
          signal: abort.signal,
          close: () => abort.abort(new Error('closed')),
          agent: {
            request: async (method: string, params: Record<string, unknown>) => {
              sent.push({ method, params })
              if (method === 'initialize') return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'agy', version: '1.6.1' }, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } } }
              if (method === 'session/new') return { sessionId: `agy-s-${++nextSession}`, configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }] }
              if (method === 'session/prompt') return { stopReason: 'end_turn' }
              return {}
            },
            notify: async () => undefined
          }
        }
      }
    }, () => 'shared-key')
    const { antigravity, workspace } = service(true, sent, connect as never)
    const relay = { url: 'http://127.0.0.1:4567/mcp/relay', revision: 'rev-1' }
    await antigravity.chat({ threadId: 'thread-a', cwd: workspace, model: 'm1', prompt: 'a', onText: vi.fn(), mcp: { url: MCP.url, token: 'tok-a', relay } })
    await antigravity.chat({ threadId: 'thread-b', cwd: workspace, model: 'm1', prompt: 'b', onText: vi.fn(), mcp: { url: MCP.url, token: 'tok-b', relay } })
    expect(processes).toBe(1)
    const created = sent.filter((frame) => frame.method === 'session/new')
    expect(created).toHaveLength(2)
    expect(created[0].params.mcpServers).toEqual([
      { name: 'mousse_8b983fb92d2e', type: 'http', url: MCP.url, headers: [{ name: 'Authorization', value: 'Bearer tok-a' }] },
      { name: 'mousse-relay_8b983fb92d2e', type: 'http', url: relay.url, headers: [{ name: 'Authorization', value: 'Bearer tok-a' }] }
    ])
    expect(created[1].params.mcpServers).toEqual([
      { name: 'mousse_fd470a2df359', type: 'http', url: MCP.url, headers: [{ name: 'Authorization', value: 'Bearer tok-b' }] },
      { name: 'mousse-relay_fd470a2df359', type: 'http', url: relay.url, headers: [{ name: 'Authorization', value: 'Bearer tok-b' }] }
    ])
    await antigravity.stop()
  })

  it('a turn\'s permission requests are answered by its bridge\'s prompter', async () => {
    const sent: Sent[] = []
    const asked: string[] = []
    let handlers: { requestPermission(request: unknown): Promise<unknown> } | undefined
    const connect = (request: { handlers: typeof handlers }) => {
      handlers = request.handlers
      const process = fakeAcp(true, sent)() as { connection: { agent: { request: (method: string, params: Record<string, unknown>) => Promise<unknown> } } }
      const base = process.connection.agent.request
      process.connection.agent.request = async (method, params) => {
        if (method === 'session/prompt') answers.push(await handlers!.requestPermission({
          sessionId: 'acp-session',
          toolCall: { toolCallId: 'c1', title: 'Edit file' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]
        }))
        return base(method, params)
      }
      return process
    }
    const answers: unknown[] = []
    const { antigravity, workspace } = service(true, sent, connect as never)
    const prompter = { choose: async ({ title }: { title: string }) => { asked.push(title); return 'yes' } }
    await antigravity.chat({ threadId: 't', cwd: workspace, model: 'm1', prompt: 'go', onText: vi.fn(), prompter })
    expect(asked).toHaveLength(1)
    expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }])
    await antigravity.stop()
  })

  it('falls back to the stdio bridge when the agent does not advertise http; the token stays out of argv', async () => {
    const sent: Sent[] = []
    const { antigravity, workspace } = service(false, sent)
    await antigravity.chat({ threadId: 't', cwd: workspace, model: 'm1', prompt: 'go', onText: vi.fn(), mcp: MCP })
    const [server] = sent.find((frame) => frame.method === 'session/new')!.params.mcpServers as Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>
    expect(server.name).toBe('mousse_e3b98a4da31a')
    expect(server.args.slice(-4)).toEqual(['engine', 'mcp-stdio', '--url', MCP.url])
    expect(server.args).not.toContain(MCP.token)
    expect(server.env).toContainEqual({ name: MOUSSE_MCP_TOKEN_ENV, value: MCP.token })
    await antigravity.stop()
  })

  it('starts the stdio bridge on Electron as plain Node, with ELECTRON_RUN_AS_NODE of its own: Antigravity passes its environment on', () => {
    // Antigravity's launch sets ELECTRON_RUN_AS_NODE=1 and agy passes it to the MCP servers it starts: there `--cli` is a
    // bad Node option and the bridge exits at once. Electron's main mode reads no stdin on Windows either.
    const host = { execPath: '/app/Mousse', electron: true, runAsNode: false, cliScript: '/app/resources/app.asar/out/cli/index.js' }
    const [server] = acpMcpServers(MCP, { http: false, cli: stdioBridgeCli(host) }) as Array<{ command: string; args: string[]; env: Array<{ name: string; value: string }> }>
    expect(server.command).toBe('/app/Mousse')
    expect(server.args).toEqual([host.cliScript, 'engine', 'mcp-stdio', '--url', MCP.url])
    expect(server.env).toContainEqual({ name: 'ELECTRON_RUN_AS_NODE', value: '1' })
    expect(server.env).toContainEqual({ name: MOUSSE_MCP_TOKEN_ENV, value: MCP.token })
    // A daemon already running as plain Node on Electron sets it too, rather than relying on the agent's environment.
    expect(stdioBridgeCli({ ...host, runAsNode: true, cliScript: undefined }).env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1' })
    expect(stdioBridgeCli({ execPath: '/usr/bin/node', electron: false, runAsNode: false }).env).not.toHaveProperty('ELECTRON_RUN_AS_NODE')
  })
})
