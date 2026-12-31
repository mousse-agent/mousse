/**
 * `runs.wait` says what still comes of the work it was asked about (`more`, `nextRunIds`), over a real run engine.
 *
 * Inputs: whose subagent or background work it is (the asked run's, a later turn's of the same work, another person's);
 * how that stands (working, its result waiting, its turn started, ended); whether a turn was handed on by a pause.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { waitOnRun, type RunWaitReply } from '../../src/mms/run/runWait'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('a wait on a run says what still comes of its work', () => {
  let f: DelegationFixture
  beforeEach(() => { f = delegationFixture() })
  afterEach(() => f.dispose())

  const read = (runId?: string): Promise<RunWaitReply> => waitOnRun(
    { engine: f.engine, waitingOnPerson: () => 0, queued: () => 0, reply: (_thread, id) => `transcript of ${id}` },
    { threadId: 'parent', ...(runId ? { runId } : {}), timeoutMs: 0, resultMaxChars: 1_000 }
  )
  /** The turn the thread starts by itself for what waits in its inbox. */
  const wake = () => {
    const before = new Set(f.engine.listRuns('parent').map((run) => run.runId))
    f.reconciler.runOnce()
    const [run] = f.engine.listRuns('parent').filter((entry) => !before.has(entry.runId))
    expect(run?.source).toBe('wake')
    f.engine.markStarting(run!.runId)
    return f.engine.markRunning(run!.runId)
  }

  /** Run `runId` pauses for a usage limit, and the turn that carries it on runs. */
  const pausedAndResumed = async (runId: string) => {
    const until = new Date(Date.parse(f.now()) + 60_000).toISOString()
    f.engine.pauseRun({ runId, pause: { reason: 'usage_limit', until, estimated: false, provider: 'claude', limitKind: 'five_hour', count: 1, autoResume: true }, resumeAt: until })
    const resumed = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: 'parent', clientRequestId: `resume:${runId}`, source: 'resume_now', continuationOfRunId: runId })
    if (resumed.status !== 'accepted') throw new Error('resume refused')
    f.engine.markStarting(resumed.runId)
    return f.engine.markRunning(resumed.runId)
  }

  it('work paused and resumed twice ends once: no run it passed through comes after it', async () => {
    const work = await f.runningRun('parent', 'send-1', 'mcp')
    const last = await pausedAndResumed((await pausedAndResumed(work.runId)).runId)
    f.finish(last.runId, 'the answer')
    const reply = await read(work.runId)
    expect(reply).toMatchObject({ status: 'finished', run: { runId: last.runId }, continuedFrom: work.runId, resultText: 'the answer', more: false })
    expect(reply.nextRunIds).toBeUndefined()
  })

  it('its own subagent: more until the turn that answers it ended, then nothing', async () => {
    const work = await f.runningRun('parent', 'send-1', 'mcp')
    const task = await f.delegate(work.runId, 'a')
    f.finish(work.runId, 'reply one')
    expect(await read(work.runId)).toMatchObject({ status: 'finished', resultText: 'reply one', more: true })
    f.finish(task.childRunId)
    expect((await read(work.runId)).nextRunIds).toBeUndefined()
    expect(await read(work.runId)).toMatchObject({ more: true })
    const answer = wake()
    expect(await read(work.runId)).toMatchObject({ nextRunIds: [answer.runId] })
    f.finish(answer.runId)
    expect(await read(answer.runId)).toMatchObject({ status: 'finished', resultText: `transcript of ${answer.runId}`, more: false })
  })

  it('another person\'s subagent and background work there are none of it, at any point', async () => {
    const work = await f.runningRun('parent', 'send-1', 'mcp')
    f.finish(work.runId, 'reply one')
    const other = await f.runningRun('parent', 'send-2', 'gui')
    const task = await f.delegate(other.runId, 'b')
    f.finish(other.runId)
    const nothing = async () => {
      const reply = await read(work.runId)
      expect(reply).toMatchObject({ status: 'finished', more: false })
      expect(reply.nextRunIds).toBeUndefined()
    }
    await nothing()
    // The thread itself does go on: a wait for the thread is told so.
    expect(await read()).toMatchObject({ status: 'idle', more: true, lastRun: { runId: other.runId, status: 'completed' } })
    f.finish(task.childRunId)
    await nothing()
    f.finish(wake().runId)
    await nothing()
    f.engine.inbox.append({ threadId: 'parent', starter: 'local', kind: 'reconcile_notice', payload: { kind: 'monitor', text: 'A line.', setByRun: other.runId } })
    await nothing()
  })

  it('two subagents of one turn that end one after the other: each answer leads to the next', async () => {
    const work = await f.runningRun('parent', 'send-1', 'mcp')
    const first = await f.delegate(work.runId, 'a')
    const second = await f.delegate(work.runId, 'b')
    f.finish(work.runId)
    f.finish(first.childRunId)
    const one = wake()
    // The first answer starts a subagent of its own, which ends last.
    const third = await f.delegate(one.runId, 'c')
    f.finish(one.runId)
    expect(await read(one.runId)).toMatchObject({ more: true })
    f.finish(second.childRunId)
    const two = wake()
    f.finish(two.runId)
    expect((await read(work.runId)).nextRunIds).toEqual([one.runId, two.runId])
    expect((await read(one.runId)).nextRunIds).toEqual([two.runId])
    // Read as the second answer, the first one's subagent is still this work's.
    expect(await read(two.runId)).toMatchObject({ more: true })
    f.finish(third.childRunId)
    const three = wake()
    f.finish(three.runId)
    expect((await read(two.runId)).nextRunIds).toEqual([three.runId])
    expect((await read(three.runId)).more).toBe(false)
  })

  it('one turn that answers two people\'s subagents at once: asked from the first run, the other\'s next is none of it', async () => {
    const work = await f.runningRun('parent', 'send-1', 'mcp')
    const own = await f.delegate(work.runId, 'a')
    f.finish(work.runId)
    const other = await f.runningRun('parent', 'send-2', 'gui')
    const theirs = await f.delegate(other.runId, 'b')
    const slow = await f.delegate(other.runId, 'c')
    f.finish(other.runId)
    f.finish(own.childRunId)
    f.finish(theirs.childRunId)
    const shared = wake()
    f.finish(shared.runId)
    expect(await read(work.runId)).toMatchObject({ more: false, nextRunIds: [shared.runId] })
    f.finish(slow.childRunId)
    f.finish(wake().runId)
    expect(await read(work.runId)).toMatchObject({ more: false, nextRunIds: [shared.runId] })
  })

  it('an answer that a usage limit paused comes with its reply once the turn that carried it on ended', async () => {
    const work = await f.runningRun('parent', 'send-1', 'mcp')
    const task = await f.delegate(work.runId, 'a')
    f.finish(work.runId)
    f.finish(task.childRunId)
    const answer = wake()
    const resumed = await pausedAndResumed(answer.runId)
    // The turn that carries on takes over what the paused one delivered (`OrchestratorService`), and has read it by its end.
    const rows = f.engine.inbox.releaseRunDeliveries(answer.runId)
    expect(rows).toHaveLength(1)
    f.engine.inbox.markDelivered(rows)
    f.engine.inbox.markAcknowledged(rows)
    f.engine.markTerminal(resumed.runId, 'completed')
    expect((await read(work.runId)).nextRunIds).toEqual([answer.runId, resumed.runId])
    expect(await read(answer.runId)).toMatchObject({ status: 'finished', run: { runId: resumed.runId }, continuedFrom: answer.runId, resultText: `transcript of ${resumed.runId}`, more: false })
  })
})
