/**
 * What Claude Code's `Workflow` call tells Mousse: the script's `meta` literal, where the launched run writes, and an
 * agent's log as the rows its page draws. Shapes are hand-authored from a real run of Claude Code 2.1.348 (its result
 * object, its result text and an agent's session lines); they prove Mousse's reading, not the program.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeWorkflowLaunch, claudeWorkflowMeta } from '../src/mms/harness/vendors/claude/claudeWorkflow'
import { claudeActivityComplete, claudeActivityStart, claudeCallContext } from '../src/mms/harness/vendors/claude/claudeActivity'
import { readNativeAgentLogFile, readWorkflowAgentLogFile, WORKFLOW_AGENT_LOG_BYTES, workflowAgentLog, workflowAgentTask } from '../src/mms/harness/vendors/claude/workflowAgentLog'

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
    [
      'commented-out properties and phases',
      "export const meta = {\n  // name: 'old',\n  name: 'real', /* description: 'old' */\n  phases: [/* { title: 'Gone' }, */ { title: 'Kept' }, // { title: 'Also gone' }\n  ],\n}",
      { name: 'real', phases: ['Kept'] }
    ],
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

const header = '[Workflow harness — computed task] The task text below was computed at runtime by a workflow script. The computed task text follows:\n  Audit tests/a.test.ts.\n  \n  Read every file.'
const lines = [
  logLine({ type: 'user', timestamp: at(0), message: { role: 'user', content: header } }),
  logLine({ type: 'attachment', timestamp: at(0), attachment: {} }),
  logLine({ type: 'assistant', timestamp: at(1), message: { role: 'assistant', model: 'claude-haiku', content: [{ type: 'tool_use', id: 'toolu_r1', name: 'Read', input: { file_path: '/p/tests/a.test.ts' } }] } }),
  logLine({ type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r1', content: 'file text' }] } }),
  logLine({ type: 'assistant', timestamp: at(3), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_g1', name: 'Grep', input: { pattern: 'toBe' } }] } }),
  'not json'
]

describe('a workflow agent\'s log', () => {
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

  it('keeps a command the agent\'s run interrupted as interrupted, not done', () => {
    const interrupted = [
      lines[0],
      logLine({ type: 'assistant', timestamp: at(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_b1', name: 'Bash', input: { command: 'npx vitest run' } }] } }),
      logLine({ type: 'user', timestamp: at(9), toolUseResult: { stdout: '', stderr: '', interrupted: true }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b1', content: 'Interrupted' }] } })
    ]
    expect(workflowAgentLog(interrupted.join('\n'), 'wfagent-a1').rows[1]?.activity?.status).toBe('interrupted')
  })

  it('keeps what it wrote between its calls, each after the call it followed', () => {
    const said = (seconds: number, text: string) => logLine({ type: 'assistant', timestamp: at(seconds), message: { role: 'assistant', content: [{ type: 'text', text }] } })
    const log = workflowAgentLog([lines[0], said(0, 'Starting with the store.'), lines[2], lines[3], said(2, 'The store is fine; the feed next.'), lines[4]].join('\n'), 'wfagent-a1')
    expect(log.notes?.map((note) => [note.after, note.text])).toEqual([
      [null, 'Starting with the store.'],
      ['wfagent-a1-toolu_r1', 'The store is fine; the feed next.']
    ])
    expect(log.notes?.some((note) => note.last)).toBe(false)
    // What it writes after its last call, once that call is answered, is its report: marked so it shows once.
    const ended = workflowAgentLog([lines[0], said(0, 'Starting with the store.'), lines[2], lines[3], said(3, 'Done: keep it.')].join('\n'), 'wfagent-a1')
    expect(ended.notes?.map((note) => [note.text, note.last ?? false])).toEqual([['Starting with the store.', false], ['Done: keep it.', true]])
    expect(ended.report).toBe('Done: keep it.')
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

describe('reading an agent\'s log file', () => {
  let root: string | undefined
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    root = undefined
  })
  const runFolder = () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-workflow-log-'))
    const dir = join(root, 'projects', 'p', 's', 'subagents', 'workflows', 'wf_log-1')
    mkdirSync(dir, { recursive: true })
    return dir
  }

  it('reads only the end of a log longer than it keeps, from its first whole line', async () => {
    const dir = runFolder()
    const filler = logLine({ type: 'attachment', timestamp: at(0), attachment: { text: 'x'.repeat(1000) } })
    const big = [lines[0], ...Array.from({ length: Math.ceil(WORKFLOW_AGENT_LOG_BYTES / filler.length) + 10 }, () => filler), lines[2], lines[3]].join('\n')
    writeFileSync(join(dir, 'agent-a1.jsonl'), big)
    const log = await readWorkflowAgentLogFile(join(dir, 'agent-a1.jsonl'), 'wfagent-a1')
    // The task line at the start is past what is kept; the call near the end is read.
    expect(log?.task).toBeNull()
    expect(log?.rows.map((row) => row.toolCall?.toolName)).toEqual(['Agent', 'Read'])
  })

  it('says a run whose folder is not on this computer has no log here, and reads a log not written yet as empty', async () => {
    const dir = runFolder()
    expect(await readWorkflowAgentLogFile(join(dir, '..', 'wf_elsewhere', 'agent-a1.jsonl'), 'wfagent-a1')).toBeNull()
    expect(await readWorkflowAgentLogFile(join(dir, 'agent-a1.jsonl'), 'wfagent-a1')).toMatchObject({ rows: [{ id: 'wfagent-a1' }], updatedAt: null })
  })

  it('does not follow a run folder that is a link to a folder that is not a run\'s', async () => {
    const dir = runFolder()
    const other = join(root!, 'secrets')
    mkdirSync(other)
    writeFileSync(join(other, 'agent-a1.jsonl'), lines.join('\n'))
    const linked = join(dir, '..', 'wf_linked')
    symlinkSync(other, linked)
    expect(await readWorkflowAgentLogFile(join(linked, 'agent-a1.jsonl'), 'wfagent-a1')).toBeNull()
  })
})

describe('reading a background native agent\'s transcript through its task output file', () => {
  let root: string | undefined
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    root = undefined
  })
  // As Claude Code 2.1.353 lays them out: `<tmp>/claude-<uid>/<project>/<session>/tasks/<id>.output`, a link to
  // `<config>/projects/<project>/<session>/subagents/agent-<id>.jsonl`.
  const session = (id = 'a966c48dd26cf017c') => {
    root = mkdtempSync(join(tmpdir(), 'mousse-native-log-'))
    const subagents = join(root, 'config', 'projects', '-p', 's1', 'subagents')
    const tasks = join(root, 'tmp', 'claude-1000', '-p', 's1', 'tasks')
    mkdirSync(subagents, { recursive: true })
    mkdirSync(tasks, { recursive: true })
    const transcript = join(subagents, `agent-${id}.jsonl`)
    writeFileSync(transcript, lines.join('\n'))
    const output = join(tasks, `${id}.output`)
    symlinkSync(transcript, output)
    return { output, tasks, subagents }
  }

  it('reads its calls under the call that started it', async () => {
    const { output } = session()
    const log = await readNativeAgentLogFile(output, 'a966c48dd26cf017c', 'toolu_agent1')
    expect(log?.rows.map((row) => [row.id, row.activity?.parentId])).toEqual([
      ['toolu_agent1', undefined],
      ['toolu_agent1-toolu_r1', 'toolu_agent1'],
      ['toolu_agent1-toolu_g1', 'toolu_agent1']
    ])
    expect(log?.updatedAt).toEqual(expect.any(String))
  })

  it('reads nothing through a path or id that cannot name it', async () => {
    const { output, tasks, subagents } = session()
    const plain = join(tasks, 'a1.output')
    writeFileSync(plain, lines.join('\n'))
    const secrets = join(root!, 'secrets')
    mkdirSync(secrets)
    writeFileSync(join(secrets, 'agent-a2.jsonl'), lines.join('\n'))
    symlinkSync(join(secrets, 'agent-a2.jsonl'), join(tasks, 'a2.output'))
    symlinkSync(join(subagents, 'agent-a966c48dd26cf017c.jsonl'), join(tasks, 'a3.output'))
    const refused: Array<[string, unknown, unknown]> = [
      ['another agent\'s id', output, 'a1'],
      ['an id that is a path', output, '../a966c48dd26cf017c'],
      ['a plain file, not a link to a transcript', plain, 'a1'],
      ['a link to a file outside a session\'s subagents', join(tasks, 'a2.output'), 'a2'],
      ['a link to another agent\'s transcript', join(tasks, 'a3.output'), 'a3'],
      ['a path through ..', `${tasks}/../tasks/a966c48dd26cf017c.output`, 'a966c48dd26cf017c'],
      ['a file not in a tasks folder', join(subagents, 'agent-a966c48dd26cf017c.jsonl'), 'a966c48dd26cf017c'],
      ['a link not written yet', join(tasks, 'a4.output'), 'a4'],
      ['no path', undefined, 'a1']
    ]
    for (const [why, path, id] of refused) expect(await readNativeAgentLogFile(path, id, 'toolu_agent1'), why).toBeNull()
  })
})
