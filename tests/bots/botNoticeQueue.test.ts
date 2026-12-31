/**
 * A bot's two queues (docs/bots.md, "Notices"). The owner's turns and the notices' (wake-ups, a thread's notice or
 * message, another bot's message) run side by side, each on its own thread (`ChatSide`): the owner writing while a
 * notice turn runs starts their turn at once. A notice starts at once when no notice turn runs; those that come while
 * one runs reach it at its next step, or go as one batch after it. Each notice stays its own row until a turn takes it;
 * those a turn took in end `merged` only when that turn ends done, and run after it as they were when it doesn't, and
 * no other turn takes them meanwhile. A thread waiting on a person goes first. An owner's turn takes no notice in: it
 * answers only its owner. Each request's job notices end with one line on whether its other jobs still go.
 *
 * Inputs: the notice classes (acting: wake, job, thread message; read-only: another bot's message), the owner's turn
 * on this computer, the leader ending done or failed, notices coming while a notice
 * turn runs (read at its next step, handed back, or never offered), a fast notice, a batch past the character cap.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NOTICES_CAME_STEER } from '../../src/mms/bots/activation/BotEngine'
import type { JobThreadView } from '../../src/mms/bots/jobs'
import { notice } from '../../src/shared/mousseContext'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
const threads = new Map<string, JobThreadView>()

beforeEach(async () => {
  f = botFixture()
  threads.clear()
  f.host.jobThread = (threadId) => threads.get(threadId)
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Alpha', description: 'Help me with my work.', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const row = (id: string) => f.store.activation(id)!
const prompt = (id: string) => f.store.dispatch(id, 1)?.prompt.text ?? ''
const running = () => f.store.laneActivations(botId, 'chat', ['running'])
const queued = () => f.store.laneActivations(botId, 'chat', ['queued'])
/** A notice queued as its delivery queues it (`queueChatInTx`), then the lane looks. */
async function queueNotice(key: string, input: string, fromBot?: { botId: string; name: string; chain: number }): Promise<string> {
  const id = `act_${key.replace(/\W/g, '_')}`
  f.store.db.transaction(() => f.bots.queueChatInTx(botId, key, input, id, undefined, { starter: 'local', fromBot }))
  await f.bots.startQueuedChat(botId, id)
  return id
}
const wake = (n: number) => notice({ kind: 'bot_wake', reply: 'if-needed' }, [`Wake-up ${n} is due.`])

/** The owner asks; their turn hands each of `jobs` to a thread, as thread_create does, and ends. */
async function handOff(jobs: Array<{ threadId: string; title: string }>, clientRequestId: string): Promise<{ turn: string; jobIds: string[] }> {
  await f.bots.service.chatSend({ botId, text: 'Fix the three pages in Web', clientRequestId })
  const turn = running()[0]!
  const { payload } = await start(f, turn.id)
  const jobIds = jobs.map((job) => {
    threads.set(job.threadId, { status: 'running', title: job.title })
    return f.bots.openJob(botId, turn.id, { threadId: job.threadId, title: job.title, sent: job.title }).jobId
  })
  await finish(f, payload, 'completed', { text: 'Started threads for them.' })
  return { turn: turn.id, jobIds }
}
async function threadEnds(threadId: string, result: string): Promise<void> {
  threads.set(threadId, { status: 'done', title: threads.get(threadId)!.title, result })
  f.bots.threadRunEnded(threadId)
  await flush()
}
const noticeOf = (jobId: string) => f.store.listActivations(botId).find((activation) => activation.idempotencyKey.startsWith(`job:${jobId}:`))!

describe('a burst of notices', () => {
  it('the first starts at once; two more threads ending while it runs reach it at its next step, and end merged only once it is done', async () => {
    const { jobIds } = await handOff([{ threadId: 't1', title: 'Page A' }, { threadId: 't2', title: 'Page B' }, { threadId: 't3', title: 'Page C' }], 'm1')
    await threadEnds('t1', 'Fixed A.')
    // Nothing to wait for: it starts as it comes.
    const [leader, ...others] = running()
    expect(others).toEqual([])
    expect(leader!.id).toBe(noticeOf(jobIds[0]!).id)
    expect(prompt(leader!.id)).toContain('Fixed A.')
    const { payload, prepared } = await start(f, leader!.id)
    f.clock.now += 1_000
    await threadEnds('t2', 'Fixed B.')
    f.clock.now += 1_000
    await threadEnds('t3', 'Fixed C.')
    // They wait, untouched, until the turn reads them: nothing else starts for them.
    const followers = [noticeOf(jobIds[1]!).id, noticeOf(jobIds[2]!).id]
    expect(followers.map((id) => row(id).status)).toEqual(['queued', 'queued'])
    expect(running().map((activation) => activation.id)).toEqual([leader!.id])
    const steer = prepared.steer!
    const text = steer.peek()!
    expect(text.startsWith(NOTICES_CAME_STEER)).toBe(true)
    expect(text.indexOf('Fixed B.')).toBeGreaterThan(0)
    expect(text.indexOf('Fixed B.')).toBeLessThan(text.indexOf('Fixed C.'))
    // Every other job of that request is in this step: one line says nothing else goes.
    expect(text.match(/Nothing else for that request is still going\./g)).toHaveLength(1)
    const taken = steer.take()!
    steer.accepted(taken.token)
    expect(steer.peek()).toBeUndefined()

    await finish(f, payload, 'completed', { text: 'All three pages are fixed: mousse://thread/t1' })
    expect(followers.map((id) => [row(id).status, row(id).endReason])).toEqual([['cancelled', 'merged'], ['cancelled', 'merged']])
    expect(running()).toEqual([])
    // A notice that never ran shows nowhere as stopped.
    expect(f.bots.service.get(botId).summary.lastOutcome).toBe('ok')
    expect(f.bots.listActivations(botId).map((activation) => activation.id)).not.toEqual(expect.arrayContaining(followers))
  })

  it('a turn that fails leaves the notices it took in queued, and they run after it as the next batch', async () => {
    const first = await queueNotice('wake:w1', wake(1))
    const second = await queueNotice('wake:w2', wake(2))
    expect(running().map((activation) => activation.id)).toEqual([first])
    // The second came while the first ran: the first's turn never listed it.
    expect(prompt(first)).not.toContain('Wake-up 2')
    const third = await queueNotice('wake:w3', wake(3))
    const { payload } = await start(f, first)
    await finish(f, payload, 'failed')
    expect(row(first).status).toBe('failed')
    // The next batch: the second leads and takes the third in.
    expect(running().map((activation) => activation.id)).toEqual([second])
    expect(prompt(second)).toContain('Wake-up 3')
    const again = await start(f, second)
    await finish(f, again.payload, 'failed')
    // Failed again: the third runs alone now, nothing lost.
    expect(row(third).status).toBe('running')
  })
})

describe('the owner\'s turn', () => {
  const sender = { botId: 'other', name: 'Plusy', chain: 1 }

  it('takes no notice in: it answers only its owner, and the notices that wait run on the notices\' side', async () => {
    // A notice turn runs, so these wait.
    const busy = await queueNotice('wake:w0', wake(0))
    const busyTurn = await start(f, busy)
    const acting = await queueNotice('wake:w1', wake(1))
    const fromBot = await queueNotice('botmsg:other:m1', notice({ kind: 'bot_message', reply: 'if-needed' }, ['Hello from Plusy']), sender)
    await f.bots.service.chatSend({ botId, text: 'How are things?', clientRequestId: 'o1' })
    const owner = running().find((activation) => activation.idempotencyKey === 'chat:o1')!
    expect(prompt(owner.id)).not.toContain('Wake-up 1')
    expect(prompt(owner.id)).not.toContain('Hello from Plusy')
    expect(f.store.dispatch(owner.id, 1)!.prompt.merged ?? []).toEqual([])
    const { payload } = await start(f, owner.id)
    await finish(f, payload, 'completed', { text: 'All good.' })
    expect(row(acting).status).toBe('queued')
    // The notice turn ends: the acting notice runs next, and the other bot's message, of another class, after it.
    await finish(f, busyTurn.payload, 'completed', { text: '[SILENT]' })
    expect(running().map((activation) => activation.id)).toEqual([acting])
    await finish(f, (await start(f, acting)).payload, 'completed', { text: '[SILENT]' })
    expect(running().map((activation) => activation.id)).toEqual([fromBot])
  })
})

describe("a thread the owner's turn started ends while that turn still runs", () => {
  /** The owner's turn hands a job to thread t1, whose run r1 ends meanwhile. */
  async function endsMeanwhile(read: boolean) {
    await f.bots.service.chatSend({ botId, text: 'Fix the page', clientRequestId: 'm1' })
    const turn = running()[0]!
    const { payload } = await start(f, turn.id)
    threads.set('t1', { status: 'running', title: 'Page A' })
    const { jobId } = f.bots.openJob(botId, turn.id, { threadId: 't1', title: 'Page A', sent: 'Page A' })
    f.clock.now += 1_000
    // It waited for the thread (`thread_wait`), which may answer before the job's notice is queued.
    if (read) f.bots.resultRead(botId, turn.id, { runId: 'r1' })
    threads.set('t1', { status: 'done', title: 'Page A', result: 'Fixed A.', runId: 'r1' })
    f.bots.threadRunEnded('t1')
    await flush()
    expect(row(noticeOf(jobId).id).status).toBe('queued')
    await finish(f, payload, 'completed', { text: 'Page A is fixed.' })
    return noticeOf(jobId)
  }

  it('it read the answer: nothing says it again', async () => {
    expect(await endsMeanwhile(true)).toMatchObject({ status: 'cancelled', endReason: 'merged' })
    expect([...running(), ...queued()]).toEqual([])
  })

  it('it did not: the notice runs once it has replied', async () => {
    expect((await endsMeanwhile(false)).status).toBe('running')
  })

  it('a thread that waits for a person is told at once, while the owner\'s turn still runs', async () => {
    await f.bots.service.chatSend({ botId, text: 'Fix the page', clientRequestId: 'm1' })
    const turn = running()[0]!
    await start(f, turn.id)
    threads.set('t1', { status: 'running', title: 'Page A', runId: 'r1' })
    const { jobId } = f.bots.openJob(botId, turn.id, { threadId: 't1', title: 'Page A', sent: 'Page A' })
    f.clock.now += 1_000
    threads.set('t1', { status: 'needs_input', title: 'Page A', runId: 'r1' })
    f.bots.checkJobs('t1')
    await flush()
    expect(row(turn.id).status).toBe('running')
    expect(row(noticeOf(jobId).id).status).toBe('running')
  })
})
