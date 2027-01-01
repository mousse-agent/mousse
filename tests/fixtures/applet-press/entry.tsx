import { events } from './bridge'
import React from 'react'
import type { UIMessage } from 'ai'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BotChatMessage, BotSummary } from '../../../src/shared/bots/personal/chat'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { MessageList } from '../../../src/renderer/chat/components/agent-elements/message-list'
import { BotChatView } from '../../../src/renderer/components/bots/BotChatView'
import { setReplyPacing } from '../../../src/renderer/lib/replyPacingSetting'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../../../src/renderer/stores/botsStore'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

setReplyPacing(false)
useAppStore.setState({ activeThreadId: 'trip', profileId: 'profile' })

const AT = '2026-11-07T09:00:00.000Z'
const applet = { appletId: 'packing', revisionId: 'packing-1', sourceHash: 'hash', title: 'Packing list', description: 'What to pack for a made-up trip' }
const line = (index: number) => `Line ${index} about the made-up trip, its trains and its weather. `.repeat(1 + (index % 4))

const bot: BotSummary = { id: 'alpha', name: 'alpha', description: 'Plans trips.', look: { colour: 'green', accessory: 'beret' }, state: 'idle', stateText: '', unread: 0, createdAt: AT, homeThreadId: 'trip' }
const MESSAGES: BotChatMessage[] = Array.from({ length: 12 }, (_, index) => ({ seq: index + 1, id: `m${index + 1}`, at: AT, author: index % 2 ? 'bot' : 'owner', kind: 'text', text: line(index), chips: [], ...(index === 11 ? { applets: [{ threadId: 'trip', reference: applet }] } : {}) }))
const client = new Proxy({
  list: async () => [bot],
  get: async () => ({ summary: bot, permissions: [], runs: [] }),
  messages: async () => ({ messages: MESSAGES }),
  markRead: async () => undefined
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient

type Place = 'bot' | 'thread' | 'long-thread'
/** A thread that ends with the applet. Over 40 turns only those near the screen are drawn (`data-windowed`). */
const turns = (place: Place): UIMessage[] => Array.from({ length: place === 'thread' ? 6 : 60 }, (_, index, all = place === 'thread' ? 6 : 60) => [
  { id: `u${index}`, role: 'user', parts: [{ type: 'text', text: `Question ${index}` }] },
  { id: `a${index}`, role: 'assistant', parts: [{ type: 'text', text: line(index) }, ...(index === all - 1 ? [{ type: 'data-applet', data: applet }] : [])] }
] as unknown as UIMessage[]).flat()

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => { if (event.message !== 'ResizeObserver loop completed with undelivered notifications.') errors.push(event.message) })
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const thread = (messages: UIMessage[]) => flushSync(() => root.render(<div style={{ height: 700, width: 900, display: 'flex', flexDirection: 'column' }}><MessageList messages={messages} status="ready" threadId="trip" /></div>))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const scroller = () => document.querySelector<HTMLElement>('.bot-conversation .chat-transcript, .an-message-list')!
const preview = () => document.querySelector<HTMLElement>('.mousse-applet-preview')!

;(window as unknown as { qa: unknown }).qa = {
  errors,
  show: async (place: Place) => {
    if (place !== 'bot') return thread(turns(place))
    setBotsClient(client)
    useBotsStore.getState().activate('profile')
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat('alpha')
    flushSync(() => root.render(<div className="chat-workspace" style={{ display: 'flex', width: 900, height: 700 }}><BotChatView bot={bot} /></div>))
  },
  /** One more answer under the applet. */
  next: (place: Place) => {
    if (place !== 'bot') return thread([...turns(place), { id: 'next', role: 'assistant', parts: [{ type: 'text', text: line(3) }] }] as unknown as UIMessage[])
    for (const listener of events.posted) listener({ botId: 'alpha', message: { seq: 13, id: 'm13', at: AT, author: 'bot', kind: 'text', text: line(3), chips: [] } } as never)
  },
  hide: () => flushSync(() => root.render(null)),
  /** The reader scrolls down to the end. */
  toEnd: () => { const element = scroller(); element.dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true })); element.scrollTop = element.scrollHeight },
  /** The applet's frame in the window, and how far the chat is from its end. */
  view: () => { const element = scroller(), box = preview().getBoundingClientRect(); return { top: box.top, height: box.height, fromEnd: Math.round(element.scrollHeight - element.scrollTop - element.clientHeight) } },
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() }
}
