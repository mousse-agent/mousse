/**
 * Small cards on a bot's message (`show_card`, issue #1123), over a real engine and a real `bots.db`: a card is made
 * through the bot's own tool, checked strictly, carried by the turn's next message (the chat's reply, work's report),
 * kept in `cards_json`, and read as plain text wherever cards aren't drawn.
 *
 * What each case covers:
 * - kinds and limits: facts, checklist, progress, gallery, html; an unknown type or field; values out of their limits
 * - gallery pictures: in the files folder, outside it, through a link out of it, not a picture, a web address
 * - where a card goes: a chat reply, work's report, a message of cards alone, a question's bubble; at most 3 per message
 * - where it is offered: chat and work turns; never a consult (subagents: botWorkSubagents.test.ts)
 * - plain text: the message's text from `plainFrom`, the journal, a notification, the Recent line, another device
 * - rows Mousse makes: an automation or reminder the bot set, removed or listed, once each, only its own; Cancel and Undo;
 *   their cap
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
import { keepMousseCard, keepReplyCard, MAX_ROW_CARDS, MAX_ROW_CARDS_BYTES, resetReplyCards, takeReplyCards } from '../../src/mms/bots/chat/replyCards'
import { CARD_SHOWN_TEXT } from '../../src/shared/bots/personal/cards'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { fittedBotPage, remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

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

const SPECS = { type: 'facts', title: 'Roborock Q7', rows: [{ label: 'Suction', value: '**8,000 Pa**' }, { label: 'Price', value: '₹24,999' }] }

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
    expect(reply.cards!.at(-1)).toEqual({ type: 'automation', jobId: entry!.jobId, name: entry!.name, label: 'every hour', time: 'every hour', when: { kind: 'interval', minutes: 60 }, did: 'set' })
    expect(reply.text.slice(reply.plainFrom)).toContain(`Automation: ${entry!.name} · every hour`)
    // Its runs in About name the job, so the card finds whether it is paused.
    expect(f.bots.service.get(botId).runs).toEqual([expect.objectContaining({ id: entry!.scheduleId, jobId: entry!.jobId })])
  })
})

describe('a fixed-line automation card', () => {
  it.each([undefined, '2030-11-21'])('shows the said line and end %s in the card and About', async (until) => {
    const turn = await chatTurn('Tell me to wind the clock every hour.', 'm1')
    const added = await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Wind the clock', ...(until ? { until } : {}) })
    expect(added.isError, added.text).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Every hour.' })
    const expected = `Says “Wind the clock” · every hour${until ? ' · until Thu 21 Nov' : ''}`
    const reply = chatOf(f, botId).filter((row) => row.activationId === turn.activation.id && row.author === 'bot').at(-1)!
    expect(reply.cards).toEqual([expect.objectContaining({ type: 'automation', label: expected })])
    expect(f.bots.service.get(botId).runs[0]!.label).toBe(expected)
  })
})

describe('reminders as rows on the reply', () => {
  const replyOf = (activationId: string) => chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot').at(-1)!

  it('a reminder the bot sets shows as a row on its reply, in place of a chip, and reads as text elsewhere', async () => {
    const turn = await chatTurn('Remind me to return the book in 30 minutes.', 'm1')
    const set = await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Return the library book 📚', inMinutes: 30 })
    expect(set.isError, set.text).toBeFalsy()
    const { reminderId, dueAt } = JSON.parse(set.text) as { reminderId: string; dueAt: string }
    await finish(f, turn.payload, 'completed', { text: 'I will remind you.' })
    const reply = replyOf(turn.activation.id)
    expect(reply.cards).toEqual([{ type: 'reminder', reminderId, text: 'Return the library book 📚', dueAt, did: 'set' }])
    expect(reply.chips.map((chip) => chip.text)).not.toContain('reminder')
    expect(reply.text.slice(reply.plainFrom)).toContain('Reminder: Return the library book 📚')
  })

  it('listing its schedules and reminders in the chat shows each once as a row, a wake not among them', async () => {
    const first = await chatTurn('Remind me to return the book in 30 minutes, and to wind the clock every hour.', 'm1')
    const set = JSON.parse((await tool('remind', first.prepared, first.payload.threadId, { text: 'Library', inMinutes: 30 })).text) as { reminderId: string; dueAt: string }
    expect((await tool('bot_schedule_add', first.prepared, first.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Wind the clock' })).isError).toBeFalsy()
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
      { type: 'automation', jobId: entry!.jobId, name: entry!.name, label: entry!.label, say: 'Wind the clock', time: 'every hour', when: { kind: 'interval', minutes: 60 } },
      { type: 'reminder', reminderId: set.reminderId, text: 'Library', dueAt: set.dueAt }
    ])
  })
})

describe('what the bot removed', () => {
  it('shows as removed on that reply, listed first or not; one it set and removed in the same turn shows nothing', async () => {
    const first = await chatTurn('Remind me of the clock every hour, and to return the book in 30 minutes.', 'm1')
    const clock = JSON.parse((await tool('bot_schedule_add', first.prepared, first.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Wind the clock' })).text) as { scheduleId: string }
    const library = JSON.parse((await tool('remind', first.prepared, first.payload.threadId, { text: 'Library', inMinutes: 30 })).text) as { reminderId: string }
    await finish(f, first.payload, 'completed', { text: 'Set.' })

    const second = await chatTurn('Drop both, and remind me of tea in an hour. No, never mind the tea.', 'm2')
    const call = async (name: string, args: Record<string, unknown>) => { const answer = await tool(name, second.prepared, second.payload.threadId, args); expect(answer.isError, answer.text).toBeFalsy(); return JSON.parse(answer.text) as Record<string, unknown> }
    await call('bot_schedule_list', {})
    await call('bot_schedule_remove', { scheduleId: clock.scheduleId })
    await call('reminder_cancel', { reminderId: library.reminderId })
    const tea = await call('remind', { text: 'Tea', inMinutes: 60 })
    await call('reminder_cancel', { reminderId: tea.reminderId })
    await finish(f, second.payload, 'completed', { text: 'Done.' })
    const reply = chatOf(f, botId).filter((row) => row.activationId === second.activation.id && row.author === 'bot').at(-1)!
    expect(reply.cards).toEqual([
      expect.objectContaining({ type: 'automation', say: 'Wind the clock', when: { kind: 'interval', minutes: 60 }, did: 'removed' }),
      expect.objectContaining({ type: 'reminder', reminderId: library.reminderId, text: 'Library', did: 'removed' })
    ])
    // Where cards aren't drawn, its text never reads as a reminder that is on.
    expect(reply.text.slice(reply.plainFrom)).toMatch(/Removed automation: .*Wind the clock[^]*Removed reminder: Library/)
  })

  it('keeps the instructions of one that ran a prompt, a password the bot remembers hidden; one the owner made in Automations is not shown', async () => {
    new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now }).save(botId, { lane: 'chat', kind: 'owner', text: 'Wi-Fi password', secret: 'correct-horse-battery' })
    await f.bots.service.addSchedule(botId, { kind: 'interval', minutes: 60 }, 'Feed the cat')
    const first = await chatTurn('Help me keep the plants alive.', 'm1')
    expect((await tool('bot_schedule_add', first.prepared, first.payload.threadId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Plant check\nRead garden.md, then name the driest one. Wi-Fi: correct-horse-battery.' })).isError).toBeFalsy()
    await finish(f, first.payload, 'completed', { text: 'Set.' })

    const second = await chatTurn('Drop them all.', 'm2')
    for (const { scheduleId } of f.book.list(botId)) expect((await tool('bot_schedule_remove', second.prepared, second.payload.threadId, { scheduleId })).isError).toBeFalsy()
    await finish(f, second.payload, 'completed', { text: 'Done.' })
    expect(f.book.list(botId)).toEqual([])
    const reply = chatOf(f, botId).filter((row) => row.activationId === second.activation.id && row.author === 'bot').at(-1)!
    expect(reply.cards).toEqual([expect.objectContaining({ type: 'automation', did: 'removed', does: 'Plant check\nRead garden.md, then name the driest one. Wi-Fi: •••••.' })])
    expect(JSON.stringify(reply)).not.toContain('Feed the cat')
  })
})

describe('reminder rows: whose they are, Cancel and Undo, their own budget', () => {
  const replyOf = (activationId: string) => chatOf(f, botId).filter((row) => row.activationId === activationId && row.author === 'bot').at(-1)!

  it('a list shows only the bot\'s own: not an automation the owner made in Automations, nor a reminder the owner snoozed', async () => {
    await f.bots.service.addSchedule(botId, { kind: 'interval', minutes: 60 }, 'Check the plants')
    f.store.insertReminder({ starter: 'local', id: 'rem_snoozed', botId, dueAt: new Date(f.clock.now + 3_600_000).toISOString(), text: 'Tea', work: null, replyTo: null, createdAt: f.store.now(), snoozedFrom: 'rem_first', ownerSet: true })
    const first = await chatTurn('Remind me to return the book in 30 minutes, and to wind the clock every hour.', 'm1')
    const set = JSON.parse((await tool('remind', first.prepared, first.payload.threadId, { text: 'Library', inMinutes: 30 })).text) as { reminderId: string }
    expect((await tool('bot_schedule_add', first.prepared, first.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Wind the clock' })).isError).toBeFalsy()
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
    const turn = await chatTurn('Remind me to return the book in 5 minutes, and to close the blinds in 10.', 'm1')
    const library = JSON.parse((await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Library', inMinutes: 5 })).text) as { reminderId: string; dueAt: string }
    const blinds = JSON.parse((await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Close the blinds', inMinutes: 10 })).text) as { reminderId: string }
    await finish(f, turn.payload, 'completed', { text: 'Set.' })
    await f.bots.reconcileOnStartup()
    const saidOf = (id: string) => chatOf(f, botId).some((row) => row.id === `bm_${id}`)

    f.clock.now = Date.parse(library.dueAt) - 30_000
    f.bots.service.reminderCancel(botId, library.reminderId)
    f.clock.now += 45_000
    await f.bots.deliverDueReminders()
    expect(saidOf(library.reminderId)).toBe(false)
    // Undo a moment later (its time passed meanwhile): it waits again, and is said now.
    expect(f.bots.service.reminderRestore(botId, library.reminderId).reminders?.map((item) => item.id)).toContain(library.reminderId)
    await f.bots.deliverDueReminders()
    expect(saidOf(library.reminderId)).toBe(true)
    // Undo only once, and not for a reminder that was said.
    expect(() => f.bots.service.reminderRestore(botId, library.reminderId)).toThrow('can no longer be brought back')

    f.bots.service.reminderCancel(botId, blinds.reminderId)
    f.clock.now += 10 * 60_000
    expect(() => f.bots.service.reminderRestore(botId, blinds.reminderId)).toThrow('can no longer be brought back')
    await f.bots.deliverDueReminders()
    expect(saidOf(blinds.reminderId)).toBe(false)
  })

  it('a reminder the bot cancelled itself is no Undo of the owner\'s', async () => {
    const turn = await chatTurn('Remind me to return the book in 5 minutes.', 'm1')
    const set = JSON.parse((await tool('remind', turn.prepared, turn.payload.threadId, { text: 'Library', inMinutes: 5 })).text) as { reminderId: string }
    expect((await tool('reminder_cancel', turn.prepared, turn.payload.threadId, { reminderId: set.reminderId })).isError).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Cancelled.' })
    expect(() => f.bots.service.reminderRestore(botId, set.reminderId)).toThrow('can no longer be brought back')
  })

  it('a new automation\'s card keeps its said line whole and its time apart, however long the line', async () => {
    const turn = await chatTurn('Remind me every hour.', 'm1')
    const say = `Kite flying time 🪁 ${'Bring the long string, tape and lamps tonight. '.repeat(4).trim()}`
    expect((await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say })).isError).toBeFalsy()
    await finish(f, turn.payload, 'completed', { text: 'Set.' })
    const card = replyOf(turn.activation.id).cards!.at(-1)!
    expect(card).toMatchObject({ type: 'automation', say, time: 'every hour' })
    // Its line, cut at 120 characters, no longer holds the time: the row reads it from `time`.
    expect(card.type === 'automation' && card.label.endsWith('every hour')).toBe(false)
  })

  it('rows have their own budget on a message: many of them leave room for the bot\'s own cards, and they stop at a cap across calls', () => {
    const row = (n: number) => ({ type: 'automation' as const, jobId: `job-${n}`, name: `Reminder ${n}`, label: `Says “${'a long said line '.repeat(6)}” · every day · 09:00` })
    for (let n = 0; n < 30; n += 1) expect(keepMousseCard('act', row(n))).toBe(true)
    expect(keepReplyCard('act', { type: 'facts', rows: [{ label: 'Next', value: 'Thursday' }] })).toEqual({ kept: true })
    // A second list in the same reply: the same rows once, new ones up to the cap.
    for (let n = 0; n < 30; n += 1) keepMousseCard('act', row(n))
    for (let n = 30; n < 60; n += 1) keepMousseCard('act', row(n))
    const kept = takeReplyCards('act')
    expect(kept.filter((card) => card.type === 'automation')).toHaveLength(MAX_ROW_CARDS)
    expect(kept.filter((card) => card.type === 'facts')).toHaveLength(1)
  })

  it('long instructions of removed ones make room for rows: every row is there, listed first or not, within the budget', () => {
    const removed = (n: number) => ({ type: 'automation' as const, jobId: `job-${n}`, name: `Reminder ${n}`, label: 'every day · 09:00', does: 'x'.repeat(4_000), did: 'removed' as const })
    keepMousseCard('act', { type: 'automation', jobId: 'job-0', name: 'Reminder 0', label: 'every day · 09:00' })
    for (let n = 0; n < 5; n += 1) keepMousseCard('act', removed(n))
    expect(takeReplyCards('act')).toEqual([0, 1, 2, 3, 4].map(removed))
    for (let n = 0; n < 30; n += 1) expect(keepMousseCard('act', removed(n))).toBe(true)
    const kept = takeReplyCards('act')
    expect(kept.map((card) => card.type === 'automation' && card.jobId)).toEqual(Array.from({ length: 30 }, (_, n) => `job-${n}`))
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(MAX_ROW_CARDS_BYTES)
  })
})

describe('a gallery', () => {
  const picture = (name: string, bytes: Buffer = PNG) => {
    const path = join(folder, 'images', name)
    writeFileSync(path, bytes)
    return path
  }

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

it('a gallery shows pictures on the web by their https: address, beside its files, and takes no other address', async () => {
  const path = join(folder, 'images', 'a.png')
  writeFileSync(path, PNG)
  const reply = await shown([{ type: 'gallery', files: [{ path: 'https://pictures.example/2026/paris.jpg?w=800', caption: 'Paris' }, { path }] }])
  expect(reply.cards).toEqual([{ type: 'gallery', files: [
    { path: '', name: 'paris.jpg', caption: 'Paris', web: 'https://pictures.example/2026/paris.jpg?w=800' },
    { path, name: 'a.png' }
  ] }])
  // Only the file is one of the message's files, so nothing tries to open an address as one.
  expect(reply.attachments?.map((file) => file.path)).toEqual([path])
  expect(reply.text).toContain('paris.jpg (Paris)')
  // Another device gets the address, and no path of this computer.
  expect(remoteBotMessage(reply, botId).cards).toEqual([{ type: 'gallery', files: [
    { name: 'paris.jpg', caption: 'Paris', web: 'https://pictures.example/2026/paris.jpg?w=800' },
    { name: 'a.png', path: 'images/a.png', index: 0 }
  ] }])
  const turn = await chatTurn('More.', 'm2')
  for (const other of ['http://pictures.example/a.png', 'ftp://pictures.example/a.png', 'https://me:pw@pictures.example/a.png'])
    expect(await tool('show_card', turn.prepared, turn.payload.threadId, { card: { type: 'gallery', files: [{ path: other }] } }), other).toMatchObject({ isError: true })
})

describe('a layout in HTML', () => {
  const WEEKEND = '<style>.day{padding:8px}</style><h2>Saturday</h2><div class="day"><img src="https://pictures.example/rome.jpg" alt="The Forum"><p>Colosseum &amp; Forum,<br>then <b>Monti</b></p></div><table><tr><th>Dinner</th><td>20:00</td></tr></table>'

  it('keeps it as written, and its words are the message\'s plain text', async () => {
    const card = { type: 'html', title: 'Rome', html: WEEKEND }
    const reply = await shown([card])
    expect(reply.cards).toEqual([card])
    expect(reply.text).toBe('Here it is.\n\nRome\nSaturday\nThe Forum\nColosseum & Forum,\nthen Monti\nDinner 20:00')
    expect(reply.text.slice(0, reply.plainFrom)).toBe('Here it is.')
    expect(remoteBotMessage(reply, botId).cards).toEqual([card])
    // One with no words is still named.
    expect((await shown([{ type: 'html', html: '<svg viewBox="0 0 1 1"><circle r="1"/></svg>' }], 'Drawn.', 'm2')).text).toBe('Drawn.\n\nA drawing')
  })

  it('says what is wrong with one it can\'t draw', async () => {
    const turn = await chatTurn('Show me.', 'h')
    const refused = async (card: Record<string, unknown>) => (await tool('show_card', turn.prepared, turn.payload.threadId, { card: { type: 'html', ...card } }))
    expect(await refused({ html: ' ' })).toMatchObject({ isError: true, text: expect.stringMatching(/has its html/) })
    expect(await refused({ html: '<p>x</p>', css: 'p{}' })).toMatchObject({ isError: true, text: expect.stringMatching(/no "css"/) })
    // By either tool that takes a card.
    const long = { type: 'html', html: `<p>${'x'.repeat(24 * 1024)}</p>` }
    expect(await refused(long)).toMatchObject({ isError: true, text: 'An html card is at most 24 KB.' })
    expect(await tool('question_ask', turn.prepared, turn.payload.threadId, { question: 'This one?', yesNo: true, card: long })).toMatchObject({ isError: true, text: expect.stringMatching(/An html card is at most 24 KB/) })
    expect(await refused({ html: '<style>.a{height:50vh}</style><p class="a">x</p>' })).toMatchObject({ isError: true, text: expect.stringMatching(/"50vh" in a <style> element/) })
    await finish(f, turn.payload, 'completed', { text: 'Nothing to show.' })
    expect(chatOf(f, botId).at(-1)!.cards).toBeUndefined()
  })

  it('another device gets its words when several wait on the owner and the cards don\'t fit one answer', async () => {
    const reply = await shown([{ type: 'html', html: `<p>Pick one</p><svg>${'<circle r="1"/>'.repeat(1_300)}</svg>` }])
    const page = (count: number) => fittedBotPage({ messages: [], hasMore: false, open: Array.from({ length: count }, (_, index) => ({ ...reply, id: `q${index}` })) } as never, botId, undefined)
    expect(page(1).open![0]!.cards).toEqual(reply.cards)
    const three = page(3)
    expect(three.open!.map((message) => [message.cards, message.text])).toEqual(Array(3).fill([undefined, 'Here it is.\n\nPick one']))
    // A chat that draws a question's answers shows its words up to `plainFrom`: the card's are among them now.
    expect(three.open!.map((message) => message.text.slice(0, message.plainFrom))).toEqual(Array(3).fill('Here it is.\n\nPick one'))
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
})

it.each([['chat:owner', true], ['answer:owner', true], ['wake:timer', false]])('adds a fixed line in a chat turn (%s)', async (key, ownerAsked) => {
  const turn = await chatTurn('Say hello every hour.', 'owner-line')
  f.store.run('UPDATE bot_activations SET idempotency_key = ?, provenance = NULL WHERE id = ?', key, turn.activation.id)
  const result = await tool('bot_schedule_add', turn.prepared, turn.payload.threadId, { when: { kind: 'interval', minutes: 60 }, say: 'Hello' })
  expect(result.isError).toBeFalsy()
  expect(f.scheduler.listJobs()[0]!.bot).toMatchObject({ say: 'Hello', ownerAsked })
})
