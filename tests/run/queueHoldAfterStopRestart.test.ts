/**
 * Issue #917: after a Stop, what waits in the thread's queue waits for the person (Send now), and a restart keeps it
 * waiting. Startup recovery drains only a queue no Stop held, as the running app drains one after a turn that ends
 * on its own. A real orchestrator, run engine and effect worker over a scripted provider, restarted on the same home.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TurnInput } from '../../src/mms/harness/adapter'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { HELD_BACK_ERROR, mergeSettleNotice } from '../../src/mms/queue/ThreadMessageQueue'
import { holdTurnStarts, kill, PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon, type ScriptedAdapter } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

/**
 * Replies at once, except to `holds`, whose turn runs until it is stopped or `releases` ends it. With `slowStop` a
 * stopped turn still ends only when `releases` ends it, as a provider that is slow to let go.
 */
const script = (holds: ReadonlySet<string>, releases = new Map<string, () => void>(), slowStop = false) => (input: TurnInput): Promise<string> | string =>
  holds.has(input.prompt)
    ? new Promise<string>((resolve) => {
      releases.set(input.prompt, () => resolve(`reply to ${input.prompt}`))
      if (slowStop) return
      if (input.signal.aborted) resolve('')
      else input.signal.addEventListener('abort', () => resolve(''), { once: true })
    })
    : `reply to ${input.prompt}`

describe('a queue held after a Stop stays held across a restart (#917)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const daemons: Phase6Daemon[] = []

  afterEach(async () => {
    for (const daemon of daemons.splice(0).reverse()) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const setup = (holds: string[] = ['first'], opts?: { slowStop?: boolean }) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-hold-stop-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const releases = new Map<string, () => void>()
    const adapter = piAdapter(script(new Set(holds), releases, opts?.slowStop))
    const d = phase6Daemon(home, [adapter], { pid: 1 })
    daemons.push(d)
    const thread = d.store.createThread('Held')
    d.orch.setThreadModelOverride(thread.id, PI)
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    const release = (prompt: string) => releases.get(prompt)?.()
    return { dir: home, adapter, d, thread, send, release }
  }

  const prompts = (adapter: ScriptedAdapter) => adapter.turns.map((turn) => turn.prompt)
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

  /** Starts the daemon again on the same home and runs startup recovery, both ways the profile can. */
  const restart = async (dir: string, crashed: Phase6Daemon, holds: string[] = [], prepare?: (d: Phase6Daemon) => void) => {
    await crashed.crash()
    daemons.splice(daemons.indexOf(crashed), 1)
    const adapter = piAdapter(script(new Set(holds)))
    const d = phase6Daemon(dir, [adapter], { pid: 2, orchestratorBoot: true })
    daemons.push(d)
    prepare?.(d)
    d.orch.scheduleStartupQueueRecovery()
    d.orch.recoverAndDrainPendingQueues()
    await settle()
    return { d, adapter }
  }

  const idle = (d: Phase6Daemon, threadId: string, label: string) =>
    waitFor(() => !d.orch.isActiveTurnRunning(threadId) && d.engine.queue.list(threadId).length === 0 && d.engine.getActiveRun(threadId) === null, label)

  /** A running first turn with A and B queued behind it. */
  const queuedBehindTurn = async (w: ReturnType<typeof setup>) => {
    const first = w.send('first')
    await waitFor(() => prompts(w.adapter).includes('first'), 'the first turn')
    const a = await w.send('A')
    const b = await w.send('B')
    expect([a.queued, b.queued]).toEqual([true, true])
    return { first, a: a.queueItem!, b: b.queueItem! }
  }

  const stop = async (w: ReturnType<typeof setup>, first: Promise<unknown>) => {
    await w.d.orch.stopThread(w.thread.id, 'user')
    await first.catch(() => undefined)
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id), 'the stopped turn to end')
    await settle()
  }

  it('messages left queued after a Stop do not run after a restart; Send now runs them once, in order', async () => {
    const w = setup()
    const { first, a } = await queuedBehindTurn(w)
    await stop(w, first)
    // The running app holds them.
    expect(prompts(w.adapter)).toEqual(['first'])

    const { d, adapter } = await restart(w.dir, w.d)
    // So does the restarted one: the hold was saved on the items.
    expect(prompts(adapter)).toEqual([])
    expect(d.engine.queue.list(w.thread.id).map((item) => [item.content, item.heldAfterStop])).toEqual([['A', true], ['B', true]])

    expect(d.orch.promoteQueueItem(w.thread.id, a.id)).toEqual({ ok: true })
    await idle(d, w.thread.id, 'the queue to drain')
    await settle()
    expect(prompts(adapter)).toEqual(['A', 'B'])
  })

  // It was sent straight from the window: no queue row, and the worker has not taken its start yet.
  it.each(['a crash', 'a shutdown'])('a message stopped before its turn began does not run after %s', async (how) => {
    const w = setup([])
    holdTurnStarts(w.d.engine, w.thread.id)
    void w.send('first').catch(() => undefined)
    const run = (d: Phase6Daemon) => d.engine.listRuns(w.thread.id)[0]
    await waitFor(() => run(w.d) !== undefined, 'the message to be saved')
    await w.d.orch.stopThread(w.thread.id, 'user')
    if (how === 'a shutdown') await w.d.shutdown()

    const { d, adapter } = await restart(w.dir, w.d)
    new Reconciler({ store: d.engine.store, outbox: d.engine.outbox, tools: d.engine.tools }).runOnce()
    d.orch.recoverAndDrainPendingQueues()
    d.worker.notify()
    await settle()
    expect(prompts(adapter)).toEqual([])
    expect(run(d)).toMatchObject({ status: 'cancelled' })
  })

  /** Marks `id` in the saved queue as queued by the owner's bot b1. */
  const queuedByBot = (w: ReturnType<typeof setup>, id: string) => w.d.engine.queue.mutate(w.thread.id, (items) => items.map((item) => item.id === id
    ? { ...item, origin: { kind: 'agent' as const, threadId: 'bot-chat', runId: 'bot-run', bot: { id: 'b1', name: 'alpha' } } }
    : item))
  const botStop = (w: ReturnType<typeof setup>) =>
    w.d.orch.stopThread(w.thread.id, 'agent', { actor: { kind: 'agent', threadId: 'bot-chat', runId: 'bot-run', toolCallId: 'stop-1' }, releaseQueuedOfBot: 'b1' })
  const saved = (d: Phase6Daemon, threadId: string) =>
    d.engine.queue.list(threadId).map((item) => [item.content, Boolean(item.heldAfterStop)])

  it('a bot\'s own Stop saves what that bot queued as released and first, and the rest held; it runs once the stopped turn ends', async () => {
    const w = setup(['first'], { slowStop: true })
    const { first, b } = await queuedBehindTurn(w)
    queuedByBot(w, b.id)
    await botStop(w)
    // Saved as startup reads it while the stopped turn still ends: B first and free to run; A held.
    expect(saved(w.d, w.thread.id)).toEqual([['B', false], ['A', true]])
    w.release('first')
    await first.catch(() => undefined)
    await idle(w.d, w.thread.id, 'the queue to drain')
    expect(prompts(w.adapter)).toEqual(['first', 'B', 'A'])
  })

  it('a bot\'s own Stop leaves its message held that waited for the conversation before it changed', async () => {
    const w = setup(['first', 'next'], { slowStop: true })
    const { first, a } = await queuedBehindTurn(w)
    const stopping = w.d.orch.stopThread(w.thread.id, 'user')
    w.release('first')
    await stopping
    await first.catch(() => undefined)
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id), 'the stopped turn to end')
    // The bot's, held (a person's Stop removes what agents sent, so it is marked after it).
    queuedByBot(w, a.id)
    w.d.orch.replaceConversationState(w.thread.id, [])
    const next = w.send('next')
    await waitFor(() => prompts(w.adapter).includes('next'), 'the next turn')
    queuedByBot(w, (await w.send('C')).queueItem!.id)
    await botStop(w)
    w.release('next')
    await next.catch(() => undefined)
    await waitFor(() => prompts(w.adapter).includes('C') && !w.d.orch.isActiveTurnRunning(w.thread.id), 'what the bot queued since')
    await settle()
    expect(prompts(w.adapter)).toEqual(['first', 'next', 'C'])
    expect(saved(w.d, w.thread.id)).toEqual([['A', true], ['B', true]])
  })

  it('Send now while the stopped turn still ends lets go of that message alone; it runs once the turn ends, then the rest', async () => {
    const w = setup(['first'], { slowStop: true })
    const { first, b } = await queuedBehindTurn(w)
    await w.d.orch.stopThread(w.thread.id, 'user')
    expect(w.d.orch.promoteQueueItem(w.thread.id, b.id)).toEqual({ ok: true })
    // Saved so that a restart now runs it too, and holds the rest.
    expect(saved(w.d, w.thread.id)).toEqual([['B', false], ['A', true]])
    expect(prompts(w.adapter)).toEqual(['first'])
    w.release('first')
    await first.catch(() => undefined)
    await idle(w.d, w.thread.id, 'the queue to drain')
    expect(prompts(w.adapter)).toEqual(['first', 'B', 'A'])
  })

  /** 'new' is taken from an idle thread's queue behind A and B, which a Stop held; its turn waits in its setup until `answer`. */
  const settingUp = async (w: ReturnType<typeof setup>) => {
    const { first } = await queuedBehindTurn(w)
    await stop(w, first)
    let answer = () => {}
    const drive = vi.spyOn(w.d.orch, 'waitForThreadFolders').mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve('stopped') }))
    w.d.orch.enqueueAndDrain(w.thread.id, 'new', 'remote')
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    return () => answer()
  }

  it.each(['at once', 'after a restart'])('a queued message stopped while its turn is set up waits, held, and Send now runs it %s', async (when) => {
    const w = setup()
    const answer = await settingUp(w)
    await w.d.orch.stopThread(w.thread.id, 'user')
    answer()
    await settle()
    expect(saved(w.d, w.thread.id)).toEqual([['A', true], ['B', true], ['new', true]])
    expect(prompts(w.adapter)).toEqual(['first'])

    const { d, adapter } = when === 'at once' ? w : await restart(w.dir, w.d)
    expect(saved(d, w.thread.id)).toEqual([['A', true], ['B', true], ['new', true]])
    d.orch.promoteQueueItem(w.thread.id, d.engine.queue.list(w.thread.id)[2]!.id)
    await idle(d, w.thread.id, 'the queue to drain')
    expect(prompts(adapter).slice(-3)).toEqual(['new', 'A', 'B'])
  })

  /** The runs that wait to start, and the ones the queue's messages carry. */
  const waitingRuns = (d: Phase6Daemon, threadId: string) => d.engine.listRuns(threadId).filter((run) => run.status === 'queued').map((run) => run.runId)
  const carriedRuns = (d: Phase6Daemon, threadId: string) => d.engine.queue.list(threadId).flatMap((item) => item.runId ?? [])

  it.each([
    ['removed', 'at once'], ['removed', 'after a restart'],
    ['cleared', 'at once'],
    ['sent now into a running turn', 'at once'], ['sent now into a running turn', 'after a restart']
  ])('a queued message stopped while its turn is set up and then %s %s leaves no run waiting', async (how, when) => {
    const w = setup(['first', 'next'])
    const answer = await settingUp(w)
    await w.d.orch.stopThread(w.thread.id, 'user')
    answer()
    await settle()
    // The run made for it is the one it still has.
    expect(waitingRuns(w.d, w.thread.id)).toHaveLength(3)
    expect(carriedRuns(w.d, w.thread.id).sort()).toEqual(waitingRuns(w.d, w.thread.id).sort())

    const { d, adapter } = when === 'at once' ? w : await restart(w.dir, w.d, ['next'])
    const item = d.engine.queue.list(w.thread.id)[2]!
    if (how === 'removed') d.orch.removeQueuedItem(w.thread.id, item.id)
    else if (how === 'cleared') await d.orch.stopThread(w.thread.id, 'user', { clearQueue: true })
    else {
      void d.orch.send('next', false, { threadId: w.thread.id, clientRequestId: 'next' }).catch(() => undefined)
      await waitFor(() => prompts(adapter).includes('next'), 'the next turn')
      d.orch.promoteQueueItem(w.thread.id, item.id)
      await settle()
      await d.orch.stopThread(w.thread.id, 'user')
      await waitFor(() => !d.orch.isActiveTurnRunning(w.thread.id), 'the turn to end')
    }
    await settle()
    expect(waitingRuns(d, w.thread.id).sort()).toEqual(carriedRuns(d, w.thread.id).sort())
    expect(d.engine.getRun(item.runId!)?.status).toBe('cancelled')
  })

  it.each(['at once', 'after a restart'])('a message held since the conversation changed gives up its run %s, so nobody waits for it; Send now makes a new one', async (when) => {
    const w = setup()
    const { first, a, b } = await queuedBehindTurn(w)
    await stop(w, first)
    const { d, adapter } = when === 'at once' ? w : await restart(w.dir, w.d)
    const [runA] = carriedRuns(d, w.thread.id)
    expect(d.engine.getRun(runA!)?.status).toBe('queued')
    d.orch.replaceConversationState(w.thread.id, [])
    expect(waitingRuns(d, w.thread.id)).toEqual([])
    expect(carriedRuns(d, w.thread.id)).toEqual([])
    // What a scheduled job reads of its run: over, and why.
    expect(d.orch.scheduledRunProbe().runStatus(runA!)).toMatchObject({ status: 'cancelled', error: HELD_BACK_ERROR })

    d.orch.promoteQueueItem(w.thread.id, a.id)
    await waitFor(() => prompts(adapter).includes('A') && !d.orch.isActiveTurnRunning(w.thread.id), 'the message sent now')
    await settle()
    expect(prompts(adapter).at(-1)).toBe('A')
    expect(d.engine.listRuns(w.thread.id)[0]).toMatchObject({ status: 'completed' })
    expect(d.engine.queue.list(w.thread.id).map((item) => item.id)).toEqual([b.id])
  })

  it('a queued message whose run something else ended while its turn is set up stays ended', async () => {
    const w = setup()
    const answer = await settingUp(w)
    const run = w.d.engine.listRuns(w.thread.id).find((entry) => entry.status === 'queued' && entry.clientRequestId?.startsWith('queue:'))!
    w.d.engine.markTerminal(run.runId, 'cancelled')
    await w.d.orch.stopThread(w.thread.id, 'user')
    answer()
    await settle()
    expect(saved(w.d, w.thread.id)).toEqual([['A', true], ['B', true]])
  })

  it('a message stopped while its turn is set up does not run after a crash: it waits, held, until the person sends it', async () => {
    const w = setup()
    const { first } = await queuedBehindTurn(w)
    await stop(w, first)
    let answer = () => {}
    const drive = vi.spyOn(w.d.orch, 'waitForThreadFolders').mockImplementation(async () => {
      await new Promise<void>((resolve) => { answer = resolve })
      return 'aborted'
    })
    await w.d.orch.enqueueAndDrain(w.thread.id, 'new', { starter: 'local', source: 'remote' })
    await waitFor(() => drive.mock.calls.length > 0, 'the turn to be set up')
    await w.d.orch.stopThread(w.thread.id, 'user')

    // The process is gone before the turn ends.
    vi.spyOn(w.d.orch as unknown as { endTurnBeforeStart: () => unknown }, 'endTurnBeforeStart').mockReturnValue({ message: '', actions: [], queued: true })
    const restarted = restart(w.dir, w.d)
    answer()
    const { d, adapter } = await restarted
    expect(prompts(adapter)).toEqual([])
    const [a, b, sent] = d.engine.queue.list(w.thread.id)
    expect([a, b, sent].map((item) => [item!.content, item!.state, item!.heldAfterStop])).toEqual([['A', 'pending', true], ['B', 'pending', true], ['new', 'pending', true]])

    d.orch.promoteQueueItem(w.thread.id, sent!.id)
    await idle(d, w.thread.id, 'the queue to drain')
    expect(prompts(adapter)).toEqual(['new', 'A', 'B'])
  })

  it('a message whose turn is killed before it takes it runs once after the restart, ahead of what waited behind it', async () => {
    const w = setup()
    const { first } = await queuedBehindTurn(w)
    await kill(w.dir, w.d, 'waitForThreadFolders', () => w.release('first'))
    await first.catch(() => undefined)

    const { d, adapter } = await restart(w.dir, w.d)
    await idle(d, w.thread.id, 'the queue to drain')
    expect(prompts(adapter)).toEqual(['A', 'B'])
    expect(d.orch.getMessages(w.thread.id).filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['A', 'B'])
  })

  it('a message whose setup stopped Mousse three times waits for the person: no start and no other turn runs it, Resend does', async () => {
    const w = setup()
    const { first } = await queuedBehindTurn(w)
    await kill(w.dir, w.d, 'waitForThreadFolders', () => w.release('first'))
    await first.catch(() => undefined)
    for (const pid of [2, 3]) {
      const again = phase6Daemon(w.dir, [piAdapter(() => 'unused')], { pid, orchestratorBoot: true })
      daemons.push(again)
      expect(again.engine.queue.list(w.thread.id).map((item) => [item.content, item.state])).toEqual([['A', 'pending'], ['B', 'pending']])
      await kill(w.dir, again, 'waitForThreadFolders', () => again.orch.scheduleStartupQueueRecovery())
    }

    const { d, adapter } = await restart(w.dir, w.d)
    await waitFor(() => prompts(adapter).includes('B') && !d.orch.isActiveTurnRunning(w.thread.id), 'what waited behind it')
    await d.orch.send('next', false, { threadId: w.thread.id, clientRequestId: 'next' })
    await settle()
    expect(prompts(adapter).map((prompt) => prompt.split('\n\n').at(-1))).toEqual(['B', 'next'])
    const [a] = d.engine.queue.list(w.thread.id)
    expect([a!.content, a!.state]).toEqual(['A', 'uncertain'])

    d.orch.resolveUncertainQueueItem(w.thread.id, a!.id, 'resend', 'resend-1')
    await idle(d, w.thread.id, 'the queue to drain')
    expect(prompts(adapter).at(-1)).toBe('A')
  })

  it('a hidden settle notice whose setup stopped Mousse three times leaves the queue and stays in the chat as the notice it is', async () => {
    const w = setup()
    let d = w.d
    d.engine.queue.mutate(w.thread.id, (items) => mergeSettleNotice(items, { threadId: w.thread.id, starter: 'local', text: 'The thread "Other" ended.', hops: 1, held: false, item: { watchId: 'watch-1', event: 'ended', threadId: 'other', title: 'Other', status: 'completed' } }, () => true).items)
    for (const pid of [2, 3, 4]) {
      await kill(w.dir, d, 'waitForThreadFolders', () => d.orch.scheduleStartupQueueRecovery())
      d = phase6Daemon(w.dir, [w.adapter], { pid, orchestratorBoot: true })
      daemons.push(d)
    }
    d.orch.scheduleStartupQueueRecovery()
    await settle()
    expect(d.engine.queue.list(w.thread.id)).toEqual([])
    expect(prompts(w.adapter)).toEqual([])
    // What marks it delivered (`SettleNotices`), so a later start does not queue it again.
    expect(d.store.loadThreadData(w.thread.id).messages.filter((message) => message.role === 'user').map((message) => message.settleNotice?.map((notice) => notice.watchId))).toEqual([['watch-1']])
  })

  it('a queued workflow command killed after its workflow started, before its message was in the chat, keeps the message and starts no second one', async () => {
    const w = setup()
    const invocationId = '00000000-0000-4000-8000-000000000001'
    const started: string[] = []
    // As the real one: the same invocation answers with the same run, which it starts once.
    const workflows = (d: Phase6Daemon) => d.orch.setWorkflowChatExecutor({
      execute: async () => {
        if (!started.length) started.push('run-1')
        return { invocationId, profileId: 'p', threadId: w.thread.id, definitionId: 'd', revisionId: 'r', runId: started[0], title: 'Review', state: 'running' }
      }
    } as never)
    workflows(w.d)
    const first = w.send('first')
    await waitFor(() => prompts(w.adapter).includes('first'), 'the first turn')
    await w.d.orch.send({ content: '/review', workflowInvocationId: invocationId }, false, { starter: 'local', threadId: w.thread.id, clientRequestId: 'review', forceQueue: true })
    await kill(w.dir, w.d, 'acceptTurnUserInput', () => w.release('first'))
    await first.catch(() => undefined)

    const { d } = await restart(w.dir, w.d, [], workflows)
    await idle(d, w.thread.id, 'the queue to drain')
    expect(started).toEqual(['run-1'])
    expect(d.orch.getMessages(w.thread.id).filter((message) => message.workflowInvocationId || message.workflowRun).map((message) => [message.role, message.workflowRun?.runId ?? message.content])).toEqual([['user', '/review'], ['assistant', 'run-1']])
  })
})
