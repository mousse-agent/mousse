/**
 * Steers end to end through the single delivery path: a real `OrchestratorService`, Run Engine and effect worker, and a
 * provider stand-in that registers `TurnDelivery.offer` and reports each batch by its token. Messages A, B and C are
 * queued behind a running turn and C is steered:
 *
 * - read mid-turn: exactly C joins the turn, once, as a transcript row with C's own id (the window's inline row is
 *   replaced in place), A and B run after it in order;
 * - refused until the provider's turn ends, and the turn ends without reading it: C runs once as the next turn, first;
 * - owned by the provider when a Stop comes: C is uncertain, listed with the queue, never sent again on its own; Resend
 *   runs it once, Dismiss drops it;
 * - while a command runs on a provider that takes steers only at its turn's end: the turn state says C waits for the
 *   command, Send now with a stale revision changes nothing, and the current revision offers C as `interrupt`;
 * - interrupt when cheap: while the model only thinks, or only a file read runs, C goes in at once with no click (as the
 *   provider's own mid-turn take where it has one, else as `interrupt`); while a command runs it waits for that command
 *   only, and goes in as it ends;
 * - a review's answer that waits for the person's next message goes with whichever message reaches the agent first: C
 *   steered in takes it (not A, queued earlier); a C that was not read leaves it for the turn that runs next. A steer
 *   that missed its turn takes it only when a person typed it: a notice's or an agent's own turn leaves it;
 * - what was not heard of a reply read aloud goes with C in the same way, before its words, and never into the transcript;
 * - a message said in voice chat is stored as said, whichever way it reaches the agent, and a typed one never is.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, DeliveryTrigger, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import type { ChatMessage } from '../../src/shared/types'
import type { Starter } from '../../src/shared/access'
import { newId } from '../../src/shared/net'
import { putTakeaway } from '../../src/mms/run/delegation/forkedSubagent'
import { kill, phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }

type OfferMode = 'read' | 'refuse' | 'own'

/** A provider whose turns are offered queued messages through `ctl.delivery`, and hold until released or stopped. */
class DeliveringAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly prompts: string[] = []
  /** Every batch offered, with its trigger and the queued messages in it. */
  readonly offers: Array<{ text: string; trigger: DeliveryTrigger; ids: string[] }> = []
  /** Batches a turn read. */
  readonly read: string[] = []
  holdPrompts = new Set<string>()
  mode: OfferMode = 'read'
  /** A call the held turn starts and keeps running until `endCall` (a command, or a file read). */
  runs: { callId: string; title: string; command?: string } | undefined
  private sink: TurnSink | undefined
  private readonly releases = new Map<string, () => void>()

  constructor(readonly capabilities: ProviderCapabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES) {}

  configured(): boolean {
    return true
  }

  /** The running call ends. */
  endCall(): void {
    const call = this.runs
    if (!call || !this.sink) return
    this.sink.tool({ kind: 'build_tool_result', phase: 'complete', callId: call.callId, title: call.title, summary: 'done', details: [], response: 'done' })
  }

  release(prompt: string): void {
    this.holdPrompts.delete(prompt)
    this.releases.get(prompt)?.()
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const port = ctl.delivery
    const unregister = port.register({
      offer: (batch, trigger) => {
        this.offers.push({ text: batch.text, trigger, ids: batch.messages.map((message) => message.messageId) })
        if (this.mode === 'read') {
          this.read.push(batch.text)
          port.consumed(batch.token)
        } else if (this.mode === 'refuse') port.rejected(batch.token, { until: 'turn_end' })
        else port.providerOwned(batch.token)
      }
    })
    let aborted = false
    if (this.holdPrompts.has(input.prompt)) {
      this.sink = sink
      const call = this.runs
      if (call) {
        sink.tool({ kind: 'build_tool_call', phase: 'start', callId: call.callId, title: call.title, summary: '', details: [],
          ...(call.command ? { activity: { kind: 'command', command: call.command } } : {}) })
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          this.releases.delete(input.prompt)
          resolve()
        }
        this.releases.set(input.prompt, done)
        const onAbort = (): void => {
          aborted = true
          done()
        }
        if (input.signal.aborted) onAbort()
        else input.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    unregister()
    const text = aborted ? '' : `reply to ${input.prompt}`
    if (!aborted) {
      sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    }
    return {
      text,
      aborted,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

describe('a steer reaches a live turn through its delivery, exactly once', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const world = (capabilities?: ProviderCapabilities) => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-steer-delivery-')))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new DeliveringAdapter(capabilities)
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Steer', project.id)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    let sends = 0
    const send = (text: string, spoken?: true) => d.orch.send(spoken ? { content: text, spoken } : text, false, { starter: 'local', threadId: thread.id, clientRequestId: `send-${++sends}` })
    const queue = () => d.engine.queue.list(thread.id)
    const pending = () => d.orch.listQueue(thread.id).map((item) => item.content)
    const userRows = (): ChatMessage[] => d.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'user' && !message.hidden)
    const idle = async (label: string): Promise<void> => {
      await waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && queue().length === 0 && d.engine.getActiveRun(thread.id) === null, label)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const queuedBehindTurn = async () => {
      adapter.holdPrompts.add('first')
      const first = send('first')
      await waitFor(() => adapter.prompts.includes('first'), 'first turn')
      const a = await send('A')
      const b = await send('B')
      const c = await send('C')
      expect(pending()).toEqual(['A', 'B', 'C'])
      return { first, a: a.queueItem!, b: b.queueItem!, c: c.queueItem! }
    }
    return { d, adapter, thread, send, queue, pending, userRows, idle, queuedBehindTurn }
  }

  it('steers exactly C into the running turn as a row with its own id; A and B stay queued in order and each runs once', async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.read.length > 0, 'steer read')
    expect(w.adapter.offers).toEqual([{ text: 'C', trigger: 'mid_turn', ids: [c.id] }])
    expect(w.pending()).toEqual(['A', 'B'])
    // The row the transcript gets is the queued message's own id: the window's inline row is replaced in place.
    const steered = w.userRows().find((message) => message.content === 'C')
    expect(steered).toMatchObject({ id: c.id, steered: true })

    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    expect(w.adapter.read).toEqual(['C'])
    expect(w.userRows().map((message) => message.content)).toEqual(['first', 'C', 'A', 'B'])
  })

  /** A finished review of the thread whose answer waits for the person's next message. */
  const waitingAnswer = (w: ReturnType<typeof world>) => {
    const review = w.d.store.createThread('Cache review', w.d.store.getThread(w.thread.id)!.projectId)
    putTakeaway(w.d.engine.transfers, { parentThreadId: w.thread.id, childThreadId: review.id, sourceRunOrdinal: 1, text: 'The cache is unbounded.' }, { auto: true })
    const block = '<transfer label="takeaways from subagent Cache review">\nThe cache is unbounded.\n</transfer>\n\n'
    return { block, waiting: () => w.d.engine.pendingTakeaways(w.thread.id).filter((entry) => !entry.payload.claimedByAttemptId).length }
  }

  it("a review's answer goes with the steered message, once, and the transcript says so before it", async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()
    const { block, waiting } = waitingAnswer(w)

    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.adapter.read.length > 0, 'steer read')
    expect(w.adapter.read).toEqual([`${block}C`])
    expect(waiting()).toBe(0)
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
    // The person's row is their own words; the note about the answer comes right before it.
    const rows = w.d.orch.getOrCreateSession(w.thread.id).messages
    const steered = rows.findIndex((message) => message.id === c.id)
    expect(rows[steered]!.content).toBe('C')
    expect(rows[steered - 1]).toMatchObject({ kind: 'context_handoff', content: 'Takeaways from Cache review' })
    expect(rows.filter((message) => message.contextHandoff?.transfer === 'takeaway')).toHaveLength(1)
  })

  it("a review's answer whose steer was refused goes with that message's own turn, once", async () => {
    const w = world()
    w.adapter.mode = 'refuse'
    const { first, c } = await w.queuedBehindTurn()
    const { block, waiting } = waitingAnswer(w)
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.adapter.offers.length > 0, 'offered')
    expect(waiting()).toBe(1)
    w.adapter.mode = 'read'
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.adapter.prompts).toEqual(['first', `${block}C`, 'A', 'B'])
  })

  it("a Stop before the steer is known to be read leaves the review's answer for the next message", async () => {
    const w = world()
    w.adapter.mode = 'own'
    const { first, c } = await w.queuedBehindTurn()
    const { block, waiting } = waitingAnswer(w)
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.d.engine.queue.ownership(c.id)?.state === 'provider_owned', 'provider owns it')
    expect(waiting()).toBe(0)
    await w.d.orch.stopThread(w.thread.id, 'user')
    await first.catch(() => undefined)
    await waitFor(() => waiting() === 1, 'waits again')
    w.adapter.mode = 'read'
    await w.send('go on')
    await waitFor(() => w.adapter.prompts.length > 1, 'next turn')
    expect(w.adapter.prompts[1]).toBe(`${block}go on`)
  })

  it('what was not heard of a spoken reply goes with the steered message once, and never into the transcript', async () => {
    const w = world()
    const { first, c } = await w.queuedBehindTurn()
    w.d.orch.heardReplies.note(w.thread.id, [{ heard: 'Heard whole.', cut: 'Cut short.', missed: 'Never voiced.' }])
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.adapter.read.length > 0, 'steer read')
    const [read] = w.adapter.read
    for (const text of ['Heard whole.', 'Cut short.', 'Never voiced.']) expect(read).toContain(text)
    expect(read!.endsWith('\n\nC')).toBe(true)
    expect(w.d.orch.heardReplies.claim(w.thread.id, 'another')).toBe('')
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.userRows().map((message) => message.content)).toEqual(['first', 'C', 'A', 'B'])
    expect(JSON.stringify(w.d.orch.getOrCreateSession(w.thread.id).messages)).not.toContain('Never voiced.')
  })

  it('keeps which messages were said in voice chat, for one that starts a turn, one that waits and one that is steered', async () => {
    const w = world()
    w.adapter.holdPrompts.add('first')
    const first = w.send('first', true)
    await waitFor(() => w.adapter.prompts.includes('first'), 'first turn')
    await w.send('typed, waits')
    await w.send('said, waits', true)
    const steered = await w.send('said, steered', true)
    w.d.orch.promoteQueueItem(w.thread.id, steered.queueItem!.id)
    await waitFor(() => w.adapter.read.length > 0, 'steer read')
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    const said = Object.fromEntries(w.userRows().map((message) => [message.content, message.spoken === true]))
    expect(said).toEqual({ first: true, 'said, steered': true, 'typed, waits': false, 'said, waits': true })
    // One that waited keeps when it was said, not only when the agent got it.
    for (const text of ['said, waits', 'said, steered']) {
      const row = w.userRows().find((message) => message.content === text)!
      expect(Date.parse(row.saidAt!)).toBeLessThan(Date.parse(row.timestamp))
    }
  })

  it('keeps as said what was spoken on any device that may write here', async () => {
    const w = world()
    const phone = newId('node')
    for (const starter of ['local', phone] as Starter[]) {
      await w.d.orch.send({ content: starter, spoken: true }, false, { starter, threadId: w.thread.id, clientRequestId: `said-${starter}` })
      await w.idle(starter)
    }
    expect(w.userRows().map((message) => [message.content, message.spoken === true])).toEqual([['local', true], [phone, true]])
  })

  it('what was not heard waits for the next words again when the steer it went with was refused or stopped', async () => {
    const w = world()
    w.adapter.mode = 'refuse'
    const { first, c } = await w.queuedBehindTurn()
    w.d.orch.heardReplies.note(w.thread.id, [{ missed: 'Never voiced.' }])
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.adapter.offers.length > 0, 'offered')
    expect(w.adapter.offers[0]!.text).toContain('Never voiced.')
    await waitFor(() => w.d.engine.queue.ownership(c.id)?.state === 'queued', 'back in the queue')
    expect(w.d.orch.heardReplies.claim(w.thread.id, 'next')).toContain('Never voiced.')
    w.adapter.release('first')
    await first
  })

  // `returned`: offered to the turn and refused. `late`: it came as the turn had stopped reading.
  it.each([
    ['returned', 'notice'], ['returned', 'agent'], ['returned', 'person'], ['late', 'notice'], ['late', 'agent'], ['late', 'person']
  ] as const)("a %s steer (%s) that runs as its own turn takes the review's answer only when a person typed it", async (missed, from) => {
    const w = world()
    w.adapter.mode = 'refuse'
    w.adapter.holdPrompts.add('first')
    const first = w.send('first')
    await waitFor(() => w.adapter.prompts.includes('first'), 'first turn')
    const { block, waiting } = waitingAnswer(w)
    const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
    const agent = { kind: 'agent' as const, threadId: 'sender', runId: 'sender-run' }
    let carried: { inboxIds: string[]; effectId: string } | undefined
    if (from === 'notice') {
      // A plain notice: the app gets no items for it.
      const row = w.d.engine.inbox.append({ starter: 'local', threadId: w.thread.id, kind: 'reconcile_notice', payload: { text: 'missed' } })
      w.d.engine.inbox.markDelivered([row.inboxId], 'effect-1')
      carried = { inboxIds: [row.inboxId], effectId: 'effect-1' }
    }
    const origin = from === 'agent' ? agent : undefined
    if (missed === 'returned') expect(w.d.orch.steerThread(w.thread.id, 'missed', from === 'notice' ? [] : undefined, carried, origin, { starter: 'local' })).toBe(true)
    else (w.d.orch as unknown as { enqueueLateSteer(...args: unknown[]): void }).enqueueLateSteer(w.thread.id, 'missed', carried, from === 'notice' ? [] : undefined, runId, origin, { starter: 'local' })
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    const prompt = w.adapter.prompts[1]!
    expect(prompt).toContain('missed')
    expect(prompt.includes(block)).toBe(from === 'person')
    expect(waiting()).toBe(from === 'person' ? 0 : 1)
  })

  it('a message steered from the composer is announced as a steer from the first list on, never as a queued message', async () => {
    const w = world()
    w.adapter.holdPrompts.add('first')
    const first = w.send('first')
    await waitFor(() => w.adapter.prompts.includes('first'), 'first turn')
    const listed: string[] = []
    w.d.orch.on('queue-updated', ({ items }: { items: Array<{ content: string; intent: string; state: string }> }) => {
      for (const item of items) listed.push(`${item.content}: ${item.intent}`)
    })
    expect(w.d.orch.steerThreadOrEnqueue(w.thread.id, 'use pnpm', { starter: 'local', source: 'gui-steer' })).toMatchObject({ steered: true })
    await waitFor(() => w.adapter.read.length > 0, 'steer read')
    expect(new Set(listed)).toEqual(new Set(['use pnpm: steer']))
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
  })

  it('a second Steer click on the same message changes nothing', async () => {
    const w = world()
    w.adapter.mode = 'own'
    const { first, c } = await w.queuedBehindTurn()
    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.offers.length > 0, 'offered')
    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    expect(w.adapter.offers).toHaveLength(1)
    w.adapter.release('first')
    await first
  })

  it("a steer the turn refused until its end, and never read, runs once as the next turn, first; A and B follow in order", async () => {
    const w = world()
    w.adapter.mode = 'refuse'
    const { first, c } = await w.queuedBehindTurn()

    expect(w.d.orch.promoteQueueItem(w.thread.id, c.id)).toEqual({ ok: true })
    await waitFor(() => w.adapter.offers.length > 0, 'offered')
    expect(w.d.orch.getTurnState(w.thread.id).steerWait).toMatchObject({ messageIds: [c.id], reason: { kind: 'turn_end', interruptible: true } })
    w.adapter.mode = 'read'
    w.adapter.release('first')
    await first
    await w.idle('queue drained')

    expect(w.adapter.read).toEqual([])
    expect(w.adapter.prompts).toEqual(['first', 'C', 'A', 'B'])
    expect(w.userRows().map((message) => message.content)).toEqual(['first', 'C', 'A', 'B'])
  })

  it('a Stop while the provider owns a steer leaves it uncertain: listed, never sent again on its own; Resend runs it once', async () => {
    const w = world()
    w.adapter.mode = 'own'
    const { first, c } = await w.queuedBehindTurn()
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.d.engine.queue.ownership(c.id)?.state === 'provider_owned', 'provider owns it')

    await w.d.orch.stopThread(w.thread.id, 'user')
    await first.catch(() => undefined)
    await waitFor(() => w.d.engine.queue.ownership(c.id)?.state === 'uncertain', 'uncertain')
    expect(w.queue().find((item) => item.id === c.id)?.state).toBe('uncertain')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(w.adapter.prompts).toEqual(['first'])

    w.adapter.mode = 'read'
    expect(w.d.orch.resolveUncertainQueueItem(w.thread.id, c.id, 'resend', 'resend-1')).toEqual({ outcome: 'resent', replayed: false })
    // A retry of the same answer replays it.
    expect(w.d.orch.resolveUncertainQueueItem(w.thread.id, c.id, 'resend', 'resend-1')).toEqual({ outcome: 'resent', replayed: true })
    // After the Stop the queue waits for the person: they send it.
    await w.send('go on')
    await waitFor(() => w.adapter.prompts.includes('C'), 'C runs')
    expect(w.adapter.prompts.filter((prompt) => prompt === 'C')).toHaveLength(1)
  })

  // A notice is shown to nobody, so nobody could resend it: it is told again rather than never.
  it.each(['the daemon is killed', 'the turn ends without saying whether it read it'])('a notice steered into a turn whose provider owns it goes again as its own turn when %s', async (end) => {
    const w = world()
    w.adapter.mode = 'own'
    w.adapter.holdPrompts.add('first')
    void w.send('first').catch(() => undefined)
    await waitFor(() => w.adapter.prompts.includes('first'), 'the first turn')
    const row = w.d.engine.inbox.append({ starter: 'local', threadId: w.thread.id, kind: 'reconcile_notice', payload: { text: 'The build is green.' } })
    const effect = w.d.engine.outbox.enqueue({ threadId: w.thread.id, runId: w.d.engine.getActiveRun(w.thread.id)!.runId, kind: 'turn.steer', availableAt: new Date(Date.now() + 3_600_000).toISOString(), payload: { starter: 'local', runId: w.d.engine.getActiveRun(w.thread.id)!.runId, threadId: w.thread.id, text: 'x', inboxIds: [row.inboxId] } })
    w.d.engine.inbox.markDelivered([row.inboxId], effect.effectId)
    ;(w.d.orch as any).executeTurnSteerEffect(effect)
    w.d.engine.outbox.cancel(effect.effectId, new Date().toISOString(), 'test')
    await waitFor(() => w.queue()[0] !== undefined && w.d.engine.queue.ownership(w.queue()[0]!.id)?.state === 'provider_owned', 'the provider to own it')
    expect(w.queue()[0]).toMatchObject({ internal: true, intent: 'steer' })

    let d = w.d
    if (end === 'the daemon is killed') {
      await kill(home!, w.d)
      w.adapter.holdPrompts.clear()
      d = daemon = phase6Daemon(home!, [w.adapter], { pid: 2, orchestratorBoot: true })
      d.orch.scheduleStartupQueueRecovery()
    } else w.adapter.release('first')
    await waitFor(() => d.engine.inbox.get(row.inboxId)!.status === 'acknowledged' && d.engine.queue.list(w.thread.id).length === 0, 'the notice to be read')
    expect(w.adapter.prompts.filter((prompt) => prompt.includes('The build is green.'))).toHaveLength(1)
  })

  it('Dismiss drops an uncertain steer for good', async () => {
    const w = world()
    w.adapter.mode = 'own'
    const { first, c } = await w.queuedBehindTurn()
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.d.engine.queue.ownership(c.id)?.state === 'provider_owned', 'provider owns it')
    await w.d.orch.stopThread(w.thread.id, 'user')
    await first.catch(() => undefined)
    await waitFor(() => w.d.engine.queue.ownership(c.id)?.state === 'uncertain', 'uncertain')
    expect(w.d.orch.resolveUncertainQueueItem(w.thread.id, c.id, 'dismiss', 'dismiss-1')).toEqual({ outcome: 'dismissed', replayed: false })
    expect(w.d.engine.queue.ownership(c.id)).toBeUndefined()
  })

  it("Send now during a command on a provider that takes steers at its turn's end: a stale revision changes nothing, the current one goes in", async () => {
    const w = world({ ...CLAUDE_SUBSCRIPTION_CAPABILITIES, humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary' })
    w.adapter.runs = { callId: 'cmd-1', title: 'Bash', command: 'npm test' }
    const { first, c } = await w.queuedBehindTurn()
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.d.orch.getTurnState(w.thread.id).steerWait !== undefined, 'waits')
    const wait = w.d.orch.getTurnState(w.thread.id).steerWait!
    expect(wait).toMatchObject({ messageIds: [c.id], reason: { kind: 'tool', calls: [{ callId: 'cmd-1', name: 'Bash' }], interruptible: true } })
    expect(w.adapter.offers).toEqual([])

    expect(w.d.orch.interruptSteer({ threadId: w.thread.id, runId: wait.runId, waitRev: wait.waitRev + 1 })).toEqual({ ok: false, reason: 'stale' })
    expect(w.d.orch.interruptSteer({ threadId: w.thread.id, runId: 'another-run', waitRev: wait.waitRev })).toEqual({ ok: false, reason: 'run_not_active' })
    expect(w.adapter.offers).toEqual([])
    expect(w.d.orch.interruptSteer({ threadId: w.thread.id, runId: wait.runId, waitRev: wait.waitRev })).toEqual({ ok: true })
    expect(w.adapter.offers).toEqual([{ text: 'C', trigger: 'interrupt', ids: [c.id] }])
    await waitFor(() => w.d.orch.getTurnState(w.thread.id).steerWait === undefined, 'nothing waits')

    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
  })
  for (const [label, caps] of [
    ['Claude Code', CLAUDE_SUBSCRIPTION_CAPABILITIES],
    ["a provider that takes steers only at its turn's end", { ...CLAUDE_SUBSCRIPTION_CAPABILITIES, humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary' }]
  ] as Array<[string, ProviderCapabilities]>) {
    for (const runs of [undefined, { callId: 'read-1', title: 'Read' }]) {
      // Claude Code takes it by itself: at once into what the model writes, and after a read at its next step (an interrupt
      // would also stop its background agents). A provider that takes steers only at its turn's end is interrupted for it.
      const trigger = caps.humanSteerMode === 'native' ? 'mid_turn' : 'interrupt'
      it(`on ${label}, a steer while ${runs ? 'only a file read runs' : 'the model only thinks'} goes in at once (${trigger}), with no click`, async () => {
        const w = world(caps)
        w.adapter.runs = runs
        const { first, c } = await w.queuedBehindTurn()
        w.d.orch.promoteQueueItem(w.thread.id, c.id)
        await waitFor(() => w.adapter.offers.length > 0, 'offered')
        expect(w.adapter.offers).toEqual([{ text: 'C', trigger, ids: [c.id] }])
        await waitFor(() => w.d.engine.queue.ownership(c.id) === undefined, 'read')
        expect(w.d.orch.getTurnState(w.thread.id).steerWait).toBeUndefined()
        w.adapter.release('first')
        await first
        await w.idle('queue drained')
        expect(w.userRows().map((message) => message.content)).toEqual(['first', 'C', 'A', 'B'])
        expect(w.adapter.prompts).toEqual(['first', 'A', 'B'])
      })
    }
  }

  it("during a command on a provider that takes steers only at its turn's end, a steer waits for that command only and goes in as it ends", async () => {
    const w = world({ ...CLAUDE_SUBSCRIPTION_CAPABILITIES, humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary' })
    w.adapter.runs = { callId: 'cmd-1', title: 'Bash', command: 'npm test' }
    const { first, c } = await w.queuedBehindTurn()
    w.d.orch.promoteQueueItem(w.thread.id, c.id)
    await waitFor(() => w.d.orch.getTurnState(w.thread.id).steerWait !== undefined, 'waits')
    expect(w.d.orch.getTurnState(w.thread.id).steerWait).toMatchObject({ reason: { kind: 'tool', calls: [{ callId: 'cmd-1', name: 'Bash' }] } })
    expect(w.adapter.offers).toEqual([])
    w.adapter.endCall()
    await waitFor(() => w.adapter.offers.length > 0, 'offered as the command ends')
    expect(w.adapter.offers).toEqual([{ text: 'C', trigger: 'interrupt', ids: [c.id] }])
    await waitFor(() => w.d.orch.getTurnState(w.thread.id).steerWait === undefined, 'nothing waits')
    w.adapter.release('first')
    await first
    await w.idle('queue drained')
    expect(w.userRows().map((message) => message.content)).toEqual(['first', 'C', 'A', 'B'])
  })
})
