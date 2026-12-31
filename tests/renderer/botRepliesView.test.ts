// @vitest-environment jsdom
/** What the owner sees of a bot's reply, event by event: words that reached the screen stay where they were read. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatMessage, BotSummary } from '../../src/shared/bots/personal/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@xterm/xterm', () => import('./xtermStub'))
vi.mock('@xterm/addon-fit', () => import('./xtermStub'))
vi.mock('@xterm/addon-unicode11', () => import('./xtermStub'))
vi.mock('@xterm/addon-web-links', () => import('./xtermStub'))
vi.mock('@xterm/addon-webgl', () => import('./xtermStub'))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { clearBotLiveReplies } = await import('../../src/renderer/stores/botLiveReplies')

const first = [useChatsStore.getInitialState(), useBotsStore.getInitialState(), useAppStore.getInitialState()] as const
const START = Date.parse('2026-12-31T09:00:00.000Z')
const Q1 = 'Add the task about hidden threads.'
const Q2 = 'Should be an easy job for the medium model.'
const LINE = 'I will check how the filters overlap.'
const ANSWER = 'Started the change. Both filters will be checked too.'
const NEXT = 'Moving the fix to the medium model.'

let root: Root
let host: HTMLElement
let fake: FakeBots
let heard: Array<(event: unknown) => void>
let seen: Map<string, string>

const iso = (at = Date.now()) => new Date(at).toISOString()
const textOf = (element: Element) => {
  const copy = element.cloneNode(true) as Element
  for (const extra of copy.querySelectorAll('[aria-hidden="true"], .bot-message-tools, .bot-you-actions, .bot-bubble-time, .bot-bubble-foot, .bot-reply-quote')) extra.remove()
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim()
}
const bubbles = () => [...host.querySelectorAll('.chat-transcript .chat-participant-message')]

/** The chat from top to bottom: `me` the owner's, `bot` posted, `live` still being written or not posted yet, `dots`. */
function screen(): string[] {
  return bubbles().map((bubble) => {
    if (bubble.classList.contains('from-person')) return `me: ${textOf(bubble)}`
    if (bubble.querySelector('.bot-typing')) return 'dots'
    const live = bubble.querySelector('.bot-live-reply')
    return live ? `live: ${textOf(live)}` : `${bubble.classList.contains('bot-cut-reply') ? 'stopped' : 'bot'}: ${textOf(bubble)}`
  })
}

/** Runs `event`, then lets `ms` pass, checking at every step that no word the bot showed has gone or moved up or down past the owner's. */
async function step(event: () => unknown, ms = 0) {
  await act(async () => { await event() })
  for (let passed = 0; passed <= ms; passed += 25) {
    await act(async () => { await vi.advanceTimersByTimeAsync(passed ? 25 : 0) })
    let after = ''
    const now = new Map<string, string>()
    for (const line of screen()) {
      if (line.startsWith('me: ')) after = line
      else if (line !== 'dots') now.set(line.replace(/^\w+: /, ''), after)
    }
    for (const [words, place] of seen) {
      const still = [...now].find(([text]) => text.startsWith(words))
      expect(still, `"${words}" left the screen:\n${screen().join('\n')}`).toBeDefined()
      expect(still![1]).toBe(place)
    }
    seen = now
  }
}
const wait = (ms: number) => step(() => {}, ms)

const bot = (over: Partial<BotSummary> = {}) => summary('inbox', { name: 'Bot', homeThreadId: 'home', ...over })
const turn = (answers: string) => ({ state: 'working' as const, stateText: 'Working…', chat: { activationId: 'act', answers } })
function set(next: BotSummary) {
  fake.bots = [next]
  fake.emit.changed(next.id)
}
/** The turn read the owner's message `answers`. */
const reads = (answers: string) => {
  fake.emit.activity('inbox', null, 'act', undefined, answers)
  set(bot(turn(answers)))
}
function say(over: Record<string, unknown>) {
  for (const listener of heard) listener({ threadId: 'home', message: { role: 'assistant', kind: 'message', content: '', timestamp: iso(), ...over } })
}
const chat = () => fake.chats.inbox!
/** Adds a row at `seq`, else at the chat's end. The owner's leave places free above them, as the service's do (`placeAbove`). */
function post(over: Partial<BotChatMessage>, seq = Math.max(...chat().map((row) => row.seq)) + (over.author === 'owner' ? 10 : 1)) {
  const row = message(seq, { at: iso(), ...over })
  fake.chats.inbox = [...chat(), row].sort((a, b) => a.seq - b.seq)
  fake.emit.message('inbox', row)
}
const owns = (id: string, text: string) => post({ id, author: 'owner', text })
/** Posts the words of the thread's row `row`: above the first message the owner sent after they began. */
function posts(row: string, text: string, over: Partial<BotChatMessage> = {}) {
  const next = chat().find((entry) => entry.author === 'owner' && entry.at > began.get(row)!)
  post({ id: `bm_act_${over.cut ? 'c' : 's'}_${row}`, activationId: 'act', text, streamedAs: row, ...(next ? { at: next.at } : {}), ...over },
    next && Math.max(...chat().filter((entry) => entry.seq < next.seq).map((entry) => entry.seq)) + 1)
}

let began: Map<string, string>
/** Writes `text` in the thread's row `row`, 50 ms an update, and lets the chat show all of it. */
async function writes(row: string, text: string, from = 0) {
  if (!began.has(row)) began.set(row, iso())
  for (let end = from + 9; end < text.length + 9; end += 9) await step(() => say({ id: row, content: text.slice(0, end), timestamp: began.get(row) }), 50)
  await wait(1200)
}

async function open(answers = 'q1') {
  fake.bots = [bot(turn(answers))]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot('inbox'))
  await wait(50)
}

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'Date'] })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  heard = []
  seen = new Map()
  began = new Map()
  fake = fakeBots({ chats: { inbox: [message(1, { id: 'q1', author: 'owner', text: Q1, at: iso() })] } })
  const listen = (listener: (event: unknown) => void) => { heard.push(listener); return () => {} }
  installPreload(fake, { orchestrator: { onThreadMessageUpdated: listen } })
  setBotsClient(fake.client)
  clearBotLiveReplies()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  clearBotLiveReplies()
  useChatsStore.setState(first[0], true)
  useBotsStore.setState(first[1], true)
  useAppStore.setState(first[2], true)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('a finished answer stays where it was read when the owner writes and the bot goes on to that', async () => {
  await open()
  await writes('r1', LINE)
  await step(() => { say({ id: 't1', role: 'system', kind: 'tool_call' }); posts('r1', LINE) }, 200)
  await writes('r2', ANSWER)
  const bubble = bubbles().at(-1)
  await step(() => owns('q2', Q2), 200)
  expect(screen()).toEqual([`me: ${Q1}`, `bot: ${LINE}`, `live: ${ANSWER}`, `me: ${Q2}`, 'dots'])
  await step(() => reads('q2'), 200)
  await writes('r3', NEXT)
  await step(() => posts('r2', ANSWER), 200)
  const all = [`me: ${Q1}`, `bot: ${LINE}`, `bot: ${ANSWER}`, `me: ${Q2}`]
  expect(screen()).toEqual([...all, `live: ${NEXT}`])
  expect(bubbles()[2]).toBe(bubble)
  await step(() => { posts('r3', NEXT); set(bot()) }, 4000)
  expect(screen()).toEqual([...all, `bot: ${NEXT}`])
})

it('a second message in the middle of a word: the reply goes on above it, and what answers it comes below', async () => {
  await open()
  await writes('r1', ANSWER.slice(0, 25))
  await step(() => owns('q2', Q2), 100)
  await writes('r1', ANSWER, 25)
  expect(screen()).toEqual([`me: ${Q1}`, `live: ${ANSWER}`, `me: ${Q2}`, 'dots'])
  await step(() => { posts('r1', ANSWER); reads('q2') }, 200)
  await writes('r2', NEXT)
  expect(screen()).toEqual([`me: ${Q1}`, `bot: ${ANSWER}`, `me: ${Q2}`, `live: ${NEXT}`])
})

it('two texts not posted yet stand together, each posted in its own place', async () => {
  await open()
  await writes('r1', LINE)
  await writes('r2', ANSWER)
  expect(screen()).toEqual([`me: ${Q1}`, `live: ${LINE}`, `live: ${ANSWER}`])
  await step(() => posts('r1', LINE), 100)
  expect(screen()).toEqual([`me: ${Q1}`, `bot: ${LINE}`, `live: ${ANSWER}`])
  await step(() => { posts('r2', ANSWER); set(bot()) }, 4000)
  expect(screen()).toEqual([`me: ${Q1}`, `bot: ${LINE}`, `bot: ${ANSWER}`])
})

it('a reply with an applet keeps its words until it is posted as the turn ends', async () => {
  const applet = '\n\n```mousse-applet\n<p>12 threads</p>\n```'
  await open()
  await writes('r1', `${LINE}${applet}`)
  await step(() => { say({ id: 't1', role: 'system', kind: 'tool_call' }); owns('q2', Q2) }, 200)
  await step(() => reads('q2'), 5000)
  expect(screen()).toEqual([`me: ${Q1}`, `live: ${LINE}`, `me: ${Q2}`, 'dots'])
  await step(() => { posts('r1', LINE); set(bot()) }, 4000)
  expect(screen()).toEqual([`me: ${Q1}`, `bot: ${LINE}`, `me: ${Q2}`])
})

it.each([
  ['Stop in this window', () => { void useBotsStore.getState().stop('inbox', 'act') }, () => {}],
  ['Stop somewhere else', () => {}, () => {}],
  ['a failure', () => {}, () => post({ id: 'e', kind: 'error', text: '', activationId: 'act', error: { kind: 'other', text: 'Something went wrong.' } as never })]
])('%s leaves the words that were read, as a message that stopped', async (_how, asks, then) => {
  await open()
  await writes('r1', ANSWER.slice(0, 30))
  await step(() => { asks(); set(bot()) }, 300)
  await step(() => posts('r1', ANSWER.slice(0, 30), { cut: true }), 100)
  await step(then, 4000)
  expect(screen().slice(0, 2)).toEqual([`me: ${Q1}`, expect.stringMatching(new RegExp(`^stopped: ${ANSWER.slice(0, 30).trim()}`))])
  expect(screen().filter((line) => line.includes(ANSWER.slice(0, 20)))).toHaveLength(1)
})

it('a chat opened while a reply is written shows it from its first word, under what was already posted', async () => {
  fake.chats.inbox!.push(message(2, { id: 'bm_act_s_r1', activationId: 'act', streamedAs: 'r1', text: LINE, at: iso() }))
  fake.bots = [bot(turn('q1'))]
  await act(async () => useChatsStore.getState().activate('p1'))
  await wait(50)
  await act(async () => root.render(createElement(ChatWorkspace)))
  await writes('r2', ANSWER.slice(0, 30))
  await act(async () => useChatsStore.getState().openBot('inbox'))
  await wait(100)
  await writes('r2', ANSWER, 30)
  expect(screen()).toEqual([`me: ${Q1}`, `bot: ${LINE}`, `live: ${ANSWER}`])
})
