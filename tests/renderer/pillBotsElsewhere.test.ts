// @vitest-environment jsdom
/**
 * The pill with a bot of another of the owner's computers: listing it (also while those computers can't be listed),
 * choosing it, and Quick chat with it, which talks in the bot's own chat. The pill is mounted with its daemon wiring
 * (`startPill`) and the real bots store; the bots service is `fakeBots`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forwardPillEvent } from '../../src/main/pill/pillEvents'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { botIdToStore, currentPillBot, pillBotsOf, readPillBots } from '../../src/renderer/pill/pillBots'
import { resetPillStore, usePillStore } from '../../src/renderer/pill/pillStore'
import { resetQuickChat, startQuickChatVoice } from '../../src/renderer/pill/quickChatStore'
import { startPill } from '../../src/renderer/pill/startPill'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { clearBotLiveReplies } from '../../src/renderer/stores/botLiveReplies'
import { setBotsClient, useBotsStore } from '../../src/renderer/stores/botsStore'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { PillAction, PillContentBounds, PillSizeRequest } from '../../src/shared/pill'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { fakeBots, message as botRow, summary } from './fakeBotsClient'
import { mainFrame, pillFrameApi } from './pillFrameMock'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const FAR = `${NODE}:b-far`
const MOUSSE = summary('b-mousse', { name: 'Voice bot', builtIn: 'mousse' })
const SCOUT = summary(FAR, { name: 'Scout', lives: { node: NODE, name: 'Studio Mac' } })
const THEIR_MOUSSE = summary(`${NODE}:b-mousse`, { name: 'Voice bot', builtIn: 'mousse', lives: { node: NODE, name: 'Studio Mac' } })

describe('the bots the pill can be', () => {
  const client = (remoteList: () => Promise<unknown>) => ({ list: async () => [MOUSSE], remoteList: remoteList as never })
  const ids = (bots: BotSummary[]) => bots.map((bot) => bot.id)

  it('lists this computer’s bots and those of the other computers', async () => {
    const list = await readPillBots(client(async () => ({ bots: [SCOUT] })), [])
    expect(ids(list.bots)).toEqual(['b-mousse', FAR])
    expect(list.elsewhereUnread).toBe(false)
  })

  it.each([
    ['are not connected', async () => ({ bots: [], unavailable: true })],
    ['can’t be asked', async () => { throw new Error('service_timeout') }]
  ])('keeps the ones listed before, offline, when the other computers %s', async (_case, remoteList) => {
    const list = await readPillBots(client(remoteList), [MOUSSE, SCOUT])
    expect(list.elsewhereUnread).toBe(true)
    expect(list.bots.find((bot) => bot.id === FAR)?.lives).toEqual({ node: NODE, name: 'Studio Mac', offline: true })
  })

  it('drops a bot the other computers no longer give this one', async () => {
    const list = await readPillBots(client(async () => ({ bots: [] })), [MOUSSE, SCOUT])
    expect(ids(list.bots)).toEqual(['b-mousse'])
    expect(currentPillBot(pillBotsOf(list.bots), FAR, list.elsewhereUnread)?.id).toBe('b-mousse')
  })

  it('answers with no other bot while the chosen one can’t be listed', () => {
    expect(currentPillBot(pillBotsOf([MOUSSE]), FAR, true)).toBeNull()
    // A bot of this computer that is gone falls back as before.
    expect(currentPillBot(pillBotsOf([MOUSSE]), 'b-gone', true)?.id).toBe('b-mousse')
  })

  it('keeps another computer’s Voice bot apart from this one’s, the default', () => {
    const [theirs, mine] = pillBotsOf([THEIR_MOUSSE, MOUSSE])
    expect(botIdToStore(theirs!)).toBe(THEIR_MOUSSE.id)
    expect(botIdToStore(mine!)).toBeNull()
    expect(currentPillBot([theirs!, mine!], null)?.id).toBe('b-mousse')
  })

  it('gets what the followed bot of another computer writes, and no other bot’s', () => {
    const send = vi.fn()
    const presentation = { getActiveThreadId: () => null } as never
    const reply = (botId: string) => ({ type: 'bots.reply', data: { botId, messageId: 'a1', role: 'assistant', added: true } }) as never
    forwardPillEvent(reply(`${NODE}:b-other`), presentation, send, { botId: FAR })
    forwardPillEvent(reply(FAR), presentation, send)
    expect(send).not.toHaveBeenCalled()
    forwardPillEvent(reply(FAR), presentation, send, { botId: FAR })
    expect(send.mock.calls.map(([channel]) => channel)).toEqual(['bots:reply'])
  })
})

function mockBridge(botId: string | null, bots = fakeBots({ bots: [MOUSSE, SCOUT] })) {
  let settings: MousseSettings = { ...getDefaultSettings(), pill: { enabled: true, botId } }
  const settingsListeners: Array<(next: MousseSettings) => void> = []
  const actions = new Set<(action: PillAction) => void>()
  let runs = 0
  const save = vi.mocked(bots.client.send).getMockImplementation()!
  // As the service saves it: each message carries the turn it starts.
  vi.mocked(bots.client.send).mockImplementation(async (...args) => {
    const saved = Object.assign(await save(...args), { activationId: `run-${++runs}` })
    bots.chats[args[0]] = (bots.chats[args[0]] ?? []).map((row) => (row.id === saved.id ? saved : row))
    return saved
  })
  setBotsClient(bots.client)
  const pill = {
    resize: vi.fn(async (size: PillSizeRequest): Promise<PillContentBounds> => mainFrame(size)),
    ...pillFrameApi(),
    focusForTyping: vi.fn(async (typing: boolean) => typing),
    setCurrentThread: vi.fn(async () => undefined),
    followBot: vi.fn(async () => undefined),
    openBot: vi.fn(async () => undefined),
    openThread: vi.fn(async () => undefined),
    openMousse: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    quit: vi.fn(async () => undefined),
    onAction: (cb: (action: PillAction) => void) => {
      actions.add(cb)
      return () => actions.delete(cb)
    }
  }
  const threads = { create: vi.fn(async () => ({ id: 't1' })) }
  const none = () => () => undefined
  const set = vi.fn(async (partial: { pill?: { botId?: string | null } }) => {
    settings = { ...settings, pill: { ...settings.pill, ...partial.pill } }
    return settings
  })
  ;(window as { mousse?: unknown }).mousse = {
    platform: 'win32',
    pill,
    threads,
    orchestrator: {
      sendToThread: vi.fn(),
      abort: vi.fn(async () => true),
      onThreadMessages: none,
      onThreadMessage: none,
      onThreadMessageUpdated: none,
      onTurnState: none,
      onQuestionsPending: none,
      onQuestionsCleared: none,
      onOpenQuestionsChanged: none
    },
    profiles: { status: async () => ({ binding: { profileId: 'p1', epoch: 1 } }) },
    settings: {
      get: async () => settings,
      set,
      onChanged: (cb: (next: MousseSettings) => void) => {
        settingsListeners.push(cb)
        return () => undefined
      }
    },
    personalBots: bots.events
  }
  return {
    bots,
    pill,
    threads,
    set,
    action: (name: PillAction) => act(async () => { actions.forEach((cb) => cb(name)) }),
    pick: (next: string | null) => act(async () => {
      settings = { ...settings, pill: { ...settings.pill, botId: next } }
      settingsListeners.forEach((cb) => cb(settings))
    })
  }
}

let host: HTMLDivElement
let root: Root
let stop: () => void
let bridge: ReturnType<typeof mockBridge>

const settle = () => act(async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
})

async function mount(botId: string | null = FAR, bots?: ReturnType<typeof fakeBots>) {
  bridge = mockBridge(botId, bots)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    stop = startPill(bridge.bots.client)
    root.render(createElement(PillApp))
  })
  await settle()
}

const field = () => host.querySelector<HTMLTextAreaElement>('.pill-composer-field')
const toast = () => host.querySelector<HTMLElement>('.pill-toast')
const reply = () => toast()?.querySelector('.pill-toast-reply')?.textContent
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
const type = async (text: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(field()!, text)
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const send = async (text: string) => {
  await type(text)
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  await settle()
}
const openQuickChat = async () => {
  await bridge.action('quick-chat')
  await settle()
}
const sends = () => vi.mocked(bridge.bots.client.send).mock.calls.map(([botId, text]) => [botId, text])
const focusCalls = () => bridge.bots.calls.filter(([name]) => name === 'focus').map(([, botId, focused]) => [botId, focused])

/** The far bot's chat turn starts or ends, as its computer lists it. */
const turn = async (activationId: string | null) => {
  const { bots } = bridge
  bots.bots = bots.bots.map((bot) => (bot.id === FAR ? { ...bot, state: activationId ? 'working' : 'idle', chat: activationId ? { activationId } : undefined } as BotSummary : bot))
  const asked = (bots.chats[FAR] ?? []).filter((row) => row.author === 'owner').at(-1)
  if (activationId && asked) await act(async () => { bots.emit.activity(FAR, null, activationId, undefined, asked.id) })
  await act(async () => { bots.emit.remote() })
  await settle()
}
const writes = async (text: string) => {
  await act(async () => { bridge.bots.emit.reply({ botId: FAR, messageId: 'a1', role: 'assistant', text, added: true }) })
  await vi.waitFor(() => expect(reply()).toBe(text))
}
const posts = async (text: string) => {
  const { bots } = bridge
  const asked = bots.chats[FAR]!.find((row) => row.author === 'owner')!
  const row = botRow(5000, { activationId: 'run-1', text, streamedAs: 'a1', replyTo: { id: asked.id, author: 'owner', text: asked.text } })
  bots.chats[FAR] = [...bots.chats[FAR]!, row]
  await act(async () => { bots.emit.message(FAR, row) })
  await settle()
}

describe('the pill with a bot of another computer', () => {
  beforeEach(() => {
    resetPillStore()
    resetQuickChat()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  })

  afterEach(() => {
    act(() => root.unmount())
    stop()
    resetQuickChat()
    document.body.replaceChildren()
    useAppStore.setState({ profileId: 'default' })
    setBotsClient(null)
    clearBotLiveReplies()
    useBotsStore.setState(useBotsStore.getInitialState(), true)
    vi.restoreAllMocks()
  })

  it('lists it with its computer and saves it when picked', async () => {
    await mount(null)
    await act(async () => { usePillStore.getState().toggleMenu('bots') })
    await settle()
    const rows = [...host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    const row = rows.find((item) => item.querySelector('.thread-filter-option-name')?.textContent === 'Scout')
    expect(row?.querySelector('.pill-bot-computer')?.textContent).toBe('Studio Mac')
    await click(row)
    expect(bridge.set).toHaveBeenLastCalledWith({ pill: { botId: FAR } })
    expect(usePillStore.getState().look.botId).toBe(FAR)
  })

  it('reads the list again for a bot picked elsewhere that it has not listed yet', async () => {
    const bots = fakeBots({ bots: [MOUSSE] })
    await mount(null, bots)
    bots.bots = [MOUSSE, SCOUT]
    await bridge.pick(FAR)
    await settle()
    expect(usePillStore.getState().bots.map((bot) => bot.id)).toContain(FAR)
  })

  it('talks to no other bot while the chosen one can’t be listed, and to it once it can', async () => {
    const bots = fakeBots({ bots: [MOUSSE, SCOUT] })
    const listed = vi.mocked(bots.client.remoteList).getMockImplementation()!
    vi.mocked(bots.client.remoteList).mockImplementation(async () => ({ bots: [], unavailable: true }))
    await mount(FAR, bots)
    await openQuickChat()
    await send('Hello?')
    expect(toast()?.textContent).toContain('not ready yet')
    expect(sends()).toEqual([])
    expect(bridge.threads.create).not.toHaveBeenCalled()

    vi.mocked(bots.client.remoteList).mockImplementation(listed)
    await act(async () => { bots.emit.remote() })
    await settle()
    await send('Hello again')
    await vi.waitFor(() => expect(sends()).toEqual([[FAR, 'Hello again']]))
  })

  it('sends Quick chat to the bot’s own chat and shows the reply as it is written', async () => {
    await mount()
    await openQuickChat()
    await send('What broke?')
    await vi.waitFor(() => expect(sends()).toEqual([[FAR, 'What broke?']]))
    expect(bridge.threads.create).not.toHaveBeenCalled()
    expect(bridge.pill.followBot).toHaveBeenLastCalledWith(expect.objectContaining({ botId: FAR }))
    expect(focusCalls()).toEqual([[FAR, true]])

    await turn('run-1')
    await writes('The build.')
    expect(button('Stop')).toBeTruthy()
    await posts('The build.')
    await turn(null)
    await vi.waitFor(() => expect(button('Stop')).toBeUndefined())
    expect(reply()).toBe('The build.')

    await click(button('Open in Mousse'))
    expect(bridge.pill.openBot).toHaveBeenCalledWith(FAR)
    // Closed, the pill lets the chat go.
    expect(focusCalls()).toEqual([[FAR, true], [FAR, false]])
    expect(bridge.pill.followBot).toHaveBeenLastCalledWith(null)
  })

  it('keeps saying the bot asks something after the turn that asked ends, and after Quick chat closes', async () => {
    await mount()
    await openQuickChat()
    await send('Ship it?')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    await turn('run-1')
    const { bots } = bridge
    const asked = bots.chats[FAR]!.find((row) => row.author === 'owner')!
    const card = botRow(5001, { activationId: 'run-1', text: 'Which branch?', replyTo: { id: asked.id, author: 'owner', text: asked.text }, question: { questionId: 'q1', status: 'open', prompt: 'Which branch?' } as never })
    bots.chats[FAR] = [...bots.chats[FAR]!, card]
    await act(async () => { bots.emit.message(FAR, card) })
    await settle()
    await turn(null)
    await vi.waitFor(() => expect(toast()?.textContent).toContain('It asks you something.'))
    await click(button('End Quick chat'))
    expect(toast()?.textContent).toContain('It asks you something.')
    expect(usePillStore.getState().signs.waiting).toBe(true)
    // Still followed: nothing was let go.
    expect(focusCalls()).toEqual([[FAR, true]])
  })

  it('says the bot waits for an answer when a question that already stood holds the message', async () => {
    const bots = fakeBots({ bots: [MOUSSE, SCOUT] })
    bots.chats[FAR] = [botRow(1, { text: 'Which branch?', question: { questionId: 'q0', status: 'open', prompt: 'Which branch?' } as never })]
    await mount(FAR, bots)
    const save = vi.mocked(bots.client.send).getMockImplementation()!
    vi.mocked(bots.client.send).mockImplementation(async (...args) => {
      const held = Object.assign(await save(...args), { waitsForAnswer: true as const })
      bots.chats[FAR] = bots.chats[FAR]!.map((row) => (row.id === held.id ? held : row))
      return held
    })
    await openQuickChat()
    await send('Also the docs')
    await vi.waitFor(() => expect(toast()?.textContent).toContain('It asks you something.'))
  })

  it('answers with no other bot while a newly picked one is still being read', async () => {
    const bots = fakeBots({ bots: [MOUSSE] })
    await mount(null, bots)
    const listed = vi.mocked(bots.client.remoteList).getMockImplementation()!
    let answer!: () => void
    const held = new Promise<void>((resolve) => { answer = resolve })
    vi.mocked(bots.client.remoteList).mockImplementation(async () => { await held; return listed() })
    bots.bots = [MOUSSE, SCOUT]
    await bridge.pick(FAR)
    await openQuickChat()
    await send('For Scout')
    expect(toast()?.textContent).toContain('not ready yet')
    expect(bridge.threads.create).not.toHaveBeenCalled()

    await act(async () => { answer() })
    await settle()
    await send('For Scout')
    await vi.waitFor(() => expect(sends()).toEqual([[FAR, 'For Scout']]))
  })

  it('keeps what is typed while the bot’s computer is offline', async () => {
    await mount(FAR, fakeBots({ bots: [MOUSSE, { ...SCOUT, lives: { ...SCOUT.lives!, offline: true } }] }))
    await openQuickChat()
    await send('Are you there?')
    expect(toast()?.textContent).toContain('Studio Mac is offline.')
    expect(field()!.value).toBe('Are you there?')
    expect(sends()).toEqual([])
    expect(bridge.threads.create).not.toHaveBeenCalled()
  })

  it('says why when the bot’s computer refuses the message, and sends the next one', async () => {
    await mount()
    vi.mocked(bridge.bots.client.send).mockRejectedValueOnce(Object.assign(new Error('Needs Full on Studio Mac.'), { code: 'computer_forbidden' }))
    await openQuickChat()
    await send('First')
    await vi.waitFor(() => expect(toast()?.textContent).toContain('Needs Full on Studio Mac.'))
    await send('Second')
    await vi.waitFor(() => expect(sends().at(-1)).toEqual([FAR, 'Second']))
  })

  it('ends the Quick chat and lets the chat go when this computer loses the bot', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    bridge.bots.bots = [MOUSSE]
    await act(async () => { bridge.bots.emit.remote() })
    await settle()
    expect(field()).toBeNull()
    expect(usePillStore.getState().bots.map((bot) => bot.id)).toEqual(['b-mousse'])
    // Its chat is let go, so the bead does not stay busy waiting for a reply that can't come.
    expect(focusCalls()).toEqual([[FAR, true], [FAR, false]])
    expect(bridge.pill.followBot).toHaveBeenLastCalledWith(null)
    expect(usePillStore.getState().signs.working).toBe(false)
  })

  it('sends nothing to an earlier local chat once the pill’s bot is one that can’t be listed', async () => {
    const bots = fakeBots({ bots: [MOUSSE] })
    vi.mocked(bots.client.remoteList).mockImplementation(async () => ({ bots: [], unavailable: true }))
    await mount(null, bots)
    const orchestrator = (window.mousse as unknown as { orchestrator: { sendToThread: ReturnType<typeof vi.fn> } }).orchestrator
    orchestrator.sendToThread.mockResolvedValue({ message: '', actions: [], requestAcknowledged: true })
    await openQuickChat()
    await send('For Voice bot')
    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)

    await bridge.pick(FAR)
    await settle()
    await openQuickChat()
    await send('For Scout')
    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)
    expect(toast()?.textContent).toContain('not ready yet')
    expect(field()!.value).toBe('For Scout')
    expect(sends()).toEqual([])
  })

  /** The bot's chat does not open until the returned function is called. */
  const holdOpening = () => {
    const profiles = (window.mousse as unknown as { profiles: { status: () => Promise<unknown> } }).profiles
    const real = profiles.status
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    profiles.status = async () => { await held; return real() }
    return async () => {
      await act(async () => { release() })
      await settle()
    }
  }

  it('sends nothing when stopped while the bot’s chat still opens, and gives the words back', async () => {
    await mount()
    const opened = holdOpening()
    await openQuickChat()
    await send('Never mind')
    await click(button('Stop'))
    expect(field()!.value).toBe('Never mind')
    await opened()
    expect(sends()).toEqual([])
    expect(bridge.pill.followBot).not.toHaveBeenCalled()
  })

  it('does not take the follow from a voice chat that began while its chat still opened', async () => {
    await mount()
    const opened = holdOpening()
    await openQuickChat()
    await send('Too slow')
    await act(async () => { startQuickChatVoice('b-mousse') })
    await opened()
    expect(bridge.pill.followBot).not.toHaveBeenCalled()
    expect(sends()).toEqual([])
  })

  it('keeps waiting for a reply that is slow to start, also with Quick chat closed', async () => {
    await mount()
    await openQuickChat()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await send('Take your time')
      await act(async () => { await vi.dynamicImportSettled() })
      await settle()
      expect(sends()).toHaveLength(1)
      await click(button('End Quick chat'))
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(usePillStore.getState().signs.working).toBe(true)
      expect(focusCalls()).toEqual([[FAR, true]])
    } finally {
      vi.useRealTimers()
    }
    await turn('run-1')
    await act(async () => { bridge.bots.emit.reply({ botId: FAR, messageId: 'a1', role: 'assistant', text: 'Done now.', added: true }) })
    await posts('Done now.')
    await turn(null)
    await vi.waitFor(() => expect(reply()).toBe('Done now.'))
    expect(usePillStore.getState().signs.replyReady).toBe(true)
  })
})
