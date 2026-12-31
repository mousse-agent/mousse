// @vitest-environment jsdom
/**
 * The bots of the owner's other computers, beside this computer's own (#2030): one Bots list, the computer a bot
 * lives on, its chat through `bots.focus` with only what works from here, its reply as it is written, and a computer
 * that is offline (a faded row, a dozing face, a chat read from the copy).
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChatMessage, BotSummary } from '../../src/shared/bots/personal/chat'
import { plainCards, type BotChatCard } from '../../src/shared/bots/personal/cards'
import { resetBotFileImages } from '../../src/renderer/components/bots/fileImageCache'
import { resetRemotePictures } from '../../src/renderer/lib/remotePictures'
import { setAnimationSpeed } from '../../src/renderer/lib/motion'
import { startDragOut } from '../../src/renderer/lib/fileDragOut'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { MAX_REMOTE_BOT_CHAT_BYTES } from '../../src/shared/bots/personal/methods'
import { MESSAGE_TOO_LONG } from '../../src/renderer/lib/composerFilePaths'
import { pictureFailure, pictureFailureLine } from '../../src/renderer/lib/pictureLoad'
import { setReplyPreviews } from '../../src/renderer/lib/replyPreviewSetting'
import { shownFileRef } from '../../src/shared/bots/personal/remoteFiles'
import type { FileText } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { ChatDialogsHost, ChatWorkspace: ChatPane } = await import('../../src/renderer/components/chats/ChatWorkspace')
// The chat pane with the dialogs App keeps beside it.
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
// The chat, its dialogs, and the app panel's slot a bot's tabs draw into (as `MainViewPanel` mounts it).
const ChatWorkspace = () => createElement(Fragment, null, createElement(ChatPane), createElement(ChatDialogsHost), createElement(BotPanelSlot))
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { clearBotLiveReplies } = await import('../../src/renderer/stores/botLiveReplies')
const { privateBotDraft } = await import('../../src/renderer/components/bots/privateBotDrafts')
const { forgetRemoteFolders, remoteFolderLister, setQuietReconnect } = await import('../../src/renderer/components/bots/BotRemoteFiles')

let root: Root
let host: HTMLElement
let fake: FakeBots
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const LAPTOP = { node: 'n_laptop', name: 'Laptop' }
const AT = '2026-11-08T09:00:00.000Z'
const local = summary('b_desk', { name: 'Desk helper', last: { text: 'Done.', at: '2026-11-07T09:00:00.000Z', author: 'bot' } })
/** A bot of another computer, as `bots.remote.list` names it: qualified ids, and the computer it lives on. */
const remote = (over: Partial<BotSummary> = {}): BotSummary => summary('n_laptop:b_inbox', {
  name: 'Inbox helper', homeThreadId: 'n_laptop:t_home', lives: { ...LAPTOP }, last: { text: 'Sorted.', at: '2026-11-07T10:00:00.000Z', author: 'bot' }, ...over
})
const away = (over: Partial<BotSummary> = {}) => remote({ lives: { ...LAPTOP, offline: true }, ...over })

const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.chats-sidebar-content button[aria-label^="Message "]')]
const row = (name: string) => rows().find((element) => element.getAttribute('aria-label') === `Message ${name}`)!
const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
/** The needs-you slot above the message box, where an open ask's answers are. */
const needsYou = () => host.querySelector<HTMLElement>('section[aria-label="Needs you"]')!
const box = () => host.querySelector<HTMLTextAreaElement>('.bot-input-area textarea.composer-input')
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
/** A file as `fs.readFile` answers it. Each text is its own revision. */
const fileText = (content: string): FileText => ({ content, folder: '/home/me/.mousse/bots/remote-files', revision: content })
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
async function type(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
  await act(async () => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })) })
}

async function show(bots: BotSummary[], pane = false) {
  fake.bots = bots
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement('div', null, createElement(ChatsSidebar), pane && createElement(ChatWorkspace))))
  await settle()
}
async function open(bot: BotSummary, chat: BotChatMessage[] = [message(1, { text: 'Three new invoices.' })]) {
  fake.chats[bot.id] = chat
  await show([local, bot], true)
  await act(async () => useChatsStore.getState().openBot(bot.id))
  await settle()
}

beforeEach(() => {
  for (const key of Object.keys(window.localStorage)) if (key.startsWith('mousse.keyHint.')) window.localStorage.removeItem(key)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  fake = fakeBots()
  installPreload(fake)
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(async () => {
  act(() => root.unmount())
  host.remove()
  // A picture that could not be read is tried again after a wait, which would read through the next test's files.
  await settle()
  resetBotFileImages()
  resetRemotePictures()
  vi.restoreAllMocks()
  setBotsClient(null)
  clearBotLiveReplies()
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
})

describe('one Bots list', () => {
  it('lists the other computers\' bots among this computer\'s own, by their latest message, with the computer they live on', async () => {
    await show([local, remote(), summary('b_new', { name: 'Quiet one', createdAt: '2026-11-07T08:00:00.000Z' })])
    expect(rows().map((element) => element.getAttribute('aria-label'))).toEqual(['Message Inbox helper', 'Message Desk helper', 'Message Quiet one'])
    const badge = row('Inbox helper').querySelector('.computer-badge')!
    expect(badge.getAttribute('title')).toBe('Lives on Laptop')
    expect(badge.getAttribute('data-state')).toBe('online')
    expect(row('Desk helper').querySelector('.computer-badge')).toBeNull()
    expect(row('Inbox helper').hasAttribute('data-away')).toBe(false)
  })

  it('keeps rows with the same time in one order, whichever list brings them first', async () => {
    const at = { text: 'Hi', at: '2026-11-07T10:00:00.000Z', author: 'bot' as const }
    await show([summary('b_zed', { name: 'Zed', last: at }), summary('b_amy', { name: 'Amy', last: at }), remote({ last: at })])
    const first = rows().map((element) => element.getAttribute('aria-label'))
    await act(async () => { fake.bots = [...fake.bots].reverse(); await useBotsStore.getState().refresh() })
    expect(rows().map((element) => element.getAttribute('aria-label'))).toEqual(first)
    expect(first).toEqual(['Message Amy', 'Message Zed', 'Message Inbox helper'])
  })

  // How the other computers' list can fail to come: each keeps the bots listed before, as last known, and says why.
  const notice = () => host.querySelector<HTMLElement>('section[aria-label="Bots"] p[role="status"]')
  const refused = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }))
  const noBridge = () => Promise.resolve({ bots: [], computers: [], allComputers: [], unavailable: true as const })
  it.each([
    ['fails', refused('internal'), 'Couldn’t load bots of other computers.'],
    ['is a method this service does not know (older, or restarting)', refused('method_not_found'), 'Mousse here can’t list bots of other computers right now.'],
    ['comes from a service whose Bridge is not running', noBridge, 'Other computers aren’t connected right now.']
  ])('keeps the other computers\' bots it listed as last known, and says why, when their list %s', async (_, answer, why) => {
    // With reply previews on, an idle row shows its latest reply; a row kept as last known says so instead.
    setReplyPreviews(true)
    try {
      await show([local, remote({ lastReply: 'Sorted 12 emails.' })])
      vi.mocked(fake.client.remoteList).mockImplementationOnce(answer)
      await act(async () => useBotsStore.getState().refresh())
      expect(rows().map((element) => element.getAttribute('aria-label'))).toEqual(['Message Inbox helper', 'Message Desk helper'])
      expect(notice()?.textContent).toBe(`${why} Showing their bots as last known.`)
      expect(row('Inbox helper').getAttribute('data-stale')).toBe('true')
      expect(row('Inbox helper').querySelector('.bot-row-state')?.textContent).toBe('Last known')
      expect(row('Desk helper').hasAttribute('data-stale')).toBe(false)
      // Listed again: the notice goes, and the row shows its latest reply again.
      await act(async () => useBotsStore.getState().refresh())
      expect(notice()).toBeNull()
      expect(row('Inbox helper').hasAttribute('data-stale')).toBe(false)
      expect(row('Inbox helper').querySelector('.bot-row-state')?.textContent).toBe('Sorted 12 emails.')
    } finally {
      act(() => setReplyPreviews(false))
    }
  })

  it('drops the notice with the other profile\'s bots on a profile switch', async () => {
    await show([local, remote()])
    vi.mocked(fake.client.remoteList).mockImplementationOnce(refused('internal'))
    await act(async () => useBotsStore.getState().refresh())
    expect(useBotsStore.getState().remoteListProblem).toBeDefined()
    // The new profile's list is still on its way: nothing of the one left says it failed.
    vi.mocked(fake.client.list).mockImplementationOnce(() => new Promise(() => {}))
    await act(async () => useBotsStore.getState().activate('p2'))
    expect(useBotsStore.getState().remoteListProblem).toBeUndefined()
  })

  it.each([
    ['an older service', refused('method_not_found')],
    ['a service whose Bridge is not running', noBridge]
  ])('says nothing when %s lists no other computer and none was known', async (_, answer) => {
    vi.mocked(fake.client.remoteList).mockImplementation(answer)
    await show([local])
    expect(rows().map((element) => element.getAttribute('aria-label'))).toEqual(['Message Desk helper'])
    expect(notice()).toBeNull()
  })

  it('lists again when the other computers\' bots change', async () => {
    await show([local])
    fake.bots = [local, remote()]
    await act(async () => fake.emit.remote())
    await settle()
    expect(rows()).toHaveLength(2)
  })

  it('fades a bot whose computer is offline, strikes its computer through, and lets its face doze under a moon', async () => {
    await show([summary('b_rest', { name: 'Rester' }), away({ state: 'working', stateText: 'Sorting the inbox…', chat: { activationId: 'act1' } })])
    const offline = row('Inbox helper')
    expect(offline.getAttribute('data-away')).toBe('true')
    expect(offline.querySelector('[data-tone]')?.textContent).toBe('Offline')
    expect(offline.querySelector('.computer-badge')?.getAttribute('data-state')).toBe('offline')
    expect(offline.querySelector('.computer-badge')?.getAttribute('title')).toMatch(/^Lives on Laptop · Offline/)
    // The flat face (no WebGL here): asleep, with the moon and not the z.
    const face = offline.querySelector('.bot-face')!
    expect(face.getAttribute('data-state')).toBe('paused')
    expect(face.querySelector('path.bot-face-z-still')).not.toBeNull()
    expect(face.textContent).not.toContain('z')
    // A bot of this computer that rests keeps its z.
    expect(row('Rester').querySelector('.bot-face')!.textContent).toContain('z')
    expect(row('Rester').querySelector('path.bot-face-z-still')).toBeNull()
  })

  /** The row menu's items of another computer's bot: label, and the tooltip of a greyed one. */
  const rowMenu = async () => {
    await act(async () => { row('Inbox helper').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
    return [...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Inbox helper menu"] [role="menuitem"]')]
  }
  const SETUP = ['About this bot', 'Rename', 'Change look', 'Pause', 'Make private', 'Delete bot']
  const greyed = (items: HTMLElement[]) => items.filter((item) => item.getAttribute('aria-disabled') === 'true').map((item) => [item.textContent, item.title])

  it('its row menu sets it up from here', async () => {
    await show([local, remote()])
    const items = await rowMenu()
    expect(items.map((item) => item.textContent)).toEqual(['Pin', 'Mark as unread', 'Mute notifications', 'Hide', ...SETUP])
    expect(greyed(items)).toEqual([])
    expect(items.find((item) => item.textContent === 'Make private')!.title).toBe('Only Laptop shows it')
    await click(items.find((item) => item.textContent === 'Pause'))
    await settle()
    expect(fake.calls).toContainEqual(['pause', 'n_laptop:b_inbox'])
  })

  it('while its computer is offline, its setup shows greyed, saying so', async () => {
    await show([local, away({ lives: { ...LAPTOP, offline: true } })])
    const items = await rowMenu()
    expect(greyed(items).filter(([label]) => SETUP.includes(label!))).toEqual(SETUP.map((label) => [label, 'Laptop is offline']))
  })
})

describe('the chat of a bot of another computer', () => {
  it('holds its chat stream while it shows, by its qualified id, and lets go when it closes', async () => {
    await open(remote())
    expect(fake.calls).toContainEqual(['focus', 'n_laptop:b_inbox', true])
    expect(fake.calls).toContainEqual(['messages', 'n_laptop:b_inbox', {}])
    expect(transcript().textContent).toContain('Three new invoices.')
    act(() => root.unmount())
    expect(fake.calls).toContainEqual(['focus', 'n_laptop:b_inbox', false])
    root = createRoot(host)
  })

  it('holds it again when the window\'s connection opens again', async () => {
    await open(remote())
    fake.calls.length = 0
    await act(async () => fake.emit.reread())
    await settle()
    expect(fake.calls).toContainEqual(['focus', 'n_laptop:b_inbox', true])
  })

  it('shows where it lives, its side panel and its reaction', async () => {
    await open(remote({ state: 'paused', stateText: 'Paused' }), [message(1, { text: 'Here is the chart.', reaction: '👍' })])
    await click(button('Show side panel'))
    expect([...host.querySelectorAll('aside.bot-side .surface-menu-row')].map((row) => row.textContent?.trim())).toEqual(['Browser', 'Terminal', 'Files', 'Agent settings'])
    await click(button('Hide side panel'))
    expect(host.querySelector('.bot-header-name .computer-badge')?.getAttribute('title')).toBe('Lives on Laptop')
    await click(button('Bot menu'))
    expect([...host.querySelectorAll<HTMLElement>('.bot-menu [role="menuitem"]')].map((item) => item.textContent))
      .toEqual(['About this bot', 'Find in chat', 'Rename', 'Change look', 'Resume', 'Move to another computer…', 'Make private', 'Delete bot'])
    expect(button('Attach files')).toBeDefined()
    expect(transcript().querySelector('.bot-reaction')?.textContent).toBe('👍')
  })

  it('a bot moved to another computer stays open under its new place; a private one leaves the list and its chat closes, as one deleted', async () => {
    fake.allComputers = [{ id: LAPTOP.node, name: LAPTOP.name }]
    await show([local, summary('b_diary', { name: 'Diary', private: true })], true)
    const move = async (name: string, id: string) => {
      await click(row(name))
      await settle()
      await act(async () => useBotsStore.setState({ dialog: { kind: 'transfer', botId: id }, error: null }))
      await click(button('Move bot', document))
      await settle()
    }
    await move('Desk helper', 'b_desk')
    expect(useChatsStore.getState().activeBotId).toBe('n_laptop:b_desk')

    await move('Diary', 'b_diary')
    expect(useChatsStore.getState().activeBotId).toBeNull()
    expect(row('Diary')).toBeUndefined()
    expect(row('Desk helper')).toBeDefined()
    expect(host.textContent).not.toContain('Couldn’t load messages')
  })

  const openAsk = { askId: 'k1', title: 'use the browser', note: 'Its own browser.', status: 'open' as const }

  it('answers its ask from here, by its qualified id', async () => {
    await open(remote(), [message(1, { id: 'a1', text: 'I need one thing.', ask: openAsk })])
    expect(button('Not now', needsYou())).toBeDefined()
    await click(button('Allow', needsYou()))
    expect(fake.calls).toContainEqual(['answer', 'n_laptop:b_inbox', 'k1', 'allow'])
  })

  it('offers no answers to its ask while its computer is offline', async () => {
    await open(away(), [message(1, { id: 'a1', text: 'I need one thing.', ask: openAsk })])
    expect(button('Allow', transcript())).toBeUndefined()
    expect(button('Not now', transcript())).toBeUndefined()
  })

  it('About, Resume and every setup item work from here, by its qualified id', async () => {
    await open(remote({ lives: { ...LAPTOP }, state: 'paused', stateText: 'Paused' }))
    await click(button('Resume', host.querySelector('.bot-paused-line')!))
    await settle()
    expect(fake.calls).toContainEqual(['resume', 'n_laptop:b_inbox'])
    await click(button('Bot menu'))
    const items = [...host.querySelectorAll<HTMLElement>('.bot-menu [role="menuitem"]')]
    expect(items.filter((item) => item.getAttribute('aria-disabled') === 'true')).toEqual([])
    await click(items.find((item) => item.textContent === 'Rename'))
    expect(useBotsStore.getState().dialog).toEqual({ kind: 'rename', botId: 'n_laptop:b_inbox' })
    await act(async () => useBotsStore.setState({ dialog: null }))
    await click(button('Bot menu'))
    await click([...host.querySelectorAll<HTMLElement>('.bot-menu [role="menuitem"]')].find((item) => item.textContent === 'About this bot'))
    await settle()
    expect(useBotsStore.getState().aboutOpen).toBe(true)
  })

  it('while its computer is offline, its setup is greyed saying so, and an open About turns read only', async () => {
    await open(remote())
    await act(async () => useBotsStore.setState({ aboutOpen: true }))
    expect(host.querySelector('.bot-about-actions')).not.toBeNull()
    fake.bots = [local, away({ lives: { ...LAPTOP, offline: true } })]
    await act(async () => fake.emit.remote())
    await settle()
    expect(useBotsStore.getState().aboutOpen).toBe(true)
    expect(host.querySelector('.bot-about-actions')).toBeNull()
    expect(host.querySelector('aside.bot-about')?.textContent).toContain('Laptop is offline')
    await click(button('Bot menu'))
    const items = [...host.querySelectorAll<HTMLElement>('.bot-menu [role="menuitem"]')]
    expect(items.filter((item) => item.getAttribute('aria-disabled') === 'true').map((item) => item.title)).toEqual(Array(6).fill('Laptop is offline'))
  })

  // A failed turn's action acts on the bot's own computer: Sign in and Set up open that computer's Providers, which this
  // one manages when it works on threads with it; Pick a model opens About at its model rows.
  describe('the action of one of its errors', () => {
    const errorRow = (kind: 'sign_in' | 'open_providers' | 'pick_model', label: string) =>
      [message(1, { id: 'e1', kind: 'error', text: 'Sign in again.', error: { text: 'Sign in again.', action: { kind, label } }, activationId: 'a1' })]
    const DEVICE = { node: LAPTOP.node, name: 'Laptop', kind: 'computer', self: false, revoked: false, keyEpoch: 1, expiresAt: 0, state: 'open' }
    let providersOf: string[]
    const listen = (event: Event) => { providersOf.push(String((event as CustomEvent).detail)) }
    beforeEach(() => {
      providersOf = []
      window.addEventListener('mousse:settings-providers-computer', listen)
    })
    afterEach(async () => {
      window.removeEventListener('mousse:settings-providers-computer', listen)
      const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
      useComputersStore.setState(NO_COMPUTERS)
    })
    const computers = async (caps: string[]) => {
      const { useComputersStore } = await import('../../src/renderer/lib/computers')
      useComputersStore.setState({ loaded: true, routed: true, devices: [{ ...DEVICE, caps } as never], byNode: { [LAPTOP.node]: { node: LAPTOP.node, name: 'Laptop', online: true } as never } })
    }

    it.each([['sign_in', 'Sign in'], ['open_providers', 'Set up']] as const)('%s opens the Providers of the bot\'s computer when this computer manages them', async (kind, label) => {
      await computers(['settings'])
      await open(remote(), errorRow(kind, label))
      await click(button(label, transcript()))
      expect(providersOf).toEqual([LAPTOP.node])
    })

    it('Sign in says where when this computer doesn\'t manage the providers of the bot\'s computer', async () => {
      const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
      await computers([])
      await open(remote(), errorRow('sign_in', 'Sign in'))
      const toasts = document.createElement('div')
      document.body.append(toasts)
      const toastRoot = createRoot(toasts)
      await act(async () => toastRoot.render(createElement(ToastHost)))
      await click(button('Sign in', transcript()))
      expect(providersOf).toEqual([])
      expect(document.body.textContent).toContain('Sign in on Laptop, in Settings → Providers there')
      act(() => { dismissToast(); toastRoot.unmount() })
      toasts.remove()
    })

    it('Pick a model opens About', async () => {
      await open(remote(), errorRow('pick_model', 'Pick a model'))
      await click(button('Pick a model', transcript()))
      await settle()
      expect(useBotsStore.getState().aboutOpen).toBe(true)
    })

    it('offers none while the bot\'s computer is offline', async () => {
      await open(away(), errorRow('sign_in', 'Sign in'))
      expect(button('Sign in', transcript())).toBeUndefined()
      expect(transcript().textContent).toContain('Sign in again.')
    })

    // Try again on a stuck bot (its journal couldn't be written) resumes it, which clears what holds it, as on its own
    // computer.
    const stuck = () => [message(1, { id: 'e1', kind: 'error', text: 'I can\'t save my work.', error: { text: 'I can\'t save my work.', action: { kind: 'retry', label: 'Try again' } } })]
    it('Try again resumes it there', async () => {
      await open(remote(), stuck())
      await click(button('Try again', transcript()))
      await settle()
      expect(fake.calls).toContainEqual(['resume', 'n_laptop:b_inbox'])
    })
  })

  it('when its computer goes offline, an open Rename and Memory close', async () => {
    await open(remote())
    await act(async () => useBotsStore.setState({ dialog: { kind: 'rename', botId: 'n_laptop:b_inbox' }, memoryOpen: { botId: 'n_laptop:b_inbox' } }))
    expect(document.querySelector('.bot-dialog')).not.toBeNull()
    fake.bots = [local, away({ lives: { ...LAPTOP, offline: true } })]
    await act(async () => fake.emit.remote())
    await settle()
    expect(useBotsStore.getState().dialog).toBeNull()
    expect(useBotsStore.getState().memoryOpen).toBeNull()
    expect(document.querySelector('.bot-dialog')).toBeNull()
  })

  it('sends words, files and the quoted message to it by its qualified id, and none of this computer\'s threads', async () => {
    await open(remote())
    // A thread of this computer held for it some other way than its composer: never sent there.
    await act(async () => {
      useBotsStore.getState().setReplyingTo('n_laptop:b_inbox', { id: 'm1', author: 'bot', text: 'Three new invoices.' })
      useBotsStore.getState().setAttachments('n_laptop:b_inbox', [{ id: 'f1', file: new File(['x'], 'notes.txt', { type: 'text/plain' }) }])
      useBotsStore.getState().addReference('n_laptop:b_inbox', { id: 'r1', kind: 'thread', threadId: 't_local', title: 'Local thread' } as never)
    })
    await type(box()!, 'Clear the old drafts')
    await click(button('Send message'))
    await settle()
    const sent = fake.calls.find(([name]) => name === 'send')!
    expect(sent.slice(0, 2)).toEqual(['send', 'n_laptop:b_inbox'])
    expect(sent[2]).toBe('Clear the old drafts')
    expect(sent[4]).toEqual([{ name: 'notes.txt', path: '/home/me/Desktop/notes.txt' }])
    expect(sent[5]).toBe('m1')
    // The sent message names the file by its place there; it is no path to read here, and not a picture to fetch.
    const shown = useBotsStore.getState().chats['n_laptop:b_inbox']!.messages.at(-1)!
    expect(shown.attachments).toEqual([{ name: 'notes.txt', path: '', remote: 'attachments/2026-11-08/notes.txt' }])
    // Sent right under the message it answers, it still shows its quote.
    expect(shown.replyTo?.id).toBe('m1')
    expect(transcript().querySelector(`article[data-message-id="${shown.id}"] .bot-reply-quote`)).not.toBeNull()
    expect(fake.calls.some(([name]) => name === 'remoteFile')).toBe(false)
  })

  describe('its / commands', () => {
    const list = () => host.querySelector('#composer-command-suggestions')
    const options = () => [...(list()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
    const notes = () => [...transcript().querySelectorAll('.bot-system-line.is-note')].map((line) => line.textContent)
    const press = async (key: string) => { await act(async () => { box()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) }); await act(async () => {}) }
    const run = async (text: string) => { await type(box()!, text); await click(button('Send message')); await settle() }

    it('a slash offers them all, and each runs there by its qualified id, sending the bot nothing', async () => {
      fake.chats['n_laptop:b_inbox'] = [message(1, { author: 'owner', text: 'Hi' }), message(2, { text: 'Hello!' })]
      await open(remote(), fake.chats['n_laptop:b_inbox'])
      await type(box()!, '/')
      expect(options().length).toBe(11)
      expect(options().filter((option) => option.getAttribute('aria-disabled') === 'true')).toEqual([])
      await press('Escape')
      await run('/clear')
      expect(fake.calls).toContainEqual(['clearChat', 'n_laptop:b_inbox'])
      expect(notes()).toEqual(['Chat cleared.'])
      await run('/pause')
      expect(fake.calls).toContainEqual(['pause', 'n_laptop:b_inbox'])
      await run('/model iosdev off')
      expect(fake.calls).toContainEqual(['setCustomSlot', 'n_laptop:b_inbox', 'iosdev', null, undefined])
      expect(fake.calls.some(([name]) => name === 'send')).toBe(false)
    })

    it('while its computer is offline, the ones that set it up refuse, saying so', async () => {
      await open(remote())
      fake.bots = [local, away({ lives: { ...LAPTOP, offline: true } })]
      await act(async () => fake.emit.remote())
      await settle()
      await act(async () => { await (await import('../../src/renderer/components/bots/runBotCommand')).runBotCommand('n_laptop:b_inbox', { kind: 'clear' }) })
      await settle()
      expect(fake.calls.some(([name]) => name === 'clearChat')).toBe(false)
      expect(useBotsStore.getState().notes['n_laptop:b_inbox']?.map((note) => note.text)).toEqual(['Laptop is offline.'])
    })
  })

  it('says an SVG can’t be sent when the bot’s computer refuses one, and keeps the words and the file', async () => {
    await open(remote())
    // Refused on the bot's computer: the code arrives with its general wording; the reason says what it was.
    vi.mocked(fake.client.send).mockRejectedValueOnce({ code: 'conflict', message: 'The same identifier was used with different content.', details: { reason: 'svg' } })
    await act(async () => {
      useBotsStore.getState().setAttachments('n_laptop:b_inbox', [{ id: 'f1', file: new File(['<svg/>'], 'drawing.svg', { type: 'image/svg+xml' }) }])
    })
    await type(box()!, 'Here is the drawing')
    await click(button('Send message'))
    await settle()
    expect(host.textContent).toContain('SVG files can’t be sent to another computer.')
    expect(host.textContent).not.toContain('The same identifier was used')
    expect(box()!.value).toBe('Here is the drawing')
    expect(useBotsStore.getState().attachments['n_laptop:b_inbox']?.map((file) => file.file.name)).toEqual(['drawing.svg'])
  })

  it('offers to keep a pasted key in its computer’s secret store, then sends the key’s name', async () => {
    const key = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'
    await open(remote())
    await type(box()!, `Use ${key} please`)
    expect(host.querySelector('.composer-key-hint')?.textContent).toContain('Looks like a key.')
    await click(button('Save as secret'))
    await settle()
    const shared = fake.calls.find(([name]) => name === 'shareSecrets')!
    expect(shared[1]).toBe('n_laptop:b_inbox')
    expect(shared[2]).toEqual({ fields: [{ name: 'OPENAI_API_KEY', value: key }], expiry: '1d', singleUse: false })
    expect(box()!.value).toBe('Use the secret OPENAI_API_KEY please')
    await click(button('Send message'))
    await settle()
    const sent = fake.calls.find(([name]) => name === 'send')!
    expect(sent[2]).toBe('Use the secret OPENAI_API_KEY please')
  })

  it('keeps nothing of a key whose keeping is answered after a profile switch', async () => {
    const key = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'
    let answer: (share: unknown) => void = () => {}
    vi.mocked(fake.client.shareSecrets).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never }))
    await open(remote())
    await type(box()!, `Use ${key} please`)
    await click(button('Save as secret'))
    await act(async () => useBotsStore.getState().activate('p2'))
    await act(async () => answer({ shareId: 'share-1', threadId: 't', names: ['OPENAI_API_KEY'], createdAt: AT, botId: 'n_laptop:b_inbox', state: 'saved' }))
    await settle()
    expect(privateBotDraft('n_laptop:b_inbox')).toMatchObject({ saved: [], busy: false })
    expect(privateBotDraft('n_laptop:b_inbox').notice).toBeUndefined()
    expect(useBotsStore.getState().drafts['n_laptop:b_inbox']).toBeUndefined()
  })

  it('sends a pasted key as text only once asked to', async () => {
    const key = 'ghp_' + 'A'.repeat(40)
    await open(remote())
    await type(box()!, key)
    await click(button('Send as is'))
    await settle()
    expect(fake.calls.find(([name]) => name === 'send')?.[2]).toBe(key)
    expect(fake.calls.some(([name]) => name === 'shareSecrets')).toBe(false)
  })

  it('keeps a message longer than its computer takes (in UTF-8 bytes) in the box, saying it is too long', async () => {
    await open(remote())
    // Fewer characters than the limit, more bytes: what the bot's computer checks.
    const long = 'é'.repeat(MAX_REMOTE_BOT_CHAT_BYTES / 2 + 1)
    expect(long.length).toBeLessThan(MAX_REMOTE_BOT_CHAT_BYTES)
    await act(async () => useBotsStore.getState().setDraft('n_laptop:b_inbox', long))
    await click(button('Send message'))
    await settle()
    expect(fake.calls.some(([name]) => name === 'send')).toBe(false)
    expect(host.textContent).toContain(MESSAGE_TOO_LONG)
    expect(box()!.value).toBe(long)
  })

  // A picture of the chat whose copy here could not be read: why, in its box, and Retry reads it again.
  const offline = { code: 'computer_offline', message: 'Laptop is offline.' }
  it.each([
    ['a file it sent', (file: { name: string; path: string }) => message(1, { text: 'The chart.', attachments: [file] }), '.bot-picture'],
    ['a picture of its gallery card', (file: { name: string; path: string }) => message(1, { text: 'The chart.', cards: [{ type: 'gallery', files: [file] }] as BotChatCard[] }), '.bot-picture'],
    ['a file sent to it', (file: { name: string; path: string }) => message(1, { author: 'owner', text: 'The chart.', attachments: [file] }), '.bot-image']
  ])('says why %s can’t be shown, and reads it again on Retry', async (_, posted, box) => {
    installPreload(fake, { fs: { readAsset: vi.fn(async () => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png', size: 4 })), assetStamp: vi.fn(async () => ({ size: 4, mtimeMs: 1 })) } })
    vi.mocked(fake.client.remoteFile).mockImplementation(async () => { throw offline })
    await open(remote(), [posted({ name: 'chart.png', path: 'images/chart.png' })])
    await settle()
    const failed = () => transcript().querySelector<HTMLElement>(`${box}.is-failed`)
    expect(failed()?.querySelector('.bot-picture-why')?.textContent).toBe(pictureFailureLine(pictureFailure(offline), 'Laptop'))
    expect(failed()?.textContent).toContain('chart.png')
    const asked = () => vi.mocked(fake.client.remoteFile).mock.calls.filter(([, ref]) => ref === 'images/chart.png').length
    const before = asked()
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path) => ({ path: `/home/me/.mousse/bots/remote-files/${path.split('/').pop()}`, name: 'chart.png', size: 4 }))
    await click(button('Try loading chart.png again', failed()!))
    await settle()
    expect(asked()).toBe(before + 1)
    expect(failed()).toBeNull()
    expect(transcript().querySelector('img[alt="chart.png"]')).not.toBeNull()
  })

  it('sends a file over 25 MiB to a bot of another computer, and shows its computer’s call for an update when that one is older', async () => {
    await open(remote())
    const clip = new File(['x'], 'clip.mov')
    Object.defineProperty(clip, 'size', { value: 30 * 1024 * 1024 })
    // Refused by the router here, which knows that computer's limit: its words reach the composer as they are.
    vi.mocked(fake.client.send).mockRejectedValueOnce({ code: 'bot_attachment_refused', message: 'clip.mov is larger than 25 MB. Update Mousse on Laptop to send it files up to 50 MB.', details: { reason: 'computer_outdated' } })
    await act(async () => {
      useBotsStore.getState().setAttachments('n_laptop:b_inbox', [{ id: 'f1', file: clip }])
    })
    await type(box()!, 'The clip')
    await click(button('Send message'))
    await settle()
    // Not refused in the composer: it went to the router, with the file.
    const [botId, text, , files] = vi.mocked(fake.client.send).mock.calls.at(-1)!
    expect([botId, text, (files as unknown[]).length]).toEqual(['n_laptop:b_inbox', 'The clip', 1])
    expect(host.textContent).toContain('Update Mousse on Laptop to send it files up to 50 MB.')
    expect(useBotsStore.getState().attachments['n_laptop:b_inbox']?.map((file) => file.file.name)).toEqual(['clip.mov'])
  })

  it('reads its chat again, alone, when its chat stream opens again', async () => {
    fake.chats.b_desk = [message(1)]
    await open(remote())
    await act(async () => useBotsStore.getState().loadChat('b_desk'))
    fake.calls.length = 0
    fake.chats['n_laptop:b_inbox'] = [...fake.chats['n_laptop:b_inbox']!, message(2, { text: 'Sent while the stream was shut.' })]
    await act(async () => fake.emit.reread('n_laptop:b_inbox'))
    await settle()
    expect(fake.calls.filter(([name]) => name === 'messages').map(([, botId]) => botId)).toEqual(['n_laptop:b_inbox'])
    expect(transcript().textContent).toContain('Sent while the stream was shut.')
    // Cleared from another device meanwhile: nothing of it stays here.
    fake.chats['n_laptop:b_inbox'] = []
    await act(async () => fake.emit.reread('n_laptop:b_inbox'))
    await settle()
    expect(useBotsStore.getState().chats['n_laptop:b_inbox']?.messages).toEqual([])
  })
})

describe('its reply as it is written', () => {
  beforeEach(() => { act(() => setAnimationSpeed('off')) })
  afterEach(() => { act(() => setAnimationSpeed('normal')) })
  const frame = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
  const live = () => transcript().querySelector('.bot-live-reply .bot-turn-reply')

  it('streams in like a local bot\'s, never moves its row, and goes once its message is posted', async () => {
    const writing = remote({ state: 'working', stateText: 'Working…', chat: { activationId: 'act1' } })
    await open(writing, [message(1, { id: 'o1', author: 'owner', text: 'Sort the inbox.' })])
    const before = rows().map((element) => element.getAttribute('aria-label'))
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Three invoices are ', added: false }))
    await frame()
    expect(live()?.textContent).toBe('Three invoices are')
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Three invoices are overdue.\n\n', added: false }))
    await frame()
    expect(live()?.textContent).toBe('Three invoices are overdue.')
    // The row says what the bot does, never its words as they come, and keeps its place.
    expect(row('Inbox helper').textContent).not.toContain('Three invoices')
    expect(rows().map((element) => element.getAttribute('aria-label'))).toEqual(before)
    // Another bot's reply never shows here.
    await act(async () => fake.emit.reply({ botId: 'n_other:b_x', messageId: 'r9', role: 'assistant', text: 'Not mine.', added: false }))
    await frame()
    expect(transcript().textContent).not.toContain('Not mine.')
    // Its message posted: the live words go, and the message shows once.
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(2, { id: 'b2', text: 'Three invoices are overdue.', activationId: 'act1', streamedAs: 'r1' })))
    await frame()
    expect(live()).toBeNull()
    expect(transcript().textContent!.split('Three invoices are overdue.').length - 1).toBe(1)
  })

  it('the next turn types, never showing the reply before it again when that reply\'s words come late', async () => {
    const posted = message(2, { id: 'bm_act1_s_r1', text: 'Three invoices are overdue.', activationId: 'act1', streamedAs: 'r1', at: '2026-11-07T09:00:05.000Z' })
    await open(remote({ state: 'working', chat: { activationId: 'act2' } }), [message(1, { id: 'o1', author: 'owner', text: 'Sort the inbox.' }), posted, message(3, { id: 'o3', author: 'owner', text: 'And the spam?' })])
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Three invoices are overdue.\n\n', added: false, timestamp: '2026-11-07T09:00:00.000Z' }))
    await frame()
    expect(live()).toBeNull()
    expect(transcript().querySelector('.bot-typing .bot-typing-dots')).not.toBeNull()
    expect(transcript().textContent!.split('Three invoices are overdue.').length - 1).toBe(1)
  })

  it('stays when the turn takes a step, never going back to the dots, and the turn’s next words come under it', async () => {
    await open(remote({ state: 'working', chat: { activationId: 'act1' } }), [message(1, { id: 'o1', author: 'owner', text: 'Sort it.' })])
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Looking now. ', added: false }))
    await frame()
    expect(live()?.textContent).toContain('Looking now.')
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 's1', role: 'assistant', kind: 'tool_call', added: true }))
    await frame()
    expect(live()?.textContent).toContain('Looking now.')
    expect(transcript().querySelector('.bot-typing')).toBeNull()
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r2', role: 'assistant', text: 'Two invoices are overdue. ', added: false }))
    await frame()
    expect([...transcript().querySelectorAll('.bot-turn-reply')].map((node) => node.textContent)).toEqual(['Looking now.', 'Two invoices are overdue.'])
  })

  it('what it said before a step stays as a message of its own, and what it writes next comes under it', async () => {
    const owner = message(1, { id: 'o1', author: 'owner', text: 'Sort it.' })
    const articles = () => [...transcript().querySelectorAll<HTMLElement>('article')].filter((node) => !node.querySelector('.bot-typing'))
    const times = () => articles().map((node) => node.querySelector('.bot-bubble-time') !== null)
    const texts = () => articles().map((node) => (node.querySelector('.bot-turn-reply') ?? node.querySelector('.bot-you-bubble, .bot-markdown'))?.textContent?.replace(/\d{1,2}:\d{2}.*$/, '').trim())
    const replyTo = { id: 'o1', author: 'owner' as const, text: 'Sort it.' }
    await open(remote({ state: 'working', chat: { activationId: 'act1', answers: 'o1' } }), [owner])
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Looking now. ', added: false }))
    await frame()
    const line = live()!.closest('article')
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(2, { id: 'b2', text: 'Looking now.', activationId: 'act1', replyTo, streamedAs: 'r1' })))
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 's1', role: 'assistant', kind: 'tool_call', added: true }))
    await frame()
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r2', role: 'assistant', text: 'Two are overdue: [list.md](list.md) ', added: false }))
    await frame()
    expect(texts()).toEqual(['Sort it.', 'Looking now.', 'Two are overdue: list.md'])
    expect(articles()[1]).toBe(line)
    // Its time comes with the turn's last message: shown now, the next message would take it away again.
    expect(times()).toEqual([true, false, false])
    const reply = articles()[2]
    fake.bots = [local, remote({ state: 'idle' })]
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(3, { id: 'b3', text: 'Two are overdue: list.md', activationId: 'act1', replyTo, streamedAs: 'r2' })))
    await act(async () => fake.emit.remote())
    await settle()
    expect(texts()).toEqual(['Sort it.', 'Looking now.', 'Two are overdue: list.md'])
    expect(articles().slice(1)).toEqual([line, reply])
    expect(times().at(-1)).toBe(true)
    // The message they answer is right above the first of them.
    expect(transcript().querySelector('.bot-reply-quote')).toBeNull()
  })

  it('quotes an earlier message it answers from its first word on, as the posted reply does', async () => {
    await open(remote({ state: 'working', chat: { activationId: 'act1', answers: 'o1' } }), [message(1, { id: 'o1', author: 'owner', text: 'Sort it.' }), message(2, { id: 'o2', author: 'owner', text: 'And the spam?' })])
    const quote = () => transcript().querySelector('.bot-reply-quote')
    expect(quote()).toBeNull()
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'All sorted. ', added: false }))
    await frame()
    const written = live()!.closest('article')
    expect(written!.contains(quote())).toBe(true)
    const words = quote()!.textContent
    expect(words).toContain('Sort it.')
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(3, { id: 'b3', text: 'All sorted.', activationId: 'act1', streamedAs: 'r1', replyTo: { id: 'o1', author: 'owner', text: 'Sort it.' } })))
    await frame()
    expect(live()).toBeNull()
    expect(quote()!.closest('article')).toBe(written)
    expect(quote()!.textContent).toBe(words)
  })

  it('its words stay above what the owner sends after them, and only the dots go on at the end', async () => {
    /** The chat's words and the typing bubble, top to bottom. */
    const order = () => [...transcript().querySelectorAll<HTMLElement>('article')].map((node) => (node.querySelector('.bot-typing') ? 'typing' : (node.querySelector('.bot-turn-reply') ?? node.querySelector('.bot-you-bubble, .bot-markdown'))?.textContent?.replace(/\d{1,2}:\d{2}.*$/, '').trim()))
    const say = (messageId: string, text: string) => act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId, role: 'assistant', text, added: false, timestamp: messageId === 'r1' ? '2026-11-07T09:00:05.000Z' : '2026-11-07T09:00:20.000Z' }))
    const wrote = (seq: number, text: string) => act(async () => fake.emit.message('n_laptop:b_inbox', message(seq, { id: `o${seq}`, author: 'owner', text })))
    await open(remote({ state: 'working', chat: { activationId: 'act1' } }), [message(1, { id: 'o1', author: 'owner', text: 'Find a flight.', at: '2026-11-07T09:00:00.000Z' })])
    await say('r1', 'Looking now. ')
    await frame()
    expect(order()).toEqual(['Find a flight.', 'Looking now.'])
    const bubble = live()!.closest('article')
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(12, { id: 'o2', author: 'owner', text: 'Before noon.', at: '2026-11-07T09:00:10.000Z' })))
    await wrote(23, 'And cheap.')
    await frame()
    expect(order()).toEqual(['Find a flight.', 'Looking now.', 'Before noon.', 'And cheap.', 'typing'])
    // What it says it is doing is those words: the dots don't say them again.
    await act(async () => useBotsStore.setState({ statuses: { act1: 'Looking now.' } }))
    await frame()
    expect(transcript().querySelector('.bot-typing')?.textContent).toBe('')
    expect([...transcript().querySelectorAll('article')].map((node) => node.classList.contains('is-group-start'))).toEqual([true, true, true, false, true])
    // The message right above the bot's words keeps its time even when the owner's next message shares its minute.
    expect(transcript().querySelector('[data-message-id="o1"] .bot-bubble-time')).not.toBeNull()
    // The same bubble, not one drawn again.
    expect(live()!.closest('article')).toBe(bubble)
    // Posted, they stay where they were read, in the bubble they were written in.
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(4, { id: 'b1', text: 'Looking now.', activationId: 'act1', streamedAs: 'r1' })))
    await frame()
    expect(order()).toEqual(['Find a flight.', 'Looking now.', 'Before noon.', 'And cheap.', 'typing'])
    expect(transcript().querySelector('[data-message-id="b1"]')).toBe(bubble)
    // The turn's next words are written at the end, and its message lands there.
    await say('r2', 'One leaves at nine. ')
    await frame()
    expect(order()).toEqual(['Find a flight.', 'Looking now.', 'Before noon.', 'And cheap.', 'One leaves at nine.'])
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(24, { id: 'b4', text: 'One leaves at nine.', activationId: 'act1', streamedAs: 'r2' })))
    await frame()
    expect(live()).toBeNull()
    expect(order().slice(0, 5)).toEqual(['Find a flight.', 'Looking now.', 'Before noon.', 'And cheap.', 'One leaves at nine.'])
  })

  it('keeps one typing bubble at the end when the owner sends before the reply has shown a word', async () => {
    const order = () => [...transcript().querySelectorAll<HTMLElement>('article')].map((node) => (node.querySelector('.bot-typing') ? 'typing' : (node.querySelector('.bot-turn-reply') ?? node.querySelector('.bot-you-bubble, .bot-markdown'))?.textContent?.replace(/\d{1,2}:\d{2}.*$/, '').trim()))
    await open(remote({ state: 'working', chat: { activationId: 'act1' } }), [message(1, { id: 'o1', author: 'owner', text: 'test' })])
    // A partial word has not finished flowing, so the bubble still shows only dots.
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Thinking', added: false }))
    await frame()
    expect(order()).toEqual(['test', 'typing'])
    await act(async () => { void useBotsStore.getState().send('n_laptop:b_inbox', 'wafawf') })
    await frame()
    expect(order()).toEqual(['test', 'wafawf', 'typing'])
  })

  it('its words come under the message that asked for them, also while that message is still being sent', async () => {
    let answer: ((row: ReturnType<typeof message>) => void) | undefined
    await open(remote({ state: 'idle' }), [])
    vi.mocked(fake.client.send).mockImplementationOnce((_botId, text, clientRequestId) => new Promise((resolve) => { answer = (row) => resolve({ ...row, text, clientRequestId }) }))
    await act(async () => { void useBotsStore.getState().send('n_laptop:b_inbox', 'Find a flight.') })
    await frame()
    fake.bots = [local, remote({ state: 'working', chat: { activationId: 'act1' } })]
    await act(async () => fake.emit.remote())
    await settle()
    await act(async () => fake.emit.reply({ botId: 'n_laptop:b_inbox', messageId: 'r1', role: 'assistant', text: 'Looking now. ', added: false }))
    await frame()
    const above = () => Boolean(transcript().querySelector('.bot-you-bubble')!.compareDocumentPosition(live()!) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(above()).toBe(true)
    await act(async () => answer!(message(1, { id: 'srv-1', author: 'owner', text: '' })))
    await frame()
    expect(transcript().querySelector('.bot-you.is-pending')).toBeNull()
    expect(above()).toBe(true)
  })
})

describe('a bot whose computer is offline', () => {
  it('opens read only from the copy: one line in the composer\'s place says it is offline, once; no typing, no answers', async () => {
    const question = message(2, { id: 'qb', text: 'Which one?\n\nA · B', plainFrom: 'Which one?'.length, question: { questionId: 'q_1', choices: [{ label: 'A' }, { label: 'B' }], other: false, status: 'open' } })
    await open(away({ state: 'working', chat: { activationId: 'act1' }, unread: 1 }), [message(0, { id: 'o0', author: 'owner', text: 'Any invoices?' }), message(1, { text: 'Three new invoices.' }), question])
    expect(transcript().textContent).toContain('Three new invoices.')
    expect(box()).toBeNull()
    // Nothing can be sent, so no message, the owner's included, offers a reply.
    await click(button('Message actions', transcript()))
    expect([...document.querySelectorAll('.row-menu button')].map((button) => button.textContent)).toEqual(['Copy', 'Read aloud'])
    expect(transcript().querySelector('[data-reply-action]')).toBeNull()
    expect(host.querySelector('.bot-away-note')?.textContent).toBe('Laptop is offline')
    expect(transcript().querySelector('.bot-typing, .bot-turn-typing')).toBeNull()
    expect(transcript().querySelector('.bot-question-replies')).toBeNull()
    // The header and the open chat's row say nothing more about it.
    expect(host.querySelector('.bot-header-who')?.textContent).toBe('Inbox helper')
    expect(row('Inbox helper').getAttribute('data-away')).toBe('true')
    expect(row('Inbox helper').querySelector('.bot-row-state')).toBeNull()
    expect(fake.calls.some(([name]) => name === 'markRead')).toBe(false)
  })

  it('reads its chat again and marks it read once its computer is back', async () => {
    await open(away({ unread: 1 }), [message(1), message(2, { text: 'Kept from before.' })])
    fake.chats['n_laptop:b_inbox'] = [...fake.chats['n_laptop:b_inbox']!, message(3, { text: 'Came while it was away.' })]
    fake.bots = [local, remote({ unread: 1 })]
    fake.calls.length = 0
    await act(async () => fake.emit.remote())
    await settle()
    expect(fake.calls).toContainEqual(['messages', 'n_laptop:b_inbox', {}])
    expect(transcript().textContent).toContain('Came while it was away.')
    expect(fake.calls).toContainEqual(['markRead', 'n_laptop:b_inbox', 3])
    expect(box()).not.toBeNull()
  })
  it('never calls a message gone from the copy kept here, which may lack it; once the chat is read from the bot, it can', async () => {
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => ({ ...(await original(botId, page)), stale: true as const }))
    await open(away(), [message(1), message(2)])
    const store = useBotsStore.getState
    expect(store().chats['n_laptop:b_inbox']).toMatchObject({ loaded: true, stale: true })
    expect(await store().loadOlder('n_laptop:b_inbox')).toBe('failed')
    expect(await store().findMessage('n_laptop:b_inbox', 'm404')).toBe('failed')
    expect(await store().findMessage('n_laptop:b_inbox', 'm2')).toBe('found')
    vi.mocked(fake.client.messages).mockImplementation(original)
    await act(async () => store().loadChat('n_laptop:b_inbox'))
    expect(store().chats['n_laptop:b_inbox']).toMatchObject({ stale: false })
    expect(await store().findMessage('n_laptop:b_inbox', 'm404')).toBe('gone')
  })
  it('finds an older message in the copy kept here past its newest page', async () => {
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => ({ ...(await original(botId, page)), stale: true as const }))
    await open(away(), Array.from({ length: 70 }, (_, index) => message(index + 1)))
    expect(await useBotsStore.getState().findMessage('n_laptop:b_inbox', 'm5')).toBe('found')
  })
})

describe('a page of its chat cut short to fit one reply', () => {
  it('reads on past a short page, and calls a message gone only once a page brings nothing older', async () => {
    // Long replies fill the reply before a page of messages does: each page holds only the newest three.
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => {
      const answer = await original(botId, page)
      return { ...answer, messages: answer.messages.slice(-3) }
    })
    await open(remote(), Array.from({ length: 10 }, (_, index) => message(index + 1)))
    const store = useBotsStore.getState
    expect(await store().findMessage('n_laptop:b_inbox', 'm1')).toBe('found')
    expect(await store().findMessage('n_laptop:b_inbox', 'm404')).toBe('gone')
  })

  it('a cut-short newest page that does not reach what is held starts the chat over, so the messages between are still read', async () => {
    await open(remote(), [message(1), message(2), message(3)])
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => {
      const answer = await original(botId, page)
      return { ...answer, messages: answer.messages.slice(-3) }
    })
    fake.chats['n_laptop:b_inbox'] = Array.from({ length: 13 }, (_, index) => message(index + 1))
    const store = useBotsStore.getState
    await act(async () => store().loadChat('n_laptop:b_inbox'))
    expect(store().chats['n_laptop:b_inbox']!.messages.map((row) => row.seq)).toEqual([11, 12, 13])
    expect(await store().findMessage('n_laptop:b_inbox', 'm8')).toBe('found')
  })

  it('an older page answered after the chat started over is dropped, and the next one is asked for from where the chat now starts', async () => {
    await open(remote(), [message(2), message(3)])
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    let answer!: () => void
    let holding = true
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => {
      if (holding && page?.beforeSeq !== undefined) {
        holding = false
        await new Promise<void>((resolve) => { answer = resolve })
      }
      const read = await original(botId, page)
      return { ...read, messages: read.messages.slice(-3) }
    })
    const store = useBotsStore.getState
    const older = store().loadOlder('n_laptop:b_inbox')
    // The bot went on to message 13: the chat is read again, and starts over from its newest page.
    fake.chats['n_laptop:b_inbox'] = Array.from({ length: 13 }, (_, index) => message(index + 1))
    await act(async () => store().loadChat('n_laptop:b_inbox'))
    expect(store().chats['n_laptop:b_inbox']!.messages.map((row) => row.seq)).toEqual([11, 12, 13])
    answer()
    expect(await older).toBe('loaded')
    expect(store().chats['n_laptop:b_inbox']!.messages.map((row) => row.seq)).toEqual([8, 9, 10, 11, 12, 13])
    expect(await store().findMessage('n_laptop:b_inbox', 'm2')).toBe('found')
  })

  it('a newest page from the copy keeps the messages held, and the next page read from the bot starts the chat over', async () => {
    await open(remote(), [message(1), message(2), message(3)])
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    // Its computer stops answering: the copy here already holds 11-13.
    vi.mocked(fake.client.messages).mockImplementation(async (_botId, page) => ({ messages: page?.beforeSeq === undefined ? [message(11), message(12), message(13)] : [], stale: true as const }))
    const store = useBotsStore.getState
    await act(async () => store().loadChat('n_laptop:b_inbox'))
    expect(store().chats['n_laptop:b_inbox']!.messages.map((row) => row.seq)).toEqual([1, 2, 3, 11, 12, 13])
    expect(await store().findMessage('n_laptop:b_inbox', 'm2')).toBe('found')
    // It answers again, a page at a time: the chat starts over from it, and the messages between are read.
    fake.chats['n_laptop:b_inbox'] = Array.from({ length: 13 }, (_, index) => message(index + 1))
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => {
      const read = await original(botId, page)
      return { ...read, messages: read.messages.slice(-3) }
    })
    await act(async () => store().loadChat('n_laptop:b_inbox'))
    expect(store().chats['n_laptop:b_inbox']).toMatchObject({ stale: false, hasMore: true })
    expect(store().chats['n_laptop:b_inbox']!.messages.map((row) => row.seq)).toEqual([11, 12, 13])
    expect(await store().findMessage('n_laptop:b_inbox', 'm8')).toBe('found')
  })

  it('a newest page from the copy holds all the copy has, so a quote of its oldest message still lands', async () => {
    await open(remote(), [message(1), message(2), message(3)])
    // Its computer stops answering: the copy here holds 21-70 and 71, which quotes 21, as BotRouter answers from it.
    const copy = [...Array.from({ length: 50 }, (_, index) => message(index + 21)), message(71, { author: 'owner', replyTo: { id: 'm21', author: 'bot', text: 'Message 21' } })]
    vi.mocked(fake.client.messages).mockImplementation(async (_botId, page = {}) => {
      let messages = page.beforeSeq === undefined ? copy : copy.filter((row) => row.seq < page.beforeSeq!)
      if (page.limit !== undefined) messages = messages.slice(-page.limit)
      return { messages, stale: true as const }
    })
    const store = useBotsStore.getState
    await act(async () => store().loadChat('n_laptop:b_inbox'))
    expect(fake.client.messages).toHaveBeenLastCalledWith('n_laptop:b_inbox', {})
    expect(await store().findMessage('n_laptop:b_inbox', 'm21')).toBe('found')
  })

  it('an older page answered from a copy with nothing older leaves older history to ask for again', async () => {
    await open(remote(), Array.from({ length: 120 }, (_, index) => message(index + 1)))
    const original = vi.mocked(fake.client.messages).getMockImplementation()!
    vi.mocked(fake.client.messages).mockImplementation(async (botId, page) => (page?.beforeSeq === undefined ? original(botId, page) : { messages: [], stale: true as const }))
    const store = useBotsStore.getState
    expect(await store().loadOlder('n_laptop:b_inbox')).toBe('failed')
    expect(store().chats['n_laptop:b_inbox']!.hasMore).toBe(true)
    // Its computer answers again: the older page is read.
    vi.mocked(fake.client.messages).mockImplementation(original)
    expect(await store().loadOlder('n_laptop:b_inbox')).toBe('loaded')
    expect(store().chats['n_laptop:b_inbox']!.messages[0]!.seq).toBe(1)
  })
})

describe('its applets', () => {
  const reference = { appletId: 'ap1', revisionId: 'rev1', sourceHash: 'h1', title: 'Chart', description: '' }
  /** A reply showing Chart, as another computer sends it: its words, then the plain line an app without applets reads. */
  const withApplet = message(1, { text: 'Here is the chart.\n\n_Applet: Chart. It opens on the computer._', plainFrom: 'Here is the chart.'.length, applets: [{ reference }] })
  /** The window's applet bridge: each mount answers `mounted`, and the page's events reach the card. */
  const applets = (mounted: { readOnly?: true } = {}) => {
    let listener: ((event: { runtimeId: string; type: string; text?: string }) => void) | undefined
    const api = {
      mount: vi.fn(async () => ({ runtimeId: 'rt1', src: 'mousse-applet://page', ...mounted })),
      visible: vi.fn(async () => undefined),
      unmount: vi.fn(async () => undefined),
      appearance: vi.fn(async () => undefined),
      onEvent: (callback: typeof listener) => { listener = callback; return () => { listener = undefined } }
    }
    installPreload(fake, { applets: api })
    window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never
    // jsdom has no IntersectionObserver: every card is on screen.
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
      constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe() { this.callback([{ isIntersecting: true }]) }
      disconnect() {}
    }
    return { api, send: (event: { runtimeId: string; type: string; text?: string }) => listener?.(event) }
  }

  it('runs here, read through the bot by its message, and what it adds goes to that bot’s draft, in the place of what it added before while that is unchanged', async () => {
    const { api, send } = applets()
    await open(remote(), [withApplet])
    await settle()
    // Drawn under its words, which stop before the plain line.
    expect(transcript().querySelector('.bot-message-applets .mousse-applet')?.getAttribute('aria-label')).toBe('Applet: Chart')
    expect(transcript().textContent).not.toContain('It opens on the computer')
    expect(api.mount).toHaveBeenCalledWith(expect.objectContaining({ appletId: 'ap1', revisionId: 'rev1', sourceHash: 'h1', bot: { botId: 'n_laptop:b_inbox', messageId: 'm1' } }))
    expect(host.querySelector('.mousse-applet-note')).toBeNull()

    const add = (text: string) => act(async () => send({ runtimeId: 'rt1', type: 'conversation-input', text }))
    const draft = () => useBotsStore.getState().drafts['n_laptop:b_inbox']
    const write = (text: string) => act(async () => useBotsStore.getState().setDraft('n_laptop:b_inbox', text))
    await write('Look at this.')
    await add('3 done')
    expect(draft()).toBe('Look at this.\n\nFrom applet "Chart":\n3 done')
    // Words written around it stay.
    await write(`${draft()}\n\nWhat next?`)
    await add('4 done')
    expect(draft()).toBe('Look at this.\n\nFrom applet "Chart":\n4 done\n\nWhat next?')
    // Edited, it is the person's own text: the next one goes after it.
    await write('From applet "Chart":\n4 done, nearly')
    await add('5 done')
    expect(draft()).toBe('From applet "Chart":\n4 done, nearly\n\nFrom applet "Chart":\n5 done')
    // Sent: the box is empty again.
    await write('')
    await add('6 done')
    expect(draft()).toBe('From applet "Chart":\n6 done')
    // Text that comes while the person types leaves the caret between the same words.
    await write('Look at this.\n\nFrom applet "Chart":\n6 done\n\nWhat next?')
    const words = () => [box()!.value.slice(0, box()!.selectionStart).slice(-4), box()!.value.slice(box()!.selectionEnd).slice(0, 5)]
    box()!.focus()
    box()!.setSelectionRange(4, 4)
    await add('All 7 done')
    expect(words()).toEqual(['Look', ' at t'])
    const next = box()!.value.indexOf('What next?') + 4
    box()!.setSelectionRange(next, next)
    await add('8')
    expect(words()).toEqual(['What', ' next'])
    expect(document.activeElement).toBe(box())
  })

  it('while its computer is offline, shows from the copy here, saying nothing it changes is saved', async () => {
    const { api } = applets({ readOnly: true })
    await open(away(), [withApplet])
    await settle()
    expect(api.mount).toHaveBeenCalledWith(expect.objectContaining({ bot: { botId: 'n_laptop:b_inbox', messageId: 'm1' } }))
    expect(transcript().querySelector('.mousse-applet-note')?.textContent).toBe('Laptop is offline · changes here aren’t saved')
  })

  it('offers no repair for an applet shown from the copy here, though its computer is listed as reachable', async () => {
    const { send } = applets({ readOnly: true })
    await open(remote(), [withApplet])
    await settle()
    await act(async () => send({ runtimeId: 'rt1', type: 'error', message: 'Applet stopped.' } as never))
    expect(transcript().querySelector('.mousse-applet-error')?.textContent).toContain('Applet stopped.')
    expect(button('Ask the assistant to fix this', transcript())).toBeUndefined()
  })
})

describe('what it keeps on its own computer, done from here', () => {
  it('draws an automation it set up there, and Pause pauses it there, by the bot’s qualified id', async () => {
    const cards: BotChatCard[] = [
      { type: 'automation', jobId: 'job-1', name: 'Inbox digest', label: 'every hour' },
      { type: 'facts', title: 'Inbox', rows: [{ label: 'Unread', value: '3' }] } as BotChatCard
    ]
    const bot = remote()
    fake.details[bot.id] = { summary: bot, permissions: [], runs: [{ id: 's1', label: 'every hour', kind: 'schedule', jobId: 'job-1' }] }
    await open(bot, [message(1, { id: 'c1', text: `Set up.\n\n${plainCards(cards)}`, plainFrom: 'Set up.'.length, cards })])
    expect(transcript().querySelector('[data-testid="bot-reminder-row"]')?.textContent).toContain('Inbox digest')
    expect(transcript().querySelector('dl')?.textContent).toContain('Unread')
    await click([...transcript().querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === 'Pause Inbox digest'))
    expect(fake.calls).toContainEqual(['setSchedulePaused', 'n_laptop:b_inbox', 's1', true])
  })

  it('takes the owner’s reaction on a reply, by its qualified id', async () => {
    await open(remote(), [message(1, { id: 'r1', text: 'Sorted the inbox.' })])
    await click(button('Message actions', transcript()))
    const pick = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((element) => element.getAttribute('aria-label')?.startsWith('React '))!
    await click(pick)
    expect(fake.calls).toContainEqual(['react', 'n_laptop:b_inbox', 'r1', pick.textContent])
  })

  it('saves its memory into a folder there, picked by browsing that computer’s, then allows the ask', async () => {
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'folders.browse') throw new Error('offline')
      return params.path
        ? { path: params.path, parent: null, folders: [] }
        : { path: null, parent: null, folders: [{ name: 'Documents', path: '/Users/me/Documents' }] }
    })
    const pickFolder = vi.fn(async () => '/here')
    installPreload(fake, { platformRequest: { request }, dialog: { pickFolder } })
    const ask = { askId: 'k1', title: 'save its memory to a folder', note: '', status: 'open' as const, kind: 'export_memory' as const }
    await open(remote(), [message(1, { id: 'x1', text: 'Pick a folder.', ask })])
    await click(button('Allow', needsYou()))
    // That computer's folders, never this computer's own picker.
    expect(pickFolder).not.toHaveBeenCalled()
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('Save Inbox helper’s memory on Laptop')
    expect(request).toHaveBeenCalledWith('folders.browse', { node: 'n_laptop' })
    await click(button('Documents', dialog))
    await click(button('Save here', dialog))
    expect(fake.calls).toContainEqual(['exportMemory', 'n_laptop:b_inbox', '/Users/me/Documents'])
    expect(fake.calls).toContainEqual(['answer', 'n_laptop:b_inbox', 'k1', 'allow'])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('says why that computer refused the folder, and keeps the picker open for another', async () => {
    installPreload(fake, { platformRequest: { request: vi.fn(async (method: string) => (method === 'bots.secrets.requests.list' ? { requests: [] } : { path: null, parent: null, folders: [] })) } })
    vi.mocked(fake.client.exportMemory).mockRejectedValueOnce(Object.assign(new Error('That folder is part of the Mousse data folder, or contains it. Pick another one.'), { code: 'invalid_params' }))
    const ask = { askId: 'k1', title: 'save its memory to a folder', note: '', status: 'open' as const, kind: 'export_memory' as const }
    await open(remote(), [message(1, { id: 'x1', text: 'Pick a folder.', ask })])
    await click(button('Allow', needsYou()))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const field = dialog.querySelector<HTMLInputElement>('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '/Users/me')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button('Save here', dialog))
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Mousse data folder')
    expect(fake.calls.some(([name]) => name === 'answer')).toBe(false)
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })

  const failedTurn = (text: string) => [
    message(1, { id: 'o1', author: 'owner', text, activationId: 'a1', attachments: [{ name: 'log.txt', path: 'attachments/2026-11-08/log.txt' }, { name: 'passwd', path: '/etc/passwd' }] }),
    message(2, { id: 'e1', kind: 'error', text: 'I hit an error, so I stopped.', error: { text: 'I hit an error, so I stopped.' }, activationId: 'a1' })
  ]

  it('retries a failed turn with its files, each read here from its place there, and never a full path it names', async () => {
    await open(remote(), failedTurn('Read the log.'))
    await act(async () => useBotsStore.getState().retry('n_laptop:b_inbox', 'e1'))
    expect(fake.calls).toContainEqual(['remoteFile', 'n_laptop:b_inbox', 'attachments/2026-11-08/log.txt'])
    const sent = fake.calls.find(([name]) => name === 'send')!
    expect(sent[2]).toBe('Read the log.')
    expect(sent[4]).toEqual([{ name: 'log.txt', path: '/home/me/.mousse/bots/remote-files/log.txt' }])
  })

  it('retries a failed turn of files alone', async () => {
    await open(remote(), failedTurn(''))
    await act(async () => useBotsStore.getState().retry('n_laptop:b_inbox', 'e1'))
    const sent = fake.calls.find(([name]) => name === 'send')!
    expect(sent[2]).toBe('')
    expect(sent[4]).toEqual([{ name: 'log.txt', path: '/home/me/.mousse/bots/remote-files/log.txt' }])
  })

  it('shows its pictures from their copies here, read as they come, and nothing from a full path of that computer', async () => {
    await open(remote(), [message(1, { text: 'The chart.', attachments: [{ name: 'chart.png', path: 'images/chart.png' }, { name: 'shot.png', path: '/home/them/shot.png' }] })])
    await settle()
    expect(fake.calls.filter(([name]) => name === 'remoteFile')).toEqual([['remoteFile', 'n_laptop:b_inbox', 'images/chart.png']])
    const files = useBotsStore.getState().chats['n_laptop:b_inbox']!.messages[0]!.attachments
    expect(files).toEqual([
      { name: 'chart.png', path: '/home/me/.mousse/bots/remote-files/chart.png', remote: 'images/chart.png' },
      { name: 'shot.png', path: '' }
    ])
    // A picture the bot posts later is read as it comes.
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(2, { text: 'And the map.', attachments: [{ name: 'map.png', path: 'images/map.png' }] })))
    await settle()
    expect(fake.calls).toContainEqual(['remoteFile', 'n_laptop:b_inbox', 'images/map.png'])
    expect(useBotsStore.getState().chats['n_laptop:b_inbox']!.messages.at(-1)!.attachments![0]!.path).toBe('/home/me/.mousse/bots/remote-files/map.png')
    // Read again as the chat is read again: the computer may have let its copy go since.
    const asked = () => fake.calls.filter(([name, , ref]) => name === 'remoteFile' && ref === 'images/chart.png').length
    const before = asked()
    await act(async () => useBotsStore.getState().loadChat('n_laptop:b_inbox'))
    await settle()
    expect(asked()).toBe(before + 1)
  })

  it.each([
    ['other bytes (the file was written again there)', 'b'.repeat(64), ['blob:copy-2', 'blob:copy-2'], 2],
    ['the same bytes', 'a'.repeat(64), ['blob:copy-1', 'blob:copy-1'], 1]
  ])('when a newer message sends a picture at the same place with %s, shows its copy as it is now', async (_case, hash, pictures, reads) => {
    const { resetBotFileImages } = await import('../../src/renderer/components/bots/BotImages')
    resetBotFileImages()
    // The copy here is replaced in place when that computer hands other bytes for it.
    let copy = { size: 4, mtimeMs: 1, hash: 'a'.repeat(64) }
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path, asked) => {
      if (asked && asked !== copy.hash) copy = { size: 5, mtimeMs: 2, hash: asked }
      return { path: `/home/me/.mousse/bots/remote-files/${path.split('/').pop()}`, name: 'chart.png', size: copy.size }
    })
    const readAsset = vi.fn(async () => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png', size: copy.size, mtimeMs: copy.mtimeMs }))
    installPreload(fake, { fs: { readAsset, assetStamp: vi.fn(async () => ({ size: copy.size, mtimeMs: copy.mtimeMs })) } })
    let made = 0
    URL.createObjectURL = vi.fn(() => `blob:copy-${++made}`)
    const sent = (seq: number, named: string) => message(seq, { text: 'The chart.', attachments: [{ name: 'chart.png', path: 'images/chart.png' }], pictures: { 'images/chart.png': { width: 800, height: 600, hash: named } } })
    await open(remote(), [sent(1, 'a'.repeat(64))])
    await settle()
    await act(async () => fake.emit.message('n_laptop:b_inbox', sent(2, hash)))
    await settle()
    expect(vi.mocked(fake.client.remoteFile).mock.calls.filter(([, ref]) => ref === 'images/chart.png')).toHaveLength(reads)
    expect([...host.querySelectorAll('.bot-reply-media img')].map((img) => img.getAttribute('src'))).toEqual(pictures)
  })

  it('reads a picture sent at the same place again for a newer version, though reading the one before failed', async () => {
    const sent = (seq: number, hash: string) => message(seq, { text: 'The chart.', attachments: [{ name: 'chart.png', path: 'images/chart.png' }], pictures: { 'images/chart.png': { width: 800, height: 600, hash } } })
    const asked = () => vi.mocked(fake.client.remoteFile).mock.calls.filter(([, ref]) => ref === 'images/chart.png').map(([, , hash]) => hash)
    await open(remote(), [sent(1, 'a'.repeat(64))])
    await settle()
    vi.mocked(fake.client.remoteFile).mockImplementationOnce(async () => { throw { code: 'stream_unknown', message: 'This file is no longer on the computer.' } })
    await act(async () => fake.emit.message('n_laptop:b_inbox', sent(2, 'b'.repeat(64))))
    await settle()
    await act(async () => fake.emit.message('n_laptop:b_inbox', sent(3, 'c'.repeat(64))))
    await settle()
    expect(asked()).toEqual(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)])
  })

  it('keeps the copy of the newest read of a picture when an older, slower read answers after it', async () => {
    const sent = (seq: number, hash: string) => message(seq, { text: 'The chart.', attachments: [{ name: 'chart.png', path: 'images/chart.png' }], pictures: { 'images/chart.png': { width: 800, height: 600, hash } } })
    let answerFirst: () => void = () => {}
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path, hash) => {
      const copy = { path: `/home/me/.mousse/bots/remote-files/${hash?.slice(0, 1)}-${path.split('/').pop()}`, name: 'chart.png', size: 4 }
      if (hash === 'a'.repeat(64)) await new Promise<void>((resolve) => { answerFirst = resolve })
      return copy
    })
    await open(remote(), [sent(1, 'a'.repeat(64))])
    await act(async () => fake.emit.message('n_laptop:b_inbox', sent(2, 'b'.repeat(64))))
    await settle()
    await act(async () => answerFirst())
    await settle()
    const { knownRemoteCopy } = await import('../../src/renderer/stores/remoteBotFiles')
    expect(knownRemoteCopy('n_laptop:b_inbox', 'images/chart.png')).toBe('/home/me/.mousse/bots/remote-files/b-chart.png')
  })

  it('shows no older copy for a newer picture whose own read failed, though the older read answered first', async () => {
    const sent = (seq: number, hash: string) => message(seq, { text: 'The chart.', attachments: [{ name: 'chart.png', path: 'images/chart.png' }], pictures: { 'images/chart.png': { width: 800, height: 600, hash } } })
    const answers = new Map<string, { resolve: () => void; reject: (error: unknown) => void }>()
    vi.mocked(fake.client.remoteFile).mockImplementation((_botId, path, hash) => new Promise((resolve, reject) => {
      answers.set(hash!, { resolve: () => resolve({ path: `/home/me/.mousse/bots/remote-files/${hash!.slice(0, 1)}-${path.split('/').pop()}`, name: 'chart.png', size: 4 }), reject })
    }))
    await open(remote(), [sent(1, 'a'.repeat(64))])
    await act(async () => fake.emit.message('n_laptop:b_inbox', sent(2, 'b'.repeat(64))))
    await settle()
    await act(async () => answers.get('a'.repeat(64))!.resolve())
    await act(async () => answers.get('b'.repeat(64))!.reject({ code: 'stream_unknown', message: 'This file is no longer on the computer.' }))
    await settle()
    const { knownRemoteCopy } = await import('../../src/renderer/stores/remoteBotFiles')
    expect(knownRemoteCopy('n_laptop:b_inbox', 'images/chart.png')).toBeUndefined()
  })

  it('reads no file here for a full path or a file link its reply names, and offers none to open', async () => {
    const readAsset = vi.fn(async () => { throw new Error('not here') })
    const assetStamp = vi.fn(async () => { throw new Error('not here') })
    const openFile = vi.fn(async () => 'file')
    const showInFolder = vi.fn(async () => undefined)
    installPreload(fake, { fs: { readAsset, assetStamp }, localFiles: { open: openFile, showInFolder } })
    await open(remote(), [message(1, { text: 'The chart: ![chart](file:///home/them/chart.png)\n\nThe notes are in /home/them/notes.md' })])
    await settle()
    const read = [...readAsset.mock.calls, ...assetStamp.mock.calls].map((call) => JSON.stringify(call))
    expect(read.filter((call) => call.includes('/home/them'))).toEqual([])
    expect(button('Open notes.md')).toBeUndefined()
    expect(button('Show notes.md in folder')).toBeUndefined()
    expect(transcript().textContent).toContain('notes.md')
    expect(openFile).not.toHaveBeenCalled()
    expect(showInFolder).not.toHaveBeenCalled()
  })

  it('opens a file it handed over in the side panel from its copy here, and closed, shows its files folder there', async () => {
    const readFile = vi.fn(async () => fileText('# Notes\n\nThe invoices are sorted.'))
    const openFile = vi.fn(async () => 'file')
    installPreload(fake, { fs: { readFile, readAsset: vi.fn(async () => { throw new Error('not here') }) }, localFiles: { open: openFile, showInFolder: vi.fn(async () => undefined) } })
    await open(remote(), [message(1, { text: 'The notes.', attachments: [{ name: 'notes.md', path: 'sent/notes.md' }] })])
    await click(button('Open notes.md'))
    await settle()
    const pane = host.querySelector<HTMLElement>('aside.bot-side [aria-label="File notes.md"]')
    expect(pane?.textContent).toContain('The invoices are sorted.')
    expect(readFile).toHaveBeenCalledWith('notes.md', undefined, null, '/home/me/.mousse/bots/remote-files')
    // Its copy is here: its folder is on that computer, so there is no Show in folder.
    expect(button('Show in folder', pane!)).toBeUndefined()
    // Closed, the Files tab shows the bot's files folder there, as that computer lists it, as a bot of this one's does.
    fake.remoteFolders['n_laptop:b_inbox\n'] = { entries: [{ name: 'sent', kind: 'directory' }] }
    await click(button('Close file', pane!))
    await settle()
    expect(host.querySelector('aside.bot-side [aria-label="File notes.md"]')).toBeNull()
    expect(fake.calls).toContainEqual(['remoteFolder', 'n_laptop:b_inbox', ''])
    expect([...host.querySelectorAll('aside.bot-side .file-tree-name')].map((name) => name.textContent)).toEqual(['sent'])
  })

  describe('Files in its side panel', () => {
    const names = () => [...host.querySelectorAll('aside.bot-side .file-tree-name')].map((name) => name.textContent)
    const treeRow = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('aside.bot-side .file-tree-row')].find((row) => row.textContent === name)
    const pick = async (label: string) => click([...host.querySelectorAll<HTMLButtonElement>('aside.bot-side .surface-menu-row')].find((row) => row.textContent?.trim() === label))
    const listDir = vi.fn(async () => [{ name: 'viewer-only.txt', path: 'viewer-only.txt', kind: 'file' }])
    const readFile = vi.fn(async (path: string) => fileText(path === 'week.md' ? '# Week 50\n\nAll invoices paid.' : 'nothing'))
    beforeEach(() => {
      forgetRemoteFolders()
      // These checks say what shows once the quiet time is up; the quiet time itself has its own checks below.
      setQuietReconnect({ ms: 0, retryMs: 10 })
      listDir.mockClear()
      readFile.mockClear()
      installPreload(fake, { fs: { listDir, readFile, readAsset: vi.fn(async () => { throw new Error('not here') }) }, localFiles: { open: vi.fn(async () => 'file'), showInFolder: vi.fn(async () => undefined) } })
      fake.remoteFolders['n_laptop:b_inbox\n'] = { entries: [{ name: 'reports', kind: 'directory' }, { name: 'brief.pdf', kind: 'file', size: 3 }] }
      fake.remoteFolders['n_laptop:b_inbox\nreports'] = { entries: [{ name: 'week.md', kind: 'file', size: 9 }] }
      // Another bot on the same computer: its folder is never what this bot's panel lists.
      fake.remoteFolders['n_laptop:b_other\n'] = { entries: [{ name: 'other-bot.txt', kind: 'file', size: 1 }] }
    })
    afterEach(() => setQuietReconnect())

    it('browses its files folder there by folder and opens a file from it as a copy here; never this computer’s files', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .bot-side-files-name')?.getAttribute('title')).toBe('Inbox helper’s files on Laptop')
      // A folder opens in place, read from that computer by its place in the bot's files folder.
      await click(treeRow('reports'))
      await settle()
      expect(names()).toEqual(['reports', 'week.md', 'brief.pdf'])
      // A file opens from its copy here, read from that computer by its place.
      await click(treeRow('week.md'))
      await settle()
      expect(fake.calls).toContainEqual(['remoteFile', 'n_laptop:b_inbox', 'reports/week.md'])
      const pane = host.querySelector<HTMLElement>('aside.bot-side [aria-label="File week.md"]')
      expect(pane?.textContent).toContain('All invoices paid.')
      expect(readFile).toHaveBeenCalledWith('week.md', undefined, null, '/home/me/.mousse/bots/remote-files')
      // Closed, the folder is as it was.
      await click(button('Close file', pane!))
      await settle()
      expect(names()).toEqual(['reports', 'week.md', 'brief.pdf'])
      // Only that bot's folders were asked for, by its qualified id: each once, and again only as the tree shows again
      // (the file closed); nothing of this computer's was listed.
      expect(fake.calls.filter((call) => call[0] === 'remoteFolder').map((call) => call.slice(1).join(' '))).toEqual(['n_laptop:b_inbox ', 'n_laptop:b_inbox reports', 'n_laptop:b_inbox ', 'n_laptop:b_inbox reports'])
      expect(listDir).not.toHaveBeenCalled()
      expect(names()).not.toContain('viewer-only.txt')
      expect(names()).not.toContain('other-bot.txt')
      // Its rows open and expand only: nothing here to drag out, add to a chat or copy the path of.
      expect(button('Actions for week.md')).toBeUndefined()
      expect(treeRow('week.md')?.getAttribute('draggable')).toBe('false')
    })

    it('says so when that computer refuses the folder (taken off the bot, or a folder gone), and shows nothing of it', async () => {
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('This folder is no longer on the computer.'), { code: 'stream_unknown' })
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(host.querySelector('aside.bot-side .file-tree-error')?.textContent).toContain('Couldn’t read this folder')
      expect(names()).toEqual([])
      expect(listDir).not.toHaveBeenCalled()
    })

    it('asks for an update when that computer is from before Files from here', async () => {
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Update Mousse on Laptop to browse this bot’s files here.'), { code: 'computer_outdated' })
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(host.querySelector('aside.bot-side .file-tree-error span')?.getAttribute('title')).toContain('Update Mousse on Laptop')
    })

    it('lets go of every folder it read once that computer refuses the bot’s files folder (taken off the bot there): a folder read before is read again, never shown from before', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      await click(treeRow('reports'))
      await settle()
      expect(names()).toEqual(['reports', 'week.md', 'brief.pdf'])
      // Closed again: what it read of the folder would show at once when it opens again.
      await click(treeRow('reports'))
      await settle()
      const listed = fake.remoteFolders['n_laptop:b_inbox\n']!
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Unknown stream.'), { code: 'stream_unknown' })
      await click(button('Refresh files'))
      await settle()
      expect(names()).toEqual([])
      expect(host.querySelector('aside.bot-side .file-tree-error')?.textContent).toContain('Couldn’t read this folder')
      expect(host.querySelector('aside.bot-side .bot-side-files-note')).toBeNull()
      // Let back in there, and then away: nothing read before shows, though it is away.
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
      await click(button('Retry'))
      await settle()
      expect(names()).toEqual([])
      // Back: the folders are read from there again, the one opened before included.
      fake.remoteFolders['n_laptop:b_inbox\n'] = listed
      fake.remoteFolders['n_laptop:b_inbox\nreports'] = { entries: [{ name: 'week-51.md', kind: 'file', size: 9 }] }
      await click(button('Retry'))
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      const before = fake.calls.filter((call) => call[0] === 'remoteFolder' && call[2] === 'reports').length
      await click(treeRow('reports'))
      await settle()
      expect(fake.calls.filter((call) => call[0] === 'remoteFolder' && call[2] === 'reports').length).toBe(before + 1)
      expect(names()).toEqual(['reports', 'week-51.md', 'brief.pdf'])
    })

    it('lets go of the folders it read of a bot that leaves the list, so none shows if it comes back while its computer is away', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      await act(async () => { fake.bots = [local]; await useBotsStore.getState().refresh() })
      await settle()
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
      // Listed again, its chat opened again.
      await act(async () => { fake.bots = [local, remote()]; await useBotsStore.getState().refresh() })
      await act(async () => useChatsStore.getState().openBot('n_laptop:b_inbox'))
      await settle()
      // The chat may open its panel as it was left, on Files.
      if (button('Show side panel')) await click(button('Show side panel'))
      if (host.querySelector('aside.bot-side .surface-menu-row')) await pick('Files')
      await settle()
      expect(host.querySelector('aside.bot-side .bot-side-files')).not.toBeNull()
      expect(names()).toEqual([])
      expect(host.querySelector('aside.bot-side .file-tree-error')).not.toBeNull()
    })

    it('keeps only the latest read of a folder: an older read answering after a newer refusal puts nothing back', async () => {
      const answers: Array<{ resolve(listing: { entries: Array<{ name: string; kind: 'file' }> }): void; reject(error: unknown): void }> = []
      const read = vi.fn(() => new Promise<{ entries: Array<{ name: string; kind: 'file' }> }>((resolve, reject) => { answers.push({ resolve, reject }) }))
      const stale = vi.fn()
      const list = remoteFolderLister('n_laptop:b_race', read, stale, () => {})
      // Read once, so the folder has something kept.
      const first = list('reports')
      answers[0]!.resolve({ entries: [{ name: 'old.md', kind: 'file' }] })
      expect((await first).map((entry) => entry.name)).toEqual(['old.md'])
      // Two reads overlap: the newer is refused (the folder is gone), then the older answers with what it saw before.
      const older = list('reports')
      const newer = list('reports')
      answers[2]!.reject(Object.assign(new Error('gone'), { code: 'stream_unknown' }))
      await expect(newer).rejects.toThrow('gone')
      answers[1]!.resolve({ entries: [{ name: 'older.md', kind: 'file' }] })
      await older
      // Away now: nothing kept to show, so it says why instead of showing what the older read saw.
      const away = list('reports')
      answers[3]!.reject(Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' }))
      await expect(away).rejects.toThrow('Laptop is offline.')
      expect(stale).not.toHaveBeenCalledWith('reports', true)
    })

    it('keeps nothing a read started before the bot’s folders were let go answers afterwards', async () => {
      const answers: Array<{ resolve(listing: { entries: Array<{ name: string; kind: 'file' }> }): void; reject(error: unknown): void }> = []
      const read = vi.fn((_botId: string, _path: string) => new Promise<{ entries: Array<{ name: string; kind: 'file' }> }>((resolve, reject) => { answers.push({ resolve, reject }) }))
      const list = remoteFolderLister('n_laptop:b_purge', read, () => {}, () => {}, () => {}, { ms: 0, retryMs: 10 })
      // The bot's files folder read once, so there is something to let go.
      const root = list('')
      answers[0]!.resolve({ entries: [{ name: 'a.md', kind: 'file' }] })
      await root
      // A read of a folder in it starts; then the files folder itself is refused (taken off the bot there).
      const pending = list('reports')
      const refused = list('')
      answers[2]!.reject(Object.assign(new Error('Unknown stream.'), { code: 'stream_unknown' }))
      await expect(refused).rejects.toThrow('Unknown stream.')
      // The older read answers after that: what it saw is not kept.
      answers[1]!.resolve({ entries: [{ name: 'old.md', kind: 'file' }] })
      await pending
      const away = list('reports')
      answers[3]!.reject(Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' }))
      await expect(away).rejects.toThrow('Laptop is offline.')
    })

    it('keeps a folder it never read loading for the whole quiet time, not one wait short of it', async () => {
      const read = vi.fn(async () => { throw Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' }) })
      const list = remoteFolderLister('n_laptop:b_deadline', read, () => {}, () => {}, () => {}, { ms: 120, retryMs: 50 })
      const started = Date.now()
      await expect(list('')).rejects.toThrow('Laptop is offline.')
      expect(Date.now() - started).toBeGreaterThanOrEqual(115)
    })

    it('says it is away while any folder it shows is from before, though another was read again', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      await click(treeRow('reports'))
      await settle()
      fake.remoteFolders['n_laptop:b_inbox\nreports'] = Object.assign(new Error('Laptop did not answer in time.'), { code: 'deadline_exceeded' })
      // The files folder answers after the folder inside it gave up.
      const reads = fake.client.remoteFolder
      const answer = reads.getMockImplementation()!
      reads.mockImplementation((botId: string, path: string) => (path === '' ? new Promise((resolve) => setTimeout(resolve, 20)).then(() => answer(botId, path)) : answer(botId, path)))
      await click(button('Refresh files'))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
      await settle()
      reads.mockImplementation(answer)
      // The files folder answered; the open folder inside it did not, and shows as it was.
      expect(names()).toEqual(['reports', 'week.md', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')?.textContent).toBe('Laptop is away. These are the files as they were.')
    })

    it('says it is away once its computer is offline past the quiet time, without a read failing first; with nothing read, says nothing of files as they were', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(host.querySelector('aside.bot-side .bot-side-files-note')).toBeNull()
      await act(async () => { fake.bots = [local, away()]; await useBotsStore.getState().refresh() })
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')?.textContent).toBe('Laptop is away. These are the files as they were.')
      // Nothing of the bot read in this window: no files "as they were".
      forgetRemoteFolders()
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
      await click(button('Hide side panel'))
      await click(button('Show side panel'))
      if (host.querySelector('aside.bot-side .surface-menu-row')) await pick('Files')
      await click(button('Refresh files'))
      await settle()
      expect(names()).toEqual([])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')).toBeNull()
    })

    it('opens only the file picked last: one picked before it that answers later opens nothing', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      const copies = fake.client.remoteFile
      const copy = copies.getMockImplementation()!
      copies.mockImplementation((botId: string, path: string, ...rest: unknown[]) => (path === 'brief.pdf'
        ? new Promise((resolve) => setTimeout(resolve, 30)).then(() => copy(botId, path, ...rest))
        : copy(botId, path, ...rest)))
      await click(treeRow('brief.pdf'))
      await click(treeRow('reports'))
      await settle()
      await click(treeRow('week.md'))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
      await settle()
      expect(host.querySelector('aside.bot-side [aria-label="File week.md"]')).not.toBeNull()
      expect(host.querySelector('aside.bot-side [aria-label="File brief.pdf"]')).toBeNull()
      copies.mockImplementation(copy)
    })

    it('rides out a dropped link quietly: the folders stay as they were with nothing said, and are read again by themselves when its computer is back', async () => {
      setQuietReconnect({ ms: 300, retryMs: 20 })
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      await click(treeRow('reports'))
      await settle()
      expect(names()).toEqual(['reports', 'week.md', 'brief.pdf'])
      // Offline: within the quiet time the folders stay, and nothing is said.
      await act(async () => { fake.bots = [local, away()]; await useBotsStore.getState().refresh() })
      await settle()
      expect(names()).toEqual(['reports', 'week.md', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')).toBeNull()
      // Still away past it: said once.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)) })
      await settle()
      expect(host.querySelector('aside.bot-side .bot-side-files-note')?.textContent).toBe('Laptop is away. These are the files as they were.')
      // Back, with a file made meanwhile: the folders shown, the open one included, are read again with no Refresh.
      fake.remoteFolders['n_laptop:b_inbox\nreports'] = { entries: [{ name: 'week.md', kind: 'file', size: 9 }, { name: 'week-51.md', kind: 'file', size: 9 }] }
      await act(async () => { fake.bots = [local, remote()]; await useBotsStore.getState().refresh() })
      await settle()
      expect(names()).toEqual(['reports', 'week.md', 'week-51.md', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')).toBeNull()
    })

    it('waits quietly for a folder it never read while its computer is away, and shows it once it answers', async () => {
      setQuietReconnect({ ms: 400, retryMs: 20 })
      const listed = fake.remoteFolders['n_laptop:b_inbox\n']!
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)) })
      // Still asking: no failure shown yet.
      expect(host.querySelector('aside.bot-side .file-tree-error')).toBeNull()
      fake.remoteFolders['n_laptop:b_inbox\n'] = listed
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .file-tree-error')).toBeNull()
    })

    it('says a folder it never read failed once the quiet time is up, and never waits out a refusal', async () => {
      setQuietReconnect({ ms: 150, retryMs: 20 })
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
      expect(host.querySelector('aside.bot-side .file-tree-error')).toBeNull()
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)) })
      await settle()
      expect(host.querySelector('aside.bot-side .file-tree-error span')?.getAttribute('title')).toContain('Laptop is offline.')
      // Taken off the bot there: said at once, with no quiet time.
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Unknown stream.'), { code: 'stream_unknown' })
      const before = fake.calls.filter((call) => call[0] === 'remoteFolder').length
      await click(button('Retry'))
      await settle()
      expect(fake.calls.filter((call) => call[0] === 'remoteFolder').length).toBe(before + 1)
      expect(host.querySelector('aside.bot-side .file-tree-error span')?.getAttribute('title')).toContain('Unknown stream.')
    })

    it('lets go of what it read at once when refused while it rides out a dropped link', async () => {
      setQuietReconnect({ ms: 5_000, retryMs: 20 })
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Unknown stream.'), { code: 'stream_unknown' })
      await click(button('Refresh files'))
      await settle()
      expect(names()).toEqual([])
      expect(host.querySelector('aside.bot-side .file-tree-error')).not.toBeNull()
    })

    it('keeps the folders it read while that computer is away, says so, and reads them again when it is back', async () => {
      await open(remote())
      await click(button('Show side panel'))
      await pick('Files')
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      const listed = fake.remoteFolders['n_laptop:b_inbox\n']!
      fake.remoteFolders['n_laptop:b_inbox\n'] = Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
      await click(button('Refresh files'))
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf'])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')?.textContent).toBe('Laptop is away. These are the files as they were.')
      fake.remoteFolders['n_laptop:b_inbox\n'] = { entries: [...(listed as { entries: [] }).entries, { name: 'new.md', kind: 'file', size: 2 }] }
      await click(button('Refresh files'))
      await settle()
      expect(names()).toEqual(['reports', 'brief.pdf', 'new.md'])
      expect(host.querySelector('aside.bot-side .bot-side-files-note')).toBeNull()
    })
  })

  it('reads a file it handed over again when a newer message hands it at the same place, its copy here replaced', async () => {
    const readFile = vi.fn(async () => fileText('First draft.'))
    installPreload(fake, { fs: { readFile, readAsset: vi.fn(async () => { throw new Error('not here') }) }, localFiles: { open: vi.fn(async () => 'file'), showInFolder: vi.fn(async () => undefined) } })
    await open(remote(), [message(1, { text: 'The notes.', attachments: [{ name: 'notes.md', path: 'sent/notes.md' }] })])
    await click(button('Open notes.md'))
    await settle()
    const pane = () => host.querySelector<HTMLElement>('aside.bot-side [aria-label="File notes.md"]')
    expect(pane()?.textContent).toContain('First draft.')
    // The newer copy takes the same place here, so the open pane's path does not change.
    readFile.mockImplementation(async () => fileText('Second draft.'))
    await act(async () => fake.emit.message('n_laptop:b_inbox', message(2, { text: 'Updated.', attachments: [{ name: 'notes.md', path: 'sent/notes.md' }] })))
    await settle()
    await click([...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Open notes.md"]')].at(-1))
    await settle()
    expect(pane()?.textContent).toContain('Second draft.')
  })

  it('takes no file or chip from this window dropped on its composer', async () => {
    await open(remote())
    await type(box()!, 'See the notes')
    const bridge ={ start: vi.fn(() => new Promise(() => {})), startComposerFile: vi.fn(() => new Promise(() => {})) }
    startDragOut({ preventDefault: () => {} }, { name: 'notes.md', item: { kind: 'path', path: '/home/me/notes.md' } as never, inApp: { kind: 'reference', reference: { kind: 'file', title: 'notes.md', path: '/home/me/notes.md' } } }, bridge as never)
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [new File(['x'], 'notes.md')], types: ['Files'], getData: () => '' } })
    await act(async () => { box()!.dispatchEvent(drop) })
    await settle()
    expect(box()!.value).toBe('See the notes')
    expect(useBotsStore.getState().drafts['n_laptop:b_inbox']).toBe('See the notes')
    expect(host.querySelector('.bot-input-area .composer-chip, .bot-input-area [data-chip]')).toBeNull()
  })
})

describe('a picture a bot of another computer names in its words by its full path there', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'
  const BOT = `${NODE}:bot-8f8fe6503ab3`
  const FOLDER = 'C:\\Users\\them\\.mousse\\profiles\\p1\\bots\\files\\bot-8f8fe6503ab3'
  const maker = () => summary(BOT, { name: 'Mock maker', homeThreadId: `${NODE}:t_mock`, lives: { ...LAPTOP, node: NODE }, last: { text: 'Mocks.', at: AT, author: 'bot' } })
  const reply = (path: string) => [message(1, { text: `The mock:\n\n![System instructions](${path})` })]
  const blocked = (why: string) => host.querySelector(`[aria-label="System instructions (can't be shown: ${why})"]`)
  const picture = () => host.querySelector<HTMLImageElement>('.bot-reply-media img')
  let readAsset: ReturnType<typeof vi.fn>

  beforeEach(() => {
    readAsset = vi.fn(async () => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png', size: 4 }))
    installPreload(fake, { fs: { readAsset, assetStamp: vi.fn(async () => ({ size: 4, mtimeMs: 1 })) } })
  })

  it('shows one in the bot’s files folder above its words, read from that computer by its place, never from that path here', async () => {
    await open(maker(), reply(`${FOLDER}\\mocks\\system-instructions\\panel.png`))
    await settle()
    // Drawn as wide as its box there (420 CSS pixels at a pixel ratio of 1); no message gave its hash.
    expect(fake.calls.filter(([name]) => name === 'remoteFile')).toEqual([['remoteFile', BOT, 'mocks/system-instructions/panel.png', undefined, 420]])
    // Read here only as its copy here.
    expect(readAsset.mock.calls).toEqual([['panel.png', undefined, null, '/home/me/.mousse/bots/remote-files']])
    expect(picture()?.getAttribute('src')).toBe('blob:preview')
    expect(picture()?.getAttribute('alt')).toBe('System instructions')
    expect(transcript().textContent).toContain('The mock:')
    expect(transcript().textContent).not.toContain('panel.png')
  })

  it('shows one named by a file: URL, and one with spaces, as the same files there', async () => {
    await open(maker(), [message(1, { text: `![a](file:///C:/Users/them/.mousse/profiles/p1/bots/files/bot-8f8fe6503ab3/mocks/a.png) ![b](<${FOLDER}\\my mocks\\b.png>)` })])
    await settle()
    expect(fake.calls.filter(([name]) => name === 'remoteFile').map(([, , ref]) => ref)).toEqual(['mocks/a.png', 'my mocks/b.png'])
    expect(host.querySelectorAll('.bot-reply-media img')).toHaveLength(2)
  })

  it.each([
    ['its computer is offline', { code: 'computer_offline', message: 'Laptop is offline.' }, 'Laptop is offline'],
    ['this device may not use the bot there', { code: 'forbidden', message: 'Not allowed.' }, 'Access denied on Laptop'],
    ['its computer needs an update', { code: 'computer_needs_update', message: 'Update Mousse on Laptop.' }, 'Update needed'],
    ['the file is gone', { code: 'stream_unknown', message: 'This file is no longer on the computer.' }, 'File not found']
  ])('says why it can’t be shown when %s, in its place, instead of a broken picture', async (_why, error, why) => {
    vi.mocked(fake.client.remoteFile).mockImplementation(async () => { throw error })
    await open(maker(), reply(`${FOLDER}\\mocks\\panel.png`))
    await settle()
    expect(blocked(why)).not.toBeNull()
    expect(picture()).toBeNull()
  })

  it('reads it again when its chat is read again, once its computer is back', async () => {
    vi.mocked(fake.client.remoteFile).mockImplementation(async () => { throw { code: 'computer_offline', message: 'Laptop is offline.' } })
    await open(maker(), reply(`${FOLDER}\\mocks\\panel.png`))
    await settle()
    expect(blocked('Laptop is offline')).not.toBeNull()
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path) => ({ path: `/home/me/.mousse/bots/remote-files/${path.split('/').pop()}`, name: 'panel.png', size: 4 }))
    await act(async () => useBotsStore.getState().loadChat(BOT))
    await settle()
    expect(picture()?.getAttribute('src')).toBe('blob:preview')
  })

  it('reads it again when its computer comes back online, without the chat being read again', async () => {
    const { takeComputerStatus } = await import('../../src/renderer/lib/computers')
    const status = (kind: 'online' | 'offline', revision: number) => ({
      kind, since: revision, revision,
      links: { out: kind === 'online' ? 'ready' : 'down', in: kind === 'online' },
      facts: { calls: true, accepted: true }
    }) as never
    await act(async () => takeComputerStatus({ node: NODE, status: status('offline', 1) }))
    vi.mocked(fake.client.remoteFile).mockImplementation(async () => { throw { code: 'computer_offline', message: 'Laptop is offline.' } })
    await open(maker(), reply(`${FOLDER}\\mocks\\panel.png`))
    await settle()
    expect(blocked('Laptop is offline')).not.toBeNull()
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path) => ({ path: `/home/me/.mousse/bots/remote-files/${path.split('/').pop()}`, name: 'panel.png', size: 4 }))
    const reads = vi.mocked(fake.client.messages).mock.calls.length
    await act(async () => takeComputerStatus({ node: NODE, status: status('online', 2) }))
    await settle()
    expect(vi.mocked(fake.client.messages).mock.calls.length).toBe(reads)
    expect(picture()?.getAttribute('src')).toBe('blob:preview')
  })

  it('reads it from there again when this computer let its copy go, rather than calling it missing', async () => {
    // The bot sent the file first: its copy here is known.
    await open(maker(), [message(1, { text: 'Sent.', attachments: [{ name: 'panel.png', path: 'mocks/panel.png' }] })])
    await settle()
    const asked = () => fake.calls.filter(([name, , ref]) => name === 'remoteFile' && ref === 'mocks/panel.png').length
    const before = asked()
    readAsset.mockImplementationOnce(async () => { throw { code: 'file_unavailable', message: 'gone' } })
    await act(async () => fake.emit.message(BOT, message(2, { text: `Again:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)` })))
    await settle()
    // Asked for its drawing as wide as its box, and once more after this computer let that copy go.
    expect(asked()).toBe(before + 2)
    expect(blocked('File not found')).toBeNull()
    expect(host.querySelector('img[alt="System instructions"]')?.getAttribute('src')).toBe('blob:preview')
  })

  it('reads its copy by the bytes its message names, so a copy here shows without asking that computer; its box waits at the picture’s size', async () => {
    const hash = 'c'.repeat(64)
    let arrive!: () => void
    const arrived = new Promise<void>((resolve) => { arrive = resolve })
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path) => {
      await arrived
      return { path: `/home/me/.mousse/bots/remote-files/${path.split('/').pop()}`, name: 'panel.png', size: 4 }
    })
    await open(maker(), [message(1, { text: `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`, pictures: { 'mocks/panel.png': { width: 1600, height: 1200, hash } } })])
    await settle()
    // Drawn as wide as its box (420 CSS pixels at a pixel ratio of 1) by that computer, from the bytes the message names.
    expect(vi.mocked(fake.client.remoteFile).mock.calls).toEqual([[BOT, 'mocks/panel.png', hash, 420, undefined]])
    // Loading, in a box of the picture's own shape (420 by 315 for 1600 by 1200).
    const waiting = host.querySelector<HTMLElement>('.bot-reply-media [aria-busy="true"]')!
    expect(waiting.getAttribute('aria-label')).toBe('System instructions (loading)')
    expect([waiting.style.width, waiting.style.aspectRatio]).toEqual(['420px', '420 / 315'])
    arrive()
    await settle()
    const shown = host.querySelector<HTMLElement>('.bot-reply-media img[alt="System instructions"]')!.parentElement!
    expect([shown.style.width, shown.style.aspectRatio]).toEqual(['420px', '420 / 315'])
    // Opened, the picture is read as its file is, only now.
    await click(button('Open picture: System instructions'))
    await settle()
    expect(vi.mocked(fake.client.remoteFile).mock.calls).toEqual([[BOT, 'mocks/panel.png', hash, 420, undefined], [BOT, 'mocks/panel.png', hash, undefined, undefined]])
    expect(document.querySelector('.image-preview-overlay img')?.getAttribute('width')).toBe('1600')
  })

  describe('written again at the same place and shown by a newer message', () => {
    const first = 'a'.repeat(64)
    const second = 'b'.repeat(64)
    const say = (seq: number, hash: string) => message(seq, { text: `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`, pictures: { 'mocks/panel.png': { width: 1600, height: 1200, hash } } })
    const asked = () => vi.mocked(fake.client.remoteFile).mock.calls.filter(([, ref]) => ref === 'mocks/panel.png')
    const shown = () => [...host.querySelectorAll('.bot-reply-media img[alt="System instructions"]')].map((img) => img.getAttribute('src'))
    beforeEach(() => {
      let drawn = 0
      URL.createObjectURL = vi.fn(() => `blob:drawn-${++drawn}`)
    })

    it('shows the new picture when the file changed (its message names other bytes), and opens it as it is now', async () => {
      await open(maker(), [say(1, first)])
      await settle()
      expect(shown()).toEqual(['blob:drawn-1'])
      await act(async () => fake.emit.message(BOT, say(2, second)))
      await settle()
      // Read again by the bytes the newer message names; the older message keeps the picture it showed.
      expect(asked().map(([, , hash, width]) => [hash, width])).toEqual([[first, 420], [second, 420]])
      expect(shown()).toEqual(['blob:drawn-1', 'blob:drawn-2'])
      // Opened from the newer message, the preview reads the file by those bytes too.
      await click([...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Open picture: System instructions"]')].at(-1))
      await settle()
      expect(asked().at(-1)?.slice(2, 4)).toEqual([second, undefined])
    })

    it('reads the picture again when its chat is read again, when it showed a copy kept while that computer was away', async () => {
      vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path, _hash, width) => ({ path: `/home/me/.mousse/bots/remote-files/${width ? 'thumb-' : ''}${path.split('/').pop()}`, name: 'panel.png', size: 4, kept: true as const }))
      await open(maker(), [say(1, first)])
      await settle()
      await act(async () => fake.emit.message(BOT, say(2, second)))
      await settle()
      expect(shown()).toEqual(['blob:drawn-1', 'blob:drawn-2'])
      vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path, _hash, width) => ({ path: `/home/me/.mousse/bots/remote-files/${width ? 'thumb-' : ''}${path.split('/').pop()}`, name: 'panel.png', size: 4 }))
      await act(async () => useBotsStore.getState().loadChat(BOT))
      await settle()
      // Each picture asked for again by its message's bytes, and shown anew.
      expect(asked().slice(-2).map(([, , hash]) => hash).sort()).toEqual([first, second])
      expect(shown()).toEqual(['blob:drawn-3', 'blob:drawn-4'])
    })

    it('reads a picture shown from a copy kept while that computer was away by the bytes its message names once described', async () => {
      vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path, _hash, width) => ({ path: `/home/me/.mousse/bots/remote-files/${width ? 'thumb-' : ''}${path.split('/').pop()}`, name: 'panel.png', size: 4, kept: true as const }))
      const text = `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`
      await open(maker(), [message(1, { text })])
      await settle()
      await act(async () => fake.emit.message(BOT, say(1, first)))
      await settle()
      expect(asked().map(([, , hash]) => hash)).toEqual([undefined, first])
    })

    it('reads nothing again when the newer message names the same bytes', async () => {
      await open(maker(), [say(1, first)])
      await settle()
      await act(async () => fake.emit.message(BOT, say(2, first)))
      await settle()
      expect(asked()).toHaveLength(1)
      expect(shown()).toEqual(['blob:drawn-1', 'blob:drawn-1'])
    })
  })

  it('reads a picture from the web its message gives a hash for from its copy here, by that hash, never piece by piece from there', async () => {
    const hash = 'd'.repeat(64)
    const address = 'https://example.com/ferry.jpg'
    await open(maker(), [message(1, { text: `The ferry:\n\n![Ferry](${address})`, pictures: { [address]: { width: 1600, height: 1200, hash, color: '#336699' } } })])
    await settle()
    // Drawn as wide as its box in the words (320 CSS pixels at a pixel ratio of 1), found here by the bytes the message names.
    expect(vi.mocked(fake.client.remoteWebPicture).mock.calls).toEqual([[BOT, 'm1', address, hash, 320]])
    expect(fake.calls.filter(([name]) => name === 'webPicture')).toEqual([])
    const shown = host.querySelector<HTMLElement>('img[alt="Ferry"]')!.parentElement!
    expect([shown.style.width, shown.style.aspectRatio]).toEqual(['320px', '320 / 240'])
    // Its copy here, read as a file of this computer is.
    expect(readAsset.mock.calls.some((call) => String(call[0]).endsWith(`web-${hash.slice(0, 16)}.png`))).toBe(true)
    // Opened, the picture itself, by the same hash.
    await click(button('Open image: Ferry'))
    await settle()
    expect(vi.mocked(fake.client.remoteWebPicture).mock.calls).toEqual([[BOT, 'm1', address, hash, 320], [BOT, 'm1', address, hash, undefined]])
    // A message that gives no hash (an older computer, or one that had not kept the picture yet) goes the same way, so
    // what comes is kept here for the next time.
    await act(async () => fake.emit.message(BOT, message(2, { text: '![Map](https://example.com/map.png)' })))
    await settle()
    expect(vi.mocked(fake.client.remoteWebPicture).mock.calls.at(-1)).toEqual([BOT, 'm2', 'https://example.com/map.png', undefined, 320])
    expect(fake.calls.filter(([name]) => name === 'webPicture')).toEqual([])
  })

  it('keeps a likely badge from the web in its line while it is read, once it shows and when it can\'t be', async () => {
    const [badge, gone] = ['https://example.com/badge.png', 'https://example.com/gone.svg']
    let answer = () => {}
    vi.mocked(fake.client.remoteWebPicture).mockImplementation(async (_botId, _messageId, address) => {
      await new Promise<void>((resolve) => { answer = resolve })
      if (address === gone) throw Object.assign(new Error('slow'), { code: 'web_picture_failed', details: { reason: 'web_too_slow' } })
      return { path: '/home/me/.mousse/bots/remote-files/badge.png', name: 'badge.png', size: 4, kept: true as const }
    })
    const box = () => host.querySelector<HTMLElement>('.bot-image.is-inline')!
    for (const [id, address] of [[1, badge], [2, gone]] as const) {
      if (id === 1) await open(maker(), [message(id, { text: `Checks ![Build](${address}) pass` })])
      else await act(async () => fake.emit.message(BOT, message(id, { text: `Checks ![Cover](${address}) pass` })))
      await settle()
      const drawn = [...host.querySelectorAll<HTMLElement>('.bot-image.is-inline')].at(-1)!
      expect([drawn.classList.contains('is-in-line'), drawn.classList.contains('is-empty')]).toEqual([true, true])
      answer()
      await settle()
    }
    const image = box().querySelector('img')!
    Object.defineProperties(image, { naturalWidth: { value: 104 }, naturalHeight: { value: 20 } })
    await act(async () => { image.dispatchEvent(new Event('load')) })
    expect([box().classList.contains('is-in-line'), box().style.width]).toEqual([true, '104px'])
    const failed = host.querySelector('a.an-md-image-web')!.parentElement!
    expect([failed.classList.contains('is-in-line'), failed.classList.contains('is-failed')]).toEqual([true, true])
  })

  it('says why a picture from the web can\'t be shown beside its link, in the box it had while it was read', async () => {
    const address = 'https://example.com/ferry.jpg'
    vi.mocked(fake.client.remoteWebPicture).mockRejectedValue(Object.assign(new Error('slow'), { code: 'web_picture_failed', details: { reason: 'web_too_slow' } }))
    await open(maker(), [message(1, { text: `![Ferry](${address}) ![Ferry](${address})`, pictures: { [address]: { width: 1600, height: 1200, hash: 'd'.repeat(64) } } })])
    await settle()
    const link = host.querySelector<HTMLAnchorElement>('a.an-md-image-web')!
    expect(link.getAttribute('href')).toBe(address)
    const box = link.parentElement!
    expect(box.classList.contains('bot-image')).toBe(true)
    expect([box.style.width, box.style.aspectRatio]).toEqual(['320px', '320 / 240'])
    expect(box.parentElement!.className).toBe('an-md-pictures')
  })

  it('asks for a small picture at the smallest width that computer draws, never one it refuses', async () => {
    const hash = 'e'.repeat(64)
    await open(maker(), [message(1, { text: `An icon:\n\n![Icon](${FOLDER}\\mocks\\icon.png)`, pictures: { 'mocks/icon.png': { width: 16, height: 16, hash } } })])
    await settle()
    // It is drawn 16 CSS pixels wide in its line; that computer draws 64 at the least.
    expect(vi.mocked(fake.client.remoteFile).mock.calls).toEqual([[BOT, 'mocks/icon.png', hash, 64, undefined]])
  })

  it('keeps each picture’s box as it first drew when the same message is described later, reading it once by the bytes named', async () => {
    const address = 'https://example.com/ferry.jpg'
    const panelText = `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`
    const ferryText = `The ferry:\n\n![Ferry](${address})`
    // A stream's first page describes nothing.
    await open(maker(), [message(1, { text: panelText }), message(2, { text: ferryText })])
    await settle()
    const panel = () => host.querySelector<HTMLElement>('.bot-reply-media img[alt="System instructions"]')!.parentElement!
    const ferry = () => host.querySelector<HTMLElement>('img[alt="Ferry"]')!.parentElement!
    const frame = () => [panel(), panel().className, panel().getAttribute('style'), ferry(), ferry().className, ferry().getAttribute('style')]
    const before = frame()
    const reads = [vi.mocked(fake.client.remoteFile).mock.calls.length, vi.mocked(fake.client.remoteWebPicture).mock.calls.length]
    // The chat's list then says what they are: the same messages, now with their sizes and colours.
    await act(async () => fake.emit.message(BOT, message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'c'.repeat(64), color: '#112233' } } })))
    await act(async () => fake.emit.message(BOT, message(2, { text: ferryText, pictures: { [address]: { width: 400, height: 1600, hash: 'd'.repeat(64), color: '#445566' } } })))
    await settle()
    // The same boxes, the same size: nothing moves.
    expect(frame()).toEqual(before)
    // The file is read once more, by the bytes now named (a copy read before may be older than them); the picture from
    // the web is not read again.
    expect(vi.mocked(fake.client.remoteFile).mock.calls.length).toBe(reads[0] + 1)
    expect(vi.mocked(fake.client.remoteFile).mock.calls.at(-1)?.slice(1, 3)).toEqual(['mocks/panel.png', 'c'.repeat(64)])
    expect(vi.mocked(fake.client.remoteWebPicture).mock.calls.length).toBe(reads[1])
    // The picture it kept still opens from its menu.
    await act(async () => { panel().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) })
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Open'))
    expect(document.querySelector('.image-preview-overlay')?.getAttribute('aria-label')).toContain('System instructions')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    // Described again with other bytes (the file written again since): read again by those.
    const opened = vi.mocked(fake.client.remoteFile).mock.calls.length
    await act(async () => fake.emit.message(BOT, message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'e'.repeat(64), color: '#112233' } } })))
    await settle()
    expect(vi.mocked(fake.client.remoteFile).mock.calls.at(-1)?.slice(1, 3)).toEqual(['mocks/panel.png', 'e'.repeat(64)])
    expect(vi.mocked(fake.client.remoteFile).mock.calls.length).toBe(opened + 1)
  })

  it('opens a picture from its menu while it is read again by newly named bytes, showing the picture it had', async () => {
    const panelText = `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`
    const panel = () => host.querySelector<HTMLElement>('.bot-reply-media img[alt="System instructions"]')!.parentElement!
    await open(maker(), [message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'c'.repeat(64) } } })])
    await settle()
    // The newer bytes take a while to come.
    vi.mocked(fake.client.remoteFile).mockImplementation(() => new Promise(() => {}))
    await act(async () => fake.emit.message(BOT, message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'e'.repeat(64) } } })))
    await settle()
    expect(panel().querySelector('img')).not.toBeNull()
    await act(async () => { panel().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) })
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Open'))
    expect(document.querySelector('.image-preview-overlay')?.getAttribute('aria-label')).toContain('System instructions')
  })

  it('opens a picture from a menu left open while it was read again as it shows when Open is chosen', async () => {
    const panelText = `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`
    const panel = () => host.querySelector<HTMLElement>('.bot-reply-media img[alt="System instructions"]')!.parentElement!
    let made = 0
    URL.createObjectURL = vi.fn(() => `blob:picture-${++made}`)
    // The drawings come at once; the picture itself, for the preview, never does, so the preview shows the drawing.
    vi.mocked(fake.client.remoteFile).mockImplementation((_botId, path, hash, width) => width
      ? Promise.resolve({ path: `/home/me/.mousse/bots/remote-files/thumb-${hash?.slice(0, 1)}-${path.split('/').pop()}`, name: 'panel.png', size: 4 })
      : new Promise(() => {}))
    await open(maker(), [message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'c'.repeat(64) } } })])
    await settle()
    await act(async () => { panel().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) })
    // Described with other bytes while the menu is open: the picture shown changes.
    const before = panel().querySelector('img')!.getAttribute('src')
    await act(async () => fake.emit.message(BOT, message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'e'.repeat(64) } } })))
    await settle()
    const now = panel().querySelector('img')!.getAttribute('src')
    expect(now).not.toBe(before)
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Open'))
    expect(document.querySelector('.image-preview-overlay img')?.getAttribute('src')).toBe(now)
  })

  it("keeps the copy the newest message's file shows when the preview opens an older message's picture at the same place", async () => {
    const panelText = `The mock:\n\n![System instructions](${FOLDER}\\mocks\\panel.png)`
    const newest = 'b'.repeat(64)
    let answerNewest: () => void = () => {}
    vi.mocked(fake.client.remoteFile).mockImplementation(async (_botId, path, hash, width) => {
      const copy = { path: `/home/me/.mousse/bots/remote-files/${width ? 'thumb-' : ''}${hash?.slice(0, 1)}-${path.split('/').pop()}`, name: 'panel.png', size: 4 }
      if (!width && hash === newest) await new Promise<void>((resolve) => { answerNewest = resolve })
      return copy
    })
    await open(maker(), [message(1, { text: panelText, pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: 'a'.repeat(64) } } })])
    await settle()
    // A newer message sends the file written again at the same place; its copy is still coming.
    await act(async () => fake.emit.message(BOT, message(2, { text: 'Updated.', attachments: [{ name: 'panel.png', path: 'mocks/panel.png' }], pictures: { 'mocks/panel.png': { width: 1600, height: 400, hash: newest } } })))
    await settle()
    // The older message's picture opened meanwhile reads its own bytes.
    await click(host.querySelector<HTMLElement>('button[aria-label="Open picture: System instructions"]'))
    await settle()
    expect(vi.mocked(fake.client.remoteFile).mock.calls.some(([, ref, hash, width]) => ref === 'mocks/panel.png' && hash === 'a'.repeat(64) && width === undefined)).toBe(true)
    await act(async () => answerNewest())
    await settle()
    const { knownRemoteCopy } = await import('../../src/renderer/stores/remoteBotFiles')
    expect(knownRemoteCopy(BOT, 'mocks/panel.png')).toBe('/home/me/.mousse/bots/remote-files/b-panel.png')
  })

  it('reads a picture far down a long chat only once the chat is scrolled near it', async () => {
    const observed: Array<{ element: Element; callback: IntersectionObserverCallback }> = []
    class NearObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(element: Element) { observed.push({ element, callback: this.callback }) }
      disconnect() {}
      unobserve() {}
      takeRecords() { return [] }
    }
    vi.stubGlobal('IntersectionObserver', NearObserver)
    try {
      await open(maker(), [message(1, { text: `![Old](${FOLDER}\\old.png)` }), message(2, { text: `![New](${FOLDER}\\new.png)` })])
      await settle()
      const asked = () => vi.mocked(fake.client.remoteFile).mock.calls.map(([, path]) => path)
      expect(asked()).toEqual([])
      const near = (name: string) => {
        const entry = observed.find(({ element }) => element.querySelector(`[aria-label="${name} (loading)"]`))!
        entry.callback([{ isIntersecting: true, target: entry.element } as IntersectionObserverEntry], {} as IntersectionObserver)
      }
      await act(async () => near('New'))
      await settle()
      expect(asked()).toEqual(['new.png'])
      await act(async () => near('Old'))
      await settle()
      expect(asked()).toEqual(['new.png', 'old.png'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows one its reply shows outside its files folder (a worktree’s screenshot), read from that computer through the message, never from that path here', async () => {
    // As a bot on Windows writes it: a drive path with forward slashes.
    const shot = 'C:/Users/them/.mousse-wt/4bd6c2ca/thread-ef5a55/.mousse-dev/qa/shots/guided.png'
    await open(maker(), reply(shot))
    await settle()
    expect(fake.calls.filter(([name]) => name === 'remoteFile')).toEqual([['remoteFile', BOT, shownFileRef('m1', shot), undefined, 420]])
    expect(readAsset.mock.calls).toEqual([['guided.png', undefined, null, '/home/me/.mousse/bots/remote-files']])
    expect(picture()?.getAttribute('alt')).toBe('System instructions')
    expect(blocked('Not in the bot’s folder')).toBeNull()
  })

  it('says one the owner’s words name outside the bot’s files folder is not in it, and asks that computer for nothing', async () => {
    const desktop = 'C:\\Users\\them\\Desktop\\panel.png'
    const otherBot = 'C:\\Users\\them\\.mousse\\profiles\\p1\\bots\\files\\bot-other\\panel.png'
    await open(maker(), [message(1, { author: 'owner', text: `The mocks:\n\n![System instructions](${desktop})\n![System instructions](${otherBot})` })])
    await settle()
    expect(host.querySelectorAll('[aria-label="System instructions (can\'t be shown: Not in the bot’s folder)"]')).toHaveLength(2)
    expect(fake.calls.some(([name]) => name === 'remoteFile')).toBe(false)
    expect(readAsset).not.toHaveBeenCalled()
  })
})

describe('a bot this computer can no longer reach', () => {
  it('leaves with its copy here, and its open chat closes', async () => {
    await open(remote(), [message(1, { text: 'Three new invoices.' })])
    await act(async () => useBotsStore.getState().setDraft('n_laptop:b_inbox', 'half written'))
    fake.bots = [local]
    await act(async () => useBotsStore.getState().refresh())
    await settle()
    const state = useBotsStore.getState()
    expect(state.bots.map((bot) => bot.id)).toEqual(['b_desk'])
    expect(state.chats['n_laptop:b_inbox']).toBeUndefined()
    expect(state.drafts['n_laptop:b_inbox']).toBeUndefined()
    expect(useChatsStore.getState().activeBotId).toBeNull()
    expect(host.textContent).not.toContain('Three new invoices.')
  })

  it('forgets the copies of its pictures this window kept', async () => {
    const { remoteFilesKeptFor } = await import('../../src/renderer/stores/remoteBotFiles')
    await open(remote(), [message(1, { text: 'The chart.', attachments: [{ name: 'chart.png', path: 'images/chart.png' }] })])
    await settle()
    expect(remoteFilesKeptFor('n_laptop:b_inbox')).toBeGreaterThan(0)
    fake.bots = [local]
    await act(async () => useBotsStore.getState().refresh())
    await settle()
    expect(remoteFilesKeptFor('n_laptop:b_inbox')).toBe(0)
  })
})
