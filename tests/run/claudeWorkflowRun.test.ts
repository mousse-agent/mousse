/**
 * A Claude Code workflow followed from its launch to its end. A real orchestrator, run engine, Claude adapter and
 * provider service; only the Claude Code process is replaced (`FakeClaudeCli`, hand-authored frames shaped as Claude
 * Code 2.1.348 sends them), and the run's journal is written here as the runtime writes it.
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import type { AgentActivityItem } from '../../src/shared/agentActivity'
import { FakeClaudeCli, SESSION, roster, taskStarted, toolStart, toolUse, type Frame } from './fakeClaudeCli'
import { CLAUDE, phase6Daemon, waitFor } from './phase6Fixture'

const CALL = 'toolu_wf_1'
const TASK = 'wtask0001'
const line = (value: unknown) => `${JSON.stringify(value)}\n`

describe('a Claude Code workflow in its thread', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  it('its call\'s row follows the run\'s journal while it runs, and holds how it ended once Claude Code says it did', async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-claude-workflow-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const dir = join(home, 'claude-config', 'projects', '-p', SESSION, 'subagents', 'workflows', 'wf_demo-1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'journal.jsonl'), line({ type: 'launched' }))

    const cli = new FakeClaudeCli()
    cli.reply = (message, claude) => {
      const uuid = String(message.uuid)
      const launched: Frame = {
        type: 'user',
        session_id: SESSION,
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: CALL, content: `Workflow launched in background. Task ID: ${TASK}\nTranscript dir: ${dir}\nRun ID: wf_demo-1` }] },
        tool_use_result: { status: 'async_launched', taskId: TASK, taskType: 'local_workflow', workflowName: 'purge-low-signal-tests', runId: 'wf_demo-1', transcriptDir: dir }
      }
      claude.emit(
        toolStart(CALL, 'Workflow', uuid),
        toolUse(CALL, 'Workflow', { script: "export const meta = { name: 'purge-low-signal-tests', phases: [{ title: 'Audit' }, { title: 'Verify' }] }" }),
        taskStarted(CALL, TASK, { task_type: 'local_workflow', workflow_name: 'purge-low-signal-tests' }),
        launched,
        roster({ id: TASK, type: 'local_workflow' })
      )
      claude.answer(uuid, 'It runs in the background.')
    }
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      probe: () => ({ kind: 'signed_in', account: { subject: 'test-account', credential: 'subscription' } })
    })
    stops.push(async () => service.stop())
    // The driver, as the app has it: the provider reports its tasks' ends to the orchestrator through it.
    const d = phase6Daemon(home, [], { drivers: [claudeCodeDriver({ builtIn: () => service })] })
    stops.push(d.stop)
    const thread = d.store.createThread('Workflow')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)

    const row = (): AgentActivityItem | undefined => d.orch.getOrCreateSession(thread.id).messages.find((message) => message.activity?.callId === CALL)?.activity
    const workflow = () => {
      const activity = row()
      return activity?.kind === 'agent_workflow' ? activity : undefined
    }

    await d.orch.send('Purge the low-signal tests', false, { threadId: thread.id, clientRequestId: 'turn-1' })
    await waitFor(() => workflow()?.progress !== undefined, 'the run to be read')
    expect(workflow()).toMatchObject({ name: 'purge-low-signal-tests', phases: ['Audit', 'Verify'], workflowRunId: 'wf_demo-1', nativeId: TASK, dir, progress: { state: 'running', agents: [] } })

    appendFileSync(join(dir, 'journal.jsonl'), line({ type: 'started', agentId: 'a1', label: 'chat-store', phase: 'Audit' }) + line({ type: 'started', agentId: 'a2', label: 'thread-feed', phase: 'Audit' }))
    await waitFor(() => workflow()?.progress?.agents.length === 2, 'the agents that started to show')
    appendFileSync(join(dir, 'journal.jsonl'), line({ type: 'result', agentId: 'a1', result: {} }) + line({ type: 'result', agentId: 'a2', error: 'moved' }) + line({ type: 'started', agentId: 'a3', label: 'claim 01', phase: 'Verify' }))
    await waitFor(() => workflow()?.progress?.agents.length === 3, 'the agents that ended to show')
    expect(workflow()?.progress?.agents.map((agent) => [agent.label, agent.phase, agent.state])).toEqual([
      ['chat-store', 'Audit', 'done'],
      ['thread-feed', 'Audit', 'failed'],
      ['claim 01', 'Verify', 'running']
    ])

    // Claude Code says the run ended: the row says so, and the agent the journal left running ended with it.
    cli.last.emit(roster(), { type: 'system', subtype: 'task_notification', session_id: SESSION, task_id: TASK, tool_use_id: CALL, status: 'completed', summary: 'Dynamic workflow completed', output_file: '', usage: { total_tokens: 1, tool_uses: 3, duration_ms: 4000 } })
    await waitFor(() => workflow()?.progress?.state === 'done', 'the run to end')
    expect(workflow()?.progress?.agents.map((agent) => agent.state)).toEqual(['done', 'failed', 'stopped'])
    expect(workflow()).toMatchObject({ status: 'done', durationMs: 4000 })
  }, 30_000)

  it('a run a previous daemon left running reads as stopped once its thread loads again, and stays so', async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-claude-workflow-restart-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const d = phase6Daemon(home, [])
    stops.push(d.stop)
    const thread = d.store.createThread('Workflow')
    const at = '2026-12-16T10:00:00.000Z'
    // What the last daemon saved: the turn settled with the run in the background, two agents going.
    d.store.mutateThreadData(thread.id, () => ({
      messages: [
        { id: 'u1', role: 'user', content: 'Purge the tests', timestamp: at },
        {
          id: 'wf1', role: 'system', kind: 'mcp_tool_call', content: '', timestamp: at,
          toolCall: { title: 'Workflow', summary: 'Workflow', details: [], status: 'complete', toolName: 'Workflow' },
          activity: {
            id: 'wf1', callId: CALL, toolName: 'Workflow', kind: 'agent_workflow', status: 'done', summary: 'Running in the background', startedAt: at, endedAt: at,
            dir: '/gone/subagents/workflows/wf_demo-1', nativeId: TASK,
            progress: { rev: 7, state: 'running', agents: [{ id: 'a1', label: 'chat-store', state: 'done' }, { id: 'a2', label: 'thread-feed', state: 'running' }] }
          }
        }
      ]
    }) as never)
    const workflow = () => {
      const activity = d.orch.getOrCreateSession(thread.id).messages.find((message) => message.activity?.callId === CALL)?.activity
      return activity?.kind === 'agent_workflow' ? activity : undefined
    }
    expect(workflow()?.progress).toMatchObject({ rev: 8, state: 'stopped', agents: [{ state: 'done' }, { state: 'stopped' }] })
    // Nothing follows it: no later read puts it back to running.
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(workflow()?.progress?.state).toBe('stopped')
  }, 30_000)
})
