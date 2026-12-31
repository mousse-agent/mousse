/**
 * The bot notices its owner (docs/plans/bot-one-person.md, "The bot notices you"; rules 8 and 9 of #3620), over a real
 * engine and a real `bots.db`: while the owner types (`bots.chat.typing`), the bot's updates wait and post right after
 * the answer to the owner's message (`botRepliesStay.test.ts`), in the order written and each once; what needs the owner, and the reply they watched stream, show
 * at once; the hold ends `BOT_TYPING_HOLD_MS` after the last signal, and at a restart. Updates that come while the owner
 * is away make one notification, and what a schedule or a reminder they set brought is never a quiet line.
 *
 * Inputs: what is written while they type (a job's report; a job's question, which needs the owner; the reply of the
 * chat turn they watched; a row the chat never shows); what ends the hold (the owner's message, the hold running out
 * with nothing else posting, a restart); a later signal moving the end; a message written after the hold ran out but
 * before its timer fired; how many wait (two, in order); a released message read and then cleared away; when updates
 * come while the owner is away (minutes apart, past the notification fold's own two minutes); what started a job (the
 * owner's chat, a schedule, a reminder they set).
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { BOT_TYPING_HOLD_MS, type BotChatMessage } from '../../src/shared/bots/personal/chat'
import { WAKE_LINE_PREFIX } from '../../src/shared/bots/personal/wakes'
import { quietLine } from '../../src/renderer/components/bots/botChatShape'
import type { BotTelling } from '../../src/shared/bots/personal/telling'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext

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

/** The owner types in the bot's message box, as their window says it. */
const typing = () => domains.dispatch(context, 'bots.chat.typing', { botId })

/** The chat hands off work titled `title`, which then runs. */
async function job(title: string, key: string) {
  await f.bots.service.chatSend({ botId, text: `Please do: ${title}`, clientRequestId: `m-${key}` })
  const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const turn = await start(f, chat.id)
  const { workId } = await f.bots.tools.work.start(botId, chat.id, { title, brief: `${title}, then report.`, key })
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  return { workId, work: await start(f, workId) }
}

const texts = () => chatOf(f, botId).map((message) => message.text)
/** The hold timers set so far (`BotTypingHolds`), oldest first. */
const holdTimers = () => f.timers.filter((timer) => timer.ms === BOT_TYPING_HOLD_MS)
/** The owner types, and the timer that ends the hold this signal starts. */
async function typingTimer() {
  const before = f.timers.length
  await typing()
  return f.timers.slice(before).find((timer) => timer.ms === BOT_TYPING_HOLD_MS)!
}
const unread = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!.unread

it('while the owner types, reports wait, then post right after the answer to their message, in the order written, each once', async () => {
  const prices = await job('Prices', 'p')
  const trains = await job('Trains', 't')
  await typing()
  told = []
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  await finish(f, trains.work.payload, 'completed', { text: 'Trains: the 08:12 gets you there.' })
  expect(texts()).not.toContain('Prices: the V15 is cheapest.')
  expect(texts()).not.toContain('Trains: the 08:12 gets you there.')
  expect(told).toEqual([])
  const { message } = await f.bots.service.chatSend({ botId, text: 'And book it', clientRequestId: 'sent' })
  await flush()
  expect(texts().at(-1)).toBe('And book it')
  await finish(f, (await start(f, message.activationId!)).payload, 'completed', { text: 'Booked.' })
  expect(texts().slice(-4)).toEqual(['And book it', 'Booked.', 'Prices: the V15 is cheapest.', 'Trains: the 08:12 gets you there.'])
  expect(told.map((row) => row.text).filter((text, index, all) => all.indexOf(text) === index)).toEqual(['And book it', 'Booked.', 'Prices: the V15 is cheapest.', 'Trains: the 08:12 gets you there.'])
  expect(texts().filter((text) => text.startsWith('Prices:'))).toHaveLength(1)
})

it('what needs the owner shows at once while they type: a job\'s question is not held', async () => {
  const { workId, work } = await job('Flat hunt', 'f')
  await typing()
  const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
  const ctx = { caller: { threadId: work.payload.threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId: work.payload.threadId, bot: work.prepared.authority }, toolCallId: 'ask', signal: new AbortController().signal, transport: 'mcp' } as unknown as ToolCallContext
  await (tools.get('question_ask') as MousseTool).handler({ question: 'Which flat?', choices: ['Flat A', 'Flat B'] }, ctx)
  expect(chatOf(f, botId).find((message) => message.question && message.activationId === workId)?.question?.status).toBe('open')
})

it('with no message, the hold ends BOT_TYPING_HOLD_MS after the last signal, and what it held posts before anything newer', async () => {
  const first = await job('Prices', 'p')
  const second = await job('Trains', 't')
  const t0 = f.clock.now
  await typing()
  f.clock.now = t0 + 5_000
  // A later signal moves the end: the first one's timer ends nothing.
  await typing()
  await finish(f, first.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  f.clock.now = t0 + BOT_TYPING_HOLD_MS + 1
  holdTimers()[0]!.fn()
  expect(texts()).not.toContain('Prices: the V15 is cheapest.')
  // Its end passed before its timer fired: a message written now posts after what was held.
  f.clock.now = t0 + 5_000 + BOT_TYPING_HOLD_MS + 1
  await finish(f, second.work.payload, 'completed', { text: 'Trains: the 08:12 gets you there.' })
  expect(texts().slice(-2)).toEqual(['Prices: the V15 is cheapest.', 'Trains: the 08:12 gets you there.'])
  holdTimers().at(-1)!.fn()
  expect(texts().filter((text) => text.startsWith('Prices:'))).toHaveLength(1)
})

it('a restart ends the hold: what it held posts', async () => {
  const prices = await job('Prices', 'p')
  await typing()
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  expect(texts()).not.toContain('Prices: the V15 is cheapest.')
  await f.restart()
  expect(texts().at(-1)).toBe('Prices: the V15 is cheapest.')
})

it('updates that come minutes apart while the owner is away make one notification', async () => {
  const jobs = [await job('Prices', 'p'), await job('Trains', 't'), await job('Hotels', 'h')]
  const tellings: BotTelling[] = []
  f.bots.events.on('tell', (telling: BotTelling) => tellings.push(telling))
  f.bots.setTellingWindows(1)
  const reports: string[] = []
  for (const [index, { work }] of jobs.entries()) {
    f.clock.now += 5 * 60_000
    await finish(f, work.payload, 'completed', { text: `Report ${index + 1}: done.` })
    reports.push(chatOf(f, botId).find((message) => message.text === `Report ${index + 1}: done.`)!.id)
    await f.bots.deliverDueReminders()
  }
  const ids = new Set(reports.map((id) => tellings.find((telling) => telling.rows.some((row) => row.messageId === id))?.id))
  expect(ids.size).toBe(1)
  expect([...ids][0]).toBeDefined()
  expect(tellings.at(-1)!.rows.map((row) => row.messageId)).toEqual(expect.arrayContaining(reports))
})

// The chat never groups what the owner asked for on a timer: the service marks it (`BotChatMessage.scheduled`).
it('a scheduled run\'s report is marked as the owner\'s schedule; a job\'s report is not', async () => {
  const { work } = await job('Prices', 'p')
  await finish(f, work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Morning digest.' }, 'owner')
  await f.tickSchedules(new Date(f.clock.now + 5 * 60_000 + 1_000))
  const run = await start(f, f.store.listActivations(botId).find((row) => row.trigger.kind === 'schedule')!.id)
  await finish(f, run.payload, 'completed', { text: 'Digest: 3 new listings.' })
  const chat = chatOf(f, botId)
  expect(chat.find((message) => message.text === 'Digest: 3 new listings.')?.scheduled).toBe(true)
  expect(chat.find((message) => message.text === 'Prices: the V15 is cheapest.')).toMatchObject({ kind: 'run_report' })
  expect(chat.find((message) => message.text === 'Prices: the V15 is cheapest.')?.scheduled).toBeUndefined()
})

it('in a chat where nothing else happens, the hold running out posts what it held', async () => {
  const prices = await job('Prices', 'p')
  const timer = await typingTimer()
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  expect(texts()).not.toContain('Prices: the V15 is cheapest.')
  f.clock.now += BOT_TYPING_HOLD_MS + 1
  timer.fn()
  expect(texts().at(-1)).toBe('Prices: the V15 is cheapest.')
})

it('a row the chat never shows neither waits nor ends the hold: a thread\'s message to the bot leaves the report held', async () => {
  const prices = await job('Prices', 'p')
  await typing()
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  f.bots.chat.post({ id: `${WAKE_LINE_PREFIX}threadmsg_t1_act_1`, botId, author: 'bot', kind: 'notice', text: 'A thread wrote to you.' })
  expect(texts()).not.toContain('Prices: the V15 is cheapest.')
})

it('the reply the owner watched stream posts while they type; a job\'s report written at the same moment waits', async () => {
  const prices = await job('Prices', 'p')
  await f.bots.service.chatSend({ botId, text: 'How is it going?', clientRequestId: 'ask' })
  const turn = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
  await typing()
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  await finish(f, turn.payload, 'completed', { text: 'Still going: prices are nearly done.' })
  expect(texts().at(-1)).toBe('Still going: prices are nearly done.')
  expect(texts()).not.toContain('Prices: the V15 is cheapest.')
})

it('a held message that posted, was read and was cleared away never makes a later message count as read', async () => {
  const prices = await job('Prices', 'p')
  const trains = await job('Trains', 't')
  const timer = await typingTimer()
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  f.clock.now += BOT_TYPING_HOLD_MS + 1
  timer.fn()
  const posted = chatOf(f, botId).at(-1)!
  expect(posted.text).toBe('Prices: the V15 is cheapest.')
  f.bots.markRead(botId, posted.seq)
  await f.bots.service.chatClear(botId, 'local')
  const tellings: BotTelling[] = []
  f.bots.events.on('tell', (telling: BotTelling) => tellings.push(telling))
  f.bots.setTellingWindows(1)
  await finish(f, trains.work.payload, 'completed', { text: 'Trains: the 08:12 gets you there.' })
  const report = chatOf(f, botId).find((message) => message.text === 'Trains: the 08:12 gets you there.')!
  expect(report.seq).toBeGreaterThan(posted.seq)
  expect(unread()).toBe(1)
  await f.bots.deliverDueReminders()
  expect(tellings.some((telling) => telling.rows.some((row) => row.messageId === report.id))).toBe(true)
})

it('reports of work the owner asked for, now or by a reminder they set, are never quiet lines', async () => {
  const prices = await job('Prices', 'p')
  const trains = await job('Trains', 't')
  await f.bots.service.chatSend({ botId, text: 'Check the weather tomorrow and tell me', clientRequestId: 'remind' })
  const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const turn = await start(f, chat.id)
  f.bots.tools.reminders.add(botId, chat.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Checking the weather.', work: { title: 'Weather', brief: 'Check tomorrow\'s weather.' } })
  await finish(f, turn.payload, 'completed', { text: 'I will.' })
  f.clock.now += 60 * 60_000
  await f.bots.maintain(new Date(f.clock.now))
  const weather = await start(f, f.store.laneActivations(botId, 'run', ['running', 'queued']).find((row) => row.trigger.kind === 'work' && row.trigger.title === 'Weather')!.id)
  await finish(f, prices.work.payload, 'completed', { text: 'Prices: the V15 is cheapest.' })
  await finish(f, weather.payload, 'completed', { text: 'Weather: dry and sunny tomorrow.' })
  await finish(f, trains.work.payload, 'completed', { text: 'Trains: the 08:12 gets you there.' })
  const messages = chatOf(f, botId)
  for (const report of ['Prices:', 'Trains:', 'Weather:']) expect(messages.some((message) => message.text.startsWith(report)), report).toBe(true)
  // They asked for all three, so each is an answer to them: none is a quiet line.
  expect(messages.filter((message) => quietLine({ kind: 'message', message }))).toEqual([])
  expect(messages.find((message) => message.text.startsWith('Weather:'))?.scheduled).toBe(true)
})
