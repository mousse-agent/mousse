/**
 * Small cards on a bot's message (`show_card`, issue #1123), over a real engine and a real `bots.db`: a card is made
 * through the bot's own tool, checked strictly, carried by the turn's next message (the chat's reply, work's report),
 * kept in `cards_json`, and read as plain text wherever cards aren't drawn.
 *
 * What each case covers:
 * - kinds and limits: facts, checklist, progress, gallery; an unknown type or field; values out of their limits
 * - gallery pictures: in the files folder, outside it, through a link out of it, not a picture, a web address
 * - where a card goes: a chat reply, work's report, a message of cards alone, a question's bubble; at most 3 per message
 * - where it is offered: chat and work turns; never a consult (subagents: botWorkSubagents.test.ts)
 * - plain text: the message's text from `plainFrom`, the journal, a notification, the Recent line, another device
 * - Forget: the card and its gallery's files go with the message, found by the message; another message's card stays
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { capturedRows } from '../../src/mms/bots/memory/capture'
import { keepMousseCard, keepReplyCard, MAX_ROW_CARDS, resetReplyCards, takeReplyCards } from '../../src/mms/bots/chat/replyCards'
import { REMINDER_UNDO_MS } from '../../src/mms/bots/activation/BotEngine'
import { remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import { botNotificationContent } from '../../src/main/notifications/threadNotification'
import { CARD_SHOWN_TEXT, CARDS_FULL_TEXT, cardOf } from '../../src/shared/bots/personal/cards'
import { QUESTION_ASKED_TEXT } from '../../src/shared/bots/personal/questions'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import type { ChatMessage } from '../../src/shared/types'
import { botFixture, chatOf, createBot, finish, flush, payloadOf, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let folder: string

beforeEach(async () => {
  f = botFixture()
  botId = (await createBot(f, { reply: 'Hi, I compare things.' })).botId
  folder = f.bots.filesFolder(botId)
  mkdirSync(join(folder, 'images'), { recursive: true })
})
afterEach(() => {
  resetReplyCards()
  f.close()
})

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
/** One of the bot's tools, called from a running turn as its runtime would. */
async function tool(name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const ctx = {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: prepared.authority },
    toolCallId: `call-${Math.random()}`,
    signal: new AbortController().signal,
    transport: 'mcp'
  } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')
const SPECS = { type: 'facts', title: 'Roborock Q7', rows: [{ label: 'Suction', value: '**8,000 Pa**' }, { label: 'Price', value: '₹24,999' }] }

/** The owner writes; the chat turn their message started, running. */
async function chatTurn(text: string, id: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { message, activation, ...(await start(f, activation.id)) }
}

/** A chat turn that shows `cards` and replies `reply`; the bot's message it posted. */
async function shown(cards: Array<Record<string, unknown>>, reply = 'Here it is.', id = 'm1'): Promise<BotChatMessage> {
  const turn = await chatTurn('Compare the Roborock Q7 for me.', id)
  for (const card of cards) {
    const answer = await tool('show_card', turn.prepared, turn.payload.threadId, { card })
    expect(answer.isError, answer.text).toBeFalsy()
    expect(JSON.parse(answer.text)).toEqual({ shown: true, note: CARD_SHOWN_TEXT })
  }
  await finish(f, turn.payload, 'completed', { text: reply })
  return chatOf(f, botId).filter((message) => message.activationId === turn.activation.id && message.author === 'bot').at(-1)!
}

describe('what a card may be', () => {
  // Each kind's limits, and what is refused with a reason the bot can act on.
  const ROWS: Array<[string, unknown, 'ok' | RegExp]> = [
    ['facts', SPECS, 'ok'],
    ['facts with a number value', { type: 'facts', rows: [{ label: 'Rooms', value: 3 }] }, 'ok'],
    ['facts with no rows', { type: 'facts', rows: [] }, /1 to 12 rows/],
    ['facts with 13 rows', { type: 'facts', rows: Array.from({ length: 13 }, (_, i) => ({ label: `L${i}`, value: 'v' })) }, /1 to 12 rows/],
    ['a label over 40 characters', { type: 'facts', rows: [{ label: 'L'.repeat(41), value: 'v' }] }, /40 characters/],
    ['a value over 300 characters', { type: 'facts', rows: [{ label: 'L', value: 'v'.repeat(301) }] }, /300 characters/],
    ['a row with another field', { type: 'facts', rows: [{ label: 'L', value: 'v', html: '<b>x</b>' }] }, /label, value/],
    ['a checklist', { type: 'checklist', items: [{ text: 'Book', state: 'done' }, { text: 'Pay', state: 'todo' }] }, 'ok'],
    ['a checklist item with a made-up state', { type: 'checklist', items: [{ text: 'Book', state: 'maybe' }] }, /done, doing, todo or skipped/],
    ['a checklist of 21 items', { type: 'checklist', items: Array.from({ length: 21 }, () => ({ text: 't', state: 'todo' })) }, /1 to 20/],
    ['progress', { type: 'progress', label: 'Pages checked', done: 3, total: 5 }, 'ok'],
    ['progress past its total', { type: 'progress', label: 'Pages', done: 6, total: 5 }, /0 to total/],
    ['progress with a fraction', { type: 'progress', label: 'Pages', done: 1.5, total: 5 }, /whole number/],
    ['progress with a title (not one of its fields)', { type: 'progress', title: 'T', label: 'Pages', done: 1, total: 5 }, /no "title"/],
    ['a gallery of 9 pictures', { type: 'gallery', files: Array.from({ length: 9 }, (_, i) => ({ path: `p${i}.png` })) }, /1 to 8/],
    ['a gallery picture from the web', { type: 'gallery', files: [{ path: 'https://example.com/a.png' }] }, /never web addresses/],
    ['an unknown type', { type: 'html', html: '<script>alert(1)</script>' }, /facts, checklist, progress or gallery/],
    ['an automation card (only Mousse makes one)', { type: 'automation', jobId: 'job-1', name: 'Inbox', label: 'every hour' }, /facts, checklist, progress or gallery/],
    ['a style field', { ...SPECS, style: 'color:red' }, /no "style"/]
  ]
  it.each(ROWS)('%s', (_name, value, expected) => {
    const card = cardOf(value)
    if (expected === 'ok') expect(card).not.toHaveProperty('problem')
    else expect((card as { problem: string }).problem).toMatch(expected)
  })
})

describe('a card on a message', () => {
  it('goes with the chat reply, which keeps it and carries it as plain text after its words', async () => {
    const reply = await shown([SPECS])
    expect(reply.cards).toEqual([SPECS])
    // An app that draws cards stops at `plainFrom`; an older one shows the plain copy.
    expect(reply.text.slice(0, reply.plainFrom)).toBe('Here it is.')
    expect(reply.text.slice(reply.plainFrom).trim()).toBe('Roborock Q7\nSuction: **8,000 Pa**\nPrice: ₹24,999')
    // Its journal row has the copy, so search and the chat pack show the bot its own card.
    expect(f.journal.find((row) => row.sourceKey === `bm:${reply.id}`)?.text).toBe(`Here it is.\n\n${reply.text.slice(reply.plainFrom).trim()}`)
  })

  it('a turn that showed a card and wrote nothing posts the card alone; its notification and the Recent line read the card', async () => {
    const reply = await shown([{ type: 'progress', label: 'Listings checked', done: 4, total: 9, note: 'Two look good.' }], '')
    expect(reply).toMatchObject({ text: '4 of 9 · Listings checked\nTwo look good.', plainFrom: 0 })
    expect(botNotificationContent('Pip', reply).body).toBe('4 of 9 · Listings checked')
    expect(f.bots.service.list().bots.find((bot) => bot.id === botId)?.last?.text).toBe('4 of 9 · Listings checked')
  })

  it('a reply to a message of cards alone quotes the card, and the bot is told it', async () => {
    const reply = await shown([{ type: 'progress', label: 'Listings checked', done: 4, total: 9 }], '')
    const { message } = await f.bots.service.chatSend({ botId, text: 'Check the rest', clientRequestId: 'm2', replyTo: reply.id })
    expect(message.replyTo).toMatchObject({ id: reply.id, author: 'bot', text: '4 of 9 · Listings checked' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { prepared } = await start(f, turn.id)
    expect(prepared.prompt).toBe('(Replying to your message: "4 of 9 · Listings checked")\n\nCheck the rest')
  })

  it('goes with work\'s report', async () => {
    const turn = await chatTurn('Compare two vacuums.', 'w')
    const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Vacuums', brief: 'Compare two vacuums.', key: 'w1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    const checklist = { type: 'checklist', title: 'Steps', items: [{ text: 'Find prices', state: 'done' }, { text: 'Read reviews', state: 'skipped' }] }
    expect((await tool('show_card', work.prepared, work.payload.threadId, { card: checklist })).isError).toBeFalsy()
    await finish(f, work.payload, 'completed', { text: 'The Q7 wins.' })
    const report = chatOf(f, botId).find((message) => message.activationId === workId && message.kind === 'run_report')!
    expect(report.cards).toEqual([checklist])
    expect(report.text).toBe('The Q7 wins.\n\nSteps\n[x] Find prices\n[-] Read reviews')
  })

  it('holds as many cards as fit in 8 KB; one past that is refused with what to do', async () => {
    const turn = await chatTurn('More.', 'm')
    for (let i = 0; i < 5; i += 1) expect((await tool('show_card', turn.prepared, turn.payload.threadId, { card: SPECS })).isError).toBeFalsy()
    const big = { type: 'facts', title: 'Long', rows: Array.from({ length: 12 }, (_, i) => ({ label: `Row ${i}`, value: 'x'.repeat(300) })) }
    expect((await tool('show_card', turn.prepared, turn.payload.threadId, { card: big })).isError).toBeFalsy()
    expect(await tool('show_card', turn.prepared, turn.payload.threadId, { card: big })).toMatchObject({ isError: true, text: expect.stringContaining(CARDS_FULL_TEXT) })
    await finish(f, turn.payload, 'completed', { text: 'Six.' })
    expect(chatOf(f, botId).at(-1)?.cards).toHaveLength(6)
  })

  it('a malformed card is refused and nothing is shown', async () => {
    const turn = await chatTurn('Show me.', 'm')
    expect(await tool('show_card', turn.prepared, turn.payload.threadId, { card: { type: 'facts', rows: [{ label: 'x', value: 'y', onclick: 'z' }] } })).toMatchObject({ isError: true })
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
    expect(chatOf(f, botId).at(-1)?.cards).toBeUndefined()
  })

  it('a question\'s card shows on its bubble, its plain copy before the answers', async () => {
    const turn = await chatTurn('Which should I buy?', 'q')
    const answer = await tool('question_ask', turn.prepared, turn.payload.threadId, { question: 'Which one?', choices: ['Q7', 'S8'], card: SPECS })
    expect(JSON.parse(answer.text)).toEqual({ asked: true, questionId: expect.stringMatching(/^q_/), note: QUESTION_ASKED_TEXT })
    await finish(f, turn.payload, 'completed', { text: '' })
    const bubble = chatOf(f, botId).find((message) => message.question)!
    expect(bubble.cards).toEqual([SPECS])
    expect(bubble.text).toBe('Which one?\n\nRoborock Q7\nSuction: **8,000 Pa**\nPrice: ₹24,999\n\nQ7 · S8 · Something else')
    expect(bubble.plainFrom).toBe('Which one?'.length)
  })

  it('is offered to chat and work turns, never to a consult', async () => {
    const definitions = f.host.definitions
    const current = definitions.revision(botId, f.store.registry(botId)!.revision!)!
    f.store.setPublished(botId, definitions.publishRevision({ ...current, context: [{ key: 'docs', title: 'Docs', agent: { instructions: 'You know the docs.' }, model: { mode: 'auto', depth: 'normal' } }] }).revision!)
    const turn = await chatTurn('Do it.', 'c')
    expect(turn.prepared.authority.appTools.has('show_card')).toBe(true)
    const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Job', brief: 'Do it.', key: 'w1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    expect(work.prepared.authority.appTools.has('show_card')).toBe(true)
    const asked = work.prepared.authority.consult!({ context: 'docs', question: 'What does it say?' })
    await flush()
    const consultN = f.store.dispatches(workId).find((dispatch) => dispatch.kind === 'consult')!.n
    const consult = f.bots.prepare(payloadOf(f, workId, consultN))
    if ('refused' in consult) throw new Error(consult.refused)
    expect(consult.authority.appTools.has('show_card')).toBe(false)
    void asked.catch(() => undefined)
  })
})

describe('an automation the bot creates', () => {
  it("is on at once, and the turn's reply shows it as a card, beside the bot's own three, read as text elsewhere", async () => {
    const turn = await chatTurn('Check my inbox every hour.', 'm1')
    for (let n = 0; n < 3; n += 1) expect((await tool('show_card', turn.prepared, turn.payload.threadId, { card: SPECS })).isError).toBeFalsy()
    const added = await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Go through my inbox and tell me what matters.' })
    expect(added.isError, added.text).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Done: every hour.' })
    const [entry] = f.book.list(botId)
    expect(entry).toMatchObject({ paused: false, createdBy: 'bot' })
    const reply = chatOf(f, botId).filter((message) => message.activationId === turn.activation.id && message.author === 'bot').at(-1)!
    expect(reply.cards).toHaveLength(4)
    expect(reply.cards!.at(-1)).toEqual({ type: 'automation', jobId: entry!.jobId, name: entry!.name, label: 'every 60 minutes', time: 'every 60 minutes' })
    expect(reply.text.slice(reply.plainFrom)).toContain(`Automation: ${entry!.name} · every 60 minutes`)
    // Its runs in About name the job, so the card finds whether it is paused.
    expect(f.bots.service.get(botId).runs).toEqual([expect.objectContaining({ id: entry!.scheduleId, jobId: entry!.jobId })])
  })
})

describe('a fixed-line automation card', () => {
  it.each([undefined, '2030-11-21'])('shows the said line and end %s in the card and About', async (until) => {
    const turn = await chatTurn('Tell me to take my pills every hour.', 'm1')
    const added = await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Take your pills', ...(until ? { until } : {}) })
    expect(added.isError, added.text).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Every hour.' })
    const expected = `Says “Take your pills” · every 60 minutes${until ? ' · until Thu 21 Nov' : ''}`
    const reply = chatOf(f, botId).filter((row) => row.activationId === turn.activation.id && row.author === 'bot').at(-1)!
    expect(reply.cards).toEqual([expect.objectContaining({ type: 'automation', label: expected })])
    expect(f.bots.service.get(botId).runs[0]!.label).toBe(expected)
  })
})

describe('reminders as rows on the reply', () => {
  const replyOf = (activationId: string) => chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot').at(-1)!

  it('a reminder the bot sets shows as a row on its reply, in place of a chip, and reads as text elsewhere', async () => {
    const turn = await chatTurn('Remind me to stretch in 30 minutes.', 'm1')
    const set = await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Stretch your hamstrings 🧘', inMinutes: 30 })
    expect(set.isError, set.text).toBeFalsy()
    const { reminderId, dueAt } = JSON.parse(set.text) as { reminderId: string; dueAt: string }
    await finish(f, turn.payload, 'completed', { text: 'I will remind you.' })
    const reply = replyOf(turn.activation.id)
    expect(reply.cards).toEqual([{ type: 'reminder', reminderId, text: 'Stretch your hamstrings 🧘', dueAt }])
    expect(reply.chips.map((chip) => chip.text)).not.toContain('reminder')
    expect(reply.text.slice(reply.plainFrom)).toContain('Reminder: Stretch your hamstrings 🧘')
  })

  it('listing its schedules and reminders in the chat shows each once as a row, a wake not among them', async () => {
    const first = await chatTurn('Remind me to stretch in 30 minutes, and to take my pills every hour.', 'm1')
    const set = JSON.parse((await tool('remind', first.prepared, first.payload.threadId, { text: 'Stretch', inMinutes: 30 })).text) as { reminderId: string; dueAt: string }
    expect((await tool('bot_schedule_add', first.prepared, first.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Take your pills' })).isError).toBeFalsy()
    expect((await tool('wake', first.prepared, first.payload.threadId, { brief: 'Check the build.', inMinutes: 90 })).isError).toBeFalsy()
    await finish(f, first.payload, 'completed', { text: 'Set.' })
    const [entry] = f.book.list(botId)

    const second = await chatTurn('What reminders do I have?', 'm2')
    for (let twice = 0; twice < 2; twice += 1) {
      expect((await tool('bot_schedule_list', second.prepared, second.payload.threadId, {})).isError).toBeFalsy()
      const listed = await tool('reminder_list', second.prepared, second.payload.threadId, {})
      expect(listed.isError, listed.text).toBeFalsy()
      // The bot still reads its wake in the list; only the reply leaves it out.
      expect(listed.text).toContain('Check the build.')
    }
    await finish(f, second.payload, 'completed', { text: 'You have two.' })
    expect(replyOf(second.activation.id).cards).toEqual([
      { type: 'automation', jobId: entry!.jobId, name: entry!.name, label: entry!.label, say: 'Take your pills', time: 'every 60 minutes' },
      { type: 'reminder', reminderId: set.reminderId, text: 'Stretch', dueAt: set.dueAt }
    ])
  })
})

describe('reminder rows: whose they are, Cancel and Undo, their own budget', () => {
  const replyOf = (activationId: string) => chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot').at(-1)!

  it('a list shows only the bot\'s own: not an automation the owner made in Automations, nor a reminder the owner snoozed', async () => {
    await f.bots.service.addSchedule(botId, { kind: 'interval', minutes: 60 }, 'Check the plants')
    f.store.insertReminder({ id: 'rem_snoozed', botId, dueAt: new Date(f.clock.now + 3_600_000).toISOString(), text: 'Tea', work: null, replyTo: null, createdAt: f.store.now(), snoozedFrom: 'rem_first', ownerSet: true })
    const first = await chatTurn('Remind me to stretch in 30 minutes, and to take my pills every hour.', 'm1')
    const set = JSON.parse((await tool('remind', first.prepared, first.payload.threadId, { text: 'Stretch', inMinutes: 30 })).text) as { reminderId: string }
    expect((await tool('bot_schedule_add', first.prepared, first.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Take your pills' })).isError).toBeFalsy()
    await finish(f, first.payload, 'completed', { text: 'Set.' })
    const own = f.book.list(botId).find((entry) => entry.createdBy === 'bot')!

    const second = await chatTurn('What reminders do I have?', 'm2')
    await tool('bot_schedule_list', second.prepared, second.payload.threadId, {})
    await tool('reminder_list', second.prepared, second.payload.threadId, {})
    await finish(f, second.payload, 'completed', { text: 'Here they are.' })
    const cards = replyOf(second.activation.id).cards!
    expect(cards.map((card) => (card.type === 'automation' ? card.jobId : card.type === 'reminder' ? card.reminderId : card.type))).toEqual([own.jobId, set.reminderId])
  })

  it('Cancel from a row cancels a reminder at once, so it is never said meanwhile; Undo brings it back, said at its time; later, no Undo', async () => {
    const turn = await chatTurn('Remind me to stretch in 5 minutes, and to drink water in 10.', 'm1')
    const stretch = JSON.parse((await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Stretch', inMinutes: 5 })).text) as { reminderId: string }
    const water = JSON.parse((await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Drink water', inMinutes: 10 })).text) as { reminderId: string }
    await finish(f, turn.payload, 'completed', { text: 'Set.' })
    const saidOf = (id: string) => chatOf(f, botId).some((row) => row.id === `bm_${id}`)

    f.bots.service.reminderCancel(botId, stretch.reminderId)
    f.clock.now += 5 * 60_000
    await f.bots.deliverDueReminders()
    expect(saidOf(stretch.reminderId)).toBe(false)
    // Undo a moment later (its time passed meanwhile): it waits again, and is said now.
    expect(f.bots.service.reminderRestore(botId, stretch.reminderId).reminders?.map((item) => item.id)).toContain(stretch.reminderId)
    await f.bots.deliverDueReminders()
    expect(saidOf(stretch.reminderId)).toBe(true)
    // Undo only once, and not for a reminder that was said.
    expect(() => f.bots.service.reminderRestore(botId, stretch.reminderId)).toThrow('can no longer be brought back')

    f.bots.service.reminderCancel(botId, water.reminderId)
    f.clock.now += REMINDER_UNDO_MS + 1
    expect(() => f.bots.service.reminderRestore(botId, water.reminderId)).toThrow('can no longer be brought back')
    await f.bots.deliverDueReminders()
    expect(saidOf(water.reminderId)).toBe(false)
  })

  it('a reminder the bot cancelled itself is no Undo of the owner\'s', async () => {
    const turn = await chatTurn('Remind me to stretch in 5 minutes.', 'm1')
    const set = JSON.parse((await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Stretch', inMinutes: 5 })).text) as { reminderId: string }
    expect((await tool('reminder_cancel', turn.prepared, turn.payload.threadId, { reminderId: set.reminderId })).isError).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Cancelled.' })
    expect(() => f.bots.service.reminderRestore(botId, set.reminderId)).toThrow('can no longer be brought back')
  })

  it('a new automation\'s card keeps its said line whole and its time apart, however long the line', async () => {
    const turn = await chatTurn('Remind me every hour.', 'm1')
    const say = `Derma stamp time 🪡 ${'Clean scalp, stamp, then no minoxidil tonight. '.repeat(4).trim()}`
    expect((await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say })).isError).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Set.' })
    const card = replyOf(turn.activation.id).cards!.at(-1)!
    expect(card).toMatchObject({ type: 'automation', say, time: 'every 60 minutes' })
    // Its line, cut at 120 characters, no longer holds the time: the row reads it from `time`.
    expect(card.type === 'automation' && card.label.endsWith('every 60 minutes')).toBe(false)
  })

  it('rows have their own budget on a message: many of them leave room for the bot\'s own cards, and they stop at a cap across calls', () => {
    const row = (n: number) => ({ type: 'automation' as const, jobId: `job-${n}`, name: `Reminder ${n}`, label: `Says “${'a long said line '.repeat(6)}” · every day · 09:00` })
    for (let n = 0; n < 30; n += 1) expect(keepMousseCard('act', row(n))).toBe(true)
    // Over 8 KiB of rows, and the bot's card still fits.
    expect(JSON.stringify(takeReplyCards('peek')).length).toBe(2)
    expect(keepReplyCard('act', { type: 'facts', rows: [{ label: 'Next', value: 'Thursday' }] })).toEqual({ kept: true })
    // A second list in the same reply: the same rows once, new ones up to the cap.
    for (let n = 0; n < 30; n += 1) keepMousseCard('act', row(n))
    for (let n = 30; n < 60; n += 1) keepMousseCard('act', row(n))
    const kept = takeReplyCards('act')
    expect(kept.filter((card) => card.type === 'automation')).toHaveLength(MAX_ROW_CARDS)
    expect(kept.filter((card) => card.type === 'facts')).toHaveLength(1)
  })
})

describe('a gallery', () => {
  const picture = (name: string, bytes: Buffer = PNG) => {
    const path = join(folder, 'images', name)
    writeFileSync(path, bytes)
    return path
  }

  it('shows pictures from the files folder; each is also one of the message\'s files, which another device reads by its place there or by index', async () => {
    const made = picture('flat-a.png')
    picture('flat-b.png')
    const reply = await shown([{ type: 'gallery', title: 'Flats', files: [{ path: made, caption: 'Flat A' }, { path: 'images/flat-b.png' }] }])
    expect(reply.cards).toEqual([{ type: 'gallery', title: 'Flats', files: [{ path: made, name: 'flat-a.png', caption: 'Flat A' }, { path: join(folder, 'images', 'flat-b.png'), name: 'flat-b.png' }] }])
    expect(reply.attachments).toEqual([{ name: 'flat-a.png', path: made }, { name: 'flat-b.png', path: join(folder, 'images', 'flat-b.png') }])
    expect(reply.text.slice(reply.plainFrom).trim()).toBe('Flats\nflat-a.png (Flat A)\nflat-b.png')
    expect(f.bots.service.attachmentFile(botId, reply.id, 1).path).toBe(join(folder, 'images', 'flat-b.png'))
    // Another device gets no path of this computer: the picture's name, caption, its place in the files folder and its
    // place among the message's files (the phone's `bots.chat.attachment`, until it moves to `bots.chat.file`).
    const remote = remoteBotMessage(reply, botId)
    expect(remote.cards).toEqual([{ type: 'gallery', title: 'Flats', files: [{ name: 'flat-a.png', caption: 'Flat A', path: 'images/flat-a.png', index: 0 }, { name: 'flat-b.png', path: 'images/flat-b.png', index: 1 }] }])
    expect(remote.attachments?.map((file) => file.path)).toEqual(['images/flat-a.png', 'images/flat-b.png'])
    expect(JSON.stringify(remote)).not.toContain(folder)
  })

  it('refuses a picture outside the files folder, one reached through a link out of it, and a file that is not a picture', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-card-out-'))
    try {
      writeFileSync(join(outside, 'secret.png'), PNG)
      symlinkSync(join(outside, 'secret.png'), join(folder, 'images', 'link.png'))
      picture('fake.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
      const turn = await chatTurn('Show me.', 'g')
      const refused = async (path: string) => (await tool('show_card', turn.prepared, turn.payload.threadId, { card: { type: 'gallery', files: [{ path }] } }))
      expect(await refused(join(outside, 'secret.png'))).toMatchObject({ isError: true, text: expect.stringMatching(/outside your files folder/) })
      expect(await refused('images/link.png')).toMatchObject({ isError: true, text: expect.stringMatching(/outside your files folder/) })
      expect(await refused('images/fake.png')).toMatchObject({ isError: true, text: expect.stringMatching(/not a PNG, JPEG, GIF or WebP/) })
      expect(await refused('images/missing.png')).toMatchObject({ isError: true })
      await finish(f, turn.payload, 'completed', { text: 'Nothing to show.' })
      const reply = chatOf(f, botId).at(-1)!
      expect(reply.cards).toBeUndefined()
      expect(reply.attachments).toBeUndefined()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('forgetting a message with a card', () => {
  /** A real journal over the same `bots.db` (the fixture's is a stand-in), with one chat row in it. */
  const journaled = (memory: BotMemoryStore, message: BotChatMessage) => {
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind: 'bot_msg', lane: 'chat', sourceKey: `bm:${message.id}`, who: 'bot', text: message.text }))
    return `j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${message.id}`)!.seq as number}`
  }

  it('removes its cards and the gallery\'s files from it, by the message, however short; another message\'s same card stays', async () => {
    const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
    const path = join(folder, 'images', 'b.png')
    writeFileSync(path, PNG)
    const short = { type: 'facts', rows: [{ label: 'Pick', value: 'B' }] }
    const kept = await shown([short], 'First.', 'm1')
    const forgotten = await shown([short, { type: 'gallery', files: [{ path }] }], 'Second.', 'm2')
    expect(memory.forget(botId, { refs: [journaled(memory, forgotten)], by: 'owner_ui' })).not.toHaveProperty('error')
    const after = chatOf(f, botId)
    const gone = after.find((message) => message.id === forgotten.id)!
    expect(gone.cards).toBeUndefined()
    expect(gone.attachments).toBeUndefined()
    expect(gone.text).not.toMatch(/Pick|b\.png/)
    expect(f.store.get('SELECT cards_json FROM bot_messages WHERE id = ?', forgotten.id)?.cards_json).toBeNull()
    expect(after.find((message) => message.id === kept.id)?.cards).toEqual([short])
  })

  it('a show_card call is journaled by its kind alone, so no copy of the card outlives the message', () => {
    const call = { id: 'm1', role: 'assistant', kind: 'tool_call', timestamp: new Date(0).toISOString(), content: '', toolCall: { toolName: 'mcp__mousse__show_card', status: 'completed', input: { card: { type: 'facts', rows: [{ label: 'Code', value: '4417' }] } }, response: '{"shown":true}' } } as unknown as ChatMessage
    const rows = capturedRows(call, { botId, threadId: 't', lane: 'chat', activationId: 'a' })
    expect(rows).toEqual([expect.objectContaining({ kind: 'tool_call', text: 'show_card facts', json: { tool: 'show_card', card: 'facts' } })])
    expect(JSON.stringify(rows)).not.toContain('4417')
  })
})

it.each([['chat:owner', true], ['answer:owner', true], ['wake:timer', false]])('adds a fixed line in a chat turn (%s)', async (key, ownerAsked) => {
  const turn = await chatTurn('Say hello every hour.', 'owner-line')
  f.store.run('UPDATE bot_activations SET idempotency_key = ?, provenance = NULL WHERE id = ?', key, turn.activation.id)
  const result = await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Hello' })
  expect(result.isError).toBeFalsy()
  expect(f.scheduler.listJobs()[0]!.bot).toMatchObject({ say: 'Hello', ownerAsked })
})
