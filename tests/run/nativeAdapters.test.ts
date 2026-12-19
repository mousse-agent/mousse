import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import type { Message } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { ClaudeSubscriptionChatInput } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { antigravityAdapter } from '../../src/mms/harness/drivers/antigravity'
import { type AcpTurnClient as AntigravityClient } from '../../src/mms/harness/drivers/acp/adapter'
import {
  ClaudeSubscriptionAdapter,
  type ClaudeSubscriptionClient
} from '../../src/mms/harness/drivers/claudeCode/adapter'
import { CodexAdapter, type CodexClient } from '../../src/mms/harness/drivers/codex/adapter'
import type { AdapterHost, TurnControl, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: 0 })

function input(overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    runId: 'run-1',
    attemptId: 'attempt-1',
    threadId: 'thread-1',
    cwd: '/work',
    instanceId: 'claude-subscription',
    model: 'sonnet',
    llmProvider: 'claude-subscription',
    modelPinned: false,
    mode: 'agent',
    prompt: 'hello',
    messages: [user('hello')],
    appletInstructions: '\ncatalogue',
    nativeHistory: 'prior turns',
    signal: new AbortController().signal,
    ...overrides
  }
}

function recordingSink(): TurnSink & { calls: Array<[string, unknown]> } {
  const calls: Array<[string, unknown]> = []
  const record =
    (name: string) =>
    (value?: unknown): void => {
      calls.push([name, value])
    }
  return {
    calls,
    text: record('text'),
    thinking: record('thinking'),
    tool: record('tool'),
    nativeMessages: record('nativeMessages'),
    compaction: record('compaction'),
    retry: record('retry'),
    progress: record('progress'),
    status: record('status'),
    usage: record('usage'),
    providerRef: record('providerRef'),
    providerMetrics: record('providerMetrics'),
    lineEdits: record('lineEdits')
  }
}

function host(context: Partial<AdapterHost['context']> = {}): AdapterHost & { committed: string[] } {
  const committed: string[] = []
  return {
    committed,
    tools: {},
    bridge: { mcp: null, turnToken: 'turn-1', sessionInstructions: 'SESSION', turnPreamble: 'PREAMBLE', userMcp: 'native' },
    context: {
      recoverOverflow: () => null,
      prepareNativeContext: () => null,
      nativeHistoryAfterTurn: (text) => {
        committed.push(text)
        return `history+${text}`
      },
      ...context
    }
  }
}

const control = (): TurnControl => ({ delivery: noDelivery(), heartbeat: () => {} })

function claudeClient(chat: (input: ClaudeSubscriptionChatInput) => Promise<string>) {
  return {
    chat: vi.fn(chat),
    commitConversation: vi.fn(),
    standaloneWorkspace: vi.fn((threadId: string) => `/standalone/${threadId}`),
    configured: () => true
  } satisfies ClaudeSubscriptionClient
}

describe('ClaudeSubscriptionAdapter', () => {
  it("gives the provider the turn's delivery port, so what it could not take reaches the turn control", async () => {
    const rejected: string[] = []
    const client = claudeClient(async (chat) => {
      chat.delivery?.rejected('batch-1', { until: 'turn_end' })
      return 'done'
    })
    await new ClaudeSubscriptionAdapter(() => client).startTurn(
      input(),
      recordingSink(),
      { ...control(), delivery: { ...noDelivery(), rejected: (token) => void rejected.push(token) } },
      host()
    )
    expect(rejected).toEqual(['batch-1'])
  })

  it('retries a context overflow once with the recovered history, only before progress', async () => {
    let calls = 0
    const quiet = claudeClient(async (chat) => {
      calls += 1
      if (calls === 1) throw new Error('maximum context exceeded')
      expect(chat.history).toBe('recovered history')
      return 'ok'
    })
    const recoverOverflow = vi.fn(() => ({ messages: [], nativeHistory: 'recovered history' }))
    await new ClaudeSubscriptionAdapter(() => quiet).startTurn(input(), recordingSink(), control(), host({ recoverOverflow }))
    expect(quiet.chat).toHaveBeenCalledTimes(2)
    expect(recoverOverflow).toHaveBeenCalledOnce()

    const streamed = claudeClient(async (chat) => {
      chat.onText('partial')
      throw new Error('maximum context exceeded')
    })
    const untouched = vi.fn(() => ({ messages: [], nativeHistory: '' }))
    await expect(
      new ClaudeSubscriptionAdapter(() => streamed).startTurn(input(), recordingSink(), control(), host({ recoverOverflow: untouched }))
    ).rejects.toThrow('maximum context exceeded')
    expect(streamed.chat).toHaveBeenCalledOnce()
    expect(untouched).not.toHaveBeenCalled()
  })

  describe('a stopped turn (issue #142)', () => {
    const stopped = () => {
      const stop = new AbortController()
      const client = { ...claudeClient(async () => { stop.abort(); throw new Error('aborted') }), commitInterrupted: vi.fn() }
      return { stop, client }
    }

    it('fingerprints the history as the stopped turn left it, so the next turn can resume the session', async () => {
      const { stop, client } = stopped()
      await expect(
        new ClaudeSubscriptionAdapter(() => client).startTurn(input({ signal: stop.signal }), recordingSink(), control(), host({ nativeHistoryNow: () => 'history up to the stopped request' }))
      ).rejects.toThrow('aborted')
      expect(client.commitInterrupted).toHaveBeenCalledWith('thread-1', 'history up to the stopped request')
      expect(client.commitConversation).not.toHaveBeenCalled()
    })

    it('reports the history boundary of a turn that failed without being stopped, without fingerprinting it', async () => {
      const client = { ...claudeClient(async () => { throw new Error('boom') }), commitInterrupted: vi.fn(), commitFailed: vi.fn() }
      await expect(
        new ClaudeSubscriptionAdapter(() => client).startTurn(input(), recordingSink(), control(), host({ nativeHistoryNow: () => 'history' }))
      ).rejects.toThrow('boom')
      expect(client.commitInterrupted).not.toHaveBeenCalled()
      expect(client.commitFailed).toHaveBeenCalledExactlyOnceWith('thread-1', 'history')
    })

    it('says the session is kept only when the live process holds the failed turn, and a continuation carries the history as it is', async () => {
      const seen: Array<string | undefined> = []
      for (const holds of [true, false]) {
        const client = { ...claudeClient(async (chatInput) => { seen.push(chatInput.history); throw new Error('boom') }), commitInterrupted: vi.fn(), commitFailed: vi.fn(() => holds) }
        const kept = vi.fn()
        await expect(
          new ClaudeSubscriptionAdapter(() => client).startTurn(input({ nativeHistory: 'H1' }), { ...recordingSink(), sessionKept: kept }, control(), host({ nativeHistoryNow: () => 'H1 + request', prepareNativeContext: () => ({ messages: [], nativeHistory: 'compacted' }) }))
        ).rejects.toThrow('boom')
        expect(kept).toHaveBeenCalledTimes(holds ? 1 : 0)
      }
      const client = { ...claudeClient(async (chatInput) => { seen.push(chatInput.history); return 'done' }), commitFailed: vi.fn(() => false) }
      await new ClaudeSubscriptionAdapter(() => client).startTurn(input({ nativeHistory: 'H1 + request', continuesFailedRequest: true }), recordingSink(), control(), host({ prepareNativeContext: () => ({ messages: [], nativeHistory: 'compacted' }) }))
      // An ordinary turn may compact first; a continuation goes on at the boundary the live process holds.
      expect(seen).toEqual(['compacted', 'compacted', 'H1 + request'])
    })

    it('cannot fingerprint without the host\'s history or the service\'s support, and still rethrows the stop', async () => {
      const { stop, client } = stopped()
      await expect(
        new ClaudeSubscriptionAdapter(() => client).startTurn(input({ signal: stop.signal }), recordingSink(), control(), host())
      ).rejects.toThrow('aborted')
      expect(client.commitInterrupted).not.toHaveBeenCalled()
      const plain = new AbortController()
      const bare = claudeClient(async () => { plain.abort(); throw new Error('aborted') })
      await expect(
        new ClaudeSubscriptionAdapter(() => bare).startTurn(input({ signal: plain.signal }), recordingSink(), control(), host({ nativeHistoryNow: () => 'history' }))
      ).rejects.toThrow('aborted')
    })
  })
})

describe('CodexAdapter', () => {
  describe('a stopped turn (issue #142)', () => {
    const codexClient = (chat: () => Promise<never>) =>
      ({
        chat: vi.fn(chat),
        commitConversation: vi.fn(),
        standaloneWorkspace: vi.fn((threadId: string) => `/standalone/${threadId}`),
        configured: () => true,
        interrupt: vi.fn(),
        userSetup: vi.fn()
      }) as unknown as CodexClient
    const stopped = () => {
      const stop = new AbortController()
      const client = { ...codexClient(async () => { stop.abort(); throw new Error('aborted') }), commitInterrupted: vi.fn() }
      return { stop, client }
    }

    it('fingerprints the history as the stopped turn left it, so the next turn resumes the Codex thread', async () => {
      const { stop, client } = stopped()
      await expect(
        new CodexAdapter(() => client).startTurn(input({ llmProvider: 'codex', signal: stop.signal }), recordingSink(), control(), host({ nativeHistoryNow: () => 'history up to the stopped request' }))
      ).rejects.toThrow('aborted')
      expect(client.commitInterrupted).toHaveBeenCalledExactlyOnceWith('thread-1', 'history up to the stopped request')
      expect(client.commitConversation).not.toHaveBeenCalled()
    })
  })
})

describe('AntigravityAdapter', () => {
  function client(chat: AntigravityClient['chat']) {
    return { chat: vi.fn(chat), commitConversation: vi.fn(), configured: () => true } satisfies AntigravityClient
  }

  it('reports the history a failed or stopped turn left, so the next turn may resume the agent session', async () => {
    const turn = { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'm' }
    const failing = { ...client(async () => { throw new Error('quota') }), commitInterrupted: vi.fn() }
    await expect(antigravityAdapter(() => failing).startTurn(input(turn), recordingSink(), control(), host({ nativeHistoryNow: () => 'history up to the failed request' }))).rejects.toThrow('quota')
    expect(failing.commitInterrupted).toHaveBeenCalledExactlyOnceWith('thread-1', 'history up to the failed request')
    expect(failing.commitConversation).not.toHaveBeenCalled()
    const stop = new AbortController()
    const stopped = { ...client(async () => { stop.abort(); throw new Error('aborted') }), commitInterrupted: vi.fn() }
    await expect(antigravityAdapter(() => stopped).startTurn(input({ ...turn, signal: stop.signal }), recordingSink(), control(), host({ nativeHistoryNow: () => 'history up to the stopped request' }))).rejects.toThrow('aborted')
    expect(stopped.commitInterrupted).toHaveBeenCalledExactlyOnceWith('thread-1', 'history up to the stopped request')
  })
})

/**
 * A turn is "Starting…" (`TurnState.step`) until its runtime reports something. Once the prompt reaches the agent, the
 * runtime is up and the model is next: "Thinking…" (`status('waiting')`). Antigravity sends nothing until its reply,
 * so without this the live row said "Starting…" all through a turn that was working.
 */
describe('an agent that got the prompt is no longer starting', () => {
  it('AntigravityProviderService + AcpSessions + AcpAdapter carry PromptResponse.usage through to TurnResult', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-acp-usage-'))
    const workspace = join(home, 'workspace')
    mkdirSync(workspace)
    const questions = new UserQuestionService()
    const sink = recordingSink()
    const connect = vi.fn(() => {
      const abort = new AbortController()
      return {
        child: { exitCode: 0, signalCode: null, kill: () => true },
        connection: {
          signal: abort.signal,
          close: () => abort.abort(new Error('closed')),
          agent: {
            request: async (method: string) => {
              if (method === 'initialize') return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }
              if (method === 'session/new')
                return { sessionId: 'acp-session', configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }] }
              if (method === 'session/prompt') {
                await new Promise((resolve) => setTimeout(resolve, 20))
                return {
                  stopReason: 'end_turn',
                  usage: { inputTokens: 2145, outputTokens: 20, cachedReadTokens: 8752, cachedWriteTokens: 0, thoughtTokens: 18, totalTokens: 10917 }
                }
              }
              return {}
            },
            notify: async () => undefined
          }
        }
      }
    })
    const service = new AntigravityProviderService(home, home, questions, undefined, { connect: connect as never })
    Object.assign(service as unknown as Record<string, unknown>, { configured: () => true })
    try {
      const result = await antigravityAdapter(() => service).startTurn(
        input({ instanceId: 'antigravity', llmProvider: 'antigravity', model: 'gemini-4-neon', cwd: workspace }),
        sink,
        control(),
        host()
      )
      expect(result.totalTokensUsed).toBe(10917)
      expect(result.tokensPerSecond).toBeGreaterThan(0)
      expect(result.usage).toEqual({ input: 2145, output: 20, cacheRead: 8752, cacheWrite: 0 })
    } finally {
      service.stop()
      questions.shutdown()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
