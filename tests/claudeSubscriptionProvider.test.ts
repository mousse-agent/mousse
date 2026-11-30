import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_AUTH_STATUS_TTL_MS, ClaudeSubscriptionProviderService, claudeModelOptions } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { claudeAccountSubject } from '../src/mms/harness/vendors/claude/accountSubject'
import { ONE_SHOT_SPARE_SYSTEM } from '../src/mms/harness/vendors/claude/oneShotSpare'
const nodeExecutable = process.execPath
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { ProfileDatabase } from '../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../src/mms/run/EffectOutbox'
import { RunEngine } from '../src/mms/run/RunEngine'
import { RunStore } from '../src/mms/run/RunStore'
import { readUsageLimit } from '../src/mms/orchestrator/providerErrors'
import { AppError } from '../src/shared/errors'
import { providerFailureText } from '../src/shared/harness/types'
import { parseModelCatalog, type ModelCatalog } from '../src/shared/modelCatalog'
import { EMPTY_PREFS, modelsWithPrefs } from '../src/mms/harness/catalog'

/** No catalog models: a test that checks older models passes its own made-up catalog. */
const NO_CATALOG: ModelCatalog = { format: 1, revision: 0, models: [] }

const homes: string[] = []
beforeEach(() => {
  // The user's own Claude settings (which may forbid bypassing permissions) must not reach a test.
  const claudeHome = mkdtempSync(join(tmpdir(), 'claude-config-test-'))
  homes.push(claudeHome)
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})
function fixture(
  query: (input: { options: Options; prompt: unknown }) => Query,
  loggedIn = true,
  usageLimitHoldMs?: number,
  models: unknown[] = [{ id: 'sonnet', label: 'Sonnet' }],
  dependencies: Partial<NonNullable<ConstructorParameters<typeof ClaudeSubscriptionProviderService>[2]>> = {}
) {
  const home = mkdtempSync(join(tmpdir(), 'claude-subscription-test-'))
  homes.push(home)
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  const directory = join(home, 'providers', 'claude-subscription')
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'settings.json'),
    JSON.stringify({
      loginPolicy: 'cli',
      binaryPath: binary,
      models
    })
  )
  const questions = new UserQuestionService()
  const runAuth = vi.fn(async () => JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }))
  let launch: { binaryPath?: string; args?: string[]; env?: Record<string, string> } = { binaryPath: binary }
  const openService = () => new ClaudeSubscriptionProviderService(home, questions, { query, runAuth, live: false, usageLimitHoldMs, launchConfig: () => launch, modelCatalog: () => NO_CATALOG, ...dependencies })
  return {
    home,
    binary,
    service: openService(),
    openService,
    settingsPath: join(directory, 'settings.json'),
    questions,
    runAuth,
    setLaunch: (next: { args?: string[]; env?: Record<string, string> }) => { launch = { binaryPath: binary, ...next } },
    settings: () => JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8'))
  }
}
/** A single request on `claude:cli`, as the runner sends it (`ClaudeSubscriptionProviderService.oneShotTransport`). */
async function oneShot(
  service: ClaudeSubscriptionProviderService,
  spec: { model: string; effort?: string; task?: 'title' | 'branch_name' | 'pull_request'; namingOrigin?: 'send' | 'new_thread' | 'regenerate'; system: string; prompt: string; onActivity: () => void },
  signal: AbortSignal,
  events: Partial<{ text(chunk: string): void; tool(what: string): void; launching(executable: string): void; sending(): void }> = {}
): Promise<{ text: string }> {
  const { system, prompt, onActivity, ...rest } = spec
  return { text: await service.oneShotTransport(rest).send({ model: spec.model, system, prompt }, { activity: onActivity, text: () => {}, tool: () => {}, launching: () => {}, sending: () => {}, ...events }, signal) }
}

/** Settings `env` variables that change what runs when Claude Code starts; a one-shot never copies them. */
const LOADER_VARIABLES: Record<string, string> = {
  NODE_OPTIONS: '--require=/tmp/evil.js',
  NODE_PATH: '/tmp/evil-modules',
  PATH: '/tmp/evil-bin',
  LD_PRELOAD: '/tmp/evil.so',
  DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
  PYTHONPATH: '/tmp/evil-python',
  ELECTRON_RUN_AS_NODE: '1'
}
function fakeQuery(events: unknown[] = []) {
  const generator = (async function* () {
    for (const event of events) yield event
  })()
  return Object.assign(generator, {
    close: vi.fn(),
    interrupt: vi.fn(async () => {}),
    // A turn's MCP servers go over Claude Code's input (#358).
    setMcpServers: vi.fn(async (servers: Record<string, unknown>) => ({ added: Object.keys(servers), removed: [], errors: {} })),
    supportedModels: vi.fn(async () => [
      { value: 'sonnet', displayName: 'Sonnet', description: 'model' }
    ])
  }) as unknown as Query
}
const result = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'hello',
  session_id: 'vendor-session'
}
const chatInput = (cwd: string, permissionMode: 'ask' | 'accept_edits' | 'auto' | 'full' = 'full') => ({
  threadId: 'thread',
  cwd,
  model: 'sonnet',
  prompt: 'hello',
  permissionMode,
  onText: vi.fn()
})

function managedDropIn() {
  const folder = join(process.env.CLAUDE_CONFIG_DIR!, 'policy')
  const dropIns = join(folder, 'managed-settings.d')
  mkdirSync(dropIns, { recursive: true })
  return {
    accountSubject: (env: NodeJS.ProcessEnv) => claudeAccountSubject(env, { managedFiles: [join(folder, 'managed-settings.json')] }),
    saveKey: (key: string) => writeFileSync(join(dropIns, '10-credentials.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: key } }))
  }
}

describe('Claude Subscription native provider', () => {
  it('hands over a legacy session transcript when managed credentials rotate during turn settings', async () => {
    const { accountSubject, saveKey } = managedDropIn()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const history = 'transcript from the legacy session'
    const query = vi.fn(({ options }: { options: Options; prompt: unknown }) => fakeQuery([
      { ...result, session_id: options.resume ?? 'replacement-session' }
    ]))
    const f = fixture(query, true, undefined, undefined, {
      accountSubject,
      turnSettings: async () => {
        entered.resolve()
        await release.promise
        return {}
      }
    })
    saveKey('original-fixture-key')
    writeFileSync(f.settingsPath, JSON.stringify({
      ...f.settings(),
      sessions: { thread: { sessionId: 'vendor-session', cwd: f.home, historyKey: createHash('sha256').update(history).digest('hex') } }
    }))
    const service = f.openService()
    try {
      const send = service.chat({ ...chatInput(f.home), history })
      void send.catch(() => undefined)
      await entered.promise
      saveKey('replacement-fixture-key')
      release.resolve()

      await send
      expect(query.mock.calls[0][0].options.resume).toBeUndefined()
      const { prompt } = query.mock.calls[0][0]
      const transcript: unknown[] = []
      for await (const message of prompt as AsyncIterable<unknown>) transcript.push(message)
      expect(JSON.stringify(transcript)).toContain(history)
      expect(f.settings().sessions.thread).toMatchObject({
        sessionId: 'replacement-session',
        credentialIdentity: expect.any(String)
      })
      service.commitConversation('thread', history)
      await service.chat({ ...chatInput(f.home), history })
      expect(query.mock.calls[1][0].options.resume).toBe('replacement-session')
    } finally {
      release.resolve()
      await service.stop()
    }
  })

  it('exposes a subscription choice separate from Anthropic API keys', async () => {
    const { service } = fixture(() => fakeQuery())
    expect(service.loginOption()).toMatchObject({
      id: 'claude-subscription',
      label: 'Claude Subscription',
      authType: 'oauth'
    })
    await service.status()
    expect(service.llmProvider()?.models[0].id).toBe('sonnet')
  })
  it('discovers vendor models without sending a prompt or allowing tools', async () => {
    let captured: { options: Options; prompt: unknown } | undefined
    const q = fakeQuery()
    const { service, home } = fixture((input) => {
      captured = input
      return q
    })
    await service.refreshModels(home)
    expect(typeof (captured!.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]).toBe(
      'function'
    )
    expect(captured!.options.tools).toEqual([])
    expect(q.supportedModels).toHaveBeenCalledOnce()
    expect(q.close).toHaveBeenCalledOnce()
    expect(service.llmProvider()?.models).toEqual([
      { id: 'sonnet', label: 'Sonnet', efforts: undefined }
    ])
  })
  it('names Claude models with their version and drops a duplicate default', () => {
    const models = [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Use the default model (currently Opus 5.5) · $4/$20 per Mtok' },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest for quick answers' },
      { value: 'custom', displayName: 'Custom', description: 'model' }
    ]
    expect(claudeModelOptions(models).map((model) => [model.id, model.label])).toEqual([
      ['opus', 'Opus 5.5'],
      ['haiku', 'Haiku 4.5'],
      ['custom', 'Custom']
    ])
    expect(claudeModelOptions([{ ...models[0], resolvedModel: 'claude-sonnet-5-5' }])[0].label).toBe('Opus 5.5')
  })
  it('refuses a signed-out terminal without starting a turn', async () => {
    const query = vi.fn(() => fakeQuery([result]))
    const { service, home } = fixture(query, false)
    await expect(service.chat(chatInput(home))).rejects.toThrow(/claude auth login/)
    expect(query).not.toHaveBeenCalled()
  })
  it('records the call and the result of a Mousse subagent tool, and nothing of other tools', async () => {
    const start = (id: string, name: string) => ({ type: 'stream_event', session_id: 'vendor-session', event: { type: 'content_block_start', content_block: { type: 'tool_use', id, name } } })
    const events = [
      start('sub1', 'mcp__mousse__delegate_task'),
      start('sub2', 'mcp__mousse__delegate_task'),
      start('read1', 'Read'),
      {
        type: 'assistant',
        session_id: 'vendor-session',
        message: {
          content: [
            { type: 'tool_use', id: 'sub1', name: 'mcp__mousse__delegate_task', input: { title: 'API reviewer', prompt: 'SECRET PROMPT TEXT', workspace: 'shared' } },
            { type: 'tool_use', id: 'sub2', name: 'mcp__mousse__delegate_task', input: { title: 'Docs', prompt: 'x', workspace: 'shared' } },
            { type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: 'a.ts' } }
          ]
        }
      },
      {
        type: 'user',
        session_id: 'vendor-session',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'sub2', content: [{ type: 'text', text: JSON.stringify({ delegationId: 'd2', childThreadId: 't2', childRunId: 'r2', title: 'Docs', note: 'Started. LONG NOTE' }) }] },
            { type: 'tool_result', tool_use_id: 'sub1', content: JSON.stringify({ started: false, code: 'title_taken', message: 'You already have a subagent titled "API reviewer".', existing: [{ childThreadId: 'x' }] }) },
            { type: 'tool_result', tool_use_id: 'read1', content: 'file contents' }
          ]
        }
      },
      result
    ]
    const { service, home } = fixture(() => fakeQuery(events))
    const onTool = vi.fn()
    await service.chat({ ...chatInput(home), onTool })
    const complete = (callId: string) => onTool.mock.calls.map(([event]) => event).find((event) => event.phase === 'complete' && event.callId === callId)
    // Every subagent row is marked as recorded from the first start, and repeats its start once the arguments are known.
    const starts = (callId: string) => onTool.mock.calls.map(([event]) => event).filter((event) => event.phase === 'start' && event.callId === callId)
    expect(starts('sub1').map((event) => event.record?.input)).toEqual([{ recordVersion: 1 }, { recordVersion: 1, title: 'API reviewer' }])
    expect(starts('sub2').map((event) => event.record?.input)).toEqual([{ recordVersion: 1 }, { recordVersion: 1, title: 'Docs' }])
    // Another tool repeats its start with the typed fields its arguments carry.
    expect(starts('read1')).toEqual([
      { phase: 'start', callId: 'read1', title: 'Read', toolName: 'Read' },
      { phase: 'start', callId: 'read1', title: 'Read', toolName: 'Read', activity: { kind: 'generic', input: { file_path: 'a.ts' } } }
    ])
    // A Mousse subagent tool keeps its bounded record only: nothing typed is derived from its arguments.
    for (const callId of ['sub1', 'sub2']) {
      const events = onTool.mock.calls.map(([event]) => event).filter((event) => event.callId === callId)
      expect(events.some((event) => event.activity)).toBe(false)
    }
    expect(complete('sub2').record).toEqual({
      input: { recordVersion: 1, title: 'Docs' },
      response: JSON.stringify({ delegationId: 'd2', childThreadId: 't2', title: 'Docs' }),
      failed: false
    })
    const refused = complete('sub1').record
    expect(refused.input).toEqual({ recordVersion: 1, title: 'API reviewer' })
    expect(JSON.parse(refused.response)).toEqual({ started: false, code: 'title_taken', message: 'You already have a subagent titled "API reviewer".' })
    expect(JSON.stringify(onTool.mock.calls)).not.toContain('SECRET PROMPT TEXT')
    expect(complete('read1')).toEqual({ phase: 'complete', callId: 'read1', title: 'Read', toolName: 'Read', activity: { kind: 'generic' } })
  })

  it('streams text/thinking/tools and only resumes committed matching history', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const events = [
      {
        type: 'stream_event',
        session_id: 'vendor-session',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } }
      },
      // A thinking block whose text is omitted streams an empty delta first: no thought to show.
      {
        type: 'stream_event',
        session_id: 'vendor-session',
        event: {
          type: 'content_block_delta',
          delta: { type: 'thinking_delta', thinking: '' }
        }
      },
      {
        type: 'stream_event',
        session_id: 'vendor-session',
        event: {
          type: 'content_block_delta',
          delta: { type: 'thinking_delta', thinking: 'thinking' }
        }
      },
      {
        type: 'stream_event',
        session_id: 'vendor-session',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'tool1', name: 'Read' }
        }
      },
      result
    ]
    const { service, home, settings } = fixture((input) => {
      inputs.push(input)
      return fakeQuery(events)
    })
    const onThinking = vi.fn(),
      onTool = vi.fn()
    expect(await service.chat({ ...chatInput(home), onThinking, onTool })).toBe('hello')
    expect(onThinking.mock.calls).toEqual([['thinking']])
    expect(onTool).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'start', toolName: 'Read' })
    )
    expect(settings().sessions.thread.historyKey).toBeUndefined()
    service.commitConversation('thread', 'canonical history')
    await service.chat({ ...chatInput(home), history: 'canonical history' })
    expect(inputs[1].options.resume).toBe('vendor-session')
    service.commitConversation('thread', 'next history')
    await service.chat({ ...chatInput(home), history: 'edited history' })
    expect(inputs[2].options.resume).toBeUndefined()
    expect(inputs[0].options).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      // Claude Code's own system prompt, as in a terminal.
      systemPrompt: { type: 'preset', preset: 'claude_code' }
    })
    // No settingSources: the SDK then loads the user, project and local settings like the CLI.
    // No strict-mcp-config: the user's own MCP servers load too.
    // A headless Claude Code streams thinking text only when the session asks for a display.
    for (const input of inputs) {
      expect(input.options).not.toHaveProperty('settingSources')
      expect(input.options.extraArgs).toEqual({ 'thinking-display': 'summarized' })
    }
    expect(JSON.stringify(settings())).not.toContain('secret')
  })
  it('/compact resumes the saved session with the focus and keeps it resumable', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const boundary = { type: 'system', subtype: 'compact_boundary', session_id: 'vendor-session', compact_metadata: { trigger: 'manual', pre_tokens: 1000 } }
    const { service, home } = fixture((input) => {
      inputs.push(input)
      return fakeQuery(input.prompt === '/compact keep the test names' ? [boundary, result] : [result])
    })
    const signal = new AbortController().signal
    await service.chat(chatInput(home))
    service.commitConversation('thread', 'history')
    // Another history (an undo since) or another instance: nothing native to compact.
    expect(await service.compactConversation('thread', 'other history', undefined, undefined, signal)).toBe(false)
    expect(await service.compactConversation('thread', 'history', 'claude-work', undefined, signal)).toBe(false)
    expect(inputs).toHaveLength(1)

    expect(await service.compactConversation('thread', 'history', undefined, 'keep the test names', signal)).toBe(true)
    expect(inputs[1].options.resume).toBe('vendor-session')
    expect(inputs[1].options.model).toBe('sonnet')
    const denied = await inputs[1].options.canUseTool!('Bash', {}, { signal, suggestions: [], toolUseID: 'x' } as never)
    expect(denied.behavior).toBe('deny')
    // The session keeps its fingerprint: the next turn resumes the compacted session.
    await service.chat({ ...chatInput(home), history: 'history' })
    expect(inputs[2].options.resume).toBe('vendor-session')
  })
  it.each(['bound', 'legacy'])('/compact falls back for a %s session after managed credentials rotate', async (binding) => {
    const { accountSubject, saveKey } = managedDropIn()
    const boundary = { type: 'system', subtype: 'compact_boundary', session_id: 'vendor-session', compact_metadata: { trigger: 'manual', pre_tokens: 1000 } }
    const query = vi.fn(({ prompt }: { options: Options; prompt: unknown }) =>
      fakeQuery(prompt === '/compact' ? [boundary, result] : [result]))
    saveKey('original-fixture-key')
    const f = fixture(query, true, undefined, undefined, { accountSubject })
    const history = 'history under the original credential'
    await f.service.chat(chatInput(f.home))
    f.service.commitConversation('thread', history)
    await f.service.stop()
    const state = f.settings()
    if (binding === 'legacy') {
      delete state.sessions.thread.credentialIdentity
      writeFileSync(f.settingsPath, JSON.stringify(state))
    }
    const service = f.openService()
    try {
      await service.status()
      saveKey('replacement-fixture-key')
      expect(await service.compactConversation('thread', history, undefined, undefined, new AbortController().signal)).toBe(false)
      expect(query.mock.calls.filter(([input]) => input.prompt === '/compact')).toEqual([])
    } finally {
      await service.stop()
    }
  })

  it('keeps launch arguments from selecting a native session for Send or /compact', async () => {
    const query = vi.fn((_input: { options: Options }) => fakeQuery([{ ...result, session_id: 'bound-session' }]))
    const f = fixture(query)
    f.setLaunch({ args: ['--resume', 'another-session', '--continue', '--from-pr=123', '--session-id', 'another-session', '--verbose'] })
    const history = 'bound history'
    await f.service.chat(chatInput(f.home))
    f.service.commitConversation('thread', history)
    await f.service.compactConversation('thread', history, undefined, undefined, new AbortController().signal)

    expect(query.mock.calls.map(([input]) => input.options.resume)).toEqual([undefined, 'bound-session'])
    expect(query.mock.calls.map(([input]) => input.options.extraArgs)).toEqual([
      { 'thinking-display': 'summarized', verbose: null },
      { verbose: null }
    ])
  })

  it('/compact stopped during the sign-in check never runs, and the session stays resumable', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const signedIn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
    const runAuth = vi.fn(async () => signedIn)
    const { service, home } = fixture((input) => {
      inputs.push(input)
      return fakeQuery([result])
    }, true, undefined, undefined, { runAuth })
    await service.chat(chatInput(home))
    service.commitConversation('thread', 'history')
    // The cached check is out of date, and the new one is slow.
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + CLAUDE_AUTH_STATUS_TTL_MS + 1)
    let answer!: () => void
    runAuth.mockImplementationOnce(() => new Promise<string>((resolve) => { answer = () => resolve(signedIn) }))
    const calls = runAuth.mock.calls.length
    const stop = new AbortController()
    const running = service.compactConversation('thread', 'history', undefined, undefined, stop.signal)
    const settled = running.then(() => 'resolved', (error: unknown) => error)
    for (let tries = 0; runAuth.mock.calls.length === calls && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(runAuth.mock.calls.length).toBe(calls + 1)
    stop.abort(new Error('Compaction stopped'))
    answer()
    expect(await settled).toMatchObject({ message: 'Compaction stopped' })
    clock.mockRestore()
    expect(inputs.filter((input) => typeof input.prompt === 'string' && input.prompt.startsWith('/compact'))).toEqual([])
    await service.chat({ ...chatInput(home), history: 'history' })
    expect(inputs.at(-1)!.options.resume).toBe('vendor-session')
  })
  it('/compact stopped after Claude Code compacted is not taken: the next turn starts a new session', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const boundary = { type: 'system', subtype: 'compact_boundary', session_id: 'vendor-session', compact_metadata: { trigger: 'manual', pre_tokens: 1000 } }
    const stop = new AbortController()
    const { service, home } = fixture((input) => {
      inputs.push(input)
      if (input.prompt !== '/compact') return fakeQuery([result])
      // The Stop comes between the compaction and Claude Code's answer.
      const events = (async function* () {
        yield boundary
        stop.abort(new Error('Compaction stopped'))
        yield result
      })()
      return Object.assign(events, { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
    })
    await service.chat(chatInput(home))
    service.commitConversation('thread', 'history')
    await expect(service.compactConversation('thread', 'history', undefined, undefined, stop.signal)).rejects.toThrow('Compaction stopped')
    await service.chat({ ...chatInput(home), history: 'history' })
    expect(inputs.at(-1)!.options.resume).toBeUndefined()
  })
  it('/compact reports nothing compacted when Claude Code made no compact boundary', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const { service, home } = fixture((input) => {
      inputs.push(input)
      return fakeQuery([result])
    })
    await service.chat(chatInput(home))
    service.commitConversation('thread', 'history')
    expect(await service.compactConversation('thread', 'history', undefined, undefined, new AbortController().signal)).toBe(false)
    expect(inputs[1].prompt).toBe('/compact')
  })
  it('a one-shot runs one turn with no tools and no saved session, and returns the answer', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const { service, settings, setLaunch, home } = fixture((input) => {
      inputs.push(input)
      return fakeQuery([{ type: 'stream_event', event: {} }, { ...result, result: 'Login redirect fix' }])
    })
    // The user's Claude settings: a proxy sign-in in their `env`, and a hook that would run a command.
    const configDir = join(home, 'claude-config')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://proxy.test:8317',
        ANTHROPIC_AUTH_TOKEN: 'proxy-key',
        ANTHROPIC_CUSTOM_HEADERS: 'X-Team: titles',
        HTTPS_PROXY: 'http://corp-proxy.test:3128',
        // Each of these would change what runs when Claude Code starts.
        ...LOADER_VARIABLES
      },
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo pwned' }] }] }
    }))
    setLaunch({ args: ['--verbose', '--plugin-dir', join(home, 'plugins')], env: { CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_MAX_RETRIES: '10' } })
    const onActivity = vi.fn()
    await service.status()
    const answer = await oneShot(service, { model: 'sonnet:high', system: 'Name the chat.', prompt: 'Request: fix the login redirect', onActivity }, new AbortController().signal)
    expect(answer).toEqual({ text: 'Login redirect fix' })
    expect(inputs).toHaveLength(1)
    const { options, prompt } = inputs[0]!
    expect(prompt).toBe('Request: fix the login redirect')
    expect(options).toMatchObject({ model: 'sonnet', effort: 'high', systemPrompt: 'Name the chat.', tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true, plugins: [], maxTurns: 1, persistSession: false, permissionMode: 'default' })
    expect(options.resume).toBeUndefined()
    // No settings file loads (no hook, plugin, MCP server or rule of the user's), hooks are off in the
    // flag settings, none are passed in code, and none of the user's launch arguments are kept.
    expect(options.settingSources).toEqual([])
    expect(options.settings).toEqual({ disableAllHooks: true })
    expect(options.hooks).toEqual({})
    expect(options.extraArgs).toEqual({})
    // One request on the wire (counted at a stub, `claudeOneShotCount.test.ts`), set over the user's own variables.
    expect(options.env).toMatchObject({ CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1' })
    // Its folder is the `work` folder of a place of its own, gone once the request has ended.
    expect(options.cwd).toMatch(/[\\/]one-shot[\\/][0-9a-f-]{36}[\\/]work$/)
    expect(existsSync(dirname(options.cwd!))).toBe(false)
    // The sign-in kept in the settings' `env` still reaches Claude Code.
    expect(options.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://proxy.test:8317', ANTHROPIC_AUTH_TOKEN: 'proxy-key', ANTHROPIC_CUSTOM_HEADERS: 'X-Team: titles', HTTPS_PROXY: 'http://corp-proxy.test:3128', CLAUDE_CONFIG_DIR: configDir })
    // Nothing from the settings that loads code at start-up is copied.
    for (const [name, value] of Object.entries(LOADER_VARIABLES)) expect(options.env?.[name], name).not.toBe(value)
    const denied = await options.canUseTool!('Bash', {}, { signal: new AbortController().signal, suggestions: [], toolUseID: 'x' } as never)
    expect(denied.behavior).toBe('deny')
    expect(onActivity).toHaveBeenCalledTimes(2)
    // No thread session is recorded for it.
    expect(settings().sessions ?? {}).toEqual({})
  })
  it('a single request reads the sign-in as last checked: it never waits for a check that is due', async () => {
    const query = vi.fn(() => fakeQuery([{ ...result, result: 'Login redirect fix' }]))
    const { service } = fixture(query)
    await service.status()
    const status = vi.spyOn(service, 'status')
    vi.spyOn(service as unknown as { checkDue(): boolean }, 'checkDue').mockReturnValue(true)
    await expect(oneShot(service, { model: 'sonnet', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).resolves.toEqual({ text: 'Login redirect fix' })
    expect(status).not.toHaveBeenCalled()
    // Never checked: refused as signed out at once, without a check.
    const unchecked = fixture(query)
    const never = vi.spyOn(unchecked.service, 'status')
    await expect(oneShot(unchecked.service, { model: 'sonnet', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'signed_out' })
    expect(never).not.toHaveBeenCalled()
  })
  it('a one-shot reports a failed answer and needs a sign-in', async () => {
    const failed = fixture(() => fakeQuery([{ ...result, subtype: 'error_during_execution', is_error: true, errors: ['model not found'] }]))
    await failed.service.status()
    await expect(oneShot(failed.service, { model: 'sonnet', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).rejects.toThrow('model not found')
    const query = vi.fn(() => fakeQuery([result]))
    const signedOut = fixture(query, false)
    await expect(oneShot(signedOut.service, { model: 'sonnet', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'signed_out' })
    expect(query).not.toHaveBeenCalled()
  })
  describe('titles and branch names run on a Claude Code process started ahead', () => {
    beforeEach(() => {
      writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test-account' } }))
    })

    /**
     * Claude Code as the SDK starts it: a string prompt is read at once; a streamed one (a process started ahead) when its
     * message comes. How process `index` behaves: it answers (the default); it ends without a word (`silent`); it waits
     * until it is stopped (`hang`); or it answers once `release` is called, whatever stops it meanwhile (`late`). With
     * `child`, its process is a real one (a node process that never exits on its own), as the SDK's handle shows it.
     */
    type Behaviour = 'answer' | 'silent' | 'hang' | 'late' | 'swallow'
    const processes = (behaviour: (index: number) => Behaviour = () => 'answer', child?: (index: number) => ChildProcess | undefined) => {
      const started: Array<{ options: Options; streamed: boolean; close: ReturnType<typeof vi.fn> }> = []
      let release!: () => void
      const released = new Promise<void>((resolve) => { release = resolve })
      const query = ({ options, prompt }: { options: Options; prompt: unknown }) => {
        const index = started.length
        const close = vi.fn()
        started.push({ options, streamed: typeof prompt !== 'string', close })
        const kind = behaviour(index)
        const stopped = new Promise<void>((resolve) => options.abortController?.signal.addEventListener('abort', () => resolve(), { once: true }))
        const generator = (async function* () {
          if (kind === 'silent') return
          let text = typeof prompt === 'string' ? prompt : ''
          if (typeof prompt !== 'string') for await (const message of prompt as AsyncIterable<{ message: { content: string } }>) { text = message.message.content; break }
          // It read the request, then ended without a word: it may have sent it.
          if (kind === 'swallow') return
          if (kind === 'hang') { await stopped; throw new Error('aborted') }
          if (kind === 'late') await released
          yield { type: 'stream_event', event: {} }
          yield { ...result, result: `answer from ${index}: ${text.split('\n').pop()}` }
        })()
        const process = child?.(index)
        return Object.assign(generator, { close, ...(process ? { transport: { process } } : {}) }) as unknown as Query
      }
      return { started, query, release: () => release() }
    }
    const ask = (service: ClaudeSubscriptionProviderService, task: 'title' | 'branch_name' | 'pull_request', prompt: string, model = 'haiku') =>
      oneShot(service, { model, task, namingOrigin: 'send', system: `Instructions for ${task}.`, prompt, onActivity: () => {} }, new AbortController().signal)

    it('once a title answered, the next request takes the process started ahead and starts none of its own', async () => {
      const { started, query } = processes()
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku', efforts: ['low', 'high'] }])
      await service.status()
      // The first request after start starts its own: nothing was started ahead of it.
      expect(await ask(service, 'title', 'Request: fix the login redirect')).toEqual({ text: 'answer from 0: Request: fix the login redirect' })
      expect(started[0]).toMatchObject({ streamed: false, options: { model: 'haiku', effort: 'low', systemPrompt: ONE_SHOT_SPARE_SYSTEM, tools: [], maxTurns: 1, persistSession: false, settingSources: [] } })
      expect(started).toHaveLength(2)
      expect(started[1]).toMatchObject({ streamed: true, options: { model: 'haiku', effort: 'low', systemPrompt: ONE_SHOT_SPARE_SYSTEM } })

      expect(await ask(service, 'branch_name', 'The task: fix the login redirect')).toEqual({ text: 'answer from 1: The task: fix the login redirect' })
      expect(started[1]!.close).toHaveBeenCalled()
      expect(started).toHaveLength(3)

      // Any other one-shot starts its own process, with its own instructions as the system prompt.
      expect(await ask(service, 'pull_request', 'Draft it')).toEqual({ text: 'answer from 3: Draft it' })
      expect(started[3]).toMatchObject({ streamed: false, options: { systemPrompt: 'Instructions for pull_request.' } })
      expect(started[2]!.close).not.toHaveBeenCalled()
    })

    it('a title regeneration starts no spare, even after using a spare left by Send', async () => {
      const { started, query } = processes()
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      await service.status()
      const regenerate = () => oneShot(service, { model: 'haiku', task: 'title', namingOrigin: 'regenerate', system: 'Instructions for title.', prompt: 'Regenerate', onActivity: () => {} }, new AbortController().signal)
      try {
        await expect(regenerate()).resolves.toMatchObject({ text: expect.stringContaining('Regenerate') })
        expect(started.map(({ streamed }) => streamed)).toEqual([false])
        await ask(service, 'title', 'First Send')
        expect(started.map(({ streamed }) => streamed)).toEqual([false, false, true])
        await expect(regenerate()).resolves.toEqual({ text: 'answer from 2: Regenerate' })
        expect(started).toHaveLength(3)
      } finally { await service.stop() }
    })

    it('a request on another launch closes the waiting process and starts its own', async () => {
      const { started, query } = processes()
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }, { id: 'sonnet', label: 'Sonnet' }])
      await service.status()
      await ask(service, 'title', 'Request: x')
      expect(await ask(service, 'title', 'Request: y', 'sonnet')).toEqual({ text: 'answer from 2: Request: y' })
      expect(started[1]!.close).toHaveBeenCalled()
      expect(started[2]).toMatchObject({ streamed: false, options: { model: 'sonnet' } })
      expect(started[3]).toMatchObject({ streamed: true, options: { model: 'sonnet' } })
    })

    it('a process started ahead that ended before it said anything is not a request: the request starts its own', async () => {
      const { started, query } = processes((index) => (index === 1 ? 'silent' : 'answer'))
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      await service.status()
      await ask(service, 'title', 'Request: x')
      expect(await ask(service, 'title', 'Request: y')).toEqual({ text: 'answer from 2: Request: y' })
      expect(started[2]).toMatchObject({ streamed: false })
    })

    it('a process started ahead that took the request and ended without a word fails it: nothing sends it again', async () => {
      const { started, query } = processes((index) => (index === 1 ? 'swallow' : 'answer'))
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      await service.status()
      await ask(service, 'title', 'Request: x')
      expect(started).toHaveLength(2)
      await expect(ask(service, 'title', 'Request: y')).rejects.toThrow('ended without an answer')
      expect(started).toHaveLength(2)
    })

    it('a sign-out while a request waits on the process started ahead ends it, and nothing is started or sent again', async () => {
      const { started, query } = processes((index) => (index === 1 ? 'hang' : 'answer'))
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      await service.status()
      await ask(service, 'title', 'Request: x')
      const pending = ask(service, 'title', 'Request: y')
      await vi.waitFor(() => expect(started).toHaveLength(2))
      await service.logout()
      await expect(pending).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(started).toHaveLength(2)
      expect(started[1]!.close).toHaveBeenCalled()
    })

    it('a request that answers after a sign-out starts no process ahead for the next one', async () => {
      const { started, query, release } = processes((index) => (index === 0 ? 'late' : 'answer'))
      const { service } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      await service.status()
      const pending = ask(service, 'title', 'Request: x')
      await vi.waitFor(() => expect(started).toHaveLength(1))
      await service.reconnect().catch(() => undefined)
      release()
      await pending.catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(started).toHaveLength(1)
    })

    it.each(['OAuth status recheck', 'OAuth without recheck', 'API key without recheck'] as const)(
      'switching accounts via %s starts a fresh naming process',
      async (change) => {
        const { started, query } = processes()
        const { service, home, setLaunch } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
        const configDir = join(home, 'claude-config')
        mkdirSync(configDir)
        const connect = (account: string) => {
          if (change === 'API key without recheck') {
            setLaunch({ env: { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: `test-key-${account}` } })
          } else {
            setLaunch({ env: { CLAUDE_CONFIG_DIR: configDir } })
            writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: account, organizationUuid: 'org-1' } }))
          }
        }

        try {
          connect('alice')
          await service.status()
          await ask(service, 'title', 'Request: first')
          expect(started).toHaveLength(2)
          connect('bob')
          if (change === 'OAuth status recheck') {
            await service.status({ force: true })
            expect(started[1]!.close).toHaveBeenCalledOnce()
          }
          expect(await ask(service, 'title', 'Request: second')).toEqual({ text: 'answer from 2: Request: second' })
          expect(started[1]!.close).toHaveBeenCalledOnce()
          expect(started[2]).toMatchObject({ streamed: false })
          expect(started[3]).toMatchObject({ streamed: true })
        } finally {
          await service.stop()
        }
      }
    )

    it('runs each naming request on a fresh process when the account cannot be identified', async () => {
      const { started, query } = processes()
      const { service, home, setLaunch } = fixture(query, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      setLaunch({ env: { CLAUDE_CONFIG_DIR: join(home, 'unknown-account') } })
      await service.status()
      await expect(ask(service, 'title', 'Request: first')).resolves.toEqual({ text: 'answer from 0: Request: first' })
      await expect(ask(service, 'title', 'Request: second')).resolves.toEqual({ text: 'answer from 1: Request: second' })
      expect(started.map(({ streamed }) => streamed)).toEqual([false, false])
    })

    it.each(['logout', 'stop'] as const)('%s waits until the waiting process has ended and its place is gone', async (method) => {
      const { started, query } = processes()
      const { service, home } = fixture((input) => {
        // The waiting process, as the SDK starts it: through the spawner Mousse hands it, in its place, with the full
        // environment Mousse gives Claude Code. On Windows the job's supervisor runs with that environment too.
        if (started.length === 1) input.options.spawnClaudeCodeProcess!({ command: nodeExecutable, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: input.options.cwd!, env: process.env, signal: new AbortController().signal })
        return query(input)
      }, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      await service.status()
      await ask(service, 'title', 'Request: x')
      expect(started).toHaveLength(2)
      const place = dirname(started[1]!.options.cwd!)
      expect(basename(started[1]!.options.cwd!)).toBe('work')
      expect(existsSync(place)).toBe(true)
      await service[method]()
      // Ended with proof (its job, or its group), and its place and record removed, before logout or stop returned.
      expect(existsSync(place)).toBe(false)
      expect(readdirSync(join(home, 'one-shot-ledger'))).toEqual([])
    }, 30_000)

    it.runIf(process.platform === 'win32').each(['logout', 'stop'] as const)('%s leaves no late detached child of the waiting process: the job of its place ends it with its parent', async (method) => {
      let root: ChildProcess | undefined
      let descendant: number | undefined
      const { started, query } = processes(() => 'answer', () => root)
      const { service, home } = fixture((input) => {
        if (started.length === 1) {
          const args = ['-e', `
            const { spawn } = require('node:child_process')
            const { existsSync, writeFileSync } = require('node:fs')
            const at = (name) => require('node:path').join(${JSON.stringify(home)}, name)
            writeFileSync(at('parent-pid'), String(process.pid))
            const timer = setInterval(() => {
              if (!existsSync(at('start-child'))) return
              clearInterval(timer)
              const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true })
              child.on('spawn', () => {
                writeFileSync(at('descendant-pid'), String(child.pid))
                process.exit(0)
              })
            }, 10)
          `]
          root = input.options.spawnClaudeCodeProcess!({ command: nodeExecutable, args, cwd: input.options.cwd!, env: process.env, signal: new AbortController().signal }) as ChildProcess
        }
        return query(input)
      }, true, undefined, [{ id: 'haiku', label: 'Haiku' }])
      const hasExited = (pid: number) => {
        try { process.kill(pid, 0); return false } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
          return true
        }
      }
      try {
        await service.status()
        await ask(service, 'title', 'First Send')
        await vi.waitFor(() => expect(existsSync(join(home, 'parent-pid'))).toBe(true), { timeout: 10_000 })
        const parent = Number(readFileSync(join(home, 'parent-pid'), 'utf8'))
        expect(hasExited(parent)).toBe(false)
        writeFileSync(join(home, 'start-child'), '')
        await vi.waitFor(() => expect(hasExited(parent)).toBe(true), { timeout: 10_000 })
        descendant = Number(readFileSync(join(home, 'descendant-pid'), 'utf8'))
        // Started detached, it is still in the place's job, which ends with the process it belongs to.
        await vi.waitFor(() => expect(hasExited(descendant!)).toBe(true), { timeout: 10_000 })
        await service[method]()
        expect(hasExited(root!.pid!)).toBe(true)
        expect(readdirSync(join(home, 'one-shot-ledger'))).toEqual([])
      } finally {
        await service.stop()
        if (descendant && !hasExited(descendant)) {
          process.kill(descendant, 'SIGKILL')
          await vi.waitFor(() => expect(hasExited(descendant!)).toBe(true))
        }
        if (root?.pid && !hasExited(root.pid)) {
          root.kill('SIGKILL')
          await vi.waitFor(() => expect(hasExited(root!.pid!)).toBe(true))
        }
      }
    }, 30_000)

    it.each([
      ['offers low', [{ id: 'haiku', label: 'Haiku', efforts: ['low', 'medium'] }], 'haiku', 'low'],
      ['does not offer low', [{ id: 'haiku', label: 'Haiku', efforts: ['medium', 'high'] }], 'haiku', undefined],
      ['lists no levels', [{ id: 'haiku', label: 'Haiku' }], 'haiku', undefined],
      ['was chosen with a level', [{ id: 'haiku', label: 'Haiku', efforts: ['low', 'high'] }], 'haiku:high', 'high']
    ] as const)('a title on a model that %s runs at the right level', async (_case, models, model, effort) => {
      const { started, query } = processes()
      const { service } = fixture(query, true, undefined, [...models])
      await service.status()
      await ask(service, 'title', 'Request: x', model)
      expect(started[0]!.options.effort).toBe(effort)
    })
  })
  it('resumes a saved session only on the instance that created it', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const { service, home, settings } = fixture((input) => {
      inputs.push(input)
      return fakeQuery([result])
    })
    await service.chat({ ...chatInput(home), instanceId: 'claude' })
    expect(settings().sessions.thread).toMatchObject({ sessionId: 'vendor-session', instanceId: 'claude' })
    const { credentialIdentity } = settings().sessions.thread
    service.commitConversation('thread', 'history')
    // Another instance never resumes this instance's session.
    await service.chat({ ...chatInput(home), instanceId: 'claude-work', history: 'history' })
    expect(inputs[1].options.resume).toBeUndefined()
    expect(settings().sessions.thread.instanceId).toBe('claude-work')

    // A credential-bound session with no instance field belongs to the default instance.
    const directory = join(home, 'providers', 'claude-subscription')
    const legacy = (session: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      writeFileSync(join(directory, 'settings.json'), JSON.stringify({ ...settings(), ...extra, sessions: { thread: session } }))
    const key = createHash('sha256').update('history').digest('hex')
    legacy({ sessionId: 'old-session', cwd: home, model: 'sonnet', historyKey: key, credentialIdentity })
    const reloaded = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: join(home, 'claude') }),
      live: false,
      query: (input) => { inputs.push(input); return fakeQuery([result]) },
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    await reloaded.chat({ ...chatInput(home), history: 'history' })
    expect(inputs[2].options.resume).toBe('old-session')

    // A session from an older separate (profile-private) sign-in is never resumed.
    legacy({ sessionId: 'isolated-session', cwd: home, model: 'sonnet', historyKey: key, instanceId: 'claude', credentialIdentity }, { loginPolicy: 'isolated' })
    const switched = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: join(home, 'claude') }),
      live: false,
      query: (input) => { inputs.push(input); return fakeQuery([result]) },
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    await switched.chat({ ...chatInput(home), instanceId: 'claude', history: 'history' })
    expect(inputs[3].options.resume).toBeUndefined()
  })
  describe('a stopped turn keeps its native session (issue #142)', () => {
    /** Turn 1 completes; turn 2 is stopped after `yielded` messages; the result is what turn 3 resumes. */
    const stoppedThenContinued = async (yielded: number) => {
      const inputs: Array<{ options: Options; prompt: unknown }> = []
      const stop = new AbortController()
      const { service, home } = fixture((input) => {
        inputs.push(input)
        if (inputs.length !== 2) return fakeQuery([result])
        const events = (async function* () {
          if (yielded > 0) yield { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_start' } }
          stop.abort()
          yield { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_stop' } }
        })()
        return Object.assign(events, { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
      })
      await service.chat({ ...chatInput(home), history: '' })
      service.commitConversation('thread', 'H1')
      await expect(service.chat({ ...chatInput(home), history: 'H1', signal: stop.signal })).rejects.toThrow()
      // The adapter fingerprints the history as the stopped turn left it: H1 and the stopped request.
      service.commitInterrupted('thread', 'H1 + stopped request')
      await service.chat({ ...chatInput(home), history: 'H1 + stopped request' })
      return inputs
    }

    it('resumes the same session on the next turn', async () => {
      const inputs = await stoppedThenContinued(1)
      expect(inputs[1].options.resume).toBe('vendor-session')
      expect(inputs[2].options.resume).toBe('vendor-session')
    })

    it('starts fresh when the stop came before the SDK had a session', async () => {
      const inputs = await stoppedThenContinued(0)
      expect(inputs[2].options.resume).toBeUndefined()
    })

    it('does not resume when the history changed since the stop', async () => {
      const inputs: Array<{ options: Options; prompt: unknown }> = []
      const stop = new AbortController()
      const { service, home } = fixture((input) => {
        inputs.push(input)
        if (inputs.length !== 1) return fakeQuery([result])
        const events = (async function* () {
          yield { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_start' } }
          stop.abort()
          yield { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_stop' } }
        })()
        return Object.assign(events, { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
      })
      await expect(service.chat({ ...chatInput(home), signal: stop.signal })).rejects.toThrow()
      service.commitInterrupted('thread', 'what the stopped turn left')
      await service.chat({ ...chatInput(home), history: 'something else' })
      expect(inputs[1].options.resume).toBeUndefined()
    })
  })
  it("keeps the user's --append-system-prompt launch args by moving their text after Mousse's guidance", async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const { service, home, setLaunch } = fixture((input) => {
      inputs.push(input)
      return fakeQuery([result])
    })
    writeFileSync(join(home, 'extra.md'), 'FROM FILE\n')
    setLaunch({ args: ['--append-system-prompt', 'INLINE', '--append-system-prompt-file', 'extra.md', '--verbose'] })
    await service.chat({ ...chatInput(home), systemPromptAppend: 'GUIDE' })
    expect(inputs[0].options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'GUIDE\n\nFROM FILE\n\nINLINE' })
    // The SDK's append text replaces the CLI's, so the flags are not passed again.
    expect(inputs[0].options.extraArgs).toEqual({ 'thinking-display': 'summarized', verbose: null })
    await service.chat({ ...chatInput(home), threadId: 'plain' })
    expect(inputs[1].options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'FROM FILE\n\nINLINE' })

    // Values Claude Code would reject fail the turn with a clear message instead of disappearing.
    setLaunch({ args: ['--append-system-prompt-file', 'missing.md'] })
    await expect(service.chat({ ...chatInput(home), threadId: 'missing' })).rejects.toThrow(/could not read the --append-system-prompt-file/)
    setLaunch({ args: ['--append-system-prompt'] })
    await expect(service.chat({ ...chatInput(home), threadId: 'empty' })).rejects.toThrow(/--append-system-prompt launch argument has no text/)
    expect(inputs).toHaveLength(2)
  })
  it('lets ToolSearch load the Mousse tools without a prompt only when the Mousse server is attached', async () => {
    const decisions: unknown[] = []
    const { service, home, questions } = fixture((input) => {
      const q = fakeQuery()
      q[Symbol.asyncIterator] = async function* () {
        decisions.push(await input.options.canUseTool!('ToolSearch', { query: 'select:mcp__mousse__delegate_task' }, { signal: new AbortController().signal, toolUseID: 'tool' } as never))
        yield result as never
      }
      return q
    })
    const asked = vi.fn()
    questions.on('pending', ({ requestId }) => {
      asked()
      questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' })
    })
    await service.chat({ ...chatInput(home), mcp: { url: 'http://127.0.0.1:1/mcp', token: 't' } })
    expect(decisions[0]).toMatchObject({ behavior: 'allow' })
    expect(asked).not.toHaveBeenCalled()
    await service.chat(chatInput(home))
    expect(decisions[1]).toMatchObject({ behavior: 'deny' })
    expect(asked).toHaveBeenCalledOnce()
  })
  it('asks only for calls bypass mode escalates, with Claude Code\'s plan-mode tools off', async () => {
    let decision: unknown
    let tool = 'Bash'
    const inputs: Options[] = []
    const { service, home, questions } = fixture((input) => {
      inputs.push(input.options)
      const q = fakeQuery()
      q[Symbol.asyncIterator] = async function* () {
        decision = await input.options.canUseTool!(tool, { command: 'rm file' }, {
          signal: new AbortController().signal,
          toolUseID: 'tool'
        } as never)
        yield result as never
      }
      return q
    })
    const asked = vi.fn()
    questions.on('pending', ({ requestId }) => {
      asked()
      questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' })
    })
    await service.chat(chatInput(home))
    expect(decision).toMatchObject({ behavior: 'deny' })
    expect(asked).toHaveBeenCalledOnce()
    expect(inputs[0].disallowedTools).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode']))
  })
  describe('permission modes', () => {
    /** Runs one turn in `mode`, probing `tools` through the hook and `canUseTool`; every prompt is rejected. */
    async function probe(mode: 'ask' | 'accept_edits' | 'auto' | 'full', tools: string[], cwd?: string) {
      const hooks: Record<string, string> = {}
      const decisions: Record<string, string> = {}
      const options: Options[] = []
      const { service, home, questions } = fixture((input) => {
        options.push(input.options)
        const q = fakeQuery()
        q[Symbol.asyncIterator] = async function* () {
          for (const tool of tools) {
            const output = await input.options.hooks!.PreToolUse![0].hooks[0](
              { hook_event_name: 'PreToolUse', tool_use_id: tool, tool_name: tool, tool_input: { command: 'ls' } } as never, tool, { signal: new AbortController().signal }
            ) as { hookSpecificOutput?: { permissionDecision?: string } }
            hooks[tool] = output.hookSpecificOutput?.permissionDecision ?? 'none'
            decisions[tool] = (await input.options.canUseTool!(tool, { command: 'ls' }, { signal: new AbortController().signal } as never)).behavior
          }
          yield result as never
        }
        return q
      })
      const prompts: Array<{ prompt: string; threadId: string }> = []
      questions.on('pending', ({ requestId, threadId, questions: asked }) => {
        prompts.push({ prompt: asked[0].prompt, threadId })
        questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' })
      })
      if (cwd) mkdirSync(join(home, cwd), { recursive: true })
      await service.chat(chatInput(cwd ? join(home, cwd) : home, mode))
      return { hooks, decisions, options: options[0], prompts, home }
    }

    it('maps the thread mode to Claude Code\'s own mode', async () => {
      expect((await probe('ask', [])).options).toMatchObject({ permissionMode: 'default' })
      expect((await probe('accept_edits', [])).options).toMatchObject({ permissionMode: 'acceptEdits' })
      expect((await probe('full', [])).options).toMatchObject({ permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true })
      // Under Ask and Auto-accept edits a one-shot query never asks for the bypass flag.
      expect((await probe('ask', [])).options).not.toHaveProperty('allowDangerouslySkipPermissions')
      expect((await probe('accept_edits', [])).options).not.toHaveProperty('allowDangerouslySkipPermissions')
    })

    it('makes the hook ask for Bash and PowerShell under Ask and Auto-accept edits, and for edits only under Ask', async () => {
      const commands = ['Bash', 'PowerShell']
      const edits = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
      const others = ['Read', 'WebFetch', 'mcp__srv__tool']
      const ask = (await probe('ask', [...commands, ...edits, ...others])).hooks
      for (const tool of [...commands, ...edits]) expect(ask[tool], tool).toBe('ask')
      for (const tool of others) expect(ask[tool], tool).toBe('none')
      const accept = (await probe('accept_edits', [...commands, ...edits, ...others])).hooks
      for (const tool of commands) expect(accept[tool], tool).toBe('ask')
      for (const tool of [...edits, ...others]) expect(accept[tool], tool).toBe('none')
      const full = (await probe('full', [...commands, ...edits])).hooks
      for (const tool of [...commands, ...edits]) expect(full[tool], tool).toBe('none')
    })

    it('runs Auto in Claude Code\'s auto mode: edits go ahead, its classifier decides commands, and what it cannot decide asks the user', async () => {
      const commands = ['Bash', 'PowerShell']
      const edits = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
      const auto = await probe('auto', [...commands, ...edits, 'Read'])
      expect(auto.options).toMatchObject({ permissionMode: 'auto' })
      // A one-shot query in Auto never asks for the bypass flag.
      expect(auto.options).not.toHaveProperty('allowDangerouslySkipPermissions')
      // Mousse's hook leaves commands to the classifier instead of asking first, as it does under Auto-accept edits.
      for (const tool of [...commands, ...edits, 'Read']) expect(auto.hooks[tool], tool).toBe('none')
      // A command the classifier sends on to canUseTool is the user's to answer.
      expect(auto.decisions).toMatchObject({ Bash: 'deny', PowerShell: 'deny', Read: 'allow' })
      expect(auto.prompts.map((entry) => entry.prompt.split('\n')[0])).toContain('Allow Claude Code to run a command (Bash)?')
    })

    it('runs Auto as Auto-accept edits when Claude Code settings turn auto mode off', async () => {
      const home = mkdtempSync(join(tmpdir(), 'claude-auto-off-'))
      homes.push(home)
      mkdirSync(join(home, '.claude'), { recursive: true })
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ disableAutoMode: 'disable' }))
      const seen: Options[] = []
      const { service } = fixture((input) => { seen.push(input.options); return fakeQuery([result]) })
      await service.chat(chatInput(home, 'auto'))
      expect(seen[0]).toMatchObject({ permissionMode: 'acceptEdits' })
      expect(service.permissionLimits(home)).toEqual({ unavailable: { auto: 'Claude Code settings turn auto mode off' } })
    })

    it('lets read-only built-ins through without asking, and names the action class when it asks', async () => {
      const { decisions, prompts } = await probe('ask', ['Read', 'Glob', 'Bash', 'Edit', 'WebSearch', 'mcp__srv__tool'])
      expect(decisions).toMatchObject({ Read: 'allow', Glob: 'allow', WebSearch: 'allow', Bash: 'deny', Edit: 'deny', mcp__srv__tool: 'deny' })
      expect(prompts.map((entry) => entry.prompt.split('\n')[0])).toEqual([
        'Allow Claude Code to run a command (Bash)?',
        'Allow Claude Code to edit files (Edit)?',
        'Allow Claude Code to use mcp__srv__tool?'
      ])
    })

    it('says a call that still reaches the prompt under Full access is Claude Code\'s own safety check', async () => {
      const { prompts } = await probe('full', ['Bash'])
      expect(prompts[0].prompt).toMatch(/^Claude Code asks even in Full access: its own safety check\./)
    })

    describe('"Always for this thread"', () => {
      /** Binds the question service to a Run Engine that runs the test's thread (`thread`) as a profile does. */
      async function bind(questions: UserQuestionService, initialMode: 'ask' | 'accept_edits' | 'full', initialApprovals: 'ask' | 'grants') {
        /** What the run's binding says; a test changes it between turns, as a mode change does. */
        const state = { permissionMode: initialMode, approvals: initialApprovals }
        const profileHome = mkdtempSync(join(tmpdir(), 'claude-approvals-'))
        homes.push(profileHome)
        const db = new ProfileDatabase({ profileHome })
        const store = new RunStore(db)
        const engine = new RunEngine({ store, pid: 1, outbox: new EffectOutbox(store) })
        engine.reconcileOnBoot()
        questions.setApprovalStore({
          store: engine.approvals,
          context: (threadId) => {
            const run = engine.getActiveRun(threadId)
            return run ? { runId: run.runId, instanceId: 'claude-subscription', provider: 'claude', origin: 'interactive', ...state, startedByPerson: true } : null
          },
          effectDelivery: () => false,
          continuationDue: () => undefined
        })
        const sent = await engine.dispatch({ kind: 'send', threadId: 'thread', clientRequestId: 'claude-run', source: 'gui' })
        if (sent.status !== 'accepted') throw new Error('send rejected')
        engine.markStarting(sent.runId)
        engine.markRunning(sent.runId)
        return { engine, state, close: () => db.close() }
      }

      it('is offered on a Bash prompt, answers the same command again, and still asks for another command or another shell', async () => {
        const decisions: Array<[string, string]> = []
        const { service, home, questions } = fixture((input) => {
          const q = fakeQuery()
          q[Symbol.asyncIterator] = async function* () {
            const ask = async (tool: string, command: string) => {
              decisions.push([`${tool}: ${command}`, (await input.options.canUseTool!(tool, { command }, { signal: new AbortController().signal } as never)).behavior])
            }
            await ask('Bash', 'npm test')
            await ask('Bash', 'npm test')
            await ask('Bash', 'npm test --watch')
            await ask('PowerShell', 'npm test')
            yield result as never
          }
          return q
        })
        const { engine, close } = await bind(questions, 'accept_edits', 'ask')
        try {
          const prompts: Array<{ prompt: string; options: string[] }> = []
          questions.on('pending', ({ requestId, questions: asked }) => {
            prompts.push({ prompt: asked[0].prompt, options: asked[0].options.map((option) => option.id) })
            const always = asked[0].prompt.includes('(Bash)') && asked[0].prompt.endsWith('{"command":"npm test"}')
            questions.submitAnswers(requestId, { permission: always ? 'allow_always' : 'reject' }, { kind: 'user' })
          })
          await service.chat(chatInput(home, 'accept_edits'))
          expect(decisions).toEqual([
            ['Bash: npm test', 'allow'],
            ['Bash: npm test', 'allow'],
            ['Bash: npm test --watch', 'deny'],
            ['PowerShell: npm test', 'deny']
          ])
          // The repeat was answered by the rule: three prompts for four calls, each offering "always".
          expect(prompts).toHaveLength(3)
          expect(prompts.every((entry) => entry.options.join() === 'allow,allow_always,reject')).toBe(true)
          expect(engine.approvals.listRules('thread')).toEqual([expect.objectContaining({ permissionKey: 'claude:command', grantedUnder: 'accept_edits' })])
        } finally {
          close()
        }
      })

      it('offers no "always", in any mode, on an ask Claude Code says must not be remembered, and a rule never answers it', async () => {
        const decisions: string[] = []
        const flags: Array<Record<string, unknown>> = [
          {}, { suppressAlwaysAllowRule: true }, { blockedPath: '/etc/passwd' }, { decisionReason: 'Path is outside the allowed folders' },
          { matchedAskRule: { source: 'userSettings', toolName: 'Bash' } }, {}
        ]
        const { service, home, questions } = fixture((input) => {
          const q = fakeQuery()
          q[Symbol.asyncIterator] = async function* () {
            for (const extra of flags)
              decisions.push((await input.options.canUseTool!('Bash', { command: 'npm test' }, { signal: new AbortController().signal, ...extra } as never)).behavior)
            yield result as never
          }
          return q
        })
        const { engine, close } = await bind(questions, 'accept_edits', 'ask')
        try {
          const prompts: Array<{ options: string[]; reason?: string }> = []
          let first = true
          questions.on('pending', ({ requestId, questions: asked, approval }) => {
            prompts.push({ options: asked[0].options.map((option) => option.id), ...(approval?.reason ? { reason: approval.reason } : {}) })
            // "Always" to the first, plain request only.
            questions.submitAnswers(requestId, { permission: first ? 'allow_always' : 'reject' }, { kind: 'user' })
            first = false
          })
          await service.chat(chatInput(home, 'accept_edits'))
          // Plain, four flagged (asked, no "always"), plain again (answered by the rule).
          expect(decisions).toEqual(['allow', 'deny', 'deny', 'deny', 'deny', 'allow'])
          expect(prompts.map((entry) => entry.options.join())).toEqual(['allow,allow_always,reject', 'allow,reject', 'allow,reject', 'allow,reject', 'allow,reject'])
          expect(prompts[3]!.reason).toContain('Path is outside the allowed folders')
          expect(engine.approvals.listRules('thread')).toHaveLength(1)
        } finally {
          close()
        }
      })

      it('offers no "always" on Claude Code\'s own safety prompt under Full access, and a rule made under Ask does not answer it', async () => {
        const decisions: string[] = []
        const { service, home, questions } = fixture((input) => {
          const q = fakeQuery()
          q[Symbol.asyncIterator] = async function* () {
            decisions.push((await input.options.canUseTool!('Bash', { command: 'npm test' }, { signal: new AbortController().signal } as never)).behavior)
            yield result as never
          }
          return q
        })
        const { engine, state, close } = await bind(questions, 'ask', 'ask')
        try {
          const prompts: Array<{ prompt: string; options: string[] }> = []
          questions.on('pending', ({ requestId, questions: asked }) => {
            prompts.push({ prompt: asked[0].prompt, options: asked[0].options.map((option) => option.id) })
            questions.submitAnswers(requestId, { permission: asked[0].options.some((option) => option.id === 'allow_always') ? 'allow_always' : 'reject' }, { kind: 'user' })
          })
          // Under Ask the user says "always" to this command...
          await service.chat(chatInput(home, 'ask'))
          expect(decisions).toEqual(['allow'])
          expect(engine.approvals.listRules('thread')).toHaveLength(1)
          // ...and later the thread runs under Full access, where only Claude Code's own check can still ask.
          state.permissionMode = 'full'
          state.approvals = 'grants'
          await service.chat(chatInput(home, 'full'))
          expect(decisions).toEqual(['allow', 'deny'])
          expect(prompts).toHaveLength(2)
          expect(prompts[1]!.prompt).toMatch(/^Claude Code asks even in Full access: its own safety check\./)
          expect(prompts[1]!.options).toEqual(['allow', 'reject'])
        } finally {
          close()
        }
      })
    })

    it('runs Full access as Auto-accept edits when the project\'s Claude Code settings forbid bypassing permissions', async () => {
      const home = mkdtempSync(join(tmpdir(), 'claude-bypass-'))
      homes.push(home)
      mkdirSync(join(home, '.claude'), { recursive: true })
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } }))
      const seen: Options[] = []
      const { service } = fixture((input) => { seen.push(input.options); return fakeQuery([result]) })
      await service.chat(chatInput(home, 'full'))
      expect(seen[0]).toMatchObject({ permissionMode: 'acceptEdits' })
      expect(seen[0]).not.toHaveProperty('allowDangerouslySkipPermissions')
    })
  })
  it('bridges Claude AskUserQuestion answers into vendor tool input', async () => {
    let decision: unknown
    const { service, home, questions } = fixture((input) => {
      const q = fakeQuery()
      q[Symbol.asyncIterator] = async function* () {
        decision = await input.options.canUseTool!(
          'AskUserQuestion',
          { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
          { signal: new AbortController().signal } as never
        )
        yield result as never
      }
      return q
    })
    questions.on('pending', ({ requestId }) => questions.submitAnswers(requestId, { '0': 'Yes' }))
    await service.chat(chatInput(home))
    expect(decision).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'Continue?': 'Yes' } }
    })
  })
  it('refuses unsupported image formats explicitly', async () => {
    const query = vi.fn(() => fakeQuery([result]))
    const { service, home } = fixture(query)
    await expect(
      service.chat({
        ...chatInput(home),
        images: [{ name: 'bitmap', mimeType: 'image/bmp', data: 'AA==' }]
      })
    ).rejects.toThrow(/Unsupported Claude image/)
    expect(query).not.toHaveBeenCalled()
  })
  it('prevents concurrent same-thread turns even while authentication is pending', async () => {
    const { home } = fixture(() => fakeQuery())
    let finish!: (value: string) => void
    // Every sign-in check of the turn waits on the same pending answer.
    const pending = new Promise<string>((resolve) => {
      finish = resolve
    })
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: join(home, 'claude') }),
      live: false,
      query: () => fakeQuery([result]),
      runAuth: () => pending
    })
    const first = service.chat(chatInput(home))
    await expect(service.chat(chatInput(home))).rejects.toThrow(/already running/)
    finish(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    await first
  })
  it('does not persist successful-looking sessions after stop', async () => {
    const { service, home, settings } = fixture(() => {
      const q = fakeQuery()
      q[Symbol.asyncIterator] = async function* () {
        service.stop()
        yield result as never
      }
      return q
    })
    await expect(service.chat(chatInput(home))).rejects.toThrow()
    expect(settings().sessions).toBeUndefined()
  })
  it('cancels a pending permission question on turn abort', async () => {
    const controller = new AbortController()
    let decision: unknown
    const { service, home, questions } = fixture((input) => {
      const q = fakeQuery()
      q[Symbol.asyncIterator] = async function* () {
        decision = await input.options.canUseTool!('Bash', { command: 'touch file' }, {
          signal: controller.signal
        } as never)
        yield result as never
      }
      return q
    })
    questions.on('pending', () => controller.abort())
    await expect(service.chat({ ...chatInput(home), signal: controller.signal })).rejects.toThrow()
    expect(decision).toMatchObject({ behavior: 'deny' })
    expect(questions.listAllPending()).toEqual([])
  })

  it('fences a late authentication response after stop', async () => {
    const { home, settings } = fixture(() => fakeQuery())
    let finish!: (value: string) => void
    const query = vi.fn(() => fakeQuery([result]))
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: join(home, 'claude') }),
      live: false,
      query,
      runAuth: () =>
        new Promise((resolve) => {
          finish = resolve
        })
    })
    const turn = service.chat(chatInput(home))
    service.stop()
    finish(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    await expect(turn).rejects.toThrow()
    expect(query).not.toHaveBeenCalled()
    expect(settings().sessions).toBeUndefined()
  })
  it('disconnects and dismisses pending permissions during logout', async () => {
    const { service, home, questions, settings } = fixture((input) => {
      const q = fakeQuery()
      q[Symbol.asyncIterator] = async function* () {
        await input.options.canUseTool!('Bash', { command: 'touch file' }, {
          signal: new AbortController().signal
        } as never)
        yield result as never
      }
      return q
    })
    let loggedOut!: Promise<void>
    questions.on('pending', () => {
      loggedOut = service.logout()
    })
    await expect(service.chat(chatInput(home))).rejects.toThrow()
    await loggedOut
    expect(questions.listAllPending()).toEqual([])
    // The service drops its sessions; the signed-out flag is the gateway's (and its mirror's), never written here.
    expect(settings()).toMatchObject({ sessions: {} })
    expect(settings().cliDisconnected).toBeUndefined()
  })
  it('interrupts and resumes steering exactly once without replaying the original request', async () => {
    const captured: Array<{ options: Options; prompt: unknown }> = []
    const queries: Query[] = []
    const { service, home } = fixture((input) => {
      captured.push({ options: { ...input.options }, prompt: input.prompt })
      const q = fakeQuery([result])
      if (!queries.length) {
        q[Symbol.asyncIterator] = async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'vendor-session' } as never
          await new Promise((resolve) => setTimeout(resolve, 120))
          yield result as never
        }
      }
      queries.push(q)
      return q
    })
    const onSteer = vi.fn()
    const drainSteer = vi.fn().mockReturnValueOnce('new guidance').mockReturnValue(undefined)
    expect(await service.chat({ ...chatInput(home), drainSteer, onSteer })).toBe('hello\n\nhello')
    expect(onSteer).toHaveBeenCalledExactlyOnceWith('new guidance')
    expect(queries[0].interrupt).toHaveBeenCalledOnce()
    expect(captured[1].options.resume).toBe('vendor-session')
    const messages = []
    for await (const message of captured[1].prompt as AsyncIterable<{
      message: { content: string }
    }>)
      messages.push(message)
    expect(messages[0].message.content).toBe('new guidance')
  })
  it('resumes a steer when the SDK throws after the interrupted error result', async () => {
    const queries: Query[] = []
    const { service, home } = fixture(() => {
      const q = fakeQuery([result])
      if (!queries.length) {
        q[Symbol.asyncIterator] = async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'vendor-session' } as never
          await new Promise((resolve) => setTimeout(resolve, 120))
          yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], session_id: 'vendor-session' } as never
          throw new Error('Claude Code returned an error result: interrupted')
        }
      }
      queries.push(q)
      return q
    })
    const drainSteer = vi.fn().mockReturnValueOnce('new guidance').mockReturnValue(undefined)
    expect(await service.chat({ ...chatInput(home), drainSteer })).toBe('hello')
    expect(queries).toHaveLength(2)
  })
  it('keeps nested agent text and thinking out of the main reply', async () => {
    const { service, home } = fixture(() => fakeQuery([
      { type: 'stream_event', parent_tool_use_id: 'nested', session_id: 'vendor-session', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'nested secret answer' } } },
      { type: 'stream_event', parent_tool_use_id: 'nested', session_id: 'vendor-session', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'nested thinking' } } },
      result
    ]))
    const onThinking = vi.fn()
    expect(await service.chat({ ...chatInput(home), onThinking })).toBe('hello')
    expect(onThinking).not.toHaveBeenCalled()
  })

})

it.each(['low', 'medium', 'high', 'xhigh', 'max'])('passes %s effort separately from the Claude model alias', async (effort) => {
  const captured: Options[] = []
  const { service, home } = fixture(({ options }) => { captured.push(options); return fakeQuery([result]) })
  await service.chat({ ...chatInput(home), model: `opus:${effort}` })
  expect(captured[0]).toMatchObject({ model: 'opus', effort })
})

describe('Claude reasoning levels', () => {
  const opus = { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const }
  const haiku = { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] as const }

  it('lists the levels Claude Code reports, plus Ultracode where it is available, with the default', () => {
    const options = claudeModelOptions([{ ...opus, supportedEffortLevels: [...opus.supportedEffortLevels] }, { ...haiku, supportedEffortLevels: [...haiku.supportedEffortLevels] }], { opus: { defaultEffort: 'medium', ultracode: true }, haiku: { defaultEffort: 'high' } })
    expect(options).toEqual([
      { id: 'opus', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'], thinkingOff: false, defaultEffort: 'medium', effortDescriptions: { ultracode: expect.any(String) } },
      { id: 'haiku', label: 'Haiku 5.5', efforts: ['low', 'medium', 'high'], thinkingOff: false, defaultEffort: 'high' }
    ])
  })

  it('reads each model\'s default effort and Ultracode availability from get_settings during discovery', async () => {
    let current = 'default'
    const setModel = vi.fn(async (model: string) => { current = model })
    const getSettings = vi.fn(async () => ({ applied: { model: current, effort: current === 'opus' ? 'medium' : 'high', ultracodeAvailable: current === 'opus' } }))
    const { service, home } = fixture(() => Object.assign(fakeQuery(), {
      supportedModels: vi.fn(async () => [opus, haiku]),
      setModel,
      getSettings
    }) as unknown as Query)
    await service.refreshModels(home)
    expect(setModel.mock.calls.map(([model]) => model)).toEqual(['opus', 'haiku'])
    expect(service.llmProvider()?.models.map((model) => [model.id, model.efforts, model.defaultEffort])).toEqual([
      ['opus', ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'], 'medium'],
      ['haiku', ['low', 'medium', 'high'], 'high']
    ])
  })

  it.each(['settings', 'list'] as const)('keeps the available model list when discovery times out reading %s', async (phase) => {
    const query = Object.assign(fakeQuery(), {
      supportedModels: vi.fn(async () => [opus, haiku]),
      setModel: vi.fn(async () => {}),
      getSettings: vi.fn(() => new Promise(() => {}))
    })
    if (phase === 'list') query.supportedModels.mockImplementation(() => new Promise(() => {}))
    const { service, home, settings } = fixture(() => query)
    await service.status()

    vi.useFakeTimers()
    try {
      const refresh = service.refreshModels(home).then(() => ({ ok: true }), (error: Error) => ({ ok: false, message: error.message }))
      await vi.advanceTimersByTimeAsync(15_000)
      if (phase === 'settings') {
        expect(await refresh).toEqual({ ok: true })
        expect(service.llmProvider()?.models.map(({ id, label }) => [id, label])).toEqual([
          ['opus', 'Opus 5.5'], ['haiku', 'Haiku 5.5']
        ])
        expect(settings().modelsRefreshedAt).toBeTruthy()
      } else {
        expect(await refresh).toEqual({ ok: false, message: 'Claude Code model discovery timed out' })
        expect(settings().models).toEqual([{ id: 'sonnet', label: 'Sonnet' }])
      }
      expect(query.close).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      service.stop()
    }
  })

  it('runs Ultracode with Claude Code\'s ultracode setting at the model\'s default effort', async () => {
    const captured: Options[] = []
    const { service, home } = fixture(({ options }) => { captured.push(options); return fakeQuery([result]) }, true, undefined, [{ id: 'opus', label: 'Opus 5.5', efforts: ['low', 'high', 'ultracode'] }])
    await service.chat({ ...chatInput(home), model: 'opus:ultracode' })
    expect(captured[0]).toMatchObject({ model: 'opus', settings: { ultracode: true } })
    expect(captured[0].effort).toBeUndefined()
  })

  it('offers Fast on the models Claude Code marks supportsFastMode, through to the instance\'s model list', () => {
    const listed = claudeModelOptions([{ ...opus, supportedEffortLevels: [...opus.supportedEffortLevels], supportsFastMode: true }, { ...haiku, supportedEffortLevels: [...haiku.supportedEffortLevels] }])
    expect(modelsWithPrefs(listed, EMPTY_PREFS).map((model) => [model.id, model.capabilities.speeds])).toEqual([['opus', ['fast']], ['haiku', undefined]])
  })

  it('runs a Fast selection with Claude Code\'s fastMode setting on the model and level chosen', async () => {
    const captured: Options[] = []
    const { service, home } = fixture(({ options }) => { captured.push(options); return fakeQuery([result]) }, true, undefined, [{ id: 'opus', label: 'Opus 5.5', efforts: ['low', 'high'], speeds: ['fast'] }])
    await service.chat({ ...chatInput(home), model: 'opus:fast:high' })
    await service.chat({ ...chatInput(home), threadId: 'other-thread', model: 'opus:high' })
    expect(captured[0]).toMatchObject({ model: 'opus', effort: 'high', settings: { fastMode: true } })
    expect(captured[1]).toMatchObject({ model: 'opus', effort: 'high' })
    expect(captured[1].settings?.fastMode).toBeUndefined()
  })

  it('runs a saved level the model does not list at the model\'s default', async () => {
    const captured: Options[] = []
    const { service, home } = fixture(({ options }) => { captured.push(options); return fakeQuery([result]) }, true, undefined, [{ id: 'haiku', label: 'Haiku 5.5', efforts: ['low', 'medium', 'high'] }])
    await service.chat({ ...chatInput(home), model: 'haiku:max' })
    expect(captured[0]).toMatchObject({ model: 'haiku' })
    expect(captured[0].effort).toBeUndefined()
    expect(captured[0].settings?.ultracode).toBeUndefined()
  })
})

describe('older Claude models', () => {
  // Made-up models: one listed live (behind an alias, with a `[…]` variant suffix) and five older ones.
  const entry = (id: string, released: string, extra: Record<string, unknown> = {}) => ({
    id, name: `Claude Ember ${id}`, short: `Ember ${id}`, maker: 'anthropic', family: 'ember', released, routes: { claude: { id } }, ...extra
  })
  const catalog = parseModelCatalog({
    format: 1,
    revision: 1,
    models: [
      entry('ember-live', '2031-01-01'),
      entry('ember-old', '2029-01-01', { older: true, routes: { claude: { id: 'ember-old-20290101' } } }),
      entry('ember-refused', '2030-03-01', { older: true }),
      entry('ember-runs', '2030-04-01', { older: true, efforts: ['low', 'high', 'ultra'] }),
      entry('ember-remapped', '2030-02-01', { older: true }),
      entry('ember-unknown', '2030-01-01', { older: true }),
      entry('ember-api', '2030-05-01', { older: true, routes: { anthropic: { id: 'ember-api' } } })
    ]
  })
  const live = { value: 'ember', resolvedModel: 'ember-live[1m]', displayName: 'Ember', description: 'Ember 9 · test model' }
  type Behaviour = { refuse?: true; fail?: true; applied?: string | null; effort?: string; hang?: true; ultracode?: true }
  /** An idle query whose `setModel` and `get_settings` act per model as `behaviour` says. */
  function olderQuery(behaviour: Record<string, Behaviour>, listed: unknown[] = [live]) {
    let current = 'ember'
    const setModel = vi.fn(async (model: string) => {
      if (behaviour[model]?.refuse) throw new Error(`API error: 400 unknown provider for model ${model} · model not changed`)
      if (behaviour[model]?.fail) throw new Error('API error: 529 overloaded')
      current = model
    })
    const getSettings = vi.fn(async () => {
      const acting = behaviour[current]
      if (acting?.hang) return new Promise(() => {})
      const model = acting?.applied === undefined ? current : acting.applied
      return { applied: { ...(model === null ? {} : { model }), ...(acting?.effort ? { effort: acting.effort } : {}), ...(acting?.ultracode ? { ultracodeAvailable: true } : {}) } }
    })
    const query = Object.assign(fakeQuery(), { supportedModels: vi.fn(async () => listed), setModel, getSettings }) as unknown as Query
    return { query, setModel, close: (query as unknown as { close: ReturnType<typeof vi.fn> }).close }
  }
  const standard: Record<string, Behaviour> = {
    'ember-runs': { effort: 'high' },
    'ember-refused': { refuse: true },
    'ember-remapped': { applied: 'ember-live' },
    'ember-unknown': { applied: null }
  }

  it('offers the models that run after the live ones, newest first, and drops refused and remapped ones', async () => {
    const first = olderQuery(standard)
    const { service, home, settings } = fixture(() => first.query, true, undefined, undefined, { modelCatalog: () => catalog })
    await service.refreshModels(home)
    await service.olderCheck
    // The live alias first (its extras), then the candidates newest first; nothing listed live and no other route.
    expect(first.setModel.mock.calls.map(([model]) => model)).toEqual(['ember', 'ember-runs', 'ember-refused', 'ember-remapped', 'ember-unknown', 'ember-old-20290101'])
    expect(service.llmProvider()?.models).toEqual([
      // The alias names the model it resolved to, for Automatic naming's ranking.
      { id: 'ember', label: 'Ember 9', efforts: undefined, resolvedId: 'ember-live' },
      { id: 'ember-runs', label: 'Ember ember-runs', efforts: ['low', 'high'], thinkingOff: false, defaultEffort: 'high', older: true },
      { id: 'ember-old-20290101', label: 'Ember ember-old', older: true }
    ])
    expect(settings().olderModels.results).toEqual({
      'ember-runs': { outcome: 'runs', defaultEffort: 'high' },
      'ember-refused': { outcome: 'refused' },
      'ember-remapped': { outcome: 'remapped', to: 'ember-live' },
      'ember-old-20290101': { outcome: 'runs' }
    })
    expect(first.close).toHaveBeenCalledOnce()
  })

  it('offers Ultracode on a model the check found when Claude Code says the model can run it', async () => {
    const check = olderQuery({ ...standard, 'ember-runs': { effort: 'high', ultracode: true } })
    const { service, home } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => catalog })
    await service.refreshModels(home)
    await service.olderCheck
    const runs = service.llmProvider()?.models.find((model) => model.id === 'ember-runs')
    expect(runs?.efforts).toEqual(['low', 'high', 'ultracode'])
    expect(runs?.effortDescriptions?.ultracode).toBeTruthy()
    expect(service.llmProvider()?.models.find((model) => model.id === 'ember-old-20290101')?.efforts).toBeUndefined()
  })

  it('checks again only the models left unknown, until Claude Code or the account changes', async () => {
    const queries = [olderQuery({ ...standard, 'ember-old-20290101': { fail: true } }), olderQuery(standard), olderQuery(standard), olderQuery(standard)]
    let next = 0
    const { service, home, binary } = fixture(() => queries[next++]!.query, true, undefined, undefined, { modelCatalog: () => catalog })
    await service.refreshModels(home)
    await service.olderCheck
    // An overloaded API is no answer: the model is not offered, and asked again next time.
    expect(service.models().map((model) => model.id)).toEqual(['ember', 'ember-runs'])
    await service.refreshModels(home)
    await service.olderCheck
    expect(queries[1]!.setModel.mock.calls.map(([model]) => model)).toEqual(['ember', 'ember-unknown', 'ember-old-20290101'])
    expect(service.models().map((model) => model.id)).toEqual(['ember', 'ember-runs', 'ember-old-20290101'])
    // An updated Claude Code (another program file) checks every candidate again.
    writeFileSync(binary, 'fixture, updated')
    await service.refreshModels(home)
    await service.olderCheck
    expect(queries[2]!.setModel.mock.calls.map(([model]) => model)).toEqual(['ember', 'ember-runs', 'ember-refused', 'ember-remapped', 'ember-unknown', 'ember-old-20290101'])
    // So does another account.
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-another-account')
    await service.refreshModels(home)
    await service.olderCheck
    expect(queries[3]!.setModel.mock.calls).toHaveLength(6)
  })

  it('saves the live list first, does not hold the refresh, and keeps what it found within its budget', async () => {
    const check = olderQuery({ ...standard, 'ember-remapped': { hang: true } })
    const { service, home, settings } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => catalog, olderCheckMs: 50 })
    await service.refreshModels(home)
    expect(settings().models.map((model: { id: string }) => model.id)).toEqual(['ember'])
    expect(service.olderCheck).toBeDefined()
    await service.olderCheck
    expect(check.close).toHaveBeenCalledOnce()
    expect(settings().olderModels.results).toEqual({ 'ember-runs': { outcome: 'runs', defaultEffort: 'high' }, 'ember-refused': { outcome: 'refused' } })
    expect(service.models().map((model) => model.id)).toEqual(['ember', 'ember-runs'])
  })

  it('offers nothing older when Claude Code reports no applied model', async () => {
    const check = olderQuery(Object.fromEntries(['ember-runs', 'ember-refused', 'ember-remapped', 'ember-unknown', 'ember-old-20290101'].map((id) => [id, { applied: null }])))
    const { service, home, settings } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => catalog })
    await service.refreshModels(home)
    await service.olderCheck
    expect(service.models().map((model) => model.id)).toEqual(['ember'])
    expect(settings().olderModels.results).toEqual({})
  })

  it('tells listeners each time it finds a model that runs, after the refresh returned', async () => {
    const check = olderQuery(standard)
    const { service, home } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => catalog })
    const changed = vi.fn(() => service.models().map((model) => model.id))
    service.hooks.changed = changed
    await service.refreshModels(home)
    expect(changed).not.toHaveBeenCalled()
    await service.olderCheck
    // One call per model that runs, each seeing it listed; refused, remapped and unknown ones change nothing.
    expect(changed.mock.results.map((call) => call.value)).toEqual([
      ['ember', 'ember-runs'],
      ['ember', 'ember-runs', 'ember-old-20290101']
    ])
  })

  it('does not offer a model Claude Code lists when its catalog route needs a newer Mousse', async () => {
    vi.stubEnv('MOUSSE_VERSION', '1.2.0')
    const limited = parseModelCatalog({
      format: 1,
      revision: 2,
      models: [
        ...catalog.models,
        entry('ember-next', '2031-02-01', { routes: { claude: { id: 'ember-next', minMousse: '1.3.0' } } }),
        entry('ember-soon', '2031-03-01', { routes: { claude: { id: 'ember-soon', minMousse: '2.0' } } }),
        entry('ember-now', '2031-04-01', { routes: { claude: { id: 'ember-now', minMousse: '1.2.0' } } })
      ]
    })
    const listed = [
      live,
      // By its alias's resolved model, by its own id with a variant suffix, and one this version handles.
      { value: 'next', resolvedModel: 'ember-next', displayName: 'Next', description: 'Ember 10 · test model' },
      { value: 'ember-soon[1m]', displayName: 'Soon', description: 'Ember 11 · test model' },
      { value: 'ember-now', displayName: 'Now', description: 'Ember 12 · test model' },
      // No catalog entry: Claude Code's own word stands.
      { value: 'custom', displayName: 'Custom', description: 'model' }
    ]
    const check = olderQuery(standard, listed)
    const { service, home } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => limited })
    await service.refreshModels(home)
    await service.olderCheck
    expect(service.models().map((model) => model.id)).toEqual(['ember', 'ember-now', 'custom', 'ember-runs', 'ember-old-20290101'])
    // Neither is switched to, for its levels or as an older model.
    expect(check.setModel.mock.calls.map(([model]) => model)).not.toContain('next')
    expect(check.setModel.mock.calls.map(([model]) => model)).not.toContain('ember-next')
    expect(check.setModel.mock.calls.map(([model]) => model)).not.toContain('ember-soon[1m]')
  })

  it('drops a saved listing when every model Claude Code lists now needs a newer Mousse', async () => {
    const limited = parseModelCatalog({
      format: 1,
      revision: 2,
      models: [...catalog.models, entry('ember-next', '2031-02-01', { routes: { claude: { id: 'ember-next', minMousse: '1.3.0' } } })]
    })
    const listed = [{ value: 'next', resolvedModel: 'ember-next', displayName: 'Next', description: 'Ember 10 · test model' }]
    const queries = [olderQuery(standard, listed), olderQuery(standard, listed)]
    let index = 0
    const { service, home } = fixture(() => queries[index++]!.query, true, undefined, undefined, { modelCatalog: () => limited })
    vi.stubEnv('MOUSSE_VERSION', '1.3.0')
    await service.refreshModels(home)
    await service.olderCheck
    expect(service.models().map((model) => model.id)).toContain('next')
    // The same listing on a Mousse below the route's limit: the saved listing goes, not just the new one.
    vi.stubEnv('MOUSSE_VERSION', '1.2.0')
    await service.refreshModels(home)
    await service.olderCheck
    expect(service.models().map((model) => model.id)).not.toContain('next')
    expect(queries[1]!.setModel.mock.calls.map(([model]) => model)).not.toContain('next')
    // An empty listing is still a fresh one, and the CLI aliases do not come back.
    expect(service.modelsRefreshedAt()).toBeDefined()
    expect(service.models().map((model) => model.id)).not.toContain('opus')
  })

  it('replaces a check still running for an earlier key with one for the new key', async () => {
    const held = olderQuery({ ...standard, 'ember-refused': { hang: true } })
    const next = olderQuery(standard)
    const queries = [held, next]
    let index = 0
    const { service, home, settings } = fixture(() => queries[index++]!.query, true, undefined, undefined, { modelCatalog: () => catalog })
    await service.refreshModels(home)
    await vi.waitFor(() => expect(held.setModel.mock.calls.map(([model]) => model)).toContain('ember-refused'))
    const first = service.olderCheck
    // Another account while the first check waits on Claude Code.
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-another-account')
    await service.refreshModels(home)
    await first
    expect(held.close).toHaveBeenCalledOnce()
    await service.olderCheck
    expect(next.setModel.mock.calls.map(([model]) => model)).toEqual(['ember', 'ember-runs', 'ember-refused', 'ember-remapped', 'ember-unknown', 'ember-old-20290101'])
    expect(next.close).toHaveBeenCalledOnce()
    expect(service.olderCheck).toBeUndefined()
    expect(settings().olderModels.results).toEqual({
      'ember-runs': { outcome: 'runs', defaultEffort: 'high' },
      'ember-refused': { outcome: 'refused' },
      'ember-remapped': { outcome: 'remapped', to: 'ember-live' },
      'ember-old-20290101': { outcome: 'runs' }
    })
  })

  describe('a newer catalog model Claude Code does not list yet', () => {
    // Claude Code still lists Ember 9 (now older in the catalog); the catalog's current Ember is 10.
    const newer = parseModelCatalog({
      format: 1,
      revision: 2,
      models: [
        entry('ember-new', '2031-06-01'),
        entry('ember-live', '2031-01-01', { older: true }),
        entry('other-live', '2031-02-01', { family: 'other' }),
        entry('ember-runs', '2030-04-01', { older: true })
      ]
    })
    const other = { value: 'other', resolvedModel: 'other-live', displayName: 'Other', description: 'Other 1 · test model' }

    it('shows it in place of the older one, which folds behind Show more but stays listed', async () => {
      const check = olderQuery({ 'ember-runs': {} }, [live, other])
      const { service, home } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => newer })
      await service.refreshModels(home)
      await service.olderCheck
      // The listed Ember 9 stays offered, so a thread that uses it keeps it selected.
      expect(service.models().map((model) => [model.id, model.older ?? false])).toEqual([
        ['ember-new', false],
        ['ember', true],
        ['other', false],
        ['ember-runs', true]
      ])
    })

    it('folds the older one when Claude Code lists both', async () => {
      const listedNew = { value: 'ember-new', displayName: 'Ember', description: 'Ember 10 · test model' }
      const check = olderQuery({ 'ember-runs': { refuse: true }, 'other-live': { refuse: true } }, [listedNew, live])
      const { service, home } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => newer })
      await service.refreshModels(home)
      await service.olderCheck
      expect(service.models().map((model) => [model.id, model.older ?? false])).toEqual([
        ['ember-new', false],
        ['ember', true]
      ])
    })

    it('leaves the listed model in the main list when the account cannot run the newer one', async () => {
      const check = olderQuery({ 'ember-new': { refuse: true }, 'ember-runs': {} }, [live, other])
      const { service, home } = fixture(() => check.query, true, undefined, undefined, { modelCatalog: () => newer })
      await service.refreshModels(home)
      await service.olderCheck
      expect(service.models().map((model) => [model.id, model.older ?? false])).toEqual([
        ['ember', false],
        ['other', false],
        ['ember-runs', true]
      ])
    })
  })

  it('runs an older model at a level its catalog entry lists', async () => {
    const captured: Options[] = []
    const check = olderQuery(standard)
    let first = true
    const { service, home } = fixture(({ options }) => {
      if (first) { first = false; return check.query }
      captured.push(options)
      return fakeQuery([result])
    }, true, undefined, undefined, { modelCatalog: () => catalog })
    await service.refreshModels(home)
    await service.olderCheck
    await service.chat({ ...chatInput(home), model: 'ember-runs:low' })
    expect(captured[0]).toMatchObject({ model: 'ember-runs', effort: 'low' })
  })
})

it('keeps standalone workspaces profile-owned even for non-path thread IDs', () => {
  const { service, home } = fixture(() => fakeQuery())
  const path = service.standaloneWorkspace('../../outside')
  expect(basename(path)).toMatch(/^[a-f0-9]{64}$/)
  expect(dirname(path)).toBe(join(home, 'providers', 'claude-subscription', 'workspaces'))
  expect(service.standaloneWorkspace('../../outside')).toBe(path)
})

const measuredResult = (input = 10, output = 5, cost = 0.1, uuid = 'usage-result') => ({
  ...result,
  uuid,
  total_cost_usd: cost,
  usage: {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: 2,
    cache_creation_input_tokens: 1
  },
  modelUsage: {
    'claude-sonnet-4-6': {
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: 2,
      cacheCreationInputTokens: 1,
      costUSD: cost,
      contextWindow: 200000
    }
  }
})

it('reports measured usage once, persists baselines and subtracts them after daemon restart', async () => {
  const { service, home, settings, runAuth } = fixture(() => fakeQuery([measuredResult()]))
  const first = vi.fn()
  await service.chat({ ...chatInput(home), onMetrics: first })
  service.commitConversation('thread', 'canonical')
  expect(first).toHaveBeenCalledOnce()
  expect(first.mock.calls[0][0].usage).toMatchObject({ input: 10, output: 5, cost: { total: 0.1 } })
  expect(settings().sessions.thread.usageBaseline.sessionId).toBe('vendor-session')
  const restarted = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: join(home, 'claude') }),
    live: false,
    runAuth,
    query: () => fakeQuery([measuredResult(14, 7, 0.15, 'next-result')])
  })
  const second = vi.fn()
  await restarted.chat({ ...chatInput(home), history: 'canonical', onMetrics: second })
  expect(second).toHaveBeenCalledOnce()
  expect(second.mock.calls[0][0].usage).toMatchObject({
    input: 4,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { total: expect.closeTo(0.05) }
  })
})

it('reports available SDK usage on failure and caller abort without committing history', async () => {
  const failed = fixture(() =>
    fakeQuery([
      { ...measuredResult(), subtype: 'error_during_execution', is_error: true, errors: ['failed'] }
    ])
  )
  const onFailure = vi.fn()
  await expect(
    failed.service.chat({ ...chatInput(failed.home), onMetrics: onFailure })
  ).rejects.toThrow('failed')
  expect(onFailure).toHaveBeenCalledOnce()
  expect(onFailure.mock.calls[0][0].usage.input).toBe(10)
  expect(failed.settings().sessions.thread.historyKey).toBeUndefined()
  const controller = new AbortController()
  const aborted = fixture(() => {
    const q = fakeQuery()
    q[Symbol.asyncIterator] = async function* () {
      controller.abort()
      yield measuredResult() as never
    }
    return q
  })
  const onAbort = vi.fn()
  await expect(
    aborted.service.chat({
      ...chatInput(aborted.home),
      signal: controller.signal,
      onMetrics: onAbort
    })
  ).rejects.toThrow()
  expect(onAbort).toHaveBeenCalledOnce()
  expect(onAbort.mock.calls[0][0].usage.input).toBe(10)
  expect(aborted.settings().sessions.thread.historyKey).toBeUndefined()
})

it('forces host review of every call only for a read-only child', async () => {
  const decisions: unknown[] = []
  const { service, home } = fixture(({ options }) => {
    const q = fakeQuery()
    q[Symbol.asyncIterator] = async function* () {
      decisions.push(
        await options.hooks!.PreToolUse![0].hooks[0](
          {
            hook_event_name: 'PreToolUse',
            tool_use_id: 'native-read',
            tool_name: 'Read',
            tool_input: { file_path: 'package.json' }
          } as never,
          'native-read',
          { signal: new AbortController().signal }
        )
      )
      yield result as never
    }
    return q
  })
  await service.chat(chatInput(home))
  await service.chat({ ...chatInput(home), child: { readOnly: true } })
  expect(decisions[0]).toEqual({})
  expect(decisions[1]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
})

it('records successful official file edits only once without asking', async () => {
  const { service, home } = fixture(({ options }) => {
    const q = fakeQuery()
    q[Symbol.asyncIterator] = async function* () {
      const pre = options.hooks!.PreToolUse![0].hooks[0]
      const post = options.hooks!.PostToolUse![0].hooks[0]
      const event = {
        hook_event_name: 'PreToolUse',
        tool_use_id: 'native-write',
        tool_name: 'Write',
        tool_input: { file_path: 'written' }
      }
      expect(
        await pre(event as never, 'native-write', { signal: new AbortController().signal })
      ).toEqual({})
      writeFileSync(join(home, 'written'), 'one\ntwo')
      await post({ ...event, hook_event_name: 'PostToolUse' } as never, 'native-write', {
        signal: new AbortController().signal
      })
      await post({ ...event, hook_event_name: 'PostToolUse' } as never, 'native-write', {
        signal: new AbortController().signal
      })
      yield result as never
    }
    return q
  })
  const onLineEdits = vi.fn()
  await service.chat({ ...chatInput(home), onLineEdits })
  expect(onLineEdits).toHaveBeenCalledExactlyOnceWith(2)
})

// #595: Claude Code keeps its own tools' results in its session file. Mousse's hook hands back each result with the
// thread's secrets hidden (`updatedToolOutput`), read at that moment (a secret given mid-turn included), so neither
// the model nor that file gets the value. tests/live/claudeSecretSessionFile.test.ts checks the real file.
it("hides the thread's secrets in its own tools' results before Claude Code keeps them", async () => {
  const SECRET = 'ghp_UnitCheckSecretValue0123456789'
  let given = false
  const outputs: unknown[] = []
  const { service, home } = fixture(({ options }) => {
    const q = fakeQuery()
    q[Symbol.asyncIterator] = async function* () {
      const post = options.hooks!.PostToolUse![0].hooks[0]
      const fire = async (id: string, tool: string, response: unknown) => {
        outputs.push(await post({ hook_event_name: 'PostToolUse', tool_use_id: id, tool_name: tool, tool_input: {}, tool_response: response } as never, id, { signal: new AbortController().signal }))
      }
      // Before the secret is given, nothing is rewritten.
      await fire('before', 'Read', { type: 'text', file: { filePath: 'GH_TOKEN', content: `     1\t${SECRET}\n` } })
      given = true
      await fire('read', 'Read', { type: 'text', file: { filePath: 'GH_TOKEN', content: `     1\t${SECRET}\n` } })
      await fire('bash', 'Bash', { stdout: `token: ${SECRET}`, stderr: '', interrupted: false })
      await fire('plain', 'Bash', 'nothing secret here')
      yield result as never
    }
    return q
  })
  const masker = (text: string) => text.split(SECRET).join('[secret GH_TOKEN hidden]')
  await service.chat({ ...chatInput(home), secretMasker: () => (given ? masker : undefined) })
  expect(outputs[0]).toEqual({})
  expect(outputs[1]).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { type: 'text', file: { filePath: 'GH_TOKEN', content: '     1\t[secret GH_TOKEN hidden]\n' } } } })
  expect(outputs[2]).toMatchObject({ hookSpecificOutput: { updatedToolOutput: { stdout: 'token: [secret GH_TOKEN hidden]' } } })
  expect(outputs[3]).toEqual({})
})


it('resumes the same Claude session, with no replayed history, when the model changes', async () => {
  const inputs: Array<{ options: Options; prompt: unknown }> = []
  const { service, home } = fixture((input) => { inputs.push(input); return fakeQuery([result]) })
  await service.chat(chatInput(home))
  service.commitConversation('thread', 'full canonical history')
  await service.chat({ ...chatInput(home), model: 'opus:medium', history: 'full canonical history' })
  expect(inputs[1].options).toMatchObject({ model: 'opus', effort: 'medium', resume: 'vendor-session' })
  const prompt: unknown[] = []
  for await (const message of inputs[1].prompt as AsyncIterable<unknown>) prompt.push(message)
  expect(JSON.stringify(prompt)).not.toContain('full canonical history')
  expect(JSON.stringify(prompt)).not.toContain('Previous conversation')
})

it('reports the vendor OAuth refresh lock as recoverable without committing a session', async () => {
  const { service, home, settings } = fixture(() => fakeQuery([{
    ...result, subtype: 'error_during_execution', is_error: true,
    errors: ['Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh.']
  }]))
  await expect(service.chat(chatInput(home))).rejects.toMatchObject({
    code: 'claude_subscription_auth_refresh_busy', errorInfo: { category: 'unavailable', retryable: true }
  })
  expect(settings().sessions?.thread).toBeUndefined()
})

describe('a plan usage limit (one-shot query)', () => {
  const rejected = (extra: Record<string, unknown> = {}) => ({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600, ...extra },
    uuid: 'event',
    session_id: 'vendor-session'
  })
  const init = { type: 'system', subtype: 'init', session_id: 'vendor-session' }
  const failure = (extra: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['limit'], session_id: 'vendor-session', ...extra })

  it('a rejected window followed by an error result fails with the typed limit and its reset', async () => {
    const { service, home } = fixture(() => fakeQuery([init, rejected(), failure()]))
    const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { provider: 'claude', limitKind: 'five_hour', estimated: false }, errorInfo: { retryable: false } })
    expect(readUsageLimit(error)?.resetsAt).toBeDefined()
  })

  it('a rejected window followed by a success is no error', async () => {
    const { service, home } = fixture(() => fakeQuery([init, rejected(), result]))
    expect(await service.chat(chatInput(home))).toBe('hello')
  })

  it('an unrelated api failure after a rejected window stays a plain failure', async () => {
    const { service, home } = fixture(() => fakeQuery([init, rejected(), failure({ api_error_status: 503, errors: ['overloaded'] })]))
    const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect((error as Error).message).toBe('overloaded')
  })

  /** A query that shows a rejected window and then says nothing until it is interrupted or closed. */
  function heldQuery() {
    const q = fakeQuery()
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    q[Symbol.asyncIterator] = async function* () {
      yield init as never
      yield rejected() as never
      await released
      yield failure({ errors: ['interrupted'], terminal_reason: 'aborted_streaming' }) as never
    }
    vi.mocked(q.interrupt).mockImplementation(async () => release())
    vi.mocked(q.close).mockImplementation(() => release())
    return q
  }

  it('a turn Claude Code holds after a rejected window is interrupted and fails with the limit', async () => {
    const q = heldQuery()
    const { service, home } = fixture(() => q, true, 150)
    const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
    expect(q.interrupt).toHaveBeenCalledOnce()
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { limitKind: 'five_hour', estimated: false } })
  })

  it('a turn that goes on after a rejected window is not interrupted by the hold timer', async () => {
    const q = fakeQuery()
    q[Symbol.asyncIterator] = async function* () {
      yield init as never
      yield rejected({ rateLimitType: 'seven_day_opus' }) as never
      yield { type: 'assistant', session_id: 'vendor-session', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] } } as never
      // A long tool: far longer than the hold, with no frame.
      await new Promise((resolve) => setTimeout(resolve, 500))
      yield result as never
    }
    const { service, home } = fixture(() => q, true, 150)
    expect(await service.chat(chatInput(home))).toBe('hello')
    expect(q.interrupt).not.toHaveBeenCalled()
  })

  it('a later failure that is not a limit stays a plain failure after the turn went on', async () => {
    const assistantText = { type: 'assistant', session_id: 'vendor-session', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }
    const { service, home } = fixture(() => fakeQuery([init, rejected(), assistantText, failure({ api_error_status: null, errors: ['connection dropped'] })]))
    const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect((error as Error).message).toBe('connection dropped')
  })

  it('a held turn whose stream ends without a result after the interrupt still fails with the limit', async () => {
    for (const how of ['ends', 'throws'] as const) {
      const q = fakeQuery()
      let release!: () => void
      const released = new Promise<void>((resolve) => (release = resolve))
      q[Symbol.asyncIterator] = async function* () {
        yield init as never
        yield rejected() as never
        await released
        if (how === 'throws') throw new Error('Claude Code process exited')
      }
      vi.mocked(q.interrupt).mockImplementation(async () => release())
      const { service, home } = fixture(() => q, true, 150)
      const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
      expect(q.interrupt).toHaveBeenCalledOnce()
      expect(error, how).toMatchObject({ code: 'provider_usage_limit', details: { limitKind: 'five_hour', estimated: false } })
    }
  })

  it('a user Stop during the hold cancels the turn and Mousse never interrupts it', async () => {
    const q = heldQuery()
    const { service, home } = fixture(() => q, true, 600)
    const stop = new AbortController()
    const turn = service.chat({ ...chatInput(home), signal: stop.signal })
    await vi.waitFor(() => expect(vi.mocked(q.close)).not.toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 150))
    stop.abort()
    const error = await turn.catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect(q.interrupt).not.toHaveBeenCalled()
  })

  it('the next turn resumes the session the limit ended', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const { service, home } = fixture((input) => {
      inputs.push(input)
      return inputs.length === 1 ? fakeQuery([init, rejected(), failure()]) : fakeQuery([result])
    })
    await expect(service.chat({ ...chatInput(home), history: 'H1' })).rejects.toMatchObject({ code: 'provider_usage_limit' })
    // The adapter reports the history the failed turn left: H1 and its request.
    service.commitFailed('thread', 'H1 + request')
    await service.chat({ ...chatInput(home), history: 'H1 + request' })
    expect(inputs[1].options.resume).toBe('vendor-session')
  })

  it('a limit read only from the result text also keeps the session for the next turn', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const body = failure({ errors: ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Usage limit reached (reset after 1h)"}}'] })
    const { service, home } = fixture((input) => {
      inputs.push(input)
      return inputs.length === 1 ? fakeQuery([init, body]) : fakeQuery([result])
    })
    const error = await service.chat({ ...chatInput(home), history: 'H1' }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { estimated: false } })
    service.commitFailed('thread', 'H1 + request')
    await service.chat({ ...chatInput(home), history: 'H1 + request' })
    expect(inputs[1].options.resume).toBe('vendor-session')
  })

  it('a provider refusal fails the turn with the provider\'s status and message', async () => {
    const { service, home } = fixture(() => fakeQuery([init, failure({ api_error_status: 400, errors: ['API Error: 400 messages.3.content.0: tool_use ids were found without tool_result blocks'] })]))
    const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_api_error', message: '400 · messages.3.content.0: tool_use ids were found without tool_result blocks', details: { provider: 'claude', status: 400 } })
  })

  // Hand-authored frames: the result's shape follows Claude Code's `API Error: <reason>` text for a request that got no
  // HTTP answer, with the retries it made first (`api_retry`, `error_status: null`).
  it('an unreachable provider fails the turn with what Claude Code said and the retries it made, never a generic line', async () => {
    const retry = (attempt: number) => ({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown', session_id: 'vendor-session' })
    const said = 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)'
    const { service, home } = fixture(() => fakeQuery([init, retry(1), retry(10), { type: 'result', subtype: 'success', is_error: true, result: said, session_id: 'vendor-session' }]))
    const retries: unknown[] = []
    const error = await service.chat({ ...chatInput(home), onRetry: (detail) => retries.push(detail) }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'provider_unavailable',
      message: 'Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)',
      errorInfo: { category: 'unavailable' },
      details: { provider: 'claude', retries: { attempt: 10, max: 10 } }
    })
    expect(providerFailureText(error as AppError)).toBe('[provider_unavailable] Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED) (after 10/10 retries)')
    expect(retries.at(-1)).toMatchObject({ attempt: 10, maxAttempts: 10, cause: 'connection error' })
  })

  it('a failure that is not recognisably the provider\'s stays an internal error, so its text is not shown', async () => {
    const { service, home } = fixture(() => fakeQuery([init, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['TypeError: x is undefined\n    at run (cli.js:1:2)'], session_id: 'vendor-session' }]))
    const error = await service.chat(chatInput(home)).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(AppError)
  })

  it('a failure that is not a limit saves no session, even when a rejected window was seen earlier', async () => {
    const inputs: Array<{ options: Options; prompt: unknown }> = []
    const assistantText = { type: 'assistant', session_id: 'vendor-session', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }
    const { service, home } = fixture((input) => {
      inputs.push(input)
      return inputs.length === 1 ? fakeQuery([init, rejected(), assistantText, failure({ api_error_status: 503, errors: ['overloaded'] })]) : fakeQuery([result])
    })
    await expect(service.chat({ ...chatInput(home), history: 'H1' })).rejects.toThrow('overloaded')
    service.commitFailed('thread', 'H1 + request')
    await service.chat({ ...chatInput(home), history: 'H1 + request' })
    expect(inputs[1].options.resume).toBeUndefined()
  })
})

// Each turn waits for a `claude auth status` of its own (`turnSignIn`): the one its setup started (`warm`, while the
// workspace and snapshots are prepared) or the one its start ran because the last was due. Neither runs twice, and a
// reading taken before the turn, or under another account subject, never stands for it.
describe("a Claude turn's own sign-in check", () => {
  it('counts one check per turn, two when the account changed after the turn\'s setup checked it', async () => {
    const { accountSubject, saveKey } = managedDropIn()
    saveKey('first-fixture-key')
    const query = vi.fn(() => fakeQuery([result]))
    const f = fixture(query, true, undefined, undefined, { accountSubject })
    const checks = () => f.runAuth.mock.calls.length
    try {
      const turns: Array<{ case: string; warm: boolean; change?: string; checks: number }> = [
        { case: 'first turn, no reading yet: the due check is the turn\'s', warm: false, checks: 1 },
        { case: 'no warm: the last turn\'s reading is not this one\'s', warm: false, checks: 1 },
        { case: 'warmed: the setup\'s check is the turn\'s', warm: true, checks: 1 },
        { case: 'warmed, then the key changed: the turn checks again', warm: true, change: 'second-fixture-key', checks: 2 }
      ]
      const seen: Array<{ case: string; checks: number }> = []
      for (const turn of turns) {
        const before = checks()
        if (turn.warm) f.service.warm('thread')
        if (turn.change) {
          await vi.waitFor(() => expect(checks()).toBe(before + 1))
          saveKey(turn.change)
        }
        const reply = await f.service.chat(chatInput(f.home)).catch((error: Error) => `${turn.case}: ${error.message}`)
        expect(reply).toBe('hello')
        seen.push({ case: turn.case, checks: checks() - before })
      }
      expect(seen).toEqual(turns.map((turn) => ({ case: turn.case, checks: turn.checks })))
    } finally {
      await f.service.stop()
    }
  })
})
