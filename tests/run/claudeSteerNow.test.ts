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
import { readDurableQueue } from '../../src/mms/queue/durableQueue'

vi.setConfig({ testTimeout: 60_000 })

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Another agent's thread, steering this one: its steer still waits for a running tool. */
const AGENT = { kind: 'agent' as const, threadId: 'other-thread', runId: 'other-run' }

/** The owner's bot, steering a thread it started (`AgentOrigin.asOwner`): its steer goes in as the owner's would. */
const BOT_AS_OWNER = { kind: 'agent' as const, threadId: 'bot-chat', runId: 'bot-run', bot: { id: 'b1', name: 'alpha' }, asOwner: true as const }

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
    /** How many times `text` is a user message of the model's context. */
    const inContext = (text: string) => d.orch.getNativeContext(thread.id).messages.filter((message) => message.role === 'user' && JSON.stringify(message).includes(text)).length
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

  it('an agent\'s steer is not pushed while a tool_use is open, from its content_block_start to its tool_result; then one push, as an immediate message', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt))
    await later(30)
    expect(w.d.orch.steerThread(w.thread.id, 'from another agent', undefined, undefined, AGENT, 'ask')).toBe(true)
    await later(350)
    expect(w.claude.inputs).toHaveLength(1)
    expect(w.held()).toBeUndefined()
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'the steer pushed after the result')
    expect(w.claude.inputs[1]).toMatchObject({ priority: 'now' })
    expect(w.pushed()).toEqual([expect.stringContaining('from another agent')])
    expect(w.claude.backgroundCalls).toEqual([])
    expect(w.claude.interrupts).toBe(0)
    await later(250)
    expect(w.claude.inputs).toHaveLength(2)
  })

  it('a bot\'s steer to a thread it started goes in as the owner\'s: shown as waiting while a command runs, pushed after its result, nothing stopped', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    expect(w.d.orch.steerThread(w.thread.id, 'from the bot that started it', undefined, undefined, BOT_AS_OWNER, 'full')).toBe(true)
    await waitFor(() => w.held() !== undefined, 'waiting for the command')
    await later(250)
    expect(w.claude.inputs).toHaveLength(1)
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the result')
    expect(w.pushed()).toEqual([expect.stringContaining('from the bot that started it')])
    await later(250)
    expect(w.claude.interrupts).toBe(0)
  })

  it('a steer during a Mousse subagent call (thread_create, kind subagent) is not pushed until its result: the call is never cancelled', async () => {
    const w = await running()
    // Announced, then its arguments complete: Claude Code checks its permission and runs it.
    w.claude.emit(toolStart('create-1', 'mcp__mousse__thread_create', w.prompt))
    await later(30)
    await w.steer('Good night')
    await waitFor(() => w.held() !== undefined, 'waiting from the announcement')
    w.claude.emit(toolUse('create-1', 'mcp__mousse__thread_create', { kind: 'subagent', title: 'Coordinator', prompt: 'coordinate my threads' }))
    await later(250)
    expect(w.claude.inputs).toHaveLength(1)
    expect(w.held()).toBeDefined()
    w.claude.emit(toolResult('create-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the result')
    expect(w.pushed()).toEqual([expect.stringContaining('Good night')])
    expect(w.pushed()[0]).not.toContain('nobody declined')
    await later(250)
    expect(w.claude.interrupts).toBe(0)
    expect(w.claude.backgroundCalls).toEqual([])
  })

  it('Send now names the calls open when the steer is pushed, not when it was drained: a call that ended meanwhile is left out, one that started is named', async () => {
    const w = await running()
    // A subagent to move first (its move is held open), and a command that runs.
    w.claude.emit(textDelta('working', w.prompt), toolStart('agent-1', 'Agent', w.prompt), taskStarted('agent-1', 'task-agent'), toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    let open!: () => void
    w.claude.backgroundGate = new Promise<void>((resolve) => { open = resolve })
    await w.steerSentNow('stop that')
    await waitFor(() => w.claude.backgroundCalls.length === 1, 'the subagent moving')
    // While the move is awaited, the command ends and another call starts.
    w.claude.emit(toolResult('bash-1'), toolStart('issue-1', 'mcp__github__create_issue', w.prompt), toolUse('issue-1', 'mcp__github__create_issue', { title: 'x' }))
    await later(50)
    open()
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    expect(w.pushed()[0]).toContain('your call Create Issue was still running')
    expect(w.pushed()[0]).not.toContain('Bash')
  })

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

  it('a steer that arrives before the model wrote anything waits: the response is a call, and the steer goes in only after its result', async () => {
    const w = await running()
    // The request is out and nothing came back yet: Claude Code could already be running a call Mousse has not read.
    await w.steer('Good night')
    await later(300)
    expect(w.claude.inputs).toHaveLength(1)
    // Not shown as waiting: nothing runs to stop.
    expect(w.held()).toBeUndefined()
    w.claude.emit(toolStart('create-1', 'mcp__mousse__thread_create', w.prompt), toolUse('create-1', 'mcp__mousse__thread_create', { kind: 'subagent', title: 'Coordinator', prompt: 'coordinate my threads' }))
    await waitFor(() => w.held() !== undefined, 'shown as waiting for the call')
    await later(250)
    expect(w.claude.inputs).toHaveLength(1)
    w.claude.emit(toolResult('create-1'), textDelta('Started the coordinator.', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the result')
    expect(w.pushed()).toEqual([expect.stringContaining('Good night')])
    await later(250)
    expect(w.claude.interrupts).toBe(0)
  })

  it('Send now during a command says to the model that it was stopped for the message, not declined', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    await w.steerSentNow('stop that build')
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    expect(w.pushed()[0]).toContain('stop that build')
    expect(w.pushed()[0]).toContain("[Mousse: This message was sent with Send now while your call Bash (sleep 30) was still running, to deliver it at once. If it ended with an error saying the user doesn't want it, or that it was interrupted, this message stopped it: nobody declined it. Run it again if it is still needed.]")
    await waitFor(() => w.claude.interrupts === 1, 'the command stopped')
  })

  it('a steer while the model writes and no tool is open is pushed at once', async () => {
    const w = await running()
    w.claude.emit(textDelta('thinking out loud', w.prompt))
    await w.steer('listen')
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    expect(w.pushed()).toEqual([expect.stringContaining('listen')])
    expect(w.held()).toBeUndefined()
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

  it('a subagent moved once is not moved again for the next steer', async () => {
    const w = await running()
    w.claude.emit(toolStart('agent-1', 'Agent', w.prompt), taskStarted('agent-1', 'task-agent'), textDelta('working', w.prompt))
    await later(30)
    await w.steer('first steer')
    await waitFor(() => w.claude.inputs.length === 2, 'the first steer pushed')
    await w.steer('second steer')
    await waitFor(() => w.claude.inputs.length === 3, 'the second steer pushed')
    expect(w.claude.backgroundCalls).toEqual(['agent-1'])
  })

  it('a subagent Claude Code has not started a task for yet (its prompt still streams) is not moved and does not hold: the steer is pushed at once', async () => {
    const w = await running()
    w.claude.emit(textDelta('delegating', w.prompt), toolStart('agent-1', 'Agent', w.prompt))
    await later(30)
    await w.steer('before the subagent starts')
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    expect(w.pushed()).toEqual([expect.stringContaining('before the subagent starts')])
    expect(w.claude.backgroundCalls).toEqual([])
    // The push alone drops a call whose input still streams: nothing is interrupted.
    await later(250)
    expect(w.claude.interrupts).toBe(0)
    const row = w.d.orch.getOrCreateSession(w.thread.id).messages.find((message) => message.activity?.callId === 'agent-1')
    expect(row?.activity?.notMovable).toBeUndefined()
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

  it('Send now during a command Claude Code has not named a task for yet: the steer is pushed at once, then the turn is interrupted', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    await w.steerSentNow('now please')
    await waitFor(() => w.claude.interrupts === 1, 'interrupted')
    // Pushed first, so the interrupt leaves it queued and it runs once.
    expect(w.claude.inputs).toHaveLength(2)
    expect(w.claude.inputs[1]).toMatchObject({ priority: 'now' })
    expect(w.claude.interruptOptions).toEqual([undefined])
    expect(w.claude.stoppedTasks).toEqual([])
    expect(w.claude.backgroundCalls).toEqual([])
    // Nothing waits any more.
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

  it('Send now, then Stop before Claude Code reads it: the steer comes back once as a queued message and nothing runs it', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    const itemId = await w.steerSentNow('then stop')
    await waitFor(() => w.claude.interrupts === 1, 'the steer\'s interrupt')
    expect(w.claude.inputs).toHaveLength(2)
    await w.d.orch.stopThread(w.thread.id, 'user')
    await w.first.catch(() => undefined)
    await waitFor(() => w.d.engine.getActiveRun(w.thread.id) === null, 'the run to end')
    await later(200)
    expect(w.d.orch.listQueue(w.thread.id).map((item) => [item.id, item.state])).toEqual([[itemId, 'pending']])
    expect(w.inContext('then stop')).toBe(0)
    expect(w.claude.ranAfterInterrupt).toEqual([])
    expect(w.claude.inputs).toHaveLength(2)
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
    ['the next root message starts', (process: FakeClaudeProcess, steerId: string) => process.emit(messageStart(steerId))],
    ['an aborted result comes', (process: FakeClaudeProcess, steerId: string) => process.emit(resultFrame({ uuids: [steerId], terminalReason: 'aborted_streaming', queued: 1 }))]
  ] as const)('a call announced just after a cut\'s push, and dropped before it ran, does not hold later steers once %s', async (_name, end) => {
    const w = await running()
    w.claude.emit(textDelta('writing', w.prompt))
    await w.steer('first steer')
    await waitFor(() => w.claude.inputs.length === 2, 'the cut pushed')
    const steerId = w.claude.uuid(1)
    // A tool_use already on its way when the push landed: announced, its input never completes, no result follows.
    w.claude.emit(toolStart('bash-late', 'Bash', w.prompt))
    await later(30)
    end(w.claude, steerId)
    await later(30)
    const row = w.d.orch.getOrCreateSession(w.thread.id).messages.find((message) => message.activity?.callId === 'bash-late')
    expect(row?.activity?.status).toBe('interrupted')
    // The model writes again: a steer now cuts in (the dropped call holds nothing).
    w.claude.emit(textDelta('answering', w.claude.uuid(1)))
    await w.steer('second steer')
    await waitFor(() => w.claude.inputs.length === 3, 'the second steer pushed, not held')
    expect(w.held()).toBeUndefined()
  })

  it('a call whose whole message arrived is not closed when the next message starts: it runs, and an agent\'s steer waits for it', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 5' }), messageStart(w.prompt))
    await later(30)
    expect(w.d.orch.steerThread(w.thread.id, 'waits for it', undefined, undefined, AGENT, 'ask')).toBe(true)
    await later(350)
    expect(w.claude.inputs).toHaveLength(1)
    const row = w.d.orch.getOrCreateSession(w.thread.id).messages.find((message) => message.activity?.callId === 'bash-1')
    expect(row?.activity?.status).not.toBe('interrupted')
  })

  it('an agent\'s steer held for a tool shows no wait line and no Send now, and a click on its hold is stale and stops nothing', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    expect(w.d.orch.steerThread(w.thread.id, 'from another agent', undefined, undefined, AGENT, 'ask')).toBe(true)
    await later(350)
    // Held (nothing pushed while the command runs), but not shown.
    expect(w.claude.inputs).toHaveLength(1)
    expect(w.held()).toBeUndefined()
    expect(await w.sendNow('now-agent', { waitsFor: 'Bash', tools: 1, since: '', holdGeneration: 1, itemIds: [], runId: w.runId })).toMatchObject({ status: 'accepted' })
    await waitFor(() => w.outcomes.length === 1, 'the click settled')
    expect(w.outcomes).toEqual([{ requestId: 'now-agent', outcome: 'stale' }])
    await later(250)
    expect(w.claude.interrupts).toBe(0)
    expect(w.claude.inputs).toHaveLength(1)
  })

  it('once the person answers an approval for the running command, the turn reads as running it again, and a steer waits for it (never queued)', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await waitFor(() => w.d.orch.getTurnState(w.thread.id).phase === 'tool_running', 'the command running')
    // The daemon marks the turn as waiting while its approval is open (a question pending), and calls back once the
    // thread's last question is answered. Claude Code then runs the command and sends nothing until its result.
    w.d.orch.setAwaitingInput(w.thread.id)
    expect(w.d.orch.getTurnState(w.thread.id).phase).toBe('awaiting_input')
    w.d.orch.inputAnswered(w.thread.id)
    expect(w.d.orch.getTurnState(w.thread.id)).toMatchObject({ phase: 'tool_running', turnId: w.runId })
    await w.steer('after the approval')
    await waitFor(() => w.held() !== undefined, 'waiting for the command')
    expect(w.d.orch.listQueue(w.thread.id).filter((item) => item.state === 'pending')).toEqual([])
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'the steer pushed')
    expect(w.claude.interrupts).toBe(0)
  })

  it('keeps awaiting_input when tool, text or sibling-tool events arrive while a question is open, then restores the latest active phase on answer', async () => {
    const w = await running()
    w.d.orch.setAwaitingInput(w.thread.id)
    expect(w.d.orch.getTurnState(w.thread.id).phase).toBe('awaiting_input')

    // Tool call starts after the question already opened (e.g. MCP question_ask or ACP elicitation beating tool_call).
    w.claude.emit(toolStart('ask-1', 'mcp__mousse__question_ask', w.prompt))
    await waitFor(() => w.d.orch.getOrCreateSession(w.thread.id).messages.some((m) => m.activity?.callId === 'ask-1'), 'the tool row')
    expect(w.d.orch.getTurnState(w.thread.id).phase).toBe('awaiting_input')

    // A parallel sibling tool starts and completes while the question is still unanswered.
    w.claude.emit(toolStart('read-1', 'Read', w.prompt), toolResult('read-1', 'ok'))
    await waitFor(() => w.d.orch.getOrCreateSession(w.thread.id).messages.some((m) => m.activity?.callId === 'read-1' && m.activity.status === 'done'), 'sibling tool done')
    expect(w.d.orch.getTurnState(w.thread.id).phase).toBe('awaiting_input')

    // Streaming text also leaves awaiting_input intact while waiting on the person.
    w.claude.emit(textDelta('still waiting', w.prompt))
    await waitFor(() => w.d.orch.getOrCreateSession(w.thread.id).messages.some((m) => m.role === 'assistant' && m.content.includes('still waiting')), 'streamed text')
    expect(w.d.orch.getTurnState(w.thread.id).phase).toBe('awaiting_input')

    // Once answered, the turn resumes with the latest active phase recorded while waiting.
    w.d.orch.inputAnswered(w.thread.id)
    expect(w.d.orch.getTurnState(w.thread.id)).toMatchObject({ phase: 'streaming', turnId: w.runId })
  })

  it('rebinds awaiting_input to a newer turn started while a pending question is open, and restores that turn on answer', async () => {
    const w = await running()
    const waiter = w.d.questions.requestAnswers([{ id: 'q1', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }], w.thread.id).catch(() => undefined)
    // Simulate a question that opened before the live turn id was bound.
    w.d.orch.setAwaitingInput(w.thread.id)
    ;(w.d.orch as unknown as { setTurnPhase: (threadId: string, phase: string, patch?: Record<string, unknown>) => void })
      .setTurnPhase(w.thread.id, 'tool_running', { turnId: 'run:newer' })
    expect(w.d.orch.getTurnState(w.thread.id)).toMatchObject({ phase: 'awaiting_input', turnId: 'run:newer' })
    w.d.orch.inputAnswered(w.thread.id)
    expect(w.d.orch.getTurnState(w.thread.id)).toMatchObject({ phase: 'tool_running', turnId: 'run:newer' })
    const requestId = w.d.questions.listPendingForThread(w.thread.id)[0]!.requestId
    w.d.questions.settle(requestId, { q1: 'a' }, { kind: 'user' })
    await waiter
  })

  it('clears a queued admission saved behind awaiting_input when setup fails before the turn runs', async () => {
    const w = await running()
    const idleThread = w.d.store.createThread('FailedAdmission')
    const session = w.d.orch.getOrCreateSession(idleThread.id)
    const waiter = w.d.questions.requestAnswers([{ id: 'q1', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }], idleThread.id).catch(() => undefined)
    w.d.orch.setAwaitingInput(idleThread.id)
    const internal = w.d.orch as unknown as {
      publishTurnAdmission: (s: typeof session, runId: string) => void
      clearTurnAdmission: (s: typeof session, runId: string | undefined, stopped: boolean) => void
    }
    internal.publishTurnAdmission(session, 'run:aborted-setup')
    expect(w.d.orch.getTurnState(idleThread.id)).toMatchObject({ phase: 'awaiting_input', turnId: 'run:aborted-setup' })
    internal.clearTurnAdmission(session, 'run:aborted-setup', false)
    w.d.orch.inputAnswered(idleThread.id)
    expect(w.d.orch.getTurnState(idleThread.id).phase).toBe('idle')

    // While turn admission still holds (setup in progress), answering restores queued with the admitted turnId.
    session.turnAdmitted = true
    internal.publishTurnAdmission(session, 'run:in-setup')
    w.d.orch.setAwaitingInput(idleThread.id)
    w.d.orch.inputAnswered(idleThread.id)
    expect(w.d.orch.getTurnState(idleThread.id)).toMatchObject({ phase: 'queued', turnId: 'run:in-setup' })
    internal.clearTurnAdmission(session, 'run:in-setup', false)

    const requestId = w.d.questions.listPendingForThread(idleThread.id)[0]!.requestId
    w.d.questions.settle(requestId, { q1: 'a' }, { kind: 'user' })
    await waiter
  })

  it('a person\'s steer with no queue item (a device with a permission limit) is saved as a queue row bound to the run, and goes in after the command', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    // A device with a limit steers through the same entry a window does (`orchestrator.steer`).
    expect(w.d.orch.steerThreadOrEnqueueExternal(w.thread.id, 'limited device steer', { permissionMode: 'ask' })).toMatchObject({ steered: true })
    // It was saved as a queue row bound to the run, `steering` from the start, with the device's limit: a crash before
    // it is read returns it once (`restartRecovery`, `steer-held-device`).
    const rows = readDurableQueue(w.d.store, w.thread.id)
    expect(rows).toEqual([expect.objectContaining({ content: 'limited device steer', state: 'steering', steerRunId: w.runId, permissionMode: 'ask' })])
    await waitFor(() => w.held() !== undefined, 'waiting for the command')
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the result')
    expect(w.pushed()).toEqual([expect.stringContaining('limited device steer')])
    expect(w.claude.interrupts).toBe(0)
    expect(w.held()).toBeUndefined()
  })

  it('a run-bound steer (`orchestrator.steer` with its run) is saved as a queue row bound to the run, and goes in after the command', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    expect(await w.d.orch.steerRun(w.runId, 'run-bound steer', 'steer-1', w.thread.id)).toMatchObject({ status: 'accepted' })
    // The engine takes it as a durable effect: the row appears once that effect runs.
    await waitFor(() => readDurableQueue(w.d.store, w.thread.id).length === 1, 'the row saved')
    const rows = readDurableQueue(w.d.store, w.thread.id)
    expect(rows).toEqual([expect.objectContaining({ content: 'run-bound steer', state: 'steering', steerRunId: w.runId })])
    await waitFor(() => w.held() !== undefined, 'waiting for the command')
    expect(w.claude.inputs).toHaveLength(1)
    w.claude.emit(toolResult('bash-1'), textDelta('next', w.prompt))
    await waitFor(() => w.claude.inputs.length === 2, 'pushed after the result')
    expect(w.pushed()).toEqual([expect.stringContaining('run-bound steer')])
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

  it('two quick Send nows interrupt once: the second goes in with the first, and the run ends at their answer, never stuck', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    await w.steerSentNow('use pnpm')
    await waitFor(() => w.claude.interrupts === 1 && w.claude.inputs.length === 2, 'the first steer pushed and the interrupt sent')
    // The command is still running (the interrupt has not landed): the second steer is pushed too, with no second interrupt.
    await w.steerSentNow('and run lint')
    await waitFor(() => w.claude.inputs.length === 3, 'the second steer pushed')
    await later(100)
    const [a, b] = [w.claude.uuid(1), w.claude.uuid(2)]
    // The first interrupt lands: the command ends, and Claude Code takes both steers for its next request.
    interruptedCommand(w.claude, 'bash-1', w.prompt)
    w.claude.emit(lifecycle(a, 'started'), lifecycle(b, 'started'), messageStart(b))
    // A second interrupt would abort that request; with one interrupt, the model answers both.
    if (w.claude.interrupts > 1) w.claude.emit(resultFrame({ uuids: [a, b], terminalReason: 'aborted_streaming', error: 'interrupted' }))
    else w.claude.emit(textDelta('pnpm, then lint', b), resultFrame({ uuids: [a, b], text: 'pnpm, then lint' }))
    await waitFor(() => w.d.engine.getActiveRun(w.thread.id) === null, 'the run to end', 5_000)
    await w.first
    await later(300)
    expect(w.claude.interrupts).toBe(1)
    expect(w.d.engine.getRun(w.runId)?.status).toBe('completed')
    expect(cliInputsWith(w.cli, 'use pnpm')).toBe(1)
    expect(cliInputsWith(w.cli, 'and run lint')).toBe(1)
    expect(w.inContext('use pnpm')).toBe(1)
    expect(w.inContext('and run lint')).toBe(1)
    expect(w.d.orch.listQueue(w.thread.id)).toEqual([])
  })

  it('a later steer that cuts the same turn after one that stopped a command is waited past: the run goes on to its answer, and it is sent once', async () => {
    const w = await running()
    w.claude.emit(toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }))
    await later(30)
    // The interrupt ends the command, then Claude Code takes the steer and the model answers it; the turn goes on.
    w.claude.onInterrupt = (process) => {
      setTimeout(() => {
        interruptedCommand(process, 'bash-1', w.prompt)
        process.emit(lifecycle(process.uuid(1), 'started'), messageStart(process.uuid(1)), textDelta('switching to pnpm', process.uuid(1)))
      }, 0)
    }
    await w.steerSentNow('use pnpm instead')
    await waitFor(() => w.inContext('use pnpm instead') === 1, 'the first steer answered')
    await later(100)
    // A second steer cuts in while the model writes: Claude Code aborts the request, with no queued_turn_count.
    await w.steer('also run lint')
    await waitFor(() => w.claude.inputs.length === 3, 'the second steer pushed')
    w.claude.emit(resultFrame({ uuids: [w.claude.uuid(1)], terminalReason: 'aborted_streaming', error: 'interrupted' }))
    await later(200)
    // Not the late-steer cancel: the run waits for the second steer's own result.
    expect(w.claude.cancelAsyncCalls).toEqual([])
    expect(w.d.engine.getActiveRun(w.thread.id)?.runId).toBe(w.runId)
    answerSteer(w.claude, w.claude.uuid(2), 'running lint too')
    await w.first
    await waitFor(() => w.d.engine.getActiveRun(w.thread.id) === null, 'the run to end')
    await later(300)
    expect(w.d.engine.getRun(w.runId)?.status).toBe('completed')
    expect(cliInputsWith(w.cli, 'also run lint')).toBe(1)
    expect(cliInputsWith(w.cli, 'use pnpm instead')).toBe(1)
    expect(w.inContext('also run lint')).toBe(1)
    expect(w.d.orch.listQueue(w.thread.id)).toEqual([])
    expect(w.claude.interrupts).toBe(1)
  })

  it('Send now during two commands whose task stops fail interrupts the turn once', async () => {
    const w = await running()
    w.claude.stopTaskFails = true
    w.claude.emit(
      toolStart('bash-1', 'Bash', w.prompt), toolUse('bash-1', 'Bash', { command: 'sleep 30' }), taskStarted('bash-1', 'task-1'),
      toolStart('bash-2', 'Bash', w.prompt), toolUse('bash-2', 'Bash', { command: 'sleep 30' }), taskStarted('bash-2', 'task-2')
    )
    await later(30)
    await w.steerSentNow('stop both')
    await waitFor(() => w.claude.stoppedTasks.length === 2, 'both stops tried')
    await later(250)
    expect(w.claude.interrupts).toBe(1)
  })

  it.each(['WebFetch', 'WebSearch'])('Send now during %s pushes the steer with no interrupt: the push alone ends it (S1), and background work keeps running', async (tool) => {
    const w = await running()
    w.claude.emit(toolStart('web-1', tool, w.prompt), toolUse('web-1', tool, tool === 'WebFetch' ? { url: 'https://example.com' } : { query: 'steer hold' }))
    await later(30)
    await w.steerSentNow('skip the page')
    await waitFor(() => w.claude.inputs.length === 2, 'pushed')
    await later(250)
    expect(w.pushed()).toEqual([expect.stringContaining('skip the page')])
    expect(w.claude.interrupts).toBe(0)
    expect(w.claude.stoppedTasks).toEqual([])
  })
})

/** How many messages sent to Claude Code, in every process, carry `text`. */
function cliInputsWith(cli: FakeClaudeCli, text: string): number {
  return cli.processes.reduce((count, process) => count + process.inputs.filter((_, index) => process.text(index).includes(text)).length, 0)
}
