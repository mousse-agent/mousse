import { readFileSync, statSync } from 'node:fs'
import { capRecord, type AgentActivityItem } from '../../../../shared/agentActivity'
import type { AgentWorkflowAgentLog as WorkflowAgentLog } from '../../../../shared/agentWorkflow'
import type { ChatMessage } from '../../../../shared/types'
import { claudeActivityComplete, claudeActivityStart, claudeCallContext } from './claudeActivity'

/**
 * One workflow agent's log (`agent-<id>.jsonl`, in Claude Code's session format) as the rows a native subagent's page
 * draws: a root row standing for the agent, and each call it made under it, typed as the host's own calls are. The log
 * is the runtime's own file and is read loosely: a line that is not JSON or of a shape this reader does not know is
 * skipped.
 */


/** The most of a log that is read: its end, where the latest calls are. */
export const WORKFLOW_AGENT_LOG_BYTES = 4 * 1024 * 1024
const REPORT_CHARS = 8000
const TASK_CHARS = 8000

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const item = record(block)
      return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
    })
    .filter(Boolean)
    .join('\n')
}

/** The task without the runtime's header line, its lines unindented as the runtime indented them. */
export function workflowAgentTask(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (/^\[Workflow harness\b/.test(lines[0] ?? '')) lines.shift()
  const body = lines.every((line) => !line || line.startsWith('  ')) ? lines.map((line) => line.slice(2)) : lines
  const task = body.join('\n').trim()
  return task.length > TASK_CHARS ? `${task.slice(0, TASK_CHARS - 1)}…` : task
}

/** Reads an agent's log file: its end only, past `WORKFLOW_AGENT_LOG_BYTES`. */
export function readWorkflowAgentLogFile(path: string, rootId: string): WorkflowAgentLog {
  let text = ''
  let updatedAt: string | null = null
  try {
    const stat = statSync(path)
    updatedAt = stat.mtime.toISOString()
    const bytes = readFileSync(path)
    text = (bytes.length > WORKFLOW_AGENT_LOG_BYTES ? bytes.subarray(bytes.length - WORKFLOW_AGENT_LOG_BYTES) : bytes).toString('utf8')
  } catch {
    // Not written yet, or gone: an empty log.
  }
  return { ...workflowAgentLog(text, rootId), updatedAt }
}

/** The rows of a log's text. `rootId` names the root row (its calls' parent). */
export function workflowAgentLog(text: string, rootId: string): WorkflowAgentLog {
  const rows = new Map<string, ChatMessage>()
  const contexts = new Map<string, ReturnType<typeof claudeCallContext>>()
  let task: string | null = null
  let lastWords: string | null = null
  let structured: string | null = null
  let model: string | null = null
  let firstAt: string | null = null
  let lastAt: string | null = null
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    let line: Record<string, unknown> | undefined
    try {
      line = record(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!line) continue
    const at = typeof line.timestamp === 'string' ? line.timestamp : new Date(0).toISOString()
    const message = record(line.message)
    if (!message) continue
    firstAt ??= at
    lastAt = at
    const content = message.content
    if (line.type === 'user') {
      const blocks = Array.isArray(content) ? content.map(record).filter(Boolean) as Record<string, unknown>[] : []
      const results = blocks.filter((block) => block.type === 'tool_result')
      if (!results.length) {
        if (task === null) {
          const said = textOf(content)
          if (said.trim()) task = workflowAgentTask(said)
        }
        continue
      }
      for (const block of results) {
        const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined
        const row = callId ? rows.get(callId) : undefined
        if (!callId || !row?.activity) continue
        const resultText = typeof block.content === 'string' ? block.content : textOf(block.content)
        const isError = block.is_error === true
        const completion = claudeActivityComplete(contexts.get(callId)!, results.length === 1 ? line.toolUseResult : undefined, resultText, isError)
        const activity = { ...row.activity, ...(completion.activity ?? {}), status: isError ? 'failed' : 'done', endedAt: at } as AgentActivityItem
        rows.set(callId, { ...row, toolCall: { ...row.toolCall!, status: 'complete' }, activity })
      }
      continue
    }
    if (line.type !== 'assistant' || !Array.isArray(content)) continue
    if (typeof message.model === 'string' && message.model && !message.model.startsWith('<')) model = message.model
    for (const raw of content) {
      const block = record(raw)
      if (!block) continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) lastWords = block.text.trim()
      if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue
      const name = block.name
      const input = record(block.input)
      if (name === 'StructuredOutput') {
        // The agent's answer to the script: its report, not a call to show.
        structured = '```json\n' + JSON.stringify(input ?? {}, null, 2) + '\n```'
        continue
      }
      const start = claudeActivityStart(name, input, true) ?? { kind: 'generic' as const }
      contexts.set(block.id, claudeCallContext(name, input, true))
      const kept = input ? capRecord(input) : undefined
      rows.set(block.id, {
        id: `${rootId}-${block.id}`,
        role: 'assistant',
        kind: 'tool_call',
        content: '',
        timestamp: at,
        toolCall: { title: name, summary: '', details: [], toolName: name, status: 'processing', ...(kept ? { input: kept } : {}) },
        activity: { ...start, id: `${rootId}-${block.id}`, callId: block.id, parentId: rootId, toolName: name, status: 'running', startedAt: at } as AgentActivityItem
      })
    }
  }
  const calls = [...rows.values()]
  const open = calls.some((row) => row.activity?.status === 'running')
  const report = structured ?? lastWords
  const root: ChatMessage = {
    id: rootId,
    role: 'assistant',
    kind: 'tool_call',
    content: '',
    timestamp: firstAt ?? new Date(0).toISOString(),
    toolCall: { title: 'Agent', summary: '', details: [], toolName: 'Agent', status: open ? 'processing' : 'complete' },
    activity: {
      kind: 'subagent',
      id: rootId,
      callId: rootId,
      toolName: 'Agent',
      status: open ? 'running' : 'done',
      startedAt: firstAt ?? new Date(0).toISOString(),
      ...(lastAt && !open ? { endedAt: lastAt } : {}),
      ...(task ? { prompt: task } : {})
    } as AgentActivityItem
  }
  return {
    task,
    report: report ? (report.length > REPORT_CHARS ? `${report.slice(0, REPORT_CHARS - 1)}…` : report) : null,
    rows: [root, ...calls],
    open,
    model
  }
}
