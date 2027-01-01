import '../bot-chat-width/preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BotChatCard, BotChatMessage, BotDetail, BotSummary } from '../../../src/shared/bots/personal/chat'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotChatView } from '../../../src/renderer/components/bots/BotChatView'
import { setBotsClient, useBotsStore } from '../../../src/renderer/stores/botsStore'
import { plainCards } from '../../../src/shared/bots/personal/cards'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

/**
 * A bot chat with a reply that set four reminders (one due within the hour, a long one, a paused one and a daily one),
 * one that set, changed and removed some, and replies whose time sits on their last line: a short one, a long one (whose
 * last line `qa.fill` fills until the time must wrap), and the owner's.
 */
const now = Date.now()
const AT = new Date(now - 60_000).toISOString()
const bot: BotSummary = { id: 'physio', name: 'Physio', description: 'Keeps my routine.', look: { colour: 'green', accessory: 'beret' }, state: 'idle', stateText: '', unread: 0, createdAt: AT }
const nextAt = (hours: number) => new Date(now + hours * 3_600_000).toISOString()
const SOON = new Date(now + 35 * 60_000 + 12_000).toISOString()
const DERMA = 'Derma stamp time 🪡 Clean scalp, stamp, then no minoxidil tonight. Wash the roller in alcohol after, let it dry upright, and skip retinol for two days so the skin can settle.'
const CARDS: BotChatCard[] = [
  { type: 'reminder', reminderId: 'rem_soon', text: 'Stretch your hamstrings 🧘', dueAt: SOON, did: 'set' },
  { type: 'automation', jobId: 'physio--s-derma', name: `${DERMA.slice(0, 59).trimEnd()}…`, label: `Says “${DERMA}” · every Thursday · 21:00`, did: 'set' },
  { type: 'automation', jobId: 'physio--s-posture', name: 'Check your posture 📐', label: 'Says “Check your posture 📐” · every weekday · 15:00', did: 'set' },
  { type: 'automation', jobId: 'physio--s-minox', name: 'Minoxidil time 💧 (skip it if you derma stamped last night)', label: 'Says “Minoxidil time 💧 (skip it if you derma stamped last night)” · every day · 09:00', did: 'set' }
]
const PLANTS = 'Water the balcony plants. Look in garden.md for the ones that dry out first and name only those. After a rainy night, leave them for the next day and water the fern in the hall instead.'
const daily = (jobId: string, name: string, hour: number, did: 'set' | 'removed'): BotChatCard =>
  ({ type: 'automation', jobId: `physio--${jobId}`, name, label: `every day · ${hour}:00`, time: `every day · ${hour}:00`, when: { kind: 'cron', expr: `0 ${hour} * * *` }, did })
/** Listed first, then two removed, two set (one in place of a removed one), and a one-off cancelled. */
const CHANGES: BotChatCard[] = [
  daily('s-plants-old', `${PLANTS.slice(0, 59).trimEnd()}…`, 8, 'removed'),
  daily('s-water', 'Drink a glass of water', 11, 'removed'),
  daily('s-plants', `${PLANTS.slice(0, 59).trimEnd()}…`, 9, 'set'),
  daily('s-bins', 'Put the bins out', 19, 'set'),
  { type: 'reminder', reminderId: 'rem_call', text: 'Call the clinic about the new slot', dueAt: new Date(now + 49 * 3_600_000).toISOString(), did: 'removed' }
]
const detail: BotDetail = {
  summary: bot,
  permissions: [],
  runs: [
    { id: 's-derma', jobId: 'physio--s-derma', kind: 'schedule', name: `${DERMA.slice(0, 59).trimEnd()}…`, say: DERMA, label: `Says “${DERMA}” · every Thursday · 21:00`, when: { kind: 'cron', expr: '0 21 * * 4' }, nextAt: nextAt(50) },
    { id: 's-posture', jobId: 'physio--s-posture', kind: 'schedule', name: 'Check your posture 📐', say: 'Check your posture 📐', label: 'Says “Check your posture 📐” · every weekday · 15:00', when: { kind: 'cron', expr: '0 15 * * 1-5' }, paused: true },
    { id: 's-minox', jobId: 'physio--s-minox', kind: 'schedule', name: 'Minoxidil time 💧 (skip it if you derma stamped last night)', say: 'Minoxidil time 💧 (skip it if you derma stamped last night)', label: 'Says “Minoxidil time 💧 (skip it if you derma stamped last night)” · every day · 09:00', when: { kind: 'cron', expr: '0 9 * * *' }, nextAt: nextAt(9) },
    { id: 's-plants', jobId: 'physio--s-plants', kind: 'schedule', name: `${PLANTS.slice(0, 59).trimEnd()}…`, does: PLANTS, label: 'every day · 09:00', when: { kind: 'cron', expr: '0 9 * * *' }, nextAt: nextAt(17) },
    { id: 's-bins', jobId: 'physio--s-bins', kind: 'schedule', name: 'Put the bins out', label: 'every day · 19:00', when: { kind: 'cron', expr: '0 19 * * *' }, nextAt: nextAt(3) }
  ],
  reminders: [{ id: 'rem_soon', dueAt: SOON, text: 'Stretch your hamstrings 🧘' }]
}
// A minute apart, so each shows its own time (the last of a run in one minute does).
const row = (seq: number, author: 'bot' | 'owner', text: string, cards?: BotChatCard[]): BotChatMessage => ({
  seq, id: `m${seq}`, at: new Date(now - (10 - seq) * 60_000).toISOString(), author, kind: 'text',
  chips: cards ? [{ icon: 'read', text: 'read', highlight: 'garden.md' }, { icon: 'schedule', text: 'checked its schedules' }] : [], ...(cards ? { workedMs: 13_000 } : {}),
  ...(cards ? { text: `${text}\n\n${plainCards(cards)}`, plainFrom: text.length, cards } : { text })
})
// Its last line is about half full, so the time has room on it in a wider font too (a computer without the app's font).
const LONG = 'I looked at your week: you stamped on Thursday, skipped minoxidil on Friday morning as planned, and stretched four days out of seven, which is a good start.'
const MESSAGES: BotChatMessage[] = [
  row(1, 'owner', 'Remind me to derma stamp on Thursdays at 9pm and minoxidil every day at 9am.'),
  row(2, 'bot', 'Here are your reminders.', CARDS),
  row(3, 'bot', 'Done.'),
  row(4, 'bot', LONG),
  row(5, 'owner', 'thanks'),
  row(6, 'owner', 'Move the plants to 9, add the bins at 7pm, and drop the water and clinic ones.'),
  row(7, 'bot', 'Done.', CHANGES)
]

const client = new Proxy({
  list: async () => [bot],
  get: async () => detail,
  messages: async () => ({ messages: MESSAGES }),
  markRead: async () => undefined
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => errors.push(event.message))
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const article = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
const bubbleOf = (id: string) => article(id).querySelector<HTMLElement>('.bot-bubble, .bot-you-bubble')!
const rows = (id = 'm2') => Array.from(article(id).querySelectorAll<HTMLElement>('.bot-reminder-row'))
const lefts = (element: Element) => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects()[0]!.left }
const box = (element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }

/** The last text node of a bubble's words (not its time), and the box of its last line. */
function lastText(bubble: HTMLElement): Text | null {
  const words = bubble.querySelector('.bot-markdown')
  if (!words) return null
  const walker = document.createTreeWalker(words, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) })
  let last: Text | null = null
  while (walker.nextNode()) last = walker.currentNode as Text
  return last
}
function lastLine(bubble: HTMLElement) {
  const text = lastText(bubble)
  if (!text) return null
  const range = document.createRange()
  range.selectNodeContents(text)
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0)
  const last = rects.at(-1)
  return last ? { left: last.left, right: last.right, top: last.top, bottom: last.bottom } : null
}
/** Every line box of a bubble's words and rows, to check its time is never drawn over them. */
function wordBoxes(bubble: HTMLElement) {
  const range = document.createRange()
  const boxes: Array<{ left: number; right: number; top: number; bottom: number }> = []
  const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (!node.textContent?.trim() || node.parentElement?.closest('.bot-bubble-time, .bot-reminder-time-size, .bot-reminder-time-hover, .bot-reminder-actions')) continue
    range.selectNodeContents(node)
    for (const rect of Array.from(range.getClientRects())) if (rect.width > 0) boxes.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })
  }
  return boxes
}
const overlaps = (a: { left: number; right: number; top: number; bottom: number }, b: { left: number; right: number; top: number; bottom: number }) =>
  a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5

;(window as unknown as { qa: unknown }).qa = {
  load: async () => {
    setBotsClient(client)
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat(bot.id)
  },
  render: (px: number) => flushSync(() => root.render(<div className="chat-workspace" style={{ display: 'flex', width: px, height: 900 }}><BotChatView bot={bot} /></div>)),
  ready: () => MESSAGES.every((message) => article(message.id)?.querySelector('.bot-bubble, .bot-you-bubble')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  /** Each bubble's time: inline on its last line or not, its box, its last line's box, and whether it is drawn over any words. */
  times: () => Object.fromEntries(MESSAGES.map((message) => {
    const bubble = bubbleOf(message.id)
    const time = bubble.querySelector<HTMLElement>('.bot-bubble-time')!
    const timeBox = box(time)
    const toggle = bubble.querySelector('.bot-reminders-toggle')
    return [message.id, {
      inline: bubble.hasAttribute('data-time-inline'),
      bubble: box(bubble),
      time: timeBox,
      lastLine: lastLine(bubble),
      toggle: toggle ? { ...box(toggle), text: toggle.textContent, icon: box(toggle.querySelector('svg')!) } : null,
      over: wordBoxes(bubble).filter((words) => overlaps(words, timeBox)).length
    }]
  })),
  /** Each row's name, what was done and time: how many lines each takes, and whether one is drawn over another or out of its reply. */
  crowded: (id: string) => rows(id).map((item) => {
    const reply = box(bubbleOf(id))
    const parts = ['.bot-reminder-name', '.bot-reminder-change', '.bot-reminder-time-rest'].flatMap((selector) => {
      const part = item.querySelector(selector)
      if (!part) return []
      const range = document.createRange()
      range.selectNodeContents(part.firstChild!)
      return [Array.from(range.getClientRects()).map(({ left, right, top, bottom }) => ({ left, right, top, bottom }))]
    })
    return {
      lines: parts.map((part) => new Set(part.map((rect) => Math.round(rect.top))).size),
      over: parts.flatMap((part, at) => parts.slice(at + 1).filter((other) => part.some((a) => other.some((b) => overlaps({ ...a, right: a.right + 4 }, b))))).length,
      out: parts.flat().filter((rect) => rect.left < reply.left || rect.right > reply.right).length
    }
  }),
  /** Each row of a reply as drawn: its name, what was done to it, and how much of its buttons and two times show. */
  rows: (id?: string) => rows(id).map((item) => {
    const opacity = (selector: string) => { const element = item.querySelector<HTMLElement>(selector); return element ? Number(getComputedStyle(element).opacity) : null }
    return {
      state: item.dataset.state,
      soon: item.hasAttribute('data-soon'),
      height: item.getBoundingClientRect().height,
      name: item.querySelector('.bot-reminder-name')!.textContent,
      change: item.querySelector('.bot-reminder-change')?.textContent ?? null,
      detail: item.querySelector('.bot-reminder-detail')?.textContent ?? null,
      rest: item.querySelector('.bot-reminder-time-rest')!.textContent,
      hover: item.querySelector('.bot-reminder-time-hover')?.textContent ?? null,
      timeWidth: item.querySelector('.bot-reminder-time')!.getBoundingClientRect().width,
      actions: opacity('.bot-reminder-actions'),
      restShown: opacity('.bot-reminder-time-rest'),
      hoverShown: opacity('.bot-reminder-time-hover'),
      // The row's name on the left edge of the reply's words, its time on the right edge of the reply's.
      left: lefts(item.querySelector('.bot-reminder-name')!),
      right: item.querySelector('.bot-reminder-time')!.getBoundingClientRect().right,
      // Its shown buttons the pointer does not find at their centre.
      unreachable: Array.from(item.querySelectorAll<HTMLButtonElement>('.bot-reminder-action')).filter((button) => Number(getComputedStyle(button.parentElement!).opacity) > 0.5).filter((button) => {
        const r = button.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return !hit || !button.contains(hit)
      }).map((button) => button.getAttribute('aria-label'))
    }
  }),
  wordsLeft: () => lefts(bubbleOf('m2').querySelector('.bot-markdown p')!),
  bubbleHeight: (id: string) => bubbleOf(id).getBoundingClientRect().height,
  /** A point on a reply's `selector` (its `index`th), in page pixels, for a real pointer. */
  point: (id: string, selector: string, index = 0) => { const element = bubbleOf(id).querySelectorAll(selector)[index]!; element.scrollIntoView({ block: 'nearest' }); const r = element.getBoundingClientRect(); return { x: Math.round(r.left + Math.min(20, r.width / 2)), y: Math.round(r.top + r.height / 2) } },
  /** What moves now has come to rest. */
  still: async () => { await frame(); await Promise.all(document.getAnimations().map((move) => move.finished.catch(() => undefined))); await frame(); await frame() },
  steps: (id: string) => Array.from(bubbleOf(id).querySelectorAll('.bot-rail > li')).map((step) => step.textContent),
  /**
   * Fills the long reply's last line a word at a time until its time must take a line of its own: the line's words
   * stay, and the time wraps. Returns how many words that took, or -1 if it never did.
   */
  fill: async () => {
    const bubble = bubbleOf('m4')
    const text = lastText(bubble)!
    for (let words = 1; words <= 80; words++) {
      const before = lastLine(bubble)!
      text.data += ' mm'
      await frame()
      await frame()
      const after = lastLine(bubble)!
      const time = box(bubble.querySelector('.bot-bubble-time')!)
      // The words stayed on their line, and the time went under them.
      if (Math.abs(after.top - before.top) < 1 && time.top >= after.bottom - 1) return words
    }
    return -1
  },
  errors: () => errors,
  unmount: () => root.unmount()
}
