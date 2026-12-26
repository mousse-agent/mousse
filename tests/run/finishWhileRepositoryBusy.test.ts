/**
 * A turn whose answer is complete shows as finished while its end-of-turn checkpoint still waits for the repository's
 * lease (another thread's checkpoint holds it), and the checkpoint it then records is this turn's alone. Runs a real
 * orchestrator, Run Engine and effect worker over a Git project, with a scripted provider that writes a file and is
 * held until the test has taken the repository's lease, as a slow checkpoint of another thread would hold it.
 *
 * The "turn finished" notices follow the thread's activity (`ThreadRuntimeManager`): a window notifies (system
 * notification, toast, sound) when a thread's activity leaves working for `completed`, the thread is marked Done
 * (unseen), and the lists of other computers and phones show it finished. Those are checked here while the checkpoint
 * still waits, with the same notice rule the windows apply (`registerGuiIpc`, `isThreadActivityActive`).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import { isTurnStoppable, turnPhaseActivity } from '../../src/shared/types'
import { acquireRepositoryLease, type RepositoryLeaseHandle } from '../../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentity } from '../../src/mms/git/RepositoryIdentity'
import { ThreadActionService } from '../../src/mms/actions/ThreadActionService'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

/** A provider stand-in: each turn writes `<prompt>.txt` in its folder, then waits for the test's go before answering. */
class WritingAdapter implements ProviderAdapter {
  readonly turns: TurnInput[] = []
  private gate: (() => void) | undefined
  constructor(readonly driver: ProviderDriverKind, readonly capabilities: ProviderCapabilities, private readonly held: Set<string>) {}

  configured(): boolean {
    return true
  }

  answer(): void {
    this.gate?.()
    this.gate = undefined
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push(input)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const name = input.prompt.match(/write (\w+)/)?.[1]
    if (name && input.cwd) writeFileSync(join(input.cwd, `${name}.txt`), `${name}\n`)
    if (name && this.held.has(name)) await new Promise<void>((resolve) => { this.gate = resolve })
    sink.text({ phase: 'complete', content: 'Done', contentIndex: 0 })
    host.context.headEntryIdAfterTurn('Done')
    return { text: 'Done', modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

/** A Git project with one commit, in `home`. */
function gitProject(home: string): string {
  const projectDir = join(home, 'project')
  mkdirSync(projectDir)
  writeFileSync(join(projectDir, 'README.md'), 'hello\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.test')
  git('config', 'user.name', 'Test')
  git('add', '.')
  git('commit', '-qm', 'init')
  return projectDir
}

describe('a finished turn while its repository is busy', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined
  let held: RepositoryLeaseHandle | undefined

  afterEach(async () => {
    held?.release()
    held = undefined
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  it('shows the turn finished before its checkpoint gets the repository, and records only its own files', async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-finish-busy-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const projectDir = gitProject(home)
    const adapter = new WritingAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, new Set(['first']))
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(projectDir)
    const thread = d.store.createThread('Busy repository', project.id)
    d.orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' })
    const running = () => d.orch.getOrCreateSession(thread.id).isTurnRunning()

    const first = await d.orch.send('write first', false, { threadId: thread.id, clientRequestId: 'first', awaitMode: 'ack' })
    await waitFor(() => adapter.turns.length === 1, 'the first turn to reach the provider')
    // Another thread's checkpoint holds the repository from before this turn answers until after.
    held = await acquireRepositoryLease(resolveRepositoryIdentity(projectDir))
    adapter.answer()

    // The answer is complete: the turn shows finished, nothing offers to stop it, and the thread does not read as working.
    await waitFor(() => d.orch.getTurnState(thread.id).phase === 'completed', 'the finished turn to show as finished while its checkpoint waits')
    expect(isTurnStoppable(d.orch.getTurnState(thread.id))).toBe(false)
    expect(turnPhaseActivity(d.orch.getTurnState(thread.id).phase)).toBe('completed')
    // Its checkpoint has not been recorded: the run is still finalizing and holds the thread, so a message sent now
    // waits for it instead of starting a turn whose start snapshot would take this turn's files.
    expect(d.engine.getRun(first.runId!)?.status).toBe('finalizing')
    expect(running()).toBe(true)
    const second = await d.orch.send('write second', false, { threadId: thread.id, clientRequestId: 'second', awaitMode: 'ack' })
    expect(second.queued).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(adapter.turns).toHaveLength(1)

    // The repository is free: the checkpoint is recorded, the run completes, and the queued message runs.
    held.release()
    held = undefined
    await waitFor(() => d.engine.getRun(first.runId!)?.status === 'completed', 'the first run to complete once its checkpoint is recorded', 20_000)
    await waitFor(() => adapter.turns.length === 2 && !running(), 'the queued message to run', 20_000)

    const actions = new ThreadActionService(d.store.getThreadDir(thread.id)).list()
    const files = (runId: string | undefined) => actions.find((action) => action.turnId === runId)?.changedPaths.map((change) => change.path)
    expect(files(first.runId)).toEqual(['first.txt'])
    const secondRun = d.engine.listRuns(thread.id).find((run) => run.runId !== first.runId && run.status === 'completed')
    expect(files(secondRun?.runId)).toEqual(['second.txt'])
  })
})

/**
 * A steer that comes after the provider's turn is over, while the turn only saves its answer and waits for its
 * checkpoint, can no longer reach the model. It is the next turn at once: first in the queue, shown there and not inside
 * the finished turn, reported as queued, and it runs once the checkpoint is recorded. The same holds for a steer the
 * turn was handed while it worked and never read. The repository's lease is held to keep the turn in that window.
 */
describe('a steer while a finished turn saves its answer', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined
  let held: RepositoryLeaseHandle | undefined

  afterEach(async () => {
    held?.release()
    held = undefined
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** A Git project thread whose first turn is held at the provider until `answer`, with the repository taken first. */
  const world = async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-steer-finalizing-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const projectDir = gitProject(home)
    const adapter = new WritingAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, new Set(['first']))
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(projectDir)
    const thread = d.store.createThread('Steer while saving', project.id)
    d.orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' })
    const first = await d.orch.send('write first', false, { threadId: thread.id, clientRequestId: 'first', awaitMode: 'ack' })
    await waitFor(() => adapter.turns.length === 1, 'the first turn to reach the provider')
    held = await acquireRepositoryLease(resolveRepositoryIdentity(projectDir))
    const runId = first.runId!
    /** The provider answers; the turn shows finished and its checkpoint waits for the repository. */
    const answer = async () => {
      adapter.answer()
      await waitFor(() => d.orch.getTurnState(thread.id).phase === 'completed', 'the answer to be complete')
      expect(d.engine.getRun(runId)?.status).toBe('finalizing')
    }
    const freeRepository = () => {
      held?.release()
      held = undefined
    }
    const queued = () => d.orch.listQueue(thread.id).map((item) => item.content)
    /** The person's messages as the transcript shows them (hidden copies left out). */
    const shown = () => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && !message.hidden).map((message) => message.content)
    /** What each turn was asked to write, in the order the turns reached the provider. */
    const prompts = () => adapter.turns.map((turn) => turn.prompt.match(/write (\w+)/)?.[1])
    const settled = async (turns: number) => {
      await waitFor(() => adapter.turns.length === turns && !d.orch.getOrCreateSession(thread.id).isTurnRunning() && d.orch.listQueue(thread.id).length === 0, `${turns} turns to run`, 20_000)
    }
    return { d, adapter, thread, runId, answer, freeRepository, queued, shown, prompts, settled }
  }

  it('a steer typed in the composer is queued first at once, shows only as its own turn, and runs next', async () => {
    const w = await world()
    await w.answer()
    expect((await w.d.orch.send('write later', false, { threadId: w.thread.id, clientRequestId: 'later', awaitMode: 'ack' })).queued).toBe(true)

    expect(w.d.orch.steerThreadOrEnqueue(w.thread.id, 'write steered', { starter: 'local', source: 'gui-steer' })).toMatchObject({ steered: false, queued: true })
    expect(w.queued()).toEqual(['write steered', 'write later'])
    expect(w.shown()).toEqual(['write first'])

    w.freeRepository()
    await w.settled(3)
    expect(w.prompts()).toEqual(['first', 'steered', 'later'])
    expect(w.shown()).toEqual(['write first', 'write steered', 'write later'])
  })
})
