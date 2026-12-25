import { getDefaultSettings } from '../../src/shared/settings'
/**
 * The ledger of work a bot hands to its owner's threads (docs/plans/bot-context.md §16): one row per job with who asked
 * and what, a notice turn in the bot's chat with a capped report and the thread's link when the thread finishes or
 * waits for a person (once per change), a line instead when the bot is paused, and the row still there days later.
 * The tools that open a job are in tests/run/botThreadTools.test.ts; the pack's ledger lines in
 * tests/bots/memory/botChatEpochPack.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { jobResultOf, type JobThreadView } from '../../src/mms/bots/jobs'
import type { ChatMessage } from '../../src/shared/types'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

describe('a job\'s answer and its one line', () => {
  const row = (role: ChatMessage['role'], content: string, turnId?: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: `${role}:${content}`, role, content, timestamp: '', ...(turnId ? { turnId } : {}), ...extra })
  // An earlier turn r0 whose reply opens with words the new run's progress line repeats.
  const earlier = [row('user', 'Fix page A', 'r0'), row('assistant', 'Looking at the logs now. Fixed page A: the redirect was wrong.', 'r0')]

  it.each([
    // The run wrote a progress line, then its final reply (the one carrying its id): the final reply is the answer.
    ['a progress line, then the reply', [...earlier, row('user', 'Fix page B', 'r1'), row('assistant', 'Looking at the logs now.'), row('assistant', 'Fixed page B.', 'r1')], 'Looking at the logs now.\n\nFixed page B.', 'Fixed page B.'],
    // The final reply carries no id: the last reply after the message that opened the run.
    ['a reply without the run\'s id', [...earlier, row('user', 'Fix page B', 'r1'), row('assistant', 'Looking now.'), row('assistant', 'Fixed page B.')], undefined, 'Fixed page B.'],
    // Stopped after a progress line that opens the earlier turn's reply: its own line, never the earlier reply.
    ['a stopped run whose line opens an earlier reply', [...earlier, row('user', 'Fix page B', 'r1'), row('assistant', 'Looking at the logs now.'), row('system', 'Turn stopped.')], 'Looking at the logs now.', 'Looking at the logs now.'],
    // Stopped before it wrote anything: no answer, never the earlier turn's.
    ['a stopped run with no reply', [...earlier, row('user', 'Fix page B', 'r1'), row('system', 'Turn stopped.')], undefined, undefined],
    // The next run's messages are not this run's.
    ['a later run\'s reply', [row('user', 'Fix page B', 'r1'), row('user', 'And C', 'r2'), row('assistant', 'Fixed C.', 'r2')], undefined, undefined],
    // A run that left no message of its own: what it kept, or nothing; never the thread's last reply.
    ['no message of the run, a kept result', earlier, 'Fixed page B.', 'Fixed page B.'],
    ['no message of the run, nothing kept', earlier, '  ', undefined]
  ] as const)('the answer: %s', (_name, messages, recorded, answer) => {
    expect(jobResultOf(recorded, messages as readonly ChatMessage[], 'r1')).toBe(answer)
  })
})

describe('the ledger in the bot engine', () => {
  let f: BotFixture
  let botId: string
  const threads = new Map<string, JobThreadView>()
  const notices = (jobId: string) => f.store.get('SELECT notices FROM bot_jobs WHERE id = ?', jobId)?.notices
  const noticeTurns = () => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('job:'))

  beforeEach(async () => {
    f = botFixture()
    threads.clear()
    f.host.jobThread = (threadId) => threads.get(threadId)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Alpha', description: 'Help me with my work.', reply: 'Hello.' })).botId
  })
  afterEach(() => f.close())

  /** The owner asks in the chat; the turn hands the job to `threadId` as thread_create does, and ends. */
  async function handOff(text: string, threadId: string, clientRequestId: string, sent = 'Fix the login redirect in Web.') {
    await f.bots.service.chatSend({ botId, text, clientRequestId })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    const { jobId } = f.bots.openJob(botId, activation.id, { threadId, title: 'Fix the login page', project: 'Web', sent })
    threads.set(threadId, { status: 'running', title: 'Fix the login page' })
    await finish(f, payload, 'completed', { text: 'Started a thread for it.' })
    return jobId
  }

  // A chat turn's Stop: the bot's chat thread launched every job it ever handed off, so the Stop names the jobs that
  // turn started itself, and the bot's other jobs go on.
  it('the owner\'s Stop of a chat turn reaches only the jobs that turn handed off', async () => {
    const stops: Array<{ threadId: string; onlyLaunched?: readonly string[]; launchedSince?: string }> = []
    f.host.stopThread = (threadId, _starter, opts) => { stops.push({ threadId, ...opts }) }
    await handOff('Fix the login page in project Web', 't-earlier', 'm1')
    await f.bots.service.chatSend({ botId, text: 'Open bot threads in a side panel', clientRequestId: 'm2' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    f.bots.openJob(botId, activation.id, { threadId: 't-own', title: 'Side panel', project: 'Web', sent: 'Open bot threads in a side panel.' })
    await f.bots.service.chatStop(botId, undefined, 'local')
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    // Its recorded jobs, and any launch since the turn began whose job is not recorded yet.
    expect(stops).toEqual([{ threadId: activation.threadId, onlyLaunched: ['t-own'], launchedSince: activation.createdAt }])
  })

  describe('a thread whose worktree could not be set up: one failed notice with why, however the ledger hears of it', () => {
    const failure = { reason: 'Couldn\'t make the thread\'s worktree.', detail: 'fatal: \'C:/w/t\' already exists', retryable: true }
    const failedNotice = (jobId: string) => {
      const turns = noticeTurns()
      expect(turns).toHaveLength(1)
      const input = (turns[0]!.trigger as { input: string }).input
      expect(input).toContain('did not start: its worktree could not be set up')
      expect(input).toContain(`<quoted from="why it did not start">\n${failure.reason}`)
      expect(input).toContain('already exists')
      expect(input).toContain('Retry button')
      // The ledger keeps why as the job's line: Mousse's plain reason, not Git's output.
      expect(f.store.job(jobId)).toMatchObject({ state: 'failed', endedAt: expect.any(String), line: failure.reason })
      expect(notices(jobId)).toBe(1)
    }

    it('a paused bot keeps each notice, held, whichever way the ledger hears of it, once; Resume starts them', async () => {
      const settings = getDefaultSettings(); settings.experimental.botAsksFirstOff = false
      f.host.settings = { get: () => settings } as never
      const told = await handOff('Fix the login page in project Web', 't9', 'm9')
      const read = await handOff('Fix the signup page in project Web', 't10', 'm10')
      await f.bots.service.pause(botId)
      f.bots.jobSetupFailed(botId, told, failure)
      threads.set('t10', { status: 'failed', title: 'Fix the signup page', setupFailure: failure })
      f.bots.threadRunEnded('t10')
      f.bots.jobSetupFailed(botId, told, failure)
      f.bots.jobSetupFailed(botId, read, failure)
      await flush()
      // Held, not said: no turn starts and no line stands in for it.
      expect(noticeTurns().map((row) => row.status)).toEqual(['queued', 'queued'])
      // What a thread did comes from outside, also when the owner's own turn asked for the work.
      expect(noticeTurns().map((row) => row.readOutside)).toEqual([true, true])
      for (const [jobId, threadId] of [[told, 't9'], [read, 't10']]) {
        expect(chatOf(f, botId).filter((message) => message.kind === 'run_report' && message.text.includes(`mousse://thread/${threadId}`))).toEqual([])
        expect(f.store.job(jobId)).toMatchObject({ state: 'failed', line: failure.reason })
        expect(notices(jobId)).toBe(1)
      }
      await f.bots.service.resume(botId)
      await flush()
      expect(noticeTurns().filter((row) => row.status !== 'queued').length).toBeGreaterThan(0)
      expect(noticeTurns()).toHaveLength(2)
    })
  })

})
