/**
 * Rule 1 of issue #1454: ordinary threads never depend on bots.db. A bot work's projection in the run database
 * (`delegation/botWork.ts`) stays out of every generic delegation list, hold and Stop. Here the bots are not running (no
 * bot port, no bots.db): an ordinary thread's tree, hold and Stop are what they were, the bot's chat is not held by its
 * work, and the projection is changed by nothing but the bots.
 *
 * Then two pieces of work, one after the other, on one private thread (docs/plans/bot-persistent-workers.md §2), with the
 * real bots, run engine and Stop: an action meant for the first never reaches the second, whatever rows the run database
 * has of them. Nothing puts a second piece of work on a thread yet, so the test takes the place of that admission.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'
import { botWorkInto, projectBotWork } from '../../src/mms/run/delegation/botWork'
import { childBusyInputs } from '../../src/mms/run/delegation/hold'
import { buildSubagentView } from '../../src/mms/run/delegation/subagentView'
import { Inbox } from '../../src/mms/run/Inbox'
import { botFixture, createBot, finish, start, type BotFixture } from '../bots/botFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('a bot work\'s projection beside ordinary threads, with no bots here', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  it('an ordinary thread\'s tree, hold and Stop are unchanged, and nothing but the bots touches the work\'s row', async () => {
    fx = delegationFixture()
    const { engine, store } = fx
    const parentRun = await fx.runningRun('parent')
    await fx.delegate(parentRun.runId, 'call-1')
    const tree = (threadId: string) => buildSubagentView({ delegations: engine.delegations, inbox: new Inbox(store), store, thread: (id) => ({ name: id }), hasPendingQuestion: () => false }, threadId)
    const before = { tree: tree('parent'), tasks: engine.delegations.listForParentThread('parent'), busy: childBusyInputs(store, 'parent') }
    expect(before.tree).toHaveLength(1)

    await fx.runningRun('home')
    projectBotWork(store, { activationId: 'act-9', homeThreadId: 'home', threadId: 'work', status: 'running', createdAt: '2026-11-27T10:00:00.000Z', endedAt: null })
    // Boot's pass over running delegations leaves it alone: it has no lineage, no runs and nothing to publish.
    engine.settleAllWaitingDelegations()

    expect(tree('parent')).toEqual(before.tree)
    expect(engine.delegations.listForParentThread('parent')).toEqual(before.tasks)
    expect(childBusyInputs(store, 'parent')).toEqual(before.busy)
    // The bot's chat is not held by its work, and no generic list takes the row.
    expect(childBusyInputs(store, 'home').runningOutboundDelegation).toBe(false)
    expect(engine.delegations.listForParentThread('home')).toEqual([])
    expect(engine.delegations.listForChildThread('work')).toEqual([])
    // A Stop for the work with no bots here has nowhere to go, and a Stop of its thread leaves the row alone.
    expect(await engine.stopBotWork('work', { starter: 'local' })).toMatchObject({ status: 'rejected' })
    expect(engine.noteBotWork('work', 'Only cordless ones.')).toBe('unclear')
    engine.stopSubtree({ threadId: 'work', reason: 'user' })
    // An ordinary thread is never a bot work's.
    expect(engine.stopBotWork('parent', { starter: 'local' })).toBeNull()
    expect(botWorkInto(store, 'work')).toMatchObject([{ status: 'running', result: null }])
    expect(store.db.statement("SELECT COUNT(*) AS n FROM inbox WHERE thread_id IN ('home', 'work')").get()!.n).toBe(0)
  })
})

describe('two pieces of work, one after the other, on one private thread', () => {
  let f: BotFixture
  let botId: string
  let orch: OrchestratorService
  let from: string
  let stops = 0

  /** The service's one Stop over the fixture's run engine; the bots' own Stop of a thread goes through it too, as in the app. */
  const serve = () => {
    orch?.detachRunEngine()
    orch = new OrchestratorService(f.runs, new AgentRegistry(), new TaskQueue(), new WorktreeManager(f.base), new PtyManager(),
      { get: () => getDefaultSettings() } as never, {} as never, undefined, undefined, undefined, undefined, undefined, new ProjectManager())
  }

  beforeEach(async () => {
    f = botFixture()
    f.host.stopThread = (threadId, starter) => orch.stopThread(threadId, 'user', { starter, clientRequestId: `bot-stop:${threadId}:${stops += 1}` })
    serve()
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { reply: 'Hello.' })).botId
    await f.bots.service.chatSend({ botId, text: 'Two jobs', clientRequestId: 'm1' })
    from = f.store.laneActivations(botId, 'chat', ['running'])[0]!.id
    await start(f, from)
  })
  afterEach(() => {
    orch.detachRunEngine()
    f.close()
  })

  const work = async (title: string) => {
    const { workId } = await f.bots.tools.work.start(botId, from, { title, brief: `Do ${title}.`, key: title })
    const { payload } = await start(f, workId)
    return { workId, payload, runId: payload.runId, threadId: payload.threadId }
  }
  /** What admission will do in one transaction: the thread's one holder is the new work, and its dispatch goes there. */
  const holds = (threadId: string, activationId: string) => f.store.run('UPDATE bot_threads SET activation_id = ? WHERE thread_id = ?', activationId, threadId)
  /** The next work, admitted onto `threadId`. */
  const workOn = async (threadId: string, title: string) => {
    const ensure = f.host.threads.ensureExecutionThread
    f.host.threads.ensureExecutionThread = (key, ...rest) => {
      const id = key.split(':act:')[1]
      if (!id) return ensure(key, ...rest)
      holds(threadId, id)
      return { id: threadId }
    }
    try { return await work(title) } finally { f.host.threads.ensureExecutionThread = ensure }
  }
  const status = (activationId: string) => f.store.activation(activationId)!.status
  const notes = (activationId: string) => f.store.pendingWorkNotes(activationId).map((note) => note.text)
  const untouched = (b: { workId: string; runId: string }) => {
    expect(status(b.workId)).toBe('running')
    expect(f.runs.getRun(b.runId)).toMatchObject({ status: 'running' })
    expect(f.runs.getRun(b.runId)!.outcome?.stopRequested).toBeFalsy()
    expect(notes(b.workId)).toEqual([])
  }
  const project = (threadId: string, id: string, as: 'running' | 'done') =>
    projectBotWork(f.runs.store, { activationId: id, homeThreadId: f.store.registry(botId)!.homeThreadId!, threadId, status: as, createdAt: '2026-11-07T09:00:00.000Z', endedAt: null })

  it.each<{ rows: string; write: Array<['a' | 'b', 'running' | 'done']> }>([
    { rows: 'in order', write: [['a', 'done'], ['b', 'running']] },
    { rows: 'rebuilt in reverse', write: [['b', 'running'], ['a', 'done']] },
    { rows: 'reversed, the first still shown running', write: [['b', 'running'], ['a', 'running']] },
    { rows: 'only the first', write: [['a', 'done']] },
    { rows: 'only the first, still shown running', write: [['a', 'running']] },
    { rows: 'only the second', write: [['b', 'running']] },
    { rows: 'only the second, shown ended', write: [['b', 'done']] },
    { rows: 'none', write: [] }
  ])('with rows $rows, what names the first is refused and the second is still controlled', async ({ write }) => {
    const a = await work('a')
    await finish(f, a.payload, 'completed', { text: 'A is done.' })
    expect(status(a.workId)).toBe('done')
    const b = await workOn(a.threadId, 'b')
    f.runs.store.db.statement('DELETE FROM delegations').run()
    for (const [which, as] of write) project(a.threadId, which === 'a' ? a.workId : b.workId, as)
    const provider = vi.spyOn(orch as unknown as { stopProviderWork(threadId: string): Promise<boolean> }, 'stopProviderWork')

    expect(await orch.abortRun(a.runId, 'late-stop', a.threadId, 'local')).toMatchObject({ status: 'ignored', reason: 'run_not_active' })
    expect(await orch.abortRun(a.runId, 'late-stop', a.threadId, 'local')).toMatchObject({ status: 'ignored', replayed: true })
    expect(f.runs.noteBotWork(a.threadId, 'For A.', { from, runId: a.runId })).toBe('changed')
    untouched(b)

    // A run the bots don't know is not taken for the work's, live as it is.
    f.store.run('UPDATE bot_dispatches SET run_id = NULL, client_request_id = client_request_id || \':lost\' WHERE activation_id = ?', b.workId)
    expect(await orch.abortRun(b.runId, 'unknown-run', a.threadId, 'local')).toMatchObject({ status: 'ignored' })
    untouched(b)
    // One written before its id reached the dispatch is found by its receipt.
    f.store.run('UPDATE bot_dispatches SET client_request_id = replace(client_request_id, \':lost\', \'\') WHERE activation_id = ?', b.workId)
    expect(f.runs.noteBotWork(a.threadId, 'For B.', { from, runId: b.runId })).toBe('noted')
    expect(notes(b.workId)).toEqual(['For B.'])
    expect(provider).not.toHaveBeenCalled()

    expect(await orch.abortRun(b.runId, 'stop-b', a.threadId, 'local')).toMatchObject({ status: 'accepted' })
    expect(status(b.workId)).toBe('cancelled')
    expect(f.runs.getRun(b.runId)!.outcome?.stopRequested).toBe(true)
    expect(status(a.workId)).toBe('done')
  })

  it('a late Stop of the first leaves the second alone while it has no turn: its process is not ended either', async () => {
    const a = await work('a')
    await finish(f, a.payload, 'completed', { text: 'A is done.' })
    const b = await workOn(a.threadId, 'b')
    f.runs.markTerminal(b.runId, 'completed')
    const provider = vi.spyOn(orch as unknown as { stopProviderWork(threadId: string): Promise<boolean> }, 'stopProviderWork')
    expect(await orch.abortRun(a.runId, 'late-stop', a.threadId, 'local')).toMatchObject({ status: 'ignored' })
    expect(provider).not.toHaveBeenCalled()
    expect(status(b.workId)).toBe('running')
  })

  it('a retry of a Stop or a message is for the work the first one reached, also after a restart', async () => {
    const a = await work('a')
    const note = () => f.runs.noteBotWork(a.threadId, 'For A.', { from, requestKey: 'send-1' })
    expect([note(), note()]).toEqual(['noted', 'noted'])
    expect(notes(a.workId)).toEqual(['For A.'])
    const stop = () => orch.stopThread(a.threadId, 'user', { starter: 'local', clientRequestId: 'stop-1' })
    expect(await stop()).toMatchObject({ ok: true, status: 'stopped', replayed: false })
    expect(status(a.workId)).toBe('cancelled')
    await finish(f, a.payload, 'interrupted')
    expect(await stop()).toMatchObject({ status: 'stopped', replayed: true })

    const b = await workOn(a.threadId, 'b')
    expect(await stop()).toMatchObject({ status: 'stopped', replayed: true })
    expect(note()).toBe('changed')
    untouched(b)
    await f.restart({ crashed: true })
    serve()
    expect(await stop()).toMatchObject({ status: 'stopped', replayed: true })
    expect(f.store.activation(b.workId)).toMatchObject({ status: expect.not.stringMatching(/cancelled|failed|done/) })
    // A Stop of its own still reaches it.
    expect(await orch.stopThread(a.threadId, 'user', { starter: 'local', clientRequestId: 'stop-2' })).toMatchObject({ ok: true, replayed: false })
    expect(status(b.workId)).toBe('cancelled')
  })

  it('a Stop cut off before the bots took it is asked for again while its work goes on, and never of the next work', async () => {
    const a = await work('a')
    const cutOff = vi.spyOn(f.bots, 'stopBotWork').mockRejectedValue(new Error('cut off'))
    const stop = (key: string) => orch.stopThread(a.threadId, 'user', { starter: 'local', clientRequestId: key })
    await expect(stop('one')).rejects.toThrow('cut off')
    await expect(stop('two')).rejects.toThrow('cut off')
    cutOff.mockRestore()
    expect(status(a.workId)).toBe('running')
    expect(await stop('one')).toMatchObject({ status: 'stopped' })
    expect(status(a.workId)).toBe('cancelled')
    await finish(f, a.payload, 'interrupted')
    const b = await workOn(a.threadId, 'b')
    await stop('two')
    untouched(b)
  })

  it('a Stop or a message that loses the thread on its way to the bots does nothing, and never falls back to an ordinary Stop', async () => {
    const a = await work('a')
    let b!: Awaited<ReturnType<typeof work>>
    const { stopBotWork } = f.bots
    const racing = vi.spyOn(f.bots, 'stopBotWork').mockImplementation(async (target, by) => {
      await finish(f, a.payload, 'completed', { text: 'A is done.' })
      b = await workOn(a.threadId, 'b')
      return stopBotWork.call(f.bots, target, by)
    })
    expect(await orch.stopThread(a.threadId, 'user', { starter: 'local', clientRequestId: 'racing' })).toMatchObject({ ok: false, status: 'ignored' })
    expect(f.bots.noteBotWork({ threadId: a.threadId, activationId: a.workId }, 'For A.', { from })).toBe('changed')
    untouched(b)
    racing.mockRestore()
    // The bots' own late Stop of the first ends no turn of the second either.
    await (f.bots as unknown as { stopRun(row: unknown, by: 'local'): Promise<void> }).stopRun({ ...f.store.activation(a.workId)!, status: 'running' }, 'local')
    untouched(b)
  })

  it('while the first goes on it is the one stopped, whatever newer row its thread has', async () => {
    const a = await work('a')
    const b = await work('b')
    // The second lost the thread and runs on its own; a row that says otherwise names nobody.
    f.runs.store.db.statement('DELETE FROM delegations').run()
    project(a.threadId, a.workId, 'done')
    project(a.threadId, b.workId, 'running')
    expect(f.runs.noteBotWork(a.threadId, 'For A.', { from })).toBe('noted')
    expect(notes(a.workId)).toEqual(['For A.'])
    expect(await orch.stopThread(a.threadId, 'user', { starter: 'local' })).toMatchObject({ ok: true })
    expect(status(a.workId)).toBe('cancelled')
    untouched(b)
  })

  it('work that waits is stopped and noted as before, and an earlier run of it stops nothing', async () => {
    const a = await work('a')
    f.store.moveActivation(a.workId, ['running'], 'paused', { endReason: 'unknown_calls' })
    f.runs.markTerminal(a.runId, 'completed')
    expect(f.runs.noteBotWork(a.threadId, 'More.', { from })).toBe('held')
    expect(await orch.abortRun(a.runId, 'old-run', a.threadId, 'local')).toMatchObject({ status: 'ignored', reason: 'run_not_active' })
    expect(status(a.workId)).toBe('paused')
    expect(await orch.stopThread(a.threadId, 'user', { starter: 'local' })).toMatchObject({ ok: true })
    expect(status(a.workId)).toBe('cancelled')
  })

  it.each<{ why: string; make: (a: { workId: string; threadId: string }, b: { workId: string }) => void }>([
    { why: 'the bots are not running', make: () => f.runs.setBotPort(null) },
    { why: 'bots.db can not be read', make: () => { vi.spyOn(f.store, 'workThread').mockImplementation(() => { throw new Error('unreadable') }) } },
    { why: 'bots.db can not be read and it has no rows', make: () => {
      f.runs.store.db.statement('DELETE FROM delegations').run()
      vi.spyOn(f.store, 'workThread').mockImplementation(() => { throw new Error('unreadable') })
    } },
    { why: 'two pieces of work are recorded on it', make: (a) => { f.store.run("UPDATE bot_activations SET status = 'paused' WHERE id = ?", a.workId) } },
    { why: 'the first holds it still, ended, while the second runs there', make: (a) => holds(a.threadId, a.workId) }
  ])('nothing acts on the thread when $why, and an ordinary thread stops as ever', async ({ make }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const a = await work('a')
    await finish(f, a.payload, 'completed', { text: 'A is done.' })
    const b = await workOn(a.threadId, 'b')
    make(a, b)
    expect(await orch.stopThread(a.threadId, 'user', { starter: 'local', clientRequestId: 'k' })).toMatchObject({ ok: false, status: 'rejected' })
    expect(await orch.abortRun(b.runId, 'k2', a.threadId, 'local')).toMatchObject({ status: 'rejected' })
    expect(f.runs.noteBotWork(a.threadId, 'Hello.', { from })).toBe('unclear')
    untouched(b)

    const sent = await f.runs.sendWithStart({ kind: 'send', threadId: 'ordinary', clientRequestId: 'o1', source: 'user', starter: 'local' }, (runId) => ({ runId }))
    if (sent.status !== 'accepted') throw new Error('not sent')
    f.runs.markStarting(sent.runId)
    f.runs.markRunning(sent.runId)
    expect(f.runs.noteBotWork('ordinary', 'Hello.')).toBeNull()
    expect(await orch.stopThread('ordinary', 'user', { starter: 'local', clientRequestId: 'k' })).toMatchObject({ ok: true, status: 'stopped', activeRuns: [{ runId: sent.runId }] })
  })
})
