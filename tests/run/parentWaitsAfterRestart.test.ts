/**
 * A thread whose subagents still work shows Waiting, also after Mousse restarts: the subagents go on, and the thread
 * goes on when they finish.
 *
 * Inputs: a real service on a temporary home, stopped and started again, with a subagent on another computer (its task
 * stays open over a restart); a finished task, and a review a person started, which wakes no one.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import type { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import type { RunEngine } from '../../src/mms/run/RunEngine'
import { delegationFixture } from './delegationFixture'

type Service = MousseMainService & { runEngine: RunEngine; threadRuntimes: ThreadRuntimeManager; orchestrator: OrchestratorService }

const REMOTE = { node: 'node-mac', prompt: 'Run the tests', permissionMode: 'accept_edits' as const, worktree: true, projectId: 'far-project', instanceId: null, model: null, deadlineAt: null }

let root: string
let main: Service
const start = async (): Promise<void> => {
  main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true, ownerKind: 'test' }) as Service
  await main.start()
}
const restart = async (): Promise<void> => {
  await main.stop()
  await start()
}
/** A thread that gave a subagent on another computer a task and ended its turn. */
const parentOfRemoteTask = async (): Promise<{ threadId: string; delegationId: string; childRunId: string }> => {
  const { id: threadId } = main.threads.createThread('Parent')
  const sent = await main.runEngine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: 'send-1', source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  const { runId } = sent
  main.runEngine.markStarting(runId)
  main.runEngine.markRunning(runId)
  const task = await main.runEngine.requestDelegation({
    parentThreadId: threadId, parentRunId: runId, clientRequestId: `delegation:${runId}:call-1`, prompt: 'Run the tests', title: 'Mac tester', workspace: 'isolated', wake: 'always',
    remote: REMOTE
  })
  main.runEngine.markTerminal(runId, 'completed')
  return { threadId, ...task }
}
const shown = (threadId: string): string | undefined => main.threadRuntimes.getActivitySnapshot()[threadId]

describe('a thread that waits on a subagent, after a restart', () => {
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-parent-waits-')))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await start()
  }, 60_000)
  afterEach(async () => {
    await main.stop()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }, 60_000)

  it('shows Waiting until the subagent is done', async () => {
    const parent = await parentOfRemoteTask()
    expect(shown(parent.threadId)).toBe('waiting')
    await restart()
    expect(main.runEngine.delegations.get(parent.delegationId)).toMatchObject({ status: 'running' })
    expect(shown(parent.threadId)).toBe('waiting')
    expect(main.threadRuntimes.waitsOnWork(parent.threadId)).toBe(true)
    await main.runEngine.settleRemoteRun(parent.childRunId, 'completed', undefined, 'All pass')
    expect(main.threadRuntimes.waitsOnWork(parent.threadId)).toBe(false)
  }, 60_000)
})

it('lists the threads a running task wakes: not one whose task is done, nor one with only a review a person started', async () => {
  const f = delegationFixture()
  try {
    const waits = await f.runningRun('waits')
    await f.delegate(waits.runId, 'call-1')
    await f.delegate(waits.runId, 'call-2')
    const done = await f.runningRun('done')
    f.finish((await f.delegate(done.runId, 'call-1')).childRunId)
    const reviewed = await f.runningRun('reviewed')
    f.finish(reviewed.runId)
    await f.delegate(reviewed.runId, 'review', {
      instanceId: 'pi:openai', model: 'gpt-x', readOnly: true,
      fork: { origin: 'direct', sourceThreadId: 'reviewed', sourceRunId: reviewed.runId, sourceRunOrdinal: reviewed.ordinal, headEntryId: 'head', instanceId: 'pi:openai', model: 'gpt-x', readOnly: true, forkedAt: '2026-12-01T00:00:00.000Z' }
    })
    expect(f.engine.delegations.listWaitingParents()).toEqual(['waits'])
  } finally {
    f.dispose()
  }
})
