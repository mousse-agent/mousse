import { events } from './preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BotChatMessage, BotSummary } from '../../../src/shared/bots/personal/chat'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotChatView } from '../../../src/renderer/components/bots/BotChatView'
import { setBotsClient, useBotsStore } from '../../../src/renderer/stores/botsStore'
import { openBotMessage } from '../../../src/renderer/lib/botMessageLink'
import { setAnimationSpeed } from '../../../src/renderer/lib/motion'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

const AT = '2026-11-07T09:00:00.000Z'
// Working on a chat turn in its home thread: what that thread writes is the reply streaming into the chat.
const working: BotSummary = { id: 'alpha', name: 'alpha', description: 'Looks after my PC.', look: { colour: 'green', accessory: 'beret' }, state: 'working', stateText: 'Working…', unread: 0, createdAt: AT, homeThreadId: 'home1', chat: { activationId: 'act1' } }
const idle: BotSummary = { ...working, state: 'idle', stateText: '', chat: undefined }
const WORDS = 'the drive check finished and the backup folder is smaller than last week so nothing needs moving today'.split(' ')
const prose = (seed: number, length: number) => { let text = ''; for (let index = seed; text.length < length; index++) text += `${WORDS[(index * 7) % WORDS.length]} `; return text.trim() }
/** 160 messages: the chat loads the newest 50 first, and older pages as the reader reaches the top. */
const MESSAGES: BotChatMessage[] = Array.from({ length: 160 }, (_, index) => {
  const seq = index + 1
  return { seq, id: `m${seq}`, at: AT, author: seq % 2 ? 'owner' : 'bot', kind: 'text', text: `${prose(seq, 80 + (seq * 37) % 300)}.`, chips: [] }
})

/** Older pages wait here while `holding`, until `release`. */
let holding = false
const held: Array<() => void> = []
/** The seq the next message sent from the box is posted with. */
let sending = 0
const client = new Proxy({
  list: async () => [working],
  get: async () => ({ summary: working, permissions: [], runs: [] }),
  messages: async (_botId: string, page: { beforeSeq?: number; limit?: number } = {}) => {
    const before = page.beforeSeq === undefined ? MESSAGES : MESSAGES.filter((message) => message.seq < page.beforeSeq!)
    if (page.beforeSeq !== undefined && holding) await new Promise<void>((done) => held.push(done))
    return { messages: before.slice(-(page.limit ?? 50)) }
  },
  markRead: async () => undefined,
  /** The owner's own message, typed into the box: posted after a moment, as over the wire. */
  send: async (_botId: string, text: string, clientRequestId: string): Promise<BotChatMessage> => {
    await new Promise((done) => setTimeout(done, 60))
    return { seq: sending, id: `m${sending}`, at: AT, author: 'owner', kind: 'text', text, chips: [], clientRequestId }
  }
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => {
  // A message that folds itself in a resize observer's callback leaves the rest of that round for the next frame.
  if (event.message === 'ResizeObserver loop completed with undelivered notifications.') event.preventDefault()
  else errors.push(event.message)
})
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const transcript = () => document.querySelector<HTMLElement>('.bot-conversation .chat-transcript')!
const render = (bot: BotSummary) => flushSync(() => root.render(<div className="chat-workspace" style={{ display: 'flex', width: 1000, height: 720 }}><BotChatView bot={bot} /></div>))
const top = (element: Element | null | undefined) => (element ? Math.round(element.getBoundingClientRect().top - transcript().getBoundingClientRect().top) : null)
const post = (message: BotChatMessage) => { for (const listener of events.posted) listener({ botId: 'alpha', message } as never) }
let streamed = ''
let streaming: ReturnType<typeof setInterval> | undefined
/** The live bubble as it was drawn while streaming: the posted reply must be this same element. */
let live: Element | null = null
/** Where the chat was as the last awaited wheel turn reached the page (`qa.moves`). */
let wheeled: ReturnType<typeof qa.view> | undefined

const qa = {
  load: async () => {
    setBotsClient(client)
    useBotsStore.getState().activate('profile')
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat('alpha')
    render(working)
  },
  ready: () => Boolean(document.querySelector('[data-message-id="m160"]')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  /** The reply streams in the home thread, many words every 30 ms, until it is far taller than the chat. */
  stream: () => {
    for (const listener of events.added) listener({ threadId: 'home1', message: { id: 'u1', role: 'user', content: 'Check the drives.', timestamp: AT } } as never)
    let words = 0
    streaming = setInterval(() => {
      for (let index = 0; index < 6; index++) {
        words += 1
        streamed += `checking drive ${words} for free space${words % 10 === 0 ? '.\n\n' : ' '}`
      }
      for (const listener of events.updated) listener({ threadId: 'home1', message: { id: 'r1', role: 'assistant', content: streamed, timestamp: AT, streaming: true } } as never)
      if (words > 900) clearInterval(streaming)
    }, 30)
  },
  /** The live reply's bubble: its height, and its top below the chat's top. */
  live: () => {
    const article = document.querySelector('.bot-conversation article.bot-turn')
    if (article && !live) live = article
    return { height: Math.round(article?.getBoundingClientRect().height ?? 0), top: top(article) }
  },
  /** The reply is posted as the turn's message and the turn ends. */
  post: () => {
    clearInterval(streaming)
    for (const listener of events.updated) listener({ threadId: 'home1', message: { id: 'r1', role: 'assistant', content: streamed, timestamp: AT, streaming: false } } as never)
    post({ seq: 161, id: 'm161', at: AT, author: 'bot', kind: 'text', text: streamed.trim(), chips: [], activationId: 'act1', streamedAs: 'r1' })
    render(idle)
  },
  /** The posted reply: whether it is the live bubble's own element, and its top. */
  posted: () => {
    const article = document.querySelector('[data-message-id="m161"]')?.closest('article')
    return { same: Boolean(article) && article === live, top: top(article) }
  },
  /** A button's centre, in page pixels, for a real click. */
  point: (selector: string) => { const box = document.querySelector(selector)!.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } },
  /** The composer field's height, in px. */
  composerHeight: () => Math.round(document.querySelector('.bot-input-area textarea')!.getBoundingClientRect().height),
  /** The middle of the chat, for a real wheel. */
  middle: () => { const box = transcript().getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } },
  scroll: (to: number) => { transcript().scrollTop = to },
  /** Scrolls so `id`'s Show less sits 300 px below the chat's top. */
  toToggle: (id: string) => { transcript().scrollTop += (top(document.querySelector(`[data-turn-key="${id}"] .bot-message-fold-toggle`)) ?? 0) - 300 },
  /** The first row that shows: its message id and its top. */
  anchor: () => {
    const laneTop = transcript().getBoundingClientRect().top
    const row = Array.from(transcript().querySelectorAll<HTMLElement>(':scope > [data-turn-key]')).find((element) => element.getBoundingClientRect().bottom > laneTop + 1)
    return row ? { id: row.dataset.turnKey!, top: top(row) } : null
  },
  topOf: (id: string) => top(document.querySelector(`[data-turn-key="${id}"]`)),
  holdOlder: () => { holding = true },
  /** The older page and a new reply arrive together. */
  appendAndRelease: () => {
    post({ seq: 162, id: 'm162', at: AT, author: 'bot', kind: 'text', text: 'One more thing: the drive is fine.', chips: [] })
    holding = false
    for (const done of held.splice(0)) done()
  },
  open: (id: string) => { void openBotMessage('alpha', id) },
  /** A new reply from the bot, a few lines long. */
  reply: (seq: number, steps = 0) => post({ seq, id: `m${seq}`, at: AT, author: 'bot', kind: 'text', text: prose(seq, 400), chips: Array.from({ length: steps }, (_, index) => ({ icon: 'read', text: `read file ${index + 1}` })) }),
  /** A reply whose steps are open: its top, its time's and the steps' end, below the chat's top, and how tall the chat is. */
  steps: (id: string) => {
    const article = document.querySelector(`[data-turn-key="${id}"]`)!
    const fold = article.querySelector('.bot-steps-fold')!
    return { reply: top(article)!, time: top(article.querySelector('.bot-worked'))!, end: top(fold)! + Math.round(fold.getBoundingClientRect().height), chat: transcript().clientHeight }
  },
  /** The whole chat, no taller than `px` (it fills the window, 760). */
  tall: (px: number) => { document.querySelector<HTMLElement>('.chat-workspace')!.style.maxHeight = `${px}px` },
  /** Until nothing has moved the chat for 20 frames. */
  rest: async () => {
    for (let still = 0, was = ''; still < 20;) {
      await frame()
      const now = `${transcript().scrollTop} ${transcript().scrollHeight}`
      still = now === was ? still + 1 : 0
      was = now
    }
  },
  /**
   * A new reply arrives at the end, or a message of the owner's as the bot types: where the message above it is on each
   * frame until the chat has come to rest.
   */
  replyByFrame: async (seq: number, asItTypes = false) => {
    if (asItTypes) {
      render({ ...working, chat: { activationId: `act${seq}` } })
      await qa.frames(90)
    }
    const above = Array.from(transcript().querySelectorAll(':scope > [data-turn-key^="m"]')).at(-1)!
    const at = () => Math.round((above.getBoundingClientRect().top - transcript().getBoundingClientRect().top) * 10) / 10
    const tops = [at()]
    if (asItTypes) post({ seq, id: `m${seq}`, at: AT, author: 'owner', kind: 'text', text: prose(seq, 200), chips: [] })
    else qa.reply(seq)
    for (let still = 0; still < 20;) {
      await frame()
      const now = at()
      still = tops.length > 1 && now === tops.at(-1) ? still + 1 : 0
      tops.push(now)
    }
    return tops
  },
  /**
   * The owner's message, then a reply posted while its bubble is still growing in: on each frame until the chat has come to
   * rest, how strongly the bubble shows and where the message above it is.
   */
  postedAsItGrows: async (seq: number) => {
    post({ seq, id: `m${seq}`, at: AT, author: 'owner', kind: 'text', text: prose(seq, 200), chips: [], activationId: 'act2' })
    render({ ...working, chat: { activationId: 'act2' } })
    for (const listener of events.added) listener({ threadId: 'home1', message: { id: 'u2', role: 'user', content: 'And the backup?', timestamp: AT } } as never)
    const row = (id: string) => transcript().querySelector<HTMLElement>(`:scope > [data-turn-key="${id}"]`)!
    const bubble = () => transcript().querySelector<HTMLElement>('article.bot-turn') ?? row(`m${seq + 1}`)
    while (!transcript().querySelector('article.bot-turn')) await frame()
    const frames: Array<{ shows: number; top: number }> = []
    let posted = false
    for (let still = 0; still < 20;) {
      await frame()
      const now = { shows: Number(getComputedStyle(bubble()).opacity), top: Math.round((row(`m${seq}`).getBoundingClientRect().top - transcript().getBoundingClientRect().top) * 10) / 10 }
      still = posted && frames.at(-1)?.top === now.top ? still + 1 : 0
      frames.push(now)
      if (!posted && now.shows > 0.6) {
        posted = true
        post({ seq: seq + 1, id: `m${seq + 1}`, at: AT, author: 'bot', kind: 'text', text: prose(seq, 400), chips: [], activationId: 'act2' })
        render(idle)
      }
    }
    return frames
  },
  /** A new reply glides the chat to its end, and near it the newest bubble is measured, which makes it shorter for a moment. */
  measuredAsItGlides: async (seq: number) => {
    const above = Array.from(transcript().querySelectorAll(':scope > [data-turn-key]')).at(-1)!
    const at = () => Math.round((above.getBoundingClientRect().top - transcript().getBoundingClientRect().top) * 10) / 10
    qa.reply(seq)
    const tops = [at()]
    let measured = 0
    for (let still = 0; still < 20;) {
      await frame()
      const lane = transcript()
      const left = lane.scrollHeight - lane.scrollTop - lane.clientHeight
      if (!measured && left > 1 && left < 15) {
        const newest = lane.querySelector<HTMLElement>(`:scope > [data-turn-key="m${seq}"]`)!
        newest.style.display = 'none'
        measured = Math.round(at() - tops.at(-1)!)
        newest.style.display = ''
        render({ ...idle })
      }
      const now = at()
      still = now === tops.at(-1) ? still + 1 : 0
      tops.push(now)
    }
    return { tops, measured }
  },
  /**
   * The message box takes one more line, and the chat is drawn again before that frame (another chip, say); a reply is
   * posted on the next one: where the last message is on each frame until the chat has come to rest.
   */
  drawnAsTheBoxGrows: async (seq: number) => {
    const above = Array.from(transcript().querySelectorAll(':scope > [data-turn-key]')).at(-1)!
    const at = () => Math.round((above.getBoundingClientRect().top - transcript().getBoundingClientRect().top) * 10) / 10
    const box = document.querySelector<HTMLElement>('.bot-input-area textarea')!
    const tops = [at()]
    box.style.minHeight = `${box.getBoundingClientRect().height + 24}px`
    render({ ...working, chat: { activationId: `act${seq - 1}` } })
    for (let still = 0; still < 20;) {
      await frame()
      const now = at()
      if (tops.length === 2) qa.reply(seq)
      still = now === tops.at(-1) ? still + 1 : 0
      tops.push(now)
    }
    return tops
  },
  sending: (seq: number) => { sending = seq },
  /** The bot starts on it: its typing bubble grows in at the end. */
  typing: (activationId: string) => render({ ...working, chat: { activationId } }),
  /** The owner answers 24 quotes one by one in a long message, which folds. */
  ownerQuotes: (seq: number) => post({ seq, id: `m${seq}`, at: AT, author: 'owner', kind: 'text', text: Array.from({ length: 24 }, (_, index) => `> ${prose(index, 120)}\n\n${prose(index + 3, 80)}`).join('\n\n'), chips: [] }),
  /** From the last message's bottom to the end of what the chat scrolls over, in px. */
  belowLast: () => {
    const lane = transcript()
    const last = Array.from(lane.querySelectorAll(':scope > [data-turn-key]')).at(-1)!
    return Math.round(lane.scrollHeight - lane.scrollTop - (last.getBoundingClientRect().bottom - lane.getBoundingClientRect().top))
  },
  speed: (speed: 'off' | 'normal') => setAnimationSpeed(speed),
  /** Where the chat is: its scroll, how far from its end, the Go to latest button's words, rows drawn and the lit message. */
  view: () => {
    const lane = transcript()
    return {
      top: Math.round(lane.scrollTop),
      fromEnd: Math.round(lane.scrollHeight - lane.scrollTop - lane.clientHeight),
      jump: document.querySelector('.bot-jump')?.textContent ?? null,
      rows: lane.querySelectorAll(':scope > [data-turn-key]').length,
      lit: Array.from(lane.querySelectorAll('.is-shown')).map((element) => element.getAttribute('data-turn-key'))
    }
  },
  /** Resolves once the chat has scrolled from where it is now, with the next real wheel turn's view being kept from here on. */
  moves: async () => {
    const from = transcript().scrollTop
    wheeled = undefined
    window.addEventListener('wheel', () => { wheeled = qa.view() }, { capture: true, once: true, passive: true })
    while (transcript().scrollTop === from) await frame()
  },
  /** Where the chat was as that wheel turn reached the page, before anything answered it. */
  wheeled: async () => {
    while (!wheeled) await frame()
    return wheeled
  },
  errors: () => errors,
  unmount: () => { clearInterval(streaming); root.unmount() }
}
;(window as unknown as { qa: typeof qa }).qa = qa
