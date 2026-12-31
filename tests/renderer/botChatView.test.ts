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
import { createHash } from 'node:crypto'
import { AT, fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { setSidePanelSettings } from '../../src/renderer/lib/sidePanelSettings'
import type { BotChatMessage, BotLaunchedThread } from '../../src/shared/bots/personal/chat'
import { OFFERED_ROW_PREFIX, offeredRowText } from '../../src/shared/bots/personal/offers'
import { BOT_COLOUR_HEX } from '../../src/shared/bots/personal/look'
import type { PendingUserQuestions } from '../../src/shared/types'
import { MOUSSE_REFERENCE_MIME } from '../../src/shared/chatReferences'
import { threadInFilter } from '../../src/renderer/lib/threadFilter'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// xterm draws on a canvas jsdom lacks.
vi.mock('@xterm/xterm', () => import('./xtermStub'))
vi.mock('@xterm/addon-fit', () => import('./xtermStub'))
vi.mock('@xterm/addon-unicode11', () => import('./xtermStub'))
vi.mock('@xterm/addon-web-links', () => import('./xtermStub'))
vi.mock('@xterm/addon-webgl', () => import('./xtermStub'))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../../src/renderer/components/ComposerQuestionModal', async (importOriginal) => ({ ...(await importOriginal<object>()), ComposerQuestionModal: () => null }))
// The composer's microphone pulls in audio worklets jsdom does not have; these tests never record.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
// Voice chat's session, without a microphone or speech models: only the target the chat gave it.
const voice = vi.hoisted(() => ({ options: null as import('../../src/renderer/voice/VoiceSession').VoiceSessionOptions | null }))
vi.mock('../../src/renderer/voice/VoiceSession', () => ({
  VoiceSession: class {
    constructor(options: NonNullable<typeof voice.options>) { voice.options = options }
    async start() { voice.options!.onChange({ state: 'listening', words: null, levels: null }); return true }
    end() { voice.options!.onChange({ state: 'ended', words: null, levels: null }) }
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

// Each link a message draws is read by `classifyLink` as it draws: the count says how often message links draw again.
const links = vi.hoisted(() => ({ classified: 0 }))
vi.mock('../../src/renderer/utils/chatLinks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/utils/chatLinks')>()
  return { ...actual, classifyLink: (...args: Parameters<typeof actual.classifyLink>) => { links.classified++; return actual.classifyLink(...args) } }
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
/** The needs-you slot above the message box: what waits on the owner, one item at a time. */
const needsYou = () => host.querySelector<HTMLElement>('section[aria-label="Needs you"]')!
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
      // The bubble says what it asks; its controls are in the needs-you slot above the message box.
      expect(transcript().querySelector('[data-message-id="a1"] .bot-bubble-ask')?.textContent).toBe('Read F:\\Invoices on Desktop?')
      expect(transcript().querySelector('[data-message-id="a1"] [role="group"]')).toBeNull()
      const ask = needsYou()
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
      expect(needsYou().querySelector('[role="group"]')).toBeNull()
    })
  })

  it('an ask whose note names what it is about shows it without Details', async () => {
    fake.chats.inbox = [message(1, { id: 'a1', text: 'One moment.', ask: { askId: 'k1', title: 'look up a password it keeps', note: '“Garage door”. It asks first.', noteShown: true, status: 'open' } })]
    await open()
    expect(needsYou().textContent).toContain('“Garage door”. It asks first.')
    expect([...needsYou().querySelectorAll('[role="group"] button')].map((choice) => choice.textContent)).toEqual(['Allow', 'Not now'])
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
      expect(transcript().querySelector('[data-message-id="a1"] [role="group"]')).toBeNull()
      const ask = needsYou()
      expect(ask.textContent).toContain('So you can see the page.')
      expect([...ask.querySelectorAll('[role="group"] button')].map((choice) => choice.textContent)).toEqual(['Open in browser', 'Open on port 5173', "Don't allow"])
      // Another device changed the sandbox since the chat opened: the answer reads the revision there now.
      fake.sandboxes.inbox = { ...fake.sandboxes.inbox!, setting: { ...fake.sandboxes.inbox!.setting, revision: 6 } }
      await click(button('Open in browser', ask))
      await settle()
      expect(fake.calls.filter(([name]) => name === 'sandboxForward')).toEqual([['sandboxForward', 'inbox', { open: { port: 5173, to: 'browser' } }, 6, 'k1']])
      expect(opened).toHaveBeenCalledWith('http://ffw1.localhost:51234/', '_blank', 'noopener,noreferrer')
      expect(needsYou().querySelector('[role="group"]')).toBeNull()
      opened.mockRestore()
    })
  })

  it('says how long the bot worked for a reply, not how long after the message it answers it came', async () => {
    const reply = (seq: number, more: Partial<BotChatMessage>) => message(seq, { at: '2026-11-12T17:30:35.000Z', kind: 'run_report', chips: [{ icon: 'read', text: 'read the log' }], replyTo: { id: 'o1', author: 'owner', text: 'No' }, ...more })
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', at: '2026-11-12T10:00:00.000Z', text: 'No' }), reply(2, { workedMs: 36_000 }), reply(3, { workedMs: 3_725_000 }), reply(4, {})]
    await open()
    expect([...transcript().querySelectorAll('.bot-worked')].map((line) => [line.textContent, line.getAttribute('aria-label')]))
      .toEqual([['36s', 'Worked for 36s'], ['1h 2m', 'Worked for 1h 2m'], ['Steps', 'Steps']])
  })

  it('a message on its way joins its group, and shows its time with a small clock beside it, never "Sending…"', async () => {
    // Both within one minute, or each would keep its time.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-12T10:00:10.000Z') })
    onTestFinished(() => { vi.useRealTimers() })
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', at: '2026-11-12T10:00:00.000Z', text: 'First' })]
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
    // The message above gives up its time now, not once this one is sent: that would move the chat a second time.
    expect(transcript().querySelector('[data-message-id="o1"] time.bot-bubble-time')).toBeNull()
  })

  it('says which messages wait for the owner’s answer, until the card is gone', async () => {
    const held = message(3, { id: 'o3', author: 'owner', text: 'Also check the parking', waitsForAnswer: true })
    fake.chats.inbox = [
      message(1, { id: 'o1', author: 'owner', text: 'Book the flat' }),
      message(2, { id: 'b2', activationId: 'run-1', text: 'Which flat?', question: { questionId: 'q1', choices: [], other: true, status: 'open' } }),
      held
    ]
    await open()
    const line = (id: string) => transcript().querySelector(`[data-message-id="${id}"] .bot-receipt`)?.textContent
    expect(line('o3')).toBe('Waiting for your answer')
    expect(line('o1')).toBeUndefined()
    const { waitsForAnswer: _, ...read } = held
    fake.chats.inbox = [...fake.chats.inbox.slice(0, 2), read]
    await act(async () => { useBotsStore.setState(({ chats }) => ({ chats: { ...chats, inbox: { ...chats.inbox!, messages: fake.chats.inbox!, open: [] } } })) })
    expect(line('o3')).toBeUndefined()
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

  it.each([
    ['on the line of a failure', { kind: 'error' as const, text: 'It failed.', error: { text: 'It failed.' } }, '.bot-error'],
    ['beside the words a Stop cut off', { text: 'Day one', cut: true as const }, '.bot-cut-mark'],
    ['under the message, stopped before a word', undefined, '.chat-transcript > .bot-not-sent']
  ])('Retry stands %s, asks the bot once, and goes as the owner writes on', async (_, end, place) => {
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'Plan the trip', activationId: 'a1' }), ...(end ? [message(2, { id: 'e1', activationId: 'a1', ...end })] : [])]
    await open({ ...inbox, retry: end ? { messageId: 'e1' } : {} })
    const retry = () => transcript().querySelector<HTMLElement>(place)
    expect(retry()!.textContent).toContain(end?.kind === 'error' ? 'It failed.' : 'Stopped · Retry')
    await click(button('Retry', retry()!))
    expect(fake.client.retry).toHaveBeenCalledWith('inbox')
    expect(fake.client.send).not.toHaveBeenCalled()
    vi.mocked(fake.client.send).mockImplementationOnce(() => new Promise(() => {}))
    await type(box(), 'Never mind')
    await press('Enter')
    expect([...transcript().querySelectorAll('button')].some((each) => each.textContent === 'Retry')).toBe(false)
  })

  it.each([
    ['its answer is all that is left of a message\'s', 'chat', []],
    ['work\'s stays, as what happened', 'work', ['Paused until 14:00']]
  ] as const)('a usage pause is said once, under the chat; when it ends, %s', async (_, lane, left) => {
    const line = message(2, { id: 'e1', kind: 'error', text: '', error: { text: 'Paused until 14:00', lane, action: { kind: 'resume', label: 'Resume' } } })
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'Plan the trip' }), line, message(3, { id: 'o2', author: 'owner', text: 'And pack' })]
    await open({ ...inbox, state: 'paused' })
    expect(host.querySelector('.bot-paused-line')!.textContent).toContain('Paused until 14:00')
    expect(transcript().querySelectorAll('.bot-error')).toHaveLength(0)
    await act(async () => { useBotsStore.setState(({ bots }) => ({ bots: bots.map((each) => (each.id === 'inbox' ? { ...each, state: 'idle' as const } : each)) })) })
    expect([...transcript().querySelectorAll('.bot-error')].map((each) => each.textContent)).toEqual(left)
  })

  it('folds offered messages from a bot on another computer behind the bot exchange chip and draws its bubble when opened', async () => {
    const localMouskey = summary('local-mouskey', { name: 'Mouskey', look: { kind: 'mouse', colour: 'green', accessory: 'none', eyes: 'round', eyeColour: 'black' } })
    const remoteMouskey = summary('nod_000000000000000000000001:mouskey', {
      name: 'Mouskey',
      look: { kind: 'mousse', colour: 'teal', accessory: 'none', eyes: 'round', eyeColour: 'black' },
      lives: { node: 'nod_000000000000000000000001', name: 'Avarnic’s Mac mini' }
    })
    fake.chats.inbox = [
      message(1, { id: `${OFFERED_ROW_PREFIX}aaa`, kind: 'notice', text: offeredRowText({ fromName: 'Mouskey', computer: 'Avarnic’s Mac mini', message: 'First voice check.\n\nSecond paragraph.' }) }),
      message(2, { id: `${OFFERED_ROW_PREFIX}bbb`, kind: 'notice', text: offeredRowText({ fromName: 'Mouskey', computer: 'Avarnic’s Mac mini', message: 'Second update.' }) })
    ]
    fake.bots = [inbox, localMouskey, remoteMouskey]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(inbox.id))
    await settle()

    // Collapsed by default behind one bot exchange pill, never raw markdown headers.
    const chip = transcript().querySelector<HTMLButtonElement>('.bot-exchange-line > button')
    expect(chip?.textContent).toBe('Mouskey sent 2 messages')
    expect(chip?.getAttribute('aria-expanded')).toBe('false')
    expect(transcript().querySelector(`[data-message-id="${OFFERED_ROW_PREFIX}aaa"]`)).toBeNull()

    // Opening the chip draws both offered rows as Mouskey's own bubbles, using the remote bot's colour and stripping the wrapper.
    await click(chip)
    const first = transcript().querySelector<HTMLElement>(`[data-message-id="${OFFERED_ROW_PREFIX}aaa"]`)!
    expect(first).toBeTruthy()
    expect(first.style.getPropertyValue('--from-colour')).toBe(BOT_COLOUR_HEX.teal)
    expect(first.querySelector('.bot-from-name')?.textContent).toBe('Mouskey on Avarnic’s Mac mini · sent by you')
    expect(first.querySelector('.bot-markdown')?.textContent).toContain('First voice check.')
    expect(first.querySelector('.bot-markdown')?.textContent).toContain('Second paragraph.')
    expect(first.querySelector('.bot-markdown')?.textContent).not.toContain('Message from your bot')
    expect(first.querySelector('blockquote')).toBeNull()
  })
})

describe('while it works', () => {
  it('keeps its typing bubble under the owner’s newest message: one on its way, then the same one saved', async () => {
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'again' })]
    fake.live.inbox = { activationId: 'act1' }
    await open({ ...inbox, state: 'working', stateText: 'Working…', chat: { activationId: 'act1' } })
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

  it('starts the words beside its dots anew under a reply it posts while it works on', async () => {
    const chat = { ...inbox, state: 'working' as const, stateText: 'Working…', chat: { activationId: 'act1' } }
    fake.chats.inbox = [message(1, { id: 'o1', author: 'owner', text: 'plan it, then a quiz' })]
    fake.live.inbox = { activationId: 'act1', status: 'Writing the plan' }
    await open(chat)
    await settle()
    const doing = () => transcript().querySelector('.bot-typing')?.textContent
    expect(doing()).toContain('Writing the plan')
    fake.live.inbox = { activationId: 'act1' }
    await act(async () => { useBotsStore.setState({ statuses: {} }); fake.emit.message('inbox', message(2, { text: 'Your plan: plan.md', activationId: 'act1' })) })
    // The dots come back a moment after its reply, as it works on.
    await vi.waitFor(async () => { await settle(); expect(doing()).toBeDefined() }, { timeout: 5_000 })
    expect(doing()).not.toContain('Writing the plan')
  })
})

describe('the composer', () => {
  describe('/ commands', () => {
    const list = () => host.querySelector('#composer-command-suggestions')
    const rows = () => [...(list()?.querySelectorAll('[role="option"]') ?? [])].map((row) => row.textContent)
    const notes = () => [...transcript().querySelectorAll('.bot-system-line.is-note')].map((line) => line.textContent)
    const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]')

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
  })

  it('typing in a long chat draws no message again and reads no transcript layout', async () => {
    // A long chat as people have it: markdown, links, file paths and pictures, from both sides. Before the composer kept
    // its own draft, each keystroke drew the whole chat: every link again (96 here) and a forced read of the transcript.
    fake.chats.inbox = Array.from({ length: 48 }, (_, index) => message(index + 1, index % 2
      ? { text: `**Reply ${index}** with [a link](https://example.com/${index}), \`C:/work/notes-${index}.md\` and ![a picture](https://example.com/${index}.png)\n\n- one\n- two` }
      : { author: 'owner', text: `Question ${index} about https://example.com/q${index}` }))
    await open()
    await settle()
    expect(transcript().querySelectorAll('[data-message-id]').length).toBeGreaterThan(40)
    const lane = transcript()
    const reads = { boxes: 0, heights: 0 }
    const rect = Element.prototype.getBoundingClientRect
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { if (lane.contains(this)) reads.boxes++; return rect.call(this) })
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { if (this === lane) reads.heights++; return 0 })
    markdown.renders = 0
    links.classified = 0
    const words = 'hello there'
    for (let at = 1; at <= words.length; at += 1) await type(box(), words.slice(0, at))
    expect(box().value).toBe(words)
    expect({ markdown: markdown.renders, links: links.classified, boxes: reads.boxes, heights: reads.heights }).toEqual({ markdown: 0, links: 0, boxes: 0, heights: 0 })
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
})

describe('the menu', () => {
  it('deletes after a confirm that says what is kept', async () => {
    await open()
    await click(button('Bot menu'))
    await click(button('Delete bot'))
    const confirm = host.querySelector('[role="dialog"]')!
    expect(document.getElementById(confirm.getAttribute('aria-labelledby')!)?.textContent).toBe('Delete Inbox helper?')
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
})

describe('landing on a message', () => {
  const lit = () => [...transcript().querySelectorAll('.is-shown')].map((element) => element.getAttribute('data-turn-key') ?? element.querySelector('[data-message-id]')?.getAttribute('data-message-id'))
  const quote = () => host.querySelector<HTMLButtonElement>('.bot-reply-quote')!
  /** Holds every page of older messages asked for until `release` answers them (or `fail` rejects them). */
  function holdOlderPages() {
    const held: Array<{ answer(): void; reject(cause: Error): void }> = []
    let holding = true
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    vi.mocked(fake.client.messages).mockImplementation((botId, page) => (page?.beforeSeq === undefined || !holding
      ? original(botId, page)
      : new Promise((resolve, reject) => { held.push({ answer: () => resolve(original(botId, page)), reject }) })))
    const finish = async (each: (call: (typeof held)[number]) => void) => {
      holding = false
      await act(async () => { for (const call of held.splice(0)) each(call) })
      await settle()
    }
    return { release: () => finish((call) => call.answer()), fail: (cause: Error) => finish((call) => call.reject(cause)) }
  }

  it('says a message is gone only when the whole chat was read without it, never when a page failed', async () => {
    const { openBotMessage } = await import('../../src/renderer/lib/botMessageLink')
    const { dismissToast, isToastShown } = await import('../../src/renderer/components/ui/Toast')
    dismissToast()
    fake.chats.inbox = Array.from({ length: 60 }, (_, index) => message(index + 1))
    await open()
    // The older page fails: the message may still be there, so nothing says it is gone.
    const failing = holdOlderPages()
    await act(async () => { void openBotMessage('inbox', 'm404') })
    await failing.fail(new Error('offline'))
    expect(isToastShown('bot-message-gone')).toBe(false)
    expect(await useBotsStore.getState().findMessage('inbox', 'm404')).toBe('gone')
    // Read to its start without it: it is gone.
    await act(async () => { void openBotMessage('inbox', 'm405') })
    await settle()
    expect(isToastShown('bot-message-gone')).toBe(true)
    expect(useBotsStore.getState().chats.inbox).toMatchObject({ hasMore: false, loaded: true, stale: false })
    expect(await useBotsStore.getState().loadOlder('inbox')).toBe('exhausted')
  })

  it('a chat that could not be read again does not call a newer message gone', async () => {
    const { openBotMessage } = await import('../../src/renderer/lib/botMessageLink')
    const { dismissToast, isToastShown } = await import('../../src/renderer/components/ui/Toast')
    dismissToast()
    fake.chats.inbox = [message(1), message(2)]
    await open()
    // A reply came while the chat was not read; reading it again fails as its link is opened.
    fake.chats.inbox = [...fake.chats.inbox, message(3)]
    vi.mocked(fake.client.messages).mockRejectedValueOnce(new Error('offline'))
    await act(async () => { await openBotMessage('inbox', 'm3') })
    await settle()
    expect(isToastShown('bot-message-gone')).toBe(false)
    expect(await useBotsStore.getState().findMessage('inbox', 'm3')).toBe('failed')
    // Read again, it is there.
    await act(async () => { await useBotsStore.getState().loadChat('inbox') })
    expect(useBotsStore.getState().chats.inbox).toMatchObject({ loaded: true })
    expect(await useBotsStore.getState().findMessage('inbox', 'm3')).toBe('found')
  })

  it('one landing at a time: a newer one, or leaving the chat, stops one still loading, which neither lights nor says gone', async () => {
    const { openBotMessage } = await import('../../src/renderer/lib/botMessageLink')
    const { dismissToast, isToastShown } = await import('../../src/renderer/components/ui/Toast')
    dismissToast()
    fake.chats.inbox = [...Array.from({ length: 59 }, (_, index) => message(index + 1)), message(60, { author: 'owner', text: 'About that', replyTo: { id: 'm58', author: 'bot', text: 'Message 58' } })]
    await open()
    // Open in chat asks for a message older than what is held; the quote is clicked while that page is on its way.
    const held = holdOlderPages()
    await act(async () => { void openBotMessage('inbox', 'm404') })
    await click(quote())
    await settle()
    expect(lit()).toEqual(['m58'])
    await held.release()
    expect(isToastShown('bot-message-gone')).toBe(false)
    expect(lit()).toEqual(['m58'])

    // Leaving the chat while a page is on its way stops that landing too.
    // Read again, the newest page is full: older history may exist again.
    await act(async () => { await useBotsStore.getState().loadChat('inbox') })
    expect(useBotsStore.getState().chats.inbox!.hasMore).toBe(true)
    const away = holdOlderPages()
    fake.bots = [inbox, summary('garden', { name: 'Garden' })]
    await act(async () => { await useBotsStore.getState().refresh() })
    await act(async () => { void openBotMessage('inbox', 'm404') })
    await act(async () => useChatsStore.getState().openBot('garden'))
    await away.release()
    expect(isToastShown('bot-message-gone')).toBe(false)
  })
})

describe('reply quotes', () => {
  const quoted = () => [...transcript().querySelectorAll('.bot-reply-quote')].map((element) => element.closest('article')?.getAttribute('data-message-id'))

  it("the owner's reply keeps its quote from sending to sent, even right under what it quotes; the bot's does not repeat the message above", async () => {
    fake.chats.inbox = [message(1, { text: 'First' }), message(2, { text: 'Second' })]
    await open()
    let answer: ((row: BotChatMessage) => void) | undefined
    vi.mocked(fake.client.send).mockImplementation(() => new Promise<BotChatMessage>((resolve) => { answer = resolve }))
    await act(async () => {
      useBotsStore.getState().setReplyingTo('inbox', { id: 'm2', author: 'bot', text: 'Second' })
      useBotsStore.getState().setDraft('inbox', 'About that')
      void useBotsStore.getState().send('inbox')
    })
    await settle()
    const key = vi.mocked(fake.client.send).mock.calls[0]![2]
    expect(quoted()).toEqual([`pending:${key}`])

    // Its saved copy comes as an event before the send's answer, then the answer: the quote stays on both.
    const sent = message(3, { author: 'owner', text: 'About that', clientRequestId: key, replyTo: { id: 'm2', author: 'bot', text: 'Second' } })
    await act(async () => { fake.emit.message('inbox', sent) })
    expect(quoted()).toEqual(['m3'])
    await act(async () => { answer!(sent) })
    await settle()
    expect(quoted()).toEqual(['m3'])

    // Read again from history, with a reply of the owner's further down and two of the bot's: the bot's right under what
    // it answers shows no quote, one further down does.
    fake.chats.inbox = [
      message(1, { text: 'First' }), message(2, { text: 'Second' }), sent,
      message(4, { author: 'owner', text: 'And this', replyTo: { id: 'm1', author: 'bot', text: 'First' } }),
      message(5, { text: 'Sure', replyTo: { id: 'm4', author: 'owner', text: 'And this' } }),
      message(6, { text: 'Done', replyTo: { id: 'm3', author: 'owner', text: 'About that' } })
    ]
    await act(async () => { await useBotsStore.getState().loadChat('inbox') })
    await settle()
    expect(quoted()).toEqual(['m3', 'm4', 'm6'])
  })
})

it('a double-click beside a message replies to it, and never on its words or while the bot’s computer is away', async () => {
  fake.chats.inbox = [message(1, { text: 'First' })]
  await open()
  const twice = (where: string) => act(async () => {
    for (const type of ['mousedown', 'dblclick']) transcript().querySelector(where)!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
  })
  const beside = '[data-message-id="m1"]'
  await twice('[data-find-text]')
  expect(useBotsStore.getState().replyingTo.inbox ?? null).toBeNull()
  await twice(beside)
  expect(useBotsStore.getState().replyingTo.inbox).toMatchObject({ id: 'm1', author: 'bot' })
  await act(async () => useBotsStore.getState().setReplyingTo('inbox', null))
  await act(async () => useBotsStore.setState((state) => ({ bots: state.bots.map((bot) => ({ ...bot, lives: { node: 'laptop', name: 'Laptop', offline: true as const } })) })))
  await twice(beside)
  expect(useBotsStore.getState().replyingTo.inbox ?? null).toBeNull()
})

describe('long replies', () => {
  /** Makes every message whose words start with "Long" tall enough to fold, measured when `measure` runs. */
  function tallLongMessages() {
    const folds = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly measure: () => void) {}
      observe(element: Element) { if (element.classList.contains('bot-message-fold-inner')) folds.set(element, this.measure) }
      unobserve(element: Element) { folds.delete(element) }
      disconnect() { for (const [element, measure] of folds) if (measure === this.measure) folds.delete(element) }
    })
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('bot-message-fold-inner') && this.textContent?.startsWith('Long') ? 2000 : 0
    })
    return async () => { await act(async () => { for (const measure of [...folds.values()]) measure() }) }
  }
  const expanded = (id: string) => transcript().querySelector(`[data-turn-key="${id}"] .bot-message-fold-toggle`)?.getAttribute('aria-expanded')

  it('a long reply that arrives while the chat is open starts expanded, keeps a fold you chose, and folds when you come back', async () => {
    const measure = tallLongMessages()
    // The service saves a message before it announces it, so a chat read again has it.
    const arrives = async (row: BotChatMessage) => {
      fake.chats.inbox = [...fake.chats.inbox!, row]
      await act(async () => fake.emit.message('inbox', row))
    }
    fake.chats.inbox = [message(1, { text: 'Long answer from before' }), message(2, { author: 'owner', text: 'And now?' })]
    fake.bots = [inbox, summary('garden', { name: 'Garden' })]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await measure()
    expect(expanded('m1')).toBe('false')
    await arrives(message(3, { text: 'Long answer just now' }))
    await measure()
    expect(expanded('m3')).toBe('true')
    // Folded by hand, it stays folded as more arrives.
    await click(transcript().querySelector('[data-turn-key="m3"] .bot-message-fold-toggle'))
    await arrives(message(4, { text: 'Long second answer' }))
    await measure()
    expect([expanded('m3'), expanded('m4')]).toEqual(['false', 'true'])
    // Away and back, every long reply is folded.
    await act(async () => useChatsStore.getState().openBot('garden'))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await measure()
    expect([expanded('m1'), expanded('m3'), expanded('m4')]).toEqual(['false', 'false', 'false'])
  })

  it('the first long reply of an empty chat starts expanded', async () => {
    const measure = tallLongMessages()
    fake.chats.inbox = []
    await open()
    await act(async () => fake.emit.message('inbox', message(1, { text: 'Long first answer' })))
    await measure()
    expect(expanded('m1')).toBe('true')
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

  // The line under the bot's name says what its presence says it does now, and opens the list of its jobs and threads.
  const jobs = () => host.querySelector<HTMLElement>('.bot-header-who button.bot-presence')!
  const sticker = () => host.querySelector('.bot-header-about .bot-sticker')
  const line = () => host.querySelector('.chat-conversation-header .bot-header-who .bot-presence')?.textContent ?? null

  it('names its work under its name, and that line opens the list with Stop on each piece; the chat stays free', async () => {
    await open(working)
    expect(line()).toBe('Working on Vacuum comparison +1')
    expect(sticker()?.getAttribute('data-kind')).toBe('working')
    await act(async () => fake.emit.activity('inbox', { icon: 'search', text: 'searching the web', highlight: 'vacuum', live: true }, 'act_w1'))
    // No strip above the composer: the list opens from the header.
    expect(document.querySelector('.bot-work')).toBeNull()
    await click(jobs())
    expect([...document.querySelectorAll('.bot-work-line')].map((line) => line.textContent)).toEqual(['Vacuum comparisonsearching the web vacuum · 4 min', 'Train timesqueued'])
    // The chat is free: nothing typing, and the composer sends.
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    expect(button('Stop run')).toBeUndefined()
    await click(button('Stop Vacuum comparison'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'act_w1'])
  })

  it.each([
    ['the job it works on, and how many more run', { state: 'working', line: 'Working on Price check', more: 1 }, 'Working on Price check +1'],
    ['the thread it started', { state: 'working', line: 'Managing Flat hunt', more: 0 }, 'Managing Flat hunt'],
    ['the background command it waits on', { state: 'free', line: 'Waiting on Build logs', more: 0 }, 'Waiting on Build logs'],
    ['that it types', { state: 'typing', line: 'Typing…', lead: { activationId: 'act_c1', kind: 'chat', line: '' }, more: 2 }, 'Typing… +2'],
    // Its line names none of what runs: no "+1" beside the question (the list the line opens has it).
    ['what it waits on you for', { state: 'needs_you', line: 'Asked: Which flat?', more: 1, needsYou: true }, 'Asked: Which flat?'],
    ['"free" while nothing of it runs', { state: 'free', line: '', more: 0 }, 'free']
  ] as const)('the line under its name says %s, read from its presence alone', async (_, presence, shown) => {
    // Its older status fields say something else: the line follows the presence.
    await open(summary('inbox', { name: 'Inbox helper', state: 'idle', stateText: 'Older words', presence }))
    expect(line()).toBe(shown)
  })

  it('the line never repeats what the chat says once: waiting for the internet, a pause, its computer offline', async () => {
    const offline = 'Waiting for internet'
    const desk = 'nod_000000000000000000000001'
    const bots = [
      // Everything it runs waits for the internet: the chat's one live bubble says so.
      summary('net', { name: 'Net', chat: { activationId: 'act_c1', offline: true }, presence: { state: 'offline', line: offline, lead: { activationId: 'act_c1', kind: 'chat', line: offline, waiting: true }, more: 1 } }),
      // Only its chat turn waits for the internet, while a job runs.
      summary('net2', { name: 'Net two', chat: { activationId: 'act_c2', offline: true }, presence: { state: 'working', line: offline, lead: { activationId: 'act_c2', kind: 'chat', line: offline, waiting: true }, more: 1 } }),
      // Paused: the line above the composer, with Resume.
      summary('rest', { name: 'Rest', state: 'paused', presence: { state: 'paused', line: 'Paused until 14:00', more: 0 } }),
      // Its computer is offline: one line where the composer was.
      summary(`${desk}:far`, { name: 'Far', lives: { node: desk, name: 'Desk', offline: true }, presence: { state: 'working', line: 'Working on Price check', more: 0 } })
    ]
    const said = (words: string) => host.querySelector('.bot-conversation')!.textContent!.split(words).length - 1
    fake.bots = bots
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    for (const [id, words] of [['net', offline], ['net2', offline], ['rest', 'Paused until 14:00'], [`${desk}:far`, 'Desk is offline']] as const) {
      await act(async () => useChatsStore.getState().openBot(id))
      expect(host.querySelector('.bot-header-name h1')!.textContent).toBe(bots.find((bot) => bot.id === id)!.name)
      expect(line()).toBeNull()
      expect(said(words)).toBe(1)
    }
  })

  it('while the chat says it is paused or waits for the internet, the line only counts what it runs, and still opens the list', async () => {
    for (const presence of [{ state: 'paused', line: 'Paused until 14:00', more: 0 }, { state: 'offline', line: 'Waiting for internet', more: 1 }] as const) {
      await open({ ...working, presence })
      expect(line()).toBe('2 jobs')
      await click(jobs())
      expect(document.querySelectorAll('.bot-work-line')).toHaveLength(2)
      await click(jobs())
    }
  })

  it('work held for the owner’s answer to its question says it waits on them; other held work says held', async () => {
    const asked = { id: 'act_w3', title: 'Flat hunt', status: 'paused' as const, waitsFor: 'answer' as const, startedAt: new Date(Date.now() - 4 * 60_000).toISOString() }
    const held = { id: 'act_w4', title: 'Vacuums', status: 'paused' as const, startedAt: new Date(Date.now() - 4 * 60_000).toISOString() }
    await open({ ...working, state: 'needs_you', stateText: 'Asked: Which flat?', work: [asked, held] })
    await click(jobs())
    expect([...document.querySelectorAll('.bot-work-line')].map((line) => line.textContent)).toEqual(['Flat huntwaiting on you · 4 min', 'Vacuumsheld · 4 min'])
    await click(button('Stop Flat hunt'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'act_w3'])
  })

  it('work that runs leads its list ahead of work held for hours, whose tooltips sit beside the list', async () => {
    const held = { id: 'act_w5', title: 'Disk cleanup', status: 'paused' as const, startedAt: new Date(Date.now() - 30 * 60 * 60_000).toISOString(), scheduled: true as const }
    const running = { ...working.work![0]!, startedAt: new Date().toISOString() }
    await open({ ...working, work: [held, running, working.work![1]!] })
    await click(jobs())
    expect([...document.querySelectorAll('.bot-work-title')].map((title) => title.textContent)).toEqual(['Vacuum comparison', 'Disk cleanup', 'Train times'])
    expect(document.querySelector('.bot-work')!.getAttribute('data-tooltip-placement')).toBe('outside')
  })

  it('work on a model the owner named says which in its line, with the details on hover', async () => {
    const detail = 'Opus 5.5 on Claude Code, high reasoning, for this work only'
    await open({ ...working, work: [{ ...working.work![0]!, model: { name: 'Opus 5.5', detail } }] })
    await click(jobs())
    const line = document.querySelector('.bot-work-line')!
    expect(line.textContent).toBe('Vacuum comparisonworking · Opus 5.5 · 4 min')
    expect(line.querySelector('[title]')!.getAttribute('title')).toBe(detail)
  })

  it("work with subagents running says how many in its row's details, each one's title, model and entry on hover, and keeps its Stop", async () => {
    const subagents = [{ title: 'Prices', model: 'Some Model on OpenRouter' }, { title: 'Reviews', model: 'Haiku 5.5 on Claude Code, low reasoning', lacks: ['run commands'] }]
    await open({ ...working, work: [{ ...working.work![0]!, subagents }] })
    await click(jobs())
    const line = document.querySelector('.bot-work-line')!
    expect(line.textContent).toBe('Vacuum comparisonworking · 2 subagents · 4 min')
    expect(line.querySelector('.bot-work-subagents')!.getAttribute('title')).toBe("Prices · Some Model on OpenRouter\nReviews · Haiku 5.5 on Claude Code, low reasoning · can't run commands there")
    await click(button('Stop Vacuum comparison'))
    expect(fake.calls).toContainEqual(['stopWork', 'inbox', 'act_w1'])
  })

  it("the chat's own turn types in its one bubble, with how many more run, and has Stop; the header still opens the work", async () => {
    await open({ ...working, chat: { activationId: 'act_c1' } })
    expect(transcript().querySelectorAll('.bot-typing')).toHaveLength(1)
    expect(transcript().querySelector('.bot-typing-more')?.textContent).toBe('+2 more')
    expect(sticker()?.getAttribute('data-kind')).toBe('typing')
    expect(button('Stop run')).toBeDefined()
    await click(jobs())
    expect(document.querySelectorAll('.bot-work-line')).toHaveLength(2)
  })

  it("a turn no person started (a wake-up, a thread's notice, another bot's message) has Stop too, which names that turn", async () => {
    await open({ ...working, chat: { activationId: 'act_wake1', fromBot: true } })
    await click(button('Stop run')!)
    expect(fake.client.stop).toHaveBeenCalledWith('inbox', 'act_wake1')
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
      await click(jobs())
      const list = document.querySelector('[aria-label="Threads it started"]')!
      const icon = (title: string) => list.querySelector(`[title="Open ${title}"] [data-provider-icon]`)?.getAttribute('data-provider-icon')
      expect(icon('Dictation')).toBe('openai')
      expect(icon('Typing dots')).toBe('claude')
      expect(icon('Quick check')).toBe('generic')
    })

    it('lists working threads first, then those waiting on you, each with its state, project and last update; the rest under Recent', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      await click(jobs())
      expect(rows().slice(0, 2)).toEqual([['Dictation', 'working', 'working'], ['Typing dots', 'waiting on you', 'waiting']])
      expect(document.querySelector('.bot-thread-meta')!.textContent).toBe('Mousse · updated 1m ago')
      expect(recent()).toBe('Recent4')
      expect(rows().slice(2)).toEqual([['Never ran', 'idle', 'idle'], ['Broken', 'failed', 'failed'], ['Halted', 'stopped', 'failed'], ['Old run', 'done', 'done']])
    })

    it('while something runs, Recent opens folded: Show more unfolds it, Show less folds it, and every opening starts folded', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      const fold = () => document.querySelector('.bot-work-fold')!
      const more = () => document.querySelector<HTMLButtonElement>('.bot-work-more')!
      await click(jobs())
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
      await click(jobs())
      expect(fold().hasAttribute('inert')).toBe(true)
      // The arrow keys pass over the folded rows: from the last working row to Show more.
      await act(async () => document.querySelector<HTMLElement>('.bot-thread-line[data-tone="waiting"]')!.focus())
      await keydown('ArrowDown')
      expect(document.activeElement).toBe(more())
    })

    it('opens a thread from its row, moves along the list with the arrow keys, and closes on Escape or a click away', async () => {
      opened.ids.length = 0
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      // From the keyboard: the list opens on the first row.
      await act(async () => jobs().focus())
      await keydown('ArrowDown')
      expect(document.activeElement?.textContent).toContain('Dictation')
      await keydown('ArrowDown')
      expect(document.activeElement?.textContent).toContain('Typing dots')
      await keydown('ArrowUp')
      expect(document.activeElement?.textContent).toContain('Dictation')
      await keydown('Escape')
      expect(document.querySelector('.bot-work')).toBeNull()
      expect(document.activeElement).toBe(jobs())
      await click(jobs())
      await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
      expect(document.querySelector('.bot-work')).toBeNull()
      await click(jobs())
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
      await act(async () => jobs().focus())
      await keydown('ArrowDown')
      expect(document.activeElement?.textContent).toContain('Dictation')
      expect(hiddenAtFocus).toEqual([false])
      expect(host.querySelector('.bot-work')).toBeNull()
      expect(document.querySelector('.bot-work')!.style.position).toBe('fixed')
    })

    it('Tab keeps the order beside the line: in from the line, back with Shift+Tab, and on past the list from its end', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      const tab = async (shiftKey = false) => { await act(async () => { (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })) }); await act(async () => {}) }
      await click(jobs())
      await tab()
      expect(document.activeElement?.textContent).toContain('Dictation')
      await tab(true)
      expect(document.activeElement).toBe(jobs())
      await tab()
      const list = document.querySelector<HTMLElement>('.bot-work')!
      const controls = [...list.querySelectorAll<HTMLElement>('button')].filter((item) => !item.closest('[inert]'))
      await act(async () => controls.at(-1)!.focus())
      await tab()
      expect(document.querySelector('.bot-work')).toBeNull()
      // Whatever follows the line in the header, never the line itself or nothing.
      const next = document.activeElement as HTMLElement
      expect(next).not.toBe(jobs())
      expect(next).not.toBe(document.body)
      expect(jobs().compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      // Tab in a row's right-click menu is the menu's: the list does not take focus back to the line.
      await click(jobs())
      const row = document.querySelector('.bot-thread-line[data-tone="working"]')!
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
      const item = document.querySelector<HTMLElement>('.thread-ref-menu [role="menuitem"]')!
      expect(document.activeElement).toBe(item)
      await tab(true)
      expect(document.activeElement).toBe(item)
    })

    it('closes when Settings opens over the app, instead of staying above it', async () => {
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      await click(jobs())
      expect(document.querySelector('.bot-work')).not.toBeNull()
      await act(async () => { useAppStore.setState({ settingsOpen: true }) })
      expect(document.querySelector('.bot-work')).toBeNull()
    })

    it('a right-click on a row copies the thread\'s reference; the list stays open through the menu, and Escape closes only the menu', async () => {
      opened.ids.length = 0
      const writeText = vi.fn(async () => undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      await open({ ...inbox, state: 'working', stateText: 'Managing 2 threads', threads })
      await click(jobs())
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
      await click(jobs())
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
      expect(line()).toBe('free')
      await click(jobs())
      expect(rows().map(([title]) => title)).toEqual(['Broken', 'Old run'])
      // Nothing runs, so Recent shows unfolded with no Show more.
      expect(document.querySelector('.bot-work-fold')!.hasAttribute('inert')).toBe(false)
      expect(document.querySelector('.bot-work-more')).toBeNull()
    })

    it("See all counts the threads it started that are not archived, and opens the sidebar's Threads tab filtered to it", async () => {
      const started = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, createdAt: ago(600), updatedAt: ago(600), startedByBot: { botId: inbox.id, name: inbox.name }, hidden: true as const, ...over })
      useAppStore.setState({ threads: [started('s1'), started('s2'), started('s3', { archivedAt: ago(500) }), started('s4', { lineage: { parentThreadId: 's1' } })] as never, threadsSidebarView: 'projects', sidebarMode: 'threads' })
      try {
        // Nothing works and nothing is recent, yet the line opens: See all is there.
        await open({ ...inbox, threads: [] })
        await click(jobs())
        const all = document.querySelector<HTMLButtonElement>('.bot-thread-all')!
        expect(all.textContent).toBe('See all 2 threads')
        await click(all)
        expect(document.querySelector('.bot-work')).toBeNull()
        expect(useThreadFilterStore.getState().botIds).toEqual([inbox.id])
        expect(useAppStore.getState().threadsSidebarView).toBe('threads')
      } finally {
        useAppStore.setState({ threads: appInitial.threads, threadsSidebarView: appInitial.threadsSidebarView, sidebarMode: appInitial.sidebarMode })
        useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true)
      }
    })

    // Threads it started: one works, one is on hold, one just finished (not in the sidebar's lists yet), and one finished
    // more than six hours ago. The header counts the one that works; the list shows the on-hold one under its own
    // heading; See all counts exactly the rows the sidebar then lists for the bot.
    it('active, on hold and recent are split apart, and See all counts the rows it opens', async () => {
      const row = (id: string, minutes: number) => ({ id, name: id, createdAt: ago(minutes), updatedAt: ago(minutes), startedByBot: { botId: inbox.id, name: inbox.name } })
      useAppStore.setState({ threads: [row('t1', 1), row('t2', 3), row('old', 600)] as never, threadsSidebarView: 'projects', sidebarMode: 'threads' })
      try {
        await open({ ...inbox, state: 'working', threads: [thread('t1', 'Dictation', 'running', 1), thread('t2', 'Typing dots', 'on_hold', 3), thread('t3', 'Old run', 'done', 30)] })
        await click(jobs())
        expect(document.querySelector('[aria-label="Threads it started"]')!.textContent).toContain('Dictation')
        expect(document.querySelector('.bot-thread-held')!.textContent).toBe('On hold1')
        expect([...document.querySelector('[aria-label="On hold"]')!.querySelectorAll('.bot-thread-title')].map((title) => title.textContent)).toEqual(['Typing dots'])
        expect(recent()).toBe('Recent1')
        expect(document.querySelector('.bot-work-more')!.textContent).toBe('Show more1')
        const all = document.querySelector<HTMLButtonElement>('.bot-thread-all')!
        expect(all.textContent).toBe('See all 3 threads')
        await click(all)
        // The sidebar's filter, as See all left it, over the same rows.
        const filter = useThreadFilterStore.getState()
        const context = { groupOf: (id: string) => id, projectName: () => undefined, botName: () => undefined }
        const opened = useAppStore.getState().threads.filter((item) => !item.archivedAt && !item.lineage && threadInFilter(item, filter, context))
        expect(opened.map((item) => item.id)).toEqual(['t1', 't2', 'old'])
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
        await click(jobs())
        const all = () => document.querySelector<HTMLButtonElement>('.bot-thread-all')
        expect(all()?.textContent).toBe('See all 2 threads')
        await click(all())
        expect(useThreadFilterStore.getState().botIds).toEqual([desk.id])

        await act(async () => useChatsStore.getState().openBot(inbox.id))
        await click(jobs())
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
        await click(jobs())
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
        await click(jobs())
        await click(line('On Studio'))
        expect(opened.ids).toEqual([`${LAPTOP}:l1`, `${STUDIO}:s1`])
        expect(pendingQuestions).toHaveBeenCalledWith(`${STUDIO}:s1`)
        await click(jobs())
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
  await open(); await click(button('Send', needsYou()))
  // Settled: it leaves the needs-you slot, and its card in the chat keeps the stored outcome.
  expect(needsYou().querySelector('[aria-label="Action to review"]')).toBeNull()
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
  const {addAppletInputToDraft}=await import('../../src/renderer/components/applets/appletActions')
  const report={appletId:'report',revisionId:'r1',sourceHash:'h',title:'Report',description:''}
  await act(async()=>{addAppletInputToDraft(null,'home',report,'Add the report',botAppletConversation('inbox',{threadId:'home'}));useBotsStore.getState().askAboutMemory('inbox','A remembered preference')})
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
  let output: ((payload: { ptyId: string; data: string; sequence: number }) => void) | undefined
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
        onUsed: () => () => {},
        bot: {
          create: vi.fn(async (ref: Ref, agentId: string) => { created.push({ ref, agentId }); return answer(ref) }),
          kill: vi.fn(async (ref: Ref, ptyId: string) => { killed.push({ ref, ptyId }); refuseKill?.() }),
          write: vi.fn(async () => undefined),
          resize: vi.fn(async () => undefined),
          outputSince: vi.fn(async () => ({ sequence: 0, gap: false, chunks: [] }))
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

  it('cancelling a retry after a failed move does not reopen the earlier computer', async () => {
    useComputersStore.setState(({ devices }) => ({
      devices: [...devices, { ...devices[0], node: 'node_laptop', name: 'Laptop' }]
    }))
    await terminalTab()
    answer = async () => { throw new Error('Could not start shell') }
    await choose('Mac mini')
    await choose('Laptop')
    answer = () => new Promise(() => {})
    await click(button('Retry', panel()))
    answer = async () => ({ ptyId: 'local', folder: FOLDER })
    await click(button('Cancel', panel()))
    await settle()
    expect(tabs()).toEqual(['Terminal', 'Terminal'])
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
