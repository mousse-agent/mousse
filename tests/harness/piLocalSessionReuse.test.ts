/**
 * A keyless local model server has no credential, so its Pi connection names its account by the
 * connection itself (`piLocalSubject`). Without that the gateway reads "account unknown" on every
 * turn and drops the thread's Pi session before each follow-up, which starts a new Pi process.
 *
 * Inputs: a keyless local connection (keeps the session), the same connection after a key is saved
 * for it (a credential change: hands over), another connection (another account), a removed
 * connection, and a provider with no credential and no connection (control: the danger is real).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import type { ProviderAdapter, TurnInput, TurnResult } from '../../src/mms/harness/adapter'
import { piRpcProfileOptions, type PiProfileAuth } from '../../src/mms/harness/drivers/pi/profile'
import type { Harness } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { piRuntimePaths } from '../../src/mms/harness/pi/launch'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectWorker } from '../../src/mms/run/EffectWorker'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'
import { PI_TEST_CAPABILITIES } from '../support/piStub'

class PiTurns implements ProviderAdapter {
  readonly driver = 'pi' as const
  readonly capabilities = PI_TEST_CAPABILITIES
  readonly turns: TurnInput[] = []

  async startTurn(input: TurnInput, sink: Parameters<ProviderAdapter['startTurn']>[1], _ctl: unknown, host: Parameters<ProviderAdapter['startTurn']>[3]): Promise<TurnResult> {
    this.turns.push(input)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    host.context.nativeHistoryAfterTurn('ok')
    return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [], providerRef }
  }

  async interrupt(): Promise<'not_active'> {
    return 'not_active'
  }
}

describe('a keyless local server keeps its Pi session between turns', () => {
  let home: string
  let engine: RunEngine
  let worker: EffectWorker
  let orch: OrchestratorService
  let store: ThreadDataStore
  let harness: Harness
  let forgotten: string[]
  /** The local connections by id (their address), and the keys saved in the credential store. */
  let connections: Map<string, string>
  let keys: Map<string, string>
  /** The provider the instance's turns run on. */
  let provider: string
  let clock: number

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-pi-local-'))
    process.env.MOUSSE_HOME = home
    store = new ThreadDataStore(new ProjectManager())
    orch = new OrchestratorService(new AgentRegistry(), new TaskQueue(), new WorktreeManager(home), new PtyManager(), { get: () => getDefaultSettings() } as never, {} as never)
    orch.setThreadStore(store)
    forgotten = []
    connections = new Map([['local-ollama', 'http://127.0.0.1:11434'], ['local-vllm', 'http://127.0.0.1:8000']])
    keys = new Map()
    provider = 'local-ollama'
    clock = Date.now()
    const auth = {
      has: () => false,
      storedApiKey: () => undefined,
      models: { getModels: () => [] },
      credentials: { get: (id: string) => (keys.has(id) ? { type: 'api_key', key: keys.get(id) } : undefined) },
      local: {
        has: (id: string) => connections.has(id),
        get: (id: string) => (connections.has(id) ? { id, root: connections.get(id)! } : undefined)
      }
    } as unknown as PiProfileAuth
    const options = piRpcProfileOptions({ auth: () => auth, runtime: piRuntimePaths(home), env: {} })!
    let stored: unknown = { 'pi:local-ollama': { driver: 'pi', enabled: true }, 'pi:groq': { driver: 'pi', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const pi = adapterDriver(new PiTurns(), {
      runtime: {
        auth: async () => ({ state: 'signed_in' }),
        // The profile's identity, as the RPC runtime hands it to the gateway (`createRpcRuntime`).
        identity: async () => options.identity!(provider),
        forgetConversation: (threadId) => forgotten.push(threadId)
      }
    })
    harness = testHarness({ drivers: [pi], instances, profileHome: home, now: () => clock })
    orch.setHarness(harness)
    engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: home })) })
    orch.setRunEngine(engine)
    orch.recoverRunEngineOnBoot()
    worker = new EffectWorker({ outbox: engine.outbox, executors: orch.effectExecutors(), owner: engine.leaseOwner })
    worker.start()
    orch.attachEffectWorker(worker)
  })

  afterEach(async () => {
    await worker.stop()
    orch.attachEffectWorker(null)
    orch.setRunEngine(null)
    engine.store.db.close()
    harness.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  /** Sends one turn on the thread; returns the sessions forgotten before it. */
  let sent = 0
  const send = async (threadId: string): Promise<string[]> => {
    const before = forgotten.length
    clock += 1_000
    await orch.send(`turn ${++sent}`, false, { threadId, clientRequestId: `send-${sent}` })
    return forgotten.slice(before)
  }
  const thread = (name: string) => {
    const created = store.createThread(name)
    orch.setThreadModelOverride(created.id, { instanceId: `pi:${provider}`, llmProvider: provider, model: 'm' })
    return created.id
  }

  it('keeps the session for every follow-up of a keyless connection', async () => {
    const id = thread('keyless')
    await send(id)
    expect(await send(id)).toEqual([])
    expect(await send(id)).toEqual([])
    const [latest] = engine.listRuns(id)
    expect(engine.bindingForRun(latest.runId)?.accountId).toBeDefined()
  })

  it('hands the history over once a key is saved for the server', async () => {
    const id = thread('keyed later')
    await send(id)
    keys.set('local-ollama', 'server-key')
    expect(await send(id)).toEqual([id])
    // The key is the account from now on: the next follow-up keeps the new session.
    expect(await send(id)).toEqual([])
  })

  it('names each connection apart, and a removed one not at all', async () => {
    const ollama = await options().identity('local-ollama')
    expect(ollama).toMatch(/^local:/)
    expect(await options().identity('local-ollama')).toBe(ollama)
    expect(await options().identity('local-vllm')).not.toBe(ollama)
    connections.delete('local-ollama')
    expect(await options().identity('local-ollama')).toBeUndefined()
  })

  it('control: a provider with no credential and no connection still hands the history over on every turn', async () => {
    provider = 'groq'
    const id = thread('no credential')
    await send(id)
    expect(await send(id)).toEqual([id])
  })

  function options() {
    const auth = {
      credentials: { get: () => undefined },
      local: { has: (id: string) => connections.has(id), get: (id: string) => (connections.has(id) ? { id, root: connections.get(id)! } : undefined) }
    } as unknown as PiProfileAuth
    const made = piRpcProfileOptions({ auth: () => auth, runtime: piRuntimePaths(home), env: {} })!
    return { identity: async (id: string) => made.identity!(id) }
  }
})
