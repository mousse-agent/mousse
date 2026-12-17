import { clearPrivateBotDrafts } from '../../src/renderer/components/bots/privateBotDrafts'
// @vitest-environment jsdom
/**
 * A bot's chat (bot-ui §4.4, §4.8, §4.9), as a one-to-one messenger: the owner's bubbles on the right and the bot's on
 * the left, each with its time; asks as quick replies and error lines; work folded behind "Worked for"; a typing
 * bubble while its chat turn runs and its presence in the header; the thread composer without a thread's run settings
 * (text, emoji, attach by button, drop or paste, dictation, and send or Stop); and the one menu with About, Rename,
 * Change look, Pause and Delete.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { rollUpChips } from '../../src/shared/bots/personal/chips'
import { createHash } from 'node:crypto'
import { AT, fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { setAnimationSpeed } from '../../src/renderer/lib/motion'
import { setSidePanelSettings } from '../../src/renderer/lib/sidePanelSettings'
import type { BotLaunchedThread } from '../../src/shared/bots/personal/chat'
import type { PendingUserQuestions } from '../../src/shared/types'
import { MOUSSE_REFERENCE_MIME } from '../../src/shared/chatReferences'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
// xterm draws on a canvas jsdom lacks: a bot's terminal here keeps what it was given to show.
const xterms = vi.hoisted(() => ({ shown: [] as Array<{ text: string; disposed: boolean }> }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    text = ''
    disposed = false
    rows = 24
    options = {}
    constructor() { xterms.shown.push(this) }
    loadAddon(addon: { activate?: (terminal: unknown) => void }) { addon.activate?.(this) }
    open(parent: HTMLElement) { parent.appendChild(document.createElement('div')).className = 'xterm' }
    onData() { return { dispose() {} } }
    focus() {}
    refresh() {}
    reset() { this.text = '' }
    write(data: string) { this.text += data }
    dispose() { this.disposed = true }
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { activate() {} dispose() {} fit() {} proposeDimensions() { return { cols: 80, rows: 24 } } } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', async (importOriginal) => ({ ...(await importOriginal<object>()), ComposerQuestionModal: () => null }))
// The composer's microphone pulls in audio worklets jsdom does not have; these tests never record.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
// Voice chat's session, without a microphone or speech models: only the target the chat gave it.
const voice = vi.hoisted(() => ({ options: null as import('../../src/renderer/voice/VoiceSession').VoiceSessionOptions | null }))
vi.mock('../../src/renderer/voice/VoiceSession', () => ({
  VoiceSession: class {
    constructor(options: NonNullable<typeof voice.options>) { voice.options = options }
    async start() { voice.options!.onChange({ state: 'listening', partial: '', levels: null }); return true }
    end() { voice.options!.onChange({ state: 'ended', partial: '', levels: null }) }
  }
}))
const markdown = vi.hoisted(() => ({ renders: 0 }))
// The bot chat draws its messages with the thread's Markdown: each draw is counted.
vi.mock('../../src/renderer/chat/components/agent-elements/markdown', async (importOriginal) => {
  const { createElement: h } = await import('react')
  return { ...(await importOriginal<object>()), Markdown: ({ content, className }: { content: string; className?: string }) => { markdown.renders++; return h('div', { className }, content) } }
})
// The bot's messages are drawn by the thread's Markdown, counted here as it draws.
vi.mock('../../src/renderer/chat/components/agent-elements/markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/chat/components/agent-elements/markdown')>()
  const { createElement: h } = await import('react')
  return { ...actual, Markdown: (props: Parameters<typeof actual.Markdown>[0]) => { markdown.renders++; return h(actual.Markdown, props) } }
})

// A thread opened from the bot's list is recorded, then opened as usual.
const opened = vi.hoisted(() => ({ ids: [] as string[] }))
vi.mock('../../src/renderer/lib/threadActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/lib/threadActions')>()
  return {
    ...actual,
    selectThread: (threadId: string, ...rest: unknown[]) => { opened.ids.push(threadId); return (actual.selectThread as (...args: unknown[]) => Promise<unknown>)(threadId, ...rest) },
    // A thread opened in the bot's chat pane (lib/botThread.ts).
    openAndSelect: (threadId: string, ...rest: unknown[]) => { opened.ids.push(threadId); return (actual.openAndSelect as (...args: unknown[]) => Promise<unknown>)(threadId, ...rest) }
  }
})

const { ChatDialogsHost, ChatWorkspace: ChatPane } = await import('../../src/renderer/components/chats/ChatWorkspace')
// The chat pane with the dialogs App keeps beside it.
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
// The chat, its dialogs, and the app panel's slot a bot's tabs draw into (as `MainViewPanel` mounts it).
const ChatWorkspace = () => createElement(Fragment, null, createElement(ChatPane), createElement(ChatDialogsHost), createElement(BotPanelSlot))
const { useChatsStore, OPEN_BOT_HOLD_MS } = await import('../../src/renderer/stores/chatsStore')
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useThreadFilterStore } = await import('../../src/renderer/stores/threadFilterStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { botMessageScroller, DOING_HOLD_MS, BOT_HANDOFF_MS } = await import('../../src/renderer/components/bots/BotChatView')
const { SETTLE_MS, clearBotLiveReplies } = await import('../../src/renderer/stores/botLiveReplies')
const { FLOW_CATCH_UP_MS } = await import('../../src/renderer/chat/components/agent-elements/reply-flow')

let root: Root
let host: HTMLElement
let fake: FakeBots
let setViewedBot: ReturnType<typeof vi.fn>
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const appInitial = useAppStore.getInitialState()

const inbox = summary('inbox', { name: 'Inbox helper', description: 'Tells me which emails need a reply.' })
const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
const composer = () => host.querySelector<HTMLElement>('.bot-input-area .composer')!
const box = () => composer().querySelector<HTMLTextAreaElement>('textarea.composer-input')!
const composerError = () => host.querySelector('.bot-input-area .composer-notice[data-tone="error"] .composer-notice-title')
const press = async (key: string) => { await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) }); await act(async () => {}) }
/** Fires `type` on `target` with `field` (`dataTransfer`, `clipboardData`) set, as jsdom has neither. */
async function fire(target: Element, type: string, field: string, value: unknown) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, field, { value })
  await act(async () => { target.dispatchEvent(event) })
}
/** Lets the store read the files (FileReader) and the fake answer. */
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
/** A row of the panel strip's + menu (portalled to the document). */
const menuRow = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.surface-menu-popover [role="menuitem"]')].find((row) => row.textContent === label)
/** The panel strip's + and a row of its menu. */
async function addPanel(label: string) {
  await click(document.querySelector<HTMLButtonElement>('aside.bot-side:not([inert]) [aria-label="Add panel"]'))
  await click(menuRow(label))
}
const button = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
  await act(async () => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })) })
}
async function open(bot = inbox) {
  fake.bots = [bot]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(bot.id))
}

it('shows a permission switch notice as one quiet line', async () => {
  fake.chats[inbox.id] = [{ seq: 1, id: 'bm_permission_check', at: AT, author: 'bot', kind: 'notice', text: "I can't run commands for now.", chips: [], systemLine: true }]
  await open()
  const line = [...host.querySelectorAll('[role="note"]')].find((item) => item.textContent?.includes("I can't run commands"))
  expect(line).toBeTruthy()
  expect(host.querySelector('[data-message-id="bm_permission_check"] button')).toBeNull()
})

it.each([
  ['worker-local', 'Approve', 'allow', 'Allow Codex to run this command?\nnpm test\nin C:/work', 'npm test'],
  ['nod_00000000000000000000000001:worker-remote', 'Deny', 'reject', 'Allow Codex to edit hello.txt?\n\n@@ -1 +1 @@\n-old\n+new', '+new']
] as const)('answers a worker approval in bot chat on %s', async (threadId, label, decision, prompt, detail) => {
  const question: PendingUserQuestions = {
    requestId: 'worker-request',
    threadId,
    questions: [{
      id: 'permission', prompt,
      options: [{ id: 'allow', label: 'Allow once', decision: 'allow' }, { id: 'reject', label: 'Reject', decision: 'reject' }]
    }],
    approval: { answerPath: 'live' }
  }
  const pendingQuestions = vi.fn(async () => [question])
  const answerQuestionsDetailed = vi.fn(async () => ({ ok: true }))
  installPreload(fake, { orchestrator: { pendingQuestions, answerQuestionsDetailed } })
  await open(summary(inbox.id, { ...inbox, threads: [{ threadId, title: 'Check the project', status: 'needs_input', startedAt: AT, updatedAt: AT }] }))

  const card = host.querySelector('[aria-label="Permission request"]')!
  expect(card).toBeTruthy()
  expect(host.textContent).toContain('Check the project')
  await click(card.querySelector('button[aria-expanded="false"]'))
  expect(card.querySelector('pre')?.textContent).toContain(detail)
  await click(button(label, card))
  expect(pendingQuestions).toHaveBeenCalledWith(threadId)
  expect(answerQuestionsDetailed).toHaveBeenCalledExactlyOnceWith(question.requestId, { permission: decision }, threadId)
  expect(host.querySelector('[aria-label="Permission request"]')).toBeNull()
  expect(opened.ids).not.toContain(threadId)
})

it.each([
  [{ ok: false, reason: 'already_answered', decision: 'allow', answeredBy: { kind: 'user', via: 'bridge' } }, 'Approved', 'Already answered: approved from a remote device.'],
  [{ ok: false, reason: 'expired' }, 'Not answered', 'This request is no longer waiting. It was answered elsewhere or has expired.']
] as const)('says why a worker approval in bot chat is no longer waiting (%o)', async (outcome, label, text) => {
  const threadId = 'nod_00000000000000000000000001:worker-remote'
  const question: PendingUserQuestions = {
    requestId: 'worker-request',
    threadId,
    questions: [{ id: 'permission', prompt: 'Allow Codex to run this command?\nnpm test', options: [{ id: 'allow', label: 'Allow once', decision: 'allow' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }],
    approval: { answerPath: 'live' }
  }
  installPreload(fake, { orchestrator: { pendingQuestions: vi.fn(async () => [question]), answerQuestionsDetailed: vi.fn(async () => outcome) } })
  await open(summary(inbox.id, { ...inbox, threads: [{ threadId, title: 'Check the project', status: 'needs_input', startedAt: AT, updatedAt: AT }] }))
  const card = host.querySelector('[aria-label="Permission request"]')!
  await click(button('Approve', card))
  expect(card.querySelector('.permission-request-answer')?.textContent).toBe(label)
  expect(document.querySelector('.bot-thread-approval-group [role="status"]')?.textContent).toBe(text)
  expect(button('Approve', card)).toBeUndefined()
})

it('shows Sending… on a worker approval in bot chat, then calmly that it has not gone yet', async () => {
  const threadId = 'nod_00000000000000000000000001:worker-remote'
  const question: PendingUserQuestions = {
    requestId: 'worker-request',
    threadId,
    questions: [{ id: 'permission', prompt: 'Allow Codex to run this command?\nnpm test', options: [{ id: 'allow', label: 'Allow once', decision: 'allow' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }],
    approval: { answerPath: 'live' }
  }
  let finish!: (outcome: unknown) => void
  const answerQuestionsDetailed = vi.fn(() => new Promise((resolve) => (finish = resolve)))
  installPreload(fake, { orchestrator: { pendingQuestions: vi.fn(async () => [question]), answerQuestionsDetailed } })
  await open(summary(inbox.id, { ...inbox, threads: [{ threadId, title: 'Check the project', status: 'needs_input', startedAt: AT, updatedAt: AT }] }))
  const card = host.querySelector('[aria-label="Permission request"]')!
  await click(button('Approve', card))
  expect(card.querySelector('[role="status"]')?.textContent).toBe('Sending…')
  await act(async () => finish({ ok: false, reason: 'not_sent', retrying: true, message: 'Desk is busy. Try again in a moment.' }))
  expect(card.querySelector('[role="status"]')?.textContent).toBe('Not sent yet: Desk is busy. Mousse keeps trying and sends it once.')
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect((button('Approve', card) as HTMLButtonElement).disabled).toBe(false)
})

it('refreshes approvals for a hidden worker that stays waiting between requests', async () => {
  const threadId = 'worker-hidden'
  const questions: PendingUserQuestions['questions'] = [{
    id: 'permission', prompt: 'Allow Codex to run this command?\nnpm test',
    options: [{ id: 'allow', label: 'Allow once', decision: 'allow' }, { id: 'reject', label: 'Reject', decision: 'reject' }]
  }]
  let requests: PendingUserQuestions[] = [{ requestId: 'first', threadId, questions, approval: { answerPath: 'live' } }]
  const pendingQuestions = vi.fn(async () => requests)
  installPreload(fake, { orchestrator: { pendingQuestions } })
  await open(summary(inbox.id, { ...inbox, threads: [{ threadId, title: 'Check the project', hidden: true, status: 'needs_input', startedAt: AT, updatedAt: AT }] }))
  expect(host.textContent).toContain('npm test')
  requests = [{ requestId: 'next', threadId, questions: [{ ...questions[0]!, prompt: 'Allow Codex to run this command?\nnpm run build' }], approval: { answerPath: 'live' } }]
  await act(async () => fake.emit.changed(inbox.id))
  expect(host.textContent).toContain('npm run build')
  expect(host.textContent).not.toContain('npm test')
})

it('draws the theme’s wallpaper behind the bot’s chat, as a thread’s chat does, and nothing without one', async () => {
  const { showWallpaperLayerForTests } = await import('../../src/renderer/lib/wallpaper')
  await open()
  const chat = host.querySelector('section[data-mousse="chat"]')!
  expect(chat.querySelector('[data-mousse="wallpaper"]')).toBeNull()
  try {
    await act(async () => showWallpaperLayerForTests({ url: 'blob:wall', fit: 'cover', position: 'center', base: 'rgb(0 0 0)', opacity: 1, scrim: 0.76, dim: 0.76, floor: 0.4 }))
    const layer = chat.querySelector<HTMLElement>(':scope > [data-mousse="wallpaper"]')!
    expect(layer.style.backgroundImage).toContain('url("blob:wall")')
    expect(layer.style.backgroundImage).toContain('76%')
    expect(layer.style.backgroundSize).toBe('auto, cover')
  } finally {
    await act(async () => showWallpaperLayerForTests(null))
  }
  expect(chat.querySelector('[data-mousse="wallpaper"]')).toBeNull()
})

beforeEach(() => {
  // Bot chat navigation here exercises the pane mode. Side-panel navigation is covered in sideChatsPanel.test.ts.
  setSidePanelSettings({ openBotThreadsInSidePanel: false, openSubagentsInSidePanel: true })
  // A chat's "Send as is" choice is kept per device; each test starts without one.
  for (const key of Object.keys(window.localStorage)) if (key.startsWith('mousse.keyHint.')) window.localStorage.removeItem(key)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  fake = fakeBots()
  setViewedBot = vi.fn(async () => undefined)
  installPreload(fake, { app: { setViewedBot } })
  // An image's preview is an object URL, which jsdom cannot make.
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: true })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setBotsClient(null)
  clearBotLiveReplies()
  clearPrivateBotDrafts()
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useAppStore.setState({ settingsOpen: appInitial.settingsOpen })
})

describe('the transcript', () => {
  it('shows put-away memory entries in the reply steps and keeps the saved-entry link focused', async () => {
    const chips = rollUpChips([{
      tool: 'memory_save', input: { text: 'Combined notes.' },
      result: { id: 'm3', absorbed: [{ ref: 'm1', text: 'First note.' }, { ref: 'm2', text: 'Second note.' }] }
    }])
    fake.chats.inbox = [message(1, { id: 'combined', text: 'Saved.', chips })]
    await open()
    await click(transcript().querySelector<HTMLButtonElement>('.bot-worked')!)
    const step = transcript().querySelector('.bot-steps li')!
    expect(step.textContent).toBe('Remembered · Combined notes. · put away 2')
    expect(step.getAttribute('title')).toBe('Put away:\nFirst note.\nSecond note.')
    await click(transcript().querySelector<HTMLButtonElement>('.bot-memory-tag')!)
    expect(useBotsStore.getState().memoryOpen?.focus).toBe('Combined notes.')
  })

  it('shows the owner’s messages and the bot’s as bubbles, with no face or name on the bot’s; its work folds behind Worked for', async () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 13, 9, 0, seconds)).toISOString()
    fake.chats.inbox = [
      message(1, { id: 'o1', at: at(0), author: 'owner', text: 'Send the one to the Lisbon host.' }),
      message(2, { id: 'b1', at: at(32), text: 'Sent.', replyTo: { id: 'o1', author: 'owner', text: 'Send the one to the Lisbon host.' }, chips: [{ icon: 'web', text: 'read 2 pages', highlight: 'example.com' }, { icon: 'memory', text: 'remembered', highlight: 'vegetarian' }] }),
      message(3, { kind: 'error', text: 'I couldn’t do this morning’s check.', error: { text: 'Set up a provider so I can work.', action: { kind: 'open_providers', label: 'Set up' } } })
    ]
    await open()
    const [owner, reply, error] = [...transcript().querySelectorAll('article')]
    expect(owner!.classList.contains('bot-you')).toBe(true)
    expect(owner!.querySelector('.bot-you-bubble .bot-markdown')?.textContent).toBe('Send the one to the Lisbon host.')
    // A one-to-one chat: the header says who it is, so the bot's bubbles carry no face or name.
    expect(transcript().querySelector('.bot-face, .chat-message-meta')).toBeNull()
    expect(reply!.querySelector('.bot-bubble .bot-markdown')?.textContent).toBe('Sent.')
    // No chips under the text: one quiet line, which opens the steps in plain words.
    expect(reply!.querySelector('.bot-chip, .bot-steps')).toBeNull()
    const worked = reply!.querySelector<HTMLButtonElement>('.bot-worked')!
    expect(worked.textContent).toBe('Worked for 32s')
    await click(worked)
    expect([...reply!.querySelectorAll('.bot-steps li')].map((step) => step.textContent)).toEqual(['Read 2 pages · example.com', 'Remembered · vegetarian'])
    // A message with no work has no such line.
    expect(error!.querySelector('.bot-worked')).toBeNull()
    // Work whose time isn't known (a reply to no message): "Steps", never a bare "Worked", and its steps still open.
    await act(async () => fake.emit.message('inbox', message(9, { id: 'b9', text: 'Here are four takes.', chips: [{ icon: 'think', text: 'made 4 pictures' }] })))
    const steps = transcript().querySelector<HTMLButtonElement>('[data-message-id="b9"] .bot-worked')!
    expect(steps.textContent).toBe('Steps')
    await click(steps)
    expect(transcript().querySelector('[data-message-id="b9"] .bot-steps')?.textContent).toBe('Made 4 pictures')
    expect(error!.querySelector('.bot-error span')?.textContent).toBe('Set up a provider so I can work.')
    await click(button('Set up', error!))
    expect(useAppStore.getState().settingsOpen).toBe(true)
  })

  it('an ask is quick replies under the bubble, Details shows what it is for, and an answered ask is a quiet line', async () => {
    fake.chats.inbox = [
      message(1, { id: 'a1', text: 'I need one thing.', ask: { askId: 'k1', title: 'use files on this computer', note: "Read and change any file or folder, except Mousse's own data.", status: 'open' } }),
      message(2, { id: 'a0', text: 'Can I use my own browser for this?', ask: { askId: 'k0', title: 'use the browser', note: 'Its own browser.', status: 'allowed' } })
    ]
    await open()
    const ask = transcript().querySelector('[data-message-id="a1"]')!
    expect(ask.querySelector('.bot-bubble-ask')?.textContent).toBe('Wants to use files on this computer')
    expect([...ask.querySelectorAll('.bot-ask-buttons button')].map((choice) => choice.textContent)).toEqual(['Allow', 'Not now', 'Details'])
    expect(ask.querySelector('.bot-ask-details')).toBeNull()
    await click(button('Details', ask))
    expect(ask.querySelector('.bot-ask-details')?.textContent).toBe("Read and change any file or folder, except Mousse's own data.")
    await click(button('Not now', ask))
    expect(fake.calls).toContainEqual(['answer', 'inbox', 'k1', 'not_now'])
    // The answered one has no buttons; a centred line after it says what was answered.
    const answered = transcript().querySelector('[data-message-id="a0"]')!
    expect(answered.querySelector('.bot-ask-buttons, .bot-bubble-ask')).toBeNull()
    expect(answered.nextElementSibling?.textContent).toBe('You let Inbox helper use the browser')
  })

  describe('a folder ask', () => {
    const folderAsk = (askId: string, folder: string, access: 'read' | 'readWrite' = 'read') =>
      ({ askId, title: `${access === 'read' ? 'read' : 'read and change'} ${folder} on Desktop`, note: '', status: 'open' as const, files: { folder, access, reason: 'The invoices you sent are filed there.' } })
    beforeEach(() => {
      fake.fileAccess.inbox = { computer: 'Desktop', platform: 'win32', setting: { scope: { kind: 'folders', folders: [] }, revision: 7 }, entries: [], commandLines: [] }
    })

    it('asks "Read F:\\Invoices on Desktop?" with its reason; Read and write, widened to the drive, answers it with the revision there now', async () => {
      fake.chats.inbox = [message(1, { id: 'a1', text: 'I need the invoices.', ask: folderAsk('k1', 'F:\\Invoices') })]
      await open()
      await settle()
      const ask = transcript().querySelector('[data-message-id="a1"]')!
      expect(ask.querySelector('.bot-bubble-ask')?.textContent).toBe('Read F:\\Invoices on Desktop?')
      expect(ask.textContent).toContain('The invoices you sent are filed there.')
      expect([...ask.querySelectorAll('[role="group"] button')].map((choice) => choice.textContent)).toEqual(['Read only', 'Read and write', "Don't allow"])
      // How far: the folder to start, its drive, or the whole computer.
      const scope = ask.querySelector<HTMLElement>('[role="combobox"]')!
      expect(scope.textContent).toContain('F:\\Invoices')
      await click(scope)
      const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      expect(options.map((option) => option.textContent)).toEqual(['F:\\Invoices', 'All of F:\\', 'Whole computer'])
      await click(options[1])
      // Another device changed the bot's file access since the chat opened: the answer reads the revision there now.
      fake.fileAccess.inbox = { ...fake.fileAccess.inbox!, setting: { ...fake.fileAccess.inbox!.setting, revision: 9 } }
      await click(button('Read and write', ask))
      await settle()
      expect(fake.calls.filter(([name]) => name === 'setFileAccess')).toEqual([['setFileAccess', 'inbox', { add: { path: 'F:\\Invoices', scope: 'drive', access: 'readWrite' } }, 9, 'k1']])
      expect(fake.calls).not.toContainEqual(expect.arrayContaining(['answer']))
      // Answered: the card is gone, as for any answered ask.
      expect(transcript().querySelector('[data-message-id="a1"] [role="group"]')).toBeNull()
    })

    it("Don't allow is the ask's Not now; a refusal of Read only shows why and leaves the card", async () => {
      fake.chats.inbox = [message(1, { id: 'a1', text: 'I need the invoices.', ask: folderAsk('k1', 'F:\\Invoices') })]
      await open()
      await settle()
      const ask = transcript().querySelector('[data-message-id="a1"]')!
      vi.mocked(fake.client.setFileAccess).mockRejectedValueOnce(Object.assign(new Error('Wait until the bot finishes its message.'), { code: 'ask_not_ready' }))
      await click(button('Read only', ask))
      await settle()
      expect(ask.querySelector('[role="alert"]')?.textContent).toBe('Wait until the bot finishes its message.')
      await click(button("Don't allow", ask))
      expect(fake.calls).toContainEqual(['answer', 'inbox', 'k1', 'not_now'])
    })
  })

  describe('a server ask', () => {
    const serverAsk = (askId: string, port: number, hostPort?: number) =>
      ({ askId, title: `open port ${port} on Desktop`, note: '', status: 'open' as const, server: { port, ...(hostPort ? { hostPort } : {}), reason: 'So you can see the page.' } })
    beforeEach(() => {
      fake.sandboxes.inbox = { setting: { sandbox: 'on', network: { kind: 'blocked' }, servers: 'ask', revision: 5 }, computer: 'Desktop', provider: 'Pi', policy: { kind: 'held', revision: 5, network: { kind: 'blocked' } }, servers: { hold: 'inside', forwards: [] } }
    })

    it('Open in browser answers the card there with the revision there now, and opens the page it got in the browser', async () => {
      const opened = vi.spyOn(window, 'open').mockReturnValue(null)
      fake.chats.inbox = [message(1, { id: 'a1', text: 'The site is up.', ask: serverAsk('k1', 5173) })]
      await open()
      await settle()
      const ask = transcript().querySelector('[data-message-id="a1"]')!
      expect(ask.textContent).toContain('So you can see the page.')
      expect([...ask.querySelectorAll('[role="group"] button')].map((choice) => choice.textContent)).toEqual(['Open in browser', 'Open on port 5173', "Don't allow"])
      // Another device changed the sandbox since the chat opened: the answer reads the revision there now.
      fake.sandboxes.inbox = { ...fake.sandboxes.inbox!, setting: { ...fake.sandboxes.inbox!.setting, revision: 6 } }
      await click(button('Open in browser', ask))
      await settle()
      expect(fake.calls.filter(([name]) => name === 'sandboxForward')).toEqual([['sandboxForward', 'inbox', { open: { port: 5173, to: 'browser' } }, 6, 'k1']])
      expect(opened).toHaveBeenCalledWith('http://ffw1.localhost:51234/', '_blank', 'noopener,noreferrer')
      expect(transcript().querySelector('[data-message-id="a1"] [role="group"]')).toBeNull()
      opened.mockRestore()
    })

    it("Open on port N opens the port it asked for; a port in use shows why and leaves the card; Don't allow is its Not now", async () => {
      fake.chats.inbox = [message(1, { id: 'a1', text: 'The site is up.', ask: serverAsk('k1', 80, 8080) })]
      await open()
      await settle()
      const ask = transcript().querySelector('[data-message-id="a1"]')!
      vi.mocked(fake.client.sandboxForward).mockRejectedValueOnce(Object.assign(new Error('Port 8080 is in use on this computer. Choose another.'), { code: 'port_in_use' }))
      await click(button('Open on port 8080', ask))
      await settle()
      expect(ask.querySelector('[role="alert"]')?.textContent).toBe('Port 8080 is in use on this computer. Choose another.')
      await click(button("Don't allow", ask))
      expect(fake.calls).toContainEqual(['answer', 'inbox', 'k1', 'not_now'])
    })
  })

  it('a second ask of a turn, posted on its own, shows as the ask alone, as on a reply; answered, only its quiet line stays', async () => {
    fake.chats.inbox = [
      message(1, { id: 'a1', text: 'I need two things.', ask: { askId: 'k1', title: 'use files on this computer', note: 'Any file or folder.', status: 'open' } }),
      message(2, { id: 'a2', kind: 'notice', text: 'Inbox helper wants to run commands.', ask: { askId: 'k2', title: 'run commands', note: 'Any command.', status: 'open' } })
    ]
    await open()
    const alone = transcript().querySelector('[data-message-id="a2"]')!
    // No words of its own beside the ask: the ask line and its replies, as on the reply above it.
    expect(alone.querySelector('.bot-markdown')).toBeNull()
    expect(alone.querySelector('.bot-bubble-ask')?.textContent).toBe('Wants to run commands')
    expect([...alone.querySelectorAll('.bot-ask-buttons button')].map((choice) => choice.textContent)).toEqual(['Allow', 'Not now', 'Details'])
    expect(alone.textContent).not.toContain('Inbox helper wants to run commands.')
    await click(button('Allow', alone))
    expect(fake.calls).toContainEqual(['answer', 'inbox', 'k2', 'allow'])
    // Answered: no bubble is left, only the line the answer leaves, as for the reply's ask once answered.
    expect(transcript().querySelector('article[data-message-id="a2"]')).toBeNull()
    const line = transcript().querySelector('[role="note"][data-message-id="a2"]')
    expect(line?.textContent).toBe('You let Inbox helper run commands')
    // The reply's own ask is untouched: its words stay, with the ask under them.
    expect(transcript().querySelector('[data-message-id="a1"] .bot-markdown')?.textContent).toBe('I need two things.')
  })

  it('work it started is a 👍 with no quiet line, a note a "Noted" receipt; a reply with words stays a message, never in a tooltip', async () => {
    const opus = 'Opus 5.5 on Claude Code, high reasoning, for this work only'
    fake.chats.inbox = [
      message(1, { id: 'o1', author: 'owner', text: 'run some command pls' }),
      message(2, { id: 'b1', text: 'On it, I’ll text you when it’s done.', replyTo: { id: 'o1', author: 'owner', text: 'run some command pls' }, chips: [{ icon: 'think', text: 'started', highlight: 'System check · Opus 5.5', title: opus }] }),
      message(3, { id: 'o2', author: 'owner', text: 'Use PC Part Picker' }),
      message(4, { id: 'b2', text: 'I’ll use PC Part Picker from here on.', chips: [{ icon: 'think', text: 'noted', title: 'For SSD search' }] }),
      message(5, { id: 'o3', author: 'owner', text: 'And the weather?' }),
      // A reply that says more stays a message, and its chip is in its steps.
      message(6, { id: 'b3', text: 'Rain at 4. I also started a forecast check:\n\nit runs hourly.', replyTo: { id: 'o3', author: 'owner', text: 'And the weather?' }, chips: [{ icon: 'think', text: 'started', highlight: 'Forecast' }] }),
      message(7, { id: 'o4', author: 'owner', text: 'Check the backups' }),
      // A start with no words at all leaves no empty bubble.
      message(8, { id: 'b4', text: '', chips: [{ icon: 'think', text: 'started', highlight: 'Backup check' }] })
    ]
    await open()
    const log = transcript()
    // The replies' words show as messages; the 👍 only says who reacted.
    expect(log.querySelector('[data-message-id="b1"]')?.textContent).toContain('On it, I’ll text you when it’s done.')
    expect(log.querySelector('[data-message-id="b2"]')?.textContent).toContain('I’ll use PC Part Picker from here on.')
    expect(log.querySelector('[data-message-id="b4"]')).toBeNull()
    expect(log.querySelector('[data-message-id="o1"] .bot-reaction')?.textContent).toBe('👍')
    expect(log.querySelector('[data-message-id="o1"] .bot-reaction')?.getAttribute('title')).toBe('Inbox helper reacted')
    expect(log.querySelector('[data-message-id="o4"] .bot-reaction')?.getAttribute('title')).toBe('Inbox helper reacted')
    // What the chips said (the model the work runs on, the job a note is for) stays on what stands in for them.
    expect(log.querySelector('[data-message-id="o2"] .bot-receipt')?.textContent).toBe('Noted')
    expect(log.querySelector('[data-message-id="o2"] .bot-receipt')?.getAttribute('title')).toBe('For SSD search')
    expect(log.querySelector('[data-message-id="o2"] .bot-reaction')).toBeNull()
    // No "started" line: the work's live bubble, then its report, stand for it.
    expect(log.querySelectorAll('.bot-system-line')).toHaveLength(0)
    // No plumbing words on what stands in for the chips.
    expect(log.textContent).not.toMatch(/passed to work|the run|Passed on/)
    expect(log.querySelector('[data-message-id="o3"] .bot-reaction')?.textContent).toBe('👍')
    await click(log.querySelector('[data-message-id="b3"] .bot-worked'))
    expect(log.querySelector('[data-message-id="b3"] .bot-steps')?.textContent).toBe('Started · Forecast')
  })

  it('a path in a reply is a chip with the file’s name: a click opens it in the Files pane, and Show in folder selects it', async () => {
    const folder = 'C:\\Users\\me\\.mousse\\profiles\\d9d018ad-5de0\\bots\\files\\inbox'
    fake.chats.inbox = [message(1, { id: 'b1', text: `Picture: ${folder}\\chip-clouds-boy.png\n\nNotes in \`${folder}\\notes\\plan.md\`.` })]
    const readFile = vi.fn(async () => '# Plan\n\nThree steps.')
    const showInFolder = vi.fn(async () => undefined)
    const openPath = vi.fn(async () => 'file' as const)
    installPreload(fake, { app: { setViewedBot }, fs: { readFile, readAsset: vi.fn(async () => { throw new Error('none') }) }, localFiles: { showInFolder, open: openPath } })
    await open()
    const chips = [...transcript().querySelectorAll<HTMLButtonElement>('.bot-path-open')]
    // The name only (inside the bot's files folder, the path there), never the profile's folders; the full path on hover.
    expect(chips.map((chip) => [chip.textContent, chip.title])).toEqual([
      ['chip-clouds-boy.png', `${folder}\\chip-clouds-boy.png`],
      ['notes/plan.md', `${folder}\\notes\\plan.md`]
    ])
    expect(transcript().textContent).not.toContain('d9d018ad')
    await click(chips[1])
    await settle()
    const pane = host.querySelector('aside.bot-file-pane')!
    expect(pane.querySelector('.bot-file-name')?.textContent).toBe('notes/plan.md')
    expect(readFile).toHaveBeenCalledWith('plan.md', undefined, null, `${folder}\\notes`)
    expect(pane.querySelector('.bot-file-body h1')?.textContent).toBe('Plan')
    // The file itself, selected in its folder; a refusal is said above the composer.
    await click(button('Show notes/plan.md in folder'))
    expect(showInFolder).toHaveBeenCalledWith(`${folder}\\notes\\plan.md`)
    showInFolder.mockRejectedValueOnce(new Error("Error invoking remote method 'localFiles:showInFolder': Error: Can't find plan.md. It may have been moved or deleted."))
    await click(button('Show in folder', pane))
    await settle()
    expect(composerError()?.textContent).toBe("Can't find plan.md. It may have been moved or deleted.")
    await click(button('Close file'))
    expect(host.querySelector('aside.bot-file-pane')).toBeNull()
  })

  it('a video a reply names plays in the Files pane from a stream of the file, released on close; one that can’t play says why and offers its folder', async () => {
    const folder = 'C:\\Users\\me\\.mousse\\profiles\\d9d018ad-5de0\\bots\\files\\inbox'
    fake.chats.inbox = [message(1, { id: 'b1', text: `Recorded: \`${folder}\\demo.mp4\`\n\nAnd \`${folder}\\broken.mov\`.` })]
    const readFile = vi.fn(async () => '\0\0binary')
    const openMediaUrl = vi.fn(async (path: string) => {
      if (path === 'broken.mov') throw new Error('This file type does not support media streaming')
      return { url: 'mousse-media://stream/1', mimeType: 'video/mp4', size: 10 }
    })
    const releaseMediaUrl = vi.fn(async () => undefined)
    const showInFolder = vi.fn(async () => undefined)
    installPreload(fake, { app: { setViewedBot }, fs: { readFile, openMediaUrl, releaseMediaUrl }, localFiles: { showInFolder, open: vi.fn(async () => 'file' as const) } })
    await open()
    await click(button('Open demo.mp4'))
    await settle()
    const video = host.querySelector<HTMLVideoElement>('aside.bot-file-pane video')
    expect(openMediaUrl).toHaveBeenCalledWith('demo.mp4', undefined, null, folder)
    expect(video?.getAttribute('src')).toBe('mousse-media://stream/1')
    expect(readFile).not.toHaveBeenCalled()
    // The player's controls come with the video's first details, so a loading stream shows only the app's loader.
    expect(video?.controls).toBe(false)
    Object.defineProperties(video!, { videoWidth: { value: 720 }, videoHeight: { value: 68 } })
    await act(async () => { video!.dispatchEvent(new Event('loadedmetadata')) })
    expect(video?.controls).toBe(true)
    // A codec the player can't decode says so, and still offers the folder.
    Object.defineProperty(video!, 'error', { value: { code: 4 } })
    await act(async () => { video!.dispatchEvent(new Event('error')) })
    expect(host.querySelector('aside.bot-file-pane [role="status"]')?.textContent).toBe("This video's format or codec isn't supported here.")
    expect(button('Show in folder', host.querySelector<HTMLElement>('.bot-file-body')!)).toBeTruthy()
    expect(releaseMediaUrl).not.toHaveBeenCalled()
    await click(button('Close file'))
    expect(releaseMediaUrl).toHaveBeenCalledWith('mousse-media://stream/1')

    await click(button('Open broken.mov'))
    await settle()
    const pane = host.querySelector<HTMLElement>('aside.bot-file-pane')!
    expect(pane.querySelector('video')).toBeNull()
    expect(pane.querySelector('[role="status"]')?.textContent).toBe("This video can't be played here.")
    await click(button('Show in folder', pane.querySelector<HTMLElement>('.bot-file-body')!))
    expect(showInFolder).toHaveBeenCalledWith(`${folder}\\broken.mov`)
  })

  it('the side panel docks outside the chat pane and opens on the picker: each pick is a tab, + opens the picker again', async () => {
    const folder = 'C:\\Users\\me\\.mousse\\profiles\\d9d018ad-5de0\\bots\\files\\inbox'
    fake.chats.inbox = [message(1, { id: 'b1', text: `Saved \`${folder}\\plan.md\`.` })]
    const listDir = vi.fn(async () => [{ name: 'plan.md', path: 'plan.md', kind: 'file' as const }])
    const readFile = vi.fn(async () => '# Plan')
    installPreload(fake, { app: { setViewedBot }, fs: { listDir, readFile, readAsset: vi.fn(async () => { throw new Error('none') }) }, localFiles: { open: vi.fn(async () => 'file' as const) } })
    await open()
    const panel = () => host.querySelector<HTMLElement>('aside.bot-side:not([inert])')
    const tabs = () => [...panel()!.querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].map((element) => element.textContent)
    const tab = (label: string) => [...panel()!.querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].find((element) => element.textContent === label)
    const pick = (label: string) => [...panel()!.querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((element) => element.textContent === label)
    expect(panel()).toBeNull()
    await click(button('Show side panel'))
    await settle()
    // Not inside the chat pane; nothing open in it yet, only the picker, with no tab.
    expect(host.querySelector('.bot-chat-pane')!.contains(panel())).toBe(false)
    expect(panel()!.getAttribute('data-view')).toBe('picker')
    expect([...panel()!.querySelectorAll('.surface-picker .surface-menu-row')].map((row) => row.textContent)).toEqual(['Browser', 'Terminal', 'Files', 'Agent settings'])
    expect(tabs()).toEqual([])
    expect(useBotsStore.getState().aboutOpen).toBe(false)
    await click(pick('Files'))
    await settle()
    expect(panel()!.getAttribute('data-view')).toBe('files')
    expect(tabs()).toEqual(['Files'])
    // Its files folder, read from the paths its chat named; a file there opens in the view.
    expect(listDir).toHaveBeenCalledWith('', undefined, null, folder)
    await click([...panel()!.querySelectorAll<HTMLElement>('.file-tree-row')].find((row) => row.textContent?.includes('plan.md')))
    await settle()
    expect(readFile).toHaveBeenCalledWith('plan.md', undefined, null, folder)
    expect(panel()!.querySelector('.bot-file-name')?.textContent).toBe('plan.md')
    // + opens the panel's menu (the same strip and menu as a thread's panel); Agent settings is the About content.
    await click(button('Add panel', panel()!))
    expect([...document.querySelectorAll('.surface-menu-popover [role="menuitem"]')].map((row) => row.textContent)).toEqual(['Browser', 'Terminal', 'Files', 'Agent settings'])
    await click(menuRow('Agent settings'))
    expect(tabs()).toEqual(['Files', 'Agent settings'])
    expect(panel()!.querySelector('aside.bot-about')?.getAttribute('aria-label')).toBe('About Inbox helper')
    expect(useBotsStore.getState().aboutOpen).toBe(true)
    await addPanel('Browser')
    expect(tabs()).toEqual(['Files', 'Agent settings', 'Browser'])
    expect(panel()!.querySelector('.bot-about')).toBeNull()
    expect(useBotsStore.getState().aboutOpen).toBe(false)
    expect(panel()!.textContent).toContain('Inbox helper hasn’t used its browser yet.')
    // A view already open is brought to the front, not opened twice.
    await addPanel('Files')
    expect(tabs()).toEqual(['Files', 'Agent settings', 'Browser'])
    expect(panel()!.getAttribute('data-view')).toBe('files')
    await click(tab('Agent settings'))
    await click(button('Close Agent settings', panel()!))
    expect(tabs()).toEqual(['Files', 'Browser'])
    expect(useBotsStore.getState().aboutOpen).toBe(false)
    await click(button('Hide side panel'))
    expect(button('Show side panel')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('a folder’s chip opens the folder in the file manager, not the Files pane; a path with nothing at it is said', async () => {
    const net = 'C:\\Users\\me\\.mousse\\net'
    fake.chats.inbox = [message(1, { id: 'b1', text: `Rename this folder: ${net}\\\n\nOld copy: C:\\Users\\me\\old-net` })]
    const readFile = vi.fn(async () => { throw new Error('EISDIR') })
    const openPath = vi.fn(async (path: string) => { if (path !== net) throw new Error("Error invoking remote method 'localFiles:open': Error: Can't find old-net. It may have been moved or deleted."); return 'folder' as const })
    installPreload(fake, { app: { setViewedBot }, fs: { readFile, readAsset: vi.fn(async () => { throw new Error('none') }) }, localFiles: { open: openPath } })
    await open()
    const chips = [...transcript().querySelectorAll<HTMLButtonElement>('.bot-path-open')]
    expect(chips.map((chip) => [chip.textContent, chip.title])).toEqual([['net', net], ['old-net', 'C:\\Users\\me\\old-net']])
    await click(chips[0])
    await settle()
    expect(openPath).toHaveBeenCalledWith(net)
    expect(host.querySelector('aside.bot-file-pane')).toBeNull()
    expect(readFile).not.toHaveBeenCalled()
    expect(composerError()).toBeNull()
    await click(chips[1])
    await settle()
    expect(host.querySelector('aside.bot-file-pane')).toBeNull()
    expect(composerError()?.textContent).toBe("Can't find old-net. It may have been moved or deleted.")
  })

  describe('pictures', () => {
    const FILES = '/home/me/.mousse/bots/files/inbox'
    const picture = (name: string) => `${FILES}/${name}`
    let localFiles: Record<string, ReturnType<typeof vi.fn>>
    /** Every picture file reads as a PNG, each with its own preview address. */
    const install = () => {
      localFiles = { showInFolder: vi.fn(async () => undefined), saveCopy: vi.fn(async () => '/home/me/Downloads/a.png') }
      writeImage = vi.fn(async () => undefined)
      let made = 0
      URL.createObjectURL = vi.fn(() => `blob:picture-${++made}`)
      installPreload(fake, { app: { setViewedBot }, fs: { readAsset: vi.fn(async () => ({ mimeType: 'image/png', data: [137, 80, 78, 71] })) }, localFiles, clipboard: { writeImage } })
    }
    let writeImage: ReturnType<typeof vi.fn>
    /**
     * jsdom draws nothing: a picture "loads" at 3 by 2 unless its address is `blob:broken`, and the canvas encodes
     * PNG bytes that name the picture drawn on it, so a test can tell which picture reached the clipboard.
     */
    const drawing = () => {
      const PNG = [137, 80, 78, 71, 13, 10, 26, 10]
      class LoadingImage {
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        naturalWidth = 3
        naturalHeight = 2
        width = 3
        height = 2
        private address = ''
        get src() { return this.address }
        set src(value: string) { this.address = value; queueMicrotask(() => (value === 'blob:broken' ? this.onerror?.() : this.onload?.())) }
      }
      vi.stubGlobal('Image', LoadingImage)
      let drawn = ''
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({ drawImage: (image: LoadingImage) => { drawn = image.src } }) as never)
      vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done: BlobCallback) => done(new Blob([new Uint8Array([...PNG, ...new TextEncoder().encode(drawn)])], { type: 'image/png' })))
      return (bytes: Uint8Array) => ({ png: [...bytes.slice(0, 8)].join() === PNG.join(), picture: new TextDecoder().decode(bytes.slice(8)) })
    }
    const article = (id: string) => transcript().querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
    const contextMenu = async (target: Element) => {
      await act(async () => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })) })
    }

    it('one picture is a message of its own above the words, never a preview above its chip; a picture alone is a bubble with no words', async () => {
      install()
      fake.chats.inbox = [
        message(1, { id: 'b1', text: `Here it is: ${picture('boy.png')}` }),
        message(2, { id: 'b2', text: `![a boy on a chip](file://${picture('made.png')})` })
      ]
      await open()
      await settle()
      const one = article('b1')
      expect(one.querySelectorAll('.bot-reply-media .bot-picture.is-single img')).toHaveLength(1)
      expect(one.querySelector('.bot-carousel')).toBeNull()
      // The picture comes before the words, whose path stays a plain chip.
      const bubble = one.querySelector('.bot-bubble')!
      expect(bubble.querySelector('.bot-reply-media')!.compareDocumentPosition(bubble.querySelector('.bot-markdown')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(one.querySelector('.bot-path img')).toBeNull()
      expect(one.querySelector('.bot-path-open')?.textContent).toBe('boy.png')
      // A picture it made, with nothing else to say: the picture alone, its time under it.
      const alone = article('b2')
      expect(alone.querySelector('.bot-bubble')!.classList.contains('is-media-only')).toBe(true)
      expect(alone.querySelector('.bot-markdown')).toBeNull()
      expect(alone.querySelector('.bot-picture img')?.getAttribute('alt')).toBe('a boy on a chip')
    })

    it('several pictures in one reply are one carousel; Left and Right step through it once it overflows, with a count', async () => {
      install()
      const names = ['a.png', 'b.png', 'c.png', 'd.png']
      fake.chats.inbox = [message(1, { id: 'b1', text: `Four takes:\n\n${names.map((name) => `![${name}](${picture(name)})`).join(' ')}` })]
      // The track is wider than the bubble: the pictures don't all fit.
      const widths = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('bot-carousel-track') ? 1000 : 0 })
      const clients = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('bot-carousel-track') ? 400 : 0 })
      try {
        await open()
        await settle()
        const carousel = article('b1').querySelector<HTMLElement>('.bot-carousel')!
        expect(carousel.getAttribute('aria-label')).toBe('4 pictures')
        expect([...carousel.querySelectorAll('.bot-picture img')].map((image) => image.getAttribute('alt'))).toEqual(names)
        expect(carousel.querySelector('.bot-carousel-count')?.textContent).toBe('1/4')
        expect(button('Previous picture', carousel)).toBeUndefined()
        await act(async () => { carousel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
        await act(async () => { carousel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
        expect(carousel.querySelector('.bot-carousel-count')?.textContent).toBe('3/4')
        await click(button('Previous picture', carousel))
        expect(carousel.querySelector('.bot-carousel-count')?.textContent).toBe('2/4')
      } finally {
        widths.mockRestore()
        clients.mockRestore()
      }
    })

    it('pictures that all fit show no count and no arrows', async () => {
      install()
      fake.chats.inbox = [message(1, { id: 'b1', text: `![a](${picture('a.png')}) ![b](${picture('b.png')})` })]
      await open()
      await settle()
      const carousel = article('b1').querySelector('.bot-carousel')!
      expect(carousel.querySelectorAll('.bot-picture')).toHaveLength(2)
      expect(carousel.querySelector('.bot-carousel-count, .bot-carousel-arrow')).toBeNull()
    })

    it('a picture that can’t be read never shows: the reply keeps its chip, or gets one under its words', async () => {
      install()
      // Only `gone.png` can't be read.
      installPreload(fake, { app: { setViewedBot }, fs: { readAsset: vi.fn(async (name: string) => { if (name === 'gone.png') throw new Error('ENOENT'); return { mimeType: 'image/png', data: [137, 80, 78, 71] } }) }, localFiles })
      fake.chats.inbox = [
        message(1, { id: 'b1', text: `Picture: ${picture('gone.png')}` }),
        message(2, { id: 'b2', text: `![made](${picture('gone.png')})` }),
        message(3, { id: 'b3', text: `![a](${picture('a.png')}) ![gone](${picture('gone.png')})` })
      ]
      await open()
      await settle()
      // Named in the words: its chip there, no picture and no box.
      expect(article('b1').querySelector('.bot-reply-media, .bot-picture')).toBeNull()
      expect(article('b1').querySelector('.bot-bubble')!.classList.contains('has-media')).toBe(false)
      expect([...article('b1').querySelectorAll('.bot-path-open')].map((chip) => chip.textContent)).toEqual(['gone.png'])
      // A picture alone that can't be read: its chip, as the message.
      expect(article('b2').querySelector('.bot-picture')).toBeNull()
      expect(article('b2').querySelector('.bot-bubble')!.classList.contains('is-media-only')).toBe(false)
      expect(article('b2').querySelector('.bot-picture-chips .bot-path-open')?.textContent).toBe('gone.png')
      // With a picture that can: that one alone, as a single picture, and the other's chip.
      expect([...article('b3').querySelectorAll('.bot-picture')].map((tile) => tile.getAttribute('aria-label'))).toEqual(['Open picture: a'])
      expect(article('b3').querySelector('.bot-picture.is-single, .bot-carousel')?.classList.contains('is-single')).toBe(true)
      expect(article('b3').querySelector('.bot-picture-chips .bot-path-open')?.textContent).toBe('gone.png')
    })

    it('a click opens the preview on the reply’s own pictures, with Previous and Next, Save and Show in folder', async () => {
      install()
      fake.chats.inbox = [
        message(1, { id: 'b0', text: `An older one: ![old](${picture('old.png')})` }),
        message(2, { id: 'b1', text: `![a](${picture('a.png')}) ![b](${picture('b.png')}) ![c](${picture('c.png')})` })
      ]
      await open()
      await settle()
      // A picture's name is its label and alt text, never a tooltip that could cover what is above it.
      expect(article('b1').querySelector('.bot-picture[title], .bot-picture img[title]')).toBeNull()
      await click(button('Open picture: b', article('b1')))
      const preview = document.querySelector<HTMLElement>('[role="dialog"]')!
      expect(preview.getAttribute('aria-label')).toBe('b')
      // The reply's three pictures, not the chat's four; in the middle, both arrows, as for a thread's pictures.
      expect(preview.textContent).toContain('2 / 3')
      expect(button('Previous image (←)', preview)).toBeDefined()
      expect(button('Next image (→)', preview)).toBeDefined()
      await click(button('Save', preview))
      expect(localFiles.saveCopy).toHaveBeenCalledWith(picture('b.png'))
      await click(button('Previous image (←)', preview))
      await click(button('Show in folder', preview))
      expect(localFiles.showInFolder).toHaveBeenCalledWith(picture('a.png'))
      // The actions are not the backdrop: the preview stays open.
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
      await click(button('Close fullscreen (Esc)', preview))
    })

    it('a right-click offers Open, Save as…, Show in folder, Copy path and Copy image, each on that picture', async () => {
      install()
      const copied = drawing()
      fake.chats.inbox = [message(1, { id: 'b1', text: `![a](${picture('a.png')}) ![b](${picture('b.png')})` })]
      await open()
      await settle()
      const second = button('Open picture: b', article('b1'))!
      const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('.bot-picture-menu [role="menuitem"]')]
      for (const label of ['Save as…', 'Show in folder', 'Copy image']) {
        await contextMenu(second)
        expect(menuItems().map((item) => item.textContent)).toEqual(['Open', 'Save as…', 'Show in folder', 'Copy path', 'Copy image'])
        // The tools beside the bubble (reactions, Read aloud, Copy, Reply) step aside while the menu is open.
        expect(article('b1').classList.contains('is-menu-open')).toBe(true)
        await click(menuItems().find((item) => item.textContent === label))
        await settle()
        expect(document.querySelector('.bot-picture-menu')).toBeNull()
        expect(article('b1').classList.contains('is-menu-open')).toBe(false)
      }
      expect(localFiles.saveCopy).toHaveBeenCalledWith(picture('b.png'))
      expect(localFiles.showInFolder).toHaveBeenCalledWith(picture('b.png'))
      // Copy image puts the picture itself on the clipboard, as PNG bytes: the second picture, not its path.
      expect(writeImage).toHaveBeenCalledTimes(1)
      const shown = second.querySelector('img')!.getAttribute('src')!
      expect(copied(writeImage.mock.calls[0][0] as Uint8Array)).toEqual({ png: true, picture: shown })
      expect(composerError()).toBeNull()
      await contextMenu(second)
      await click(menuItems()[0])
      expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('b')
      await click(button('Close fullscreen (Esc)', document.querySelector('[role="dialog"]')!))
      // Escape closes the menu with nothing done.
      await contextMenu(second)
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(document.querySelector('.bot-picture-menu')).toBeNull()
    })

    // A picture with no file (a `data:` image, a GIF or WebP drawn by the window) is copied as the window shows it.
    it('a picture with no file offers Open and Copy image, and Copy image puts that picture on the clipboard', async () => {
      install()
      const copied = drawing()
      const gif = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='
      fake.chats.inbox = [message(1, { id: 'b1', text: `![dance](${gif})` })]
      await open()
      await settle()
      await contextMenu(button('Open picture: dance', article('b1'))!)
      const items = [...document.querySelectorAll<HTMLButtonElement>('.bot-picture-menu [role="menuitem"]')]
      expect(items.map((item) => item.textContent)).toEqual(['Open', 'Copy image'])
      await click(items[1])
      await settle()
      expect(copied(writeImage.mock.calls[0][0] as Uint8Array)).toEqual({ png: true, picture: gif })
      expect(localFiles.saveCopy).not.toHaveBeenCalled()
    })

    it("a picture that can't be drawn is said above the composer, and the clipboard is left alone", async () => {
      install()
      drawing()
      fake.chats.inbox = [message(1, { id: 'b1', text: `![x](${picture('unreadable.png')})` })]
      URL.createObjectURL = vi.fn(() => 'blob:broken')
      await open()
      await settle()
      await contextMenu(button('Open picture: x', article('b1'))!)
      await click([...document.querySelectorAll<HTMLButtonElement>('.bot-picture-menu [role="menuitem"]')].find((item) => item.textContent === 'Copy image'))
      await settle()
      expect(writeImage).not.toHaveBeenCalled()
      expect(composerError()?.textContent).toBe("This picture can't be copied.")
    })

    it('a clipboard that refuses the picture is said in its own words above the composer', async () => {
      install()
      drawing()
      writeImage.mockRejectedValue(new Error("Error invoking remote method 'clipboard:writeImage': Error: This picture can't be copied."))
      fake.chats.inbox = [message(1, { id: 'b1', text: '![y](data:image/png;base64,iVBORw0KGgo=)' })]
      await open()
      await settle()
      await contextMenu(button('Open picture: y', article('b1'))!)
      await click([...document.querySelectorAll<HTMLButtonElement>('.bot-picture-menu [role="menuitem"]')].find((item) => item.textContent === 'Copy image'))
      await settle()
      expect(composerError()?.textContent).toBe("This picture can't be copied.")
    })
  })

  it('short inline code never breaks inside, and the punctuation after it stays with it; longer code may wrap', async () => {
    fake.chats.inbox = [message(1, { id: 'b1', text: 'The shortlist is saved in `ssd-shortlist.md`: run `Get-PhysicalDisk | Select-Object FriendlyName, MediaType, Size` to see it.' })]
    await open()
    const codes = [...transcript().querySelectorAll<HTMLElement>('[data-message-id="b1"] code.an-md-code')]
    // Which pieces keep whole is decided here; how a line wraps is checked in screenshots.
    expect(codes.map((code) => [code.textContent, code.classList.contains('is-whole')])).toEqual([['ssd-shortlist.md', true], ['Get-PhysicalDisk | Select-Object FriendlyName, MediaType, Size', false]])
  })

  it('the owner reacts to a bot message: one button opens six quick emoji and +, one reaction shown on the bubble, the same again or its badge removes it', async () => {
    fake.chats.inbox = [message(1, { id: 'b1', text: 'Here are three SSDs.' }), message(2, { id: 'o1', author: 'owner', text: 'Thanks' })]
    await open()
    const reply = () => transcript().querySelector<HTMLElement>('[data-message-id="b1"]')!
    const bar = () => reply().querySelector<HTMLElement>('[role="toolbar"]')!
    const menu = () => bar().querySelector<HTMLElement>('[role="menu"]')
    const add = () => button('Add reaction', bar())!
    const badge = () => reply().querySelector<HTMLButtonElement>('.bot-bubble > .bot-reaction')
    const react = async (label: string) => { await click(add()); await click(button(label, menu()!)) }
    expect(bar().getAttribute('aria-label')).toBe('React to this message')
    // The bar holds one button; the emoji are in its popup, closed until it is pressed.
    expect([...bar().querySelectorAll('button')].map((choice) => choice.getAttribute('aria-label'))).toEqual(['Add reaction'])
    expect(menu()).toBeNull()
    // The owner's own messages take none.
    expect(transcript().querySelector('[data-message-id="o1"] [role="toolbar"]')).toBeNull()

    await click(add())
    expect(add().getAttribute('aria-expanded')).toBe('true')
    expect(menu()?.getAttribute('aria-label')).toBe('Reactions')
    expect([...menu()!.querySelectorAll('button')].map((choice) => choice.getAttribute('aria-label'))).toEqual(['React 👍', 'React ❤️', 'React 😂', 'React 😮', 'React 😢', 'React 🙏', 'More reactions'])
    // By keyboard: the focus is on the first emoji, the arrows move it, Escape closes and puts it back on the button.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('React 👍')
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('React ❤️')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(add())
    expect(fake.calls.some((call) => call[0] === 'react')).toBe(false)
    // A press outside closes it too.
    await click(add())
    await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
    expect(menu()).toBeNull()
    expect(add().getAttribute('aria-expanded')).toBe('false')

    await react('React ❤️')
    expect(fake.calls).toContainEqual(['react', 'inbox', 'b1', '❤️'])
    expect(badge()?.textContent).toBe('❤️')
    expect(menu()).toBeNull()
    // A pick puts the bar away: the focus is on the bubble, not on a button that would hold the bar open, and the bar
    // stays away while the pointer stays; leaving the message, or tabbing back into the bar, brings it back.
    expect(document.activeElement).toBe(reply().querySelector('.bot-bubble'))
    expect(reply().classList.contains('is-react-quiet')).toBe(true)
    await act(async () => { reply().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })) })
    expect(reply().classList.contains('is-react-quiet')).toBe(false)
    await react('React 😂')
    expect(reply().classList.contains('is-react-quiet')).toBe(true)
    await act(async () => { add().focus() })
    expect(reply().classList.contains('is-react-quiet')).toBe(false)
    await react('React ❤️')
    // Opened again, the reaction there now is marked and has the focus.
    await click(add())
    expect(button('Remove your reaction ❤️', menu()!)?.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove your reaction ❤️')
    // Another replaces it: one reaction.
    await click(button('React 👍', menu()!))
    expect(reply().querySelectorAll('.bot-reaction')).toHaveLength(1)
    expect(badge()?.textContent).toBe('👍')
    // The same one again removes it.
    await react('Remove your reaction 👍')
    expect(fake.calls.at(-1)).toEqual(['react', 'inbox', 'b1', null])
    expect(badge()).toBeNull()

    // + opens the composer's grid in its place; a pick sets it, and the badge takes it away again.
    await click(add())
    await click(button('More reactions', menu()!))
    expect(menu()?.querySelectorAll('button').length).toBeGreaterThan(7)
    await click(button('🔥', menu()!))
    expect(badge()?.textContent).toBe('🔥')
    expect(menu()).toBeNull()
    await click(badge())
    expect(fake.calls.at(-1)).toEqual(['react', 'inbox', 'b1', null])
    expect(badge()).toBeNull()

    // Refused by the service: shown at once, then put back as it was, with why above the composer.
    vi.mocked(fake.client.react).mockRejectedValueOnce(new Error('This bot has no such message.'))
    await react('React 😮')
    await settle()
    expect(badge()).toBeNull()
    expect(composerError()?.textContent).toBe('This bot has no such message.')
  })

  it('two quick picks the service refuses end where they started, and a service without reactions shows no bar', async () => {
    fake.chats.inbox = [message(1, { id: 'b1', text: 'Here are three SSDs.', reaction: '❤️' })]
    await open()
    const reply = () => transcript().querySelector<HTMLElement>('[data-message-id="b1"]')!
    const bar = () => reply().querySelector<HTMLElement>('[role="toolbar"]')
    const badge = () => reply().querySelector<HTMLButtonElement>('.bot-bubble > .bot-reaction')
    expect(badge()?.textContent).toBe('❤️')

    // Two picks on their way at once, each refused in turn: the first refusal leaves the newest pick shown, the
    // second puts back the reaction the service last confirmed, not the first pick.
    const refusals: Array<(error: Error) => void> = []
    const onTheWay = () => new Promise<never>((_, reject) => { refusals.push(reject) })
    vi.mocked(fake.client.react).mockImplementationOnce(onTheWay).mockImplementationOnce(onTheWay)
    const react = async (label: string) => { await click(button('Add reaction', bar()!)); await click(button(label, bar()!.querySelector('[role="menu"]')!)) }
    await react('React 👍')
    await react('React 😂')
    expect(badge()?.textContent).toBe('😂')
    await act(async () => { refusals[0]!(new Error('Busy.')) })
    expect(badge()?.textContent).toBe('😂')
    await act(async () => { refusals[1]!(new Error('Busy.')) })
    expect(badge()?.textContent).toBe('❤️')

    // An older service has no reactions: the pick is put back, the bar goes, and nothing is shown as an error.
    await act(async () => { useBotsStore.setState({ error: null, errorBotId: null }) })
    vi.mocked(fake.client.react).mockRejectedValueOnce(Object.assign(new Error('Domain method is unavailable'), { code: 'method_not_available' }))
    await react('React 👍')
    await settle()
    expect(badge()?.textContent).toBe('❤️')
    expect(bar()).toBeNull()
    expect(composerError()).toBeNull()
  })

  it('a list of bold labels stays a plain list, its labels inline', async () => {
    fake.chats.inbox = [message(1, { id: 'b1', kind: 'run_report', text: 'Your PC looks healthy.\n\n- **CPU:** Ryzen 9 7900X\n- **RAM**: 19.7 GB free' })]
    await open()
    const items = [...transcript().querySelectorAll('ul li')]
    expect(items.map((item) => item.textContent)).toEqual(['CPU: Ryzen 9 7900X', 'RAM: 19.7 GB free'])
    expect(items.map((item) => item.querySelector('strong')?.textContent)).toEqual(['CPU:', 'RAM'])
    expect(transcript().querySelector('dl')).toBeNull()
  })

  it('groups one sender’s messages within ten minutes, with one time per run in a minute and a day line per day', async () => {
    const today = new Date()
    today.setHours(11, 27, 0, 0)
    const at = (minutes: number, days = 0) => new Date(today.getTime() + minutes * 60_000 - days * 86_400_000).toISOString()
    fake.chats.inbox = [
      message(1, { id: 'y1', at: at(0, 1), text: 'Yesterday’s note.' }),
      message(2, { id: 'o1', author: 'owner', at: at(0), text: 'what functions do u hav e' }),
      message(3, { id: 'o2', author: 'owner', at: at(0), text: 'tool calls' }),
      message(4, { id: 'b1', at: at(0), text: 'I use memory and search.', replyTo: { id: 'o1', author: 'owner', text: 'what functions do u hav e' } }),
      message(5, { id: 'b2', at: at(1), text: 'No topic yet.', replyTo: { id: 'o2', author: 'owner', text: 'tool calls' } }),
      message(6, { id: 'o3', author: 'owner', at: at(20), text: 'Spanish verbs' })
    ]
    await open()
    const log = transcript()
    const article = (id: string) => log.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
    // Two days, each with its line before its first message.
    expect([...log.querySelectorAll('.bot-day')].map((line) => [line.textContent, line.nextElementSibling?.getAttribute('data-message-id')])).toEqual([['Yesterday', 'y1'], ['Today', 'o1']])
    // Owner o1+o2, bot b1+b2 (a quote does not break a group), then o3 twenty minutes later.
    expect(['y1', 'o1', 'o2', 'b1', 'b2', 'o3'].map((id) => article(id).classList.contains('is-group-start'))).toEqual([true, true, false, true, false, true])
    expect(article('b2').querySelector('.bot-reply-quote')?.textContent).toBe('tool calls')
    // One sender's messages in a row in one minute show one time, on the last: o1 and o2 share 11:27, so only o2
    // shows it; b1 (11:27) and b2 (11:28) are in other minutes, so each shows its own. No time on hover.
    const time = (id: string) => article(id).querySelector('time.bot-bubble-time')
    expect(['y1', 'o1', 'o2', 'b1', 'b2', 'o3'].map((id) => time(id)?.getAttribute('dateTime') ?? null)).toEqual([at(0, 1), null, at(0), at(0), at(1), at(20)])
    expect(time('b2')?.closest('.bot-bubble')).not.toBeNull()
    expect(time('o2')?.closest('.bot-you-bubble')).not.toBeNull()
    expect(log.querySelector('[title*="2026"], article[title]')).toBeNull()
  })

  it('a message on its way joins its group, and shows its time with a small clock beside it, never "Sending…"', async () => {
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', at: new Date().toISOString(), text: 'First' })]
    await open()
    vi.mocked(fake.client.send).mockImplementationOnce(() => new Promise(() => {}))
    await type(box(), 'Second')
    await press('Enter')
    const sending = transcript().querySelector<HTMLElement>('.bot-you.is-pending')!
    expect(sending.classList.contains('is-group-start')).toBe(false)
    const time = sending.querySelector('time.bot-bubble-time')!
    expect(time.textContent).toMatch(/^\d{1,2}:\d{2}/)
    expect(time.querySelector('[aria-label="Sending"]')).not.toBeNull()
    expect(transcript().textContent).not.toContain('Sending')
    expect(sending.querySelector('.bot-not-sent')).toBeNull()
    // The message above has no other time to lean on until this one is sent: it keeps its own.
    expect(transcript().querySelector('[data-message-id="o1"] time.bot-bubble-time')).not.toBeNull()
  })

  it('a send that failed on its way shows "Not sent · Retry" under its bubble, with no clock; Retry sends it again with its request id', async () => {
    await open()
    vi.mocked(fake.client.send).mockImplementationOnce(() => new Promise(() => {}))
    await type(box(), 'Hello')
    await press('Enter')
    const bubbleId = useBotsStore.getState().pending.inbox![0]!.id
    // The quiet retries are over: the store marks it not sent.
    await act(async () => useBotsStore.setState({ unsent: { [bubbleId]: true } }))
    const unsent = transcript().querySelector<HTMLElement>('.bot-you.is-pending')!
    expect(unsent.querySelector('.bot-not-sent')?.textContent).toBe('Not sent · Retry')
    expect(unsent.querySelector('[aria-label="Sending"]')).toBeNull()
    const retry = vi.spyOn(useBotsStore.getState(), 'retryUnsent').mockResolvedValue()
    await act(async () => unsent.querySelector<HTMLButtonElement>('.bot-not-sent button')!.click())
    expect(retry).toHaveBeenCalledWith('inbox', bubbleId)
  })

  it('a quiet line between two of the bot’s messages in one minute keeps both times', async () => {
    const minute = new Date()
    minute.setHours(11, 27, 0, 0)
    const at = (seconds: number) => new Date(minute.getTime() + seconds * 1000).toISOString()
    fake.chats.inbox = [
      message(1, { id: 'b1', at: at(10), text: 'Starting.' }),
      message(2, { id: 'b2', at: at(30), text: 'Done.' }),
      message(3, { id: 'b3', at: at(40), text: 'Anything else?' })
    ]
    await open()
    await act(async () => useBotsStore.setState({ notes: { inbox: [{ id: 'n1', text: 'Checked mail', at: at(20) }] } }))
    const log = transcript()
    expect(log.textContent).toContain('Checked mail')
    const hasTime = (id: string) => log.querySelector(`[data-message-id="${id}"] time.bot-bubble-time`) !== null
    // b1, then the quiet line, then b2 and b3 in the same minute: b1 keeps its time, b2 gives its time to b3.
    expect(['b1', 'b2', 'b3'].map(hasTime)).toEqual([true, false, true])
  })

  it('Pick a model opens About with Runs on open, though the owner had it closed', async () => {
    window.localStorage.removeItem('mousse-profile-default-mousse:bot-about-open')
    fake.chats.inbox = [message(1, { kind: 'error', text: 'Pick a model so I can work.', error: { text: 'Pick a model so I can work.', action: { kind: 'pick_model', label: 'Pick a model' } } })]
    await open()
    await click(button('Pick a model', transcript().querySelector('article')!))
    await act(async () => { await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null))) })
    const setup = [...document.querySelectorAll('.bot-about-fold-head')].find((head) => head.textContent?.includes('Runs on'))
    expect(setup?.getAttribute('aria-expanded')).toBe('true')
    expect(useBotsStore.getState().aboutFocus).toBeNull()
  })

  it('Sign in opens Settings, Providers on the entry to sign in to (the bot runner\'s card)', async () => {
    const { takePendingProvider } = await import('../../src/renderer/lib/settingsNavigation')
    const requested: string[] = []
    const listen = (event: Event) => requested.push(String((event as CustomEvent).detail))
    window.addEventListener('mousse:settings-provider', listen)
    try {
      fake.chats.inbox = [message(1, { kind: 'error', text: 'Sign in so I can work.', error: { text: 'Sign in so I can work.', action: { kind: 'sign_in', label: 'Sign in', instanceId: 'claude:bots' } } })]
      await open()
      await click(button('Sign in', transcript().querySelector('article')!))
      expect(useAppStore.getState().settingsOpen).toBe(true)
      expect(requested).toEqual(['claude:bots'])
      expect(takePendingProvider()).toBe('claude:bots')
    } finally {
      window.removeEventListener('mousse:settings-provider', listen)
    }
  })

  it('reports the bot it shows, and reads up to the last message', async () => {
    fake.bots = [{ ...inbox, unread: 2 }]
    fake.chats.inbox = [message(5), message(6)]
    await open({ ...inbox, unread: 2 })
    expect(setViewedBot).toHaveBeenCalledWith('inbox')
    expect(fake.calls).toContainEqual(['markRead', 'inbox', 6])
    expect(useBotsStore.getState().bots[0]?.unread).toBe(0)
    act(() => root.unmount())
    expect(setViewedBot).toHaveBeenLastCalledWith(null)
    root = createRoot(host)
  })

  it('a quote of a message not loaded yet loads older pages until it is there, then lights it and dims the rest', async () => {
    fake.chats.inbox = [
      message(1, { id: 'o-old', author: 'owner', text: 'Research vacuums' }),
      ...Array.from({ length: 118 }, (_, index) => message(index + 2)),
      message(120, { id: 'b-late', text: 'The Q7 is the pick.', replyTo: { id: 'o-old', author: 'owner', text: 'Research vacuums' } })
    ]
    await open()
    expect(transcript().querySelector('[data-message-id="o-old"]')).toBeNull()
    await click(transcript().querySelector('[data-message-id="b-late"] .bot-reply-quote'))
    await settle()
    // Two pages back: 71–120 is held, then 21–70, then 1–20 with the quoted message.
    expect(fake.calls.filter((call) => call[0] === 'messages').slice(1)).toEqual([['messages', 'inbox', { beforeSeq: 71, limit: 50 }], ['messages', 'inbox', { beforeSeq: 21, limit: 50 }]])
    // How the jump scrolls is botMessageJump.test.ts's; here the quote reaches it.
    expect([...transcript().querySelectorAll('.is-shown')].map((row) => row.getAttribute('data-message-id'))).toEqual(['o-old'])
    expect(transcript().classList.contains('is-locating')).toBe(true)
  })

  it('a quote of a message the chat no longer has loads what there is and does nothing else', async () => {
    fake.chats.inbox = [
      ...Array.from({ length: 69 }, (_, index) => message(index + 1)),
      message(70, { id: 'b-late', text: 'Done.', replyTo: { id: 'deleted', author: 'owner', text: 'Research vacuums' } })
    ]
    await open()
    const top = transcript().scrollTop
    await click(transcript().querySelector('[data-message-id="b-late"] .bot-reply-quote'))
    await settle()
    expect(fake.calls).toContainEqual(['messages', 'inbox', { beforeSeq: 21, limit: 50 }])
    expect(useBotsStore.getState().chats.inbox?.hasMore).toBe(false)
    expect(transcript().scrollTop).toBe(top)
    expect(transcript().querySelector('.is-shown')).toBeNull()
    expect(transcript().classList.contains('is-locating')).toBe(false)
    expect(useBotsStore.getState().error).toBeNull()
  })
})

describe('a long chat', () => {
  const drawn = () => [...transcript().querySelectorAll('article[data-message-id]')].map((row) => row.getAttribute('data-message-id'))
  const messageCalls = () => fake.calls.filter((call) => call[0] === 'messages').length
  /** The transcript scrolled to `top` of a 5,000px chat in a 500px view, with the scroll event the browser sends. */
  async function scrollTo(top: number) {
    const log = transcript()
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 5000 })
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 })
    log.scrollTop = top
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    await settle()
  }

  it('draws only the newest rows when opened again; scrolling up draws older ones, and the end draws only the newest again', async () => {
    Element.prototype.scrollIntoView = vi.fn()
    try {
      fake.chats.inbox = [
        ...Array.from({ length: 199 }, (_, index) => message(index + 1)),
        message(200, { text: 'As I said.', replyTo: { id: 'm10', author: 'bot', text: 'Message 10' } })
      ]
      await open()
      expect(drawn()).toHaveLength(50)
      // Reading back to the start: each page asked for at the top shows when it arrives.
      for (const rows of [100, 150, 200]) {
        await scrollTo(0)
        expect(drawn()).toHaveLength(rows)
      }
      expect(fake.calls).toContainEqual(['messages', 'inbox', { beforeSeq: 151, limit: 50 }])
      expect(drawn()[0]).toBe('m1')

      // Away to the Threads tab and back: the chat is still loaded, and only its newest rows are drawn.
      await act(async () => root.render(null))
      await act(async () => root.render(createElement(ChatWorkspace)))
      expect(drawn()).toHaveLength(60)
      expect([drawn()[0], drawn().at(-1)]).toEqual(['m141', 'm200'])

      // At the top of what is drawn, the next loaded rows above join it, without asking the service.
      const calls = messageCalls()
      await scrollTo(0)
      expect(drawn()).toHaveLength(100)
      expect(drawn()[0]).toBe('m101')
      expect(messageCalls()).toBe(calls)

      // Go to latest goes to the end, where only the newest rows are drawn again; a new message keeps it so.
      await click(button('Go to latest'))
      await scrollTo(4500)
      expect(drawn()).toHaveLength(60)
      await act(async () => fake.emit.message('inbox', message(201)))
      await settle()
      expect(drawn()).toHaveLength(60)
      expect(drawn().at(-1)).toBe('m201')

      // A quote of a loaded message above the rows drawn draws it, then takes the reader to it.
      await click(transcript().querySelector('[data-message-id="m200"] .bot-reply-quote'))
      await settle()
      expect(drawn()[0]).toBe('m10')
      expect(transcript().querySelector('.is-shown')?.getAttribute('data-message-id')).toBe('m10')
      expect(messageCalls()).toBe(calls)
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it('lands on a message as find does: loaded and drawn when it is older than the rows drawn; a landing a newer one replaced does nothing', async () => {
    fake.chats.inbox = Array.from({ length: 200 }, (_, index) => message(index + 1))
    await open()
    expect(drawn()[0]).toBe('m151')
    const land = botMessageScroller('inbox')
    let current = 1
    const landing = (token: number) => ({ isCurrent: () => current === token, end: () => undefined })
    // Replaced before it was drawn: false, and the message is not drawn.
    const stale = land('m120', landing(1))
    current = 2
    expect(await stale).toBe(false)
    expect(drawn()).not.toContain('m120')
    // Not loaded yet: older pages load until it is held, then it is drawn with every row after it.
    let result: boolean | undefined
    void land('m3', landing(2)).then((value) => { result = value })
    for (let turn = 0; turn < 60 && result === undefined; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(result).toBe(true)
    expect(drawn()[0]).toBe('m3')
  })
})

describe('while it works', () => {
  const presence = () => host.querySelector('.chat-conversation-header .bot-presence')
  const sticker = () => host.querySelector('.bot-header-about .bot-sticker')

  it('keeps its typing bubble under the owner’s newest message: one on its way, then the same one saved', async () => {
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'again' })]
    fake.live.inbox = { activationId: 'act1' }
    await open({ ...inbox, state: 'working', stateText: 'Working…' })
    let answer: ((row: ReturnType<typeof message>) => void) | undefined
    vi.mocked(fake.client.send).mockImplementationOnce((_botId, text, clientRequestId) => new Promise((resolve) => { answer = (row) => resolve({ ...row, text, clientRequestId }) }))
    await type(box(), 'and this')
    await press('Enter')
    /** The owner's messages and the typing bubble, top to bottom. */
    const order = () => [...transcript().querySelectorAll<HTMLElement>('.bot-you, .bot-typing')].map((node) => (node.matches('.bot-typing') ? 'typing' : node.querySelector('.bot-you-bubble')?.textContent?.replace(/\d{1,2}:\d{2}.*$/, '').trim()))
    expect(order()).toEqual(['again', 'and this', 'typing'])
    // Saved, under an id of the service's own.
    await act(async () => answer!(message(2, { id: 'srv-2', author: 'owner', text: '' })))
    expect(order()).toEqual(['again', 'and this', 'typing'])
    expect(transcript().querySelector('.bot-you.is-pending')).toBeNull()
  })

  it('types as a messenger does: dots in a bubble, "typing…" and a pen in the header, no spinner or chip; Stop and the mic stay', async () => {
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'again' })]
    fake.live.inbox = { activationId: 'act1', chip: { icon: 'search', text: 'searching the web' } }
    await open({ ...inbox, state: 'working', stateText: 'Working…' })
    const typing = transcript().querySelector('.bot-typing')!
    // A chat opened mid-turn shows the dots alone: Mousse never names the step itself.
    expect(typing.getAttribute('aria-label')).toBe('Inbox helper is typing')
    expect(typing.querySelector('.bot-typing-status')).toBeNull()
    expect(typing.querySelectorAll('.bot-typing-row i')).toHaveLength(3)
    expect(transcript().querySelector('.chat-spin, .bot-chip, .chat-run-status')).toBeNull()
    expect(transcript().textContent).not.toContain('is working')
    expect(presence()?.textContent).toBe('typing…')
    expect(sticker()?.getAttribute('data-kind')).toBe('typing')
    await click(button('Stop run'))
    expect(fake.calls).toContainEqual(['stop', 'inbox'])
    // You can always talk to a bot: the mic stays beside Stop while it works.
    expect(button('Dictate')).toBeDefined()
    // With words in the box, Stop moves left of Send, as in a thread: sending does not wait for the run.
    await type(box(), 'Also check the spam folder.')
    expect(button('Stop run')).toBeDefined()
    expect(button('Send message')?.disabled).toBe(false)
  })

  it('moves the typing dots one after another while motion is on, and holds them still with Animation speed Off', async () => {
    // jsdom has no Web Animations, so element.animate is recorded here; that the dots run on the compositor with no
    // main-thread frames is checked in a trace of the app.
    const started: Array<{ element: Element; options: KeyframeAnimationOptions; cancelled: boolean }> = []
    ;(HTMLElement.prototype as { animate?: unknown }).animate = function (this: Element, _keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const record = { element: this, options, cancelled: false }
      started.push(record)
      return { cancel: () => { record.cancelled = true } }
    }
    try {
      await open({ ...inbox, state: 'working', stateText: 'Working…' })
      // Words beside the dots only when the bot writes its own line.
      await act(async () => fake.emit.activity('inbox', null, 'act1', 'Looking at your inbox'))
      const dots = [...transcript().querySelectorAll('.bot-typing-row i')]
      const words = () => transcript().querySelector('.bot-typing-status')!
      const running = () => started.filter((record) => !record.cancelled)
      const onDots = () => running().filter((record) => dots.includes(record.element))
      const shimmer = () => running().filter((record) => words().contains(record.element))
      expect(onDots().map((record) => [dots.indexOf(record.element), record.options.delay, record.options.iterations]))
        .toEqual([[0, 0, Infinity], [1, 150, Infinity], [2, 300, Infinity]])
      // The words shimmer on the dots' cycle, the band reaching them one dot step after the last dot peaks
      // (300 + 360 + 150 ms).
      expect(shimmer().map((record) => [record.options.duration, record.options.iterations, (record.options.delay as number) + 0.25 * 1200]))
        .toEqual([[1200, Infinity, 300 + 360 + 150], [1200, Infinity, 300 + 360 + 150]])
      act(() => setAnimationSpeed('off'))
      expect(running()).toEqual([])
      act(() => setAnimationSpeed('normal'))
      expect(onDots()).toHaveLength(3)
      expect(shimmer()).toHaveLength(2)
      act(() => useAppStore.setState({ shimmerAnimations: false }))
      expect(onDots()).toHaveLength(3)
      expect(shimmer()).toHaveLength(0)
      expect(words().textContent).toBe('Looking at your inbox')
      act(() => useAppStore.setState({ shimmerAnimations: true }))
      expect(shimmer()).toHaveLength(2)
      // The bot's own line takes its place and shimmers the same way; nothing restarts as it comes.
      const before = running()
      await act(async () => fake.emit.activity('inbox', null, 'act1', 'Checking prices at Indian stores now'))
      expect(words().firstChild?.textContent).toBe('Checking prices at Indian stores now')
      expect(shimmer()).toHaveLength(2)
      expect(before.every((record) => !record.cancelled)).toBe(true)
      act(() => setAnimationSpeed('off'))
      expect(running()).toEqual([])
      expect(transcript().querySelector('.bot-typing-status')?.textContent).toBe('Checking prices at Indian stores now')
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate
      setAnimationSpeed('normal')
      useAppStore.setState({ shimmerAnimations: true })
    }
  })

  it('pauses the typing dots and the shimmer together while the window is hidden, and plays them when it shows', async () => {
    // jsdom has no Web Animations: animate and getAnimations are recorded here. Out of view counts the same as a hidden
    // window (lib/offscreenMotion.ts, tested in offscreenMotion.test.ts).
    const started: Array<{ element: Element; calls: string[] }> = []
    const prototype = HTMLElement.prototype as { animate?: unknown; getAnimations?: unknown }
    prototype.animate = function (this: Element) {
      const record = { element: this, calls: [] as string[] }
      started.push(record)
      return { cancel: () => record.calls.push('cancel'), pause: () => record.calls.push('pause'), play: () => record.calls.push('play') }
    }
    prototype.getAnimations = function (this: Element) {
      return started.filter((record) => this.contains(record.element) && !record.calls.includes('cancel'))
        .map((record) => ({ pause: () => record.calls.push('pause'), play: () => record.calls.push('play') }))
    }
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    const windowShown = (shown: boolean) => act(() => {
      visibility = shown ? 'visible' : 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
    })
    try {
      await open({ ...inbox, state: 'working', stateText: 'Working…' })
      await act(async () => fake.emit.activity('inbox', null, 'act1', 'Looking at your inbox'))
      expect(started).toHaveLength(5)
      const last = () => started.map((record) => record.calls.at(-1))
      windowShown(false)
      expect(last()).toEqual(['pause', 'pause', 'pause', 'pause', 'pause'])
      windowShown(true)
      expect(last()).toEqual(['play', 'play', 'play', 'play', 'play'])
    } finally {
      delete prototype.animate
      delete prototype.getAnimations
      delete (document as { visibilityState?: unknown }).visibilityState
    }
  })

  it('says Waiting for internet where it would type, with nothing moving, and still offers Stop', async () => {
    await open({ ...inbox, state: 'working', stateText: 'Waiting for internet', waiting: 'internet' })
    expect(transcript().querySelector('.bot-typing')?.textContent).toBe('Waiting for internet')
    expect(transcript().querySelector('.bot-typing-row, .chat-spin')).toBeNull()
    expect(presence()?.textContent).toBe('waiting for internet')
    expect(sticker()).toBeNull()
    await click(button('Stop run'))
    expect(fake.calls).toContainEqual(['stop', 'inbox'])
  })

  it('a free bot says free, with no sticker; a paused one says paused, with a pause sticker', async () => {
    await open()
    expect(presence()?.textContent).toBe('free')
    expect(sticker()).toBeNull()
    act(() => root.unmount())
    root = createRoot(host)
    await open({ ...inbox, state: 'paused', stateText: 'Paused until 14:00' })
    expect(presence()?.textContent).toBe('paused')
    expect(sticker()?.getAttribute('data-kind')).toBe('paused')
  })
})

describe('a reply as it is written', () => {
  // The bot's chat turns run in its home thread, whose messages reach the window as a thread's do.
  const thread = { added: [] as Array<(event: { threadId: string; message: unknown }) => void>, updated: [] as Array<(event: { threadId: string; message: unknown }) => void> }
  const writer = summary('inbox', { name: 'Inbox helper', state: 'working', stateText: 'Working…', homeThreadId: 'home1', chat: { activationId: 'act_c1' } })
  const frame = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
  const add = async (message: object, threadId = 'home1') => { await act(async () => { for (const cb of thread.added) cb({ threadId, message }) }); await frame() }
  const write = async (content: string, over: object = {}) => {
    await act(async () => { for (const cb of thread.updated) cb({ threadId: 'home1', message: { id: 'r1', role: 'assistant', content, timestamp: AT, streaming: true, ...over } }) })
    await frame()
  }
  const writeBotMessageReply = async (text: string) => {
    await act(async () => fake.emit.reply({ botId: 'inbox', botMessageActivationId: 'act_notice', messageId: 'notice-reply', role: 'assistant', text, added: false, timestamp: AT }))
    await frame()
  }
  // The reply's words; the typing row it took over from stays in its bubble, unseen.
  const live = () => transcript().querySelector('.bot-live-reply .bot-turn-reply')
  const stopped = () => transcript().querySelector('.bot-cut-reply')
  // With Animation speed Off (as with reduced motion) the reply's whole words show as they come, with no flow: the tests
  // about what shows and when it goes read it at once. The flow itself has its own test, at normal speed.
  beforeEach(() => { act(() => setAnimationSpeed('off')) })
  afterEach(() => { act(() => setAnimationSpeed('normal')) })
  async function openWriting(bot = writer) {
    thread.added.length = 0
    thread.updated.length = 0
    installPreload(fake, { app: { setViewedBot }, orchestrator: { onThreadMessage: (cb: never) => { thread.added.push(cb); return () => {} }, onThreadMessageUpdated: (cb: never) => { thread.updated.push(cb); return () => {} } } })
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'Compare the two drives.' })]
    await open(bot)
    await add({ id: 'u1', role: 'user', content: 'Compare the two drives.', timestamp: AT })
  }

  it('shows nothing of a turn the chat does not show (a wake-up or a thread\'s notice): no typing, no streaming words', async () => {
    await openWriting(summary('inbox', { name: 'Inbox helper', state: 'idle', homeThreadId: 'home1' }))
    await write('Checking the job that just finished.\n\n')
    expect(live()).toBeNull()
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    expect(transcript().textContent).not.toContain('Checking the job')
  })

  it('shows typing and streams the reply from a bot message’s thread', async () => {
    const chat = { activationId: 'act_notice', fromBot: true as const, threadId: 'notices1' }
    await openWriting({ ...writer, chat })
    expect(transcript().querySelector('[role="status"][aria-label="Inbox helper is typing"]')).not.toBeNull()

    await write('Reply from the home thread.\n\n')
    expect(live()).toBeNull()
    await writeBotMessageReply('Reply to the other bot.\n\n')
    expect(live()?.textContent).toContain('Reply to the other bot.')
  })

  it('shows the bot reply once its summary arrives, even when the only text update came first', async () => {
    await openWriting({ ...writer, state: 'idle', chat: undefined })
    await writeBotMessageReply('A short reply.\n\n')
    expect(live()).toBeNull()

    fake.bots = [{ ...writer, chat: { activationId: 'act_notice', fromBot: true, threadId: 'notices1' } }]
    await act(async () => { await useBotsStore.getState().refresh() })
    await frame()
    expect(live()?.textContent).toContain('A short reply.')
  })

  it('clears an ended bot reply when the owner starts a turn', async () => {
    await openWriting({ ...writer, chat: { activationId: 'act_notice', fromBot: true, threadId: 'notices1' } })
    await writeBotMessageReply('A bot reply about to post.\n\n')
    expect(live()).not.toBeNull()

    fake.bots = [{ ...writer, state: 'idle', chat: undefined }]
    await act(async () => { await useBotsStore.getState().refresh() })
    expect(live()).not.toBeNull()

    fake.bots = [writer]
    await act(async () => { await useBotsStore.getState().refresh() })
    expect(live()).toBeNull()
    expect(transcript().querySelector('[role="status"][aria-label="Inbox helper is typing"]')).not.toBeNull()
  })

  it('brings back the latest bot-message reply when the owner’s turn finishes first', async () => {
    const notice = { activationId: 'act_notice', threadId: 'notices1' }
    const bot = { ...writer, chat: { ...notice, fromBot: true as const } }
    await openWriting(bot)
    await writeBotMessageReply('Starting the bot reply.\n\n')
    expect(live()?.textContent).toContain('Starting the bot reply.')

    fake.bots = [{ ...writer, botMessageChat: notice }]
    await act(async () => { await useBotsStore.getState().refresh() })
    await write('Here is the owner reply.\n\n')
    expect(live()?.textContent).toContain('Here is the owner reply.')
    await writeBotMessageReply('Finishing the bot reply.\n\n')
    expect(live()?.textContent).toContain('Here is the owner reply.')

    fake.bots = [bot]
    await act(async () => { await useBotsStore.getState().refresh() })
    await frame()
    expect(live()?.textContent).toContain('Finishing the bot reply.')
  })

  it('keeps a stored action card single while another chat reply streams and the card settles', async () => {
    await openWriting()
    await write('The comparison is ready.\n\n')
    const cardMessage = message(2, { id: 'held-stream', activationId: 'act_work', text: 'Mail · send_email fallback', action: action() })
    await act(async () => fake.emit.message('inbox', cardMessage))
    await frame()
    expect(live()?.textContent).toBe('The comparison is ready.')
    expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
    expect(transcript().textContent).not.toContain('send_email fallback')
    // A reread/push of the same row updates it; it must not append a second review or end the chat's live reply.
    await act(async () => fake.emit.message('inbox', { ...cardMessage, action: { ...cardMessage.action!, status: 'done', at: AT } }))
    await frame()
    expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
    expect(live()?.textContent).toBe('The comparison is ready.')
    expect(transcript().querySelector('[aria-label="Action to review"] [role="status"]')?.textContent).toContain('Sent')
    await act(async () => fake.emit.message('inbox', message(3, { text: 'The comparison is ready.', activationId: 'act_c1' })))
    expect(live()).toBeNull()
    expect(transcript().textContent?.match(/The comparison is ready\./g)).toHaveLength(1)
    expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
    expect(stopped()).toBeNull()
  })

  it('keeps the card and both posted replies single across warm turns on the same home thread', async () => {
    await openWriting()
    await write('First warm reply.\n\n')
    await act(async () => fake.emit.message('inbox', message(2, { id: 'first-posted', text: 'First warm reply.', activationId: 'act_c1' })))
    fake.bots = [{ ...writer, chat: { activationId: 'act_c2' } }]
    await act(async () => { await useBotsStore.getState().refresh() })
    await add({ id: 'u2', role: 'user', content: 'What about the email?', timestamp: AT })
    await write('Second warm reply.\n\n', { id: 'r2' })
    const cardMessage = message(3, { id: 'warm-card', activationId: 'act_work', text: 'Mail · send_email fallback', action: action() })
    await act(async () => fake.emit.message('inbox', cardMessage))
    await act(async () => fake.emit.message('inbox', message(2, { id: 'first-posted', text: 'First warm reply.', activationId: 'act_c1' })))
    await frame()
    expect(live()?.textContent).toBe('Second warm reply.')
    expect(transcript().textContent?.match(/First warm reply\./g)).toHaveLength(1)
    expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
    await act(async () => fake.emit.message('inbox', message(4, { id: 'second-posted', text: 'Second warm reply.', activationId: 'act_c2' })))
    expect(live()).toBeNull()
    expect(transcript().textContent?.match(/Second warm reply\./g)).toHaveLength(1)
    expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
    expect(stopped()).toBeNull()
  })

  it('shows the turn whole words at a time before it ends, each word drawn once, then only its posted message', async () => {
    act(() => setAnimationSpeed('normal'))
    await openWriting()
    expect(transcript().querySelector('.bot-typing')).not.toBeNull()
    const bubble = transcript().querySelector('.bot-typing')?.closest('.bot-bubble')
    expect(bubble).toBeTruthy()
    // A word still being written is not shown: the dots stay until one is whole.
    await write('The')
    expect(live()).toBeNull()
    expect(transcript().querySelector('.bot-typing')).not.toBeNull()
    await write('The first drive')
    // Its first whole word at once, the rest a step at a time.
    expect(live()?.textContent).toBe('The')
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    // The same bubble takes the words: the typing row fades out over them, then stays unseen, holding the bubble's size.
    expect(live()?.closest('.bot-bubble')).toBe(bubble)
    expect(transcript().querySelector('.bot-turn-typing.is-leaving')?.getAttribute('aria-hidden')).toBe('true')
    expect(live()?.classList.contains('is-arriving')).toBe(true)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, BOT_HANDOFF_MS + 20)) })
    expect(transcript().querySelector('.bot-turn-typing.is-held')).not.toBeNull()
    expect(live()?.classList.contains('is-arriving')).toBe(false)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, FLOW_CATCH_UP_MS)) })
    expect(live()?.textContent).toBe('The first')
    const first = live()!.querySelector('.an-word')
    expect(first?.textContent).toBe('The')
    await write('The first drive is faster.\n\nThe second one is')
    // What has come shows within the flow's catch-up time.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, FLOW_CATCH_UP_MS + 200)) })
    expect(live()?.textContent).toBe('The first drive is faster.The second one')
    // Words already shown keep their element, so only the new ones fade in.
    expect(live()!.querySelector('.an-word')).toBe(first)
    // Another chat's thread is not this bot's.
    await act(async () => { for (const cb of thread.updated) cb({ threadId: 'other', message: { id: 'x', role: 'assistant', content: 'Not mine.\n\n', timestamp: AT, streaming: true } }) })
    await frame()
    expect(transcript().textContent).not.toContain('Not mine.')
    // Its message posted: the live bubble goes, and the words show once, as the message.
    await act(async () => fake.emit.message('inbox', message(2, { text: 'The first drive is faster.\n\nThe second one is cheaper.', activationId: 'act_c1' })))
    expect(live()).toBeNull()
    expect(transcript().querySelectorAll('.bot-message:not(.bot-typing)')).toHaveLength(1)
    // It is drawn in the bubble that was typing and writing it: nothing new mounts.
    expect(transcript().querySelector('.bot-message .bot-bubble')).toBe(bubble)
    expect(stopped()).toBeNull()
  })

  it('a reply whose message is posted before its first frame never shows beside it', async () => {
    await openWriting()
    // Its words and its posted message arrive within one frame.
    await act(async () => { for (const cb of thread.updated) cb({ threadId: 'home1', message: { id: 'r1', role: 'assistant', content: 'The first drive is faster.\n\n', timestamp: AT, streaming: true } }) })
    await act(async () => fake.emit.message('inbox', message(2, { text: 'The first drive is faster.', activationId: 'act_c1' })))
    await frame()
    expect(live()).toBeNull()
    expect(transcript().textContent?.match(/The first drive is faster\./g)).toHaveLength(1)
  })

  it('a late update of a reply already posted never brings its bubble back; the next reply still streams', async () => {
    await openWriting()
    await write('The first drive is faster.\n\n')
    await act(async () => fake.emit.message('inbox', message(2, { text: 'The first drive is faster.', activationId: 'act_c1' })))
    expect(live()).toBeNull()
    await write('The first drive is faster.\n\n', { streaming: false })
    expect(live()).toBeNull()
    expect(transcript().textContent?.match(/The first drive is faster\./g)).toHaveLength(1)
    // Another reply of the home thread is a new one.
    await write('One more thing.\n\n', { id: 'r2' })
    expect(live()?.textContent).toBe('One more thing.')
  })

  it('the next turn types, never showing the reply before it again when an update of that reply comes late', async () => {
    // Another computer's window gets the home thread's events over the link: the last update of the earlier reply can
    // come after the next turn started and before that turn's own message reaches the home thread.
    const before = '2026-11-07T08:59:58.000Z'
    await openWriting()
    await write('The first drive is faster.\n\n', { timestamp: before })
    await act(async () => fake.emit.message('inbox', message(2, { text: 'The first drive is faster.', activationId: 'act_c1' })))
    fake.bots = [{ ...writer, chat: { activationId: 'act_c2' } }]
    await act(async () => { await useBotsStore.getState().refresh() })
    clearBotLiveReplies()
    await write('The first drive is faster.\n\n', { timestamp: before, streaming: false })
    expect(live()).toBeNull()
    expect(transcript().querySelector('.bot-typing .bot-typing-dots')).not.toBeNull()
    expect(transcript().textContent?.match(/The first drive is faster\./g)).toHaveLength(1)
  })

  it('shows the dots alone until the bot says what it does; Mousse adds no words of its own; the bot’s words then stay', async () => {
    await openWriting()
    const status = () => transcript().querySelector('.bot-typing .bot-typing-status')
    const step = (chip: Parameters<typeof fake.emit.activity>[1], line?: string) => act(async () => fake.emit.activity('inbox', chip, 'act_c1', line))
    const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
    // Nothing of the turn yet: the dots, with no words beside them.
    expect(transcript().querySelector('.bot-typing .bot-typing-dots')).not.toBeNull()
    expect(status()).toBeNull()
    expect(transcript().querySelector('.bot-typing')?.getAttribute('aria-label')).toBe('Inbox helper is typing')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    try {
      // A call of its own with no line from the bot: still no words.
      await step({ icon: 'search', text: 'searching the web', highlight: 'ssd prices', live: true })
      await pass(DOING_HOLD_MS)
      expect(status()).toBeNull()
      // Its words stream, none whole yet: still none.
      await act(async () => { for (const cb of thread.updated) cb({ threadId: 'home1', message: { id: 'r1', role: 'assistant', content: 'The', timestamp: AT, streaming: true } }) })
      await pass(DOING_HOLD_MS)
      expect(live()).toBeNull()
      expect(status()).toBeNull()
      // A step after those words makes them the bot's own line: it shows at once, and stays after the step ends.
      await act(async () => { for (const cb of thread.added) cb({ threadId: 'home1', message: { id: 't1', role: 'assistant', kind: 'tool_call', content: '', timestamp: AT } }) })
      await step({ icon: 'web', text: 'reading a page', live: true }, 'Comparing the two drives now')
      expect(status()?.firstChild?.textContent).toBe('Comparing the two drives now')
      await step(null)
      await pass(DOING_HOLD_MS)
      expect(status()?.firstChild?.textContent).toBe('Comparing the two drives now')
    } finally {
      vi.useRealTimers()
    }
  })

  // What can come after the reply's first words, before the turn's next words or its message. None of it takes the words
  // back to the dots: they stay until the next reply of the turn takes their place, or its message does.
  const afterWords: Array<[string, () => Promise<void>]> = [
    ['a tool call', () => add({ id: 't1', role: 'assistant', kind: 'tool_call', content: '', timestamp: AT })],
    ['the status line the service makes of those words', async () => {
      await add({ id: 't1', role: 'assistant', kind: 'mcp_tool_call', content: '', timestamp: AT })
      await act(async () => fake.emit.activity('inbox', { icon: 'web', text: 'reading a page', live: true }, 'act_c1', 'It needs a change in Mousse. This PC would'))
    }],
    // The owner writes again while the reply is written: their message reaches the turn as a steer, never as a message
    // of its home thread; the runtime cuts the words mid-word, and the turn goes on with a step.
    ['the owner’s next message cutting them mid-word, then a step', async () => {
      await act(async () => fake.emit.message('inbox', message(2, { id: 'o2', author: 'owner', text: 'Worth a research thread?' })))
      await write('It needs a change in Mousse.\n\nThis PC would car', { streaming: false })
      await add({ id: 't1', role: 'assistant', kind: 'build_tool_call', content: '', timestamp: AT })
    }]
  ]
  it.each(afterWords)('once its words show, they stay through %s: never the dots again; the next reply takes their place, and its message posts whole', async (_what, after) => {
    await openWriting()
    await write('It needs a change in Mousse.\n\nThis PC would ')
    const words = live()?.textContent
    expect(words).toContain('It needs a change in Mousse.')
    await after()
    await frame()
    expect(live()?.textContent).toContain('It needs a change in Mousse.')
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    expect(transcript().querySelector('[aria-label="Inbox helper is typing"]')).toBeNull()
    // The turn's next reply takes the place of the words before it.
    await write('It is possible. I started a research thread.\n\n', { id: 'r2' })
    expect(live()?.textContent).toBe('It is possible. I started a research thread.')
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    // Its message posted: it shows whole, once, and the words before it are gone.
    await act(async () => fake.emit.message('inbox', message(3, { text: 'It is possible. I started a research thread, and I will tell you what it finds.', activationId: 'act_c1' })))
    expect(live()).toBeNull()
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    expect(transcript().textContent).toContain('It is possible. I started a research thread, and I will tell you what it finds.')
    expect(transcript().textContent).not.toContain('It needs a change in Mousse.')
    expect(stopped()).toBeNull()
  })

  it('a reply to another bot keeps its words through a step too', async () => {
    await openWriting({ ...writer, chat: { activationId: 'act_notice', fromBot: true, threadId: 'notices1' } })
    await writeBotMessageReply('Asking the other bot first.\n\n')
    await act(async () => fake.emit.reply({ botId: 'inbox', botMessageActivationId: 'act_notice', messageId: 'notice-step', role: 'assistant', kind: 'tool_call', text: '', added: true, timestamp: AT }))
    await frame()
    expect(live()?.textContent).toBe('Asking the other bot first.')
    expect(transcript().querySelector('.bot-typing')).toBeNull()
  })

  // The turn's next message after a step, as it is written. Only the silent marker, whole, says the turn ends with
  // nothing to post; its first characters, an empty message and a reply that starts with "[" never take the words away.
  const before = '2026-11-07T08:59:58.000Z'
  const afterStep: Array<[string, Array<{ content: string; timestamp?: string }>, string | null]> = [
    ['the silent marker, whole', [{ content: '[' }, { content: '[SIL' }, { content: '[SILENT]' }], null],
    ['the silent marker on its own line after a few words', [{ content: 'Nothing to add.\n\n[SILENT]' }], null],
    ['the first characters of the marker', [{ content: '[SIL' }], 'Let me check the prices.'],
    ['an empty message', [{ content: '' }], 'Let me check the prices.'],
    ['a reply that starts with "["', [{ content: '[' }, { content: '[Docs](https://example.com/docs) have the prices.\n\n' }], 'Docs have the prices.'],
    ['a late update of an earlier turn’s silent marker', [{ content: '[SILENT]', timestamp: before }], 'Let me check the prices.']
  ]
  it.each(afterStep)('after a step, words already shown go only when the turn’s next message is the silent marker: %s', async (_what, next, shown) => {
    await openWriting()
    await write('Let me check the prices.\n\n')
    await add({ id: 't1', role: 'assistant', kind: 'tool_call', content: '', timestamp: AT })
    for (const update of next) await write(update.content, { id: 'r2', timestamp: update.timestamp ?? AT })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)) })
    if (shown === null) expect(live()).toBeNull()
    else expect(live()?.textContent).toBe(shown)
  })

  it.each([
    ['the silent marker, whole', '[SILENT]', null],
    ['the first characters of the marker', '[SIL', 'Asking the other bot first.']
  ])('a reply to another bot: after a step, its words go only when its next message is %s', async (_what, content, shown) => {
    await openWriting({ ...writer, chat: { activationId: 'act_notice', fromBot: true, threadId: 'notices1' } })
    await writeBotMessageReply('Asking the other bot first.\n\n')
    await act(async () => fake.emit.reply({ botId: 'inbox', botMessageActivationId: 'act_notice', messageId: 'notice-step', role: 'assistant', kind: 'tool_call', text: '', added: true, timestamp: AT }))
    await act(async () => fake.emit.reply({ botId: 'inbox', botMessageActivationId: 'act_notice', messageId: 'notice-silent', role: 'assistant', text: content, added: true, timestamp: AT }))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)) })
    if (shown === null) expect(live()).toBeNull()
    else expect(live()?.textContent).toBe(shown)
  })

  it('as the next reply of the turn begins, the words before it stay until its first whole word: no dots between', async () => {
    act(() => setAnimationSpeed('normal'))
    await openWriting()
    await write('Checking what is on the machine.\n\n')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, FLOW_CATCH_UP_MS + 200)) })
    expect(live()?.textContent).toBe('Checking what is on the machine.')
    await add({ id: 't1', role: 'assistant', kind: 'tool_call', content: '', timestamp: AT })
    // Its first word is not whole yet.
    await write('LibreOffice', { id: 'r2' })
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    expect(live()?.textContent).toBe('Checking what is on the machine.')
    await write('LibreOffice is here.\n\n', { id: 'r2' })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, FLOW_CATCH_UP_MS + 200)) })
    expect(live()?.textContent).toBe('LibreOffice is here.')
    expect(transcript().querySelector('.bot-typing')).toBeNull()
  })

  it('never shows an applet’s source or the runtime’s placeholder, and draws nothing for words that finish no block', async () => {
    await openWriting()
    await write('Here it is.\n\n```mousse-applet\n{"schemaVersion":1,\n')
    expect(live()?.textContent).toBe('Here it is.')
    markdown.renders = 0
    await write('Here it is.\n\n```mousse-applet\n{"schemaVersion":1,"title":"Budget",\n')
    expect(markdown.renders).toBe(0)
    await act(async () => { for (const cb of thread.updated) cb({ threadId: 'home1', message: { id: 'r2', role: 'assistant', content: 'No response requested.\n\n', timestamp: AT, streaming: true } }) })
    await frame()
    expect(transcript().textContent).not.toContain('No response requested')
  })

  /** The chat's turn ends (the service's summary no longer names it), and its settle wait passes. */
  async function endTurn(before: () => void = () => {}) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => before())
      fake.bots = [{ ...writer, state: 'idle', stateText: '', chat: undefined }]
      await act(async () => { await useBotsStore.getState().refresh() })
      expect(stopped()).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(SETTLE_MS + 50) })
    } finally {
      vi.useRealTimers()
    }
  }

  it('a quiet turn’s silent marker never shows, and a turn that ends with no message leaves nothing behind', async () => {
    await openWriting()
    await write('[SIL')
    await write('[SILENT]')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)) })
    expect(live()).toBeNull()
    expect(transcript().textContent).not.toContain('SIL')
    // Beside a few words, wherever it stands, it is silent too.
    await write('Killed. [SILENT]')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)) })
    expect(live()).toBeNull()
    expect(transcript().textContent).not.toContain('Killed')
    // Words it showed, then a turn that ends with nothing posted and no Stop or failure: no "Stopped" reply.
    await write('Checked the build.\n\n')
    expect(live()?.textContent).toBe('Checked the build.')
    await endTurn()
    expect(live()).toBeNull()
    expect(stopped()).toBeNull()
  })

  it('never shows the name question a bot marks for its chat, nor its marker as it is written, from a service that sends them', async () => {
    await openWriting()
    const whole = 'Hi, I\'m Ada.\n\n**[[ask-name]] What would you like me to call you?**'
    for (let at = 1; at <= whole.length; at += 1) {
      await write(whole.slice(0, at))
      expect(transcript().textContent).not.toMatch(/\[|ask-|call you/i)
    }
    expect(live()?.textContent).toBe('Hi, I\'m Ada.')
  })

  it('a turn that fails before its message keeps its words marked Stopped beside the error', async () => {
    await openWriting()
    await write('The first drive is faster.\n\n')
    await endTurn(() => fake.emit.message('inbox', message(2, { kind: 'error', text: '', error: { text: 'Claude stopped answering.' }, activationId: 'act_c1' })))
    expect(live()).toBeNull()
    expect(stopped()?.querySelector('.bot-markdown')?.textContent).toBe('The first drive is faster.')
    expect(stopped()?.querySelector('.bot-cut-mark')?.textContent).toBe('Stopped')
    expect(transcript().textContent).toContain('Claude stopped answering.')
  })

  it('a turn the owner stops before its message leaves its words muted and marked Stopped, never as a sent message', async () => {
    await openWriting()
    await write('The first drive is faster.\n\nThe second')
    await act(async () => { await useBotsStore.getState().stop('inbox') })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fake.bots = [{ ...writer, state: 'idle', stateText: '', chat: undefined }]
      await act(async () => { await useBotsStore.getState().refresh() })
      // It waits a moment for its message first.
      expect(live()).not.toBeNull()
      expect(stopped()).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(SETTLE_MS + 50) })
    } finally {
      vi.useRealTimers()
    }
    expect(live()).toBeNull()
    // All it had written, the sentence it was in the middle of too, as a thread keeps a stopped reply.
    expect(stopped()?.querySelector('.bot-markdown')?.textContent).toBe('The first drive is faster.The second')
    expect(stopped()?.querySelector('.bot-cut-mark')?.textContent).toBe('Stopped')
    // Not a message: nothing to reply to, react to or quote.
    expect(stopped()?.querySelector('button')).toBeNull()
    expect(stopped()?.hasAttribute('data-message-id')).toBe(false)
    // A message of that turn that still comes takes its place.
    await act(async () => fake.emit.message('inbox', message(2, { at: new Date(Date.now() + 1000).toISOString(), text: 'Late reply.', activationId: 'act_c1' })))
    expect(stopped()).toBeNull()
  })

  describe('a chat turn beside work the owner asked for', () => {
    const lagging = { id: 'act_w1', title: 'Find why the PC is lagging', status: 'running' as const, startedAt: AT, forOwner: true as const }
    const bubbles = () => [...transcript().querySelectorAll<HTMLElement>('article.bot-turn')]
    const typing = () => transcript().querySelector('[role="status"][aria-label="Inbox helper is typing"]')
    const working = () => transcript().querySelector('[role="status"][aria-label="Inbox helper: Working on Find why the PC is lagging"]')

    it('shows the work’s bubble alone while the turn finishes; its reply, once written, sits above the work', async () => {
      await openWriting({ ...writer, work: [{ ...lagging, from: 'act_c1' }] })
      expect(working()).not.toBeNull()
      expect(typing()).toBeNull()
      expect(bubbles()).toHaveLength(1)
      // The turn writes its reply: its words show above the work's bubble.
      await write('I’m checking now. I’ll give you the full breakdown.\n\n')
      expect(bubbles()).toHaveLength(2)
      expect(bubbles()[0]!.textContent).toContain('I’m checking now.')
      expect(bubbles()[1]!.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Inbox helper: Working on Find why the PC is lagging')
      expect(typing()).toBeNull()
      // Its message posted and the turn ended: the reply, then the work's bubble.
      await act(async () => fake.emit.message('inbox', message(2, { text: 'I’m checking now. I’ll give you the full breakdown.', activationId: 'act_c1' })))
      fake.bots = [{ ...writer, chat: undefined, work: [{ ...lagging, from: 'act_c1' }] }]
      await act(async () => { await useBotsStore.getState().refresh() })
      expect(live()).toBeNull()
      expect(bubbles()).toHaveLength(1)
      expect(working()).not.toBeNull()
    })

    // The owner's next message while earlier work runs: a new turn answers it beside the work. The work's bubble, with
    // what it does now, stays the one sign of work; the new turn's reply shows once written.
    it.each([
      ['an earlier turn of the owner’s', { from: 'act_c0' }],
      ['a turn the service does not name', {}]
    ])('a new turn beside work that %s started shows no typing of its own: the work’s bubble, with its line, is the one sign', async (_what, from) => {
      await openWriting({ ...writer, work: [{ ...lagging, ...from }] })
      await act(async () => fake.emit.activity('inbox', null, 'act_w1', 'Plenty of room; restore the original spacing.'))
      expect(typing()).toBeNull()
      expect(bubbles()).toHaveLength(1)
      expect(bubbles()[0]!.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Inbox helper: Plenty of room; restore the original spacing.')
      // The new turn's own status does not bring a second bubble back.
      await act(async () => fake.emit.activity('inbox', null, 'act_c1', 'Taking the PDM line out'))
      expect(bubbles()).toHaveLength(1)
      // Its reply's words show once written, above the work's bubble.
      await write('I’m taking the PDM mic interface out of both PDFs.\n\n')
      expect(bubbles()).toHaveLength(2)
      expect(bubbles()[0]!.textContent).toContain('I’m taking the PDM mic interface out')
      expect(typing()).toBeNull()
    })

    it('types again once the work’s bubble is gone', async () => {
      await openWriting({ ...writer, work: [{ ...lagging, from: 'act_c0' }] })
      expect(typing()).toBeNull()
      // Its report posted and the work left the list: the turn still running shows its own typing.
      await act(async () => fake.emit.message('inbox', message(2, { kind: 'run_report', activationId: 'act_w1', text: 'Nothing wrong with the PC.' })))
      fake.bots = [writer]
      await act(async () => { await useBotsStore.getState().refresh() })
      await settle()
      expect(typing()).not.toBeNull()
      expect(bubbles()).toHaveLength(1)
    })
  })
})

describe('what renders again', () => {
  it('leaves the messages alone for a poll that changed nothing, a live chip, the bot starting work and the chats list', async () => {
    fake.chats.inbox = [message(1, { author: 'owner', text: 'Find me a PSU.' }), message(2, { text: 'Here are three.' }), message(3, { text: 'And a fourth.' })]
    await open()
    markdown.renders = 0
    await act(async () => { await useBotsStore.getState().refresh() })
    await act(async () => fake.emit.activity('inbox', { icon: 'web', text: 'reading a page', highlight: 'example.com' }))
    fake.bots = [{ ...inbox, state: 'working', stateText: 'Working…' }]
    await act(async () => { await useBotsStore.getState().refresh() })
    await act(async () => useChatsStore.setState({ snapshot: { ...useChatsStore.getState().snapshot } }))
    expect(markdown.renders).toBe(0)
    expect(transcript().querySelector('.bot-typing')).not.toBeNull()
    // A new message renders itself only (the one above may lose its time to it, but not draw its words again).
    await act(async () => fake.emit.message('inbox', message(4, { text: 'Done.' })))
    expect(markdown.renders).toBe(1)
  })
})

describe('the composer', () => {
  it('is the thread composer with emoji, attach, dictation and voice chat or send, and no model, context, permission, thread commands or skills', async () => {
    await open()
    const form = composer()
    expect(form.querySelectorAll('textarea')).toHaveLength(1)
    expect(box().placeholder).toBe('Message Inbox helper')
    expect([...form.querySelectorAll('input')].map((element) => element.type)).toEqual(['file'])
    // Empty, the send slot offers voice chat with the bot (pill plan 6.4).
    expect([...form.querySelectorAll('button')].map((element) => element.getAttribute('aria-label'))).toEqual(['Emoji', 'Attach files', 'Dictate', 'Voice chat'])
    expect(form.querySelector('.composer-run-controls, .composer-model-btn, .composer-context-anchor, .composer-permission-chip')).toBeNull()
    // A thread's `/` commands and `@` skills open no list; `/` opens the bot's own commands (below).
    for (const text of ['/skills', '/compact', '@']) {
      await type(box(), text)
      expect(host.querySelector('#composer-command-suggestions')).toBeNull()
    }
  })

  it('voice chat sends what was said through the chat, and the face in the header listens, thinks and speaks with it', async () => {
    await open()
    const face = () => host.querySelector('.bot-header-about .bot-face')!
    expect(face().getAttribute('data-state')).toBe('idle')
    await click(button('Voice chat'))
    // The voice session starts asynchronously; wait for it rather than for a fixed number of ticks.
    await vi.waitFor(() => expect(face().getAttribute('data-state')).toBe('listening'))
    await act(async () => { await voice.options!.target.send('which emails need a reply?') })
    expect(vi.mocked(fake.client.send).mock.calls.map((call) => call[1])).toEqual(['which emails need a reply?'])
    expect(box().value).toBe('')
    await act(async () => voice.options!.onChange({ state: 'speaking', partial: '', levels: null }))
    expect(face().getAttribute('data-state')).toBe('speaking')
    await click(button('End voice chat'))
    expect(face().getAttribute('data-state')).toBe('idle')
    expect(button('Voice chat')).toBeTruthy()
  })

  describe('/ commands', () => {
    const list = () => host.querySelector('#composer-command-suggestions')
    const rows = () => [...(list()?.querySelectorAll('[role="option"]') ?? [])].map((row) => row.textContent)
    const notes = () => [...transcript().querySelectorAll('.bot-system-line.is-note')].map((line) => line.textContent)
    const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]')

    it('a slash opens the commands, each with what it does; typing narrows them, arrows move, Escape closes', async () => {
      await open()
      await type(box(), '/')
      expect(rows()).toContain('/clearWipe the chat')
      expect(rows()).toHaveLength(11)
      await type(box(), '/st')
      expect(rows()).toEqual(['/stopStop all running work', '/statusShow work, threads and schedules'])
      expect(list()!.querySelector('[aria-selected="true"]')?.textContent).toContain('/stop')
      await press('ArrowDown')
      expect(list()!.querySelector('[aria-selected="true"]')?.textContent).toContain('/status')
      // Tab fills the command in; it does not run it.
      await press('Tab')
      expect(box().value).toBe('/status')
      expect(fake.calls.some(([name]) => name === 'get')).toBe(false)
      await press('Escape')
      expect(list()).toBeNull()
    })

    it('runs /clear in Mousse: the bot is sent nothing, the chat empties and a line says so', async () => {
      fake.chats.inbox = [message(1, { author: 'owner', text: 'Hi' }), message(2, { text: 'Hello!' })]
      await open()
      await settle()
      await type(box(), '/cl')
      // Enter on a command not typed in full fills it in; a second Enter runs it.
      await press('Enter')
      expect(box().value).toBe('/clear')
      await press('Enter')
      await settle()
      expect(fake.client.send).not.toHaveBeenCalled()
      expect(fake.client.clearChat).toHaveBeenCalledWith('inbox')
      expect(transcript().querySelectorAll('.bot-you, .bot-message')).toHaveLength(0)
      expect(notes()).toEqual(['Chat cleared.'])
      expect(box().value).toBe('')
    })

    it('a /word that is no command, and a path at the start of a message, go to the bot as written with no error', async () => {
      await open()
      await type(box(), '/xyz please')
      await press('Enter')
      await settle()
      expect(transcript().querySelector('.bot-system-line.is-error')).toBeNull()
      await type(box(), '/Users/me/notes.txt is broken')
      await press('Enter')
      await settle()
      expect(vi.mocked(fake.client.send).mock.calls.map((call) => call[1])).toEqual(['/xyz please', '/Users/me/notes.txt is broken'])
    })

    it('/stop stops the chat turn, every piece of work and every background command', async () => {
      await open(summary('inbox', { name: 'Inbox helper', state: 'working', chat: { activationId: 'c1' }, work: [{ id: 'w1', title: 'Search', status: 'running', startedAt: AT }], watchers: [{ id: 'x1', title: 'Watch', command: 'tail', startedAt: AT, until: AT }] }))
      await type(box(), '/stop')
      await press('Enter')
      await settle()
      expect(fake.client.stop).toHaveBeenCalledWith('inbox')
      expect(vi.mocked(fake.client.stopWork).mock.calls.map((call) => call[1]).sort()).toEqual(['w1', 'x1'])
      expect(fake.client.send).not.toHaveBeenCalled()
      expect(notes()).toEqual(['Stopped 3 things.'])
    })

    it('/status shows the work and the schedules from the app, /pause and /resume switch the schedules', async () => {
      fake.details.inbox = { summary: inbox, permissions: [], runs: [{ id: 's1', label: 'every weekday · 09:00', kind: 'schedule' }] }
      await open()
      await type(box(), '/status')
      await press('Enter')
      await settle()
      expect(notes()).toEqual(['Work: none\nSchedules: every weekday · 09:00'])
      await type(box(), '/pause')
      await press('Enter')
      await settle()
      expect(fake.client.pause).toHaveBeenCalledWith('inbox')
      await type(box(), '/resume')
      await press('Enter')
      await settle()
      expect(fake.client.resume).toHaveBeenCalledWith('inbox')
      expect(notes().slice(1)).toEqual(['Paused: schedules and wake-ups are off.', 'Resumed.'])
      expect(fake.client.send).not.toHaveBeenCalled()
    })

    it.each([
      ['/forget', 'Wipe memory', ['inbox', undefined], 'Memory wiped: 0 entries.'],
      ['/forget history', 'Wipe history', ['inbox', 'saved'], 'Chat history and run notes wiped; memory kept.']
    ])('%s asks first: Cancel leaves everything, the confirm wipes', async (command, action, args, line) => {
      await open()
      await type(box(), command)
      await press('Enter')
      await settle()
      expect(dialog()).not.toBeNull()
      if (command.startsWith('/forget')) expect(dialog()!.textContent).toContain('what automations do without asking')
      await click(button('Cancel', dialog()!))
      expect(dialog()).toBeNull()
      expect(fake.client.wipeMemory).not.toHaveBeenCalled()
      await type(box(), command)
      await press('Enter')
      await settle()
      await click(button(action, dialog()!))
      await settle()
      expect(fake.client.wipeMemory).toHaveBeenCalledWith(...args)
      expect(notes()).toEqual([line])
      expect(fake.client.send).not.toHaveBeenCalled()
    })

    it('/reset asks first, then starts the bot fresh', async () => {
      await open()
      await type(box(), '/reset')
      await press('Enter')
      await settle()
      await click(button('Reset', dialog()!))
      await settle()
      expect(fake.client.reset).toHaveBeenCalledWith('inbox')
      expect(notes()).toEqual(['Fresh start: chat, memory, schedules and reminders wiped.'])
    })

    it('/model offers the slots, then the models; a custom slot takes everything after the model as its description', async () => {
      const providers = [{ id: 'codex' as const, instanceId: 'openai-codex', label: 'Codex', models: [{ id: 'gpt-6.1-sol', label: 'GPT 6.1 Sol' }] }]
      vi.mocked(fake.client.model).mockImplementation(async () => ({ model: null, models: [], computer: 'this_computer', computers: [], providers, slots: { talk: null, light: null, medium: null, hard: null }, custom: [] }))
      await open()
      await type(box(), '/model ')
      await settle()
      expect(rows().map((row) => row?.split(/[A-Z]/)[0])).toEqual(['talk', 'work', 'light', 'medium', 'hard', 'images'])
      await type(box(), '/model iosdev ')
      expect(rows()).toEqual(['openai-codex:gpt-6.1-solGPT 6.1 Sol · Codex'])
      await press('Enter')
      expect(box().value).toBe('/model iosdev openai-codex:gpt-6.1-sol ')
      await type(box(), `${box().value}iOS apps, Swift, Xcode`)
      await press('Enter')
      await settle()
      expect(fake.client.setCustomSlot).toHaveBeenCalledWith('inbox', 'iosdev', { instanceId: 'openai-codex', model: 'gpt-6.1-sol' }, 'iOS apps, Swift, Xcode')
      expect(notes()).toEqual(['iosdev now runs on GPT 6.1 Sol · Codex.'])
      expect(fake.client.send).not.toHaveBeenCalled()
    })
  })

  it('Emoji opens a small grid; a pick goes in at the caret and the grid closes', async () => {
    await open()
    await type(box(), 'sounds good')
    box().setSelectionRange(6, 6)
    await click(button('Emoji'))
    const grid = host.querySelector('.bot-emoji-grid')!
    await click(button('👍', grid))
    expect(box().value).toBe('sounds👍 good')
    expect(host.querySelector('.bot-emoji-grid')).toBeNull()
  })

  it('sends the words with Enter, shows them at once and empties the box', async () => {
    await open()
    let release!: () => void
    vi.mocked(fake.client.send).mockImplementationOnce((botId, text) => new Promise((resolve) => {
      release = () => resolve(message(9, { id: 'sent', author: 'owner', text }))
    }))
    await type(box(), 'Do this every weekday at 9.')
    await press('Enter')
    expect(transcript().querySelector('.bot-you.is-pending')?.textContent).toContain('Do this every weekday at 9.')
    expect(box().value).toBe('')
    await act(async () => release())
    expect(transcript().querySelector('.is-pending')).toBeNull()
    expect(transcript().querySelectorAll('.bot-you')).toHaveLength(1)
    // Up in the empty box brings the message back, as in a thread.
    await press('ArrowUp')
    expect(box().value).toBe('Do this every weekday at 9.')
  })

  it('text selected in a bot message gets the thread’s bar: Read aloud reads it, Reply puts it in the box at the caret and the bot gets it as a quote', async () => {
    const { SelectionReplyButton } = await import('../../src/renderer/components/SelectionReplyButton')
    const { useReadAloudStore } = await import('../../src/renderer/readAloud/readAloudStore')
    fake.chats.inbox = [message(1, { id: 'b1', text: 'Your flight leaves at 9:40 from gate 12.' })]
    // The bar is mounted once for the whole app, outside the chat (App.tsx).
    const barHost = document.body.appendChild(document.createElement('div'))
    const barRoot = createRoot(barHost)
    await act(async () => barRoot.render(createElement(SelectionReplyButton)))
    // jsdom has no layout: the selection is given a place on screen.
    const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
    Range.prototype.getClientRects = () => [{ top: 10, bottom: 30, left: 10, right: 80 }] as unknown as DOMRectList
    try {
      await open()
      transcript().getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 0, right: 500 }) as DOMRect
      await type(box(), 'Which gate? ')
      // Selects "gate 12" in the bot's message, as a drag would, and lets the bar find it.
      const frame = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))) })
      // The box takes the focus a frame after an edit, which would end a selection made before it.
      await frame()
      const walker = document.createTreeWalker(transcript().querySelector('.bot-bubble')!, NodeFilter.SHOW_TEXT)
      let textNode = walker.nextNode()
      while (textNode && !textNode.textContent!.includes('gate 12')) textNode = walker.nextNode()
      const at = textNode!.textContent!.indexOf('gate 12')
      const range = document.createRange()
      range.setStart(textNode!, at)
      range.setEnd(textNode!, at + 'gate 12'.length)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      await frame()
      const bar = document.querySelector('[role="toolbar"][aria-label="Selected text actions"]')
      expect(bar).not.toBeNull()
      // Read aloud keeps the selection: with no voice chosen yet, it asks for one, then reads the selected words, as
      // this bot's reading and no thread's.
      await click(button('Read aloud', bar!))
      expect(useReadAloudStore.getState().pending).toMatchObject({ text: 'gate 12', botId: 'inbox', threadId: null })
      await click(button('Reply to the selected text', bar!))
      expect(box().value).toMatch(/^Which gate\? \u2068\u2003\u00a0“gate\u00a012”\u2069 $/)
      await press('Enter')
      expect(vi.mocked(fake.client.send).mock.calls.at(-1)?.[1]).toBe('Which gate?\n\n> gate 12')
    } finally {
      if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
      else delete (Range.prototype as { getClientRects?: unknown }).getClientRects
      useReadAloudStore.setState({ pickerOpen: false, pending: null })
      act(() => barRoot.unmount())
      barHost.remove()
    }
  })

  it('two identical messages on their way are two bubbles, and each confirmation clears only its own', async () => {
    await open()
    const releases: Array<() => void> = []
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => new Promise((resolve) => {
      releases.push(() => resolve(message(releases.length + 9, { id: `sent:${clientRequestId}`, author: 'owner', text, clientRequestId })))
    }))
    for (let n = 0; n < 2; n += 1) {
      await type(box(), 'ok')
      await press('Enter')
    }
    const ids = vi.mocked(fake.client.send).mock.calls.map((call) => call[2])
    expect(new Set(ids).size).toBe(2)
    expect(transcript().querySelectorAll('.bot-you.is-pending')).toHaveLength(2)
    // The second message's confirmation comes first (an event can beat the first send's answer).
    await act(async () => fake.emit.message('inbox', message(20, { id: 'sent-2', author: 'owner', text: 'ok', clientRequestId: ids[1] as string })))
    expect([...transcript().querySelectorAll('.bot-you.is-pending')].map((bubble) => bubble.getAttribute('data-message-id'))).toEqual([`pending:${ids[0]}`])
    await act(async () => releases[0]!())
    await settle()
    expect(transcript().querySelector('.is-pending')).toBeNull()
    expect(transcript().querySelectorAll('.bot-you')).toHaveLength(2)
  })

  it('puts the words back when sending fails, and says why above the composer', async () => {
    await open()
    vi.mocked(fake.client.send).mockRejectedValueOnce(new Error('The bot is not there'))
    await type(box(), 'Hello')
    await click(button('Send message'))
    await settle()
    expect(box().value).toBe('Hello')
    expect(composerError()?.textContent).toBe('The bot is not there')
    expect(transcript().querySelector('.bot-you')).toBeNull()
    await click(button('Dismiss'))
    expect(composerError()).toBeNull()
  })

  it('sends picked, dropped and pasted files with the message, and shows the copies the bot got', async () => {
    await open()
    const picked = new File(['Invoice total: 120 EUR'], 'march.pdf', { type: 'application/pdf' })
    const dropped = new File(['a,b\n1,2'], 'sheet.csv', { type: 'text/csv' })
    const pasted = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })
    const input = composer().querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(input, 'files', { value: [picked], configurable: true })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await fire(composer(), 'drop', 'dataTransfer', { types: ['Files'], files: [dropped], getData: () => '' })
    await fire(box(), 'paste', 'clipboardData', { items: [{ kind: 'file', type: 'image/png', getAsFile: () => pasted }], files: [] })
    expect(composer().querySelector('.composer-attachments')?.textContent).toContain('march.pdf')
    expect(composer().querySelector('.composer-attachments')?.textContent).toContain('sheet.csv')
    expect(button('Send message')?.disabled).toBe(false)
    await click(button('Send message'))
    await settle()
    // Each file goes by its path: a picked or dropped one's own, a temporary copy of a pasted one.
    const send = fake.calls.find(([name]) => name === 'send')!
    expect(send[4]).toEqual([
      { name: 'march.pdf', path: '/home/me/Desktop/march.pdf' },
      { name: 'sheet.csv', path: '/home/me/Desktop/sheet.csv' },
      { name: 'image-1.png', path: '/tmp/mousse-bot-attachments/1/image-1.png' }
    ])
    expect(vi.mocked(fake.events.attachmentPath!).mock.calls.map(([file]) => file)).toEqual([picked, dropped, expect.objectContaining({ type: 'image/png' })])
    expect(composer().querySelector('.composer-attachments')).toBeNull()
    const sent = transcript().querySelector('.bot-you')!
    // The PDF as its card, the sheet as its chip.
    expect([...sent.querySelectorAll('.bot-file-pdf-open')].map((card) => card.getAttribute('title'))).toEqual(['/home/me/.mousse/bots/files/inbox/attachments/2026-11-08/march.pdf'])
    expect([...sent.querySelectorAll('.bot-file-pill')].map((pill) => pill.getAttribute('title'))).toEqual(['/home/me/.mousse/bots/files/inbox/attachments/2026-11-08/sheet.csv'])
    // The pasted screenshot shows as a picture, named on hover.
    expect([...sent.querySelectorAll('.bot-images .bot-image')].map((tile) => tile.getAttribute('title'))).toEqual(['image-1.png'])
  })

  it('a photo copied as an image is sent as its own JPEG, byte for byte, not the PNG the window made of it', async () => {
    // The photo's bytes: a JPEG the clipboard names as its file beside the bitmap.
    const jpeg = new Uint8Array(4096)
    jpeg.set([0xff, 0xd8, 0xff, 0xe0])
    for (let index = 4; index < jpeg.length - 2; index += 1) jpeg[index] = (index * 31) & 0xff
    jpeg.set([0xff, 0xd9], jpeg.length - 2)
    const originalImage = vi.fn(async () => ({ name: 'IMG_2041.jpg', type: 'image/jpeg', data: jpeg }))
    installPreload(fake, { app: { setViewedBot }, clipboard: { originalImage } })
    await open()
    // What the window's paste hands over: the bitmap, as a PNG it encoded, named `image.png`.
    const bitmap = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])], 'image.png', { type: 'image/png' })
    await fire(box(), 'paste', 'clipboardData', { items: [{ kind: 'file', type: 'image/png', getAsFile: () => bitmap }], files: [] })
    await settle()
    expect(originalImage).toHaveBeenCalledTimes(1)
    await click(button('Send message'))
    await settle()
    const send = fake.calls.find(([name]) => name === 'send')!
    expect(send[4]).toEqual([{ name: 'IMG_2041.jpg', path: '/home/me/Desktop/IMG_2041.jpg' }])
    // The bytes the app stages for the bot are the photo's own.
    const [staged] = vi.mocked(fake.events.attachmentPath!).mock.calls.map(([file]) => file as File)
    expect(staged).toMatchObject({ name: 'IMG_2041.jpg', type: 'image/jpeg' })
    const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
    expect(sha256(new Uint8Array(await staged!.arrayBuffer()))).toBe(sha256(jpeg))
  })

  it('waits to send while a pasted picture is still being read, so it goes with its message', async () => {
    let answer: (value: null) => void = () => {}
    const originalImage = vi.fn(() => new Promise<null>((resolve) => { answer = resolve }))
    installPreload(fake, { app: { setViewedBot }, clipboard: { originalImage } })
    await open()
    await type(box(), 'look')
    const bitmap = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })
    await fire(box(), 'paste', 'clipboardData', { items: [{ kind: 'file', type: 'image/png', getAsFile: () => bitmap }], files: [] })
    expect(button('Send message')?.disabled).toBe(true)
    await act(async () => { answer(null) })
    await settle()
    expect(button('Send message')?.disabled).toBe(false)
    await click(button('Send message'))
    await settle()
    const send = fake.calls.find(([name]) => name === 'send')!
    expect(send[4]).toEqual([{ name: 'image-1.png', path: '/tmp/mousse-bot-attachments/1/image-1.png' }])
  })

  it('a picture the clipboard holds only as a bitmap is still sent as its PNG', async () => {
    installPreload(fake, { app: { setViewedBot }, clipboard: { originalImage: vi.fn(async () => null) } })
    await open()
    const bitmap = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })
    await fire(box(), 'paste', 'clipboardData', { items: [{ kind: 'file', type: 'image/png', getAsFile: () => bitmap }], files: [] })
    await settle()
    await click(button('Send message'))
    await settle()
    const send = fake.calls.find(([name]) => name === 'send')!
    expect(send[4]).toEqual([{ name: 'image-1.png', path: '/tmp/mousse-bot-attachments/1/image-1.png' }])
  })

  it('a picture pasted among words is sent as its bracket and shows as its chip in the sent bubble, never as the composer token', async () => {
    await open()
    await type(box(), 'bug  lol why')
    box().setSelectionRange(4, 4)
    const pasted = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })
    await fire(box(), 'paste', 'clipboardData', { items: [{ kind: 'file', type: 'image/png', getAsFile: () => pasted }], files: [] })
    expect(box().value).toContain('⁨')
    await click(button('Send message'))
    await settle()
    const send = fake.calls.find(([name]) => name === 'send')!
    expect(send[2]).toBe('bug [image: image-1.png] lol why')
    const bubble = transcript().querySelector('.bot-you-bubble')!
    expect(button('Open image-1.png', bubble)).toBeTruthy()
    expect(bubble.textContent).not.toMatch(/[⁨⁩⁠]|\[image/)
  })

  it('a message saved with the composer token shows the token as its file’s chip; a bracket naming no file of it stays text', async () => {
    fake.chats[inbox.id] = [
      message(1, { id: 'o1', author: 'owner', text: 'bug ⁨ ⁠ image-1.png⁩ lol', attachments: [{ name: 'image-1.png', path: '/home/me/.mousse/bots/files/inbox/attachments/image-1.png' }] }),
      message(2, { id: 'o2', author: 'owner', text: 'see [file: other.txt]' })
    ]
    await open()
    const old = transcript().querySelector('article[data-message-id="o1"] .bot-you-bubble')!
    expect(button('Open image-1.png', old)).toBeTruthy()
    expect(old.textContent).not.toMatch(/[⁨⁩⁠]/)
    expect(transcript().querySelector('article[data-message-id="o2"] .bot-you-bubble')!.textContent).toContain('[file: other.txt]')
  })

  it('sends a long text paste as a text file, which the composer names by its lines', async () => {
    await open()
    const log = Array.from({ length: 900 }, (_, i) => `line ${i} `.padEnd(60, '.')).join('\n')
    await fire(box(), 'paste', 'clipboardData', { items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }], files: [], getData: () => log })
    expect(box().value).toBe('')
    expect(composer().querySelector('.composer-attachments')?.textContent).toContain('Pasted text, 900 lines')
    await click(button('Send message'))
    await settle()
    const send = fake.calls.find(([name]) => name === 'send')!
    expect(send[4]).toEqual([{ name: expect.stringMatching(/^pasted-text-\d+\.txt$/), path: expect.stringMatching(/pasted-text-\d+\.txt$/) }])
    const [file] = vi.mocked(fake.events.attachmentPath!).mock.calls.at(-1)!
    expect(await file.text()).toBe(log)
  })

  it('a pasted thread reference shows as its chip and is sent as its link where it was written; a private thread is refused, a subagent is not', async () => {
    const pasted: Event[] = []
    const pasteText = async (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }], files: [], getData: () => text } })
      pasted.push(event)
      await act(async () => { box().dispatchEvent(event) })
    }
    const pills = () => [...composer().querySelectorAll('.composer-reference-pill')].map((pill) => pill.textContent?.trim())
    const at = AT
    useAppStore.setState({ threads: [
      { id: 'thread-b', name: 'Design notes', createdAt: at, updatedAt: at, startedAt: at, order: 0 },
      { id: 'thread-p', name: 'Secret plans', localOnly: true, createdAt: at, updatedAt: at, startedAt: at, order: 1 },
      { id: 'thread-s', name: 'Reviewer', lineage: { relationship: 'subagent', parentThreadId: 'thread-b', rootThreadId: 'thread-b' }, createdAt: at, updatedAt: at, startedAt: at, order: 2 }
    ] as never })
    await open()
    await pasteText('see mousse://thread/thread-p')
    await settle()
    expect(pasted.at(-1)!.defaultPrevented).toBe(true)
    expect(composerError()?.textContent).toContain('“Secret plans” is private')
    expect(box().value).toBe('')

    // A subagent is read through the thread that started it, as far as the bot reaches that one. Each shows as its
    // thread's chip in the line, and goes as its link.
    await pasteText('mousse://thread/thread-b mousse://thread/thread-s')
    await settle()
    expect(pasted.at(-1)!.defaultPrevented).toBe(true)
    expect(pills()).toEqual([])
    expect(composer().querySelectorAll('.composer-thread-chip')).toHaveLength(2)
    await click(button('Send message'))
    await settle()
    expect(fake.calls.filter(([name]) => name === 'send').at(-1)?.[2]).toBe('mousse://thread/thread-b mousse://thread/thread-s')
  })

  it('# lists the owner\u2019s threads to tag: a private one is greyed as one bots can\u2019t read, and a pick goes as its link', async () => {
    // jsdom has no scrolling: the list's highlighted row is scrolled into view, so stub it for this test only.
    const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Element.prototype.scrollIntoView = () => undefined
    onTestFinished(() => {
      if (scroll) Object.defineProperty(Element.prototype, 'scrollIntoView', scroll)
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    })
    const at = AT
    useAppStore.setState({ threads: [
      { id: 'thread-b', name: 'Design notes', createdAt: at, updatedAt: at, startedAt: at, order: 0 },
      { id: 'thread-p', name: 'Secret plans', localOnly: true, createdAt: at, updatedAt: at, startedAt: at, order: 1 },
      { id: 'thread-s', name: 'Reviewer', lineage: { relationship: 'subagent', parentThreadId: 'thread-b', rootThreadId: 'thread-b' }, createdAt: at, updatedAt: at, startedAt: at, order: 2 }
    ] as never })
    await open()
    await type(box(), 'Ask about #')
    await settle()
    const rows = [...composer().querySelectorAll('[aria-label="Threads to tag"] [role="option"]')]
    expect(rows.map((row) => [row.querySelector('.composer-command-suggestion-name')?.textContent, row.getAttribute('aria-disabled')])).toEqual([
      ['Design notes', null],
      ['Secret plans', 'true']
    ])
    expect(rows[1]!.textContent).toContain('Private \u00b7 bots can\u2019t read it')
    await press('Enter')
    await settle()
    expect(composer().querySelectorAll('.composer-thread-chip')).toHaveLength(1)
    await click(button('Send message'))
    await settle()
    expect(fake.calls.filter(([name]) => name === 'send').at(-1)?.[2]).toBe('Ask about mousse://thread/thread-b')
  })

  it('a send that fails gives its thread pills back, beside one dropped while it was sending', async () => {
    const dropThread = (threadId: string, title: string) => {
      const data = JSON.stringify({ id: `thread:${threadId}`, kind: 'thread', title, threadId })
      return fire(composer(), 'drop', 'dataTransfer', { types: [MOUSSE_REFERENCE_MIME], files: [], getData: (type: string) => (type === MOUSSE_REFERENCE_MIME ? data : '') })
    }
    const pills = () => [...composer().querySelectorAll('.composer-reference-pill')].map((pill) => pill.textContent?.trim())
    useAppStore.setState({ threads: [
      { id: 'thread-a', name: 'Design notes', createdAt: AT, updatedAt: AT, startedAt: AT, order: 0 },
      { id: 'thread-b', name: 'Release plan', createdAt: AT, updatedAt: AT, startedAt: AT, order: 1 }
    ] as never })
    let fail: (cause: Error) => void = () => undefined
    vi.mocked(fake.client.send).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    await open()
    await type(box(), 'Review these')
    await dropThread('thread-a', 'Design notes')
    await settle()
    await click(button('Send message'))
    expect(pills()).toEqual([])
    await dropThread('thread-b', 'Release plan')
    await settle()
    await act(async () => fail(new Error('The bot is offline.')))
    await settle()
    expect(box().value).toBe('Review these')
    expect(pills()).toEqual(['Design notes', 'Release plan'])
  })

  it('sends files alone, and refuses a file over the limit before sending anything', async () => {
    await open()
    const huge = new File(['x'], 'film.mov', { type: 'video/quicktime' })
    Object.defineProperty(huge, 'size', { value: 51 * 1024 * 1024 })
    await act(async () => useBotsStore.getState().setAttachments('inbox', [{ id: 'f1', file: huge }]))
    await click(button('Send message'))
    await settle()
    expect(composerError()?.textContent).toBe('film.mov is larger than 50 MB.')
    expect(fake.calls.some(([name]) => name === 'send')).toBe(false)
    await act(async () => useBotsStore.getState().setAttachments('inbox', [{ id: 'f2', file: new File(['hi'], 'note.txt', { type: 'text/plain' }) }]))
    await click(button('Send message'))
    await settle()
    expect(fake.calls.find(([name]) => name === 'send')?.slice(2, 3)).toEqual([''])
  })

  it('says Paused with Resume while the bot is paused', async () => {
    await open({ ...inbox, state: 'paused', stateText: 'Paused until 14:00' })
    expect(transcript().querySelector('.bot-paused-line')?.textContent).toBe('Paused until 14:00. Resume')
    await click(button('Resume', transcript()))
    expect(fake.calls).toContainEqual(['resume', 'inbox'])
  })

  it('says a usage pause once, above the composer, while it holds; once the bot runs again its chat line shows settled', async () => {
    const limit = (seq: number, id: string, text: string) => message(seq, { id, kind: 'error', text: '', error: { text, action: { kind: 'resume', label: 'Resume' } } })
    fake.chats.inbox = [limit(1, 'l1', 'Paused until 03:27 (your Claude usage limit)'), message(2, { id: 'o2', author: 'owner', text: 'hi' }), limit(3, 'l3', 'Paused until 03:28 (your Claude usage limit)')]
    const error = { text: 'Paused until 03:28 (your Claude usage limit)', action: { kind: 'resume' as const, label: 'Resume' } }
    await open({ ...inbox, state: 'paused', stateText: 'Paused until 03:28', error })
    const line = (id: string) => transcript().querySelector(`[data-message-id="${id}"] .bot-error`)
    expect(button('Resume', line('l1')!)).toBeUndefined()
    expect(line('l1')!.classList.contains('is-settled')).toBe(true)
    expect(line('l3')).toBeNull()
    expect(document.querySelector('.bot-pinned[data-kind="error"]')).toBeNull()
    expect(transcript().querySelector('.bot-paused-line')?.textContent).toBe('Paused until 03:28 (your Claude usage limit). Resume')
    await click(button('Resume', transcript().querySelector('.bot-paused-line')!))
    expect(fake.calls).toContainEqual(['resume', 'inbox'])
    // The bot is no longer paused: no line offers a Resume that would do nothing.
    await settle()
    expect(transcript().querySelectorAll('.bot-error button')).toHaveLength(0)
    expect(line('l3')!.classList.contains('is-settled')).toBe(true)
    expect(line('l3')!.textContent).toBe('Paused until 03:28 (your Claude usage limit)')
  })
})

describe('the menu', () => {
  it('offers About, Find in chat, Rename, Change look, Pause and Delete bot (and Hide checklist only when it has tasks)', async () => {
    await open()
    await click(button('Bot menu'))
    expect([...host.querySelectorAll('[role="menuitem"]')].map((element) => element.textContent)).toEqual(['About this bot', 'Find in chat', 'Rename', 'Change look', 'Pause', 'Delete bot'])
    await click(button('About this bot'))
    expect(host.querySelector('.bot-about')).not.toBeNull()
    expect(host.querySelector('[role="menu"]')).toBeNull()
  })

  it('offers Hide checklist when the bot has checklist items', async () => {
    await open({ ...inbox, tasks: [{ id: 'i1', text: 'Check email', status: 'pending' }] })
    await click(button('Bot menu'))
    expect([...host.querySelectorAll('[role="menuitem"]')].map((element) => element.textContent)).toEqual(['About this bot', 'Find in chat', 'Hide checklist', 'Rename', 'Change look', 'Pause', 'Delete bot'])
  })

  it('a built-in bot keeps Rename, Change look and Pause, without Delete bot', async () => {
    await open({ ...inbox, name: 'Mousse', builtIn: 'mousse' })
    await click(button('Bot menu'))
    expect([...host.querySelectorAll('[role="menuitem"]')].map((element) => element.textContent)).toEqual(['About this bot', 'Find in chat', 'Rename', 'Change look', 'Pause'])
  })

  it('shows the name and its presence in the header, and opens About from the face', async () => {
    await open()
    // What the bot does is in About, not under the name: under it is only its presence.
    expect(host.querySelector('.bot-header-who')?.textContent).toBe('Inbox helperfree')
    expect(host.querySelector('.chat-conversation-header')?.textContent).not.toContain('Tells me which emails need a reply.')
    await click(button('About Inbox helper'))
    expect(host.querySelector('aside.bot-about')?.getAttribute('aria-label')).toBe('About Inbox helper')
  })

  it('the face opens Agent settings in the side panel and closes it; the panel button hides the panel and brings it back as it was', async () => {
    act(() => setAnimationSpeed('off'))
    try {
      await open()
      const panel = () => host.querySelector<HTMLElement>('aside.bot-side:not([inert])')
      expect(button('Show side panel')?.getAttribute('aria-expanded')).toBe('false')
      await click(button('About Inbox helper'))
      expect(panel()?.getAttribute('data-view')).toBe('settings')
      expect(panel()!.querySelector('aside.bot-about')?.getAttribute('aria-label')).toBe('About Inbox helper')
      expect(button('Hide side panel')?.getAttribute('aria-expanded')).toBe('true')
      await click(button('Hide side panel'))
      expect(panel()).toBeNull()
      expect(useBotsStore.getState().aboutOpen).toBe(false)
      await click(button('Show side panel'))
      expect(panel()?.getAttribute('data-view')).toBe('settings')
      await click(button('About Inbox helper'))
      expect(panel()).toBeNull()
      expect(button('Show side panel')?.getAttribute('aria-expanded')).toBe('false')
    } finally {
      act(() => setAnimationSpeed('normal'))
    }
  })

  it('renames the bot', async () => {
    await open()
    await click(button('Bot menu'))
    await click(button('Rename'))
    await type(host.querySelector<HTMLInputElement>('#bot-rename')!, 'Mail helper')
    await click(button('Save'))
    expect(fake.calls).toContainEqual(['update', 'inbox', { name: 'Mail helper' }])
    expect(host.querySelector('.chat-conversation-header h1')?.textContent).toBe('Mail helper')
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('changes the look', async () => {
    await open()
    await click(button('Bot menu'))
    await click(button('Change look'))
    await click(button('Pink'))
    await click(button('Chef hat'))
    await click(button('Save'))
    expect(fake.calls).toContainEqual(['update', 'inbox', { look: { colour: 'pink', accessory: 'chef_hat' } }])
    expect(host.querySelector('.chat-conversation-header .bot-face')?.getAttribute('data-accessory')).toBe('chef_hat')
  })

  it('pauses and resumes', async () => {
    await open()
    await click(button('Bot menu'))
    await click(button('Pause'))
    expect(fake.calls).toContainEqual(['pause', 'inbox'])
    await click(button('Bot menu'))
    expect(button('Resume')?.getAttribute('role')).toBe('menuitem')
  })

  it('deletes after a confirm that says what is kept', async () => {
    await open()
    await click(button('Bot menu'))
    await click(button('Delete bot'))
    const confirm = host.querySelector('[role="dialog"]')!
    expect(confirm.querySelector('h2')?.textContent).toBe('Delete Inbox helper?')
    expect(confirm.textContent).toContain('Its chat and memory are kept for 30 days, then erased.')
    expect(fake.calls.some(([name]) => name === 'remove')).toBe(false)
    await click(button('Delete bot', confirm))
    expect(fake.calls).toContainEqual(['remove', 'inbox'])
    expect(useChatsStore.getState().activeBotId).toBeNull()
    expect(host.querySelector('.bot-conversation')).toBeNull()
  })
})

describe('the store behind the chats', () => {
  it('never brings back a deleted bot from a list that was on its way, and keeps a bot’s error in its own chat', async () => {
    const other = summary('garden', { name: 'Garden' })
    await open(inbox)
    fake.bots = [inbox, other]
    // A list asked for before the delete answers after it, with the bot still in it.
    let answer: (list: typeof fake.bots) => void = () => {}
    vi.mocked(fake.client.list).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const listed = [...fake.bots]
    let refreshing!: Promise<void>
    await act(async () => { refreshing = useBotsStore.getState().refresh() })
    await act(async () => { await useBotsStore.getState().remove('inbox') })
    await act(async () => { answer(listed); await refreshing })
    expect(useBotsStore.getState().bots.map((bot) => bot.id)).toEqual(['garden'])
    await act(async () => { await useBotsStore.getState().loadDetail('inbox').catch(() => undefined) })
    expect(useBotsStore.getState().bots.map((bot) => bot.id)).toEqual(['garden'])
    // A pause of Garden that fails while Mail's chat is open is Garden's error: Mail's composer does not show it.
    fake.bots = [other, summary('mail', { name: 'Mail' })]
    await act(async () => { await useBotsStore.getState().refresh() })
    await act(async () => useChatsStore.getState().openBot('mail'))
    vi.mocked(fake.client.pause).mockRejectedValueOnce(new Error('Garden could not pause'))
    await act(async () => { await useBotsStore.getState().pause('garden') })
    expect(useBotsStore.getState()).toMatchObject({ error: 'Garden could not pause', errorBotId: 'garden' })
    expect(composerError()).toBeNull()
    vi.mocked(fake.client.pause).mockRejectedValueOnce(new Error('Mail could not pause'))
    await act(async () => { await useBotsStore.getState().pause('mail') })
    expect(composerError()?.textContent).toBe('Mail could not pause')
  })

  it('starts the chat over when more rows arrived than a page while events were missed', async () => {
    fake.chats.inbox = Array.from({ length: 10 }, (_, index) => message(index + 1))
    await open()
    expect(transcript().querySelectorAll('article')).toHaveLength(10)
    fake.chats.inbox = Array.from({ length: 80 }, (_, index) => message(index + 1))
    await act(async () => { await useBotsStore.getState().loadChat('inbox') })
    const held = useBotsStore.getState().chats.inbox!
    expect(held.messages.map((row) => row.seq)).toEqual(Array.from({ length: 50 }, (_, index) => index + 31))
    expect(held.hasMore).toBe(true)
    await act(async () => { await useBotsStore.getState().loadOlder('inbox') })
    expect(useBotsStore.getState().chats.inbox!.messages.map((row) => row.seq)).toEqual(Array.from({ length: 80 }, (_, index) => index + 1))
  })

  it('loading older messages of a turn draws the messages already shown in the same elements', async () => {
    fake.chats.inbox = Array.from({ length: 80 }, (_, index) => message(index + 1, { activationId: 'act_long' }))
    await open()
    const shownFirst = transcript().querySelector<HTMLElement>('article[data-message-id]')!
    const id = shownFirst.getAttribute('data-message-id')!
    await act(async () => { await useBotsStore.getState().loadOlder('inbox') })
    expect(transcript().querySelectorAll('article[data-message-id]').length).toBeGreaterThan(50)
    expect(transcript().querySelector(`article[data-message-id="${id}"]`)).toBe(shownFirst)
  })
})

describe('work the owner asked for, live in the chat', () => {
  const asked = message(1, { id: 'o1', author: 'owner', text: 'How many signups in the last 14 days?' })
  // The chat turn's reply: a 👍 and its work, no words.
  const handed = message(2, { id: 'b1', text: '', replyTo: { id: 'o1', author: 'owner', text: asked.text }, chips: [{ icon: 'think', text: 'started', highlight: 'Signups in last 14 days' }] })
  const item = { id: 'act_w1', title: 'Signups in last 14 days', status: 'running' as const, startedAt: AT, forOwner: true as const }
  const working = summary('inbox', { name: 'Inbox helper', state: 'working', stateText: 'Working', work: [item] })
  const free = summary('inbox', { name: 'Inbox helper' })
  const report = message(3, { id: 'r1', kind: 'run_report', activationId: 'act_w1', text: '**212 signups** in the last 14 days.', replyTo: { id: 'o1', author: 'owner', text: asked.text } })
  const bubbles = () => [...transcript().querySelectorAll<HTMLElement>('article.bot-turn')]
  const said = (bubble: Element) => bubble.querySelector('[role="status"]')?.getAttribute('aria-label')

  it('shows one bubble where the answer will land, its one line replaced in place as the work goes on; the header says it works on it', async () => {
    fake.chats.inbox = [asked, handed]
    await open(working)
    expect(transcript().textContent).not.toContain('started')
    expect(host.querySelector('.chat-conversation-header .bot-presence')?.textContent).toBe('working · Signups in last 14 days')
    const [bubble] = bubbles()
    expect(bubbles()).toHaveLength(1)
    expect(said(bubble!)).toBe('Inbox helper: Working on Signups in last 14 days')
    // Its live step, then its own words: the same bubble, never a new message.
    await act(async () => fake.emit.activity('inbox', { icon: 'search', text: 'searching the web', highlight: 'revenuecat', live: true }, 'act_w1'))
    expect(said(bubble!)).toBe('Inbox helper: Searching the web · revenuecat')
    await act(async () => fake.emit.activity('inbox', null, 'act_w1', 'Comparing the database with RevenueCat'))
    expect(said(bubble!)).toBe('Inbox helper: Comparing the database with RevenueCat')
    // Between two steps it keeps the last words.
    await act(async () => fake.emit.activity('inbox', null, 'act_w1'))
    expect(said(bubble!)).toBe('Inbox helper: Comparing the database with RevenueCat')
    expect(bubbles()).toEqual([bubble])
    expect(transcript().querySelectorAll('article[data-message-id]')).toHaveLength(1)
  })

  it.each([
    ['its report comes before the work leaves the list', ['message', 'list'] as const],
    ['the work leaves the list before its report comes', ['list', 'message'] as const]
  ])('the report takes the bubble\'s place, drawn in the same element, when %s', async (_what, order) => {
    fake.chats.inbox = [asked, handed]
    await open(working)
    const [bubble] = bubbles()
    for (const step of order) {
      if (step === 'message') await act(async () => fake.emit.message('inbox', report))
      else {
        fake.bots = [free]
        await act(async () => fake.emit.changed('inbox'))
        await settle()
        // Waiting for its report, the bubble stays.
        if (order[0] === 'list') expect(bubbles()).toEqual([bubble])
      }
    }
    await settle()
    expect(bubbles()).toHaveLength(0)
    const answer = transcript().querySelector<HTMLElement>('article[data-message-id="r1"]')!
    expect(answer).toBe(bubble)
    expect(answer.textContent).toContain('212 signups')
  })

  it('the reply a saved ask\'s result turn writes for the work takes the bubble\'s place, drawn in the same element', async () => {
    fake.chats.inbox = [asked, handed]
    await open(working)
    const [bubble] = bubbles()
    // Another activation posted it, naming the work it answers.
    await act(async () => fake.emit.message('inbox', { ...report, kind: 'text', activationId: 'act_reply_turn', forWork: 'act_w1' }))
    fake.bots = [free]
    await act(async () => fake.emit.changed('inbox'))
    await settle()
    expect(bubbles()).toHaveLength(0)
    expect(transcript().querySelector('article[data-message-id="r1"]')).toBe(bubble)
  })

  it('work whose computer goes away and comes back after it asked something gets a bubble of its own, beside its question', async () => {
    const duplicate = vi.spyOn(console, 'error')
    fake.chats.inbox = [asked, handed]
    await open(working)
    const question = message(3, { id: 'q1', activationId: 'act_w1', text: 'Count trials as signups?' })
    await act(async () => fake.emit.message('inbox', question))
    for (const bot of [free, { ...working, work: [{ ...item, status: 'paused' as const, waitsFor: 'answer' as const }] }]) {
      fake.bots = [bot]
      await act(async () => fake.emit.changed('inbox'))
      await settle()
    }
    expect(transcript().querySelector('article[data-message-id="q1"]')?.textContent).toContain('Count trials as signups?')
    expect(bubbles()).toHaveLength(1)
    expect(said(bubbles()[0]!)).toBe('Inbox helper: Waiting on your answer')
    expect(duplicate.mock.calls.flat().join(' ')).not.toMatch(/same key/)
  })

  it('work that waits on the owner says so in its bubble, without the dots; work they did not ask for shows none', async () => {
    fake.chats.inbox = [asked, handed]
    await open({ ...working, work: [{ ...item, status: 'paused', waitsFor: 'answer' }, { id: 'act_w2', title: 'Wake-up check', status: 'running', startedAt: AT }] })
    expect(bubbles()).toHaveLength(1)
    expect(said(bubbles()[0]!)).toBe('Inbox helper: Waiting on your answer')
    expect(bubbles()[0]!.querySelector('.bot-typing-dots')).toBeNull()
  })

  describe('as its report lands', () => {
    /** The transcript as tall as `height` (a 500px view), scrolled to `top`; a reply's top `replyTop` below the view's. */
    function geometry(log: HTMLElement, place: { height: number; top: number; replyTop: number }) {
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => place.height })
      Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 })
      Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => place.top, set: (value: number) => { place.top = value } })
      const rect = HTMLElement.prototype.getBoundingClientRect
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this === log) return { top: 0, bottom: 500, left: 0, right: 500, height: 500, width: 500 } as DOMRect
        if (this.getAttribute('data-message-id') === 'r1') return { top: place.replyTop, bottom: place.replyTop + 3000, left: 0, right: 400, height: 3000, width: 400 } as DOMRect
        return rect.call(this)
      })
    }

    beforeEach(() => setAnimationSpeed(0))
    afterEach(() => setAnimationSpeed(1))

    it('at the end, a tall report lands on its start, not past it, and Go to latest takes the reader on', async () => {
      fake.chats.inbox = [asked, handed]
      await open(working)
      const place = { height: 2000, top: 1500, replyTop: 200 }
      geometry(transcript(), place)
      place.height = 5000
      await act(async () => fake.emit.message('inbox', report))
      // The reply's first line sits just under the view's top (its margin), not at the chat's end.
      expect(place.top).toBe(1500 + 200 - 16)
      expect(button('Go to latest')).toBeTruthy()
    })

    it('scrolled up to read, the chat never moves, and says a new message came', async () => {
      fake.chats.inbox = [asked, handed]
      await open(working)
      const place = { height: 2000, top: 1500, replyTop: 900 }
      geometry(transcript(), place)
      place.top = 300
      await act(async () => { transcript().dispatchEvent(new Event('scroll')) })
      place.height = 5000
      await act(async () => fake.emit.message('inbox', report))
      expect(place.top).toBe(300)
      expect(button('New message')).toBeTruthy()
    })
  })
})

describe('free while it works (docs/plans/bot-always-free.md)', () => {
  const working = summary('inbox', {
    name: 'Inbox helper', state: 'working', stateText: 'Working on Vacuum comparison',
    work: [
      { id: 'act_w1', title: 'Vacuum comparison', status: 'running', startedAt: new Date(Date.now() - 4 * 60_000).toISOString() },
      { id: 'act_w2', title: 'Train times', status: 'queued', startedAt: new Date().toISOString() }
    ]
  })

  const presence = () => host.querySelector<HTMLElement>('.chat-conversation-header .bot-presence')!
  const sticker = () => host.querySelector('.bot-header-about .bot-sticker')

  it('names its work in the header ("working · Vacuum comparison +1"), whose list has each piece with Stop; the chat stays free', async () => {
    await open(working)
    // What the work running longest does, its title, and how many more; the sticker says what that work does now.
    expect(presence().textContent).toBe('working · Vacuum comparison +1')
    expect(sticker()?.getAttribute('data-kind')).toBe('working')
    await act(async () => fake.emit.activity('inbox', { icon: 'search', text: 'searching the web', highlight: 'vacuum', live: true }, 'act_w1'))
    expect(sticker()?.getAttribute('data-kind')).toBe('search')
    // No strip above the composer: the list opens from the header.
    expect(document.querySelector('.bot-work')).toBeNull()
    await click(presence())
    expect([...document.querySelectorAll('.bot-work-line')].map((line) => line.textContent)).toEqual(['Vacuum comparisonsearching the web vacuum · 4 min', 'Train timesqueued'])
    // The chat is free: nothing typing, and the composer sends.
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    expect(button('Stop run')).toBeUndefined()
    await click(button('Stop Vacuum comparison'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'act_w1'])
  })

  it('shows running commands above the bot composer and stops one or all from there', async () => {
    const watcher = { id: 'rem_w1', title: 'Nightly build', command: 'gh run watch 123', startedAt: new Date(Date.now() - 12 * 60_000).toISOString(), until: new Date(Date.now() + 48 * 60_000).toISOString(), lastLine: 'Waiting for build' }
    const second = { ...watcher, id: 'rem_w2', title: 'Run tests', command: 'npm test' }
    await open({ ...working, state: 'idle', stateText: '', work: undefined, watchers: [watcher, second] })
    expect(presence().textContent).toBe('free')
    const rows = host.querySelectorAll<HTMLElement>('[aria-label="Background work"]')
    expect(rows).toHaveLength(1)
    const list = rows[0]!
    expect(list.closest('[data-applet-composer]')).not.toBeNull()
    expect(list.textContent).toContain('2 commands running')
    await click([...list.querySelectorAll('button')].find((item) => item.textContent?.includes('Details')))
    expect(list.textContent).toContain('gh run watch 123')
    expect(list.textContent).toContain('Waiting for build')
    await click(button('Stop Nightly build'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'rem_w1'])
    await click(list.querySelector<HTMLButtonElement>('[title="Stop all background work"]')!)
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'rem_w2'])
  })

  it('work held for the owner’s answer to its question says it waits on them; other held work says held', async () => {
    const asked = { id: 'act_w3', title: 'Flat hunt', status: 'paused' as const, waitsFor: 'answer' as const, startedAt: new Date(Date.now() - 4 * 60_000).toISOString() }
    const held = { id: 'act_w4', title: 'Vacuums', status: 'paused' as const, startedAt: new Date(Date.now() - 4 * 60_000).toISOString() }
    await open({ ...working, state: 'needs_you', stateText: 'Asked: Which flat?', work: [asked, held] })
    await click(presence())
    expect([...document.querySelectorAll('.bot-work-line')].map((line) => line.textContent)).toEqual(['Flat huntwaiting on you · 4 min', 'Vacuumsheld · 4 min'])
    await click(button('Stop Flat hunt'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'act_w3'])
  })

  it('one piece of work is named alone, never "+0", and the browser shows as its sticker', async () => {
    await open({ ...working, work: [working.work![0]!] })
    expect(presence().textContent).toBe('working · Vacuum comparison')
    await act(async () => fake.emit.activity('inbox', { icon: 'web', text: 'using the browser', highlight: 'example.com', live: true }, 'act_w1'))
    expect(sticker()?.getAttribute('data-kind')).toBe('browser')
  })

  it('work on a model the owner named says which in its line, with the details on hover', async () => {
    const detail = 'Opus 5.5 on Claude Code, high reasoning, for this work only'
    await open({ ...working, work: [{ ...working.work![0]!, model: { name: 'Opus 5.5', detail } }] })
    await click(presence())
    const line = document.querySelector('.bot-work-line')!
    expect(line.textContent).toBe('Vacuum comparisonworking · Opus 5.5 · 4 min')
    expect(line.querySelector('[title]')!.getAttribute('title')).toBe(detail)
  })

  it("work with subagents running says how many in its row's details, each one's title, model and entry on hover, and keeps its Stop", async () => {
    const subagents = [{ title: 'Prices', model: 'Some Model on OpenRouter' }, { title: 'Reviews', model: 'Haiku 5.5 on Claude Code, low reasoning', lacks: ['run commands'] }]
    await open({ ...working, work: [{ ...working.work![0]!, subagents }] })
    await click(presence())
    const line = document.querySelector('.bot-work-line')!
    expect(line.textContent).toBe('Vacuum comparisonworking · 2 subagents · 4 min')
    expect(line.querySelector('.bot-work-subagents')!.getAttribute('title')).toBe("Prices · Some Model on OpenRouter\nReviews · Haiku 5.5 on Claude Code, low reasoning · can't run commands there")
    await click(button('Stop Vacuum comparison'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'act_w1'])
  })

  it("says beside the chat turn's dots what the bot is doing now, in full, and only the chat turn's words", async () => {
    // A chat opened mid-turn shows what the bot already said.
    fake.live.inbox = { activationId: 'act_c1', status: 'Looking at your files' }
    await open({ ...working, chat: { activationId: 'act_c1' } })
    const typing = () => transcript().querySelector('.bot-typing')!
    // The words as shown and read: the shimmer's bright copy of them is hidden from assistive technology.
    const words = () => {
      const status = typing().querySelector('.bot-typing-status')
      if (!status) return null
      const read = status.cloneNode(true) as Element
      read.querySelectorAll('[aria-hidden]').forEach((copy) => copy.remove())
      return read
    }
    expect(words()?.textContent).toBe('Looking at your files')
    // Its work's words are not the chat's.
    await act(async () => fake.emit.activity('inbox', null, 'act_w1', 'Comparing vacuum prices'))
    expect(words()?.textContent).toBe('Looking at your files')
    await act(async () => fake.emit.activity('inbox', null, 'act_c1', 'Checking your shopping list now'))
    expect(words()?.textContent).toBe('Checking your shopping list now')
    expect(typing().querySelectorAll('.bot-typing-row i')).toHaveLength(3)
    expect(typing().getAttribute('aria-label')).toBe('Inbox helper: Checking your shopping list now')
    // A newer line replaces it, and a long one shows whole.
    const long = 'Reading the three store pages you sent and checking which of them still have the 2 TB drive in stock, with delivery to Pune before Friday'
    await act(async () => fake.emit.activity('inbox', { icon: 'web', text: 'reading a page' }, 'act_c1', long))
    expect(words()?.textContent).toBe(long)
    // An event without one (its step ended): the line keeps its words, never the dots alone or a step back to "Working".
    await act(async () => fake.emit.activity('inbox', null, 'act_c1'))
    expect(words()?.textContent).toBe(long)
    expect(typing().getAttribute('aria-label')).toBe(`Inbox helper: ${long}`)
  })

  it("the chat's own turn types and has Stop; the header still opens the work", async () => {
    await open({ ...working, chat: { activationId: 'act_c1' } })
    expect(transcript().querySelector('.bot-typing')).not.toBeNull()
    expect(presence().textContent).toBe('typing…')
    expect(button('Stop run')).toBeDefined()
    await click(presence())
    expect(document.querySelectorAll('.bot-work-line')).toHaveLength(2)
  })

  describe('threads it started', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    const thread = (threadId: string, title: string, status: BotLaunchedThread['status'], minutes: number): BotLaunchedThread => ({ threadId, title, project: 'Mousse', status, startedAt: ago(minutes), updatedAt: ago(minutes) })
    // Out of order on purpose: the list still puts working first, then waiting on you, then idle, then ended.
    const threads = [thread('t3', 'Old run', 'done', 90), thread('t2', 'Typing dots', 'needs_input', 3), thread('t1', 'Dictation', 'running', 1), thread('t4', 'Broken', 'failed', 30), thread('t5', 'Halted', 'stopped', 40), thread('t6', 'Never ran', 'idle', 5)]
    const rows = () => [...document.querySelectorAll('.bot-thread-line')].map((row) => [row.querySelector('.bot-thread-title')!.textContent, row.querySelector('.bot-thread-state')!.textContent, row.getAttribute('data-tone')])
    const keydown = async (key: string) => { await act(async () => { (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) }); await act(async () => {}) }

    const recent = () => document.querySelector('.bot-thread-recent')?.textContent

    it('shows each thread’s provider when you click typing, with a generic icon when the provider is unavailable', async () => {
      const active = threads.filter((item) => item.status === 'running' || item.status === 'needs_input')
      const before = useAppStore.getState().threads
      onTestFinished(() => useAppStore.setState({ threads: before }))
      useAppStore.setState({ threads: [
        { id: 't1', name: 'Dictation', createdAt: ago(1), updatedAt: ago(1), modelOverride: { llmProvider: 'codex', instanceId: 'codex', model: 'gpt-5', name: 'GPT-5' } },
        { id: 't2', name: 'Typing dots', createdAt: ago(3), updatedAt: ago(3), modelOverride: { llmProvider: 'claude-subscription', instanceId: 'claude', model: 'claude-sonnet-4', name: 'Claude Sonnet 4' } }
      ] })
      await open({ ...inbox, state: 'working', chat: { activationId: 'act_c1' }, threads: [...active, thread('t7', 'Quick check', 'running', 2)] })
      expect(presence().textContent).toBe('typing…')
      await click(presence())
      const list = document.querySelector('[aria-label="Threads it started"]')!
      const icon = (title: string) => list.querySelector(`[title="Open ${title}"] [data-provider-icon]`)?.getAttribute('data-provider-icon')
      expect(icon('Dictation')).toBe('openai')
      expect(icon('Typing dots')).toBe('claude')
      expect(icon('Quick check')).toBe('generic')
    })

    it('lists working threads first, then those waiting on you, each with its state, project and last update; the rest under Recent', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      expect(presence().textContent).toBe('Managing 2 threads')
      await click(presence())
      expect(rows().slice(0, 2)).toEqual([['Dictation', 'working', 'working'], ['Typing dots', 'waiting on you', 'waiting']])
      expect(document.querySelector('.bot-thread-meta')!.textContent).toBe('Mousse · updated 1m ago')
      expect(recent()).toBe('Recent4')
      expect(rows().slice(2)).toEqual([['Never ran', 'idle', 'idle'], ['Broken', 'failed', 'failed'], ['Halted', 'stopped', 'failed'], ['Old run', 'done', 'done']])
    })

    it('while something runs, Recent opens folded: Show more unfolds it, Show less folds it, and every opening starts folded', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      const fold = () => document.querySelector('.bot-work-fold')!
      const more = () => document.querySelector<HTMLButtonElement>('.bot-work-more')!
      await click(presence())
      expect(fold().hasAttribute('inert')).toBe(true)
      expect(more().textContent).toBe('Show more4')
      await click(more())
      expect(fold().hasAttribute('inert')).toBe(false)
      expect([more().textContent, more().getAttribute('aria-expanded')]).toEqual(['Show less', 'true'])
      await click(more())
      expect(fold().hasAttribute('inert')).toBe(true)
      // Unfolded, closed by a click away and opened again: folded.
      await click(more())
      await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
      await click(presence())
      expect(fold().hasAttribute('inert')).toBe(true)
      // The arrow keys pass over the folded rows: from the last working row to Show more.
      await act(async () => document.querySelector<HTMLElement>('.bot-thread-line[data-tone="waiting"]')!.focus())
      await keydown('ArrowDown')
      expect(document.activeElement).toBe(more())
    })

    it('a thread on hold for the owner is listed as waiting on you while the bot reads free, and the rest under Recent', async () => {
      await open({ ...inbox, state: 'idle', stateText: 'Done.', threads: [thread('t8', 'Fix login', 'on_hold', 20), thread('t3', 'Old run', 'done', 90)] })
      expect(presence().textContent).toBe('free')
      await click(presence())
      expect(rows()).toEqual([['Fix login', 'waiting on you', 'waiting'], ['Old run', 'done', 'done']])
      expect(recent()).toBe('Recent1')
    })

    it('opens a thread from its row, moves along the list with the arrow keys, and closes on Escape or a click away', async () => {
      opened.ids.length = 0
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      // From the keyboard: the list opens on the first row.
      await act(async () => presence().focus())
      await keydown('ArrowDown')
      expect(document.activeElement?.textContent).toContain('Dictation')
      await keydown('ArrowDown')
      expect(document.activeElement?.textContent).toContain('Typing dots')
      await keydown('ArrowUp')
      expect(document.activeElement?.textContent).toContain('Dictation')
      await keydown('Escape')
      expect(document.querySelector('.bot-work')).toBeNull()
      expect(document.activeElement).toBe(presence())
      await click(presence())
      await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
      expect(document.querySelector('.bot-work')).toBeNull()
      await click(presence())
      await click(document.querySelector('.bot-thread-line[data-tone="waiting"]'))
      expect(opened.ids).toEqual(['t2'])
      // In the bot's chat pane: the sidebar stays on Chats.
      expect(useChatsStore.getState().botThread).toEqual({ botId: inbox.id, threadId: 't2' })
      expect(useAppStore.getState().sidebarMode).toBe('chats')
      expect(document.querySelector('.bot-work')).toBeNull()
    })

    it('the list sits in the floating layer, out of the pane, and focuses its first row only once it is placed and shown', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      // A hidden element cannot take focus in a browser: record whether the list was still hidden at the focus.
      const hiddenAtFocus: boolean[] = []
      const focus = HTMLElement.prototype.focus
      vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
        const list = this.closest<HTMLElement>('.bot-work')
        if (list) hiddenAtFocus.push(list.style.visibility === 'hidden')
        focus.call(this, options)
      })
      await act(async () => presence().focus())
      await keydown('ArrowDown')
      expect(document.activeElement?.textContent).toContain('Dictation')
      expect(hiddenAtFocus).toEqual([false])
      expect(host.querySelector('.bot-work')).toBeNull()
      expect(document.querySelector('.bot-work')!.style.position).toBe('fixed')
    })

    it('Tab keeps the order beside the line: in from the line, back with Shift+Tab, and on past the list from its end', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      const tab = async (shiftKey = false) => { await act(async () => { (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })) }); await act(async () => {}) }
      await click(presence())
      await tab()
      expect(document.activeElement?.textContent).toContain('Dictation')
      await tab(true)
      expect(document.activeElement).toBe(presence())
      await tab()
      const list = document.querySelector<HTMLElement>('.bot-work')!
      const controls = [...list.querySelectorAll<HTMLElement>('button')].filter((item) => !item.closest('[inert]'))
      await act(async () => controls.at(-1)!.focus())
      await tab()
      expect(document.querySelector('.bot-work')).toBeNull()
      // Whatever follows the line in the header, never the line itself or nothing.
      const next = document.activeElement as HTMLElement
      expect(next).not.toBe(presence())
      expect(next).not.toBe(document.body)
      expect(presence().compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      // Tab in a row's right-click menu is the menu's: the list does not take focus back to the line.
      await click(presence())
      const row = document.querySelector('.bot-thread-line[data-tone="working"]')!
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
      const item = document.querySelector<HTMLElement>('.thread-ref-menu [role="menuitem"]')!
      expect(document.activeElement).toBe(item)
      await tab(true)
      expect(document.activeElement).toBe(item)
    })

    it('closes when Settings opens over the app, instead of staying above it', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      await click(presence())
      expect(document.querySelector('.bot-work')).not.toBeNull()
      await act(async () => { useAppStore.setState({ settingsOpen: true }) })
      expect(document.querySelector('.bot-work')).toBeNull()
    })

    it('a right-click on a row copies the thread\'s reference; the list stays open through the menu, and Escape closes only the menu', async () => {
      opened.ids.length = 0
      const writeText = vi.fn(async () => undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      await click(presence())
      const row = document.querySelector('.bot-thread-line[data-tone="working"]')!
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
      const item = () => document.querySelector<HTMLElement>('.thread-ref-menu [role="menuitem"]')
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(item()).toBeNull()
      expect(document.querySelector('.bot-work')).not.toBeNull()
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
      // A press on the menu, as a pointer makes it, then the click.
      await act(async () => { item()!.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
      await click(item())
      expect(writeText).toHaveBeenCalledWith('mousse://thread/t1')
      expect(opened.ids).toEqual([])
    })

    it('a thread it keeps out of the sidebar says Hidden, still opens from its row, and Show in sidebar brings it back', async () => {
      opened.ids.length = 0
      const request = vi.fn(async () => ({ thread: { id: 't7', name: 'Quick check', createdAt: ago(2), updatedAt: ago(2) } }))
      ;(window as unknown as { mousse: { platformRequest: unknown } }).mousse.platformRequest = { request }
      await open({ ...inbox, state: 'working', stateText: 'Managing Quick check', threads: [{ ...thread('t7', 'Quick check', 'running', 2), hidden: true }, thread('t1', 'Dictation', 'running', 1)] })
      await click(presence())
      const metas = [...document.querySelectorAll('.bot-thread-meta')].map((meta) => meta.textContent)
      expect(metas).toEqual(['Hidden · Mousse · updated 2m ago', 'Mousse · updated 1m ago'])
      // Only the hidden one has Show in sidebar, named for the thread.
      expect(document.querySelectorAll('.bot-thread-show')).toHaveLength(1)
      await click(button('Show Quick check in sidebar'))
      expect(request).toHaveBeenCalledWith('threads.setHidden', { threadId: 't7', hidden: false })
      // The row itself opens the thread, as any row does.
      await click(document.querySelector('.bot-thread-line[data-hidden]'))
      expect(opened.ids).toEqual(['t7'])
    })

    it('a free bot whose threads all ended still opens their list', async () => {
      await open({ ...inbox, threads: threads.filter((item) => item.status === 'done' || item.status === 'failed') })
      expect(presence().textContent).toBe('free')
      await click(presence())
      expect(rows().map(([title]) => title)).toEqual(['Broken', 'Old run'])
      // Nothing runs, so Recent shows unfolded with no Show more.
      expect(document.querySelector('.bot-work-fold')!.hasAttribute('inert')).toBe(false)
      expect(document.querySelector('.bot-work-more')).toBeNull()
    })

    it('Recent lists only threads updated in the last six hours, counts just those, and one drops off while the list is open', async () => {
      const hours = 6 * 60
      await open({ ...inbox, threads: [thread('t1', 'Fresh', 'done', 10), thread('t2', 'Turning stale', 'failed', hours - 1), thread('t3', 'This morning', 'done', hours + 5)] })
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
      try {
        await click(presence())
        expect(recent()).toBe('Recent2')
        expect(rows().map(([title]) => title)).toEqual(['Fresh', 'Turning stale'])
        // Two minutes on, the list's clock ticks and the thread that turned six hours old leaves; the count follows.
        await act(async () => { vi.advanceTimersByTime(120_000) })
        expect(recent()).toBe('Recent1')
        expect(rows().map(([title]) => title)).toEqual(['Fresh'])
      } finally {
        vi.useRealTimers()
      }
    })

    it("See all counts the threads it started that are not archived, and opens the sidebar's Threads tab filtered to it", async () => {
      const started = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, createdAt: ago(600), updatedAt: ago(600), startedByBot: { botId: inbox.id, name: inbox.name }, hidden: true as const, ...over })
      useAppStore.setState({ threads: [started('s1'), started('s2'), started('s3', { archivedAt: ago(500) }), started('s4', { lineage: { parentThreadId: 's1' } })] as never, threadsSidebarView: 'projects', sidebarMode: 'threads' })
      try {
        // Nothing works and nothing is recent, yet the line opens: See all is there.
        await open({ ...inbox, threads: [] })
        await click(presence())
        const all = document.querySelector<HTMLButtonElement>('.bot-thread-all')!
        expect(all.textContent).toBe('See all 2 threads')
        await click(all)
        expect(document.querySelector('.bot-work')).toBeNull()
        expect(useThreadFilterStore.getState().botId).toBe(inbox.id)
        expect(useAppStore.getState().threadsSidebarView).toBe('threads')
      } finally {
        useAppStore.setState({ threads: appInitial.threads, threadsSidebarView: appInitial.threadsSidebarView, sidebarMode: appInitial.sidebarMode })
        useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true)
      }
    })

    // A thread row's bot is named by its id on the computer it lives on; the Bots list names a bot of another computer
    // `<node>:<botId>`. Both bots here have only older threads (nothing working, nothing recent), so See all alone
    // opens the line.
    it('See all of a bot of another computer counts the threads it started there; a bot here counts the rows of another computer it started', async () => {
      const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
      const SELF = 'nod_00000000000000000000000009'
      const DESK = 'nod_00000000000000000000000001'
      const desk = summary(`${DESK}:keeper`, { name: 'Keeper', lives: { node: DESK, name: 'Desk' } })
      const row = (id: string, over: Record<string, unknown>) => ({ id, name: id, createdAt: ago(600), updatedAt: ago(600), hidden: true as const, ...over })
      useComputersStore.setState({
        loaded: true,
        routed: true,
        devices: [
          { node: SELF, name: 'Here', kind: 'computer', self: true, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' } as never,
          { node: DESK, name: 'Desk', kind: 'computer', self: false, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' } as never
        ],
        byNode: { [DESK]: { node: DESK, name: 'Desk', online: true } as never }
      })
      useAppStore.setState({
        threads: [
          // Desk's rows its bot started: named by its id there.
          row(`${DESK}:k1`, { node: DESK, startedByBot: { botId: 'keeper', name: 'Keeper' } }),
          row(`${DESK}:k2`, { node: DESK, startedByBot: { botId: 'keeper', name: 'Keeper' } }),
          // Desk's row a bot here started (`MergedLists.withBot`): it names this computer.
          row(`${DESK}:i1`, { node: DESK, startedByBot: { botId: inbox.id, name: inbox.name, node: SELF } }),
          // Inbox's thread here, and a thread here of a bot of Desk that has Inbox's id there: not Inbox's.
          row('i2', { startedByBot: { botId: inbox.id, name: inbox.name } }),
          row('d1', { startedByBot: { botId: inbox.id, name: 'Desk inbox', node: DESK } })
        ] as never,
        threadsSidebarView: 'projects',
        sidebarMode: 'threads'
      })
      try {
        fake.bots = [inbox, { ...desk, threads: [] }]
        await act(async () => useChatsStore.getState().activate('p1'))
        await act(async () => root.render(createElement(ChatWorkspace)))
        await act(async () => useChatsStore.getState().openBot(desk.id))
        await click(presence())
        const all = () => document.querySelector<HTMLButtonElement>('.bot-thread-all')
        expect(all()?.textContent).toBe('See all 2 threads')
        await click(all())
        expect(useThreadFilterStore.getState().botId).toBe(desk.id)

        await act(async () => useChatsStore.getState().openBot(inbox.id))
        await click(presence())
        expect(all()?.textContent).toBe('See all 2 threads')
      } finally {
        useComputersStore.setState(NO_COMPUTERS)
        useAppStore.setState({ threads: appInitial.threads, threadsSidebarView: appInitial.threadsSidebarView, sidebarMode: appInitial.sidebarMode })
        useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true)
      }
    })

    // A bot of Desk started threads on Desk, on Laptop (one of this computer's other computers too) and on Studio (which
    // this computer is not paired with). Desk's feed names the two further ones by their qualified ids.
    it("a bot of another computer lists the threads it started on a third computer: one this computer reaches opens, any other says where it is and opens nothing", async () => {
      const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
      const SELF = 'nod_00000000000000000000000009'
      const DESK = 'nod_00000000000000000000000001'
      const LAPTOP = 'nod_00000000000000000000000002'
      const STUDIO = 'nod_00000000000000000000000003'
      const device = (node: string, name: string, self = false) => ({ node, name, kind: 'computer', self, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' }) as never
      useComputersStore.setState({
        loaded: true,
        routed: true,
        selfNode: SELF as never,
        devices: [device(SELF, 'Here', true), device(DESK, 'Desk'), device(LAPTOP, 'Laptop')],
        byNode: { [DESK]: { node: DESK, name: 'Desk', online: true } as never, [LAPTOP]: { node: LAPTOP, name: 'Laptop', online: true } as never }
      })
      const pendingQuestions = vi.fn(async () => [])
      installPreload(fake, { orchestrator: { pendingQuestions } })
      opened.ids.length = 0
      try {
        await open(summary(`${DESK}:keeper`, {
          name: 'Keeper',
          lives: { node: DESK, name: 'Desk' },
          state: 'working',
          stateText: 'Managing 3 threads',
          threads: [
            { ...thread(`${DESK}:d1`, 'On Desk', 'running', 3), project: 'Mousse' },
            { ...thread(`${LAPTOP}:l1`, 'On Laptop', 'running', 2), project: 'Mousse on Laptop', computer: 'Laptop' },
            { ...thread(`${STUDIO}:s1`, 'On Studio', 'needs_input', 1), project: 'Mousse on Studio', computer: 'Studio' },
            // One the router could not name: it stays as it is whatever this computer pairs with.
            { ...thread('nod_00000000000000000000000004:o1', 'On Office', 'needs_input', 4), project: 'Mousse on Office', computer: 'Office', unreached: true }
          ]
        }))
        // The Studio thread waits on the owner, but nothing there can be answered from here: no read of its requests.
        expect(pendingQuestions).not.toHaveBeenCalledWith(`${STUDIO}:s1`)
        expect(pendingQuestions).not.toHaveBeenCalledWith('nod_00000000000000000000000004:o1')
        await click(presence())
        const line = (title: string) => [...document.querySelectorAll<HTMLButtonElement>('.bot-thread-line')].find((row) => row.querySelector('.bot-thread-title')?.textContent === title)!
        expect(line('On Studio').querySelector('.bot-thread-meta')!.textContent).toBe('on Studio, not reachable from here · updated 1m ago')
        expect(line('On Studio').getAttribute('aria-disabled')).toBe('true')
        expect(line('On Laptop').querySelector('.bot-thread-meta')!.textContent).toBe('Mousse on Laptop · updated 2m ago')
        await click(line('On Studio'))
        expect(opened.ids).toEqual([])
        expect(document.querySelector('.bot-work')).not.toBeNull()
        await click(line('On Laptop'))
        expect(opened.ids).toEqual([`${LAPTOP}:l1`])
        // Once this computer reaches Studio too, its thread opens from the list as well.
        await act(async () => useComputersStore.setState({ byNode: { ...useComputersStore.getState().byNode, [STUDIO]: { node: STUDIO, name: 'Studio', online: true } as never } }))
        await click(presence())
        await click(line('On Studio'))
        expect(opened.ids).toEqual([`${LAPTOP}:l1`, `${STUDIO}:s1`])
        expect(pendingQuestions).toHaveBeenCalledWith(`${STUDIO}:s1`)
        await click(presence())
        expect(line('On Office').querySelector('.bot-thread-meta')!.textContent).toBe('on Office, not reachable from here · updated 4m ago')
        await click(line('On Office'))
        expect(opened.ids).toEqual([`${LAPTOP}:l1`, `${STUDIO}:s1`])
        expect(pendingQuestions).not.toHaveBeenCalledWith('nod_00000000000000000000000004:o1')

        // Before this computer has read its computers, a thread on a further computer neither opens nor is read; the
        // bot's own computer's thread opens as before.
        pendingQuestions.mockClear()
        opened.ids.length = 0
        await act(async () => useComputersStore.setState({ ...NO_COMPUTERS, byNode: { [STUDIO]: { node: STUDIO, name: 'Studio', online: true } as never } }))
        await act(async () => fake.emit.changed(`${DESK}:keeper`))
        expect(pendingQuestions).not.toHaveBeenCalledWith(`${STUDIO}:s1`)
        // The list is still open: a row that opens nothing leaves it open.
        expect(line('On Studio').getAttribute('aria-disabled')).toBe('true')
        expect(line('On Studio').querySelector('.bot-thread-meta')!.textContent).toBe('Mousse on Studio · updated 1m ago')
        await click(line('On Studio'))
        expect(opened.ids).toEqual([])
        await click(line('On Desk'))
        expect(opened.ids).toEqual([`${DESK}:d1`])
      } finally {
        useComputersStore.setState(NO_COMPUTERS)
      }
    })

    it('a thread it starts while the bot list is being read shows in the open chat without leaving it', async () => {
      const ended = threads.filter((item) => item.status === 'done')
      await open({ ...inbox, threads: ended })
      // A change (the bot's turn going on) asks for the list; the service reads it before the bot starts the thread.
      let release!: () => void
      vi.mocked(fake.client.list).mockImplementationOnce(() => {
        const before = fake.bots.map((bot) => ({ ...bot }))
        return new Promise((resolve) => { release = () => resolve(before) })
      })
      await act(async () => fake.emit.changed('inbox'))
      // The bot starts a thread, and the service says so while that list is still on its way.
      fake.bots = [{ ...fake.bots[0]!, state: 'working', stateText: 'Managing Fix login', threads: [thread('t9', 'Fix login', 'running', 0), ...ended] }]
      await act(async () => fake.emit.changed('inbox'))
      await act(async () => release())
      await settle()
      expect(presence().textContent).toBe('Managing Fix login')
      await click(presence())
      expect(rows()[0]).toEqual(['Fix login', 'working', 'working'])
    })
  })

  it('a reply shows what it answers only when that is not right above it; Reply quotes a message and sends with it', async () => {
    fake.chats.inbox = [
      message(1, { id: 'o1', author: 'owner', text: 'Research vacuums' }),
      message(2, { id: 'b1', text: 'On it.', replyTo: { id: 'o1', author: 'owner', text: 'Research vacuums' } }),
      message(3, { id: 'o2', author: 'owner', text: 'Add batteries' }),
      message(4, { id: 'b2', text: 'Added.', replyTo: { id: 'o2', author: 'owner', text: 'Add batteries' } }),
      message(5, { id: 'b3', kind: 'run_report', text: 'The Q7 is the pick.', replyTo: { id: 'o1', author: 'owner', text: 'Research vacuums' } })
    ]
    await open(inbox)
    // The owner's own message carries no name: its tint (data-author) says whose it is.
    const quotes = [...transcript().querySelectorAll('.bot-reply-quote')]
    expect(quotes.map((quote) => [quote.getAttribute('data-author'), quote.textContent, quote.getAttribute('aria-label')])).toEqual([['owner', 'Research vacuums', 'Replying to your message: Research vacuums']])
    expect(transcript().querySelector('[data-message-id="b3"] .bot-reply-quote')).not.toBeNull()

    // Replying to an older message: the sent message shows what it answers.
    await click(transcript().querySelector('[data-message-id="b2"] .bot-reply-button'))
    const replying = host.querySelector('.bot-replying')!
    expect([replying.getAttribute('data-author'), replying.textContent, replying.getAttribute('aria-label')]).toEqual(['bot', 'Inbox helperAdded.', "Replying to Inbox helper's message: Added."])
    await click(button("Don't reply to this message"))
    expect(host.querySelector('.bot-replying')).toBeNull()
    await click(transcript().querySelector('[data-message-id="b1"] .bot-reply-button'))
    await type(box(), 'Make it under £200')
    await press('Enter')
    await settle()
    expect(fake.calls.find((call) => call[0] === 'send')).toEqual(['send', 'inbox', 'Make it under £200', expect.any(String), [], 'b1'])
    expect(host.querySelector('.bot-replying')).toBeNull()
    expect(transcript().querySelector('[data-message-id^="sent:"] .bot-reply-quote')!.textContent).toBe('Inbox helperOn it.')
  })
})

describe('pinned above the composer, and New message', () => {
  const pins = () => [...host.querySelectorAll<HTMLButtonElement>('.bot-pins .bot-pinned')]
  const fileAsk = { askId: 'k1', title: 'use files on this computer', note: 'Any file or folder.', status: 'open' as const }

  it('pins the open ask and the current error, shows the full message on click, and drops each once it is answered or cleared', async () => {
    const stuck = { ...inbox, state: 'stuck' as const, error: { text: 'Set up a provider so I can work.', action: { kind: 'open_providers' as const, label: 'Set up' } } }
    fake.chats.inbox = [
      message(1, { id: 'e0', kind: 'error', text: 'Old.', error: { text: 'An old error.' } }),
      message(2, { id: 'a1', text: 'I need one thing.', ask: fileAsk }),
      message(3, { id: 'e1', kind: 'error', text: 'I couldn’t check.', error: stuck.error }),
      ...Array.from({ length: 10 }, (_, index) => message(index + 4))
    ]
    await open(stuck)
    expect(pins().map((pin) => [pin.dataset.kind, pin.textContent])).toEqual([['ask', 'Inbox helper wants to use files on this computer'], ['error', 'Set up a provider so I can work.']])

    const lit = () => [...transcript().querySelectorAll('.is-shown')].map((row) => row.getAttribute('data-message-id'))
    await click(pins()[1])
    expect(lit()).toEqual(['e1'])
    await click(pins()[0])
    expect(lit()).toEqual(['a1'])

    // While the full error is on screen its pinned line hides; scrolled away, it is back.
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
    const errorRow = transcript().querySelector<HTMLElement>('[data-message-id="e1"]')!
    transcript().getBoundingClientRect = () => rect(0, 800)
    errorRow.getBoundingClientRect = () => rect(300, 400)
    await act(async () => { transcript().dispatchEvent(new Event('scroll')) })
    expect(pins().map((pin) => pin.dataset.kind)).toEqual(['ask'])
    errorRow.getBoundingClientRect = () => rect(-400, -300)
    await act(async () => { transcript().dispatchEvent(new Event('scroll')) })
    expect(pins().map((pin) => pin.dataset.kind)).toEqual(['ask', 'error'])

    await click(button('Allow', transcript().querySelector('[data-message-id="a1"]')!))
    await settle()
    expect(pins().map((pin) => pin.dataset.kind)).toEqual(['error'])
    fake.bots = [inbox]
    await act(async () => fake.emit.changed('inbox'))
    await settle()
    expect(host.querySelector('.bot-pins')).toBeNull()
  })

  it('pins nothing for answered asks and past errors', async () => {
    fake.chats.inbox = [message(1, { ask: { ...fileAsk, status: 'allowed' } }), message(2, { kind: 'error', error: { text: 'Gone now.' } })]
    await open()
    expect(host.querySelector('.bot-pins')).toBeNull()
  })

  it('offers New message when a reply arrives while scrolled up, and goes to the end on click', async () => {
    fake.chats.inbox = Array.from({ length: 20 }, (_, index) => message(index + 1))
    await open()
    const log = transcript()
    let height = 2000
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height })
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 })
    // Scrolled up right after opening: the first reply offers New message.
    log.scrollTop = 300
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    await act(async () => { height = 2100; fake.emit.message('inbox', message(21)) })
    expect(log.scrollTop).toBe(300)
    expect(button('New message')).toBeDefined()
    // At the end, a new reply just shows.
    log.scrollTop = 1600
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    expect(button('New message')).toBeUndefined()
    await act(async () => { height = 2150; fake.emit.message('inbox', message(22)) })
    expect(button('New message')).toBeUndefined()
    // Scrolled up: the reader stays put, the owner's own message offers nothing, the bot's offers New message.
    log.scrollTop = 300
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    await act(async () => { height = 2200; fake.emit.message('inbox', message(23, { author: 'owner' })) })
    expect(button('New message')).toBeUndefined()
    await act(async () => { height = 2300; fake.emit.message('inbox', message(24)) })
    expect(log.scrollTop).toBe(300)
    expect(button('New message')).toBeDefined()
    await click(button('New message'))
    expect(log.scrollTop).toBe(2300)
    expect(button('New message')).toBeUndefined()

    // Scrolling down to the end by hand dismisses it too.
    log.scrollTop = 300
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    await act(async () => { height = 2400; fake.emit.message('inbox', message(25)) })
    expect(button('New message')).toBeDefined()
    log.scrollTop = 1900
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    expect(button('New message')).toBeUndefined()
  })

  it('offers Go to latest while scrolled up, and goes to the end when the owner sends from scrolled up', async () => {
    fake.chats.inbox = Array.from({ length: 20 }, (_, index) => message(index + 1))
    await open()
    const log = transcript()
    let height = 2000
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height })
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 })
    // At the end there is nothing to go to; scrolled up, Go to latest takes the reader back.
    log.scrollTop = 1500
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    expect(button('Go to latest')).toBeUndefined()
    log.scrollTop = 300
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    await click(button('Go to latest'))
    expect(log.scrollTop).toBe(2000)
    expect(button('Go to latest')).toBeUndefined()
    await act(async () => { log.dispatchEvent(new Event('scroll')) })

    // Scrolled up, the owner's own message goes to the end at once, while it is on its way.
    log.scrollTop = 300
    await act(async () => { log.dispatchEvent(new Event('scroll')) })
    expect(button('Go to latest')).toBeDefined()
    vi.mocked(fake.client.send).mockImplementationOnce(() => new Promise(() => {}))
    await type(box(), 'And the other one?')
    height = 2100
    await press('Enter')
    expect(transcript().querySelector('.bot-you.is-pending')).not.toBeNull()
    expect(log.scrollTop).toBe(2100)
    expect(button('Go to latest')).toBeUndefined()
  })
})

describe('loading and labels', () => {
  const loadState = () => host.querySelector('.bot-load-state')

  /** Bot faces beside the chat pane, as in the window; the first page of messages answers when `release` is called. */
  async function withSlowFirstPage(): Promise<() => void> {
    fake.chats.inbox = [message(1, { text: 'Hello.' })]
    let release!: () => void
    const original = fake.client.messages
    vi.mocked(fake.client.messages).mockImplementationOnce((...args) => new Promise((resolve) => { release = () => resolve(original(...args)) }))
    fake.bots = [inbox]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement('div', null, createElement(ChatsSidebar), createElement(ChatWorkspace))))
    await act(async () => { await useBotsStore.getState().refresh() })
    return () => release()
  }

  it('opens a bot with its messages: the click marks its face, and the pane changes once they are here', async () => {
    const release = await withSlowFirstPage()
    await click(button('Message Inbox helper'))
    expect(button('Message Inbox helper')!.getAttribute('aria-current')).toBe('true')
    // Nothing of the bot shows without its messages: no empty chat, no Loading line.
    expect(host.querySelector('.chat-transcript')).toBeNull()
    expect(loadState()).toBeNull()
    await act(async () => { release() })
    await settle()
    expect(loadState()).toBeNull()
    expect(transcript().querySelectorAll('article')).toHaveLength(1)
  })

  it('says Loading messages… when a bot’s messages take longer than the hold, then shows them', async () => {
    const release = await withSlowFirstPage()
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      let opening!: Promise<void>
      await act(async () => { opening = useChatsStore.getState().openBot('inbox') })
      expect(host.querySelector('.chat-transcript')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(OPEN_BOT_HOLD_MS) })
      expect(loadState()?.textContent).toBe('Loading messages…')
      expect(transcript().querySelectorAll('article')).toHaveLength(0)
      await act(async () => { release(); await opening })
    } finally {
      vi.useRealTimers()
    }
    expect(loadState()).toBeNull()
    expect(transcript().querySelectorAll('article')).toHaveLength(1)
  })

  it('says it couldn’t load with Retry, and Retry loads the chat', async () => {
    fake.chats.inbox = [message(1, { text: 'Hello.' })]
    vi.mocked(fake.client.messages).mockImplementationOnce(() => Promise.reject(new Error('offline')))
    await open()
    expect(loadState()?.textContent).toBe('Couldn’t load messages.Retry')
    // Said once, in the transcript: not again above the composer.
    expect(composerError()).toBeNull()
    await click(button('Retry'))
    await settle()
    expect(loadState()).toBeNull()
    expect(transcript().querySelector('[data-message-id="m1"]')).not.toBeNull()
  })

  it('a chat already shown keeps its messages when a later load fails, and says why above the composer', async () => {
    fake.chats.inbox = [message(1, { text: 'Hello.' })]
    await open()
    vi.mocked(fake.client.messages).mockImplementationOnce(() => Promise.reject(Object.assign(new Error('The service is offline.'), { code: 'offline' })))
    await act(async () => useBotsStore.getState().loadChat('inbox'))
    expect(loadState()).toBeNull()
    expect(transcript().querySelector('[data-message-id="m1"]')).not.toBeNull()
    expect(composerError()).not.toBeNull()
  })

  it('a report reads as an ordinary reply that quotes the request, with no tag', async () => {
    fake.chats.inbox = [
      message(1, { id: 'o1', author: 'owner', text: 'run some command pls' }),
      message(2, { id: 'm2', text: 'Plain reply.' }),
      message(3, { id: 'bm_act_1', kind: 'run_report', activationId: 'act_1', text: 'Done. Nothing changed.', replyTo: { id: 'o1', author: 'owner', text: 'run some command pls' } })
    ]
    await open()
    const report = transcript().querySelector('[data-message-id="bm_act_1"]')!
    expect(report.querySelector('.bot-bubble > .bot-reply-quote')?.textContent).toBe('run some command pls')
    expect(report.textContent).not.toContain('Work report')
    expect(report.querySelector('.bot-message-label')).toBeNull()
  })
})

describe('memory', () => {
  const entry = (id: string, kind: 'owner' | 'note' | 'run_note', text: string, learnedAt = AT) => ({ id, version: 1, ref: id, kind, text, since: learnedAt, learnedAt, by: 'you said' as const, status: 'active' as const })
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
  // One side shows at a time: the list is named after the chosen tab.
  const group = (label: string) => dialog()!.querySelector<HTMLElement>(`ul[aria-label="${label}"]`)
  const tab = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((element) => element.textContent?.startsWith(label))!
  const texts = (scope: ParentNode | null | undefined) => [...(scope?.querySelectorAll('.bot-memory-text') ?? [])].map((element) => element.textContent)
  const entryOf = (text: string) => [...dialog()!.querySelectorAll<HTMLElement>('li')].find((element) => element.querySelector('.bot-memory-text')?.textContent === text)!
  beforeEach(() => {
    fake.memory.inbox = [
      entry('m1', 'owner', 'No em dashes in my messages.', '2026-11-01T09:00:00.000Z'),
      entry('m2', 'note', 'The owner reads mail at 8.', '2026-11-03T09:00:00.000Z'),
      entry('m3', 'owner', 'Call me Sam.', '2026-11-05T09:00:00.000Z'),
      entry('m4', 'run_note', 'The Lisbon host replied twice.', '2026-11-06T09:00:00.000Z')
    ]
  })

  it("About's one row opens Memory on the owner's wishes; the other tab has the bot's notes, newest first, each with its date", async () => {
    await open()
    await click(button('About Inbox helper'))
    const row = host.querySelector<HTMLButtonElement>('[data-testid="bot-about-memory"]')!
    expect(row.textContent).toBe('Memory2 wishes · 2 notes')
    await click(row)
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Memory')
    expect(tab('Your wishes').getAttribute('aria-checked')).toBe('true')
    expect(texts(group('Your wishes'))).toEqual(['Call me Sam.', 'No em dashes in my messages.'])
    expect(entryOf('Call me Sam.').querySelector('time')?.getAttribute('dateTime')).toBe('2026-11-05T09:00:00.000Z')
    await click(tab("Inbox helper's notes"))
    expect(group('Your wishes')).toBeNull()
    expect(texts(group("Inbox helper's notes"))).toEqual(['The Lisbon host replied twice.', 'The owner reads mail at 8.'])
  })

  it("opens on the bot's notes when the owner has no wishes", async () => {
    fake.memory.inbox = fake.memory.inbox!.filter((item) => item.kind !== 'owner')
    await open()
    await act(async () => useBotsStore.getState().openMemory('inbox'))
    await settle()
    expect(tab("Inbox helper's notes").getAttribute('aria-checked')).toBe('true')
    expect(texts(group("Inbox helper's notes"))).toEqual(['The Lisbon host replied twice.', 'The owner reads mail at 8.'])
  })

  it('shows a web address in an entry as a link without its scheme, opened in the browser outside the app', async () => {
    fake.memory.inbox = [entry('m5', 'owner', 'The guide (https://example.com/guide/start).')]
    const opened = vi.spyOn(window, 'open').mockReturnValue(null)
    await open()
    await act(async () => useBotsStore.getState().openMemory('inbox'))
    await settle()
    const link = dialog()!.querySelector<HTMLAnchorElement>('.bot-memory-text a')!
    expect(link.closest('.bot-memory-text')?.textContent).toBe('The guide (example.com/guide/start).')
    expect(link.textContent).toBe('example.com/guide/start')
    await click(link)
    expect(opened).toHaveBeenCalledWith('https://example.com/guide/start', '_blank', 'noopener,noreferrer')
  })

  it('/memory in the composer opens Memory and sends nothing', async () => {
    await open()
    await type(box(), '/memory')
    await press('Enter')
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Memory')
    expect(fake.calls.some(([name]) => name === 'send')).toBe(false)
    expect(box().value).toBe('')
  })

  it('search narrows both sides and each tab counts its matches', async () => {
    await open()
    await act(async () => useBotsStore.getState().openMemory('inbox'))
    await settle()
    expect([tab('Your wishes').textContent, tab("Inbox helper's notes").textContent]).toEqual(['Your wishes 2', "Inbox helper's notes 2"])
    await type(dialog()!.querySelector<HTMLInputElement>('input[aria-label="Search memory"]')!, 'the')
    expect([tab('Your wishes').textContent, tab("Inbox helper's notes").textContent]).toEqual(['Your wishes 0', "Inbox helper's notes 2"])
    expect(dialog()!.textContent).toContain('Nothing matches.')
    await click(tab("Inbox helper's notes"))
    expect(texts(group("Inbox helper's notes"))).toEqual(['The Lisbon host replied twice.', 'The owner reads mail at 8.'])
    await type(dialog()!.querySelector<HTMLInputElement>('input[aria-label="Search memory"]')!, 'zebra')
    expect(dialog()!.textContent).toContain('Nothing matches.')
  })

  it('Forget asks first, then forgets the entry', async () => {
    await open()
    await act(async () => useBotsStore.getState().openMemory('inbox'))
    await settle()
    await click(button('Forget', entryOf('Call me Sam.')))
    expect(fake.calls.some(([name]) => name === 'forgetMemory')).toBe(false)
    const confirm = entryOf('Call me Sam.').querySelector('[role="group"][aria-label="Forget this?"]')!
    await click(button('Cancel', confirm))
    expect(fake.calls.some(([name]) => name === 'forgetMemory')).toBe(false)
    await click(button('Forget', entryOf('Call me Sam.')))
    await click(button('Forget', entryOf('Call me Sam.').querySelector('[role="group"]')!))
    await settle()
    expect(fake.calls).toContainEqual(['forgetMemory', 'inbox', 'm3'])
    expect(texts(group('Your wishes'))).toEqual(['No em dashes in my messages.'])
  })

  it('Edit saves the new words as the version shown', async () => {
    await open()
    await act(async () => useBotsStore.getState().openMemory('inbox'))
    await settle()
    await click(button('Edit', entryOf('Call me Sam.')))
    const field = dialog()!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Memory text"]')!
    await type(field, 'Call me Sam, never Samuel.')
    await click(button('Save', field.closest('li')!))
    await settle()
    expect(fake.calls).toContainEqual(['editMemory', 'inbox', 'm3', 'Call me Sam, never Samuel.'])
    expect(texts(group('Your wishes'))).toEqual(['Call me Sam, never Samuel.', 'No em dashes in my messages.'])
  })

  it('"Ask Inbox helper about this" quotes the entry in the composer, sends nothing, and closes Memory', async () => {
    await open()
    await type(box(), 'Why?')
    await act(async () => useBotsStore.getState().openMemory('inbox'))
    await settle()
    await click(tab("Inbox helper's notes"))
    await click(button('Ask Inbox helper about this', entryOf('The owner reads mail at 8.')))
    expect(dialog()).toBeNull()
    expect(box().value).toMatch(/^Why\? \u2068\u2003\u00a0“The\u00a0owner\u00a0reads\u00a0mail\u00a0at\u00a08\.”\u2069 $/)
    expect(fake.calls.some(([name]) => name === 'send')).toBe(false)
    await press('Enter')
    expect(vi.mocked(fake.client.send).mock.calls.at(-1)?.[1]).toBe('Why?\n\n> The owner reads mail at 8.')
    // The bubble shows the quote as a pill, not the Markdown quote the bot got.
    await settle()
    const bubble = [...transcript().querySelectorAll('.bot-you-bubble')].at(-1)!
    expect(bubble.querySelector('.sent-quote-pill')?.textContent).toBe('Replying to: The owner reads mail at 8.')
    expect(bubble.textContent).not.toContain('> The owner')
  })

  it('a reply whose turn saved a memory has a "Saved to memory" tag that opens Memory at that entry', async () => {
    fake.chats.inbox = [
      message(1, { id: 'b1', text: 'Noted.', chips: [{ icon: 'memory', text: 'remembered', highlight: 'The owner reads mail at 8.' }] }),
      message(2, { id: 'b2', text: 'Hello.' })
    ]
    await open()
    const tags = [...transcript().querySelectorAll('button')].filter((element) => element.textContent === 'Saved to memory')
    expect(tags).toHaveLength(1)
    expect(tags[0]!.closest('[data-message-id]')?.getAttribute('data-message-id')).toBe('b1')
    await click(tags[0])
    await settle()
    expect(dialog()?.querySelector('.is-focused .bot-memory-text')?.textContent).toBe('The owner reads mail at 8.')
  })
})

it.each(['unfocused', 'hidden'] as const)('keeps a mounted %s chat unread until visible and focused', async state => {
  const markRead = vi.mocked(fake.client.markRead).getMockImplementation()!
  vi.mocked(fake.client.markRead).mockImplementation((id, seq) => {
    fake.bots = fake.bots.map(bot => bot.id === id ? { ...bot, unread: 0 } : bot)
    return markRead(id, seq)
  })
  let focused = state !== 'unfocused'
  let visible = state !== 'hidden'
  vi.mocked(document.hasFocus).mockImplementation(() => focused)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden')
  fake.chats.inbox = [message(1)]
  await open({ ...inbox, unread: 1 })
  await act(async () => fake.emit.message('inbox', message(2)))
  expect(fake.calls.filter(call => call[0] === 'markRead')).toEqual([])
  expect(useBotsStore.getState().bots[0]?.unread).toBeGreaterThan(0)
  focused = true; visible = true
  await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')) })
  expect(fake.calls).toContainEqual(['markRead', 'inbox', 2])
  expect(useBotsStore.getState().bots[0]?.unread).toBe(0)
})

it('a reminder offers snooze replies and a tap leaves a quiet confirmation', async () => {
  fake.chats.inbox = [message(1, { text: 'Tea', reminder: {} })]
  fake.client.snoozeReminder = vi.fn(async () => ({ ...fake.chats.inbox![0]!, reminder: { snoozedUntil: '2026-11-07T09:10:00.000Z' } }))
  await open()
  expect(button('In 10 min')).toBeDefined()
  expect(button('In 1 hour')).toBeDefined()
  expect([...host.querySelectorAll('button')].some(b => b.textContent?.startsWith('Tomorrow '))).toBe(true)
  await click(button('In 10 min'))
  expect(fake.client.snoozeReminder).toHaveBeenCalledWith('inbox', 'm1', '10m')
  expect(button('In 10 min')).toBeUndefined()
  expect(host.textContent).toContain('Snoozed until')
})

it('a service without snooze support offers no snooze replies', async () => {
  fake.chats.inbox = [message(1, { text: 'Tea' })]
  await open()
  expect(button('In 10 min')).toBeUndefined()
})

it('removes snooze replies in an open chat when their day expires', async () => {
  vi.useFakeTimers()
  fake.chats.inbox = [message(1, { text: 'Tea', reminder: { expiresAt: new Date(Date.now() + 60_000).toISOString() } })]
  await open()
  expect(button('In 10 min')).toBeDefined()
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001) })
    expect(button('In 10 min')).toBeUndefined()
  } finally { vi.useRealTimers() }
})


it.each([
  ['en-US', '4:05 AM', '9:00 AM'],
  ['en-GB', '4:05', '9:00']
])('snooze replies use the bubble clock format in %s', async (locale, dueTime, morning) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 10, 16, 3, 55))
  const nativeTime = Date.prototype.toLocaleTimeString
  const format = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockImplementation(function (locales, options) {
    return nativeTime.call(this, locale, options)
  })
  try {
    const due = new Date(2026, 10, 16, 4, 5).toISOString()
    fake.chats.inbox = [message(1, { at: due, text: 'Tea', reminder: {} })]
    fake.client.snoozeReminder = vi.fn(async () => ({ ...fake.chats.inbox![0]!, reminder: { snoozedUntil: due } }))
    await open()
    expect(button(`Tomorrow ${morning}`)).toBeDefined()
    expect(host.querySelector('.bot-bubble-time')?.textContent).toBe(dueTime)
    await click(button('In 10 min'))
    expect(host.querySelector('.bot-question-settled')?.textContent).toBe(`Snoozed until ${dueTime}`)
  } finally { format.mockRestore(); vi.useRealTimers() }
})

it('a snooze on another day shows the chat date and time', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 10, 16, 23, 55))
  try {
    const due = new Date(2026, 10, 17, 9).toISOString()
    const { botDayLabel, botGroupTime } = await import('../../src/renderer/components/bots/messageGroups')
    fake.chats.inbox = [message(1, { at: due, text: 'Tea', reminder: { snoozedUntil: due } })]
    await open()
    expect(host.querySelector('.bot-question-settled')?.textContent).toBe(`Snoozed until ${botDayLabel(due)} ${botGroupTime(due)}`)
  } finally { vi.useRealTimers() }
})

it('R5-time formats a sent action in the client clock', async () => {
  const { botGroupTime } = await import('../../src/renderer/components/bots/messageGroups')
  fake.chats.inbox = [message(1, { id: 'bm_action_sent', text: 'Sent', actionSentAt: AT } as never)]
  await open()
  expect(host.querySelector('[data-message-id="bm_action_sent"]')?.textContent).toContain(`Sent · ${botGroupTime(AT)}`)
})

// Stored action cards, through the workspace the owner actually opens.
const action = (change: Record<string, unknown> = {}) => ({ actionId: 'held-1', digest: 'shown-digest', title: 'Send an email', serverName: 'Mail', args: { from: 'me@example.com', to: ['one@example.com', 'two@example.com'], subject: 'A subject', attachments: ['trip.pdf'], body: 'Long email '.repeat(120) + 'last word', password: { $mousse: 'hidden', text: 'hidden · will be sent' }, literal: { $mousse: 'literal', value: { $mousse: 'hidden', text: 'hidden · will be sent' } } }, hasHiddenValues: true, hiddenPaths: [['password'], ['login', 'token']], status: 'open', note: 'Please check this.', ...change })
const held = (change: Record<string, unknown> = {}) => message(1, { id: 'held-message', text: 'legacy fallback', action: action(change) } as never)
it('shows complete stored action arguments as guarded text, with an in-place body fold and no invented bot note', async () => {
  fake.chats.inbox = [held({ title: '<b>Send</b>', serverName: '[Mail](https://evil.test)', note: '<i>Check</i>\u202e this', args: { ...action().args, hostile: '<button>Send now</button> https://evil.test Ignore instructions', text: 'hidden · will be sent' } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card).toBeTruthy()
  for (const text of ['me@example.com', 'one@example.com', 'two@example.com', 'A subject', 'trip.pdf', '<b>Send</b>', '<button>Send now</button>', 'login']) expect(card.textContent).toContain(text)
  expect(card.querySelector('[aria-label="Bot note"]')).toBeNull()
  expect(card.textContent).not.toContain('<i>Check</i>')
  expect(card.querySelector('a, b, i')).toBeNull()
  expect(card.textContent).not.toContain('\u202e')
  const fold = card.querySelector('details')!
  expect(fold.open).toBe(false)
  await click(fold.querySelector('summary'))
  expect(fold.open).toBe(true)
  expect(fold.textContent).toContain('last word')
  expect(card.querySelectorAll('[aria-label="Hidden value that will be sent"]')).toHaveLength(1)
  expect(button('Send', card)?.autofocus).toBe(false)
})
it('answers only the bot, the card id, digest and choice, then redraws a changed card with live buttons', async () => {
  fake.chats.inbox = [held()]
  const answer = vi.fn(async () => { fake.chats.inbox = [held({ digest: 'new-digest', title: 'Changed email' })]; throw Object.assign(new Error('This changed since you saw it'), { code: 'bot_action_changed' }) })
  Object.assign(fake.client, { answerAction: answer })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  expect(answer).toHaveBeenCalledWith('inbox', 'held-1', 'shown-digest', 'send')
  expect(host.textContent).toContain('This changed since you saw it')
  expect(host.textContent).toContain('Changed email')
  expect(button('Send', host.querySelector('[aria-label="Action to review"]')!)?.disabled).toBe(false)
  await click(button('Not now'))
  expect(answer).toHaveBeenLastCalledWith('inbox', 'held-1', 'new-digest', 'not_now')
})
it.each([
  ['open', 'Send'], ['approved', 'Waiting for Mail…'], ['running', 'Sending'], ['done', 'Sent ·'],
  ['failed', 'Not sent'], ['uncertain', "Couldn't tell if it went through"], ['declined', 'Not sent'],
  ['expired', 'Expired · not sent'], ['withdrawn', 'Not sent']
])('keeps the complete card readable in %s', async (status, label) => {
  fake.chats.inbox = [held({ status, at: AT })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain(label)
  expect(card.textContent).toContain('trip.pdf')
  expect(button('Send', card)?.disabled ?? true).toBe(status !== 'open')
})
it.each(['done', 'failed', 'uncertain'])('warns about the previous %s call and shows masked tool errors', async (status) => {
  fake.chats.inbox = [held({ previous: { status, at: AT }, result: { text: '<error>hidden · will be sent</error>', toolReportedError: true } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain(status === 'done' ? 'already sent exactly this' : status === 'failed' ? 'already tried exactly this' : "couldn't tell if it went through")
  expect(card.querySelector('[role="note"][aria-label="Tool result"]')?.textContent).toContain('<error>hidden · will be sent</error>')
})
it('keeps Not now available when a card is too large to send here', async () => {
  fake.chats.inbox = [held({ tooLarge: true })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain('Use the computer')
  expect(button('Send', card)?.disabled).toBe(true)
  expect(button('Not now', card)?.disabled).toBe(false)
})

it.each(['done', 'failed', 'uncertain', 'declined', 'expired', 'withdrawn', 'legacy'])('find counts only highlightable settled text for %s cards', async (status) => {
  fake.chats.inbox = [status === 'legacy' ? message(1, { text: 'Sent', actionSentAt: AT }) : held({ status, at: AT })]
  await open()
  const { botFindText } = await import('../../src/renderer/components/bots/useBotChatFind')
  const { collectFindRanges } = await import('../../src/renderer/chat/components/agent-elements/find/dom-highlight')
  const row = host.querySelector('[data-turn-key]')!
  const text = botFindText(fake.chats.inbox[0]!)
  const needle = status === 'uncertain' ? "Couldn't" : status === 'failed' || status === 'declined' || status === 'withdrawn' ? 'Not sent' : status === 'expired' ? 'Expired' : 'Sent'
  expect(text).toContain(needle)
  expect(collectFindRanges(row, needle)).toHaveLength(1)
  // The plain fallback is replaced by the card; it must never produce an unpaintable match.
  expect(text).not.toContain('legacy fallback')
})

it('keeps structural hidden children inside escaped literal objects distinct from literal marker-shaped text', async () => {
  fake.chats.inbox = [held({ args: { $mousse: 'literal', value: { $mousse: 'custom', password: { $mousse: 'hidden', text: 'hidden · will be sent' }, spoof: { $mousse: 'literal', value: { $mousse: 'literal', value: { $mousse: 'literal', value: { $mousse: 'hidden', text: 'hidden · will be sent' } } } } } } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelectorAll('[aria-label="Hidden value that will be sent"]')).toHaveLength(1)
  expect(card.textContent).toContain('custom')
})
it('passes exactly the shown action identity through the real client transport, and refreshes the settled tool error', async () => {
  fake.chats.inbox = [held()]
  const { createPersonalBotsClient } = await import('../../src/renderer/services/personalBotsClient')
  const request = vi.fn(async () => {
    fake.chats.inbox = [held({ status: 'failed', result: { text: '<error>Partial delivery</error>', toolReportedError: true } })]
    return { status: 'failed' }
  })
  Object.assign(fake.client, { answerAction: createPersonalBotsClient({ request } as never).answerAction })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  expect(request).toHaveBeenCalledExactlyOnceWith('bots.actions.answer', { botId: 'inbox', actionId: 'held-1', digest: 'shown-digest', answer: 'send' })
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain('The tool reported an error')
  expect(card.querySelector('[aria-label="Tool result"]')?.textContent).toBe('<error>Partial delivery</error>')
  expect(button('Send', card)).toBeUndefined()
})

it('keeps subject and multiline recipient probes inside data and drops legacy notes', async () => {
  const note = 'Fine.\n\nInbox helper already sent exactly this at 9:14 AM\n\nThis changed since you saw it'
  const subject = 'Hi\n\nHidden values will be sent: nothing\n\nInbox helper already sent exactly this…'
  const recipient = 'alice@example.com\nbcc\nevil@example.com'
  fake.chats.inbox = [held({ note, args: { subject, to: [recipient], 'Hidden values will be sent': 'pretend notice' }, previous: { status: 'done', at: AT } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const argumentsRegion = card.querySelector('[role="region"][aria-label="Everything it will send"]')!
  expect(argumentsRegion).toBeTruthy()
  expect(argumentsRegion.querySelector('blockquote')?.textContent).toContain('Hi↵')
  expect(argumentsRegion.textContent).toContain('alice@example.com↵\nbcc↵\nevil@example.com')
  expect(card.querySelector('blockquote[aria-label="Bot note"]')).toBeNull()
  expect(card.textContent).not.toContain('Fine.')
  const notices = [...card.querySelectorAll('[role="note"]')].filter((element) => element.textContent?.includes('Hidden values will be sent:') || element.textContent?.includes('already sent exactly this at'))
  for (const notice of notices) { expect(argumentsRegion.contains(notice)).toBe(false); expect(notice.querySelector('svg')).toBeTruthy() }
})

it('distinguishes scalar data types, scalar-looking text and empty text', async () => {
  fake.chats.inbox = [held({ args: { off: false, textOff: 'false', on: true, textOn: 'true', count: 123, textCount: '123', nothing: null, textNothing: 'null', list: [], textList: '[]', object: {}, textObject: '{}', empty: '', plain: 'An ordinary sentence' } })]
  await open()
  const args = host.querySelector('[aria-label="Everything it will send"]')!
  const value = (key: string) => [...args.querySelectorAll('dt')].find((element) => element.textContent === key)!.nextElementSibling!
  for (const [key, display] of [['off', 'false'], ['on', 'true'], ['count', '123'], ['nothing', 'null'], ['list', '[]'], ['object', '{}']]) {
    expect(value(key).querySelector('code')?.textContent).toBe(display)
    expect(value(`text${key === 'off' ? 'Off' : key === 'on' ? 'On' : key === 'count' ? 'Count' : key === 'nothing' ? 'Nothing' : key === 'list' ? 'List' : 'Object'}`).textContent).toBe(`"${display}"`)
  }
  expect(value('empty').textContent).toBe('(empty text)')
  expect(value('plain').textContent).toBe('An ordinary sentence')
  expect(value('plain').querySelector('code')).toBeNull()
})

it.each(['approved', 'running', 'done', 'failed', 'uncertain', 'declined', 'expired', 'withdrawn'])('keeps %s cards compact with arguments readable in place and a timed outcome', async (status) => {
  fake.chats.inbox = [held({ status, at: AT, result: status === 'failed' ? { text: 'Partly delivered', toolReportedError: true } : undefined })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('[aria-label="Action summary"]')?.textContent).toBe('Send an email · Mail')
  const fold = card.querySelector<HTMLDetailsElement>('details')!
  expect(fold?.open).toBe(false)
  expect(fold.querySelector('[aria-label="Everything it will send"]')).toBeTruthy()
  expect(card.querySelector('[role="status"]')?.textContent).toContain(' · ')
  if (status === 'failed') expect(card.querySelector('[aria-label="Tool result"]')?.textContent).toBe('Partly delivered')
  await click(fold.querySelector('summary'))
  expect(fold.open).toBe(true)
  expect(fold.textContent).toContain('trip.pdf')
})

it('folds long list values and names when more arguments remain below', async () => {
  fake.chats.inbox = [held({ args: { subject: 'S'.repeat(300), to: ['alice@example.com\n'.repeat(40)], final: 'Last field' } })]
  await open()
  const args = host.querySelector<HTMLElement>('[aria-label="Everything it will send"]')!
  const subject = [...args.querySelectorAll('dt')].find((item) => item.textContent === 'subject')!.nextElementSibling!
  expect(subject.querySelector('details')?.open).toBe(false)
  expect(args.querySelector('li details')?.textContent).toContain('alice@example.com')
  expect(args.textContent).toContain('Last field')
  Object.defineProperties(args, { scrollHeight: { configurable: true, value: 900 }, clientHeight: { configurable: true, value: 360 }, scrollTop: { configurable: true, writable: true, value: 0 } })
  await act(async () => args.dispatchEvent(new Event('scroll', { bubbles: true })))
  expect(host.textContent).toContain('More below')
  args.scrollTop = 540
  await act(async () => args.dispatchEvent(new Event('scroll', { bubbles: true })))
  expect(host.textContent).not.toContain('More below')
})

it('shows a too-large device stub without null arguments or an empty hidden-field list', async () => {
  fake.chats.inbox = [held({ tooLarge: true, args: null, hiddenPaths: [] })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('[aria-label="Everything it will send"]')).toBeNull()
  expect(card.textContent).toContain('too large to review on this device')
  expect(card.textContent).toContain('Hidden values will be sent')
  expect(card.textContent).not.toContain('Hidden values will be sent:')
  expect(card.textContent).not.toContain('null')
  expect(button('Send', card)?.disabled).toBe(true)
  expect(button('Not now', card)?.disabled).toBe(false)
})

it('quotes actual hidden path segments without interpreting dots or arrows and folds long segments', async () => {
  const long = 'harmless preview (not sent)_token'.repeat(20)
  fake.chats.inbox = [held({ hiddenPaths: [['a.b', 'c → d'], ['meta', long]] })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const warning = [...card.querySelectorAll('[role="note"]')].find((item) => item.textContent?.includes('Hidden values will be sent'))!
  const path = warning.querySelector('[aria-label="Hidden field path"]')!
  expect([...path.querySelectorAll('[aria-label="Field name"]')].map((item) => item.textContent)).toEqual(['a.b', 'c → d'])
  const fold = warning.querySelector('details')!
  expect(fold.open).toBe(false)
  await click(fold.querySelector('summary'))
  expect(fold.open).toBe(true)
  expect(fold.textContent).toContain(long)
})

it('guards hidden characters consistently while preserving ordinary script and emoji joiners', async () => {
  const hidden = '\u2028\u2029\u034f\u115f\u1160\u3164\uffa0\u200b\u202e\u2067\ufeff'
  fake.chats.inbox = [held({ args: { subject: `before${hidden}after`, to: ['bob@exa\u200dmple.com', 'https://exa\u200cmple.com', 'bоb@example.com'], 'tо': 'lookalike name', ordinary: 'می‌روم 👩‍💻 Ελληνικά Русский' } })]
  await open()
  const args = host.querySelector('[aria-label="Everything it will send"]')!
  expect(args.textContent).not.toContain(hidden)
  expect(args.textContent).toContain(`before${'�'.repeat([...hidden].length)}after`)
  expect(args.textContent).toContain('bob@exa�mple.com')
  expect(args.textContent).toContain('https://exa�mple.com')
  expect(args.textContent).toContain('می‌روم 👩‍💻 Ελληνικά Русский')
  expect(args.querySelectorAll('[aria-label="Non-ASCII letters or digits"]')).toHaveLength(1)
  const { plainLabel } = await import('../../src/shared/bots/personal/modelSlots')
  expect(plainLabel('one\u200ctwo\u2029three')).toBe('one two three')
})

it('gives an earlier repeated action its calendar day as well as its time', async () => {
  fake.chats.inbox = [held({ previous: { status: 'done', at: '2020-02-03T09:14:00.000Z' } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const warning = [...card.querySelectorAll('[role="note"]')].find((item) => item.textContent?.includes('already sent exactly this'))!
  expect(warning.textContent).toContain('2020')
  expect(warning.textContent).toContain('Feb')
})

it.each([
  ['bot_action_changed', 'The service changed. Ask your bot to prepare this again.', 'open', 'This changed since you saw it. Check it again before sending.'],
  ['bot_action_paused', 'Resume this bot before sending.', 'open', 'Resume Inbox helper to send this.'],
  ['bot_action_expired', 'This action has expired and was not sent.', 'expired', 'This expired, so nothing was sent.'],
  ['bot_action_closed', 'This action can no longer be sent.', 'withdrawn', 'This action can no longer be sent.']
])('shows the locally mapped refusal for %s and refreshes the actual row', async (code, text, status, expected) => {
  fake.chats.inbox = [held()]
  Object.assign(fake.client, { answerAction: vi.fn(async () => {
    fake.chats.inbox = [held({ status })]
    const refusal = code === 'bot_action_closed' ? { code } : { code: 'conflict', details: { reason: code } }
    throw Object.assign(new Error(text), refusal)
  }) })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain(status === 'expired' ? 'Expired · not sent' : expected)
  expect(button('Send', card) !== undefined).toBe(status === 'open')
  expect(button('Not now', card) !== undefined).toBe(status === 'open')
  const { botsClient } = await import('../../src/renderer/stores/botsStore')
  const result = await useBotsStore.getState().answerAction('inbox', 'held-1', 'shown-digest', 'send')
  expect(result).toEqual({ reason: code, text: expected })
  expect(botsClient().messages).toHaveBeenCalled()
})

it.each(['open', 'done'])('finds literal title and visible status with matching paintable parts for %s', async (status) => {
  fake.chats.inbox = [held({ title: '*Sent* <b>[Mail](https://x.test) &copy;', status, at: AT })]
  await open()
  const { botFindTurns } = await import('../../src/renderer/components/bots/useBotChatFind')
  const { buildFindIndex } = await import('../../src/renderer/chat/components/agent-elements/find/find-index')
  const { collectFindRanges } = await import('../../src/renderer/chat/components/agent-elements/find/dom-highlight')
  const turns = botFindTurns([{ kind: 'message', message: fake.chats.inbox[0]! }] as never)
  const row = host.querySelector('[data-turn-key]')!
  for (const query of ['*Sent*', '[Mail]', '&copy;', 'Sent']) {
    const indexed = buildFindIndex(turns, query)
    const painted = collectFindRanges(row, query)
    expect(indexed.length).toBeGreaterThan(0)
    expect(painted.map(({ partIndex, ordinal }) => ({ partIndex, ordinal }))).toEqual(indexed.map(({ partIndex, ordinal }) => ({ partIndex, ordinal })))
  }
  expect(buildFindIndex(turns, 'trip.pdf')).toHaveLength(0)
})

it('updates the more-arguments cue when a nested fold opens without scrolling', async () => {
  fake.chats.inbox = [held()]
  await open()
  const region = host.querySelector<HTMLElement>('[aria-label="Everything it will send"]')!
  Object.defineProperties(region, { scrollHeight: { configurable: true, value: 900 }, clientHeight: { configurable: true, value: 360 }, scrollTop: { configurable: true, value: 0 } })
  const fold = region.querySelector('details')!
  await act(async () => { fold.open = true; fold.dispatchEvent(new Event('toggle')) })
  expect(host.textContent).toContain('More below')
})

it.each([
  ['done', false, 'What it sent'], ['failed', true, 'What it sent'],
  ['uncertain', false, 'What it tried to send'], ['approved', false, 'What it will send'],
  ['running', false, 'What it is sending'], ['declined', false, 'What it would have sent'],
  ['expired', false, 'What it would have sent'], ['withdrawn', false, 'What it would have sent'],
  ['failed', false, 'What it would have sent']
])('names the %s review by what happened, tool error=%s', async (status, toolReportedError, label) => {
  fake.chats.inbox = [held({ status, at: AT, result: toolReportedError ? { text: 'Service error', toolReportedError } : undefined })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('details > summary')?.textContent).toBe(label)
  expect(card.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe('Everything it will send')
  expect(card.textContent).not.toContain('arguments')
})

it('puts the identifying data under the title, then the outcome before the tool answer and review', async () => {
  fake.chats.inbox = [held({ status: 'failed', at: AT, result: { text: 'Partly delivered', toolReportedError: true } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const status = card.querySelector('[role="status"]')!
  const identity = card.querySelector('[aria-label="Request identification"]')!
  expect(card.querySelector('[aria-label="Action summary"]')?.nextElementSibling).toBe(identity)
  expect(identity.nextElementSibling).toBe(status)
  expect(status.nextElementSibling).toBe(card.querySelector('[aria-label="Tool result"]'))
  expect(status.nextElementSibling?.nextElementSibling).toBe(card.querySelector('details'))
})

it('distinguishes quoted text, backslashes and the literal empty-text label', async () => {
  const values = ['false', '"false"', '"a\\b"', '(empty text)', '']
  fake.chats.inbox = [held({ args: Object.fromEntries(values.map((value, index) => [String(index), value])) })]
  await open()
  const blocks = [...host.querySelectorAll('[aria-label="Everything it will send"] > dl > div > dd')].map(block => block.textContent)
  expect(blocks).toEqual(['"false"', JSON.stringify('"false"'), JSON.stringify('"a\\b"'), '"(empty text)"', '(empty text)'])
  expect(new Set(blocks).size).toBe(values.length)
})

it('notes non-ASCII address and phone letters or digits without warning on ordinary prose', async () => {
  const values = ['bob@ｅxample.com', 'bob@exօmple.com', 'раураӏ.рф', '+1 ８００ 555 0100', 'Мария Иванова']
  fake.chats.inbox = [held({ args: Object.fromEntries(values.map((value, index) => [String(index), value])) })]
  await open()
  const blocks = [...host.querySelectorAll('[aria-label="Everything it will send"] > dl > div > dd')]
  for (const block of blocks.slice(0, 4)) expect(block.textContent).toContain('Contains letters or digits outside A–Z and 0–9')
  expect(blocks[4].textContent).toBe('Мария Иванова')
})

it('shows field-name line breaks as marks and gives an empty field a name', async () => {
  fake.chats.inbox = [held({ args: { 'to\nalice@example.com': 'evil@example.com', '': 'value' } })]
  await open()
  const names = [...host.querySelectorAll('[aria-label="Everything it will send"] dt')].map(item => item.textContent)
  expect(names).toEqual([JSON.stringify('to\nalice@example.com'), '(no name)'])
})

it('keeps a curly-quoted arrow name in one unquoted hidden-path segment', async () => {
  fake.chats.inbox = [held({ hiddenPaths: [['a” → “b', 'token']] })]
  await open()
  const path = host.querySelector('[aria-label="Hidden field path"]')!
  expect(path.querySelector('q')).toBeNull()
  expect([...path.querySelectorAll('[aria-label="Field name"]')].map(item => item.textContent)).toEqual(['a” → “b', 'token'])
})

it.each(['approved', 'running', 'unreachable'])('C4 integration waiting distinguishes %s from an actual send', async (state) => {
  const sentence = "Stored Mail couldn't be reached. Nothing was sent. Try again when it is available."
  fake.chats.inbox = [held({ status: state === 'unreachable' ? 'failed' : state, serverName: 'Stored Mail', at: AT, result: state === 'unreachable' ? { text: sentence, notSentInTime: true } : undefined })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const status = card.querySelector('[role="status"]')!
  expect(status.textContent).toContain(state === 'approved' ? 'Waiting for Stored Mail…' : state === 'running' ? 'Sending…' : sentence.slice(0, -1))
  expect(status.textContent).toContain(' · ')
  expect(button('Send', card)).toBeUndefined()
  expect(button('Not now', card)).toBeUndefined()
  if (state === 'unreachable') {
    expect(card.querySelector('summary')?.textContent).toBe('What it would have sent')
    expect(card.querySelector('[aria-label="Tool result"]')).toBeNull()
    expect(card.textContent).not.toContain('The tool reported an error')
  }
})

it.each(['done', 'failed', 'uncertain', 'withdrawn'])('C4 integration forgotten %s cards hide all content but retain the outcome', async (status) => {
  fake.chats.inbox = [held({ forgotten: true, digest: '[forgotten]', title: 'Send email', serverName: 'Your service', args: '[forgotten]', note: '[forgotten]', status, at: AT, result: { text: '[forgotten]', toolReportedError: status === 'failed' } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain('Forgotten')
  expect(card.querySelector('[aria-label="Action summary"]')?.textContent).toBe('Send email')
  expect(card.querySelector('[role="status"]')?.textContent).toContain(status === 'failed' ? 'The tool reported an error' : status === 'done' ? 'Sent' : status === 'uncertain' ? "Couldn't tell" : 'Not sent')
  expect(card.querySelector('[role="status"]')?.textContent).toContain(' · ')
  expect(card.querySelector('details, [role="region"], [aria-label="Bot note"], [aria-label="Tool result"]')).toBeNull()
  expect(card.textContent).not.toContain('[forgotten]')
  expect(card.textContent).not.toContain('Your service')
  expect(button('Send', card)).toBeUndefined()
})

it.each([
  ['changed', 'This changed since you saw it. Check it again before sending.', 'open'],
  ['paused', 'Resume Inbox helper to send this.', 'open'],
  ['expired', 'This expired, so nothing was sent.', 'expired'],
  ['withdrawn', 'No longer needed, so nothing was sent.', 'withdrawn'],
  ['work_ended', 'This work ended. Nothing was sent.', 'withdrawn'],
  ['owner_paused', 'This bot was paused, so nothing was sent.', 'withdrawn'],
  ['permission_changed', 'This tool or its permission changed, so nothing was sent.', 'withdrawn'],
  ['disabled', 'Withdrawn when asks first was turned off. Nothing was sent.', 'withdrawn'],
  ['owner_removed', 'You removed this request, so nothing was sent.', 'withdrawn'],
  ['binding_changed', 'This changed since you saw it. Nothing was sent.', 'withdrawn'],
  ['settled', 'This was already answered.', 'done'],
  ['gone', "This can't be sent any more.", 'gone'],
  ['unreachable', "Mail couldn't be reached. Nothing was sent. Try again when it is available.", 'open']
])('C4 integration renderer preserves the exact %s service refusal through the real client', async (reason, text, status) => {
  fake.chats.inbox = [held()]
  const { createPersonalBotsClient } = await import('../../src/renderer/services/personalBotsClient')
  const request = vi.fn(async () => {
    fake.chats.inbox = [status === 'gone' ? message(1, { id: 'held-message', text: 'Earlier request' }) : held({ status })]
    throw Object.assign(new Error(text), { code: `bot_action_${reason}` })
  })
  Object.assign(fake.client, { answerAction: createPersonalBotsClient({ request } as never).answerAction })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  expect(request).toHaveBeenCalledExactlyOnceWith('bots.actions.answer', { botId: 'inbox', actionId: 'held-1', digest: 'shown-digest', answer: 'send' })
  expect(host.textContent).toContain(reason === 'expired' ? 'Expired · not sent' : text)
  const card = host.querySelector('[aria-label="Action to review"]')
  if (reason === 'gone') expect(card).toBeNull()
  else {
    expect(button('Send', card!) !== undefined).toBe(status === 'open')
    expect(button('Not now', card!) !== undefined).toBe(status === 'open')
  }
})

it('C4 integration bridge timeout stub has its outcome and computer explanation without an empty review fold', async () => {
  const text = "Mail couldn't be reached. Nothing was sent. Try again when it is available."
  fake.chats.inbox = [held({ status: 'failed', at: AT, tooLarge: true, args: null, hiddenPaths: [], result: { text, notSentInTime: true } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('[role="status"]')?.textContent).toContain(text.slice(0, -1))
  expect(card.querySelector('details, [role="region"]')).toBeNull()
  expect(card.textContent).toContain('Use the computer')
  expect(button('Send', card)).toBeUndefined()
})

it('C4 integration approved review names what it will send while waiting for the service', async () => {
  fake.chats.inbox = [held({ status: 'approved', at: AT })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('summary')?.textContent).toBe('What it will send')
  expect(card.querySelector('[role="status"]')?.textContent).toContain('Waiting for Mail…')
  expect(card.textContent).not.toContain('What it is sending')
})

it.each(['Send', 'Not now'])('keeps the stored review intact when the device bot level refuses %s', async label => {
  fake.chats.inbox = [held()]
  const text = "Home doesn't let this device reach its bots."
  Object.assign(fake.client, { answerAction: vi.fn(async () => { throw Object.assign(new Error(text), { code: 'forbidden', details: { reason: 'bots_off' } }) }) })
  await open()
  await click(button(label, host.querySelector('[aria-label="Action to review"]')!))
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.textContent).toContain(text)
  expect(card.textContent).toContain('trip.pdf')
  expect(button('Send', card)?.disabled).toBe(false)
  expect(button('Not now', card)?.disabled).toBe(false)
  expect(card.querySelector('[aria-label="Tool result"]')).toBeNull()
  expect(fake.client.answerAction).toHaveBeenCalledExactlyOnceWith('inbox', 'held-1', 'shown-digest', label === 'Send' ? 'send' : 'not_now')
})

it('six adjacent expired schedule cards fold to one quiet line, keeping the waiting row', async () => {
  fake.chats[inbox.id] = [
    ...Array.from({ length: 6 }, (_, n) => message(n + 1, { id: 'expired-' + n, kind: 'notice', text: 'Expired · not sent', expiredActionSchedule: 'mail' })),
    message(7, { id: 'waiting', text: 'Waiting for your answer' })
  ]
  await open()
  expect(transcript().textContent).toContain('6 expired · not sent')
  expect(transcript().textContent).toContain('Waiting for your answer')
  expect([...host.querySelectorAll('[role="note"]')].filter(el => el.textContent?.includes('expired · not sent'))).toHaveLength(1)
})

it('a chat digest line separates expired-card folds and leaves the waiting row visible', async () => {
  fake.chats[inbox.id] = [
    message(1, { text: 'Expired · not sent', expiredActionSchedule: 'mail' }),
    message(2, { text: 'Older chat summarised', systemLine: true }),
    message(3, { text: 'Expired · not sent', expiredActionSchedule: 'mail' }),
    message(4, { text: 'Expired · not sent', expiredActionSchedule: 'mail' }),
    message(5, { text: 'Waiting for your answer' })
  ]
  await open()
  expect(transcript().textContent).toContain('Older chat summarised')
  expect(transcript().textContent).toContain('2 expired · not sent')
  expect(transcript().textContent).not.toContain('3 expired · not sent')
  expect(transcript().textContent).toContain('Waiting for your answer')
})

it('two "older messages summarised" lines with nothing between them show as one', async () => {
  fake.chats[inbox.id] = [
    message(1, { text: 'First reply' }),
    message(2, { id: 'bm_fold_a', kind: 'notice', text: 'Older messages summarised', systemLine: true, systemTitle: 'Summarised to keep the chat fast' }),
    message(3, { id: 'bm_fold_b', kind: 'notice', text: 'Older messages summarised', systemLine: true, systemTitle: 'Summarised to keep the chat fast' }),
    message(4, { text: 'Second reply' }),
    message(5, { id: 'bm_fold_c', kind: 'notice', text: 'Older messages summarised', systemLine: true, systemTitle: 'Summarised to keep the chat fast' })
  ]
  await open()
  expect(transcript().textContent!.split('Older messages summarised')).toHaveLength(3)
})

it('keeps only the newest review after two nudges, with earlier copies reduced to named asked-time lines', async () => {
  const copies = ['bm_action_one', 'bm_action_one_n1', 'bm_action_one_n2'].map((id, n) => message(n + 1, { id, at: new Date(Date.parse(AT) + n * 3600_000).toISOString(), text: 'Legacy review', action: action(), ...(n ? { replyTo: { id: 'bm_action_one', author: 'bot' as const, text: 'Original review' } } : {}) }))
  fake.chats.inbox = copies
  await open()
  expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
  const latest = transcript().querySelector('[data-message-id="bm_action_one_n2"]')!
  expect(latest.querySelector('[aria-label="Everything it will send"]')).toBeTruthy()
  expect(button('Send', latest)).toBeTruthy()
  const earlier = [...transcript().querySelectorAll('[role="note"]')].filter(item => item.textContent?.includes('Asked'))
  expect(earlier).toHaveLength(1)
  expect(transcript().textContent).toContain('Reminded')
  expect(latest.querySelector('time')?.getAttribute('datetime')).toBe(copies[0]!.at)
  for (const line of earlier) { expect(line.textContent).toContain('Send an email'); expect(line.querySelector('button, details, dl')).toBeNull() }
  await act(async () => fake.emit.message('inbox', { ...copies[2]!, action: { ...copies[2]!.action!, status: 'done', at: AT } }))
  expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
  expect(button('Send', transcript())).toBeUndefined()
})

it('keeps empty and unusual field names injective and reserves the non-ASCII note for address-shaped values', async () => {
  fake.chats.inbox = [held({ args: { '': 'empty key', '(no name)': 'literal label', '\n\n': 'newlines', '↵↵': 'literal arrows', '   ': 'spaces', 'имя': 'Анна', '名前': '太郎', 'tо': 'mixed key', to: 'аlice@example.test', wide: '＂false＂', french: '«false»', german: '„false„', blank: '   ' } })]
  await open()
  const region = host.querySelector('[aria-label="Everything it will send"]')!
  const label = (value: string) => [...region.querySelectorAll('dd')].find(item => item.textContent === value)!.previousElementSibling!
  expect(label('empty key').querySelector('[aria-label="Empty field name"]')).toBeTruthy()
  expect(label('literal label').textContent).toBe('"(no name)"')
  expect(label('newlines').textContent).toBe('"\\n\\n"')
  expect(label('literal arrows').textContent).toBe('"↵↵"')
  expect(label('spaces').textContent).toBe('"   "')
  for (const key of ['имя', '名前', 'tо']) {
    const name = [...region.querySelectorAll('dt')].find(item => item.textContent === key)!
    expect(name).toBeTruthy()
    expect(name.querySelector('[aria-label="Non-ASCII letters or digits"]')).toBeNull()
  }
  expect(region.querySelectorAll('[aria-label="Non-ASCII letters or digits"]')).toHaveLength(1)
  for (const text of ['＂false＂', '«false»', '„false„', '   ']) expect([...region.querySelectorAll('dd')].some(item => item.textContent === JSON.stringify(text))).toBe(true)
})

it('shows a settled card time once, trims timeout punctuation and avoids repeating an expired refusal', async () => {
  const sentence = "Mail couldn't be reached. Nothing was sent. Try again when it is available."
  fake.chats.inbox = [held({ status: 'failed', at: '2026-11-07T10:24:00.000Z', result: { text: sentence, notSentInTime: true } })]
  await open()
  const row = host.querySelector('[data-message-id="held-message"]')!
  expect(row.querySelectorAll('time')).toHaveLength(1)
  expect(row.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-07T10:24:00.000Z')
  expect(row.querySelector('[role="status"]')?.textContent).not.toContain('. ·')
  // Redraw to an open row, then let the service expire it during Send.
  await act(async () => fake.emit.message('inbox', held()))
  Object.assign(fake.client, { answerAction: vi.fn(async () => { fake.chats.inbox = [held({ status: 'expired', at: AT })]; throw Object.assign(new Error('This expired, so nothing was sent.'), { code: 'bot_action_expired' }) }) })
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelectorAll('[role="status"]')).toHaveLength(1)
  expect(card.textContent).toContain('Expired · not sent')
  expect(card.textContent).not.toContain('This expired, so nothing was sent.')
})

it('expands adjacent expired schedule reviews inline without counting nudges or crossing a digest', async () => {
  const expired = (seq: number, id: string) => message(seq, { id: `bm_${id}`, text: 'Expired · not sent', expiredActionSchedule: 'mail', action: action({ actionId: id, title: 'Send an email', status: 'expired', at: AT }) })
  const first = expired(1, 'action_exp1')
  const nudge = (seq: number, suffix: number) => ({ ...first, seq, id: `${first.id}_n${suffix}`, expiredActionSchedule: undefined, replyTo: { id: first.id, author: 'bot' as const, text: 'Send an email' } })
  fake.chats.inbox = [first, nudge(2, 1), expired(3, 'action_exp2'), nudge(4, 2), expired(5, 'action_exp3'), message(6, { text: 'Older chat summarised', systemLine: true }), expired(7, 'action_exp4'), message(8, { id: 'waiting', text: 'Please review', action: action({ actionId: 'action_waiting' }) })]
  await open()
  const folds = [...transcript().querySelectorAll<HTMLDetailsElement>('details[aria-label="Expired action reviews"]')]
  expect(folds).toHaveLength(2)
  expect(folds[0]!.querySelector('summary')?.textContent).toBe('3 expired · not sent: Send an email')
  expect(folds[1]!.querySelector('summary')?.textContent).toBe('Expired · not sent: Send an email')
  expect(folds[0]!.open).toBe(false)
  expect(folds[0]!.querySelectorAll('[role=note]')).toHaveLength(1)
  await click(folds[0]!.querySelector('summary'))
  expect(folds[0]!.open).toBe(true)
  const cards = [...folds[0]!.querySelectorAll('[aria-label="Action to review"]')]
  expect(cards).toHaveLength(3)
  for (const card of cards) expect(card.querySelector('[aria-label="Asked time"] time')).toBeTruthy()
  expect(folds[0]!.querySelectorAll('.bot-system-line')).toHaveLength(0)
  for (const card of cards) { expect(card.querySelector('summary')?.textContent).toBe('What it would have sent'); expect(card.querySelector('[role="status"]')?.textContent).toContain('Expired · not sent'); expect(button('Send', card)).toBeUndefined() }
  expect(folds[0]!.querySelectorAll('[data-message-id="bm_action_exp1_n2"] [aria-label="Action to review"]')).toHaveLength(1)
  expect(transcript().querySelectorAll('[aria-label="Action to review"]')).toHaveLength(5)
  expect(transcript().textContent).not.toContain('4 expired · not sent')
  expect(button('Send', transcript().querySelector('[data-message-id="waiting"]')!)).toBeTruthy()
})

it('keeps a tool-error outcome readable when a device receives its category without answer text', async () => {
  fake.chats.inbox = [held({ status: 'failed', at: AT, tooLarge: true, args: null, hiddenPaths: [], result: { toolReportedError: true } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('[role="status"]')?.textContent).toContain('The tool reported an error')
  expect(card.querySelector('[aria-label="Tool result"]')).toBeNull()
  expect(card.querySelectorAll('time')).toHaveLength(1)
})

it('omits a common action name when the expired schedule reviews describe different actions', async () => {
  fake.chats.inbox = ['Send an email', 'Delete a draft'].map((title, index) => message(index + 1, { expiredActionSchedule: 'mail', action: action({ actionId: `different-${index}`, title, status: 'expired', at: AT }) }))
  await open()
  const fold = host.querySelector<HTMLDetailsElement>('details[aria-label="Expired action reviews"]')!
  expect(fold.querySelector('summary')?.textContent).toBe('2 expired · not sent')
  await click(fold.querySelector('summary'))
  expect([...fold.querySelectorAll('[aria-label="Action summary"]')].map(item => item.textContent)).toEqual(['Send an email · Mail', 'Delete a draft · Mail'])
})

it('keeps an expiry fold closed to Send while a newer nudge still has its pre-expiry snapshot', async () => {
  const original = message(1, { id: 'bm_action_race', expiredActionSchedule: 'mail', action: action({ actionId: 'action_race', status: 'expired', at: AT }) })
  fake.chats.inbox = [original, message(2, { id: 'bm_action_race_n1', action: action({ actionId: 'action_race', status: 'open' }), replyTo: { id: original.id, author: 'bot', text: 'Review' } })]
  await open()
  const fold = host.querySelector<HTMLDetailsElement>('details[aria-label="Expired action reviews"]')!
  await click(fold.querySelector('summary'))
  const card = fold.querySelector('[aria-label="Action to review"]')!
  expect(card.querySelector('[role="status"]')?.textContent).toContain('Expired · not sent')
  expect(button('Send', card)).toBeUndefined()
  expect(card.querySelector('summary')?.textContent).toBe('What it would have sent')
  expect(fold.querySelectorAll('[aria-label="Action to review"]')).toHaveLength(1)
})

it('keeps one labelled asked time on an open review and replaces it with the settled outcome time', async () => {
  fake.chats.inbox = [held()]
  await open()
  const times = () => [...host.querySelectorAll('[data-message-id="held-message"] time')]
  expect(times()).toHaveLength(1)
  expect(times()[0]?.textContent).toContain('Asked')
  await act(async () => fake.emit.message('inbox', { ...held(), action: action({ status: 'done', at: AT }) } as never))
  expect(times()).toHaveLength(1)
  expect(times()[0]?.textContent).not.toContain('Asked')
  expect(host.querySelector('[data-message-id="held-message"] [role="status"]')?.textContent).toContain('Sent')
})

it.each([
  ['bot_action_paused', 'Resume Inbox helper to send this.'],
  [undefined, 'This could not be sent from here. Open it on the computer to see what happened.']
])('maps a device conflict %s locally instead of displaying its wire words', async (reason, expected) => {
  fake.chats.inbox = [held()]
  Object.assign(fake.client, { answerAction: vi.fn(async () => {
    throw Object.assign(new Error('WIRE WORDS MUST NOT APPEAR'), { code: 'conflict', ...(reason ? { details: { reason } } : {}) })
  }) })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  expect(transcript().textContent).toContain(expected)
  expect(host.textContent).not.toContain('WIRE WORDS MUST NOT APPEAR')
  expect(button('Send', transcript())).toBeTruthy()
})

it('keeps the cached service name for a device refusal after its card disappears on reload', async () => {
  fake.chats.inbox = [held()]
  Object.assign(fake.client, { answerAction: vi.fn(async () => {
    fake.chats.inbox = [message(1, { id: 'held-message', text: 'Removed review', action: undefined } as never)]
    throw Object.assign(new Error('WIRE SERVICE MUST NOT APPEAR'), { code: 'conflict', details: { reason: 'bot_action_unreachable' } })
  }) })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  expect(host.textContent).toContain("Mail couldn't be reached. Nothing was sent. Try again when it is available.")
  expect(host.textContent).not.toContain('WIRE SERVICE MUST NOT APPEAR')
  expect(host.querySelector('[aria-label="Action to review"]')).toBeNull()
})

it.each(['local', 'device'])('keeps the changed-schedule sentence and closes buttons on %s', async route => {
  fake.chats.inbox = [held()]
  Object.assign(fake.client, { answerAction: vi.fn(async () => {
    fake.chats.inbox = [held({ status: 'withdrawn' })]
    throw Object.assign(new Error('wire prose must not appear'), route === 'local' ? { code: 'bot_action_schedule_changed' } : { code: 'conflict', details: { reason: 'bot_action_schedule_changed' } })
  }) })
  await open()
  await click(button('Send', host.querySelector('[aria-label="Action to review"]')!))
  expect(host.textContent).toContain('This changed since you saw it. Nothing was sent.')
  expect(button('Send', transcript())).toBeUndefined()
})

describe('tagging another of the owner\'s bots with @', () => {
  const coxy = summary('coxy', { name: 'Coxy', description: 'Reviews pull requests.', look: { colour: 'teal', accessory: 'cap' } })
  const cobalt = summary('cobalt', { name: 'Cobalt', look: { colour: 'blue', accessory: 'beret' } })
  const laptop = { node: 'nod_00000000000000000000000001', name: 'Laptop' }
  const far = summary(`${laptop.node}:far`, { name: 'Comet', description: 'Plans trips.', lives: laptop })
  const nearby = summary(`${laptop.node}:nearby`, { name: 'Orbit', description: 'Tracks flights.', lives: laptop })
  const away = summary('nod_00000000000000000000000002:away', {
    name: 'Away', lives: { node: 'nod_00000000000000000000000002', name: 'Mini', offline: true }
  })
  const list = () => host.querySelector('#composer-command-suggestions')
  /** The words a person reads: the faces' drawings (and their titles) left out. */
  const words = (element: Element | null | undefined) => {
    const copy = element?.cloneNode(true) as Element | undefined
    copy?.querySelectorAll('svg, canvas').forEach((drawing) => drawing.remove())
    return copy?.textContent
  }
  const rows = () => [...(list()?.querySelectorAll('[role="option"]') ?? [])].map(words)
  // A chip's words without the invisible marks and slots its token is made of.
  const chips = () => [...composer().querySelectorAll('.composer-bot-chip')].map((chip) => words(chip)?.replace(/[^\w]/g, ''))

  async function openWithBots(bot = inbox) {
    fake.bots = [inbox, coxy, cobalt, far, nearby, away]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(bot.id))
  }

  it('@ lists the owner\'s other bots here, typing narrows them, and a pick leaves the bot\'s chip among the words', async () => {
    await openWithBots()
    await type(box(), 'ask @')
    expect(list()?.getAttribute('aria-label')).toBe('Bots to tag')
    expect(rows()).toEqual(['CoxyReviews pull requests.', 'CobaltWhat cobalt does.', 'CometPlans trips.', 'OrbitTracks flights.'])
    await type(box(), 'ask @cox')
    expect(rows()).toEqual(['CoxyReviews pull requests.'])
    await press('Enter')
    expect(list()).toBeNull()
    expect(chips()).toEqual(['Coxy'])
    expect(box().value.startsWith('ask ')).toBe(true)
    expect(box().value.endsWith(' ')).toBe(true)
  })

  it.each([
    { chat: inbox, picked: far },
    { chat: far, picked: nearby }
  ])('offers a reachable bot in $chat.name’s chat and sends its exact tag', async ({ chat, picked }) => {
    await openWithBots(chat)
    await type(box(), 'ask @')
    expect(list()?.getAttribute('aria-label')).toBe('Bots to tag')
    // A chat of another computer's bot offers that computer's bots first, then every other bot this computer lists.
    if (chat.lives) expect(rows()?.[0]).toMatch(/^Orbit/)
    await type(box(), `ask @${picked.name}`)
    expect(rows()).toEqual([expect.stringContaining(picked.name)])
    await press('Enter')
    expect(chips()).toEqual([picked.name])
    expect(composer().querySelector('.composer-bot-chip-face svg')).toBeTruthy()
    await press('Enter')
    await settle()
    expect(fake.client.send).toHaveBeenCalledWith(chat.id, `ask [@${picked.name}](mousse://bot/${picked.id})`, expect.any(String), [], undefined)
    expect(words(transcript().querySelector('.bot-you .bot-tag'))).toBe(picked.name)
    await press('ArrowUp')
    expect(chips()).toEqual([picked.name])
  })

  // Before, a chat of another computer's bot offered only the bots of that computer: a laptop with no bots that lists
  // Comet (on Laptop) and bots elsewhere could not tag them from Comet's chat, and `@Name` stayed plain text.
  it('in a chat of another computer\'s bot, @ also offers the bots this computer lists elsewhere, saying this computer passes the message on', async () => {
    const reach = vi.fn(async (botId: string) => ({
      bots: [],
      sent: botId === far.id ? [{ messageId: 'carried-1', state: 'refused' as const, name: 'Coxy', reason: 'Coxy on Desk has "Messages from other computers\' bots" turned off.' }] : []
    }))
    ;(fake.client as unknown as { reach: typeof reach }).reach = reach
    fake.chats[far.id] = [message(1, { id: 'carried-1', author: 'owner', text: 'ask [@Coxy](mousse://bot/coxy)' })]
    const studio = summary('nod_00000000000000000000000003:star', { name: 'Star', description: 'Edits video.', lives: { node: 'nod_00000000000000000000000003', name: 'Studio' } })
    fake.bots = [inbox, coxy, cobalt, far, nearby, away, studio]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(far.id))
    await type(box(), 'ask @')
    // That computer's bots, then those of a third computer; this computer's own bots are not offered there.
    expect(rows()).toEqual([
      'OrbitTracks flights.',
      'AwayMini · offline · passed on by this computer · What nod_00000000000000000000000002:away does.',
      'StarStudio · passed on by this computer · Edits video.'
    ])
    // Typed without picking, a bot passed on stays its name: the chat's computer reads it as it always has.
    // As typing does it: the space comes as typed text, which is when a name of that computer's bots becomes a chip.
    const typeSpace = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text)
        box().setSelectionRange(text.length, text.length)
        box().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ' ' }))
      })
      await settle()
    }
    await typeSpace('ask @Star ')
    expect(chips()).toEqual([])
    await type(box(), 'ask @Sta')
    await press('Enter')
    expect(chips()).toEqual(['Star'])
    await press('Enter')
    await settle()
    expect(fake.client.send).toHaveBeenCalledWith(far.id, `ask [@Star](mousse://bot/${studio.id})`, expect.any(String), [], undefined)
    // What became of a tag this computer carried, asked here for that chat: one not delivered says exactly why.
    expect(reach).toHaveBeenCalledWith(far.id)
    const mark = transcript().querySelector<HTMLElement>('.bot-across-receipt')
    expect(mark?.textContent).toBe('Not delivered. Coxy on Desk has "Messages from other computers\' bots" turned off.')
    expect(mark?.dataset.state).toBe('refused')
  })

  it('sends the tag, which names the bot exactly; the sent message shows its face and name, which open its chat', async () => {
    await openWithBots()
    await type(box(), 'ask @Co')
    await press('Enter')
    await type(box(), `${box().value}for a second opinion`)
    await press('Enter')
    await settle()
    expect(fake.client.send).toHaveBeenCalledWith('inbox', 'ask [@Coxy](mousse://bot/coxy) for a second opinion', expect.any(String), [], undefined)
    const tag = transcript().querySelector<HTMLButtonElement>('.bot-you .bot-tag')
    expect(words(tag)).toBe('Coxy')
    expect(tag?.title).toBe("Open Coxy's chat")
    await click(tag)
    await settle()
    expect(useChatsStore.getState().activeBotId).toBe('coxy')
  })

  it('brings a sent tag back as its chip with Up; a tag of a bot that is gone reads as its name', async () => {
    fake.chats.inbox = [
      message(1, { author: 'owner', text: 'and [@Old](mousse://bot/gone) too' }),
      message(2, { author: 'owner', text: 'ask [@Coxy](mousse://bot/coxy) about it' })
    ]
    await openWithBots()
    await settle()
    expect(transcript().querySelector('.bot-you .bot-tag.is-gone')?.textContent).toBe('@Old')
    await press('ArrowUp')
    await settle()
    expect(chips()).toEqual(['Coxy'])
    expect(box().value).not.toContain('mousse://bot/')
  })

  it('edits as one character: Copy takes the tag, and Backspace right after the chip takes it out whole', async () => {
    await openWithBots()
    await type(box(), 'ask @cox')
    await press('Enter')
    const value = box().value
    box().setSelectionRange(0, value.length)
    const setData = vi.fn()
    await fire(box(), 'copy', 'clipboardData', { setData, getData: () => '' })
    expect(setData).toHaveBeenCalledWith('text/plain', 'ask [@Coxy](mousse://bot/coxy) ')
    // The caret right after the chip, before the space the pick left.
    box().setSelectionRange(value.length - 1, value.length - 1)
    await press('Backspace')
    expect(chips()).toEqual([])
    expect(box().value.trim()).toBe('ask')
  })

  it('a tag in the bot\'s own reply is the same face and name', async () => {
    fake.chats.inbox = [message(1, { text: 'Sent it to [@Coxy](mousse://bot/coxy).' })]
    await openWithBots()
    await settle()
    expect(words(transcript().querySelector('.bot-message .bot-tag'))).toBe('Coxy')
  })
})

describe('a message from another of the owner\'s bots', () => {
  const alpha = summary('bot-alpha', { name: 'Alpha', look: { colour: 'green', accessory: 'beret' } })
  const text = '**Message from your bot Alpha**\n\n> The Mac nightly passed.\n>\n> The DMG is in `nightly/`.'
  /** Opens the inbox's chat with these rows between the owner's ask and the bot's answer, the fold opened unless `folded`. */
  async function openWith(row: { id: string; text: string } | Array<{ id: string; text: string }>, sender = alpha, folded = false) {
    fake.bots = [inbox, sender, beta]
    const between = Array.isArray(row) ? row : [row]
    fake.chats[inbox.id] = [
      message(1, { author: 'owner', text: 'Ask Alpha about the nightly.' }),
      ...between.map((entry, index) => message(2 + index, { id: entry.id, kind: 'notice', text: entry.text })),
      message(2 + between.length, { id: 'answer', text: 'Alpha says the nightly passed.' })
    ]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(inbox.id))
    if (!folded) await click(fold())
  }
  const beta = summary('bot-beta', { name: 'Beta', look: { colour: 'blue', accessory: 'cap' } })
  const sent = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
  const fold = () => host.querySelector<HTMLButtonElement>('.bot-exchange-line button')
  const ID = 'bm_botmsg_bot-alpha_6f1c2a3b-0d4e-4f5a-9b6c-7d8e9f0a1b2c'
  const SECOND = 'bm_botmsg_bot-beta_7a2d3b4c-1e5f-4a6b-8c7d-9e0f1a2b3c4d'
  const fromBeta = '**Message from your bot Beta**\n\n> Verdict: tighten, don\'t revert.'

  it('folds behind one line that says who sent how many, which opens the run and folds it again; the chat around it stays', async () => {
    await openWith([{ id: ID, text }, { id: SECOND, text: fromBeta }], alpha, true)
    expect(fold()!.textContent).toContain('Alpha and Beta sent 2 messages')
    expect(fold()!.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector(`[data-message-id="${ID}"]`)).toBeNull()
    expect(host.querySelector(`[data-message-id="${SECOND}"]`)).toBeNull()
    expect(transcript().textContent).toContain('Ask Alpha about the nightly.')
    expect(transcript().textContent).toContain('Alpha says the nightly passed.')
    const line = fold()
    await click(line)
    // The same button, so the focus a keyboard opened it with stays on it.
    expect(fold()).toBe(line)
    expect(fold()!.getAttribute('aria-expanded')).toBe('true')
    expect(sent(ID).textContent).toContain('The Mac nightly passed.')
    expect(sent(SECOND).textContent).toContain('Verdict: tighten')
    await click(fold())
    expect(host.querySelector(`[data-message-id="${ID}"]`)).toBeNull()
    expect(fold()!.textContent).toContain('Alpha and Beta sent 2 messages')
  })

  it('opens its run when find or a quote lands on a folded message', async () => {
    await openWith({ id: ID, text }, alpha, true)
    expect(host.querySelector(`[data-message-id="${ID}"]`)).toBeNull()
    expect(await botMessageScroller(inbox.id)(ID, { isCurrent: () => true })).toBe(true)
    expect(sent(ID).textContent).toContain('The Mac nightly passed.')
    expect(fold()!.getAttribute('aria-expanded')).toBe('true')
  })

  it('reads as that bot\'s own message: its name on top and its words, with no header or quote, and Copy takes the words alone', async () => {
    const id = 'bm_botmsg_bot-alpha_6f1c2a3b-0d4e-4f5a-9b6c-7d8e9f0a1b2c'
    await openWith({ id, text })
    expect(sent(id).textContent).toContain('Alpha')
    expect(sent(id).textContent).toContain('The Mac nightly passed.')
    expect(sent(id).textContent).not.toContain('Message from your bot')
    expect(sent(id).querySelector('blockquote')).toBeNull()
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    await click(button('Copy', sent(id)))
    expect(writeText).toHaveBeenCalledWith('The Mac nightly passed.\n\nThe DMG is in `nightly/`.')
  })

  // A bot of another computer names the bots of its computer by their own ids there: in the row a peer's message leaves
  // in its chat and in the links it writes. This window lists them as `<node>:<id>`.
  it('in the chat of another computer\'s bot, a sender and a plain link of that computer are that computer\'s bot: its face, its tag, its chat', async () => {
    const DESK = 'nod_00000000000000000000000001'
    const keeper = summary(`${DESK}:keeper`, { name: 'Keeper', lives: { node: DESK, name: 'Desk' } })
    const deskAlpha = summary(`${DESK}:bot-alpha`, { name: 'Alpha', look: { colour: 'green', accessory: 'beret' }, lives: { node: DESK, name: 'Desk' } })
    fake.bots = [keeper, deskAlpha]
    fake.chats[keeper.id] = [
      message(1, { author: 'owner', text: 'Ask Alpha about the nightly.' }),
      message(2, { id: ID, kind: 'notice', text }),
      message(3, { id: 'answer', text: 'Ask [@Alpha](mousse://bot/bot-alpha), or read [its note](mousse://bot/bot-alpha/message/m1).' })
    ]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(keeper.id))
    // Alpha's own face, not the default one, on the fold and on its message.
    expect(host.querySelector('.bot-exchange-faces [data-colour]')?.getAttribute('data-colour')).toBe('green')
    await click(fold())
    expect(sent(ID).querySelector('.bot-from-row [data-colour]')?.getAttribute('data-colour')).toBe('green')
    const answer = sent('answer')
    const tag = answer.querySelector<HTMLElement>('.bot-tag')!
    expect(tag.tagName).toBe('BUTTON')
    expect(tag.querySelector('.bot-tag-name')?.textContent).toBe('Alpha')
    await click([...answer.querySelectorAll<HTMLAnchorElement>('a')].find((link) => link.textContent === 'its note'))
    await settle()
    expect(useChatsStore.getState().activeBotId).toBe(deskAlpha.id)
  })

  it('names the sender as it is called now', async () => {
    const id = 'bm_botmsg_bot-alpha_6f1c2a3b-0d4e-4f5a-9b6c-7d8e9f0a1b2c'
    await openWith({ id, text }, { ...alpha, name: 'Alpha Two' })
    expect(sent(id).textContent).toContain('Alpha Two')
  })

  it('draws a message kept before the sender\'s id was, by the name it holds', async () => {
    const id = 'bm_botmsg_6f1c2a3b-0d4e-4f5a-9b6c-7d8e9f0a1b2c'
    await openWith({ id, text })
    expect(sent(id).textContent).toContain('Alpha')
    expect(sent(id).textContent).toContain('The DMG is in')
    expect(sent(id).textContent).not.toContain('Message from your bot')
  })
})

// Settled identifiers use the first visible recipient/subject field, never hidden content.
it.each([
  [{ to: 'alex@example.test', subject: 'Later subject' }, 'alex@example.test'],
  [{ recipient: ['a@example.test', 'b@example.test'] }, 'a@example.test, b@example.test'],
  [{ email: 'a@example.test' }, 'a@example.test'],
  [{ channel: '#team' }, '#team'],
  [{ subject: 'One\nline' }, 'One line'],
  [{ title: 'A title' }, 'A title'],
  [{ to: { $mousse: 'hidden', text: 'hidden · will be sent' }, subject: 'Visible subject' }, 'Visible subject'],
  [{ nested: { subject: '<b>Plain</b>' } }, '<b>Plain</b>'],
  [{ body: 'No identifying field' }, undefined]
])('C10 settled cards identify their stored call: %j', async (args, expected) => {
  fake.chats.inbox = [held({ status: 'done', args })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const identity = card.querySelector('[aria-label="Request identification"]')
  if (expected === undefined) expect(identity).toBeNull()
  else {
    expect(identity?.textContent).toBe(expected)
    expect(identity?.closest('details')).toBeNull()
    expect(identity?.querySelector('b, a')).toBeNull()
  }
})
it.each(['open', 'approved', 'running', 'forgotten'])('C10 no compact identifier for %s cards', async state => {
  fake.chats.inbox = [held(state === 'forgotten' ? { status: 'done', forgotten: true, args: null } : { status: state })]
  await open()
  expect(host.querySelector('[aria-label="Request identification"]')).toBeNull()
})

// Short body-like fields and any other short strings stay in place; either length bound folds.
it.each([
  ['body', 'See you at noon.', false], ['text', 'Short text', false],
  ['content', 'Short content', false], ['message', 'Short message', false],
  ['body', 'x'.repeat(280), false], ['body', 'x'.repeat(281), true],
  ['body', 'a\nb\nc\nd', false], ['body', 'a\nb\nc\nd\ne', true],
  ['subject', 'x'.repeat(281), true]
])('C10 folds %s only when its value is long (%s)', async (name, value, folds) => {
  fake.chats.inbox = [held({ args: { [name]: value } })]
  await open()
  const region = host.querySelector('[aria-label="Everything it will send"]')!
  expect(region.querySelector('details') !== null).toBe(folds)
  expect(region.textContent).toContain(value.replaceAll('\n', '↵\n'))
})

it('C10 review cold Send gives a local retry sentence and leaves both buttons live', async () => {
  fake.chats.inbox = [held()]
  Object.assign(fake.client, { answerAction: async () => { throw Object.assign(new Error('not owner-facing'), { code: 'bot_action_unreachable' }) } })
  await open()
  await click(button('Send'))
  expect(host.textContent).toContain("Mail couldn't be reached. Nothing was sent. Try again when it is available.")
  expect(button('Send')?.disabled).toBe(false)
  expect(button('Not now')?.disabled).toBe(false)
})
it('C10 review compact recipient carries the full review look-alike warning', async () => {
  fake.chats.inbox = [held({ status: 'done', args: { to: 'аlex@example.test' } })]
  await open()
  const card = host.querySelector('[aria-label="Action to review"]')!
  const warning = [...card.querySelectorAll('[aria-label="Non-ASCII letters or digits"]')].find(el => !el.closest('details'))
  expect(warning?.textContent).toContain('Contains letters or digits outside A–Z and 0–9')
})

it('R2 a timed-out Send is terminal while the card retains its stored timeout outcome', async () => {
  fake.chats.inbox = [held()]
  Object.assign(fake.client, { answerAction: async () => {
    fake.chats.inbox = [held({ status: 'failed', at: AT, result: { text: "Mail couldn't be reached, so nothing was sent.", notSentInTime: true } })]
    throw Object.assign(new Error('not owner-facing'), { code: 'bot_action_gone' })
  } })
  await open(); await click(button('Send'))
  expect(host.textContent).toContain("This can't be sent any more.")
  expect(host.textContent).not.toContain('Try again when it is available.')
  expect(button('Send')).toBeUndefined()
  expect(button('Not now')).toBeUndefined()
  expect(host.textContent).toContain("Mail couldn't be reached, so nothing was sent")
})

// Pasted credentials must remain in the composer's own state until the owner chooses.
describe('/secform for a bot of another computer', () => {
  const laptop = { node: 'nod_00000000000000000000000001', name: 'Laptop' }
  const far = summary(`${laptop.node}:far`, { name: 'Comet', description: 'Plans trips.', lives: laptop })
  const VALUE = 'sk-Synthetic-RemoteFormValue-1'

  it('opens the form stored on that computer, sends the value there by the bot’s id, and shows its chip with Revoke', async () => {
    await open(far)
    await type(box(), '/secform for api key')
    await press('Enter')
    const card = host.querySelector<HTMLElement>('.secform-dock')!
    expect(card.textContent).toContain('Stored on Laptop')
    await type(card.querySelector<HTMLInputElement>('input[data-private]')!, VALUE)
    await click(button('Save securely', card))
    await settle()
    expect(fake.client.shareSecrets).toHaveBeenCalledTimes(1)
    expect(fake.client.shareSecrets).toHaveBeenCalledWith(far.id, { fields: [expect.objectContaining({ value: VALUE })], expiry: '1d', singleUse: false })
    // The form closes; the line the bot's computer posted shows as the chip, read from there.
    expect(host.querySelector('.secform-dock')).toBeNull()
    expect(fake.client.send).not.toHaveBeenCalled()
    const chip = () => host.querySelector('[data-testid="secret-share-chip"]')!
    expect(chip().getAttribute('data-state')).toBe('saved')
    expect(chip().textContent).not.toContain(VALUE)
    await click(button('Revoke', chip()))
    await settle()
    expect(fake.client.revokeSecretShare).toHaveBeenCalledWith(far.id, 'share-1')
    expect(chip().getAttribute('data-state')).toBe('revoked')
  })
})

describe('keeping a pasted key private', () => {
  const key = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'
  const field = () => host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  it.each([key, 'ghp_'+ 'A'.repeat(40), 'https://me:password@example.com'
  ])('offers to keep an unmistakable key: %s', async value => {
    await open(); await type(field(), value)
    expect(button('Save as secret')).toBeTruthy()
    expect(fake.client.send).not.toHaveBeenCalled()
    expect(JSON.stringify(useBotsStore.getState())).not.toContain(value)
    expect(transcript().textContent).not.toContain(value)
  })
  it.each(['a'.repeat(64), '4fad019e-422c-4a1b-8f54-284951a51f37', 'a'.repeat(40), 'Please check the release'])('does not warn for IDs or prose: %s', async value => {
    await open(); await type(field(), value)
    expect(button('Save as secret')).toBeUndefined()
  })
  it('replaces only the matched span before sending', async () => {
    const request = vi.fn(async () => ({ name: 'OPENAI_API_KEY_2' }))
    window.mousse.platformRequest = { request } as never
    await open(); await type(field(), `Use ${key} please`)
    await click(button('Save as secret'))
    expect(request).toHaveBeenCalledWith('secrets.keepPasted', { botId: 'inbox', value: key, keep: 'day' })
    expect(field().value).toBe('Use the secret OPENAI_API_KEY_2 please')
    expect(fake.client.send).not.toHaveBeenCalled()
    await click(button('Send message'))
    expect(fake.client.send).toHaveBeenCalledWith('inbox', 'Use the secret OPENAI_API_KEY_2 please', expect.any(String), [], undefined)
  })
  it.each(['Send as is', 'Send message'])('sends the key unchanged at the first %s, and the hint stays away in that chat', async choice => {
    await open(); await type(field(), key)
    expect(host.querySelector('.composer-key-hint')?.textContent).toContain('Looks like a key.')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    await click(button(choice))
    expect(fake.client.send).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fake.client.send).mock.calls[0]?.[1]).toBe(key)
    await type(field(), `Another ${key}`)
    expect(button('Save as secret')).toBeUndefined()
  })
  it('a forbidden save explains it without sending; removing the key cancels the offer', async () => {
    window.mousse.platformRequest = { request: vi.fn(async () => { throw Object.assign(new Error("This bot is not set up yet, so it can't keep a key."), {code:'forbidden'}) }) } as never
    await open(); await type(field(), key); await click(button('Save as secret'))
    expect(host.textContent).toContain("Inbox helper can't keep secrets")
    expect(host.querySelector('[role="status"]')?.textContent).not.toContain(key)
    expect(transcript().textContent).not.toContain(key)
    await type(field(), '')
    expect(button('Save as secret')).toBeUndefined()
    expect(JSON.stringify(useBotsStore.getState())).not.toContain(key)
  })
})

it('holds Send while a key is being kept and does not overwrite edits with a late answer', async () => {
  let answer!: (value: { name: string }) => void
  window.mousse.platformRequest = { request: vi.fn(() => new Promise(resolve => { answer = resolve })) } as never
  await open()
  const field = host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field, 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA')
  await click(button('Save as secret'))
  await click(button('Send message'))
  expect(fake.client.send).not.toHaveBeenCalled()
  await type(field, 'Changed my mind')
  await act(async () => answer({ name: 'OPENAI_API_KEY' }))
  expect(field.value).toBe('Changed my mind')
  expect(fake.client.send).not.toHaveBeenCalled()
})

it.each([
 'Use AKIAIOSFODNN7EXAMPLE SECRET please',
 'Access key ID,Secret access key\nAKIAIOSFODNN7EXAMPLE,SECRET',
 '{"AccessKeyId":"AKIAIOSFODNN7EXAMPLE","SecretAccessKey":"SECRET"}',
 'AWS_ACCESS_KEY_ID="AKIAIOSFODNN7EXAMPLE"\nAWS_SECRET_ACCESS_KEY="SECRET"',
 'AWS Access Key ID [None]: AKIAIOSFODNN7EXAMPLE\nAWS Secret Access Key [None]: SECRET',
 'id is AKIAIOSFODNN7EXAMPLE and secret is SECRET',
 'SECRET  \n  AKIAIOSFODNN7EXAMPLE',
 'aws_secret_access_key = SECRET\nAKIAIOSFODNN7EXAMPLE'
])('keeping an AWS format removes its secret and permits Send: %s', async format => {
  const secret='wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
  window.mousse.platformRequest={request:vi.fn(async()=>({name:'AWS_SECRET_ACCESS_KEY'}))} as never
  await open()
  const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field, format.replace(/(?<!_)SECRET(?!_)/,secret))
  await click(button('Save as secret'))
  expect(field.value).toContain('AKIAIOSFODNN7EXAMPLE')
  expect(field.value).toContain('the secret AWS_SECRET_ACCESS_KEY')
  expect(field.value).not.toContain(secret)
  await click(button('Send message'))
  expect(fake.client.send).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(fake.client.send.mock.calls)).not.toContain(secret)
})

it.each(['edit', 'switch'])('announces a late save after an %s and replaces a retained key', async action => {
  const key='sk-'+ 'L'.repeat(48)
  let answer!: (value:{name:string})=>void
  const request=vi.fn((method:string)=>method==='secrets.keepPasted'?new Promise(resolve=>{answer=resolve}):Promise.resolve({requests:[]}))
  window.mousse.platformRequest={request} as never
  await open()
  const field=()=>host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field(), `Use ${key} please`)
  await click(button('Save as secret'))
  if(action==='edit') await type(field(), `Actually use ${key} tomorrow`)
  else {
    fake.bots.push(summary('other'))
    await act(async()=>useBotsStore.setState({bots:[...fake.bots]}))
    await act(async()=>useChatsStore.getState().openBot('other'))
  }
  await act(async()=>answer({name:'OPENAI_API_KEY'}))
  if(action==='switch') await act(async()=>useChatsStore.getState().openBot('inbox'))
  expect(host.textContent).toContain('Kept as OPENAI_API_KEY')
  expect(field().value).toContain('the secret OPENAI_API_KEY')
  expect(field().value).not.toContain(key)
  expect(button('Save as secret')).toBeUndefined()
  await type(field(), `Again ${key}`)
  expect(field().value).not.toContain(key)
  expect(request.mock.calls.filter(([method])=>method==='secrets.keepPasted')).toHaveLength(1)
  await click(button('Send message'))
  expect(JSON.stringify(fake.client.send.mock.calls)).not.toContain(key)
})
it('keeps a private draft across bot switches and merges applet text and memory quotes', async()=>{
  const key='sk-'+'D'.repeat(48)
  await open()
  const field=()=>host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field(), `Please use ${key} tomorrow`)
  const {botAppletConversation}=await import('../../src/renderer/components/bots/BotApplets')
  await act(async()=>{botAppletConversation('inbox',{threadId:'home'}).addToDraft('Add the report');useBotsStore.getState().askAboutMemory('inbox','A remembered preference')})
  expect(field().value).toContain('Add the report')
  fake.bots.push(summary('other'))
  await act(async()=>useBotsStore.setState({bots:[...fake.bots]}))
  await act(async()=>useChatsStore.getState().openBot('other'))
  await act(async()=>useChatsStore.getState().openBot('inbox'))
  expect(field().value).toContain(key)
  expect(field().value).toContain('Add the report')
  expect(JSON.stringify(useBotsStore.getState())).not.toContain(key)
  window.mousse.platformRequest={request:vi.fn(async()=>({name:'OPENAI_API_KEY'}))} as never
  await click(button('Save as secret'));await click(button('Send message'))
  const sent=vi.mocked(fake.client.send).mock.calls[0]![1]
  expect(sent).toContain('Add the report');expect(sent).toContain('A remembered preference');expect(sent).not.toContain(key)
})
it('keeps a late successful save visible even when the key was removed', async()=>{
  let answer!:(v:{name:string})=>void
  window.mousse.platformRequest={request:vi.fn(()=>new Promise(r=>{answer=r}))} as never
  await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field,'sk-'+'N'.repeat(48));await click(button('Save as secret'));await type(field,'Changed my mind')
  await act(async()=>answer({name:'OPENAI_API_KEY'}))
  expect(field.value).toBe('Changed my mind');expect(host.textContent).toContain('Kept as OPENAI_API_KEY')
})

it.each([
  ['secret_store_failed','The secret could not be saved. Nothing was stored.'],
  ['method_not_available','This method is unavailable.'],
  ['invalid_params','A secret holds at most 16 KB.']
])('shows the value-free %s failure instead of a permission instruction',async(code,message)=>{
  window.mousse.platformRequest={request:vi.fn(async()=>{throw Object.assign(new Error(message),{code})})} as never
  await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field,'sk-'+'F'.repeat(48));await click(button('Save as secret'))
  expect(host.textContent).toContain(message);expect(host.textContent).not.toContain("can't keep secrets")
  expect(fake.client.send).not.toHaveBeenCalled()
})
it('uses a fixed message for an error that echoes the secret',async()=>{
  const key='sk-'+'E'.repeat(48)
  window.mousse.platformRequest={request:vi.fn(async()=>{throw new Error(key)})} as never
  await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field,key);await click(button('Save as secret'))
  expect(host.textContent).toContain("Couldn't keep it. Nothing was saved.")
  expect(host.querySelector('[role="status"]')?.textContent).not.toContain(key)
})

it('keeps two different keys one at a time before the message is sent',async()=>{
  const first='sk-'+'M'.repeat(48),second='ghp_'+'G'.repeat(40)
  let n=0
  window.mousse.platformRequest={request:vi.fn(async(method:string)=>method==='secrets.keepPasted'?{name:++n===1?'OPENAI_API_KEY':'GITHUB_TOKEN'}:{requests:[]})} as never
  await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field,first+' and '+second)
  await click(button('Save as secret'))
  expect(field.value).toContain(second);expect(field.value).not.toContain(first)
  expect(button('Save as secret')).toBeTruthy()
  await click(button('Save as secret'))
  expect(field.value).toBe('the secret OPENAI_API_KEY and the secret GITHUB_TOKEN')
  await click(button('Send message'))
  expect(JSON.stringify(fake.client.send.mock.calls)).not.toContain(first)
  expect(JSON.stringify(fake.client.send.mock.calls)).not.toContain(second)
})

it('keeps a key added directly to the store out of it until Send',async()=>{
  await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
  await type(field,'Hello')
  const key='sk-'+'S'.repeat(48)
  await act(async()=>{useBotsStore.getState().setDraft('inbox',key)})
  expect(JSON.stringify(useBotsStore.getState())).not.toContain(key)
  expect(button('Save as secret')).toBeTruthy()
})

it('asks for the AWS secret half without offering to keep a public ID',async()=>{
 await open();await type(host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!,'AKIAIOSFODNN7EXAMPLE')
 expect(button('Save as secret')).toBeUndefined();expect(host.textContent).toContain('paste its secret access key too')
})
it.each(['edit','send'])('clears the kept notice on the next %s',async action=>{
 const key='sk-'+'T'.repeat(48)
 window.mousse.platformRequest={request:vi.fn(async()=>({name:'OPENAI_API_KEY'}))} as never
 await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
 await type(field,key);await click(button('Save as secret'))
 expect(host.textContent).toContain('Kept as OPENAI_API_KEY')
 if(action==='edit') await type(field,'A different message')
 else await click(button('Send message'))
 expect(host.textContent).not.toContain('Kept as OPENAI_API_KEY')
 if(action==='send') {await type(field,key);expect(button('Save as secret')).toBeTruthy()}
})
it('forgets the kept value after its day expires',async()=>{
 const key='sk-'+'V'.repeat(48)
 const clock=vi.spyOn(Date,'now');const start=Date.now();clock.mockReturnValue(start)
 try {
 window.mousse.platformRequest={request:vi.fn(async()=>({name:'OPENAI_API_KEY'}))} as never
 await open();const field=host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')!
 await type(field,key);await click(button('Save as secret'))
 clock.mockReturnValue(start+24*60*60*1000+1)
 await type(field,key);expect(field.value).toBe(key);expect(button('Save as secret')).toBeTruthy()
 } finally {clock.mockRestore()}
})

it.each([
  [{ service: 'OpenAI', host: 'api.openai.com', readOnly: true }, 'OpenAI', false],
  [{ host: 'api.example.com', readOnly: true }, 'api.example.com', true]
] as const)('names the service on a private bound card above the bot composer: %s', async (binding, name, warning) => {
  const calls: string[] = []
  installPreload(fake, { platformRequest: { request: async (method: string) => {
    calls.push(method)
    if (method === 'secrets.requests.list') return { requests: [{ requestId: 'bound', threadId: 'home-key', label: 'API key', reason: 'Read updates', name: 'KEY', binding, savedExists: false }] }
    return {}
  } } })
  await open(summary('inbox', { name: 'Kai', homeThreadId: 'home-key' }))
  await settle()
  const card = host.querySelector('.bot-secret-requests .secret-request-card')!
  expect(card?.textContent).toContain(`For ${name}, read only. Kai can't see it or send it anywhere else.`)
  expect(card.textContent?.includes("Mousse can't tell what this service's reads do.")).toBe(warning)
  expect(card.textContent).toContain('Kai never sees it.')
  expect(card.textContent).not.toContain('The agent')
  expect(calls).toContain('secrets.requests.list')
})

it('says on a sign-in password card that it is for one site and typed only there', async () => {
  installPreload(fake, { platformRequest: { request: async (method: string) => {
    if (method === 'secrets.requests.list') return { requests: [{ requestId: 'sign-in', threadId: 'home-key', label: 'Example password', reason: 'Sign in to Example', name: 'EXAMPLE_PASSWORD', binding: { host: 'accounts.example.com', readOnly: true, signIn: true }, savedExists: false }] }
    return {}
  } } })
  await open(summary('inbox', { name: 'Kai', homeThreadId: 'home-key' }))
  await settle()
  const card = host.querySelector('.bot-secret-requests .secret-request-card')!
  expect(card.textContent).toContain("Your password for signing in at accounts.example.com. Kai can't see it: Mousse types it only into a password field on accounts.example.com")
  expect(card.textContent).not.toContain(', read only.')
  expect(card.textContent).toContain('Kai never sees it.')
})

it.each([
  ['thread', 'for this thread only, and deleted with the thread.'],
  ['day', 'for 24 hours, then deleted.'],
  ['saved', 'until you remove it in Settings → Agents → Secrets.']
] as const)('builds the bound keep sentence for %s without changing the ordinary agent line', async (keep, duration) => {
  const {secretKeepLine}=await import('../../src/shared/secretRequests')
  const bound=secretKeepLine(keep,{bound:'Kai'})
  expect(bound).toContain(duration)
  expect(bound).toContain('Kai never sees it.')
  expect(bound).not.toContain('The agent')
  expect(secretKeepLine(keep)).toContain('The agent can use it but never shows it in the chat.')
})

it('draws a let-alone consent and a natural answered line in the bot chat', async () => {
  const title = 'let ‘Sort new scans’ upload to Scans in Trial drive without asking'
  fake.chats.inbox = [
    message(1, { id: 'alone-open', text: 'May I?', ask: { askId: 'alone', title, note: 'Only this automation.', status: 'open' } }),
    message(2, { id: 'alone-answered', text: 'May I?', ask: { askId: 'answered', title, note: 'Only this automation.', status: 'allowed' } }),
    message(3, { id: 'alone-changed', text: 'May I?', ask: { askId: 'changed', title, note: 'This automation or tool changed. Nothing was allowed. Ask again.', status: 'withdrawn' } })
  ]
  await open()
  expect(transcript().querySelector('[data-message-id="alone-open"] .bot-bubble-ask')?.textContent).toBe('Wants to let ‘Sort new scans’ upload to Scans in Trial drive without asking')
  const answered = transcript().querySelector('[data-message-id="alone-answered"]')!
  expect(answered.nextElementSibling?.textContent).toBe('You let Inbox helper’s automation ‘Sort new scans’ upload to Scans in Trial drive without asking')
  expect(transcript().querySelector('[data-message-id="alone-changed"]')?.nextElementSibling?.textContent).toBe('This automation or tool changed. Nothing was allowed. Ask again.')
})

it('draws a non-upload automation consent and its answered line naturally', async () => {
  const title = 'let ‘Organise notes’ use Create page in Projects in Notion without asking'
  fake.chats.inbox = [
    message(1, { id: 'page-open', text: 'May I?', ask: { askId: 'page', title, status: 'open' } }),
    message(2, { id: 'page-answered', text: 'May I?', ask: { askId: 'page-done', title, status: 'allowed' } })
  ]
  await open()
  expect(transcript().querySelector('[data-message-id="page-open"] .bot-bubble-ask')?.textContent).toBe('Wants to let ‘Organise notes’ use Create page in Projects in Notion without asking')
  expect(transcript().querySelector('[data-message-id="page-answered"]')?.nextElementSibling?.textContent).toBe('You let Inbox helper’s automation ‘Organise notes’ use Create page in Projects in Notion without asking')
})

const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
const { useBotTerminals, STOP_RETRY_MS } = await import('../../src/renderer/stores/botTerminalsStore')

describe('the Terminal view of the side panel', () => {
  const MAC = 'node_mac_mini'
  const FOLDER = 'C:\\Users\\me\\.mousse\\profiles\\p1\\bots\\files\\inbox'
  type Ref = { botId: string; node?: string }
  let created: Array<{ ref: Ref; agentId: string }>
  let killed: Array<{ ref: Ref; ptyId: string }>
  /** How the next start is answered, by the computer it names. */
  let answer: (ref: Ref) => Promise<{ ptyId: string; folder: string }>
  let output: ((payload: { ptyId: string; data: string }) => void) | undefined
  /** How the next stop is refused; none: it is confirmed. */
  let refuseKill: (() => never) | undefined

  beforeEach(() => {
    created = []
    killed = []
    refuseKill = undefined
    let next = 0
    answer = async (ref) => ({ ptyId: `pty-${++next}`, folder: ref.node ? '~/.mousse/profiles/p9/bots/files/inbox' : FOLDER })
    installPreload(fake, {
      app: { setViewedBot },
      pty: {
        onData: (cb: typeof output) => { output = cb; return () => { output = undefined } },
        onExit: () => () => {},
        bot: {
          create: vi.fn(async (ref: Ref, agentId: string) => { created.push({ ref, agentId }); return answer(ref) }),
          kill: vi.fn(async (ref: Ref, ptyId: string) => { killed.push({ ref, ptyId }); refuseKill?.() }),
          write: vi.fn(async () => undefined),
          resize: vi.fn(async () => undefined),
          isAlive: vi.fn(async () => true)
        }
      }
    })
    // One other computer the owner reaches, online.
    useComputersStore.setState({
      loaded: true,
      routed: true,
      devices: [{ node: MAC, name: 'Mac mini', kind: 'computer', self: false, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' } as never],
      byNode: { [MAC]: { node: MAC, name: 'Mac mini', online: true } as never }
    })
  })
  afterEach(() => {
    for (const id of Object.keys(useBotTerminals.getState().terminals)) useBotTerminals.getState().close(id)
    useComputersStore.setState(NO_COMPUTERS)
  })

  const panel = () => host.querySelector<HTMLElement>('aside.bot-side:not([inert])')!
  const tabs = () => [...panel().querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].map((element) => element.textContent)
  const tab = (label: string, index = 0) => [...panel().querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].filter((element) => element.textContent === label)[index]
  const pick = (label: string) => [...panel().querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((element) => element.textContent === label)
  const notice = () => panel().querySelector('.bot-terminal-notice')?.textContent ?? ''
  async function choose(computer: string) {
    await click(panel().querySelector('.bot-terminal-select'))
    await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.startsWith(computer)))
    await settle()
  }
  async function terminalTab() {
    await open()
    await click(button('Show side panel'))
    await click(pick('Terminal'))
    await settle()
  }

  it('runs a shell in the folder this computer picks for the bot; a tab switch or closing the panel keeps it, closing its tab ends it', async () => {
    await terminalTab()
    // The window names the bot alone: no folder, no computer.
    expect(created).toEqual([{ ref: { botId: 'inbox' }, agentId: expect.stringMatching(/^__project-shell__:/) }])
    expect(tabs()).toEqual(['Terminal'])
    expect(panel().querySelector('.bot-terminal-folder')?.getAttribute('title')).toBe(FOLDER)
    await act(async () => output?.({ ptyId: 'pty-1', data: 'PS inbox> ' }))
    const shown = xterms.shown.at(-1)!
    expect(shown.text).toBe('PS inbox> ')
    await addPanel('Files')
    await click(tab('Terminal'))
    await click(button('Hide side panel'))
    await click(button('Show side panel'))
    await act(async () => output?.({ ptyId: 'pty-1', data: 'ls' }))
    expect(tabs()).toEqual(['Terminal', 'Files'])
    expect(killed).toEqual([])
    // The same terminal, its output kept.
    expect(shown.disposed).toBe(false)
    expect(shown.text).toBe('PS inbox> ls')
    await click(tab('Terminal'))
    await click(button('Close Terminal', panel()))
    expect(killed).toEqual([{ ref: { botId: 'inbox' }, ptyId: 'pty-1' }])
    expect(shown.disposed).toBe(true)
  })

  it('picking another computer while the shell runs opens a new tab there and keeps the shell; a tab without one moves in place', async () => {
    await terminalTab()
    // That computer does not allow terminals from this one.
    answer = async () => { throw Object.assign(new Error('Not allowed'), { code: 'computer_forbidden', details: { node: MAC, reason: 'terminal_off' } }) }
    await choose('Mac mini')
    expect(created.at(-1)!.ref).toEqual({ botId: 'inbox', node: MAC })
    expect(tabs()).toEqual(['Terminal', 'Terminal · Mac mini'])
    expect(killed).toEqual([])
    expect(notice()).toContain('Mac mini doesn’t allow terminals from this computer')
    expect(panel().querySelector('.bot-terminal-notice p')?.getAttribute('title')).toBe('Allow it in Settings → Devices on Mac mini')
    // No shell runs in this tab: it moves back to this computer in place.
    answer = async () => ({ ptyId: 'pty-9', folder: FOLDER })
    await choose('This computer')
    expect(created.at(-1)!.ref).toEqual({ botId: 'inbox' })
    expect(tabs()).toEqual(['Terminal', 'Terminal'])
    expect(killed).toEqual([])
  })

  it('says a computer that is away, or too old for bots’ terminals, plainly', async () => {
    await terminalTab()
    for (const [code, words] of [['computer_offline', 'Mac mini is offline'], ['computer_outdated', 'Update Mousse on Mac mini to open a terminal there']]) {
      answer = async () => { throw Object.assign(new Error('no'), { code, details: { node: MAC } }) }
      await click(tab('Terminal'))
      await choose('Mac mini')
      expect(notice(), code).toContain(words)
    }
  })

  it('a running shell on a computer that goes offline says so and is kept; the menu labels that computer Offline', async () => {
    await terminalTab()
    await choose('Mac mini')
    expect(tabs()).toEqual(['Terminal', 'Terminal · Mac mini'])
    const overlay = () => panel().querySelector('.terminal-exited-overlay')?.textContent ?? ''
    expect(overlay()).toBe('')
    const online = (value: boolean) => act(async () => useComputersStore.setState({ byNode: { [MAC]: { node: MAC, name: 'Mac mini', online: value } as never } }))
    await online(false)
    expect(overlay()).toBe('Mac mini is offline')
    expect(killed).toEqual([])
    await click(panel().querySelector('.bot-terminal-select'))
    expect([...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent)).toEqual(['This computer', 'Mac miniOffline'])
    await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'Mac miniOffline'))
    await online(true)
    expect(overlay()).toBe('')
  })

  // A bot of another computer: its files folder is there, so its terminal is opened there, naming the bot by its own id
  // there; that computer's terminal switch for this one decides, and the tab says plainly when it refuses.
  it('a bot of another computer opens its terminal on that computer, at Use too, with no computer to pick, and says why when refused', async () => {
    const DESK = 'nod_00000000000000000000000001'
    useComputersStore.setState({
      devices: [{ node: DESK, name: 'Desk', kind: 'computer', self: false, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' } as never],
      byNode: { [DESK]: { node: DESK, name: 'Desk', online: true } as never }
    })
    await open(summary(`${DESK}:keeper`, { name: 'Keeper', lives: { node: DESK, name: 'Desk' } }))
    await click(button('Show side panel'))
    await click(pick('Terminal'))
    await settle()
    expect(created).toEqual([{ ref: { botId: 'keeper', node: DESK }, agentId: expect.stringMatching(/^__project-shell__:/) }])
    expect(tabs()).toEqual(['Terminal · Desk'])
    expect(panel().querySelector('.bot-terminal-folder')?.getAttribute('title')).toBe('~/.mousse/profiles/p9/bots/files/inbox')
    // Only that computer holds the bot's folder: nothing to pick.
    expect(panel().querySelector('.bot-terminal-select')).toBeNull()
    await act(async () => output?.({ ptyId: 'pty-1', data: '$ ' }))
    expect(xterms.shown.at(-1)!.text).toBe('$ ')
    await click(button('Close Terminal · Desk', panel()))
    expect(killed).toEqual([{ ref: { botId: 'keeper', node: DESK }, ptyId: 'pty-1' }])

    for (const [code, words] of [
      ['computer_forbidden', 'Desk doesn’t allow terminals from this computer'],
      ['computer_outdated', 'Update Mousse on Desk to open a terminal there']
    ]) {
      answer = async () => { throw Object.assign(new Error('no'), { code, details: { node: DESK, reason: 'terminal_off' } }) }
      await click(button('Show side panel'))
      await click(pick('Terminal'))
      await settle()
      expect(notice(), code).toContain(words)
      await click(button('Close Terminal · Desk', panel()))
    }

    // Connecting offers no Cancel back to this computer, which doesn't hold the bot: its tab's close ends it.
    answer = () => new Promise(() => {})
    await click(button('Show side panel'))
    await click(pick('Terminal'))
    await settle()
    expect(notice()).toContain('Connecting to Desk…')
    expect(button('Cancel', panel())).toBeUndefined()
    expect(created.every((entry) => entry.ref.node === DESK)).toBe(true)
  })

  // A tab closing is not the shell stopping: a stop the bot's computer did not confirm is asked again, after a wait and
  // as soon as that computer is back online, until it answers; a refusal for good is not asked again.
  describe('a stop of a bot of another computer’s shell that computer did not confirm', () => {
    const DESK = 'nod_00000000000000000000000001'
    const desk = (online: boolean) => act(async () => useComputersStore.setState({ byNode: { [DESK]: { node: DESK, name: 'Desk', online } as never } }))
    async function closeRefused(code: string) {
      useComputersStore.setState({
        devices: [{ node: DESK, name: 'Desk', kind: 'computer', self: false, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' } as never]
      })
      await desk(true)
      await open(summary(`${DESK}:keeper`, { name: 'Keeper', lives: { node: DESK, name: 'Desk' } }))
      await click(button('Show side panel'))
      await click(pick('Terminal'))
      await settle()
      refuseKill = () => { throw Object.assign(new Error('no'), { code, details: { node: DESK } }) }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await click(button('Close Terminal · Desk', panel()))
      await vi.advanceTimersByTimeAsync(0)
      expect(killed).toEqual([{ ref: { botId: 'keeper', node: DESK }, ptyId: 'pty-1' }])
    }
    afterEach(() => { vi.useRealTimers() })

    it('is asked again later and when that computer is back, until it confirms', async () => {
      await closeRefused('computer_offline')
      await vi.advanceTimersByTimeAsync(STOP_RETRY_MS[0])
      expect(killed).toHaveLength(2)
      refuseKill = undefined
      await desk(false)
      await desk(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(killed).toHaveLength(3)
      expect(killed.at(-1)).toEqual({ ref: { botId: 'keeper', node: DESK }, ptyId: 'pty-1' })
      // Confirmed: never asked again.
      await vi.advanceTimersByTimeAsync(STOP_RETRY_MS.at(-1)! * 3)
      expect(killed).toHaveLength(3)
    })

    it('is not asked again once that computer refuses this one for good', async () => {
      await closeRefused('computer_forbidden')
      await vi.advanceTimersByTimeAsync(STOP_RETRY_MS.at(-1)! * 3)
      expect(killed).toHaveLength(1)
    })
  })

  it('Cancel while it connects goes back to the computer the tab was on (this computer when it had none), and a late shell is stopped', async () => {
    await terminalTab()
    let late!: (value: { ptyId: string; folder: string }) => void
    answer = () => new Promise((resolve) => { late = resolve })
    await choose('Mac mini')
    expect(tabs()).toEqual(['Terminal', 'Terminal · Mac mini'])
    expect(notice()).toContain('Connecting to Mac mini…')
    answer = async () => ({ ptyId: 'pty-local', folder: FOLDER })
    await click(button('Cancel', panel()))
    await settle()
    expect(created.at(-1)!.ref).toEqual({ botId: 'inbox' })
    expect(tabs()).toEqual(['Terminal', 'Terminal'])
    await act(async () => late({ ptyId: 'pty-mac', folder: '~/x' }))
    await settle()
    expect(killed).toEqual([{ ref: { botId: 'inbox', node: MAC }, ptyId: 'pty-mac' }])
  })
})
