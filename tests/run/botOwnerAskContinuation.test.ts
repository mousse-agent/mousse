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
import { jobStopCauseOf } from '../../src/shared/bots/personal/jobs'
import { BOT_THREADS_NOT_OWNER_TEXT } from '../../src/shared/bots/personal/walls'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { Thread } from '../../src/shared/types'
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
      return { runId: run.runId, sequence: run.sequence, queued: false, replayed: run.replayed }
    },
    assertBotMayDirect: () => undefined
  })
  // Another computer, "Mac mini": its threads are reached by qualified id, in the mode it gave each (`remoteMode`).
  const remoteSends: Array<{ threadId: string; content: string; key: string }> = []
  const remoteModes = new Map<string, string>()
  /** `uncertain`: that computer does not confirm the next sends. */
  const remote = { outcome: 'sent' as 'sent' | 'uncertain' }
  ;(host as { remoteThreads?: unknown }).remoteThreads = {
    reach: (_caller: string, threadId: string) => ({
      ok: true, node: REMOTE_NODE, remoteThreadId: threadId.split(':')[1], computer: 'Mac mini', threadId,
      record: { permissionMode: remoteModes.get(threadId) ?? 'full', remoteMode: remoteModes.get(threadId) ?? 'full' }
    }),
    send: async (target: { threadId: string }, input: { content: string }, options: { clientRequestId: string }) => {
      remoteSends.push({ threadId: target.threadId, content: input.content, key: options.clientRequestId })
      if (remote.outcome === 'uncertain') return { status: 'uncertain', computer: 'Mac mini', message: 'Mac mini did not answer.' }
      return { status: 'sent', runId: `remote-run-${remoteSends.length}`, queued: false, replayed: false }
    }
  }
  // The job's view of its thread, as `jobThreadIn` gives it: its last run, and who or what stopped it.
  f.host.jobThread = (threadId) => {
    const last = f.runs.listRuns(threadId, { limit: 1 })[0]
    const status = !last || ['queued', 'starting', 'running'].includes(last.status) ? 'running' : last.status === 'interrupted' ? 'stopped' : last.status === 'failed' ? 'failed' : 'done'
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
      return { ...result, data: result.isError ? undefined : JSON.parse(result.text) as Record<string, unknown> }
    }
  }
  /** A turn of the owner's message (from device `from`, when given), its words journaled as the chat does. */
  const ownerTurn = async (text: string, bot = botId, from?: { limit: PermissionMode }) => {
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
  const tap = async (questionId: string, choice: string, bot = botId, from?: { limit: PermissionMode }) => {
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
    f, host, memory, botId, threads, sends, creates, remoteSends, remoteModes, remote, runOn, ownerTurn, queuedTurn, tap, end, jobEnded, wakeFires, otherBot,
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

    // The owner taps "Hand it over" from a device held to Ask first.
    const tapped = await w.tap(again.questionIds![0]!, 'Hand it over', ui, { limit: 'ask' })
    const handed = await tapped.call('thread_send', { thread: 'bot:Alpha', content: 'Please fix the stop labels.', handoff: labels })
    expect(handed.isError).toBeFalsy()
    // Once: a second handoff, or UIeeyyy starting the work itself, is refused.
    expect(refused(await tapped.call('thread_send', { thread: 'bot:Alpha', content: 'Again.', handoff: labels }))).toMatch(/not yours to hand on/)
    expect(refused(await tapped.call('thread_create', { kind: 'thread', ask: labels, title: 'Labels', message: 'Fix.', projectId: 'project' }))).toMatch(/handed to Alpha/)
    await finish(w.f, tapped.turn.payload, 'completed', { text: 'Handed over.' })

    // Alpha's turn from that message does that ask's work, held to the tapping device: it acts as a wake does
    // (docs/plans/bot-turn-capabilities.md, rule 3).
    const recipient = await w.queuedTurn('botmsg:', alpha)
    // UIeeyyy's other ask is still UIeeyyy's.
    expect(refused(await recipient.call('thread_create', { kind: 'thread', ask: docs, title: 'Docs', message: 'Docs.', projectId: 'project' }))).toMatch(/UIeeyyy/)
    const created = await recipient.call('thread_create', { kind: 'thread', ask: labels, title: 'Fix labels', message: 'Fix the stop labels', projectId: 'project' })
    expect(created.isError).toBeFalsy()
    const threadId = created.data!.threadId as string
    // One ledger and one job for the ask: the work is Alpha's, its launch held to the tap's device.
    const rows = w.f.store.all('SELECT bot_id, state, device_json, json_extract(payload_json, \'$."$op"\') AS op FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt', labels)
    expect(rows).toEqual([
      expect.objectContaining({ bot_id: ui, op: 'handoff', device_json: 'ask' }),
      expect.objectContaining({ bot_id: alpha, op: null, state: 'launched', device_json: 'ask' })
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
    // The owner's own message goes, held to the device they wrote from against the mode that computer gave the thread.
    const limited = await w.ownerTurn('Carry on the build.', w.botId, { limit: 'ask' })
    expect(refused(await limited.call('thread_send', { threadId, ask, content: 'Carry on.' }))).toMatch(/more than the device your owner wrote from/)
    w.remoteModes.set(threadId, 'ask')
    expect((await limited.call('thread_send', { threadId, ask, content: 'Carry on.' })).isError).toBeFalsy()
    await finish(w.f, limited.turn.payload, 'completed', { text: 'Sent.' })
    expect(w.remoteSends).toHaveLength(3)
    // Its run finishes there: the notice's ordinary follow-up goes.
    w.f.bots.tools.ownerAsks!.remoteEnded(w.botId, threadId, 'remote-run-3', 'done')
    const finished = await w.queuedTurn(`job:${job!.id}:`)
    expect((await finished.call('thread_send', { threadId, content: 'Now run the tests.' })).isError).toBeFalsy()
    expect(w.remoteSends).toHaveLength(4)
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)).toHaveLength(1)
  })

  it('a send there that was not confirmed keeps its row and key when a later local check refuses its replay', async () => {
    const w = await world()
    const threadId = `${REMOTE_NODE}:t1`
    w.remoteModes.set(threadId, 'ask')
    const owner = await w.ownerTurn('Build it on the Mac.', w.botId, { limit: 'ask' })
    const [saved] = (await owner.call('asks_save', { asks: ['Build it on the Mac'] })).data!.asks as Array<{ ask: string }>
    const ask = saved!.ask
    // That computer does not confirm the send: it may have arrived.
    w.remote.outcome = 'uncertain'
    expect((await owner.call('thread_send', { threadId, ask, content: 'Build it.' })).data).toMatchObject({ status: 'uncertain' })
    const row = () => w.f.store.get('SELECT state, request_key FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)
    const first = row()
    expect(first).toMatchObject({ state: 'uncertain' })
    // The thread's mode there changed: the replay is refused here before anything is sent, which says nothing of the
    // first send, so its row stays uncertain under its key.
    w.remoteModes.set(threadId, 'full')
    expect(refused(await owner.call('thread_send', { threadId, ask, content: 'Build it.' }))).toMatch(/more than the device/)
    expect(row()).toEqual(first)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Waiting on the Mac.' })
    // The owner's next try reaches the same send there, under the same key: never a second one under a new key.
    w.remoteModes.set(threadId, 'ask')
    w.remote.outcome = 'sent'
    const again = await w.ownerTurn('Try the build again.', w.botId, { limit: 'ask' })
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
    const created = await tapped.call('thread_create', { kind: 'thread', ask: saved!.ask, title: 'Fix labels', message: 'Fix the stop labels', projectId: 'project' })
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

  it('another bot\'s plain message holds the recipient\'s saved-ask work to the device the sender\'s turn is held to', async () => {
    const w = await world()
    const beta = (await w.otherBot('Beta')).botId
    const asking = await w.ownerTurn('Tidy the docs.', beta)
    const [docs] = (await asking.call('asks_save', { asks: ['Tidy the docs'] })).data!.asks as Array<{ ask: string }>
    await finish(w.f, asking.turn.payload, 'completed', { text: 'Later.' })
    // The owner writes to Alpha from a phone held to Ask first; Alpha messages Beta.
    const phone = await w.ownerTurn('Tell Beta to get on with the docs.', w.botId, { limit: 'ask' })
    expect((await phone.call('thread_send', { thread: 'bot:Beta', content: 'Please tidy the docs now.' })).isError).toBeFalsy()
    await finish(w.f, phone.turn.payload, 'completed', { text: 'Told Beta.' })
    const told = await w.queuedTurn('botmsg:', beta)
    expect(w.f.store.activation(told.id)?.trigger).toMatchObject({ owner: { limit: 'ask' } })
    expect(refused(await told.call('thread_create', { kind: 'thread', ask: docs!.ask, title: 'Docs', message: 'Tidy the docs.', projectId: 'project' }))).toBeUndefined()
    expect(w.f.store.get('SELECT device_json FROM bot_owner_ask_launches WHERE ask_id = ?', docs!.ask)?.device_json).toBe('ask')
  })
})
