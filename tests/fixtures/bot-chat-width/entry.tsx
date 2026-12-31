import './preload'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BotChatMessage, BotSummary } from '../../../src/shared/bots/personal/chat'
import type { PersonalBotsClient } from '../../../src/renderer/services/personalBotsClient'
import { BotChatView } from '../../../src/renderer/components/bots/BotChatView'
import { setBotsClient, useBotsStore } from '../../../src/renderer/stores/botsStore'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/chats.css'
import '../../../src/renderer/styles/bots.css'

const AT = '2026-11-07T09:00:00.000Z'
const bot: BotSummary = { id: 'wide', name: 'alpha', description: 'Looks after my PC.', look: { colour: 'green', accessory: 'beret' }, state: 'idle', stateText: '', unread: 0, createdAt: AT }
const row = (seq: number, author: 'bot' | 'owner', text: string): BotChatMessage => ({ seq, id: `m${seq}`, at: AT, author, kind: 'text', text, chips: [] })

const LONG = 'I looked through every folder on the system drive and the storage drive, and the biggest ones are your downloads, the game library and an old backup that has not changed in a year.'
/** Two replies that fill the bubble's width (long words, a table), a short one, and the owner's messages between. */
const MESSAGES: BotChatMessage[] = [
  row(1, 'owner', 'run some command pls'),
  row(2, 'bot', 'Done. I ran a few commands that only read info, and nothing was changed. Want me to run something next? I could list the apps using the most memory, find your biggest folders, or check your network.'),
  row(3, 'owner', 'and the drives?'),
  row(4, 'bot', ['| Drive | Free | Size | Device |', '|---|---|---|---|', '| C: | 268.5 GB free out of 951.8 GB | 1 TB NVMe system drive | Samsung 990 PRO on the first M.2 slot |', '| D: | 1.2 TB free out of 1.8 TB | 2 TB SATA storage drive | WD Blue on the second SATA port |', '', 'Both drives are healthy. Want me to look for the biggest folders on C:?'].join('\n')),
  // A minute later, so the table reply above keeps its own time in its corner.
  { ...row(5, 'bot', 'Short one.'), at: '2026-11-07T09:01:00.000Z' },
  // Two wide replies with steps (a Steps button in their corner), in one minute: the first without its time, the last with it.
  { ...row(8, 'bot', LONG), at: '2026-11-07T09:02:00.000Z', chips: [{ icon: 'read', text: 'Read the drive list' }] },
  { ...row(9, 'bot', LONG), at: '2026-11-07T09:02:00.000Z', chips: [{ icon: 'search', text: 'Searched the folders' }, { icon: 'edit', text: 'started thread', highlight: 'Clean up the backup folder', thread: 't1' }] }
]
/** Added for the last step only: a reply with an applet, which takes the whole reply width where bubbles keep a gutter. */
const WITH_APPLET: BotChatMessage = { ...row(6, 'bot', 'Here it is.'), applets: [{ threadId: 'thread', reference: { appletId: 'applet', revisionId: 'revision', sourceHash: 'hash', title: 'Sudoku hint', description: '' } }] }
/** Added for the typing step: an ask answered with Allow, whose quiet line names one long path that has no place to break. */
const ASKED: BotChatMessage = { ...row(7, 'bot', 'I need to move the preview.'), ask: { askId: 'k1', title: 'run `mv /tmp/rfq_preview-1.png /home/owner/.mousse/profiles/93102e05-b47d-43e6-9521-178d230e953c/bots/files/bot-06656a985448/rfq_preview_with_a_long_name.png`', note: 'Only this command.', status: 'allowed' } }
let shown = MESSAGES
const WIDE = ['m2', 'm4', 'm8', 'm9']

const client = new Proxy({
  list: async () => [bot],
  get: async () => ({ summary: bot, permissions: [], runs: [] }),
  messages: async () => ({ messages: shown }),
  markRead: async () => undefined
} as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (async () => { throw new Error(`${key} is not in the fixture`) }) }) as unknown as PersonalBotsClient

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => errors.push(event.message))
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const transcript = () => document.querySelector<HTMLElement>('.bot-conversation .chat-transcript')!
const article = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
const arrow = (id: string) => article(id).querySelector<HTMLElement>('.bot-message-arrow')!
const middle = (element: Element) => { const box = element.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } }
/** Whether the pointer finds a button from corner to corner. */
const found = (button: Element) => { const box = button.getBoundingClientRect(); return [0.15, 0.5, 0.85].every((part) => button.contains(document.elementFromPoint(box.left + box.width * part, box.top + box.height * part))) }
let width = 0
/** The bot as the chat is given it: its chat's turn running once `qa.typing` starts one. */
let shownBot = bot

/** The chat in a pane of `px` wide, as the Chats tab gives it beside its list. */
function render(px: number) {
  width = px
  flushSync(() => root.render(<div className="chat-workspace" style={{ display: 'flex', width: px, height: 720 }}><BotChatView bot={shownBot} /></div>))
}

;(window as unknown as { qa: unknown }).qa = {
  load: async () => {
    setBotsClient(client)
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat(bot.id)
  },
  render,
  /** A fresh chat at `px`: nothing open from an earlier step. */
  remount: (px: number) => { shownBot = bot; flushSync(() => root.render(<></>)); render(px) },
  ready: () => MESSAGES.every((message) => article(message.id)?.querySelector('.bot-bubble, .bot-you-bubble')) && WIDE.every((id) => article(id).querySelector('.bot-message-arrow')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  /** The middle of a reply's bubble, in page pixels, for a real pointer move. */
  point: (id: string) => { article(id).scrollIntoView({ block: 'center' }); const box = article(id).querySelector('.bot-bubble')!.getBoundingClientRect(); return { x: Math.round(box.left + 40), y: Math.round(box.top + box.height / 2) } },
  /** Opens a reply's steps, under its time, until they rest. */
  openSteps: async (id: string) => {
    article(id).querySelector<HTMLButtonElement>('.bot-worked')!.click()
    for (let index = 0; index < 2; index++) await frame()
    await Promise.all(article(id).getAnimations({ subtree: true }).map((move) => move.finished))
  },
  /** How far a reply's time it worked is from its bubble's left. */
  stepsFrom: (id: string) => Math.round(article(id).querySelector('.bot-worked')!.getBoundingClientRect().left - article(id).querySelector('.bot-bubble')!.getBoundingClientRect().left),
  /** With them open: whether they are under the time, and whether the pointer finds a step's Open. */
  openedSteps: (id: string) => {
    const steps = article(id).querySelector<HTMLElement>('.bot-steps-fold')!
    return { under: steps.getBoundingClientRect().top >= article(id).querySelector('.bot-worked')!.getBoundingClientRect().bottom, open: Array.from(steps.querySelectorAll('.bot-step-open'), found) }
  },
  /** The middle of a reply's arrow (with the pointer on it, it shows) and of the open menu's "+". */
  arrow: (id: string) => { article(id).scrollIntoView({ block: 'nearest' }); return middle(arrow(id)) },
  more: () => middle(document.querySelector('.row-menu [aria-label="More reactions"]')!),
  /** A reply's open menu: whether it is inside the transcript and beside the bubble, what of it (and the arrow) the pointer does not find, and where the focus is. */
  menu: (id: string) => {
    const panel = document.querySelector<HTMLElement>('.row-menu')
    if (!panel) return null
    const box = panel.getBoundingClientRect(), lane = transcript().getBoundingClientRect()
    const buttons = [...panel.querySelectorAll('button')]
    return {
      buttons: buttons.length,
      inside: box.left >= lane.left && box.right <= lane.right && box.top >= lane.top && box.bottom <= lane.bottom,
      beside: box.left >= article(id).querySelector('.bot-bubble')!.getBoundingClientRect().right,
      missed: [arrow(id), ...buttons].filter((button) => !found(button)).map((button) => button.getAttribute('aria-label') ?? button.textContent),
      focused: panel.contains(document.activeElement)
    }
  },
  /** Focus on the last control before a reply, so that the next Tab enters it. */
  focusBefore: (id: string) => {
    const target = article(id)
    const before = Array.from(document.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter((element) => !target.contains(element) && element.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)
    before.at(-1)!.focus()
    return document.hasFocus()
  },
  /** The focused control's label while the focus is in reply `id`, else null. */
  focusedIn: (id: string) => (article(id).contains(document.activeElement) ? document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.tagName : null),
  /** The transcript's sideways overflow. */
  measure: () => {
    const lane = transcript()
    return {
      width,
      scrollWidth: lane.scrollWidth,
      clientWidth: lane.clientWidth,
      // The whole chat, with its header and composer.
      chatScrollWidth: document.querySelector<HTMLElement>('.bot-conversation')!.scrollWidth,
      chatClientWidth: document.querySelector<HTMLElement>('.bot-conversation')!.clientWidth
    }
  },
  /** The reply's width, its applet's, a bubble that fills its width (the long text reply), and the wide table reply's, which may take the whole width. */
  addApplet: async () => { shown = [...MESSAGES, WITH_APPLET]; await useBotsStore.getState().loadChat(bot.id) },
  applet: () => ({
    reply: article('m6').getBoundingClientRect().width,
    applet: article('m6').querySelector('.mousse-applet-preview')!.getBoundingClientRect().width,
    bubble: article('m2').querySelector('.bot-bubble')!.getBoundingClientRect().width,
    tableReply: article('m4').getBoundingClientRect().width,
    table: article('m4').querySelector('.bot-bubble')!.getBoundingClientRect().width
  }),
  /** The chat's turn running, its status line `status` beside the typing dots (the shimmer crossing it). */
  typing: async (status: string) => {
    if (!shown.includes(ASKED)) { shown = [...shown, ASKED]; await useBotsStore.getState().loadChat(bot.id) }
    useBotsStore.setState((state) => ({ statuses: { ...state.statuses, typing: status } }))
    shownBot = { ...bot, state: 'working', stateText: 'Working…', chat: { activationId: 'typing' } }
    render(width)
  },
  /** The answered ask's quiet line, against the transcript's width. */
  notice: () => { const line = document.querySelector<HTMLElement>('.bot-system-line > span'); return line ? { text: line.textContent, width: line.getBoundingClientRect().width, scrollWidth: line.scrollWidth, clientWidth: line.clientWidth } : null },
  /**
   * The status's shimmer held `fraction` of the way through its pass (0: one width left of the words, 1: one width
   * right), its band and the copy in it together. Returns how many shimmer animations there are: 2 while it runs.
   */
  shimmerAt: (fraction: number) => {
    const glint = document.querySelector<HTMLElement>('.bot-typing-glint')
    const animations = glint ? [...glint.getAnimations(), ...(glint.firstElementChild?.getAnimations() ?? [])] : []
    for (const animation of animations) {
      const timing = animation.effect!.getComputedTiming()
      animation.pause()
      animation.currentTime = Number(timing.delay ?? 0) + fraction * Number(timing.duration)
    }
    return animations.length
  },
  /** The status's words as shown, once they are in. */
  status: () => document.querySelector('.bot-typing-status')?.firstChild?.textContent ?? null,
  errors: () => errors,
  unmount: () => root.unmount()
}
