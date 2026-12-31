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
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { NOTICES_CAME_STEER } from '../../src/mms/bots/activation/BotEngine'
import { chatRowAnsweredElsewhere } from '../../src/mms/bots/activation/unattended'
import { isNoticeAgain } from '../../src/mms/bots/store/BotStore'
import type { JobThreadView } from '../../src/mms/bots/jobs'
import { BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import { notice } from '../../src/shared/mousseContext'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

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

  it('a wake on that run goes with the turn that read its reply, also while the thread\'s work goes on', async () => {
    f.host.wakeThread = () => ({ state: 'running', title: 'Page A', runId: 'r1' })
    await f.bots.service.chatSend({ botId, text: 'Look at the page', clientRequestId: 'm1' })
    const turn = running()[0]!
    const { payload } = await start(f, turn.id)
    await f.bots.tools.wakes!.add(botId, turn.id, { brief: 'Look at page A.', event: { kind: 'thread', threadId: 't1', on: 'turn' } })
    f.bots.resultRead(botId, turn.id, { runId: 'r1', goesOn: true })
    f.host.wakeThread = () => ({ state: 'idle', title: 'Page A', lastRun: { status: 'completed' } })
    f.bots.threadRunEnded('t1', { status: 'completed', runId: 'r1' })
    await flush()
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
    const woken = () => f.store.listActivations(botId).filter((activation) => activation.idempotencyKey.startsWith('wake:'))
    expect(woken()).toHaveLength(1)
    await finish(f, payload, 'completed', { text: 'A reviewer looks at it.' })
    expect(woken()[0]).toMatchObject({ status: 'cancelled', endReason: 'merged' })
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

describe('a thread that replies while its subagents still work', () => {
  const replies = async (runId: string, result: string, status: JobThreadView['status'] = 'subagents') => {
    threads.set('t1', { status, title: 'Page A', result, runId })
    f.bots.threadRunEnded('t1')
    await flush()
  }
  const noticesOf = (jobId: string) => f.store.listActivations(botId).filter((activation) => activation.idempotencyKey.startsWith(`job:${jobId}:`)).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const read = async (id: string, status: 'completed' | 'failed' = 'completed') => {
    const { payload } = await start(f, id)
    await finish(f, payload, status, { text: '[SILENT]' })
    f.clock.now += 1_000
  }

  it('gives the bot each reply once and the end last, also after a restart', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Which color do you want?')
    await read(noticesOf(jobId!)[0]!.id)
    // Its subagents change state many times meanwhile, and Mousse restarts: the same reply is not told again.
    await replies('r1', 'Which color do you want?')
    await f.restart()
    f.host.jobThread = (threadId) => threads.get(threadId)
    await f.bots.reconcileOnStartup()
    await replies('r1', 'Which color do you want?')
    expect(noticesOf(jobId!)).toHaveLength(1)
    const first = noticesOf(jobId!)[0]!
    const text = (first.trigger as { input: string }).input
    expect(text).toContain('Which color do you want?')
    expect(text).toContain('it is not finished')
    expect(f.store.job(jobId!)).toMatchObject({ state: 'running', line: 'Which color do you want?' })

    await replies('r2', 'Page A is fixed.', 'done')
    expect(noticesOf(jobId!)).toHaveLength(2)
    expect((noticesOf(jobId!)[1]!.trigger as { input: string }).input).toContain('Page A is fixed.')
    expect(f.store.job(jobId!)!.state).toBe('done')
  })

  it.each([
    ['read', 'completed', false],
    ['lost with two failed turns', 'failed', true]
  ] as const)('ends on a reply the bot was given and %s: the end repeats it only when it was lost', async (_name, outcome, repeats) => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Page A is fixed.')
    await read(noticesOf(jobId!)[0]!.id, outcome)
    // A failed turn has its notice once more; failing again, that ends there.
    if (repeats) await read(running()[0]!.id, outcome)
    expect(running()).toEqual([])
    await replies('r1', 'Page A is fixed.', 'done')
    const end = noticesOf(jobId!).at(-1)!
    expect(isNoticeAgain(end)).toBe(false)
    expect((end.trigger as { input: string }).input.includes('Page A is fixed.')).toBe(repeats)
  })

  it('a reply whose turn failed reaches the bot again beside the newer one, as the turn it was; a stopped one does not', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Which color?')
    const first = noticesOf(jobId!)[0]!
    const { payload } = await start(f, first.id)
    await replies('r2', 'I chose blue.')
    await finish(f, payload, 'failed')
    const again = noticesOf(jobId!).find((entry) => isNoticeAgain(entry))!
    expect(again).toMatchObject({ provenance: first.provenance, readOutside: first.readOutside, grantDigest: first.grantDigest })
    // Every mark of the first goes with it: what it was issued for, whose it is, and any limit it was under.
    expect(again.trigger).toEqual({ ...first.trigger, noticeAgain: { of: first.id, tries: 1 } })
    const text = prompt(running()[0]!.id)
    expect(text).toContain('Which color?')
    expect(text).toContain('Your turn that was given this failed.')
    expect(text).toContain('I chose blue.')

    const before = noticesOf(jobId!).length
    f.store.moveActivation(running()[0]!.id, ['running'], 'cancelled', { endReason: 'stopped' })
    expect(noticesOf(jobId!)).toHaveLength(before)
  })

  it.each(['the same permissions', 'permissions taken back meanwhile'] as const)('a usage limit costs no try: the reply waits for its end, with %s', async (permissions) => {
    // Wider than the starter permissions, which need no approval.
    const entry = f.bots.get(botId)
    const saved = f.bots.save({ ...entry.draft, permissions: { ...entry.published!.permissions, appTools: [...entry.published!.permissions.appTools, BOT_THREADS_PERMISSION] } }, entry.draftHash)
    f.bots.approve(botId, botManifestDigest(f.bots.publish(botId, saved.draftHash).permissions))
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Which color?')
    const limit = async () => {
      const until = new Date(f.clock.now + 3_600_000).toISOString()
      const { payload } = await start(f, running()[0]!.id)
      await finish(f, payload, 'failed', { outcome: { error: 'provider_usage_limit', usageLimitUntil: until } })
      expect(running()).toEqual([])
      expect(queued()).toHaveLength(1)
      f.clock.now += 3_600_001
      f.limited.clear()
    }
    // Two limits in a row take nothing from it.
    await limit()
    await f.bots.maintain()
    await limit()
    if (permissions === 'permissions taken back meanwhile') f.bots.revoke(botId)
    await f.bots.maintain()
    await flush()
    const reads = running().filter((turn) => prompt(turn.id).includes('Which color?'))
    expect(reads).toHaveLength(permissions === 'the same permissions' ? 1 : 0)
    if (!reads.length) return
    // A real failure then ends it: it had its second try.
    await read(reads[0]!.id, 'failed')
    expect(running()).toEqual([])
    expect(noticesOf(jobId!).every((notice) => row(notice.id).status === 'failed')).toBe(true)
  })

  it('an end that comes while the bot reads that reply does not hand it over twice', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Page A is fixed.')
    const { payload, prepared } = await start(f, noticesOf(jobId!)[0]!.id)
    expect(prepared.prompt).toContain('Page A is fixed.')
    await replies('r1', 'Page A is fixed.', 'done')
    expect(prepared.steer!.peek()).toContain('nothing it started still works')
    expect(prepared.steer!.peek()).not.toContain('Page A is fixed.')
    await finish(f, payload, 'completed', { text: '[SILENT]' })
  })

  it('an end that came while the bot read that reply still brings it when that turn fails', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Page A is fixed.')
    const { payload } = await start(f, noticesOf(jobId!)[0]!.id)
    await replies('r1', 'Page A is fixed.', 'done')
    await finish(f, payload, 'failed')
    const text = prompt(running()[0]!.id)
    expect(text.split('Page A is fixed.')).toHaveLength(2)
    expect(text).toContain('nothing it started still works')
  })

  it('a reply is told while a subagent waits for a person, beside what waits and once', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Half of page A is fixed.', 'needs_input')
    await replies('r1', 'Half of page A is fixed.', 'needs_input')
    const inputs = noticesOf(jobId!).map((entry) => (entry.trigger as { input: string }).input)
    expect(inputs.map((input) => [input.includes('waits for a person'), input.includes('Half of page A is fixed.')]).sort()).toEqual([[false, true], [true, false]])
    expect(f.store.job(jobId!)!.state).toBe('needs_input')
  })

  it('a bot whose permissions were taken back is told nothing, and the newest reply once they are back; a deleted one never', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    // Wider than the starter permissions, which need no approval.
    const entry = f.bots.get(botId)
    const saved = f.bots.save({ ...entry.draft, permissions: { ...entry.published!.permissions, appTools: [...entry.published!.permissions.appTools, BOT_THREADS_PERMISSION] } }, entry.draftHash)
    const digest = botManifestDigest(f.bots.publish(botId, saved.draftHash).permissions)
    f.bots.approve(botId, digest)
    f.bots.revoke(botId)
    await replies('r1', 'First.')
    expect(noticesOf(jobId!)).toEqual([])
    f.bots.approve(botId, digest)
    await replies('r1', 'First.')
    expect(noticesOf(jobId!)).toHaveLength(1)
    await f.bots.service.delete(botId, 'local')
    await replies('r2', 'Second.')
    expect(noticesOf(jobId!)).toHaveLength(1)
  })

  it('a subagent that works again after the job ended does not tell the old reply anew', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await replies('r1', 'Page A is fixed.', 'done')
    threads.set('t1', { status: 'subagents', title: 'Page A', result: 'Page A is fixed.', runId: 'r1' })
    const chat = f.store.activation(row(noticesOf(jobId!)[0]!.id).id)!.threadId!
    f.bots.launchedThreadChanged(chat, 't1')
    await flush()
    expect(f.store.listActivations(botId).filter((activation) => activation.idempotencyKey.startsWith('job:'))).toHaveLength(1)
  })

  it('a bot at a usage limit is given the newest reply once it can work again, with no line in the chat', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    f.store.db.transaction(() => f.store.setPaused(botId, 'usage_limit', new Date(f.clock.now + 60_000).toISOString()))
    await replies('r1', 'First.')
    expect(noticesOf(jobId!)).toEqual([])
    expect(chatOf(f, botId).filter((message) => message.kind === 'run_report')).toEqual([])
    f.store.db.transaction(() => f.store.setPaused(botId, null))
    await replies('r2', 'Second.')
    expect(noticesOf(jobId!).map((notice) => (notice.trigger as { input: string }).input.includes('Second.'))).toEqual([true])
  })
})

describe('a wake-up or a thread\'s message whose turn fails', () => {
  /** What starts the turn: its first turn, running, and words only its input has. */
  const starts = {
    'a wake-up on a thread': async () => {
      f.host.wakeThread = () => ({ state: 'running', title: 'Page A' })
      await f.bots.service.chatSend({ botId, text: 'Tell me when page A is done', clientRequestId: 'w1' })
      const owner = running()[0]!
      const { payload } = await start(f, owner.id)
      await f.bots.tools.wakes!.add(botId, owner.id, { brief: 'Look at page A.', event: { kind: 'thread', threadId: 't1' } })
      await finish(f, payload, 'completed', { text: 'I will.' })
      f.host.wakeThread = () => ({ state: 'idle', title: 'Page A', lastRun: { status: 'completed' } })
      f.bots.threadRunEnded('t1')
      await flush()
      for (const timer of f.timers.splice(0)) timer.fn()
      await flush()
      return 'Look at page A.'
    },
    'a message from a thread': async () => {
      await f.bots.threadMessage(botId, 't1', { message: 'Which color?', title: 'Page A', requestKey: 'q1' })
      await flush()
      return 'Which color?'
    }
  }
  const fails = async () => {
    const { payload } = await start(f, running()[0]!.id)
    await finish(f, payload, 'failed')
    f.clock.now += 1_000
  }
  const kinds = Object.keys(starts) as Array<keyof typeof starts>

  it.each(kinds)('%s is given once more, as the turn it was, and a second failure ends it', async (kind) => {
    const words = await starts[kind]()
    // The threads the turn may act on.
    const scopeOf = (id: string) => [...(f.bots as unknown as { assignedOwnerWork(botId: string, id: string): { threads: Set<string> } }).assignedOwnerWork(botId, id).threads]
    const first = running()[0]!
    const scope = scopeOf(first.id)
    await fails()
    const again = running()[0]!
    expect(again.id).not.toBe(first.id)
    expect(prompt(again.id)).toContain(words)
    expect(prompt(again.id)).toContain('Your turn that was given this failed.')
    expect(again.trigger).toEqual({ ...first.trigger, noticeAgain: { of: first.id, tries: 1 } })
    expect([again.provenance, again.readOutside, again.grantDigest, scopeOf(again.id)]).toEqual([first.provenance, first.readOutside, first.grantDigest, scope])
    // A thread's message is that turn's to answer now: a turn of the owner's beside it does not take it for unanswered.
    if (kind === 'a message from a thread') {
      const said = `bm_wake_threadmsg_t1_${first.id}`
      expect(f.store.message(said)).toBeDefined()
      expect(chatRowAnsweredElsewhere(f.store, botId, 'act_other', { activationId: null, sourceKey: `bm:${said}` })).toBe(true)
    }
    await fails()
    expect([...running(), ...queued()]).toEqual([])
  })

  it('is told what the failed turn had called, and does not set its follow-up twice', async () => {
    await starts['a wake-up on a thread']()
    const turn = running()[0]!
    const { payload } = await start(f, turn.id)
    const now = new Date(f.clock.now).toISOString()
    const call = (tool: string, idempotent: boolean) => {
      const invocationId = `${payload.runId}:${tool}`
      f.runs.tools.start({ invocationId, runId: payload.runId, attemptId: 'a1', tool, argsDigest: 'd', now, idempotent })
      f.runs.tools.commit(invocationId, now)
    }
    call('mcp__mousse__thread_send', false)
    call('mcp__mousse__thread_read', true)
    const followUp = { brief: 'Check again in ten minutes.' }
    const inTen = () => new Date(f.clock.now + 600_000).toISOString()
    const set = await f.bots.tools.wakes!.add(botId, turn.id, { ...followUp, dueAt: inTen() })
    await finish(f, payload, 'failed')
    f.clock.now += 1_000
    const again = running()[0]!
    expect(prompt(again.id)).toContain('do only what is left: thread_send.')
    await start(f, again.id)
    await expect(f.bots.tools.wakes!.add(botId, again.id, { ...followUp, dueAt: inTen() })).rejects.toMatchObject({ code: 'wake_pending' })
    // Another follow-up is its own.
    await f.bots.tools.wakes!.add(botId, again.id, { brief: 'Tell them about page B.', dueAt: inTen() })
    expect(f.store.waitingReminders(botId).map((wake) => wake.id)).toContain(set.wakeId)
    expect(f.store.waitingReminders(botId)).toHaveLength(2)
  })

  it('a follow-up set before is known when another notice leads the turn, and only when that notice\'s own turn set it', async () => {
    const brief = 'Check page A.'
    const inMinutes = (minutes: number) => new Date(f.clock.now + minutes * 60_000).toISOString()
    const setIn = (from: string, minutes: number, text = brief) => f.bots.tools.wakes!.add(botId, from, { brief: text, dueAt: inMinutes(minutes) })
    await starts['a message from a thread']()
    const first = running()[0]!
    const { payload } = await start(f, first.id)
    await setIn(first.id, 10)
    // The owner's turn beside it sets one with the words the notice's turn uses later.
    await f.bots.service.chatSend({ botId, text: 'Look at page B in an hour', clientRequestId: 'o1' })
    const owner = f.store.activationByKey('chat:o1')!
    const ownerTurn = await start(f, owner.id)
    await setIn(owner.id, 60, 'Check page B.')
    await finish(f, ownerTurn.payload, 'completed', { text: 'I will.' })
    // Another message waits: it leads the next turn, which takes the failed one in.
    f.clock.now += 1_000
    await f.bots.threadMessage(botId, 't2', { message: 'Done with B.', title: 'Page B', requestKey: 'q2' })
    await finish(f, payload, 'failed')
    const lead = running()[0]!
    expect(lead.idempotencyKey).toBe('threadmsg:t2:q2')
    expect(prompt(lead.id)).toContain('Which color?')
    const next = await start(f, lead.id)
    f.clock.now += 1_000
    await expect(setIn(lead.id, 10)).rejects.toMatchObject({ code: 'wake_pending' })
    await setIn(lead.id, 10, 'Check page B.')
    expect(f.store.waitingReminders(botId)).toHaveLength(3)
    // Nothing of it is kept once the notice was read.
    await finish(f, next.payload, 'completed', { text: '[SILENT]' })
    expect(f.store.all("SELECT key FROM bot_memory_state WHERE key LIKE 'wake-set:%'")).toEqual([])
  })

  it('a follow-up is known by each notice its turn read, also one read midway that outlives the first', async () => {
    const setIn = (from: string, minutes: number) => f.bots.tools.wakes!.add(botId, from, { brief: 'Check both pages.', dueAt: new Date(f.clock.now + minutes * 60_000).toISOString() })
    const kept = () => f.store.all("SELECT key FROM bot_memory_state WHERE key LIKE 'wake-set:%'").length
    await starts['a message from a thread']()
    await fails()
    // Its last try reads another message midway, sets the follow-up, and fails too.
    const last = running()[0]!
    const { payload, prepared } = await start(f, last.id)
    await f.bots.threadMessage(botId, 't2', { message: 'Done with B.', title: 'Page B', requestKey: 'q2' })
    const taken = prepared.steer!.take()!
    prepared.steer!.accepted(taken.token)
    await setIn(last.id, 10)
    // The same words at another time, in one turn, are two follow-ups it means.
    await setIn(last.id, 20)
    await finish(f, payload, 'failed')
    const alone = running()[0]!
    expect(alone.idempotencyKey).toBe('threadmsg:t2:q2')
    const next = await start(f, alone.id)
    f.clock.now += 1_000
    await expect(setIn(alone.id, 10)).rejects.toMatchObject({ code: 'wake_pending' })
    expect(f.store.waitingReminders(botId)).toHaveLength(2)
    expect(kept()).toBe(2)
    await finish(f, next.payload, 'completed', { text: '[SILENT]' })
    expect(kept()).toBe(0)
  })

  it('a thread\'s new message is never taken for an earlier one given again, whatever request it names', async () => {
    await starts['a message from a thread']()
    const first = running()[0]!
    await fails()
    const again = running()[0]!
    for (const requestKey of ['q1:again', 'q1:again1', again.idempotencyKey.slice('threadmsg:t1:'.length) + 'x'])
      expect(await f.bots.threadMessage(botId, 't1', { message: `New: ${requestKey}`, title: 'Page A', requestKey })).toMatchObject({ replayed: false })
    expect(queued().filter((turn) => !isNoticeAgain(turn))).toHaveLength(3)
    expect(f.store.noticeTurnsAgain(first.id)).toEqual([again.id])
    // The same request again is the same message still.
    expect(await f.bots.threadMessage(botId, 't1', { message: 'Which color?', title: 'Page A', requestKey: 'q1' })).toMatchObject({ replayed: true })
  })

  it.each(kinds)('%s the owner stopped is not given again', async (kind) => {
    await starts[kind]()
    const turn = running()[0]!
    await start(f, turn.id)
    await f.bots.stopChat(botId, turn.id, 'local')
    await flush()
    expect(row(turn.id).status).toBe('cancelled')
    expect([...running(), ...queued()]).toEqual([])
  })

  it('a retry an older build queued still leaves the owner\'s message to Resume', async () => {
    const { jobIds: [jobId] } = await handOff([{ threadId: 't1', title: 'Page A' }], 'm1')
    await threadEnds('t1', 'Page A is fixed.')
    const limit = { outcome: { error: 'provider_usage_limit', usageLimitUntil: new Date(f.clock.now + 3_600_000).toISOString() } }
    const notice = await start(f, running()[0]!.id)
    await f.bots.service.chatSend({ botId, text: 'Are you there?', clientRequestId: 'o1' })
    const owner = await start(f, f.store.activationByKey('chat:o1')!.id)
    await finish(f, owner.payload, 'failed', limit)
    await finish(f, notice.payload, 'failed', limit)
    // As the build before saved it: marked in its key alone.
    f.store.run("UPDATE bot_activations SET idempotency_key = ?, trigger_json = json_remove(trigger_json, '$.noticeAgain') WHERE id = ?", `job:${jobId}:act_old:again1`, queued()[0]!.id)
    f.limited.clear()
    await f.bots.resumeBot(botId)
    await flush()
    expect(running().map((turn) => prompt(turn.id).includes('Are you there?'))).toEqual(expect.arrayContaining([true, false]))
    expect(running()).toHaveLength(2)
  })

  it.each(kinds.flatMap((kind) => [[kind, 'before'], [kind, 'after']] as const))('%s at a usage limit, the owner\'s message meeting it %s: Resume brings each once', async (kind, order) => {
    const words = await starts[kind]()
    const limit = { outcome: { error: 'provider_usage_limit', usageLimitUntil: new Date(f.clock.now + 3_600_000).toISOString() } }
    const notice = await start(f, running()[0]!.id)
    // Both run side by side, and either may meet the limit first.
    await f.bots.service.chatSend({ botId, text: 'Are you there?', clientRequestId: 'o1' })
    const owner = await start(f, f.store.activationByKey('chat:o1')!.id)
    for (const { payload } of order === 'before' ? [owner, notice] : [notice, owner]) {
      await finish(f, payload, 'failed', limit)
      f.clock.now += 1_000
    }
    expect(f.store.activationByKey('chat:o1')).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
    expect(running()).toEqual([])
    f.limited.clear()
    await f.bots.resumeBot(botId)
    await flush()
    const texts = running().map((turn) => prompt(turn.id))
    expect(texts.filter((text) => text.includes(words) && text.includes('Your turn that was given this failed.'))).toHaveLength(1)
    expect(texts.filter((text) => text.endsWith('\n\nAre you there?'))).toHaveLength(1)
    expect(texts).toHaveLength(2)
  })
})
