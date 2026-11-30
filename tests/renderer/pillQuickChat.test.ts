// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { HOVER_OPEN_DELAY, resetPillStore } from '../../src/renderer/pill/pillStore'
import { resetQuickChat } from '../../src/renderer/pill/quickChatStore'
import { startPill } from '../../src/renderer/pill/startPill'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { PillAction, PillContentBounds, PillSizeRequest } from '../../src/shared/pill'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import type { ChatMessage, PendingUserQuestions, ThreadMessagesSnapshot, TurnPhase, TurnState } from '../../src/shared/types'
import { mainFrame, pillFrameApi, stageBox } from './pillFrameMock'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const bot = (id: string, name: string, extra: Partial<BotSummary> = {}): BotSummary =>
  ({ id, name, look: { colour: 'teal', accessory: 'none' }, state: 'idle', stateText: '', description: '', unread: 0, createdAt: '2026-11-01T00:00:00.000Z', ...extra }) as BotSummary
const MOUSSE = bot('b-mousse', 'Mousse', { builtIn: 'mousse', look: { colour: 'coral', accessory: 'none', kind: 'mousse' } })
const INBOX = bot('b-inbox', 'Inbox helper')

type Listener<T> = (payload: T) => void
function channel<T>() {
  const listeners = new Set<Listener<T>>()
  return {
    on: (cb: Listener<T>) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    emit: (payload: T) => act(async () => { listeners.forEach((cb) => cb(payload)) })
  }
}

/**
 * The bridge as main gives it to the pill: main places the window as `pillPlacement` does with the bead near the
 * bottom of the screen (a taller window grows up and says so), and forwards the pill's thread's events, which the
 * tests send.
 */
function mockBridge(options: { botId?: string | null; toastSeconds?: number } = {}) {
  let settings: MousseSettings = { ...getDefaultSettings(), pill: { enabled: true, botId: options.botId ?? null, ...(options.toastSeconds ? { toastSeconds: options.toastSeconds } : {}) } }
  const settingsListeners: Array<(next: MousseSettings) => void> = []
  const action = channel<PillAction>()
  const messages = channel<ThreadMessagesSnapshot>()
  const message = channel<{ threadId: string; message: ChatMessage }>()
  const updated = channel<{ threadId: string; message: ChatMessage }>()
  const turn = channel<TurnState>()
  const questions = channel<PendingUserQuestions>()
  const cleared = channel<{ requestId: string; threadId?: string }>()
  const calls: string[] = []
  let threadCount = 0
  const pill = {
    // Main's fixed frame, with the bead at a screen's bottom edge: Quick chat and menus open above it.
    resize: vi.fn(async (size: PillSizeRequest): Promise<PillContentBounds> => mainFrame(size)),
    ...pillFrameApi(),
    focusForTyping: vi.fn(async (typing: boolean) => typing),
    setCurrentThread: vi.fn(async (threadId: string | null) => { calls.push(`current:${threadId}`) }),
    openThread: vi.fn(async () => undefined),
    openMousse: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    quit: vi.fn(async () => undefined),
    onAction: action.on
  }
  const threads = {
    create: vi.fn(async () => {
      threadCount += 1
      calls.push('create')
      return { id: `t${threadCount}` }
    }),
    select: vi.fn(async () => undefined),
    createAndSelect: vi.fn(async () => ({ id: 'never' })),
    archive: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined)
  }
  const orchestrator = {
    sendToThread: vi.fn(async (threadId: string) => {
      calls.push(`send:${threadId}`)
      return { message: '', actions: [], requestAcknowledged: true }
    }),
    abort: vi.fn(async () => true),
    answerQuestionsDetailed: vi.fn(async () => ({ ok: true })),
    onThreadMessages: messages.on,
    onThreadMessage: message.on,
    onThreadMessageUpdated: updated.on,
    onTurnState: turn.on,
    onQuestionsPending: questions.on,
    onQuestionsCleared: cleared.on
  }
  ;(window as { mousse?: unknown }).mousse = {
    platform: 'win32',
    pill,
    threads,
    orchestrator,
    settings: {
      get: vi.fn(async () => settings),
      set: vi.fn(async () => settings),
      onChanged: (cb: (next: MousseSettings) => void) => {
        settingsListeners.push(cb)
        return () => undefined
      }
    },
    personalBots: { onChanged: () => () => undefined }
  }
  let sequence = 0
  const reply = (threadId: string, content: string, id = `a${++sequence}`): ChatMessage =>
    ({ id, role: 'assistant', content, timestamp: '2026-11-30T10:00:00.000Z' }) as ChatMessage
  return {
    pill,
    threads,
    orchestrator,
    calls,
    listBots: vi.fn(async () => [MOUSSE, INBOX]),
    action: (name: PillAction) => action.emit(name),
    /** The thread's turn as main forwards it. */
    turn: (threadId: string, phase: TurnPhase, extra: Partial<TurnState> = {}) =>
      turn.emit({ threadId, turnId: 'turn', phase, updatedAt: '2026-11-30T10:00:00.000Z', ...extra }),
    /** A new assistant message, then the same message with more words, as a reply streams. */
    reply,
    message: (threadId: string, item: ChatMessage) => message.emit({ threadId, message: item }),
    update: (threadId: string, item: ChatMessage) => updated.emit({ threadId, message: item }),
    snapshot: (threadId: string, list: ChatMessage[]) => messages.emit({ threadId, messages: list, replace: true }),
    ask: (pending: PendingUserQuestions) => questions.emit(pending),
    clear: (requestId: string, threadId: string) => cleared.emit({ requestId, threadId }),
    pushSettings: (pill: MousseSettings['pill']) => act(async () => {
      settings = { ...settings, pill }
      settingsListeners.forEach((cb) => cb(settings))
    })
  }
}

let host: HTMLDivElement
let root: Root
let stop: () => void
let bridge: ReturnType<typeof mockBridge>

async function mount(options?: Parameters<typeof mockBridge>[0]) {
  bridge = mockBridge(options)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    stop = startPill(bridge.listBots)
    root.render(createElement(PillApp))
  })
  await settle()
}

const settle = () => act(async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
})
const field = () => host.querySelector<HTMLTextAreaElement>('.pill-composer-field')
const toast = () => host.querySelector<HTMLElement>('.pill-toast')
const bead = () => host.querySelector('.pill-bead')!
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
/** Types into the composer as a person does: React reads the value from an input event. */
const type = async (text: string) => {
  const element = field()!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(element, text)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = async (key: string, target: Element = field()!) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  await settle()
}
const send = async (text: string) => {
  await type(text)
  await press('Enter')
}
const openQuickChat = async () => {
  await bridge.action('quick-chat')
  await settle()
}
/** One whole turn of the thread: running, the reply streaming in two steps, done. */
const answerWith = async (threadId: string, words: string) => {
  await bridge.turn(threadId, 'streaming')
  const first = bridge.reply(threadId, words.split(' ')[0]!)
  await bridge.message(threadId, first)
  await bridge.update(threadId, { ...first, content: words })
  await bridge.turn(threadId, 'completed')
}
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })

beforeEach(() => {
  resetPillStore()
  resetQuickChat()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(() => {
  act(() => root.unmount())
  stop()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('opening Quick chat', () => {
  it('opens from the shortcut: the bead grows into the 360 px composer and takes focus to type', async () => {
    await mount()
    await openQuickChat()
    expect(bridge.pill.focusForTyping).toHaveBeenCalledWith(true)
    expect(field()).not.toBeNull()
    expect(document.activeElement).toBe(field())
    expect(field()!.placeholder).toBe('Ask anything')
    // The composer's room beside the bead, laid out in the fixed frame: main is asked only for the bead's size.
    expect(stageBox()).toMatchObject({ width: 372, height: 56 })
    expect(bridge.pill.resize).toHaveBeenCalledTimes(1)
  })

  it('opens from a click on the face and from the hover button', async () => {
    await mount()
    await click(host.querySelector('.pill-face-hit'))
    expect(field()).not.toBeNull()
    await press('Escape')
    expect(field()).toBeNull()

    await act(async () => { host.querySelector('.pill-capsule')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    // The buttons open once the pointer rests on the bead.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, HOVER_OPEN_DELAY + 10)))
    await settle()
    await click(button('Quick chat'))
    expect(field()).not.toBeNull()
  })

  it("says the name of a bot of the owner's in the placeholder", async () => {
    await mount({ botId: 'b-inbox' })
    await openQuickChat()
    expect(field()!.placeholder).toBe('Message Inbox helper')
  })
})

describe('sending', () => {
  it('makes the thread on the first Send, answered as the pill bot in no project, then sends to it; later sends go to the same thread', async () => {
    await mount()
    await openQuickChat()
    await send('Is 2 pm Lisbon ok for Toronto?')
    expect(bridge.threads.create).toHaveBeenCalledTimes(1)
    expect(bridge.threads.create).toHaveBeenCalledWith(undefined, undefined, { answeredAs: { botId: 'b-mousse', kind: 'quick_chat' } })
    // Main forwards the thread's events once the pill names it, so it is named before the message goes.
    expect(bridge.calls).toEqual(['create', 'current:t1', 'send:t1'])
    expect(bridge.orchestrator.sendToThread).toHaveBeenLastCalledWith('t1', { content: 'Is 2 pm Lisbon ok for Toronto?', await: 'ack' })
    expect(field()!.value).toBe('')
    await answerWith('t1', '9 am in Toronto.')

    await send('And 3 pm?')
    expect(bridge.threads.create).toHaveBeenCalledTimes(1)
    expect(bridge.orchestrator.sendToThread).toHaveBeenLastCalledWith('t1', { content: 'And 3 pm?', await: 'ack' })
    expect(bridge.threads.select).not.toHaveBeenCalled()
    expect(bridge.threads.createAndSelect).not.toHaveBeenCalled()
  })

  it('answers as the bot the pill shows', async () => {
    await mount({ botId: 'b-inbox' })
    await openQuickChat()
    await send('Anything urgent?')
    expect(bridge.threads.create).toHaveBeenCalledWith(undefined, undefined, { answeredAs: { botId: 'b-inbox', kind: 'quick_chat' } })
  })

  it('makes no thread when nothing is typed', async () => {
    await mount()
    await openQuickChat()
    await press('Enter')
    await send('   ')
    expect(button('Send')!.disabled).toBe(true)
    await click(button('Send'))
    await press('Escape')
    expect(field()).toBeNull()
    expect(bridge.threads.create).not.toHaveBeenCalled()
    expect(bridge.pill.setCurrentThread).not.toHaveBeenCalled()
    expect(bridge.orchestrator.sendToThread).not.toHaveBeenCalled()
  })
})

describe('the reply toast', () => {
  it('streams the reply of the latest turn only, with what was asked as its first line', async () => {
    await mount()
    await openQuickChat()
    await send('Is 2 pm ok?')
    expect(toast()!.textContent).toContain('Is 2 pm ok?')
    expect(toast()!.textContent).toContain('Working…')
    expect(bead().getAttribute('aria-label')).toContain('working')
    expect(button('Stop')).toBeTruthy()

    await bridge.turn('t1', 'streaming')
    const reply = bridge.reply('t1', '2 pm in Lisbon')
    await bridge.message('t1', reply)
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('2 pm in Lisbon')
    await bridge.update('t1', { ...reply, content: '2 pm in Lisbon is 9 am in Toronto.' })
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('2 pm in Lisbon is 9 am in Toronto.')
    // Steps of the turn are not its reply.
    await bridge.message('t1', { ...bridge.reply('t1', 'Reading the calendar'), kind: 'thinking' })
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('2 pm in Lisbon is 9 am in Toronto.')
    await bridge.turn('t1', 'completed')
    expect(button('Copy')).toBeTruthy()
    expect(button('Open in Mousse')).toBeTruthy()
    expect(bead().getAttribute('aria-label')).not.toContain('working')

    // The next turn's toast starts empty: the earlier reply is in the thread, not here.
    await send('And 3 pm?')
    expect(toast()!.textContent).toContain('And 3 pm?')
    expect(toast()!.textContent).not.toContain('9 am')
    // A late update of the earlier reply does not come back.
    await bridge.update('t1', { ...reply, content: '2 pm in Lisbon is 9 am in Toronto, early.' })
    expect(toast()!.querySelector('.pill-toast-reply')).toBeNull()
    await answerWith('t1', '10 am in Toronto.')
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('10 am in Toronto.')
  })

  it('ignores the end of an earlier turn that arrives after a Send', async () => {
    await mount()
    await openQuickChat()
    await send('First')
    await answerWith('t1', 'One.')
    bridge.orchestrator.sendToThread.mockImplementationOnce(() => new Promise(() => undefined))
    await send('Second')
    await bridge.turn('t1', 'completed')
    expect(toast()!.textContent).toContain('Working…')
  })

  it('leaves after toastSeconds once nobody is on the pill, and stays while it is hovered or has focus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount({ toastSeconds: 5 })
    await openQuickChat()
    await send('Hi')
    await answerWith('t1', 'Hello.')
    // The composer has focus: the toast stays.
    await advance(30_000)
    expect(toast()).not.toBeNull()

    // Focus leaves the pill (another app is in front): 5 s later the toast leaves.
    await act(async () => { field()!.blur() })
    await advance(4_900)
    expect(toast()).not.toBeNull()
    await advance(200)
    expect(toast()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    // Back in the composer, the reply comes back. The pointer on it holds it after focus leaves.
    await act(async () => { field()!.focus() })
    expect(toast()).not.toBeNull()
    await act(async () => { host.querySelector('.pill-toaster')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    await act(async () => { field()!.blur() })
    await advance(30_000)
    expect(toast()).not.toBeNull()
    await act(async () => { host.querySelector('.pill-toaster')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
    await advance(5_000)
    expect(toast()).toBeNull()
  })

  it('closes with × and stays closed; the conversation goes on', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await answerWith('t1', 'Hello.')
    await click(button('Dismiss'))
    expect(toast()).toBeNull()
    await act(async () => { field()!.blur() })
    await act(async () => { field()!.focus() })
    expect(toast()).toBeNull()
    await send('Again')
    expect(bridge.orchestrator.sendToThread).toHaveBeenLastCalledWith('t1', { content: 'Again', await: 'ack' })
    expect(toast()!.textContent).toContain('Again')
  })

  it('lays out the room the toast takes, above the composer, without asking main', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    expect(stageBox().width).toBe(372)
    expect(stageBox().height).toBeGreaterThan(56)
    expect(bridge.pill.resize).toHaveBeenCalledTimes(1)
    const top = (element: Element | null) => parseFloat((element as HTMLElement).style.top)
    expect(top(host.querySelector('.pill-toaster'))).toBeLessThan(top(host.querySelector('.pill-composer')))
  })

  it('opens the thread in Mousse and closes Quick chat', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await answerWith('t1', 'Hello.')
    await click(button('Open in Mousse'))
    expect(bridge.pill.openThread).toHaveBeenCalledWith('t1')
    expect(field()).toBeNull()
    expect(bridge.threads.select).not.toHaveBeenCalled()
  })
})

describe('questions and approvals', () => {
  const approval: PendingUserQuestions = {
    requestId: 'r1',
    threadId: 't1',
    questions: [{ id: 'q1', prompt: 'Run npm test in the project?', options: [
      { id: 'allow-once', label: 'Allow once', decision: 'allow', scope: 'once' },
      { id: 'reject', label: 'Reject', decision: 'reject' }
    ] }],
    approval: { answerPath: 'live' }
  }

  it('shows an approval in the toast until it is answered there, and the bead waits for you', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount()
    await openQuickChat()
    await send('Run the tests')
    await bridge.turn('t1', 'awaiting_input')
    await bridge.ask(approval)
    expect(toast()!.textContent).toContain('Run npm test in the project?')
    expect(bead().getAttribute('aria-label')).toBe('Mousse, waiting for you')
    await act(async () => { field()!.blur() })
    await advance(120_000)
    expect(toast()).not.toBeNull()

    await click(button('Allow once'))
    expect(bridge.orchestrator.answerQuestionsDetailed).toHaveBeenCalledWith('r1', { q1: 'allow-once' }, 't1')
    expect(toast()!.textContent).not.toContain('Run npm test')
    expect(bead().getAttribute('aria-label')).not.toContain('waiting for you')
  })

  it('takes the question away when it is answered elsewhere', async () => {
    await mount()
    await openQuickChat()
    await send('Run the tests')
    await bridge.ask(approval)
    await bridge.clear('r1', 't1')
    expect(toast()!.textContent).not.toContain('Run npm test')
    expect(bead().getAttribute('aria-label')).not.toContain('waiting for you')
  })

  it('ignores a question of another thread', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await bridge.ask({ ...approval, threadId: 't9' })
    expect(toast()!.textContent).not.toContain('Run npm test')
  })
})

describe('a usage limit', () => {
  const pause = { runId: 'run-1', until: '2026-11-30T15:30:00.000Z', estimated: false, autoResume: true }

  it('says the run waits for the limit, with Open in Mousse, keeps the thread, and goes on when the run does', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount()
    await openQuickChat()
    await send('Hi')
    await bridge.turn('t1', 'thinking')
    await bridge.turn('t1', 'paused', { pause })
    expect(toast()!.textContent).toContain('Waiting for the usage limit')
    expect(toast()!.textContent).toContain('It goes on by itself at')
    expect(button('Open in Mousse')).toBeTruthy()
    expect(button('Copy')).toBeUndefined()
    await act(async () => { field()!.blur() })
    await advance(60_000)
    expect(toast()).not.toBeNull()

    // Closed, the pill keeps following the thread; reopened, the same Quick chat comes back.
    await press('Escape', host.querySelector('.pill-root')!)
    expect(bridge.pill.setCurrentThread).not.toHaveBeenCalledWith(null)
    await openQuickChat()
    expect(toast()!.textContent).toContain('Waiting for the usage limit')

    await bridge.turn('t1', 'streaming')
    expect(toast()!.textContent).toContain('Working…')
    await bridge.message('t1', bridge.reply('t1', 'Hello.'))
    await bridge.turn('t1', 'completed')
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('Hello.')
    expect(bridge.threads.create).toHaveBeenCalledTimes(1)
  })

  it('says so when the message waits behind a pause the thread is already in', async () => {
    await mount()
    await openQuickChat()
    bridge.orchestrator.sendToThread.mockResolvedValueOnce({ message: '', actions: [], requestAcknowledged: true, queued: true, heldByPause: true } as never)
    await send('Hi')
    expect(toast()!.textContent).toContain('Waiting for the usage limit')
    expect(toast()!.textContent).toContain('It goes on from Mousse.')
  })
})

describe('errors', () => {
  it('shows a failed run as an error toast with Open in Mousse, and it stays', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount()
    await openQuickChat()
    await send('Hi')
    await bridge.turn('t1', 'thinking')
    // The service's `[code]` goes, as in the Inbox.
    await bridge.turn('t1', 'failed', { error: "[provider_unavailable] Anthropic didn't answer." })
    const error = host.querySelector('[role="alert"]')
    expect(error!.querySelector('.pill-toast-error')!.textContent).toBe("Error: Anthropic didn't answer.")
    expect(bead().getAttribute('aria-label')).toBe('Mousse')
    await act(async () => { field()!.blur() })
    await advance(60_000)
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    await click(button('Open in Mousse'))
    expect(bridge.pill.openThread).toHaveBeenCalledWith('t1')
  })

  it('shows a send that was refused as an error toast', async () => {
    await mount()
    await openQuickChat()
    bridge.orchestrator.sendToThread.mockResolvedValueOnce({ message: '', actions: [], requestAcknowledged: false, error: { message: 'The daemon is not running.' } } as never)
    await send('Hi')
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('The daemon is not running.')
  })

  it('never traps the pill on a reply that never ends: Open in Mousse shows, and Stop ends it', async () => {
    await mount()
    await openQuickChat()
    // The send's answer is lost and the message never arrives: no turn event ever comes.
    bridge.orchestrator.sendToThread.mockImplementationOnce(() => new Promise(() => undefined))
    await send('Hi')
    expect(toast()!.textContent).toContain('Working…')
    expect(button('Open in Mousse')).toBeTruthy()
    await click(button('Stop'))
    expect(bridge.orchestrator.abort).toHaveBeenCalledWith('t1')
    expect(button('Stop')).toBeUndefined()
    expect(toast()!.textContent).not.toContain('Working…')
    expect(bead().getAttribute('aria-label')).toBe('Mousse')

    // Closed now, the pill lets the thread go, and the next Quick chat is new.
    await press('Escape')
    expect(bridge.pill.setCurrentThread).toHaveBeenLastCalledWith(null)
    await openQuickChat()
    await send('Again')
    expect(bridge.threads.create).toHaveBeenCalledTimes(2)
  })

  it('takes an idle turn state after the Send as the end of its reply', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await bridge.message('t1', bridge.reply('t1', 'Hello.'))
    await bridge.turn('t1', 'idle')
    expect(toast()!.textContent).not.toContain('Working…')
    expect(button('Copy')).toBeTruthy()
    expect(button('Send')).toBeTruthy()
  })

  it('keeps working on a send that may have gone through, and the turn says how it went', async () => {
    await mount()
    await openQuickChat()
    bridge.orchestrator.sendToThread.mockResolvedValueOnce({ message: '', actions: [], error: { message: 'The answer was lost on the way.' } } as never)
    await send('Hi')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(toast()!.textContent).toContain('Working…')
    await answerWith('t1', 'Hello.')
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('Hello.')
    expect(button('Open in Mousse')).toBeTruthy()
  })
})

describe('ending', () => {
  it('closes with Esc: focus goes back, the thread is left as it is, and the next Quick chat is a new thread', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await answerWith('t1', 'Hello.')
    await press('Escape')
    expect(field()).toBeNull()
    expect(toast()).toBeNull()
    expect(bridge.pill.focusForTyping).toHaveBeenLastCalledWith(false)
    expect(bridge.pill.setCurrentThread).toHaveBeenLastCalledWith(null)
    expect(bridge.threads.archive).not.toHaveBeenCalled()
    expect(bridge.threads.delete).not.toHaveBeenCalled()
    expect(bridge.pill.resize).toHaveBeenLastCalledWith({ layout: 'bead', width: 56, height: 56, beadSize: 56 })

    await openQuickChat()
    await send('Next')
    expect(bridge.threads.create).toHaveBeenCalledTimes(2)
    expect(bridge.orchestrator.sendToThread).toHaveBeenLastCalledWith('t2', { content: 'Next', await: 'ack' })
  })

  it('closed with a run going, the bead works on and the reply comes as a toast with Open in Mousse', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount()
    await openQuickChat()
    await send('Anything urgent?')
    await bridge.turn('t1', 'streaming')
    await click(button('End Quick chat'))
    expect(field()).toBeNull()
    expect(toast()).toBeNull()
    expect(bead().getAttribute('aria-label')).toBe('Mousse, working')
    expect(bridge.pill.focusForTyping).toHaveBeenLastCalledWith(false)
    // The pill still follows the thread, so its reply reaches it.
    expect(bridge.pill.setCurrentThread).not.toHaveBeenCalledWith(null)
    expect(vi.getTimerCount()).toBe(0)

    const reply = bridge.reply('t1', 'Two things: Dana needs the figures by noon.')
    await bridge.message('t1', reply)
    await bridge.turn('t1', 'completed')
    expect(toast()!.textContent).toContain('Dana needs the figures')
    expect(button('Open in Mousse')).toBeTruthy()
    expect(bead().getAttribute('aria-label')).toBe('Mousse, reply ready')
    expect(stageBox().height).toBeGreaterThan(56)

    // Unseen, the toast leaves after its time and lets the thread go; the unread dot stays.
    await advance(8_000)
    expect(toast()).toBeNull()
    expect(bridge.pill.setCurrentThread).toHaveBeenLastCalledWith(null)
    expect(bead().getAttribute('aria-label')).toBe('Mousse, reply ready')
    expect(vi.getTimerCount()).toBe(0)

    await openQuickChat()
    expect(bead().getAttribute('aria-label')).toBe('Mousse')
  })

  it('closed with an approval open, keeps it beside the bead to answer', async () => {
    await mount()
    await openQuickChat()
    await send('Run the tests')
    await bridge.ask({ requestId: 'r1', threadId: 't1', questions: [{ id: 'q1', prompt: 'Run npm test?', options: [{ id: 'yes', label: 'Allow once', decision: 'allow' }] }], approval: { answerPath: 'live' } })
    await press('Escape')
    expect(field()).toBeNull()
    expect(toast()!.textContent).toContain('Run npm test?')
    await click(button('Allow once'))
    expect(bridge.orchestrator.answerQuestionsDetailed).toHaveBeenCalledWith('r1', { q1: 'yes' }, 't1')
  })

  it('reopened while an approval waits, brings that Quick chat back instead of dropping the approval', async () => {
    await mount()
    await openQuickChat()
    await send('Run the tests')
    await bridge.turn('t1', 'awaiting_input')
    await bridge.ask({ requestId: 'r1', threadId: 't1', questions: [{ id: 'q1', prompt: 'Run npm test?', options: [{ id: 'yes', label: 'Allow once', decision: 'allow' }] }], approval: { answerPath: 'live' } })
    await press('Escape')
    await openQuickChat()
    expect(field()).not.toBeNull()
    expect(toast()!.textContent).toContain('Run npm test?')
    expect(bead().getAttribute('aria-label')).toBe('Mousse, waiting for you')
    // The pill keeps following the thread, so its answer and reply still reach it.
    expect(bridge.pill.setCurrentThread).not.toHaveBeenCalledWith(null)
    await click(button('Allow once'))
    expect(bridge.orchestrator.answerQuestionsDetailed).toHaveBeenCalledWith('r1', { q1: 'yes' }, 't1')
    await answerWith('t1', 'The tests passed.')
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('The tests passed.')

    // Settled, the next Quick chat is a new thread.
    await press('Escape')
    await openQuickChat()
    await send('Next')
    expect(bridge.threads.create).toHaveBeenCalledTimes(2)
  })

  it('closed and reopened while its first Send makes the thread, the same Quick chat comes back with that message', async () => {
    await mount()
    await openQuickChat()
    let made!: (thread: { id: string }) => void
    bridge.threads.create.mockImplementationOnce(() => new Promise((resolve) => { made = resolve }))
    await send('Hi')
    await press('Escape')
    await openQuickChat()
    await act(async () => { made({ id: 'q1' }) })
    await settle()
    expect(bridge.orchestrator.sendToThread).toHaveBeenCalledWith('q1', { content: 'Hi', await: 'ack' })
    expect(toast()!.textContent).toContain('Hi')
    await answerWith('q1', 'Hello.')
    expect(toast()!.querySelector('.pill-toast-reply')!.textContent).toBe('Hello.')

    await press('Escape')
    await openQuickChat()
    await send('Next')
    expect(bridge.threads.create).toHaveBeenCalledTimes(2)
    // A new thread (the stub numbers its own from t1).
    expect(bridge.orchestrator.sendToThread).toHaveBeenLastCalledWith('t1', { content: 'Next', await: 'ack' })
  })

  it("ends an open Quick chat when the pill's bot changes; the next one is answered as the new bot", async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await answerWith('t1', 'Hello.')
    await bridge.pushSettings({ enabled: true, botId: 'b-inbox' })
    expect(field()).toBeNull()

    await openQuickChat()
    await send('Anything urgent?')
    expect(bridge.threads.create).toHaveBeenLastCalledWith(undefined, undefined, { answeredAs: { botId: 'b-inbox', kind: 'quick_chat' } })
    expect(bridge.orchestrator.sendToThread).toHaveBeenLastCalledWith('t2', { content: 'Anything urgent?', await: 'ack' })
  })

  it('after the bot changes while a reply is still arriving, the next message starts a new thread with the new bot', async () => {
    await mount()
    await openQuickChat()
    await send('Hi')
    await bridge.turn('t1', 'streaming')
    await press('Escape')
    await bridge.pushSettings({ enabled: true, botId: 'b-inbox' })

    // The new bot's composer; the old thread's toast stays above it, with Open in Mousse.
    await openQuickChat()
    expect(field()!.placeholder).toBe('Message Inbox helper')
    expect(toast()!.textContent).toContain('Hi')
    expect(button('Open in Mousse')).toBeTruthy()
    expect(button('Stop')).toBeUndefined()
    await bridge.message('t1', bridge.reply('t1', 'Hello from Mousse.'))
    await bridge.turn('t1', 'completed')

    await send('Anything urgent?')
    expect(bridge.threads.create).toHaveBeenCalledTimes(2)
    expect(bridge.threads.create).toHaveBeenLastCalledWith(undefined, undefined, { answeredAs: { botId: 'b-inbox', kind: 'quick_chat' } })
    expect(bridge.calls.slice(-4)).toEqual(['current:null', 'create', 'current:t2', 'send:t2'])
    expect(toast()!.textContent).toContain('Anything urgent?')
    expect(toast()!.textContent).not.toContain('Hello from Mousse.')
  })

  it('with the bot changed while an approval waits, the approval stays reachable until the next Send', async () => {
    await mount()
    await openQuickChat()
    await send('Run the tests')
    await bridge.ask({ requestId: 'r1', threadId: 't1', questions: [{ id: 'q1', prompt: 'Run npm test?', options: [{ id: 'yes', label: 'Allow once', decision: 'allow' }] }], approval: { answerPath: 'live' } })
    await press('Escape')
    await bridge.pushSettings({ enabled: true, botId: 'b-inbox' })
    await openQuickChat()
    expect(toast()!.textContent).toContain('Run npm test?')
    await click(button('Details'))
    expect(bridge.pill.openThread).toHaveBeenCalledWith('t1')
  })
})
