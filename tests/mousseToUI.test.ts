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
import { formatSearchRowLabels, searchResultCount } from '../src/renderer/chat/components/agent-elements/utils/format-tool'
import { mousseToUIMessages } from '../src/renderer/chat/adapters/mousseToUI'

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

  it('shows images sent without words as the images alone, never the text the agent reads for them', () => {
    const images = [{ name: 'chart.png', mimeType: 'image/png', data: 'aGk=' }]
    const kinds = (message: ChatMessage) => mousseToUIMessages([message]).flatMap((out) => out.parts.map((part) => part.type === 'text' ? part.text : part.type))
    expect(kinds(base({ role: 'user', content: '[Image attachment]', images }))).toEqual(['file'])
    // A steered copy, and a copy with a file after it.
    expect(kinds(base({ role: 'user', content: '[Image attachment]', images, steered: true }))).toEqual(['file'])
    expect(kinds(base({ role: 'user', content: '[Image attachment]\n\n[Attached files: notes.txt]', images })).filter((kind) => kind.includes('Image'))).toEqual([])
    // Words of the person's own stay, and so does the same text in a message without images.
    expect(kinds(base({ role: 'user', content: 'What is [Image attachment]?', images }))).toEqual(['What is [Image attachment]?', 'file'])
    expect(kinds(base({ role: 'user', content: '[Image attachment]' }))).toEqual(['[Image attachment]'])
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
})

it('shows the short words of a line written for the agent, and nothing of one without', () => {
  const line = { content: 'Update on pull request #45. Quoted from GitHub: …', noticeLine: 'Pull request #45: jonas commented' }
  const [shown] = mousseToUIMessages([base(line)])
  expect(shown).toMatchObject({ role: 'assistant', metadata: { notice: true }, parts: [{ type: 'text', text: line.noticeLine }] })
  expect(mousseToUIMessages([base({ content: line.content })])[0]?.role ?? 'system').toBe('system')
})

describe('durable applet presentation', () => {
  const reference = { appletId: 'chart', revisionId: 'rev1', sourceHash: 'hash', title: 'Costs', description: 'A comparison' }
  const presentationParts: ChatMessage['presentationParts'] = [{ type: 'text', text: 'Before' }, { type: 'applet', reference }, { type: 'text', text: 'After' }]
  it.each([{ streaming: true }, { incomplete: true }, { role: 'user' as const }, { role: 'system' as const }])('keeps unpublished or nonassistant references inert: %j', flags => {
    const out = mousseToUIMessages([base({ role: 'assistant', content: '<html>example</html>', presentationParts, ...flags })])
    expect(out.flatMap(message => message.parts).some(part => part.type === 'data-applet')).toBe(false)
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
  it('moves the `Exit code N` line a runtime puts before a failed command\'s output to the exit code', () => {
    const failed = row('c1', { ...activityBase, status: 'failed', id: 'c1', callId: 'x', toolName: 'bash', kind: 'command', command: 'npm test', output: 'Exit code 1\n FAIL tests/a.test.ts\n' })
    expect(partOf(mousseToUIMessages([failed])[0]!).output).toMatchObject({ stdout: ' FAIL tests/a.test.ts\n', exitCode: 1 })
    const own = row('c2', { ...activityBase, id: 'c2', callId: 'y', toolName: 'bash', kind: 'command', command: 'cat log', output: 'Exit code 3\n', exitCode: 0 })
    expect(partOf(mousseToUIMessages([own])[0]!).output).toMatchObject({ stdout: 'Exit code 3\n', exitCode: 0 })
  })

  it('treats an unknown kind as generic and never throws', () => {
    const future = row(
      'x',
      { ...activityBase, id: 'x', callId: 'x', toolName: 'hologram', kind: 'hologram', beam: 1 } as unknown as AgentActivityItem,
      { toolCall: { title: 'hologram', summary: 'hologram', details: [], status: 'complete', toolName: 'hologram' } }
    )
    expect(partOf(mousseToUIMessages([future])[0]!)).toMatchObject({ type: 'tool-mcp__custom__hologram', state: 'output-available' })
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

  it.each([
    ['mcp_mousse_0123456789ab_thread_send', 'tool-mcp__mousse__thread_send'],
    ['mcp_mousse_abcdef012345_secret_request', 'tool-mcp__mousse__secret_request'],
    ['mcp_mousse-relay_abcdef012345_docs__search', 'tool-mcp__mousse-relay__docs__search']
  ])('keeps the tool identity of %s in chat', (name, type) => {
    const messages = replay([event('start', 'call', name, { toolName: name, details: [`Server: ${name.split('_').slice(1, 3).join('_')}`] })])
    expect(partOf(mousseToUIMessages(messages)[0]!)).toMatchObject({ type })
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

  it('takes the name an older row kept only on its item', () => {
    const item = { ...activityBase, id: 'i', callId: 'i', toolName: 'mcp__mousse__profiler_overview', kind: 'generic', server: 'mousse', output: '{}' } as AgentActivityItem
    expect(typeOf(unnamed('i', 'Called a tool', { activity: item }))).toBe('tool-mcp__mousse__profiler_overview')
  })
})
