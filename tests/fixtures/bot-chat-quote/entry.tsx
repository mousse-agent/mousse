import './preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BotChatMessage, BotSummary } from '../../../src/shared/bots/personal/chat'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotChatView } from '../../../src/renderer/components/bots/BotChatView'
import { SelectionReplyButton } from '../../../src/renderer/components/SelectionReplyButton'
import { setBotsClient, useBotsStore } from '../../../src/renderer/stores/botsStore'
import { ToastHost } from '../../../src/renderer/components/ui/Toast'
import { motionOff, setAnimationSpeed } from '../../../src/renderer/lib/motion'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

const AT = '2026-11-07T09:00:00.000Z'
const bot: BotSummary = { id: 'alpha', name: 'alpha', description: 'Looks after my PC.', look: { colour: 'green', accessory: 'beret' }, state: 'idle', stateText: '', unread: 0, createdAt: AT, homeThreadId: 'home1' }
const WORDS = 'the drive check finished and the backup folder is smaller than last week so nothing needs moving today'.split(' ')
const prose = (seed: number, length: number) => { let text = ''; for (let index = seed; text.length < length; index++) text += `${WORDS[(index * 7) % WORDS.length]} `; return text.trim() }

/**
 * 160 messages; the chat loads the newest 50 first. "retry the build" is in m40 (not loaded at first), twice in m140,
 * with an emoji and bold words before the second, and again in m156, the nearest to the end. m120 is folded, and its
 * last words are past the fold. m90 is in the second page, with rows above it that are not drawn until the reader gets
 * there.
 */
const SPECIAL: Record<number, string> = {
  2: 'Our first plan was the **copper kettle** one.',
  40: 'You can retry the build from here.',
  90: 'I left the paper boat on your desk.',
  120: `${Array.from({ length: 12 }, (_, index) => prose(index, 260)).join('\n\n')}\n\nThe very last line is the silver lantern.`,
  140: 'First 🚀 **do not** retry the build yet. Once the `disk` is clean, you can retry the build and it passes.',
  156: 'Say so and I will retry the build tonight.'
}
const MESSAGES: BotChatMessage[] = Array.from({ length: 160 }, (_, index) => {
  const seq = index + 1
  return { seq, id: `m${seq}`, at: AT, author: seq % 2 ? 'owner' : 'bot', kind: 'text', text: SPECIAL[seq] ?? `${prose(seq, 80 + (seq * 37) % 300)}.`, chips: [] }
})

const sent: Array<{ text: string; replyTo?: string; quotes?: BotChatMessage['quotes'] }> = []
const client = new Proxy({
  list: async () => [bot],
  get: async () => ({ summary: bot, permissions: [], runs: [] }),
  messages: async (_botId: string, page: { beforeSeq?: number; limit?: number } = {}) => {
    const before = page.beforeSeq === undefined ? MESSAGES : MESSAGES.filter((message) => message.seq < page.beforeSeq!)
    return { messages: before.slice(-(page.limit ?? 50)) }
  },
  send: async (_botId: string, text: string, clientRequestId: string, _files: unknown, replyTo?: string, options?: { quotes?: BotChatMessage['quotes'] }) => {
    const quotes = options?.quotes ? { quotes: options.quotes } : {}
    sent.push({ text, ...(replyTo ? { replyTo } : {}), ...quotes })
    const message: BotChatMessage = { seq: MESSAGES.length + 1, id: `m${MESSAGES.length + 1}`, at: AT, author: 'owner', kind: 'text', text, chips: [], clientRequestId, ...quotes }
    MESSAGES.push(message)
    return message
  },
  markRead: async () => undefined
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => {
  if (event.message === 'ResizeObserver loop completed with undelivered notifications.') event.preventDefault()
  else errors.push(event.message)
})
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const lane = () => document.querySelector<HTMLElement>('.bot-conversation .chat-transcript')!
const highlights = () => (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights
const textOf = (id: string) => document.querySelector<HTMLElement>(`[data-find-text][data-message-id="${id}"]`)!

/** The `nth` place (from 0) `words` are at in message `id`, as a range over its text nodes. */
function placeOf(id: string, words: string, nth: number): Range {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(textOf(id), NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  const all = nodes.map((node) => node.data).join('')
  let at = -1
  for (let count = 0; count <= nth; count++) at = all.indexOf(words, at + 1)
  if (at < 0) throw new Error(`"${words}" is not in ${id} ${nth + 1} times`)
  const range = document.createRange()
  let length = 0
  for (const node of nodes) {
    if (at >= length && at < length + node.length) range.setStart(node, at - length)
    if (at + words.length > length && at + words.length <= length + node.length) range.setEnd(node, at + words.length - length)
    length += node.length
  }
  return range
}

;(window as unknown as { qa: unknown }).qa = {
  load: async () => {
    setBotsClient(client)
    useBotsStore.getState().activate('profile')
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat(bot.id)
    flushSync(() => root.render(<div className="chat-workspace" style={{ display: 'flex', width: 1000, height: 720 }}><BotChatView bot={bot} /><SelectionReplyButton /><ToastHost /></div>))
  },
  ready: () => Boolean(document.querySelector('[data-message-id="m160"]')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  /** Selects the `nth` place of `words` in message `id`, scrolled into view, as a drag over them does. */
  select: async (id: string, words: string, nth = 0) => {
    const range = placeOf(id, words, nth)
    // The caret is after what is written, where the quote goes in.
    const field = document.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
    field.setSelectionRange(field.value.length, field.value.length)
    // As the press that starts a drag does.
    field.blur()
    lane().scrollTop += range.getBoundingClientRect().top - lane().getBoundingClientRect().top - 300
    await frame()
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  },
  /** The centre of the last element `selector` finds, in page pixels, for a real click. */
  point: (selector: string) => { const box = [...document.querySelectorAll(selector)].at(-1)?.getBoundingClientRect(); return box ? { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } : null },
  /** The draft as the composer shows it, without the marks that take no room. */
  draft: () => document.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!.value.replace(/[\u2060\u2068\u2069]/g, ''),
  /** Sends `text`, as an older app or another device did: nothing here knows where its quotes came from. */
  legacy: (text: string) => useBotsStore.getState().send('alpha', text),
  send: () => useBotsStore.getState().send('alpha'),
  typed: (text: string) => flushSync(() => useBotsStore.getState().setDraft('alpha', `${useBotsStore.getState().drafts.alpha ?? ''}${text}`)),
  sent: () => sent,
  pills: () => document.querySelectorAll('.bot-you button.sent-quote-pill').length,
  toEnd: async () => { lane().scrollTop = lane().scrollHeight; await frame(); await frame() },
  still: () => { setAnimationSpeed('off'); return motionOff() },
  /** The words lit (their message, what is before them in it, and whether they show), the messages lit, and the view. */
  view: () => {
    const box = lane().getBoundingClientRect()
    const range = ['mousse-quote', 'mousse-quote-soft'].flatMap((name) => [...(highlights().get(name) ?? [])])[0]
    const rect = range?.getBoundingClientRect()
    const scope = range?.startContainer.parentElement?.closest<HTMLElement>('[data-find-text]')
    const before = document.createRange()
    if (range && scope) { before.setStart(scope, 0); before.setEnd(range.startContainer, range.startOffset) }
    return {
      words: range?.toString() ?? null,
      message: scope?.dataset.messageId ?? null,
      before: range ? before.toString().slice(-12) : null,
      inView: rect ? rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom : false,
      lit: [...document.querySelectorAll<HTMLElement>('.is-shown')].map((element) => element.dataset.messageId ?? null),
      top: Math.round(lane().scrollTop),
      toast: document.body.innerText.includes('no longer available')
    }
  },
  errors: () => errors,
  unmount: () => root.unmount()
}
