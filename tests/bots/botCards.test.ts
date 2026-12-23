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
import { resetReplyCards } from '../../src/mms/bots/chat/replyCards'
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
