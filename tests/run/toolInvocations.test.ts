import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunStoreError } from '../../src/mms/run/db/RunStoreError'
import { RunStore } from '../../src/mms/run/RunStore'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import { isIdempotentTool, stopCost } from '../../src/mms/run/tools/idempotency'

const NOW = '2026-10-12T00:00:00.000Z'

describe('isIdempotentTool', () => {
  it('classifies the SPEC §12.6 lists', () => {
    for (const name of ['read_file', 'list_dir', 'ls', 'git_status', 'git_diff', 'web_search',
      'web_fetch', 'browser_observe', 'browser_find', 'browser_extract', 'browser_screenshot',
      'task_list', 'list_subagents', 'list_delegations'])
      expect(isIdempotentTool(name), name).toBe(true)
    for (const name of ['bash', 'run_command', 'write_file', 'edit_file', 'browser_act',
      'browser_open', 'task_create', 'task_update',
      'delegate_task', 'continue_subagent', 'answer_subagent', 'task_status', 'task_cancel',
      'question_ask'])
      expect(isIdempotentTool(name), name).toBe(false)
  })

  it('treats MCP and unknown tools as non-idempotent unless annotated readOnlyHint', () => {
    expect(isIdempotentTool('mcp__github__get_issue')).toBe(false)
    expect(isIdempotentTool('mcp__github__get_issue', {})).toBe(false)
    expect(isIdempotentTool('mcp__github__get_issue', { readOnlyHint: false })).toBe(false)
    expect(isIdempotentTool('mcp__github__get_issue', { readOnlyHint: true })).toBe(true)
    // A registered side-effecting tool cannot be relabelled by an annotation.
    expect(isIdempotentTool('bash', { readOnlyHint: true })).toBe(false)
  })
})

describe('stopCost: what stopping a running call for a person\'s steer leaves behind', () => {
  // Inputs: the runtime's spelling (Claude Code, Codex and Pi names, Mousse's tools over MCP in each runtime's form, a bot's
  // tools), the typed activity kind, a command's text, and an MCP server named apart from the tool.
  type Call = Parameters<typeof stopCost>[0]
  const rows: Array<[string, Call, 'reads' | 'waits' | 'acts']> = [
    ['Claude Code Read', { toolName: 'Read' }, 'reads'],
    ['Claude Code Grep', { toolName: 'Grep', kind: 'search' }, 'reads'],
    ['Claude Code Glob', { toolName: 'Glob', kind: 'search' }, 'reads'],
    ['Claude Code WebFetch', { toolName: 'WebFetch' }, 'reads'],
    ['Claude Code WebSearch', { toolName: 'WebSearch', kind: 'web_search' }, 'reads'],
    ['Claude Code BashOutput (named Bash on its card)', { toolName: 'BashOutput' }, 'reads'],
    ['Pi read', { toolName: 'read' }, 'reads'],
    ['Pi ls', { toolName: 'ls' }, 'reads'],
    ['Mousse thread_read over Claude MCP', { toolName: 'mcp__mousse__thread_read' }, 'reads'],
    ['Mousse git_status over Codex, server apart', { toolName: 'git_status', kind: 'generic', server: 'mousse' }, 'reads'],
    ['a bot\'s files_read', { toolName: 'files_read' }, 'reads'],
    ['browser_tabs listing', { toolName: 'mcp__mousse__browser_tabs', input: { operation: 'list' } }, 'reads'],
    ['TaskOutput', { toolName: 'TaskOutput' }, 'waits'],
    ['Mousse thread_wait over MCP', { toolName: 'mcp__mousse__thread_wait' }, 'waits'],
    ['a command that only sleeps', { toolName: 'Bash', kind: 'command', command: 'sleep 30' }, 'waits'],
    ['a command that sleeps with a unit', { toolName: 'Bash', kind: 'command', command: 'sleep 1.5m' }, 'waits'],
    ['a command that sleeps then acts', { toolName: 'Bash', kind: 'command', command: 'sleep 5 && git push' }, 'acts'],
    ['a shell command', { toolName: 'Bash', kind: 'command', command: 'npm test' }, 'acts'],
    ['a command with no text yet', { toolName: 'Bash', kind: 'command' }, 'acts'],
    ['Codex shell', { toolName: 'shell', kind: 'command', command: 'ls' }, 'acts'],
    ['Claude Code Edit', { toolName: 'Edit', kind: 'file_change' }, 'acts'],
    ['Claude Code Write with no typed activity', { toolName: 'Write' }, 'acts'],
    ['Claude Code KillShell', { toolName: 'KillShell' }, 'acts'],
    ['a subagent that could not be moved', { toolName: 'Agent', kind: 'subagent' }, 'acts'],
    ['Mousse thread_create over MCP', { toolName: 'mcp__mousse__thread_create' }, 'acts'],
    ['browser_tabs opening a tab', { toolName: 'mcp__mousse__browser_tabs', input: { operation: 'new' } }, 'acts'],
    ['another MCP server\'s read-sounding tool', { toolName: 'mcp__github__get_issue' }, 'acts'],
    ['a relayed MCP tool', { toolName: 'mcp__mousse-relay__Gmail__gmail_search' }, 'acts'],
    ['Codex MCP call on another server', { toolName: 'read_file', kind: 'generic', server: 'github' }, 'acts'],
    ['an unknown tool', { toolName: 'Frobnicate' }, 'acts'],
    ['a consult (another model\'s whole turn)', { toolName: 'consult' }, 'acts'],
    ['a consult over MCP', { toolName: 'mcp__mousse__consult' }, 'acts'],
    ['an escalation that waits on the owner', { toolName: 'permission_ask' }, 'acts'],
    ['browser_tabs over MCP with no operation', { toolName: 'mcp__mousse__browser_tabs', input: {} }, 'acts'],
    ['a bare browser_tabs with no operation', { toolName: 'browser_tabs', input: {} }, 'acts'],
    ['a bare browser_tabs listing', { toolName: 'browser_tabs', input: { operation: 'list' } }, 'acts']
  ]
  it.each(rows)('%s', (_name, call, expected) => {
    expect(stopCost(call)).toBe(expected)
  })
})

describe('ToolInvocations', () => {
  let profileHome: string | undefined
  let db: ProfileDatabase | undefined

  afterEach(() => {
    db?.close()
    db = undefined
    if (profileHome) rmSync(profileHome, { recursive: true, force: true })
    profileHome = undefined
  })

  const open = () => {
    profileHome = mkdtempSync(join(tmpdir(), 'mousse-tools-'))
    db = new ProfileDatabase({ profileHome })
    const store = new RunStore(db)
    const run = store.createRun({ threadId: 't', source: 'gui' })
    const attempt = store.createAttempt({ runId: run.runId, reason: 'initial' })
    return { store, tools: new ToolInvocations(store), run, attempt }
  }

  it('leaves a browser_tabs call that opens a tab unknown after a crash, and one that only lists tabs not', () => {
    const { tools, run, attempt } = open()
    const start = (invocationId: string, args: unknown) => tools.start({ invocationId, runId: run.runId, attemptId: attempt.attemptId, tool: 'browser_tabs', argsDigest: 'sha256:' + invocationId, now: NOW, args })
    expect(start('list', { operation: 'list' }).idempotent).toBe(true)
    expect(start('new', { operation: 'new', url: 'https://example.test/' }).idempotent).toBe(false)
    // A crash now: only the new tab makes the run uncertain on restart.
    expect(tools.listStartedNonIdempotentForRuns([run.runId]).map((row) => row.invocationId)).toEqual(['new'])
  })

  it('rejects an unknown run and a duplicate invocation id', () => {
    const { tools, run, attempt } = open()
    const input = {
      invocationId: 'call-1',
      runId: run.runId,
      attemptId: attempt.attemptId,
      tool: 'bash',
      argsDigest: 'd',
      now: NOW
    }
    tools.start(input)
    const codeOf = (work: () => unknown) => {
      try {
        work()
      } catch (error) {
        return error instanceof RunStoreError ? error.code : 'other'
      }
      return undefined
    }
    expect(codeOf(() => tools.start(input))).toBe('conflict')
    expect(codeOf(() => tools.start({ ...input, invocationId: 'x', runId: 'run:none' }))).toBe('bad_request')
  })
})
