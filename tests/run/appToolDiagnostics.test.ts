import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetDiagDebugCache, setDiagSink } from '../../src/mms/log/diag'
import {
  AppToolTurns,
  ATTEMPT_TOKEN_KEY,
  McpToolError,
  refused,
  ToolCallDiagnostics,
  ToolRegistry,
  TURN_TOKEN_KEY,
  type McpCallRequest,
  type ToolCallDiagnosticEvent
} from '../../src/mms/run/mcp/appTools'
import { appTurn } from './appToolsFixture'

/**
 * Input dimensions covered:
 * - stage: unknown_tool, admit, unwrap, address, variant, authorize, approval, handler
 * - outcome: ok, refused, error, timeout, cancelled
 * - repeat/retry: same toolCallId, same args (ignoring turn/attempt tokens), different args, LRU eviction
 * - bounds: unknown tool rollup to <unknown>, counter overflow to other, observer throwing
 * - privacy: raw args, raw results, error messages, raw toolCallId/clientRequestId, secret-shaped tool names
 * - timeout edges: thrown TimeoutError without "timed out" wording, category='timeout', work_required/uncertain,
 *   timeout-aborted signal, vs ran=true output mentioning "timed out"
 */

function setupRegistry(options: {
  onDiagnostic?: (event: ToolCallDiagnosticEvent) => void
  readOnly?: boolean
  askApproval?: () => Promise<Record<string, string>>
  activeRunId?: string | null
  model?: string
} = {}) {
  const turns = new AppToolTurns()
  const events: ToolCallDiagnosticEvent[] = []
  const ledgerCalls = { start: 0, commit: 0, failed: 0 }
  const registry = new ToolRegistry({
    activeRunId: () => (options.activeRunId === undefined ? 'run-1' : options.activeRunId),
    turns,
    readOnlyThread: () => options.readOnly === true,
    askApproval: options.askApproval,
    permissionModeFor: () => 'ask',
    toolLedger: () => ({
      start: () => {
        ledgerCalls.start += 1
        return 'led-1'
      },
      commit: () => {
        ledgerCalls.commit += 1
      },
      failed: () => {
        ledgerCalls.failed += 1
      }
    }),
    onDiagnostic: (event) => {
      events.push(event)
      options.onDiagnostic?.(event)
    }
  })

  turns.register(appTurn({ threadId: 'thread-a', runId: 'run-1', ...(options.model ? { model: options.model } : {}) }))

  const req = (overrides: Partial<McpCallRequest> & { provider?: string; current?: () => boolean } = {}): McpCallRequest => ({
    credential: overrides.credential ?? {
      threadId: 'thread-a',
      runId: 'run-1',
      provider: overrides.provider ?? 'codex',
      accessLevel: 'manage',
      binding: 'drained_turn',
      current: overrides.current ?? (() => true)
    },
    toolCallId: overrides.toolCallId ?? 'mcp:call-1',
    signal: overrides.signal ?? new AbortController().signal,
    ...(overrides.helper ? { helper: overrides.helper } : {})
  })

  return { registry, turns, events, ledgerCalls, req }
}

describe('ToolRegistry diagnostic telemetry', () => {
  afterEach(() => {
    setDiagSink(null)
    resetDiagDebugCache()
    vi.unstubAllEnvs()
  })

  it('emits one safe diagnostic event per call across ok, pre-handler refusals, timeouts, and handler errors', async () => {
    vi.stubEnv('MOUSSE_LOG', 'debug')
    resetDiagDebugCache()
    const diagLines: string[] = []
    setDiagSink((_level, line) => diagLines.push(line))

    const secretArg = 'ARG_SECRET_999111'
    const secretResult = 'RESULT_SECRET_888222'
    const secretRequestId = 'REQ_SECRET_777333'
    const secretErrorMsg = 'ERR_SECRET_666444'

    const { registry, events, ledgerCalls, req } = setupRegistry({
      model: 'gpt-5-codex',
      askApproval: async () => ({ permission: 'reject' })
    })

    registry.register({
      name: 'ok_read',
      description: 'Read test tool',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
      access: 'reads',
      class: 'read',
      handler: () => ({ text: secretResult })
    })
    registry.register({
      name: 'edit_needs_approval',
      description: 'Edit test tool',
      inputSchema: { type: 'object' },
      access: 'editsWorkspace',
      class: 'mutation',
      handler: () => ({ text: 'should not run' })
    })
    registry.register({
      name: 'timeout_throw',
      description: 'Throws TimeoutError',
      inputSchema: { type: 'object' },
      access: 'reads',
      class: 'read',
      handler: () => {
        throw Object.assign(new Error('deadline reached'), { name: 'TimeoutError' })
      }
    })
    registry.register({
      name: 'ran_error_mentions_timeout',
      description: 'Ran and printed timed out',
      inputSchema: { type: 'object' },
      access: 'reads',
      class: 'read',
      handler: () => ({ text: `stdout: connection timed out ${secretErrorMsg}`, isError: true, ran: true })
    })
    registry.register({
      name: 'work_required_refusal',
      description: 'Returns work_required refusal',
      inputSchema: { type: 'object' },
      access: 'reads',
      class: 'read',
      handler: () => refused('work_required', 'Too slow for chat')
    })

    // 1. OK handler call
    const ok = await registry.call('ok_read', { value: secretArg }, req({ toolCallId: `mcp:${secretRequestId}` }))
    expect(ok.text).toBe(secretResult)
    expect(events[0]).toMatchObject({
      stage: 'handler',
      outcome: 'ok',
      provider: 'codex',
      model: 'gpt-5-codex',
      tool: 'ok_read',
      threadId: 'thread-a',
      runId: 'run-1',
      repeat: false,
      retry: false
    })
    expect(events[0].durationMs).toBeGreaterThanOrEqual(0)
    expect(events[0].callIdHash).toMatch(/^[0-9a-f]{12}$/)

    // 2. Unknown tool refusal (still throws McpToolError, writes no ledger row)
    await expect(registry.call('missing_tool', { value: secretArg }, req({ toolCallId: 'mcp:c2' }))).rejects.toThrow(McpToolError)
    expect(events[1]).toMatchObject({ stage: 'unknown_tool', outcome: 'refused', code: 'mousse_unknown_tool', tool: 'missing_tool' })

    // 3. Admit refusal (credential replaced)
    await expect(registry.call('ok_read', {}, req({ toolCallId: 'mcp:c3', current: () => false }))).rejects.toThrow(McpToolError)
    expect(events[2]).toMatchObject({ stage: 'admit', outcome: 'refused', code: 'mousse_caller_not_live', tool: 'ok_read' })

    // 4. Approval refusal (no ledger row)
    const rejected = await registry.call('edit_needs_approval', {}, req({ toolCallId: 'mcp:c4' }))
    expect(rejected.isError).toBe(true)
    expect(events[3]).toMatchObject({ stage: 'approval', outcome: 'refused', code: 'not_approved', tool: 'edit_needs_approval' })

    // 5. Thrown TimeoutError without "timed out" wording
    const timedOut = await registry.call('timeout_throw', {}, req({ toolCallId: 'mcp:c5' }))
    expect(timedOut.isError).toBe(true)
    expect(events[4]).toMatchObject({ stage: 'handler', outcome: 'timeout', code: 'timeout', tool: 'timeout_throw' })

    // 6. Ran tool that prints "timed out" stays error, not timeout
    const ranErr = await registry.call('ran_error_mentions_timeout', {}, req({ toolCallId: 'mcp:c6' }))
    expect(ranErr.isError).toBe(true)
    expect(events[5]).toMatchObject({ stage: 'handler', outcome: 'error', code: 'error', tool: 'ran_error_mentions_timeout' })

    // 7. work_required refusal counts as timeout
    const wr = await registry.call('work_required_refusal', {}, req({ toolCallId: 'mcp:c7' }))
    expect(wr.isError).toBe(true)
    expect(events[6]).toMatchObject({ stage: 'handler', outcome: 'timeout', code: 'work_required', tool: 'work_required_refusal' })

    // Exactly one event per call, pre-handler refusals left no ledger row.
    expect(events).toHaveLength(7)
    expect(ledgerCalls.start).toBe(4)

    const snap = registry.diagnosticsSnapshot()
    expect(snap).toMatchObject({
      calls: 7,
      ok: 1,
      refusals: 3,
      errors: 1,
      timeouts: 2,
      cancelled: 0,
      repeats: 0,
      retries: 0
    })
    expect(snap.byTool['<unknown>']).toBe(1)
    expect(snap.byTool['missing_tool']).toBeUndefined()

    // No raw payloads, secrets, error messages, or raw clientRequestId anywhere.
    const serialized = JSON.stringify({ events, snap, diagLines })
    for (const sensitive of [secretArg, secretResult, secretRequestId, secretErrorMsg]) {
      expect(serialized).not.toContain(sensitive)
    }
  })

  it('tracks authorization refusals, variant refusals, repeats and retries accurately', async () => {
    const { registry, events, req } = setupRegistry({ readOnly: true })
    registry.register({
      name: 'ro_check',
      description: 'Read tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      access: 'reads',
      class: 'read',
      handler: () => ({ text: 'ok' })
    })
    registry.register({
      name: 'mut_denied',
      description: 'Mutation tool',
      inputSchema: { type: 'object' },
      access: 'editsWorkspace',
      class: 'mutation',
      handler: () => ({ text: 'nope' })
    })
    registry.register({
      name: 'var_denied',
      description: 'Variant refusal tool',
      inputSchema: { type: 'object' },
      access: 'reads',
      class: 'read',
      variantOf: () => ({ refused: refused('invalid_arguments', 'bad variant') }),
      handler: () => ({ text: 'nope' })
    })

    // Pre-handler authorize refusal (read-only child calling mutation)
    const authRefused = await registry.call('mut_denied', {}, req({ toolCallId: 'mcp:a1' }))
    expect(authRefused.isError).toBe(true)
    expect(events[0]).toMatchObject({ stage: 'authorize', outcome: 'refused', code: 'lacks_capability' })

    // Variant refusal
    const varRefused = await registry.call('var_denied', {}, req({ toolCallId: 'mcp:v1' }))
    expect(varRefused.isError).toBe(true)
    expect(events[1]).toMatchObject({ stage: 'variant', outcome: 'refused', code: 'invalid_arguments' })

    // Initial call
    await registry.call('ro_check', { q: 'hello', [TURN_TOKEN_KEY]: 't1', [ATTEMPT_TOKEN_KEY]: 'a1' }, req({ toolCallId: 'mcp:r1' }))
    // Different toolCallId, same args (ignoring turn/attempt tokens) -> repeat, not retry
    await registry.call('ro_check', { q: 'hello', [TURN_TOKEN_KEY]: 't2', [ATTEMPT_TOKEN_KEY]: 'a2' }, req({ toolCallId: 'mcp:r2' }))
    // Same toolCallId -> retry and repeat
    await registry.call('ro_check', { q: 'hello' }, req({ toolCallId: 'mcp:r2' }))
    // Different args and toolCallId -> neither repeat nor retry
    await registry.call('ro_check', { q: 'world' }, req({ toolCallId: 'mcp:r3' }))

    expect(events[2]).toMatchObject({ repeat: false, retry: false })
    expect(events[3]).toMatchObject({ repeat: true, retry: false })
    expect(events[4]).toMatchObject({ repeat: true, retry: true })
    expect(events[5]).toMatchObject({ repeat: false, retry: false })
    expect(registry.diagnosticsSnapshot()).toMatchObject({ calls: 6, repeats: 2, retries: 1, refusals: 2, ok: 4 })
  })

  it('never breaks dispatch when onDiagnostic throws', async () => {
    const { registry, req } = setupRegistry({
      onDiagnostic: () => {
        throw new Error('observer boom')
      }
    })
    registry.register({
      name: 'ok_tool',
      description: 'Read tool',
      inputSchema: { type: 'object' },
      access: 'reads',
      class: 'read',
      handler: () => ({ text: 'still ok' })
    })
    const out = await registry.call('ok_tool', {}, req())
    expect(out.text).toBe('still ok')
  })

  it('keeps repeat LRU and counters strictly bounded and measures duration from injected clock', () => {
    let clock = 100
    const diag = new ToolCallDiagnostics({ now: () => clock, maxRecentCalls: 2, maxCounterKeys: 2 })

    const runOne = (tool: string, knownTool: boolean, toolCallId: string, args: unknown, opts: { error?: unknown; signal?: AbortSignal } = {}) => {
      const trace = diag.begin({ tool, knownTool, provider: 'pi', threadId: 't1', runId: 'r1', toolCallId, args, stage: knownTool ? 'handler' : 'unknown_tool' })
      clock += 15
      return diag.finish(trace, opts)
    }

    const first = runOne('tool_a', true, 'id-1', { x: 1 })
    expect(first.durationMs).toBe(15)
    expect(first.repeat).toBe(false)

    // Evicts tool_a after two newer distinct entries (maxRecentCalls = 2)
    runOne('tool_b', true, 'id-2', { x: 2 })
    runOne('tool_c', true, 'id-3', { x: 3 })
    const afterEvict = runOne('tool_a', true, 'id-1', { x: 1 })
    expect(afterEvict.repeat).toBe(false)
    expect(afterEvict.retry).toBe(false)

    // Secret-shaped unknown tool names are sanitized in events and rolled into <unknown>
    const secretName = 'Bearer secret_token_123'
    const bad = runOne(secretName, false, 'id-4', {}, { error: new McpToolError('mousse_unknown_tool', 'nope') })
    expect(bad.tool).toBe('<unknown>')

    // AbortError vs timeout-aborted signal
    const cancelCtrl = new AbortController()
    cancelCtrl.abort(new DOMException('stopped', 'AbortError'))
    const cancelled = runOne('tool_a', true, 'id-5', { y: 1 }, { signal: cancelCtrl.signal, error: cancelCtrl.signal.reason })
    expect(cancelled).toMatchObject({ outcome: 'cancelled', code: 'cancelled' })

    const timeoutCtrl = new AbortController()
    timeoutCtrl.abort(Object.assign(new Error('clock expired'), { category: 'timeout' }))
    const timedOut = runOne('tool_a', true, 'id-6', { y: 2 }, { signal: timeoutCtrl.signal, error: timeoutCtrl.signal.reason })
    expect(timedOut).toMatchObject({ outcome: 'timeout', code: 'timeout' })

    const snap = diag.snapshot()
    expect(snap.byTool['other']).toBeGreaterThan(0)
    expect(Object.keys(snap.byTool).length).toBeLessThanOrEqual(3) // 2 + overflow
    expect(snap.cancelled).toBe(1)
    expect(snap.timeouts).toBe(1)
  })
})
