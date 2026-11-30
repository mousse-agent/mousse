/**
 * A thread's agent archives its own thread when the user asks it to ("archive yourself when done"): a real
 * `OrchestratorService`, Run Engine and effect worker, with a scripted provider whose turn calls `thread_archive`
 * through the Mousse MCP registry, as a provider does. The thread is archived only after the turn ends well, through the
 * app's own Archive; a turn that fails or is stopped, or a turn no person started leave it open. Anything an archive
 * would stop (a queued message, a subagent's queued turn, the provider's background work, a background command, a
 * wake-up) refuses the call when it is already there, and keeps the thread open at the turn's end when it came after,
 * with what it is recorded on the thread (`Thread.archiveKept`). Another thread it names is archived at once. The
 * person's Archive (`threads.archive`) reads the same check: refused (`thread_busy`) unless Stop and archive (`force`).
 */
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { ThreadMonitors } from '../../src/mms/monitors/ThreadMonitors'
import { ThreadWakes } from '../../src/mms/wakes/ThreadWakes'
import { dispatchMethod } from '../../src/mms/protocol/handlers'
import type { Thread } from '../../src/shared/types'
import { appTurn } from './appToolsFixture'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const MODEL = { llmProvider: 'claude-subscription', model: 'vendor-model' }

/** What the scripted turn does after it called `thread_archive`. */
type After = 'reply' | 'fail' | 'hold'

/** A provider whose turn for a prompt starting with "archive" calls `thread_archive`, then does `after`. */
class ArchivingAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly prompts: string[] = []
  /** What each `thread_archive` call answered, in order. */
  readonly answers: Array<{ text: string; isError?: boolean }> = []
  after: After = 'reply'
  /** Called with the turn's thread before its `thread_archive` call. */
  beforeArchive: ((threadId: string) => Promise<void> | void) | undefined
  /** Called with the turn's ids once its `thread_archive` answered, before the turn goes on. */
  onArchived: ((threadId: string) => Promise<void> | void) | undefined
  /** Lets a turn for a prompt starting with "wait" end with its reply; it waits until then. */
  release: (() => void) | undefined
  constructor(private readonly daemon: () => Phase6Daemon) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    if (input.prompt.startsWith('archive')) {
      const orch = this.daemon().orch
      if (!orch.appToolTurns.get(input.runId)) orch.appToolTurns.register(appTurn({ threadId: input.threadId, runId: input.runId }))
      await this.beforeArchive?.(input.threadId)
      const answer = await orch.mcpToolRegistry().call('thread_archive', {}, {
        credential: { threadId: input.threadId, runId: input.runId, provider: 'claude', accessLevel: 'lineage', binding: 'drained_turn', current: () => true },
        toolCallId: `call-${this.prompts.length}`,
        signal: input.signal
      }).catch((error: Error) => ({ text: error.message, isError: true }))
      this.answers.push(answer)
      await this.onArchived?.(input.threadId)
      if (this.after === 'fail') throw new Error('provider failed')
      if (this.after === 'hold') {
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) resolve()
          else input.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return { text: '', aborted: true, modelName: 'Scripted', totalResponseTimeMs: 1, contextSignature: 'scripted', nativeMessages: [], providerRef }
      }
    }
    if (input.prompt.startsWith('wait')) {
      await new Promise<void>((resolve) => {
        this.release = resolve
        if (input.signal.aborted) resolve()
        else input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      if (input.signal.aborted) return { text: '', aborted: true, modelName: 'Scripted', totalResponseTimeMs: 1, contextSignature: 'scripted', nativeMessages: [], providerRef }
    }
    const text = `reply to ${input.prompt}`
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    host.context.nativeHistoryAfterTurn(text)
    return { text, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

describe('a thread\'s agent archives its own thread when its turn ends', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** A background command's process that runs until the test ends it. */
  class FakeChild extends EventEmitter {
    readonly stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
    readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
    pid = 4242
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
  }

  const world = () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-archive-own-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new ArchivingAdapter(() => d)
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Done work', project.id)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    // What the thread's agent leaves running (`background_run`, `wake`), as the profile wires them.
    const monitors = new ThreadMonitors({
      env: () => ({ PATH: '/usr/bin' }),
      post: () => undefined,
      changed: (threadId) => d.orch.backgroundWorkChanged(threadId),
      spawn: () => new FakeChild() as unknown as ChildProcess,
      kill: () => undefined,
      platform: 'linux'
    })
    d.orch.setMonitors(monitors)
    const wakes = new ThreadWakes({
      file: join(home, 'thread-wakes.json'),
      post: () => undefined,
      threadState: () => { throw new Error('no wake here waits on a thread') },
      pullRequestState: async () => ({ none: true }),
      personLastWroteAt: () => undefined,
      threadExists: (threadId) => Boolean(d.store.getThread(threadId))
    })
    d.orch.setThreadWakes(wakes)
    const devServer = () => monitors.startBackground({ threadId: thread.id, description: 'dev server', command: 'npm run dev', cwd: join(home!, 'project') })
    const wakeAt = new Date(Date.now() + 60 * 60_000).toISOString()
    const checkLater = () => wakes.add(thread.id, { brief: 'check CI on #2140', dueAt: wakeAt })
    let sends = 0
    // As the app's composer sends (`source: 'gui'`): a person's message. `internal`: what no person sent.
    const send = (text: string, source = 'gui') => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}`, source })
    const archived = () => Boolean(d.store.getThread(thread.id)?.archivedAt)
    const kept = () => d.store.getThread(thread.id)?.archiveKept
    const actions = () => d.engine.store.listEvents(thread.id).filter((event) => event.type === 'agent.action').map((event) => (event.payload as { action: string }).action)
    const idle = () => waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && d.engine.getActiveRun(thread.id) === null, 'turn ended')
    // The app's own requests, as a window sends them to the service.
    const protocol = (method: string, params: Record<string, unknown>) =>
      dispatchMethod({ mms: { orchestrator: d.orch, threads: d.store, pullRequestWatch: { onEnded: () => undefined } } as never, globalSequence: () => 0 }, method, params)
    return { d, adapter, thread, monitors, wakes, devServer, wakeAt, checkLater, send, archived, kept, actions, idle, protocol }
  }

  /** Long enough for the archive that follows a turn's end, had it been going to happen. */
  const afterTurnEnd = () => new Promise((resolve) => setTimeout(resolve, 150))

  it('a person\'s turn that asks is archived once it ends well, through the app\'s Archive, not while it still runs', async () => {
    const w = world()
    const archivedEvents: string[] = []
    w.d.orch.on('thread-archived', (event: { threadId: string }) => archivedEvents.push(event.threadId))
    let archivedDuringTurn: boolean | undefined
    w.adapter.onArchived = () => { archivedDuringTurn = w.archived() }
    await w.send('archive yourself when done')
    await waitFor(() => w.archived(), 'archived after the turn')

    expect(w.adapter.answers).toEqual([expect.objectContaining({ text: expect.stringContaining('after_this_turn') })])
    expect(w.adapter.answers[0]!.isError).toBeFalsy()
    // Not while the turn still ran: its reply was written first.
    expect(archivedDuringTurn).toBe(false)
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.some((message) => message.role === 'assistant' && message.content.includes('reply to archive'))).toBe(true)
    // The app's own Archive: the pull request watch hears it, and the change is recorded as the agent's.
    expect(archivedEvents).toEqual([w.thread.id])
    expect(w.actions()).toEqual(['archived_thread'])
  })

  it('a message sent while the turn ran keeps the thread open and runs; its turn is a new one, so no notice is left', async () => {
    const w = world()
    w.adapter.onArchived = async () => {
      const queued = await w.send('one more thing')
      expect(queued.queued).toBe(true)
    }
    await w.send('archive yourself when done')
    await waitFor(() => w.adapter.prompts.includes('one more thing'), 'queued message ran')
    await w.idle()
    await afterTurnEnd()
    expect(w.archived()).toBe(false)
    expect(w.kept()).toBeUndefined()
    expect(w.actions()).toEqual([])
  })

  it('a person\'s message queued behind the turn is named once, as a queued message, not as a running turn', async () => {
    const w = world()
    let blockers: unknown
    w.adapter.onArchived = async () => {
      const queued = await w.send('one more thing')
      expect(queued.queued).toBe(true)
      // Its queued run is not a turn that runs: the asking turn is the only one, and it is left out.
      blockers = w.d.orch.archiveBlockers(w.thread.id, { exceptRunId: w.d.engine.getActiveRun(w.thread.id)!.runId })
    }
    await w.send('archive yourself when done')
    await waitFor(() => w.adapter.prompts.includes('one more thing'), 'queued message ran')
    expect(blockers).toEqual([{ kind: 'queued', label: '1 queued message', count: 1 }])
  })

  it('a subagent\'s queued turn keeps the thread open, and the subagent runs it', async () => {
    const w = world()
    const child = w.d.store.createThread('Worker', w.thread.projectId, undefined, { lineage: { parentThreadId: w.thread.id, rootThreadId: w.thread.id, relationship: 'subagent' } })
    w.d.orch.setThreadModelOverride(child.id, MODEL)
    // Queued on the subagent while the parent's turn runs, not started yet.
    w.adapter.onArchived = () => { w.d.orch.enqueueForThread(child.id, { content: 'child work' }, { source: 'internal', internal: true }) }
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    expect(w.archived()).toBe(false)
    expect(w.kept()?.blockers).toEqual([{ kind: 'queued', label: '1 queued message', count: 1 }])
    w.d.orch.resumeThreadQueue(child.id)
    await waitFor(() => w.adapter.prompts.includes('child work'), 'the subagent ran its queued turn')
  })

  // What the agent left running once its call was answered, which the archive at the turn's end would stop. The
  // background command and the wake-up were archived (and stopped) before this check read them.
  const leftRunning: Array<[string, (w: ReturnType<typeof world>) => unknown, (w: ReturnType<typeof world>) => unknown[]]> = [
    ['a background command (background_run)', (w) => w.devServer(), (w) => [{ kind: 'command', label: 'npm run dev', itemId: w.monitors.list(w.thread.id)[0]!.id }]],
    ['a wake-up (wake)', (w) => w.checkLater(), (w) => [{ kind: 'wake', label: 'Wake-up', itemId: w.wakes.list(w.thread.id)[0]!.wakeId, at: w.wakeAt, brief: 'check CI on #2140' }]]
  ]

  it.each(leftRunning)('%s started after the call keeps the thread open at the turn\'s end, still running, and the thread names it', async (_name, start, expected) => {
    const w = world()
    w.adapter.onArchived = async () => { await start(w) }
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    expect(w.adapter.answers[0]!.isError).toBeFalsy()
    expect(w.archived()).toBe(false)
    expect(w.actions()).toEqual([])
    expect(w.kept()?.blockers).toEqual(expected(w))
    expect(w.monitors.list(w.thread.id).length + w.wakes.list(w.thread.id).length).toBe(1)
  })

  it('Stop and archive (threads.archive with force) archives a kept thread, stops what it ran, and clears the notice', async () => {
    const w = world()
    w.adapter.onArchived = () => { w.devServer() }
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    expect(w.kept()).toBeDefined()
    await w.protocol('threads.archive', { threadId: w.thread.id, archived: true, force: true })
    expect(w.archived()).toBe(true)
    expect(w.kept()).toBeUndefined()
    expect(w.monitors.list(w.thread.id)).toEqual([])
  })

  it('Dismiss (threads.dismissArchiveKept) clears the notice and leaves the thread and its wake-up as they are', async () => {
    const w = world()
    w.adapter.onArchived = () => w.checkLater()
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    expect(w.kept()).toBeDefined()
    const answer = await w.protocol('threads.dismissArchiveKept', { threadId: w.thread.id }) as { thread: Thread }
    expect(answer.thread.archiveKept).toBeUndefined()
    expect(w.kept()).toBeUndefined()
    expect(w.archived()).toBe(false)
    expect(w.wakes.list(w.thread.id)).toHaveLength(1)
  })

  it('a background command already running refuses the call with what it is, and the thread stays open after the turn', async () => {
    const w = world()
    w.adapter.beforeArchive = () => { w.devServer() }
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    const [answer] = w.adapter.answers
    expect(answer!.isError).toBe(true)
    const id = w.monitors.list(w.thread.id)[0]!.id
    expect(JSON.parse(answer!.text).refused.message).toBe(`Not archived. Archiving would stop:\n- npm run dev (background command ${id})\nStop them first (background_stop, reminder_cancel), or tell the user what is still going.`)
    expect(w.archived()).toBe(false)
    // Refused, not scheduled: nothing was kept for the person to dismiss.
    expect(w.kept()).toBeUndefined()
    expect(w.monitors.list(w.thread.id)).toHaveLength(1)
  })

  it('a wake-up already set refuses the call with its time and brief', async () => {
    const w = world()
    w.adapter.beforeArchive = async () => { await w.checkLater() }
    await w.send('archive yourself when done')
    await w.idle()
    const [answer] = w.adapter.answers
    expect(answer!.isError).toBe(true)
    expect(JSON.parse(answer!.text).refused.message).toContain(`\n- wake-up at ${w.wakeAt}: check CI on #2140 (${w.wakes.list(w.thread.id)[0]!.wakeId})\n`)
    expect(w.archived()).toBe(false)
  })

  it('a new turn in the thread clears the notice of an archive kept before', async () => {
    const w = world()
    w.adapter.onArchived = () => { w.devServer() }
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    expect(w.kept()).toBeDefined()
    await w.send('carry on')
    await waitFor(() => w.adapter.prompts.includes('carry on'), 'the new turn ran')
    await w.idle()
    expect(w.kept()).toBeUndefined()
    expect(w.archived()).toBe(false)
  })

  it('the person\'s Archive (threads.archive) is refused while a background command runs, naming it, and stops nothing', async () => {
    const w = world()
    w.devServer()
    const refused = await w.protocol('threads.archive', { threadId: w.thread.id, archived: true }).then(() => undefined, (error: unknown) => error)
    expect(refused).toMatchObject({ code: 'thread_busy', message: 'Not archived: npm run dev is still running', details: { blockers: [{ kind: 'command', label: 'npm run dev' }] } })
    expect(w.archived()).toBe(false)
    expect(w.monitors.list(w.thread.id)).toHaveLength(1)
    // With nothing left, the same Archive goes through.
    w.monitors.stopThread(w.thread.id, false)
    await w.protocol('threads.archive', { threadId: w.thread.id, archived: true })
    expect(w.archived()).toBe(true)
  })

  it('a thread it handed work to is not its work: the thread is archived, and the handed-off run goes on', async () => {
    const w = world()
    const launched = w.d.store.createThread('Launched', w.thread.projectId, undefined, { started: true, createdByThreadId: w.thread.id })
    const run = w.d.engine.store.createRun({ threadId: launched.id, source: 'mcp', outcome: { sentByAgent: true, agentHops: 1 } })
    w.d.engine.markStarting(run.runId)
    w.d.engine.markRunning(run.runId)
    await w.send('archive yourself when done')
    await waitFor(() => w.archived(), 'archived after the turn')
    await afterTurnEnd()
    expect(w.d.engine.getRun(run.runId)).toMatchObject({ status: 'running' })
    expect(w.d.engine.getRun(run.runId)?.outcome?.stopRequested).toBeFalsy()
    expect(w.d.store.getThread(launched.id)?.archivedAt).toBeUndefined()
  })

  it('a background command the provider still runs keeps the thread open', async () => {
    const w = world()
    w.adapter.onArchived = () => { w.d.orch.setProviderBackgroundWork(w.thread.id, true) }
    await w.send('archive yourself when done')
    await w.idle()
    await afterTurnEnd()
    expect(w.archived()).toBe(false)
    expect(w.kept()?.blockers).toEqual([{ kind: 'provider', label: 'Background work' }])
  })

  it('a turn that fails after asking leaves the thread open', async () => {
    const w = world()
    w.adapter.after = 'fail'
    await w.send('archive yourself when done').catch(() => undefined)
    await w.idle()
    await afterTurnEnd()
    expect(w.adapter.answers[0]!.isError).toBeFalsy()
    expect(w.archived()).toBe(false)
  })

  it('a turn stopped after asking leaves the thread open', async () => {
    const w = world()
    w.adapter.after = 'hold'
    const sent = w.send('archive yourself when done')
    await waitFor(() => w.adapter.answers.length === 1, 'tool answered')
    await w.d.orch.stopThread(w.thread.id)
    await sent.catch(() => undefined)
    await w.idle()
    await afterTurnEnd()
    expect(w.archived()).toBe(false)
  })

  it('a turn no person started archives its thread once it ends, as a person\'s does', async () => {
    const w = world()
    await w.send('archive yourself when done', 'internal')
    await waitFor(() => w.archived(), 'archived after the turn')
    expect(w.adapter.answers).toEqual([expect.objectContaining({ text: expect.stringContaining('after_this_turn') })])
    expect(w.adapter.answers[0]!.isError).toBeFalsy()
  })

  it('refuses another thread it names while that thread runs a background command, naming it, and archives nothing', async () => {
    const w = world()
    const other = w.d.store.createThread('Dev server', w.d.store.getThread(w.thread.id)!.projectId)
    const command = w.monitors.startBackground({ threadId: other.id, description: 'dev server', command: 'npm run dev', cwd: join(home!, 'project') })
    w.adapter.after = 'hold'
    const sent = w.send('archive yourself when done')
    await waitFor(() => w.adapter.answers.length === 1, 'turn running')
    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    const refused = await w.d.orch.mcpToolRegistry().call('thread_archive', { threadId: other.id }, {
      credential: { threadId: w.thread.id, runId, provider: 'claude', accessLevel: 'lineage', binding: 'drained_turn', current: () => true },
      toolCallId: 'call-other',
      signal: new AbortController().signal
    }).catch((error: Error) => ({ text: error.message, isError: true }))
    expect(refused.isError).toBe(true)
    expect(JSON.parse(refused.text).refused.message).toContain(`Not archived. Archiving thread ${other.id} would stop:\n- npm run dev (background command ${command.id})\n`)
    expect(w.d.store.getThread(other.id)?.archivedAt).toBeUndefined()
    expect(w.monitors.list(other.id)).toHaveLength(1)
    await w.d.orch.stopThread(w.thread.id)
    await sent.catch(() => undefined)
    await w.idle()
  })

  it('archives another thread it names at once, while its own turn goes on', async () => {
    const w = world()
    const other = w.d.store.createThread('Someone else\'s work', w.d.store.getThread(w.thread.id)!.projectId)
    w.adapter.onArchived = undefined
    const orch = w.d.orch
    // A call that names another thread, from inside a person's running turn.
    w.adapter.after = 'hold'
    const sent = w.send('archive yourself when done')
    await waitFor(() => w.adapter.answers.length === 1, 'turn running')
    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    const archived = await orch.mcpToolRegistry().call('thread_archive', { threadId: other.id }, {
      credential: { threadId: w.thread.id, runId, provider: 'claude', accessLevel: 'lineage', binding: 'drained_turn', current: () => true },
      toolCallId: 'call-other',
      signal: new AbortController().signal
    })
    expect(archived.isError).toBeFalsy()
    expect(JSON.parse(archived.text)).toMatchObject({ threadId: other.id, archived: true, changed: true })
    expect(w.d.store.getThread(other.id)?.archivedAt).toBeDefined()
    expect(w.d.engine.getActiveRun(w.thread.id)?.runId).toBe(runId)
    await orch.stopThread(w.thread.id)
    await sent.catch(() => undefined)
    await w.idle()
    expect(w.archived()).toBe(false)
  })
})
