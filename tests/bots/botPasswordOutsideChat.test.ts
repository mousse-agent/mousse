import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { RemoteBotTellings } from '../../src/mms/bridge/routed/RemoteBotTellings'
import type { BotWatchers } from '../../src/mms/bots/watchers'
import type { BotFeedRow } from '../../src/mms/bridge/remote/BotStreamSources'
import type { BotTelling } from '../../src/shared/bots/personal/telling'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

/**
 * A password a bot's memory keeps, once the bot's words say it (docs/bot-memory.md): the bot's own chat shows it, and
 * the bot list, notifications here and on another computer, searches, what another agent reads and Mousse's log do not.
 * Forget takes it out of everything `bots.db` keeps of the bot.
 */

const VALUE = 'cedar-lantern 41'
let f: BotFixture
let botId: string
let memory: BotMemoryStore
let logged: string[]

beforeEach(async () => {
  logged = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(JSON.stringify(args)) })
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
  memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  expect(memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Wi-Fi password', secret: VALUE })).toMatchObject({ id: 'm1' })
})
afterEach(() => {
  expect(logged.join('\n')).not.toContain('cedar')
  vi.restoreAllMocks()
  f.close()
})

/** The owner writes and the bot answers, handing off work and setting a reminder on the way when `more`. */
async function exchange(text: string, reply: string, more = false) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: 'ask' })
  const { id } = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const turn = await start(f, id)
  if (more) {
    await f.bots.tools.work.start(botId, id, { title: `Join ${VALUE}`, brief: `Use ${VALUE} on the TV.`, key: 'w' })
    f.bots.tools.reminders.add(botId, id, { dueAt: new Date(f.clock.now + 3_600_000).toISOString(), text: `Change ${VALUE} today` })
  }
  await finish(f, turn.payload, 'completed', { text: reply })
}
const summary = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!

it('shows in the chat, and as dots in the bot list, notifications, searches and what another agent reads', async () => {
  const tellings: BotTelling[] = []
  f.bots.events.on('tell', (telling: BotTelling) => tellings.push(telling))
  f.bots.setTellingWindows(1)
  await exchange('What is the Wi-Fi password?', `It is ${VALUE}.`)
  f.clock.now += 5 * 60_000
  await f.bots.deliverDueReminders()
  expect(chatOf(f, botId).at(-1)!.text).toBe(`It is ${VALUE}.`)
  expect(summary()).toMatchObject({ stateText: 'It is •••••.', lastReply: 'It is •••••.', last: { text: 'It is •••••.' } })
  expect(tellings.map((telling) => telling.body)).toContain('It is •••••.')
  // Its words are not found by the password, and a snippet of a message found by its other words shows dots.
  expect(f.bots.service.searchChats('cedar')).toEqual([])
  const outside = JSON.stringify([summary(), tellings, f.bots.feedTelling(botId), f.bots.searchBotChats('it is', 20), f.bots.readBotChat(`bot:${botId}`)])
  expect(outside).not.toContain('cedar')
  expect(outside.match(/It is •••••\./g)!.length).toBeGreaterThan(4)
})

it('a question and a work title that say it show dots in the bot list', async () => {
  await exchange('Join the TV', 'On it.', true)
  expect(summary().stateText).toContain('Join •••••')
  expect(JSON.stringify(summary())).not.toContain('cedar')
  const work = f.store.listActivations(botId).find((row) => row.trigger.kind === 'work')!
  f.store.insertQuestion({ id: 'q1', botId, activationId: work.id, dispatchN: 1, lane: 'run', spec: { question: `Is ${VALUE} right?`, choices: [] } as never, createdAt: f.store.now() })
  expect(JSON.stringify(summary())).not.toContain('cedar')
})

it('an error, a background command, a reminder and a schedule that say it show dots in the bot list and on the bot\'s page', async () => {
  await f.bots.service.chatSend({ botId, text: 'Remind me', clientRequestId: 'ask' })
  const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  f.bots.tools.reminders.add(botId, turn.id, { dueAt: new Date(f.clock.now + 3_600_000).toISOString(), text: `Change ${VALUE}` })
  vi.spyOn((f.bots as unknown as { watchers: BotWatchers }).watchers, 'list').mockReturnValue([{ id: 'w1', title: `Try ${VALUE}`, command: `join ${VALUE}`, lastLine: `${VALUE} failed`, startedAt: f.store.now(), until: f.store.now() }] as never)
  f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: `Rotate ${VALUE}` }, 'owner')
  f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, say: `Retire ${VALUE}` }, 'owner')
  f.store.setError(botId, { code: 'model_unavailable', error: { text: `Could not sign in with ${VALUE}.` } })
  const text = JSON.stringify([summary(), f.bots.service.get(botId)])
  for (const words of ['Could not sign in with •••••.', 'Change •••••', 'Try •••••', 'join •••••', '••••• failed', 'Rotate •••••', 'Says “Retire •••••”']) expect(text).toContain(words)
  expect(text).not.toContain('cedar')
})

it('another computer words its notification without it', async () => {
  const row = (attention: unknown[]) => ({ id: botId, name: 'Pip', readSeq: 0, telling: { attention } }) as unknown as BotFeedRow
  await exchange('What is the Wi-Fi password?', `It is ${VALUE}.`)
  const { attention } = f.bots.feedTelling(botId)
  const told = attention.find((entry) => entry.words)!
  expect(told.words).toBe('It is •••••.')
  const tellings: BotTelling[] = []
  const message = f.bots.chat.toMessage(f.store.message(told.id)!)
  const remote = new RemoteBotTellings({ emit: (telling) => tellings.push(telling), quiet: () => false, sounds: () => undefined, messages: async () => [message] as never })
  remote.attach(1)
  remote.feed('nod_a' as never, [row([])], false)
  remote.feed('nod_a' as never, [row([told])], true)
  await vi.waitFor(() => expect(tellings).toHaveLength(1))
  expect(tellings[0]).toMatchObject({ title: 'Pip', body: 'It is •••••.' })
})

it('Forget leaves it nowhere in what is kept of the bot, and the rest of its words stay', async () => {
  await exchange(`The Wi-Fi password is ${VALUE}`, `Saved ${VALUE}.`, true)
  const tables = f.store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bot%' AND sql NOT LIKE 'CREATE VIRTUAL%'").map((row) => String(row.name))
  const holding = () => tables.flatMap((name) => f.store.all(`SELECT * FROM ${name}`).flatMap((row) =>
    Object.entries(row).filter(([, value]) => String(value).includes('cedar')).map(([column]) => `${name}.${column}`)))
  expect(holding()).toEqual(expect.arrayContaining(['bot_memories.secret', 'bot_messages.text', 'bot_activations.trigger_json', 'bot_reminders.text']))
  expect(memory.forget(botId, { id: 'm1', by: 'owner_ui' })).not.toHaveProperty('error')
  expect(holding()).toEqual([])
  const reply = chatOf(f, botId).at(-1)!
  expect(reply.text.slice(0, reply.plainFrom)).toBe('Saved [removed at your request].')
  expect(reply.cards).toMatchObject([{ type: 'reminder', text: 'Change [removed at your request] today' }])
  expect(f.store.waitingReminders(botId)[0]!.text).toBe('Change [removed at your request] today')
  // What was cut still runs: the work it was handed starts with the rest of its request.
  const work = f.store.listActivations(botId).find((row) => row.trigger.kind === 'work')!
  expect((work.trigger as { input: string }).input).toContain('Use [removed at your request] on the TV.')
})
