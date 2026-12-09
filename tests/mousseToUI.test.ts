import { describe, expect, it } from 'vitest'
import type { UIMessage } from 'ai'
import type { ChatMessage } from '../src/shared/types'
import type { AgentActivityItem } from '../src/shared/agentActivity'
import type { StreamingLlmToolEvent } from '../src/mms/harness/turnEvents'
import { TranscriptAssembler } from '../src/mms/run/transcript/TranscriptAssembler'
import { runtimeToolEvent } from '../src/mms/run/transcript/promptRuntime'
import { codexToolEvent } from '../src/mms/harness/vendors/codex/codexActivity'
import { claudeActivityComplete, claudeActivityStart, claudeCallContext } from '../src/mms/harness/vendors/claude/claudeActivity'
import { cursorToolActivity, cursorToolName, cursorToolTitle } from '../src/mms/harness/cursor/session'
import { formatSearchRowLabels, getToolStatus, searchResultCount } from '../src/renderer/chat/components/agent-elements/utils/format-tool'
import { markRecoveredFailures, mousseToUIMessages } from '../src/renderer/chat/adapters/mousseToUI'
import { toolRegistry } from '../src/renderer/chat/components/agent-elements/tools/tool-registry'

const base = (overrides: Partial<ChatMessage>): ChatMessage => ({
  id: 'm1',
  role: 'system',
  content: '',
  timestamp: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

describe('mousseToUIMessages standardize layer', () => {
  it("shows an older thread's stored plan card as a plain reply, with no approval card", () => {
    // As older versions stored a Plan-mode reply: the plan is the content, with card metadata beside it.
    const plan = '# Implementation Plan\n\n1. Add form'
    const stored = { ...base({ id: 'plan-1', role: 'assistant', kind: 'plan_card', content: plan }), planCard: { originalRequest: 'Build a login form', planMarkdown: plan } }
    const out = mousseToUIMessages([stored as ChatMessage])
    expect(out).toHaveLength(1)
    expect(out[0].role).toBe('assistant')
    expect(out[0].parts).toHaveLength(1)
    expect(out[0].parts[0]).toMatchObject({ type: 'text', text: plan })
  })

  it('uses structured provider toolName/input instead of title string-matching', () => {
    const out = mousseToUIMessages([
      base({
        id: 'tool-1',
        kind: 'build_tool_call',
        toolCall: {
          title: 'Tool Bash',
          summary: 'Called a local project tool (Pi coding-agent SDK).',
          details: ['Tool: Bash'],
          response: JSON.stringify({ command: 'npm test', description: 'run tests' }),
          status: 'processing',
          toolName: 'Bash',
          input: { command: 'npm test', description: 'run tests' },
        },
      }),
    ])
    expect(out).toHaveLength(1)
    // System tool messages map to assistant so MessageList turn grouping keeps them.
    expect(out[0].role).toBe('assistant')
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.type).toBe('tool-Bash')
    expect(part.input).toMatchObject({ command: 'npm test' })
    expect(part.state).toBe('input-available')
    expect(part.output).toBeUndefined()
  })

  it('preserves start-phase args on complete (result text becomes output, not input)', () => {
    const out = mousseToUIMessages([
      base({
        id: 'tool-2',
        kind: 'build_tool_result',
        toolCall: {
          title: 'Tool Bash',
          summary: 'The tool returned successfully.',
          details: ['Tool: Bash'],
          response: 'ok output',
          status: 'complete',
          toolName: 'Bash',
          input: { command: 'npm test' },
        },
      }),
    ])
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.type).toBe('tool-Bash')
    expect(part.input).toMatchObject({ command: 'npm test' })
    expect(part.output).toBe('ok output')
    expect(part.state).toBe('output-available')
  })

  it('falls back to legacy string fields for pre-structured transcripts', () => {
    const out = mousseToUIMessages([
      base({
        id: 'tool-3',
        kind: 'build_tool_call',
        toolCall: {
          title: 'Tool read',
          summary: 'read a file',
          details: ['Tool: read'],
          response: JSON.stringify({ file_path: 'src/a.ts' }),
          status: 'processing',
        },
      }),
    ])
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.type).toBe('tool-Read')
    expect(part.input).toMatchObject({ file_path: 'src/a.ts' })
  })

  it('emits MCP registry types the ToolRenderer can dispatch', () => {
    const out = mousseToUIMessages([
      base({
        id: 'tool-4',
        kind: 'mcp_tool_call',
        toolCall: {
          title: 'Called myserver.my_tool',
          summary: 'The orchestrator called an MCP tool.',
          details: ['Server: myserver', 'Tool: my_tool'],
          response: JSON.stringify({ q: 'x' }),
          status: 'processing',
          toolName: 'my_tool',
          input: { q: 'x' },
        },
      }),
    ])
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.type).toBe('tool-mcp__myserver__my_tool')
  })

  it('routes Pi/build tools with rewritten mcp kinds to rich cards', () => {
    // OrchestratorService rewrites build_tool_* kinds to mcp_tool_* for the
    // timeline, but Pi tools carry no Server detail — unlike true MCP tools.
    const out = mousseToUIMessages([
      base({
        id: 'tool-7',
        kind: 'mcp_tool_call',
        toolCall: {
          title: 'Tool Bash',
          summary: 'Called a local project tool (Pi coding-agent SDK).',
          details: ['Tool: bash'],
          response: JSON.stringify({ command: 'npm run dev' }),
          status: 'processing',
        },
      }),
      base({
        id: 'tool-8',
        kind: 'mcp_tool_result',
        toolCall: {
          title: 'Tool read',
          summary: 'The tool returned successfully.',
          details: ['Tool: read'],
          response: 'file text',
          status: 'complete',
        },
      }),
      base({
        id: 'tool-9',
        kind: 'mcp_tool_result',
        toolCall: {
          title: 'Tool list_tasks',
          summary: 'The tool returned successfully.',
          details: ['Tool: list_tasks'],
          response: 'tasks',
          status: 'complete',
        },
      }),
    ])
    expect(
      (out[0].parts[0] as unknown as Record<string, unknown>).type
    ).toBe('tool-Bash')
    expect(
      (out[1].parts[0] as unknown as Record<string, unknown>).type
    ).toBe('tool-Read')
    // Unknown names without a Server detail stay generic MCP rows.
    expect(
      (out[2].parts[0] as unknown as Record<string, unknown>).type
    ).toBe('tool-mcp__custom__list_tasks')
  })

  it('leaves unknown Bash commands empty instead of faking them', () => {
    // Regression: the adapter used to synthesize input.command from the
    // summary, producing fake "Ran command: The tool returned..." headers.
    // Unknown commands stay empty so cards show bare Ran/Failed labels.
    const out = mousseToUIMessages([
      base({
        id: 'tool-0',
        kind: 'build_tool_result',
        toolCall: {
          title: 'Tool Bash',
          summary: 'The tool returned an error.',
          details: ['Tool: Bash'],
          response: 'boom',
          status: 'complete',
        },
      }),
    ])
    expect(
      (out[0].parts[0] as unknown as Record<string, unknown>).input
    ).toMatchObject({ command: '' })
  })

  it('marks failed tool results as output-error so cards render red', () => {
    const out = mousseToUIMessages([
      base({
        id: 'tool-5',
        kind: 'build_tool_result',
        toolCall: {
          title: 'Tool Bash',
          summary: 'The tool returned an error.',
          details: ['Tool: Bash'],
          response: 'command not found: foo',
          status: 'complete',
          toolName: 'Bash',
          input: { command: 'foo' },
        },
      }),
      base({
        id: 'tool-6',
        kind: 'build_tool_result',
        toolCall: {
          title: 'Tool Bash',
          summary: 'The tool returned successfully.',
          details: ['Tool: Bash'],
          response: 'ok',
          status: 'complete',
          toolName: 'Bash',
          input: { command: 'true' },
        },
      }),
    ])
    expect(
      (out[0].parts[0] as unknown as Record<string, unknown>).state
    ).toBe('output-error')
    expect(
      (out[1].parts[0] as unknown as Record<string, unknown>).state
    ).toBe('output-available')
  })

  it('merges consecutive Thought rows into one', () => {
    const thinking = (id: string, content: string, status: 'processing' | 'complete' = 'complete'): ChatMessage => ({
      id,
      role: 'system',
      content: '',
      timestamp: '2026-01-01T00:00:00.000Z',
      kind: 'thinking',
      thinking: { content, status },
    })
    const out = mousseToUIMessages([
      thinking('t1', ''),
      thinking('t2', ''),
      thinking('t3', 'Considering edge cases'),
      {
        id: 'a1',
        role: 'assistant',
        content: 'Working on it',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
      thinking('t4', 'Later thought'),
    ])
    // Three back-to-back thoughts (two empty) become one row keeping the
    // first id; the thought after assistant text stays separate.
    expect(out.map((m) => m.id)).toEqual(['t1', 'a1', 't4'])
    const merged = out[0].parts[0] as unknown as Record<string, Record<string, string>>
    expect(merged.input.thought).toBe('Considering edge cases')
  })

  it('settles a merged Thought row when the latest segment completes', () => {
    // Live path: complete thought, then a processing segment that later
    // finishes. The intermediate merge must not leave the row stuck pending.
    const out = mousseToUIMessages([
      {
        id: 't1',
        role: 'system',
        content: '',
        timestamp: '2026-01-01T00:00:00.000Z',
        kind: 'thinking',
        thinking: { content: 'First pass', status: 'complete' },
      },
      {
        id: 't2',
        role: 'system',
        content: '',
        timestamp: '2026-01-01T00:00:00.000Z',
        kind: 'thinking',
        thinking: { content: 'Second pass', status: 'complete' },
      },
    ])
    expect(out).toHaveLength(1)
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.state).toBe('output-available')
    expect((part.input as { thought?: string }).thought).toBe(
      'First pass\n\nSecond pass',
    )
  })

  it('keeps a Thought pending while its latest segment is processing', () => {
    const pending = mousseToUIMessages([
      {
        id: 't1',
        role: 'system',
        content: '',
        timestamp: '2026-01-01T00:00:00.000Z',
        kind: 'thinking',
        thinking: { content: 'Done bit', status: 'complete' },
      },
      {
        id: 't2',
        role: 'system',
        content: '',
        timestamp: '2026-01-01T00:00:00.000Z',
        kind: 'thinking',
        thinking: { content: 'Still…', status: 'processing' },
      },
    ])
    expect(pending).toHaveLength(1)
    expect(
      (pending[0].parts[0] as unknown as Record<string, unknown>).state,
    ).toBe('input-available')
  })

  it('folds exact-duplicate consecutive assistant text (provider double-add)', () => {
    const textMsg = (id: string, content: string, streaming = false): ChatMessage => ({
      id,
      role: 'assistant',
      content,
      timestamp: '2026-01-01T00:00:00.000Z',
      ...(streaming ? { streaming: true } : {}),
    })
    // Twin with only whitespace difference (raw stream vs stripped final).
    const folded = mousseToUIMessages([
      textMsg('a1', 'Hello world.\n'),
      textMsg('a2', 'Hello world.'),
    ])
    expect(folded.map((m) => m.id)).toEqual(['a1'])
    // Distinct texts are kept.
    const kept = mousseToUIMessages([textMsg('a1', 'Hello.'), textMsg('a2', 'World.')])
    expect(kept.map((m) => m.id)).toEqual(['a1', 'a2'])
    // Streaming messages are exempt from folding.
    const streaming = mousseToUIMessages([
      textMsg('a1', 'Hello.', true),
      textMsg('a2', 'Hello.'),
    ])
    expect(streaming.map((m) => m.id)).toEqual(['a1', 'a2'])
    // User echoes are never folded.
    const echo = mousseToUIMessages([
      { ...textMsg('u1', 'hi'), role: 'user' },
      { ...textMsg('u2', 'hi'), role: 'user' },
    ])
    expect(echo.map((m) => m.id)).toEqual(['u1', 'u2'])
  })

  it('passes full responseMetadata through for the toolbar metadata popup', () => {    const out = mousseToUIMessages([
      base({
        id: 'a1',
        role: 'assistant',
        content: 'Hello.',
        responseMetadata: {
          modelName: 'test-model',
          totalResponseTimeMs: 1234,
          tokensUsed: 56,
          tokensPerSecond: 45.6,
        },
      }),
    ])
    expect(out).toHaveLength(1)
    expect((out[0] as unknown as { metadata: unknown }).metadata).toMatchObject({
      modelName: 'test-model',
      totalResponseTimeMs: 1234,
      tokensUsed: 56,
      tokensPerSecond: 45.6,
    })
  })

  it('strips [Attached files:] markers from user text (images already render as previews)', () => {
    const out = mousseToUIMessages([
      base({
        id: 'u1',
        role: 'user',
        content: 'look at this\n[Attached files: pasted-image-1.png]',
        images: [{ name: 'pasted-image-1.png', mimeType: 'image/png', data: 'abc' }],
      }),
    ])
    expect(out).toHaveLength(1)
    const texts = (out[0].parts as unknown as Array<{ type: string; text?: string }>).filter((p) => p.type === 'text')
    expect(texts).toHaveLength(1)
    expect(texts[0].text).toBe('look at this')
    expect(JSON.stringify(out[0].parts)).not.toContain('[Attached files:')
  })

  it('keeps non-image attachments as file pills instead of raw marker text', () => {
    const out = mousseToUIMessages([
      base({
        id: 'u2',
        role: 'user',
        content: 'review\n[Attached files: notes.md]',
      }),
    ])
    expect(out).toHaveLength(1)
    const texts = (out[0].parts as unknown as Array<{ type: string; text?: string }>).filter((p) => p.type === 'text')
    expect(texts[0]?.text).toBe('review')
    const files = out[0].parts as unknown as Array<{ type: string; filename?: string }>
    expect(files.some((p) => p.type === 'file' && p.filename === 'notes.md')).toBe(true)
  })

  it('gives a file sent with its path a pill that knows the path, and shows no path in the text', () => {
    const out = mousseToUIMessages([
      base({ id: 'u3', role: 'user', content: 'cut it\n\n[Attached files: clip.mp4 (/tmp/mousse-attachments/t1/1a2b3c4d-clip.mp4)]' }),
    ])
    const parts = out[0].parts as unknown as Array<{ type: string; text?: string; filename?: string; path?: string }>
    expect(parts.filter((p) => p.type === 'text').map((p) => p.text)).toEqual(['cut it'])
    expect(parts.filter((p) => p.type === 'file')).toEqual([expect.objectContaining({ filename: 'clip.mp4', path: '/tmp/mousse-attachments/t1/1a2b3c4d-clip.mp4' })])
  })

  it('routes timeline-rewritten quick-action calls to the rich card, not the MCP fallback', () => {
    // OrchestratorService rewrites build_tool_* to mcp_tool_* with no Server
    // detail; without RICH membership this rendered as "Created Quick Action".
    const out = mousseToUIMessages([
      base({
        id: 'tool-qa-1',
        kind: 'mcp_tool_call',
        toolCall: {
          title: 'Quick action create_quick_action',
          summary: 'The orchestrator is creating a quick action.',
          details: ['Tool: create_quick_action'],
          response: JSON.stringify({ label: 'Test Action', kind: 'send-current', payload: 'hi' }),
          status: 'processing',
          toolName: 'create_quick_action',
          input: { label: 'Test Action', kind: 'send-current', payload: 'hi' },
        },
      }),
    ])
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.type).toBe('tool-QuickAction')
    expect(part.input).toMatchObject({ label: 'Test Action' })
  })

  it('keeps rejected quick-action results as output on the rich card', () => {
    const out = mousseToUIMessages([
      base({
        id: 'tool-qa-2',
        kind: 'mcp_tool_result',
        toolCall: {
          title: 'Quick action create_quick_action',
          summary: 'The quick-action tool returned successfully.',
          details: ['Tool: create_quick_action'],
          response: 'Quick action "Test Action" was not created — the user rejected it.',
          status: 'complete',
          toolName: 'create_quick_action',
          input: { label: 'Test Action', kind: 'send-current', payload: 'hi' },
        },
      }),
    ])
    const part = out[0].parts[0] as unknown as Record<string, unknown>
    expect(part.type).toBe('tool-QuickAction')
    expect(part.output).toContain('was not created')
    expect(part.state).toBe('output-available')
  })
})

describe('durable applet presentation', () => {
  const reference = { appletId: 'chart', revisionId: 'rev1', sourceHash: 'hash', title: 'Costs', description: 'A comparison' }
  const presentationParts: ChatMessage['presentationParts'] = [{ type: 'text', text: 'Before' }, { type: 'applet', reference }, { type: 'text', text: 'After' }]
  it('preserves text and applet ordering without displaying source twice', () => {
    const out = mousseToUIMessages([base({ role: 'assistant', content: 'raw source', presentationParts })])
    expect(out[0].parts).toEqual([{ type: 'text', text: 'Before' }, { type: 'data-applet', data: reference }, { type: 'text', text: 'After' }])
  })
  it.each([{ streaming: true }, { incomplete: true }, { role: 'user' as const }, { role: 'system' as const }])('keeps unpublished or nonassistant references inert: %j', flags => {
    const out = mousseToUIMessages([base({ role: 'assistant', content: '<html>example</html>', presentationParts, ...flags })])
    expect(out.flatMap(message => message.parts).some(part => part.type === 'data-applet')).toBe(false)
  })
  it('does not deduplicate distinct applet-only revisions', () => {
    const out = mousseToUIMessages([base({ id: 'one', role: 'assistant', presentationParts: [{ type: 'applet', reference }] }), base({ id: 'two', role: 'assistant', presentationParts: [{ type: 'applet', reference: { ...reference, revisionId: 'rev2' } }] })])
    expect(out.map(message => message.id)).toEqual(['one', 'two'])
  })
})

describe('streaming applet placeholders', () => {
  it('shows a stable inert placeholder while explicit applet source streams', () => {
    const out = mousseToUIMessages([base({role:'assistant',streaming:true,content:'Explanation\n```mousse-applet\n{"html":"large partial source'})])
    expect(out[0].parts).toEqual([{type:'text',text:'Explanation\n'},{type:'data-applet-pending',data:{}}])
  })
  it('keeps applet-looking fences inside ordinary code examples inert text', () => {
    const content = '````markdown\n```mousse-applet\n{}\n```\n````'
    const out = mousseToUIMessages([base({role:'assistant',streaming:true,content})])
    expect(out[0].parts).toEqual([{type:'text',text:content}])
  })
  it('preserves explanatory text after a streamed completed fence without executing it', () => {
    const out = mousseToUIMessages([base({role:'assistant',streaming:true,content:'~~~mousse-applet\n{}\n~~~\nAfter'})])
    expect(out[0].parts).toEqual([{type:'data-applet-pending',data:{}},{type:'text',text:'After'}])
  })
})

const activityBase = { startedAt: '2026-01-01T00:00:00.000Z', status: 'done' as const }
const row = (id: string, activity: AgentActivityItem, extra: Partial<ChatMessage> = {}): ChatMessage =>
  base({
    id,
    kind: 'mcp_tool_call',
    toolCall: { title: activity.toolName, summary: activity.toolName, details: [], status: activity.status === 'running' ? 'processing' : 'complete' },
    activity,
    ...extra,
  })
const partOf = (message: UIMessage, index = 0) => message.parts[index] as unknown as Record<string, any>

describe('typed activity items', () => {
  it('maps a command to the Bash card with the output, exit code and duration', () => {
    const out = mousseToUIMessages([
      row('c1', {
        ...activityBase,
        id: 'c1',
        callId: 'x',
        toolName: 'bash',
        kind: 'command',
        command: "bash -lc 'npm test'",
        cwd: '/repo',
        output: 'ok\n',
        outputTruncated: true,
        outputBytes: 70000,
        exitCode: 1,
        durationMs: 1200,
      }),
    ])
    const part = partOf(out[0]!)
    expect(part).toMatchObject({
      type: 'tool-Bash',
      toolCallId: 'c1',
      state: 'output-available',
      input: { command: "bash -lc 'npm test'", cwd: '/repo', label: 'npm test' },
      output: { stdout: 'ok\n', exitCode: 1, durationMs: 1200, truncated: true, bytes: 70000 },
    })
    expect(part.output.interrupted).toBeUndefined()
  })

  it('moves the `Exit code N` line a runtime puts before a failed command\'s output to the exit code', () => {
    const failed = row('c1', { ...activityBase, status: 'failed', id: 'c1', callId: 'x', toolName: 'bash', kind: 'command', command: 'npm test', output: 'Exit code 1\n FAIL tests/a.test.ts\n' })
    expect(partOf(mousseToUIMessages([failed])[0]!).output).toMatchObject({ stdout: ' FAIL tests/a.test.ts\n', exitCode: 1 })
    const own = row('c2', { ...activityBase, id: 'c2', callId: 'y', toolName: 'bash', kind: 'command', command: 'cat log', output: 'Exit code 3\n', exitCode: 0 })
    expect(partOf(mousseToUIMessages([own])[0]!).output).toMatchObject({ stdout: 'Exit code 3\n', exitCode: 0 })
  })

  it('gives each call the time it started, for its row', () => {
    const call = row('c1', { ...activityBase, id: 'c1', callId: 'x', toolName: 'bash', kind: 'command', command: 'make', output: '' })
    expect(partOf(mousseToUIMessages([call])[0]!).createdAt).toBe(call.timestamp)
  })

  it('shows the output of a running command as it arrives', () => {
    const running = row('c1', { ...activityBase, status: 'running', id: 'c1', callId: 'x', toolName: 'bash', kind: 'command', command: 'make', output: 'building\n' })
    const part = partOf(mousseToUIMessages([running])[0]!)
    expect(part).toMatchObject({ state: 'input-available', output: { stdout: 'building\n' } })
    const quiet = row('c2', { ...activityBase, status: 'running', id: 'c2', callId: 'y', toolName: 'bash', kind: 'command', command: 'make' })
    expect(partOf(mousseToUIMessages([quiet])[0]!).output).toBeUndefined()
  })

  it('maps file changes to Edit, or Write when every change adds a file', () => {
    const item = (changes: Extract<AgentActivityItem, { kind: 'file_change' }>['changes']): AgentActivityItem => ({
      ...activityBase,
      id: 'f',
      callId: 'f',
      toolName: 'edit',
      kind: 'file_change',
      changes,
    })
    const edit = partOf(mousseToUIMessages([row('f', item([{ path: 'a.ts', change: 'update', diff: '@@ -1 +1 @@\n-a\n+b\n', added: 1, removed: 1 }]))])[0]!)
    expect(edit).toMatchObject({ type: 'tool-Edit', input: { file_path: 'a.ts' }, output: { changes: [{ path: 'a.ts', added: 1, removed: 1 }] } })
    const write = partOf(mousseToUIMessages([row('f', item([{ path: 'n.ts', change: 'add', added: 2 }]))])[0]!)
    expect(write.type).toBe('tool-Write')
    const mixed = partOf(mousseToUIMessages([row('f', item([{ path: 'n.ts', change: 'add' }, { path: 'a.ts', change: 'update' }]))])[0]!)
    expect(mixed.type).toBe('tool-Edit')
  })

  it('shows a failed edit as an error with the edit error in the changes', () => {
    const failed = row('f', {
      ...activityBase,
      status: 'failed',
      id: 'f',
      callId: 'f',
      toolName: 'edit',
      kind: 'file_change',
      changes: [{ path: 'a.ts', change: 'update', error: 'old text not found' }],
    })
    const part = partOf(mousseToUIMessages([failed])[0]!)
    expect(part).toMatchObject({ state: 'output-error', output: { changes: [{ error: 'old text not found' }] } })
  })

  it('carries a write whose diff is unknown without inventing one', () => {
    const write = row('w', {
      ...activityBase,
      id: 'w',
      callId: 'w',
      toolName: 'write',
      kind: 'file_change',
      changes: [{ path: 'a.ts', change: 'update', diffUnavailable: true, linesWritten: 12 }],
    })
    const part = partOf(mousseToUIMessages([write])[0]!)
    expect(part.output.changes[0]).toEqual({ path: 'a.ts', change: 'update', diffUnavailable: true, linesWritten: 12 })
  })

  it('maps searches, web searches, todos, plans and subagents to their cards', () => {
    const at = (id: string, rest: Record<string, unknown>) => row(id, { ...activityBase, id, callId: id, toolName: 'tool', ...rest } as AgentActivityItem)
    const out = mousseToUIMessages([
      at('s1', { kind: 'search', scope: 'code', query: 'foo', path: 'src', resultCount: 3 }),
      at('s2', { kind: 'search', scope: 'files', query: '*.ts' }),
      at('w1', { kind: 'web_search', query: 'vitest' }),
      at('t1', { kind: 'todo', items: [{ content: 'a', status: 'pending' }] }),
      at('p1', { kind: 'plan', text: '# Ship it\n- step' }),
      at('a1', { kind: 'subagent', agentType: 'Explore', description: 'look', durationMs: 4000, summary: 'Running in the background' }),
    ])
    const parts = out.map((message) => partOf(message))
    expect(parts[0]).toMatchObject({ type: 'tool-Grep', input: { pattern: 'foo', query: 'foo', path: 'src' }, output: { numFiles: 3 } })
    expect(parts[1]).toMatchObject({ type: 'tool-Glob', input: { pattern: '*.ts' } })
    expect(parts[2]).toMatchObject({ type: 'tool-WebSearch', input: { query: 'vitest' } })
    expect(parts[3]).toMatchObject({ type: 'tool-TodoWrite', input: { todos: [{ content: 'a', status: 'pending' }] } })
    expect(parts[4]).toMatchObject({ type: 'tool-PlanWrite', input: { plan: { title: 'Ship it', summary: '# Ship it\n- step' } } })
    expect(parts[5]).toMatchObject({
      type: 'tool-Agent',
      input: { subagent_type: 'Explore', description: 'look' },
      output: { totalDurationMs: 4000, summary: 'Running in the background' },
    })
  })

  it('lists the results a web search saved in the shape the search card reads', () => {
    const search = (status: AgentActivityItem['status'], results?: Array<{ title: string; url: string }>) =>
      partOf(
        mousseToUIMessages([
          row('w', { ...activityBase, status, id: 'w', callId: 'w', toolName: 'web_search', kind: 'web_search', query: 'vitest', ...(results ? { results } : {}), summary: 'Stopped' } as AgentActivityItem),
        ])[0]!
      )
    const results = [
      { title: 'Vitest', url: 'https://vitest.dev/guide' },
      { title: 'Odd', url: 'not a url' },
    ]
    expect(search('done', results).output).toEqual({
      results: [
        { source: 'google', title: 'Vitest', date: 'vitest.dev' },
        { source: 'google', title: 'Odd', date: 'not a url' },
      ],
    })
    expect(search('done').output).toBeUndefined()
    expect(search('running', results).output).toBeUndefined()
    // An interrupted search keeps what it found and says it did not finish.
    expect(search('interrupted', results).output).toMatchObject({ interrupted: true, summary: 'Stopped', results: [{ title: 'Vitest' }, { title: 'Odd' }] })
  })

  it('maps the status: running, done, failed and interrupted', () => {
    const at = (status: AgentActivityItem['status']) =>
      partOf(
        mousseToUIMessages([row('c', { ...activityBase, status, id: 'c', callId: 'c', toolName: 'bash', kind: 'command', command: 'ls', summary: 'Stopped' })])[0]!
      )
    expect(at('running').state).toBe('input-available')
    expect(at('done').state).toBe('output-available')
    expect(at('failed').state).toBe('output-error')
    const interrupted = at('interrupted')
    expect(interrupted.state).toBe('output-available')
    expect(interrupted.output).toMatchObject({ interrupted: true, summary: 'Stopped' })
    expect(getToolStatus(interrupted, 'ready')).toMatchObject({ isInterrupted: true, isSuccess: false, isPending: false })
  })

  it('marks an interrupted generic row interrupted in its output', () => {
    const generic = row('g', { ...activityBase, status: 'interrupted', summary: 'No result reported', id: 'g', callId: 'g', toolName: 'my_tool', kind: 'generic', output: 'half' })
    expect(partOf(mousseToUIMessages([generic])[0]!).output).toMatchObject({ interrupted: true, summary: 'No result reported', text: 'half' })
  })

  it('renders a generic item by its tool name, as a row without an item does', () => {
    const generic = row(
      'g',
      { ...activityBase, id: 'g', callId: 'g', toolName: 'read', kind: 'generic', input: { path: 'src/a.ts' }, output: 'file text' },
      { toolCall: { title: 'Tool read', summary: 'ok', details: ['Tool: read'], status: 'complete', toolName: 'read' } }
    )
    expect(partOf(mousseToUIMessages([generic])[0]!)).toMatchObject({
      type: 'tool-Read',
      state: 'output-available',
      input: { path: 'src/a.ts' },
      output: 'file text',
    })
    const mcp = row(
      'm',
      { ...activityBase, id: 'm', callId: 'm', toolName: 'my_tool', kind: 'generic', server: 'myserver', output: 'result' },
      { toolCall: { title: 'Called myserver.my_tool', summary: 'ok', details: ['Server: myserver', 'Tool: my_tool'], status: 'complete', toolName: 'my_tool' } }
    )
    expect(partOf(mousseToUIMessages([mcp])[0]!).type).toBe('tool-mcp__myserver__my_tool')
  })

  it('gives a finished call its start and end, which a running call does not have yet', () => {
    const secret = (status: 'running' | 'done') => row(
      's',
      { ...activityBase, id: 's', callId: 's', toolName: 'secret_request', kind: 'generic', server: 'mousse', status, ...(status === 'done' ? { endedAt: '2026-01-01T00:05:00.000Z' } : {}) },
      { toolCall: { title: 'Called mousse.secret_request', summary: 'ok', details: ['Server: mousse', 'Tool: secret_request'], status: status === 'done' ? 'complete' : 'processing', toolName: 'secret_request' } }
    )
    expect(partOf(mousseToUIMessages([secret('done')])[0]!)).toMatchObject({ startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:05:00.000Z' })
    expect(partOf(mousseToUIMessages([secret('running')])[0]!).endedAt).toBeUndefined()
  })

  it('treats an unknown kind as generic and never throws', () => {
    const future = row(
      'x',
      { ...activityBase, id: 'x', callId: 'x', toolName: 'hologram', kind: 'hologram', beam: 1 } as unknown as AgentActivityItem,
      { toolCall: { title: 'hologram', summary: 'hologram', details: [], status: 'complete', toolName: 'hologram' } }
    )
    expect(partOf(mousseToUIMessages([future])[0]!)).toMatchObject({ type: 'tool-mcp__custom__hologram', state: 'output-available' })
  })

  it('keeps a Mousse delegation on the subagent card path and reads its result from the item', () => {
    const delegation = row(
      'd',
      { ...activityBase, id: 'd', callId: 'd', toolName: 'delegate_task', kind: 'generic', input: { recordVersion: 1, title: 'R' }, output: '{"delegationId":"del-1"}' },
      {
        toolCall: {
          title: 'Called mousse.delegate_task',
          summary: 'ok',
          details: ['Server: mousse', 'Tool: delegate_task'],
          status: 'complete',
          toolName: 'delegate_task',
          input: { recordVersion: 1, title: 'R' },
        },
      }
    )
    expect(partOf(mousseToUIMessages([delegation])[0]!)).toMatchObject({
      type: 'tool-Subagent',
      subagentTool: 'delegate_task',
      output: '{"delegationId":"del-1"}',
    })
  })

  it('folds work a subagent started under its row with the <parent>:<child> id', () => {
    const agent = row('agent-1', { ...activityBase, id: 'agent-1', callId: 'toolu_a', toolName: 'Agent', kind: 'subagent', agentType: 'Explore' })
    const child = row('child-1', { ...activityBase, id: 'child-1', callId: 'toolu_b', parentId: 'agent-1', toolName: 'Bash', kind: 'command', command: 'ls' })
    const grandchild = row('grand-1', { ...activityBase, id: 'grand-1', callId: 'toolu_c', parentId: 'child-1', toolName: 'Read', kind: 'generic' })
    const nestedAgent = row('agent-2', { ...activityBase, id: 'agent-2', callId: 'toolu_d', parentId: 'agent-1', toolName: 'Agent', kind: 'subagent' })
    const deep = row('deep-1', { ...activityBase, id: 'deep-1', callId: 'toolu_e', parentId: 'agent-2', toolName: 'Grep', kind: 'search', scope: 'code', query: 'x' })
    const orphan = row('flat-1', { ...activityBase, id: 'flat-1', callId: 'toolu_f', parentId: 'unknown-message', toolName: 'Bash', kind: 'command', command: 'pwd' })
    const out = mousseToUIMessages([agent, child, grandchild, nestedAgent, deep, orphan])
    expect(out.map((message) => message.id)).toEqual(['agent-1', 'flat-1'])
    expect(out[0]!.parts.map((part) => (part as unknown as { toolCallId: string }).toolCallId)).toEqual([
      'agent-1',
      'agent-1:child-1',
      'agent-1:grand-1',
      'agent-1:agent-2',
      'agent-1:deep-1',
    ])
    expect(partOf(out[0]!, 1).type).toBe('tool-Bash')
    expect(partOf(out[1]!).toolCallId).toBe('flat-1')
  })

  it('renders a row saved before typed items as it did', () => {
    const out = mousseToUIMessages([
      base({
        id: 'old',
        kind: 'build_tool_result',
        toolCall: { title: 'Tool Bash', summary: 'The tool returned an error.', details: ['Tool: Bash'], response: 'boom', status: 'complete', toolName: 'Bash', input: { command: 'foo' } },
      }),
    ])
    expect(partOf(out[0]!)).toMatchObject({ type: 'tool-Bash', state: 'output-error', input: { command: 'foo' }, output: 'boom' })
  })
})

describe('provider events through the assembler into the cards', () => {
  function replay(events: StreamingLlmToolEvent[], closeAs?: 'stop' | 'no_result' | 'daemon_restart') {
    const messages: ChatMessage[] = []
    const state = { activeAssistantMessageId: null, activeThinkingMessageId: null, activeToolCallMessageIds: new Map<string, string>(), callToMessage: new Map<string, string>() }
    const assembler = new TranscriptAssembler(
      {
        getMessage: (id) => messages.find((message) => message.id === id),
        addMessage: (message) => void messages.push(message),
        updateMessage: (message) => {
          const index = messages.findIndex((entry) => entry.id === message.id)
          if (index !== -1) messages[index] = message
        },
        removeMessage: () => {},
        emitAdded: () => {},
        emitUpdated: () => {},
        persist: () => {},
        setPhase: () => {},
      },
      state
    )
    for (const event of events) assembler.tool(event)
    if (closeAs) assembler.closeOpenTools(closeAs)
    return messages
  }
  const event = (phase: 'start' | 'complete', callId: string, toolName: string, extra: Partial<StreamingLlmToolEvent> = {}): StreamingLlmToolEvent => ({
    kind: 'mcp_tool_call',
    phase,
    callId,
    title: toolName,
    summary: toolName,
    details: [],
    ...extra,
    activity: { toolName, ...extra.activity },
  })

  it('nests children under their parent by message id, whatever the provider call ids look like', () => {
    const messages = replay([
      event('start', 'toolu_01ABC', 'Agent', { activity: { kind: 'subagent' } }),
      event('start', 'call_abc', 'Bash', { parentCallId: 'toolu_01ABC', input: { command: 'ls' } }),
      event('complete', 'call_abc', 'Bash', { parentCallId: 'toolu_01ABC' }),
      event('start', 'thr-1:item-2', 'Read', { parentCallId: 'call_abc' }),
      event('complete', 'thr-1:item-2', 'Read'),
      event('complete', 'toolu_01ABC', 'Agent'),
    ])
    const ui = mousseToUIMessages(messages)
    expect(ui).toHaveLength(1)
    const ids = ui[0]!.parts.map((part) => (part as unknown as { toolCallId: string }).toolCallId)
    const [parent, child, grandchild] = messages
    expect(ids).toEqual([parent!.id, `${parent!.id}:${child!.id}`, `${parent!.id}:${grandchild!.id}`])
    for (const id of ids) {
      expect(id).not.toContain('toolu_')
      expect(id).not.toContain('call_abc')
      expect(id).not.toContain('thr-1')
    }
  })

  it('shows a call the turn never closed as interrupted', () => {
    const messages = replay([event('start', 'toolu_01OPEN', 'Bash', { input: { command: 'sleep 99' } })], 'stop')
    const part = partOf(mousseToUIMessages(messages)[0]!)
    expect(getToolStatus(part, 'ready').isInterrupted).toBe(true)
    expect(getToolStatus(part, 'streaming')).toMatchObject({ isInterrupted: true, isPending: false })
    expect(part.output).toMatchObject({ interrupted: true, summary: 'Stopped' })
  })

  it('names a tool search and a Mousse app tool by the names the runtime gave them', () => {
    const query = 'select:mcp__mousse__profiler_overview'
    const messages = replay([
      event('start', 'toolu_ts', 'ToolSearch', { activity: { kind: 'generic', input: { query } } as never }),
      event('complete', 'toolu_ts', 'ToolSearch', { activity: { kind: 'generic', output: '' } as never }),
      event('start', 'toolu_po', 'mcp__mousse__profiler_overview', { activity: { kind: 'generic', server: 'mousse', input: {} } as never }),
      event('complete', 'toolu_po', 'mcp__mousse__profiler_overview', { activity: { kind: 'generic', output: '{"cpu":3}' } as never }),
    ])
    const parts = mousseToUIMessages(messages).flatMap((message) => message.parts) as unknown as Array<Record<string, any>>
    expect(parts[0]).toMatchObject({ type: 'tool-ToolSearch', state: 'output-available', input: { query } })
    expect(parts[1]).toMatchObject({ type: 'tool-mcp__mousse__profiler_overview', state: 'output-available' })
  })

  it('shows a Codex MCP call (titled `server.tool`) as that server\'s tool', () => {
    const call = { type: 'mcpToolCall', id: 'mcp1', server: 'docs', tool: 'search_pages', arguments: { query: 'install' }, status: 'inProgress' }
    const done = { ...call, status: 'completed', result: { content: [{ type: 'text', text: 'found 2' }] } }
    const messages = replay([
      runtimeToolEvent(codexToolEvent(call as never, 'start')!),
      runtimeToolEvent(codexToolEvent(done as never, 'complete')!),
    ])
    expect(messages[0]!.toolCall).toMatchObject({ title: 'docs.search_pages', toolName: 'mcp__docs__search_pages' })
    const part = partOf(mousseToUIMessages(messages)[0]!)
    expect(part).toMatchObject({ type: 'tool-mcp__docs__search_pages', state: 'output-available', input: { query: 'install' } })
  })

  it('shows a Cursor call by its tool, never its category as a search', () => {
    const cursor = (callId: string, toolCall: unknown) =>
      runtimeToolEvent({ phase: 'start', callId, title: cursorToolTitle(toolCall), ...(cursorToolName(toolCall) ? { toolName: cursorToolName(toolCall) } : {}) })
    const messages = replay([
      cursor('c1', { type: 'ls', args: { path: 'src' } }),
      cursor('c2', { type: 'mcp', args: { providerIdentifier: 'mousse', toolName: 'thread_list', args: {} } }),
      cursor('c3', { type: 'grep', args: { pattern: 'TODO' } }),
    ])
    const parts = mousseToUIMessages(messages).flatMap((message) => message.parts) as unknown as Array<Record<string, any>>
    expect(parts.map((part) => part.type)).toEqual(['tool-mcp__custom__list_directory', 'tool-mcp__mousse__thread_list', 'tool-Grep'])
  })

  // A Cursor call as its session reports it: the title, the tool name, and a search's typed fields.
  const cursorCall = (phase: 'start' | 'complete', callId: string, toolCall: unknown) => {
    const toolName = cursorToolName(toolCall)
    const activity = cursorToolActivity(toolCall)
    return runtimeToolEvent({ phase, callId, title: cursorToolTitle(toolCall), ...(toolName ? { toolName } : {}), ...(activity ? { activity } : {}) })
  }
  const cardLabels = (part: Record<string, any>) =>
    formatSearchRowLabels(part.type.replace('tool-', ''), part.input.pattern, searchResultCount(part.output) ?? 0)

  it('shows a Cursor grep with matches by its pattern and how many it found', () => {
    const call = { type: 'grep', args: { pattern: 'TODO', path: 'src' } }
    const content = { type: 'content', output: { matches: [{ file: 'src/a.ts', lineNumber: 3, line: '// TODO one' }, { file: 'src/b.ts', lineNumber: 9, line: '// TODO two' }], totalMatches: 2 } }
    const done = { ...call, result: { status: 'success', value: { workspaceResults: { '/repo': content } } } }
    const part = partOf(mousseToUIMessages(replay([cursorCall('start', 'g1', call), cursorCall('complete', 'g1', done)]))[0]!)
    expect(part).toMatchObject({
      type: 'tool-Grep',
      state: 'output-available',
      input: { pattern: 'TODO', path: 'src' },
      output: { numFiles: 2, text: 'src/a.ts:3:// TODO one\nsrc/b.ts:9:// TODO two' },
    })
    expect(cardLabels(part)).toEqual({ completeLabel: 'Found 2 results', detail: 'Grep “TODO”' })
  })

  it('shows a Cursor glob by its pattern and how many files it found', () => {
    const call = { type: 'glob', args: { globPattern: '**/*.test.ts' } }
    const done = { ...call, result: { status: 'success', value: { files: ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'], totalFiles: 3, clientTruncated: false, ripgrepTruncated: false } } }
    const part = partOf(mousseToUIMessages(replay([cursorCall('start', 'f1', call), cursorCall('complete', 'f1', done)]))[0]!)
    expect(part).toMatchObject({ type: 'tool-Glob', state: 'output-available', input: { pattern: '**/*.test.ts' }, output: { numFiles: 3 } })
    expect(cardLabels(part)).toEqual({ completeLabel: 'Found 3 results', detail: 'Glob “**/*.test.ts”' })
  })

  it('shows no pattern for a Cursor search saved before its arguments were kept', () => {
    // Such a row has only a title, which named the folder rather than the pattern when Cursor passed one.
    const saved = runtimeToolEvent({ phase: 'start', callId: 's1', title: 'Grep src', toolName: 'Grep' })
    const part = partOf(mousseToUIMessages(replay([saved]))[0]!)
    expect(part).toMatchObject({ type: 'tool-Grep', input: { pattern: '', query: '' } })
  })

  it('keeps a Claude Grep card as it was', () => {
    const input = { pattern: 'foo', path: 'src' }
    const context = claudeCallContext('Grep', input, true)
    const done = claudeActivityComplete(context, { mode: 'files_with_matches', filenames: ['src/a.ts', 'src/b.ts'], numFiles: 2 }, undefined, false)
    const messages = replay([
      event('start', 'toolu_g', 'Grep', { activity: claudeActivityStart('Grep', input, true) }),
      event('complete', 'toolu_g', 'Grep', { ...(done.activity ? { activity: done.activity } : {}) }),
    ])
    expect(partOf(mousseToUIMessages(messages)[0]!)).toEqual({
      type: 'tool-Grep',
      toolCallId: messages[0]!.id,
      state: 'output-available',
      input: { pattern: 'foo', query: 'foo', path: 'src' },
      output: { numFiles: 2, text: 'src/a.ts\nsrc/b.ts' },
      createdAt: messages[0]!.timestamp,
    })
  })

  it("shows a Claude PowerShell call as a command row with its full command, output and exit code", () => {
    // Claude Code's PowerShell tool (on Windows) sends `command` and `description`, as Bash does.
    const command = 'Test-Path J:\\projects\\mousse\\worktrees\\a-rather-long-worktree-name; Get-ChildItem J:\\projects\\mousse\\worktrees | Measure-Object'
    const input = { command, description: 'Check how many worktrees exist' }
    const call = (id: string, structured: unknown, text: string, isError: boolean) => {
      const done = claudeActivityComplete(claudeCallContext('PowerShell', input, true), structured, text, isError)
      return replay([
        event('start', id, 'PowerShell', { activity: claudeActivityStart('PowerShell', input, true) }),
        event('complete', id, 'PowerShell', { ...(done.activity ? { activity: done.activity } : {}) }),
      ])
    }
    const ok = partOf(mousseToUIMessages(call('toolu_p', { stdout: 'True\nCount : 3\n', stderr: '', interrupted: false }, 'True\nCount : 3', false))[0]!)
    expect(ok).toMatchObject({ type: 'tool-Bash', state: 'output-available', input: { command }, output: { stdout: 'True\nCount : 3\n' } })
    const failed = partOf(mousseToUIMessages(call('toolu_q', undefined, 'Exit code 1\nGet-ChildItem: Cannot find path', true))[0]!)
    expect(failed).toMatchObject({ type: 'tool-Bash', input: { command }, output: { stdout: 'Get-ChildItem: Cannot find path', exitCode: 1 } })
  })

  it('shows a PowerShell row saved without typed fields as a command row', () => {
    const command = 'Get-ChildItem -Recurse -Filter *.ts C:\\Users\\me\\projects\\mousse\\src | Select-Object -First 5'
    const messages = replay([
      event('start', 'toolu_r', 'PowerShell', { input: { command, description: 'List some files' } }),
      event('complete', 'toolu_r', 'PowerShell'),
    ])
    expect(partOf(mousseToUIMessages(messages)[0]!)).toMatchObject({ type: 'tool-Bash', input: { command } })
  })

  it('counts a Claude Grep in content mode by its matching lines, and a cut Glob by its real total', () => {
    const grepInput = { pattern: 'TODO', output_mode: 'content' }
    const grepContext = claudeCallContext('Grep', grepInput, true)
    const grepDone = claudeActivityComplete(grepContext, { mode: 'content', numFiles: 0, filenames: [], content: 'a.ts:1:TODO\nb.ts:4:TODO', numLines: 2 }, undefined, false)
    const globInput = { pattern: '**/*.ts' }
    const globContext = claudeCallContext('Glob', globInput, true)
    const globDone = claudeActivityComplete(globContext, { filenames: ['a.ts'], numFiles: 100, truncated: true, totalMatches: 240 }, undefined, false)
    const messages = replay([
      event('start', 'toolu_c', 'Grep', { activity: claudeActivityStart('Grep', grepInput, true) }),
      event('complete', 'toolu_c', 'Grep', { ...(grepDone.activity ? { activity: grepDone.activity } : {}) }),
      event('start', 'toolu_d', 'Glob', { activity: claudeActivityStart('Glob', globInput, true) }),
      event('complete', 'toolu_d', 'Glob', { ...(globDone.activity ? { activity: globDone.activity } : {}) }),
    ])
    const parts = mousseToUIMessages(messages).flatMap((message) => message.parts) as Array<{ output?: { numFiles?: number } }>
    expect(parts.map((part) => part.output?.numFiles)).toEqual([2, 240])
  })

  it('counts a Claude Grep cut by its limit by the real total', () => {
    const counted = (result: Record<string, unknown>) => {
      const input = { pattern: 'x' }
      const done = claudeActivityComplete(claudeCallContext('Grep', input, true), result, undefined, false)
      const messages = replay([
        event('start', 'toolu_h', 'Grep', { activity: claudeActivityStart('Grep', input, true) }),
        event('complete', 'toolu_h', 'Grep', { ...(done.activity ? { activity: done.activity } : {}) }),
      ])
      return (partOf(mousseToUIMessages(messages)[0]!) as { output?: { numFiles?: number } }).output?.numFiles
    }
    expect(counted({ mode: 'content', numFiles: 0, filenames: [], content: 'a', numLines: 250, totalLines: 1200, appliedLimit: 250 })).toBe(1200)
    expect(counted({ mode: 'files_with_matches', numFiles: 250, filenames: ['a'], totalFiles: 900, appliedLimit: 250 })).toBe(900)
    expect(counted({ mode: 'content', numFiles: 0, filenames: [], content: 'a', numLines: 3, totalLines: 3 })).toBe(3)
  })
})

describe('tool rows without a name of their own', () => {
  const unnamed = (id: string, title: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
    base({ id, kind: 'mcp_tool_call', toolCall: { title, summary: title, details: [], status: 'complete' }, ...extra })
  const typeOf = (message: ChatMessage) => partOf(mousseToUIMessages([message])[0]!).type

  it('reads an identifier title as the name, an MCP one as its server and tool', () => {
    expect(typeOf(unnamed('a', 'ToolSearch'))).toBe('tool-ToolSearch')
    // "thread" holds "read": the name is not guessed from the words of an identifier.
    expect(typeOf(unnamed('b', 'mcp__mousse__thread_list'))).toBe('tool-mcp__mousse__thread_list')
    expect(typeOf(unnamed('c', 'mcp__mousse__profiler_overview'))).toBe('tool-mcp__mousse__profiler_overview')
  })

  it('never guesses a web search from a title that says search: it stays a plain row', () => {
    expect(typeOf(unnamed('a', 'Searching deferred tools'))).toBe('tool-mcp__custom__tool')
    expect(typeOf(unnamed('b', 'Tool search'))).toBe('tool-mcp__custom__tool')
  })

  it('still guesses the tool from a one-word title that is not a tool name', () => {
    expect(typeOf(unnamed('a', 'Terminal'))).toBe('tool-Bash')
    expect(typeOf(unnamed('b', 'Command'))).toBe('tool-Bash')
    expect(typeOf(unnamed('c', 'Reading'))).toBe('tool-Read')
    expect(typeOf(unnamed('d', 'Editing'))).toBe('tool-Edit')
    // A name the cards know, and a camel-case name, are taken as they are.
    expect(typeOf(unnamed('e', 'Read'))).toBe('tool-Read')
    expect(typeOf(unnamed('f', 'ToolSearch'))).toBe('tool-ToolSearch')
  })

  it('labels an untyped web fetch and web search', () => {
    expect(typeOf(unnamed('a', 'WebFetch'))).toBe('tool-WebFetch')
    expect(typeOf(unnamed('b', 'WebSearch'))).toBe('tool-WebSearch')
    const named = (id: string, toolName: string) =>
      base({ id, kind: 'mcp_tool_call', toolCall: { title: 'Called a tool', summary: '', details: [], status: 'complete', toolName } })
    expect(typeOf(named('c', 'WebFetch'))).toBe('tool-WebFetch')
    expect(typeOf(named('d', 'WebSearch'))).toBe('tool-WebSearch')
  })

  it('keeps a built-in tool\'s own name on a row without a server', () => {
    const named = (id: string, toolName: string) =>
      base({ id, kind: 'mcp_tool_call', toolCall: { title: toolName, summary: toolName, details: [], status: 'complete', toolName } })
    expect(typeOf(named('a', 'TaskOutput'))).toBe('tool-TaskOutput')
    expect(typeOf(named('b', 'TaskStop'))).toBe('tool-TaskStop')
    expect(typeOf(named('c', 'ListMcpResourcesTool'))).toBe('tool-ListMcpResourcesTool')
    // A name that is not a built-in stays a plain MCP row.
    expect(typeOf(named('d', 'FancyThing'))).toBe('tool-mcp__custom__fancything')
  })

  it('shows no arguments for a call that sent none, rather than its own name as a summary', () => {
    const inputOf = (message: ChatMessage) => partOf(mousseToUIMessages([message])[0]!).input
    const named = (id: string, toolName: string, summary = toolName) =>
      base({ id, kind: 'mcp_tool_call', toolCall: { title: toolName, summary, details: [], status: 'complete', toolName } })
    // Antigravity's and Claude's spelling of a Mousse tool, and another server's tool.
    expect(inputOf(named('a', 'mcp_mousse_web_search'))).toEqual({})
    expect(inputOf(named('b', 'mcp__mousse__web_fetch'))).toEqual({})
    expect(inputOf(named('c', 'mcp__github__list_issues'))).toEqual({})
    // A summary that says something else stays.
    expect(inputOf(named('d', 'mcp__github__list_issues', 'Listed open issues'))).toEqual({ summary: 'Listed open issues' })
    // A call named only by its title keeps it: renderers read the tool from it.
    expect(inputOf(unnamed('e', 'secret_request'))).toMatchObject({ summary: 'secret_request' })
  })

  it('gives a file card named from a title the file its arguments name their own way', () => {
    const item = (input: Record<string, unknown>) => ({ ...activityBase, id: 'i', callId: 'i', toolName: 'Reading src/app.ts', kind: 'generic', input } as AgentActivityItem)
    const inputOf = (message: ChatMessage) => partOf(mousseToUIMessages([message])[0]!).input as Record<string, unknown>
    expect(inputOf(unnamed('a', 'Reading src/app.ts', { activity: item({ absolute_path: '/w/src/app.ts' }) })).file_path).toBe('/w/src/app.ts')
    expect(inputOf(unnamed('b', 'Reading src/app.ts', { activity: item({ offset: 10 }) })).file_path).toBe('src/app.ts')
    expect(inputOf(unnamed('c', 'Reading src/app.ts', { activity: item({ path: 'lib/x.ts' }) })).file_path).toBeUndefined()
  })

  it('takes the name an older row kept only on its item', () => {
    const item = { ...activityBase, id: 'i', callId: 'i', toolName: 'mcp__mousse__profiler_overview', kind: 'generic', server: 'mousse', output: '{}' } as AgentActivityItem
    expect(typeOf(unnamed('i', 'Called a tool', { activity: item }))).toBe('tool-mcp__mousse__profiler_overview')
  })
})

describe('the tool search row', () => {
  const meta = toolRegistry['tool-ToolSearch']!
  const part = (state: string, query = 'select:Read,mcp__mousse__thread_list') => ({ type: 'tool-ToolSearch', state, input: { query } })

  it('says what it does, names the tools it loads, and keeps the full query for the tooltip', () => {
    expect(meta.title(part('input-available'))).toBe('Loading tools')
    expect(meta.title(part('output-available'))).toBe('Loaded tools')
    expect(meta.title(part('output-error'))).toBe("Couldn't load tools")
    expect(meta.subtitle!(part('output-available'))).toBe('Read, thread_list')
    expect(meta.detailTitle!(part('output-available'))).toBe('select:Read,mcp__mousse__thread_list')
    expect(meta.subtitle!(part('output-available', 'slack send'))).toBe('slack send')
  })
})

describe('failures the agent got past', () => {
  const readCall = (id: string, status: 'done' | 'failed' | 'running') =>
    row(id, { ...activityBase, status, id, callId: id, toolName: 'Read', kind: 'generic' } as unknown as AgentActivityItem)
  const prompt = (id: string) => base({ id, role: 'user', content: 'Go' })
  const reply = (id: string, content: string) => base({ id, role: 'assistant', content })
  const failedParts = (out: UIMessage[]) =>
    out.flatMap((message) => message.parts as unknown as Array<Record<string, any>>).filter((part) => part.state === 'output-error')

  it('marks a failure recovered when a later call succeeds or a reply follows', () => {
    const out = mousseToUIMessages([prompt('u1'), readCall('a', 'failed'), readCall('b', 'done'), prompt('u2'), readCall('c', 'failed'), reply('r', 'Done.')])
    expect(failedParts(out).map((part) => part.failureRecovered)).toEqual([true, true])
  })

  it('marks it recovered while the turn still runs, and when the turn ended normally', () => {
    expect(failedParts(mousseToUIMessages([prompt('u1'), readCall('a', 'failed')]))[0]!.failureRecovered).toBe(true)
    expect(failedParts(mousseToUIMessages([prompt('u1'), readCall('a', 'failed'), prompt('u2')]))[0]!.failureRecovered).toBe(true)
  })

  it('leaves a failure that ended the turn on an error, or a cut-off turn, loud', () => {
    const error = base({ id: 'e', role: 'system', content: 'failed', error: { code: 'orchestrator_turn_failed', message: 'failed' } })
    const ended = mousseToUIMessages([prompt('u1'), reply('r', 'Running it.'), readCall('a', 'failed'), error])
    expect(failedParts(ended)[0]!.failureRecovered).toBeUndefined()
    const stopped = base({ id: 's', role: 'system', content: 'Stopped', turnEnd: { cause: 'user' } as ChatMessage['turnEnd'] })
    expect(failedParts(mousseToUIMessages([prompt('u1'), readCall('a', 'failed'), stopped]))[0]!.failureRecovered).toBeUndefined()
  })

  it('does not count a call that ended with `success: false` as getting past a failure: it failed too', () => {
    const call = (id: string, state: string, output?: unknown) =>
      ({ id, role: 'assistant', parts: [{ type: 'tool-Bash', toolCallId: id, state, input: { command: 'npm test' }, ...(output ? { output } : {}) }] }) as unknown as UIMessage
    const messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Go' }] } as unknown as UIMessage,
      call('a', 'output-error'),
      call('b', 'output-available', { success: false }),
      { id: 'e', role: 'assistant', parts: [{ type: 'error', errorText: 'failed' }] } as unknown as UIMessage,
    ]
    const parts = markRecoveredFailures(messages).flatMap((message) => message.parts as unknown as Array<Record<string, any>>)
    expect(parts.filter((part) => part.type === 'tool-Bash').map((part) => part.failureRecovered)).toEqual([undefined, undefined])
  })

  it('does not count a thought after the failure as getting past it', () => {
    const thought = base({ id: 't', role: 'system', kind: 'thinking', content: '', thinking: { content: 'Hmm', status: 'complete' } as ChatMessage['thinking'] })
    const error = base({ id: 'e', role: 'system', content: 'failed', error: { code: 'x', message: 'failed' } })
    expect(failedParts(mousseToUIMessages([prompt('u1'), readCall('a', 'failed'), thought, error]))[0]!.failureRecovered).toBeUndefined()
  })
})
