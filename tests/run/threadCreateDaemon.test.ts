/**
 * `thread_create` end to end (docs/run-engine/SPEC.md §15.1): a real `OrchestratorService`, Run Engine, effect
 * worker, thread store and Mousse MCP server, with a scripted provider runtime whose turns call the tool over
 * HTTP. Covers what the new thread is (project, workspace, model, mode, creator), the first message, the hop chain,
 * that a run has no count of threads it creates, and a creation that is retried, raced, or interrupted by a crash at
 * each step.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadDbClient } from '../../src/mms/data/threadDb/threadDbClient'
import { readAgentThreadReceipt } from '../../src/mms/orchestrator/agentThreadIntent'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { TURN_TOKEN_KEY, type AgentCreatedThread } from '../../src/mms/run/mcp/appTools'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import type { ChatMessage } from '../../src/shared/types'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import type { DriverRuntime } from '../../src/mms/harness/driver'
import { refusalOfResponse } from './appToolsFixture'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

/**
 * A fault a test puts before every atomic JSON write: the store writes a project thread's first `meta.json` directly
 * under the project's list lock, not through its own `writeJsonAtomic`, so a crash there is set up below both.
 */
const atomicWrites = vi.hoisted(() => ({ before: undefined as ((path: string) => void) | undefined }))
vi.mock('../../src/mms/data/AtomicFs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mms/data/AtomicFs')>()
  return {
    ...actual,
    atomicWriteJsonSync: (...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
      atomicWrites.before?.(args[0])
      actual.atomicWriteJsonSync(...args)
    }
  }
})

vi.setConfig({ testTimeout: 60_000 })

type Mcp = { url: string; token: string; turnToken?: string }
type Script = (input: TurnInput, mcp: Mcp | undefined, d: Phase6Daemon, adapter: VendorAdapter) => Promise<string>
type Rpc = Awaited<ReturnType<typeof rpc>>

/** A provider stand-in whose script gets the turn's MCP bridge. */
class VendorAdapter implements ProviderAdapter {
  readonly turns: TurnInput[] = []
  readonly abortedRuns = new Set<string>()
  private readonly interruptListeners = new Set<() => void>()
  constructor(readonly driver: ProviderDriverKind, readonly capabilities: ProviderCapabilities, private readonly script: (input: TurnInput, host: AdapterHost, adapter: VendorAdapter) => Promise<string>) {}

  configured(): boolean {
    return true
  }

  /** Holds the turn until `release` settles or the runtime is interrupted (a Stop), the way a live turn would end. */
  async hold(input: TurnInput, release: Promise<void>): Promise<void> {
    await Promise.race([
      release,
      new Promise<void>((resolve) => {
        const listener = (): void => {
          this.abortedRuns.add(input.runId)
          this.interruptListeners.delete(listener)
          resolve()
        }
        this.interruptListeners.add(listener)
        // A Stop aborts the turn of its own run only.
        if (input.signal.aborted) listener()
        else input.signal.addEventListener('abort', listener, { once: true })
      })
    ])
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push(input)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input, host, this)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    const native = this.capabilities.historyInjection === 'native'
    if (!native) host.context.nativeHistoryAfterTurn(text)
    return {
      text,
      aborted: false,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: native ? [...input.messages, { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() } as never] : [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function rpc(mcp: Mcp, method: string, params: Record<string, unknown>, id = 1) {
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mcp.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  return await response.json() as {
    result?: { content?: Array<{ text: string }>; tools?: Array<{ name: string }>; isError?: boolean }
    error?: { code: number; message: string; data?: { reason: string; conflict?: string; [key: string]: unknown } }
  }
}

const call = (mcp: Mcp, name: string, args: Record<string, unknown> = {}) =>
  rpc(mcp, 'tools/call', { name, arguments: mcp.turnToken ? { ...args, [TURN_TOKEN_KEY]: mcp.turnToken } : args })
const parse = <T = Record<string, unknown>>(response: Rpc): T => {
  if (response.error) throw new Error(`rpc error ${response.error.code}: ${response.error.message}`)
  if (response.result?.isError) throw new Error(response.result.content?.[0]?.text ?? 'tool error')
  return JSON.parse(response.result!.content![0].text) as T
}
/** The words of a refusal, or of a JSON-RPC error. */
const refusal = (response: Rpc): string => response.error?.message ?? refusalOfResponse(response)?.message ?? ''

describe('thread_create end to end (SPEC §15.1)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    atomicWrites.before = undefined
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }
  const GO = 'Go'

  /** A daemon whose threads all run on one scripted runtime that talks to the real MCP server. `parent` is the usual creator. */
  /** `runtime`: what the Claude entry lists and its sign-in, as the model picker reads them (default: lists nothing). */
  const world = (script: Script, runtime?: Partial<DriverRuntime>) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-thread-create-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    let created: Phase6Daemon | undefined
    const adapter = new VendorAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, async (input, host, self) => {
      const bridge = host.bridge
      return script(input, bridge?.mcp ? { ...bridge.mcp, turnToken: bridge.turnToken } : undefined, created!, self)
    })
    const d = runtime ? phase6Daemon(home, [], { drivers: [adapterDriver(adapter, { runtime })] }) : phase6Daemon(home, [adapter])
    created = d
    const credentials = new McpCredentials(d.engine.store)
    const server = new MousseMcpServer({ credentials, registry: d.orch.mcpToolRegistry() })
    stops.push(async () => {
      d.orch.setMcpAttachment(null)
      await server.stop()
      await d.stop()
    })
    const project = d.projects.openProject(join(home, 'project'))
    // A Git project (with one commit) for the creations that ask for, or run in, a worktree. The creators live in the plain one.
    mkdirSync(join(home, 'repo'))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: join(home!, 'repo'), stdio: 'ignore' })
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    const repo = d.projects.openProject(join(home, 'repo'))
    const thread = (name: string, mode?: PermissionMode) => {
      const made = d.store.createThread(name, project.id)
      d.orch.setThreadModelOverride(made.id, MODEL)
      if (mode) d.orch.setThreadPermissionMode(made.id, mode)
      return made
    }
    const parent = thread('Parent')
    const other = thread('Other work')
    const events = (threadId: string, type: string) => d.engine.listEvents(threadId).filter((event) => event.type === type)
    const marker = (threadId: string) => events(threadId, 'agent.action').filter((event) => (event.payload as { action?: string }).action === 'created_thread')
    const messages = (threadId: string): ChatMessage[] => d.orch.getOrCreateSession(threadId).messages
    /** Threads the creator launched. */
    const launchedBy = (threadId: string) => d.store.listAllThreads().filter((entry) => entry.createdByThreadId === threadId)
    const turnsOf = (threadId: string) => adapter.turns.filter((turn) => turn.threadId === threadId)
    const run = (threadId: string, prompt: string, clientRequestId: string) => d.orch.send(prompt, false, { threadId, clientRequestId })
    return {
      d, adapter, credentials, server, project, repo, parent, other, thread, events, marker, messages, launchedBy, turnsOf, run,
      attach: async () => { await server.start(); d.orch.setMcpAttachment(server) },
      create: (mcp: Mcp, args: Record<string, unknown> = {}) => call(mcp, 'thread_create', { kind: 'thread', projectId: project.id, ...args })
    }
  }

  describe('what the new thread is', () => {
    it('stores the creator\'s mode whatever the profile default is, so a default loosened later cannot widen the thread past its creator', async () => {
      const ids: { full?: string } = {}
      const seen: Record<string, AgentCreatedThread> = {}
      const w = world(async (input, mcp) => {
        if (input.threadId === w.parent.id) seen.fromDefault = parse<AgentCreatedThread>(await w.create(mcp!, { clientRequestId: 'd1' }))
        if (input.threadId === ids.full) seen.fromFull = parse<AgentCreatedThread>(await w.create(mcp!, { clientRequestId: 'f1' }))
        return 'ok'
      })
      const full = w.thread('Full caller', 'full')
      ids.full = full.id
      await w.attach()
      await w.run(w.parent.id, GO, 'go-1')
      await w.run(full.id, GO, 'go-2')

      // The profile default is Auto-accept edits: a creator in that mode stores it, and a `full` one cannot widen it.
      for (const result of Object.values(seen)) expect(result.permissionMode).toBe('accept_edits')
      for (const result of Object.values(seen)) expect(w.d.store.getThread(result.threadId)?.permissionMode).toBe('accept_edits')
      expect(w.d.store.getThread(seen.fromDefault.threadId)).toMatchObject({ name: 'New Thread', createdByThreadId: w.parent.id })
      // The person loosens the default: the launched threads, their later turns and their forks keep the creator's mode.
      ;(w.d.orch as unknown as { settingsStore: { get(): { permissions: { defaultMode: string } } } }).settingsStore.get().permissions.defaultMode = 'full'
      for (const result of Object.values(seen)) expect(w.d.orch.requestedPermissionMode(result.threadId)).toBe('accept_edits')
    })

    it('the first turn runs where the result says: in a worktree on a Git project, in the project folder on any other', async () => {
      const seen: Record<string, AgentCreatedThread> = {}
      const w = world(async (input, mcp) => {
        if (input.threadId !== w.parent.id) return 'ok'
        seen.plain = parse<AgentCreatedThread>(await w.create(mcp!, { message: 'Edit the files', clientRequestId: 'run-plain' }))
        seen.git = parse<AgentCreatedThread>(await call(mcp!, 'thread_create', { kind: 'thread', projectId: w.repo.id, message: 'Edit the files', clientRequestId: 'run-git' }))
        return 'ok'
      })
      await w.attach()
      await w.run(w.parent.id, GO, 'go')
      for (const made of Object.values(seen)) await waitFor(() => w.d.engine.getRun((made.firstMessage as { runId: string }).runId)?.status === 'completed', 'the first run')
      const norm = (path: string | null) => (path ?? '').replace(/\\/g, '/').toLowerCase()
      expect(norm(w.turnsOf(seen.plain.threadId)[0].cwd)).toBe(norm(join(home!, 'project')))
      expect(seen.plain.runsIn).toBe('project_folder')
      expect(norm(w.turnsOf(seen.git.threadId)[0].cwd)).toContain(seen.git.threadId.toLowerCase())
      expect(norm(w.turnsOf(seen.git.threadId)[0].cwd)).not.toBe(norm(join(home!, 'repo')))
      expect(seen.git.runsIn).toBe('own_worktree')
    })
  })

  describe('a person\'s Stop', () => {
    it('a person\'s Stop of the creator stops the launched threads that run work an agent started, and leaves one a person is working in', async () => {
      const release = deferred()
      const seen: { made?: AgentCreatedThread[] } = {}
      const w = world(async (input, mcp, _d, adapter) => {
        if (input.threadId === w.parent.id) {
          seen.made = [
            parse<AgentCreatedThread>(await w.create(mcp!, { message: 'Long task A', clientRequestId: 'a' })),
            parse<AgentCreatedThread>(await w.create(mcp!, { message: 'Quick task B', clientRequestId: 'b' }))
          ]
          return 'launched'
        }
        if (input.prompt.includes('Long')) await adapter.hold(input, release.promise)
        return 'worked'
      })
      await w.attach()
      await w.run(w.parent.id, GO, 'go')
      const [a, b] = seen.made!
      const aRun = (a.firstMessage as { runId: string }).runId
      await waitFor(() => w.d.engine.getRun(aRun)?.status === 'running', 'the launched turn')
      await waitFor(() => w.d.engine.getRun((b.firstMessage as { runId: string }).runId)?.status === 'completed', 'the quick launched turn')
      // A person starts working in B: the work there is theirs.
      await w.d.orch.send('Long job of my own', false, { threadId: b.threadId, clientRequestId: 'person-b', awaitMode: 'ack' })
      await waitFor(() => w.turnsOf(b.threadId).length === 2, 'the person\'s turn in B')

      await w.d.orch.stopThread(w.parent.id, 'user', { clientRequestId: 'person-stop' })
      await waitFor(() => w.d.engine.getRun(aRun)?.status !== 'running', 'the launched run to stop')
      expect(w.adapter.abortedRuns.has(aRun)).toBe(true)
      expect(w.d.engine.getActiveRun(b.threadId)?.status).toBe('running')
      release.resolve()
    })
  })

  describe('a crash during the creation', () => {
    type World = ReturnType<typeof world>
    const KEY = 'crash-1'

    /**
     * The first run of the creator asks for a thread with a first message after `arm` set up a fault; between
     * the first run and the second, the creator's own mode and the profile's default are changed. The second run
     * asks again with the same key and arguments.
     */
    const crashed = async (arm: (w: World) => void) => {
      const replies: Record<string, Rpc> = {}
      const w = world(async (input, mcp) => {
        if (input.threadId !== w.parent.id) return 'ok'
        // The retry runs on another model, so its prompt starts with the model-change note: key by the user's own text.
        const own = input.prompt.split('\n\n').at(-1)!
        replies[own] = await w.create(mcp!, { title: 'Crash test', instanceId: 'claude', model: 'sonnet', message: 'Start here', clientRequestId: KEY })
        return 'ok'
      })
      w.d.orch.setThreadPermissionMode(w.parent.id, 'ask')
      arm(w)
      await w.attach()
      await w.run(w.parent.id, GO, 'go-1')
      return { w, replies, key: `thread_create:${w.parent.id}:mcp:${KEY}` }
    }

    /** The second attempt, from a creator that looks different now: another mode, another model. */
    const retry = async (w: World, replies: Record<string, Rpc>) => {
      w.d.orch.setThreadPermissionMode(w.parent.id, 'full')
      w.d.orch.setThreadModelOverride(w.parent.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'haiku' })
      await w.run(w.parent.id, 'again', 'go-2')
      return parse<AgentCreatedThread>(replies.again)
    }

    /** Exactly one complete thread, made from the first attempt's launch, with one marker and one first message. */
    const expectOneComplete = async (w: World, made: AgentCreatedThread) => {
      expect(w.launchedBy(w.parent.id)).toHaveLength(1)
      const thread = w.d.store.getThread(made.threadId)!
      expect(thread).toMatchObject({ name: 'Crash test', permissionMode: 'ask', createdByThreadId: w.parent.id, modelOverride: { instanceId: 'claude', model: 'sonnet' } })
      expect(made).toMatchObject({ title: 'Crash test', permissionMode: 'ask', model: { instanceId: 'claude', model: 'sonnet' } })
      expect(w.marker(made.threadId)).toHaveLength(1)
      expect(made.firstMessage).toMatchObject({ sent: true })
      await waitFor(() => w.d.engine.getRun((made.firstMessage as { runId: string }).runId)?.status === 'completed', 'the first run')
      expect(w.d.engine.listRuns(made.threadId)).toHaveLength(1)
      expect(w.turnsOf(made.threadId)).toHaveLength(1)
      expect(w.turnsOf(made.threadId)[0]).toMatchObject({ model: 'sonnet', permissionMode: 'ask' })
    }

    /** Throws once, when the store writes `file` of the thread the creation decided on (the creator's own files are left alone). */
    const failOnce = (w: World, file: string) => {
      const fault = (path: string) => {
        if (!path.endsWith(file)) return
        const decided = w.d.engine.store.listUnfinishedThreadCreations('1970-01-01T00:00:00.000Z').map((receipt) => readAgentThreadReceipt(receipt)?.intent.threadId)
        if (!decided.some((id) => id && path.includes(id))) return
        disarm()
        throw new Error(`crash while writing ${file}`)
      }
      let disarm = () => { atomicWrites.before = undefined }
      if (file === 'meta.json') {
        atomicWrites.before = fault
        return
      }
      const call = ThreadDbClient.prototype.callSync
      const spy = vi.spyOn(ThreadDbClient.prototype, 'callSync').mockImplementation(function (this: ThreadDbClient, op, ...args) {
        if (op === 'create') fault(join(String(args[0]), 'thread.db'))
        return Reflect.apply(call, this, [op, ...args])
      })
      disarm = () => spy.mockRestore()
    }

    it.each([
      ['thread.db', 'after lifecycle registration and before SQLite creation'],
      ['meta.json', 'after SQLite creation and before meta.json']
    ])('inside createThread, %s (%s): the retry leaves one complete thread', async (file) => {
      const { w, replies } = await crashed((world) => failOnce(world, file))
      expect(refusal(replies[GO])).toMatch(/crash while writing/)
      const made = await retry(w, replies)
      expect(made.replayed).toBe(false)
      await expectOneComplete(w, made)
    })

    /** A creation cut off before its marker, so a half-made thread exists: files, announced, no marker. */
    const beforeMarker = (world: World): void => {
      const store = world.d.engine.store
      const real = store.appendEvent.bind(store)
      let armed = true
      vi.spyOn(store, 'appendEvent').mockImplementation((input) => {
        if (armed && input.type === 'agent.action' && (input.payload as { action?: string }).action === 'created_thread') {
          armed = false
          throw new Error('crash before the marker')
        }
        return real(input)
      })
    }

    it('a thread a person already used before the marker is never adopted: the retry is refused, nothing is sent to it, and boot keeps it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { w, replies, key } = await crashed(beforeMarker)
      const id = readAgentThreadReceipt(w.d.engine.store.getReceipt(key))!.intent.threadId
      // The thread was announced when its files were written, so a person opened it and wrote to it.
      await w.run(id, 'hello from a person', 'person-1')
      ;(w.d.orch as unknown as { recoverAgentThreadCreations(): void }).recoverAgentThreadCreations()
      expect(w.d.store.getThread(id)).toBeDefined()
      w.d.orch.setThreadPermissionMode(w.parent.id, 'full')
      await w.run(w.parent.id, 'again', 'go-2')
      expect(refusalOfResponse(replies.again)).toMatchObject({ code: 'mousse_conflict', details: { conflict: 'thread_in_use', threadId: id } })
      expect(w.marker(id)).toEqual([])
      expect(w.messages(id).filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['hello from a person'])
      expect(w.d.engine.listRuns(id)).toHaveLength(1)
      expect(w.launchedBy(w.parent.id)).toHaveLength(1)
    })
  })

})
