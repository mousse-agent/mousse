import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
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

/** Own a database for callers that only need an in-process orchestrator. */
export function testOrchestrator(...collaborators: Collaborators) {
  const profileHome = mkdtempSync(join(tmpdir(), 'mousse-test-run-engine-'))
  const fixture = openTestOrchestrator(profileHome, ...collaborators)
  onTestFinished(() => {
    fixture.close()
    rmSync(profileHome, { recursive: true, force: true })
  })
  return fixture
}

function openTestOrchestrator(profileHome: string, ...collaborators: Collaborators) {
  const db = new ProfileDatabase({ profileHome })
  const engine = new RunEngine({ store: new RunStore(db) })
  const orchestrator = new OrchestratorService(engine, ...collaborators)
  const close = () => {
    orchestrator.detachRunEngine()
    db.close()
  }
  return { orchestrator, engine, close }
}

const fixtureDatabases = new WeakMap<ThreadDataStore, { path: string; close: Array<() => void> }>()

/** A test orchestrator with the given durable thread store and provider adapters. */
export function createOrchestrator(home: string, store: ThreadDataStore, adapters: ProviderAdapter[] = [], engine?: RunEngine): OrchestratorService {
  process.env.MOUSSE_HOME = home
  const settings = () => ({ ...getDefaultSettings(), provider: { ...getDefaultSettings().provider, ...PI } })
  const collaborators = [new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(), { get: settings, getSettings: settings } as never, { getConnectedProviders: () => [] } as never] as const
  let orch: OrchestratorService
  if (engine) {
    orch = new OrchestratorService(engine, ...collaborators)
  } else {
    let database = fixtureDatabases.get(store)
    if (!database) {
      const owned = { path: mkdtempSync(join(tmpdir(), 'mousse-phase6-run-')), close: [] as Array<() => void> }
      fixtureDatabases.set(store, owned)
      onTestFinished(() => {
        for (const close of owned.close.reverse()) close()
        fixtureDatabases.delete(store)
        rmSync(owned.path, { recursive: true, force: true })
      })
      database = owned
    }
    const fixture = openTestOrchestrator(database.path, ...collaborators)
    database.close.push(fixture.close)
    orch = fixture.orchestrator
  }
  orch.setThreadStore(store)
  if (adapters.length > 0) orch.setHarness(testHarness({ adapters, profileHome: home }))
  return orch
}
