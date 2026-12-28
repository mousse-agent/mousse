/**
 * Bot Phase 1 §5.3.2: the owner's chat is a `chat` lane on the bot's home thread. Each chat
 * activation starts from a cleared home context plus the frozen context pack; a wall shows a card
 * on the bot's reply and its answer continues the same activation on the thread's history. Every
 * chat row is journaled in its own transaction, capture runs after every dispatch, and a journal
 * that cannot be written makes the bot stuck rather than run unrecorded (bot-context.md §4).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import { browserTools } from '../../src/mms/run/mcp/appTools/browser'
import { botFixture, chatOf, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  ;({ botId } = await createBot(f, { name: 'Inbox Helper', reply: 'Hello, I read your inbox.' }))
})

afterEach(() => f.close())

const home = () => `thread:bot:${botId}`

/** A call of a thread tool: the chat uses "use your threads" itself, so without it the call is a wall asking for it. */
const threadCall = { kind: 'app' as const, tool: 'thread_create', args: {} }

/** The chat lane's activation that runs (or waits) now. */
const chatActivation = (statuses: Array<'running' | 'queued' | 'waiting_grant'> = ['running']) => f.store.laneActivations(botId, 'chat', statuses)[0]!

async function send(text: string, clientRequestId: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId })
  await flush()
  return message
}

describe('bots.chat.prepare', () => {
  it("makes the chat's thread ready on the agent its last turn used, and starts no turn", async () => {
    const prepareThread = vi.fn()
    f.host.prepareThread = prepareThread
    await send('hello', 'p1')
    await runDispatch(f, chatActivation().id)
    const messages = chatOf(f, botId).length
    f.bots.service.chatPrepare(botId)
    expect(prepareThread.mock.calls).toEqual([[f.store.registry(botId)!.homeThreadId, f.store.registry(botId)!.model!.selection.instanceId]])
    await flush()
    expect(f.store.laneActivations(botId, 'chat', ['running', 'queued'])).toEqual([])
    expect(chatOf(f, botId)).toHaveLength(messages)
    // A paused bot answers nothing, so nothing is started for it; one that is gone is refused.
    f.bots.service.pause(botId)
    f.bots.service.chatPrepare(botId)
    expect(prepareThread).toHaveBeenCalledTimes(1)
    expect(() => f.bots.service.chatPrepare('bot-ffffffffffff')).toThrow(/No bot/)
  })
})

// The time under a reply ("Worked for 12s") is what the bot worked for it, never how long after the owner's message it
// came. Inputs: a wait between two turns of one activation (the first posted its own message, or nothing), a wait for the
// owner inside a turn's call (one, two at once, a step in the turn's browser), and a message no turn wrote.
describe('how long the bot worked for a reply', () => {
  const HOUR = 3_600_000
  const times = () => chatOf(f, botId).slice(-2).map((row) => [row.text, row.workedMs])

  it('a reply hours after the message it answers says its own work, also in a chat on another device', async () => {
    const asked = await send('Start a thread for my notes', 'worked-1')
    const { id } = chatActivation()
    const { payload, prepared } = await start(f, id)
    f.clock.now += 20_000
    prepared.authority.check(threadCall)
    await finish(f, payload, 'interrupted', { text: 'May I use your threads?', outcome: { interruptedBy: 'bot_wall' } })
    f.clock.now += 7 * HOUR
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow')
    await flush()
    const next = await start(f, id, 2)
    f.clock.now += 12_000
    await finish(f, next.payload, 'completed', { text: 'Made it.' })
    expect(times()).toEqual([['May I use your threads?', 20_000], ['Made it.', 12_000]])
    const reply = chatOf(f, botId).at(-1)!
    expect(reply.replyTo?.id).toBe(asked.id)
    expect(remoteBotMessage(reply, botId).workedMs).toBe(12_000)
    expect(chatOf(f, botId).find((row) => row.id === asked.id)).not.toHaveProperty('workedMs')
  })

  it('a turn cut off before it said anything counts with the one that went on, without the hours between them', async () => {
    await send('Sort my notes', 'worked-2')
    const { id } = chatActivation()
    const { payload } = await start(f, id)
    f.clock.now += 30_000
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'daemon_restart' } })
    f.bots.close()
    f.clock.now += 7 * HOUR
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    const next = await start(f, id, 2)
    f.clock.now += 12_000
    await finish(f, next.payload, 'completed', { text: 'Sorted.' })
    expect(times()).toEqual([['Sort my notes', undefined], ['Sorted.', 42_000]])
  })

  it.each([
    ['one call', [[0, 50]]],
    ['two calls at once', [[0, 40], [10, 50]]]
  ])('a turn that waits for its owner in the middle leaves the wait out: %s', async (_what, waits) => {
    await send('What is the weather?', 'worked-3')
    const { payload, prepared } = await start(f, chatActivation().id)
    f.clock.now += 5_000
    const began = f.clock.now
    const answers = new Map<number, () => void>()
    const steps = waits.flatMap(([from, to], call) => [{ at: from!, call, asks: true }, { at: to!, call, asks: false }]).sort((a, b) => a.at - b.at)
    for (const step of steps) {
      f.clock.now = began + step.at * 60_000
      if (step.asks) void prepared.authority.waitsForOwner!(() => new Promise<void>((resolve) => answers.set(step.call, resolve)))
      else answers.get(step.call)!()
      await flush()
    }
    f.clock.now += 4_000
    await finish(f, payload, 'completed', { text: 'It rains.' })
    expect(times().at(-1)).toEqual(['It rains.', 9_000])
  })

  it('a turn that waits for its owner to act in its browser leaves that out too', async () => {
    await send('Book the table', 'worked-4')
    const { payload, prepared } = await start(f, chatActivation().id)
    f.clock.now += 5_000
    const owner = Promise.withResolvers<{ tabId: string; status: 'resumed' }>()
    const ask = browserTools({ browser: () => ({ requestHuman: () => owner.promise }) } as never).find((tool) => tool.name === 'browser_request_human')!
    const asked = ask.handler({ reason: 'Tick the box' }, { caller: { threadId: payload.threadId, runId: payload.runId }, turn: { bot: prepared.authority }, signal: new AbortController().signal } as never)
    await flush()
    f.clock.now += HOUR
    owner.resolve({ tabId: 'tab-1', status: 'resumed' })
    expect((await asked).isError).toBeFalsy()
    f.clock.now += 4_000
    await finish(f, payload, 'completed', { text: 'Booked.' })
    expect(times().at(-1)).toEqual(['Booked.', 9_000])
  })
})

describe('bots.chat.send', () => {
  it('a message sent at a wall stays queued through restart and runs after the owner answers the ask', async () => {
    await send('Start a thread for my notes', 'm1')
    const activation = chatActivation()
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.check(threadCall)
    await finish(f, payload, 'interrupted', { text: '', outcome: { interruptedBy: 'bot_wall' } })
    const askId = chatOf(f, botId).at(-1)!.ask!.askId
    // Words that read like an answer are not one: only the card's Allow or Not now answers it.
    const message = await send('yes, go ahead', 'm2')
    expect(f.store.escalation(askId)?.status).toBe('open')
    expect(chatOf(f, botId).find((row) => row.ask?.askId === askId)?.ask?.status).toBe('open')
    expect(f.store.dispatch(activation.id, 2)).toBeUndefined()
    // The message is saved as a turn of its own, waiting behind the walled one.
    const queued = f.store.activationByKey('chat:m2')!
    expect(message.activationId).toBe(queued.id)
    expect(queued.status).toBe('queued')
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    expect(f.store.escalation(askId)?.status).toBe('open')
    expect(f.store.activation(queued.id)?.status).toBe('queued')
    await f.bots.service.answer(botId, askId, 'allow')
    await flush()
    // The walled turn goes on with the tap alone; the message is not part of it.
    expect(f.store.dispatch(activation.id, 2)?.prompt.text).toBe('[Mousse] The owner allowed: use your threads. Continue.')
    expect(f.store.activation(queued.id)?.status).toBe('queued')
    await runDispatch(f, activation.id, 2, { text: 'Made it.' })
    await vi.waitFor(() => expect(f.store.activation(queued.id)?.status).toBe('running'))
    expect(f.store.dispatch(queued.id, 1)?.prompt.text).toBe('yes, go ahead')
  })

  it('a message the turn read before it stopped at its ask is not sent again after the tap, Not now or Allow', async () => {
    for (const answer of ['not_now', 'allow'] as const) {
      const { message } = await f.bots.service.chatAccept({ botId, text: 'Start a thread for my notes', clientRequestId: `${answer}-1` })
      await flush()
      const activationId = message.activationId!
      const running = await start(f, activationId)
      const steer = running.prepared.steer!
      steer.attached()
      // The bot asks and keeps going; the owner writes meanwhile, and the turn reads it as it works.
      running.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked.' })
      await f.bots.service.chatAccept({ botId, text: 'Call it Notes', clientRequestId: `${answer}-2` })
      const read = steer.take()!
      expect(read.text).toContain('Call it Notes')
      steer.accepted(read.token)
      await finish(f, running.payload, 'completed', { text: 'I need your threads first.' })
      expect(f.store.activation(activationId)?.status).toBe('waiting_grant')
      await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, answer)
      await flush()
      expect(f.store.dispatch(activationId, 2)?.kind).toBe('continue')
      expect(f.store.dispatch(activationId, 2)?.prompt.text).not.toContain('Call it Notes')
      await runDispatch(f, activationId, 2, { text: 'Done.' })
    }
  })

  // The owner writes again while the bot answers; the bot reads it once its first reply is written (row `t-table`). That
  // reply is only a draft: what the turn writes after it replaces it (issue #3714, rule 1), and it posts as it was when
  // the turn writes nothing more (rule 2). Inputs: what the turn writes after it (an answer; nothing, its last words
  // being that reply; that reply with an applet added; an empty row; only the silent marker), and whether the runtime
  // says its read cut the turn with no words after it.
  it.each([
    ['an answer after it', { text: 'Three hosts without Hetzner.', messageId: 't-answer' }, ['Three hosts without Hetzner.']],
    ['nothing after it', { text: 'Hourly VPS table', messageId: 't-table' }, ['Hourly VPS table']],
    ['only an applet added to its row', { text: 'Hourly VPS table\n\n[Prices applet]', messageId: 't-table' }, ['Hourly VPS table\n\n[Prices applet]']],
    ['an empty last row', { text: '', messageId: 't-empty' }, ['Hourly VPS table']],
    ['only the silent marker', { text: '[SILENT]', messageId: 't-silent' }, ['Hourly VPS table']],
    ['nothing after it, and the runtime says the read cut it', { text: 'Hourly VPS table', messageId: 't-table', unanswered: true }, []]
  ] as const)('a reply written before the owner\'s next message waits for the one reply that answers both (%s)', async (_label, end, replies) => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Search hourly VPS hosts', clientRequestId: `vps-${_label}` })
    await flush()
    const activationId = message.activationId!
    const running = await start(f, activationId)
    const steer = running.prepared.steer!
    steer.attached()
    const second = await f.bots.service.chatAccept({ botId, text: 'also hetzner raised prices', clientRequestId: `hetzner-${_label}` })
    const read = steer.take()!
    expect(read.text).toContain('Only your last reply this turn stays in the chat')
    steer.accepted(read.token, { messageId: 't-table', text: 'Hourly VPS table' })
    const posted = () => chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot').map((row) => row.text)
    expect(posted()).toEqual([])
    await finish(f, running.payload, 'completed', end)
    expect(posted()).toEqual(replies)
    const reply = chatOf(f, botId).find((row) => row.activationId === activationId && row.author === 'bot')
    if (reply) expect(chatOf(f, botId).findIndex((row) => row.id === reply.id)).toBeGreaterThan(chatOf(f, botId).findIndex((row) => row.id === second.message.id))
    // Cut with no words after the owner's message: the turn goes on to answer it, handed its draft as not sent.
    if ('unanswered' in end) {
      expect(f.store.dispatch(activationId, 2)?.prompt.text).toContain('Not sent yet: «Hourly VPS table»')
      expect(f.store.dispatch(activationId, 2)?.prompt.text).not.toContain('already reached them')
    } else expect(f.store.get('SELECT 1 FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, `draft:${activationId}`)).toBeUndefined()
  })

  // Two owner messages reach the same turn: each read makes the reply written by then the draft, in place of the one
  // before, and the turn's last row may be the second snapshot itself, be new, or be empty.
  it.each([
    ['the second snapshot is the last row', { text: 'Two have parking.', messageId: 't-2' }, 'Two have parking.'],
    ['a new last row', { text: 'One has parking and is by the park.', messageId: 't-3' }, 'One has parking and is by the park.'],
    ['nothing after the second', { text: '', messageId: 't-3' }, 'Two have parking.']
  ] as const)('two messages that reach one turn: only its last reply shows (%s)', async (_label, end, reply) => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Search flats near the park', clientRequestId: `flats-${_label}` })
    await flush()
    const activationId = message.activationId!
    const running = await start(f, activationId)
    const steer = running.prepared.steer!
    steer.attached()
    await f.bots.service.chatAccept({ botId, text: 'with parking', clientRequestId: `parking-${_label}` })
    const first = steer.take()!
    steer.accepted(first.token, { messageId: 't-1', text: 'Found three flats.' })
    await f.bots.service.chatAccept({ botId, text: 'and near a park', clientRequestId: `park-${_label}` })
    const second = steer.take()!
    steer.accepted(second.token, { messageId: 't-2', text: 'Two have parking.' })
    await finish(f, running.payload, 'completed', end)
    expect(chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot').map((row) => row.text)).toEqual([reply])
  })

  // A reply that hands over a file is a finished answer: it is posted when the owner's next message reaches the turn, and
  // what the turn writes after it follows as a message of its own. A reply held after it is not lost with it.
  it.each([
    ['an answer after it', 'completed', { text: 'Quiz is next.', messageId: 't-2' }, ['Your plan: plan.md', 'Quiz is next.']],
    ['nothing after it', 'completed', { text: 'Your plan: [plan.md](plan.md)', messageId: 't-1' }, ['Your plan: plan.md']],
    ['only the silent marker', 'completed', { text: '[SILENT]', messageId: 't-2', earlier: { text: 'Your plan: [plan.md](plan.md)', messageId: 't-1' } }, ['Your plan: plan.md']],
    ['a held reply, then a failure', 'failed', { outcome: { error: 'boom' } }, ['Your plan: plan.md', 'And the quiz?']]
  ] as const)('a reply that hands over a file is posted before the owner\'s next message is answered (%s)', async (label, status, end, replies) => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Write a plan', clientRequestId: `plan-${label}` })
    await flush()
    const activationId = message.activationId!
    const running = await start(f, activationId)
    const steer = running.prepared.steer!
    steer.attached()
    writeFileSync(join(f.bots.filesFolder(botId), 'plan.md'), 'Day 1')
    await f.bots.service.chatAccept({ botId, text: 'and a quiz', clientRequestId: `quiz-${label}` })
    const doing = (...rows: Array<[string, string]>) => {
      f.bots.stepStarted(running.payload.threadId, () => [...rows.map(([id, content]) => ({ id, role: 'assistant' as const, content, timestamp: '' })), { id: 'step', role: 'system' as const, kind: 'tool_call' as const, content: '', timestamp: '' }], undefined)
      return f.bots.liveActivity(botId)?.status
    }
    expect(doing(['t-0', 'Writing the plan'])).toBe('Writing the plan')
    steer.accepted(steer.take()!.token, { messageId: 't-1', text: 'Your plan: [plan.md](plan.md)' })
    const posted = () => chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot' && row.kind === 'text')
    expect(posted()).toMatchObject([{ text: 'Your plan: plan.md', replyTo: { id: message.id }, attachments: [{ name: 'plan.md' }] }])
    // The plan is in the chat now, so the typing dots say neither that it is written nor its words; its next words they do.
    expect(doing(['t-0', 'Writing the plan'], ['t-1', 'Your plan: [plan.md](plan.md)'])).toBeUndefined()
    expect(doing(['t-1', 'Your plan: [plan.md](plan.md)'], ['t-n', 'Writing the quiz'])).toBe('Writing the quiz')
    if (status === 'failed') {
      await f.bots.service.chatAccept({ botId, text: 'hello?', clientRequestId: `hello-${label}` })
      steer.accepted(steer.take()!.token, { messageId: 't-2', text: 'And the quiz?' })
    }
    await finish(f, running.payload, status, end)
    expect(posted().map((row) => row.text)).toEqual(replies)
  })

  it.each([
    ['its file moved since', '', ['Your plan: plan.md']],
    ['the turn made an applet since', '\n\n```mousse-applet\n{}\n```', ['Your plan: plan.md', '```mousse-applet\n{}\n```']]
  ])('a reply posted before the owner\'s next message is not posted again when the turn ends on it (%s)', async (label, added, replies) => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Write a plan', clientRequestId: `plan-${label}` })
    await flush()
    const running = await start(f, message.activationId!)
    const steer = running.prepared.steer!
    steer.attached()
    const drafts = join(f.bots.filesFolder(botId), 'drafts')
    mkdirSync(drafts)
    writeFileSync(join(drafts, 'plan.md'), 'Day 1')
    const text = 'Your plan: [plan.md](drafts/plan.md)'
    await f.bots.service.chatAccept({ botId, text: 'move drafts to archive', clientRequestId: `move-${label}` })
    steer.accepted(steer.take()!.token, { messageId: 't-1', text })
    renameSync(drafts, join(f.bots.filesFolder(botId), 'archive'))
    await finish(f, running.payload, 'completed', { text: text + added, messageId: 't-1' })
    expect(chatOf(f, botId).filter((row) => row.activationId === message.activationId && row.author === 'bot').map((row) => row.text)).toEqual(replies)
  })

  it.each([
    ['after its words', 'Your budget: [budget.csv](budget.csv)\n\n```mousse-applet\n{}\n```', 'Your budget: budget.csv\n\n[Applet]', '```mousse-applet\n{}\n```'],
    ['before its words', '~~~ mousse-applet\n{}\n~~~\nThe same as a sheet: [budget.csv](budget.csv)', '[Applet]\nThe same as a sheet: budget.csv', '~~~ mousse-applet\n{}\n~~~']
  ])('a reply with a file and an applet %s is posted at once, and its applet alone once the turn that publishes it ends', async (label, text, early, applet) => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Write a budget', clientRequestId: `budget-${label}` })
    await flush()
    const running = await start(f, message.activationId!)
    const steer = running.prepared.steer!
    steer.attached()
    writeFileSync(join(f.bots.filesFolder(botId), 'budget.csv'), 'rent,1')
    await f.bots.service.chatAccept({ botId, text: 'thanks', clientRequestId: `thanks-${label}` })
    steer.accepted(steer.take()!.token, { messageId: 't-1', text })
    const posted = () => chatOf(f, botId).filter((row) => row.activationId === message.activationId && row.author === 'bot')
    expect(posted()).toMatchObject([{ text: early, attachments: [{ name: 'budget.csv' }] }])
    await finish(f, running.payload, 'completed', { text, messageId: 't-1' })
    expect(posted().map((row) => [row.text.split('\n\nApplet unavailable')[0]!.trim(), row.attachments?.length ?? 0])).toEqual([[early, 1], [applet, 0]])
  })

  it('a reply posted before the owner\'s next message whose file is missing keeps its words, and the turn\'s last reply says the file is missing', async () => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Write a plan', clientRequestId: 'plan-gone' })
    await flush()
    const running = await start(f, message.activationId!)
    const steer = running.prepared.steer!
    steer.attached()
    await f.bots.service.chatAccept({ botId, text: 'when do we meet?', clientRequestId: 'meet-gone' })
    steer.accepted(steer.take()!.token, { messageId: 't-1', text: 'Your plan covers three days: [plan.md](plan.md)' })
    await finish(f, running.payload, 'completed', { text: 'At three.', messageId: 't-2' })
    const [plan, last, ...more] = chatOf(f, botId).filter((row) => row.activationId === message.activationId && row.author === 'bot').map((row) => row.text)
    expect(plan).toBe('Your plan covers three days: plan.md')
    expect(last).toMatch(/deliver an attachment[\s\S]*At three\./)
    expect(more).toEqual([])
  })

  it('a chat cleared while its turn took in the next message gets nothing more of that turn', async () => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Write a plan', clientRequestId: 'plan-cleared' })
    await flush()
    const { steer } = (await start(f, message.activationId!)).prepared
    steer!.attached()
    writeFileSync(join(f.bots.filesFolder(botId), 'plan.md'), 'Day 1')
    await f.bots.service.chatAccept({ botId, text: 'and a quiz', clientRequestId: 'quiz-cleared' })
    const { token } = steer!.take()!
    await f.bots.service.chatClear(botId, 'local')
    steer!.accepted(token, { messageId: 't-1', text: 'Your plan: [plan.md](plan.md)' })
    expect(chatOf(f, botId)).toEqual([])
  })

  it('a reply the owner\'s next message reached is posted when the turn then fails', async () => {
    const { message } = await f.bots.service.chatAccept({ botId, text: 'Search hourly VPS hosts', clientRequestId: 'vps-fails' })
    await flush()
    const activationId = message.activationId!
    const running = await start(f, activationId)
    const steer = running.prepared.steer!
    steer.attached()
    await f.bots.service.chatAccept({ botId, text: 'also hetzner raised prices', clientRequestId: 'hetzner-fails' })
    const read = steer.take()!
    steer.accepted(read.token, { messageId: 't-table', text: 'Hourly VPS table' })
    await finish(f, running.payload, 'failed', { outcome: { error: 'boom' } })
    expect(chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot' && row.kind === 'text').map((row) => row.text)).toEqual(['Hourly VPS table'])
  })

  it('a message saved just before Mousse stops is still answered: its activation is queued with it', async () => {
    const stopped = vi.spyOn(f.bots, 'startQueuedChat').mockRejectedValueOnce(new Error('Mousse stopped'))
    await expect(f.bots.service.chatSend({ botId, text: 'What came in today?', clientRequestId: 'm1' })).rejects.toThrow('Mousse stopped')
    stopped.mockRestore()
    const queued = f.store.activationByKey('chat:m1')!
    expect(queued).toMatchObject({ lane: 'chat', status: 'queued', trigger: { input: 'What came in today?' } })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ author: 'owner', text: 'What came in today?', activationId: queued.id })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush()
    expect(f.store.activation(queued.id)?.status).toBe('running')
  })

  it('a reply or run report Mousse stopped before writing is written at startup, once', async () => {
    const engine = f.bots as unknown as { postReply: (...args: unknown[]) => void }
    const postReply = engine.postReply
    engine.postReply = () => {}
    await send('What came in today?', 'm1')
    const chat = chatActivation()
    await runDispatch(f, chat.id, 1, { text: 'Two invoices.' })
    const run = await f.bots.activate({ botId, input: 'Check the inbox', clientRequestId: 'r1' })
    await runDispatch(f, run.id, 1, { text: 'Nothing new.' })
    engine.postReply = postReply
    expect(f.store.activation(chat.id)?.status).toBe('done')
    expect(f.store.message(`bm_${chat.id}_d1`)).toBeUndefined()
    for (let restart = 0; restart < 2; restart++) {
      f.bots.close()
      f.bots = new BotEngine(f.host)
      await f.bots.reconcileOnStartup()
    }
    expect(chatOf(f, botId).filter((message) => message.activationId === chat.id || message.activationId === run.id).map((message) => [message.kind, message.text]))
      .toEqual([['text', 'What came in today?'], ['text', 'Two invoices.'], ['run_report', 'Nothing new.']])
  })

  // An older build never showed the report of work on a saved request: a chat turn of its own (`job:work-reply:…`)
  // rewrote it, and the `managed-work:` mark stayed until that reply posted. After the update, startup posts the report
  // only for work no rewrite answered for (review R3). Inputs: the rewrite posted its reply; it waited to start; there was
  // none (work of this build whose report Mousse stopped before writing).
  it.each(['posted', 'queued', 'none'] as const)('after an update, a managed job\'s report is posted at startup only when no older rewrite answered for it (%s)', async (rewrite) => {
    const engine = f.bots as unknown as { postReply: (...args: unknown[]) => void }
    const postReply = engine.postReply
    engine.postReply = () => {}
    const run = await f.bots.activate({ botId, input: 'Find a soup recipe', clientRequestId: `soup-${rewrite}` })
    await runDispatch(f, run.id, 1, { text: 'Tomato soup, 30 minutes.' })
    engine.postReply = postReply
    f.store.run("UPDATE bot_activations SET trigger_json = json_set(trigger_json, '$.kind', 'work', '$.title', 'Soup', '$.from', id, '$.managedAsk', 'ask_older') WHERE id = ?", run.id)
    const rewriteId = `act_${randomUUID()}`
    if (rewrite !== 'none') f.store.db.transaction(() => f.bots.queueChatInTx(botId, `job:work-reply:${run.id}:1`, 'The work for your owner ended. Its findings follow.', rewriteId, undefined, { starter: 'local' }))
    if (rewrite === 'posted') {
      f.store.moveActivation(rewriteId, ['queued'], 'done')
      f.bots.chat.post({ botId, author: 'bot', kind: 'text', text: 'Here is what I found: tomato soup.', activationId: rewriteId, lane: 'chat' })
    } else if (rewrite === 'queued') f.store.run("INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, 'ask_older')", botId, `managed-work:${run.id}`)
    for (let restart = 0; restart < 2; restart++) {
      f.bots.close()
      f.bots = new BotEngine(f.host)
      await f.bots.reconcileOnStartup()
      await flush()
    }
    const answers = chatOf(f, botId).filter((message) => message.author === 'bot' && (message.activationId === run.id || message.activationId === rewriteId)).map((message) => message.text)
    expect(answers).toEqual(rewrite === 'posted' ? ['Here is what I found: tomato soup.'] : ['Tomato soup, 30 minutes.'])
    if (rewrite === 'queued') expect(f.store.activation(rewriteId)?.status).toBe('cancelled')
    expect(f.store.get("SELECT 1 FROM bot_memory_state WHERE key GLOB 'managed-work:*'")).toBeUndefined()
  })

  it('each chat row and its journal row share one transaction; the owner\'s row is journaled before any dispatch starts', async () => {
    const dispatchesAtAppend: Array<{ kind: string; started: number }> = []
    const append = f.host.journal!.appendInTx.bind(f.host.journal)
    f.host.journal!.appendInTx = (tx, row) => {
      dispatchesAtAppend.push({ kind: row.kind, started: Number(f.store.get('SELECT COUNT(*) AS n FROM bot_dispatches WHERE started_at IS NOT NULL')?.n ?? 0) })
      append(tx, row)
    }
    const startedBefore = Number(f.store.get('SELECT COUNT(*) AS n FROM bot_dispatches WHERE started_at IS NOT NULL')?.n ?? 0)
    const message = await send('Hello', 'm1')
    expect(f.journal.find((row) => row.kind === 'owner_msg' && row.sourceKey === `bm:${message.id}`)).toMatchObject({ botId, who: 'owner', text: 'Hello', lane: 'chat' })
    expect(dispatchesAtAppend.find((entry) => entry.kind === 'owner_msg')?.started).toBe(startedBefore)
    await runDispatch(f, chatActivation().id, 1, { text: 'Hi!' })
    const reply = chatOf(f, botId).at(-1)!
    expect(f.journal.find((row) => row.sourceKey === `bm:${reply.id}`)).toMatchObject({ kind: 'bot_msg', who: 'bot', text: 'Hi!' })
    expect(f.outsideTx).toEqual([])
  })

  it('capture runs after every dispatch end: settled, wall, failed and stopped', async () => {
    f.afterDispatch.length = 0
    await send('one', 'm1')
    await runDispatch(f, chatActivation().id, 1, { text: 'ok' })
    await send('two', 'm2')
    const walled = chatActivation()
    const wall = await start(f, walled.id)
    wall.prepared.authority.check(threadCall)
    await finish(f, wall.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    await f.bots.service.chatStop(botId, undefined, 'local')
    await send('three', 'm3')
    await runDispatch(f, chatActivation().id, 1, { status: 'failed', outcome: { error: 'provider_error' } })
    await send('four', 'm4')
    const stopping = chatActivation()
    const stopped = await start(f, stopping.id)
    await f.bots.service.chatStop(botId, undefined, 'local')
    await finish(f, stopped.payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    expect(f.afterDispatch.map((entry) => entry.endedBy)).toEqual(['settled', 'wall', 'failed', 'stopped'])
    expect(f.afterDispatch.every((entry) => entry.lane === 'chat' && entry.threadId === home())).toBe(true)
    // A chat failure says what failed in plain words, even with no message of its own.
    expect(chatOf(f, botId).some((message) => message.kind === 'error' && message.error?.text === 'The provider failed, so I stopped. Try again.')).toBe(true)
  })

  it('a journal that cannot be written makes the bot stuck; nothing more runs until Resume', async () => {
    await send('one', 'm1')
    const first = chatActivation()
    f.journalFails.capture = true
    await runDispatch(f, first.id, 1, { text: 'ok' })
    expect(f.store.activation(first.id)).toMatchObject({ status: 'failed', endReason: 'bot_journal_failed' })
    expect(f.bots.service.get(botId).summary).toMatchObject({ state: 'stuck', stateText: 'Needs you: I can\'t save my work. Free some disk space.' })
    f.journalFails.capture = false
    await send('two', 'm2')
    const queued = f.store.laneActivations(botId, 'chat', ['queued'])
    expect(queued).toHaveLength(1)
    expect(f.store.dispatch(queued[0]!.id, 1)).toBeUndefined()
    await f.bots.service.resume(botId)
    await flush()
    expect(f.store.activation(queued[0]!.id)?.status).toBe('running')
    expect(f.bots.service.get(botId).summary.error).toBeUndefined()
  })

  it('two sends of one request at once (a device sending again before the first answered) save it once, reach the running turn once and keep one copy of its file', async () => {
    const first = await f.bots.service.chatAccept({ botId, text: 'First', clientRequestId: 'twice-1' })
    await flush()
    const running = await start(f, first.message.activationId!)
    const steer = running.prepared.steer!
    steer.attached()
    writeFileSync(join(f.base, 'list.txt'), 'milk, eggs')
    const input = { botId, text: 'Use this list', attachments: [{ name: 'list.txt', path: join(f.base, 'list.txt') }], clientRequestId: 'twice-2' }
    const [one, two] = await Promise.all([f.bots.service.chatAccept(input), f.bots.service.chatAccept(input)])
    expect(two.message.id).toBe(one.message.id)
    expect(chatOf(f, botId).filter((row) => row.clientRequestId === 'twice-2')).toHaveLength(1)
    const steered = [steer.take(), steer.take()].map((taken) => taken?.text ?? '').join('\n')
    expect(steered.split('Use this list').length - 1).toBe(1)
    const saved = one.message.attachments![0]!.path
    expect(readdirSync(dirname(saved))).toEqual([basename(saved)])
    await finish(f, running.payload, 'completed', { text: 'Done.' })
  })
})

describe('bots.chat.send answers once the message is saved', () => {
  /** Holds every chat start until `release`, as a slow internet check or provider start would. */
  function holdStarts() {
    const real = f.bots.startQueuedChat.bind(f.bots)
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    f.bots.startQueuedChat = async (...args) => { calls += 1; await released; return real(...args) }
    return { release, calls: () => calls }
  }

  it('a second message while the first turn is still starting joins it; the same request again adds nothing', async () => {
    const held = holdStarts()
    await f.bots.service.chatAccept({ botId, text: 'First', clientRequestId: 'a1' })
    await f.bots.service.chatAccept({ botId, text: 'Second', clientRequestId: 'a2' })
    const again = await f.bots.service.chatAccept({ botId, text: 'Second', clientRequestId: 'a2' })
    expect(chatOf(f, botId).filter((row) => row.author === 'owner').map((row) => row.text)).toEqual(['First', 'Second'])
    expect(again.message.clientRequestId).toBe('a2')
    held.release()
    await flush()
    const turns = f.store.listActivations(botId).filter((row) => row.lane === 'chat' && row.status !== 'done')
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ status: 'running', trigger: { input: 'First' } })
    expect(chatOf(f, botId).filter((row) => row.author === 'owner').every((row) => row.activationId === turns[0]!.id)).toBe(true)
  })
})

describe('startup', () => {
  it('catch-up runs before anything is admitted, and no schedule ticks before the startup pass', async () => {
    const g = botFixture()
    try {
      const { botId: id } = await createBot(g, { name: 'Ticker', reply: 'hi' })
      const { scheduleId } = g.bots.addSchedule(id, { when: { kind: 'interval', minutes: 5 }, prompt: 'check' }, 'owner')
      const fresh = new (g.bots.constructor as new (host: typeof g.host) => typeof g.bots)(g.host)
      g.journal.length = 0
      const occurrence = { botId: id, scheduleId, prompt: 'check', occurrenceAt: new Date(g.clock.now).toISOString() }
      // Before the startup pass the occurrence stays due: nothing is inserted.
      expect(fresh.runScheduledOccurrence(occurrence)).toEqual({ kind: 'not_ready' })
      expect(g.store.listActivations(id).filter((row) => row.lane === 'run')).toEqual([])
      await fresh.reconcileOnStartup()
      expect(g.journal[0]).toMatchObject({ sourceKey: 'catchUp' })
      expect(fresh.runScheduledOccurrence(occurrence)).toMatchObject({ kind: 'started' })
      fresh.close()
    } finally {
      g.close()
    }
  })
})

describe('the final message after capture (review)', () => {
  it('a reply whose final message arrives while capture runs still carries it', async () => {
    const { botId } = await createBot(f, { name: 'Penny', reply: 'Hello.' })
    await f.bots.service.chatSend({ botId, text: 'what is new?', clientRequestId: 'late-1' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    // The run's terminal event settles first (no text); the executor's text follows during capture.
    f.runs.markTerminal(payload.runId, 'completed')
    f.bots.settleRun(payload.runId)
    f.bots.settle(payload, { text: 'Two new invoices.' })
    await flush()
    expect(chatOf(f, botId).at(-1)).toMatchObject({ author: 'bot', kind: 'text', text: 'Two new invoices.' })
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'done', result: 'Two new invoices.' })
  })
})

describe('chat turns at their edges (review round 2)', () => {
  it('a run is copied into the journal again after its last write, and at the next tick until a copy works', async () => {
    await f.bots.reconcileOnStartup()
    const synced: string[] = []
    let fail = true
    f.host.journal!.syncThread = async (ref) => {
      if (fail) throw new Error('thread not readable yet')
      synced.push(`${ref.threadId}:${ref.lane}:${ref.activationId}`)
    }
    const activation = await f.bots.activate({ botId, input: 'Report', clientRequestId: 'r1' })
    const { payload } = await start(f, activation.id)
    await finish(f, payload, 'completed', { text: 'Report.' })
    // The executor's settle (after the thread's last write) copies the thread once more.
    f.bots.settle(payload, { text: 'Report.' })
    await flush()
    expect(synced).toEqual([])
    fail = false
    await f.tickSchedules(new Date(f.clock.now))
    await flush()
    const thread = f.store.activation(activation.id)!.threadId!
    expect(synced).toContain(`${thread}:run:${activation.id}`)
    const copies = synced.length
    await f.tickSchedules(new Date(f.clock.now))
    await flush()
    expect(synced).toHaveLength(copies)
  })
})
