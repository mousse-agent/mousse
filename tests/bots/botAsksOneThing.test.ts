/**
 * A bot asks like a coworker (docs/plans/bot-asks-one-thing.md), over a real engine and a real `bots.db`: what it asks
 * of its own accord waits on the list above the message box instead of posting, comes into the chat one at a time, and
 * is never lost; what its owner started posts as it always did.
 *
 * Inputs:
 * - who asks: a notice's turn (one question, or three at once), the owner's own turn, work a notice started
 * - what brings it into the chat: the owner coming to it (after a while, in the middle of a conversation, again and
 *   again, while the bot answers them, with several waiting), a row they picked, a tap, a reply
 * - what closes it without that: the bot taking it back; and what must not wait for it: words said to the bot
 * - what a notice says without asking: one quiet line, read like any message
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { BOT_VISIT_GAP_MS, chatCard, type BotChatMessage } from '../../src/shared/bots/personal/chat'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const TILE = { question: 'Is the new tile right?', choices: ['Looks good', 'Change it'] }
const NAME = { question: 'Keep the old name?', choices: ['Keep it', 'Rename it'] }

let f: BotFixture
let domains: DomainHandlerRegistry
let botId: string
/** The bot's messages as windows were told of them (`bots.message`), in order. */
let told: BotChatMessage[]

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
  told = []
  f.bots.events.on('message', (event: { botId: string; message: BotChatMessage }) => { if (event.botId === botId) told.push(event.message) })
})
afterEach(() => f.close())

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
type Turn = { payload: Awaited<ReturnType<typeof start>>['payload']; prepared: PreparedBotTurn }
async function tool(name: string, turn: Turn, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const outcome = await (tools.get(name) as MousseTool).handler(args, {
    caller: { threadId: turn.payload.threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId: turn.payload.threadId, bot: turn.prepared.authority },
    toolCallId: `call-${Math.random()}`, signal: new AbortController().signal, transport: 'mcp'
  } as unknown as ToolCallContext) as { text: string; isError?: boolean }
  expect(outcome.isError, outcome.text).toBeFalsy()
  return JSON.parse(outcome.text) as Record<string, unknown>
}
let notices = 0
/** A thread's message starts a turn of the bot nobody waits on. */
async function noticeTurn() {
  const key = `k${++notices}`
  await f.bots.threadMessage(botId, 'thread-1', { message: 'The build is green.', title: 'Build', requestKey: key })
  await flush()
  return start(f, f.store.activationByKey(`threadmsg:thread-1:${key}`)!.id)
}
/** Such a turn asks `questions` with `text`; their ids. */
async function noticeAsks(questions: Array<typeof TILE>, text: string): Promise<string[]> {
  const turn = await noticeTurn()
  const ids: string[] = []
  for (const question of questions) ids.push((await tool('question_ask', turn, question)).questionId as string)
  await finish(f, turn.payload, 'completed', { text })
  return ids
}
/** The owner writes `text`, and the bot answers `reply`. */
async function talk(text: string, reply: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: `m-${text}` })
  const turn = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
  await finish(f, turn.payload, 'completed', { text: reply })
}
/** A message as an app shows it: its words, without the plain copy of its answers. */
const words = (message: BotChatMessage) => message.text.slice(0, message.plainFrom).trimEnd()
const texts = () => chatOf(f, botId).map(words)
const list = () => f.bots.service.openMessages(botId).filter((message) => message.waiting).map(words)
/** The owner comes to the chat, as a window or phone says it; `messageId`: the row they picked. */
const comes = async (messageId?: string) => { await domains.dispatch(context, 'bots.chat.bringUp', { botId, ...(messageId ? { messageId } : {}) }) }
const waited = (text: string) => f.bots.service.openMessages(botId).find((message) => message.text.includes(text))!
const unread = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!.unread
const later = () => { f.clock.now += BOT_VISIT_GAP_MS + 1 }

it('what a notice asks waits on the list, not in the chat; what the owner\'s own turn asks posts at once', async () => {
  const before = unread()
  await noticeAsks([TILE], 'The Limits tile is ready.')
  expect(texts()).not.toContain('The Limits tile is ready.\n\nIs the new tile right?')
  expect(list()).toEqual(['The Limits tile is ready.\n\nIs the new tile right?'])
  // Windows are told of it, as waiting; and it is something to read.
  expect(told.at(-1)).toMatchObject({ waiting: true, aside: true, question: { status: 'open' } })
  expect(unread()).toBe(before + 1)

  await f.bots.service.chatSend({ botId, text: 'Book a flat', clientRequestId: 'own' })
  const turn = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
  await tool('question_ask', turn, { question: 'Which flat?', choices: ['A', 'B'] })
  await finish(f, turn.payload, 'completed', { text: 'Two fit.' })
  expect(texts().at(-1)).toBe('Two fit.\n\nWhich flat?')
  expect(chatOf(f, botId).at(-1)).not.toHaveProperty('aside')
})

it('three questions of one notice become three things, each with its own words', async () => {
  await noticeAsks([TILE, NAME, { question: 'Ship on Friday?', choices: ['Yes', 'No'] }], 'The Limits tile is ready.')
  expect(list()).toEqual(['The Limits tile is ready.\n\nIs the new tile right?', 'Keep the old name?', 'Ship on Friday?'])
})

it('coming to the chat brings one up, the newest; ten more visits bring nothing while it is unanswered', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  await noticeAsks([NAME], 'I renamed the page.')
  later()
  await comes()
  expect(texts().at(-1)).toBe('I renamed the page.\n\nKeep the old name?')
  expect(list()).toEqual(['The Limits tile is ready.\n\nIs the new tile right?'])
  const shown = texts()
  for (let visit = 0; visit < 10; visit++) {
    later()
    await comes()
  }
  expect(texts()).toEqual(shown)
  // Said as now, so it reads as the newest thing: not where it was written.
  expect(chatOf(f, botId).at(-1)!.at).toBe(told.at(-1)!.at)
})

it('in the middle of a conversation, or while the bot answers, nothing comes up; after it, it does', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  later()
  await talk('What is on today?', 'Two calls.')
  await comes()
  expect(texts().at(-1)).toBe('Two calls.')
  later()
  await f.bots.service.chatSend({ botId, text: 'And tomorrow?', clientRequestId: 'busy' })
  later()
  await comes()
  expect(texts().at(-1)).toBe('And tomorrow?')
  const turn = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
  await finish(f, turn.payload, 'completed', { text: 'Nothing.' })
  later()
  await comes()
  expect(texts().at(-1)).toBe('The Limits tile is ready.\n\nIs the new tile right?')
})

it('a quiet line that just came is no conversation: the question still comes up', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  later()
  const turn = await noticeTurn()
  await finish(f, turn.payload, 'completed', { text: 'The nightly is out.' })
  expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'The nightly is out.', aside: true })
  await comes()
  expect(texts().at(-1)).toBe('The Limits tile is ready.\n\nIs the new tile right?')
})

it('a picked row comes up even mid-conversation, once', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  await noticeAsks([NAME], 'I renamed the page.')
  await talk('What is on today?', 'Two calls.')
  const { id } = waited('Limits tile')
  await comes(id)
  await comes(id)
  expect(texts().slice(-2)).toEqual(['Two calls.', 'The Limits tile is ready.\n\nIs the new tile right?'])
  expect(list()).toEqual(['I renamed the page.\n\nKeep the old name?'])
  // A message the chat never shows is not handed out by its id.
  f.bots.chat.post({ id: 'bm_wake_1', botId, author: 'bot', kind: 'notice', text: 'Private words' })
  expect(JSON.stringify(await domains.dispatch(context, 'bots.chat.bringUp', { botId, messageId: 'bm_wake_1' }))).not.toContain('Private words')
})

it.each([
  ['a tap', (questionId: string) => f.bots.service.answerQuestion({ botId, questionId, choice: 'Looks good', clientRequestId: 'tap' }), 'Looks good'],
  ['a reply in words', () => f.bots.service.chatSend({ botId, text: 'Yes, ship it', clientRequestId: 'reply', replyTo: waited('Limits tile').id }), 'Yes, ship it']
])('%s on the list answers it, and the chat reads question, then answer', async (_how, answer, said) => {
  const [questionId] = await noticeAsks([TILE], 'The Limits tile is ready.')
  await talk('What is on today?', 'Two calls.')
  await answer(questionId!)
  await flush()
  expect(f.store.question(questionId!)!.status).toBe('answered')
  expect(texts().slice(-3)).toEqual(['Two calls.', 'The Limits tile is ready.\n\nIs the new tile right?', said])
  expect(list()).toEqual([])
})

it('one the bot takes back is not lost: it is in the chat where it was written', async () => {
  const [questionId] = await noticeAsks([TILE], 'The Limits tile is ready.')
  await talk('What is on today?', 'Two calls.')
  await f.bots.service.chatSend({ botId, text: 'Forget the tile', clientRequestId: 'drop' })
  const turn = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
  told = []
  await tool('question_withdraw', turn, { questionId })
  expect(list()).toEqual([])
  const chat = texts()
  expect(chat.indexOf('The Limits tile is ready.\n\nIs the new tile right?')).toBe(chat.indexOf('What is on today?') - 1)
  expect(told.find((message) => message.question?.questionId === questionId)).not.toHaveProperty('waiting')
})

it('it holds nothing: words said to the bot go at once, and it is no card the chat stands at', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  later()
  await comes()
  const open = f.bots.service.openMessages(botId)
  expect(open).toHaveLength(1)
  expect(chatCard(open, chatOf(f, botId))).toBeUndefined()
  await f.bots.service.chatSend({ botId, text: 'What is on today?', clientRequestId: 'spoken', spoken: true })
  await flush()
  expect(f.store.laneActivations(botId, 'chat', ['running'])).toHaveLength(1)
})

it('work a notice started asks the same way it reports: its report is a quiet line, the owner\'s own work\'s is not', async () => {
  const turn = await noticeTurn()
  const { workId } = await f.bots.tools.work.start(botId, turn.payload.activationId, { title: 'Prices', brief: 'Prices, then report.', key: 'w' })
  await finish(f, turn.payload, 'completed', { text: '[SILENT]' })
  await finish(f, (await start(f, workId)).payload, 'completed', { text: 'The V15 is cheapest now.' })
  expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'The V15 is cheapest now.', aside: true })

  await f.bots.service.chatSend({ botId, text: 'Check trains', clientRequestId: 'own' })
  const own = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
  const trains = await f.bots.tools.work.start(botId, own.payload.activationId, { title: 'Trains', brief: 'Trains, then report.', key: 't' })
  await finish(f, own.payload, 'completed', { text: 'On it.' })
  await finish(f, (await start(f, trains.workId)).payload, 'completed', { text: 'The 08:12 gets you there.' })
  expect(chatOf(f, botId).at(-1)!.text).toBe('The 08:12 gets you there.')
  expect(chatOf(f, botId).at(-1)).not.toHaveProperty('aside')
})

it('two questions of work a notice started are two things, in the bot\'s words as its replies are', async () => {
  const turn = await noticeTurn()
  const { workId } = await f.bots.tools.work.start(botId, turn.payload.activationId, { title: 'Page', brief: 'Tidy the page.', key: 'w' })
  await finish(f, turn.payload, 'completed', { text: '[SILENT]' })
  await tool('question_ask', await start(f, workId), { questions: [TILE, NAME] })
  // Voice chats speak what is `text`, and say nothing of a notice.
  expect(f.bots.service.openMessages(botId).map((message) => [words(message), message.kind, message.waiting, message.questions]))
    .toEqual([[TILE.question, 'text', true, undefined], [NAME.question, 'text', true, undefined]])
})

it('however many quiet lines came since, a visit brings no second one while the first is unanswered', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  await noticeAsks([NAME], 'I renamed the page.')
  later()
  await comes()
  for (let line = 1; line <= 60; line++) f.bots.chat.post({ id: `bm_quiet_${line}`, botId, author: 'bot', kind: 'text', text: `Update ${line}.`, activationId: waited('renamed the page').activationId!, lane: 'chat' })
  expect(chatOf(f, botId).at(-1)).toMatchObject({ text: 'Update 60.', aside: true })
  later()
  await comes()
  expect(list()).toEqual(['The Limits tile is ready.\n\nIs the new tile right?'])
})

it('the bot\'s header names the question the chat shows, not one that only waits on the list', async () => {
  await noticeAsks([TILE], 'The Limits tile is ready.')
  await noticeAsks([NAME], 'The notes are sorted.')
  const header = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!.stateText
  // The newest is the next to come up.
  expect(header()).toBe(`Asked: ${NAME.question}`)
  await comes(waited('The Limits tile is ready.').id)
  expect(header()).toBe(`Asked: ${TILE.question}`)
})
