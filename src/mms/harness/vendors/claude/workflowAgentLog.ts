import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { capRecord, type AgentActivityItem } from '../../../../shared/agentActivity'
import type { AgentWorkflowAgentLog as WorkflowAgentLog } from '../../../../shared/agentWorkflow'
import type { ChatMessage } from '../../../../shared/types'
import { isWorkflowRunDir } from '../../../run/agentWorkflowRuns'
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
const NOTE_CHARS = 4000
/** The most notes a log returns: its latest. */
const NOTES_KEPT = 200

const clipped = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text)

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

/**
 * Reads an agent's log file: at most its last `WORKFLOW_AGENT_LOG_BYTES`, read from the end without loading the rest.
 * Null when the run's folder is not on this computer (a thread on another computer), or is a link that leads somewhere
 * that is not a run's folder. A log not written yet, or one that is not a plain file, reads as empty.
 */
export async function readWorkflowAgentLogFile(path: string, rootId: string): Promise<WorkflowAgentLog | null> {
  let dir: string
  try {
    dir = await realpath(dirname(path))
  } catch {
    return null
  }
  if (!isWorkflowRunDir(dir)) return null
  return await readLogTail(join(dir, basename(path)), rootId)
}

/** A runtime's id of a background agent, as its task output file and its transcript name it. */
const NATIVE_AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/

/**
 * Reads a background native subagent's transcript through its task output file (`…/tasks/<agent id>.output`), which
 * Claude Code links to the transcript it writes as the agent works (`…/subagents/agent-<agent id>.jsonl`). Null for a
 * path or id that cannot name one, a link that leads anywhere else, or a file that is not on this computer.
 */
export async function readNativeAgentLogFile(outputFile: unknown, agentId: unknown, rootId: string): Promise<WorkflowAgentLog | null> {
  if (typeof outputFile !== 'string' || !outputFile || outputFile.includes('\0') || typeof agentId !== 'string' || !NATIVE_AGENT_ID.test(agentId)) return null
  const parts = outputFile.split(/[\\/]+/)
  if (parts.includes('..') || parts.at(-1) !== `${agentId}.output` || parts.at(-2) !== 'tasks') return null
  let target: string
  try {
    target = await realpath(outputFile)
  } catch {
    return null
  }
  if (basename(target) !== `agent-${agentId}.jsonl` || basename(dirname(target)) !== 'subagents') return null
  return await readLogTail(target, rootId)
}

/** The last read of each log, kept while the file is unchanged: an open page reads it again every moment. */
const lastReads = new Map<string, { mtimeMs: number; size: number; log: WorkflowAgentLog }>()
const LAST_READS_KEPT = 16

async function readLogTail(file: string, rootId: string): Promise<WorkflowAgentLog> {
  const empty = (): WorkflowAgentLog => ({ ...workflowAgentLog('', rootId), updatedAt: null })
  let handle: FileHandle | undefined
  try {
    const info = await lstat(file)
    if (!info.isFile()) return empty()
    const key = `${file}\n${rootId}`
    const kept = lastReads.get(key)
    if (kept && kept.mtimeMs === info.mtimeMs && kept.size === info.size) return kept.log
    handle = await open(file, 'r')
    const size = (await handle.stat()).size
    const length = Math.min(size, WORKFLOW_AGENT_LOG_BYTES)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, size - length)
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    // Read from inside the log: its first line is cut, so it is left out.
    if (size > length) text = text.slice(text.indexOf('\n') + 1)
    const log = { ...workflowAgentLog(text, rootId), updatedAt: info.mtime.toISOString() }
    lastReads.delete(key)
    lastReads.set(key, { mtimeMs: info.mtimeMs, size: info.size, log })
    for (const old of lastReads.keys()) {
      if (lastReads.size <= LAST_READS_KEPT) break
      lastReads.delete(old)
    }
    return log
  } catch {
    // Not written yet, or gone: an empty log.
    return empty()
  } finally {
    await handle?.close().catch(() => undefined)
  }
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
  const notes: NonNullable<WorkflowAgentLog['notes']> = []
  let lastCall: string | null = null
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
        // The result's own outcome (an interrupted command stays interrupted), else failed or done.
        const status = completion.activity?.status ?? (isError ? 'failed' : 'done')
        const activity = { ...row.activity, ...(completion.activity ?? {}), status, endedAt: at } as AgentActivityItem
        rows.set(callId, { ...row, toolCall: { ...row.toolCall!, status: 'complete' }, activity })
      }
      continue
    }
    if (line.type !== 'assistant' || !Array.isArray(content)) continue
    if (typeof message.model === 'string' && message.model && !message.model.startsWith('<')) model = message.model
    for (const raw of content) {
      const block = record(raw)
      if (!block) continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        lastWords = block.text.trim()
        notes.push({ text: clipped(lastWords, NOTE_CHARS), at, after: lastCall })
      }
      if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue
      const name = block.name
      const input = record(block.input)
      if (name === 'StructuredOutput') {
        // The agent's answer to the script: its report, not a call to show.
        structured = '```json\n' + JSON.stringify(input ?? {}, null, 2) + '\n```'
        // What it wrote before this answer is not the answer.
        lastCall = `${rootId}-${block.id}`
        continue
      }
      const start = claudeActivityStart(name, input, true) ?? { kind: 'generic' as const }
      contexts.set(block.id, claudeCallContext(name, input, true))
      const kept = input ? capRecord(input) : undefined
      lastCall = `${rootId}-${block.id}`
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
  // What it wrote after its last call, once it has ended, is its report.
  const final = notes.at(-1)
  if (final && final.after === lastCall && !open) final.last = true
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
    notes: notes.slice(-NOTES_KEPT),
    open,
    model
  }
}
