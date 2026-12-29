/**
 * Work one agent sends a thread that is writing a reply (docs/run-engine/SPEC.md §15.1): it goes into that reply at its
 * next safe point, and waits in the queue as before when it may not. Real `OrchestratorService`, Run Engine, effect
 * worker and Mousse MCP server: the sender's turn calls `thread_send` over HTTP, and only the provider is scripted. What
 * the receiving agent gets is observed where it gets it: the prompts of its turns and the batches its turn is offered.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { usageLimitError } from '../../src/mms/orchestrator/providerErrors'
import { TURN_TOKEN_KEY } from '../../src/mms/run/mcp/appTools'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { ChatMessage } from '../../src/shared/types'
import { spendChain } from './chainFixture'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

type Json = Record<string, unknown>
type Mcp = { url: string; token: string; turnToken?: string }
/** What a sender's turn does with its tools; its prompt names it. */
type Act = (tool: (name: string, args: Json) => Promise<Json>, runId: string) => Promise<void>

const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }
const NOTICE = '<mousse_notice'
/** Long enough for a delivery that must not happen to have happened. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

async function callTool(mcp: Mcp, name: string, args: Json): Promise<Json> {
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mcp.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: mcp.turnToken ? { ...args, [TURN_TOKEN_KEY]: mcp.turnToken } : args } })
  })
  const body = await response.json() as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } }
  if (body.error || body.result?.isError) throw new Error(body.error?.message ?? body.result?.content?.[0]?.text)
  return JSON.parse(body.result!.content![0]!.text) as Json
}

/** A provider whose held turns read what is offered them while they run (unless `deaf`), until released. */
class TalkingAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly turns: Array<{ threadId: string; runId: string; prompt: string }> = []
  readonly read: Array<{ runId: string; text: string }> = []
  readonly interrupts: string[] = []
  readonly acts = new Map<string, Act>()
  readonly held = new Set<string>()
  /** Turns that never read what they are offered. */
  readonly deaf = new Set<string>()
  /** Turns that take one offer and read it only at `readNow`, as a provider between two steps does. */
  readonly slow = new Set<string>()
  readonly unread: Array<() => void> = []
  readonly limited = new Set<string>()
  readonly sinks = new Map<string, TurnSink>()
  private readonly releases = new Map<string, () => void>()

  configured(): boolean {
    return true
  }

  /** The slow turn reads what it was offered, and from now on everything at once. */
  readNow(prompt: string): void {
    this.slow.delete(prompt)
    for (const read of this.unread.splice(0)) read()
  }

  release(prompt: string): void {
    this.held.delete(prompt)
    this.releases.get(prompt)?.()
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push({ threadId: input.threadId, runId: input.runId, prompt: input.prompt })
    this.sinks.set(input.prompt, sink)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    if (this.limited.delete(input.prompt)) throw usageLimitError({ provider: 'claude', resetsAt: new Date(Date.now() + 3_600_000).toISOString(), estimated: false, limitKind: 'five_hour' })
    const heard: string[] = []
    const unregister = ctl.delivery.register({
      offer: (batch) => {
        if (this.deaf.has(input.prompt)) return ctl.delivery.rejected(batch.token, { until: 'turn_end' })
        const read = (): void => {
          this.read.push({ runId: input.runId, text: batch.text })
          heard.push(batch.text)
          ctl.delivery.consumed(batch.token)
        }
        if (this.slow.has(input.prompt)) this.unread.push(read)
        else read()
      }
    })
    const mcp = host.bridge?.mcp
    const act = this.acts.get(input.prompt)
    if (act) await act((name, args) => callTool({ ...mcp!, turnToken: host.bridge!.turnToken }, name, args), input.runId)
    if (this.held.has(input.prompt)) {
      await new Promise<void>((resolve) => {
        const done = (): void => resolve()
        this.releases.set(input.prompt, done)
        input.signal.addEventListener('abort', done, { once: true })
      })
    }
    unregister()
    const text = heard.length ? `answer with ${heard.length} more` : 'answer'
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return { text, aborted: input.signal.aborted, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }

  async interrupt(input?: { runId?: string }): Promise<'interrupted' | 'not_active'> {
    this.interrupts.push(input?.runId ?? '')
    return 'not_active'
  }
}

describe('work an agent sends a thread that is writing a reply', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []
  /** Everything a test holds, let go before the daemon stops. */
  const gates: Array<() => void> = []

  afterEach(async () => {
    for (const release of gates.splice(0)) release()
    vi.restoreAllMocks()
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** Two threads of one project, `Boss` (the sender) and `Worker`, on one scripted runtime with the real MCP server. */
  const world = async (modes: { boss?: PermissionMode; worker?: PermissionMode } = {}) => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-agent-join-')))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new TalkingAdapter()
    const d: Phase6Daemon = phase6Daemon(home, [adapter], { runs: { resumeAfterUsageLimit: true } })
    const server = new MousseMcpServer({ credentials: new McpCredentials(d.engine.store), registry: d.orch.mcpToolRegistry() })
    stops.push(async () => {
      for (const prompt of [...adapter.held]) adapter.release(prompt)
      d.orch.setMcpAttachment(null)
      await server.stop()
      await d.stop()
    })
    await server.start()
    d.orch.setMcpAttachment(server)
    const project = d.projects.openProject(join(home, 'project'))
    const thread = (name: string, mode: PermissionMode): string => {
      const made = d.store.createThread(name, project.id)
      d.orch.setThreadModelOverride(made.id, MODEL)
      d.store.updateThreadMeta(made.id, { permissionMode: mode })
      return made.id
    }
    const boss = thread('Boss', modes.boss ?? 'accept_edits')
    const worker = thread('Worker', modes.worker ?? 'accept_edits')
    let turns = 0
    /** A turn of the sender that does `act` with its tools, once it has ended. */
    const bossTurn = async (act: Act, opts: { source?: string; clientRequestId?: string } = {}): Promise<string> => {
      const prompt = `boss ${turns += 1}`
      adapter.acts.set(prompt, act)
      const sent = await d.orch.send(prompt, false, { threadId: boss, clientRequestId: prompt, ...opts })
      return sent.runId!
    }
    /** What `thread_send` answers the sender. Its turn may wait behind one a notice started. */
    const send = async (args: Json, opts?: { source?: string; clientRequestId?: string }): Promise<Json> => {
      let answer: Promise<Json> | undefined
      await bossTurn(async (tool) => {
        answer = tool('thread_send', { threadId: worker, ...args })
        await answer.catch(() => undefined)
      }, opts)
      await waitFor(() => answer !== undefined, 'the answer of thread_send')
      return answer!
    }
    /** The worker is writing a reply to `prompt`, and goes on until it is released. */
    const working = async (prompt = 'first'): Promise<string> => {
      adapter.held.add(prompt)
      await d.orch.send(prompt, false, { threadId: worker, clientRequestId: prompt, awaitMode: 'ack' })
      await waitFor(() => adapter.turns.some((turn) => turn.prompt === prompt), 'the worker\'s turn')
      const runId = adapter.turns.find((turn) => turn.prompt === prompt)!.runId
      await waitFor(() => Boolean(d.engine.bindingForRun(runId)), 'the bound turn')
      return runId
    }
    const idle = () => waitFor(() => !d.orch.isActiveTurnRunning(worker) && d.engine.queue.list(worker).length === 0 && d.engine.listRuns(worker).every((run) => !['queued', 'starting', 'running', 'finalizing'].includes(run.status)), 'the worker idle')
    const crash = async () => {
      d.orch.setMcpAttachment(null)
      await server.stop()
      const down = d.crash()
      for (const prompt of [...adapter.held]) adapter.release(prompt)
      await down
    }
    /** The next daemon over the same profile, after `crash`. */
    const restart = async () => {
      const adapter = new TalkingAdapter()
      const d = phase6Daemon(home!, [adapter], { pid: 2, orchestratorBoot: true })
      stops.push(() => d.stop())
      return { d, adapter }
    }
    return {
      d, adapter, boss, worker, bossTurn, send, working, idle, crash, restart,
      /** The prompts the worker's turns got, in order. */
      workerPrompts: () => adapter.turns.filter((turn) => turn.threadId === worker).map((turn) => turn.prompt),
      notices: () => adapter.turns.filter((turn) => turn.threadId === boss && turn.prompt.startsWith(NOTICE)).map((turn) => turn.prompt),
      messages: (): ChatMessage[] => d.orch.getOrCreateSession(worker).messages,
      queue: () => d.engine.queue.list(worker)
    }
  }
  type World = Awaited<ReturnType<typeof world>>

  /** The message ran as the worker's next turn, once, after the reply that was running, and never went into that reply. */
  const ranAsNextTurn = async (w: World, content: string) => {
    w.adapter.release('first')
    await waitFor(() => w.workerPrompts().length === 2, 'the message\'s own turn')
    await w.idle()
    expect(w.adapter.read).toEqual([])
    expect(w.workerPrompts()).toEqual(['first', expect.stringContaining(content)])
  }

  it('joins the reply: read once, labelled as the agent\'s, with one notice and one answer for a retry', async () => {
    const w = await world()
    const reply = await w.working()
    const args = { content: 'also check the tests', notify: true, clientRequestId: 'm1' }
    const sent = await w.send(args)
    expect(sent).toMatchObject({ delivery: 'presented', queued: false, joinedRunId: reply, replayed: false })
    for (const none of ['notJoined', 'setup', 'setupError']) expect(sent).not.toHaveProperty(none)
    expect(sent.runId).not.toBe(reply)

    await waitFor(() => w.adapter.read.length === 1, 'the message in the reply')
    // What the model reads says an agent wrote it.
    expect(w.adapter.read[0]).toEqual({ runId: reply, text: expect.stringMatching(/^\[Message from an agent in thread "Boss"[\s\S]*also check the tests[\s\S]*\[End of message from an agent\]/) })
    const own = w.d.engine.getRun(String(sent.runId))!
    expect(own).toMatchObject({ status: 'cancelled', outcome: { joinedRunId: reply } })
    // The thread's own state is the reply, not the ended run of the message.
    expect(w.d.engine.store.latestRun(w.worker)!.runId).toBe(reply)

    // The same call again, before and after the reply ends: the first answer, nothing sent.
    expect(await w.send(args)).toMatchObject({ delivery: 'presented', runId: sent.runId, joinedRunId: reply, replayed: true })
    expect(w.notices()).toEqual([])
    w.adapter.release('first')
    await waitFor(() => w.notices().length === 1, 'the notice')
    expect(await w.send(args)).toMatchObject({ runId: sent.runId, joinedRunId: reply, replayed: true })
    await w.idle()
    await settle()

    expect(w.workerPrompts()).toEqual(['first'])
    expect(w.adapter.read).toHaveLength(1)
    expect(w.adapter.interrupts).toEqual([])
    // Told once, of the reply that read it.
    expect(w.notices()).toHaveLength(1)
    expect(w.notices()[0]).toContain('answer with 1 more')
    // The chat shows it as the agent's.
    const shown = w.messages().filter((message) => message.role === 'user' && message.content.includes('also check the tests'))
    expect(shown).toHaveLength(1)
    expect(shown[0]!.origin).toMatchObject({ kind: 'agent', threadId: w.boss, title: 'Boss' })
  })

  it('thread_wait on the message\'s run answers with the reply that read it', async () => {
    const w = await world()
    const reply = await w.working()
    let waited: Json | undefined
    await w.bossTurn(async (tool) => {
      const sent = await tool('thread_send', { threadId: w.worker, content: 'one more thing' })
      await waitFor(() => w.adapter.read.length === 1, 'the message in the reply')
      const waiting = tool('thread_wait', { threadId: w.worker, runId: sent.runId, timeoutMs: 20_000 })
      await settle()
      w.adapter.release('first')
      waited = await waiting
    })
    expect(waited).toMatchObject({ status: 'finished' })
    expect(JSON.stringify(waited)).toContain(reply)
    expect(JSON.stringify(waited)).toContain('answer with 1 more')
  })

  it('never cuts off a tool call: it goes in once the call has ended', async () => {
    const w = await world()
    await w.working()
    const sink = w.adapter.sinks.get('first')!
    sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
    expect(await w.send({ content: 'after the build' })).toMatchObject({ delivery: 'presented' })
    await settle()
    expect(w.adapter.read).toEqual([])
    expect(w.adapter.interrupts).toEqual([])
    sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
    await waitFor(() => w.adapter.read.length === 1, 'the message after the call')
  })

  it('a reply that ends without reading it hands it back: it runs next, and notify tells of that turn only', async () => {
    const w = await world()
    w.adapter.deaf.add('first')
    const reply = await w.working()
    const sent = await w.send({ content: 'too late', notify: true, clientRequestId: 'm1' })
    expect(sent).toMatchObject({ delivery: 'presented', joinedRunId: reply })
    await settle()
    expect(w.notices()).toEqual([])
    await ranAsNextTurn(w, 'too late')
    await waitFor(() => w.notices().length === 1, 'the notice')
    await settle()
    expect(w.notices()).toHaveLength(1)
    expect(w.notices()[0]).toContain(`ref="${sent.runId}"`)
    expect(w.d.engine.getRun(String(sent.runId))).toMatchObject({ status: 'completed' })
    // A retry now says it ran as a turn of its own.
    const again = await w.send({ content: 'too late', notify: true, clientRequestId: 'm1' })
    expect(again).toMatchObject({ runId: sent.runId, replayed: true, queued: false })
    expect(again).not.toHaveProperty('joinedRunId')
  })

  it('queue: true waits for a turn of its own', async () => {
    const w = await world()
    await w.working()
    const sent = await w.send({ content: 'separate work', queue: true })
    expect(sent).toMatchObject({ delivery: 'queued', queued: true })
    expect(sent).not.toHaveProperty('joinedRunId')
    expect(sent).not.toHaveProperty('notJoined')
    await settle()
    await ranAsNextTurn(w, 'separate work')
  })

  it('starts a turn on an idle thread', async () => {
    const w = await world()
    const sent = await w.send({ content: 'start here' })
    expect(sent).toMatchObject({ delivery: 'started', queued: false })
    expect(sent).not.toHaveProperty('notJoined')
    await w.idle()
    expect(w.workerPrompts()).toEqual([expect.stringContaining('start here')])
  })

  describe('a sender never gains the authority of a looser reply', () => {
    it.each([
      ['ask', 'accept_edits'],
      ['ask', 'full'],
      ['accept_edits', 'full']
    ] as const)('from %s to a thread in %s: refused, with nothing queued or sent, also as a note or behind the reply', async (boss, worker) => {
      const w = await world({ boss, worker })
      const reply = await w.working()
      expect(w.d.engine.bindingForRun(reply)!.policy.permissionMode).toBe(worker)
      for (const args of [{ content: 'do more' }, { content: 'do more', queue: true }, { content: 'do more', intent: 'note', runId: reply }])
        await expect(w.send(args)).rejects.toThrow('That thread may do more than this one.')
      // A note that would start a turn is work too; a subagent's to the thread that started it is a report.
      const sender = w.d.engine.listRuns(w.boss).at(-1)!
      const note = (from: 'sibling' | 'subagent') => () => w.d.orch.mcpToolHost().admitAgentNote!(w.worker, `note-${from}`, {
        kind: 'agent_note', senderThreadId: w.boss, senderRunId: sender.runId, senderTitle: null, senderAccess: 'agent', from, text: 'look at this', attention: 'needed'
      }, { kind: 'agent', threadId: w.boss, runId: sender.runId, toolCallId: 'mcp:t' })
      expect(note('sibling')).toThrow('That thread may do more than this one.')
      expect(note('subagent')).not.toThrow()
      await settle()
      expect(w.d.engine.queue.list(w.worker)).toEqual([])
      expect(w.d.engine.listRuns(w.worker).map((run) => run.runId)).toEqual([reply])
      expect(w.adapter.read).toEqual([])
    })

    it.each([
      ['full', 'ask'],
      ['full', 'full'],
      ['ask', 'ask']
    ] as const)('from %s into a reply in %s: it joins, and the reply keeps its mode', async (boss, worker) => {
      const w = await world({ boss, worker })
      const reply = await w.working()
      expect(await w.send({ content: 'do more' })).toMatchObject({ delivery: 'presented', joinedRunId: reply })
      await waitFor(() => w.adapter.read.length === 1, 'the message in the reply')
      expect(w.d.engine.bindingForRun(reply)!.policy.permissionMode).toBe(worker)
    })

    it('what a webhook started waits for a turn of its own, which keeps its limits', async () => {
      const w = await world()
      await w.working()
      const sent = await w.send({ content: 'from outside' }, { source: 'schedule', clientRequestId: 'schedule:job-1:webhook:delivery-1' })
      expect(sent).toMatchObject({ delivery: 'queued', notJoined: 'started_by_webhook' })
      expect(w.d.engine.store.getReceipt(w.d.engine.getRun(sent.runId as string)!.clientRequestId!)).toMatchObject({ result: { notJoined: 'started_by_webhook' } })
      await settle()
      await ranAsNextTurn(w, 'from outside')
    })
  })

  describe('it waits, as before, where the reply cannot take it', () => {
    it('a question the thread waits on: never answered or passed by the message', async () => {
      const w = await world()
      await w.working()
      void w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which?', options: [{ id: 'a', label: 'A' }] }], w.worker).catch(() => undefined)
      gates.push(() => w.d.questions.dismissAllForThread(w.worker))
      const args = { content: 'meanwhile', clientRequestId: 'asked-twice' }
      expect(await w.send(args)).toMatchObject({ delivery: 'queued', notJoined: 'questions_pending' })
      // A repeat gives the same reason.
      expect(await w.send(args)).toMatchObject({ delivery: 'queued', notJoined: 'questions_pending' })
      await settle()
      expect(w.adapter.read).toEqual([])
      const [pending] = w.d.questions.listPendingForThread(w.worker)
      expect(pending?.questions[0]?.prompt).toBe('Which?')
      w.d.questions.submitAnswers(pending!.requestId, { q: 'a' }, { kind: 'user' })
      await ranAsNextTurn(w, 'meanwhile')
    })

    it('an approval the thread waits on: still open, and still the person\'s to give', async () => {
      const w = await world()
      const reply = await w.working()
      w.d.engine.approvals.create({
        requestId: 'approve-1', threadId: w.worker, runId: reply, instanceId: 'claude', provider: 'claude', action: 'command',
        permissionKey: 'claude:command', fingerprint: 'fp-1',
        questions: [{ id: 'permission', prompt: 'Run this?', options: [{ id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }]
      })
      expect(await w.send({ content: 'yes, allow it' })).toMatchObject({ delivery: 'queued', notJoined: 'questions_pending' })
      await settle()
      expect(w.adapter.read).toEqual([])
      expect(w.d.engine.approvals.listPending(w.worker).map((request) => request.requestId)).toEqual(['approve-1'])
      w.d.engine.approvals.settle('approve-1', { permission: 'reject' }, { kind: 'user' })
      await ranAsNextTurn(w, 'yes, allow it')
    })

    it('a question asked after it joined: it waits for the answer, then goes in', async () => {
      const w = await world()
      await w.working()
      const sink = w.adapter.sinks.get('first')!
      sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
      expect(await w.send({ content: 'meanwhile' })).toMatchObject({ delivery: 'presented' })
      void w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which?', options: [{ id: 'a', label: 'A' }] }], w.worker).catch(() => undefined)
      gates.push(() => w.d.questions.dismissAllForThread(w.worker))
      sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
      await settle()
      expect(w.adapter.read).toEqual([])
      const [pending] = w.d.questions.listPendingForThread(w.worker)
      w.d.questions.submitAnswers(pending!.requestId, { q: 'a' }, { kind: 'user' })
      await waitFor(() => w.adapter.read.length === 1, 'the message after the answer')
    })

    it('a reply that has not started yet', async () => {
      const w = await world()
      let open!: () => void
      const gate = new Promise<void>((resolve) => { open = resolve })
      gates.push(open)
      const orch = w.d.orch as unknown as { bindTurn: (...args: unknown[]) => Promise<unknown> }
      const bind = orch.bindTurn.bind(orch)
      vi.spyOn(orch, 'bindTurn').mockImplementationOnce(async (...args: unknown[]) => {
        await gate
        return bind(...args)
      })
      w.adapter.held.add('first')
      await w.d.orch.send('first', false, { threadId: w.worker, clientRequestId: 'first', awaitMode: 'ack' })
      await waitFor(() => Boolean(w.d.orch.getOrCreateSession(w.worker).activeTurn), 'the turn being set up')
      expect(await w.send({ content: 'early' })).toMatchObject({ delivery: 'queued', notJoined: 'steer_target_not_ready' })
      open()
      await waitFor(() => w.adapter.turns.some((turn) => turn.prompt === 'first'), 'the worker\'s turn')
      await ranAsNextTurn(w, 'early')
    })

    it('a thread a usage limit paused stays paused', async () => {
      const w = await world()
      w.adapter.limited.add('first')
      const first = await w.d.orch.send('first', false, { threadId: w.worker, clientRequestId: 'first' })
      expect(w.d.engine.getRun(first.runId!)!.status).toBe('paused')
      expect(await w.send({ content: 'more' })).toMatchObject({ delivery: 'queued', notJoined: 'run_paused' })
      await settle()
      expect(w.d.engine.getRun(first.runId!)!.status).toBe('paused')
      expect(w.queue().map((item) => item.intent)).toEqual(['normal'])
      expect(w.workerPrompts()).toEqual(['first'])
    })
  })

  it('past the pause limit it is held for the person; their Continue puts it into the reply, counted once', async () => {
    const w = await world()
    const reply = await w.working()
    let held: Json | undefined
    const run = await w.bossTurn(async (tool, runId) => {
      spendChain(w.d.engine, `chain:${runId}`, w.boss, w.worker)
      held = await tool('thread_send', { threadId: w.worker, content: 'past the limit', notify: true })
    })
    expect(held).toMatchObject({ status: 'held', delivery: 'held_for_person' })
    await settle()
    expect(w.adapter.read).toEqual([])
    expect(w.queue()).toEqual([])
    expect(await w.d.orch.answerChainHold(w.boss, String(held!.chainId), 'continue')).toMatchObject({ sent: 1, failed: 0 })
    await waitFor(() => w.adapter.read.length === 1, 'the message in the reply')
    expect(w.adapter.read[0]!.runId).toBe(reply)
    expect(w.d.engine.chains.get(`chain:${run}`)!.used).toBe(1)
    w.adapter.release('first')
    await waitFor(() => w.notices().length === 1, 'the notice')
    await settle()
    expect(w.notices()).toHaveLength(1)
    expect(w.workerPrompts()).toEqual(['first'])
  })

  it('a message and a note an earlier version held for a thread that may do more go nowhere on Continue, and their sender is told', async () => {
    const w = await world({ boss: 'ask', worker: 'ask' })
    const run = await w.bossTurn(async (tool, runId) => {
      spendChain(w.d.engine, `chain:${runId}`, w.boss, w.worker)
      await tool('thread_send', { threadId: w.worker, content: 'past the limit' })
    })
    const chainId = `chain:${run}`
    const note = (from: 'sibling' | 'subagent') => w.d.engine.chains.admit({
      chainId, senderThreadId: w.boss, senderRunId: run, targetThreadId: w.worker, kind: 'note', requestKey: `note-${from}`,
      payload: { kind: 'agent_note', senderThreadId: w.boss, senderRunId: run, senderTitle: null, senderAccess: 'agent', from, text: `from a ${from}`, attention: 'needed' }
    })
    note('sibling')
    note('subagent')
    expect(w.d.engine.chains.heldFor(chainId)).toHaveLength(3)
    // Until this version it was let through, and held, whatever the thread's mode.
    w.d.store.updateThreadMeta(w.worker, { permissionMode: 'full' })
    // A subagent's note to the thread that started it is a report, and arrives.
    expect(await w.d.orch.answerChainHold(w.boss, chainId, 'continue')).toMatchObject({ sent: 1, failed: 2 })
    await w.idle()
    expect(w.workerPrompts()).toEqual([expect.stringContaining('from a subagent')])
    expect(w.workerPrompts()[0]).not.toMatch(/past the limit|from a sibling/)
    const told = w.d.engine.inbox.listForThread(w.boss).map((row) => JSON.stringify(row.payload)).filter((text) => text.includes('That thread may do more than this one.'))
    expect(told).toHaveLength(2)
  })

  it('counts a joined message once in the sender\'s chain, a retry included', async () => {
    const w = await world()
    await w.working()
    const run = await w.bossTurn(async (tool) => {
      for (const content of ['one', 'one', 'two']) await tool('thread_send', { threadId: w.worker, content, clientRequestId: content })
    })
    await waitFor(() => w.adapter.read.map((entry) => entry.text).join().includes('two'), 'both messages')
    expect(w.d.engine.chains.get(`chain:${run}`)!.used).toBe(2)
  })

  it('the same words again while the first copy still waits to go in: one message', async () => {
    const w = await world()
    const reply = await w.working()
    const sink = w.adapter.sinks.get('first')!
    sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
    const answers: Json[] = []
    await w.bossTurn(async (tool) => {
      for (const key of ['a', 'b']) answers.push(await tool('thread_send', { threadId: w.worker, content: 'same words', clientRequestId: key }))
    })
    expect(answers[1]).toMatchObject({ joined: true, runId: answers[0]!.runId, joinedRunId: reply })
    sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
    await waitFor(() => w.adapter.read.length === 1, 'the message in the reply')
    await settle()
    expect(w.adapter.read).toHaveLength(1)
    expect(w.adapter.read[0]!.text.split('same words')).toHaveLength(2)
  })

  it('a crash before the reply read it loses nothing: after the restart it is read once, and its sender told once', async () => {
    const w = await world()
    const reply = await w.working()
    w.adapter.sinks.get('first')!.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'build', title: 'Build', summary: 'Bash', details: [] })
    expect(await w.send({ content: 'before the crash', notify: true })).toMatchObject({ delivery: 'presented', joinedRunId: reply })
    await w.crash()
    expect(w.adapter.read).toEqual([])

    const next = await w.restart()
    const seen = (): string[] => [...next.adapter.turns.filter((turn) => turn.threadId === w.worker).map((turn) => turn.prompt), ...next.adapter.read.map((entry) => entry.text)].filter((text) => text.includes('before the crash'))
    const notices = (): string[] => next.adapter.turns.filter((turn) => turn.threadId === w.boss && turn.prompt.startsWith(NOTICE)).map((turn) => turn.prompt)
    await waitFor(() => seen().length === 1, 'the message after the restart')
    await waitFor(() => notices().length === 1, 'the notice')
    await settle()
    expect(seen()).toHaveLength(1)
    expect(notices()).toHaveLength(1)
    expect(next.d.engine.queue.list(w.worker)).toEqual([])
  })

  it('a person\'s Send now of an agent\'s queued message: notify follows it into the reply', async () => {
    const w = await world()
    await w.working()
    await w.send({ content: 'waiting work', queue: true, notify: true })
    const [item] = w.queue()
    w.d.orch.promoteQueueItem(w.worker, item!.id)
    await waitFor(() => w.adapter.read.length === 1, 'the message in the reply')
    await settle()
    expect(w.notices()).toEqual([])
    w.adapter.release('first')
    await waitFor(() => w.notices().length === 1, 'the notice')
    expect(w.notices()[0]).toContain('answer with 1 more')
  })

  describe('it goes before what a person queued or steered', () => {
    /** The person's messages in the worker, each queued behind the reply that runs. */
    const queued = async (w: World, ...contents: string[]) => {
      for (const content of contents) await w.d.orch.send(content, false, { threadId: w.worker, clientRequestId: content, forceQueue: true, awaitMode: 'ack' })
    }
    /** The person's Steers of the running reply. */
    const steered = async (w: World, ...contents: string[]) => {
      for (const content of contents) await w.d.orch.send(content, false, { threadId: w.worker, clientRequestId: content, steer: true, awaitMode: 'ack' })
    }
    const NAMES = /\b(?:agent|person) (?:one|two|three|last|queued)\b/
    const named = (texts: string[]): string[] => texts.map((text) => NAMES.exec(text)?.[0] ?? text)
    /** What waits as the app and the phone show it, and as `queue_list` answers an agent: always the same order. */
    const shown = async (w: World): Promise<string[]> => {
      const list = named(w.d.orch.listQueue(w.worker).filter((item) => item.state !== 'claimed').map((item) => item.content))
      let answer: Json | undefined
      await w.bossTurn(async (tool) => { answer = await tool('queue_list', { threadId: w.worker }) })
      await waitFor(() => answer !== undefined, 'the answer of queue_list')
      expect(named((answer!.items as Array<{ content: string }>).map((item) => item.content))).toEqual(list)
      return list
    }
    /** An open question keeps every message out of the reply until `answer`. */
    const asking = (w: World) => {
      void w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which?', options: [{ id: 'a', label: 'A' }] }], w.worker).catch(() => undefined)
      gates.push(() => w.d.questions.dismissAllForThread(w.worker))
      return { answer: () => w.d.questions.submitAnswers(w.d.questions.listPendingForThread(w.worker)[0]!.requestId, { q: 'a' }, { kind: 'user' }) }
    }
    /** The reply ends, and every message runs as a turn of its own, once. */
    const ranInOrder = async (w: World, expected: string[]) => {
      w.adapter.release('first')
      await waitFor(() => w.workerPrompts().length === expected.length + 1, 'every message\'s turn')
      await w.idle()
      await settle()
      expect(named(w.workerPrompts())).toEqual(['first', ...expected])
    }

    it('those that cannot join run first, in the order they were sent; queue: true and the person\'s keep their places', async () => {
      const w = await world()
      await w.working()
      await queued(w, 'person one')
      const question = asking(w)
      expect(await w.send({ content: 'agent last', queue: true })).toMatchObject({ delivery: 'queued' })
      await queued(w, 'person two')
      expect(await w.send({ content: 'agent one' })).toMatchObject({ delivery: 'queued', notJoined: 'questions_pending', note: expect.stringContaining('first in the thread\'s queue') })
      expect(await w.send({ content: 'agent two' })).toMatchObject({ delivery: 'queued', notJoined: 'questions_pending' })
      await queued(w, 'person three')
      const order = ['agent one', 'agent two', 'person one', 'agent last', 'person two', 'person three']
      expect(await shown(w)).toEqual(order)
      expect(w.adapter.read).toEqual([])
      question.answer()
      await ranInOrder(w, order)
    })

    it('a place the person gave by hand holds, for theirs and for an agent\'s', async () => {
      const w = await world()
      await w.working()
      await queued(w, 'person one', 'person two')
      const question = asking(w)
      await w.send({ content: 'agent one' })
      const ids = new Map(w.d.orch.listQueue(w.worker).map((item) => [named([item.content])[0]!, item.id]))
      const move = (...names: string[]) => w.d.orch.reorderQueue(w.worker, names.map((name) => ids.get(name)!))
      move('person one', 'person two', 'agent one')
      move('person two', 'person one', 'agent one')
      await w.send({ content: 'agent two' })
      const order = ['agent two', 'person two', 'person one', 'agent one']
      expect(await shown(w)).toEqual(order)
      question.answer()
      await ranInOrder(w, order)
    })

    it('one that joins goes in ahead of the steers that wait for the same reply', async () => {
      const w = await world()
      w.adapter.slow.add('first')
      await w.working()
      await queued(w, 'person queued')
      // What the person's own words answer, and their bot's do not: a question an automation's run left on the thread.
      const answered: string[] = []
      w.d.orch.setAutomationRunHooks({ notice: () => '', usage: () => undefined, files: () => undefined, turnEnded: () => undefined, answered: (threadId, turnId) => { if (threadId === w.worker) answered.push(turnId) } })
      const reply = w.d.engine.getActiveRun(w.worker)!.runId
      // The provider has the first Steer; the others wait until it has read that one.
      await steered(w, 'person one')
      await waitFor(() => w.adapter.unread.length === 1, 'the first Steer with the provider')
      await steered(w, 'person two')
      for (const content of ['agent one', 'agent two']) expect(await w.send({ content })).toMatchObject({ delivery: 'presented' })
      await steered(w, 'person three')
      const order = ['person one', 'agent one', 'agent two', 'person two', 'person three']
      expect((await shown(w)).filter((name) => name !== 'person queued')).toEqual(order.slice(1))
      expect(named(w.d.orch.listQueue(w.worker).map((item) => item.content)).filter((name) => name !== 'person queued')).toEqual(order)
      expect(w.adapter.read).toEqual([])
      // The reply was started without saying from which computer, so nothing else could tell the bot's comes from the same.
      const sharesRun = vi.spyOn(w.d.engine.store, 'sharesRun').mockReturnValue(true)
      expect(await w.d.orch.steerRun(reply, 'From a bot', 'bot', w.worker, { threadId: 'home', runId: 'turn', bot: { id: 'bot', name: 'Loki' }, asOwner: true }, { starter: 'local' })).toMatchObject({ status: 'accepted' })
      w.adapter.readNow('first')
      const read = (): string[] => w.adapter.read.map((entry) => entry.text).join('\n').match(new RegExp(NAMES, 'g')) ?? []
      await waitFor(() => read().length === order.length && w.adapter.read.some((entry) => entry.text.includes('From a bot')), 'every message in the reply')
      expect(read()).toEqual(order)
      expect(answered).toEqual([reply, reply, reply])
      sharesRun.mockRestore()
      await ranInOrder(w, ['person queued'])
    })

    it('a reply that ends without reading them hands them back in that order, before the queue', async () => {
      const w = await world()
      w.adapter.deaf.add('first')
      await w.working()
      await queued(w, 'person queued')
      await steered(w, 'person one')
      expect(await w.send({ content: 'agent one' })).toMatchObject({ delivery: 'presented' })
      await ranInOrder(w, ['agent one', 'person one', 'person queued'])
    })

    it('a thread whose reply is over runs it before what waits there', async () => {
      const w = await world()
      await w.working()
      await queued(w, 'person one', 'person two')
      // A Stop ends the reply and holds the queue: the thread is idle with messages that wait.
      w.d.orch.abortActiveTurn(w.worker)
      await waitFor(() => !w.d.orch.isActiveTurnRunning(w.worker), 'the stopped reply')
      await settle()
      expect(named(w.workerPrompts())).toEqual(['first'])
      expect(await w.send({ content: 'agent one' })).toMatchObject({ queued: false, delivery: 'started' })
      await w.idle()
      expect(named(w.workerPrompts())).toEqual(['first', 'agent one', 'person one', 'person two'])
    })

    it('behind a usage pause it waits first, and the pause stays', async () => {
      const w = await world()
      w.adapter.limited.add('first')
      const first = await w.d.orch.send('first', false, { threadId: w.worker, clientRequestId: 'first' })
      await w.d.orch.send('person one', false, { threadId: w.worker, clientRequestId: 'person one', forceQueue: true, queueBehindPause: true, awaitMode: 'ack' } as never)
      expect(await w.send({ content: 'agent one' })).toMatchObject({ delivery: 'queued', notJoined: 'run_paused' })
      expect(await shown(w)).toEqual(['agent one', 'person one'])
      await settle()
      expect(w.d.engine.getRun(first.runId!)!.status).toBe('paused')
      expect(w.workerPrompts()).toEqual(['first'])
    })

    it('the order outlives a crash', async () => {
      const w = await world()
      await w.working()
      await queued(w, 'person one')
      asking(w)
      await w.send({ content: 'agent one' })
      await w.send({ content: 'agent two' })
      await w.crash()
      const next = await w.restart()
      const prompts = () => named(next.adapter.turns.filter((turn) => turn.threadId === w.worker).map((turn) => turn.prompt)).filter((name) => /^(agent|person) /.test(name))
      await waitFor(() => prompts().length === 3, 'every message after the restart')
      expect(prompts()).toEqual(['agent one', 'agent two', 'person one'])
    })
  })
})
