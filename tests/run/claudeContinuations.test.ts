/**
 * Issue #142: a Claude subagent's background helper outlives its turn, and the parent hears about
 * the helper's result through a continuation run of the subagent. A real orchestrator, run engine,
 * effect worker, Claude adapter and provider service; only the Claude Code process is replaced
 * (`FakeClaudeCli`). The parent is a scripted adapter.
 */
import { startersOf } from '../../src/shared/access'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import { chainIdOf } from '../../src/mms/run/AgentChains'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { scheduledReceiptId, webhookOccurrenceKey } from '../../src/mms/scheduled/ScheduledJobStore'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { FakeClaudeCli, notification, resultFrame, roster, taskStarted, textDelta } from './fakeClaudeCli'
import { holdTurnStarts, CLAUDE, PI, phase6Daemon, waitFor } from './phase6Fixture'
import { ScriptedPi, type Json } from './subagentWorld'

describe('Claude background helpers through the orchestrator (issue #142)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await Promise.resolve(stop()).catch(() => undefined)
    vi.restoreAllMocks()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** Holds the making of the next continuation run until `release`, so a test decides what happens meanwhile. */
  const holdContinuationRun = (d: { engine: { dispatch: (command: never) => Promise<unknown> } }) => {
    const dispatch = d.engine.dispatch.bind(d.engine)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(d.engine as never, 'dispatch').mockImplementation((async (command: { kind: string; source?: string }) => {
      if (command.kind === 'send' && command.source === 'provider-continuation') await gate
      return dispatch(command as never)
    }) as never)
    return release
  }

  /** The parent starts the Claude subagent "Builder", whose first turn starts a background shell and ends. */
  const scene = async (options: { manager?: ThreadRuntimeManager; mcp?: boolean; wakeDeadlineMs?: number } = {}) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-claude-helpers-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const binary = join(home, 'claude')
    // `delegate_task` starts only an entry the picker lists as ready, and the picker's check runs
    // `claude --version`; turns themselves run on `FakeClaudeCli`.
    // On Windows, an npm-style shim that Mousse resolves to node and the script beside it.
    if (process.platform === 'win32') {
      writeFileSync(join(home, 'claude.js'), "console.log('2.1.291 (Claude Code)')\n")
      writeFileSync(binary, 'exec node "$basedir/claude.js" "$@"\n')
    } else writeFileSync(binary, "#!/bin/sh\necho '2.1.291 (Claude Code)'\n")
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))

    let signInGate: Promise<void> = Promise.resolve()
    const holdSignIn = (): (() => void) => {
      let open!: () => void
      signInGate = new Promise<void>((resolve) => { open = resolve })
      return () => { signInGate = Promise.resolve(); open() }
    }
    const cli = new FakeClaudeCli()
    cli.pid = 4242
    cli.reply = (message, process) => {
      const text = process.text(process.inputs.length - 1)
      if (text.includes('Review Builder')) process.emit(roster({ id: 'build-1' }))
      process.answer(String(message.uuid), 'Started the build.')
    }
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      // The gateway resumes a native session only when it can tell which account the turn runs as. The test
      // setup strips every credential the launching shell has, so the account is a fake key set here.
      baseEnv: () => ({ ...process.env, ANTHROPIC_API_KEY: 'sk-ant-api03-fake-local' }),
      query: cli.query,
      ...(options.wakeDeadlineMs ? { live: { wakeDeadlineMs: options.wakeDeadlineMs } } : {}),
      reap: async () => 'ended',
      // A test can hold the sign-in check every turn makes before it pushes its prompt.
      runAuth: vi.fn(async () => {
        await signInGate
        return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
      })
    })
    stops.push(() => service.stop())

    const out: Json = {}
    let parentId = ''
    const parentTurns: string[] = []
    const parentAdapter = new ScriptedPi(async (input, delegation: DelegationToolHost | undefined) => {
      if (input.threadId !== parentId) throw new Error('only the parent runs on the scripted adapter')
      parentTurns.push(input.prompt)
      if (input.prompt === 'go')
        out.builder = await delegation!.delegateTask(
          { prompt: 'Review Builder', title: 'Builder', workspace: 'shared', role: 'research', instanceId: 'claude', model: 'sonnet' } as never,
          { toolCallId: 'start:Builder' }
        )
      return 'Parent done.'
    })
    // The `claude` instance runs on this service through the real driver, live host included.
    const instances = withBuiltInAgents()
    instances.setEntry('claude', { driver: 'claude', enabled: true, config: { binaryPath: binary } })
    const d = phase6Daemon(home, [parentAdapter], { drivers: [claudeCodeDriver({ builtIn: () => service })], instances })
    stops.push(d.stop)
    if (options.mcp) {
      const credentials = new McpCredentials(d.engine.store)
      const server = new MousseMcpServer({ credentials, registry: d.orch.mcpToolRegistry() })
      await server.start()
      d.orch.setMcpAttachment(server)
      stops.push(() => server.stop())
    }
    if (options.manager) d.orch.setRuntimeManager(options.manager)
    const parent = d.store.createThread('Parent')
    parentId = parent.id
    const reconciler = new Reconciler({ store: d.engine.store, outbox: d.engine.outbox, tools: d.engine.tools, capabilitiesFor: (id) => d.orch.capabilitiesForThread(id) })

    await d.orch.send('go', false, { starter: 'local', threadId: parent.id, clientRequestId: 'go' })
    const builder = out.builder as Json
    expect(builder.childRunId, JSON.stringify(builder)).toBeTruthy()
    await waitFor(() => d.engine.getRun(builder.childRunId)?.status === 'completed', 'the Builder\'s first turn')
    const task = () => d.engine.delegations.get(builder.delegationId)!
    const callMousse = async (name: string, args: Record<string, unknown> = {}) => {
      const options = cli.last.options
      // The server as Claude Code was given it, over its input (#358).
      const server = (cli.last.mcpServers as Record<string, { url: string; headers: { Authorization: string } }>).mousse
      // Claude runs Mousse's PreToolUse hook before each call; the input the hook returns (stamped
      // with the turn's token) is what reaches the server.
      const hooked = await options.hooks!.PreToolUse![0].hooks[0](
        { hook_event_name: 'PreToolUse', tool_name: `mcp__mousse__${name}`, tool_input: args, tool_use_id: `use-${name}` } as never,
        `use-${name}`,
        { signal: new AbortController().signal }
      ) as { hookSpecificOutput?: { updatedInput?: Record<string, unknown> } }
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { Authorization: server.headers.Authorization, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: hooked.hookSpecificOutput?.updatedInput ?? args } })
      })
      return await response.json() as { result?: unknown; error?: { message: string; data?: { reason?: string } } }
    }
    return { d, cli, service, parent, builder, task, reconciler, parentTurns, callMousse, holdSignIn, childThread: builder.childThreadId as string }
  }

  it.each([
    { pick: { ...CLAUDE, model: 'opus' }, closesProcess: false },
    { pick: PI, closesProcess: true }
  ])('stops a background agent on a model change to $pick.model', async ({ pick, closesProcess }) => {
    const s = await scene()
    const launchedAt = new Date().toISOString()
    const callId = 'native-helper-call'
    s.d.orch.getOrCreateSession(s.childThread).messages.push({
      id: 'native-helper-row', role: 'system', kind: 'mcp_tool_call', timestamp: launchedAt, content: '',
      activity: { id: 'native-helper-row', kind: 'subagent', callId, toolName: 'Agent', nativeId: 'helper', background: true, status: 'done', summary: 'Running in the background', startedAt: launchedAt }
    })
    s.cli.last.emit(taskStarted(callId, 'helper', { is_backgrounded: true }), roster({ id: 'build-1' }, { id: 'helper', type: 'local_agent' }))
    s.d.orch.setThreadModelOverride(s.childThread, pick)
    expect(s.cli.last.stoppedTasks).toEqual(closesProcess ? [] : ['helper'])
    expect(s.cli.last.interrupts).toBe(0)
    await waitFor(() => s.d.orch.getMessages(s.childThread).find((message) => message.id === 'native-helper-row')?.activity?.status === 'interrupted', 'the helper stop notification')
    expect(s.cli.last.closed).toBe(closesProcess)
    expect(s.service.hasBackgroundWork(s.childThread)).toBe(!closesProcess)
    if (closesProcess) return
    await s.d.orch.send('switch', false, { starter: 'local', threadId: s.childThread, clientRequestId: 'switch' })
    expect(s.d.engine.listRuns(s.childThread).some((run) => run.status === 'failed')).toBe(false)
    expect(s.cli.processes).toHaveLength(1)
    expect(s.cli.last.flagSettings).toEqual([{ model: 'opus', effortLevel: null }])
    expect(s.service.hasBackgroundWork(s.childThread)).toBe(true)
  })

  it('a message sent between the wake report and the continuation\'s effect queues behind it, and both turns complete in order', async () => {
    const s = await scene()
    const order: string[] = []
    s.cli.reply = (message, process) => {
      const text = process.text(process.inputs.length - 1)
      order.push(text.includes('typed meanwhile') ? 'typed' : 'other')
      process.answer(String(message.uuid), 'typed answer')
    }
    // The wake report and a message typed right after it, while the continuation's run is still being made.
    const release = holdContinuationRun(s.d)
    s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
    await waitFor(() => (s.d.orch as any).pendingContinuations.size === 1, 'the wake report to reach the host')
    const typed = s.d.orch.send('typed meanwhile', false, { starter: 'local', threadId: s.childThread, clientRequestId: 'typed-1', source: 'gui' })
    typed.catch(() => undefined)
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'gui'), 'the typed message to be recorded')
    release()
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'provider-continuation'), 'the continuation run')
    s.cli.last.emit(resultFrame({ text: 'The report is read.', origin: 'task-notification' }))
    // The typed message was queued (the thread was the continuation's), not run first.
    expect((await typed).queued).toBe(true)
    const both = () => s.d.engine.listRuns(s.childThread).filter((run) => run.source === 'provider-continuation' || run.source === 'gui')
    await waitFor(() => both().length === 2 && both().every((run) => run.status === 'completed'), 'both turns to complete')
    const continuation = both().find((run) => run.source === 'provider-continuation')!
    const typedRun = both().find((run) => run.source === 'gui')!
    // The continuation went first and the typed turn started once it was over.
    expect(continuation.completedAt! <= typedRun.startedAt!).toBe(true)
    expect(order).toEqual(['typed'])
  }, 30_000)

  it('a turn in which a helper finished can ask to archive its thread, and the thread is archived once it ends', async () => {
    const s = await scene({ mcp: true })
    let answer: Awaited<ReturnType<typeof s.callMousse>> | undefined
    s.cli.reply = async (message, process) => {
      // The helper ends while the turn runs, so the turn reads its result; it is owed until the turn has ended.
      process.emit(textDelta('waiting for the build'), notification('build-1'), roster())
      expect(s.service.hasBackgroundWork(s.childThread)).toBe(true)
      answer = await s.callMousse('thread_archive')
      process.answer(String(message.uuid), 'Done.')
    }
    await s.d.orch.send('archive yourself once done', false, { starter: 'local', threadId: s.childThread, clientRequestId: 'archive-1', source: 'gui' })
    expect(JSON.stringify(answer)).toContain('after_this_turn')
    await waitFor(() => Boolean(s.d.store.getThread(s.childThread)?.archivedAt), 'the thread to be archived')
  }, 30_000)

  it('a Steer sent while the turn Claude started itself waits for its run reaches that turn while it still writes', async () => {
    const s = await scene()
    // Claude reads the helper's report and starts writing; the continuation's run is made but its turn waits in the lane.
    const releaseLane = holdTurnStarts(s.d.engine, s.childThread)
    s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'provider-continuation'), 'the continuation run')
    const continuation = s.d.engine.listRuns(s.childThread).find((run) => run.source === 'provider-continuation')!
    // The steer is the continuation's, not the run that ended before it.
    const steered = s.d.orch.steerThreadOrEnqueue(s.childThread, 'use pnpm', { starter: 'local' })
    expect(steered).toMatchObject({ steered: true })
    expect(s.d.orch.listQueue(s.childThread).find((item) => item.id === steered.item!.id)).toMatchObject({ intent: 'steer', steerRunId: continuation.runId })
    releaseLane()
    // Pushed into Claude's turn while it still writes: no result has come yet.
    const process = s.cli.last
    await waitFor(() => process.inputs.some((_, index) => process.text(index).includes('use pnpm')), 'the steer to reach Claude\'s turn')
    // Pushed into the turn Claude started (its own message), never as a prompt of a turn of its own.
    const steerIndex = process.inputs.findIndex((_, index) => process.text(index).includes('use pnpm'))
    expect(process.inputs[steerIndex]).toMatchObject({ priority: 'now' })
    // Claude answers it in the same turn; nothing runs it again as a turn of its own.
    await waitFor(() => s.d.engine.getRun(continuation.runId)?.status === 'completed', 'the continuation to complete')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(s.d.engine.listRuns(s.childThread).filter((run) => run.source !== 'provider-continuation' && run.startedAt! > continuation.startedAt!)).toEqual([])
  }, 30_000)

  it('Stop aimed at a stale run id leaves the process alone when a continuation run is already claimed by the worker', async () => {
    const s = await scene()
    const [older] = s.d.engine.listRuns(s.childThread)
    await s.d.worker.stop()
    // A continuation run whose turn.start effect is claimed (running) but whose run is still queued: it is inside the turn.
    const queued = s.d.engine.store.createRun({ starter: 'local', threadId: s.childThread, source: 'provider-continuation', clientRequestId: 'continuation:claimed' })
    s.d.engine.outbox.enqueue({ threadId: s.childThread, runId: queued.runId, kind: 'turn.start', payload: { kind: 'continuation', threadId: s.childThread, runId: queued.runId, continuationId: 'none', note: 'x' } })
    const claimed = s.d.engine.outbox.claimNext(s.d.engine.leaseOwner, new Date().toISOString())
    expect(claimed?.runId).toBe(queued.runId)
    const result = await s.d.orch.abortRun(older.runId, 'stale-stop-claimed', s.childThread)
    expect(result.status).toBe('ignored')
    expect(s.cli.last.closed).toBe(false)
    s.d.engine.markTerminal(queued.runId, 'cancelled')
  })

  it('the owner of a passed admission is not restored over an admission something else took meanwhile', async () => {
    const s = await scene()
    const session = s.d.orch.getOrCreateSession(s.childThread)
    // After the continuation's turn ends, a queue drain has already re-admitted the thread for its own run.
    const orch = s.d.orch as any
    const real = orch.runTurnOnSession.bind(orch)
    vi.spyOn(orch, 'runTurnOnSession').mockImplementation((async (...args: unknown[]) => {
      const response = await real(...args)
      session.turnAdmitted = true
      session.admissionRunId = 'queued-drain-run'
      return response
    }) as never)
    const releaseStarts = holdTurnStarts(s.d.engine, s.childThread)
    const sent = await s.d.engine.dispatch({ kind: 'send', starter: 'local', threadId: s.childThread, clientRequestId: 'admitted-2', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send refused')
    session.turnAdmitted = true
    session.admissionRunId = sent.runId
    s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'provider-continuation'), 'the continuation run')
    // The admitted turn's effect is made after the continuation's, and waits (its own delay).
    s.d.engine.outbox.enqueue({ threadId: s.childThread, runId: sent.runId, kind: 'turn.start', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { runId: sent.runId, threadId: s.childThread, input: { content: 'x', mode: 'agent' } } })
    s.cli.last.emit(resultFrame({ text: 'The report is read.', origin: 'task-notification' }))
    releaseStarts()
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'provider-continuation' && run.status === 'completed'), 'the continuation to complete')
    expect(session.admissionRunId).toBe('queued-drain-run')
    session.turnAdmitted = false
    s.d.engine.markTerminal(sent.runId, 'cancelled')
  }, 40_000)

  /** The tools Mousse recorded under `runId`. */
  const toolsOf = (s: { d: { engine: { tools: { listForRun(runId: string): Array<{ tool: string }> } } } }, runId: string) =>
    s.d.engine.tools.listForRun(runId).map((invocation) => invocation.tool)

  it('a finished task Claude never answers leaves its row and no words in the agent\'s name; an answer that comes later is shown', async () => {
    const s = await scene({ wakeDeadlineMs: 50 })
    const before = s.d.orch.getMessages(s.childThread).length
    const added = () => s.d.orch.getMessages(s.childThread).slice(before).map((message) => (message.backgroundNotice ? `row: ${message.backgroundNotice.map((item) => item.description).join()}` : `${message.role}: ${message.content}`))
    const completed = () => s.d.engine.listRuns(s.childThread).filter((run) => run.status === 'completed').length
    const runs = completed()
    s.cli.last.emit(notification('build-1'))
    await waitFor(() => completed() === runs + 1, 'the unanswered turn')
    expect(added()).toEqual(['row: task build-1'])
    expect(s.service.hasBackgroundWork(s.childThread)).toBe(false)
    s.cli.last.emit(textDelta('The build passed.'), resultFrame({ text: 'The build passed.', origin: 'task-notification' }))
    await waitFor(() => completed() === runs + 2, 'the late answer')
    expect(added()).toEqual(['row: task build-1', 'row: task build-1', 'assistant: The build passed.'])
  }, 30_000)

  it('a turn Claude starts carries on the run whose task it reports on, whichever ran in the thread since', async () => {
    const s = await scene()
    const runs = () => s.d.engine.listRuns(s.childThread)
    s.cli.reply = (message, process) => {
      if (process.text(process.inputs.length - 1).includes('Hooked')) process.emit(roster({ id: 'build-1' }, { id: 'build-2' }))
      process.answer(String(message.uuid), 'Started another build.')
    }
    await s.d.orch.send('Hooked', false, { starter: 'local', threadId: s.childThread, clientRequestId: scheduledReceiptId('job-1', webhookOccurrenceKey('delivery-1')), source: 'schedule' })
    const [hooked] = runs()
    await s.d.orch.send('Typed since', false, { starter: 'local', threadId: s.childThread, clientRequestId: 'typed-since', source: 'gui' })
    const reported = async (taskId: string) => {
      const known = new Set(runs().map((run) => run.runId))
      s.cli.last.emit(notification(taskId), textDelta('reading'), resultFrame({ text: `${taskId} is read.`, origin: 'task-notification' }))
      const turn = () => runs().find((run) => !known.has(run.runId))
      await waitFor(() => turn()?.status === 'completed', `the turn for ${taskId}`)
      const { source, outcome } = turn()!
      return { source, carriesOn: outcome?.noticeRuns, chain: outcome?.agentChain, webhookRooted: outcome?.webhookRooted }
    }
    const first = s.builder.childRunId as string
    const list = (...ids: string[]) => s.d.orch.setProviderBackgroundTasks(s.childThread, ids.map((id) => ({ id, kind: 'command' as const, description: id })))
    // `build-1`, the first run's, is still at work and may report into the same turn.
    expect(await reported('build-2')).toEqual({ source: 'provider-continuation', carriesOn: [hooked!.runId, first], chain: `chain:${hooked!.runId}`, webhookRooted: true })
    // A provider that names no task once it ended, before it starts its turn.
    list()
    expect(await reported('build-1')).toEqual({ source: 'provider-continuation', carriesOn: [first], chain: chainIdOf(s.d.engine.store, first), webhookRooted: false })
    // One it never named is the thread's latest run's.
    const latest = runs()[0]!.runId
    expect(await reported('build-3')).toMatchObject({ carriesOn: [latest], webhookRooted: false })
    // A task may report more than once. Listed again, it is the work of the run that lists it now, and so is what it starts.
    expect(await reported('build-2')).toMatchObject({ carriesOn: [hooked!.runId], webhookRooted: true })
    const again = runs()[0]!.runId
    list('build-1')
    await s.d.orch.send('Typed again', false, { starter: 'local', threadId: s.childThread, clientRequestId: 'typed-again', source: 'gui' })
    list('build-1', 'build-4')
    list('build-4')
    expect(await reported('build-4')).toMatchObject({ carriesOn: [again], webhookRooted: true })
  }, 30_000)

  it('a turn Claude starts for a task nobody listed came from every device the thread\'s runs did', async () => {
    const s = await scene()
    const LAPTOP = `nod_${'8'.repeat(26)}`
    const runs = () => s.d.engine.listRuns(s.childThread)
    const whose = async (taskId: string) => {
      const known = new Set(runs().map((run) => run.runId))
      s.cli.last.emit(notification(taskId), textDelta('reading'), resultFrame({ text: `${taskId} is read.`, origin: 'task-notification' }))
      const turn = () => runs().find((run) => !known.has(run.runId))
      await waitFor(() => turn()?.status === 'completed', `the turn for ${taskId}`)
      return turn()!.starter
    }
    const list = (...ids: string[]) => s.d.orch.setProviderBackgroundTasks(s.childThread, ids.map((id) => ({ id, kind: 'command' as const, description: id })))
    const first = s.d.engine.getRun(s.builder.childRunId as string)!.starter
    list()
    expect(await whose('never-listed'), 'one starter in the thread').toBe(first)
    await s.d.orch.send('Typed there', false, { threadId: s.childThread, clientRequestId: 'typed-there', source: 'gui', starter: LAPTOP as never })
    const both = [LAPTOP, first].sort()
    expect(startersOf(await whose('never-listed-2')).sort(), 'the latest run is from the laptop, an earlier one is not').toEqual(both)
    // Listed with no turn running and none at work: which run started it is a guess too, also once it reports.
    list('late')
    expect(startersOf(await whose('late')).sort()).toEqual(both)
    list()
    expect(await whose('build-1'), 'one whose run is known').toBe(first)
  }, 30_000)

  it('a tool call of a second continuation queued behind the first waits for its own run, not the first one', async () => {
    const s = await scene({ mcp: true })
    ;(s.d.orch as any).continuationCallWaitMs = 80
    // The second continuation's effect looks at the thread again soon after the first one ends.
    ;(s.d.orch as any).wakeBusyDeferMs = 50
    const releaseStarts = holdTurnStarts(s.d.engine, s.childThread)
    // Claude runs the first wake to its result before Mousse runs it; then a second helper's wake starts.
    s.cli.last.emit(notification('build-1'), textDelta('first'), resultFrame({ text: 'first done', origin: 'task-notification' }))
    s.cli.last.emit(notification('build-2'), textDelta('second'))
    await waitFor(() => s.d.engine.listRuns(s.childThread).filter((run) => run.source === 'provider-continuation').length === 2, 'both continuation runs')
    const call = s.callMousse('task_list')
    await new Promise((resolve) => setTimeout(resolve, 400))
    releaseStarts()
    // Newest first.
    const [second, first] = s.d.engine.listRuns(s.childThread).filter((run) => run.source === 'provider-continuation')
    await waitFor(() => s.d.engine.getRun(first.runId)?.status === 'completed', 'the first continuation run to complete', 15_000)
    const response = await call
    expect(response.error).toBeUndefined()
    expect(toolsOf(s, second.runId)).toContain('task_list')
    expect(toolsOf(s, first.runId)).not.toContain('task_list')
    s.cli.last.emit(resultFrame({ text: 'second done', origin: 'task-notification' }))
    await waitFor(() => s.d.engine.getRun(second.runId)?.status === 'completed', 'the second continuation run to complete')
  }, 40_000)

  it('a queue drain that holds the admission across the await that makes its run does not deadlock behind a continuation', async () => {
    const s = await scene()
    const orch = s.d.orch as any
    // A deferred continuation looks at the thread again quickly.
    orch.wakeBusyDeferMs = 50
    const real = orch.ensureQueueItemRun.bind(orch)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(orch, 'ensureQueueItemRun').mockImplementation((async (item: unknown) => {
      await gate
      return real(item)
    }) as never)
    s.cli.reply = (message, process) => process.answer(String(message.uuid), 'queued answer')
    const session = s.d.orch.getOrCreateSession(s.childThread)
    orch.enqueueForThread(s.childThread, { content: 'queued message', mode: 'agent' }, { starter: 'local', source: 'gui' })
    orch.scheduleQueueDrain(session)
    await waitFor(() => session.turnAdmitted, 'the drain to reserve the admission')
    // A helper's wake is reported while the drain waits for its run record: its effect enters the lane first.
    s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'provider-continuation'), 'the continuation run')
    // Its effect ran once and was deferred (the drain holds the thread); the deferral is over when the drain goes on.
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    s.cli.last.emit(resultFrame({ text: 'The report is read.', origin: 'task-notification' }))
    // Nothing nudges the worker here: it wakes for the deferred continuation by itself, not at its 30 s poll.
    await waitFor(() => {
      const runs = s.d.engine.listRuns(s.childThread).filter((run) => run.source === 'provider-continuation' || run.source === 'queue' || run.source === 'gui')
      return runs.length === 2 && runs.every((run) => run.status === 'completed')
    }, 'both turns to complete', 8_000)
    const runs = s.d.engine.listRuns(s.childThread)
    const continuation = runs.find((run) => run.source === 'provider-continuation')!
    const queued = runs.find((run) => run.source !== 'provider-continuation' && run.source !== 'delegation')!
    expect(continuation.completedAt! <= queued.startedAt!).toBe(true)
  }, 40_000)

  it('a Stop of the turn Claude started itself stops the message that was admitted before it and waits behind it', async () => {
    const s = await scene()
    const orch = s.d.orch as any
    orch.wakeBusyDeferMs = 50
    const real = orch.ensureQueueItemRun.bind(orch)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(orch, 'ensureQueueItemRun').mockImplementation((async (item: unknown) => { await gate; return real(item) }) as never)
    const session = s.d.orch.getOrCreateSession(s.childThread)
    orch.enqueueForThread(s.childThread, { content: 'queued message', mode: 'agent' }, { starter: 'local', source: 'gui' })
    orch.scheduleQueueDrain(session)
    await waitFor(() => session.turnAdmitted, 'the drain to reserve the admission')
    s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
    const run = (source: string) => s.d.engine.listRuns(s.childThread).find((entry) => entry.source === source)
    await waitFor(() => run('provider-continuation') !== undefined, 'the continuation run')
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    await waitFor(() => run('provider-continuation')!.status === 'running', 'the continuation to run')
    expect(run('gui')?.status).toBe('queued')
    await s.d.orch.stopThread(s.childThread, 'user')
    await waitFor(() => !s.d.orch.isActiveTurnRunning(s.childThread), 'the thread to be idle')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(run('gui')).toMatchObject({ status: 'queued', startedAt: null })
    expect(s.d.orch.listQueue(s.childThread).map((item) => [item.content, item.state, item.heldAfterStop])).toEqual([['queued message', 'pending', true]])
  }, 40_000)

  it('an admission held by something the engine does not schedule is not passed: the continuation waits', async () => {
    const s = await scene()
    const session = s.d.orch.getOrCreateSession(s.childThread)
    ;(s.d.orch as any).wakeBusyDeferMs = 50
    // A queue drain or a remote turn holds the admission; no run of the engine owns it.
    session.turnAdmitted = true
    session.admissionRunId = undefined
    s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
    await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'provider-continuation'), 'the continuation run')
    // Some other turn.start is pending on the thread (that alone must not make the admission passable).
    const other = await s.d.engine.dispatch({ kind: 'send', starter: 'local', threadId: s.childThread, clientRequestId: 'unrelated-1', source: 'gui' })
    if (other.status !== 'accepted') throw new Error('send refused')
    s.d.engine.outbox.enqueue({ threadId: s.childThread, runId: other.runId, kind: 'turn.start', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { runId: other.runId, threadId: s.childThread, input: { content: 'x', mode: 'agent' } } })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(s.d.engine.listRuns(s.childThread).find((run) => run.source === 'provider-continuation')?.status).toBe('queued')
    // Cleanup: the run the unrelated effect belongs to is cancelled, and the admission is freed.
    s.d.engine.markTerminal(other.runId, 'cancelled')
    session.turnAdmitted = false
  }, 40_000)

  type Dispatch = (command: never) => Promise<{ status: string; runId?: string; reason?: string }>
  describe.each([
    ['the run cannot be recorded', (real: Dispatch): Dispatch => async (command: { kind: string; source?: string }) => {
      if (command.kind === 'send' && command.source === 'provider-continuation') {
        await new Promise((resolve) => setTimeout(resolve, 150))
        throw new Error('the engine is unavailable')
      }
      return real(command as never)
    }],
    ['the run is cancelled before it starts', (real: Dispatch, cancel: (runId: string) => void): Dispatch => async (command: { kind: string; source?: string }) => {
      if (command.kind === 'send' && command.source === 'provider-continuation') await new Promise((resolve) => setTimeout(resolve, 150))
      const result = await real(command as never)
      if (command.kind === 'send' && command.source === 'provider-continuation' && result.status === 'accepted') {
        // Cancelled in the same tick the run is made, before its effect can start it.
        cancel(result.runId!)
      }
      return result
    }]
  ] as const)('when %s', (_label, wrap) => {
    it('the reservation is released, and a message typed meanwhile runs', async () => {
      const s = await scene()
      const real = s.d.engine.dispatch.bind(s.d.engine) as unknown as Dispatch
      vi.spyOn(s.d.engine, 'dispatch').mockImplementation(wrap(real, (runId) => s.d.engine.markTerminal(runId, 'cancelled')) as never)
      s.cli.last.emit(notification('build-1'), textDelta('reading the report'))
      await waitFor(() => (s.d.orch as any).pendingContinuations.size === 1, 'the wake report to reach the host')
      const session = s.d.orch.getOrCreateSession(s.childThread)
      expect(session.turnAdmitted).toBe(true)
      s.cli.reply = (message, process) => process.answer(String(message.uuid), 'typed answer')
      const typed = await s.d.orch.send('typed meanwhile', false, { starter: 'local', threadId: s.childThread, clientRequestId: 'typed-3', source: 'gui' })
      expect(typed.queued).toBe(true)
      await waitFor(() => s.d.engine.listRuns(s.childThread).some((run) => run.source === 'gui' && run.status === 'completed'), 'the typed message to run after the reservation was released', 20_000)
      expect((s.d.orch as any).pendingContinuations.size).toBe(0)
      expect(session.turnAdmitted).toBe(false)
      expect(session.admissionRunId).toBeUndefined()
    }, 40_000)
  })
})
