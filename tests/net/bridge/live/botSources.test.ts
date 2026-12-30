/** The bots and one bot's chat as another device follows them: what it shows is what they are once they settle. */
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { botsFeedSource, botStreamSource, type BotStreamsServices } from '../../../../src/mms/bridge/live/bots'
import { LiveView, type LiveSource } from '../../../../src/mms/bridge/live/LiveView'
import type { BotSummary } from '../../../../src/shared/bots/personal/chat'
import type { LivePosition } from '../../../../src/shared/bridge/live'
import type { NodeId } from '../../../../src/shared/net'
import { botFixture, chatOf, createBot, runDispatch, type BotFixture } from '../../../bots/botFixture'

const BOT = 'bot-0123456789ab'
const READER = 'nod_reader' as NodeId

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

/** A bot whose state a test sets, and the state a device last heard of it. */
function follow(sourceOf: (services: BotStreamsServices) => LiveSource, stateIn: (data: any) => string) {
  let summary = { id: BOT, name: 'Penny', state: 'idle' } as unknown as BotSummary
  const events = new EventEmitter()
  const source = sourceOf({
    personalBots: {
      service: {
        list: () => ({ bots: [summary] }),
        summary: () => summary,
        chatList: () => ({ botId: BOT, messages: [], hasMore: false })
      },
      liveActivity: () => undefined,
      feedTelling: () => ({ readSeq: 0 }),
      events
    },
    orchestrator: new EventEmitter()
  } as unknown as BotStreamsServices)
  let shown = ''
  const whole = () => void (shown = stateIn(source.full(READER)))
  const change = (_key: string, _type: string, data: unknown) => void (shown = stateIn(data))
  const stop = source.watch({ change, notice: () => undefined, restart: whole, fail: () => undefined })
  whole()
  return {
    becomes(state: string) {
      summary = { ...summary, state } as BotSummary
      events.emit('changed', { botId: BOT })
    },
    whole,
    shown: () => shown,
    stop
  }
}

it.each([
  ['the bots', (services: BotStreamsServices) => botsFeedSource(services, READER), (feed: any) => feed.bots[0].state],
  ["a bot's chat", (services: BotStreamsServices) => botStreamSource(services, READER, BOT), (state: any) => state.bot.state]
])('%s sent whole in the middle of a change that is taken back are put right', (_what, sourceOf, stateIn) => {
  const bot = follow(sourceOf, stateIn)
  bot.becomes('working')
  bot.whole()
  expect(bot.shown()).toBe('working')
  bot.becomes('idle')
  vi.advanceTimersByTime(1_000)
  expect(bot.shown()).toBe('idle')
  bot.stop()
})

it("tells a bot's chat that its secret cards changed, never what was asked, and nothing of another thread's", () => {
  const secretRequests = new EventEmitter()
  const told: unknown[] = []
  const summary = { id: BOT, name: 'Penny', state: 'idle', homeThreadId: 'home' }
  const source = botStreamSource({
    personalBots: {
      service: { list: () => ({ bots: [summary] }), summary: () => summary, chatList: () => ({ botId: BOT, messages: [], hasMore: false }) },
      liveActivity: () => undefined,
      feedTelling: () => ({ readSeq: 0 }),
      events: new EventEmitter()
    },
    orchestrator: new EventEmitter(),
    secretRequests
  } as unknown as BotStreamsServices, READER, BOT)
  const stop = source.watch({ change: () => undefined, notice: (_key, type, data) => void told.push([type, data]), restart: () => undefined, fail: () => undefined })
  secretRequests.emit('changed', { threadId: 'home', opened: { requestId: 'r', label: 'Weather API key' } })
  secretRequests.emit('changed', { threadId: 'other', opened: true })
  secretRequests.emit('changed', { threadId: 'home' })
  expect(told).toEqual([
    ['secrets.requests.changed', { botId: BOT, opened: true }],
    ['secrets.requests.changed', { botId: BOT }]
  ])
  stop()
  expect(secretRequests.listenerCount('changed')).toBe(0)
})

/** A bot that writes its reply: its chat as a reader follows it. */
function writingBot(phone: boolean) {
  const orchestrator = new EventEmitter()
  const summary = { id: BOT, name: 'Penny', state: 'working', homeThreadId: 'home' }
  const source = botStreamSource({
    personalBots: {
      service: { list: () => ({ bots: [summary] }), summary: () => summary, chatList: () => ({ botId: BOT, messages: [], hasMore: false }) },
      liveActivity: () => undefined,
      feedTelling: () => ({ readSeq: 0 }),
      events: new EventEmitter()
    },
    botReach: { canReach: () => true, hiddenFor: () => undefined, isPhone: () => phone },
    orchestrator
  } as unknown as BotStreamsServices, READER, BOT)
  const view = new LiveView(source)
  const said = (event: string, message: object): void => void orchestrator.emit(event, { threadId: 'home', message })
  let at: LivePosition | undefined
  return {
    writes: (id: string, content: string) => said('thread-message-updated', { id, role: 'assistant', content }),
    calls: (id: string) => said('thread-message', { id, role: 'system', kind: 'tool_call', content: '' }),
    /** The bot's words the reader is sent now. */
    async read(): Promise<string[]> {
      const { batch } = await view.batch(READER, at)
      at = batch.at
      return ('changes' in batch ? batch.changes : []).flatMap(({ type, data }) => (type === 'bots.reply' ? (data as { text?: string }).text ?? [] : []))
    },
    /** The reply being written, as a reader that comes in now is sent it. */
    writing: () => (source.full() as { replies: Array<{ text?: string }> }).replies.map(({ text }) => text),
    close: () => view.close()
  }
}

it.each([
  ['a phone gets only what the bot says', true, ['Adding it now.', '']],
  ['a computer gets the words as they are, and reads the marks itself', false, ['Adding it now.\n[[ask-name]] What should I call you?', '[SILENT]']]
])('while a bot writes, %s', async (_who, phone, shown) => {
  const bot = writingBot(phone)
  await bot.read()
  bot.writes('line', 'Adding it now.\n[[ask-name]] What should I call you?')
  const words = await bot.read()
  bot.writes('end', '[SILENT]')
  expect([...words, ...(await bot.read())]).toEqual(shown)
  bot.close()
})

it('a phone that comes in once a reply turned out silent gets none of its words', async () => {
  const bot = writingBot(true)
  await bot.read()
  bot.writes('end', 'Nothing new.')
  expect(bot.writing()).toEqual(['Nothing new.'])
  bot.writes('end', 'Nothing new. [SILENT]')
  expect(bot.writing()).toEqual([])
  bot.close()
})

it('a line written just before a tool call reaches the reader to its end', async () => {
  const bot = writingBot(true)
  await bot.read()
  bot.writes('line', 'Adding')
  expect(await bot.read()).toEqual(['Adding'])
  bot.writes('line', 'Adding it now.')
  bot.calls('tool')
  expect(await bot.read()).toEqual(['Adding it now.'])
  bot.close()
})

it.each([
  ['/clear', (f: BotFixture, botId: string) => f.bots.clearChat(botId, 'local')],
  ['/reset', (f: BotFixture, botId: string) => f.bots.resetBot(botId, 'local')]
])('a device away for a moment over a %s gets the chat as it is now, with nothing deleted left', async (_name, clear) => {
  vi.useRealTimers()
  const f = botFixture()
  const { botId } = await createBot(f, { reply: 'Deleted reply.' })
  const view = new LiveView(botStreamSource({ personalBots: f.bots, orchestrator: new EventEmitter() } as unknown as BotStreamsServices, READER, botId))
  try {
    const { batch: before } = await view.batch(READER, undefined)
    expect(JSON.stringify(before.full)).toContain('Deleted reply.')
    await clear(f, botId)
    await f.bots.service.chatSend({ botId, text: 'A new start.', clientRequestId: 'after' })
    const now = chatOf(f, botId).map((message) => message.id)
    expect(now.length).toBeGreaterThan(0)
    const { batch } = await view.batch(READER, before.at)
    expect((batch.full as { page: { messages: Array<{ id: string }> } } | undefined)?.page.messages.map((message) => message.id)).toEqual(now)
  } finally {
    view.close()
    f.close()
  }
})

it("a device that opens a bot's chat is told the size of each picture its messages show", async () => {
  vi.useRealTimers()
  const f = botFixture()
  const { botId } = await createBot(f, { reply: 'Hello.' })
  const folder = f.bots.service.filesFolderOf(botId)
  mkdirSync(folder, { recursive: true })
  // A GIF of 40 by 30: its size is in its first bytes.
  writeFileSync(join(folder, 'chart.gif'), Buffer.from('474946383961' + '28001e00' + '000000', 'hex'))
  await f.bots.service.chatSend({ botId, text: 'Show me the chart', clientRequestId: 'chart' })
  await runDispatch(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id, 1, { text: `Here it is: ![chart](${join(folder, 'chart.gif')})` })
  const view = new LiveView(botStreamSource({ personalBots: f.bots, orchestrator: new EventEmitter() } as unknown as BotStreamsServices, READER, botId))
  try {
    const { batch } = await view.batch(READER, undefined)
    const { messages } = (batch.full as { page: { messages: Array<{ pictures?: unknown }> } }).page
    expect(messages.at(-1)!.pictures).toMatchObject({ 'chart.gif': { width: 40, height: 30 } })
  } finally {
    view.close()
    f.close()
  }
})
