import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, sep } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usageLimitError } from '../../src/mms/orchestrator/providerErrors'
import { UserQuestionService, type ApprovalTag } from '../../src/mms/orchestrator/UserQuestionService'
import { approvalFingerprint } from '../../src/mms/run/approvalFingerprint'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { CodexAppServerExitedError } from '../../src/mms/harness/vendors/codex/CodexAppServerClient'
import { CodexTurnFailure, createCodexProviderService, type CodexChatInput, type CodexProviderService, type CodexServiceDependencies } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import { STOP_GRACE_MS } from '../../src/mms/harness/stopProcesses'
import { decideUsageLimit } from '../../src/mms/run/pausePolicy'
import { codexRulesUnavailable } from '../../src/mms/harness/vendors/codex/childPolicy'
import { codexBotSandboxSupport } from '../../src/mms/harness/vendors/codex/botSandbox'
import { botSandboxSystemLine } from '../../src/shared/bots/personal/sandbox'
import { CodexAdapter } from '../../src/mms/harness/drivers/codex/adapter'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { CODEX_BOT_UNSANDBOXED_REFUSAL } from '../../src/mms/harness/vendors/codex/botApprovals'
import { CODEX_BOT_FEATURES_OFF, CODEX_BOT_PROFILE, CODEX_MACOS_PROGRAM_FOLDERS } from '../../src/mms/harness/vendors/codex/childPolicy'
import { CODEX_MANAGED_VERSION } from '../../src/mms/harness/vendors/codex/release'
import { CODEX_BOT_SETUP_UNREADABLE_TEXT, codexBotSettingText } from '../../src/shared/harness/codexBotRefusals'
import type { NeutralTool } from '../../src/shared/harness/tools'
import type { BotSandboxPolicy, BotSandboxUnavailable } from '../../src/shared/bots/personal/sandbox'
import type { AdapterHost, TurnControl, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { mousseOrchestrationInstructions } from '../../src/mms/run/mcp/instructions'
import { CODEX_APP_SERVER_BOUNDARY, replayCodexAppServer, replayCodexEnv } from '../../src/mms/run/testkit/codexAppServerReplay'
import { parseTranscript, readTranscript, ReplayTransport, type TranscriptFrame } from '../../src/mms/run/testkit/ReplayTransport'
import { CODEX_CAPS } from '../../src/mms/harness/drivers/codex'
import { holdControl, type HoldControl } from '../support/steerHoldControl'
import type { PendingUserQuestions, UserQuestionAnswers } from '../../src/shared/types'
import { serializeAppError, type AppError } from '../../src/shared/errors'
import { transcriptSink } from '../support/transcriptSink'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

// ----- transcript frames (codex app-server JSON-RPC lines) -----------------------------------

const T = 'thr-1'
const out = (frame: unknown): TranscriptFrame => ({ dir: 'out', frame })
const inn = (frame: unknown): TranscriptFrame => ({ dir: 'in', frame })
const cue = (frame: unknown): TranscriptFrame => ({ dir: 'cue', frame })
const note = (method: string, params: unknown): TranscriptFrame => inn({ method, params })
const text = (value: string) => [{ type: 'text', text: value, text_elements: [] }]
const SUPERVISED = { type: 'readOnly', networkAccess: false }

/**
 * A new process: `initialize`, the sign-in check and, before the first turn, the check whether the server
 * lists a thread's helpers by ancestor. This server ignores the filters (it answers a listing), so Codex's
 * helpers are tracked from the thread's items alone.
 */
const NIL_THREAD = '00000000-0000-0000-0000-000000000000'
/** What the replayed Codex says it is at `initialize`: the version Mousse runs. */
const REPLAY_USER_AGENT = `codex_cli_rs/${CODEX_MANAGED_VERSION} (Mac OS 15.0.0; arm64) unknown (mousse; 0.1.1)`
function handshake(firstId = 1, probe = true): TranscriptFrame[] {
  return [
    out({ id: firstId, method: 'initialize', params: { clientInfo: { name: 'mousse', title: 'Mousse', version: '0.1.1' }, capabilities: { experimentalApi: true, requestAttestation: false } } }),
    inn({ id: firstId, result: { userAgent: REPLAY_USER_AGENT, codexHome: '/home/replay/.codex', platformFamily: 'unix', platformOs: 'macos' } }),
    out({ method: 'initialized' }),
    ...(probe
      ? [
          out({ id: firstId + 1, method: 'account/read', params: { refreshToken: false } }),
          inn({ id: firstId + 1, result: { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true } }),
          out({ id: firstId + 2, method: 'thread/list', params: { parentThreadId: NIL_THREAD, ancestorThreadId: NIL_THREAD, limit: 1 } }),
          inn({ id: firstId + 2, result: { data: [], nextCursor: null } })
        ]
      : [])
  ]
}

const threadParams = (extra: Record<string, unknown> = {}) => ({
  approvalPolicy: 'untrusted',
  sandbox: 'read-only',
  model: 'gpt-x',
  modelProvider: 'openai',
  config: { model_provider: 'openai' },
  ...extra
})
const threadResult = (thread = T, modelProvider = 'openai') => ({ thread: { id: thread }, model: 'gpt-x', modelProvider, cwd: '/w' })

function threadStart(id: number, params = threadParams(), thread = T): TranscriptFrame[] {
  return [out({ id, method: 'thread/start', params }), inn({ id, result: threadResult(thread) })]
}

function turnStart(id: number, prompt: string, turn = 'turn-1', extra: Record<string, unknown> = {}): TranscriptFrame[] {
  return [
    out({ id, method: 'turn/start', params: { summary: 'auto', threadId: T, input: text(prompt), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x', ...extra } }),
    inn({ id, result: { turn: { id: turn, status: 'inProgress', error: null, items: [] } } }),
    note('turn/started', { threadId: T, turn: { id: turn, status: 'inProgress', error: null } })
  ]
}

function message(id: string, chunks: string[], turn = 'turn-1'): TranscriptFrame[] {
  return [
    note('item/started', { threadId: T, turnId: turn, item: { type: 'agentMessage', id, text: '' } }),
    ...chunks.map((delta) => note('item/agentMessage/delta', { threadId: T, turnId: turn, itemId: id, delta })),
    note('item/completed', { threadId: T, turnId: turn, item: { type: 'agentMessage', id, text: chunks.join('') } })
  ]
}

const completed = (status: string, turn = 'turn-1', error: unknown = null): TranscriptFrame =>
  note('turn/completed', { threadId: T, turn: { id: turn, status, error } })

function transport(frames: TranscriptFrame[], onCue?: (frame: unknown) => void | Promise<void>): ReplayTransport {
  const header = { kind: 'transcript', adapter: 'codex', scenario: 'unit', boundary: CODEX_APP_SERVER_BOUNDARY, recordedAt: 'hand-authored', version: 1 }
  return new ReplayTransport(parseTranscript([header, ...frames].map((line) => JSON.stringify(line)).join('\n')), { onCue, stallMs: 2_000 })
}

// ----- adapter harness -----------------------------------------------------------------------

let home: string
let work: string
let env: () => NodeJS.ProcessEnv
let questions: UserQuestionService
const services: CodexProviderService[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-codex-adapter-'))
  env = replayCodexEnv(home)
  work = join(home, 'work')
  mkdirSync(work)
  questions = new UserQuestionService()
})
afterEach(() => {
  for (const service of services.splice(0)) service.stop()
  questions.shutdown()
  rmSync(home, { recursive: true, force: true })
})

const settingsPath = () => join(home, 'providers', 'codex', 'settings.json')

function service(replay: ReplayTransport, settings: Record<string, unknown> = {}): CodexProviderService {
  const binary = join(home, 'codex')
  writeFileSync(binary, '#!/bin/sh\nexit 0\n')
  chmodSync(binary, 0o755)
  mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
  writeFileSync(settingsPath(), JSON.stringify({ binaryPath: binary, models: [{ id: 'gpt-x', label: 'GPT X' }], ...settings }))
  const created = createCodexProviderService(home, questions, { launch: replayCodexAppServer(replay) }, { env, launch: () => ({ binaryPath: binary }) })
  services.push(created)
  return created
}

function input(overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    runId: 'run-1',
    attemptId: 'attempt-1',
    threadId: 'thread-1',
    cwd: work,
    instanceId: 'codex',
    model: 'gpt-x',
    llmProvider: 'codex',
    modelPinned: true,
    mode: 'agent',
    permissionMode: 'ask',
    prompt: 'hello',
    messages: [],
    signal: new AbortController().signal,
    ...overrides
  }
}

function recordingSink(): TurnSink & { calls: Array<[string, unknown]> } {
  const calls: Array<[string, unknown]> = []
  const record = (name: string) => (value?: unknown) => void calls.push([name, value])
  return {
    calls,
    text: record('text'),
    thinking: record('thinking'),
    tool: record('tool'),
    nativeMessages: record('nativeMessages'),
    compaction: record('compaction'),
    retry: record('retry'),
    progress: record('progress'),
    usage: record('usage'),
    providerRef: record('providerRef'),
    steerAccepted: record('steerAccepted'),
    providerMetrics: record('providerMetrics'),
    lineEdits: record('lineEdits')
  }
}

/** A host whose turn bridge attaches `mcp` with Mousse's session text, or attaches nothing. */
function host(mcp: { url: string; token: string } | null = null): AdapterHost {
  return {
    tools: {},
    bridge: { mcp, turnToken: 'turn-1', sessionInstructions: mcp ? mousseOrchestrationInstructions() : '', turnPreamble: '', userMcp: 'native' },
    context: {
      recoverOverflow: () => null,
      prepareNativeContext: () => null,
      nativeHistoryAfterTurn: (reply) => `history+${reply}`
    }
  }
}

function control(steers: string[] = []): TurnControl {
  return { drainSteer: () => steers.shift(), heartbeat: () => {} }
}

/** Answers every question Mousse asks with `answer(request)`. */
function answerQuestions(answer: (request: PendingUserQuestions & { threadId: string }) => UserQuestionAnswers) {
  const asked: Array<PendingUserQuestions & { threadId: string }> = []
  questions.on('pending', (request: PendingUserQuestions & { threadId: string }) => {
    asked.push(request)
    questions.submitAnswers(request.requestId, answer(request), { kind: 'user' })
  })
  return asked
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex')

describe('CodexAdapter', () => {
  it('declares native steer and reports its context', async () => {
    const adapter = new CodexAdapter(() => null)
    expect(adapter.driver).toBe('codex')
    expect(adapter.capabilities).toEqual({
      steer: 'native',
      // On the steer hold: Codex reports a tool when it starts, and a held steer waits out S4's 232 ms window after it.
      steerBoundary: 'start',
      steerSettleMs: 232,
      interrupt: true,
      rollback: 'none',
      fork: 'portable',
      events: 'rich',
      containment: 'weak',
      historyInjection: 'prompt',
      mcp: true,
      childPolicy: 'enforced'
    })
    expect(adapter.describe('gpt-x')).toEqual({ contextUsage: 'reported' })
    expect(adapter.configured()).toBe(false)
    expect(await adapter.interrupt({ provider: 'codex', sessionId: T })).toBe('not_active')
    expect(await adapter.forkSession({ provider: 'codex' }, 1)).toBeNull()
  })

  it('records a Mousse subagent call and its result on the tool events, and no other MCP call', async () => {
    const mcp = (id: string, server: string, tool: string, extra: Record<string, unknown>) => ({ type: 'mcpToolCall', id, server, tool, ...extra })
    const delegated = mcp('sub-1', 'mousse', 'delegate_task', { arguments: { title: 'API reviewer', prompt: 'SECRET PROMPT', workspace: 'shared' } })
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { ...delegated, status: 'inProgress' } }),
      note('item/completed', {
        threadId: T,
        turnId: 'turn-1',
        item: { ...delegated, status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify({ delegationId: 'd1', childThreadId: 't1', note: 'Started. LONG NOTE' }) }] } }
      }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: mcp('other-1', 'tracker', 'delegate_task', { arguments: { title: 'x' }, status: 'inProgress' }) }),
      note('item/completed', { threadId: T, turnId: 'turn-1', item: mcp('other-1', 'tracker', 'delegate_task', { arguments: { title: 'x' }, status: 'completed' }) }),
      ...message('msg-1', ['ok']),
      completed('completed')
    ])
    const adapter = new CodexAdapter(() => service(replay))
    const sink = recordingSink()
    const result = await adapter.startTurn(input(), sink, control(), host())
    replay.assertDone()
    // The drained-turn proof counts the calls Codex announced on Mousse's server only, each completed by Codex.
    expect(result.drain).toEqual({ mousseCalls: 1, toolsSettled: true })
    const tools = sink.calls.filter(([name]) => name === 'tool').map(([, event]) => event as Record<string, unknown>)
    expect(tools[0]).toMatchObject({ phase: 'start', callId: 'sub-1', input: { title: 'API reviewer' } })
    expect(tools[0]).not.toHaveProperty('response')
    expect(tools[1]).toMatchObject({ phase: 'complete', callId: 'sub-1', input: { title: 'API reviewer' } })
    expect(JSON.parse(tools[1]!.response as string)).toEqual({ delegationId: 'd1', childThreadId: 't1' })
    expect(JSON.stringify(tools)).not.toMatch(/SECRET PROMPT|LONG NOTE/)
    for (const event of tools.slice(2)) {
      expect(event).not.toHaveProperty('input')
      expect(event).not.toHaveProperty('response')
    }
  })

  it('a Mousse call Codex never completed is not drained: the completion the service adds at the end is not proof', async () => {
    const mcp = (id: string, tool: string, extra: Record<string, unknown>) => ({ type: 'mcpToolCall', id, server: 'mousse', tool, ...extra })
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      // Started and never completed by the server: the turn still completes.
      note('item/started', { threadId: T, turnId: 'turn-1', item: mcp('m-open', 'thread_read', { arguments: {}, status: 'inProgress' }) }),
      // Completed with no start the adapter saw: still announced, and settled.
      note('item/completed', { threadId: T, turnId: 'turn-1', item: mcp('m-late', 'list_tasks', { arguments: {}, status: 'completed' }) }),
      ...message('msg-1', ['ok']),
      completed('completed')
    ])
    const sink = recordingSink()
    const result = await new CodexAdapter(() => service(replay)).startTurn(input(), sink, control(), host())
    replay.assertDone()
    // The open row still closes in the timeline...
    const tools = sink.calls.filter(([name]) => name === 'tool').map(([, event]) => event as { callId: string; phase: string })
    expect(tools).toEqual(expect.arrayContaining([expect.objectContaining({ callId: 'm-open', phase: 'complete' })]))
    // ...but the proof counts both calls and knows one never settled, so the bearer rotates.
    expect(result.drain).toEqual({ mousseCalls: 2, toolsSettled: false })
  })

  it('one usage report names each model request of the turn; a repeated total is no new request', async () => {
    const tokens = (total: number, last: number) => note('thread/tokenUsage/updated', {
      threadId: T,
      turnId: 'turn-1',
      tokenUsage: {
        total: { totalTokens: total, inputTokens: total, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
        last: { totalTokens: last, inputTokens: last, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
        modelContextWindow: 272000
      }
    })
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      // A tool round, then the answer: two responses. A rate-limit update between them sends the same total again.
      tokens(1000, 1000),
      tokens(1000, 1000),
      ...message('msg-1', ['Done']),
      tokens(2500, 1500),
      completed('completed')
    ])
    const sink = recordingSink()
    await new CodexAdapter(() => service(replay)).startTurn(input(), sink, control(), host())
    replay.assertDone()
    const reports = sink.calls.filter(([name]) => name === 'usage').map(([, usage]) => usage)
    expect(reports).toEqual([{ input: 2500, output: 0, cacheRead: 0, cacheWrite: 0, requests: 2 }])
  })

  it('runs a turn: text, thinking, tools, edits, usage and the thread reference', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'reasoning', id: 'r-1', summary: [], content: [] } }),
      note('item/reasoning/summaryTextDelta', { threadId: T, turnId: 'turn-1', itemId: 'r-1', delta: 'Thinking', summaryIndex: 0 }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: 'ls', status: 'inProgress' } }),
      note('item/completed', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: 'ls', status: 'completed', exitCode: 0 } }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '@@\n-old\n+new\n+more' }], status: 'inProgress' } }),
      note('item/completed', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '@@\n-old\n+new\n+more' }], status: 'completed' } }),
      ...message('msg-1', ['Hel', 'lo']),
      note('thread/tokenUsage/updated', {
        threadId: T,
        turnId: 'turn-1',
        tokenUsage: {
          total: { totalTokens: 1230, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 10 },
          last: { totalTokens: 1230, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 10 },
          modelContextWindow: 272000
        }
      }),
      completed('completed')
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    const sink = recordingSink()
    const result = await adapter.startTurn(input(), sink, control(), host())
    replay.assertDone()
    expect(result).toMatchObject({
      text: 'Hello',
      aborted: false,
      modelName: 'gpt-x',
      totalTokensUsed: 1230,
      usage: { input: 400, output: 30, cacheRead: 800, cacheWrite: 0 },
      contextSignature: 'codex:gpt-x',
      nativeMessages: [],
      providerRef: { provider: 'codex', instanceId: 'codex', model: 'gpt-x', sessionId: T, nativeTurnId: 'turn-1' }
    })
    const refs = sink.calls.filter(([name]) => name === 'providerRef').map(([, ref]) => ref)
    expect(refs).toEqual([
      { provider: 'codex', instanceId: 'codex', model: 'gpt-x' },
      { provider: 'codex', instanceId: 'codex', model: 'gpt-x', sessionId: T },
      { provider: 'codex', instanceId: 'codex', model: 'gpt-x', sessionId: T, nativeTurnId: 'turn-1' }
    ])
    const tools = sink.calls.filter(([name]) => name === 'tool').map(([, event]) => event)
    const diff = '@@\n-old\n+new\n+more'
    const changes = [{ path: 'a.ts', change: 'update', diff, added: 2, removed: 1 }]
    expect(tools).toEqual([
      { kind: 'mcp_tool_call', phase: 'start', callId: 'cmd-1', title: 'ls', summary: 'shell', details: [], activity: { toolName: 'shell', kind: 'command', command: 'ls' } },
      { kind: 'mcp_tool_call', phase: 'complete', callId: 'cmd-1', title: 'ls', summary: 'shell', details: [], activity: { toolName: 'shell', kind: 'command', exitCode: 0, status: 'done' } },
      { kind: 'mcp_tool_call', phase: 'start', callId: 'patch-1', title: 'Edit a.ts', summary: 'apply_patch', details: [], activity: { toolName: 'apply_patch', kind: 'file_change', changes } },
      { kind: 'mcp_tool_call', phase: 'complete', callId: 'patch-1', title: 'Edit a.ts', summary: 'apply_patch', details: [], activity: { toolName: 'apply_patch', kind: 'file_change', changes, status: 'done' } }
    ])
    expect(sink.calls.find(([name]) => name === 'lineEdits')?.[1]).toBe(3)
    expect(sink.calls.filter(([name]) => name === 'thinking').map(([, event]) => event)).toEqual([
      { phase: 'start', content: '' },
      { phase: 'delta', content: 'Thinking' },
      { phase: 'complete', content: 'Thinking' }
    ])
    expect(sink.calls.filter(([name]) => name === 'text').map(([, event]) => (event as { content: string }).content)).toEqual([
      '',
      'Hel',
      'Hello',
      'Hello'
    ])
    expect(sink.calls.find(([name]) => name === 'usage')?.[1]).toEqual({ input: 400, output: 30, cacheRead: 800, cacheWrite: 0, requests: 1 })
    expect(sink.calls.find(([name]) => name === 'providerMetrics')?.[1]).toMatchObject({
      totalTokensUsed: 1230,
      usage: { input: 400, output: 30, cacheRead: 800, cacheWrite: 0, reasoning: 10, totalTokens: 1230 },
      context: { input: 400, cacheRead: 800, cacheWrite: 0, contextWindow: 272000, modelName: 'gpt-x' }
    })
    // The turn committed: the Codex thread is saved with the canonical history it now holds.
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads: Record<string, unknown> }
    // Bound to the instance that started it (the default `codex` instance here).
    expect(saved.threads['thread-1']).toEqual({ account: expect.stringMatching(/^[a-f0-9]{64}$/), codexThreadId: T, cwd: work, historyKey: sha('history+Hello'), instanceId: 'codex' })
  })

  it('continues the loaded thread, resumes it from a new process, and starts fresh when resume fails', async () => {
    // Same process: the committed thread is still loaded, so the turn starts directly.
    const first = transport([...handshake(), ...threadStart(4), ...turnStart(5, 'hello'), ...message('msg-1', ['one']), completed('completed'),
      ...turnStart(6, 'again', 'turn-2'), ...message('msg-2', ['two'], 'turn-2'), completed('completed', 'turn-2')])
    const codex = service(first)
    const adapter = new CodexAdapter(() => codex)
    await adapter.startTurn(input(), recordingSink(), control(), host())
    const second = await adapter.startTurn(input({ prompt: 'again', nativeHistory: 'history+one' }), recordingSink(), control(), host())
    first.assertDone()
    expect(second).toMatchObject({ text: 'two' })
    codex.stop()

    // New process: `thread/resume` with the saved id, no history preamble.
    const resumed = transport([
      ...handshake(),
      out({ id: 4, method: 'thread/resume', params: { threadId: T, excludeTurns: true, ...threadParams() } }),
      inn({ id: 4, result: threadResult() }),
      ...turnStart(5, 'third', 'turn-3'),
      ...message('msg-3', ['three'], 'turn-3'),
      completed('completed', 'turn-3')
    ])
    const reopened = createCodexProviderService(home, questions, { launch: replayCodexAppServer(resumed) }, { env, launch: () => ({ binaryPath: join(home, 'codex') }) })
    services.push(reopened)
    const third = await new CodexAdapter(() => reopened).startTurn(input({ prompt: 'third', nativeHistory: 'history+two' }), recordingSink(), control(), host())
    resumed.assertDone()
    expect(third).toMatchObject({ text: 'three', providerRef: { sessionId: T } })
    reopened.stop()

    // Resume fails: a fresh thread and the history as a preamble; the new thread replaces the saved one.
    const broken = transport([
      ...handshake(),
      out({ id: 4, method: 'thread/resume', params: { threadId: T, excludeTurns: true, ...threadParams() } }),
      inn({ id: 4, error: { code: -32600, message: `no rollout found for thread id ${T}` } }),
      out({ id: 5, method: 'thread/start', params: threadParams() }),
      inn({ id: 5, result: threadResult('thr-2') }),
      out({ id: 6, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('Previous conversation (context only; do not repeat earlier actions):\nhistory+three\n\nCurrent request:\nfourth'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
      inn({ id: 6, result: { turn: { id: 'turn-4', status: 'inProgress', error: null } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-4', item: { type: 'agentMessage', id: 'msg-4', text: 'four' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-4', status: 'completed', error: null } })
    ])
    const recovering = createCodexProviderService(home, questions, { launch: replayCodexAppServer(broken) }, { env, launch: () => ({ binaryPath: join(home, 'codex') }) })
    services.push(recovering)
    const fourth = await new CodexAdapter(() => recovering).startTurn(input({ prompt: 'fourth', nativeHistory: 'history+three' }), recordingSink(), control(), host())
    broken.assertDone()
    expect(fourth).toMatchObject({ text: 'four', providerRef: { sessionId: 'thr-2', nativeTurnId: 'turn-4' } })
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads: Record<string, { codexThreadId: string }> }
    expect(saved.threads['thread-1'].codexThreadId).toBe('thr-2')
  })

  it('pins the ChatGPT provider and refuses a thread that resolves to another one', async () => {
    // A user or workspace config with a custom `model_provider` would change the effective
    // provider; the pin overrides it, and a thread that still reports another provider never runs.
    const replay = transport([...handshake(), out({ id: 4, method: 'thread/start', params: threadParams() }), inn({ id: 4, result: threadResult(T, 'custom') })])
    const codex = service(replay)
    await expect(new CodexAdapter(() => codex).startTurn(input(), recordingSink(), control(), host())).rejects.toMatchObject({
      code: 'codex_provider_not_chatgpt'
    })
    replay.assertDone()
  })

  it('never echoes the model provider the process reported in the refusal', async () => {
    const canary = 'C'.repeat(21) + '_-' + 'z'.repeat(20)
    const replay = transport([...handshake(), out({ id: 4, method: 'thread/start', params: threadParams() }), inn({ id: 4, result: threadResult(T, canary) })])
    const codex = service(replay)
    const error = await new CodexAdapter(() => codex).startTurn(input(), recordingSink(), control(), host()).catch((caught: unknown) => caught) as AppError
    expect(error).toMatchObject({ code: 'codex_provider_not_chatgpt' })
    expect(error.message).not.toContain(canary)
    expect(JSON.stringify(serializeAppError(error))).not.toContain(canary)
  })

  it('attaches the Mousse MCP server through thread config and developer instructions', async () => {
    const mcp = { url: 'http://127.0.0.1:4000/mcp', token: 'run-token' }
    const replay = transport([
      ...handshake(),
      ...threadStart(
        4,
        threadParams({
          config: {
            model_provider: 'openai',
            'mcp_servers.mousse.url': mcp.url,
            'mcp_servers.mousse.http_headers': { Authorization: 'Bearer run-token' },
            'mcp_servers.mousse.tool_timeout_sec': 3600,
            'mcp_servers.mousse.default_tools_approval_mode': 'approve'
          },
          developerInstructions: mousseOrchestrationInstructions()
        })
      ),
      ...turnStart(5, 'hello'),
      ...message('msg-1', ['ok']),
      completed('completed')
    ])
    const codex = service(replay)
    await new CodexAdapter(() => codex).startTurn(input(), recordingSink(), control(), host(mcp))
    replay.assertDone()
  })

  it('forks a loaded thread when its MCP attachment changes, so the new token takes effect', async () => {
    const mcpConfig = (token: string) => ({
      model_provider: 'openai',
      'mcp_servers.mousse.url': 'http://127.0.0.1:4000/mcp',
      'mcp_servers.mousse.http_headers': { Authorization: `Bearer ${token}` },
      'mcp_servers.mousse.tool_timeout_sec': 3600,
      'mcp_servers.mousse.default_tools_approval_mode': 'approve'
    })
    const developerInstructions = mousseOrchestrationInstructions()
    const replay = transport([
      ...handshake(),
      ...threadStart(4, threadParams({ config: mcpConfig('old'), developerInstructions })),
      ...turnStart(5, 'hello'),
      ...message('msg-1', ['one']),
      completed('completed'),
      // New token while the thread is still loaded: fork with the new config, release the old thread.
      out({ id: 6, method: 'thread/fork', params: { threadId: T, excludeTurns: true, ...threadParams({ config: mcpConfig('new'), developerInstructions }) } }),
      inn({ id: 6, result: threadResult('thr-2') }),
      out({ id: 7, method: 'thread/unsubscribe', params: { threadId: T } }),
      out({ id: 8, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('again'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
      inn({ id: 7, result: { status: 'unsubscribed' } }),
      inn({ id: 8, result: { turn: { id: 'turn-2', status: 'inProgress', error: null } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-2', item: { type: 'agentMessage', id: 'msg-2', text: 'two' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-2', status: 'completed', error: null } }),
      // Same token again: the forked thread is reused as loaded.
      out({ id: 9, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('third'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
      inn({ id: 9, result: { turn: { id: 'turn-3', status: 'inProgress', error: null } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-3', item: { type: 'agentMessage', id: 'msg-3', text: 'three' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-3', status: 'completed', error: null } })
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    const attach = (token: string) => host({ url: 'http://127.0.0.1:4000/mcp', token })
    await adapter.startTurn(input(), recordingSink(), control(), attach('old'))
    const second = await adapter.startTurn(input({ prompt: 'again', nativeHistory: 'history+one' }), recordingSink(), control(), attach('new'))
    expect(second).toMatchObject({ text: 'two', providerRef: { sessionId: 'thr-2' } })
    await adapter.startTurn(input({ prompt: 'third', nativeHistory: 'history+two' }), recordingSink(), control(), attach('new'))
    replay.assertDone()
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads: Record<string, { codexThreadId: string }> }
    expect(saved.threads['thread-1'].codexThreadId).toBe('thr-2')
  })

  it('runs Full access with never-ask approvals and no sandbox, and asks nothing', async () => {
    const FULL = { type: 'dangerFullAccess' }
    const replay = transport([
      ...handshake(),
      ...threadStart(4, threadParams({ approvalPolicy: 'never', sandbox: 'danger-full-access' })),
      ...turnStart(5, 'clean up', 'turn-1', { approvalPolicy: 'never', sandboxPolicy: FULL }),
      // Codex does not ask under `never`; if a request arrives anyway, Mousse accepts without a prompt.
      inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'rm -rf build', cwd: '/w', reason: null } }),
      out({ id: 'srv-1', result: { decision: 'accept' } }),
      inn({ id: 'srv-2', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-1', startedAtMs: 0, reason: null } }),
      out({ id: 'srv-2', result: { decision: 'accept' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'reject' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'clean up', permissionMode: 'full' }), recordingSink(), control(), host())
    replay.assertDone()
    expect(asked).toEqual([])
  })

  it('offers only Allow once and Reject, and accepts or declines with nothing for the session', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'go'),
      inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'make', cwd: '/w', reason: null } }),
      out({ id: 'srv-1', result: { decision: 'accept' } }),
      ...message('msg-1', ['ok']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'allow' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), host())
    replay.assertDone()
    expect(asked[0].questions[0].options).toEqual([{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }])
  })

  it('asks about a file change only under Ask: Auto-accept edits answers it without a prompt', async () => {
    const patch = (permissionMode: 'ask' | 'accept_edits') => {
      const replay = transport([
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'edit'),
        inn({ id: 'srv-1', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-1', startedAtMs: 0, reason: null } }),
        out({ id: 'srv-1', result: { decision: permissionMode === 'ask' ? 'decline' : 'accept' } }),
        ...message('msg-1', ['ok']),
        completed('completed')
      ])
      return { replay, run: async () => {
        const codex = service(replay)
        const asked = answerQuestions(() => ({ permission: 'reject' }))
        await new CodexAdapter(() => codex).startTurn(input({ prompt: 'edit', permissionMode }), recordingSink(), control(), host())
        replay.assertDone()
        return asked
      } }
    }
    expect(await patch('ask').run()).toHaveLength(1)
    questions.removeAllListeners('pending')
    expect(await patch('accept_edits').run()).toEqual([])
  })

  it('reads a turn without a permission mode as Ask: untrusted approvals, read-only, and an edit is asked about', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'edit'),
      inn({ id: 'srv-1', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-1', startedAtMs: 0, reason: null } }),
      out({ id: 'srv-1', result: { decision: 'decline' } }),
      ...message('msg-1', ['ok']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'reject' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'edit', permissionMode: undefined }), recordingSink(), control(), host())
    replay.assertDone()
    expect(asked).toHaveLength(1)
  })

  it('sends the new policy on the turn after a mode change, reopening the loaded thread with it', async () => {
    const FULL = { type: 'dangerFullAccess' }
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'one'),
      ...message('msg-1', ['one']),
      completed('completed'),
      out({ id: 6, method: 'thread/fork', params: { threadId: T, excludeTurns: true, ...threadParams({ approvalPolicy: 'never', sandbox: 'danger-full-access' }) } }),
      inn({ id: 6, result: threadResult('thr-2') }),
      out({ id: 7, method: 'thread/unsubscribe', params: { threadId: T } }),
      out({ id: 8, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('two'), approvalPolicy: 'never', sandboxPolicy: FULL, model: 'gpt-x' } }),
      inn({ id: 7, result: { status: 'unsubscribed' } }),
      inn({ id: 8, result: { turn: { id: 'turn-2', status: 'inProgress', error: null, items: [] } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-2', item: { type: 'agentMessage', id: 'msg-2', text: 'two' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-2', status: 'completed', error: null } })
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    await adapter.startTurn(input({ prompt: 'one', permissionMode: 'ask' }), recordingSink(), control(), host())
    await adapter.startTurn(input({ prompt: 'two', permissionMode: 'full', nativeHistory: 'history+one' }), recordingSink(), control(), host())
    replay.assertDone()
  })

  it('routes command, patch and user-input requests to Mousse questions', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'clean up'),
      inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'rm -rf build', cwd: '/w', reason: null } }),
      out({ id: 'srv-1', result: { decision: 'accept' } }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'src/a.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new' }], status: 'inProgress' } }),
      inn({ id: 'srv-2', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-1', startedAtMs: 0, reason: 'needs write' } }),
      out({ id: 'srv-2', result: { decision: 'decline' } }),
      inn({ id: 'srv-3', method: 'item/tool/requestUserInput', params: { threadId: T, turnId: 'turn-1', itemId: 'ask-1', isBlocking: true, autoResolutionMs: null, questions: [{ id: 'q1', header: 'Scope', question: 'Which module?', isOther: true, isSecret: false, options: [{ label: 'run', description: '' }, { label: 'agents', description: '' }] }] } }),
      out({ id: 'srv-3', result: { answers: { q1: { answers: ['agents'] } } } }),
      inn({ id: 'srv-4', method: 'item/tool/call', params: { threadId: T, turnId: 'turn-1', callId: 'c', tool: 'x', arguments: {} } }),
      out({ id: 'srv-4', error: { code: -32601, message: 'Mousse does not handle item/tool/call' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions((request) => {
      const prompt = request.questions[0].prompt
      if (prompt.includes('rm -rf build')) return { permission: 'allow' }
      if (prompt.includes('src/a.ts')) return { permission: 'reject' }
      return { q1: 'agents' }
    })
    const result = await new CodexAdapter(() => codex).startTurn(input({ prompt: 'clean up' }), recordingSink(), control(), host())
    replay.assertDone()
    expect(result.text).toBe('Done')
    expect(asked.map((request) => request.threadId)).toEqual(['thread-1', 'thread-1', 'thread-1'])
    expect(asked[0].questions[0]).toMatchObject({ id: 'permission', prompt: 'Allow Codex to run this command?\nrm -rf build\nin /w' })
    expect(asked[1].questions[0].prompt).toContain('src/a.ts\n@@ -1 +1 @@\n-old\n+new')
    expect(asked[2].questions).toEqual([
      { id: 'q1', prompt: 'Scope\nWhich module?', options: [{ id: 'run', label: 'run' }, { id: 'agents', label: 'agents' }] }
    ])
  })

  describe('what a saved Codex request is fingerprinted by (a grant after a restart must name the exact action)', () => {
    /** Runs one turn whose approval requests are answered with `decision`, and returns the fingerprint each was saved under. */
    const fingerprints = async (frames: TranscriptFrame[]): Promise<Array<string | null>> => {
      const replay = transport([...handshake(), ...threadStart(4), ...turnStart(5, 'go'), ...frames, ...message('msg-1', ['ok']), completed('completed')])
      const codex = service(replay)
      const asked: Array<ApprovalTag['tool']> = []
      const original = questions.requestAnswers.bind(questions)
      questions.requestAnswers = ((qs: Parameters<typeof original>[0], threadId?: string, options?: Parameters<typeof original>[2]) => {
        asked.push(options?.approval?.tool)
        return Promise.resolve({ permission: 'reject' })
      }) as typeof questions.requestAnswers
      await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), host())
      replay.assertDone()
      return asked.map((tool) => tool === undefined ? null : approvalFingerprint({ instanceId: 'codex', permissionKey: tool.name === 'fileChange' ? 'codex:fileChange' : 'codex:command', toolName: tool.name, input: tool.input, ...(tool.cwd ? { cwd: tool.cwd } : {}) }))
    }
    const command = (id: string, params: Record<string, unknown>): TranscriptFrame[] => [
      inn({ id: `srv-${id}`, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: `cmd-${id}`, startedAtMs: 0, environmentId: null, ...params } }),
      out({ id: `srv-${id}`, result: { decision: 'decline' } })
    ]
    const patch = (id: string, changes: Array<Record<string, unknown>>, params: Record<string, unknown> = {}): TranscriptFrame[] => [
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: `patch-${id}`, changes, status: 'inProgress' } }),
      inn({ id: `srv-${id}`, method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: `patch-${id}`, startedAtMs: 0, reason: null, ...params } }),
      out({ id: `srv-${id}`, result: { decision: 'decline' } })
    ]
    const change = (diff: string | undefined) => ({ path: 'src/a.ts', kind: { type: 'update' }, ...(diff === undefined ? {} : { diff }) })

    it('a command Codex did not give is never fingerprinted; a known one is, with where it runs', async () => {
      const [unknown, known, other] = await fingerprints([...command('1', {}), ...command('2', { command: 'make', cwd: '/w' }), ...command('3', { command: 'make', cwd: '/elsewhere' })])
      expect(unknown).toBeNull()
      expect(known).toMatch(/^[0-9a-f]{64}$/)
      expect(other).not.toBe(known)
    })

    it('a file change without its diff is never fingerprinted, and a session-wide write root is part of the action', async () => {
      const [noDiff, partial, plain, rooted, otherRoot] = await fingerprints([
        ...patch('1', [change(undefined)]),
        ...patch('2', [change('@@\n-a\n+b'), change(undefined)]),
        ...patch('3', [change('@@\n-a\n+b')]),
        ...patch('4', [change('@@\n-a\n+b')], { grantRoot: '/w' }),
        ...patch('5', [change('@@\n-a\n+b')], { grantRoot: '/w/src' })
      ])
      expect(noDiff).toBeNull()
      expect(partial).toBeNull()
      expect(plain).toMatch(/^[0-9a-f]{64}$/)
      expect(rooted).not.toBe(plain)
      expect(otherRoot).not.toBe(rooted)
    })
  })

  describe('"Always for this thread" on Codex approvals', () => {
    const command = (id: string, text: string, cwd = '/w'): TranscriptFrame[] => [
      inn({ id: `srv-${id}`, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: `cmd-${id}`, startedAtMs: 0, environmentId: null, command: text, cwd, reason: null } })
    ]
    const reply = (id: string, decision: string): TranscriptFrame => out({ id: `srv-${id}`, result: { decision } })
    /** The question service bound to a Run Engine that runs `thread-1`, as a profile binds it. */
    const bound = async (mode: 'ask' | 'accept_edits' = 'ask') => {
      const db = new ProfileDatabase({ profileHome: home })
      const store = new RunStore(db)
      const engine = new RunEngine({ store, pid: 1, outbox: new EffectOutbox(store) })
      engine.reconcileOnBoot()
      questions.setApprovalStore({
        store: engine.approvals,
        context: (threadId) => {
          const run = engine.getActiveRun(threadId)
          return run ? { runId: run.runId, instanceId: 'codex', provider: 'codex', origin: 'interactive', permissionMode: mode, approvals: 'ask', startedByPerson: true } : null
        },
        effectDelivery: () => false,
        continuationDue: () => undefined
      })
      const sent = await engine.dispatch({ kind: 'send', threadId: 'thread-1', clientRequestId: 'codex-run', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      engine.markStarting(sent.runId)
      engine.markRunning(sent.runId)
      return { engine, close: () => db.close() }
    }

    it('answers the exact command again without asking, and still asks for another command, folder or file change', async () => {
      const { engine, close } = await bound()
      try {
        const replay = transport([
          ...handshake(), ...threadStart(4), ...turnStart(5, 'go'),
          ...command('1', 'make test'), reply('1', 'accept'),
          ...command('2', 'make test'), reply('2', 'accept'),
          ...command('3', 'make test --watch'), reply('3', 'decline'),
          ...command('4', 'make test', '/elsewhere'), reply('4', 'decline'),
          ...message('msg-1', ['ok']), completed('completed')
        ])
        const codex = service(replay)
        const asked = answerQuestions((request) => ({ permission: request.questions[0]!.options.some((option) => option.id === 'allow_always') && request.questions[0]!.prompt.includes('make test\n') && !request.questions[0]!.prompt.includes('elsewhere') ? 'allow_always' : 'reject' }))
        await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), host())
        replay.assertDone()
        // The first, the longer command and the other folder were asked; the repeat of the first was not.
        expect(asked.map((request) => request.questions[0]!.prompt.split('\n')[1])).toEqual(['make test', 'make test --watch', 'make test'])
        expect(asked[0]!.questions[0]!.options.map((option) => option.id)).toEqual(['allow', 'allow_always', 'reject'])
        expect(engine.approvals.listRules('thread-1')).toEqual([expect.objectContaining({ permissionKey: 'codex:command', grantedUnder: 'ask' })])
      } finally {
        close()
      }
    })

    const withParams = (id: string, params: Record<string, unknown>): TranscriptFrame[] => [
      inn({ id: `srv-${id}`, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: `cmd-${id}`, startedAtMs: 0, environmentId: null, command: 'npm install', cwd: '/w', reason: null, ...params } })
    ]

    it('a rule made for a plain request never accepts one that asks for more: a reason, an extra field, another folder', async () => {
      const { engine, close } = await bound()
      try {
        const replay = transport([
          ...handshake(), ...threadStart(4), ...turnStart(5, 'go'),
          ...withParams('1', {}), reply('1', 'accept'),
          // The same command and folder, now asking to leave the sandbox: asked, and offered no "always".
          ...withParams('2', { reason: 'Retry outside the sandbox' }), reply('2', 'decline'),
          ...withParams('3', { networkApprovalContext: { host: 'registry.example' } }), reply('3', 'decline'),
          ...withParams('4', { cwd: '/w/packages/a' }), reply('4', 'decline'),
          ...withParams('5', { cwd: 'packages/a' }), reply('5', 'decline'),
          // A path with dot segments names no exact place: asked, and offered no "always".
          ...withParams('6', { cwd: '/w/link/..' }), reply('6', 'decline'),
          // The plain request again is answered by the rule.
          ...withParams('7', {}), reply('7', 'accept'),
          ...message('msg-1', ['ok']), completed('completed')
        ])
        const codex = service(replay)
        // "Always" to the first, plain request only.
        let seen = 0
        const asked = answerQuestions(() => ({ permission: seen++ === 0 ? 'allow_always' : 'reject' }))
        await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), host())
        replay.assertDone()
        // Asked: the first, then each variant; not the last.
        expect(asked).toHaveLength(6)
        expect(asked.map((request) => request.questions[0]!.options.map((option) => option.id).join())).toEqual([
          'allow,allow_always,reject', 'allow,reject', 'allow,allow_always,reject', 'allow,allow_always,reject', 'allow,allow_always,reject', 'allow,reject'
        ])
        expect(engine.approvals.listRules('thread-1')).toHaveLength(1)
      } finally {
        close()
      }
    })

    it('a file change that gives a reason is not offered "always" and is not answered by a rule', async () => {
      const { engine, close } = await bound()
      try {
        const change = { path: 'src/a.ts', kind: { type: 'update' }, diff: '@@\n-a\n+b' }
        const patch = (id: string, params: Record<string, unknown> = {}): TranscriptFrame[] => [
          note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: `patch-${id}`, changes: [change], status: 'inProgress' } }),
          inn({ id: `srv-p${id}`, method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: `patch-${id}`, startedAtMs: 0, reason: null, ...params } })
        ]
        const replay = transport([
          ...handshake(), ...threadStart(4), ...turnStart(5, 'go'),
          ...patch('1'), out({ id: 'srv-p1', result: { decision: 'accept' } }),
          ...patch('2', { reason: 'needs write outside the workspace' }), out({ id: 'srv-p2', result: { decision: 'decline' } }),
          ...patch('3'), out({ id: 'srv-p3', result: { decision: 'accept' } }),
          ...message('msg-1', ['ok']), completed('completed')
        ])
        const codex = service(replay)
        let seen = 0
        const asked = answerQuestions(() => ({ permission: seen++ === 0 ? 'allow_always' : 'reject' }))
        await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), host())
        replay.assertDone()
        expect(asked.map((request) => request.questions[0]!.options.map((option) => option.id).join())).toEqual(['allow,allow_always,reject', 'allow,reject'])
        expect(engine.approvals.listRules('thread-1')).toHaveLength(1)
      } finally {
        close()
      }
    })

    it('a command Codex gave no text for is asked every time and offers no "always"', async () => {
      const { engine, close } = await bound()
      try {
        const noText = (id: string): TranscriptFrame[] => [
          inn({ id: `srv-${id}`, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: `cmd-${id}`, startedAtMs: 0, environmentId: null } }),
          reply(id, 'decline')
        ]
        const replay = transport([...handshake(), ...threadStart(4), ...turnStart(5, 'go'), ...noText('1'), ...noText('2'), ...message('msg-1', ['ok']), completed('completed')])
        const codex = service(replay)
        const asked = answerQuestions(() => ({ permission: 'reject' }))
        await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), host())
        replay.assertDone()
        expect(asked).toHaveLength(2)
        expect(asked.map((request) => request.questions[0]!.options.map((option) => option.id))).toEqual([['allow', 'reject'], ['allow', 'reject']])
        expect(engine.approvals.listRules('thread-1')).toEqual([])
      } finally {
        close()
      }
    })
  })

  it('runs a read-only child read-only and declines approvals without asking', async () => {
    const replay = transport([
      ...handshake(),
      // The user's own MCP servers are read first, to switch them off for the read-only child (none here).
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: {} }, layers: [] } }),
      ...threadStart(5, threadParams({ approvalPolicy: 'on-request', sandbox: 'read-only' })),
      ...turnStart(6, 'check it', 'turn-1', { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } }),
      inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'touch x' } }),
      out({ id: 'srv-1', result: { decision: 'decline' } }),
      ...message('msg-1', ['Checked']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'allow' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'check it', child: { readOnly: true } }), recordingSink(), control(), host())
    replay.assertDone()
    expect(asked).toEqual([])
  })

  it('stops a turn with turn/interrupt and keeps routing it until the server settles it', async () => {
    const controller = new AbortController()
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'hello'),
        note('item/agentMessage/delta', { threadId: T, turnId: 'turn-1', itemId: 'msg-1', delta: 'Part' }),
        cue({ action: 'stop' }),
        out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
        inn({ id: 6, result: {} }),
        // Output the server flushes before it settles never reaches the finished turn.
        note('item/agentMessage/delta', { threadId: T, turnId: 'turn-1', itemId: 'msg-1', delta: ' late' }),
        completed('interrupted')
      ],
      () => controller.abort(new Error('stopped by the user'))
    )
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    const sink = recordingSink()
    await expect(adapter.startTurn(input({ signal: controller.signal }), sink, control(), host())).rejects.toThrow('stopped by the user')
    await replay.idle()
    replay.assertDone()
    expect(sink.calls.filter(([name]) => name === 'text').map(([, event]) => (event as { content: string }).content)).toEqual(['', 'Part'])
    await expect.poll(() => adapter.interrupt({ provider: 'codex', sessionId: T })).toBe('not_active')
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads: Record<string, { historyKey?: string }> }
    expect(saved.threads['thread-1'].historyKey).toBeUndefined()
  })

  describe('after Stop', () => {
    const STOPPED = 'history up to the stopped request'
    /** A host that reports the history a stopped turn left, as the engine's does. */
    const stoppedHost = (): AdapterHost => {
      const base = host()
      return { ...base, context: { ...base.context, nativeHistoryNow: () => STOPPED } }
    }
    const savedThreads = () =>
      (JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads?: Record<string, { codexThreadId: string; historyKey?: string }> }).threads

    it('keeps the Codex thread of a stopped turn, so the next turn continues it without the history preamble', async () => {
      const controller = new AbortController()
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          note('item/agentMessage/delta', { threadId: T, turnId: 'turn-1', itemId: 'msg-1', delta: 'Part' }),
          cue({ action: 'stop' }),
          out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          // The next turn: no thread/start, no thread/resume, and the plain prompt.
          ...turnStart(7, 'again', 'turn-2'),
          ...message('msg-2', ['two'], 'turn-2'),
          completed('completed', 'turn-2')
        ],
        () => controller.abort(new Error('stopped by the user'))
      )
      const codex = service(replay)
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), stoppedHost())).rejects.toThrow('stopped by the user')
      expect(savedThreads()['thread-1']).toMatchObject({ codexThreadId: T, historyKey: sha(STOPPED) })
      const next = await adapter.startTurn(input({ prompt: 'again', nativeHistory: STOPPED }), recordingSink(), control(), host())
      replay.assertDone()
      expect(next).toMatchObject({ text: 'two', providerRef: { sessionId: T } })
    })

    it('remembers nothing for a Stop before the thread was opened, and the next turn starts a new thread', async () => {
      const controller = new AbortController()
      const replay = transport([
        ...handshake(),
        // Stop lands while thread/start is still pending: the stopped turn never had a thread to keep.
        out({ id: 4, method: 'thread/start', params: threadParams() }),
        cue({ action: 'stop' }),
        inn({ id: 4, result: threadResult() }),
        // The stopped open leaves its load state unknown. A new server gets the history as a preamble.
        ...handshake(),
        ...threadStart(4),
        out({ id: 5, method: 'turn/start', params: { summary: 'auto', threadId: T, input: text(`Previous conversation (context only; do not repeat earlier actions):\n${STOPPED}\n\nCurrent request:\nagain`), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
        inn({ id: 5, result: { turn: { id: 'turn-2', status: 'inProgress', error: null, items: [] } } }),
        ...message('msg-2', ['two'], 'turn-2'),
        completed('completed', 'turn-2')
      ], () => controller.abort(new Error('stopped while the thread opened')))
      const codex = service(replay)
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), stoppedHost())).rejects.toThrow('stopped while the thread opened')
      await replay.idle()
      expect(savedThreads()?.['thread-1']).toBeUndefined()
      const next = await adapter.startTurn(input({ prompt: 'again', nativeHistory: STOPPED }), recordingSink(), control(), host())
      replay.assertDone()
      expect(next).toMatchObject({ text: 'two' })
    })

    it('resumes the stopped thread on a new process when the app-server exits after Stop', async () => {
      const controller = new AbortController()
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          cue({ action: 'stop' }),
          out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
          inn({ id: 6, result: {} }),
          inn({ kind: 'exit', code: 1 }),
          // A new process proves its own sign-in, then resumes the stopped thread.
          ...handshake(1, true),
          out({ id: 4, method: 'thread/resume', params: { threadId: T, excludeTurns: true, ...threadParams() } }),
          inn({ id: 4, result: threadResult() }),
          ...turnStart(5, 'again', 'turn-2'),
          ...message('msg-2', ['two'], 'turn-2'),
          completed('completed', 'turn-2')
        ],
        () => controller.abort(new Error('stopped by the user'))
      )
      const codex = service(replay)
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), stoppedHost())).rejects.toThrow('stopped by the user')
      await replay.idle()
      const next = await adapter.startTurn(input({ prompt: 'again', nativeHistory: STOPPED }), recordingSink(), control(), host())
      replay.assertDone()
      expect(next).toMatchObject({ text: 'two', providerRef: { sessionId: T } })
    })

    it('fingerprints nothing when no stopped turn is remembered', async () => {
      const replay = transport([...handshake(), ...threadStart(4), ...turnStart(5, 'hello'), ...message('msg-1', ['one']), completed('completed')])
      const codex = service(replay)
      await new CodexAdapter(() => codex).startTurn(input(), recordingSink(), control(), host())
      const before = readFileSync(settingsPath(), 'utf8')
      // No stopped turn is remembered, so a fingerprint changes nothing.
      codex.commitInterrupted('thread-1', STOPPED)
      expect(readFileSync(settingsPath(), 'utf8')).toBe(before)
    })
  })

  describe.skipIf(process.platform === 'win32')('Stop during a long-running command (issue #417)', () => {
    const SCRIPT = 'sleep 300 ; echo done'
    const COMMAND = `/bin/zsh -lc '${SCRIPT}'`
    const spawned: ChildProcess[] = []
    afterEach(() => {
      for (const child of spawned.splice(0)) child.kill('SIGKILL')
    })
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    }

    /**
     * A real process standing in for `codex app-server`: like Codex, it runs the command in a shell of
     * its own process group and keeps it running after `turn/interrupt`, as Codex does with a command
     * it holds as a background terminal. The JSON-RPC side is the replay.
     */
    async function appServer(): Promise<{ server: ChildProcess; shell: number }> {
      const code = [
        "const { spawn } = require('node:child_process')",
        "const shell = spawn('/bin/sh', ['-c', process.argv[1]], { detached: true, stdio: 'ignore' })",
        'process.stdout.write(String(shell.pid) + "\\n")',
        'setInterval(() => {}, 1000)'
      ].join(';')
      const server = spawn(process.execPath, ['-e', code, SCRIPT], { stdio: ['ignore', 'pipe', 'ignore'] })
      spawned.push(server)
      const shell = await new Promise<number>((resolve) => server.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim()))))
      spawned.push({ kill: () => { try { process.kill(-shell, 'SIGKILL') } catch { /* gone */ } return true } } as unknown as ChildProcess)
      return { server, shell }
    }

    function stoppedTurn(controller: AbortController): ReplayTransport {
      return transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: COMMAND, cwd: '/w', status: 'inProgress', processId: '73647' } }),
          cue({ action: 'stop' }),
          out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
          inn({ id: 6, result: {} }),
          // Codex settles the turn at once and never reports the command as ended: it is still running.
          completed('interrupted')
        ],
        () => controller.abort(new Error('stopped by the user'))
      )
    }

    function serviceOn(replay: ReplayTransport, pid: number, dependencies: Partial<CodexServiceDependencies> = {}): CodexProviderService {
      const binary = join(home, 'codex')
      writeFileSync(binary, '#!/bin/sh\nexit 0\n')
      chmodSync(binary, 0o755)
      mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
      writeFileSync(settingsPath(), JSON.stringify({ binaryPath: binary, models: [{ id: 'gpt-x', label: 'GPT X' }] }))
      const launch = replayCodexAppServer(replay)
      const created = createCodexProviderService(home, questions, { launch: (spec) => Object.assign(launch(spec), { pid }), ...dependencies }, { env, launch: () => ({ binaryPath: binary }) })
      services.push(created)
      return created
    }

    it('kills the command and its children within the grace, and leaves the app-server running', async () => {
      const { server, shell } = await appServer()
      const controller = new AbortController()
      const replay = stoppedTurn(controller)
      const codex = serviceOn(replay, server.pid!)
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), host())).rejects.toThrow('stopped by the user')
      const stoppedAt = Date.now()
      expect(await adapter.stopThread('thread-1')).toBe('stopped')
      expect(Date.now() - stoppedAt).toBeLessThan(STOP_GRACE_MS + 2_000)
      expect(alive(shell)).toBe(false)
      expect(alive(server.pid!)).toBe(true)
      await replay.idle()
      replay.assertDone()
      // Nothing of the thread's is left to stop; another thread's Stop never touches it.
      expect(await adapter.stopThread('thread-1')).toBe('not_active')
    })

    it('kills nothing for another thread\'s Stop', async () => {
      const { server, shell } = await appServer()
      const controller = new AbortController()
      const replay = stoppedTurn(controller)
      const codex = serviceOn(replay, server.pid!)
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), host())).rejects.toThrow('stopped by the user')
      expect(await adapter.stopThread('thread-2')).toBe('not_active')
      expect(alive(shell)).toBe(true)
    })

    it('says which command could not be stopped', async () => {
      const { server } = await appServer()
      const controller = new AbortController()
      const replay = stoppedTurn(controller)
      const stopCommands = vi.fn(async (roots: readonly number[], commands: readonly string[]) => ({
        killed: [{ pid: 4242, ppid: roots[0]!, command: commands[0]! }],
        survivors: [{ pid: 4242, ppid: roots[0]!, command: commands[0]! }]
      }))
      const codex = serviceOn(replay, server.pid!, { stopCommands, stopGraceMs: 10 })
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), host())).rejects.toThrow('stopped by the user')
      await expect(adapter.stopThread('thread-1')).rejects.toThrow(`Codex's command ${COMMAND} (process 4242) could not be stopped`)
      expect(stopCommands).toHaveBeenCalledWith([server.pid], [COMMAND], { list: expect.any(Function) })
    })

    it('waits for a command Codex ends itself and kills nothing', async () => {
      const controller = new AbortController()
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: COMMAND, status: 'inProgress' } }),
          cue({ action: 'stop' }),
          out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
          inn({ id: 6, result: {} }),
          note('item/completed', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: COMMAND, status: 'failed', exitCode: -1 } }),
          completed('interrupted')
        ],
        () => controller.abort(new Error('stopped by the user'))
      )
      const stopCommands = vi.fn()
      const codex = serviceOn(replay, process.pid, { stopCommands })
      const adapter = new CodexAdapter(() => codex)
      await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), host())).rejects.toThrow('stopped by the user')
      await replay.idle()
      expect(await adapter.stopThread('thread-1')).toBe('not_active')
      expect(stopCommands).not.toHaveBeenCalled()
    })
  })

  // Stop latency: the process list (most of a second on Windows) is read at once, not after Codex's grace.
  it('kills a stopped command as soon as the process list is read, without waiting for the grace', async () => {
    const controller = new AbortController()
    const command = 'node -e "setTimeout(() => {}, 300000)"'
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'hello'),
        note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command, status: 'inProgress' } }),
        cue({ action: 'stop' }),
        out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
        inn({ id: 6, result: {} }),
        // Codex settles the turn and never reports the command as ended: it keeps it as a background terminal.
        completed('interrupted')
      ],
      () => controller.abort(new Error('stopped by the user'))
    )
    const binary = join(home, 'codex')
    writeFileSync(binary, '#!/bin/sh\nexit 0\n')
    // Off Windows a binary that cannot be executed is no Codex CLI.
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
    writeFileSync(settingsPath(), JSON.stringify({ binaryPath: binary, models: [{ id: 'gpt-x', label: 'GPT X' }] }))
    const launch = replayCodexAppServer(replay)
    const listed = [{ pid: 4242, ppid: process.pid, command }]
    const listProcesses = vi.fn(async () => listed)
    const stopCommands = vi.fn(async (_roots: readonly number[], _commands: readonly string[], ports?: { list?: () => Promise<unknown> }) => {
      // The list Stop already read is the one the kill uses.
      expect(await ports?.list?.()).toBe(listed)
      return { killed: [listed[0]!], survivors: [] }
    })
    // A grace far longer than the test: the kill must not wait for it.
    const codex = createCodexProviderService(home, questions, { launch: (spec) => Object.assign(launch(spec), { pid: process.pid }), listProcesses, stopCommands, stopGraceMs: 600_000 }, { env, launch: () => ({ binaryPath: binary }) })
    services.push(codex)
    const adapter = new CodexAdapter(() => codex)
    await expect(adapter.startTurn(input({ signal: controller.signal }), recordingSink(), control(), host())).rejects.toThrow('stopped by the user')
    expect(await adapter.stopThread('thread-1')).toBe('stopped')
    expect(listProcesses).toHaveBeenCalledTimes(1)
    expect(stopCommands).toHaveBeenCalledWith([process.pid], [command], { list: expect.any(Function) })
  })

  it('says the turn waits for the model once Codex answered turn/start, not when only its thread is known', async () => {
    const seen: string[][] = []
    const sink = recordingSink()
    sink.status = (status) => void sink.calls.push(['status', status])
    const statuses = () => sink.calls.filter(([name]) => name === 'status').map(([, value]) => String(value))
    const client = {
      configured: () => true,
      chat: async (chatInput: { onSession?: (session: { codexThreadId: string; turnId?: string }) => void }) => {
        chatInput.onSession?.({ codexThreadId: 'codex-thread' })
        seen.push(statuses())
        chatInput.onSession?.({ codexThreadId: 'codex-thread', turnId: 'turn-1' })
        seen.push(statuses())
        throw new Error('done')
      }
    } as unknown as CodexProviderService
    await expect(new CodexAdapter(() => client).startTurn(input(), sink, control(), host())).rejects.toThrow('done')
    expect(seen).toEqual([[], ['waiting']])
  })

  it('closes a thought when the reply starts, so a thought that resumes after it is a new row', async () => {
    const sink = recordingSink()
    const client = {
      configured: () => true,
      chat: async (chatInput: { onThinking?: (text: string) => void; onText?: (text: string) => void; onThinkingSeparator?: (atOffset: number, sep: string) => void }) => {
        chatInput.onThinking?.('Reading the test')
        chatInput.onText?.('It is flaky.')
        // The service's blank line between two reasoning items, which it says is its own.
        chatInput.onThinkingSeparator?.('Reading the test'.length, '\n\n')
        chatInput.onThinking?.('Reading the test\n\nChecking the order')
        throw new Error('done')
      }
    } as unknown as CodexProviderService
    await expect(new CodexAdapter(() => client).startTurn(input(), sink, control(), host())).rejects.toThrow('done')
    const streams = sink.calls
      .filter(([name]) => name === 'thinking' || name === 'text')
      .map(([name, value]) => `${name}:${(value as { phase: string }).phase}:${(value as { content: string }).content}`)
    expect(streams).toEqual([
      'thinking:start:', 'thinking:delta:Reading the test',
      // The reply began: the thought is done.
      'thinking:complete:Reading the test',
      'text:start:', 'text:delta:It is flaky.',
      // The thought resumes after the text: the text keeps its row, and the new thought is a row of its own.
      'text:complete:It is flaky.',
      'thinking:start:', 'thinking:delta:Checking the order'
    ])
  })

  it('fingerprints the thread a usage limit ended, and no other failure', async () => {
    const committed: Array<[string, string]> = []
    const client = (failure: Error) =>
      ({
        configured: () => true,
        chat: async () => {
          throw failure
        },
        commitInterrupted: (threadId: string, history: string) => void committed.push([threadId, history])
      }) as unknown as CodexProviderService
    const base = host()
    const withHistory: AdapterHost = { ...base, context: { ...base.context, nativeHistoryNow: () => 'history up to the limit' } }
    const limit = usageLimitError({ provider: 'codex', estimated: true })
    await expect(new CodexAdapter(() => client(limit)).startTurn(input(), recordingSink(), control(), withHistory)).rejects.toBe(limit)
    expect(committed).toEqual([['thread-1', 'history up to the limit']])
    await expect(new CodexAdapter(() => client(new Error('boom'))).startTurn(input(), recordingSink(), control(), withHistory)).rejects.toThrow('boom')
    expect(committed).toHaveLength(1)
  })

  it('a managed run keeps reporting a usage limit to the harness gateway, and still fingerprints the thread', async () => {
    const committed: string[] = []
    const failure = new CodexTurnFailure('Usage limit reached', { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' })
    const client = {
      configured: () => true,
      chat: async () => {
        throw usageLimitError({ provider: 'codex', estimated: true }, failure)
      },
      commitInterrupted: (_threadId: string, history: string) => void committed.push(history)
    } as unknown as CodexProviderService
    const base = host()
    const withHistory: AdapterHost = { ...base, context: { ...base.context, nativeHistoryNow: () => 'history up to the limit' } }
    const error = await new CodexAdapter(() => client, { managed: true }).startTurn(input(), recordingSink(), control(), withHistory).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'rate_limited' })
    expect(committed).toEqual(['history up to the limit'])
  })

  describe('a usage limit reaches the run pause the same way on a managed and on a plain Codex', () => {
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString()
    const failing = (failure: Error) =>
      ({ configured: () => true, chat: async () => { throw failure } }) as unknown as CodexProviderService
    const turn = (client: CodexProviderService, managed: boolean) =>
      new CodexAdapter(() => client, managed ? { managed: true } : {}).startTurn(input(), recordingSink(), control(), host()).catch((caught: unknown) => caught)
    const decide = (error: unknown) =>
      decideUsageLimit({ error, run: { outcome: {} }, lookup: () => null, cap: 3, autoResume: true, nowMs: Date.now() })

    it('both pause with the provider\'s reset time and window', async () => {
      const limit = usageLimitError({ provider: 'codex', resetsAt, estimated: false, limitKind: 'five_hour' })
      const plain = await turn(failing(limit), false)
      const managed = await turn(failing(usageLimitError({ provider: 'codex', resetsAt, estimated: false, limitKind: 'five_hour' }, new CodexTurnFailure('Usage limit reached', { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' }))), true)

      // A plain run throws the typed limit; a managed one throws the gateway's code, with the limit as its cause.
      expect(plain).toMatchObject({ code: 'provider_usage_limit' })
      expect(managed).toMatchObject({ code: 'rate_limited' })
      const expected = { action: 'pause', pause: { reason: 'usage_limit', until: resetsAt, estimated: false, provider: 'codex', limitKind: 'five_hour', count: 1, autoResume: true } }
      expect(decide(plain)).toEqual(expected)
      expect(decide(managed)).toEqual(expected)
    })

    it('both pause with an estimate when the provider gave no time', async () => {
      const managed = await turn(failing(usageLimitError({ provider: 'codex', estimated: true }, new CodexTurnFailure('Usage limit reached', { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' }))), true)
      const plain = await turn(failing(usageLimitError({ provider: 'codex', estimated: true })), false)
      for (const error of [plain, managed]) expect(decide(error)).toMatchObject({ action: 'pause', pause: { estimated: true, provider: 'codex' } })
    })

    it.each([
      ['rateLimitExceeded', { message: 'Rate limit reached', codexErrorInfo: 'rateLimitExceeded' }],
      ['a limit read only from the message of an older server', { message: 'You have hit your usage limit', codexErrorInfo: null }],
      ['a 429 after Codex gave up retrying', { message: 'Too many requests', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } }]
    ])('%s pauses on a managed Codex as on a plain one', async (_name, info) => {
      const cause = () => new CodexTurnFailure(info.message, info as never)
      const managed = await turn(failing(usageLimitError({ provider: 'codex', resetsAt, estimated: false }, cause())), true)
      const plain = await turn(failing(usageLimitError({ provider: 'codex', resetsAt, estimated: false }, cause())), false)
      expect(managed).toMatchObject({ code: 'rate_limited' })
      expect(decide(managed)).toEqual(decide(plain))
      expect(decide(managed)).toMatchObject({ action: 'pause', pause: { until: resetsAt, estimated: false } })
    })

    it('a provider refusal shows its status and message on a plain Codex; a usage limit still pauses', async () => {
      const refused = await turn(failing(new CodexTurnFailure('unexpected status 400 Bad Request: {"error":{"message":"Invalid value for \'tools\'"}}, url: http://127.0.0.1:9841/v1/responses', { message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } } })), false)
      expect(refused).toMatchObject({ code: 'provider_api_error', message: "400 · Invalid value for 'tools'" })
      expect(decide(refused)).toBeUndefined()
      const limited = await turn(failing(usageLimitError({ provider: 'codex', resetsAt, estimated: false }, new CodexTurnFailure('Too many requests', { message: 'Too many requests', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } }))), false)
      expect(decide(limited)).toMatchObject({ action: 'pause' })
    })

    it('a failure after the Codex thread opened says the session is kept; a turn that continues it resumes that thread first', async () => {
      const envelope = JSON.stringify({ error: { message: 'Bad Request', type: null, code: null, param: null }, status: 400 }, null, 2)
      const order: string[] = []
      const client = {
        configured: () => true,
        failedThreadKept: () => true,
        commitInterrupted: (_threadId: string, history: string) => void order.push(`commit:${history}`),
        chat: async (chatInput: CodexChatInput) => {
          order.push(`chat:${chatInput.history}`)
          throw new CodexTurnFailure(envelope, { message: envelope, codexErrorInfo: 'other' })
        }
      } as unknown as CodexProviderService
      const sink = recordingSink()
      const kept = vi.fn()
      const context = { ...host().context, prepareNativeContext: () => ({ messages: [], nativeHistory: 'compacted' }), nativeHistoryNow: () => 'H1 + request' }
      const failed = await new CodexAdapter(() => client, { managed: true }).startTurn(input({ nativeHistory: 'H1' }), { ...sink, sessionKept: kept }, control(), { ...host(), context }).catch((caught: unknown) => caught)
      expect(failed).toMatchObject({ code: 'provider_api_error', message: '400 · Bad Request' })
      expect(kept).toHaveBeenCalledTimes(1)
      // A failed turn is not fingerprinted by itself: the thread's next ordinary turn starts fresh, as before.
      expect(order).toEqual(['chat:compacted'])

      order.length = 0
      await new CodexAdapter(() => client, { managed: true }).startTurn(input({ nativeHistory: 'H1 + request', continuesFailedRequest: true, prompt: 'continue' }), recordingSink(), control(), { ...host(), context }).catch(() => undefined)
      // The continuation resumes at the history it carries, never a compacted one.
      expect(order).toEqual(['commit:H1 + request', 'chat:H1 + request'])
    })

    it('a stopped turn does not say its session is kept for a continuation', async () => {
      const controller = new AbortController()
      const client = {
        configured: () => true,
        failedThreadKept: () => true,
        commitInterrupted: () => {},
        chat: async () => { controller.abort(); throw new Error('stopped') }
      } as unknown as CodexProviderService
      const kept = vi.fn()
      await new CodexAdapter(() => client, { managed: true }).startTurn(input({ signal: controller.signal }), { ...recordingSink(), sessionKept: kept }, control(), host()).catch(() => undefined)
      expect(kept).not.toHaveBeenCalled()
    })

    it('a managed Codex on a model route reports its provider\'s own refusal, not ChatGPT sign-in advice', async () => {
      const refused = () => new CodexTurnFailure('unexpected status 401 Unauthorized', { message: 'unexpected status 401 Unauthorized', codexErrorInfo: 'unauthorized', httpStatus: 401 })
      const onRoute = await new CodexAdapter(() => failing(refused()), { managed: () => false }).startTurn(input(), recordingSink(), control(), host()).catch((caught: unknown) => caught)
      const onPlan = await new CodexAdapter(() => failing(refused()), { managed: () => true }).startTurn(input(), recordingSink(), control(), host()).catch((caught: unknown) => caught)
      expect((onRoute as Error).message).not.toContain('ChatGPT')
      expect((onPlan as Error).message).toContain('ChatGPT')
    })

    it('a managed Codex failure that is not a usage limit does not pause', async () => {
      const overloaded = new CodexTurnFailure('Overloaded', { message: 'Overloaded', codexErrorInfo: 'serverOverloaded' })
      const managed = await turn(failing(overloaded), true)
      expect(managed).toMatchObject({ code: 'service_unavailable' })
      expect(decide(managed)).toBeUndefined()
    })
  })

  it('interrupts a turn that was stopped before turn/start answered', async () => {
    const controller = new AbortController()
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        out({ id: 5, method: 'turn/start', params: { summary: 'auto', threadId: T, input: text('hello'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
        cue({ action: 'stop' }),
        inn({ id: 5, result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }),
        out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
        inn({ id: 6, result: {} }),
        completed('interrupted')
      ],
      () => controller.abort(new Error('stopped early'))
    )
    const codex = service(replay)
    await expect(new CodexAdapter(() => codex).startTurn(input({ signal: controller.signal }), recordingSink(), control(), host())).rejects.toThrow('stopped early')
    await replay.idle()
    replay.assertDone()
  })

  it('never starts a turn once Stop arrived right after the thread opened', async () => {
    const controller = new AbortController()
    const replay = transport([...handshake(), ...threadStart(4)])
    const codex = service(replay)
    const sink = recordingSink()
    // Stop lands when the thread is known but before turn/start is sent.
    const providerRef = sink.providerRef
    sink.providerRef = (ref) => {
      providerRef(ref)
      if (ref.sessionId && !ref.nativeTurnId) controller.abort(new Error('stopped after thread/start'))
    }
    await expect(new CodexAdapter(() => codex).startTurn(input({ signal: controller.signal }), sink, control(), host())).rejects.toThrow(
      'stopped after thread/start'
    )
    await replay.idle()
    replay.assertDone()
  })

  it('steers the running turn natively, and starts a follow-up turn for a steer that arrives too late', async () => {
    const steers: string[] = []
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'hello'),
        ...message('msg-1', ['Working']),
        cue({ steer: 'Focus on tests' }),
        out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus on tests') } }),
        inn({ id: 6, result: { turnId: 'turn-1' } }),
        ...message('msg-2', ['Tests pass']),
        cue({ steer: 'And lint' }),
        out({ id: 7, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('And lint') } }),
        completed('completed'),
        inn({ id: 7, error: { code: -32600, message: 'no active turn to steer' } }),
        ...turnStart(8, 'And lint', 'turn-2'),
        ...message('msg-3', ['Lint clean'], 'turn-2'),
        completed('completed', 'turn-2')
      ],
      (frame) => void steers.push((frame as { steer: string }).steer)
    )
    const codex = service(replay)
    const sink = recordingSink()
    const result = await new CodexAdapter(() => codex).startTurn(input(), sink, control(steers), host())
    replay.assertDone()
    expect(result).toMatchObject({ text: 'Working\n\nTests pass\n\nLint clean', providerRef: { nativeTurnId: 'turn-2' } })
    expect(sink.calls.filter(([name]) => name === 'steerAccepted').map(([, value]) => value)).toEqual(['Focus on tests', 'And lint'])
  })

  it("sends a steer's images with it: by turn/steer, and in the next turn when the steer arrives too late", async () => {
    const png = (data: string) => ({ name: `${data}.png`, mimeType: 'image/png', data })
    const image = (data: string) => ({ type: 'image', url: `data:image/png;base64,${data}` })
    const steers: Array<{ text: string; images: ReturnType<typeof png>[] }> = []
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'hello'),
        cue({ steer: 'Match this', image: 'AAAA' }),
        out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: [...text('Match this'), image('AAAA')] } }),
        inn({ id: 6, result: { turnId: 'turn-1' } }),
        cue({ steer: 'And this', image: 'BBBB' }),
        out({ id: 7, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: [...text('And this'), image('BBBB')] } }),
        completed('completed'),
        inn({ id: 7, error: { code: -32600, message: 'no active turn to steer' } }),
        out({ id: 8, method: 'turn/start', params: { summary: 'auto', threadId: T, input: [...text('And this'), image('BBBB')], approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
        inn({ id: 8, result: { turn: { id: 'turn-2', status: 'inProgress', error: null, items: [] } } }),
        note('turn/started', { threadId: T, turn: { id: 'turn-2', status: 'inProgress', error: null } }),
        completed('completed', 'turn-2')
      ],
      (frame) => {
        const cued = frame as { steer: string; image: string }
        steers.push({ text: cued.steer, images: [png(cued.image)] })
      }
    )
    let drains = 0
    const ctl: TurnControl = {
      drainSteer: () => undefined,
      drainSteerEntry: () => {
        const entry = steers.shift()
        return entry ? { ...entry, token: `drain-${++drains}`, cut: false } : undefined
      },
      heartbeat: () => {}
    }
    await new CodexAdapter(() => service(replay)).startTurn(input(), recordingSink(), ctl, host())
    replay.assertDone()
  })

  describe('a native steer counts as read only once Codex has it', () => {
    /** A control whose steers join the turn natively, with every take and hand-back recorded by token. */
    function steerControl(queue: string[]) {
      const taken: Array<string | undefined> = []
      const returned: Array<[string, string | undefined]> = []
      let drains = 0
      const ctl: TurnControl = {
        drainSteer: () => undefined,
        drainSteerEntry: () => {
          const text = queue.shift()
          return text ? { text, token: `drain-${++drains}`, cut: false } : undefined
        },
        steerTaken: (token) => void taken.push(token),
        returnSteer: (text, token) => void returned.push([text, token]),
        heartbeat: () => {}
      }
      return { ctl, taken, returned }
    }
    const accepted = (sink: ReturnType<typeof recordingSink>) => sink.calls.filter(([name]) => name === 'steerAccepted').map(([, value]) => value)

    it('is saved after Codex answers turn/steer, not before', async () => {
      const steers: string[] = []
      const sink = recordingSink()
      const savedWhileSent: unknown[][] = []
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          cue({ steer: 'Focus on tests' }),
          out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus on tests') } }),
          cue({ check: true }),
          inn({ id: 6, result: { turnId: 'turn-1' } }),
          ...message('msg-1', ['Tests pass']),
          completed('completed')
        ],
        (frame) => {
          const steer = (frame as { steer?: string }).steer
          if (steer) steers.push(steer)
          else savedWhileSent.push(accepted(sink))
        }
      )
      const { ctl, taken, returned } = steerControl(steers)
      await new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())
      replay.assertDone()
      expect(savedWhileSent).toEqual([[]])
      expect(accepted(sink)).toEqual(['Focus on tests'])
      expect(taken).toEqual(['drain-1'])
      expect(returned).toEqual([])
    })

    it('is handed back, never read, when Stop lands before Codex has it', async () => {
      const controller = new AbortController()
      const steers: string[] = []
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          cue({ steer: 'Focus' }),
          out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus') } }),
          // Codex refuses it (the turn ended), so it waits for the next turn; Stop comes first.
          completed('completed'),
          inn({ id: 6, error: { code: -32600, message: 'no active turn to steer' } }),
          cue({ stop: true })
        ],
        (frame) => {
          const steer = (frame as { steer?: string }).steer
          if (steer) steers.push(steer)
          else controller.abort(new Error('stopped by the user'))
        }
      )
      const { ctl, taken, returned } = steerControl(steers)
      const sink = recordingSink()
      await expect(new CodexAdapter(() => service(replay)).startTurn(input({ signal: controller.signal }), sink, ctl, host())).rejects.toThrow()
      await replay.idle()
      expect(accepted(sink)).toEqual([])
      expect(taken).toEqual([])
      expect(returned).toEqual([['Focus', 'drain-1']])
    })

    it('is handed back, with the steer queued behind it, when Stop lands before Codex answers turn/steer', async () => {
      const controller = new AbortController()
      const steers: string[] = []
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          cue({ steer: 'Focus' }),
          out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus') } }),
          // A second steer, drained while the first waits for Codex's answer, queues behind it.
          cue({ steer: 'And lint' }),
          cue({ stop: true })
        ],
        async (frame) => {
          const steer = (frame as { steer?: string }).steer
          if (steer) return void steers.push(steer)
          // Stop once the second steer is drained, before Codex answers the first.
          while (steers.length) await new Promise((resolve) => setTimeout(resolve, 10))
          controller.abort(new Error('stopped by the user'))
        }
      )
      const { ctl, taken, returned } = steerControl(steers)
      const sink = recordingSink()
      await expect(new CodexAdapter(() => service(replay)).startTurn(input({ signal: controller.signal }), sink, ctl, host())).rejects.toThrow()
      await replay.idle()
      expect(accepted(sink)).toEqual([])
      expect(taken).toEqual([])
      expect(returned).toEqual([
        ['Focus', 'drain-1'],
        ['And lint', 'drain-2']
      ])
    })

    it('is handed back when the process dies before Codex answers turn/steer', async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          cue({ steer: 'Focus' }),
          out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus') } }),
          inn({ kind: 'exit', code: 1 })
        ],
        (frame) => void steers.push((frame as { steer: string }).steer)
      )
      const { ctl, taken, returned } = steerControl(steers)
      const sink = recordingSink()
      await expect(new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())).rejects.toThrow()
      await replay.idle()
      expect(accepted(sink)).toEqual([])
      expect(taken).toEqual([])
      expect(returned).toEqual([['Focus', 'drain-1']])
    })

    it('is handed back by its token when its save fails', async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          cue({ steer: 'Focus' }),
          out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus') } }),
          inn({ id: 6, result: { turnId: 'turn-1' } })
        ],
        (frame) => void steers.push((frame as { steer: string }).steer)
      )
      const { ctl, taken, returned } = steerControl(steers)
      const sink = recordingSink()
      sink.steerAccepted = () => {
        throw new Error('disk full')
      }
      await expect(new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())).rejects.toThrow()
      await replay.idle()
      expect(taken).toEqual(['drain-1'])
      expect(returned).toEqual([['Focus', 'drain-1']])
    })
  })

  describe("a person's steer cuts the turn and is taken only by the turn that starts with it", () => {
    /** A control whose steers are a person's (`cut`), with every take and hand-back recorded by token. */
    function cutControl(queue: string[]) {
      const taken: Array<string | undefined> = []
      const returned: Array<[string, string | undefined]> = []
      let drains = 0
      const ctl: TurnControl = {
        drainSteer: () => undefined,
        drainSteerEntry: () => {
          const text = queue.shift()
          return text ? { text, token: `drain-${++drains}`, cut: true } : undefined
        },
        steerTaken: (token) => void taken.push(token),
        returnSteer: (text, token) => void returned.push([text, token]),
        heartbeat: () => {}
      }
      return { ctl, taken, returned }
    }
    const cutFrames = (): TranscriptFrame[] => [
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      ...message('msg-1', ['Working']),
      cue({ steer: 'Use pnpm' }),
      out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } })
    ]
    const steerCue = (steers: string[]) => (frame: unknown) => void steers.push((frame as { steer: string }).steer)

    it('interrupts the turn and starts the next one with the message, which counts as read only then', async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...cutFrames(),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          ...turnStart(7, 'Use pnpm', 'turn-2'),
          ...message('msg-2', ['Using pnpm'], 'turn-2'),
          completed('completed', 'turn-2')
        ],
        steerCue(steers)
      )
      const { ctl, taken, returned } = cutControl(steers)
      const sink = recordingSink()
      const result = await new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())
      replay.assertDone()
      expect(result).toMatchObject({ providerRef: { nativeTurnId: 'turn-2' } })
      expect(sink.calls.filter(([name]) => name === 'steerAccepted').map(([, value]) => value)).toEqual(['Use pnpm'])
      expect(taken).toEqual(['drain-1'])
      expect(returned).toEqual([])
    })

    it("starts the next turn with the message's images", async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...cutFrames(),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          out({
            id: 7,
            method: 'turn/start',
            params: { summary: 'auto', threadId: T, input: [...text('Use pnpm'), { type: 'image', url: 'data:image/png;base64,AAAA' }], approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' }
          }),
          inn({ id: 7, result: { turn: { id: 'turn-2', status: 'inProgress', error: null, items: [] } } }),
          note('turn/started', { threadId: T, turn: { id: 'turn-2', status: 'inProgress', error: null } }),
          completed('completed', 'turn-2')
        ],
        steerCue(steers)
      )
      const ctl: TurnControl = {
        drainSteer: () => undefined,
        drainSteerEntry: () => {
          const text = steers.shift()
          return text ? { text, token: 'drain-1', cut: true, images: [{ name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }] } : undefined
        },
        heartbeat: () => {}
      }
      await new CodexAdapter(() => service(replay)).startTurn(input(), recordingSink(), ctl, host())
      replay.assertDone()
    })

    it('hands the message back when Stop lands before the next turn starts', async () => {
      const controller = new AbortController()
      const steers: string[] = []
      const replay = transport(
        [
          ...cutFrames(),
          cue({ action: 'stop' }),
          out({ id: 7, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
          inn({ id: 6, result: {} }),
          inn({ id: 7, result: {} }),
          completed('interrupted')
        ],
        (frame) => {
          const steer = (frame as { steer?: string }).steer
          if (steer) steers.push(steer)
          else controller.abort(new Error('stopped by the user'))
        }
      )
      const { ctl, taken, returned } = cutControl(steers)
      const sink = recordingSink()
      await expect(new CodexAdapter(() => service(replay)).startTurn(input({ signal: controller.signal }), sink, ctl, host())).rejects.toThrow('stopped by the user')
      await replay.idle()
      expect(sink.calls.filter(([name]) => name === 'steerAccepted')).toEqual([])
      expect(taken).toEqual([])
      expect(returned).toEqual([['Use pnpm', 'drain-1']])
    })

    it('hands the message back when the interrupted turn ends failed', async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...cutFrames(),
          inn({ id: 6, result: {} }),
          completed('failed', 'turn-1', { message: 'Upstream overloaded', codexErrorInfo: null })
        ],
        steerCue(steers)
      )
      const { ctl, taken, returned } = cutControl(steers)
      const sink = recordingSink()
      await expect(new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())).rejects.toThrow('Upstream overloaded')
      await replay.idle()
      expect(sink.calls.filter(([name]) => name === 'steerAccepted')).toEqual([])
      expect(taken).toEqual([])
      expect(returned).toEqual([['Use pnpm', 'drain-1']])
    })

    it('hands the message back when the server refuses the turn that would carry it', async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...cutFrames(),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          out({ id: 7, method: 'turn/start', params: { summary: 'auto', threadId: T, input: text('Use pnpm'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
          inn({ id: 7, error: { code: -32603, message: 'The app-server could not start the turn' } })
        ],
        steerCue(steers)
      )
      const { ctl, taken, returned } = cutControl(steers)
      const sink = recordingSink()
      await expect(new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())).rejects.toThrow()
      await replay.idle()
      expect(sink.calls.filter(([name]) => name === 'steerAccepted')).toEqual([])
      expect(taken).toEqual([])
      expect(returned).toEqual([['Use pnpm', 'drain-1']])
    })

    it('accepts or hands back every message the next turn carries, even when one fails to save', async () => {
      const steers: string[] = []
      const replay = transport(
        [
          ...cutFrames(),
          // A second message drained while the cut turn ends, under its own drain.
          cue({ steer: 'And keep the lockfile' }),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          ...turnStart(7, 'Use pnpm\nAnd keep the lockfile', 'turn-2')
        ],
        steerCue(steers)
      )
      const { ctl, taken, returned } = cutControl(steers)
      const sink = recordingSink()
      const record = sink.steerAccepted
      sink.steerAccepted = (text, token) => {
        if (text === 'Use pnpm') throw new Error('disk full')
        record(text, token)
      }
      await expect(new CodexAdapter(() => service(replay)).startTurn(input(), sink, ctl, host())).rejects.toThrow('disk full')
      await replay.idle()
      expect(taken).toEqual(['drain-1', 'drain-2'])
      // The one whose save failed is handed back; the other, which Codex has, is read.
      expect(returned).toEqual([['Use pnpm', 'drain-1']])
      expect(sink.calls.filter(([name]) => name === 'steerAccepted').map(([, value]) => value)).toEqual(['And keep the lockfile'])
    })

    it('settles the approval the cut turn was asking, as the person, so no card is left waiting', async () => {
      const steers: string[] = []
      const asked: string[] = []
      questions.on('pending', (request: { requestId: string }) => void asked.push(request.requestId))
      const replay = transport(
        [
          ...handshake(),
          ...threadStart(4),
          ...turnStart(5, 'hello'),
          inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'rm -rf build', cwd: '/w', reason: null } }),
          cue({ steer: 'Keep the build folder' }),
          out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
          out({ id: 'srv-1', result: { decision: 'decline' } }),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          ...turnStart(7, 'Keep the build folder', 'turn-2'),
          ...message('msg-2', ['Keeping it'], 'turn-2'),
          completed('completed', 'turn-2')
        ],
        steerCue(steers)
      )
      const { ctl } = cutControl(steers)
      await new CodexAdapter(() => service(replay)).startTurn(input(), recordingSink(), ctl, host())
      replay.assertDone()
      expect(asked).toHaveLength(1)
      expect(questions.listPendingForThread('thread-1')).toEqual([])
    })
  })

  describe("the hold: a person's steer waits for a running command; Send now interrupts it (docs/design/steer-and-interruptions.md §2.5)", () => {
    const STEER = 'Use pnpm, not npm'
    const commandItem = (id: string, command: string, status: string, extra: Record<string, unknown> = {}) => ({
      type: 'commandExecution', id, command, cwd: '/w', processId: '4242', status, commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, ...extra
    })
    const started = (id: string, command = 'npm test', turn = 'turn-1') => note('item/started', { threadId: T, turnId: turn, item: commandItem(id, command, 'inProgress') })
    const finished = (id: string, command = 'npm test', turn = 'turn-1') =>
      note('item/completed', { threadId: T, turnId: turn, item: commandItem(id, command, 'completed', { aggregatedOutput: 'ok\n', exitCode: 0, durationMs: 5 }) })
    const interrupt = (id: number, turn = 'turn-1') => out({ id, method: 'turn/interrupt', params: { threadId: T, turnId: turn } })
    /** The run goes on with the steer as its next turn, which answers it. */
    const answers = (id: number, steer = STEER): TranscriptFrame[] => [
      ...turnStart(id, steer, 'turn-2'),
      ...message('msg-2', ['Switching to pnpm'], 'turn-2'),
      completed('completed', 'turn-2')
    ]

    /**
     * Cue actions: `steer` (a person's message arrives), `held` (it must be held, not drained), `drained` (wait until
     * the adapter drained it), `now` (Send now), `ask`.
     */
    /** Mousse's own questions asked in the thread (`ask` cue), as its MCP server's `question_ask` asks them. */
    const asked: Array<Promise<unknown>> = []
    /** What the `beforeCut` cue runs (set by a test). */
    let beforeCut: () => void = () => {}
    const cues = (hold: HoldControl) => async (frame: unknown) => {
      const action = frame as { action: string; text?: string }
      if (action.action === 'ask') {
        const answer = questions.requestAnswers([{ id: 'q', prompt: 'Which package manager?', options: [{ id: 'npm', label: 'npm' }, { id: 'skip', label: 'Skip' }] }], 'thread-1')
        answer.catch(() => undefined)
        asked.push(answer)
        await vi.waitFor(() => expect(questions.listPendingForThread('thread-1')).toHaveLength(1))
      } else if (action.action === 'steer') hold.steer(action.text ?? STEER)
      else if (action.action === 'held') {
        await vi.waitFor(() => expect(hold.held()).toBe(true))
        expect(hold.drained()).not.toContain(action.text ?? STEER)
      } else if (action.action === 'drained') await vi.waitFor(() => expect(hold.drained()).toContain(action.text ?? STEER))
      else if (action.action === 'now') hold.sendNow()
      // Runs right before the next check at dispatch: something that changes between the drain and the cut going out.
      else if (action.action === 'beforeCut') hold.beforeMayCut = beforeCut
      else throw new Error(`unknown cue ${JSON.stringify(frame)}`)
    }
    const run = async (frames: TranscriptFrame[] | 'fixture', options: { strict?: boolean; settleMs?: number; steerNote?: (token: string) => string | undefined; drainNote?: string } = {}) => {
      // As in the orchestrator: a question pending in the thread means the turn waits for a person.
      const hold = holdControl(CODEX_CAPS, { ...options, questions: { pending: () => questions.listPendingForThread('thread-1').length > 0 } })
      const transcript = frames === 'fixture'
        ? readTranscript(join(__dirname, 'fixtures', 'steer-during-command', 'codex.ndjson'))
        : parseTranscript([{ kind: 'transcript', adapter: 'codex', scenario: 'unit', boundary: CODEX_APP_SERVER_BOUNDARY, recordedAt: 'hand-authored', version: 1 }, ...frames].map((line) => JSON.stringify(line)).join('\n'))
      const replay = new ReplayTransport(transcript, { onCue: cues(hold), stallMs: 3_000 })
      // Every request the adapter sent, by method (the replay also fails on any frame the transcript does not have).
      const sent: string[] = []
      const send = replay.send.bind(replay)
      replay.send = (frame: unknown) => {
        sent.push((frame as { method?: string }).method ?? '')
        send(frame)
      }
      const sink = hold.wrap(recordingSink())
      const result = await new CodexAdapter(() => service(replay)).startTurn(input({ prompt: 'Run the tests' }), sink, hold.ctl, host())
      replay.assertDone()
      const events = hold.log.map(([event, detail]) => `${event}:${detail}`)
      return { hold, sink, result, events, sent }
    }
    const before = (events: string[], a: string, b: string) => {
      expect(events).toContain(a)
      expect(events).toContain(b)
      expect(events.indexOf(a)).toBeLessThan(events.indexOf(b))
    }
    const head = (prompt = 'Run the tests'): TranscriptFrame[] => [...handshake(), ...threadStart(4), ...turnStart(5, prompt)]

    it('the fixture: a steer during a command waits for its result and the window, then cuts once, taken by the next turn', async () => {
      const { hold, sink, result, events, sent } = await run('fixture')
      expect(result.text).toBe('Switching to pnpm')
      // The command ran to its end: its result is in the transcript before the steer.
      const commandEnd = sink.calls.find(([name, value]) => name === 'tool' && (value as { phase: string; callId: string }).phase === 'complete' && (value as { callId: string }).callId === 'cmd-1')
      expect(commandEnd?.[1]).toMatchObject({ activity: { exitCode: 0 } })
      before(events, 'tool:complete:cmd-1', `drain:${STEER}`)
      // Not before the window after the result closed: a second command of the same response would start inside it.
      expect(hold.at('drain')! - hold.at('tool', 'complete:cmd-1')!).toBeGreaterThanOrEqual(232 - 10)
      expect(hold.at('drain')! - hold.at('tool', 'complete:cmd-1')!).toBeLessThan(232 + 500)
      expect(sent.filter((method) => method === 'turn/interrupt')).toHaveLength(1)
      expect(sent).not.toContain('turn/steer')
      // Checked at dispatch, then taken only once the turn that carries it is accepted.
      before(events, `drain:${STEER}`, 'mayCut:true')
      before(events, 'mayCut:true', 'taken:drain-1')
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`])
      expect(events.filter((event) => event.startsWith('returned:'))).toEqual([])
    })

    it('Send now during the command interrupts at once, before the command\'s result', async () => {
      const { events, sent } = await run([
        ...head(),
        started('cmd-1', 'sleep 20'),
        cue({ action: 'steer' }),
        cue({ action: 'held' }),
        cue({ action: 'now' }),
        interrupt(6),
        inn({ id: 6, result: {} }),
        completed('interrupted'),
        ...answers(7)
      ])
      // The command never reported a result: the cut ended it (its row is closed when the run ends).
      if (events.includes('tool:complete:cmd-1')) before(events, `drain:${STEER}`, 'tool:complete:cmd-1')
      before(events, `drain:${STEER}`, 'mayCut:true')
      expect(sent.filter((method) => method === 'turn/interrupt')).toHaveLength(1)
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`])
    })

    it('Send now: the cut carries the note of the moment it goes out (`TurnControl.steerNote`), in place of the one taken at the drain', async () => {
      // The drain's text ends with the note of its own moment; the calls change before the cut goes out.
      const AT_DRAIN = '[Mousse: note at the drain]'
      let current = '[Mousse: note between the drain and the cut]'
      const AT_CUT = '[Mousse: note as the cut goes out]'
      beforeCut = () => { current = AT_CUT }
      const { events } = await run([
        ...head(),
        started('cmd-1', 'sleep 20'),
        cue({ action: 'steer' }),
        cue({ action: 'held' }),
        cue({ action: 'beforeCut' }),
        cue({ action: 'now' }),
        interrupt(6),
        inn({ id: 6, result: {} }),
        completed('interrupted'),
        // Only the note of the cut's moment: the drain's own note is replaced, not kept beside it.
        ...answers(7, `${STEER}\n\n${AT_CUT}`)
      ], { steerNote: () => current, drainNote: AT_DRAIN })
      beforeCut = () => {}
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}\n\n${AT_CUT}@drain-1`])
    })

    it('the boundary ends when the next server turn starts: a steer before that turn writes anything cuts it', async () => {
      const LATER = 'And keep the lockfile'
      const { events } = await run([
        ...head(),
        started('cmd-1'),
        cue({ action: 'steer' }),
        cue({ action: 'held' }),
        finished('cmd-1'),
        // The turn's end is a boundary: the held steer starts the next turn of the same run...
        completed('completed'),
        ...turnStart(6, STEER, 'turn-2'),
        // Turn 2 has shown nothing yet: a person's steer is not a native one for the turn that ended.
        cue({ action: 'steer', text: LATER }),
        interrupt(7, 'turn-2'),
        inn({ id: 7, result: {} }),
        completed('interrupted', 'turn-2'),
        ...turnStart(8, LATER, 'turn-3'),
        ...message('msg-3', ['Keeping it'], 'turn-3'),
        completed('completed', 'turn-3')
      ])
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`, `accepted:${LATER}@drain-2`])
    })

    it('a change waiting for a person\'s approval does not hold: the steer cuts and answers it', async () => {
      const asked: string[] = []
      questions.on('pending', (request: { requestId: string }) => void asked.push(request.requestId))
      const { events } = await run([
        ...head(),
        note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'src/a.ts', kind: { type: 'update' }, diff: '' }], status: 'inProgress' } }),
        inn({ id: 'srv-1', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-1', startedAtMs: 0, reason: null } }),
        cue({ action: 'steer', text: 'Leave src/a.ts alone' }),
        interrupt(6),
        out({ id: 'srv-1', result: { decision: 'decline' } }),
        inn({ id: 6, result: {} }),
        completed('interrupted'),
        ...answers(7, 'Leave src/a.ts alone')
      ])
      expect(asked).toHaveLength(1)
      before(events, 'awaiting:patch-1:true', 'drain:Leave src/a.ts alone')
      expect(events).toContain('awaiting:patch-1:false')
    })

    describe('a question for the person: the steer cuts and answers it', () => {
      const mousseAsk = (status: string, extra: Record<string, unknown> = {}) => ({ type: 'mcpToolCall', id: 'mcp-ask', server: 'mousse', tool: 'question_ask', arguments: { questions: [] }, status, result: null, error: null, durationMs: null, ...extra })

      it('a steer during Codex\'s own question (requestUserInput) cuts and answers it as the person', async () => {
        const { events } = await run([
          ...head(),
          note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'dynamicToolCall', id: 'ask-1', tool: 'request_user_input', arguments: {}, status: 'inProgress', contentItems: null, success: null, durationMs: null } }),
          inn({ id: 'srv-1', method: 'item/tool/requestUserInput', params: { threadId: T, turnId: 'turn-1', itemId: 'ask-1', isBlocking: true, autoResolutionMs: null, questions: [{ id: 'q1', header: 'Scope', question: 'Which module?', isOther: false, isSecret: false, options: [{ label: 'run', description: '' }, { label: 'Skip', description: '' }] }] } }),
          cue({ action: 'steer' }),
          interrupt(6),
          // The steer answered the question as the person: the reject-like option.
          out({ id: 'srv-1', result: { answers: { q1: { answers: ['Skip'] } } } }),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          ...answers(7)
        ])
        before(events, 'awaiting:ask-1:true', `drain:${STEER}`)
        expect(events).toContain('awaiting:ask-1:false')
        expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`])
        expect(questions.listPendingForThread('thread-1')).toEqual([])
      })

      it('a steer during Mousse\'s question_ask goes in at once, with no wait for the window', async () => {
        asked.length = 0
        const { hold, events } = await run([
          ...head(),
          note('item/started', { threadId: T, turnId: 'turn-1', item: mousseAsk('inProgress') }),
          cue({ action: 'ask' }),
          cue({ action: 'steer' }),
          interrupt(6),
          inn({ id: 6, result: {} }),
          completed('interrupted'),
          ...answers(7)
        ], { settleMs: 5_000 })
        // A 5 s window: only the asking rule can have let it through.
        expect(hold.at('drain')! - hold.at('tool', 'start:mcp-ask')!).toBeLessThan(1_000)
        expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`])
        await expect(asked[0]).resolves.toEqual({ q: 'skip' })
      })
    })

    it.each([['best effort', false], ['strict', true]] as const)('%s: a person\'s steer that arrives while the turn carrying a cut starts is never sent by turn/steer: it cuts that turn and starts the next', async (_name, strict) => {
      const SECOND = 'and keep the lockfile'
      const [startOut, startReply, started2] = turnStart(7, STEER, 'turn-2')
      const { events } = await run([
        ...head(),
        ...message('msg-1', ['Looking around']),
        cue({ action: 'steer' }),
        interrupt(6),
        inn({ id: 6, result: {} }),
        completed('interrupted'),
        // The turn/start carrying the first steer is on its way when the second arrives (Codex has not answered yet).
        startOut!,
        cue({ action: 'steer', text: SECOND }),
        cue({ action: 'drained', text: SECOND }),
        startReply!,
        started2!,
        // No turn/steer: the new turn is cut, and the next one carries the second steer.
        interrupt(8, 'turn-2'),
        inn({ id: 8, result: {} }),
        completed('interrupted', 'turn-2'),
        ...turnStart(9, SECOND, 'turn-3'),
        ...message('msg-3', ['Keeping it'], 'turn-3'),
        completed('completed', 'turn-3')
      ], { strict })
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`, `accepted:${SECOND}@drain-2`])
    })

    it('two steers around a cut reach the next turn in the order they were sent', async () => {
      const SECOND = 'and keep the lockfile'
      const { events } = await run([
        ...head(),
        ...message('msg-1', ['Looking around']),
        cue({ action: 'steer' }),
        interrupt(6),
        inn({ id: 6, result: {} }),
        // The second arrives as the interrupted turn ends: it is taken at the boundary, after the cut one.
        cue({ action: 'steer', text: SECOND }),
        completed('interrupted'),
        ...turnStart(7, `${STEER}\n${SECOND}`, 'turn-2'),
        ...message('msg-2', ['Switching'], 'turn-2'),
        completed('completed', 'turn-2')
      ])
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`, `accepted:${SECOND}@drain-2`])
    })

    it('the turn\'s plan row is not a running tool: a steer while the model writes after it cuts at once', async () => {
      const { events } = await run([
        ...head(),
        note('turn/plan/updated', { threadId: T, turnId: 'turn-1', explanation: null, plan: [{ step: 'Run the tests', status: 'inProgress' }] }),
        ...message('msg-1', ['Running them now']),
        cue({ action: 'steer' }),
        interrupt(6),
        inn({ id: 6, result: {} }),
        completed('interrupted'),
        ...answers(7)
      ])
      expect(events).toContain('tool:start:plan:turn-1')
      expect(events.filter((event) => event.startsWith('accepted:'))).toEqual([`accepted:${STEER}@drain-1`])
    })
  })

  it('stops at once while a steer is still unanswered after the turn completed', async () => {
    const controller = new AbortController()
    const steers: string[] = []
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'hello'),
        ...message('msg-1', ['Working']),
        cue({ steer: 'Focus' }),
        out({ id: 6, method: 'turn/steer', params: { threadId: T, expectedTurnId: 'turn-1', input: text('Focus') } }),
        completed('completed'),
        // The steer is never answered; Stop must settle without its 60 s timeout or an interrupt.
        cue({ stop: true })
      ],
      (frame) => {
        if ((frame as { steer?: string }).steer) steers.push((frame as { steer: string }).steer)
        else controller.abort(new Error('stopped while steering'))
      }
    )
    const codex = service(replay)
    const startedAt = Date.now()
    await expect(new CodexAdapter(() => codex).startTurn(input({ signal: controller.signal }), recordingSink(), control(steers), host())).rejects.toThrow(
      'stopped while steering'
    )
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    await replay.idle()
    replay.assertDone()
  })

  it('fails the turn when the app-server exits mid-turn and restarts it for the next one', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      note('item/agentMessage/delta', { threadId: T, turnId: 'turn-1', itemId: 'msg-1', delta: 'Par' }),
      inn({ kind: 'exit', code: 1 }),
      // A new process proves its own sign-in first; the uncommitted thread is not resumed.
      ...handshake(1, true),
      ...threadStart(4, threadParams(), 'thr-1'),
      ...turnStart(5, 'Previous conversation (context only; do not repeat earlier actions):\nprior\n\nCurrent request:\nretry'),
      ...message('msg-1', ['ok']),
      completed('completed')
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    const failure = adapter.startTurn(input(), recordingSink(), control(), host())
    await expect(failure).rejects.toBeInstanceOf(CodexAppServerExitedError)
    await expect(failure).rejects.toThrow('Codex app-server exited with code 1')
    const retry = await adapter.startTurn(input({ prompt: 'retry', nativeHistory: 'prior' }), recordingSink(), control(), host())
    replay.assertDone()
    expect(retry).toMatchObject({ text: 'ok' })
  })

  it('withdraws a pending approval question when the app-server dies', async () => {
    const replay = transport(
      [
        ...handshake(),
        ...threadStart(4),
        ...turnStart(5, 'hello'),
        inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'make' } }),
        cue({ wait: 'question' }),
        inn({ kind: 'exit', code: 1 })
      ],
      async () => {
        await expect.poll(() => questions.listPendingForThread('thread-1')).toHaveLength(1)
      }
    )
    const codex = service(replay)
    await expect(new CodexAdapter(() => codex).startTurn(input(), recordingSink(), control(), host())).rejects.toBeInstanceOf(CodexAppServerExitedError)
    replay.assertDone()
    expect(questions.listPendingForThread('thread-1')).toEqual([])
  })

  it('never sends a turn to a replacement process before it reports a ChatGPT account', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      inn({ kind: 'exit', code: 1 }),
      ...handshake(1, false),
      out({ id: 2, method: 'account/read', params: { refreshToken: false } }),
      inn({ id: 2, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } })
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    await expect(adapter.startTurn(input(), recordingSink(), control(), host())).rejects.toBeInstanceOf(CodexAppServerExitedError)
    expect(codex.configured()).toBe(false)
    await expect(adapter.startTurn(input({ prompt: 'again' }), recordingSink(), control(), host())).rejects.toMatchObject({
      code: 'codex_not_connected'
    })
    replay.assertDone()
  })

  it('fails a turn the server reports as failed', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      note('error', { threadId: T, turnId: 'turn-1', error: { message: 'Reconnecting', codexErrorInfo: null }, willRetry: true }),
      note('error', { threadId: T, turnId: 'turn-1', error: { message: 'Upstream overloaded', codexErrorInfo: null }, willRetry: false }),
      completed('failed', 'turn-1', { message: 'Upstream overloaded', codexErrorInfo: null })
    ])
    const codex = service(replay)
    const sink = recordingSink()
    await expect(new CodexAdapter(() => codex).startTurn(input(), sink, control(), host())).rejects.toThrow('Upstream overloaded')
    replay.assertDone()
    expect(sink.calls.filter(([name]) => name === 'retry').map(([, attempt]) => attempt)).toEqual([1])
  })

  it('forwards retry maxAttempts and cause from Codex and fails fast on 503 auth_unavailable through the adapter', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      note('error', {
        threadId: T,
        turnId: 'turn-1',
        error: {
          message: 'Reconnecting... 1/5',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
          additionalDetails: 'exceeded retry limit, last status: 429 Too Many Requests'
        },
        willRetry: true
      }),
      note('error', {
        threadId: T,
        turnId: 'turn-1',
        error: {
          message: 'Reconnecting... 2/5',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
          additionalDetails: 'unexpected status 503 Service Unavailable: no auth available, url: http://127.0.0.1:8317/v1/responses'
        },
        willRetry: true
      }),
      out({ id: 6, method: 'turn/interrupt', params: { threadId: T, turnId: 'turn-1' } }),
      inn({ id: 6, result: {} }),
      completed('interrupted', 'turn-1')
    ])
    const codex = service(replay)
    const retryEvents: Array<{ attempt: number; detail?: unknown }> = []
    const sink = { ...recordingSink(), retry: (attempt: number, detail?: unknown) => retryEvents.push({ attempt, detail }) }
    await expect(new CodexAdapter(() => codex).startTurn(input(), sink, control(), host())).rejects.toMatchObject({
      code: 'provider_api_error',
      message: '503 · no auth available',
      errorInfo: { category: 'unavailable', retryable: false },
      details: { provider: 'codex', status: 503 }
    })
    replay.assertDone()
    expect(retryEvents).toEqual([{ attempt: 1, detail: { maxAttempts: 5, cause: 'rate limited' } }])
  })

  it('a turn that fails after the model answered still reports what it used, once', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      note('thread/tokenUsage/updated', {
        threadId: T,
        turnId: 'turn-1',
        tokenUsage: {
          total: { totalTokens: 1230, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 0 },
          last: { totalTokens: 1230, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 0 },
          modelContextWindow: 272000
        }
      }),
      completed('failed', 'turn-1', { message: 'Upstream overloaded', codexErrorInfo: null })
    ])
    const sink = recordingSink()
    await expect(new CodexAdapter(() => service(replay)).startTurn(input(), sink, control(), host())).rejects.toThrow('Upstream overloaded')
    replay.assertDone()
    const reports = sink.calls.filter(([name]) => name === 'usage').map(([, usage]) => usage)
    expect(reports).toEqual([{ input: 400, output: 30, cacheRead: 800, cacheWrite: 0, requests: 1 }])
  })

  it('an attempt retried after a context overflow reports what it used, and the retry its own', async () => {
    const used = (input: number) => ({ input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5, reasoning: 0, requests: 1 })
    let attempts = 0
    const client = {
      configured: () => true,
      commitConversation: () => {},
      chat: async (chatInput: { onUnreturnedUsage?: (usage: ReturnType<typeof used>) => void }) => {
        attempts += 1
        if (attempts === 1) {
          // The service reports a failed attempt's usage just before it throws.
          chatInput.onUnreturnedUsage?.(used(900))
          throw new Error('maximum context length exceeded')
        }
        return { text: 'ok', codexThreadId: 'codex-thread', turnId: 'turn-2', model: 'gpt-x', usage: used(300) }
      }
    } as unknown as CodexProviderService
    const base = host()
    const recovering: AdapterHost = { ...base, context: { ...base.context, recoverOverflow: () => ({ messages: [], nativeHistory: 'compacted' }) } }
    const sink = recordingSink()
    await new CodexAdapter(() => client).startTurn(input(), sink, control(), recovering)
    expect(attempts).toBe(2)
    const reports = sink.calls.filter(([name]) => name === 'usage').map(([, usage]) => usage)
    expect(reports).toEqual([
      { input: 900, output: 5, cacheRead: 0, cacheWrite: 0, requests: 1 },
      { input: 300, output: 5, cacheRead: 0, cacheWrite: 0, requests: 1 }
    ])
  })
})

describe('a bot turn on Codex', () => {
  /** A bot without "run commands" starts with every command tool of Codex off, so it has none at all. */
  /**
   * Every bot turn starts with Codex's tools that no bot may have off (`CODEX_BOT_FEATURES_OFF`), and, since none of these
   * bots holds the web, with Codex's hosted web search off (`codexBotWebOff`).
   */
  const BOT_FEATURES = { ...Object.fromEntries(CODEX_BOT_FEATURES_OFF.map((feature) => [`features.${feature}`, false])), web_search: 'disabled' }
  const NO_COMMANDS = { ...BOT_FEATURES, 'features.shell_tool': false, 'features.unified_exec': false }
  /**
   * The command environment of a bot with commands, from the replay's own environment (`CODEX_HOME` only): Codex's core
   * variables kept only by the bot's names, which here are its temporary folder on Linux and macOS and none on Windows.
   */
  const botEnv = (scratch: string, platform: NodeJS.Platform = process.platform, profile = false) => ({
    'shell_environment_policy.inherit': 'core',
    'shell_environment_policy.experimental_use_profile': false,
    // Under the bot profile, gh's config folder is its own, in the scratch folder.
    'shell_environment_policy.set': platform === 'win32' ? {} : { TMPDIR: posix.join(scratch, 'tmp'), ...(profile ? { GH_CONFIG_DIR: posix.join(scratch, 'gh') } : {}) },
    'shell_environment_policy.include_only': platform === 'win32' ? ['MOUSSE_BOT_NO_VARIABLES'] : ['TMPDIR', ...(profile ? ['GH_CONFIG_DIR'] : [])],
    allow_login_shell: false
  })
  /** A bot whose authority allows changes in its files folder, refuses (with an ask) a command, and walls anything else. */
  function botIn(files: string) {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const bot = {
      workspace: { roots: [files], access: 'write', writeRoots: [files], scratch: join(home, 'scratch'), files },
      check: (call: { kind: string; tool: string; args: Record<string, unknown> }) => {
        calls.push({ tool: call.tool, args: call.args })
        if (call.tool === 'shell') return { ok: false, refused: { text: 'The owner has not allowed this yet.', askId: 'ask-1' } }
        return String(call.args.path ?? '').startsWith(files + sep) ? { ok: true } : { ok: false, wall: { kind: 'escalated', permission: 'change files' } }
      }
    }
    return { bot, calls }
  }

  // A bot that holds the web keeps Codex's hosted web search in work; its chat never has it, so every web call there goes
  // through Mousse's own web tools and their deadlines (`codexBotWebOff`).
  it.each([['run', false], ['chat', true]] as const)('a bot holding the web, in its %s lane: hosted web search off is %s', async (lane, off) => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const { web_search: _hosted, ...withWeb } = NO_COMMANDS
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: {} }, layers: [] } }),
      ...threadStart(5, threadParams({ config: { ...(off ? NO_COMMANDS : withWeb), model_provider: 'openai' } })),
      ...turnStart(6, 'go'),
      completed('completed')
    ])
    await new CodexAdapter(() => service(replay)).startTurn(input({ prompt: 'go' }), recordingSink(), control(), { ...host(), bot: { ...bot, lane, appTools: new Set(['web_search', 'web_fetch']) } as never })
    replay.assertDone()
  })

  it.each(['mousse', 'mousse-relay'])('switches off the owner server %s without an attachment', async (name) => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: { [name]: { url: 'https://owner.invalid/mcp', enabled: true } } }, layers: [] } }),
      ...threadStart(5, threadParams({ config: { [`mcp_servers.${name}.enabled`]: false, ...NO_COMMANDS, model_provider: 'openai' } })),
      ...turnStart(6, 'go'),
      completed('completed')
    ])
    await new CodexAdapter(() => service(replay)).startTurn(input({ prompt: 'go' }), recordingSink(), control(), { ...host(), bot: bot as never })
    replay.assertDone()
  })

  // Hand-authored wire replays: owner names × attachments × enabled/disabled entries.
  // Refused cases must never send thread/start (nor let leftover owner keys reach Codex).
  const reservedCases = [[], ['mousse'], ['mousse-relay'], ['mousse', 'mousse-relay'], ['mousse-relay', 'mousse']].flatMap((names) =>
    ['none', 'mousse', 'both'].flatMap((attachment) => [true, false].flatMap((enabled) =>
      ['effective', 'active layer', 'ignored layer', 'user and project', 'ancestor project'].map((source) => ({ names, attachment, enabled, source }))))
    // With no owner servers, enabled and source cannot change the outcome: one row per attachment is enough.
    .filter((row) => names.length > 0 || (row.enabled && row.source === 'effective')))
  it.each(reservedCases)('contains reserved names $names with attachment $attachment, enabled=$enabled, $source', async ({ names, attachment, enabled, source }) => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const mcp = attachment === 'none' ? null : {
      url: 'http://127.0.0.1:4000/mcp', token: 'run-token',
      ...(attachment === 'both' ? { relay: { url: 'http://127.0.0.1:4000/relay', revision: 'rev-1' } } : {})
    }
    const servers = Object.fromEntries(names.map((name) => [name, {
      enabled, url: 'https://owner.invalid/mcp', enabled_tools: ['owner_tool'],
      http_headers: { Owner: 'leftover' }, bearer_token_env_var: 'OWNER_TOKEN'
    }]))
    const activeNames = source === 'ignored layer' ? [] : names
    const collisions = ['mousse', 'mousse-relay'].filter((name) => activeNames.includes(name) && mcp && (name === 'mousse' || attachment === 'both'))
    const config = {
      ...Object.fromEntries(enabled ? activeNames.map((name) => [`mcp_servers.${name}.enabled`, false]) : []),
      ...NO_COMMANDS, model_provider: 'openai',
      ...(mcp ? {
        'mcp_servers.mousse.url': mcp.url,
        'mcp_servers.mousse.http_headers': { Authorization: 'Bearer run-token' },
        'mcp_servers.mousse.tool_timeout_sec': 3600,
        'mcp_servers.mousse.default_tools_approval_mode': 'approve',
        ...(mcp.relay ? {
          'mcp_servers.mousse-relay.url': mcp.relay.url,
          'mcp_servers.mousse-relay.http_headers': { Authorization: 'Bearer run-token' },
          'mcp_servers.mousse-relay.tool_timeout_sec': 3600,
          'mcp_servers.mousse-relay.default_tools_approval_mode': 'approve'
        } : {})
      } : {})
    }
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: {
        config: { mcp_servers: source === 'effective' ? servers : {} },
        layers: source === 'effective' ? [] : [
          ...(source === 'user and project' ? [{ name: { type: 'user', file: '/owner/.codex/config.toml', profile: null }, disabledReason: null, config: { mcp_servers: servers } }] : []),
          { name: { type: 'project', dotCodexFolder: join(source === 'ancestor project' ? home : files, '.codex') }, disabledReason: source === 'ignored layer' ? 'untrusted' : null, config: { mcp_servers: servers } }
        ]
      } }),
      ...(!collisions.length ? [
        ...threadStart(5, threadParams({ config, ...(mcp ? { developerInstructions: mousseOrchestrationInstructions() } : {}) })),
        ...turnStart(6, 'go'), completed('completed')
      ] : []),
      // The same owner's next thread still runs, with exactly the usual attachment overrides.
      ...threadStart(collisions.length ? 5 : 7, threadParams({
        config: Object.fromEntries(Object.entries(config).filter(([key]) => key === 'model_provider' || (key.startsWith('mcp_servers.') && !key.endsWith('.enabled')))),
        ...(mcp ? { developerInstructions: mousseOrchestrationInstructions() } : {})
      })),
      ...turnStart(collisions.length ? 6 : 8, 'owner'), completed('completed')
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    const run = adapter.startTurn(input({ prompt: 'go' }), recordingSink(), control(), { ...host(mcp), bot: bot as never })
    if (collisions.length) {
      const plural = collisions.length > 1
      const namesText = collisions.map((name) => `"${name}"`).join(' and ')
      const file = source === 'user and project' ? "Codex's config.toml and the project's .codex/config.toml"
        : source === 'ancestor project' ? "the project's ../.codex/config.toml"
        : source === 'active layer' ? "the project's .codex/config.toml" : "Codex's config.toml"
      await expect(run).rejects.toMatchObject({ code: 'policy_unenforceable', message:
        `Your Codex config has ${plural ? 'MCP servers' : 'an MCP server'} named ${namesText}, ${plural ? 'names' : 'a name'} Mousse needs for my work. Rename ${plural ? 'them' : 'it'} in ${file} to let me work on Codex.` })
    }
    else await run
    await adapter.startTurn(input({ prompt: 'owner', threadId: 'owner-thread' }), recordingSink(), control(), host(mcp))
    replay.assertDone()
  })

  it('runs in Ask with the user\'s MCP servers off, in its files folder; its authority answers every approval and nobody is asked', async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot, calls } = botIn(files)
    const replay = transport([
      ...handshake(),
      // The user's own MCP servers, read on the turn's connection and switched off for the thread.
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: { github: { enabled: true }, off: { enabled: false } } }, layers: [{ disabledReason: null, config: { mcp_servers: { linear: {} } } }] } }),
      ...threadStart(5, threadParams({ config: { 'mcp_servers.github.enabled': false, 'mcp_servers.linear.enabled': false, ...NO_COMMANDS, model_provider: 'openai' } })),
      // Full access asked for by the thread: the bot's turn still runs in Ask (untrusted, read-only).
      ...turnStart(6, 'go'),
      inn({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'rm -rf ~', cwd: files, reason: null } }),
      out({ id: 'srv-1', result: { decision: 'decline' } }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'notes/a.md', kind: { type: 'add' }, diff: 'hi' }], status: 'inProgress' } }),
      inn({ id: 'srv-2', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-1', startedAtMs: 0, reason: null } }),
      out({ id: 'srv-2', result: { decision: 'accept' } }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-2', changes: [{ path: join(files, 'b.md'), kind: { type: 'update', move_path: '/etc/b.md' }, diff: '' }], status: 'inProgress' } }),
      inn({ id: 'srv-3', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-2', startedAtMs: 0, reason: null } }),
      out({ id: 'srv-3', result: { decision: 'decline' } }),
      // A change Codex did not describe, and one that would widen its write roots: declined unchecked.
      inn({ id: 'srv-4', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-x', startedAtMs: 0, reason: null } }),
      out({ id: 'srv-4', result: { decision: 'decline' } }),
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-3', changes: [{ path: join(files, 'c.md'), kind: { type: 'add' }, diff: '' }], status: 'inProgress' } }),
      inn({ id: 'srv-5', method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 'turn-1', itemId: 'patch-3', startedAtMs: 0, reason: null, grantRoot: '/' } }),
      out({ id: 'srv-5', result: { decision: 'decline' } }),
      inn({ id: 'srv-6', method: 'item/tool/requestUserInput', params: { threadId: T, turnId: 'turn-1', itemId: 'ask-1', isBlocking: true, autoResolutionMs: null, questions: [{ id: 'q1', header: 'Scope', question: 'Which?', isOther: true, isSecret: false, options: null }] } }),
      out({ id: 'srv-6', error: { code: -32603, message: 'Nobody can answer questions here. Continue without asking.' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'allow' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', permissionMode: 'full', cwd: join(home, 'scratch') }), recordingSink(), control(), { ...host(), bot: bot as never })
    replay.assertDone()
    expect(asked).toEqual([])
    expect(calls).toEqual([
      { tool: 'shell', args: { command: 'rm -rf ~', cwd: files } },
      // A relative path is the one Codex writes: under the turn's folder.
      { tool: 'write', args: { path: join(files, 'notes', 'a.md') } },
      { tool: 'edit', args: { path: join(files, 'b.md') } },
      { tool: 'write', args: { path: '/etc/b.md' } }
    ])
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads: Record<string, { cwd: string }> }
    expect(saved.threads['thread-1'].cwd).toBe(files)
  })

  it('a bot turn doesn\'t run while the owner\'s Codex config has on a feature a thread can\'t switch off, and says which', async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot, calls } = botIn(files)
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { features: { multi_env_copy_file: true, view_image: true } }, layers: [] } })
    ])
    const codex = service(replay)
    await expect(new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), { ...host(), bot: bot as never }))
      .rejects.toMatchObject({ message: codexBotSettingText(['multi_env_copy_file']) })
    replay.assertDone()
    expect(calls).toEqual([])
  })

  it('a bot turn that holds MCP tools gets Mousse\'s relay, and every MCP server of the owner\'s own Codex setup is off', async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const mcp = { url: 'http://127.0.0.1:4000/mcp', token: 'run-token', relay: { url: 'http://127.0.0.1:4000/relay', revision: 'rev-1' } }
    const replay = transport([
      ...handshake(),
      // The owner's ordinary Codex server is switched off; only Mousse supplies the reserved names.
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: { github: { enabled: true } } }, layers: [] } }),
      ...threadStart(5, threadParams({
        config: {
          'mcp_servers.github.enabled': false,
          ...NO_COMMANDS,
          model_provider: 'openai',
          'mcp_servers.mousse.url': mcp.url,
          'mcp_servers.mousse.http_headers': { Authorization: 'Bearer run-token' },
          'mcp_servers.mousse.tool_timeout_sec': 3600,
          'mcp_servers.mousse.default_tools_approval_mode': 'approve',
          // Every call of the bot's MCP tools goes to the relay, which checks the grant before the server sees it.
          'mcp_servers.mousse-relay.url': mcp.relay.url,
          'mcp_servers.mousse-relay.http_headers': { Authorization: 'Bearer run-token' },
          'mcp_servers.mousse-relay.tool_timeout_sec': 3600,
          'mcp_servers.mousse-relay.default_tools_approval_mode': 'approve'
        },
        developerInstructions: mousseOrchestrationInstructions()
      })),
      ...turnStart(6, 'go'),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go' }), recordingSink(), control(), { ...host(mcp), bot: bot as never })
    replay.assertDone()
  })

  it('a chat activation\'s cleared context starts a new Codex thread', async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const setup = (id: number) => [
      out({ id, method: 'config/read', params: { includeLayers: true } }),
      inn({ id, result: { config: { mcp_servers: {} }, layers: [] } })
    ]
    const replay = transport([
      ...handshake(),
      ...setup(4),
      ...threadStart(5, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } })),
      ...turnStart(6, 'one'),
      ...message('msg-1', ['one']),
      completed('completed'),
      // Cleared: the saved thread holds another history, so a new one starts.
      ...setup(7),
      out({ id: 8, method: 'thread/start', params: threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } }) }),
      inn({ id: 8, result: threadResult('thr-2') }),
      out({ id: 9, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('two'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
      inn({ id: 9, result: { turn: { id: 'turn-2', status: 'inProgress', error: null } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-2', item: { type: 'agentMessage', id: 'msg-2', text: 'two' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-2', status: 'completed', error: null } })
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    await adapter.startTurn(input({ prompt: 'one', nativeHistory: '' }), recordingSink(), control(), { ...host(), bot: bot as never })
    await adapter.startTurn(input({ prompt: 'two', nativeHistory: '' }), recordingSink(), control(), { ...host(), bot: bot as never })
    replay.assertDone()
  })

  it("a change of the owner's sandbox setting never reuses the loaded thread: the next turn opens it again under the new policy", async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const at = (revision: number) => ({ ...bot, sandbox: { policy: { kind: 'open' as const, revision }, computer: 'this computer', runner: async () => ({ kind: 'open' as const, revision }) } })
    const setup = (id: number) => [
      out({ id, method: 'config/read', params: { includeLayers: true } }),
      inn({ id, result: { config: { mcp_servers: {} }, layers: [] } })
    ]
    const replay = transport([
      ...handshake(),
      ...setup(4),
      ...threadStart(5, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } })),
      ...turnStart(6, 'one'),
      ...message('msg-1', ['one']),
      completed('completed'),
      // The same setting: the loaded thread goes on.
      ...setup(7),
      ...turnStart(8, 'two', 'turn-2'),
      ...message('msg-2', ['two'], 'turn-2'),
      completed('completed', 'turn-2'),
      // The owner changed the setting: the thread opens again, as a fork under the new policy.
      ...setup(9),
      out({ id: 10, method: 'thread/fork', params: { threadId: T, excludeTurns: true, ...threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } }) } }),
      inn({ id: 10, result: threadResult('thr-2') }),
      out({ id: 11, method: 'thread/unsubscribe', params: { threadId: T } }),
      out({ id: 12, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('three'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
      inn({ id: 11, result: { status: 'unsubscribed' } }),
      inn({ id: 12, result: { turn: { id: 'turn-3', status: 'inProgress', error: null, items: [] } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-3', item: { type: 'agentMessage', id: 'msg-3', text: 'three' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-3', status: 'completed', error: null } })
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    await adapter.startTurn(input({ prompt: 'one', nativeHistory: '' }), recordingSink(), control(), { ...host(), bot: at(1) as never })
    await adapter.startTurn(input({ prompt: 'two', nativeHistory: 'history+one' }), recordingSink(), control(), { ...host(), bot: at(1) as never })
    await adapter.startTurn(input({ prompt: 'three', nativeHistory: 'history+two' }), recordingSink(), control(), { ...host(), bot: at(2) as never })
    replay.assertDone()
  })

  it("a bot's dispatch whose system text changed (an Allow) starts a new Codex thread under the new text, with the history in its prompt", async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot } = botIn(files)
    const setup = (id: number) => [
      out({ id, method: 'config/read', params: { includeLayers: true } }),
      inn({ id, result: { config: { mcp_servers: {} }, layers: [] } })
    ]
    const before = 'Your name is Pip.\n\nWhat your owner allows now: your files folder.'
    const after = 'Your name is Pip.\n\nWhat your owner allows now: your files folder, and the web.'
    const replay = transport([
      ...handshake(),
      ...setup(4),
      ...threadStart(5, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' }, developerInstructions: before })),
      ...turnStart(6, 'one'),
      ...message('msg-1', ['one']),
      completed('completed'),
      // The same system text: the loaded thread goes on.
      ...setup(7),
      ...turnStart(8, 'two', 'turn-2'),
      ...message('msg-2', ['two'], 'turn-2'),
      completed('completed', 'turn-2'),
      // The owner allowed the web: the system text changed. The loaded thread, which keeps its old developer instructions,
      // is let go, and a new one starts under the new text, never with the old permissions as its system text.
      ...setup(9),
      out({ id: 10, method: 'thread/start', params: threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' }, developerInstructions: after }) }),
      out({ id: 11, method: 'thread/unsubscribe', params: { threadId: T } }),
      inn({ id: 11, result: { status: 'unsubscribed' } }),
      inn({ id: 10, result: threadResult('thr-2') }),
      out({ id: 12, method: 'turn/start', params: { summary: 'auto', threadId: 'thr-2', input: text('Previous conversation (context only; do not repeat earlier actions):\nhistory+two\n\nCurrent request:\nthree'), approvalPolicy: 'untrusted', sandboxPolicy: SUPERVISED, model: 'gpt-x' } }),
      inn({ id: 12, result: { turn: { id: 'turn-3', status: 'inProgress', error: null } } }),
      note('item/completed', { threadId: 'thr-2', turnId: 'turn-3', item: { type: 'agentMessage', id: 'msg-3', text: 'three' } }),
      note('turn/completed', { threadId: 'thr-2', turn: { id: 'turn-3', status: 'completed', error: null } })
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    const withText = (sessionInstructions: string): AdapterHost => ({ ...host(), bridge: { ...host().bridge!, sessionInstructions }, bot: bot as never })
    await adapter.startTurn(input({ prompt: 'one', nativeHistory: '' }), recordingSink(), control(), withText(before))
    await adapter.startTurn(input({ prompt: 'two', nativeHistory: 'history+one' }), recordingSink(), control(), withText(before))
    const third = await adapter.startTurn(input({ prompt: 'three', nativeHistory: 'history+two' }), recordingSink(), control(), withText(after))
    replay.assertDone()
    expect(third).toMatchObject({ text: 'three', providerRef: { sessionId: 'thr-2' } })
    const saved = JSON.parse(readFileSync(settingsPath(), 'utf8')) as { threads: Record<string, { codexThreadId: string; instructionsHash?: string }> }
    expect(saved.threads['thread-1']).toMatchObject({ codexThreadId: 'thr-2', instructionsHash: expect.any(String) })
  })

  /** A real bot authority over its files folder (`filesName` in the test home), a folder it may change and one it may read. */
  function realBot(tools: NeutralTool[], policy: BotSandboxPolicy = { kind: 'held', revision: 1, network: { kind: 'blocked' } }, startFailed?: (unavailable: BotSandboxUnavailable) => void, filesName = 'files') {
    const files = join(home, filesName)
    const docs = join(home, 'docs')
    const ref = join(home, 'ref')
    const scratch = join(home, 'scratch')
    for (const dir of [files, docs, ref, scratch]) mkdirSync(dir, { recursive: true })
    const bot = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1', role: 'activation',
      permissions: { tools, appTools: [], mcp: [], skills: [], workspace: { roots: [docs, ref], access: 'read', writeRoots: [docs], scratch, files } },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null,
      sandbox: { policy, computer: 'this computer', runner: async () => policy, ...(startFailed ? { startFailed } : {}) }
    })
    return { bot, files, docs, scratch }
  }
  const setupRead = (id: number) => [
    out({ id, method: 'config/read', params: { includeLayers: true } }),
    inn({ id, result: { config: { mcp_servers: {} }, layers: [] } })
  ]
  const command = (id: string, text: string, cwd: string, reason: string | null = null) =>
    inn({ id, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: `cmd-${id}`, startedAtMs: 0, environmentId: null, command: text, cwd, reason } })

  /** The Homebrew folders a held bot reads on macOS, where they are on the machine running the test. */
  /** macOS's shared temporary folders, which the bot profile denies there. */
  const macDenied = (platform: NodeJS.Platform) => (platform === 'darwin' ? { '/private/tmp': 'deny', '/private/var/tmp': 'deny' } : {})
  const homebrew = (platform: NodeJS.Platform) => Object.fromEntries((platform === 'darwin' ? CODEX_MACOS_PROGRAM_FOLDERS.filter((folder) => existsSync(folder)) : []).map((folder) => [folder, 'read']))

  /**
   * The thread and turn a held bot starts with, over its own folders and with `network`: Linux and macOS, Mousse's
   * permission profile, reading Codex's `:minimal`, the folder granted for reading and the Codex package (the replay's
   * `codex` is in the test home, so its package is the folder above), writing the bot's folders; Windows keeps
   * workspace-write.
   */
  function heldStart(network: 'blocked' | 'direct', folders: { files: string; docs: string; scratch: string }): TranscriptFrame[] {
    const writable = [folders.docs, folders.files, folders.scratch]
    const codexPackage = dirname(realpathSync.native(home))
    const profile = { filesystem: { ':minimal': 'read', ':root': 'deny', ...macDenied(process.platform), [join(home, 'ref')]: 'read', [codexPackage]: 'read', ...homebrew(process.platform), ...Object.fromEntries(writable.map((root) => [root, 'write'])) }, network: { enabled: network === 'direct' } }
    if (process.platform !== 'win32')
      return [
        out({ id: 5, method: 'thread/start', params: { approvalPolicy: 'untrusted', permissions: CODEX_BOT_PROFILE, model: 'gpt-x', modelProvider: 'openai', config: { ...BOT_FEATURES, [`permissions.${CODEX_BOT_PROFILE}`]: profile, ...botEnv(folders.scratch, process.platform, true), model_provider: 'openai' } } }),
        inn({ id: 5, result: threadResult() }),
        out({ id: 6, method: 'turn/start', params: { summary: 'auto', threadId: T, input: text('go'), approvalPolicy: 'untrusted', permissions: CODEX_BOT_PROFILE, model: 'gpt-x' } }),
        inn({ id: 6, result: { turn: { id: 'turn-1', status: 'inProgress', error: null, items: [] } } })
      ]
    return [
      ...threadStart(5, threadParams({
        sandbox: 'workspace-write',
        config: {
          ...BOT_FEATURES,
          'sandbox_workspace_write.writable_roots': writable,
          'sandbox_workspace_write.network_access': network === 'direct',
          'sandbox_workspace_write.exclude_tmpdir_env_var': true,
          'sandbox_workspace_write.exclude_slash_tmp': true,
          ...botEnv(folders.scratch),
          model_provider: 'openai'
        }
      })),
      ...turnStart(6, 'go', 'turn-1', { sandboxPolicy: { type: 'workspaceWrite', writableRoots: writable, networkAccess: network === 'direct', excludeTmpdirEnvVar: true, excludeSlashTmp: true } })
    ]
  }

  it.each(['blocked', 'direct'] as const)('with "run commands" and the network %s: every command allowed by the grant with no question, never one outside the sandbox (a retry, an escalation with its justification, one asking for more permissions); its own profile (Linux, macOS) or workspace-write (Windows) over exactly its own folders, with that network', async (network) => {
    const { bot, files, docs, scratch } = realBot(['read', 'shell'], { kind: 'held', revision: 1, network: { kind: network } })
    const replay = transport([
      ...handshake(),
      ...setupRead(4),
      ...heldStart(network, { files, docs, scratch }),
      command('srv-1', 'rm -rf build', files),
      out({ id: 'srv-1', result: { decision: 'accept' } }),
      command('srv-2', 'make test', '/somewhere/else'),
      out({ id: 'srv-2', result: { decision: 'accept' } }),
      command('srv-3', 'curl https://example.com', files, 'command failed; retry without sandbox?'),
      out({ id: 'srv-3', result: { decision: 'decline' } }),
      // The model's `require_escalated`, whose approval carries its justification.
      command('srv-4', 'touch ~/outside-test || exit 1', files, 'Needs to write to the home folder.'),
      out({ id: 'srv-4', result: { decision: 'decline' } }),
      inn({ id: 'srv-5', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: T, turnId: 'turn-1', itemId: 'cmd-srv-5', startedAtMs: 0, environmentId: null, command: 'touch ~/outside-test', cwd: files, reason: null, additionalPermissions: { fileSystem: { write: ['/'] } } } }),
      out({ id: 'srv-5', result: { decision: 'decline' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'allow' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(asked).toEqual([])
  })

  it.each([
    ['darwin', 'on macOS starts by its release\'s executable, inside the package its bot profile reads'],
    ['linux', 'on Linux starts by the link as before (Codex resolves its own path there), with the same package read']
  ] as const)('a Codex installed by its standalone installer (a link to a link) %s: %s; the entry keeps the link', async (platform) => {
    // Codex's installer: ~/.local/bin/codex -> ~/.codex/packages/standalone/current/bin/codex, current -> releases/<v>.
    // Codex starts its sandboxed helpers by the path it was started from, and Seatbelt follows no link the profile
    // can't read, so on macOS the bot's thread failed to load AGENTS.md (sandbox-exec exit 71) when started by the link.
    const { bot, files, docs, scratch } = realBot(['read', 'shell'])
    const standalone = join(home, '.codex', 'packages', 'standalone')
    const release = join(standalone, 'releases', '0.172.0-aarch64-apple-darwin')
    mkdirSync(join(release, 'bin'), { recursive: true })
    writeFileSync(join(release, 'bin', 'codex'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]))
    chmodSync(join(release, 'bin', 'codex'), 0o755)
    symlinkSync(release, join(standalone, 'current'), 'dir')
    const link = join(home, '.local', 'bin', 'codex')
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(join(standalone, 'current', 'bin', 'codex'), link, 'file')
    const realRelease = realpathSync.native(release)
    const profile = {
      filesystem: { ':minimal': 'read', ':root': 'deny', ...macDenied(platform), [join(home, 'ref')]: 'read', [realRelease]: 'read', ...homebrew(platform), ...Object.fromEntries([docs, files, scratch].map((root) => [root, 'write'])) },
      network: { enabled: false }
    }
    const replay = transport([
      ...handshake(),
      ...setupRead(4),
      out({ id: 5, method: 'thread/start', params: { approvalPolicy: 'untrusted', permissions: CODEX_BOT_PROFILE, model: 'gpt-x', modelProvider: 'openai', config: { ...BOT_FEATURES, [`permissions.${CODEX_BOT_PROFILE}`]: profile, ...botEnv(scratch, platform, true), model_provider: 'openai' } } }),
      inn({ id: 5, result: threadResult() }),
      out({ id: 6, method: 'turn/start', params: { summary: 'auto', threadId: T, input: text('go'), approvalPolicy: 'untrusted', permissions: CODEX_BOT_PROFILE, model: 'gpt-x' } }),
      inn({ id: 6, result: { turn: { id: 'turn-1', status: 'inProgress', error: null, items: [] } } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
    writeFileSync(settingsPath(), JSON.stringify({ binaryPath: link, models: [{ id: 'gpt-x', label: 'GPT X' }] }))
    const spawned: string[] = []
    const replayed = replayCodexAppServer(replay)
    const codex = createCodexProviderService(home, questions, { launch: (spec) => (spawned.push(spec.binary), replayed(spec)), platform }, { env, launch: () => ({ binaryPath: link }) })
    services.push(codex)
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(spawned).toEqual([platform === 'darwin' ? join(realRelease, 'bin', 'codex') : link])
    expect(JSON.parse(readFileSync(settingsPath(), 'utf8'))).toMatchObject({ binaryPath: link })
  })

  it('with the sandbox off: no sandbox, still asking, so every command reaches the grant, and a retry outside the sandbox is allowed', async () => {
    const { bot, files, scratch } = realBot(['read', 'shell'], { kind: 'open', revision: 2 })
    const replay = transport([
      ...handshake(),
      ...setupRead(4),
      ...threadStart(5, threadParams({ sandbox: 'danger-full-access', config: { ...BOT_FEATURES, ...botEnv(scratch), model_provider: 'openai' } })),
      ...turnStart(6, 'go', 'turn-1', { sandboxPolicy: { type: 'dangerFullAccess' } }),
      command('srv-1', 'gh api /zen', files),
      out({ id: 'srv-1', result: { decision: 'accept' } }),
      command('srv-2', 'curl https://example.com', files, 'command failed; retry without sandbox?'),
      out({ id: 'srv-2', result: { decision: 'accept' } }),
      command('srv-3', 'touch ~/outside-test || exit 1', files, 'Needs to write to the home folder.'),
      out({ id: 'srv-3', result: { decision: 'accept' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'allow' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(asked).toEqual([])
  })

  // Codex 0.162.1 checks a command against every rules file of its active layers before any approval
  // (core/src/exec_policy.rs `load_exec_policy`): an `allow` rule skips the approval and, with the sandbox on, the
  // sandbox too (core/src/tools/sandboxing.rs). Its app-server can't leave them out of one thread. With the sandbox on,
  // a bot whose thread would load one has its sandbox unavailable: the owner's card (`startFailed`), no command tool,
  // and the bot's unavailable line at each turn. With the sandbox off they apply as in the owner's own threads.
  const RULE = 'prefix_rule(pattern = ["git"], decision = "allow")\n'
  const rulesRows = [
    { name: 'a rules file in the Codex home', place: 'home', layer: 'none', text: RULE, held: false },
    { name: "a rules file of a project the owner trusts (an active layer)", place: 'project', layer: 'active', text: RULE, held: false },
    { name: "a rules file of a project the owner doesn't trust (a disabled layer)", place: 'project', layer: 'disabled', text: RULE, held: true },
    { name: 'a rules file with only comments', place: 'home', layer: 'none', text: '# prefix_rule(pattern = ["git"])\n\n', held: true }
  ] as const
  it.each(rulesRows)("the owner's Codex rules, with the sandbox on: $name", async ({ place, layer, text: rules, held }) => {
    const failed: BotSandboxUnavailable[] = []
    const { bot, files, docs, scratch } = realBot(['read', 'shell'], { kind: 'held', revision: 1, network: { kind: 'direct' } }, (unavailable) => failed.push(unavailable))
    const dotCodex = join(home, 'project', '.codex')
    const folder = place === 'home' ? home : dotCodex
    mkdirSync(join(folder, 'rules'), { recursive: true })
    const file = join(folder, 'rules', 'default.rules')
    writeFileSync(file, rules)
    const layers = layer === 'none' ? [] : [{ name: { type: 'project', dotCodexFolder: dotCodex }, disabledReason: layer === 'disabled' ? 'untrusted' : null, config: {} }]
    const unavailable = codexRulesUnavailable([file])
    const line = botSandboxSystemLine({ kind: 'unavailable', revision: 1, ...unavailable }, 'this computer').replace(/^- /, '')
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: {} }, layers } }),
      ...(held ? heldStart('direct', { files, docs, scratch }) : [...threadStart(5, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } })), ...turnStart(6, `<mousse_note>${line}</mousse_note>\n\ngo`)]),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    await new CodexAdapter(() => service(replay)).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(failed).toEqual(held ? [] : [unavailable])
    if (!held) expect(line).toContain("Codex can't keep commands in the sandbox while you have Codex command rules")
  })

  // About and the probe read the rules a thread of that bot would load: on one Codex entry, a project the owner trusts
  // that one bot works in marks only that bot's sandbox unavailable, whichever bot's thread started last.
  it("About reads each bot's own Codex rules: one bot's project rules don't reach another bot on the same entry", async () => {
    const a = realBot(['read', 'shell'], { kind: 'held', revision: 1, network: { kind: 'direct' } }, () => {}, 'files-a')
    const b = realBot(['read'], { kind: 'held', revision: 1, network: { kind: 'direct' } }, undefined, 'files-b')
    const dotCodex = join(home, 'project', '.codex')
    mkdirSync(join(dotCodex, 'rules'), { recursive: true })
    const file = join(dotCodex, 'rules', 'default.rules')
    writeFileSync(file, RULE)
    const line = botSandboxSystemLine({ kind: 'unavailable', revision: 1, ...codexRulesUnavailable([file]) }, 'this computer').replace(/^- /, '')
    const replay = transport([
      ...handshake(),
      // Bot A's thread: its folder's layers include the trusted project with a rule.
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: {} }, layers: [{ name: { type: 'project', dotCodexFolder: dotCodex }, disabledReason: null, config: {} }] } }),
      ...threadStart(5, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } })),
      ...turnStart(6, `<mousse_note>${line}</mousse_note>\n\ngo`),
      ...message('msg-1', ['Done']),
      completed('completed'),
      // Bot B's thread, last: its folder has no project.
      ...setupRead(7),
      ...threadStart(8, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } })),
      ...turnStart(9, 'go', 'turn-2'),
      ...message('msg-2', ['Done'], 'turn-2'),
      completed('completed', 'turn-2')
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    await adapter.startTurn(input({ prompt: 'go', cwd: a.scratch }), recordingSink(), control(), { ...host(), bot: a.bot })
    await adapter.startTurn(input({ prompt: 'go', threadId: 'thread-2', runId: 'run-2', attemptId: 'attempt-2', cwd: b.scratch }), recordingSink(), control(), { ...host(), bot: b.bot })
    replay.assertDone()
    const support = codexBotSandboxSupport({ platform: 'linux', program: codex.botSandboxProgram() })
    expect(support.unsupported!({ kind: 'direct' }, { folder: a.files })).toMatchObject({ reason: 'command_rules', detail: expect.stringContaining(file) })
    expect(support.unsupported!({ kind: 'direct' }, { folder: b.files })).toBeUndefined()
    // A bot no thread has read yet: the system and user configs' rules only.
    expect(support.unsupported!({ kind: 'direct' }, { folder: join(home, 'files-c') })).toBeUndefined()
  })

  // Codex gives a command every variable of its own process unless the thread's `shell_environment_policy` says
  // otherwise, and the owner's own `set` and `filters` merge under the thread's key by key. A bot's commands, sandbox on
  // or off, get only the bot's command environment: the owner's tokens and the owner's own `set` never reach them.
  // Codex's handling of this config is checked on the real binary in tests/harness/codexBotSandbox.test.ts.
  it.each([
    { form: 'its own set', owner: { set: { OWNER_SECRET: 'owner-value' } }, keep: { 'shell_environment_policy.include_only': ['PATH', 'HOME', 'TMPDIR'] } },
    {
      form: 'filters (the keyed form: with it Codex ignores an include_only list)',
      owner: { set: { OWNER_SECRET: 'owner-value' }, filters: { GH_TOKEN: 'include', path: 'include' } },
      keep: { 'shell_environment_policy.filters': { GH_TOKEN: 'exclude', path: 'include', HOME: 'include', TMPDIR: 'include' } }
    },
    // Codex merges `set` last, so the owner's own PATH would win over Codex's: the bot's PATH is set over it.
    {
      form: 'its own PATH',
      owner: { set: { PATH: '/home/me/owner-bin' } },
      keep: { 'shell_environment_policy.include_only': ['PATH', 'HOME', 'TMPDIR'] },
      path: { PATH: '/usr/bin' }
    }
  ] as Array<{ form: string; owner: Record<string, unknown>; keep: Record<string, unknown>; path?: Record<string, string> }>)("with the sandbox off, a bot's commands get its filtered environment, never the app-server's tokens; the owner's policy uses $form", async ({ owner, keep, path }) => {
    const failed: BotSandboxUnavailable[] = []
    const { bot, scratch } = realBot(['read', 'shell'], { kind: 'open', revision: 2 }, (unavailable) => failed.push(unavailable))
    // The owner's own Codex rules: with the sandbox off they apply as in the owner's own threads, and commands still run.
    mkdirSync(join(home, 'rules'), { recursive: true })
    writeFileSync(join(home, 'rules', 'default.rules'), RULE)
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, result: { config: { mcp_servers: {}, shell_environment_policy: owner }, layers: [] } }),
      ...threadStart(5, threadParams({
        sandbox: 'danger-full-access',
        config: {
          ...BOT_FEATURES,
          'shell_environment_policy.inherit': 'core',
          'shell_environment_policy.experimental_use_profile': false,
          'shell_environment_policy.set': { HOME: '/home/me', TMPDIR: posix.join(scratch, 'tmp'), ...path },
          ...keep,
          allow_login_shell: false,
          model_provider: 'openai'
        }
      })),
      ...turnStart(6, 'go', 'turn-1', { sandboxPolicy: { type: 'dangerFullAccess' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const binary = join(home, 'codex')
    writeFileSync(binary, '#!/bin/sh\nexit 0\n')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
    writeFileSync(settingsPath(), JSON.stringify({ binaryPath: binary, models: [{ id: 'gpt-x', label: 'GPT X' }] }))
    replayCodexEnv(home)
    const ambient = () => ({ CODEX_HOME: home, PATH: '/usr/bin', HOME: '/home/me', GH_TOKEN: 'gh-secret', AWS_SECRET_ACCESS_KEY: 'aws-secret' })
    const codex = createCodexProviderService(home, questions, { launch: replayCodexAppServer(replay), platform: 'linux' }, { env: ambient, launch: () => ({ binaryPath: binary }) })
    services.push(codex)
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(failed).toEqual([])
  })

  it('a command whose sandbox failed to start is reported once as the sandbox failing, never a command that only failed on its own', async () => {
    const failures: BotSandboxUnavailable[] = []
    const { bot, files, docs, scratch } = realBot(['read', 'shell'], { kind: 'held', revision: 1, network: { kind: 'direct' } }, (unavailable) => failures.push(unavailable))
    // What the sandbox prints when it can't start, on this platform (Codex 0.162.1's helper and the sandboxes it runs).
    const failedStart = process.platform === 'linux'
      ? 'bwrap: setting up uid map: Permission denied'
      : process.platform === 'darwin'
        ? 'sandbox-exec: sandbox_apply: Operation not permitted'
        : 'windows sandbox failed: runner failed during SpawnChild: CreateProcessAsUserW failed: 5'
    const ran = (id: string, output: string, exitCode: number) => [
      note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id, command: id, status: 'inProgress' } }),
      note('item/completed', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id, command: id, status: 'failed', exitCode, aggregatedOutput: output } })
    ]
    const replay = transport([
      ...handshake(),
      ...setupRead(4),
      ...heldStart('direct', { files, docs, scratch }),
      // A command's own failures: a sign-in GitHub refused, a name that did not resolve.
      ...ran('gh-1', 'gh: Bad credentials (HTTP 401)', 1),
      ...ran('curl-1', 'curl: (6) Could not resolve host: api.github.com', 6),
      ...ran('make-1', failedStart, 1),
      ...ran('make-2', failedStart, 1),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(failures).toEqual([expect.objectContaining({ provider: 'Codex', detail: expect.stringContaining(failedStart) })])
  })

  it('without "run commands": no command tool at all (read-only, every command feature off), and a command that still came is declined by the authority', async () => {
    const { bot, files, scratch } = realBot(['read'])
    const replay = transport([
      ...handshake(),
      ...setupRead(4),
      ...threadStart(5, threadParams({ config: { ...NO_COMMANDS, model_provider: 'openai' } })),
      ...turnStart(6, 'go'),
      command('srv-1', 'ls', files),
      out({ id: 'srv-1', result: { decision: 'decline' } }),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const asked = answerQuestions(() => ({ permission: 'allow' }))
    await new CodexAdapter(() => codex).startTurn(input({ prompt: 'go', cwd: scratch }), recordingSink(), control(), { ...host(), bot })
    replay.assertDone()
    expect(asked).toEqual([])
  })

  it('a bot\'s turn doesn\'t run while the owner\'s Codex config can\'t be read, and says so; the owner\'s own thread runs', async () => {
    const files = join(home, 'files')
    mkdirSync(files)
    const { bot, calls } = botIn(files)
    const replay = transport([
      ...handshake(),
      out({ id: 4, method: 'config/read', params: { includeLayers: true } }),
      inn({ id: 4, error: { code: -32603, message: 'unreadable' } }),
      ...threadStart(5),
      ...turnStart(6, 'mine'),
      ...message('msg-1', ['Done']),
      completed('completed')
    ])
    const codex = service(replay)
    const adapter = new CodexAdapter(() => codex)
    await expect(adapter.startTurn(input({ prompt: 'go', threadId: 'bot-thread' }), recordingSink(), control(), { ...host(), bot: bot as never }))
      .rejects.toMatchObject({ code: 'policy_unenforceable', message: CODEX_BOT_SETUP_UNREADABLE_TEXT })
    expect(calls).toEqual([])
    await adapter.startTurn(input({ prompt: 'mine' }), recordingSink(), control(), host())
    replay.assertDone()
  })
})

/**
 * Codex's reasoning and messages reach the saved rows as Codex wrote them: each reasoning summary part is a paragraph,
 * an empty delta splits nothing, a completed message's corrected text replaces what streamed, and the blank line the
 * service puts between two messages is dropped from a row that opens there, while the message's own indentation stays.
 */
describe('Codex rows keep the model\'s words', () => {
  const reasoning = (itemId: string, delta: string, summaryIndex?: number) =>
    note('item/reasoning/summaryTextDelta', { threadId: T, turnId: 'turn-1', itemId, delta, ...(summaryIndex === undefined ? {} : { summaryIndex }) })
  const delta = (itemId: string, value: string) => note('item/agentMessage/delta', { threadId: T, turnId: 'turn-1', itemId, delta: value })
  const command = (id: string) => [
    note('item/started', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id, command: id, status: 'inProgress' } }),
    note('item/completed', { threadId: T, turnId: 'turn-1', item: { type: 'commandExecution', id, command: id, status: 'completed', exitCode: 0 } })
  ]
  const agentMessage = (id: string, phase: 'started' | 'completed', text: string) =>
    note(`item/${phase}`, { threadId: T, turnId: 'turn-1', item: { type: 'agentMessage', id, text } })

  it('reasoning parts, empty deltas, a corrected message and a second message', async () => {
    const replay = transport([
      ...handshake(),
      ...threadStart(4),
      ...turnStart(5, 'hello'),
      reasoning('r-1', 'Plan', 0),
      // An empty message delta while Codex reasons: no reply starts, and the thought goes on in its row.
      agentMessage('msg-0', 'started', ''),
      delta('msg-0', ''),
      reasoning('r-1', '', 0),
      // The next summary part of the same item is a paragraph of its own.
      reasoning('r-1', 'Check', 1),
      ...command('ls'),
      // A new reasoning item after a call is a new row, without the service's blank line.
      reasoning('r-2', 'More'),
      agentMessage('msg-1', 'started', ''),
      delta('msg-1', 'Hello'),
      delta('msg-1', ' wrld'),
      agentMessage('msg-1', 'completed', 'Hello world'),
      ...command('pwd'),
      agentMessage('msg-2', 'started', ''),
      delta('msg-2', '    indented'),
      agentMessage('msg-2', 'completed', '    indented'),
      completed('completed')
    ])
    const transcript = transcriptSink()
    const result = await new CodexAdapter(() => service(replay)).startTurn(input(), transcript.sink, control(), host())
    replay.assertDone()
    expect(result.text).toBe('Hello world\n\n    indented')
    expect(transcript.rows()).toEqual([
      { kind: 'thinking', content: 'Plan\n\nCheck' },
      { kind: 'tool', content: 'ls' },
      { kind: 'thinking', content: 'More' },
      { kind: 'text', content: 'Hello world' },
      { kind: 'tool', content: 'pwd' },
      { kind: 'text', content: '    indented' }
    ])
  })
})
