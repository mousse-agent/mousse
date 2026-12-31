import { approvals } from './preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BotChatMessage, BotSummary } from '../../../src/shared/bots/personal/chat'
import type { PendingUserQuestions } from '../../../src/shared/types'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotChatView } from '../../../src/renderer/components/bots/BotChatView'
import { setBotsClient, useBotsStore } from '../../../src/renderer/stores/botsStore'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

const AT = '2026-11-07T09:00:00.000Z'
const WORKER = 'worker'
// A worker the bot started waits on the owner: its approvals show below the chat, once they are read.
const bot: BotSummary = {
  id: 'alpha', name: 'alpha', description: 'Looks after my PC.', look: { colour: 'green', accessory: 'beret' }, state: 'idle', stateText: '', unread: 0, createdAt: AT,
  threads: [{ threadId: WORKER, title: 'Check the project', status: 'needs_input', startedAt: AT, updatedAt: AT }]
}
const WORDS = 'the drive check finished and the backup folder is smaller than last week so nothing needs moving today'.split(' ')
const prose = (seed: number, length: number) => { let text = ''; for (let index = seed; text.length < length; index++) text += `${WORDS[(index * 7) % WORDS.length]} `; return text.trim() }
/** Enough messages to scroll, the newest a short reply from the bot. */
const MESSAGES: BotChatMessage[] = Array.from({ length: 40 }, (_, index) => {
  const seq = index + 1
  return { seq, id: `m${seq}`, at: AT, author: seq % 2 ? 'owner' : 'bot', kind: 'text', text: seq === 40 ? 'Done.' : `${prose(seq, 80 + (seq * 37) % 300)}.`, chips: [] }
})
const LATEST = 'm40'
const request = (index: number): PendingUserQuestions => ({
  requestId: `request-${index}`,
  threadId: WORKER,
  questions: [{ id: 'permission', prompt: `Allow Codex to run this command?\nnpm run check-${index}`, options: [{ id: 'allow', label: 'Allow once', decision: 'allow' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }],
  approval: { answerPath: 'live' }
})

const client = new Proxy({
  list: async () => [bot],
  get: async () => ({ summary: bot, permissions: [], runs: [] }),
  messages: async () => ({ messages: MESSAGES }),
  markRead: async () => undefined
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => errors.push(event.message))
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const transcript = () => document.querySelector<HTMLElement>('.bot-conversation .chat-transcript')!
const latest = () => document.querySelector<HTMLElement>(`[data-message-id="${LATEST}"]`)!

;(window as unknown as { qa: unknown }).qa = {
  load: async () => {
    setBotsClient(client)
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat(bot.id)
    flushSync(() => root.render(<div className="chat-workspace" style={{ display: 'flex', width: 1000, height: 720 }}><BotChatView bot={bot} /></div>))
  },
  ready: () => Boolean(latest()?.querySelector('.bot-bubble')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  /** The slow first read of the worker's requests comes back with `count` of them. */
  release: (count: number) => { approvals.requests = Array.from({ length: count }, (_, index) => request(index + 1)); approvals.release() },
  /** The worker's requests change to `count` of them, and the chat is told. */
  pending: (count: number) => { approvals.requests = Array.from({ length: count }, (_, index) => request(index + 1)); approvals.pending(WORKER) },
  /** Something in the newest reply grows after it was drawn, as an image that loads does. */
  grow: () => { latest().querySelector<HTMLElement>('.bot-bubble')!.style.paddingBottom = '160px' },
  /** A closed fold at the end of the newest reply, as an expired action reviews group is at the chat's end. */
  fold: () => {
    const fold = latest().querySelector('.bot-bubble')!.appendChild(document.createElement('details'))
    fold.innerHTML = '<summary>Expired action reviews</summary><div style="height:600px">Reviews</div>'
  },
  /** The reader opens it, with a click on its summary. */
  openFold: () => latest().querySelector<HTMLElement>('details > summary')!.click(),
  /** The reader scrolls the chat to `top`. */
  scroll: (top: number) => { transcript().scrollTop = top },
  /**
   * Where the chat is: its scroll, how far from its end, whether the newest reply shows whole, the approvals that wait
   * (the one the needs-you slot draws, and the "N more waiting for you" behind it), and how many it draws.
   */
  view: () => {
    const lane = transcript()
    const box = lane.getBoundingClientRect()
    const reply = latest().getBoundingClientRect()
    return {
      top: Math.round(lane.scrollTop),
      fromEnd: Math.round(lane.scrollHeight - lane.scrollTop - lane.clientHeight),
      clientHeight: lane.clientHeight,
      latestInView: reply.height > 0 && reply.top >= box.top - 1 && reply.bottom <= box.bottom + 1,
      replyHeight: Math.round(reply.height),
      cards: document.querySelectorAll('[aria-label="Permission request"]').length + Number(/^(\d+) more/.exec(document.querySelector('.bot-needs-you-more')?.textContent ?? '')?.[1] ?? 0),
      drawn: document.querySelectorAll('[aria-label="Permission request"]').length
    }
  },
  errors: () => errors,
  unmount: () => root.unmount()
}
