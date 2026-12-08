import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { validateToolArguments, type Provider } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PiBridge, type PiBridgeHandlers } from '../../src/mms/harness/pi/bridge'
import { isGuarded } from '../../src/mms/harness/pi/extension/guard'
import mousseExtension from '../../src/mms/harness/pi/extension/index'
import { GATE_REFUSALS } from '../../src/mms/harness/pi/extension/messages'
import { PI_BRIDGE_ENV, type PiGateRequest, type PiReadyRequest, type PiTurnResponse } from '../../src/mms/harness/pi/extension/protocol'

const shellExec = vi.hoisted(() => vi.fn(async (_command: string, _cwd: string, _options: { env?: NodeJS.ProcessEnv }) => ({ exitCode: 0 })))
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>()
  return { ...actual, createBashToolDefinition: (cwd: string, options: Parameters<typeof actual.createBashToolDefinition>[1]) =>
    actual.createBashToolDefinition(cwd, { ...options, operations: { exec: shellExec } }) }
})

// Mousse's extension against a fake ExtensionAPI and the engine's real bridge, in process.

type Handler = (event: Record<string, unknown>, ctx?: unknown) => unknown

function fakePi() {
  const providers: Provider[] = []
  const tools: Array<Record<string, unknown>> = []
  const handlers = new Map<string, Handler>()
  const active: string[][] = []
  const pi = {
    registerCommand: () => {},
    registerProvider: (provider: Provider) => void providers.push(provider),
    registerTool: (tool: Record<string, unknown>) => void tools.push(tool),
    setActiveTools: (names: string[]) => void active.push(names),
    on: (event: string, handler: Handler) => void handlers.set(event, handler)
  }
  return { pi, providers, tools, handlers, active }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
  shellExec.mockClear()
  delete process.env[PI_BRIDGE_ENV]
})

const TURN: PiTurnResponse = {
  attemptToken: 'attempt-1',
  sessionInstructions: 'Use Mousse tools.',
  tools: [
    { name: 'delegate_task', description: 'd', parameters: { type: 'object', properties: {} }, class: 'delegation' },
    { name: 'question_ask', description: 'a', parameters: { type: 'object', properties: {} }, class: 'read' }
  ],
  activeBuiltins: ['read', 'grep'],
  mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer' },
  catalogRevision: 1
}

async function loaded(gate: (request: PiGateRequest) => ReturnType<PiBridgeHandlers['gate']>, turn: PiTurnResponse = TURN) {
  const bridge = new PiBridge()
  await bridge.start()
  cleanups.push(() => bridge.stop())
  const ready: PiReadyRequest[] = []
  const firsts: boolean[] = []
  const registration = bridge.register({
    catalog: async (first) => {
      firsts.push(first)
      return { provider: { id: 'openrouter', builtin: true, models: [] }, catalogRevision: 1, ...(first ? { apiKey: 'stored-key' } : {}) }
    },
    ready: (request) => void ready.push(request),
    turn: async () => turn,
    gate,
    request: async () => ({ ok: true }),
    quiesce: async () => ({ ok: true }),
    fatal: () => {}
  })
  process.env[PI_BRIDGE_ENV] = JSON.stringify(registration.address)
  const fake = fakePi()
  await mousseExtension(fake.pi as never)
  return { ...fake, ready, firsts, registration }
}

describe('Mousse’s Pi extension', () => {
  it.each(process.platform === 'win32' ? [true] : [true, false])('registered Bash keeps credentials out only for a bot (%s)', async (bot) => {
    vi.stubEnv('OPENAI_API_KEY', 'provider-key')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'cloud-key')
    vi.stubEnv('GITHUB_TOKEN', 'github-key')
    vi.stubEnv('MY_SECRET', 'arbitrary-secret')
    vi.stubEnv('TMPDIR', '/activation/scratch/tmp')
    vi.stubEnv('MOUSSE_BOT_ACTIVATION', bot ? 'act-1' : '')
    const { tools } = await loaded(async () => ({ allow: true }))
    const bash = tools.find((tool) => tool.name === 'bash')! as unknown as ReturnType<typeof import('@earendil-works/pi-coding-agent').createBashToolDefinition>
    await bash.execute('call-1', { command: 'env' }, new AbortController().signal)
    const env = shellExec.mock.calls[0][2].env!
    expect(env.TMPDIR).toBe('/activation/scratch/tmp')
    for (const name of ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'MY_SECRET']) {
      if (bot) expect(env, name).not.toHaveProperty(name)
      else expect(env[name]).toBe(process.env[name])
    }
  })

  it('scrubs its bridge variable and registers every built-in provider guarded, the instance one with the stored key', async () => {
    const { providers, firsts } = await loaded(async () => ({ allow: true }))
    expect(process.env[PI_BRIDGE_ENV]).toBeUndefined()
    expect(firsts).toEqual([true])
    expect(new Set(providers.map((provider) => provider.id))).toEqual(new Set(builtinProviders().map((provider) => provider.id)))
    for (const provider of providers) expect(isGuarded(provider), provider.id).toBe(true)
    const openrouter = providers.find((provider) => provider.id === 'openrouter')!
    const resolved = await openrouter.auth.apiKey!.resolve({ ctx: { env: async () => undefined, fileExists: async () => false }, signal: new AbortController().signal })
    expect(resolved?.auth.apiKey).toBe('stored-key')
  })

  it('guards what another extension registered at session start, then reports the guarded set', async () => {
    const { handlers, ready, providers, pi } = await loaded(async () => ({ allow: true }))
    const registered = new Map(providers.map((provider) => [provider.id, provider]))
    const llama = { ...builtinProviders()[0], id: 'llama.cpp' } as Provider
    registered.set('llama.cpp', llama)
    const later: Provider[] = []
    const registry = {
      getRegisteredProviderIds: () => [...registered.keys()],
      getAll: () => [{ provider: 'llama.cpp' }],
      getRegisteredNativeProvider: (id: string) => registered.get(id),
      getProvider: (id: string) => registered.get(id)
    }
    // After bind, the extension's registrations apply at once.
    const fake = handlers.get('session_start')!
    pi.registerProvider = (provider: Provider) => {
      later.push(provider)
      registered.set(provider.id, provider)
    }
    await fake({ reason: 'startup' }, { modelRegistry: registry })
    expect(later.map((provider) => provider.id)).toEqual(['llama.cpp'])
    expect(isGuarded(later[0])).toBe(true)
    expect(ready).toHaveLength(1)
    expect(ready[0].guarded).toContain('llama.cpp')
    expect(ready[0].aws).toEqual({ maxAttempts: process.env.AWS_MAX_ATTEMPTS ?? null, retryMode: process.env.AWS_RETRY_MODE ?? null })
  })

  it('registers the turn’s tools (delegation sequential), activates exactly the turn’s set, and renders Pi’s prompt with them and its text', async () => {
    const { handlers, tools, active } = await loaded(async () => ({ allow: true }))
    // As Pi's event does: the prompt rendered from the options when read; a new process's options hold Pi's default tools.
    const systemPromptOptions = { selectedTools: ['read', 'bash', 'edit', 'write'], appendSystemPrompt: 'An addendum already set.' }
    const event = { systemPromptOptions, get systemPrompt() { return `tools: ${systemPromptOptions.selectedTools.join(', ')}\n${systemPromptOptions.appendSystemPrompt}\n<cwd>` } }
    const result = await handlers.get('before_agent_start')!(event) as { systemPrompt: string }
    expect(result.systemPrompt).toBe('tools: read, grep, delegate_task, question_ask\nAn addendum already set.\n\nUse Mousse tools.\n<cwd>')
    // Pi's own options are left as they were.
    expect(systemPromptOptions).toEqual({ selectedTools: ['read', 'bash', 'edit', 'write'], appendSystemPrompt: 'An addendum already set.' })
    // Off Windows the contained `bash` tool is registered at load, before any turn's tools.
    const shell = process.platform === 'win32' ? [] : [['bash', undefined]]
    expect(tools.map((tool) => [tool.name, tool.executionMode])).toEqual([...shell, ['delegate_task', 'sequential'], ['question_ask', undefined]])
    expect(active.at(-1)).toEqual(['read', 'grep', 'delegate_task', 'question_ask'])
  })

  it('drops a clientRequestId the model sends before Pi checks the arguments, unless the tool declares one', async () => {
    const strict = { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'], additionalProperties: false }
    const declared = { type: 'object', properties: { clientRequestId: { type: 'string' } } }
    const { handlers, tools } = await loaded(async () => ({ allow: true }), { ...TURN, tools: [
      { name: 'computer_use', description: 'c', parameters: strict, class: 'mutation' },
      { name: 'GitHub__create_issue', description: 'g', parameters: declared, class: 'mutation' }
    ] })
    await handlers.get('before_agent_start')!({ systemPrompt: '', systemPromptOptions: { selectedTools: [], appendSystemPrompt: '' } })
    const use =tools.find((tool) => tool.name === 'computer_use')! as { prepareArguments: (args: unknown) => unknown }
    // Any value, a string or not, is gone; what remains passes Pi's own check of a schema that refuses unknown fields.
    const prepared = use.prepareArguments({ tool: 'click', clientRequestId: { not: 'a string' } })
    expect(prepared).toEqual({ tool: 'click' })
    expect(validateToolArguments({ name: 'computer_use', description: '', parameters: strict } as never, { type: 'toolCall', id: 'c1', name: 'computer_use', arguments: prepared } as never)).toEqual({ tool: 'click' })
    expect(tools.find((tool) => tool.name === 'GitHub__create_issue')!.prepareArguments).toBeUndefined()
  })

  it('asks the gate for every call with the attempt token, blocks a denial, and blocks when the gate is down', async () => {
    const seen: PiGateRequest[] = []
    const { handlers, registration } = await loaded(async (request) => {
      seen.push(request)
      return request.toolName === 'read' ? { allow: true } : { allow: false, reason: GATE_REFUSALS.denied }
    })
    const gate = handlers.get('tool_call')!
    // Before any turn: default deny without asking.
    expect(await gate({ toolCallId: 'c0', toolName: 'read', input: {} })).toEqual({ block: true, reason: GATE_REFUSALS.denied })
    await handlers.get('before_agent_start')!({ systemPrompt: '', systemPromptOptions: { selectedTools: [], appendSystemPrompt: '' } })
    expect(await gate({ toolCallId: 'c1', toolName: 'read', input: { path: 'a' } })).toBeUndefined()
    expect(await gate({ toolCallId: 'c2', toolName: 'bash', input: { command: 'ls' } })).toEqual({ block: true, reason: GATE_REFUSALS.denied })
    expect(seen.map((request) => [request.attemptToken, request.toolName])).toEqual([['attempt-1', 'read'], ['attempt-1', 'bash']])
    registration.close()
    expect(await gate({ toolCallId: 'c3', toolName: 'read', input: {} })).toEqual({ block: true, reason: GATE_REFUSALS.unreachable })
  })

  it('drops subscription headers before a request (a second layer behind the wrapper)', async () => {
    const { handlers } = await loaded(async () => ({ allow: true }))
    const headers: Record<string, string | null> = { authorization: 'Bearer sk-ant-oat01-x', 'anthropic-beta': 'oauth-2025-04-20', 'x-ok': 'fine' }
    handlers.get('before_provider_headers')!({ headers })
    expect(headers).toEqual({ authorization: null, 'anthropic-beta': null, 'x-ok': 'fine' })
  })
})

describe('Mousse’s Pi extension compacts', () => {
  it('puts the thread’s tasks back after the checkpoint, asked of Mousse’s MCP server for the live turn', async () => {
    const { createServer } = await import('node:http')
    const { SessionManager } = await import('@earendil-works/pi-coding-agent')
    const calls: Array<{ name: string; turn: unknown; bearer: string | undefined }> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      req.on('end', () => {
        const { id, params } = JSON.parse(body) as { id: string; params: { name: string; arguments: Record<string, unknown> } }
        calls.push({ name: params.name, turn: params.arguments._mousse_turn, bearer: req.headers.authorization })
        const text = params.name === 'task_list' ? '[{"id":"t1","description":"Fix the parser","status":"in_progress"}]' : ''
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as import('node:net').AddressInfo).port
    const { handlers } = await loaded(async () => ({ allow: true }), { ...TURN, mcp: { url: `http://127.0.0.1:${port}/mcp`, token: 'bearer' } })
    await handlers.get('before_agent_start')!({ systemPrompt: '', systemPromptOptions: { selectedTools: [], appendSystemPrompt: '' } })

    const manager = SessionManager.inMemory('/tmp')
    manager.appendMessage({ role: 'user', content: 'Fix the parser', timestamp: Date.now() })
    const model = { id: 'm', provider: 'openrouter', api: 'openai-completions', contextWindow: 98_304, maxTokens: 4_096 }
    const ctx = {
      model,
      sessionManager: manager,
      getContextUsage: () => ({ tokens: 1_000, contextWindow: 98_304, percent: 1 }),
      modelRegistry: { complete: async () => ({ role: 'assistant', content: [{ type: 'text', text: '## Goal\nFix the parser' }], stopReason: 'stop', usage: {} }) }
    }
    const event = { type: 'session_before_compact', preparation: { tokensBefore: 1_000 }, branchEntries: manager.getBranch(), reason: 'manual', willRetry: false, signal: new AbortController().signal }
    const result = await handlers.get('session_before_compact')!(event, ctx) as { compaction: { summary: string } }
    expect(result.compaction.summary).toContain('### The thread\'s tasks (task_list)\n[{"id":"t1","description":"Fix the parser"')
    expect(calls.map((call) => call.name).sort()).toEqual(['list_subagents', 'running_list', 'task_list'])
    expect(calls.every((call) => call.turn === TURN.attemptToken && call.bearer === 'Bearer bearer')).toBe(true)
  })
})
