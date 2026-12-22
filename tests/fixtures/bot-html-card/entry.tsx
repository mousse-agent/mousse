import '../bot-chat-width/preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotCards } from '../../../src/renderer/components/bots/BotCards'
import { setBotsClient } from '../../../src/renderer/stores/botsStore'
import { BREAKS, ENDLESS, FIXED, FOLLOWS, FOOT, HOSTILE, LAYOUT, LINE, PAPER, PHOTO, PICTURE, WIDE } from './source'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

/** The pictures the window asked the bot's computer for. */
const asked: string[] = []
/** A picture 8 pixels wide. */
const picture = async () => {
  const canvas = new OffscreenCanvas(8, 8)
  canvas.getContext('2d')!.fillRect(0, 0, 8, 8)
  return new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())
}
setBotsClient(new Proxy({
  webPicture: async (_bot: string, _message: string, src: string) => {
    asked.push(src)
    if (src !== PHOTO && src !== PAPER) throw new Error('Not there.')
    const bytes = await picture()
    return { mime: 'image/png', size: bytes.length, offset: 0, dataB64: btoa(String.fromCharCode(...bytes)) }
  }
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient)

const errors: string[] = []
window.addEventListener('error', (event) => {
  // The browser's notice that a size changed while sizes were read: no error, and drawn a frame later.
  if (event.message === 'ResizeObserver loop completed with undelivered notifications.') return event.preventDefault()
  errors.push(event.message)
})
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
/** What the chat around the card was given: each press' target, and each key. */
const heard: string[] = []
window.addEventListener('click', (event) => heard.push(`click ${(event.target as Element).className || (event.target as Element).tagName}`))
window.addEventListener('keydown', (event) => heard.push(`key ${event.key}`))

const root = createRoot(document.getElementById('root')!)
const SOURCES = { layout: LAYOUT, line: LINE, fixed: FIXED, foot: FOOT, picture: PICTURE, hostile: HOSTILE, wide: WIDE, follows: FOLLOWS, endless: ENDLESS, breaks: BREAKS }
const chat = () => document.getElementById('chat')!
const frame = () => document.querySelector<HTMLIFrameElement>('.bot-html iframe')!
const box = (element: Element) => { const { left, top, width, height } = element.getBoundingClientRect(); return { left, top, width, height } }
const widths = (element: Element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth })

;(window as unknown as { qa: unknown }).qa = {
  /** The card in a chat `width` wide that scrolls, `above` pixels down, with room under it. A new message each time. */
  render: (name: keyof typeof SOURCES, width: number, above = 0) => {
    heard.length = 0
    flushSync(() => root.render(<div id="chat" key={name} style={{ width, height: 700, overflow: 'auto' }}>
      <button id="before">Before</button>
      <div style={{ height: above }} />
      <div className="bot-bubble"><BotCards botId="b" messageId={name} cards={[{ type: 'html', title: 'Card', html: SOURCES[name] }]} /></div>
      <button id="after">After</button>
      <div style={{ height: 2000 }} />
    </div>))
  },
  /** Two cards of one message: a line that can't wrap, and a box a pixel wider than the chat has room for. */
  pair: () => {
    const draw = (width: number) => flushSync(() => root.render(<div id="chat" key="pair" style={{ width: 600 }}><div className="bot-bubble"><BotCards botId="b" messageId="pair" cards={[{ type: 'html', html: LINE }, { type: 'html', html: `<div style="width:${width}px;height:90px"></div>` }]} /></div></div>))
    draw(1)
    draw(document.querySelector('.bot-html-scroll')!.clientWidth + 1)
  },
  frames: () => [...document.querySelectorAll<HTMLElement>('.bot-html iframe')].map(({ offsetWidth, offsetHeight }) => [offsetWidth, offsetHeight]),
  room: () => document.querySelector('.bot-html-scroll')!.clientWidth,
  resize: (width: number) => { chat().style.width = `${width}px` },
  /** The card taken out and put back, as a list that reorders its rows does. */
  move: () => { const card = document.querySelector('.bot-html')!; const parent = card.parentElement!; card.remove(); parent.append(card) },
  recolour: () => { document.documentElement.style.setProperty('--text-primary', 'rgb(9, 8, 7)'); document.documentElement.dataset.theme = 'light' },
  /** The card's place in the chat. */
  placed: () => ({ frame: box(frame()), card: box(document.querySelector('.bot-html')!), scroller: box(document.querySelector('.bot-html-scroll')!), chat: widths(chat()), sideways: widths(document.querySelector('.bot-html-scroll')!) }),
  /** What the card says as text, once it is not drawn. */
  words: () => document.querySelector<HTMLElement>('.bot-html-words')?.innerText ?? null,
  /** Whether the window's own code can reach into the frame. */
  reach: () => { try { return frame().contentWindow!.document.body.innerText } catch (error) { return (error as Error).name } },
  /** The longest the window went without drawing over `ms`. */
  stall: async (ms: number) => {
    let longest = 0
    let last = performance.now()
    for (const end = last + ms; last < end;) { await new Promise((done) => requestAnimationFrame(done)); const now = performance.now(); longest = Math.max(longest, now - last); last = now }
    return longest
  },
  /** How often the card says its size in the next `ms`, and its height then. */
  rests: async (ms: number) => {
    let said = 0
    const count = () => { said++ }
    window.addEventListener('message', count)
    await new Promise((done) => setTimeout(done, ms))
    window.removeEventListener('message', count)
    return { said, height: frame().offsetHeight }
  },
  focus: (id: string) => document.getElementById(id)!.focus(),
  focused: () => document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
  scrolled: () => chat().scrollTop,
  scroll: (top: number) => { chat().scrollTop = top },
  heard: () => [...heard],
  resizeFont: (size: string) => { document.body.style.fontSize = size },
  asked: () => [...asked],
  forget: () => { asked.length = 0 },
  errors: () => errors,
  unmount: () => root.unmount()
}
