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
  it("a card of another provider entry reads that entry's own state, never the work's", async () => {
    const second: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { ...unavailable, provider: 'Claude Code' }
    // The work's entry starts; the second entry (a subagent's) has no state in the view yet: the card stands as posted.
    fake.sandboxes.inbox = { ...started, entries: { claude: started.policy } }
    fake.bots = [inbox]
    fake.chats.inbox = [{ seq: 1, id: 'bm_sandbox_2', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(second, 'Ubuntu box', 'claude:second')] }]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    expect(lines().at(-1)).toBe("This bot's work is waiting. Mousse checks again on the next turn.")
    expect(button('Turn off this limit', card()!)).toBeDefined()
  })

  it("with the sandbox off, a card of another provider entry settles too, though the view has no state of that entry", async () => {
    const second: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { ...unavailable, provider: 'Claude Code' }
    fake.sandboxes.inbox = { ...started, setting: { ...started.setting, sandbox: 'off' }, policy: { kind: 'open', revision: 4 }, entries: { claude: { kind: 'open', revision: 4 } } }
    fake.bots = [inbox]
    fake.chats.inbox = [{ seq: 1, id: 'bm_sandbox_2', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(second, 'Ubuntu box', 'claude:second')] }]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    expect(lines().at(-1)).toBe('The sandbox is off now. Commands run like your own threads.')
    expect(button('Turn off this limit', card()!)).toBeUndefined()
  })

  it("Repair on a card of another provider entry asks for that entry's packages", async () => {
    const second: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { ...unavailable, provider: 'Claude Code' }
    // The work's entry starts; the second entry (a subagent's) misses socat.
    fake.sandboxes.inbox = { ...started, entries: { claude: started.policy, 'claude:second': second } }
    fake.installCommand = COMMAND
    fake.bots = [inbox]
    fake.chats.inbox = [{ seq: 1, id: 'bm_sandbox_2', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(second, 'Ubuntu box', 'claude:second')] }]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    await click(button('Repair', card()!))
    expect(fake.calls).toContainEqual(['sandboxInstall', 'inbox', 'claude:second'])
    expect(created).toEqual([{ botId: 'inbox' }])
  })

  it("Install is decided per card: a stale card whose launcher has nothing to install checks again instead, and another card still installs", async () => {
    const old: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { ...unavailable, provider: 'Claude Code' }
    const second: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { ...unavailable, provider: 'Claude Code' }
    // The old card's launcher has no state in the view (stands as posted); the second entry still misses socat.
    fake.sandboxes.inbox = { ...started, entries: { claude: started.policy, 'claude:second': second } }
    fake.bots = [inbox]
    fake.chats.inbox = [
      { seq: 1, id: 'bm_sandbox_1', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(old, 'Ubuntu box', 'claude:old')] },
      { seq: 2, id: 'bm_sandbox_2', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(second, 'Ubuntu box', 'claude:second')] }
    ]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    const cards = () => [...host.querySelectorAll<HTMLElement>('[data-testid="bot-sandbox-card"]')]
    // The old card's launcher was repaired already: its computer has nothing to install.
    fake.installCommand = undefined
    await click(button('Repair', cards()[0]!))
    expect(fake.calls).toContainEqual(['sandboxInstall', 'inbox', 'claude:old'])
    // Its Repair now starts the sandbox again instead of installing.
    await click(button('Repair', cards()[0]!))
    expect(fake.calls.filter(([name, , entry]) => name === 'sandboxInstall' && entry === 'claude:old')).toHaveLength(1)
    expect(fake.calls).toContainEqual(['sandbox', 'inbox', true])
    // The second card still installs.
    await click(button('Repair', cards()[1]!))
    expect(fake.calls).toContainEqual(['sandboxInstall', 'inbox', 'claude:second'])
  })

  it("a new card for a launcher whose package went missing again installs, though an older card of it had nothing to install", async () => {
    const second: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { ...unavailable, provider: 'Claude Code' }
    // The older card's launcher has no state in the view (it stands as posted).
    fake.sandboxes.inbox = { ...started, entries: { claude: started.policy } }
    fake.bots = [inbox]
    fake.chats.inbox = [{ seq: 1, id: 'bm_sandbox_1', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(second, 'Ubuntu box', 'claude:second')] }]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    const cards = () => [...host.querySelectorAll<HTMLElement>('[data-testid="bot-sandbox-card"]')]
    // Repaired already: nothing to install, and that card's Repair checks again from then on.
    fake.installCommand = undefined
    await click(button('Repair', cards()[0]!))
    await click(button('Repair', cards()[0]!))
    expect(fake.calls.filter(([name]) => name === 'sandboxInstall')).toHaveLength(1)
    // Its package goes missing again and a new card for the same launcher is posted: it offers Install.
    fake.sandboxes.inbox = { ...started, entries: { claude: started.policy, 'claude:second': second } }
    fake.chats.inbox = [...fake.chats.inbox, { seq: 2, id: 'bm_sandbox_2', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [botSandboxCard(second, 'Ubuntu box', 'claude:second')] }]
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await act(async () => useBotSandbox.getState().load('inbox'))
    await settle()
    expect(cards()).toHaveLength(2)
    fake.installCommand = 'sudo apt-get install -y socat'
    await click(button('Repair', cards()[1]!))
    expect(fake.calls.filter(([name]) => name === 'sandboxInstall')).toHaveLength(2)
  })

  it("a card of Mousse's runner keeps its buttons while the runner can't start, though the work's provider can", async () => {
    const runner: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { kind: 'unavailable', revision: 3, reason: 'unsupported_os', provider: 'Mousse', os: 'Windows', repair: 'none' }
    fake.sandboxes.inbox = { ...started, runner }
    await open(inbox, runner)
    expect(lines()).toEqual([
      'Command sandbox unavailable on Ubuntu box',
      'Mousse has no command sandbox on Windows.',
      "This bot's work is waiting. Mousse checks again on the next turn."
    ])
    expect(button('Turn off this limit', card()!)).toBeDefined()
  })

  it('says why, that the work waits, and what the sandbox printed; Turn off turns it off and the card says what holds now', async () => {
    fake.sandboxes.inbox = waiting
    await open()
    expect(lines()).toEqual([
      'Command sandbox unavailable on Ubuntu box',
      'Claude Code needs socat to start sandboxed commands.',
      "This bot's work is waiting. Mousse checks again on the next turn."
    ])
    expect(card()!.querySelector('details .bot-sandbox-detail-text')?.textContent).toBe('bwrap: setting up uid map: Permission denied')
    expect(button('Repair', card()!)).toBeTruthy()
    await click(button('Turn off this limit', card()!))
    expect(fake.calls.filter(([name]) => name === 'setSandbox')).toEqual([['setSandbox', 'inbox', { sandbox: 'off' }]])
    expect(lines().at(-1)).toBe('The sandbox is off now. Commands run like your own threads.')
    expect(button('Turn off this limit', card()!)).toBeUndefined()
  })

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

  it('a card whose kept command is gone (it ran, or Mousse restarted) offers neither', async () => {
    const runner: Extract<BotSandboxView['policy'], { kind: 'unavailable' }> = { kind: 'unavailable', revision: 3, reason: 'unsupported_os', provider: 'Mousse', os: 'Windows', repair: 'none' }
    fake.sandboxes.inbox = { ...started, runner }
    fake.bots = [inbox]
    fake.chats.inbox = [{ seq: 1, id: 'bm_sandbox_1', at: AT, author: 'bot', kind: 'notice', text: '', chips: [], cards: [{ ...botSandboxCard(runner, 'Ubuntu box', 'mousse'), launch: { id: 'rem_gone', revision: 3, command: 'npm run build' } }] }]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot('inbox'))
    await settle()
    expect(button('Turn off this limit', card()!)).toBeDefined()
    expect(button('Allow once', card()!)).toBeUndefined()
    expect(button('Keep allowing', card()!)).toBeUndefined()
  })

  it("offers Turn off alone where no package fixes it", async () => {
    const wsl1 = { ...unavailable, reason: 'wsl1' as const, missing: undefined, detail: undefined, repair: 'none' as const }
    fake.sandboxes.inbox = { ...waiting, policy: wsl1 }
    await open(inbox, wsl1)
    expect(lines()[1]).toBe('This computer uses WSL 1. The sandbox needs WSL 2.')
    expect(card()!.querySelector('details')).toBeNull()
    expect(button('Turn off this limit', card()!)).toBeTruthy()
    expect(button('Repair', card()!)).toBeUndefined()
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

  it('closing the install terminal before it ends checks again too', async () => {
    fake.sandboxes.inbox = waiting
    fake.installCommand = COMMAND
    await open()
    await click(button('Repair', card()!))
    expect(created).toEqual([{ botId: 'inbox' }])
    expect(tabs()).toEqual(['Terminal'])
    await click(button('Close Terminal'))
    expect(fake.calls.filter(([name]) => name === 'sandbox').at(-1)).toEqual(['sandbox', 'inbox', true])
    // Still missing: the card offers it again.
    expect(button('Repair', card()!)!.disabled).toBe(false)
  })
})
