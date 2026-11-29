/**
 * `TurnState.opensTurn` marks admitted runs whose user message opens a new turn in the transcript,
 * and stays off for runs that continue the previous turn (subagent-result wakes, restart re-runs).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'
import type { TurnState } from '../../src/shared/types'

describe('TurnState.opensTurn at admission and across phase changes', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  function setup() {
    home = mkdtempSync(join(tmpdir(), 'mousse-opens-turn-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const projects = new ProjectManager()
    const store = new ThreadDataStore(projects)
    const settings = { ...getDefaultSettings(), provider: { ...getDefaultSettings().provider, llmProvider: 'openai', model: 'gpt-replay' } }
    const orch = new OrchestratorService(
      new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(),
      { get: () => settings } as never, {} as never,
      undefined, undefined, undefined, undefined, undefined, projects
    )
    orch.setThreadStore(store)
    orch.setHarness(testHarness({ adapters: [], profileHome: home }))
    const engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })), pid: 4242 })
    orch.setRunEngine(engine)
    engine.reconcileOnBoot()
    cleanups.push(() => {
      engine.shutdown()
      orch.setRunEngine(null)
      engine.store.db.close()
    })
    return { orch, engine, store }
  }

  it('sets opensTurn on a new prompt admission, carries it through active phases, and drops it on completion', () => {
    const { orch, engine, store } = setup()
    const thread = store.createThread('Work', undefined, undefined, { started: true })
    const run = engine.store.createRun({ threadId: thread.id, source: 'gui' })
    const emitted: TurnState[] = []
    orch.on('turn-state', (state: TurnState) => emitted.push(state))

    const internal = orch as unknown as {
      getOrCreateSession: (id: string) => { threadId: string; messages: Array<{ role: string; turnId?: string }>; admissionRunId?: string }
      turnOpensTranscriptTurn: (session: unknown, reuse: boolean, display: boolean, opts?: Record<string, unknown>) => boolean
      publishTurnAdmission: (session: unknown, runId: string, opensTurn?: boolean) => void
      setTurnPhase: (threadId: string, phase: string, patch?: Record<string, unknown>) => void
    }
    const session = internal.getOrCreateSession(thread.id)

    expect(internal.turnOpensTranscriptTurn(session, false, true, { runId: run.runId, queueItemId: 'q1' })).toBe(true)
    internal.publishTurnAdmission(session, run.runId, true)
    expect(orch.getTurnState(thread.id)).toMatchObject({ turnId: run.runId, phase: 'queued', opensTurn: true })

    // Carries across active phases for the same run.
    internal.setTurnPhase(thread.id, 'thinking', { turnId: run.runId, step: { kind: 'starting' } })
    expect(orch.getTurnState(thread.id)).toMatchObject({ turnId: run.runId, phase: 'thinking', opensTurn: true })

    // Drops when the run settles.
    internal.setTurnPhase(thread.id, 'completed', { turnId: run.runId })
    expect(orch.getTurnState(thread.id).opensTurn).toBeUndefined()
    expect(emitted.at(-1)?.opensTurn).toBeUndefined()
  })

  it('leaves opensTurn off for subagent-result wakes, background notices, reuseLastUser, and restart re-runs', () => {
    const { orch, engine, store } = setup()
    const thread = store.createThread('Work', undefined, undefined, { started: true })
    const run = engine.store.createRun({ threadId: thread.id, source: 'wake' })

    const internal = orch as unknown as {
      getOrCreateSession: (id: string) => { threadId: string; messages: Array<{ role: string; turnId?: string }> }
      turnOpensTranscriptTurn: (session: unknown, reuse: boolean, display: boolean, opts?: Record<string, unknown>) => boolean
      publishTurnAdmission: (session: unknown, runId: string, opensTurn?: boolean) => void
    }
    const session = internal.getOrCreateSession(thread.id)

    // Subagent-result wake folds into the previous turn.
    expect(internal.turnOpensTranscriptTurn(session, false, true, {
      runId: run.runId,
      subagentNotice: [{ event: 'finished', childThreadId: 'sub-1', title: 'Reviewer' }]
    })).toBe(false)

    // Background-task continuation notice folds into the previous turn.
    expect(internal.turnOpensTranscriptTurn(session, false, true, {
      runId: run.runId,
      backgroundNotice: [{ taskId: 'bg-1', description: 'Tests' }]
    })).toBe(false)

    // Hidden / reuse turns never open a new transcript turn.
    expect(internal.turnOpensTranscriptTurn(session, true, true, { runId: run.runId })).toBe(false)
    expect(internal.turnOpensTranscriptTurn(session, false, false, { runId: run.runId })).toBe(false)

    // Restart re-run whose prompt already lives in the transcript with the same runId.
    session.messages.push({ role: 'user', turnId: run.runId })
    expect(internal.turnOpensTranscriptTurn(session, false, true, { runId: run.runId })).toBe(false)

    internal.publishTurnAdmission(session, run.runId, false)
    expect(orch.getTurnState(thread.id)).toMatchObject({ turnId: run.runId, phase: 'queued' })
    expect(orch.getTurnState(thread.id).opensTurn).toBeUndefined()
  })
})
