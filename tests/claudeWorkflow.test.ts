/**
 * What Claude Code's `Workflow` call tells Mousse: the script's `meta` literal, where the launched run writes, and an
 * agent's log as the rows its page draws. Shapes are hand-authored from a real run of Claude Code 2.1.348 (its result
 * object, its result text and an agent's session lines); they prove Mousse's reading, not the program.
 */
import { describe, expect, it } from 'vitest'
import { claudeWorkflowLaunch, claudeWorkflowMeta } from '../src/mms/harness/vendors/claude/claudeWorkflow'
import { claudeActivityComplete, claudeActivityStart, claudeCallContext } from '../src/mms/harness/vendors/claude/claudeActivity'
import { workflowAgentLog, workflowAgentTask } from '../src/mms/harness/vendors/claude/workflowAgentLog'

const SCRIPT = `export const meta = {
  name: 'test-purge-audit',
  description: 'Haiku swarm: sort every test into keep or delete {with a rubric}',
  phases: [{ title: 'Audit', detail: 'one agent per batch' }, { title: "Verify", detail: 'check { each } claim' }],
}
const batches = args.map((batch) => ({ name: 'not a phase', title: 'not a phase' }))
`

describe('a workflow script\'s meta', () => {
  it.each([
    ['a literal with nested objects and braces in strings', SCRIPT, { name: 'test-purge-audit', description: 'Haiku swarm: sort every test into keep or delete {with a rubric}', phases: ['Audit', 'Verify'] }],
    ['a meta with no phases', "export const meta = { name: 'one' }", { name: 'one' }],
    ['no meta at all', 'await agent("x")', {}],
    ['a meta that is not a literal', 'export const meta = build()', {}],
    ['not a string', 42, {}]
  ])('%s', (_name, script, expected) => {
    expect(claudeWorkflowMeta(script)).toEqual(expected)
  })
})

const LAUNCH_TEXT = `Workflow launched in background. Task ID: wc23as3g8
Summary: Haiku swarm: sort every Mousse test into keep or delete
Transcript dir: /home/u/.claude/projects/-p/10ac8ccf/subagents/workflows/wf_15b82f23-4a9
Script file: /home/u/.claude/projects/-p/10ac8ccf/workflows/scripts/x.js
Run ID: wf_15b82f23-4a9

You will be notified when it completes.`

describe('a launched workflow\'s result', () => {
  it('reads the result object first', () => {
    expect(claudeWorkflowLaunch({
      status: 'async_launched', taskId: 'wc23as3g8', taskType: 'local_workflow', workflowName: 'test-purge-audit-full', runId: 'wf_15b82f23-4a9',
      summary: 'Haiku swarm', transcriptDir: '/r/subagents/workflows/wf_15b82f23-4a9'
    }, LAUNCH_TEXT)).toEqual({ runId: 'wf_15b82f23-4a9', taskId: 'wc23as3g8', dir: '/r/subagents/workflows/wf_15b82f23-4a9', name: 'test-purge-audit-full', description: 'Haiku swarm' })
  })

  it('falls back to the result text', () => {
    expect(claudeWorkflowLaunch(undefined, LAUNCH_TEXT)).toEqual({
      runId: 'wf_15b82f23-4a9',
      taskId: 'wc23as3g8',
      dir: '/home/u/.claude/projects/-p/10ac8ccf/subagents/workflows/wf_15b82f23-4a9',
      description: 'Haiku swarm: sort every Mousse test into keep or delete'
    })
  })
})

describe('the Workflow call\'s row', () => {
  it('is a workflow from its arguments, and stays open for the run once the launch names where it writes', () => {
    expect(claudeActivityStart('Workflow', { script: SCRIPT }, true)).toEqual({ kind: 'agent_workflow', name: 'test-purge-audit', description: 'Haiku swarm: sort every test into keep or delete {with a rubric}', phases: ['Audit', 'Verify'] })
    expect(claudeActivityStart('Workflow', undefined, true)).toEqual({ kind: 'agent_workflow' })
    const context = claudeCallContext('Workflow', { script: SCRIPT }, true)
    const launched = claudeActivityComplete(context, { status: 'async_launched', taskId: 'w1', runId: 'wf_a', transcriptDir: '/r/subagents/workflows/wf_a' }, LAUNCH_TEXT, false)
    expect(launched).toMatchObject({ handedOff: true, activity: { kind: 'agent_workflow', workflowRunId: 'wf_a', nativeId: 'w1', dir: '/r/subagents/workflows/wf_a' } })
  })

  it('fails without staying open when the launch fails', () => {
    const context = claudeCallContext('Workflow', { script: SCRIPT }, true)
    expect(claudeActivityComplete(context, undefined, 'Workflow script file not found', true)).toMatchObject({ handedOff: false, activity: { kind: 'agent_workflow', status: 'failed' } })
  })
})

const at = (seconds: number) => `2026-12-16T10:00:${String(seconds).padStart(2, '0')}.000Z`
const logLine = (value: Record<string, unknown>) => JSON.stringify(value)

describe('a workflow agent\'s log', () => {
  const header = '[Workflow harness — computed task] The task text below was computed at runtime by a workflow script. The computed task text follows:\n  Audit tests/a.test.ts.\n  \n  Read every file.'
  const lines = [
    logLine({ type: 'user', timestamp: at(0), message: { role: 'user', content: header } }),
    logLine({ type: 'attachment', timestamp: at(0), attachment: {} }),
    logLine({ type: 'assistant', timestamp: at(1), message: { role: 'assistant', model: 'claude-haiku', content: [{ type: 'tool_use', id: 'toolu_r1', name: 'Read', input: { file_path: '/p/tests/a.test.ts' } }] } }),
    logLine({ type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r1', content: 'file text' }] } }),
    logLine({ type: 'assistant', timestamp: at(3), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_g1', name: 'Grep', input: { pattern: 'toBe' } }] } }),
    'not json'
  ]

  it('drops the runtime\'s frame from the task and unindents it', () => {
    expect(workflowAgentTask(header)).toBe('Audit tests/a.test.ts.\n\nRead every file.')
  })

  it('is a root row and its calls under it: a finished call done, the latest one still running', () => {
    const log = workflowAgentLog(lines.join('\n'), 'wfagent-a1')
    expect(log.task).toBe('Audit tests/a.test.ts.\n\nRead every file.')
    expect(log.model).toBe('claude-haiku')
    expect(log.open).toBe(true)
    expect(log.rows.map((row) => [row.id, row.activity?.kind, row.activity?.status, row.activity?.parentId])).toEqual([
      ['wfagent-a1', 'subagent', 'running', undefined],
      ['wfagent-a1-toolu_r1', 'generic', 'done', 'wfagent-a1'],
      ['wfagent-a1-toolu_g1', 'search', 'running', 'wfagent-a1']
    ])
    expect(log.rows[1]?.toolCall?.input).toEqual({ file_path: '/p/tests/a.test.ts' })
  })

  it('reports its structured output once it ends', () => {
    const ended = [
      ...lines.slice(0, 4),
      logLine({ type: 'assistant', timestamp: at(4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'StructuredOutput', input: { verdict: 'keep' } }] } }),
      logLine({ type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'ok' }] } })
    ]
    const log = workflowAgentLog(ended.join('\n'), 'wfagent-a1')
    expect(log.open).toBe(false)
    expect(log.report).toContain('"verdict": "keep"')
    expect(log.rows.map((row) => row.toolCall?.toolName)).toEqual(['Agent', 'Read'])
  })
})
