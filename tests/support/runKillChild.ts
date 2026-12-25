/**
 * A daemon in a child process, for `restartRecovery.test.ts`: the test kills it (SIGKILL) while a thread's turn is
 * cut off at one point, then starts a new daemon on the same home.
 *
 * `first <home> <scenario>`: thread T sends `cut` and, once the turn is at the scenario's point, a second message
 * `next` is queued behind it. Then the process kills itself. Scenarios:
 * - `starting`: right after the effect worker claims the turn's `turn.start`, before the turn reaches its provider;
 * - `accepted`: the turn has saved `cut`, sent on another model than the turn before, and is about to mark its run
 *   starting. Nothing but the turn's own save reached the disk;
 * - `accepted-switched`: as `accepted`, and the thread is switched back to the first model before the new daemon recovers;
 * - `streaming`: the provider has the prompt and has streamed part of a reply;
 * - `tool`: the provider is running a tool (an activity row is open and the tool ledger has it started);
 * - `uncertain`: as `tool`, with a tool that is not idempotent (`bash`), so the crash leaves its outcome unknown;
 * - `steer`: as `streaming`, and `next` was steered into the running turn (#873); the provider refused it until the
 *   turn's end, so it is still queued for the run;
 * - `steer-taken`: as `steer`, and the provider read `next`: the process dies after its transcript write was saved
 *   with the row (`consumed`), before the row is dropped;
 * - `steer-two-drains`: as `steer`, and `later` is queued too. `next` and then `later` are offered as separate batches;
 *   the provider owns both and reads only `next`, by its token, then the process dies;
 * - `steer-two-drains-ack`: as `steer-two-drains`, and the process dies inside the read of `next`: after its row is
 *   `consumed`, before it is dropped. The rows' states then are written to `at-kill.json`;
 * - `steer-held`: as `tool`; `next` is steered and waits for a compaction the turn runs, never offered. An offer would
 *   be written to `cuts.log`;
 * - `steer-held-device`: as `steer-held`, but `next` is a steer with no queue item of its own (a device's limited
 *   steer, `steerThread` with a permission limit stricter than the turn's): the turn may not take it, so it waits in
 *   the queue as a turn of its own when the process dies;
 * - `approval`: the provider waits for a saved approval;
 * - `question`: the provider waits for an answer to a question.
 *
 * `restart <home> <scenario>`: a new daemon recovers as the profile does (`recoverRunEngineOnBoot`, a reconciler pass,
 * the startup queue drain), waits until the thread is idle, and writes what it finds to `result.json`. In `approval`,
 * the saved approval outlives the restart and `next` waits behind it (a message never answers a card): what the thread
 * holds a moment after the restart is written as `held`, then the person allows the request on its card.
 *
 * Every prompt a provider receives is appended to `prompts.log`, one line each (its line breaks written `\n`), prefixed
 * with the mode it ran in. The model each ran on is appended to `models.log`, one line each.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { MessageQueue } from '../../src/mms/run/MessageQueue'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { isOpenActivityRow } from '../../src/mms/run/restartNote'
import type { ChatMessage } from '../../src/shared/types'
import { phase6Daemon } from '../run/phase6Fixture'

type Scenario = 'starting' | 'accepted' | 'accepted-switched' | 'streaming' | 'tool' | 'uncertain' | 'steer' | 'steer-taken' | 'steer-two-drains' | 'steer-two-drains-ack' | 'steer-held' | 'steer-held-device' | 'approval' | 'question'
const [mode, home, scenario] = process.argv.slice(2) as ['first' | 'restart', string, Scenario | undefined]
const accepted = scenario === 'accepted' || scenario === 'accepted-switched'
const twoDrains = scenario === 'steer-two-drains' || scenario === 'steer-two-drains-ack'
process.env.MOUSSE_HOME = home
const MODEL = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' }
const OTHER_MODEL = { ...MODEL, model: 'other-model' }
const marker = (name: string): string => join(home, name)

const waitFor = async (cond: () => boolean, label: string, timeoutMs = 20_000): Promise<void> => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A Claude-shaped provider: `cut` stops at the scenario's point and never ends; anything else replies at once. */
class KillAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  ask: ((threadId: string, approval: boolean) => void) | null = null
  started: ((input: TurnInput) => void) | null = null

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    appendFileSync(marker('prompts.log'), `${JSON.stringify(`${mode}:${input.prompt}`)}\n`)
    appendFileSync(marker('models.log'), `${mode}:${input.model}\n`)
    this.started?.(input)
    sink.providerRef({ provider: input.llmProvider, model: input.model })
    if (mode === 'first' && input.prompt.startsWith('cut')) {
      sink.text({ phase: 'start', content: '', contentIndex: 0 })
      sink.text({ phase: 'delta', content: 'partial reply', contentIndex: 0 })
      sink.progress()
      if (scenario === 'tool' || scenario === 'uncertain' || scenario === 'steer-held' || scenario === 'steer-held-device') {
        host.tools.toolLedger?.start({ id: 'call-read', name: scenario === 'uncertain' ? 'bash' : 'read_file', arguments: { path: 'a.txt' } } as never)
        sink.tool({
          kind: 'mcp_tool_call', phase: 'start', callId: 'call-read', title: 'Read', summary: 'Read a.txt', details: [],
          activity: { kind: 'tool', toolName: 'Read' }
        } as never)
      }
      if (scenario === 'approval' || scenario === 'question') this.ask?.(input.threadId, scenario === 'approval')
      if (scenario === 'steer-held' || scenario === 'steer-held-device') {
        // A person's steer goes in at once and waits only for a compaction (#1456): one runs for the rest of the turn.
        sink.compaction('start')
      }
      const delivery = ctl.delivery
      const owned: Array<{ token: string; text: string }> = []
      delivery.register({
        offer: (batch) => {
          if (scenario === 'steer-taken') return delivery.consumed(batch.token)
          if (twoDrains) {
            // Two batches owned: `next`, then `later`. Only `next` is read, by its token; `later` is owned and unread
            // when the process dies (in `steer-two-drains-ack`, inside the read of `next`).
            delivery.providerOwned(batch.token)
            owned.push({ token: batch.token, text: batch.text })
            if (owned.length === 1) return writeFileSync(marker('drained-next'), '')
            if (owned[0]!.text !== 'next' || owned[1]!.text !== 'later') throw new Error(`offered ${owned[0]!.text} and ${owned[1]!.text}`)
            delivery.consumed(owned[0]!.token)
            if (scenario === 'steer-two-drains') die()
            return
          }
          // Offered while the compaction runs: it should have waited.
          if (scenario === 'steer-held' || scenario === 'steer-held-device') appendFileSync(marker('cuts.log'), `${batch.text}\n`)
          // Taken at the turn's end, which never comes.
          delivery.rejected(batch.token, { until: 'turn_end' })
        }
      })
      writeFileSync(marker('at-point'), '')
      return new Promise<TurnResult>(() => undefined)
    }
    const text = `reply to ${input.prompt}`
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    return {
      text, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [],
      providerRef: { provider: input.llmProvider, model: input.model }
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

const daemon = (pid: number, adapter: KillAdapter) => {
  const d = phase6Daemon(home, [adapter], { pid, orchestratorBoot: true })
  const save = (threadId: string | null): void => {
    if (!threadId || !d.store.getThread(threadId) || !d.orch.hasSession(threadId)) return
    d.store.mutateThreadData(threadId, () => ({ messages: d.orch.liveMessagesForSave(threadId) as ChatMessage[], contextState: d.orch.getContextStateForSave(threadId) ?? null }))
  }
  d.orch.setPersistCallback(save)
  return Object.assign(d, { save })
}

const die = (): never => {
  process.kill(process.pid, 'SIGKILL')
  throw new Error('unreachable')
}

async function first(): Promise<void> {
  const adapter = new KillAdapter()
  if (scenario === 'starting' || accepted) {
    // Once armed, the turn's `turn.start` waits unclaimed until `go`; the process is killed the moment the worker's
    // claim of it has committed, so the turn never starts.
    const claim = EffectOutbox.prototype.claimNext
    EffectOutbox.prototype.claimNext = function (this: EffectOutbox, ...args: Parameters<EffectOutbox['claimNext']>) {
      if (existsSync(marker('armed')) && !existsSync(marker('go'))) return null
      const effect = claim.apply(this, args)
      if (effect?.kind === 'turn.start' && existsSync(marker('armed')) && scenario === 'starting') die()
      return effect
    }
  }
  const d = daemon(1, adapter)
  adapter.ask = (threadId, approval) => {
    const questions = [{ id: 'permission', prompt: 'Allow Claude Code to run a command (Bash)?', options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }] }]
    const tool = { name: 'Bash', input: { command: 'npm test' }, cwd: home }
    const options = approval
      ? { approval: { action: 'command' as const, permissionKey: 'claude:command', options: [{ id: 'allow', decision: 'allow' as const, scope: 'once' as const }, { id: 'reject', decision: 'reject' as const }], tool } }
      : {}
    void d.questions.requestAnswers(questions, threadId, options).catch(() => undefined)
  }
  mkdirSync(join(home, 'project'), { recursive: true })
  const project = d.projects.openProject(join(home, 'project'))
  const thread = d.store.createThread('T', project.id)
  d.orch.setThreadModelOverride(thread.id, MODEL)
  writeFileSync(marker('thread.json'), JSON.stringify({ id: thread.id }))

  // A finished turn first, so the thread has history.
  await d.orch.send('earlier', false, { starter: 'local', threadId: thread.id, clientRequestId: 'c-0' })
  await waitFor(() => !d.orch.isActiveTurnRunning(thread.id) && d.engine.getActiveRun(thread.id) === null, 'first turn done')

  if (accepted) {
    // Killed as the turn marks its run starting: its message is saved in the transcript, the run is still queued.
    d.orch.setThreadModelOverride(thread.id, OTHER_MODEL)
    const orch = d.orch as unknown as { markRunStarting: (runId: string | undefined) => void }
    orch.markRunStarting = () => die()
  }
  if (scenario === 'starting' || accepted) {
    writeFileSync(marker('armed'), '')
    void d.orch.send('cut', false, { starter: 'local', threadId: thread.id, clientRequestId: 'c-1' })
    await waitFor(() => d.engine.listRuns(thread.id).length === 2, 'the run of cut')
    const queued = await d.orch.send('next', false, { starter: 'local', threadId: thread.id, clientRequestId: 'c-2' })
    if (!queued.queued || d.engine.queue.list(thread.id).length !== 1) throw new Error('nothing was queued')
    writeFileSync(marker('go'), '')
    d.worker.notify()
    await new Promise<void>((resolve) => setTimeout(resolve, 20_000))
    throw new Error('the claim did not kill the process')
  }
  void d.orch.send('cut', false, { starter: 'local', threadId: thread.id, clientRequestId: 'c-1' })
  await waitFor(() => existsSync(marker('at-point')), 'the turn at its point')
  if (scenario === 'approval' || scenario === 'question') await waitFor(() => d.questions.listPendingForThread(thread.id).length === 1, 'the pending question')
  if (scenario === 'steer-held-device') {
    // A device's limited steer: no queue item of its own when it is sent. The turn may not take it: it waits as a turn.
    if (!d.orch.steerThreadOrEnqueue(thread.id, 'next', { starter: 'local', permissionMode: 'ask' }).steered) throw new Error('the steer was refused')
    await waitFor(() => d.engine.queue.list(thread.id).some((item) => item.content === 'next' && item.intent !== 'steer' && item.state === 'pending'), 'the steer queued as a turn')
    await new Promise<void>((resolve) => setTimeout(resolve, 200))
    d.save(thread.id)
    writeFileSync(marker('killed'), '')
    die()
  }
  const queued = await d.orch.send('next', false, { starter: 'local', threadId: thread.id, clientRequestId: 'c-2' })
  if (!queued.queued || d.engine.queue.list(thread.id).length !== 1) throw new Error('nothing was queued')
  if (scenario === 'steer') {
    if (!d.orch.promoteQueueItem(thread.id, queued.queueItem!.id).ok) throw new Error('the steer was refused')
  }
  if (scenario === 'steer-held') {
    if (!d.orch.promoteQueueItem(thread.id, queued.queueItem!.id).ok) throw new Error('the steer was refused')
    await waitFor(() => d.orch.getTurnState(thread.id).steerWait?.messageIds.includes(queued.queueItem!.id) === true, 'the steer held')
    // A while later it still waits.
    await new Promise<void>((resolve) => setTimeout(resolve, 200))
  }
  if (scenario === 'steer-taken') {
    // Read: its row is `consumed` with its transcript write; the process dies before the row is dropped.
    MessageQueue.prototype.finishConsumed = () => die()
    if (!d.orch.promoteQueueItem(thread.id, queued.queueItem!.id).ok) throw new Error('the steer was refused')
    await new Promise<void>((resolve) => setTimeout(resolve, 20_000))
    throw new Error('the steer was not taken')
  }
  if (twoDrains) {
    const later = await d.orch.send('later', false, { starter: 'local', threadId: thread.id, clientRequestId: 'c-3' })
    if (!later.queued) throw new Error('later was not queued')
    if (scenario === 'steer-two-drains-ack') {
      // `next` is `consumed` with its transcript write; the process dies before its row is dropped.
      MessageQueue.prototype.finishConsumed = function (this: MessageQueue, messageId: string) {
        writeFileSync(marker('at-kill.json'), JSON.stringify({
          next: queued.queueItem!.id,
          later: later.queueItem!.id,
          finishing: messageId,
          states: { next: this.ownership(queued.queueItem!.id)?.state, later: this.ownership(later.queueItem!.id)?.state }
        }))
        return die()
      }
    }
    if (!d.orch.promoteQueueItem(thread.id, queued.queueItem!.id).ok) throw new Error('the steer was refused')
    await waitFor(() => existsSync(marker('drained-next')), 'next owned')
    if (!d.orch.promoteQueueItem(thread.id, later.queueItem!.id).ok) throw new Error('the second steer was refused')
    await new Promise<void>((resolve) => setTimeout(resolve, 20_000))
    throw new Error('the steers were not taken')
  }
  // What the thread saved so far reaches disk before the kill, as it would during a long turn.
  d.save(thread.id)
  writeFileSync(marker('killed'), '')
  die()
}

async function restart(): Promise<void> {
  const adapter = new KillAdapter()
  const d = daemon(2, adapter)
  const { id } = JSON.parse(readFileSync(marker('thread.json'), 'utf-8')) as { id: string }
  /** For each turn told of the restart: whether the lines that say so were on disk when its provider started. */
  const noteSaved: Array<{ note: boolean; continuing: boolean }> = []
  adapter.started = (input) => {
    if (!input.prompt.includes('The Mousse daemon restarted')) return
    const saved = d.store.loadThreadData(id).messages.filter((message) => message.role === 'system').map((message) => message.content)
    noteSaved.push({
      note: saved.some((line) => line.startsWith('The Mousse daemon restarted')),
      continuing: saved.some((line) => line.startsWith('Continuing run'))
    })
  }
  if (scenario === 'accepted-switched') d.orch.setThreadModelOverride(id, MODEL)
  // Run reconciliation and then the profile's startup queue recovery, with fresh question callbacks.
  const repairs = new Reconciler({ store: d.engine.store, outbox: d.engine.outbox, tools: d.engine.tools }).runOnce()
  d.orch.scheduleStartupQueueRecovery()
  let held: { queue: number; sent: string[]; pending: number } | null = null
  if (scenario === 'approval') {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const pending = d.questions.listPendingForThread(id)
    const sent = readFileSync(marker('prompts.log'), 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string)
      .filter((line) => line.startsWith('restart:'))
    held = { queue: d.engine.queue.list(id).length, sent, pending: pending.length }
    for (const request of pending) d.questions.settle(request.requestId, { permission: 'allow' }, { kind: 'user', via: 'gui' })
  }
  // A message whose fate the crash left unknown waits for the person (Resend or Dismiss): it does not keep the thread busy.
  const waiting = () => d.engine.queue.list(id).filter((item) => item.state !== 'uncertain')
  const idle = (): boolean =>
    waiting().length === 0 && d.engine.getActiveRun(id) === null && !d.orch.isActiveTurnRunning(id) &&
    !d.engine.store.listQueuedRuns(id).some((run) => d.engine.outbox.listForRun(run.runId).some((effect) => effect.kind === 'turn.start' && (effect.status === 'pending' || effect.status === 'running')))
  const timedOut = await waitFor(idle, 'the thread idle').then(() => false, () => true)
  // Nothing more starts: a second reconciler pass and a moment of quiet.
  const later = new Reconciler({ store: d.engine.store, outbox: d.engine.outbox, tools: d.engine.tools }).runOnce()
  await new Promise((resolve) => setTimeout(resolve, 500))
  if (!timedOut) await waitFor(idle, 'the thread idle again')
  const visible = (message: ChatMessage): boolean => !message.hidden
  writeFileSync(marker('result.json'), JSON.stringify({
    timedOut,
    held,
    noteSaved,
    transcript: d.store.loadThreadData(id).messages.filter(visible).map((message) => `${message.role}:${message.content}`),
    cutRanOn: d.store.loadThreadData(id).messages.filter((message) => message.content === 'cut').map((message) => message.modelSelection?.model ?? null),
    modelChanges: d.store.loadThreadData(id).messages.filter((message) => message.kind === 'context_handoff').map((message) => message.contextHandoff?.to.model ?? null),
    live: d.orch.getMessages(id).filter(visible).map((message) => `${message.role}:${message.content}`),
    runs: d.engine.listRuns(id).map((run) => ({ clientRequestId: run.clientRequestId, status: run.status, interruptedBy: run.outcome?.interruptedBy ?? null })),
    queue: waiting().length,
    uncertain: d.engine.queue.list(id).filter((item) => item.state === 'uncertain').map((item) => item.content),
    active: d.engine.getActiveRun(id) !== null || d.orch.isActiveTurnRunning(id),
    nonTerminal: d.engine.store.listNonTerminalRuns().filter((run) => run.threadId === id).map((run) => run.status),
    restarted: [...repairs.queuedStarts, ...later.queuedStarts],
    open: d.orch.getMessages(id).filter((message) => isOpenActivityRow(message) || message.streaming === true).length,
    note: d.engine.store.listEvents(id).filter((event) => event.type === 'restart.note').map((event) => event.payload)
  }))
  await d.stop()
  process.exit(0)
}

void (mode === 'first' ? first() : restart()).catch((error: unknown) => {
  writeFileSync(marker('error.txt'), error instanceof Error ? `${error.message}\n${error.stack}` : String(error))
  process.exit(3)
})
