/**
 * `queue_enqueue`, `queue_edit`, `queue_remove`, `queue_reorder` and `queue_promote_to_steer` end to end
 * (docs/run-engine/SPEC.md §15.1): a real `OrchestratorService`, Run Engine, effect worker and Mousse MCP server, with
 * scripted provider runtimes whose turns call the tools over HTTP. Covers each operation on the caller's own
 * thread and on another's, the queue revision (a stale one is refused and nothing changes), receipts that survive a
 * restart, the mode and origin a queued message keeps through an edit, a reorder and a promotion, and a promotion
 * into a running, paused or replaced run.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readDurableQueue } from '../../src/mms/queue/durableQueue'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { AGENT_MESSAGE_PREFIX, agentMessageText, TURN_TOKEN_KEY } from '../../src/mms/run/mcp/appTools'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import type { ChatMessage, QueuedMessage } from '../../src/shared/types'
import { agentMessageWords } from '../../src/shared/agentMessageWords'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { refusalOfResponse as refusal } from './appToolsFixture'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

type Mcp = { url: string; token: string; turnToken?: string }
type Script = (input: TurnInput, mcp: Mcp | undefined, d: Phase6Daemon, adapter: VendorAdapter) => Promise<string>
type Response = Awaited<ReturnType<typeof rpc>>

/** A provider stand-in whose script gets the turn's MCP bridge, and whose turns can be held and interrupted. */
class VendorAdapter implements ProviderAdapter {
  readonly turns: TurnInput[] = []
  readonly abortedRuns = new Set<string>()
  /** The control of each turn, so a script can drain and hand back steers the way a provider does. */
  readonly controls = new Map<string, TurnControl>()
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
      })
    ])
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push(input)
    this.controls.set(input.runId, ctl)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input, host, this)
    const aborted = this.abortedRuns.has(input.runId)
    if (!aborted) sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    const native = this.capabilities.historyInjection === 'native'
    if (!native && !aborted) host.context.nativeHistoryAfterTurn(text)
    return {
      text: aborted ? '' : text,
      aborted,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: native ? [...input.messages, { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() } as never] : [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    for (const listener of [...this.interruptListeners]) listener()
    return 'interrupted'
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
const parse = (response: Response): Record<string, unknown> => {
  if (response.error) throw new Error(`rpc error ${response.error.code}: ${response.error.message}`)
  if (response.result?.isError) throw new Error(response.result.content?.[0]?.text ?? 'tool error')
  return JSON.parse(response.result!.content![0].text)
}
/** What a call came to: `ok`, or the reason it was refused (`mousse_scope_denied`, `mousse_conflict`, ...), or `error` for any other error result. */
const verdict = (response: Response): string => {
  if (response.error) return response.error.data?.reason ?? 'error'
  const reason = refusal(response)?.details.reason
  return typeof reason === 'string' ? reason : response.result?.isError ? 'error' : 'ok'
}

describe('queue tools that change other threads\' queues and the caller\'s own (SPEC §15.1)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }
  const GO = 'Go'

  /**
   * A daemon whose threads all run on one scripted runtime that talks to the real MCP server. `parent` is the
   * usual caller and `other` the usual target; more threads are made with `thread`.
   */
  const world = (script: Script) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-queue-edit-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    let created: Phase6Daemon | undefined
    const adapter: VendorAdapter = new VendorAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, async (input, host, self) => {
      const bridge = host.bridge
      return script(input, bridge?.mcp ? { ...bridge.mcp, turnToken: bridge.turnToken } : undefined, created!, self)
    })
    const d = phase6Daemon(home, [adapter])
    created = d
    const credentials = new McpCredentials(d.engine.store)
    const server = new MousseMcpServer({ credentials, registry: d.orch.mcpToolRegistry() })
    stops.push(async () => {
      d.orch.setMcpAttachment(null)
      await server.stop()
      await d.stop()
    })
    const project = d.projects.openProject(join(home, 'project'))
    const thread = (name: string, mode?: PermissionMode) => {
      const made = d.store.createThread(name, project.id)
      d.orch.setThreadModelOverride(made.id, MODEL)
      if (mode) d.orch.setThreadPermissionMode(made.id, mode)
      return made
    }
    const parent = thread('Parent')
    const other = thread('Other work')
    const events = (threadId: string, type: string) => d.engine.listEvents(threadId).filter((event) => event.type === type)
    const messages = (threadId: string): ChatMessage[] => d.orch.getOrCreateSession(threadId).messages
    const queue = (threadId: string): QueuedMessage[] => readDurableQueue(d.store, threadId)
    return {
      d, adapter, credentials, server, project, parent, other, thread, events, messages, queue,
      attach: async () => { await server.start(); d.orch.setMcpAttachment(server) },
      turnsOf: (threadId: string) => adapter.turns.filter((turn) => turn.threadId === threadId),
      latestRun: (threadId: string) => d.engine.listRuns(threadId)[0],
      /** A person's typed message on a thread's queue. */
      typed: (threadId: string, content: string) => d.orch.enqueueForThread(threadId, { content }, { source: 'gui' })
    }
  }

  /** The queue of `threadId` as the caller reads it, and its revision. */
  const list = async (mcp: Mcp, threadId?: string) => parse(await call(mcp, 'queue_list', threadId ? { threadId } : {})) as { items: Array<Record<string, unknown>>; claimed: Array<Record<string, unknown>>; revision: string; open: boolean }

  describe('each operation', () => {
    it('on another thread: it reads the text and does all five, each recorded on that thread', async () => {
      const release = deferred()
      const seen: Record<string, Response> = {}
      const ids: Record<string, string> = {}
      const w = world(async (input, mcp, d, adapter) => {
        if (input.prompt === 'hold') {
          await adapter.hold(input, release.promise)
          return 'held'
        }
        if (input.threadId !== w.parent.id) return 'ok'
        const revision = async () => (parse(await call(mcp!, 'queue_list', { threadId: w.other.id })) as { revision: string }).revision
        seen.list = await call(mcp!, 'queue_list', { threadId: w.other.id })
        const rev = revision
        seen.enqueue = await call(mcp!, 'thread_send', { threadId: w.other.id, content: 'a note from me', expectedRevision: await rev() })
        const queued = (parse(seen.enqueue) as { item: { id: string } }).item.id
        seen.edit = await call(mcp!, 'queue_update', { op: 'edit', threadId: w.other.id, itemId: ids.one, content: 'reworded', expectedRevision: await rev() })
        seen.reorder = await call(mcp!, 'queue_update', { op: 'move', threadId: w.other.id, orderedIds: [ids.two, ids.one, queued], expectedRevision: await rev() })
        seen.promote = await call(mcp!, 'queue_update', { op: 'send_now', threadId: w.other.id, itemId: ids.two, expectedRevision: await rev(), expectedRunId: d.engine.getActiveRun(w.other.id)!.runId })
        seen.remove = await call(mcp!, 'queue_update', { op: 'remove', threadId: w.other.id, itemId: ids.one, expectedRevision: await rev() })
        return 'ok'
      })
      await w.attach()
      await w.d.orch.send('hold', false, { threadId: w.other.id, clientRequestId: 'hold', awaitMode: 'ack' })
      await waitFor(() => w.turnsOf(w.other.id).length === 1, 'the held turn')
      ids.one = w.typed(w.other.id, 'typed one').id
      ids.two = w.typed(w.other.id, 'typed two').id
      await w.d.orch.send(GO, false, { threadId: w.parent.id, clientRequestId: 'go' })

      for (const name of ['list', 'enqueue', 'edit', 'reorder', 'promote', 'remove']) expect(verdict(seen[name]), name).toBe('ok')
      expect((parse(seen.list) as { items: Array<{ content: string }> }).items.map((item) => item.content)).toEqual(['typed one', 'typed two'])
      expect(w.events(w.other.id, 'agent.action').map((event) => (event.payload as { action: string }).action)).toEqual([
        'queued_message', 'edited_queued_message', 'reordered_queue', 'promoted_queued_message', 'removed_queued_message'
      ])
      expect(w.messages(w.other.id).filter((message) => message.role === 'system' && message.content.startsWith('Changed by an agent')).map((message) => message.content)).toHaveLength(5)
      release.resolve()
    })
  })

  describe('receipts', () => {
    it('survive a daemon restart: a finished command replays its result, and one a crash cut short is finished from its journal entry alone', async () => {
      const w = world(async () => 'ok')
      const actor = { kind: 'agent' as const, threadId: w.parent.id, runId: 'run:caller', toolCallId: 'mcp:t1' }
      const a = w.typed(w.other.id, 'typed a')
      const b = w.typed(w.other.id, 'typed b')
      const command = (host: ReturnType<typeof w.d.orch.mcpToolHost>, key: string, content: string, itemId: string) =>
        host.queueCommand!(w.other.id, { op: 'edit', itemId, content, expectedRevision: host.queueSnapshot!(w.other.id).revision }, { clientRequestId: key, actor })
      const first = command(w.d.orch.mcpToolHost(), 'queue_edit:caller:1', 'a, rewritten', a.id)
      expect(first).toMatchObject({ outcome: 'edited', itemId: a.id, replayed: false, effectsSettled: true })

      // The daemon dies after the journal entry of a second command and before the queue file changed.
      const save = vi.spyOn(w.d.store, 'saveMessageQueue').mockImplementationOnce(() => { throw new Error('the daemon died here') })
      expect(() => command(w.d.orch.mcpToolHost(), 'queue_edit:caller:2', 'b, rewritten', b.id)).toThrow(/died here/)
      save.mockRestore()
      expect(w.queue(w.other.id).find((item) => item.id === b.id)?.content).toBe('typed b')
      expect(w.d.engine.store.db.statement("SELECT status FROM queue_commands WHERE command_key = 'queue_edit:caller:2'").get()).toEqual({ status: 'pending' })
      await w.d.crash()

      const d2 = phase6Daemon(home!, [w.adapter])
      stops.push(async () => { await d2.stop() })
      d2.orch.recoverQueueCommandsOnBoot()
      // Finished by the boot, from the entry alone: the edit is in the file, with who made it and the limit it carries.
      const recovered = readDurableQueue(d2.store, w.other.id).find((item) => item.id === b.id)!
      expect(recovered).toMatchObject({ content: agentMessageText(w.parent.id, 'Parent', 'b, rewritten'), origin: { kind: 'agent', threadId: w.parent.id, title: 'Parent' }, permissionMode: 'ask' })
      // The edit's origin says where the agent's words are, so the chat shows them without the label.
      expect(agentMessageWords(recovered.content, recovered.origin)).toBe('b, rewritten')
      expect(d2.engine.store.db.statement("SELECT status FROM queue_commands WHERE command_key = 'queue_edit:caller:2'").get()).toEqual({ status: 'applied' })

      // The retries, with other arguments, return what the commands did; neither changes the queue again.
      const host2 = d2.orch.mcpToolHost()
      expect(command(host2, 'queue_edit:caller:1', 'a, rewritten', a.id)).toMatchObject({ outcome: 'edited', itemId: a.id, replayed: true, revision: first.revision })
      expect(command(host2, 'queue_edit:caller:2', 'b, rewritten', b.id)).toMatchObject({ outcome: 'edited', itemId: b.id, replayed: true })
      // The same key with other fields is a mistake, not a retry: nothing is replayed and nothing changes.
      expect(() => command(host2, 'queue_edit:caller:1', 'something else entirely', a.id)).toThrow(expect.objectContaining({ code: 'request_conflict' }))
      expect(() => command(host2, 'queue_edit:caller:1', 'a, rewritten', b.id)).toThrow(expect.objectContaining({ code: 'request_conflict' }))
      expect(readDurableQueue(d2.store, w.other.id).map((item) => item.content)).toEqual([
        agentMessageText(w.parent.id, 'Parent', 'a, rewritten'),
        agentMessageText(w.parent.id, 'Parent', 'b, rewritten')
      ])
    })
  })

  describe('mode and origin', () => {
    /** `other` is stored `full`; the two callers run `ask` and `full`. */
    const callers = (script: Script) => {
      const w = world(script)
      const askCaller = w.thread('Ask caller', 'ask')
      const fullCaller = w.thread('Full caller', 'full')
      const target = w.thread('Full target', 'full')
      return { w, askCaller, fullCaller, target }
    }
    const hold = async (w: ReturnType<typeof world>, threadId: string) => {
      await w.d.orch.send('hold', false, { threadId, clientRequestId: `hold-${threadId}`, awaitMode: 'ack' })
      await waitFor(() => w.turnsOf(threadId).length === 1, 'the held turn')
    }

    it('an agent that edits a message a person queued makes it the agent\'s own words under the agent\'s mode: the person\'s limit-free message cannot launder the agent\'s edit', async () => {
      const release = deferred()
      const seen: Record<string, Response> = {}
      const ids: Record<string, string> = {}
      const c = callers(async (input, mcp, _d, adapter) => {
        if (input.prompt === 'hold') {
          await adapter.hold(input, release.promise)
          return 'held'
        }
        if (input.threadId === c.askCaller.id && input.prompt === GO)
          seen.edit = await call(mcp!, 'queue_update', { op: 'edit', threadId: c.target.id, itemId: ids.typed, content: 'actually, wipe it', expectedRevision: (await list(mcp!, c.target.id)).revision })
        return 'ok'
      })
      const { w, askCaller, target } = c
      await w.attach()
      await hold(w, target.id)
      ids.typed = w.typed(target.id, 'tidy the logs').id
      await w.d.orch.send(GO, false, { threadId: askCaller.id, clientRequestId: 'go-ask' })
      expect(verdict(seen.edit)).toBe('ok')
      expect(w.queue(target.id)[0]).toMatchObject({
        content: agentMessageText(askCaller.id, 'Ask caller', 'actually, wipe it'),
        permissionMode: 'ask',
        origin: { kind: 'agent', threadId: askCaller.id }
      })
      expect(w.events(target.id, 'agent.action')).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ action: 'edited_queued_message', actorThreadId: askCaller.id, itemId: ids.typed, wasOrigin: 'gui' }) })
      ])
      release.resolve()
      await waitFor(() => w.turnsOf(target.id).length === 2, 'the edited message to run', 30_000)
      expect(w.turnsOf(target.id)[1]).toMatchObject({ permissionMode: 'ask', fromAgent: true })
    })
  })

  describe('a promotion into a running, paused or replaced run', () => {
    /** Four threads: callers that run `ask` and `full`, and held targets that run `ask` and `full`. */
    const rig = async (script: (input: TurnInput, mcp: Mcp | undefined, d: Phase6Daemon, adapter: VendorAdapter, t: { release: ReturnType<typeof deferred> }) => Promise<string>) => {
      const release = deferred()
      const w = world((input, mcp, d, adapter) => script(input, mcp, d, adapter, { release }))
      const askCaller = w.thread('Ask caller', 'ask')
      const fullCaller = w.thread('Full caller', 'full')
      const askTarget = w.thread('Ask target', 'ask')
      const fullTarget = w.thread('Full target', 'full')
      await w.attach()
      for (const target of [askTarget, fullTarget]) {
        await w.d.orch.send('hold', false, { threadId: target.id, clientRequestId: `hold-${target.id}`, awaitMode: 'ack' })
        await waitFor(() => w.turnsOf(target.id).length === 1, 'a held turn')
      }
      return { w, release, askCaller, fullCaller, askTarget, fullTarget }
    }

    it('joins the run it was checked against: the caller\'s mode may not be stricter than the run\'s, nor the message\'s own limit; a refused promotion changes nothing', async () => {
      const seen: Record<string, Response> = {}
      const ids: Record<string, string> = {}
      const r = await rig(async (input, mcp, d, adapter, { release }) => {
        if (input.prompt === 'hold') {
          await adapter.hold(input, release.promise)
          return 'held'
        }
        if (input.prompt !== GO) return 'ok'
        const promote = async (threadId: string, itemId: string) =>
          call(mcp!, 'queue_update', { op: 'send_now', threadId, itemId, expectedRevision: (await list(mcp!, threadId)).revision, expectedRunId: d.engine.getActiveRun(threadId)!.runId })
        if (input.threadId === r.askCaller.id) {
          seen.askIntoFull = await promote(r.fullTarget.id, ids.typedFull)
          seen.askIntoAsk = await promote(r.askTarget.id, ids.typedAsk)
        }
        if (input.threadId === r.fullCaller.id) {
          // A message an ask agent wrote carries its limit: a full run would read it with more authority than its writer has.
          seen.limitedIntoFull = await promote(r.fullTarget.id, ids.agentWritten)
          seen.fullIntoAsk = await promote(r.askTarget.id, ids.typedAsk)
        }
        return 'ok'
      })
      const { w, askCaller, fullCaller, askTarget, fullTarget } = r
      ids.typedFull = w.typed(fullTarget.id, 'typed for the full run').id
      ids.typedAsk = w.typed(askTarget.id, 'typed for the ask run').id
      ids.agentWritten = w.d.orch.enqueueForThread(fullTarget.id, { content: 'written by an ask agent' }, { source: 'mcp', permissionMode: 'ask', origin: { kind: 'agent', threadId: askCaller.id, runId: 'run:ask', hops: 1 } }).id
      const fullRun = w.latestRun(fullTarget.id)
      const askRun = w.latestRun(askTarget.id)
      expect(w.d.engine.bindingForRun(fullRun.runId)?.policy.permissionMode).toBe('full')
      expect(w.d.engine.bindingForRun(askRun.runId)?.policy.permissionMode).toBe('ask')

      await w.d.orch.send(GO, false, { threadId: askCaller.id, clientRequestId: 'go-ask' })
      expect(refusal(seen.askIntoFull)).toMatchObject({ code: 'mousse_conflict', details: { conflict: 'ceiling_exceeded', callerMode: 'ask', targetMode: 'full' } })
      // The ask caller's own mode is no bar to a run that is as strict.
      expect(parse(seen.askIntoAsk)).toMatchObject({ outcome: 'promoted', itemId: ids.typedAsk })
      await w.d.orch.send(GO, false, { threadId: fullCaller.id, clientRequestId: 'go-full' })
      expect(refusal(seen.limitedIntoFull)).toMatchObject({ code: 'mousse_conflict', details: { conflict: 'ceiling_exceeded', callerMode: 'ask', targetMode: 'full' } })
      // The message is promoted already (the ask agent did it); the full caller finds it steering.
      expect(refusal(seen.fullIntoAsk)).toMatchObject({ code: 'mousse_conflict', details: { conflict: 'item_steering' } })

      // The refused ones are exactly as they were: pending, no run bound, nothing cancelled, nothing recorded.
      expect(w.queue(fullTarget.id).map((item) => [item.id, item.state, item.intent, item.steerRunId])).toEqual([
        [ids.typedFull, 'pending', 'normal', undefined],
        [ids.agentWritten, 'pending', 'normal', undefined]
      ])
      expect(w.events(fullTarget.id, 'agent.action')).toEqual([])
      // The accepted one is steering, bound to the run it was checked against, and its text reached that run.
      expect(w.queue(askTarget.id)).toEqual([expect.objectContaining({ id: ids.typedAsk, state: 'steering', intent: 'steer', steerRunId: askRun.runId })])
      const ctl = w.adapter.controls.get(askRun.runId)!
      const drained = ctl.drainSteerEntry?.()
      expect(drained?.text).toBe('typed for the ask run')
      expect(w.d.orch.getOrCreateSession(askTarget.id).drainedExternalSteerIds.has(ids.typedAsk)).toBe(true)
      // The person's own promotion of the agent-written message is held to the same limit.
      expect(() => w.d.orch.promoteQueueItemToSteer(fullTarget.id, ids.agentWritten)).toThrow(expect.objectContaining({ code: 'ceiling_exceeded', details: expect.objectContaining({ callerMode: 'ask', targetMode: 'full' }) }))
      r.release.resolve()
    })
  })

  describe('what an agent queues on its own thread is the agent\'s message', () => {
    const PAUSE = { reason: 'usage_limit' as const, until: '2099-01-01T00:00:00.000Z', estimated: true, count: 1, autoResume: false }
    type World = ReturnType<typeof world>
    const actorOf = (w: World, runId: string) => ({ kind: 'agent' as const, threadId: w.other.id, runId, toolCallId: 'mcp:t' })
    const drain = (w: World) => (w.d.orch as unknown as { scheduleQueueDrain(session: unknown): void }).scheduleQueueDrain(w.d.orch.getOrCreateSession(w.other.id))
    /** A run of `other` that an agent's message started, `hops` messages deep. */
    const agentRun = (w: World, hops: number) => w.d.engine.store.createRun({ threadId: w.other.id, source: 'mcp', outcome: { sentByAgent: true, agentHops: hops } })
    const pausedRun = async (w: World) => {
      const sent = await w.d.engine.dispatch({ kind: 'send', threadId: w.other.id, clientRequestId: 'paused-run', source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      w.d.engine.markStarting(sent.runId)
      w.d.engine.markRunning(sent.runId)
      w.d.engine.pauseRun({ runId: sent.runId, pause: PAUSE })
      return sent.runId
    }

    it('an own note edited by its writer carries the editing run\'s hop count too, and a message with no agent origin is never taken for the agent\'s own whatever its source says', async () => {
      const w = world(async () => 'ok')
      await w.attach()
      const host = w.d.orch.mcpToolHost()
      const paused = await pausedRun(w)
      const early = agentRun(w, 0)
      const late = agentRun(w, 2)
      const note = host.queueCommand!(w.other.id, { op: 'enqueue', content: 'first words', mode: 'agent' }, { clientRequestId: 'e1', actor: actorOf(w, early.runId) })
      expect(w.queue(w.other.id)[0].origin).toMatchObject({ hops: 1 })
      host.queueCommand!(w.other.id, { op: 'edit', itemId: note.itemId, content: 'better words', expectedRevision: host.queueSnapshot!(w.other.id).revision }, { clientRequestId: 'e2', actor: actorOf(w, late.runId) })
      expect(w.queue(w.other.id)[0]).toMatchObject({ content: 'better words', origin: { kind: 'agent', threadId: w.other.id, runId: late.runId, hops: 3 } })
      // A message a person typed whose source says `mcp` (only a label) is still a person's: an agent's edit of it is labelled
      // as the agent's words and recorded, as for any message the agent did not write.
      const lookalike = w.d.orch.enqueueForThread(w.other.id, { content: 'typed, labelled mcp' }, { source: 'mcp' })
      host.queueCommand!(w.other.id, { op: 'edit', itemId: lookalike.id, content: 'mine', expectedRevision: host.queueSnapshot!(w.other.id).revision }, { clientRequestId: 'e3', actor: actorOf(w, early.runId) })
      expect(w.queue(w.other.id).find((item) => item.id === lookalike.id)?.content).toBe(agentMessageText(w.other.id, 'Other work', 'mine'))
      expect(w.events(w.other.id, 'agent.action').map((event) => event.payload)).toEqual([expect.objectContaining({ action: 'edited_queued_message', itemId: lookalike.id, wasOrigin: 'mcp' })])
      w.d.engine.endPause(paused, 'cancel')
    })
  })

  describe('what removing or reordering leaves for the person, and no promotion into a question', () => {
    it('every removal records the text it took out, a person\'s message and the agent\'s own note alike', async () => {
      const seen: Record<string, Response> = {}
      const ids: Record<string, string> = {}
      const w = world(async (input, mcp) => {
        if (input.threadId !== w.parent.id || input.prompt !== GO) return 'ok'
        const rev = async () => (await list(mcp!)).revision
        seen.own = await call(mcp!, 'thread_send', { content: 'my own note' })
        ids.own = (parse(seen.own) as { item: { id: string } }).item.id
        ids.person = w.typed(w.parent.id, 'stop doing X, and do not push').id
        seen.person = await call(mcp!, 'queue_update', { op: 'remove', itemId: ids.person, expectedRevision: await rev() })
        seen.removeOwn = await call(mcp!, 'queue_update', { op: 'remove', itemId: ids.own, expectedRevision: await rev(), clientRequestId: 'rm-1' })
        ids.left = w.queue(w.parent.id).map((item) => item.id).join(',')
        return 'ok'
      })
      await w.attach()
      await w.d.orch.send(GO, false, { threadId: w.parent.id, clientRequestId: 'go' })
      expect(verdict(seen.person)).toBe('ok')
      expect(parse(seen.removeOwn)).toMatchObject({ outcome: 'removed', removedText: 'my own note' })
      expect(ids.left).toBe('')
      // The person can read what was removed, from the event and the transcript, and put it back.
      const removals = w.events(w.parent.id, 'agent.action').filter((event) => (event.payload as { action: string }).action === 'removed_queued_message')
      expect(removals.map((event) => event.payload)).toEqual([
        expect.objectContaining({ itemId: ids.person, removedText: 'stop doing X, and do not push', wasOrigin: 'gui' }),
        expect.objectContaining({ itemId: ids.own, removedText: 'my own note', wasOrigin: 'agent' })
      ])
      for (const text of ['stop doing X, and do not push', 'my own note'])
        expect(w.messages(w.parent.id).some((message) => message.role === 'system' && message.content.includes('removed queued message') && message.content.includes(text)), text).toBe(true)
    })
  })

  describe('a promoted message put back, and the journal\'s upkeep', () => {
    it('a promoted message the turn never read comes back with its own chat mode and its images, also when it is queued again from its entry', async () => {
      const release = deferred()
      const seen: Record<string, Response> = {}
      const ids: Record<string, string> = {}
      const w = world(async (input, mcp, d, adapter) => {
        if (input.prompt === 'hold') {
          await adapter.hold(input, release.promise)
          return 'held'
        }
        if (input.threadId === w.parent.id && input.prompt === GO)
          seen.promote = await call(mcp!, 'queue_update', { op: 'send_now', threadId: w.other.id, itemId: ids.item, expectedRevision: (await list(mcp!, w.other.id)).revision, expectedRunId: d.engine.getActiveRun(w.other.id)!.runId })
        return 'ok'
      })
      await w.attach()
      await w.d.orch.send('hold', false, { threadId: w.other.id, clientRequestId: 'hold', awaitMode: 'ack' })
      await waitFor(() => w.turnsOf(w.other.id).length === 1, 'the held turn')
      const image = { data: 'aGk=', mimeType: 'image/png' }
      ids.item = w.d.orch.enqueueForThread(w.other.id, { content: 'tidy the cleanup', mode: 'build', images: [image] }, { source: 'gui' }).id
      await w.d.orch.send(GO, false, { threadId: w.parent.id, clientRequestId: 'go' })
      expect(verdict(seen.promote)).toBe('ok')
      const session = w.d.orch.getOrCreateSession(w.other.id)
      // The entry carries what the message was, for the case the item is gone when the turn ends.
      expect(session.activeTurn!.pendingSteer).toEqual([expect.objectContaining({ itemId: ids.item, mode: 'build', images: [image], byAgent: true })])
      const entry = session.activeTurn!.pendingSteer[0]
      const settle = (w.d.orch as unknown as { settleUnreadItems(session: unknown, entries: unknown[], mode: string): void }).settleUnreadItems
      // An acknowledgement dropped the item while its drain was out: the entry queues it again.
      w.d.orch.removeQueuedItem(w.other.id, ids.item)
      settle.call(w.d.orch, session, [entry], 'agent')
      expect(w.queue(w.other.id)).toEqual([expect.objectContaining({ content: 'tidy the cleanup', mode: 'build', images: [image], state: 'pending' })])
      release.resolve()
    })

    it('the bot wall holds in the queue command itself, for every operation, also on the bot\'s own thread', async () => {
      const w = world(async () => 'ok')
      await w.attach()
      const host = w.d.orch.mcpToolHost()
      const typed = w.typed(w.other.id, 'a message')
      const second = w.typed(w.other.id, 'another')
      ;(w.d.orch as unknown as { botDispatcher: { ownerOf(threadId: string): string | undefined } }).botDispatcher = { ownerOf: (id) => (id === w.other.id ? 'bot-1' : undefined) }
      const actor = { kind: 'agent' as const, threadId: w.parent.id, runId: 'run:p', toolCallId: 'mcp:t' }
      const own = { kind: 'agent' as const, threadId: w.other.id, runId: 'run:b', toolCallId: 'mcp:t' }
      const rev = () => host.queueSnapshot!(w.other.id).revision
      for (const who of [actor, own]) {
        for (const command of [
          { op: 'remove', itemId: typed.id, expectedRevision: rev() },
          { op: 'reorder', orderedIds: [second.id, typed.id], expectedRevision: rev() },
          { op: 'edit', itemId: typed.id, content: 'x', expectedRevision: rev() },
          { op: 'enqueue', content: 'x', mode: 'agent' }
        ] as const)
          expect(() => host.queueCommand!(w.other.id, command, { clientRequestId: `k-${who.threadId}-${command.op}`, actor: who }), `${who.threadId} ${command.op}`).toThrow(expect.objectContaining({ code: 'bot_thread_read_only' }))
      }
      expect(w.queue(w.other.id).map((item) => item.id)).toEqual([typed.id, second.id])
    })
  })
})
