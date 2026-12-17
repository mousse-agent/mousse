// @vitest-environment jsdom
/**
 * The card Mousse posts in a bot's chat when its command sandbox can't start (docs/plans/bot-sandbox-setting.md): why,
 * that the work waits, what the sandbox printed, Turn off this limit, and Repair, which opens
 * the owner's terminal on the bot's computer with the command typed but not run, and checks again when it ends.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AT, fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'
import { botSandboxCard, type BotSandboxView } from '../../src/shared/bots/personal/sandbox'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
// xterm draws on a canvas jsdom lacks: a bot's terminal here keeps what it was given to show.
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    rows = 24
    options = {}
    loadAddon(addon: { activate?: (terminal: unknown) => void }) { addon.activate?.(this) }
    open(parent: HTMLElement) { parent.appendChild(document.createElement('div')).className = 'xterm' }
    onData() { return { dispose() {} } }
    focus() {}
    refresh() {}
    reset() {}
    write() {}
    dispose() {}
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { activate() {} dispose() {} fit() {} proposeDimensions() { return { cols: 80, rows: 24 } } } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatDialogsHost, ChatWorkspace: ChatPane } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
// The chat, its dialogs, and the app panel's slot a bot's tabs draw into (as `MainViewPanel` mounts it).
const ChatWorkspace = () => createElement(Fragment, null, createElement(ChatPane), createElement(ChatDialogsHost), createElement(BotPanelSlot))
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { useBotTerminals } = await import('../../src/renderer/stores/botTerminalsStore')
const { useBotSandbox } = await import('../../src/renderer/stores/botSandboxStore')
const { clearBotLiveReplies } = await import('../../src/renderer/stores/botLiveReplies')
const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')

type Ref = { botId: string; node?: string }
const COMMAND = 'sudo apt-get install -y socat'
const MAC = 'n_ubuntu'

let root: Root
let host: HTMLElement
let fake: FakeBots
let created: Ref[]
let written: Array<{ ref: Ref; ptyId: string; text: string }>
let output: ((payload: { ptyId: string; data: string }) => void) | undefined
let exited: ((payload: { ptyId: string }) => void) | undefined
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const inbox = summary('inbox', { name: 'Inbox helper' })
const unavailable: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = {
  kind: 'unavailable', revision: 3, reason: 'missing_packages', provider: 'Claude Code', missing: ['socat'], repair: 'install', detail: 'bwrap: setting up uid map: Permission denied'
}
const waiting: BotSandboxView = { setting: { sandbox: 'on', network: { kind: 'blocked' }, revision: 3 }, computer: 'Ubuntu box', provider: 'Claude Code', policy: unavailable }
const started: BotSandboxView = { ...waiting, policy: { kind: 'held', revision: 3, network: { kind: 'blocked' } } }

const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await settle() }
const card = () => host.querySelector<HTMLElement>('[data-testid="bot-sandbox-card"]')
const lines = () => [...card()!.querySelectorAll('p')].map((element) => element.textContent)
const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('aside.bot-side .main-view-tab-select')].map((element) => element.textContent)

/** The bot's chat with the card Mousse posted for `policy` on `computer`. */
async function open(bot = inbox, policy = unavailable) {
  fake.bots = [bot]
  fake.chats[bot.id] = [{ seq: 1, id: 'bm_sandbox_1', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(policy, 'Ubuntu box')] }]
  await act(async () => useChatsStore.getState().activate('p1'))
  if (bot.lives) useBotsStore.setState({ bots: [bot] })
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(bot.id))
  await settle()
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  fake = fakeBots()
  created = []
  written = []
  let next = 0
  installPreload(fake, {
    pty: {
      onData: (cb: typeof output) => { output = cb; return () => { output = undefined } },
      onExit: (cb: typeof exited) => { exited = cb; return () => { exited = undefined } },
      bot: {
        create: vi.fn(async (ref: Ref) => { created.push(ref); return { ptyId: `pty-${++next}`, folder: '/home/me/bots/files/inbox' } }),
        write: vi.fn(async (ref: Ref, ptyId: string, text: string) => { written.push({ ref, ptyId, text }) }),
        kill: vi.fn(async () => undefined),
        resize: vi.fn(async () => undefined)
      }
    }
  })
  setBotsClient(fake.client)
  // The bot's other computer, online.
  useComputersStore.setState({
    loaded: true,
    routed: true,
    devices: [{ node: MAC, name: 'Ubuntu box', kind: 'computer', self: false, revoked: false, caps: [], keyEpoch: 1, expiresAt: 0, state: 'open' } as never],
    byNode: { [MAC]: { node: MAC, name: 'Ubuntu box', online: true } as never }
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  for (const id of Object.keys(useBotTerminals.getState().terminals)) useBotTerminals.getState().close(id)
  vi.restoreAllMocks()
  setBotsClient(null)
  clearBotLiveReplies()
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useBotSandbox.setState(useBotSandbox.getInitialState(), true)
  useComputersStore.setState(NO_COMPUTERS)
})

describe("the chat's sandbox card", () => {
  it("a card that keeps a background command offers Allow once and Keep allowing while the bot's computer keeps it, and lets it through under the card's revision", async () => {
    const runner: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { kind: 'unavailable', revision: 3, reason: 'unsupported_os', provider: 'Mousse', os: 'Windows', repair: 'none' }
    fake.sandboxes.inbox = { ...started, runner, launches: ['rem_kept'] }
    fake.bots = [inbox]
    fake.chats.inbox = [{ seq: 1, id: 'bm_sandbox_1', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [{ ...botSandboxCard(runner, 'Ubuntu box', 'mousse'), launch: { id: 'rem_kept', revision: 3, command: 'npm run build' } }] }]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    expect(button('Allow once', card()!)?.title).toBe('Runs it once outside the sandbox: npm run build')
    // Keep allowing keeps only what the card states, for background commands: it never turns the sandbox off.
    expect(button('Keep allowing', card()!)?.title).toMatch(/^Background commands run outside the sandbox while it can't start here/)
    expect(button('Keep allowing', card()!)?.title).not.toMatch(/turns? off/i)
    await click(button('Allow once', card()!))
    expect(fake.calls.filter(([name]) => name === 'sandboxLaunch')).toEqual([['sandboxLaunch', 'inbox', 'rem_kept', 'allow_once', 3]])
    // No longer kept: the buttons go; what any card of the runner offers stays.
    expect(button('Allow once', card()!)).toBeUndefined()
    expect(button('Turn off this limit', card()!)).toBeDefined()
  })

  it("Repair opens a terminal on the bot's computer with the command typed but not run, and checks again when it ends", async () => {
    const there = summary('n_ubuntu:inbox', { name: 'Inbox helper', lives: { node: MAC, name: 'Ubuntu box', level: 'full' } })
    fake.sandboxes[there.id] = waiting
    fake.installCommand = COMMAND
    await open(there)
    await click(button('Repair', card()!))
    expect(fake.calls).toContainEqual(['sandboxInstall', there.id])
    expect(created).toEqual([{ botId: there.id, node: MAC }])
    // Its tab comes to the front of the side panel.
    expect(tabs()).toEqual(['Terminal · Ubuntu box'])
    expect(button('Repair', card()!)!.disabled).toBe(true)
    // Typed once the shell shows its prompt, without Enter: the owner runs it and signs in to sudo there.
    expect(written).toEqual([])
    await act(async () => output?.({ ptyId: 'pty-1', data: 'me@ubuntu:~$ ' }))
    await act(async () => output?.({ ptyId: 'pty-1', data: 'more' }))
    expect(written).toEqual([{ ref: { botId: there.id, node: MAC }, ptyId: 'pty-1', text: COMMAND }])
    expect(fake.calls.filter(([name]) => name === 'sandbox')).toEqual([['sandbox', there.id]])

    // The install ran and the shell ended: the sandbox is checked again, and the card says it starts now.
    fake.sandboxes[there.id] = started
    await act(async () => exited?.({ ptyId: 'pty-1' }))
    await settle()
    expect(fake.calls.filter(([name]) => name === 'sandbox').at(-1)).toEqual(['sandbox', there.id, true])
    expect(lines().at(-1)).toBe('The sandbox starts now.')
    expect(button('Repair', card()!)).toBeUndefined()
  })
})
