import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LlmToolEvent, StreamingLlmToolEvent } from '../src/mms/harness/turnEvents'
import { executeDelegationTool, type DelegationToolHost } from '../src/mms/run/mcp/appTools/delegation'
import { runtimeToolEvent } from '../src/mms/run/transcript/promptRuntime'
import { TranscriptAssembler, type TranscriptHooks, type TranscriptStreamState } from '../src/mms/run/transcript/TranscriptAssembler'
import { mousseToUIMessages } from '../src/renderer/chat/adapters/mousseToUI'
import { collectSubagentCalls, joinSubagentCards } from '../src/renderer/chat/adapters/subagentCards'
import { recordSubagentCall, toolResultText } from '../src/shared/subagentTools'
import type { SubagentSummary, SubagentTaskSummary } from '../src/shared/subagents'
import type { ChatMessage } from '../src/shared/types'

describe('recordSubagentCall', () => {
  it('keeps only the fields that name the subagent and the task, clipped', () => {
    const record = recordSubagentCall(
      'mcp__mousse__delegate_task',
      { title: `  API   reviewer ${'x'.repeat(400)}`, prompt: 'SECRET PROMPT', workspace: 'shared', model: 'm' },
      { text: JSON.stringify({ delegationId: 'd1', childThreadId: 't1', childRunId: 'r1', title: 'API reviewer', note: 'Started. LONG NOTE', status: 'started' }) }
    )!
    expect(record.failed).toBe(false)
    expect((record.input.title as string).length).toBe(200)
    expect(record.input).toEqual({ recordVersion: 1, title: expect.any(String) })
    expect(JSON.parse(record.response!)).toEqual({ delegationId: 'd1', childThreadId: 't1', title: 'API reviewer', status: 'started' })
    expect(JSON.stringify(record)).not.toMatch(/SECRET PROMPT|LONG NOTE|childRunId/)
  })

  it('reads a result given as a string or as MCP content blocks', () => {
    expect(toolResultText('abc')).toBe('abc')
    expect(toolResultText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }])).toBe('ab')
    expect(toolResultText(undefined)).toBeUndefined()
  })
})

type Call = Parameters<typeof executeDelegationTool>[1]
const call = (name: string, args: Record<string, unknown>, id = 'call-1'): Call => ({ type: 'toolCall', id, name, arguments: args }) as Call

describe('the pi loop writes subagent tools to the timeline', () => {
  const host = (overrides: Partial<DelegationToolHost> = {}): DelegationToolHost =>
    ({
      delegateTask: async () => ({ delegationId: 'd1', childThreadId: 't1', childRunId: 'r1', title: 'API reviewer', note: 'Started.' }),
      listSubagents: () => [],
      ...overrides
    }) as unknown as DelegationToolHost

  it('emits a start with the title and a complete with the delegation id, as an MCP call of the Mousse server', async () => {
    const events: StreamingLlmToolEvent[] = []
    const log: LlmToolEvent[] = []
    const result = await executeDelegationTool(host(), call('delegate_task', { prompt: 'SECRET', title: 'API reviewer', workspace: 'shared' }), log, (event) => events.push(event))
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ delegationId: 'd1' })
    expect(events.map((event) => [event.phase, event.callId, event.kind, event.details])).toEqual([
      ['start', 'call-1', 'mcp_tool_call', ['Server: mousse', 'Tool: delegate_task']],
      ['complete', 'call-1', 'mcp_tool_result', ['Server: mousse', 'Tool: delegate_task']]
    ])
    expect(events[0]!.input).toEqual({ recordVersion: 1, title: 'API reviewer' })
    expect(JSON.parse(events[1]!.response!)).toEqual({ delegationId: 'd1', childThreadId: 't1', title: 'API reviewer' })
    expect(JSON.stringify(events)).not.toContain('SECRET')
    expect(log).toHaveLength(2)
  })

  it('marks the row failed and still throws, so the caller makes the usual error result', async () => {
    const events: StreamingLlmToolEvent[] = []
    await expect(
      executeDelegationTool(host({ delegateTask: async () => { throw new Error('boom') } }), call('delegate_task', { prompt: 'x', title: 'A', workspace: 'shared' }), [], (event) => events.push(event))
    ).rejects.toThrow('boom')
    expect(events[1]).toMatchObject({ phase: 'complete', summary: 'The MCP tool returned an error.' })
    expect(JSON.parse(events[1]!.response!)).toEqual({ message: 'boom' })
  })
})

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 25, 12, 0, seconds)).toISOString()

const task = (delegationId: string, seconds: number): SubagentTaskSummary => ({
  delegationId,
  childRunId: `run-${delegationId}`,
  outcome: 'running',
  unread: false,
  continued: false,
  createdAt: at(seconds),
  completedAt: null
})

const subagent = (id: string, title: string, tasks: SubagentTaskSummary[]): SubagentSummary => ({
  childThreadId: id,
  title,
  activity: 'working',
  state: 'working',
  latestDelegationId: tasks.at(-1)!.delegationId,
  unread: false,
  provider: null,
  model: null,
  workspace: 'shared',
  role: null,
  createdAt: tasks[0]!.createdAt,
  updatedAt: tasks.at(-1)!.createdAt,
  waitingOn: [],
  tasks
})

/** Feeds tool events through the transcript assembler the way an adapter's sink does. */
function assemble(events: StreamingLlmToolEvent[]): ChatMessage[] {
  const messages: ChatMessage[] = []
  const state: TranscriptStreamState = { activeAssistantMessageId: null, activeThinkingMessageId: null, activeToolCallMessageIds: new Map() }
  const hooks: TranscriptHooks = {
    getMessage: (id) => messages.find((message) => message.id === id),
    addMessage: (message) => void messages.push(message),
    updateMessage: (message) => void (messages[messages.findIndex((entry) => entry.id === message.id)] = message),
    removeMessage: () => undefined,
    emitAdded: () => undefined,
    emitUpdated: () => undefined,
    persist: () => undefined,
    setPhase: () => undefined
  }
  const assembler = new TranscriptAssembler(hooks, state)
  for (const event of events) assembler.tool(event)
  return messages
}

describe('two subagent calls started in the same instant', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(at(5)))
  })
  afterEach(() => vi.useRealTimers())

  // Both calls start at once and the daemon happens to record the second task first.
  const subagents = [subagent('t-docs', 'Docs', [task('d-docs', 6)]), subagent('t-api', 'API reviewer', [task('d-api', 7)])]
  const claude = (id: string, title: string, delegationId: string, childThreadId: string): StreamingLlmToolEvent[] => [
    runtimeToolEvent({ phase: 'start', callId: id, title: 'mcp__mousse__delegate_task', toolName: 'mcp__mousse__delegate_task' }),
    runtimeToolEvent({
      phase: 'complete',
      callId: id,
      title: 'mcp__mousse__delegate_task',
      record: { input: { title }, response: JSON.stringify({ delegationId, childThreadId, title }), failed: false }
    })
  ]

  it('records a scoped Antigravity thread_create and joins its transcript row to the right card', () => {
    const toolName = 'mcp_mousse_0123456789ab_thread_create'
    const input = { kind: 'subagent', title: 'API reviewer', prompt: 'PRIVATE' }
    const result = { text: JSON.stringify({ delegationId: 'd-api', childThreadId: 't-api' }) }
    expect(recordSubagentCall(toolName, { kind: 'thread' }, result)).toBeNull()
    expect(recordSubagentCall('mcp_mousse-relay_0123456789ab_thread_create', input, result)).toBeNull()
    const record = recordSubagentCall(toolName, input, result)
    expect(record?.input).toEqual({ recordVersion: 1, kind: 'subagent', title: 'API reviewer' })
    const call = { callId: 'create', title: `Run ${toolName}`, toolName }
    const messages = assemble([
      runtimeToolEvent({ ...call, phase: 'start', record: recordSubagentCall(toolName, input, {})! }),
      runtimeToolEvent({ ...call, phase: 'complete', record: record! })
    ])
    expect(messages[0]?.toolCall?.input).toEqual(record!.input)
    for (const details of [[], ['Server: mousse_0123456789ab']]) {
      messages[0]!.toolCall!.details = details
      const calls = collectSubagentCalls(mousseToUIMessages(messages))
      const cards = joinSubagentCards(calls, subagents, { loaded: true })
      expect([...cards.values()]).toMatchObject([{ title: 'API reviewer', childThreadId: 't-api', delegationId: 'd-api' }])
    }
  })

  it('recognizes Antigravity mcp_mousse_delegate_task and mcp_mousse_continue_subagent rows and joins them to their subagent cards', () => {
    expect(recordSubagentCall('mcp_mousse_delegate_task', { title: 'API reviewer', prompt: 'SECRET' }, { text: JSON.stringify({ delegationId: 'd-api', childThreadId: 't-api' }) })).toEqual({
      input: { recordVersion: 1, title: 'API reviewer' },
      response: JSON.stringify({ delegationId: 'd-api', childThreadId: 't-api' }),
      failed: false
    })
    expect(recordSubagentCall('Run mcp_mousse_continue_subagent', { subagent: 'Docs', prompt: 'next' }, {})).toEqual({
      input: { recordVersion: 1, subagent: 'Docs' },
      failed: false
    })
    expect(recordSubagentCall('mcp_other_delegate_task', { title: 'A' }, {})).toBeNull()

    const messages = assemble([
      runtimeToolEvent({
        phase: 'start',
        callId: 'agy-1',
        title: 'Run mcp_mousse_delegate_task',
        toolName: 'mcp_mousse_delegate_task',
        record: recordSubagentCall('mcp_mousse_delegate_task', { title: 'API reviewer', prompt: 'SECRET' }, {})!
      }),
      runtimeToolEvent({
        phase: 'start',
        callId: 'agy-2',
        title: 'Run mcp_mousse_delegate_task',
        toolName: 'mcp_mousse_delegate_task',
        record: recordSubagentCall('mcp_mousse_delegate_task', { title: 'Docs', prompt: 'SECRET' }, {})!
      }),
      runtimeToolEvent({
        phase: 'complete',
        callId: 'agy-1',
        title: 'Run mcp_mousse_delegate_task',
        toolName: 'mcp_mousse_delegate_task',
        record: recordSubagentCall('mcp_mousse_delegate_task', { title: 'API reviewer' }, { text: JSON.stringify({ delegationId: 'd-api', childThreadId: 't-api', title: 'API reviewer' }) })!
      }),
      runtimeToolEvent({
        phase: 'complete',
        callId: 'agy-2',
        title: 'Run mcp_mousse_delegate_task',
        toolName: 'mcp_mousse_delegate_task',
        record: recordSubagentCall('mcp_mousse_delegate_task', { title: 'Docs' }, { text: JSON.stringify({ delegationId: 'd-docs', childThreadId: 't-docs', title: 'Docs' }) })!
      })
    ])
    const calls = collectSubagentCalls(mousseToUIMessages(messages))
    expect(calls).toHaveLength(2)
    const cards = joinSubagentCards(calls, subagents, { loaded: true })
    expect([...cards.values()].map((card) => [card.title, card.childThreadId, card.delegationId])).toEqual([
      ['API reviewer', 't-api', 'd-api'],
      ['Docs', 't-docs', 'd-docs']
    ])
  })
})
