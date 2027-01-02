// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { resetPillDictation } from '../../src/renderer/pill/pillDictation'
import { resetPillStore, usePillStore } from '../../src/renderer/pill/pillStore'
import { resetPillVoice } from '../../src/renderer/pill/pillVoice'
import { resetQuickChat } from '../../src/renderer/pill/quickChatStore'
import { startPill } from '../../src/renderer/pill/startPill'
import type { StreamingReadOptions } from '../../src/renderer/readAloud/readAloudStore'
import { profilePreferenceKey } from '../../src/renderer/lib/profilePreferences'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { clearBotLiveReplies } from '../../src/renderer/stores/botLiveReplies'
import { setBotsClient, useBotsStore } from '../../src/renderer/stores/botsStore'
import { VAD_FRAME_SAMPLES } from '../../src/renderer/voice/vad'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { DictationSelection } from '../../src/shared/dictation'
import type { MicrophoneClaim } from '../../src/shared/microphone'
import type { PillAction, PillContentBounds, PillSizeRequest } from '../../src/shared/pill'
import type { ReadAloudSelection } from '../../src/shared/readAloud'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import type { ChatMessage, TurnState } from '../../src/shared/types'
import type { VoiceAsk } from '../../src/shared/voiceAsk'
import { fakeBots, message as botRow } from './fakeBotsClient'
import { mainFrame, pillFrameApi } from './pillFrameMock'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Voice chat in the pill, mounted with its daemon wiring (`startPill`), the real voice session and the real bots store.
 * Only what touches devices is faked: the microphone, its PCM, the voice-activity Worker, the local speech model and
 * the voice that speaks the reply. The bridge is main as the pill sees it, and the bots service is `fakeBots`.
 */
const mocks = vi.hoisted(() => ({
  openMicrophone: vi.fn(),
  capturePcm: vi.fn(),
  transcribeLocalSamples: vi.fn(),
  startStreamingSpeaker: vi.fn(),
  /** The voice runtime (the session, the speech stores) was imported. It loads once per file. */
  runtimeLoaded: vi.fn()
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({ openMicrophone: mocks.openMicrophone }))
vi.mock('../../src/renderer/dictation/pcmCapture', () => ({ capturePcm: mocks.capturePcm }))
vi.mock('../../src/renderer/dictation/localEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/dictation/localEngine')>()),
  transcribeLocalSamples: mocks.transcribeLocalSamples,
  warmLocalEngine() {}
}))
vi.mock('../../src/renderer/voice/streamingSpeaker', () => ({ startStreamingSpeaker: mocks.startStreamingSpeaker }))
vi.mock('../../src/renderer/voice/waitingSound', () => ({ playWaitingSound: () => () => {} }))
vi.mock('../../src/renderer/pill/pillVoiceRuntime', async (importOriginal) => {
  mocks.runtimeLoaded()
  return importOriginal()
})

class VadWorker extends EventTarget {
  static current: VadWorker
  pending = 0
  terminate = vi.fn()

  constructor() {
    super()
    VadWorker.current = this
    queueMicrotask(() => this.emit({ type: 'ready' }))
  }

  postMessage(samples: Float32Array): void {
    this.pending += samples.length / VAD_FRAME_SAMPLES
  }

  score(probabilities: number[]): void {
    this.pending -= probabilities.length
    this.emit({ type: 'probabilities', values: Float32Array.from(probabilities) })
  }

  private emit(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

const PROFILE = 'p1'
const STT: DictationSelection = { source: 'local', modelId: 'moonshine-tiny', label: 'Moonshine Tiny' }
const TTS: ReadAloudSelection = { source: 'local', modelId: 'kitten-tts-nano', label: 'Kitten TTS Nano' }
/** The speech choices as the main window saves them: per profile, in the storage the pill shares. */
const choose = (stt: DictationSelection | null, tts: ReadAloudSelection | null) => {
  for (const [name, value] of [['dictationModel', stt], ['readAloudModel', tts]] as const) {
    if (value) localStorage.setItem(profilePreferenceKey(PROFILE, name), JSON.stringify(value))
    else localStorage.removeItem(profilePreferenceKey(PROFILE, name))
  }
}
const MOUSSE = {
  id: 'b-mousse', name: 'Mousse', builtIn: 'mousse', look: { colour: 'coral', accessory: 'none', kind: 'mousse' },
  state: 'idle', stateText: '', description: '', unread: 0, createdAt: '2026-11-01T00:00:00.000Z', homeThreadId: 'home'
} as unknown as BotSummary
const HOME = 'home'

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

function mockBridge() {
  const settings: MousseSettings = { ...getDefaultSettings(), pill: { enabled: true, botId: null } }
  const action = channel<PillAction>()
  const voiceAsk = channel<VoiceAsk>()
  const message = channel<{ threadId: string; message: ChatMessage }>()
  const updated = channel<{ threadId: string; message: ChatMessage }>()
  const turn = channel<TurnState>()
  let threadCount = 0
  const bots = fakeBots({ bots: [MOUSSE] })
  // As the service saves it: each message carries the turn it starts.
  let runs = 0
  const send = vi.mocked(bots.client.send).getMockImplementation()!
  vi.mocked(bots.client.send).mockImplementation(async (...args) => {
    const saved = Object.assign(await send(...args), { activationId: `run-${++runs}` })
    bots.chats[MOUSSE.id] = (bots.chats[MOUSSE.id] ?? []).map((row) => row.id === saved.id ? saved : row)
    return saved
  })
  setBotsClient(bots.client)
  const pill = {
    // Main's fixed frame, with the bead at a screen's bottom edge: Quick chat and menus open above it.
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
    onAction: action.on
  }
  const threads = {
    create: vi.fn(async () => ({ id: `t${++threadCount}` })),
    archive: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined)
  }
  const orchestrator = {
    sendToThread: vi.fn(async () => ({ message: '', actions: [], requestAcknowledged: true })),
    abort: vi.fn(async () => true),
    answerQuestionsDetailed: vi.fn(async () => ({ ok: true })),
    onThreadMessages: () => () => undefined,
    onThreadMessage: message.on,
    onThreadMessageUpdated: updated.on,
    onTurnState: turn.on,
    onQuestionsPending: () => () => undefined,
    onQuestionsCleared: () => () => undefined,
    onOpenQuestionsChanged: () => () => undefined
  }
  const speech = {
    claimMicrophone: vi.fn(async (): Promise<MicrophoneClaim> => ({ token: 7 })),
    releaseMicrophone: vi.fn(async () => undefined),
    voiceConversation: vi.fn(async () => undefined),
    onVoiceAsk: voiceAsk.on
  }
  ;(window as { mousse?: unknown }).mousse = {
    platform: 'win32',
    pill,
    threads,
    orchestrator,
    speech,
    profiles: { status: vi.fn(async () => ({ defaultProfileId: PROFILE, activeCount: 1, binding: { profileId: PROFILE, epoch: 1 } })) },
    settings: { get: vi.fn(async () => settings), set: vi.fn(async () => settings), onChanged: () => () => undefined },
    personalBots: bots.events
  }
  let sequence = 0
  /** The bot's chat turn starts (its activation) or ends (null), as the service lists the bot. */
  const botTurn = async (activationId: string | null) => {
    bots.bots = bots.bots.map((bot) => bot.id === MOUSSE.id
      ? { ...bot, state: activationId ? 'working' : 'idle', chat: activationId ? { activationId } : undefined }
      : bot)
    const asked = lastAsked()
    if (activationId && asked) await act(async () => { bots.emit.activity(MOUSSE.id, null, activationId, undefined, asked.id) })
    await act(async () => { bots.emit.changed(MOUSSE.id) })
    await settle()
  }
  /** The owner's newest message, which the turn that starts reads. */
  const lastAsked = () => (bots.chats[MOUSSE.id] ?? []).filter((row) => row.author === 'owner').at(-1)
  return {
    pill,
    threads,
    orchestrator,
    speech,
    bots,
    botTurn,
    /** The bot's reply as its home thread writes it, in two steps, then the chat message the service posts. */
    botReply: async (words: string, activationId: string) => {
      const item = { id: `a${++sequence}`, role: 'assistant', content: words.split(' ')[0]!, turnId: activationId, timestamp: '2026-11-30T10:00:00.000Z' } as ChatMessage
      await message.emit({ threadId: HOME, message: item })
      await updated.emit({ threadId: HOME, message: { ...item, content: words } })
      await settle()
    },
    botPost: async (words: string, activationId: string) => {
      const seq = Math.max(0, ...(bots.chats[MOUSSE.id] ?? []).map((row) => row.seq)) + 1
      const asked = (bots.chats[MOUSSE.id] ?? []).find((row) => row.author === 'owner' && row.activationId === activationId)!
      const row = botRow(seq, { id: `posted${seq}`, activationId, text: words, streamedAs: `a${sequence}`, replyTo: { id: asked.id, author: 'owner', text: asked.text } })
      bots.chats[MOUSSE.id] = [...(bots.chats[MOUSSE.id] ?? []), row]
      await act(async () => { bots.emit.message(MOUSSE.id, row) })
      await settle()
    },
    action: (name: PillAction) => action.emit(name),
    voiceAsk: (ask: VoiceAsk) => voiceAsk.emit(ask)
  }
}

let host: HTMLDivElement
let root: Root
let stop: () => void
let bridge: ReturnType<typeof mockBridge>
let receive: (samples: Float32Array) => void
let mic: { stop: ReturnType<typeof vi.fn>; stream: MediaStream; levels: () => number[]; drain: () => Promise<void>; setEnabled: (enabled: boolean) => void }
let spoken: string[]
let speaker: StreamingReadOptions | undefined

beforeEach(() => {
  resetPillStore()
  resetQuickChat()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('Worker', VadWorker)
  vi.stubGlobal('AudioContext', class { close = async () => {} })
  choose(STT, TTS)
  const track = { enabled: true }
  mic = {
    stream: { getAudioTracks: () => [track] } as unknown as MediaStream,
    stop: vi.fn(),
    levels: () => [],
    drain: async () => {},
    setEnabled: (enabled) => { track.enabled = enabled }
  }
  mocks.openMicrophone.mockResolvedValue(mic)
  mocks.capturePcm.mockImplementation(async (_stream: MediaStream, _rate: number, onSamples: (samples: Float32Array) => void) => {
    receive = onSamples
    // Playback start flushes the capture buffer (voiceInput); nothing is held back here.
    return { flush: async () => {}, close: vi.fn() }
  })
  mocks.transcribeLocalSamples.mockResolvedValue('What is on tomorrow?')
  spoken = []
  speaker = undefined
  mocks.startStreamingSpeaker.mockImplementation((_key: string, _thread: string | null, options: StreamingReadOptions) => {
    speaker = options
    const { promise: done, resolve } = Promise.withResolvers<void>()
    return { done, whole: () => true, signal: new AbortController().signal, append: (text: string) => { spoken.push(text) }, abort: () => resolve(), setPaused: () => {}, finish: () => resolve(), heard: () => [] }
  })
})

afterEach(() => {
  delete (document as { visibilityState?: unknown }).visibilityState
  act(() => root.unmount())
  stop()
  resetPillVoice()
  resetPillDictation()
  document.body.replaceChildren()
  useAppStore.setState({ profileId: 'default' })
  setBotsClient(null)
  clearBotLiveReplies()
  useBotsStore.setState(useBotsStore.getInitialState(), true)
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

async function mount() {
  bridge = mockBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    stop = startPill({ list: async () => [MOUSSE], remoteList: async () => ({ bots: [] }) })
    root.render(createElement(PillApp))
  })
  await settle()
}

const settle = () => act(async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
})
const bar = () => host.querySelector<HTMLElement>('.pill-voice')
const words = () => host.querySelector('.pill-voice-words')?.textContent
const toast = () => host.querySelector<HTMLElement>('.pill-toast')
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
/** The pill's window hidden or shown, as the page sees it. */
const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}
// The first start in a file also loads the voice code, which takes most of a second on its own and longer on a busy machine.
const listening = () => vi.waitFor(() => expect(bar()?.dataset.voiceState).toBe('listening'), { timeout: 10_000 })
const startVoice = async () => {
  await bridge.action('voice-chat')
  await listening()
}

/** Microphone frames, each scored by the voice-activity model: speech at 0.9, quiet at 0. */
async function frames(count: number, probability: number): Promise<void> {
  await act(async () => {
    for (let offset = 0; offset < count; offset += 2) {
      const pcm = new Float32Array(Math.min(count - offset, 2) * VAD_FRAME_SAMPLES).fill(probability ? 0.25 : 0)
      const before = VadWorker.current.pending
      receive(pcm)
      const accepted = VadWorker.current.pending - before
      if (accepted) VadWorker.current.score(new Array(accepted).fill(probability))
    }
  })
  await settle()
}

/** One spoken turn: about half a second of speech, then the pause that ends it. */
async function say(): Promise<void> {
  await frames(16, 0.9)
  await frames(25, 0)
}

describe('a spoken turn', () => {
  const spokenSends = () => vi.mocked(bridge.bots.client.send).mock.calls
  const question = () => toast()?.querySelector('.pill-toast-question')?.textContent
  const reply = () => toast()?.querySelector('.pill-toast-reply')?.textContent

  it("goes to the pill bot's own chat, never a Quick chat thread, and its reply is spoken and shown", async () => {
    await mount()
    await startVoice()
    expect(bridge.pill.followBot).toHaveBeenCalledWith({ botId: 'b-mousse', homeThreadId: HOME })
    // Main keeps the bot's turn-finished alerts quiet while its replies are spoken.
    expect(bridge.speech.voiceConversation).toHaveBeenCalledWith(7, { botId: 'b-mousse' })
    await say()
    await vi.waitFor(() => expect(spokenSends()).toHaveLength(1))
    expect(spokenSends()[0]!.slice(0, 2)).toEqual(['b-mousse', 'What is on tomorrow?'])
    expect(spokenSends()[0]![5]).toEqual({ spoken: true })
    // The bot chat holds the spoken message, as the main window's bot chat shows it.
    expect(bridge.bots.chats['b-mousse']!.map((row) => [row.author, row.text])).toEqual([['owner', 'What is on tomorrow?']])
    expect(bridge.threads.create).not.toHaveBeenCalled()
    expect(bridge.orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(bridge.pill.setCurrentThread).not.toHaveBeenCalled()
    expect(question()).toBe('What is on tomorrow?')

    await bridge.botTurn('run-1')
    await bridge.botReply('Two things: the dentist at nine.', 'run-1')
    await vi.waitFor(() => expect(reply()).toBe('Two things: the dentist at nine.'))
    expect(spoken.join('')).toBe('Two things: the dentist at nine.')
    await act(async () => { speaker?.onPlaying?.() })
    expect(bar()!.dataset.voiceState).toBe('speaking')
    await bridge.botPost('Two things: the dentist at nine.', 'run-1')
    await bridge.botTurn(null)
    // The posted message takes the live reply's place: it is not spoken twice.
    expect(spoken.join('')).toBe('Two things: the dentist at nine.')
    expect(host.querySelector('.pill-bead')?.getAttribute('aria-label')).not.toContain('working')

    mocks.transcribeLocalSamples.mockResolvedValue('And the day after?')
    await say()
    await vi.waitFor(() => expect(spokenSends()).toHaveLength(2))
    expect(spokenSends()[1]!.slice(0, 2)).toEqual(['b-mousse', 'And the day after?'])
    expect(question()).toBe('And the day after?')
    expect(bridge.threads.create).not.toHaveBeenCalled()
  })

  it('with a chat-only block shows its text in the toast and never speaks it', async () => {
    await mount()
    await startVoice()
    await say()
    await vi.waitFor(() => expect(spokenSends()).toHaveLength(1))
    await bridge.botTurn('run-1')
    await bridge.botReply('It is in chat.\n\n```chat-only\nDear Sam\n```\n\nOkay?', 'run-1')
    await vi.waitFor(() => expect(reply()).toBe('It is in chat.\n\nDear Sam\n\nOkay?'))
    expect(spoken.join('')).toMatch(/^It is in chat\.[^]*Okay\?$/)
    expect(spoken.join('')).not.toMatch(/Dear Sam|chat-only/)
  })

  it('shows and reads only the answer to what was said last when words come while a reply runs', async () => {
    await mount()
    await startVoice()
    await say()
    await vi.waitFor(() => expect(spokenSends()).toHaveLength(1))
    await bridge.botTurn('run-1')
    await bridge.botReply('The dentist at nine.', 'run-1')
    await vi.waitFor(() => expect(reply()).toBe('The dentist at nine.'))

    mocks.transcribeLocalSamples.mockResolvedValue('And the day after?')
    await say()
    await vi.waitFor(() => expect(spokenSends()).toHaveLength(2))
    expect(question()).toBe('And the day after?')
    expect(reply()).toBeUndefined()

    await bridge.botPost('The dentist at nine, and lunch with Sam.', 'run-1')
    await bridge.botTurn('run-2')
    expect(question()).toBe('And the day after?')
    expect(reply()).toBeUndefined()
    await bridge.botReply('Rain all day.', 'run-2')
    await vi.waitFor(() => expect(reply()).toBe('Rain all day.'))
    expect(spoken.join('')).not.toContain('lunch with Sam')
  })
})

describe('ending voice chat', () => {
  it.each([
    ['End', async () => click(button('End voice chat'))],
    ['Esc', async () => {
      await act(async () => { bar()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      await settle()
    }],
    ['the shortcut again', async () => bridge.action('voice-chat')],
    ['hiding the pill', async () => bridge.action('toggle-pill')],
    ['the window hidden another way (the tray)', async () => {
      setVisibility('hidden')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await settle()
    }]
  ])('%s releases the microphone and leaves only the conversation', async (_how, end) => {
    await mount()
    await startVoice()
    await say()
    await vi.waitFor(() => expect(bridge.bots.client.send).toHaveBeenCalledOnce())
    await end()
    expect(bar()).toBeNull()
    expect(usePillStore.getState().mode).toBe('rest')
    expect(mic.stop).toHaveBeenCalledOnce()
    expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
    expect(bridge.threads.archive).not.toHaveBeenCalled()
    expect(bridge.threads.delete).not.toHaveBeenCalled()
  })

  it('whose words could not be heard keeps its sound, also after voice chat ends, and Retry hears it', async () => {
    await mount()
    await startVoice()
    mocks.transcribeLocalSamples.mockRejectedValueOnce(new Error('Service unavailable'))
    await say()
    await vi.waitFor(() => expect(toast()?.textContent).toContain('Dictation failed: Service unavailable'))
    expect(bridge.bots.client.send).not.toHaveBeenCalled()
    await bridge.action('voice-chat')
    await settle()
    expect(bar()).toBeNull()
    mocks.transcribeLocalSamples.mockResolvedValueOnce('What is on tomorrow?')
    await click(button('Retry'))
    expect(toast()?.querySelector('.pill-dictation-kept')?.textContent).toBe('What is on tomorrow?')
  })

  it('gives way to Quick chat: the composer opens and the microphone is released', async () => {
    await mount()
    await startVoice()
    await bridge.action('quick-chat')
    await settle()
    expect(bar()).toBeNull()
    expect(host.querySelector('.pill-composer-field')).not.toBeNull()
    expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
  })

  it('closes cleanly back to rest once the reply of a voice_chat_end turn finishes speaking', async () => {
    await mount()
    await startVoice()
    await say()
    await vi.waitFor(() => expect(bridge.bots.client.send).toHaveBeenCalledOnce())
    await bridge.botTurn('run-1')
    await bridge.voiceAsk({ botId: MOUSSE.id, askId: 'ask-1', end: true })
    await bridge.botReply('Closing voice mode.', 'run-1')
    await bridge.botPost('Closing voice mode.', 'run-1')
    await bridge.botTurn(null)
    await vi.waitFor(() => expect(bar()).toBeNull())
    expect(usePillStore.getState().mode).toBe('rest')
    expect(mic.stop).toHaveBeenCalledOnce()
    expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
  })
})
