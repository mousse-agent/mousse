/** The bots and one bot's chat as another device follows them: what it shows is what they are once they settle. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { botsFeedSource, botStreamSource, type BotStreamsServices } from '../../../../src/mms/bridge/live/bots'
import type { LiveSource } from '../../../../src/mms/bridge/live/LiveView'
import type { BotSummary } from '../../../../src/shared/bots/personal/chat'
import type { NodeId } from '../../../../src/shared/net'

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
