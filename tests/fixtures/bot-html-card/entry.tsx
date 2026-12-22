import '../bot-chat-width/preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotCards } from '../../../src/renderer/components/bots/BotCards'
import { setBotsClient } from '../../../src/renderer/stores/botsStore'
import { FOLLOWS, HOSTILE, LAYOUT, PAPER, PHOTO, WIDE } from './source'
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
const SOURCES = { layout: LAYOUT, hostile: HOSTILE, wide: WIDE, follows: FOLLOWS }
const chat = () => document.getElementById('chat')!
const frame = () => document.querySelector<HTMLIFrameElement>('.bot-html iframe')!
const inside = () => frame().contentDocument!
const box = (element: Element) => { const { left, top, width, height } = element.getBoundingClientRect(); return { left, top, width, height } }

;(window as unknown as { qa: unknown }).qa = {
  /** The card in a chat `width` wide that scrolls, with room under it. A new message each time. */
  render: (name: keyof typeof SOURCES, width: number) => {
    heard.length = 0
    flushSync(() => root.render(<div id="chat" key={name} style={{ width, height: 700, overflow: 'auto' }}>
      <button id="before">Before</button>
      <div className="bot-bubble"><BotCards botId="b" messageId={name} cards={[{ type: 'html', title: 'Card', html: SOURCES[name] }]} /></div>
      <button id="after">After</button>
      <div style={{ height: 2000 }} />
    </div>))
  },
  resize: (width: number) => { chat().style.width = `${width}px` },
  /** The card taken out and put back, as a list that reorders its rows does. */
  move: () => { const card = document.querySelector('.bot-html')!; const parent = card.parentElement!; card.remove(); parent.append(card) },
  recolour: () => { document.documentElement.style.setProperty('--text-primary', 'rgb(9, 8, 7)'); document.documentElement.dataset.theme = 'light' },
  /** The card as drawn: its frame and what the chat gives it, and everything in it. */
  drawn: () => {
    const doc = inside()
    const all = [...doc.body.querySelectorAll('*')]
    return {
      frame: box(frame()), card: box(document.querySelector('.bot-html')!), scroller: box(document.querySelector('.bot-html-scroll')!),
      chat: { scrollWidth: chat().scrollWidth, clientWidth: chat().clientWidth },
      sideways: { scrollWidth: document.querySelector('.bot-html-scroll')!.scrollWidth, clientWidth: document.querySelector('.bot-html-scroll')!.clientWidth },
      mode: doc.compatMode, colour: getComputedStyle(doc.body).color, scheme: getComputedStyle(doc.documentElement).colorScheme,
      tags: [...new Set(all.map((element) => element.localName))].sort(),
      attributes: [...new Set(all.flatMap((element) => element.getAttributeNames()))].sort(),
      words: doc.body.innerText.split('\n').map((line) => line.trim()).filter(Boolean),
      photo: doc.querySelector<HTMLImageElement>('#photo')?.naturalWidth, paper: doc.querySelector('.paper') && getComputedStyle(doc.querySelector('.paper')!).backgroundImage.slice(0, 9),
      bar: doc.querySelector('#bar') && box(doc.querySelector('#bar')!), joined: doc.querySelector<HTMLTableCellElement>('#joined')?.colSpan,
      fades: doc.querySelector('.fades') && getComputedStyle(doc.querySelector('.fades')!).opacity,
      label: doc.querySelector('.label') && box(doc.querySelector('.label')!)
    }
  },
  /** The middle of what says `words` in the card, in the window. */
  point: (words: string) => {
    const at = [...inside().body.querySelectorAll('*')].reverse().find((element) => element.textContent?.includes(words)) ?? inside().body
    const range = inside().createRange()
    const walker = inside().createTreeWalker(at, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.textContent!.includes(words)) { range.selectNodeContents(node); break }
    const inner = range.getBoundingClientRect()
    const outer = frame().getBoundingClientRect()
    return { x: Math.round(outer.left + inner.left + 4), y: Math.round(outer.top + inner.top + inner.height / 2) }
  },
  /** How wide narrow and wide letters are in the card: the same in the fixture's fallback font, and not in the app's. */
  letters: () => ['i', 'm'].map((letter) => {
    const word = inside().createElement('span')
    word.textContent = letter.repeat(20)
    inside().body.append(word)
    const { width } = word.getBoundingClientRect()
    word.remove()
    return width
  }),
  /** The card's height in each of the next `count` frames, told apart. */
  heights: async (count: number) => {
    const seen = new Set<number>()
    for (let index = 0; index < count; index++) { await new Promise((done) => requestAnimationFrame(done)); seen.add(frame().offsetHeight) }
    return [...seen]
  },
  focus: (id: string) => document.getElementById(id)!.focus(),
  focused: () => document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
  scrolled: () => chat().scrollTop,
  scroll: (top: number) => { chat().scrollTop = top },
  heard: () => [...heard],
  asked: () => [...asked],
  ran: () => (window as unknown as { ran?: number }).ran ?? 0,
  errors: () => errors,
  unmount: () => root.unmount()
}
