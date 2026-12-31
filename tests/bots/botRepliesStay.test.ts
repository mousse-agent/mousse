/**
 * What a bot writes to its owner stays (docs/plans/bot-one-person.md, "What the owner read stays"): every finished text of
 * its chat turn is one message, in the place its owner read it, quoting the message it answered, however the turn goes on
 * or ends; and nothing comes between the owner's message and its answer. Over a real engine and a real `bots.db`, with
 * the turn's rows as its thread has them.
 *
 * Inputs: when the owner writes (after a finished answer; in the middle of one; before the first word; twice), when the
 * turn reads it (at once, at a step, only once it ended), what follows (an answer; nothing; the silent marker; a Stop, a
 * Pause, a failure, no internet, a restart; words that come after the wait for them), what the words carry (a file, an
 * applet, a card, a permission), and what else posts meanwhile (reports, a notice, a reminder at its time) while the owner
 * types, once they sent, for longer than `BOT_UPDATE_HOLD_MS`, and when the turn ends at a card, a Stop or a failure.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotTurnWords } from '../../src/mms/bots/activation/dispatcher'
import { keepReplyCard } from '../../src/mms/bots/chat/replyCards'
import { BOT_UPDATE_HOLD_MS, type BotChatMessage } from '../../src/shared/bots/personal/chat'
import type { ChatMessage } from '../../src/shared/types'
import { BOT_OFFLINE_STALL_MS, BOT_OFFLINE_WATCH_MS } from '../../src/mms/bots/activation/BotEngine'
import { botFixture, chatOf, createBot, finish, flush, scriptedInternet, start, type BotFixture } from './botFixture'
import { earlierMention, mentionId } from './earlierGroupTurns'

let f: BotFixture
let botId: string
/** The bot's messages as windows were told of them, in order, each once more when it changes. */
let told: BotChatMessage[]

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
  listen()
})
afterEach(() => f.close())

function listen() {
  told = []
  f.bots.events.on('message', (event: { botId: string; message: BotChatMessage }) => { if (event.botId === botId) told.push(event.message) })
}

/** A reply with an applet, as its runtime writes it. */
const APPLET = `The sheet:\n\n\`\`\`mousse-applet\n${JSON.stringify({ schemaVersion: 1, title: 'Flat', description: 'Free', html: '<p>Free</p>', css: '', js: '' })}\n\`\`\``
const now = () => new Date(f.clock.now).toISOString()
let sent = 0
async function owner(text: string) {
  f.clock.now += 1_000
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: `o-${sent += 1}` })
  await flush()
  return message
}

/** The chat after the bot's hello, as it reads: who wrote it, its words, and the message it quotes. */
const chat = () => chatOf(f, botId).slice(1).filter((row) => row.kind !== 'error').map((row) => `${row.author === 'owner' ? 'O' : 'B'}: ${row.text}${row.cut ? ' (cut)' : ''}${row.replyTo ? ` → ${row.replyTo.text}` : ''}`)
const rows = (text: string) => chatOf(f, botId).filter((row) => row.text === text)

/** The owner's chat turn as its runtime writes it: every text is a row of the thread, dated by its first word. */
async function turn(activationId: string, n = 1) {
  const { payload, prepared } = await start(f, activationId, n)
  prepared.steer!.attached()
  const written: Array<BotTurnWords & { open?: true }> = []
  let id = 0
  const closed = () => written.filter((words) => !words.open).map(({ open: _open, ...words }) => words)
  const saved = () => written.map(({ open, ...words }) => ({ ...words, ...(open ? { cut: true as const } : {}) }))
  f.host.threadWords = (threadId, runId) => payload.threadId === threadId && payload.runId === runId ? saved() : []
  return {
    payload, prepared, activationId,
    /** A finished text. */
    says(text: string) {
      f.clock.now += 1_000
      written.push({ messageId: `t-${n}-${id += 1}`, text, since: now() })
    },
    /** A text it is still writing: `done` closes it. */
    begins(text: string) {
      this.says(text)
      const words = written.at(-1)!
      words.open = true
      return { done: (whole = text) => { words.text = whole; delete words.open } }
    },
    /** It makes a call. */
    steps() {
      f.clock.now += 1_000
      const messages: ChatMessage[] = closed().map((words) => ({ id: words.messageId, role: 'assistant', content: words.text, timestamp: words.since, turnId: payload.runId }))
      f.bots.stepStarted(payload.threadId, () => [...messages, { id: 'step', role: 'system', kind: 'tool_call', content: '', timestamp: now(), turnId: payload.runId }], undefined)
    },
    /** It reads what the owner sent since. */
    reads() {
      f.clock.now += 1_000
      const taken = prepared.steer!.take()!
      prepared.steer!.accepted(taken.token, closed())
      return taken.text
    },
    /** The run ends, on its last text; cut there when it did not finish it. */
    async ends(status: 'completed' | 'failed' | 'interrupted' = 'completed', options: { text?: string; unanswered?: boolean; by?: 'user' } = {}) {
      f.clock.now += 1_000
      const all = saved()
      const last = all.at(-1)
      await finish(f, payload, status, {
        ...(status === 'completed' ? { text: options.text ?? last?.text ?? '', ...(last && options.text === undefined ? { messageId: last.messageId } : {}) } : { outcome: options.by ? { interruptedBy: options.by } : { error: 'boom' } }),
        ...(options.unanswered ? { unanswered: true } : {}), written: all
      })
    }
  }
}

describe('every answer stays where it was read', () => {
  it.each([true, false])('a read after compaction alone keeps the reply once, with another step: %s', async (step) => {
    const running = await turn((await owner('How much?')).activationId!)
    running.says('Ten.')
    running.prepared.steer!.compacted()
    running.reads()
    if (step) {
      running.steps()
      expect(chat()).toEqual(['O: How much?', 'B: Ten. → How much?'])
    }
    running.says('Including tax.')
    await running.ends()
    expect(chat()).toEqual(['O: How much?', 'B: Ten. → How much?', 'B: Including tax. → How much?'])
  })

  it('an answer finished as the owner writes again stays above their message, once, and the next one follows', async () => {
    const plan = await owner('What does the plan cost?')
    const running = await turn(plan.activationId!)
    running.says('Checking the plan.')
    running.steps()
    running.says('The plan costs ten.')
    await owner('And the roof?')
    // It says what became of its words, so the bot neither repeats them nor thinks them lost.
    expect(running.reads()).toContain('is in the chat and stays there')
    const answered = ['O: What does the plan cost?', 'B: Checking the plan. → What does the plan cost?', 'B: The plan costs ten. → What does the plan cost?', 'O: And the roof?']
    expect(chat()).toEqual(answered)
    running.says('The roof costs five.')
    await running.ends()
    expect(chat()).toEqual([...answered, 'B: The roof costs five. → And the roof?'])
    expect(f.store.activation(plan.activationId!)?.status).toBe('done')
    // Windows match each message to the words they showed live by its row, never by what comes last.
    expect(told.filter((row) => row.author === 'bot').map((row) => [row.text, row.streamedAs])).toEqual([
      ['Checking the plan.', 't-1-1'], ['The plan costs ten.', 't-1-2'], ['The roof costs five.', 't-1-3']
    ])
    await f.restart()
    expect(chat()).toHaveLength(5)
    // Every copy says it, so a window or a phone that was away matches them too.
    expect(chatOf(f, botId).flatMap((row) => row.streamedAs ?? [])).toEqual(['t-1-1', 't-1-2', 't-1-3'])
  })

  it('says which message the turn read as it begins and at each steer, before any word after it', async () => {
    const read: Array<string | undefined> = []
    f.bots.events.on('activity', (event: { answers?: string }) => read.push(event.answers))
    const plan = await owner('What does the plan cost?')
    const running = await turn(plan.activationId!)
    expect(new Set(read)).toEqual(new Set([plan.id]))
    const roof = await owner('And the roof?')
    // Saved, not read yet: what it writes still answers the first.
    expect(read.at(-1)).toBe(plan.id)
    running.reads()
    expect(read.at(-1)).toBe(roof.id)
  })

  it('three messages in a row: each answer stays under the one it answered', async () => {
    const running = await turn((await owner('Flats near the park?')).activationId!)
    running.says('Three flats.')
    await owner('With parking?')
    running.reads()
    running.says('Two of them.')
    await owner('Under a thousand?')
    running.reads()
    running.says('One: the corner flat.')
    await running.ends()
    expect(chat()).toEqual([
      'O: Flats near the park?', 'B: Three flats. → Flats near the park?',
      'O: With parking?', 'B: Two of them. → With parking?',
      'O: Under a thousand?', 'B: One: the corner flat. → Under a thousand?'
    ])
  })

  it('an answer still being written as they write again is finished, stands above their message, and quotes the first', async () => {
    const running = await turn((await owner('What does the plan cost?')).activationId!)
    const answer = running.begins('The plan')
    await owner('And the roof?')
    answer.done('The plan costs ten, delivery included.')
    running.reads()
    expect(chat()).toEqual(['O: What does the plan cost?', 'B: The plan costs ten, delivery included. → What does the plan cost?', 'O: And the roof?'])
    running.says('The roof costs five.')
    await running.ends()
    expect(chat().at(-1)).toBe('B: The roof costs five. → And the roof?')
  })

  it('a message the turn never read: its answer to the first stays in place, and the next turn answers the second', async () => {
    const { activationId } = await owner('What does the plan cost?')
    const running = await turn(activationId!)
    running.says('The plan costs ten.')
    await owner('And the roof?')
    await running.ends()
    expect(chat()).toEqual(['O: What does the plan cost?', 'B: The plan costs ten. → What does the plan cost?', 'O: And the roof?'])
    const next = await turn(activationId!, 2)
    expect(next.prepared.prompt).toContain('is in the chat and stays there')
    expect(next.prepared.prompt).not.toMatch(/draft|not sent/i)
    next.says('The roof costs five.')
    await next.ends()
    expect(chat().at(-1)).toBe('B: The roof costs five. → And the roof?')
    // Their phone buzzes for the last answer only.
    expect(chatOf(f, botId).filter((row) => row.author === 'bot').slice(1).map((row) => f.store.message(row.id)!.tell !== null)).toEqual([false, true])
  })

  it('words that began after an unread message stand below it, still as the answer to what it had read', async () => {
    const { activationId } = await owner('What does the plan cost?')
    const running = await turn(activationId!)
    running.says('Checking.')
    await owner('And the roof?')
    running.says('The plan costs ten.')
    await running.ends()
    expect(chat()).toEqual(['O: What does the plan cost?', 'B: Checking. → What does the plan cost?', 'O: And the roof?', 'B: The plan costs ten. → What does the plan cost?'])
  })

  it('even a long series of texts stays above the next message', async () => {
    const running = await turn((await owner('List them')).activationId!)
    for (let n = 1; n <= 10; n++) running.says(`Number ${n}.`)
    await owner('Thanks')
    running.reads()
    running.says('Any time.')
    await running.ends()
    expect(chat().slice(1, -1)).toEqual([...Array.from({ length: 10 }, (_, n) => `B: Number ${n + 1}. → List them`), 'O: Thanks'])
    expect(chat().at(-1)).toBe('B: Any time. → Thanks')
  })

  it.each([
    ['nothing', (running: Awaited<ReturnType<typeof turn>>) => running.ends('completed')],
    ['nothing, and the runtime says the read cut it', (running: Awaited<ReturnType<typeof turn>>) => running.ends('completed', { unanswered: true })],
    ['the runtime\'s placeholder', (running: Awaited<ReturnType<typeof turn>>) => { running.says('No response requested.'); return running.ends() }]
  ])('it read their message and wrote %s after it: its words stay, and it goes on once to answer', async (_name, end) => {
    const { activationId } = await owner('What does the plan cost?')
    const running = await turn(activationId!)
    running.says('The plan costs ten.')
    await owner('And the roof?')
    running.reads()
    await end(running)
    const before = ['O: What does the plan cost?', 'B: The plan costs ten. → What does the plan cost?', 'O: And the roof?']
    expect(chat()).toEqual(before)
    const next = await turn(activationId!, 2)
    expect(next.prepared.prompt).toContain('nothing you wrote after their new message answered them. What you wrote before that is in the chat')
    next.says('The roof costs five.')
    await next.ends()
    expect(chat()).toEqual([...before, 'B: The roof costs five. → And the roof?'])
  })

  it.each(['question', 'text'] as const)('a %s begun before the turn read the follow-up cannot answer it', async (kind) => {
    const running = await turn((await owner('Plan?')).activationId!)
    await owner('Roof?')
    const line = kind === 'text' ? running.begins('Ten.') : undefined
    if (!line) f.bots.askOwner(botId, running.activationId, [{ spec: { question: 'Book?', choices: [{ label: 'Yes' }, { label: 'No' }], other: false } }])
    running.reads()
    line?.done()
    await running.ends()
    expect(chatOf(f, botId).at(-1)?.replyTo?.text).toBe('Plan?')
    const next = await turn(running.activationId, 2)
    next.says('Five.')
    await next.ends()
    expect(chat().at(-1)).toBe('B: Five. → Roof?')
  })

  it('a turn that has nothing to add ends on what it said, and is not sent on', async () => {
    const running = await turn((await owner('What does the plan cost?')).activationId!)
    running.says('The plan costs ten.')
    await owner('ok')
    running.reads()
    running.says('[SILENT]')
    await running.ends()
    expect(chat()).toEqual(['O: What does the plan cost?', 'B: The plan costs ten. → What does the plan cost?', 'O: ok'])
    expect(f.store.activation(running.activationId)?.status).toBe('done')
  })
})

describe('a turn that is cut short', () => {
  it.each([
    ['a Stop', 'interrupted', async () => { await f.bots.service.chatStop(botId, undefined, 'local') }, { by: 'user' as const }],
    ['a failure', 'failed', async () => {}, {}]
  ] as const)('%s keeps what it wrote, in place, and marks the text it cut', async (_name, status, before, options) => {
    const running = await turn((await owner('What does the plan cost?')).activationId!)
    running.says('The plan costs ten.')
    await owner('And the roof?')
    running.reads()
    running.begins('The roof costs')
    await before()
    await running.ends(status, options)
    const kept = ['O: What does the plan cost?', 'B: The plan costs ten. → What does the plan cost?', 'O: And the roof?', 'B: The roof costs (cut) → And the roof?']
    expect(chat()).toEqual(kept)
    await f.restart()
    expect(chat()).toEqual(kept)
  })

  it.each(['completed', 'stopped', 'failed', 'streaming', 'read'] as const)('a crash before handover keeps the transcript once (%s)', async (end) => {
    const running = await turn((await owner('Plan?')).activationId!)
    running.says('Checking.')
    running.steps()
    if (end === 'streaming' || end === 'stopped') running.begins('Ten')
    else running.says('Ten.')
    if (end === 'read') {
      await owner('Roof?')
      running.reads()
      await flush()
    }
    if (end === 'stopped') await f.bots.service.chatStop(botId, undefined, 'local')
    else if (end !== 'streaming') f.runs.markTerminal(running.payload.runId, end === 'failed' ? 'failed' : 'completed')
    await f.restart({ crashed: true })
    if (end === 'read') {
      const next = await turn(running.activationId, 2)
      next.says('Five.')
      await next.ends()
    }
    const expected = ['O: Plan?', 'B: Checking. → Plan?', end === 'streaming' || end === 'stopped' ? 'B: Ten (cut) → Plan?' : 'B: Ten. → Plan?',
      ...(end === 'read' ? ['O: Roof?', 'B: Five. → Roof?'] : [])]
    expect(chat()).toEqual(expected)
    await f.restart({ crashed: true })
    expect(chat()).toEqual(expected)
  })

  it.each(['resume', 'restart'])('a failed chat write shows the error and retries the saved reply on %s', async (how) => {
    const running = await turn((await owner('Plan?')).activationId!)
    running.says('Ten.')
    vi.spyOn(f.store, 'insertMessage').mockImplementationOnce(() => { throw new Error('disk full') })
    await running.ends()
    expect(chat()).toEqual(['O: Plan?'])
    expect(f.bots.service.summary(botId).error).toBeDefined()
    if (how === 'resume') await f.bots.resumeBot(botId)
    else await f.restart({ crashed: true })
    expect(chat()).toEqual(['O: Plan?', 'B: Ten. → Plan?'])
    expect(f.store.activation(running.activationId)?.status).toBe('done')
  })

  it('a Pause keeps what it wrote', async () => {
    const running = await turn((await owner('What does the plan cost?')).activationId!)
    running.says('The plan costs ten.')
    f.bots.pauseBot(botId)
    await running.ends('interrupted', { by: 'user' })
    expect(rows('The plan costs ten.')).toHaveLength(1)
  })

  it('a crash after a Stop or a Pause is on record, before its words are handed over, keeps them once', async () => {
    for (const cut of [() => f.bots.service.chatStop(botId, undefined, 'local'), () => f.bots.pauseBot(botId)]) {
      const running = await turn((await owner('Plan?')).activationId!)
      running.says('Checking.')
      running.says(APPLET)
      running.steps()
      running.begins('Ten')
      await cut()
      f.runs.markTerminal(running.payload.runId, 'interrupted', { interruptedBy: 'user' })
      f.bots.settleRun(running.payload.runId)
      const kept = chat()
      expect(kept.slice(-4).map((line) => line.split('\n')[0])).toEqual(['O: Plan?', 'B: Checking. → Plan?', 'B: The sheet:', 'B: Ten (cut) → Plan?'])
      await f.restart({ crashed: true })
      expect(chat()).toEqual(kept)
    }
  })

  it('an answer cut because the internet went stays while it waits, and the rest follows', async () => {
    const net = scriptedInternet()
    f.host.internet = net
    await f.restart()
    const running = await turn((await owner('Plan?')).activationId!)
    running.says('The plan costs')
    net.gone = true
    f.clock.now += BOT_OFFLINE_STALL_MS
    f.timers.filter((timer) => timer.ms === BOT_OFFLINE_WATCH_MS).at(-1)!.fn()
    f.runs.markTerminal(running.payload.runId, 'interrupted', { interruptedBy: 'bot_wall' })
    f.bots.settleRun(running.payload.runId)
    f.bots.settle(running.payload, { text: 'The plan costs', written: [{ messageId: 't-1-1', text: 'The plan costs', since: now(), cut: true }] })
    await flush(12)
    expect(f.store.activation(running.activationId)).toMatchObject({ status: 'running', offline: true })
    expect(chat()).toEqual(['O: Plan?', 'B: The plan costs → Plan?'])
    await net.back()
    const next = await turn(running.activationId, 2)
    next.says('Ten in all.')
    await next.ends()
    expect(chat()).toEqual(['O: Plan?', 'B: The plan costs → Plan?', 'B: Ten in all. → Plan?'])
  })

  it('a turn that reached its runtime\'s cap keeps what it said, and goes on', async () => {
    const { activationId } = await owner('Tidy my notes')
    const running = await turn(activationId!)
    running.says('Halfway through.')
    f.runs.markTerminal(running.payload.runId, 'failed', { error: '[provider_turn_cap] Claude Code reached the most steps one turn may take.' })
    f.bots.settle(running.payload, { text: 'Halfway through.', messageId: 't-1-1', written: [{ messageId: 't-1-1', text: 'Halfway through.', since: now() }] })
    await flush()
    expect(chat()).toEqual(['O: Tidy my notes', 'B: Halfway through. → Tidy my notes'])
    const next = await turn(activationId!, 2)
    next.says('All tidy.')
    await next.ends()
    expect(chat()).toEqual(['O: Tidy my notes', 'B: Halfway through. → Tidy my notes', 'B: All tidy. → Tidy my notes'])
  })

  it('a chat cleared before the turn let go gets nothing more of it', async () => {
    Object.assign(f.host, { quiesceTimeoutMs: 10 })
    const running = await turn((await owner('Write a plan')).activationId!)
    running.says('Day one: the park.')
    await owner('and a quiz')
    const { token } = running.prepared.steer!.take()!
    f.bots.chat.post({ botId, author: 'bot', kind: 'run_report', text: 'Update' })
    await f.bots.service.chatClear(botId, 'local')
    running.prepared.steer!.accepted(token, [{ messageId: 't-1-1', text: 'Day one: the park.', since: now() }])
    await running.ends('interrupted', { by: 'user' })
    expect(chatOf(f, botId)).toEqual([])
    await f.restart({ crashed: true })
    expect(chatOf(f, botId)).toEqual([])
    expect(f.store.heldMessages(botId)).toEqual([])
  })

  it('words that come after the wait for them ran out still post, once', async () => {
    const running = await turn((await owner('What does the plan cost?')).activationId!)
    f.runs.markTerminal(running.payload.runId, 'completed')
    f.bots.settleRun(running.payload.runId)
    await flush()
    expect(f.store.activation(running.activationId)?.status).toBe('running')
    f.timers.filter((timer) => timer.ms === 5_000).at(-1)!.fn()
    await flush()
    expect(f.store.activation(running.activationId)?.status).toBe('done')
    f.bots.settle(running.payload, { text: 'The plan costs ten.', messageId: 't-1', written: [{ messageId: 't-1', text: 'The plan costs ten.', since: now() }] })
    await flush()
    expect(rows('The plan costs ten.')).toHaveLength(1)
    await f.restart()
    expect(rows('The plan costs ten.')).toHaveLength(1)
  })
})

describe('what an answer carries stays with it', () => {
  it.each(['late', 'after a crash'])('words that come %s stand beside the permission card shown without them', async (how) => {
    const running = await turn((await owner('Tidy my threads')).activationId!)
    // A word the card's own title has too.
    running.says('threads')
    running.says('May I tidy them?')
    f.bots.raiseWall(running.activationId, { dispatchN: 1, kind: 'gate', permission: { tool: 'threads' }, reason: 'Tidy' })
    f.runs.markTerminal(running.payload.runId, 'interrupted', { interruptedBy: 'bot_wall' })
    f.bots.settleRun(running.payload.runId)
    await flush()
    f.timers.filter((timer) => timer.ms === 5_000).at(-1)!.fn()
    await flush()
    expect(chatOf(f, botId).at(-1)!.ask?.status).toBe('open')
    expect(rows('May I tidy them?')).toEqual([])
    if (how === 'late') f.bots.settle(running.payload, { text: 'May I tidy them?', written: f.host.threadWords!(running.payload.threadId, running.payload.runId) })
    for (let start = 0; start < 2; start += 1) await f.restart({ crashed: true })
    expect([rows('threads'), rows('May I tidy them?')]).toEqual([[expect.anything()], [expect.anything()]])
    expect(chatOf(f, botId).filter((row) => row.ask)).toHaveLength(1)
  })

  it('a reply that hands work off is left out only when it says the same line again', async () => {
    const say = async (first: string, last: string) => {
      const running = await turn((await owner('Check it')).activationId!)
      running.says(first)
      running.steps()
      f.chips.set(f.store.dispatch(running.activationId, 1)!.clientRequestId, [{ icon: 'think', text: 'started', highlight: 'Check' }])
      running.says(last)
      await running.ends()
      return chat().filter((line) => line.startsWith('B:')).slice(-2).map((line) => line.split(' → ')[0])
    }
    expect(await say('On it, checking now.', 'On it, checking.')).toEqual(['B: On it, checking now.'])
    expect(await say('Balance: +$5.', 'Balance: -$5.')).toEqual(['B: Balance: +$5.', 'B: Balance: -$5.'])
  })

  it('a file and a card go with the reply they were made for', async () => {
    writeFileSync(join(f.bots.filesFolder(botId), 'plan.md'), 'Day 1')
    const { activationId } = await owner('Write a plan')
    const running = await turn(activationId!)
    running.says('Your plan: [plan.md](plan.md)')
    await owner('and a quiz')
    running.reads()
    expect(chatOf(f, botId).find((row) => row.text === 'Your plan: plan.md')).toMatchObject({ attachments: [{ name: 'plan.md' }], replyTo: { text: 'Write a plan' } })
    expect(keepReplyCard(activationId!, { type: 'facts', title: 'Quiz', rows: [{ label: 'Questions', value: '5' }] })).toMatchObject({ kept: true })
    running.says('Five questions.')
    await running.ends()
    expect(chatOf(f, botId).slice(1).map((row) => [row.text.slice(0, row.plainFrom).trim(), row.cards?.length ?? 0])).toEqual([['Write a plan', 0], ['Your plan: plan.md', 0], ['and a quiz', 0], ['Five questions.', 1]])
  })

  it('an applet is published as its turn ends: its reply posts whole then, still above the message sent after it', async () => {
    const running = await turn((await owner('Make a sheet')).activationId!)
    running.says(APPLET)
    await owner('thanks')
    running.reads()
    expect(chat()).toEqual(['O: Make a sheet', 'O: thanks'])
    running.says('Any time.')
    await running.ends()
    const posted = chatOf(f, botId).slice(1)
    expect(posted.map((row) => row.text.slice(0, 10))).toEqual(['Make a she', 'The sheet:', 'thanks', 'Any time.'])
    expect(posted[1]!.text).toContain('mousse-applet')
  })

  it('words after a reply with an applet wait with it, so the chat reads in the order they were written', async () => {
    const running = await turn((await owner('Make a sheet')).activationId!)
    running.says('On it.')
    running.steps()
    running.says(APPLET)
    running.steps()
    running.says('Now the rent.')
    running.steps()
    expect(chat()).toEqual(['O: Make a sheet', 'B: On it. → Make a sheet'])
    running.says('Both done.')
    await running.ends()
    expect(chat().map((line) => line.split(/[.:\n] ?/)[1])).toEqual(['Make a sheet', 'On it', 'The sheet', 'Now the rent', 'Both done'])
  })
})

describe('updates come after the answer', () => {
  /** Work of the owner's, handed off by their chat, which now runs. */
  async function job(title: string) {
    const { activationId } = await owner(`Please do: ${title}`)
    const asked = await turn(activationId!)
    const { workId } = await f.bots.tools.work.start(botId, activationId!, { title, brief: `${title}, then report.`, key: title })
    asked.says('On it.')
    await asked.ends()
    return start(f, workId)
  }
  const typing = () => f.bots.ownerTyping(botId)
  const PRICES = 'Prices: the V15 is cheapest.'
  const TRAINS = 'Trains: the 08:12 gets you there.'
  /** The chat from the owner's question on. */
  const from = (text: string) => chatOf(f, botId).slice(chatOf(f, botId).findIndex((row) => row.text === text)).map((row) => row.text)

  it('reports finished as the owner types, and as the bot answers, follow the answer in order, each once', async () => {
    const [prices, trains] = [await job('Prices'), await job('Trains')]
    typing()
    await finish(f, prices.payload, 'completed', { text: PRICES })
    const { activationId } = await owner('What is two plus two?')
    const running = await turn(activationId!)
    await finish(f, trains.payload, 'completed', { text: TRAINS })
    running.says('Let me see.')
    running.steps()
    expect(from('What is two plus two?')).toEqual(['What is two plus two?', 'Let me see.'])
    running.says('Four.')
    told = []
    await running.ends()
    expect(from('What is two plus two?')).toEqual(['What is two plus two?', 'Let me see.', 'Four.', PRICES, TRAINS])
    expect(told.map((row) => row.text).filter((text, index, all) => all.indexOf(text) === index)).toEqual(['Four.', PRICES, TRAINS])
    await f.restart()
    expect(rows(PRICES)).toHaveLength(1)
  })

  it.each([
    ['a Stop', async (running: Awaited<ReturnType<typeof turn>>) => { await f.bots.service.chatStop(botId, undefined, 'local'); await running.ends('interrupted', { by: 'user' }) }],
    ['a failure', (running: Awaited<ReturnType<typeof turn>>) => running.ends('failed')],
    ['a restart', async () => { await f.restart({ crashed: true }); f.bots.pauseBot(botId) }]
  ])('%s in place of the answer lets them show', async (_name, end) => {
    const prices = await job('Prices')
    const running = await turn((await owner('What is two plus two?')).activationId!)
    await finish(f, prices.payload, 'completed', { text: PRICES })
    expect(rows(PRICES)).toEqual([])
    await end(running)
    expect(rows(PRICES)).toHaveLength(1)
  })

  it('an answer that waits for the owner\'s Allow lets them show', async () => {
    const prices = await job('Prices')
    const running = await turn((await owner('Tidy my threads')).activationId!)
    await finish(f, prices.payload, 'completed', { text: PRICES })
    expect(running.prepared.authority.check({ kind: 'builtin', tool: 'write', nativeName: 'write', args: { path: '/etc/hosts' } })).toMatchObject({ ok: false })
    f.bots.raiseWall(running.activationId, { dispatchN: 1, kind: 'gate', permission: { tool: 'write' }, reason: 'Need write.' })
    f.runs.markTerminal(running.payload.runId, 'interrupted', { interruptedBy: 'bot_wall' })
    f.bots.settle(running.payload, { text: 'May I?' })
    await flush()
    expect(f.store.openAsks(botId)).toHaveLength(1)
    expect(from('Tidy my threads').at(-1)).toBe(PRICES)
  })

  it('a crash at a wall keeps the permission on the answer and releases the report after it', async () => {
    const running = await turn((await owner('Tidy my threads')).activationId!)
    running.says('May I?')
    f.bots.chat.post({ botId, author: 'bot', kind: 'run_report', text: PRICES })
    f.bots.raiseWall(running.activationId, { dispatchN: 1, kind: 'gate', permission: { tool: 'threads' }, reason: 'Tidy' })
    await f.restart({ crashed: true })
    expect(chatOf(f, botId).slice(1).map((row) => [row.text, row.ask?.status])).toEqual([
      ['Tidy my threads', undefined], ['May I?', 'open'], [PRICES, undefined]
    ])
  })

  it('a long answer holds them no longer than BOT_UPDATE_HOLD_MS, also while the owner types on', async () => {
    const prices = await job('Prices')
    const running = await turn((await owner('Read my whole inbox')).activationId!)
    await finish(f, prices.payload, 'completed', { text: PRICES })
    const timer = f.timers.filter((one) => one.ms <= BOT_UPDATE_HOLD_MS).at(-1)!
    f.clock.now += BOT_UPDATE_HOLD_MS - 1
    typing()
    timer.fn()
    expect(rows(PRICES)).toEqual([])
    f.clock.now += 1
    f.timers.at(-1)!.fn()
    expect(rows(PRICES)).toHaveLength(1)
    running.says('Nothing new.')
    await running.ends()
    expect(from('Read my whole inbox')).toEqual(['Read my whole inbox', PRICES, 'Nothing new.'])
  })

  it('a reminder the owner set shows at its time', async () => {
    const { activationId } = await owner('Remind me at 9')
    const asked = await turn(activationId!)
    await f.bots.tools.reminders!.add(botId, activationId!, { text: 'Take your pill', dueAt: new Date(f.clock.now + 60_000).toISOString() })
    asked.says('Will do.')
    await asked.ends()
    await turn((await owner('What is two plus two?')).activationId!)
    f.clock.now += 61_000
    await f.bots.deliverDueReminders()
    expect(chatOf(f, botId).at(-1)!.text).toContain('Take your pill')
  })
})

it.each(['question', 'permission'])('a Group’s %s stays out of the private chat and its open cards', async (kind) => {
  const id = await earlierMention(f, botId, 'Private', mentionId('a'))
  const { payload, prepared } = await start(f, id)
  if (kind === 'question') f.bots.askOwner(botId, id, [{ spec: { question: 'Which?', choices: [{ label: 'A' }, { label: 'B' }], other: false } }])
  else prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'Check' })
  await finish(f, payload, 'completed', { text: 'Group reply' })
  await f.restart({ crashed: true })
  expect(chat()).toEqual([])
  expect(f.bots.service.summary(botId).state).not.toBe('needs_you')
  expect(f.bots.service.openMessages(botId)).toEqual([])
})
