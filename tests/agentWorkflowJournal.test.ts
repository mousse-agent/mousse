/**
 * A runtime workflow's journal (Claude Code's `journal.jsonl`), read as the run writes it. The inputs a reader meets:
 *
 * | Input                                          | Expected                                          |
 * | ---------------------------------------------- | ------------------------------------------------- |
 * | `launched`, `started`, `result`                | an agent runs, then is done                       |
 * | a `result` with `error`, or a failed status    | the agent failed                                  |
 * | a `result` with a stopped status               | the agent stopped                                 |
 * | a type this version does not know, whatever    | skipped: the agent stays as it was                |
 * |   its name says (`retry_after_error`)          |                                                   |
 * | a journal that cannot be read (a folder)       | nothing read, nothing thrown; read again later    |
 * | a line that is not JSON                        | skipped                                           |
 * | an agent id that cannot be a file name         | skipped                                           |
 * | a `result` for an agent never seen start       | listed by its id, done                            |
 * | `started` again after a result (a resume)      | runs again                                        |
 * | a line cut off at the end                      | read once the rest is written                     |
 * | a multi-byte label split across two appends    | read whole                                        |
 * | the journal replaced by a shorter one          | read again from the start                         |
 * | more agents than a row keeps                   | the earliest done ones are counted, not listed,   |
 * |                                                | and still counted in their phase                  |
 * | a phase name longer than a row keeps           | the script's and the journal's name still match   |
 * | a run found already going                      | its agents' times come from their files           |
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_WORKFLOW_AGENTS_KEPT, agentWorkflowCounts, agentWorkflowPhases } from '../src/shared/agentWorkflow'
import { AgentWorkflowRuns, isWorkflowRunDir, orphanedWorkflowProgress, workflowAgentLogPath, WorkflowJournal } from '../src/mms/run/agentWorkflowRuns'
import { claudeWorkflowMeta } from '../src/mms/harness/vendors/claude/claudeWorkflow'

const T1 = '2026-12-16T10:00:00.000Z'
const T2 = '2026-12-16T10:00:05.000Z'

let root: string | undefined
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

function runDir(): string {
  root = mkdtempSync(join(tmpdir(), 'mousse-workflow-journal-'))
  const dir = join(root, 'projects', 'p', 'session', 'subagents', 'workflows', 'wf_test-1')
  mkdirSync(dir, { recursive: true })
  return dir
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const started = (agentId: string, label = agentId, phase = 'Audit') => line({ type: 'started', key: `v2:${agentId}`, agentId, label, phase })
const result = (agentId: string, extra: Record<string, unknown> = {}) => line({ type: 'result', key: `v2:${agentId}`, agentId, result: { ok: true }, ...extra })

function journalOf(dir: string, text: string): WorkflowJournal {
  writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }))
  const journal = new WorkflowJournal(dir)
  journal.read(T1)
  appendFileSync(join(dir, 'journal.jsonl'), text)
  journal.read(T2)
  return journal
}

const states = (journal: WorkflowJournal) => Object.fromEntries(journal.progress('running', 1).agents.map((agent) => [agent.id, agent.state]))

describe('a workflow journal, read as it grows', () => {
  it.each([
    ['an agent that starts and ends is done', started('a1') + result('a1'), { a1: 'done' }],
    ['a result with an error failed', started('a1') + result('a1', { error: 'moved' }), { a1: 'failed' }],
    ['a result with a failed status failed', started('a1') + result('a1', { status: 'failed' }), { a1: 'failed' }],
    ['a result with a stopped status stopped', started('a1') + result('a1', { status: 'cancelled' }), { a1: 'stopped' }],
    ['a type this version does not know is skipped', started('a1') + line({ type: 'heartbeat', agentId: 'a1' }), { a1: 'running' }],
    ['a type whose name says error is still skipped', started('a1') + line({ type: 'retry_after_error', agentId: 'a1' }), { a1: 'running' }],
    ['a type whose name says stop is still skipped', started('a1') + line({ type: 'skip_cache', agentId: 'a1' }), { a1: 'running' }],
    ['a line that is not JSON is skipped', started('a1') + 'not json\n' + result('a1'), { a1: 'done' }],
    ['an agent id that cannot be a file name is skipped', started('../x') + started('a1'), { a1: 'running' }],
    ['a result for an agent never seen start is listed', result('a9'), { a9: 'done' }],
    ['started again after its result, it runs again', started('a1') + result('a1') + started('a1'), { a1: 'running' }]
  ])('%s', (_name, text, expected) => {
    expect(states(journalOf(runDir(), text))).toEqual(expected)
  })

  it('keeps the label and phase, and stamps a start and an end it saw', () => {
    const dir = runDir()
    const journal = journalOf(dir, started('a1', 'chat-store', 'Audit'))
    appendFileSync(join(dir, 'journal.jsonl'), result('a1'))
    journal.read('2026-12-16T10:00:09.000Z')
    expect(journal.progress('running', 2).agents).toEqual([
      { id: 'a1', label: 'chat-store', phase: 'Audit', state: 'done', startedAt: T2, endedAt: '2026-12-16T10:00:09.000Z' }
    ])
  })

  it('reads a line cut off at the end once the rest of it is written, and a label split inside a character', () => {
    const dir = runDir()
    const path = join(dir, 'journal.jsonl')
    writeFileSync(path, line({ type: 'launched' }))
    const journal = new WorkflowJournal(dir)
    journal.read(T1)
    const whole = Buffer.from(started('a1', 'café ☕ area'))
    const cut = whole.indexOf(Buffer.from('☕')) + 1
    appendFileSync(path, whole.subarray(0, cut))
    expect(journal.read(T2)).toBe(false)
    expect(journal.progress('running', 1).agents).toEqual([])
    appendFileSync(path, whole.subarray(cut))
    expect(journal.read(T2)).toBe(true)
    expect(journal.progress('running', 2).agents[0]).toMatchObject({ id: 'a1', label: 'café ☕ area', state: 'running' })
  })

  it('reads nothing and throws nothing from a journal that cannot be read, and reads it once it can', () => {
    const dir = runDir()
    mkdirSync(join(dir, 'journal.jsonl'))
    const journal = new WorkflowJournal(dir)
    expect(journal.read(T1)).toBe(false)
    rmSync(join(dir, 'journal.jsonl'), { recursive: true })
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }) + started('a1'))
    expect(journal.read(T2)).toBe(true)
    expect(states(journal)).toEqual({ a1: 'running' })
  })

  it('reads a journal the runtime replaced with a shorter one again from the start', () => {
    const dir = runDir()
    const journal = journalOf(dir, started('a1') + result('a1') + started('a2'))
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }) + started('b1'))
    expect(journal.read(T2)).toBe(true)
    expect(states(journal)).toEqual({ b1: 'running' })
  })

  it('counts the earliest done agents past what a row keeps, and keeps every failed one', () => {
    const dir = runDir()
    let text = started('fail0') + result('fail0', { error: 'x' })
    for (let index = 0; index < AGENT_WORKFLOW_AGENTS_KEPT + 5; index += 1) text += started(`a${index}`) + result(`a${index}`)
    text += started('run0')
    const progress = journalOf(dir, text).progress('running', 1)
    expect(progress.agents).toHaveLength(AGENT_WORKFLOW_AGENTS_KEPT)
    expect(progress.unlisted).toEqual({ done: 7, failed: 0, stopped: 0, phases: { Audit: { done: 7, failed: 0, stopped: 0 } } })
    expect(progress.agents.map((agent) => agent.id)).toEqual(expect.arrayContaining(['fail0', 'run0']))
    expect(agentWorkflowCounts(progress)).toMatchObject({ running: 1, done: AGENT_WORKFLOW_AGENTS_KEPT + 5, failed: 1, started: AGENT_WORKFLOW_AGENTS_KEPT + 7 })
  })

  it('still counts a phase whose agents were all left off the row: it reads done, with its count', () => {
    const dir = runDir()
    let text = ''
    for (let index = 0; index < AGENT_WORKFLOW_AGENTS_KEPT; index += 1) text += started(`a${index}`, `a${index}`, 'Audit') + result(`a${index}`)
    for (let index = 0; index < AGENT_WORKFLOW_AGENTS_KEPT; index += 1) text += started(`v${index}`, `v${index}`, 'Verify')
    const progress = journalOf(dir, text).progress('running', 1)
    expect(progress.agents.every((agent) => agent.phase === 'Verify')).toBe(true)
    expect(agentWorkflowPhases(['Audit', 'Verify'], progress).map((phase) => [phase.name, phase.state, phase.done, phase.running])).toEqual([
      ['Audit', 'done', AGENT_WORKFLOW_AGENTS_KEPT, 0],
      ['Verify', 'active', 0, AGENT_WORKFLOW_AGENTS_KEPT]
    ])
  })

  it('matches a long phase name the script declared with the one the journal names', () => {
    const long = `Audit ${'x'.repeat(130)}`
    const progress = journalOf(runDir(), started('a1', 'a', long)).progress('running', 1)
    const declared = claudeWorkflowMeta(`export const meta = { phases: [{ title: '${long}' }] }`).phases
    expect(agentWorkflowPhases(declared, progress).map((phase) => [phase.state, phase.running])).toEqual([['active', 1]])
  })

  it('takes the times of a run found already going from its agents\' files', () => {
    const dir = runDir()
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }) + started('a1') + result('a1'))
    writeFileSync(join(dir, 'agent-a1.meta.json'), '{}')
    writeFileSync(join(dir, 'agent-a1.jsonl'), '')
    utimesSync(join(dir, 'agent-a1.meta.json'), new Date(T1), new Date(T1))
    utimesSync(join(dir, 'agent-a1.jsonl'), new Date(T2), new Date(T2))
    const journal = new WorkflowJournal(dir)
    journal.read('2026-12-16T11:00:00.000Z')
    expect(journal.progress('running', 1).agents[0]).toMatchObject({ startedAt: T1, endedAt: T2 })
  })
})

describe('a workflow\'s phases', () => {
  it('lists the declared phases first, marks a started one done once a later one started, and one not started waiting', () => {
    const progress = { rev: 1, state: 'running' as const, agents: [
      { id: 'a1', label: 'a', phase: 'Audit', state: 'done' as const },
      { id: 'a2', label: 'b', phase: 'Verify', state: 'running' as const }
    ] }
    expect(agentWorkflowPhases(['Audit', 'Verify', 'Report'], progress).map((phase) => [phase.name, phase.state, phase.ended, phase.running])).toEqual([
      ['Audit', 'done', 1, 0],
      ['Verify', 'active', 0, 1],
      ['Report', 'waiting', 0, 0]
    ])
  })
})

describe('the run folders and logs a row may name', () => {
  it.each([
    ['/home/u/.claude/projects/p/s/subagents/workflows/wf_15b82f23-4a9', true],
    ['/home/u/.claude/projects/p/s/subagents/workflows/wf_15b82f23-4a9/', true],
    ['/etc', false],
    ['/home/u/.claude/projects/p/s/subagents/workflows/../workflows/wf_x', false],
    ['/home/u/subagents/workflows/not-a-run', false],
    [42, false]
  ])('%s is a run folder: %s', (dir, expected) => {
    expect(isWorkflowRunDir(dir)).toBe(expected)
  })

  it('names only an agent log inside a run folder', () => {
    const dir = '/r/subagents/workflows/wf_a'
    expect(workflowAgentLogPath(dir, 'a1b2')).toBe(join(dir, 'agent-a1b2.jsonl'))
    expect(workflowAgentLogPath(dir, '../../etc/passwd')).toBeUndefined()
    expect(workflowAgentLogPath('/etc', 'a1')).toBeUndefined()
  })
})

describe('following a run', () => {
  it('puts each change on the row, puts the last record back after the run ends, then stops', () => {
    const dir = runDir()
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }))
    const shown: Array<{ rev: number; state: string; agents: number }> = []
    let row: { rev: number } | undefined
    const runs = new AgentWorkflowRuns({
      apply: (_thread, _call, progress) => {
        // The row keeps the newest record; an older or equal one changes nothing.
        if (!row || row.rev < progress.rev) {
          row = progress
          shown.push({ rev: progress.rev, state: progress.state, agents: progress.agents.length })
        }
        return true
      },
      pollMs: 60_000,
      now: () => T2
    })
    runs.watch('thread-1', 'call-1', dir)
    appendFileSync(join(dir, 'journal.jsonl'), started('a1') + started('a2'))
    runs.poll()
    runs.poll()
    appendFileSync(join(dir, 'journal.jsonl'), result('a1'))
    const last = runs.end('thread-1', 'call-1', 'completed')
    expect(last).toMatchObject({ state: 'done', agents: [{ id: 'a1', state: 'done' }, { id: 'a2', state: 'stopped' }] })
    // A turn rewrote the row without the record: the next poll puts it back.
    row = undefined
    runs.poll()
    expect(shown).toEqual([
      { rev: 1, state: 'running', agents: 0 },
      { rev: 2, state: 'running', agents: 2 },
      { rev: 3, state: 'done', agents: 2 }
    ])
    for (let index = 0; index < 12; index += 1) runs.poll()
    expect(runs.has('thread-1', 'call-1')).toBe(false)
    runs.stop()
  })

  it('ends a run at once when its end came before its watch started', () => {
    const dir = runDir()
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }) + started('a1') + started('a2') + result('a1'))
    const shown: string[] = []
    const runs = new AgentWorkflowRuns({ apply: (_thread, _call, progress) => (shown.push(`${progress.state}:${progress.agents.map((agent) => agent.state).join(',')}`), true), pollMs: 60_000, now: () => T2 })
    expect(runs.end('thread-1', 'call-1', 'completed')).toBeUndefined()
    runs.watch('thread-1', 'call-1', dir)
    expect(shown).toEqual(['done:done,stopped'])
    runs.close()
  })

  it('starts no watch once closed, and stops the ones it had', () => {
    const dir = runDir()
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }))
    const runs = new AgentWorkflowRuns({ apply: () => true, pollMs: 60_000 })
    runs.watch('thread-1', 'call-1', dir)
    runs.close()
    expect(runs.has('thread-1', 'call-1')).toBe(false)
    runs.watch('thread-1', 'call-2', dir)
    expect(runs.has('thread-1', 'call-2')).toBe(false)
  })

  it('a run nothing follows any more is stopped, its running agents with it; an ended one stays as it was', () => {
    const running = { rev: 4, state: 'running' as const, agents: [{ id: 'a1', label: 'a', state: 'done' as const }, { id: 'a2', label: 'b', state: 'running' as const }] }
    expect(orphanedWorkflowProgress(running, T2)).toEqual({ rev: 5, state: 'stopped', endedAt: T2, agents: [{ id: 'a1', label: 'a', state: 'done' }, { id: 'a2', label: 'b', state: 'stopped', endedAt: T2 }] })
    expect(orphanedWorkflowProgress(undefined, T2)).toEqual({ rev: 1, state: 'stopped', endedAt: T2, agents: [] })
    const ended = { ...running, state: 'done' as const }
    expect(orphanedWorkflowProgress(ended, T2)).toBe(ended)
  })

  it('stops following a run whose row is gone', () => {
    const dir = runDir()
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }))
    const runs = new AgentWorkflowRuns({ apply: () => false, pollMs: 60_000 })
    runs.watch('thread-1', 'call-1', dir)
    expect(runs.has('thread-1', 'call-1')).toBe(false)
  })
})
