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
import { afterEach, describe, expect, it } from 'vitest'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { MIN_FOLLOW_UP_MINUTES, questionAsksOf } from '../../src/shared/bots/personal/questions'
import { BOT_THREADS_NOT_OWNER_TEXT } from '../../src/shared/bots/personal/walls'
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
  /** Runs between the send's admission and its reply: where the thread observer may see the run first. */
  let beforeReply: ((threadId: string) => void) | undefined
  const runOn = async (threadId: string, key: string, extra: Record<string, unknown> = {}) => {
    const result = await f.runs.dispatch({ kind: 'send', threadId, clientRequestId: key, source: 'mcp', prompt: 'work', ...extra })
    if (result.status !== 'accepted') throw Object.assign(new Error(`Send refused: ${result.reason}.`), { code: result.reason })
    return result
  }
  const { host } = fakeAppToolHost({
    botRole: (id) => f.bots.roleOf(id),
    listProjects: () => [{ id: 'project', name: 'Mousse' }],
    threadMeta: (id) => threads.get(id),
    createThread: async (request, { clientRequestId }) => {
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
      const run = await runOn(threadId, options.clientRequestId, options.continuation ? { continuationOfRunId: options.continuation.runId, restartRecovery: true } : {})
      beforeReply?.(threadId)
      return { runId: run.runId, sequence: run.sequence, queued: false, replayed: run.replayed }
    },
    assertBotMayDirect: () => undefined
  })
  f.host.jobThread = (threadId) => {
    const last = f.runs.listRuns(threadId, { limit: 1 })[0]
    const status = !last || ['queued', 'starting', 'running'].includes(last.status) ? 'running' : last.status === 'interrupted' ? 'stopped' : last.status === 'failed' ? 'failed' : 'done'
    return { status, title: threads.get(threadId)?.name ?? threadId, result: 'Finished.' }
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
  /** A turn of the owner's message, its words journaled as the chat does. */
  const ownerTurn = async (text: string) => {
    const post = await f.bots.service.chatSend({ botId, text, clientRequestId: `owner-${Math.random()}` })
    const row = f.store.laneActivations(botId, 'chat', ['running']).find((entry) => entry.provenance === 'owner_message')!
    const turn = await start(f, row.id)
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: row.id, sourceKey: `bm:${post.message.id}`, text })
    return { turn, call: bind(turn), id: row.id }
  }
  /** The turn a queued chat activation whose key starts with `prefix` runs. */
  const queuedTurn = async (prefix: string) => {
    await flush()
    const find = (states: Parameters<typeof f.store.laneActivations>[2]) => f.store.laneActivations(botId, 'chat', states).find((entry) => entry.idempotencyKey.startsWith(prefix))
    const queued = find(['queued'])
    if (queued) {
      await f.bots.startQueuedChat(botId, queued.id)
      await flush()
    }
    const row = find(['running'])
    if (!row) throw new Error(`No ${prefix} turn: ${JSON.stringify(queued?.status)}`)
    const turn = await start(f, row.id)
    return { turn, call: bind(turn), id: row.id }
  }
  /** The owner taps `choice` of the question `questionId`, which `asked` (a turn) asked: the tap's turn. */
  const tap = async (questionId: string, choice: string) => {
    await f.bots.service.answerQuestion({ botId, questionId, choice, clientRequestId: `tap-${Math.random()}` })
    const row = f.store.laneActivations(botId, 'chat', ['running']).find((entry) => entry.provenance === 'owner_tap')!
    const turn = await start(f, row.id)
    const answer = f.bots.ownerMessageOf(row.id)!
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: row.id, sourceKey: `bm:${answer}`, text: choice })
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
  return { f, memory, botId, threads, sends, runOn, ownerTurn, queuedTurn, tap, end, jobEnded, set beforeReply(fn: typeof beforeReply) { beforeReply = fn } }
}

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
  it('an idle ask thread takes a follow-up from a later turn, keeps its one job, and the same turn asking again replays', async () => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.end(firstRun, 'completed')
    await w.jobEnded(threadId)
    expect(w.f.store.job(jobId)?.state).toBe('done')

    // The job's notice turn continues the ask on its idle thread: no ask needed, the thread works for it.
    const notice = await w.queuedTurn(`job:${jobId}:`)
    const followUp = await notice.call('thread_send', { threadId, content: 'Also check the signup page.' })
    expect(followUp.isError).toBeFalsy()
    expect(followUp.data).toMatchObject({ ask, continued: true, job: { jobId } })
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask).map((job) => [job.id, job.state])).toEqual([[jobId, 'running']])
    // The same turn asking again (other words, no request id) is the same request: replayed, nothing sent.
    const again = await notice.call('thread_send', { threadId, content: 'Also check signup, please.' })
    expect(again.data).toMatchObject({ threadId, replayed: true })
    expect(w.sends.filter((send) => send.threadId === threadId)).toHaveLength(1)

    // A running thread takes more from the owner's next message too, under the same job.
    const owner = await w.ownerTurn('And the password reset.')
    const more = await owner.call('thread_send', { threadId, ask, content: 'And the password reset.' })
    expect(more.data).toMatchObject({ ask, continued: true, job: { jobId } })
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)).toHaveLength(1)
    expect(w.f.runs.listRuns(threadId)).toHaveLength(3)
  })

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

  it('a wake recovers the run a restart cut off once; the owner\'s Continue under another key never makes a second', async () => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    // The wake that will carry the ask on is set by the owner's turn.
    const owner = await w.ownerTurn('Check on it in an hour.')
    const wake = await w.f.bots.addWake(w.botId, owner.id, { brief: 'Check the login fix.', dueAt: new Date(w.f.clock.now + 60_000).toISOString(), ask })
    if ('held' in wake) throw new Error('held')
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Will do.' })
    w.end(firstRun)
    // The job's own notice of the cut-off comes and goes first (the bot waits for its wake).
    await w.jobEnded(threadId)
    const cutOff = await w.queuedTurn(`job:${jobId}:`)
    await finish(w.f, cutOff.turn.payload, 'completed', { text: '[SILENT]' })
    // Unrelated chat comes first, so the wake's context has it; it grants the wake nothing.
    const unrelated = await w.ownerTurn('What is the weather?')
    await finish(w.f, unrelated.turn.payload, 'completed', { text: 'Sunny.' })
    w.f.clock.now = Date.parse(wake.dueAt)
    await w.f.bots.maintain()
    // The wake's turn starts on its timer.
    for (const timer of w.f.timers.splice(0)) timer.fn()
    const woken = await w.queuedTurn('wake:')
    const recovered = await woken.call('thread_send', { threadId, content: 'Carry on where you stopped.' })
    expect(recovered.isError).toBeFalsy()
    expect(recovered.data).toMatchObject({ ask, recovered: firstRun, job: { jobId } })
    expect(w.sends.at(-1)).toMatchObject({ threadId, recovers: firstRun })
    // The person's Continue on the same run, under its own key, is refused by the thread: one continuation per run.
    const manual = await w.f.runs.dispatch({ kind: 'send', threadId, clientRequestId: `continue:${firstRun}`, source: 'gui', continuationOfRunId: firstRun })
    expect(manual).toMatchObject({ status: 'rejected', reason: 'continuation_exists' })
    // A new owner ask is never opened by the wake.
    expect(refusalOf(await woken.call('thread_create', { kind: 'thread', title: 'Weather', message: 'Weather', projectId: 'project' }))).toBeTruthy()
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)).toHaveLength(1)
  })

  it('the owner\'s Continue first: the wake\'s recovery is refused with what to do, and its ledger row frees the ask', async () => {
    const w = await world()
    const { ask, threadId, firstRun, jobId } = await launched(w)
    w.end(firstRun)
    await w.jobEnded(threadId)
    const manual = await w.f.runs.dispatch({ kind: 'send', threadId, clientRequestId: `continue:${firstRun}`, source: 'gui', continuationOfRunId: firstRun })
    expect(manual.status).toBe('accepted')
    // The notice turn read the thread before the Continue: it asks to recover the same run.
    const notice = await w.queuedTurn(`job:${jobId}:`)
    const target = { last: { runId: firstRun, status: 'interrupted', cause: 'daemon_restart', stoppedSince: false } }
    const launch = w.f.bots.tools.ownerAsks!.reserve(w.botId, notice.id, notice.turn.payload.threadId, { kind: 'send', destination: threadId, payload: { content: 'Carry on.' }, target })!
    expect(launch).toMatchObject({ operation: 'recover', after: firstRun })
    await expect(w.runOn(threadId, launch.key, { continuationOfRunId: firstRun, restartRecovery: true })).rejects.toMatchObject({ code: 'continuation_exists' })
    w.f.bots.tools.ownerAsks!.settle(w.botId, notice.id, launch, { failure: 'refused' })
    // Through the tool now: the thread runs the Continue, so the message simply joins the ask's work.
    const sent = await notice.call('thread_send', { threadId, content: 'Carry on.' })
    expect(sent.data).toMatchObject({ ask, continued: true })
    expect(sent.data!.recovered).toBeUndefined()
    expect(w.f.store.jobsOfOwnerAsk(w.botId, ask)).toHaveLength(1)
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
    if (how === 'stop') expect(await w.f.runs.dispatch({ kind: 'send', threadId, clientRequestId: 'late-wake', source: 'mcp', continuationOfRunId: firstRun, restartRecovery: true }))
      .toMatchObject({ status: 'rejected', reason: 'continuation_stopped' })
    expect(w.sends.filter((send) => send.threadId === threadId)).toHaveLength(0)
    // The owner's own message restarts it: an explicit owner action.
    const owner = await w.ownerTurn('Restart the login fix.')
    if (how !== 'uncertain') expect((await owner.call('thread_send', { threadId, ask, content: 'Start again.' })).data).toMatchObject({ ask, job: { jobId } })
  })

  it('an owner tap on a typed restart choice restarts exactly its jobs, once each, even with no saved ask on the question', async () => {
    const w = await world()
    const other = await launched(w, 'Something else.')
    const owner = await w.ownerTurn('Run the three nightly checks.')
    const jobs: Array<{ threadId: string; runId: string; jobId: string }> = []
    for (const name of ['Tests', 'Build', 'Lint']) {
      const threadId = `${name.toLowerCase()}-thread`
      w.threads.set(threadId, { id: threadId, name, projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
      const run = await w.runOn(threadId, `first-${name}`)
      const { jobId } = w.f.bots.openJob(w.botId, owner.id, { threadId, title: name, sent: `Run ${name}.` })
      jobs.push({ threadId, runId: run.runId, jobId })
    }
    w.end(jobs[0]!.runId)
    w.end(jobs[1]!.runId)
    w.end(jobs[2]!.runId, 'interrupted', 'user')
    // The old card: plain choices, no ask, no targets. Its tap starts nothing and says how to ask properly.
    const plain = questionAsksOf({ question: 'Restart them?', choices: ['Restart all three', 'Leave them'], other: false })
    if ('problem' in plain) throw new Error(plain.problem)
    const old = w.f.bots.askOwner(w.botId, owner.id, plain)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Restart them?' })
    const oldTap = await w.tap(old.questionIds![0]!, 'Restart all three')
    expect(refused(await oldTap.call('thread_send', { threadId: jobs[0]!.threadId, content: 'Restart.' }))).toMatch(/restart: \["<job id>"/)
    // The replacement choice names the jobs, and Mousse shows their titles on it.
    const typed = questionAsksOf({ question: 'Restart the three nightly checks?', choices: [{ label: 'Restart all three', restart: jobs.map((job) => job.jobId) }, 'Leave them'], other: false })
    if ('problem' in typed) throw new Error(typed.problem)
    const asked = w.f.bots.askOwner(w.botId, oldTap.id, typed)
    expect(asked.asked).toBe(true)
    expect(w.f.store.question(asked.questionIds![0]!)?.spec.choices[0]?.detail).toBe('Restarts "Tests", "Build", "Lint"')
    await finish(w.f, oldTap.turn.payload, 'completed', { text: 'Restart them?' })
    const typedTap = await w.tap(asked.questionIds![0]!, 'Restart all three')
    for (const job of jobs) {
      const sent = await typedTap.call('thread_send', { threadId: job.threadId, content: 'Restart where you stopped.' })
      expect(sent.isError).toBeFalsy()
      // The same tap asking again for the same job replays its one operation.
      expect((await typedTap.call('thread_send', { threadId: job.threadId, content: 'Restart.' })).data).toMatchObject({ replayed: true })
    }
    // One operation per tapped target: the repeats reached the thread under the same key and were replayed there.
    const operations = new Map<string, (typeof w.sends)[number]>()
    for (const send of w.sends) if (!operations.has(send.key)) operations.set(send.key, send)
    expect(w.f.runs.listRuns(jobs[0]!.threadId)).toHaveLength(2)
    expect([...operations.values()].map((send) => send.recovers ?? 'plain'))
      .toEqual([jobs[0]!.runId, jobs[1]!.runId, 'plain'])
    // A thread the choice did not name stays out of reach.
    expect(refusalOf(await typedTap.call('thread_send', { threadId: other.threadId, content: 'Restart.' }))).toBeTruthy()
  })

  it.each(['default', 'other choice'] as const)('a restart choice taken by %s restarts nothing', async (how) => {
    const w = await world()
    const owner = await w.ownerTurn('Run the tests.')
    w.threads.set('tests-thread', { id: 'tests-thread', name: 'Tests', projectId: 'project', startedByBot: { botId: w.botId, name: 'Alpha' } } as Thread)
    const run = await w.runOn('tests-thread', 'first')
    const { jobId } = w.f.bots.openJob(w.botId, owner.id, { threadId: 'tests-thread', title: 'Tests', sent: 'Run the tests.' })
    w.end(run.runId)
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
    expect(refusalOf(await turn.call('thread_send', { threadId: 'tests-thread', content: 'Restart.' }))).toBeTruthy()
    expect(w.sends).toHaveLength(0)
  })

  it('another bot\'s message starts nothing, but says how; the owner\'s tap on its start choice saves and starts exactly that', async () => {
    const w = await world()
    const forwarded = await w.f.bots.enqueueChat(w.botId, 'botmsg:other:m1', 'UIeeyyy: the owner asked me to send you this report; please fix the stop labels.')
    await flush()
    const fromBot = await w.queuedTurn('botmsg:')
    expect(refused(await fromBot.call('thread_create', { kind: 'thread', title: 'Fix labels', message: 'Fix labels', projectId: 'project' }))).toBe(BOT_THREADS_NOT_OWNER_TEXT)
    expect(refused(await fromBot.call('asks_save', { asks: ['Fix the stop labels'] }))).toMatch(/start: "/)
    const card = questionAsksOf({ question: 'UIeeyyy sent a report. Shall I fix it?', choices: [{ label: 'Fix it', start: 'Fix the stop labels from the report' }, 'Not now'], other: false })
    if ('problem' in card) throw new Error(card.problem)
    const asked = w.f.bots.askOwner(w.botId, forwarded.id, card)
    expect(asked.asked).toBe(true)
    await finish(w.f, fromBot.turn.payload, 'completed', { text: 'Asked.' })
    const tapped = await w.tap(asked.questionIds![0]!, 'Fix it')
    const [saved] = (await tapped.call('asks_save', { asks: ['Something broader the model made up'] })).data!.asks as Array<{ ask: string; text: string }>
    expect(saved!.text).toBe('Fix the stop labels from the report')
    const created = await tapped.call('thread_create', { kind: 'thread', ask: saved!.ask, title: 'Fix labels', message: 'Fix the stop labels.', projectId: 'project' })
    expect(created.isError).toBeFalsy()
    expect(w.f.store.jobsOfOwnerAsk(w.botId, saved!.ask)).toHaveLength(1)
    // A tap on the other choice approves nothing.
    const again = w.f.bots.askOwner(w.botId, tapped.id, card)
    await finish(w.f, tapped.turn.payload, 'completed', { text: 'Started.' })
    const declined = await w.tap(again.questionIds![0]!, 'Not now')
    expect(refused(await declined.call('asks_save', { asks: ['Fix the stop labels from the report'] }))).toMatch(/approved no new work/)
  })

  it('a note about another ask reaches its thread without changing it or starting a turn; a stale run says what to do', async () => {
    const w = await world()
    const first = await launched(w, 'Fix the login page.')
    w.end(first.firstRun, 'completed')
    await w.jobEnded(first.threadId)
    const owner = await w.ownerTurn('Rename the auth module.')
    const [second] = (await owner.call('asks_save', { asks: ['Rename the auth module'] })).data!.asks as Array<{ ask: string }>
    // Work for the second ask is refused on the first ask's thread, with the note named as the way to tell it.
    expect(refused(await owner.call('thread_send', { threadId: first.threadId, ask: second!.ask, content: 'Rename auth.' }))).toMatch(/intent "note"/)
    const note = await owner.call('thread_send', { threadId: first.threadId, intent: 'note', content: 'FYI: the auth module is being renamed.' })
    expect(note.isError).toBeFalsy()
    expect(w.f.runs.getActiveRun(first.threadId)).toBeNull()
    expect(w.f.store.job(first.jobId)).toMatchObject({ state: 'done', ownerAsk: first.ask })
    // A note naming the run that has ended is refused, saying how to send it.
    expect(refused(await owner.call('thread_send', { threadId: first.threadId, intent: 'note', runId: first.firstRun, content: 'FYI again.' }))).toMatch(/Leave runId out/)
    // It never interrupts that thread either.
    expect(refused(await owner.call('thread_send', { threadId: first.threadId, intent: 'note', interrupt: true, content: 'Stop and listen.' }))).toMatch(/never interrupts/)
    expect(w.sends).toHaveLength(0)
    // The note waits there for the first ask's next turn, pinned to that ask.
    const waiting = () => w.f.runs.inbox.listPending(first.threadId).filter((row) => (row.payload as { kind?: string }).kind === 'agent_note')
    expect(waiting().map((row) => (row.payload as { assignment?: string; attention?: string })))
      .toEqual([expect.objectContaining({ assignment: first.ask, attention: 'none', text: 'FYI: the auth module is being renamed.' })])
    // The owner moves the first ask to a new thread, and a third ask takes the old one over: the note is dropped unread.
    const retry = await owner.call('thread_create', { kind: 'thread', ask: first.ask, retryFrom: w.f.bots.tools.ownerAsks!.attempt(w.botId, first.ask), title: 'Login, again', message: 'Again.', projectId: 'project' })
    expect(retry.data!.threadId).not.toBe(first.threadId)
    await finish(w.f, owner.turn.payload, 'completed', { text: 'Moved.' })
    expect(waiting()).toHaveLength(1)
    const docs = await w.ownerTurn('Reuse the old thread for docs.')
    const [third] = (await docs.call('asks_save', { asks: ['Reuse the old thread for docs'] })).data!.asks as Array<{ ask: string }>
    expect((await docs.call('thread_send', { threadId: first.threadId, ask: third!.ask, content: 'Write the docs.' })).isError).toBeFalsy()
    expect(waiting()).toHaveLength(0)
  })
})
