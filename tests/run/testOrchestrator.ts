import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import type { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { EffectWorker } from '../../src/mms/run/EffectWorker'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'

import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import type { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'
import { PI } from './phase6Fixture'

type Collaborators = ConstructorParameters<typeof OrchestratorService> extends [RunEngine, ...infer Rest] ? Rest : never

export function startOrchestratorWorker(orchestrator: OrchestratorService, engine: RunEngine): EffectWorker {
  orchestrator.recoverRunEngineOnBoot()
  const worker = new EffectWorker({ outbox: engine.outbox, owner: engine.leaseOwner, executors: orchestrator.effectExecutors() })
  worker.start()
  orchestrator.attachEffectWorker(worker)
  return worker
}

/** Own a database for callers that only need an in-process orchestrator. */
export function testOrchestrator(...collaborators: Collaborators) {
  const profileHome = mkdtempSync(join(tmpdir(), 'mousse-test-run-engine-'))
  const fixture = openTestOrchestrator(profileHome, ...collaborators)
  fixture.start()
  onTestFinished(async () => {
    await fixture.close()
    rmSync(profileHome, { recursive: true, force: true })
  })
  return fixture
}

function openTestOrchestrator(profileHome: string, ...collaborators: Collaborators) {
  const db = new ProfileDatabase({ profileHome })
  const engine = new RunEngine({ store: new RunStore(db) })
  const orchestrator = new OrchestratorService(engine, ...collaborators)
  let worker: EffectWorker | undefined
  const close = async () => {
    await worker?.stop()
    orchestrator.detachRunEngine()
    engine.shutdown()
    db.close()
  }
  return { orchestrator, engine, close, start: () => { worker = startOrchestratorWorker(orchestrator, engine) } }
}

const fixtureDatabases = new WeakMap<ThreadDataStore, { path: string; close: Array<() => Promise<void>> }>()

/** A test orchestrator with the given durable thread store and provider adapters. */
export function createOrchestrator(home: string, store: ThreadDataStore, adapters: ProviderAdapter[] = [], engine?: RunEngine, questions?: UserQuestionService, stats?: import('../../src/mms/stats/LineEditStatsStore').LineEditStatsStore): OrchestratorService {
  process.env.MOUSSE_HOME = home
  const settings = () => ({ ...getDefaultSettings(), provider: { ...getDefaultSettings().provider, ...PI } })
  const collaborators: Collaborators = [
    new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(),
    { get: settings, getSettings: settings } as never, { getConnectedProviders: () => [] } as never,
    undefined, undefined, undefined, undefined, stats, undefined, { questions }
  ]
  let startWorker: (() => void) | undefined
  let orch: OrchestratorService
  if (engine) {
    orch = new OrchestratorService(engine, ...collaborators)
  } else {
    let database = fixtureDatabases.get(store)
    if (!database) {
      const owned = { path: mkdtempSync(join(tmpdir(), 'mousse-phase6-run-')), close: [] as Array<() => Promise<void>> }
      fixtureDatabases.set(store, owned)
      onTestFinished(async () => {
        for (const close of owned.close.reverse()) await close()
        fixtureDatabases.delete(store)
        rmSync(owned.path, { recursive: true, force: true })
      })
      database = owned
    }
    const fixture = openTestOrchestrator(database.path, ...collaborators)
    database.close.push(fixture.close)
    orch = fixture.orchestrator
    startWorker = fixture.start
  }
  orch.setThreadStore(store)
  if (adapters.length > 0) orch.setHarness(testHarness({ adapters, profileHome: home }))
  startWorker?.()
  return orch
}
