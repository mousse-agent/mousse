/**
 * Steers on Claude Code: a real orchestrator, run engine, Claude adapter and provider service against a fake Claude
 * Code process (hand-authored frames; tests/live/claudeSteerCutsIn.test.ts runs the real Claude Code). No steer cancels
 * a tool call: a person's steer waits for every call the model wrote, from its `content_block_start` to its
 * `tool_result` (shown as waiting, with Send now), then is pushed as an immediate message. Send now pushes it at once and
 * stops the calls: by its task once Claude Code named one, otherwise with one interrupt (an immediate message waits for a
 * running command, spike S1). Foreground subagents Claude Code runs as a task are moved to the background first, each by
 * its id, never with the call that has no id (it also moves a running command, #874); one that cannot be moved is waited
 * for, or stopped by Send now. An agent's steer waits the same way and is never shown as waiting.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { FakeClaudeCli, lifecycle, messageStart, resultFrame, SESSION, taskStarted, textDelta, toolResult, toolStart, toolUse, type FakeClaudeProcess } from './fakeClaudeCli'
import { CLAUDE, phase6Daemon, waitFor } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Another agent's thread, steering this one: its steer still waits for a running tool. */
const AGENT = { kind: 'agent' as const, threadId: 'other-thread', runId: 'other-run' }

/** What Claude Code sends when an interrupt ends a running command: the call's error result, then the aborted turn's result. */
const interruptedCommand = (process: FakeClaudeProcess, callId: string, prompt: string): void => {
  process.emit(
    {
      type: 'user',
      session_id: SESSION,
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: '[Request interrupted by user for tool use]', is_error: true }] }
    },
    resultFrame({ uuids: [prompt], terminalReason: 'aborted_tools', error: 'interrupted', queued: 1 })
  )
}

/** The queued steer `id` runs as the turn's next request, and the model answers it. */
const answerSteer = (process: FakeClaudeProcess, id: string, text: string): void => {
  process.emit(lifecycle(id, 'started'), messageStart(id), textDelta(text, id), resultFrame({ uuids: [id], text }))
}

describe('a steer on Claude Code never cancels a tool call; Send now does, and says so', () => {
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

  /** A thread whose first turn runs and stays open; the fake answers nothing on its own. */
  const running = async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-claude-hold-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const claudeHome = join(home, 'claude-config')
    mkdirSync(claudeHome)
    writeFileSync(join(claudeHome, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test-account' } }))
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
    stops.push(async () => vi.unstubAllEnvs())
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    let service!: ClaudeSubscriptionProviderService
    const d = phase6Daemon(home, [new ClaudeSubscriptionAdapter(() => service)])
    // One question service for the daemon and Claude, as in the app: a steer answers what Mousse itself asks too.
    service = new ClaudeSubscriptionProviderService(home, d.questions, {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    stops.push(async () => service.stop())
    stops.push(d.stop)
    const thread = d.store.createThread('Hold')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    const first = send('first')
    first.catch(() => undefined)
    await waitFor(() => cli.processes.length === 1 && cli.last.inputs.length === 1, 'the first turn to reach Claude Code')
    const claude = cli.last
    const prompt = claude.uuid(0)
    const runId = d.engine.getActiveRun(thread.id)!.runId
    const steer = async (text: string): Promise<string> => {
      const queued = await send(text)
      expect(d.orch.promoteQueueItem(thread.id, queued.queueItem!.id)).toEqual({ ok: true })
      return queued.queueItem!.id
    }
    const held = () => d.orch.getTurnState(thread.id).heldSteer
    /** The steers pushed to Claude Code, by their text. */
    const pushed = () => claude.inputs.slice(1).map((_, index) => claude.text(index + 1))
    /** Every Send now outcome windows were told, in order. */
    const outcomes: Array<{ requestId: string; outcome: string }> = []
    d.orch.on('steer-now', (event: { threadId: string; requestId: string; outcome: string }) => {
      if (event.threadId === thread.id) outcomes.push({ requestId: event.requestId, outcome: event.outcome })
    })
    /** How many times `text` is a model-visible user message in the thread transcript. */
    const inContext = (text: string) => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && !message.hidden && !message.notSent && message.content.includes(text)).length
    const sendNow = (clientRequestId: string, hold = held()!) =>
      d.orch.steerNow({ threadId: thread.id, runId: hold.runId ?? runId, holdGeneration: hold.holdGeneration, itemIds: hold.itemIds, clientRequestId })
    /** A person's steer during a call: it waits, shown; then they press Send now. */
    const steerSentNow = async (text: string): Promise<string> => {
      const id = await steer(text)
      await waitFor(() => held()?.itemIds.includes(id) === true, `"${text}" waiting for the call`)
      expect(claude.inputs.filter((_, index) => index > 0 && claude.text(index).includes(text))).toEqual([])
      expect(await sendNow(`now-${id}`)).toMatchObject({ status: 'accepted' })
      return id
    }
    return { d, cli, claude, thread, prompt, runId, first, steer, held, pushed, outcomes, inContext, sendNow, steerSentNow }
  }

  it('an agent\'s steer that goes in late never answers the person\'s question: a question opened before its push stays open', async () => {
    const w = await running()
    w.claude.emit(textDelta('delegating', w.prompt), toolStart('agent-1', 'Agent', w.prompt), taskStarted('agent-1', 'task-agent'))
    await later(30)
    let open!: () => void
    w.claude.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    expect(w.d.orch.steerThread(w.thread.id, 'from another agent', undefined, undefined, AGENT, 'ask')).toBe(true)
    await waitFor(() => w.claude.backgroundCalls.length === 1, 'the subagent moving')
    // The person is asked something while the steer waits for the move.
    const answer = w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which one?', options: [{ id: 'a', label: 'A' }] }], w.thread.id)
    answer.catch(() => undefined)
    await waitFor(() => w.d.questions.listPendingForThread(w.thread.id).length === 1, 'the question pending')
    open()
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    await later(100)
    expect(w.d.questions.listPendingForThread(w.thread.id)).toHaveLength(1)
  })

  it('moves only foreground subagents Claude Code runs as a task, each by its id, then pushes: a command that starts during the move is waited for', async () => {
    const w = await running()
    w.claude.emit(toolStart('agent-1', 'Agent', w.prompt), taskStarted('agent-1', 'task-agent'), textDelta('delegating', w.prompt))
    await later(30)
    let open!: () => void
    w.claude.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    await w.steer('after the move')
    await waitFor(() => w.claude.backgroundCalls.length === 1, 'the subagent moving')
    expect(w.claude.backgroundCalls).toEqual(['agent-1'])
    // A command starts while the move is awaited.
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    open()
    // The command keeps the steer waiting; the moved subagent goes on, and is never moved again.
    await waitFor(() => w.held() !== undefined, 'waiting for the command')
    expect(w.claude.inputs).toHaveLength(1)
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the command')
    expect(w.pushed()).toEqual([expect.stringContaining('after the move')])
    await later(250)
    expect(w.claude.interrupts).toBe(0)
    expect(w.claude.stoppedTasks).toEqual([])
    expect(w.claude.backgroundCalls).toEqual(['agent-1'])
    expect(w.held()).toBeUndefined()
  })

  it.each([['answers false', false], ['throws (background tasks are off)', 'throw']] as const)(
    'a subagent task that cannot be moved (the move %s) is reported and waited for; Send now pushes the steer and stops the subagent by its task', async (_name, answer) => {
      const w = await running()
      w.claude.backgroundAnswer = answer
      w.claude.emit(textDelta('delegating', w.prompt), toolStart('agent-1', 'Agent', w.prompt), toolUse('agent-1', 'Agent', { prompt: 'look around' }), taskStarted('agent-1', 'task-agent'))
      await later(30)
      await w.steerSentNow('after the subagent')
      await waitFor(() => w.claude.inputs.length === 2, 'pushed')
      expect(w.pushed()).toEqual([expect.stringContaining('after the subagent')])
      const row = w.d.orch.getOrCreateSession(w.thread.id).messages.find((message) => message.activity?.callId === 'agent-1')
      expect(row?.activity?.notMovable).toBe(true)
      await waitFor(() => w.claude.stoppedTasks.length === 1, 'the subagent stopped')
      expect(w.claude.stoppedTasks).toEqual(['task-agent'])
      expect(w.claude.backgroundCalls).toEqual(['agent-1'])
      expect(w.claude.interrupts).toBe(0)
      expect(w.held()).toBeUndefined()
    })

  it('Send now once Claude Code named the command\'s task: the steer is pushed, then that task is stopped, with no interrupt', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }), taskStarted('bash-1', 'task-9'))
    await later(30)
    await w.steerSentNow('stop it')
    await waitFor(() => w.claude.stoppedTasks.length === 1, 'task stopped')
    expect(w.claude.stoppedTasks).toEqual(['task-9'])
    expect(w.claude.inputs).toHaveLength(2)
    expect(w.claude.interrupts).toBe(0)
  })

  it('Send now through to the end: the interrupt\'s aborted result does not end the run, the model answers the steer in the same run, and it is accepted once', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    w.claude.onInterrupt = (process) => {
      setTimeout(() => {
        interruptedCommand(process, 'bash-1', w.prompt)
        answerSteer(process, process.uuid(1), 'switching to pnpm')
      }, 0)
    }
    const itemId = await w.steerSentNow('use pnpm instead')
    await w.first
    expect(w.claude.interrupts).toBe(1)
    expect(w.inContext('use pnpm instead')).toBe(1)
    // The same run went on to the steer's answer, and nothing else ran.
    expect(w.d.engine.getRun(w.runId)?.status).toBe('completed')
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.filter((message) => message.role === 'assistant' && String(message.content).includes('switching to pnpm'))).toHaveLength(1)
    // Accepted: its row left the queue, and no follow-up turn carries it.
    expect(w.d.orch.listQueue(w.thread.id).map((item) => item.id)).not.toContain(itemId)
    expect(w.d.orch.listQueue(w.thread.id)).toEqual([])
    await later(300)
    expect(w.claude.inputs).toHaveLength(2)
    expect(w.d.engine.getActiveRun(w.thread.id)).toBeNull()
  })

  it('a steer as the command ends on its own: the push alone is the cut, with no interrupt (it would also stop background work)', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'npm test' }))
    await later(30)
    // The command's result lands in the same moment as the steer, before the next poll.
    await w.steer('racing the end')
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    await later(250)
    expect(w.pushed()).toEqual([expect.stringContaining('racing the end')])
    expect(w.claude.interrupts).toBe(0)
    expect(w.claude.stoppedTasks).toEqual([])
  })

  it.each([
    ['question_ask', 'mcp__mousse__ask_user', { questions: [{ question: 'Which?' }] }],
    ['an approval of a relayed tool', 'mcp__mousse-relay__github__create_issue', { title: 'x' }]
  ] as const)('a question Mousse asks for %s holds the steer until the person answers it, and is never answered by it', async (_name, toolName, input) => {
    const w = await running()
    w.claude.emit(toolStart('mcp-1', toolName, w.prompt), toolUse('mcp-1', toolName, input))
    await later(30)
    const answer = w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which one?', options: [{ id: 'a', label: 'A' }, { id: 'reject', label: 'No' }] }], w.thread.id)
    answer.catch(() => undefined)
    await waitFor(() => w.d.questions.listPendingForThread(w.thread.id).length === 1, 'the question pending')
    // As the protocol server does on the question's `pending` event: the turn reads as waiting for the person.
    w.d.orch.setAwaitingInput(w.thread.id)
    expect(w.d.orch.getTurnState(w.thread.id).phase).toBe('awaiting_input')
    // The Steer button's path (`orchestrator.steer`): the steer joins the running turn, and waits there.
    expect(w.d.orch.steerThreadOrEnqueueExternal(w.thread.id, 'no, do B instead')).toMatchObject({ steered: true })
    await waitFor(() => w.held() !== undefined, 'the steer held')
    expect(w.held()).toMatchObject({ waitsFor: 'answer', untilAnswered: true })
    await later(300)
    expect(w.claude.inputs).toHaveLength(1)
    expect(w.claude.interrupts).toBe(0)
    expect(w.d.questions.listPendingForThread(w.thread.id)).toHaveLength(1)
    // The person answers on the card; the call ends, and the steer goes in after its result.
    const [pending] = w.d.questions.listPendingForThread(w.thread.id)
    expect(w.d.questions.settle(pending!.requestId, { q: 'a' }, { kind: 'user', via: 'gui' })).toMatchObject({ ok: true })
    await expect(answer).resolves.toEqual({ q: 'a' })
    w.claude.emit(toolResult('mcp-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the call')
    expect(w.pushed()).toEqual([expect.stringContaining('no, do B instead')])
    expect(w.claude.interrupts).toBe(0)
  })

  it.each([
    ['before the model wrote anything: the steer is handed back and runs once more', false, 2],
    ['after the model began its answer: the steer is read, once', true, 1]
  ] as const)('a steer whose interrupt lands after Claude Code took it for its next request, aborted %s; the run ends at that aborted result, never stuck', async (_name, answered, sentTimes) => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'npm test' }))
    await later(30)
    w.claude.onInterrupt = (process) => {
      // The command had just ended and Claude Code had taken the steer for its next request: the interrupt aborts that
      // request, so the model never answers the steer and no result of its own follows.
      setTimeout(() => {
        process.emit(toolResult('bash-1'), lifecycle(process.uuid(1), 'started'), ...(answered ? [messageStart()] : []), resultFrame({ uuids: [w.prompt], terminalReason: 'aborted_streaming', error: 'interrupted' }))
      }, 0)
    }
    // What runs after: answered at once.
    w.claude.onInput = (message, process) => {
      if (message.priority !== 'now') process.answer(String(message.uuid), 'ok')
    }
    await w.steerSentNow('use pnpm')
    await waitFor(() => w.claude.interrupts === 1, 'the steer\'s interrupt')
    await waitFor(() => w.d.engine.getActiveRun(w.thread.id) === null && w.d.orch.listQueue(w.thread.id).length === 0 && !w.d.orch.isActiveTurnRunning(w.thread.id), 'the run ended and nothing waits').catch((error) => {
      throw new Error(`${(error as Error).message}: ${JSON.stringify({ active: w.d.engine.getActiveRun(w.thread.id)?.status, queue: w.d.orch.listQueue(w.thread.id).map((item) => [item.content, item.state]), running: w.d.orch.isActiveTurnRunning(w.thread.id), inputs: w.cli.processes.map((p) => p.inputs.map((_, i) => p.text(i).slice(0, 40))), phase: w.d.orch.getTurnState(w.thread.id).phase })}`)
    })
    await w.first.catch(() => undefined)
    await later(300)
    // Pushed once; handed back and run once more as a turn of its own when the model never wrote, read once when it did.
    expect(cliInputsWith(w.cli, 'use pnpm')).toBe(sentTimes)
    expect(w.inContext('use pnpm')).toBe(1)
    expect(w.claude.interrupts).toBe(1)
    // The person steered: the turn did not fail, and the thread shows no error.
    expect(w.d.engine.getRun(w.runId)?.status).toBe('completed')
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.filter((message) => /orchestrator_turn_failed|Something went wrong/.test(String(message.content)))).toEqual([])
    // The cut turn wrote nothing: no "Done." placeholder stands where the steer's answer (or its second run) follows.
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.filter((message) => message.role === 'assistant' && message.content === 'Done.')).toEqual([])
  })
})

/** How many messages sent to Claude Code, in every process, carry `text`. */
function cliInputsWith(cli: FakeClaudeCli, text: string): number {
  return cli.processes.reduce((count, process) => count + process.inputs.filter((_, index) => process.text(index).includes(text)).length, 0)
}
