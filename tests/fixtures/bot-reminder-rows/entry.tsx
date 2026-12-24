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
 * A bot chat with reminder rows under a reply, and replies whose time sits on their last line: a short one, a long one
 * (whose last line `qa.fill` fills until the time must wrap), and the owner's. Its four reminders are the ones a person
 * keeps: one due within the hour, a long one, a paused one and a daily one.
 */
const now = Date.now()
const AT = new Date(now - 60_000).toISOString()
const bot: BotSummary = { id: 'physio', name: 'Physio', description: 'Keeps my routine.', look: { colour: 'green', accessory: 'beret' }, state: 'idle', stateText: '', unread: 0, createdAt: AT }
const nextAt = (hours: number) => new Date(now + hours * 3_600_000).toISOString()
const SOON = new Date(now + 35 * 60_000 + 12_000).toISOString()
const DERMA = 'Derma stamp time 🪡 Clean scalp, stamp, then no minoxidil tonight. Wash the roller in alcohol after, let it dry upright, and skip retinol for two days so the skin can settle.'
const CARDS: BotChatCard[] = [
  { type: 'reminder', reminderId: 'rem_soon', text: 'Stretch your hamstrings 🧘', dueAt: SOON },
  { type: 'automation', jobId: 'physio--s-derma', name: `${DERMA.slice(0, 59).trimEnd()}…`, label: `Says “${DERMA}” · every Thursday · 21:00` },
  { type: 'automation', jobId: 'physio--s-posture', name: 'Check your posture 📐', label: 'Says “Check your posture 📐” · every weekday · 15:00' },
  { type: 'automation', jobId: 'physio--s-minox', name: 'Minoxidil time 💧 (skip it if you derma stamped last night)', label: 'Says “Minoxidil time 💧 (skip it if you derma stamped last night)” · every day · 09:00' }
]
const detail: BotDetail = {
  summary: bot,
  permissions: [],
  runs: [
    { id: 's-derma', jobId: 'physio--s-derma', kind: 'schedule', name: `${DERMA.slice(0, 59).trimEnd()}…`, say: DERMA, label: `Says “${DERMA}” · every Thursday · 21:00`, when: { kind: 'cron', expr: '0 21 * * 4' }, nextAt: nextAt(50) },
    { id: 's-posture', jobId: 'physio--s-posture', kind: 'schedule', name: 'Check your posture 📐', say: 'Check your posture 📐', label: 'Says “Check your posture 📐” · every weekday · 15:00', when: { kind: 'cron', expr: '0 15 * * 1-5' }, paused: true },
    { id: 's-minox', jobId: 'physio--s-minox', kind: 'schedule', name: 'Minoxidil time 💧 (skip it if you derma stamped last night)', say: 'Minoxidil time 💧 (skip it if you derma stamped last night)', label: 'Says “Minoxidil time 💧 (skip it if you derma stamped last night)” · every day · 09:00', when: { kind: 'cron', expr: '0 9 * * *' }, nextAt: nextAt(9) }
  ],
  reminders: [{ id: 'rem_soon', dueAt: SOON, text: 'Stretch your hamstrings 🧘' }]
}
// A minute apart, so each shows its own time (the last of a run in one minute does).
const row = (seq: number, author: 'bot' | 'owner', text: string, cards?: BotChatCard[]): BotChatMessage => ({
  seq, id: `m${seq}`, at: new Date(now - (10 - seq) * 60_000).toISOString(), author, kind: 'text', chips: [],
  ...(cards ? { text: `${text}\n\n${plainCards(cards)}`, plainFrom: text.length, cards } : { text })
})
// Its last line is about half full, so the time has room on it in a wider font too (a computer without the app's font).
const LONG = 'I looked at your week: you stamped on Thursday, skipped minoxidil on Friday morning as planned, and stretched four days out of seven, which is a good start.'
const MESSAGES: BotChatMessage[] = [
  row(1, 'owner', 'Remind me to derma stamp on Thursdays at 9pm and minoxidil every day at 9am.'),
  row(2, 'bot', 'Here are your reminders.', CARDS),
  row(3, 'bot', 'Done.'),
  row(4, 'bot', LONG),
  row(5, 'owner', 'thanks')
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
const rows = () => Array.from(article('m2').querySelectorAll<HTMLElement>('.bot-reminder-row'))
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
  ready: () => MESSAGES.every((message) => article(message.id)?.querySelector('.bot-bubble, .bot-you-bubble')) && rows().length === 4 && rows().every((item) => item.dataset.state !== undefined) && Boolean(useBotsStore.getState().details[bot.id]),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  /** Each bubble's time: inline on its last line or not, its box, its last line's box, and whether it is drawn over any words. */
  times: () => Object.fromEntries(MESSAGES.map((message) => {
    const bubble = bubbleOf(message.id)
    const time = bubble.querySelector<HTMLElement>('.bot-bubble-time')!
    const timeBox = box(time)
    const lastRow = message.cards ? rows().at(-1) : undefined
    return [message.id, {
      inline: bubble.hasAttribute('data-time-inline'),
      bubble: box(bubble),
      time: timeBox,
      lastLine: lastLine(bubble),
      lastRow: lastRow ? box(lastRow) : null,
      over: wordBoxes(bubble).filter((words) => overlaps(words, timeBox)).length
    }]
  })),
  /** Each row as drawn: its height, and how much of its dot, buttons and two times show. */
  rows: () => rows().map((item) => {
    const opacity = (selector: string) => { const element = item.querySelector<HTMLElement>(selector); return element ? Number(getComputedStyle(element).opacity) : null }
    return {
      state: item.dataset.state,
      soon: item.hasAttribute('data-soon'),
      height: item.getBoundingClientRect().height,
      text: item.querySelector('.bot-reminder-text')!.textContent,
      rest: item.querySelector('.bot-reminder-time-rest')!.textContent,
      hover: item.querySelector('.bot-reminder-time-hover')?.textContent ?? null,
      timeWidth: item.querySelector('.bot-reminder-time')!.getBoundingClientRect().width,
      dot: opacity('.bot-reminder-dot'),
      actions: opacity('.bot-reminder-actions'),
      restShown: opacity('.bot-reminder-time-rest'),
      hoverShown: opacity('.bot-reminder-time-hover'),
      // The icon, the time and the buttons on the words' first line.
      iconTop: item.querySelector('.bot-reminder-icon svg')!.getBoundingClientRect().top - item.getBoundingClientRect().top,
      // The row's icon on the left edge of the reply's words.
      iconLeft: item.querySelector('.bot-reminder-icon svg')!.getBoundingClientRect().left,
      // Its shown buttons the pointer does not find at their centre.
      unreachable: Array.from(item.querySelectorAll<HTMLButtonElement>('.bot-reminder-action')).filter((button) => Number(getComputedStyle(button.parentElement!).opacity) > 0.5).filter((button) => {
        const r = button.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return !hit || !button.contains(hit)
      }).map((button) => button.getAttribute('aria-label'))
    }
  }),
  wordsLeft: () => { const text = bubbleOf('m2').querySelector('.bot-markdown p'); const range = document.createRange(); range.selectNodeContents(text!); return range.getClientRects()[0]!.left },
  bubbleHeight: (id: string) => bubbleOf(id).getBoundingClientRect().height,
  /** The middle of row `index`'s words, in page pixels, for a real pointer move. */
  rowPoint: (index: number) => { const item = rows()[index]!; item.scrollIntoView({ block: 'center' }); const r = item.querySelector('.bot-reminder-text')!.getBoundingClientRect(); return { x: Math.round(r.left + 20), y: Math.round(r.top + 9) } },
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
