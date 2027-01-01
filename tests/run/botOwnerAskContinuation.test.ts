/**
 * Continuing the work of an owner's saved ask (issue #2541, docs/plans/bot-owner-ask-continuation.md): the reported
 * cases replayed through the registered thread tools, the real Bot Engine and the real Run Engine, whose admission
 * decides a continuation. The thread host sends into that Run Engine as the service does (`sendToThreadAsAgent` passes a
 * recovery as `continuationOfRunId` with `restartRecovery`; botThreadsDaemon.test.ts covers that hop).
 *
 * Inputs, each a row below:
 * - who sends: the owner's message, a job's notice, a wake, the owner's tap (on a typed choice, on a plain choice), a
 *   question's default, another bot's message;
 * - where the ask's thread stands: running, idle after it finished, cut off by a restart, cut off and then stopped,
 *   stopped by the owner, cut off with a tool that may have run;
 * - orders: the thread observer before or after the send settles, the owner's Continue before or after a recovery, a
 *   second recovery under another key, the same request again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerChatTurn } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { saveBotItem } from '../../src/mms/bots/memory/items'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { MIN_FOLLOW_UP_MINUTES, RESTART_CHOICE_MESSAGE, questionAsksOf } from '../../src/shared/bots/personal/questions'
import { wakeThreads } from '../../src/mms/run/delegation/wake'
import { jobStopCauseOf } from '../../src/shared/bots/personal/jobs'
import { BOT_THREADS_NOT_OWNER_TEXT } from '../../src/shared/bots/personal/walls'
import type { Thread } from '../../src/shared/types'
import type { RemoteWork } from '../../src/mms/bots/remoteWorkRuns'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../bots/botFixture'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'

/** What a refused call told the bot. */
const refused = (outcome: unknown) => refusalOf(outcome)?.message

let fixture: BotFixture | undefined
afterEach(() => fixture?.close())

type Turn = Awaited<ReturnType<typeof start>>

async function world() {
  const f = fixture = botFixture()
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  f.host.ownerAskMemory = memory
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { name: 'Alpha', reply: 'Hello.' })
  const entry = f.bots.get(botId)
  const saved = f.bots.save({
    ...entry.draft,
    permissions: { ...entry.published!.permissions, appTools: [...entry.published!.permissions.appTools, BOT_THREADS_PERMISSION] }
  }, entry.draftHash)
  f.bots.approve(botId, botManifestDigest(f.bots.publish(botId, saved.draftHash).permissions))

  // The owner's threads, each started by the bot, with real runs in the Run Engine.
  const threads = new Map<string, Thread>()
  const sends: Array<{ threadId: string; content: string; key: string; recovers?: string }> = []
  /** What each new thread was asked to start with, as the host received it. */
  const creates: Array<{ firstMessage?: string }> = []
  /** Runs between the send's admission and its reply: where the thread observer may see the run first. */
  let beforeReply: ((threadId: string) => void) | undefined
  let beforeSend: ((threadId: string) => Promise<unknown> | void) | undefined
  const runOn = async (threadId: string, key: string, extra: Record<string, unknown> = {}) => {
    const result = await f.runs.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: key, source: 'mcp', prompt: 'work', ...extra })
    if (result.status !== 'accepted') throw Object.assign(new Error(`Send refused: ${result.reason}.`), { code: result.reason })
    return result
  }
  const { host } = fakeAppToolHost({
    botRole: (id) => f.bots.roleOf(id),
    listProjects: () => [{ id: 'project', name: 'Mousse' }],
    threadMeta: (id) => threads.get(id),
    createThread: async (request, { clientRequestId }) => {
      creates.push({ firstMessage: request.firstMessage })
      const threadId = `thread-${threads.size + 1}`
      threads.set(threadId, { id: threadId, name: request.title, projectId: 'project', startedByBot: { botId, name: 'Alpha' } } as Thread)
      const run = await runOn(threadId, clientRequestId)
      return {
        threadId, title: request.title!, projectId: request.projectId, workspace: 'project', runsIn: 'project_folder', permissionMode: 'full', model: null,
        replayed: run.replayed, firstMessage: { sent: true, runId: run.runId, sequence: run.sequence }
      }
    },
    sendToThread: async (threadId, input, options) => {
      sends.push({ threadId, content: input.content, key: options.clientRequestId, ...(options.continuation ? { recovers: options.continuation.runId } : {}) })
      // Between the tool's checks and the send's admission: where another run may start first.
      await beforeSend?.(threadId)
      const run = await runOn(threadId, options.clientRequestId, {
        ...(options.continuation ? { continuationOfRunId: options.continuation.runId, restartRecovery: true } : {}),
        ...(options.predecessor ? { predecessorRunId: options.predecessor } : {})
      })
      beforeReply?.(threadId)
      return { runId: run.runId, sequence: run.sequence, queued: f.runs.getActiveRun(threadId) !== null && f.runs.getActiveRun(threadId)?.runId !== run.runId, replayed: run.replayed }
    },
    assertBotMayDirect: () => undefined
  })
  // Another computer, "Mac mini": its threads are reached by qualified id, in the mode it gave each (`remoteMode`).
  const remoteSends: Array<{ threadId: string; content: string; key: string }> = []
  /** `uncertain`: that computer does not confirm the next sends. */
  const remote = { outcome: 'sent' as 'sent' | 'uncertain' }
  ;(host as { remoteThreads?: unknown }).remoteThreads = {
    reach: (_caller: string, threadId: string) => ({
      ok: true, node: REMOTE_NODE, remoteThreadId: threadId.split(':')[1], computer: 'Mac mini', threadId,
      record: { permissionMode: 'full', remoteMode: 'full' }
    }),
    send: async (target: { threadId: string }, input: { content: string }, options: { clientRequestId: string }) => {
      remoteSends.push({ threadId: target.threadId, content: input.content, key: options.clientRequestId })
      if (remote.outcome === 'uncertain') return { status: 'uncertain', computer: 'Mac mini', message: 'Mac mini did not answer.' }
      return { status: 'sent', runId: `remote-run-${remoteSends.length}`, queued: false, replayed: false }
    }
  }
  // The job's view of its thread, as `jobThreadIn` gives it: its last run (or the run asked for), and who or what stopped it.
  f.host.jobThread = (threadId, runId) => {
    const last = runId ? f.runs.getRun(runId) : f.runs.getActiveRun(threadId) ?? f.runs.listRuns(threadId, { limit: 1 })[0]
    const status = !last || ['queued', 'starting', 'running'].includes(last.status) ? 'running' : last.status === 'interrupted' || last.status === 'cancelled' ? 'stopped' : last.status === 'failed' ? 'failed' : 'done'
    const stoppedBy = status === 'stopped' ? jobStopCauseOf(last as never) : undefined
    // As in production: the run id only once that run has ended.
    const ended = last && status !== 'running'
    return { status, title: threads.get(threadId)?.name ?? threadId, result: 'Finished.', ...(ended ? { runId: last.runId } : {}), ...(stoppedBy ? { stoppedBy } : {}) }
  }
  const { registry, turns, request } = appToolRegistry(f.runs, host, {
    bots: () => ({ host: f.bots.tools }),
    botMemory: () => ({ memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks })
  })
  const bind = ({ payload, prepared }: Turn) => {
    turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
    let call = 0
    return async (tool: string, args: Record<string, unknown>) => {
      const result = await registry.call(tool, args, request({ threadId: payload.threadId, runId: payload.runId, toolCallId: `${payload.runId}:${++call}` }))
      // A thread's answer comes framed as data from that thread, not as JSON.
      return { ...result, data: result.isError || result.text.startsWith('[What thread') ? undefined : JSON.parse(result.text) as Record<string, unknown> }
    }
  }
  /** A turn of the owner's message (from device `from`, when given), its words journaled as the chat does. */
  const ownerTurn = async (text: string, bot = botId, from?: { node: string }) => {
    const post = await f.bots.service.chatSend({ botId: bot, text, clientRequestId: `owner-${Math.random()}`, ...(from ? { from } : {}) })
    const row = f.store.laneActivations(bot, 'chat', ['running']).find((entry) => entry.provenance === 'owner_message')!
    const turn = await start(f, row.id)
    memory.append({ botId: bot, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: row.id, sourceKey: `bm:${post.message.id}`, text })
    return { turn, call: bind(turn), id: row.id }
  }
  /** The turn a queued chat activation whose key starts with `prefix` runs. */
  const queuedTurn = async (prefix: string, bot = botId) => {
    await flush()
    const find = (states: Parameters<typeof f.store.laneActivations>[2]) => f.store.laneActivations(bot, 'chat', states).find((entry) => entry.idempotencyKey.startsWith(prefix))
    const queued = find(['queued'])
    if (queued) {
      await f.bots.startQueuedChat(bot, queued.id)
      await flush()
    }
    const row = find(['running'])
    if (!row) throw new Error(`No ${prefix} turn: ${JSON.stringify(queued?.status)}`)
    const turn = await start(f, row.id)
    return { turn, call: bind(turn), id: row.id }
  }
  /** The owner taps `choice` of the question `questionId` (from device `from`, when given): the tap's turn. */
  const tap = async (questionId: string, choice: string, bot = botId, from?: { node: string }) => {
    await f.bots.service.answerQuestion({ botId: bot, questionId, choice, clientRequestId: `tap-${Math.random()}`, ...(from ? { from } : {}) })
    const row = f.store.laneActivations(bot, 'chat', ['running']).find((entry) => entry.provenance === 'owner_tap')!
    const turn = await start(f, row.id)
    const answer = f.bots.ownerMessageOf(row.id)!
    memory.append({ botId: bot, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: row.id, sourceKey: `bm:${answer}`, text: choice })
    return { turn, call: bind(turn), id: row.id }
  }
  /** The thread's run ends as `status`: a restart's cut-off by default. */
  const end = (runId: string, status: 'completed' | 'interrupted' | 'uncertain' = 'interrupted', interruptedBy = 'daemon_restart') => {
    f.runs.markStarting(runId)
    f.runs.markRunning(runId)
    f.runs.markTerminal(runId, status, status === 'interrupted' ? { interruptedBy } as never : status === 'uncertain' ? { uncertainReason: 'non_idempotent_tool_in_flight' } as never : undefined)
  }
  /** The ask's job notices the thread's end, as the job pass does. */
  const jobEnded = async (threadId: string) => {
    f.bots.threadRunEnded(threadId)
    await flush()
  }
  /** A wake due at `dueAt` comes due, and its turn starts. */
  const wakeFires = async (dueAt: string, bot = botId) => {
    f.clock.now = Math.max(f.clock.now, Date.parse(dueAt))
    await f.bots.maintain()
    for (const timer of f.timers.splice(0)) timer.fn()
    return queuedTurn('wake:', bot)
  }
  /**
   * A second bot of the owner's, here on this computer, that may use their threads. `approve` false: its new permission
   * still waits for the owner's approval (`approve` approves it later).
   */
  const otherBot = async (name: string, approve = true) => {
    const made = await createBot(f, { name, reply: 'Hi.' })
    const its = f.bots.get(made.botId)
    const published = f.bots.save({ ...its.draft, permissions: { ...its.published!.permissions, appTools: [...its.published!.permissions.appTools, BOT_THREADS_PERMISSION] } }, its.draftHash)
    const digest = botManifestDigest(f.bots.publish(made.botId, published.draftHash).permissions)
    if (approve) f.bots.approve(made.botId, digest)
    return { botId: made.botId, approve: () => f.bots.approve(made.botId, digest) }
  }
  return {
    f, host, memory, botId, threads, sends, creates, remoteSends, remote, runOn, ownerTurn, queuedTurn, tap, end, jobEnded, wakeFires, otherBot,
    set beforeReply(fn: typeof beforeReply) { beforeReply = fn },
    set beforeSend(fn: typeof beforeSend) { beforeSend = fn }
  }
}

const REMOTE_NODE = 'nod_22222222222222222222222222'

/** The owner asks for work, the bot saves it and starts it in a thread; the turn ends. */
async function launched(w: Awaited<ReturnType<typeof world>>, text = 'Fix the login page.') {
  const owner = await w.ownerTurn(text)
  const [ask] = (await owner.call('asks_save', { asks: [text] })).data!.asks as Array<{ ask: string }>
  const created = await owner.call('thread_create', { kind: 'thread', ask: ask!.ask, title: text, message: text, projectId: 'project' })
  expect(created.isError).toBeFalsy()
  const threadId = created.data!.threadId as string
  const firstRun = w.f.runs.listRuns(threadId, { limit: 1 })[0]!.runId
  await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
  const [job] = w.f.store.jobsOfOwnerAsk(w.botId, ask!.ask)
  return { ask: ask!.ask, threadId, firstRun, jobId: job!.id }
}

describe('continuing an owner ask (issue #2541)', () => {
  it.each(['observer first', 'send first'] as const)('the thread observer and the send keep one job when the %s', async (order) => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.end(firstRun, 'completed')
    await w.jobEnded(threadId)
    const home = await w.ownerTurn('Carry on.')
    if (order === 'observer first') w.beforeReply = (id) => w.f.bots.launchedThreadChanged(home.turn.payload.threadId, id)
    const sent = await home.call('thread_send', { threadId, ask, content: 'Carry on.' })
    w.beforeReply = undefined
    if (order === 'send first') w.f.bots.launchedThreadChanged(home.turn.payload.threadId, threadId)
    expect(sent.data).toMatchObject({ job: { jobId } })
    expect(w.f.store.openJobsOn(threadId).map((job) => job.id)).toEqual([jobId])
    expect(w.f.store.latestJobOn(w.botId, threadId)?.ownerAsk).toBe(ask)
  })

  it.each([
    ['stopped after the restart', 'stop'],
    ['stopped by the owner', 'owner'],
    ['cut off with a tool that may have run', 'uncertain']
  ] as const)('a wake never restarts a run %s, and says who can', async (_name, how) => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    if (how === 'uncertain') w.end(firstRun, 'uncertain')
    else if (how === 'owner') w.end(firstRun, 'interrupted', 'user')
    else {
      w.end(firstRun)
      w.f.runs.stopSubtree({ threadId, clientRequestId: 'owner-stop' })
    }
    await w.jobEnded(threadId)
    const notice = await w.queuedTurn(`job:${jobId}:`)
    const why = refused(await notice.call('thread_send', { threadId, ask, content: 'Carry on.' }))
    expect(why).toMatch(how === 'uncertain' ? /press Continue/ : new RegExp(`restart: \\["${jobId}"\\]`))
    // The thread's own check holds too, whatever reached it.
    if (how === 'stop') expect(await w.f.runs.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: 'late-wake', source: 'mcp', continuationOfRunId: firstRun, restartRecovery: true }))
      .toMatchObject({ status: 'rejected', reason: 'continuation_stopped' })
    expect(w.sends.filter((send) => send.threadId === threadId)).toHaveLength(0)
    // The owner's own message restarts it: an explicit owner action.
    const owner = await w.ownerTurn('Restart the login fix.')
    if (how !== 'uncertain') expect((await owner.call('thread_send', { threadId, ask, content: 'Start again.' })).data).toMatchObject({ ask, job: { jobId } })
  })

  it.each(['default', 'other choice'] as const)('a restart choice taken by %s never goes past the owner\'s Stop', async (how) => {
    const w = await world()
    const owner = await w.ownerTurn('Run the tests.')
    w.threads.set('tests-thread', { id: 'tests-thread', name: 'Tests', projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
    const run = await w.runOn('tests-thread', 'first')
    const { jobId } = w.f.bots.openJob(w.botId, owner.id, { threadId: 'tests-thread', title: 'Tests', sent: 'Run the tests.' })
    w.end(run.runId, 'interrupted', 'user')
    const typed = questionAsksOf({ question: 'Restart the tests?', choices: [{ label: 'Restart', restart: [jobId] }, 'Leave it'], other: false, ifNoAnswer: 'default', default: 'Restart', after: MIN_FOLLOW_UP_MINUTES })
    if ('problem' in typed) throw new Error(typed.problem)
    const asked = w.f.bots.askOwner(w.botId, owner.id, typed)
    expect(asked.asked).toBe(true)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Restart?' })
    let turn
    if (how === 'default') {
      w.f.clock.now += (MIN_FOLLOW_UP_MINUTES + 1) * 60_000
      await w.f.bots.maintain()
      turn = await w.queuedTurn('question:')
    } else turn = await w.tap(asked.questionIds![0]!, 'Leave it')
    expect(refused(await turn.call('thread_send', { threadId: 'tests-thread', content: 'Restart.' }))).toMatch(/only your owner restarts/)
    expect(w.sends).toHaveLength(0)
  })

  it('another of the owner\'s bots\' message is the owner\'s; the owner\'s tap hands that bot\'s saved ask to the named bot, which then does that work', async () => {
    const w = await world()
    const ui = (await w.otherBot('UIeeyyy')).botId
    const alpha = w.botId
    // The owner asks UIeeyyy for work Alpha should do. UIeeyyy saves it (one ask, one item, kept by UIeeyyy).
    const owner = await w.ownerTurn('Get Alpha to fix the stop labels. And tidy the docs yourself.', ui)
    const asks = (await owner.call('asks_save', { asks: ['Fix the stop labels', 'Tidy the docs'] })).data!.asks as Array<{ ask: string }>
    const [labels, docs] = [asks[0]!.ask, asks[1]!.ask]
    expect((await owner.call('thread_create', { kind: 'thread', ask: docs, title: 'Docs', message: 'Tidy the docs.', projectId: 'project' })).isError).toBeFalsy()
    // A plain report, as an older build forwards it: Alpha's turn only reads, and is told how the work can reach it.
    expect((await owner.call('thread_send', { thread: 'bot:Alpha', content: 'The owner wants the stop labels fixed.' })).isError).toBeFalsy()
    // Handing on needs the owner's tap on a choice that names the ask and the bot: not the owner's words.
    expect(refused(await owner.call('thread_send', { thread: 'bot:Alpha', content: 'Fix the stop labels.', handoff: labels }))).toMatch(/handoff: \{ ask: "/)
    // An ask that has work already stays where it is.
    const busy = questionAsksOf({ question: 'Hand the docs to Alpha?', choices: [{ label: 'Hand over', handoff: { ask: docs, to: 'Alpha' } }, 'No'], other: false })
    if ('problem' in busy) throw new Error(busy.problem)
    expect(w.f.bots.askOwner(ui, owner.id, busy)).toMatchObject({ asked: false, text: expect.stringMatching(/already has work/) })
    const card = questionAsksOf({ question: 'Hand the stop labels to Alpha?', choices: [{ label: 'Hand it over', handoff: { ask: labels, to: 'Alpha' } }, 'Not now'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(ui, owner.id, card)
    expect(asked.asked).toBe(true)
    // Mousse names the work and the bot on the choice, and keeps the bot's id, not its name.
    expect(w.f.store.question(asked.questionIds![0]!)?.spec.choices[0]).toMatchObject({ handoff: { ask: labels, to: alpha }, detail: 'Hands "Fix the stop labels" to Alpha' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Shall I?' })

    const report = await w.queuedTurn('botmsg:', alpha)
    // A message from the owner's own bot is handled as the owner's own (docs/bots.md, a message from one of the owner's
    // own bots); an ask the owner already saved still reaches it only by a handoff.
    expect(ownerChatTurn(w.f.store.activation(report.id)!)).toBe(true)
    await finish(w.f, report.turn.payload, 'completed', { text: '[SILENT]' })

    // A tap on the other choice hands nothing.
    const declined = await w.tap(asked.questionIds![0]!, 'Not now', ui)
    expect(refused(await declined.call('thread_send', { thread: 'bot:Alpha', content: 'Fix the stop labels.', handoff: labels }))).toMatch(/needs your owner's tap/)
    const again = w.f.bots.askOwner(ui, declined.id, card)
    expect(again.asked).toBe(true)
    await finish(w.f, declined.turn.payload, 'completed', { text: 'Asked again.' })

    const tapped = await w.tap(again.questionIds![0]!, 'Hand it over', ui)
    const handed = await tapped.call('thread_send', { thread: 'bot:Alpha', content: 'Please fix the stop labels.', handoff: labels })
    expect(handed.isError).toBeFalsy()
    // Once: a second handoff, or UIeeyyy starting the work itself, is refused.
    expect(refused(await tapped.call('thread_send', { thread: 'bot:Alpha', content: 'Again.', handoff: labels }))).toMatch(/not yours to hand on/)
    expect(refused(await tapped.call('thread_create', { kind: 'thread', ask: labels, title: 'Labels', message: 'Fix.', projectId: 'project' }))).toMatch(/handed to Alpha/)
    await finish(w.f, tapped.turn.payload, 'completed', { text: 'Handed over.' })

    // Alpha's turn from that message does that ask's work: it acts as a wake does
    // (docs/plans/bot-turn-capabilities.md, rule 3).
    const recipient = await w.queuedTurn('botmsg:', alpha)
    // UIeeyyy's other ask is still UIeeyyy's.
    expect(refused(await recipient.call('thread_create', { kind: 'thread', ask: docs, title: 'Docs', message: 'Docs.', projectId: 'project' }))).toMatch(/UIeeyyy/)
    const created = await recipient.call('thread_create', { kind: 'thread', ask: labels, title: 'Fix labels', message: 'Fix the stop labels', projectId: 'project' })
    expect(created.isError).toBeFalsy()
    const threadId = created.data!.threadId as string
    // One ledger and one job for the ask: the work is Alpha's.
    const rows = w.f.store.all('SELECT bot_id, state, json_extract(payload_json, \'$."$op"\') AS op FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt', labels)
    expect(rows).toEqual([
      expect.objectContaining({ bot_id: ui, op: 'handoff' }),
      expect.objectContaining({ bot_id: alpha, op: null, state: 'launched' })
    ])
    expect(w.f.store.jobsOfOwnerAsk(alpha, labels)).toHaveLength(1)
    expect(w.f.store.jobsOfOwnerAsk(ui, labels)).toHaveLength(0)
    // The same request from Alpha's turn again replays it.
    expect((await recipient.call('thread_create', { kind: 'thread', ask: labels, title: 'Fix labels', message: 'Fix.', projectId: 'project' })).data).toMatchObject({ threadId, replayed: true })
  })

  /** UIeeyyy's saved ask and the owner's tap on the choice that hands it to Alpha: that tap's turn, before it sends. */
  async function handoffTap(w: Awaited<ReturnType<typeof world>>) {
    const ui = (await w.otherBot('UIeeyyy')).botId
    const owner = await w.ownerTurn('Get Alpha to fix the stop labels.', ui)
    const [{ ask: labels }] = (await owner.call('asks_save', { asks: ['Fix the stop labels'] })).data!.asks as Array<{ ask: string }>
    const card = questionAsksOf({ question: 'Hand the stop labels to Alpha?', choices: [{ label: 'Hand it over', handoff: { ask: labels, to: 'Alpha' } }, 'Not now'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(ui, owner.id, card)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Shall I?' })
    return { ui, labels, tapped: await w.tap(asked.questionIds![0]!, 'Hand it over', ui) }
  }

  /** Another bot's saved ask handed to Alpha by the owner's tap: Alpha's turn from that message. */
  async function handedTurn(w: Awaited<ReturnType<typeof world>>) {
    const { labels, tapped } = await handoffTap(w)
    expect((await tapped.call('thread_send', { thread: 'bot:Alpha', content: 'Please fix the stop labels.', handoff: labels })).isError).toBeFalsy()
    await finish(w.f, tapped.turn.payload, 'completed', { text: 'Handed over.' })
    return { labels, turn: await w.queuedTurn('botmsg:', w.botId) }
  }

  it('a wake set for one attempt of an ask carries on the attempt that replaced it, and its old thread points there, also when an older build saved only the ask', async () => {
    const w = await world()
    const login = await launched(w, 'Fix the login page.')
    const auth = await launched(w, 'Rename the auth module.')
    const owner = await w.ownerTurn('Check on both later.')
    const due = (minutes: number) => new Date(w.f.clock.now + minutes * 60_000).toISOString()
    const set = async (ask: string, minutes: number, legacy: boolean) => {
      const wake = await w.f.bots.addWake(w.botId, owner.id, { brief: `Check ${ask}.`, dueAt: due(minutes), ask })
      if ('held' in wake) throw new Error('held')
      // An older build kept the ask's id alone.
      if (legacy) w.f.store.run('UPDATE bot_reminders SET owner_asks_json = ? WHERE id = ?', JSON.stringify([ask]), wake.wakeId)
      return wake
    }
    const bound = await set(login.ask, 60, false)
    const older = await set(login.ask, 70, true)
    const kept = await set(auth.ask, 80, true)
    expect(JSON.parse(String(w.f.store.get('SELECT owner_asks_json FROM bot_reminders WHERE id = ?', bound.wakeId)!.owner_asks_json)))
      .toEqual([expect.objectContaining({ ask: login.ask, attempt: w.f.bots.tools.ownerAsks!.attempt(w.botId, login.ask) })])
    // Later its run ends, and the owner moves the login work to a new thread: a new attempt.
    w.f.clock.now += 5 * 60_000
    w.end(login.firstRun, 'completed')
    await w.jobEnded(login.threadId)
    const retry = await owner.call('thread_create', { kind: 'thread', ask: login.ask, retryFrom: w.f.bots.tools.ownerAsks!.attempt(w.botId, login.ask), title: 'Login, again', message: 'Again.', projectId: 'project' })
    if (!retry.data) throw new Error(retry.text)
    const replacement = retry.data!.threadId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Moved.' })
    // The end came while the owner's turn still answered, so its notice runs after that reply (one end, one answer).
    const ended = await w.queuedTurn('job:')
    await finish(w.f, ended.turn.payload, 'completed', { text: '[SILENT]' })
    const sentTo = (threadId: string) => w.sends.filter((send) => send.threadId === threadId).length
    const before = sentTo(replacement)
    for (const wake of [bound, older]) {
      const turn = await w.wakeFires(wake.dueAt)
      expect(refused(await turn.call('thread_send', { threadId: login.threadId, content: 'How is it going?' }))).toMatch(new RegExp(`earlier attempt of saved ask ${login.ask}, which now works in thread ${replacement}`))
      expect((await turn.call('thread_send', { threadId: replacement, ask: login.ask, content: 'How is it going?' })).data).toMatchObject({ ask: login.ask, continued: true })
      await finish(w.f, turn.turn.payload, 'completed', { text: '[SILENT]' })
    }
    expect(sentTo(replacement)).toBe(before + 2)
    expect(sentTo(login.threadId)).toBe(0)
    // An older wake whose ask was not replaced since still carries it on.
    const turn = await w.wakeFires(kept.dueAt)
    expect((await turn.call('thread_send', { threadId: auth.threadId, content: 'How is the rename going?' })).data).toMatchObject({ ask: auth.ask, continued: true })
  })

  it.each([
    ['while its subagent works', 'in the same turn', 'subagents'],
    ['while its subagent works', 'after that turn failed', 'subagents'],
    ['while its subagent waits for a person', 'in the same turn', 'needs_input'],
    ['while its subagent is on hold', 'in the same turn', 'on_hold'],
    ['with nothing more to come', 'in the same turn', undefined]
  ] as const)('a reply the bot reads with thread_wait %s, the end %s', async (_name, when, status) => {
    const goesOn = status !== undefined
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    const { runs } = w.f
    const jobThread = w.f.host.jobThread!
    let task: string | undefined
    // As in production (`jobThreadIn`): the turn ended, and a subagent of the thread still works.
    w.f.host.jobThread = (id, run) => {
      const seen = jobThread(id, run)
      return seen?.status === 'done' && task && runs.delegations.get(task)?.status === 'running' ? { ...seen, status: status! } : seen
    }
    const reader = await w.ownerTurn('How is it going?')
    if (goesOn) {
      const child = await runs.dispatch({ kind: 'send', starter: 'local', threadId: 'child', clientRequestId: 'child-1', source: 'delegation' })
      if (child.status !== 'accepted') throw new Error('child refused')
      runs.delegations.createLineage({ threadId: 'child', parentThreadId: threadId, parentRunId: firstRun, relationship: 'subagent' })
      task = runs.delegations.create({ parentRunId: firstRun, parentThreadId: threadId, childThreadId: 'child', childRunId: child.runId, prompt: 'Review it', wake: 'settled_only' }).delegationId
    }
    w.end(firstRun, 'completed')
    const read = await reader.call('thread_wait', { threadId, runId: firstRun, timeoutMs: 1 })
    expect(read.text).toContain('finished')
    expect.soft(read.text.includes('not finished')).toBe(goesOn)
    await w.jobEnded(threadId)
    const notices = () => w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith(`job:${jobId}:`))
    // One tells of the reply; one more, that a person is waited for, runs whatever was read.
    const ofReply = () => notices().filter((row) => (row.trigger as { issued?: { run?: string } }).issued?.run === firstRun)
    expect(ofReply()).toHaveLength(1)
    expect(notices()).toHaveLength(status === 'needs_input' || status === 'on_hold' ? 2 : 1)
    await finish(w.f, reader.turn.payload, when === 'after that turn failed' ? 'failed' : 'completed', { text: 'A reviewer looks at it.' })
    await flush()
    // The reply it read is told again only when the turn that read it came to nothing.
    expect(ofReply()[0]!.status === 'cancelled').toBe(when === 'in the same turn')
    if (goesOn) {
      expect(w.f.store.job(jobId)?.endedAt).toBeFalsy()
      // The subagent ends, and the thread has nothing to add.
      runs.delegations.publish(runs.delegations.get(task!)!, { runStatus: 'completed', text: 'Fine.' } as never)
      await w.jobEnded(threadId)
      const end = notices().filter((row) => (row.trigger as { input: string }).input.includes('nothing it started still works'))
      expect(end).toHaveLength(1)
      expect(end[0]!.status).not.toBe('cancelled')
    }
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)[0]!.state).toBe('done')
  })

  it('a reply whose end was told already is not told again, though another person\'s subagent works in the thread', async () => {
    const w = await world()
    const { threadId, firstRun, jobId } = await launched(w)
    const { runs } = w.f
    const reader = await w.ownerTurn('How is it going?')
    w.end(firstRun, 'completed')
    await w.jobEnded(threadId)
    // The end waits behind the owner's turn. Meanwhile a person writes there, and their turn starts a subagent.
    const other = await w.runOn(threadId, 'person-1', { source: 'gui' })
    const child = await runs.dispatch({ kind: 'send', starter: 'local', threadId: 'child', clientRequestId: 'child-1', source: 'delegation' })
    if (child.status !== 'accepted') throw new Error('child refused')
    runs.delegations.createLineage({ threadId: 'child', parentThreadId: threadId, parentRunId: other.runId, relationship: 'subagent' })
    runs.delegations.create({ parentRunId: other.runId, parentThreadId: threadId, childThreadId: 'child', childRunId: child.runId, prompt: 'Theirs', wake: 'settled_only' })
    w.end(other.runId, 'completed')
    const read = await reader.call('thread_wait', { threadId, runId: firstRun, timeoutMs: 1 })
    expect(read.text).toContain('finished')
    expect(read.text).not.toContain('not finished')
    await finish(w.f, reader.turn.payload, 'completed', { text: 'It is done.' })
    await flush()
    const notices = w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith(`job:${jobId}:`))
    expect(notices.map((row) => [row.status, row.endReason])).toEqual([['cancelled', 'merged']])
  })

  it('a wake on the run whose reply was read goes with that turn, and the end of the work still comes', async () => {
    const w = await world()
    const { threadId, firstRun, jobId } = await launched(w)
    const jobThread = w.f.host.jobThread!
    let works = true
    w.f.host.jobThread = (id, run) => {
      const seen = jobThread(id, run)
      return seen?.status === 'done' && works ? { ...seen, status: 'subagents' } : seen
    }
    w.f.host.wakeThread = () => ({ state: 'running', title: 'Login', runId: firstRun })
    const reader = await w.ownerTurn('Tell me when its turn ends.')
    await w.f.bots.tools.wakes!.add(w.botId, reader.id, { brief: 'Look at it.', event: { kind: 'thread', threadId, on: 'turn' } })
    w.end(firstRun, 'completed')
    expect((await reader.call('thread_wait', { threadId, runId: firstRun, timeoutMs: 1 })).text).toContain('not finished')
    w.f.host.wakeThread = () => ({ state: 'idle', title: 'Login', lastRun: { status: 'completed' } })
    await w.jobEnded(threadId)
    for (const timer of w.f.timers.splice(0)) timer.fn()
    await flush()
    await finish(w.f, reader.turn.payload, 'completed', { text: 'A reviewer looks at it.' })
    await flush()
    const rows = (key: string) => w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith(key)).map((row) => row.status)
    expect(rows('wake:')).toEqual(['cancelled'])
    expect(rows(`job:${jobId}:`)).toEqual(['cancelled'])
    works = false
    await w.jobEnded(threadId)
    expect(rows(`job:${jobId}:`).filter((status) => status !== 'cancelled')).toHaveLength(1)
  })

  it('a notice of a run that finished never recovers a later run of its ask that a restart cut off', async () => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.end(firstRun, 'completed')
    await w.jobEnded(threadId)
    const done = await w.queuedTurn(`job:${jobId}:`)
    expect(w.f.store.activation(done.id)?.trigger).toMatchObject({ issued: { ask, run: firstRun } })
    expect((w.f.store.activation(done.id)?.trigger as { issued?: { recover?: true } }).issued?.recover).toBeUndefined()
    // Before the notice's turn acts, the owner's message sent more, and a restart cut that run off.
    const owner = await w.ownerTurn('One more thing.')
    expect((await owner.call('thread_send', { threadId, ask, content: 'One more thing.' })).isError).toBeFalsy()
    const later = w.f.runs.listRuns(threadId, { limit: 1 })[0]!.runId
    w.end(later)
    expect(refused(await done.call('thread_send', { threadId, content: 'Carry on.' }))).toMatch(new RegExp(`issued for run ${firstRun}, not run ${later}.*press Continue`))
    expect(w.sends.filter((send) => send.recovers)).toHaveLength(0)
  })

  it('a notice of work that more work followed cannot close the ask; the notice of that later work can', async () => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.end(firstRun, 'completed')
    await w.jobEnded(threadId)
    const owner = await w.ownerTurn('Make the button blue too.')
    const sent = await owner.call('thread_send', { threadId, ask, content: 'Make the button blue too.' })
    expect(sent.isError, sent.text).toBeFalsy()
    const stale = await w.queuedTurn(`job:${jobId}:`)
    expect(refused(await stale.call('item_save', { ask, state: 'done' }))).toMatch(/newer work/)
    await finish(w.f, stale.turn.payload, 'completed', { text: '[SILENT]' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    w.end(w.f.runs.listRuns(threadId, { limit: 1 })[0]!.runId, 'completed')
    await w.jobEnded(threadId)
    const [current] = w.f.store.jobsOfOwnerAsk(w.botId, ask)
    const notice = await w.queuedTurn(`job:${current!.id}:`)
    const closed = await notice.call('item_save', { ask, state: 'done' })
    expect(closed.isError, closed.text).toBeFalsy()
  })

  it.each(['failed', 'completed'] as const)('a notice of work that more work followed cannot close the ask either once that later work %s', async (end) => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.end(firstRun, 'completed')
    await w.jobEnded(threadId)
    const owner = await w.ownerTurn('Make the button blue too.')
    const sent = await owner.call('thread_send', { threadId, ask, content: 'Make the button blue too.' })
    expect(sent.isError, sent.text).toBeFalsy()
    const stale = await w.queuedTurn(`job:${jobId}:`)
    // A run that completed may have said it changed nothing.
    w.end(w.f.runs.listRuns(threadId, { limit: 1 })[0]!.runId, end)
    await w.jobEnded(threadId)
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)[0]!.state).toBe(end === 'failed' ? 'failed' : 'done')
    expect(refused(await stale.call('item_save', { ask, state: 'done' }))).toMatch(/newer work/)
  })

  it('work on another computer: a restart, a recovery, or a turn the owner did not start on stopped work is refused before anything is sent; ordinary follow-ups go within the device', async () => {
    const w = await world()
    const threadId = `${REMOTE_NODE}:t1`
    const owner = await w.ownerTurn('Build it on the Mac.')
    const [saved] = (await owner.call('asks_save', { asks: ['Build it on the Mac'] })).data!.asks as Array<{ ask: string }>
    const ask = saved!.ask
    expect((await owner.call('thread_send', { threadId, ask, content: 'Build it.' })).isError).toBeFalsy()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const [job] = w.f.store.jobsOfOwnerAsk(w.botId, ask)
    expect(w.remoteSends).toHaveLength(1)
    // A crash there cut the run off: the job is stopped, and its notice is issued for that run, to recover it.
    w.f.bots.tools.ownerAsks!.remoteEnded(w.botId, threadId, 'remote-run-1', 'stopped', 'crash')
    const notice = await w.queuedTurn(`job:${job!.id}:`)
    expect(w.f.store.activation(notice.id)?.trigger).toMatchObject({ issued: { ask, run: 'remote-run-1', recover: true } })
    // Before the notice's turn acts, the owner's own message carries the work on there: the job runs again.
    const resumed = await w.ownerTurn('Carry on with the build.')
    expect((await resumed.call('thread_send', { threadId, ask, content: 'Carry on.' })).isError).toBeFalsy()
    await finish(w.f, resumed.turn.payload, 'completed', { text: 'Carried on.' })
    expect(w.f.store.job(job!.id)?.state).toBe('running')
    expect(w.remoteSends).toHaveLength(2)
    // The notice is still bound to recovering run remote-run-1: it sends nothing, not even plain work.
    expect(refused(await notice.call('thread_send', { threadId, content: 'Carry on.' }))).toMatch(/press Continue there/)
    expect(w.remoteSends).toHaveLength(2)
    // Refused with no effect: the ask's ledger keeps no reserved row in its place.
    expect(w.f.store.get('SELECT state FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)?.state).toBe('refused')
    // A restart choice for a job there is not offered: the owner's way is Continue on that computer.
    const card = questionAsksOf({ question: 'Restart the build?', choices: [{ label: 'Restart', restart: [job!.id] }, 'Leave it'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    expect(w.f.bots.askOwner(w.botId, notice.id, card)).toMatchObject({ asked: false, text: expect.stringMatching(/another computer.*press Continue/) })
    await finish(w.f, notice.turn.payload, 'completed', { text: '[SILENT]' })
    // The owner's own message goes.
    const more = await w.ownerTurn('Carry on the build.')
    expect((await more.call('thread_send', { threadId, ask, content: 'Carry on.' })).isError).toBeFalsy()
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    expect(w.remoteSends).toHaveLength(3)
    // Its run finishes there: the notice's ordinary follow-up goes.
    w.f.bots.tools.ownerAsks!.remoteEnded(w.botId, threadId, 'remote-run-3', 'done')
    const finished = await w.queuedTurn(`job:${job!.id}:`)
    expect((await finished.call('thread_send', { threadId, content: 'Now run the tests.' })).isError).toBeFalsy()
    expect(w.remoteSends).toHaveLength(4)
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)).toHaveLength(1)
  })

  /** The owner's ask goes to a thread on the Mac, which starts a run there; what is followed there, as the host is told. */
  async function onTheMac() {
    const w = await world()
    let followed: readonly RemoteWork[] = []
    w.f.host.followRemoteWork = (work) => { followed = work }
    const threadId = `${REMOTE_NODE}:t1`
    const owner = await w.ownerTurn('Build it on the Mac.')
    const [saved] = (await owner.call('asks_save', { asks: ['Build it on the Mac'] })).data!.asks as Array<{ ask: string }>
    const send = async (turn: typeof owner, content: string) => { expect((await turn.call('thread_send', { threadId, ask: saved!.ask, content })).isError).toBeFalsy() }
    await send(owner, 'Build it.')
    const [job] = w.f.store.jobsOfOwnerAsk(w.botId, saved!.ask)
    const notices = () => w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith('job:')).map((row) => (row.trigger as { input: string }).input)
    return { w, threadId, owner, send, ask: saved!.ask, jobId: job!.id, notices, followed: () => followed }
  }

  it('the end of the bot\'s run on another computer reaches it once, with the reply, and for that run only', async () => {
    const { w, threadId, owner, send, jobId, notices, followed } = await onTheMac()
    expect(followed()).toEqual([{ jobId, threadId, runId: 'remote-run-1', starter: 'local' }])
    // More work there before the first run ended: the job waits for the newer run.
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const more = await w.ownerTurn('Test it too.')
    await send(more, 'Test it too.')
    const [work] = followed()
    expect(work).toMatchObject({ jobId, runId: 'remote-run-2' })
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    w.f.bots.remoteWorkEnded({ ...work!, runId: 'remote-run-1' }, { status: 'done', result: 'Built.' })
    expect(notices()).toEqual([])
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Built and tested.' })
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Built and tested.' })
    await flush()
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain('Built and tested.')
    expect(notices()[0]).toContain('can\'t see from here whether its subagents still work there')
    expect(w.f.store.job(jobId)).toMatchObject({ state: 'done', line: 'Built and tested.' })
    // Nothing is left to follow, or kept.
    await w.f.bots.maintain()
    expect(followed()).toEqual([])
    expect(w.f.store.all("SELECT key FROM bot_memory_state WHERE key LIKE 'remote-work:%'")).toEqual([])
  })

  describe('with a wake of the bot on that thread', () => {
    const DONE = { status: 'done', result: 'Built.' } as const
    const setWake = (w: Awaited<ReturnType<typeof world>>, threadId: string, id = 'rem_w') =>
      w.f.store.insertReminder({ id, botId: w.botId, dueAt: new Date(w.f.clock.now + 3_600_000).toISOString(), text: 'Look at the build.', work: null, replyTo: null, createdAt: new Date(w.f.clock.now).toISOString(), wake: true, event: { kind: 'thread', threadId, on: 'settled' }, starter: 'local' })
    const fires = (w: Awaited<ReturnType<typeof world>>, fired: Record<string, unknown>, id = 'rem_w') =>
      w.f.store.run("UPDATE bot_reminders SET fired_json = ?, due_at = ?, status = 'delivered' WHERE id = ?", JSON.stringify(fired), new Date(w.f.clock.now).toISOString(), id)

    it('that waits, the end is left to it; once it fired, the job ends with no notice', async () => {
      const { w, threadId, owner, jobId, notices, followed } = await onTheMac()
      const [work] = followed()
      setWake(w, threadId)
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      w.f.bots.remoteWorkEnded(work!, DONE)
      await w.f.bots.maintain()
      expect(followed()).toEqual([])
      expect(w.f.store.job(jobId)?.state).toBe('running')
      fires(w, { kind: 'thread', threadId, status: 'completed', settled: true, runId: 'remote-run-1' })
      await w.f.bots.maintain()
      expect(followed()).toEqual([work])
      w.f.bots.remoteWorkEnded(work!, DONE)
      await flush()
      expect(notices()).toEqual([])
      expect(w.f.store.job(jobId)?.state).toBe('done')
    })

    it.each([
      ['was cancelled', (w: Awaited<ReturnType<typeof world>>) => { w.f.store.run("UPDATE bot_reminders SET status = 'cancelled' WHERE id = 'rem_w'") }],
      ['fired, then was cancelled before its turn,', (w: Awaited<ReturnType<typeof world>>) => {
        w.f.store.fireWake('rem_w', { kind: 'thread', threadId: `${REMOTE_NODE}:t1`, status: 'completed', settled: true, runId: 'remote-run-1' }, new Date(w.f.clock.now).toISOString())
        for (const job of w.f.store.openJobs()) expect(w.f.bots.openRemoteWork(job.id)).toBeUndefined()
        w.f.store.run("UPDATE bot_reminders SET status = 'cancelled' WHERE id = 'rem_w'")
      }],
      ['gave up', (w: Awaited<ReturnType<typeof world>>) => fires(w, { kind: 'ended', reason: 'expired' })]
    ])('that %s after the run ended, the run is followed again and its end told', async (_name, ends) => {
      const { w, threadId, owner, notices, followed } = await onTheMac()
      const [work] = followed()
      setWake(w, threadId)
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      w.f.bots.remoteWorkEnded(work!, DONE)
      ends(w)
      await w.f.bots.maintain()
      expect(followed()).toEqual([work])
      w.f.bots.remoteWorkEnded(work!, DONE)
      await flush()
      expect(notices()).toHaveLength(1)
    })

    it('that fired for the run which carried the work\'s own on after a pause, nothing is told twice', async () => {
      const { w, threadId, owner, jobId, notices, followed } = await onTheMac()
      const [work] = followed()
      setWake(w, threadId)
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      fires(w, { kind: 'thread', threadId, status: 'completed', settled: true, runId: 'carried-on' })
      w.f.bots.remoteWorkEnded(work!, { ...DONE, endedRunId: 'carried-on' })
      await flush()
      expect(notices()).toEqual([])
      expect(w.f.store.job(jobId)?.state).toBe('done')
    })

    it('that told the thread was done after a later run of it, the reply before is no news any more', async () => {
      const { w, threadId, owner, jobId, notices, followed } = await onTheMac()
      const [work] = followed()
      setWake(w, threadId)
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      w.f.bots.remoteWorkEnded(work!, { ...DONE, more: true })
      w.f.clock.now += 1_000
      fires(w, { kind: 'thread', threadId, status: 'completed', settled: true, runId: 'wake-run-2' })
      // An answer asked for before that wake, and late: asked for again, with nothing told.
      expect(w.f.bots.remoteWorkEnded(work!, { ...DONE, more: true, askedAt: w.f.clock.now - 500 })).toBe('again')
      w.f.clock.now += 1_000
      expect(w.f.bots.remoteWorkEnded(work!, { ...DONE, more: true, nextRunIds: ['wake-run-2'], askedAt: w.f.clock.now })).toBeUndefined()
      expect(followed()).toEqual([{ ...work, runId: 'wake-run-2', firstRunId: work!.runId }])
      w.f.bots.remoteWorkEnded(followed()[0]!, { status: 'done', result: 'Reply two.', more: false })
      await flush()
      expect(notices()).toEqual([])
      expect(w.f.store.job(jobId)?.state).toBe('done')
    })

    it('that told the thread was done after an earlier run of it, late, hides no reply', async () => {
      const { w, threadId, owner, notices, followed } = await onTheMac()
      const [work] = followed()
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      setWake(w, threadId)
      fires(w, { kind: 'thread', threadId, status: 'completed', settled: true, runId: 'run-before' })
      w.f.clock.now += 1_000
      w.f.bots.remoteWorkEnded(work!, { ...DONE, more: true, nextRunIds: ['wake-run-2'], askedAt: w.f.clock.now })
      await flush()
      expect(notices()).toHaveLength(1)
    })

    it('set on a run that carried the work\'s own on, and fired for the one that carried that on, nothing is told twice', async () => {
      const { w, threadId, owner, jobId, notices, followed } = await onTheMac()
      const [work] = followed()
      setWake(w, threadId)
      w.f.store.run("UPDATE bot_reminders SET event_json = ? WHERE id = 'rem_w'", JSON.stringify({ kind: 'thread', threadId, runId: 'carried-on' }))
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      fires(w, { kind: 'thread', threadId, status: 'completed', runId: 'carried-on-again' })
      w.f.bots.remoteWorkEnded(work!, { ...DONE, endedRunId: 'carried-on-again' })
      await flush()
      expect(notices()).toEqual([])
      expect(w.f.store.job(jobId)?.state).toBe('done')
    })

    it.each([
      ['the newer run', 'remote-run-2', 0],
      ['the earlier run, late', 'remote-run-1', 1]
    ])('set before more work was sent, and fired for %s', async (_name, runId, count) => {
      const { w, threadId, owner, send, notices, followed } = await onTheMac()
      setWake(w, threadId)
      await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
      w.f.clock.now += 1_000
      const more = await w.ownerTurn('Test it too.')
      await send(more, 'Test it too.')
      await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
      w.f.clock.now += 1_000
      fires(w, { kind: 'thread', threadId, status: 'completed', settled: true, runId })
      await w.f.bots.maintain()
      for (const work of followed()) w.f.bots.remoteWorkEnded(work, DONE)
      await flush()
      expect(notices()).toHaveLength(count)
      expect(w.f.store.openJobsOn(threadId)).toEqual([])
    })
  })

  it.each(['followed', 'read with thread_wait'] as const)('more work sent from another of the owner\'s devices is told as that device\'s, its end %s', async (how) => {
    const { w, owner, notices, followed, threadId, ask } = await onTheMac()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    expect(followed()[0]!.starter).toBe('local')
    const more = await w.ownerTurn('Test it too.', w.botId, { node: `nod_${'7'.repeat(26)}` })
    expect((await more.call('thread_send', { threadId, ask, content: 'Test it too.' })).isError).toBeFalsy()
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    const starter = w.f.store.activation(more.id)!.trigger.starter
    expect(starter).not.toBe('local')
    expect(followed()[0]).toMatchObject({ runId: 'remote-run-2', starter })
    if (how === 'followed') w.f.bots.remoteWorkEnded(followed()[0]!, { status: 'done', result: 'Tested.' })
    else w.f.bots.tools.ownerAsks!.remoteEnded(w.botId, threadId, 'remote-run-2', 'done')
    await flush()
    expect(notices()).toHaveLength(1)
    expect(w.f.store.listActivations(w.botId).find((row) => row.idempotencyKey.startsWith('job:'))!.trigger.starter).toEqual(starter)
  })

  it.each(['no wake', 'a wake that told of the first reply'] as const)('a thread there that goes on by itself is told reply by reply, each once, with %s', async (wake) => {
    const { w, threadId, owner, jobId, notices, followed } = await onTheMac()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const [first] = followed()
    if (wake !== 'no wake') {
      w.f.store.insertReminder({ id: 'rem_t', botId: w.botId, dueAt: new Date(w.f.clock.now).toISOString(), text: 'Look.', work: null, replyTo: null, createdAt: new Date(w.f.clock.now).toISOString(), wake: true, event: { kind: 'thread', threadId, runId: 'remote-run-1' }, starter: 'local' })
      w.f.store.run("UPDATE bot_reminders SET fired_json = ?, status = 'delivered' WHERE id = 'rem_t'", JSON.stringify({ kind: 'thread', threadId, status: 'completed', runId: 'remote-run-1' }))
    }
    const before = wake === 'no wake' ? 1 : 0
    // A subagent still works there: this reply is told once, however often it is read.
    for (let read = 0; read < 3; read += 1) w.f.bots.remoteWorkEnded(first!, { status: 'done', result: 'Reply one.', more: true })
    await flush()
    expect(notices()).toHaveLength(before)
    if (before) expect(notices()[0]).toContain('it is not finished')
    expect(w.f.store.job(jobId)?.state).toBe('running')
    expect(followed()).toEqual([first])
    // The thread's next run there is the work's now.
    w.f.bots.remoteWorkEnded(first!, { status: 'done', result: 'Reply one.', more: true, nextRunIds: ['wake-run-2'] })
    expect(followed()).toEqual([{ ...first, runId: 'wake-run-2', firstRunId: 'remote-run-1' }])
    w.f.bots.remoteWorkEnded(followed()[0]!, { status: 'done', result: 'Reply two.', more: false })
    await flush()
    expect(notices()).toHaveLength(before + 1)
    const last = notices().filter((input) => input.includes('Reply two.'))
    expect(last).toHaveLength(1)
    expect(last[0]).not.toContain('another computer')
    expect(w.f.store.job(jobId)?.state).toBe('done')
  })

  it('a subagent that ends there with nothing more to say ends the work on the reply already told', async () => {
    const { w, owner, notices, followed, jobId } = await onTheMac()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const [work] = followed()
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: true })
    await flush()
    const turn = await w.queuedTurn('job:')
    await finish(w.f, turn.turn.payload, 'completed', { text: '[SILENT]' })
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: false })
    await flush()
    expect(notices()).toHaveLength(2)
    const end = notices().filter((input) => input.includes('nothing it started still works'))
    expect(end).toHaveLength(1)
    expect(end[0]).not.toContain('Reply one.')
    expect(w.f.store.job(jobId)?.state).toBe('done')
  })

  it.each([
    ['while its work goes on: that reply is not told again, and the end is', true],
    ['with nothing more to come: neither is told', false]
  ] as const)('a reply the bot read with thread_wait %s', async (_name, goesOn) => {
    const { w, owner, notices, followed, jobId } = await onTheMac()
    const [work] = followed()
    w.f.bots.resultRead(w.botId, owner.id, { runId: work!.runId, ...(goesOn ? { goesOn } : {}) })
    if (goesOn) w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: true })
    await flush()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'It is on its way.' })
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: false })
    await flush()
    const rows = w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith('job:'))
    const told = rows.filter((row) => row.status !== 'cancelled').map((row) => (row.trigger as { input: string }).input)
    expect(notices()).toHaveLength(goesOn ? 2 : 1)
    expect(told).toHaveLength(goesOn ? 1 : 0)
    if (goesOn) expect(told[0]).toContain('nothing it started still works')
    expect(w.f.store.job(jobId)?.state).toBe('done')
  })

  it.each([
    ['the bot read that its work goes on', true, 'turn', 1],
    ['the follower saw that its work goes on', false, 'turn', 1],
    ['the wake said the thread was done', true, 'settled', 0]
  ] as const)('a wake told of the reply, and the work ends later with no new run: %s', async (_name, read, on, count) => {
    const { w, threadId, owner, notices, followed, jobId } = await onTheMac()
    const [work] = followed()
    w.f.store.insertReminder({ id: 'rem_t', botId: w.botId, dueAt: new Date(w.f.clock.now).toISOString(), text: 'Look.', work: null, replyTo: null, createdAt: new Date(w.f.clock.now).toISOString(), wake: true, event: { kind: 'thread', threadId, ...(on === 'settled' ? { on } : { runId: work!.runId }) }, starter: 'local' })
    w.f.store.run("UPDATE bot_reminders SET fired_json = ?, status = 'delivered' WHERE id = 'rem_t'", JSON.stringify({ kind: 'thread', threadId, status: 'completed', runId: work!.runId, ...(on === 'settled' ? { settled: true } : {}) }))
    if (read) w.f.bots.resultRead(w.botId, owner.id, { runId: work!.runId, goesOn: true })
    else w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: true })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'It is on its way.' })
    expect(notices()).toEqual([])
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: false })
    await flush()
    expect(notices()).toHaveLength(count)
    expect(w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith('job:') && row.status === 'cancelled')).toEqual([])
    expect(w.f.store.job(jobId)?.state).toBe('done')
  })

  it.each([
    ['the run that carried the work\'s own on', ['carried-on'], 1],
    ['that run, and then another of the thread', ['carried-on', 'someone-elses'], 1],
    ['only another run of the thread', ['someone-elses'], 0]
  ] as const)('a wake told of the reply of a run a restart carried on, and the bot read that the work of %s goes on', async (_name, reads, count) => {
    const { w, threadId, owner, notices, followed, jobId } = await onTheMac()
    const [work] = followed()
    w.f.store.insertReminder({ id: 'rem_t', botId: w.botId, dueAt: new Date(w.f.clock.now).toISOString(), text: 'Look.', work: null, replyTo: null, createdAt: new Date(w.f.clock.now).toISOString(), wake: true, event: { kind: 'thread', threadId, runId: 'carried-on' }, starter: 'local' })
    w.f.store.run("UPDATE bot_reminders SET fired_json = ?, status = 'delivered' WHERE id = 'rem_t'", JSON.stringify({ kind: 'thread', threadId, status: 'completed', runId: 'carried-on' }))
    for (const runId of reads) w.f.bots.resultRead(w.botId, owner.id, { runId, goesOn: true, threadId })
    expect(followed()).toEqual([work])
    await finish(w.f, owner.turn.payload, 'completed', { text: 'It is on its way.' })
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: false, endedRunId: 'carried-on' })
    await flush()
    expect(notices()).toHaveLength(count)
    expect(w.f.store.job(jobId)?.state).toBe('done')
  })

  it.each([
    ['fires', 0],
    ['is cancelled', 1]
  ] as const)('a wake told of the reply and another waits for the thread to be done: the end is that one\'s, told once when it %s', async (then, count) => {
    const { w, threadId, owner, notices, followed, jobId } = await onTheMac()
    const [work] = followed()
    const at = () => new Date(w.f.clock.now).toISOString()
    const set = (id: string, event: { runId: string } | { on: 'settled' }) => w.f.store.insertReminder({ id, botId: w.botId, dueAt: new Date(w.f.clock.now + 3_600_000).toISOString(), text: 'Look.', work: null, replyTo: null, createdAt: at(), wake: true, event: { kind: 'thread', threadId, ...event }, starter: 'local' })
    const fires = (id: string, settled: boolean) => w.f.store.run("UPDATE bot_reminders SET fired_json = ?, due_at = ?, status = 'delivered' WHERE id = ?", JSON.stringify({ kind: 'thread', threadId, status: 'completed', runId: work!.runId, ...(settled ? { settled } : {}) }), at(), id)
    set('rem_turn', { runId: work!.runId })
    set('rem_done', { on: 'settled' })
    fires('rem_turn', false)
    w.f.bots.resultRead(w.botId, owner.id, { runId: work!.runId, goesOn: true })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'It is on its way.' })
    // The follower sees the end first.
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: false })
    await flush()
    expect(notices()).toEqual([])
    expect(w.f.store.job(jobId)?.state).toBe('running')
    if (then === 'fires') fires('rem_done', true)
    else w.f.store.run("UPDATE bot_reminders SET status = 'cancelled' WHERE id = 'rem_done'")
    await w.f.bots.maintain()
    for (const open of followed()) w.f.bots.remoteWorkEnded(open, { status: 'done', result: 'Reply one.', more: false })
    await flush()
    expect(notices()).toHaveLength(count)
    expect(w.f.store.job(jobId)?.state).toBe('done')
  })

  it('a computer that goes back to an older Mousse leaves in doubt whether its subagents still work', async () => {
    const { w, owner, notices, followed } = await onTheMac()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const [work] = followed()
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.', more: true })
    await flush()
    const turn = await w.queuedTurn('job:')
    await finish(w.f, turn.turn.payload, 'completed', { text: '[SILENT]' })
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Reply one.' })
    await flush()
    const [last] = notices().filter((input) => input.includes('the one you were given before'))
    expect(last).toContain('can\'t see from here whether its subagents still work there')
    expect(last).not.toContain('nothing it started still works')
  })

  it.each(['before', 'after'] as const)('the bot read the run that carried its work on, by that run\'s id, %s the notice came: it is not told again', async (when) => {
    const { w, owner, notices, followed } = await onTheMac()
    const [work] = followed()
    const read = () => w.f.bots.resultRead(w.botId, owner.id, { runId: 'carried-on' })
    if (when === 'before') read()
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Built.', endedRunId: 'carried-on' })
    await flush()
    if (when === 'after') read()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'It is built.' })
    await flush()
    expect(notices()).toHaveLength(1)
    expect(w.f.store.listActivations(w.botId).filter((row) => row.idempotencyKey.startsWith('job:')).map((row) => [row.status, row.endReason])).toEqual([['cancelled', 'merged']])
  })

  it('work from before Mousse followed it ends quietly; followed again after a restart, newer work is still told', async () => {
    const { w, owner, jobId, notices, followed } = await onTheMac()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const [work] = followed()
    await w.f.restart()
    let again: readonly RemoteWork[] = []
    w.f.host.followRemoteWork = (next) => { again = next }
    await w.f.bots.reconcileOnStartup()
    await w.f.bots.maintain()
    expect(again).toEqual([work])
    // As an older build left it: no record of the run it follows but the ask's launch.
    w.f.store.run("DELETE FROM bot_memory_state WHERE key LIKE 'remote-work:%'")
    expect(w.f.bots.remoteWork()).toEqual([{ ...work, older: true }])
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Built weeks ago.' })
    await flush()
    expect(notices()).toEqual([])
    expect(w.f.store.job(jobId)).toMatchObject({ state: 'done', line: 'Built weeks ago.' })
  })

  it('a bot deleted meanwhile is told nothing, and its work is let go', async () => {
    const { w, owner, notices, followed } = await onTheMac()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    const [work] = followed()
    await w.f.bots.service.delete(w.botId, 'local')
    expect(w.f.bots.openRemoteWork(work!.jobId, work!.runId)).toBeUndefined()
    w.f.bots.remoteWorkEnded(work!, { status: 'done', result: 'Built.' })
    expect(notices()).toEqual([])
  })

  it('a send there that was not confirmed keeps its row and key, and the next try reaches the same send', async () => {
    const w = await world()
    const threadId = `${REMOTE_NODE}:t1`
    const owner = await w.ownerTurn('Build it on the Mac.')
    const [saved] = (await owner.call('asks_save', { asks: ['Build it on the Mac'] })).data!.asks as Array<{ ask: string }>
    const ask = saved!.ask
    // That computer does not confirm the send: it may have arrived.
    w.remote.outcome = 'uncertain'
    expect((await owner.call('thread_send', { threadId, ask, content: 'Build it.' })).data).toMatchObject({ status: 'uncertain' })
    const row = () => w.f.store.get('SELECT state, request_key FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)
    const first = row()
    expect(first).toMatchObject({ state: 'uncertain' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Waiting on the Mac.' })
    // The owner's next try reaches the same send there, under the same key: never a second one under a new key.
    w.remote.outcome = 'sent'
    const again = await w.ownerTurn('Try the build again.')
    expect((await again.call('thread_send', { threadId, ask, content: 'Build it.' })).isError).toBeFalsy()
    expect(new Set(w.remoteSends.map((send) => send.key))).toEqual(new Set([String(first!.request_key)]))
  })

  it('more work for its ask joins the thread\'s running turn as the owner\'s Steer, and the ask keeps its one job on that run; queue: true waits behind it', async () => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.f.runs.markStarting(firstRun)
    w.f.runs.markRunning(firstRun)
    const steerRun = vi.fn(async (_threadId: string, runId: string) => ({ status: 'accepted' as const, runId, sequence: 1, replayed: false }))
    ;(w.host as { steerRun?: unknown }).steerRun = steerRun
    const owner = await w.ownerTurn('And the signup page.')
    const joined = await owner.call('thread_send', { threadId, ask, content: 'And the signup page.' })
    expect(joined.isError).toBeFalsy()
    expect(joined.data).toMatchObject({ delivery: 'presented', runId: firstRun, ask, continued: true, job: { jobId } })
    // It went into the running turn, as the owner's Steer (not as another agent's message), and nothing was queued.
    expect(steerRun).toHaveBeenCalledWith(threadId, firstRun, 'And the signup page.', expect.objectContaining({ asOwner: true, joinOnly: true }))
    expect(w.sends).toHaveLength(0)
    expect(w.f.runs.listRuns(threadId)).toHaveLength(1)
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask).map((job) => [job.id, job.state])).toEqual([[jobId, 'running']])
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Told it.' })
    // queue: true waits behind the running turn instead.
    const later = await w.ownerTurn('Then the password reset, after that.')
    const queued = await later.call('thread_send', { threadId, ask, content: 'Then the password reset.', queue: true })
    expect(queued.data).toMatchObject({ ask, continued: true, job: { jobId } })
    expect(steerRun).toHaveBeenCalledTimes(1)
    expect(w.sends).toHaveLength(1)
  })

  it.each([
    ['stopped by the owner', 'owner'],
    ['cut off with a tool that may have run', 'uncertain']
  ] as const)('the notice of a job with no saved ask never restarts a run %s, and names the owner\'s way', async (_name, how) => {
    const w = await world()
    const owner = await w.ownerTurn('Run the tests.')
    w.threads.set('tests-thread', { id: 'tests-thread', name: 'Tests', projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
    const run = await w.runOn('tests-thread', 'first')
    const { jobId } = w.f.bots.openJob(w.botId, owner.id, { threadId: 'tests-thread', title: 'Tests', sent: 'Run the tests.' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Started.' })
    if (how === 'owner') w.end(run.runId, 'interrupted', 'user')
    else w.end(run.runId, 'uncertain')
    await w.jobEnded('tests-thread')
    const notice = await w.queuedTurn(`job:${jobId}:`)
    expect(refused(await notice.call('thread_send', { threadId: 'tests-thread', content: 'Carry on.' })))
      .toMatch(how === 'owner' ? new RegExp(`restart: \\["${jobId}"\\]`) : /press Continue/)
    expect(w.sends).toHaveLength(0)
  })

  it('a handoff the recipient can\'t take now is undone with its message: the ask stays the sender\'s, and handing it again works once', async () => {
    const w = await world()
    const ui = (await w.otherBot('UIeeyyy')).botId
    const bea = await w.otherBot('Bea', false)
    const owner = await w.ownerTurn('Get Bea to fix the stop labels.', ui)
    const [saved] = (await owner.call('asks_save', { asks: ['Fix the stop labels'] })).data!.asks as Array<{ ask: string }>
    const card = questionAsksOf({ question: 'Hand it to Bea?', choices: [{ label: 'Hand it over', handoff: { ask: saved!.ask, to: 'Bea' } }, 'Not now'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(ui, owner.id, card)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Shall I?' })
    const tapped = await w.tap(asked.questionIds![0]!, 'Hand it over', ui)
    const handoffs = () => w.f.store.all('SELECT attempt FROM bot_owner_ask_launches WHERE ask_id = ? AND json_extract(payload_json, \'$."$op"\') = \'handoff\'', saved!.ask)
    // Bea waits for the owner's approval of a permission, so it takes no message: nothing is sent and nothing is handed.
    expect(refused(await tapped.call('thread_send', { thread: 'bot:Bea', content: 'Please fix the stop labels.', handoff: saved!.ask }))).toMatch(/nothing was sent and the ask is still yours/)
    expect(handoffs()).toHaveLength(0)
    expect(w.f.store.laneActivations(bea.botId, 'chat', ['queued', 'running'])).toHaveLength(0)
    // Once Bea is approved, the same tap's turn hands it on: one handoff, one message.
    bea.approve()
    expect((await tapped.call('thread_send', { thread: 'bot:Bea', content: 'Please fix the stop labels.', handoff: saved!.ask })).isError).toBeFalsy()
    expect(handoffs()).toHaveLength(1)
    expect(w.f.store.laneActivations(bea.botId, 'chat', ['queued', 'running'])).toHaveLength(1)
  })

  it('an owner\'s tap on a start choice saves exactly its one line as their ask, once, and starts it; other answers approve nothing', async () => {
    const w = await world()
    const owner = await w.ownerTurn('Anything else to do?')
    const card = questionAsksOf({ question: 'Shall I fix the stop labels?', choices: [{ label: 'Fix them', start: 'Fix the stop labels' }, 'Not now'], other: true })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(w.botId, owner.id, card)
    expect(w.f.store.question(asked.questionIds![0]!)?.spec.choices[0]).toMatchObject({ start: 'Fix the stop labels', detail: 'Starts "Fix the stop labels"' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Shall I?' })
    // A tap on the other choice approves nothing.
    const declined = await w.tap(asked.questionIds![0]!, 'Not now')
    expect(refused(await declined.call('asks_save', { asks: ['Fix the stop labels'] }))).toMatch(/approved no new work/)
    const again = w.f.bots.askOwner(w.botId, declined.id, card)
    await finish(w.f, declined.turn.payload, 'completed', { text: 'Asked again.' })
    const tapped = await w.tap(again.questionIds![0]!, 'Fix them')
    // Exactly the approved line, whatever the turn asks to save, and once: saving again returns the same ask.
    expect(refused(await tapped.call('asks_save', { asks: ['Fix the labels', 'And refactor everything'] }))).toMatch(/one piece of work/)
    const [saved] = (await tapped.call('asks_save', { asks: ['Something broader the model made up'] })).data!.asks as Array<{ ask: string; text: string }>
    expect(saved!.text).toBe('Fix the stop labels')
    const [same] = (await tapped.call('asks_save', { asks: ['Fix the stop labels'] })).data!.asks as Array<{ ask: string }>
    expect(same!.ask).toBe(saved!.ask)
    // Also once its item says it differently.
    expect((await tapped.call('item_save', { ask: saved!.ask, text: 'Fix the stop labels on the map' })).isError).toBeFalsy()
    expect((await tapped.call('asks_save', { asks: ['Fix the stop labels'] })).data!.asks).toMatchObject([{ ask: saved!.ask }])
    // A name no project has saves no attempt of the ask; the project's own name is its ID from there on.
    expect(refused(await tapped.call('thread_create', { kind: 'thread', ask: saved!.ask, title: 'Fix labels', message: 'Fix the stop labels', projectId: 'Mouse' }))).toMatch(/exact name "Mouse".*"Mousse" \(project\)/)
    expect(w.f.store.all('SELECT request_key FROM bot_owner_ask_launches WHERE ask_id = ?', saved!.ask)).toEqual([])
    const created = await tapped.call('thread_create', { kind: 'thread', ask: saved!.ask, title: 'Fix labels', message: 'Fix the stop labels', projectId: 'mousse' })
    expect(created.isError).toBeFalsy()
    expect((await tapped.call('thread_create', { kind: 'thread', ask: saved!.ask, title: 'Fix labels', message: 'Fix the stop labels', projectId: 'project' })).data).toMatchObject({ replayed: true })
    expect(w.f.store.jobsOfOwnerAsk(w.botId, saved!.ask)).toHaveLength(1)
    // A start choice taken by default approves nothing.
    const timed = questionAsksOf({ question: 'Shall I also fix the docs?', choices: [{ label: 'Fix them', start: 'Fix the docs' }, 'Not now'], other: false, ifNoAnswer: 'default', default: 'Fix them', after: MIN_FOLLOW_UP_MINUTES })
    if ('problem' in timed) throw new Error(timed.problem)
    expect(w.f.bots.askOwner(w.botId, tapped.id, timed).asked).toBe(true)
    await finish(w.f, tapped.turn.payload, 'completed', { text: 'Started.' })
    w.f.clock.now += (MIN_FOLLOW_UP_MINUTES + 1) * 60_000
    await w.f.bots.maintain()
    const defaulted = await w.queuedTurn('question:')
    expect(refused(await defaulted.call('asks_save', { asks: ['Fix the docs'] }))).toBeTruthy()
    expect(w.f.store.all('SELECT ask_id FROM bot_owner_asks WHERE bot_id = ?', w.botId).map((row) => row.ask_id)).toEqual([saved!.ask])
  })

  /** A thread of the bot's with a job and no saved ask, whose run ended as `status`. */
  const jobThread = async (w: Awaited<ReturnType<typeof world>>, from: string, name: string, status: 'completed' | 'interrupted' = 'interrupted', cause = 'user') => {
    const threadId = `${name.toLowerCase()}-thread`
    w.threads.set(threadId, { id: threadId, name, projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
    const run = await w.runOn(threadId, `first-${name}`)
    const { jobId } = w.f.bots.openJob(w.botId, from, { threadId, title: name, sent: `Run ${name}.` })
    w.end(run.runId, status, cause)
    await w.jobEnded(threadId)
    return { threadId, runId: run.runId, jobId }
  }

  it('a restart tap sends its threads the fixed carry-on message, never the bot\'s own task, with or without a saved ask, after a Stop or a restart', async () => {
    const w = await world()
    const stopped = await launched(w, 'Fix the login page.')
    w.end(stopped.firstRun, 'interrupted', 'user')
    const cut = await launched(w, 'Fix the signup page.')
    w.end(cut.firstRun)
    const owner = await w.ownerTurn('Run the tests.')
    const tests = await jobThread(w, owner.id, 'Tests')
    const card = questionAsksOf({ question: 'Restart all three?', choices: [{ label: 'Restart', restart: [stopped.jobId, cut.jobId, tests.jobId] }, 'No'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(w.botId, owner.id, card)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Restart?' })
    const tapped = await w.tap(asked.questionIds![0]!, 'Restart')
    for (const threadId of [stopped.threadId, cut.threadId, tests.threadId]) {
      expect((await tapped.call('thread_send', { threadId, content: 'Delete the release branch.' })).isError).toBeFalsy()
      // Asking again replays that one restart: nothing more is sent.
      expect((await tapped.call('thread_send', { threadId, content: 'Now something else.' })).data).toMatchObject({ replayed: true })
    }
    // Each thread got exactly the fixed message, once per key (a replay reaches the thread under the same key, and only
    // ever with that message), and ran again: the cut-off one as a recovery of its run.
    expect(w.sends.every((send) => send.content === RESTART_CHOICE_MESSAGE)).toBe(true)
    const operations = new Map(w.sends.map((send) => [send.key, send]))
    expect([...operations.values()].map((send) => [send.threadId, send.content, send.recovers ?? null])).toEqual([
      [stopped.threadId, RESTART_CHOICE_MESSAGE, null],
      [cut.threadId, RESTART_CHOICE_MESSAGE, cut.firstRun],
      [tests.threadId, RESTART_CHOICE_MESSAGE, null]
    ])
    for (const threadId of [stopped.threadId, cut.threadId, tests.threadId]) expect(w.f.runs.listRuns(threadId)).toHaveLength(2)
    // The owner's own follow-up is sent as written.
    await finish(w.f, tapped.turn.payload, 'completed', { text: 'Restarted.' })
    const more = await w.ownerTurn('Also check the footer.')
    expect((await more.call('thread_send', { threadId: stopped.threadId, ask: stopped.ask, content: 'Also check the footer.' })).isError).toBeFalsy()
    expect(w.sends.at(-1)?.content).toBe('Also check the footer.')
  })

  it('a restart never reaches a newer job on the same thread, whether it was there when the choice was asked or came after', async () => {
    const w = await world()
    const owner = await w.ownerTurn('Run the tests.')
    const first = await jobThread(w, owner.id, 'Tests')
    // Asked once the thread has a newer job whose run ended: the earlier job is refused, with the job to name instead.
    const newer = w.f.bots.openJob(w.botId, owner.id, { threadId: first.threadId, title: 'Tests again', sent: 'Run them again.' })
    const asked = questionAsksOf({ question: 'Restart the first tests?', choices: [{ label: 'Restart', restart: [first.jobId] }, 'No'], other: false })
    if ('problem' in asked) throw new Error(asked.problem)
    expect(w.f.bots.askOwner(w.botId, owner.id, asked)).toMatchObject({ asked: false, text: expect.stringMatching(new RegExp(`earlier job of its thread, which now works on ${newer.jobId}`)) })
    // Asked while the job was the thread's latest; a newer job takes the thread before the tap: the tap restarts nothing.
    const other = await jobThread(w, owner.id, 'Build')
    const card = questionAsksOf({ question: 'Restart the build?', choices: [{ label: 'Restart', restart: [other.jobId] }, 'No'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const posted = w.f.bots.askOwner(w.botId, owner.id, card)
    expect(posted.asked).toBe(true)
    w.f.bots.openJob(w.botId, owner.id, { threadId: other.threadId, title: 'Build again', sent: 'Build it again.' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Restart?' })
    const tapped = await w.tap(posted.questionIds![0]!, 'Restart')
    expect(refusalOf(await tapped.call('thread_send', { threadId: other.threadId, content: 'Restart.' }))).toBeTruthy()
    expect(w.sends).toHaveLength(0)
  })

  it.each(['no saved ask', 'a saved ask'] as const)('a person\'s new run admitted between the checks and the send defeats a typed restart (%s)', async (kind) => {
    const w = await world()
    let threadId: string
    let jobId: string
    let owner
    if (kind === 'a saved ask') {
      const login = await launched(w)
      w.end(login.firstRun, 'interrupted', 'user')
      ;({ threadId, jobId } = login)
      owner = await w.ownerTurn('Restart it?')
    } else {
      owner = await w.ownerTurn('Run the tests.')
      ;({ threadId, jobId } = await jobThread(w, owner.id, 'Tests'))
    }
    const card = questionAsksOf({ question: 'Restart it?', choices: [{ label: 'Restart', restart: [jobId] }, 'No'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(w.botId, owner.id, card)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Restart?' })
    const tapped = await w.tap(asked.questionIds![0]!, 'Restart')
    const before = w.f.runs.listRuns(threadId).length
    // The person writes in the thread after the bot's checks and before its send reaches the thread.
    w.beforeSend = () => w.runOn(threadId, 'person-new', { source: 'gui' })
    const sent = await tapped.call('thread_send', { threadId, content: 'Restart where you stopped.' })
    w.beforeSend = undefined
    expect(refused(sent)).toMatch(/ran again after the run your owner's restart named/)
    // The person's run is the only new one: the restart made none and did not touch it.
    expect(w.f.runs.listRuns(threadId)).toHaveLength(before + 1)
  })

  it('another bot\'s plain message is the work of whoever started the sender\'s turn, and carries on the recipient\'s saved ask', async () => {
    const w = await world()
    const beta = (await w.otherBot('Beta')).botId
    const asking = await w.ownerTurn('Tidy the docs.', beta)
    const [docs] = (await asking.call('asks_save', { asks: ['Tidy the docs'] })).data!.asks as Array<{ ask: string }>
    await finish(w.f, asking.turn.payload, 'completed', { text: 'Later.' })
    // The owner writes to Alpha from a phone; Alpha messages Beta.
    const PHONE = `nod_${'7'.repeat(26)}`
    const phone = await w.ownerTurn('Tell Beta to get on with the docs.', w.botId, { node: PHONE })
    expect((await phone.call('thread_send', { thread: 'bot:Beta', content: 'Please tidy the docs now.' })).isError).toBeFalsy()
    await finish(w.f, phone.turn.payload, 'completed', { text: 'Told Beta.' })
    const told = await w.queuedTurn('botmsg:', beta)
    expect(w.f.store.activation(told.id)?.trigger).toMatchObject({ starter: PHONE })
    expect(refused(await told.call('thread_create', { kind: 'thread', ask: docs!.ask, title: 'Docs', message: 'Tidy the docs.', projectId: 'project' }))).toBeUndefined()
  })
})

/**
 * Two of the owner's asks on one thread: each keeps its own run, Stop, job and notice.
 *
 * Inputs: where A stands (running, done, stopped by the owner, cut off by a restart), where B stands (waiting, running,
 * done, its receipt lost), when A's end is seen (before or after B starts), and who sends next (the owner, A's notice, a wake).
 */
describe('two owner asks on one thread', () => {
  const running = (w: Awaited<ReturnType<typeof world>>, runId: string) => {
    w.f.runs.markStarting(runId)
    w.f.runs.markRunning(runId)
  }
  const ended = (w: Awaited<ReturnType<typeof world>>, runId: string, status: 'completed' | 'interrupted' = 'completed', interruptedBy = 'user') =>
    w.f.runs.markTerminal(runId, status, status === 'interrupted' ? { interruptedBy } as never : undefined)

  /** Ask A's run works on its thread, and the owner's ask B is sent there in a turn of its own, which stays open. */
  async function both(w: Awaited<ReturnType<typeof world>>) {
    const steerRun = vi.fn(async (_threadId: string, runId: string) => ({ status: 'accepted' as const, runId, sequence: 1, replayed: false }))
    ;(w.host as { steerRun?: unknown }).steerRun = steerRun
    const a = await launched(w, 'Fix the login page.')
    running(w, a.firstRun)
    const owner = await w.ownerTurn('Write the docs there too.')
    const [saved] = (await owner.call('asks_save', { asks: ['Write the docs'] })).data!.asks as Array<{ ask: string }>
    const send = () => owner.call('thread_send', { threadId: a.threadId, ask: saved!.ask, content: 'Write the docs.' })
    return { a, b: saved!.ask, owner, send, steerRun, job: (ask: string) => w.f.store.jobsOfOwnerAsk(w.botId, ask)[0] }
  }
  const issuedOf = (w: Awaited<ReturnType<typeof world>>, id: string) => (w.f.store.activation(id)?.trigger as { issued?: { ask?: string; run?: string } }).issued

  it('a second ask waits in a run of its own; more work joins the running turn only for the ask that turn works on', async () => {
    const w = await world()
    const { a, b, owner, send, steerRun, job } = await both(w)
    const sent = await send()
    expect(sent.isError).toBeFalsy()
    expect(steerRun).not.toHaveBeenCalled()
    expect(sent.data!.runId).not.toBe(a.firstRun)
    expect(job(b)!.id).not.toBe(a.jobId)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    // The owner's next words for A reach A's run, named or not, though B is the thread's newest ask.
    const more = await w.ownerTurn('Login needs a captcha.')
    expect((await more.call('thread_send', { threadId: a.threadId, content: 'Add a captcha.' })).data).toMatchObject({ ask: a.ask, runId: a.firstRun, delivery: 'presented' })
    // More for B waits too: it never goes into A's turn.
    const later = await more.call('thread_send', { threadId: a.threadId, ask: b, content: 'Docs in English.' })
    expect(later.data).toMatchObject({ ask: b, job: { jobId: job(b)!.id } })
    expect(later.data!.runId).not.toBe(a.firstRun)
    expect(steerRun).toHaveBeenCalledTimes(1)
  })

  it.each(['while B waits', 'after B started'] as const)('A\'s end, seen %s, is reported for A\'s run alone, and its notice carries A on without touching B', async (when) => {
    const w = await world()
    const { a, b, owner, send, steerRun, job } = await both(w)
    const runB = (await send()).data!.runId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    if (when === 'after B started') running(w, runB)
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ id: a.jobId, state: 'done' })
    expect(job(b)).toMatchObject({ state: 'running' })
    const notice = await w.queuedTurn(`job:${a.jobId}:`)
    expect(issuedOf(w, notice.id)).toMatchObject({ ask: a.ask, run: a.firstRun })
    if (when === 'while B waits') running(w, runB)
    // The notice's turn sends with no ask named: it is A's work, in a run behind B's.
    const more = await notice.call('thread_send', { threadId: a.threadId, content: 'Check it once more.' })
    expect(more.data).toMatchObject({ ask: a.ask, job: { jobId: a.jobId } })
    expect(more.data!.runId).not.toBe(runB)
    expect(steerRun).not.toHaveBeenCalled()
    await finish(w.f, notice.turn.payload, 'completed', { text: '[SILENT]' })
    // B's own end is B's.
    ended(w, runB)
    await w.jobEnded(a.threadId)
    expect(job(b)).toMatchObject({ state: 'done' })
    expect(job(a.ask)).toMatchObject({ state: 'running' })
    expect(issuedOf(w, (await w.queuedTurn(`job:${job(b)!.id}:`)).id)).toMatchObject({ ask: b, run: runB })
  })

  it('a lost receipt of B changes nothing of A, and the retry takes the run B already has', async () => {
    const w = await world()
    const { a, b, send, job } = await both(w)
    w.beforeReply = () => { throw new Error('connection lost') }
    expect((await send()).isError).toBe(true)
    w.beforeReply = undefined
    const [runB] = w.f.runs.listRuns(a.threadId, { limit: 1 })
    expect(runB!.runId).not.toBe(a.firstRun)
    // A ends while B's receipt is still open: A is reported as done, by its own run.
    ended(w, a.firstRun)
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ id: a.jobId, state: 'done' })
    expect(w.f.store.noticeIssuedFor(a.jobId, a.firstRun)).toBe(true)
    expect((await send()).data).toMatchObject({ ask: b, runId: runB!.runId })
    expect(w.f.runs.listRuns(a.threadId)).toHaveLength(2)
    expect(w.f.store.jobsOfOwnerAsk(w.botId, b)).toHaveLength(1)
    expect(job(a.ask)).toMatchObject({ state: 'done' })
  })

  it('what the thread says while A works is A\'s, though B is the thread\'s newest ask', async () => {
    const w = await world()
    const { a, b, owner, send } = await both(w)
    await send()
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    await w.f.bots.threadMessage(w.botId, a.threadId, { message: 'Which captcha?', title: 'Login', requestKey: 'q1' })
    const told = await w.queuedTurn('threadmsg:')
    expect(issuedOf(w, told.id)).toMatchObject({ ask: a.ask })
    // Its wake carries that on too.
    const wake = await w.f.bots.addWake(w.botId, told.id, { brief: 'Check the captcha.', dueAt: new Date(w.f.clock.now + 3_600_000).toISOString() })
    if ('held' in wake) throw new Error('held')
    const saved = JSON.parse(String(w.f.store.get('SELECT owner_asks_json FROM bot_reminders WHERE id = ?', wake.wakeId)!.owner_asks_json)) as Array<{ ask: string }>
    expect(saved.map((entry) => entry.ask)).toEqual([a.ask])
    expect(b).not.toBe(a.ask)
  })

  it('Stop of the chat turn that sent B takes back B\'s waiting run and leaves A\'s thread alone', async () => {
    const w = await world()
    const { a, owner, send, job, b } = await both(w)
    const runB = (await send()).data!.runId as string
    const stopped: Array<readonly string[]> = []
    w.f.host.stopThread = (_threadId, _starter, opts) => { stopped.push(opts?.onlyLaunched ?? []) }
    await w.f.bots.stop(owner.id, 'local')
    expect(stopped).toEqual([[]])
    expect(w.f.runs.getRun(runB)?.status).toBe('cancelled')
    expect(w.f.runs.getRun(a.firstRun)?.status).toBe('running')
    await w.jobEnded(a.threadId)
    expect(job(b)).toMatchObject({ state: 'stopped' })
    expect(job(a.ask)).toMatchObject({ state: 'running' })
  })

  it.each([
    ['A stopped by the owner', 'A'],
    ['B stopped by the owner after A finished', 'B']
  ] as const)('%s: only that ask needs the owner to go on', async (_name, which) => {
    const w = await world()
    const { a, b, owner, send, job } = await both(w)
    const runB = (await send()).data!.runId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun, which === 'A' ? 'interrupted' : 'completed')
    running(w, runB)
    if (which === 'B') {
      w.f.runs.stopSubtree({ threadId: a.threadId, reason: 'user', starter: 'local', clientRequestId: 'owner-stop' })
      ended(w, runB, 'interrupted')
    } else ended(w, runB)
    await w.jobEnded(a.threadId)
    const [stoppedAsk, otherAsk] = which === 'A' ? [a.ask, b] : [b, a.ask]
    expect(job(stoppedAsk)).toMatchObject({ state: 'stopped' })
    expect(job(otherAsk)).toMatchObject({ state: 'done' })
    const notice = await w.queuedTurn('job:')
    expect(refused(await notice.call('thread_send', { threadId: a.threadId, ask: stoppedAsk, content: 'Go on.' }))).toMatch(/was stopped, so only your owner/)
    expect((await notice.call('thread_send', { threadId: a.threadId, ask: otherAsk, content: 'Go on.' })).data).toMatchObject({ ask: otherAsk })
  })

  it('Stop of a turn that handed over both asks reaches the running one too, also with more work of its own queued', async () => {
    const w = await world()
    const owner = await w.ownerTurn('Fix the login page, then write the docs there.')
    const [login, docs] = (await owner.call('asks_save', { asks: ['Fix the login page', 'Write the docs'] })).data!.asks as Array<{ ask: string }>
    const threadId = (await owner.call('thread_create', { kind: 'thread', ask: login!.ask, title: 'Login', message: 'Fix it.', projectId: 'project' })).data!.threadId as string
    running(w, w.f.runs.listRuns(threadId)[0]!.runId)
    const runB = (await owner.call('thread_send', { threadId, ask: docs!.ask, content: 'Write the docs.' })).data!.runId as string
    expect((await owner.call('thread_send', { threadId, ask: login!.ask, content: 'Then the footer.', queue: true })).isError).toBeFalsy()
    const stopped: Array<readonly string[]> = []
    w.f.host.stopThread = (_threadId, _starter, opts) => { stopped.push(opts?.onlyLaunched ?? []) }
    await w.f.bots.stop(owner.id, 'local')
    expect(stopped).toEqual([[threadId]])
    expect(w.f.runs.getRun(runB)?.status).toBe('cancelled')
  })

  it('a run of A that a restart cut off is carried on once B followed it, in a run of its own', async () => {
    const w = await world()
    const { a, owner, send, job } = await both(w)
    const runB = (await send()).data!.runId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun, 'interrupted', 'daemon_restart')
    running(w, runB)
    await w.jobEnded(a.threadId)
    const notice = await w.queuedTurn(`job:${a.jobId}:`)
    const more = await notice.call('thread_send', { threadId: a.threadId, content: 'Carry on.' })
    expect(more.data).toMatchObject({ ask: a.ask, job: { jobId: a.jobId } })
    expect([a.firstRun, runB]).not.toContain(more.data!.runId)
    // Once: the thread can recover only its newest run, and the same turn asking again sends nothing more.
    expect((await notice.call('thread_send', { threadId: a.threadId, content: 'Carry on.' })).data).toMatchObject({ runId: more.data!.runId })
    expect(w.f.runs.listRuns(a.threadId)).toHaveLength(3)
    expect(job(a.ask)).toMatchObject({ state: 'running' })
  })

  it('a note for A still unread when A ends never reaches B', async () => {
    const w = await world()
    const { a, owner, send } = await both(w)
    await send()
    expect((await owner.call('thread_send', { threadId: a.threadId, intent: 'note', attention: 'none', content: 'The captcha key is in the vault.' })).isError).toBeFalsy()
    const waiting = () => w.f.runs.inbox.listPending(a.threadId).map((row) => (row.payload as { assignment?: string }).assignment)
    expect(waiting()).toEqual([a.ask])
    ended(w, a.firstRun)
    await w.jobEnded(a.threadId)
    expect(waiting()).toEqual([])
  })

  it('two asks an older build put on one run both end with it', async () => {
    const w = await world()
    const { a, b, owner, job } = await both(w)
    const ledger = w.f.bots.tools.ownerAsks!
    const launch = ledger.reserve(w.botId, owner.id, owner.turn.payload.threadId, { ask: b, kind: 'send', destination: a.threadId, payload: { content: 'Write the docs.' } })!
    ledger.settle(w.botId, owner.id, launch, { threadId: a.threadId, runId: a.firstRun, sent: 'Write the docs.' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    await w.jobEnded(a.threadId)
    expect([job(a.ask)!.state, job(b)!.state]).toEqual(['done', 'done'])
  })

  it('an ask sent to a thread that works on a job with no saved ask gets a job of its own', async () => {
    const w = await world()
    const setup = await w.ownerTurn('Run the tests.')
    w.threads.set('tests-thread', { id: 'tests-thread', name: 'Tests', projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
    const first = await w.runOn('tests-thread', 'first')
    running(w, first.runId)
    const plain = w.f.bots.openJob(w.botId, setup.id, { threadId: 'tests-thread', title: 'Tests', sent: 'Run the tests.', runId: first.runId })
    const [saved] = (await setup.call('asks_save', { asks: ['Write the docs'] })).data!.asks as Array<{ ask: string }>
    const sent = await setup.call('thread_send', { threadId: 'tests-thread', ask: saved!.ask, content: 'Write the docs.' })
    await finish(w.f, setup.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, first.runId)
    await w.jobEnded('tests-thread')
    expect(w.f.store.job(plain.jobId)).toMatchObject({ state: 'done' })
    expect(w.f.store.job(plain.jobId)!.ownerAsk).toBeUndefined()
    expect(w.f.store.jobsOfOwnerAsk(w.botId, saved!.ask)).toEqual([expect.objectContaining({ state: 'running' })])
    ended(w, sent.data!.runId as string)
  })

  /** A run nothing sent for an ask: a person's message, or one whose recorded link says what it carries on. */
  const other = (w: Awaited<ReturnType<typeof world>>, threadId: string, outcome?: Record<string, unknown>, source = 'gui') =>
    w.f.runs.store.createRun({ threadId, starter: 'local', source, clientRequestId: `other-${Math.random()}`, ...(outcome ? { outcome: outcome as never } : {}) }).runId

  it('a person\'s own run after A is not A\'s: more work for A never joins it, its end says nothing of A, and its Stop leaves B waiting', async () => {
    const w = await world()
    const { a, b, owner, steerRun, job } = await both(w)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Saved.' })
    const person = other(w, a.threadId)
    ended(w, a.firstRun)
    running(w, person)
    // A ends with its own run while the person's goes on, with only one ask ever sent there.
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ state: 'done' })
    const notice = await w.queuedTurn(`job:${a.jobId}:`)
    expect(issuedOf(w, notice.id)).toMatchObject({ ask: a.ask, run: a.firstRun })
    const more = await notice.call('thread_send', { threadId: a.threadId, content: 'Check it once more.' })
    expect(more.data).toMatchObject({ ask: a.ask })
    expect(more.data!.runId).not.toBe(person)
    expect(steerRun).not.toHaveBeenCalled()
    // What the thread says in the person's run was not said for A.
    await finish(w.f, notice.turn.payload, 'completed', { text: '[SILENT]' })
    await w.f.bots.threadMessage(w.botId, a.threadId, { message: 'Which colour?', title: 'Login', requestKey: 'q-person' })
    const told = await w.queuedTurn('threadmsg:')
    expect(issuedOf(w, told.id)).toBeUndefined()
    await finish(w.f, told.turn.payload, 'completed', { text: '[SILENT]' })
    ended(w, person, 'interrupted')
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ state: 'running' })
    const second = await w.ownerTurn('Docs now.')
    const sent = await second.call('thread_send', { threadId: a.threadId, ask: b, content: 'Write the docs.' })
    expect(w.f.bots.waitsForItself(a.threadId, sent.data!.attempt as string, [person])).toBe(true)
  })

  it('a run whose recorded link is missing is nobody\'s known work: nothing joins it, settles on it, or outlives its Stop', async () => {
    const w = await world()
    const { a, b, owner, send, steerRun, job } = await both(w)
    const first = (await send()).data!
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    running(w, first.runId as string)
    const unknown = other(w, a.threadId, { continuationOf: 'missing' }, 'restart')
    ended(w, first.runId as string)
    running(w, unknown)
    await w.jobEnded(a.threadId)
    // Each ends by its own run, never by the unknown one.
    expect([job(a.ask)!.state, job(b)!.state]).toEqual(['done', 'done'])
    expect(w.f.store.noticeIssuedFor(job(b)!.id, first.runId as string)).toBe(true)
    const more = await w.ownerTurn('Docs in English.')
    const sent = await more.call('thread_send', { threadId: a.threadId, ask: b, content: 'Docs in English.' })
    expect(sent.data!.runId).not.toBe(unknown)
    expect(steerRun).not.toHaveBeenCalled()
    // It may be the ask's own work, so its Stop takes what waits with it.
    expect(w.f.bots.waitsForItself(a.threadId, sent.data!.attempt as string, [unknown])).toBe(false)
    ended(w, unknown, 'interrupted')
    await w.jobEnded(a.threadId)
    expect(job(b)).toMatchObject({ state: 'running' })
  })

  it.each([
    ['a restart\'s continuation', 'restart', (run: string) => ({ continuationOf: run })],
    ['the turn a notice of its own work started', 'thread-notice', (run: string) => ({ noticeRuns: [run] })]
  ] as const)('%s is still A\'s: A\'s work joins it, A ends with it, and its Stop leaves B', async (_name, source, link) => {
    const w = await world()
    const { a, b, owner, send, steerRun, job } = await both(w)
    const sentB = (await send()).data!
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    const next = other(w, a.threadId, link(a.firstRun), source)
    ended(w, a.firstRun, 'interrupted', 'daemon_restart')
    running(w, next)
    const more = await w.ownerTurn('Add a captcha.')
    expect((await more.call('thread_send', { threadId: a.threadId, content: 'Add a captcha.' })).data).toMatchObject({ ask: a.ask, runId: next, delivery: 'presented' })
    const forB = await more.call('thread_send', { threadId: a.threadId, ask: b, content: 'Docs in English.' })
    expect(forB.data!.runId).not.toBe(next)
    expect(steerRun).toHaveBeenCalledTimes(1)
    expect(w.f.bots.waitsForItself(a.threadId, sentB.attempt as string, [next])).toBe(true)
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, next)
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ state: 'done' })
    expect(w.f.store.noticeIssuedFor(a.jobId, next)).toBe(true)
    expect(job(b)).toMatchObject({ state: 'running' })
  })

  it('a subagent working again after every reply was told repeats none of them, however often it does', async () => {
    const w = await world()
    const { ask, threadId, firstRun } = await launched(w)
    const chat = w.f.store.registry(w.botId)!.homeThreadId!
    const looks = async () => {
      w.f.clock.now += 1_000
      w.f.bots.launchedThreadChanged(chat, threadId)
      await w.jobEnded(threadId)
    }
    ended(w, firstRun)
    await looks()
    // A person's own turn there, which is no work of the bot's, then more work for the ask.
    const person = other(w, threadId)
    running(w, person)
    await looks()
    ended(w, person)
    await looks()
    const owner = await w.ownerTurn('Check it once more.')
    const more = await owner.call('thread_send', { threadId, ask, content: 'Check it once more.' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    running(w, more.data!.runId as string)
    ended(w, more.data!.runId as string)
    await looks()
    const told = () => w.f.store.listActivations(w.botId).flatMap((row) => row.idempotencyKey.startsWith('job:') && row.trigger.kind === 'manual' ? [row.trigger.issued?.run] : []).sort()
    expect(told()).toEqual([firstRun, person, more.data!.runId].sort())

    const view = w.f.host.jobThread!
    for (let round = 0; round < 3; round += 1) {
      w.f.host.jobThread = (id, runId) => runId ? view(id, runId) : { ...view(id)!, status: 'subagents' }
      await looks()
      w.f.host.jobThread = view
      await looks()
    }
    expect(told()).toHaveLength(3)
    expect(w.f.store.openJobsOn(threadId)).toEqual([])
  })

  it('a wake from A\'s own background work is A\'s; one that says nothing of what set it is nobody\'s known work', async () => {
    const w = await world()
    const { a, b, owner, send, steerRun, job } = await both(w)
    const sentB = (await send()).data!
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    // B's run waits; the Run Engine itself starts each wake on the idle thread.
    w.f.runs.markTerminal(sentB.runId as string, 'cancelled')
    ended(w, a.firstRun)
    const wakeFor = (setByRun?: string) => {
      w.f.runs.inbox.append({ threadId: a.threadId, starter: 'local', runId: null, kind: 'reconcile_notice', payload: { kind: 'monitor_event', monitorId: 'mon', monitorKind: 'background', description: 'Build', events: [], attention: 'needed', end: { reason: 'exit', message: 'done' }, ...(setByRun ? { setByRun } : {}) } as never })
      const [runId] = wakeThreads(w.f.runs.store, w.f.runs.outbox, undefined, new Date().toISOString(), undefined, a.threadId).wakes
      running(w, runId!)
      return runId!
    }
    const own = wakeFor(a.firstRun)
    expect(w.f.bots.waitsForItself(a.threadId, sentB.attempt as string, [own])).toBe(true)
    const more = await w.ownerTurn('Add a captcha.')
    expect((await more.call('thread_send', { threadId: a.threadId, ask: a.ask, content: 'Add a captcha.' })).data).toMatchObject({ runId: own, delivery: 'presented' })
    expect(steerRun).toHaveBeenCalledTimes(1)
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, own)
    await w.jobEnded(a.threadId)
    expect(w.f.store.noticeIssuedFor(a.jobId, own)).toBe(true)
    const unplaced = wakeFor()
    expect(w.f.bots.waitsForItself(a.threadId, sentB.attempt as string, [unplaced])).toBe(false)
    // The person stops it: it may have been A's, so only they carry A on.
    ended(w, unplaced, 'interrupted')
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ state: 'done' })
    const notice = await w.queuedTurn(`job:${a.jobId}:`)
    expect(refused(await notice.call('thread_send', { threadId: a.threadId, ask: a.ask, content: 'Go on.' }))).toMatch(/was stopped, so only your owner/)
    expect(b).not.toBe(a.ask)
  })

  it('a message of B that an older build put into A\'s continuation makes that run both asks\', never B\'s alone', async () => {
    const w = await world()
    const { a, b, owner, steerRun } = await both(w)
    const next = other(w, a.threadId, { continuationOf: a.firstRun }, 'restart')
    ended(w, a.firstRun, 'interrupted', 'daemon_restart')
    running(w, next)
    const ledger = w.f.bots.tools.ownerAsks!
    const launch = ledger.reserve(w.botId, owner.id, owner.turn.payload.threadId, { ask: b, kind: 'send', destination: a.threadId, payload: { content: 'Write the docs.' } })!
    ledger.settle(w.botId, owner.id, launch, { threadId: a.threadId, runId: next, sent: 'Write the docs.' })
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    const more = await w.ownerTurn('Docs in English.')
    expect((await more.call('thread_send', { threadId: a.threadId, ask: b, content: 'Docs in English.' })).data!.runId).not.toBe(next)
    expect(steerRun).not.toHaveBeenCalled()
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, next)
    await w.jobEnded(a.threadId)
    expect(w.f.store.noticeIssuedFor(a.jobId, next)).toBe(true)
  })

  it('a turn that two asks\' work started belongs to neither alone: more work for one waits', async () => {
    const w = await world()
    const { a, b, owner, send, steerRun } = await both(w)
    const runB = (await send()).data!.runId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    running(w, runB)
    ended(w, runB)
    const shared = other(w, a.threadId, { noticeRuns: [a.firstRun, runB] }, 'thread-notice')
    running(w, shared)
    const more = await w.ownerTurn('More docs.')
    expect((await more.call('thread_send', { threadId: a.threadId, ask: b, content: 'More docs.' })).data!.runId).not.toBe(shared)
    expect(steerRun).not.toHaveBeenCalled()
  })

  it('an unsaved message from another bot cannot join the running ask', async () => {
    const w = await world()
    const beta = (await w.otherBot('Beta')).botId
    const turn = await w.ownerTurn('Check back on the docs later.', beta)
    const dueAt = new Date(w.f.clock.now + 60_000).toISOString()
    await w.f.bots.addWake(beta, turn.id, { brief: 'Check back on the docs.', dueAt })
    await finish(w.f, turn.turn.payload, 'completed', { text: 'Later.' })
    const { a, owner, steerRun } = await both(w)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Saved.' })
    const wake = await w.wakeFires(dueAt, beta)
    const sent = await wake.call('thread_send', { threadId: a.threadId, content: 'Check the docs.' })
    expect(sent.data).toMatchObject({ delivery: 'queued', notJoined: 'other_ask_running' })
    expect(steerRun).not.toHaveBeenCalled()
  })

  it.each(['shared', 'unknown'])('a %s last run cannot authorize a restart choice for either job', async (kind) => {
    const w = await world()
    const { a, b, owner, send, job } = await both(w)
    const runB = (await send()).data!.runId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    running(w, runB)
    ended(w, runB)
    const last = other(w, a.threadId, { noticeRuns: [a.firstRun, kind === 'shared' ? runB : 'missing'] }, 'thread-notice')
    running(w, last)
    ended(w, last)
    await w.jobEnded(a.threadId)
    const more = await w.ownerTurn('What can I restart?')
    for (const ask of [a.ask, b]) {
      const card = questionAsksOf({ question: 'Restart?', choices: [{ label: 'Restart', restart: [job(ask)!.id] }, 'No'], other: false })
      if ('problem' in card) throw new Error(card.problem)
      expect(w.f.bots.askOwner(w.botId, more.id, card)).toMatchObject({ asked: false, text: expect.stringContaining(job(ask)!.id) })
    }
  })

  it('an unnamed message to a thread two asks work in says to name one, and sends nothing', async () => {
    const w = await world()
    const { a, b, owner, send } = await both(w)
    const runB = (await send()).data!.runId as string
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    running(w, runB)
    ended(w, runB)
    await w.jobEnded(a.threadId)
    const more = await w.ownerTurn('Go on there.')
    const before = w.sends.length
    const why = refused(await more.call('thread_send', { threadId: a.threadId, content: 'Go on.' }))
    expect(why).toContain(a.ask)
    expect(why).toContain(b)
    expect(w.sends).toHaveLength(before)
    expect((await more.call('thread_send', { threadId: a.threadId, ask: a.ask, content: 'Go on.' })).data).toMatchObject({ ask: a.ask })
  })

  it('a replacement attempt on the same thread takes nothing from the earlier attempt\'s run, and shares its Stop', async () => {
    const w = await world()
    const steerRun = vi.fn(async (_threadId: string, runId: string) => ({ status: 'accepted' as const, runId, sequence: 1, replayed: false }))
    ;(w.host as { steerRun?: unknown }).steerRun = steerRun
    const a = await launched(w)
    running(w, a.firstRun)
    ended(w, a.firstRun)
    await w.jobEnded(a.threadId)
    // Late work of the first attempt still goes on as the owner asks for another attempt there.
    const late = other(w, a.threadId, { noticeRuns: [a.firstRun] }, 'thread-notice')
    running(w, late)
    const owner = await w.ownerTurn('Do the login page again from scratch.')
    const retry = await owner.call('thread_send', { threadId: a.threadId, ask: a.ask, retryFrom: w.f.bots.tools.ownerAsks!.attempt(w.botId, a.ask), content: 'Start over.' })
    expect(retry.isError).toBeFalsy()
    const again = retry.data!.runId as string
    expect(again).not.toBe(late)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    const more = await w.ownerTurn('With a captcha.')
    expect((await more.call('thread_send', { threadId: a.threadId, ask: a.ask, content: 'With a captcha.' })).data!.runId).not.toBe(late)
    expect(steerRun).not.toHaveBeenCalled()
    expect(w.f.bots.waitsForItself(a.threadId, retry.data!.attempt as string, [late])).toBe(false)
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    const job = () => w.f.store.jobsOfOwnerAsk(w.botId, a.ask)[0]!
    const id = job().id
    ended(w, late)
    await w.jobEnded(a.threadId)
    expect(job()).toMatchObject({ id, state: 'running' })
    expect(w.f.store.noticeIssuedFor(id, late)).toBe(false)
  })

  it('a long history changes nothing: A\'s run is still A\'s, and its end still reported, more than 200 runs later', async () => {
    const w = await world()
    const { a, b, owner, send, steerRun, job } = await both(w)
    const sentB = (await send()).data!
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Sent.' })
    for (let index = 0; index < 230; index += 1) other(w, a.threadId)
    const more = await w.ownerTurn('Add a captcha.')
    expect((await more.call('thread_send', { threadId: a.threadId, content: 'Add a captcha.' })).data).toMatchObject({ ask: a.ask, runId: a.firstRun })
    expect((await more.call('thread_send', { threadId: a.threadId, ask: b, content: 'Docs in English.' })).data!.runId).not.toBe(a.firstRun)
    expect(steerRun).toHaveBeenCalledTimes(1)
    expect(w.f.bots.waitsForItself(a.threadId, sentB.attempt as string, [a.firstRun])).toBe(true)
    await finish(w.f, more.turn.payload, 'completed', { text: 'Sent.' })
    ended(w, a.firstRun)
    await w.jobEnded(a.threadId)
    expect(job(a.ask)).toMatchObject({ state: 'done' })
    expect(w.f.store.noticeIssuedFor(a.jobId, a.firstRun)).toBe(true)
    expect(job(b)).toMatchObject({ state: 'running' })
  })

  it('a person\'s run on a thread whose job has no saved ask ends its job as before', async () => {
    const w = await world()
    const setup = await w.ownerTurn('Run the tests.')
    w.threads.set('tests-thread', { id: 'tests-thread', name: 'Tests', projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
    const first = await w.runOn('tests-thread', 'first')
    running(w, first.runId)
    const plain = w.f.bots.openJob(w.botId, setup.id, { threadId: 'tests-thread', title: 'Tests', sent: 'Run the tests.', runId: first.runId })
    await finish(w.f, setup.turn.payload, 'completed', { text: 'Sent.' })
    const person = other(w, 'tests-thread')
    ended(w, first.runId)
    running(w, person)
    await w.jobEnded('tests-thread')
    expect(w.f.store.job(plain.jobId)).toMatchObject({ state: 'running' })
    ended(w, person)
    await w.jobEnded('tests-thread')
    expect(w.f.store.job(plain.jobId)).toMatchObject({ state: 'done' })
  })
})
