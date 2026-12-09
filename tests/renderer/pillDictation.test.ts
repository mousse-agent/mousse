// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { resetPillDictation } from '../../src/renderer/pill/pillDictation'
import { HOVER_OPEN_DELAY, resetPillStore, usePillStore } from '../../src/renderer/pill/pillStore'
import { resetPillVoice } from '../../src/renderer/pill/pillVoice'
import { resetQuickChat } from '../../src/renderer/pill/quickChatStore'
import { startPill } from '../../src/renderer/pill/startPill'
import { profilePreferenceKey } from '../../src/renderer/lib/profilePreferences'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { DictationSelection } from '../../src/shared/dictation'
import type { MicrophoneClaim } from '../../src/shared/microphone'
import type { PillAction, PillContentBounds, PillSizeRequest } from '../../src/shared/pill'
import type { PasteResult, UndoResult } from '../../src/shared/pillTextDelivery'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { mainFrame, pillFrameApi, stageBox } from './pillFrameMock'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Dictation in the pill, mounted with its wiring (`startPill`) and its real store and runtime. Only what touches
 * devices is faked: the microphone, the live transcription a local model runs on it, a provider's recorder, and main
 * (the bridge), which claims the microphone and types the text into the app in front.
 */
const mocks = vi.hoisted(() => ({
  openMicrophone: vi.fn(),
  startLiveTranscription: vi.fn(),
  transcribeRecording: vi.fn(),
  /** This computer's clean-up of a finished live transcript; it passes text through as is. */
  postProcessDictation: vi.fn((text: string) => text),
  transcribeOnRemoteComputer: vi.fn(),
  warmLocalEngine: vi.fn(),
  setVocabulary: vi.fn(),
  /** The dictation runtime (engine, model, microphone) was imported. It loads once per file. */
  runtimeLoaded: vi.fn()
}))
// The tail after a stop is covered in `speech/microphoneIsolation.test.ts`; here a stop waits for the drain alone.
vi.mock('../../src/renderer/dictation/microphone', () => ({
  openMicrophone: mocks.openMicrophone,
  finishMicrophone: (microphone: { drain: () => Promise<void> }) => microphone.drain()
}))
vi.mock('../../src/renderer/dictation/liveTranscription', () => ({ startLiveTranscription: mocks.startLiveTranscription }))
vi.mock('../../src/renderer/dictation/transcribe', () => ({
  transcribeRecording: mocks.transcribeRecording,
  postProcessDictation: mocks.postProcessDictation
}))
vi.mock('../../src/renderer/speech/remoteSpeechClient', () => ({ transcribeOnRemoteComputer: mocks.transcribeOnRemoteComputer }))
vi.mock('../../src/renderer/dictation/localEngine', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/renderer/dictation/localEngine')>()
  return {
    ...original,
    warmLocalEngine: mocks.warmLocalEngine,
    setLocalDictationVocabulary: (terms: unknown) => {
      mocks.setVocabulary(terms)
      original.setLocalDictationVocabulary(terms as never)
    }
  }
})
vi.mock('../../src/renderer/pill/pillDictationRuntime', async (importOriginal) => {
  mocks.runtimeLoaded()
  return importOriginal()
})

const PROFILE = 'p1'
const LOCAL: DictationSelection = { source: 'local', modelId: 'moonshine-tiny', label: 'Moonshine Tiny' }
const PROVIDER = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' } as unknown as DictationSelection
/** The dictation model as the main window saves it: per profile, in the storage the pill shares. */
const choose = (selection: DictationSelection | null) => {
  if (selection) localStorage.setItem(profilePreferenceKey(PROFILE, 'dictationModel'), JSON.stringify(selection))
  else localStorage.removeItem(profilePreferenceKey(PROFILE, 'dictationModel'))
}
const MOUSSE = {
  id: 'b-mousse', name: 'Mousse', builtIn: 'mousse', look: { colour: 'coral', accessory: 'none', kind: 'mousse' },
  state: 'idle', stateText: '', description: '', unread: 0, createdAt: '2026-11-01T00:00:00.000Z'
} as unknown as BotSummary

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

const SENT: PasteResult = { status: 'sent', text: 'Hi Priya, the deck is ready.', undo: { target: 'w1' }, clipboard: 'restored' }

/** The pill's window hidden or shown, as the page sees it, and told as Electron tells it. */
function setVisibility(state: DocumentVisibilityState, announce = false) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  if (announce) document.dispatchEvent(new Event('visibilitychange'))
}

/**
 * Main giving typing focus back, as `PillWindow.focusForTyping(false)` does on Electron 43: a focused pill is hidden
 * and shown again without activating it, so the page sees hidden, then visible. `lateVisible` sends "visible" only
 * after main has answered.
 */
function focusLikeMain(options: { lateVisible?: boolean } = {}) {
  let focused = false
  return vi.fn(async (typing: boolean) => {
    if (typing) {
      focused = true
      return true
    }
    if (focused) {
      focused = false
      setVisibility('hidden', true)
      if (options.lateVisible) setTimeout(() => setVisibility('visible', true), 60)
      else setVisibility('visible', true)
    }
    return true
  })
}

function mockBridge(platform = 'win32') {
  const settings: MousseSettings = { ...getDefaultSettings(), pill: { enabled: true, botId: null, toastSeconds: 8 } }
  const action = channel<PillAction>()
  const pill = {
    // Main's fixed frame, with the bead at a screen's bottom edge: Quick chat and menus open above it.
    resize: vi.fn(async (size: PillSizeRequest): Promise<PillContentBounds> => mainFrame(size)),
    ...pillFrameApi(),
    focusForTyping: focusLikeMain(),
    deliverText: vi.fn(async (text: string): Promise<PasteResult> => ({ ...SENT, text })),
    undoDelivery: vi.fn(async (): Promise<UndoResult> => ({ status: 'sent' })),
    openInputPermissionSettings: vi.fn(async () => true),
    setCurrentThread: vi.fn(async () => undefined),
    openThread: vi.fn(async () => undefined),
    openMousse: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    quit: vi.fn(async () => undefined),
    onAction: action.on
  }
  const orchestrator = {
    sendToThread: vi.fn(),
    onThreadMessages: () => () => undefined,
    onThreadMessage: () => () => undefined,
    onThreadMessageUpdated: () => () => undefined,
    onTurnState: () => () => undefined,
    onQuestionsPending: () => () => undefined,
    onQuestionsCleared: () => () => undefined
  }
  const speech = {
    claimMicrophone: vi.fn(async (): Promise<MicrophoneClaim> => ({ token: 7 })),
    releaseMicrophone: vi.fn(async () => undefined)
  }
  ;(window as { mousse?: unknown }).mousse = {
    platform,
    pill,
    threads: { create: vi.fn() },
    orchestrator,
    speech,
    profiles: { status: vi.fn(async () => ({ defaultProfileId: PROFILE, activeCount: 1, binding: { profileId: PROFILE, epoch: 1 } })) },
    settings: { get: vi.fn(async () => settings), set: vi.fn(async () => settings), onChanged: () => () => undefined },
    personalBots: { onChanged: () => () => undefined }
  }
  return { pill, speech, action: (name: PillAction) => action.emit(name) }
}

/** A local model's live transcription: its text comes when the test says. */
interface FakeLive {
  finish: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  text: (value: string) => void
  fail: (error: Error) => void
}

let host: HTMLDivElement
let root: Root
let stop: () => void
let bridge: ReturnType<typeof mockBridge>
let mic: { stop: ReturnType<typeof vi.fn>; stream: MediaStream; levels: () => number[]; drain: ReturnType<typeof vi.fn>; setEnabled: () => void }
let live: FakeLive

beforeEach(() => {
  resetPillStore()
  resetQuickChat()
  resetPillDictation()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn() } })
  choose(LOCAL)
  mic = { stream: {} as MediaStream, stop: vi.fn(), levels: () => [], drain: vi.fn(async () => {}), setEnabled: () => undefined }
  mocks.openMicrophone.mockResolvedValue(mic)
  mocks.startLiveTranscription.mockImplementation(async () => {
    const { promise, resolve, reject } = Promise.withResolvers<string>()
    live = {
      finish: vi.fn(() => ({ captured: Promise.resolve(), text: promise })),
      cancel: vi.fn(),
      text: resolve,
      fail: reject
    }
    return live
  })
})

afterEach(() => {
  delete (document as { visibilityState?: unknown }).visibilityState
  act(() => root.unmount())
  stop()
  resetPillDictation()
  resetPillVoice()
  document.body.replaceChildren()
  useAppStore.setState({ profileId: 'default' })
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

async function mount(platform?: string) {
  bridge = mockBridge(platform)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    stop = startPill(async () => [MOUSSE])
    root.render(createElement(PillApp))
  })
  await settle()
}

const settle = () => act(async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
})
const bar = () => host.querySelector<HTMLElement>('.pill-dictation')
const toast = () => host.querySelector<HTMLElement>('.pill-dictation-toast')
const toastText = () => toast()?.textContent ?? ''
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
const recording = () => vi.waitFor(() => expect(bar()?.dataset.dictationPhase).toBe('recording'))
const dictate = async () => {
  await bridge.action('dictate')
  await recording()
}
/** Every claim was released: the microphone is free for another use (rule 7). */
const released = () => {
  expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
  expect(mic.stop).toHaveBeenCalled()
}
/** Stops with the shortcut again, and the recording turns into `heard`. */
const stopWith = async (heard: string) => {
  await bridge.action('dictate')
  await act(async () => { live.text(heard) })
  await settle()
}

// First in the file: the runtime module loads once, so a later test would find it loaded already.
describe('before dictation starts', () => {
  it('loads no engine or model and claims no microphone, then loads them on the first start', async () => {
    await mount()
    expect(mocks.runtimeLoaded).not.toHaveBeenCalled()
    expect(mocks.warmLocalEngine).not.toHaveBeenCalled()
    expect(bridge.speech.claimMicrophone).not.toHaveBeenCalled()
    expect(window.mousse.profiles.status).not.toHaveBeenCalled()
    await dictate()
    expect(mocks.runtimeLoaded).toHaveBeenCalledOnce()
  })
})

describe('starting dictation', () => {
  it('starts from the shortcut without taking focus, and shows the recorder: red dot, time and wave', async () => {
    localStorage.setItem(profilePreferenceKey(PROFILE, 'speech'), JSON.stringify({ vocabulary: [{ term: 'Priya', soundsLike: ['pria'] }] }))
    await mount()
    await dictate()
    expect(bridge.pill.focusForTyping).not.toHaveBeenCalled()
    expect(bridge.speech.claimMicrophone).toHaveBeenCalledWith('dictation')
    // The composer's engine, with the model chosen in Mousse and the custom words.
    expect(mocks.warmLocalEngine).toHaveBeenCalledWith('moonshine-tiny')
    expect(mocks.startLiveTranscription).toHaveBeenCalledWith('moonshine-tiny', mic.stream)
    expect(mocks.setVocabulary).toHaveBeenLastCalledWith([{ term: 'Priya', soundsLike: ['pria'] }])
    expect(usePillStore.getState().mode).toBe('dictation')
    expect(bar()!.querySelector('.pill-dictation-dot')).not.toBeNull()
    expect(bar()!.querySelector('.pill-dictation-time')?.textContent).toBe('0:00')
    expect(bar()!.querySelector('.pill-dictation-wave')).not.toBeNull()
    expect(button('Done')!.disabled).toBe(false)
    // The composer's room beside the bead, laid out in the fixed frame: main is asked only for the bead's size.
    expect(stageBox()).toMatchObject({ width: 372, height: 56 })
    expect(bridge.pill.resize).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['off by default, so dictation hears the raw microphone, even where voice chat\'s is on', undefined, false],
    ['turned on', true, true]
  ] as const)('opens the microphone with "Ignore other voices" %s', async (_name, saved, isolateVoice) => {
    // An existing profile saved voice chat's filters on; dictation's are separate.
    localStorage.setItem(profilePreferenceKey(PROFILE, 'speech'), JSON.stringify({ reduceNoise: true, isolateVoice: true, ...(saved === undefined ? {} : { dictationIsolateVoice: saved }) }))
    await mount()
    await dictate()
    expect(mocks.openMicrophone).toHaveBeenCalledWith({ reduceNoise: false, isolateVoice })
  })

  it('starts from the Dictate hover button without taking focus', async () => {
    await mount()
    await act(async () => { host.querySelector('.pill-capsule')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    // The buttons open once the pointer rests on the bead.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, HOVER_OPEN_DELAY + 10)))
    await settle()
    await click(button('Dictate'))
    await recording()
    expect(bridge.pill.focusForTyping).not.toHaveBeenCalled()
  })

  it('does not start while the pill is hidden, so the microphone never opens unseen', async () => {
    await mount()
    setVisibility('hidden')
    await bridge.action('dictate')
    await settle()
    expect(bridge.speech.claimMicrophone).not.toHaveBeenCalled()
    expect(mocks.openMicrophone).not.toHaveBeenCalled()
    expect(usePillStore.getState().mode).toBe('rest')
    setVisibility('visible')
    await dictate()
  })

  it('says another use holds the microphone, and opens nothing', async () => {
    await mount()
    bridge.speech.claimMicrophone.mockResolvedValueOnce({ holder: 'voice chat' })
    await bridge.action('dictate')
    await vi.waitFor(() => expect(toastText()).toContain('The microphone is in use by voice chat.'))
    expect(mocks.openMicrophone).not.toHaveBeenCalled()
    expect(usePillStore.getState().mode).toBe('rest')
  })

  it('says a dictation model is needed and offers Open Mousse, with no microphone claimed', async () => {
    choose(null)
    await mount()
    await bridge.action('dictate')
    await vi.waitFor(() => expect(toastText()).toContain('Dictation needs a dictation model.'))
    expect(bridge.speech.claimMicrophone).not.toHaveBeenCalled()
    await click(button('Open Mousse'))
    expect(bridge.pill.openMousse).toHaveBeenCalledOnce()
    expect(toast()).toBeNull()
  })

  it('reads the model again on each start, so one chosen after a failed start is used at once', async () => {
    choose(null)
    await mount()
    await bridge.action('dictate')
    await vi.waitFor(() => expect(toastText()).toContain('needs a dictation model'))
    choose(LOCAL)
    await dictate()
  })

  it('releases the claim when the microphone cannot be opened, and says why', async () => {
    await mount()
    mocks.openMicrophone.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
    await bridge.action('dictate')
    await vi.waitFor(() => expect(toastText()).toContain('Microphone access was denied.'))
    expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
    expect(usePillStore.getState().mode).toBe('rest')
  })

  it.each([
    { name: 'the blink told before main answers', lateVisible: false },
    { name: 'its "visible" told after main answers', lateVisible: true }
  ])('closes an open Quick chat, which gives focus back, and keeps recording through the window blink ($name)', async ({ lateVisible }) => {
    await mount()
    bridge.pill.focusForTyping.mockImplementation(focusLikeMain({ lateVisible }))
    await bridge.action('quick-chat')
    expect(usePillStore.getState().mode).toBe('quickChat')
    bridge.pill.focusForTyping.mockClear()
    await dictate()
    expect(bridge.pill.focusForTyping.mock.calls).toEqual([[false]])
    // Past the blink and its grace, the recording still runs and the microphone is still held.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })
    expect(bar()?.dataset.dictationPhase).toBe('recording')
    expect(bridge.speech.releaseMicrophone).not.toHaveBeenCalled()
    expect(mic.stop).not.toHaveBeenCalled()
  })

  it('still ends when the window really is hidden while Quick chat gives focus back', async () => {
    await mount()
    // Giving focus back hides the window and it stays hidden (the pill hidden meanwhile).
    bridge.pill.focusForTyping.mockImplementation(async (typing: boolean) => {
      if (!typing) setVisibility('hidden', true)
      return true
    })
    await bridge.action('quick-chat')
    await bridge.action('dictate')
    await vi.waitFor(() => expect(mocks.openMicrophone).toHaveBeenCalled())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })
    expect(bar()).toBeNull()
    released()
  })
})

describe('finishing dictation', () => {
  it('shows Transcribing…, then types the text into the app in front and says Typed, with Undo', async () => {
    mocks.postProcessDictation.mockClear()
    await mount()
    await dictate()
    await bridge.action('dictate')
    expect(bar()?.textContent).toContain('Transcribing…')
    // The microphone is let go as soon as the audio up to the stop is in.
    released()
    await act(async () => { live.text('  Hi Priya, the deck is ready.  ') })
    await settle()
    expect(bridge.pill.deliverText).toHaveBeenCalledWith('Hi Priya, the deck is ready.')
    // A live transcript is cleaned up once, here; a recording is cleaned up inside `transcribeRecording`.
    expect(mocks.postProcessDictation).toHaveBeenCalledExactlyOnceWith('  Hi Priya, the deck is ready.  ', LOCAL)
    expect(usePillStore.getState().mode).toBe('rest')
    expect(toastText()).toContain('Typed')
    expect(bridge.pill.focusForTyping).not.toHaveBeenCalled()
    await click(button('Undo'))
    expect(bridge.pill.undoDelivery).toHaveBeenCalledOnce()
    expect(toast()).toBeNull()
  })

  it('lets the microphone give out the end of the last word before the recording ends', async () => {
    const drained = Promise.withResolvers<void>()
    mic.drain.mockReturnValueOnce(drained.promise)
    await mount()
    await dictate()
    await click(button('Done'))
    expect(live.finish).not.toHaveBeenCalled()
    await act(async () => drained.resolve())
    expect(live.finish).toHaveBeenCalledOnce()
    await act(async () => { live.text('All of it.') })
    await settle()
    expect(bridge.pill.deliverText).toHaveBeenCalledWith('All of it.')
  })

  it('finishes with Done as with the shortcut', async () => {
    await mount()
    await dictate()
    await click(button('Done'))
    await act(async () => { live.text('Done here.') })
    await settle()
    expect(bridge.pill.deliverText).toHaveBeenCalledWith('Done here.')
  })

  it('says so when Undo does not reach the app, and keeps the toast', async () => {
    await mount()
    bridge.pill.undoDelivery.mockResolvedValueOnce({ status: 'refused', reason: 'expired-undo' })
    await dictate()
    await stopWith('Hello.')
    await click(button('Undo'))
    expect(toastText()).toContain('Mousse could not undo it.')
    expect(button('Undo')).toBeUndefined()
  })

  it('leaves Typed after the toast time, unless the pointer is on it', async () => {
    await mount()
    await dictate()
    await stopWith('Hello.')
    vi.useFakeTimers()
    await act(async () => { toast()!.closest('.pill-toaster')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    await act(async () => { vi.advanceTimersByTime(9_000) })
    expect(toast()).not.toBeNull()
    await act(async () => { toast()!.closest('.pill-toaster')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
    await act(async () => { vi.advanceTimersByTime(9_000) })
    expect(toast()).toBeNull()
  })

  /**
   * What main reports, and what the toast must say. The text is never lost (rule 9): it is typed, on the clipboard,
   * or in the toast with Copy.
   */
  const copiedRows: Array<{ name: string; platform: string; result: PasteResult; says: string[]; settings: boolean }> = [
    {
      name: 'macOS without Accessibility: the paste key and the setting',
      platform: 'darwin',
      result: { status: 'copied', reason: 'accessibility', openSettings: 'x-apple.systempreferences:privacy', text: 'Hello.' },
      says: ['Copied. Press Cmd+V', 'Accessibility'],
      settings: true
    },
    {
      name: 'a Wayland session',
      platform: 'linux',
      result: { status: 'copied', reason: 'wayland', text: 'Hello.' },
      says: ['Copied. Press Ctrl+V', 'does not let apps type'],
      settings: false
    },
    {
      name: 'an elevated window on Windows',
      platform: 'win32',
      result: { status: 'copied', reason: 'elevated-window', text: 'Hello.' },
      says: ['Copied. Press Ctrl+V', 'administrator'],
      settings: false
    },
    {
      name: 'the input helper missing',
      platform: 'win32',
      result: { status: 'copied', reason: 'helper-missing', text: 'Hello.' },
      says: ['Copied. Press Ctrl+V'],
      settings: false
    }
  ]
  it.each(copiedRows)('says Copied for $name', async ({ platform, result, says, settings }) => {
    await mount(platform)
    bridge.pill.deliverText.mockResolvedValueOnce(result)
    await dictate()
    await stopWith('Hello.')
    for (const words of says) expect(toastText()).toContain(words)
    expect(button('Undo')).toBeUndefined()
    expect(Boolean(button('Open System Settings'))).toBe(settings)
    if (settings) {
      await click(button('Open System Settings'))
      expect(bridge.pill.openInputPermissionSettings).toHaveBeenCalledOnce()
    }
    expect(bridge.pill.focusForTyping).not.toHaveBeenCalled()
  })

  it('keeps the text in the toast with Copy when it could be neither typed nor copied', async () => {
    await mount()
    bridge.pill.deliverText.mockResolvedValueOnce({ status: 'failed', reason: 'clipboard-write-failed', text: 'Hello there.' })
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await dictate()
    await stopWith('Hello there.')
    expect(toastText()).toContain('Could not type or copy the text')
    expect(toast()!.querySelector('.pill-toast-reply')?.textContent).toBe('Hello there.')
    await click(button('Copy'))
    expect(writeText).toHaveBeenCalledWith('Hello there.')
  })

  it('keeps the text with Copy when the delivery call itself fails', async () => {
    await mount()
    bridge.pill.deliverText.mockRejectedValueOnce(new Error('gone'))
    await dictate()
    await stopWith('Hello there.')
    expect(toast()!.querySelector('.pill-toast-reply')?.textContent).toBe('Hello there.')
    expect(button('Copy')).toBeTruthy()
  })

  it('says Nothing heard and types nothing', async () => {
    await mount()
    await dictate()
    await stopWith('   ')
    expect(toastText()).toContain('Nothing heard')
    expect(bridge.pill.deliverText).not.toHaveBeenCalled()
    released()
  })

  it('says why when the recording could not be turned into text', async () => {
    await mount()
    await dictate()
    await bridge.action('dictate')
    await act(async () => { live.fail(new Error('model files missing')) })
    await settle()
    expect(toastText()).toContain('Dictation failed: model files missing')
    expect(bridge.pill.deliverText).not.toHaveBeenCalled()
  })

  it('records with a provider model and sends it the recording when it stops', async () => {
    choose(PROVIDER)
    class FakeRecorder {
      static current: FakeRecorder
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: ((event: Event) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      constructor() { FakeRecorder.current = this }
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['sound']) })
        this.onstop?.(new Event('stop'))
      }
    }
    vi.stubGlobal('MediaRecorder', FakeRecorder)
    mocks.transcribeRecording.mockResolvedValue('From the provider.')
    mocks.postProcessDictation.mockClear()
    await mount()
    await dictate()
    expect(mocks.startLiveTranscription).not.toHaveBeenCalled()
    await bridge.action('dictate')
    await vi.waitFor(() => expect(bridge.pill.deliverText).toHaveBeenCalledWith('From the provider.'))
    expect(mocks.transcribeRecording).toHaveBeenCalledWith(expect.any(Blob), PROVIDER)
    expect(mocks.postProcessDictation).not.toHaveBeenCalled()
    released()
  })

  it('Cancel during the tail after Done releases the microphone at once and sends nothing to the provider', async () => {
    choose(PROVIDER)
    class FakeRecorder {
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: ((event: Event) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['sound']) })
        this.onstop?.(new Event('stop'))
      }
    }
    vi.stubGlobal('MediaRecorder', FakeRecorder)
    // The tail after the stop runs until the test ends it.
    const tail = Promise.withResolvers<void>()
    mic.drain.mockReturnValueOnce(tail.promise)
    await mount()
    await dictate()
    await bridge.action('dictate')
    expect(bridge.speech.releaseMicrophone).not.toHaveBeenCalled()
    await click(button('Cancel dictation'))
    released()
    await act(async () => tail.resolve())
    await settle()
    expect(mocks.transcribeRecording).not.toHaveBeenCalled()
    expect(bridge.pill.deliverText).not.toHaveBeenCalled()
  })

  it('records for the computer chosen to run dictation, with no model on this one, and types its text', async () => {
    choose(null)
    localStorage.setItem(profilePreferenceKey(PROFILE, 'speech'), JSON.stringify({ dictationNode: 'studio' }))
    class FakeRecorder {
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: ((event: Event) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['sound']) })
        this.onstop?.(new Event('stop'))
      }
    }
    vi.stubGlobal('MediaRecorder', FakeRecorder)
    mocks.transcribeOnRemoteComputer.mockResolvedValue('From the studio.')
    mocks.postProcessDictation.mockClear()
    await mount()
    await dictate()
    expect(toastText()).not.toContain('needs a dictation model')
    expect(mocks.startLiveTranscription).not.toHaveBeenCalled()
    await bridge.action('dictate')
    await vi.waitFor(() => expect(bridge.pill.deliverText).toHaveBeenCalledWith('From the studio.'))
    expect(mocks.transcribeOnRemoteComputer).toHaveBeenCalledWith('studio', expect.any(Blob))
    expect(mocks.transcribeRecording).not.toHaveBeenCalled()
    // The serving computer cleaned the text up with its own preferences; it is not cleaned again here.
    expect(mocks.postProcessDictation).not.toHaveBeenCalled()
    released()
  })
})

describe('ending dictation', () => {
  /** Every way dictation ends early: nothing is typed and the microphone is let go. */
  const endings: Array<{ name: string; end: () => Promise<void> }> = [
    { name: 'Cancel', end: () => click(button('Cancel dictation')) },
    { name: 'the pill shortcut hiding the pill', end: () => bridge.action('toggle-pill') },
    {
      name: 'the window hidden another way',
      end: async () => {
        setVisibility('hidden')
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      }
    },
    { name: 'the page going away (the pill turned off or its window closed)', end: async () => { await act(async () => { window.dispatchEvent(new Event('pagehide')) }) } },
    { name: 'Esc while the pill has focus', end: async () => { await act(async () => { bar()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) }) } },
    { name: 'Quick chat opening', end: () => bridge.action('quick-chat') },
    { name: 'the pill stopping', end: async () => { await act(async () => { stop() }) } }
  ]

  it.each(endings)('$name while recording types nothing and releases the microphone', async ({ end }) => {
    await mount()
    await dictate()
    await end()
    await settle()
    expect(live.cancel).toHaveBeenCalled()
    released()
    expect(bridge.pill.deliverText).not.toHaveBeenCalled()
    expect(bar()).toBeNull()
  })

  it('Cancel while transcribing drops the text', async () => {
    await mount()
    await dictate()
    await bridge.action('dictate')
    await click(button('Cancel dictation'))
    await act(async () => { live.text('Never typed.') })
    await settle()
    expect(bridge.pill.deliverText).not.toHaveBeenCalled()
    expect(toast()).toBeNull()
    released()
  })

  it('a recorder failure while recording releases the microphone and says why', async () => {
    choose(PROVIDER)
    let recorder: { onerror: ((event: Event) => void) | null } | undefined
    vi.stubGlobal('MediaRecorder', class {
      state = 'inactive'
      ondataavailable = null
      onstop = null
      onerror: ((event: Event) => void) | null = null
      constructor() { recorder = this }
      start() { this.state = 'recording' }
      stop() { this.state = 'inactive' }
    })
    await mount()
    await dictate()
    await act(async () => { recorder!.onerror?.(new Event('error')) })
    await settle()
    expect(toastText()).toContain('Microphone recording failed.')
    released()
    expect(usePillStore.getState().mode).toBe('rest')
  })

  it('a cancel while the microphone is still opening releases the claim once it is open', async () => {
    await mount()
    const { promise, resolve } = Promise.withResolvers<typeof mic>()
    mocks.openMicrophone.mockReturnValueOnce(promise)
    await bridge.action('dictate')
    await vi.waitFor(() => expect(mocks.openMicrophone).toHaveBeenCalled())
    await click(button('Cancel dictation'))
    await act(async () => { resolve(mic) })
    await settle()
    released()
    expect(bar()).toBeNull()
  })
})

describe('a refusal while another mode has the pill', () => {
  it('says at once that voice chat holds the microphone, over the open Quick chat, and does not come back later', async () => {
    await mount()
    await bridge.action('quick-chat')
    bridge.speech.claimMicrophone.mockResolvedValueOnce({ holder: 'voice chat' })
    await bridge.action('dictate')
    await vi.waitFor(() => expect(toastText()).toContain('The microphone is in use by voice chat.'))
    expect(usePillStore.getState().mode).toBe('quickChat')
    expect(host.querySelector('.pill-composer-field')).not.toBeNull()
    await act(async () => { host.querySelector('.pill-composer-field')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await settle()
    expect(usePillStore.getState().mode).toBe('rest')
    expect(toast()).toBeNull()
  })

  it('says at once that a model is needed, over the open Quick chat', async () => {
    choose(null)
    await mount()
    await bridge.action('quick-chat')
    await bridge.action('dictate')
    await vi.waitFor(() => expect(toastText()).toContain('Dictation needs a dictation model.'))
    expect(button('Open Mousse')).toBeTruthy()
  })
})

describe('after Done', () => {
  /** Ends that are not Cancel: the text still arrives, and is kept for Copy instead of typed (rule 9). */
  const interruptions: Array<{ name: string; end: () => Promise<void> }> = [
    { name: 'the pill shortcut hiding the pill', end: () => bridge.action('toggle-pill') },
    {
      name: 'the window hidden another way',
      end: async () => { await act(async () => { setVisibility('hidden', true) }) }
    },
    { name: 'Quick chat opening', end: () => bridge.action('quick-chat') }
  ]

  it.each(interruptions)('$name while transcribing keeps the text with Copy and types nothing', async ({ end }) => {
    await mount()
    await dictate()
    await bridge.action('dictate')
    expect(bar()?.dataset.dictationPhase).toBe('transcribing')
    await end()
    await settle()
    await act(async () => { live.text('Hi Priya, the deck is ready.') })
    await settle()
    setVisibility('visible', true)
    // Back at rest, the text is there with Copy.
    if (usePillStore.getState().mode === 'quickChat') {
      await act(async () => { host.querySelector('.pill-composer-field')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      await settle()
    }
    expect(bridge.pill.deliverText).not.toHaveBeenCalled()
    expect(toastText()).toContain('Not typed')
    expect(toast()!.querySelector('.pill-dictation-kept')?.textContent).toBe('Hi Priya, the deck is ready.')
    expect(button('Copy')).toBeTruthy()
    released()
  })
})

describe('text that was neither typed nor copied', () => {
  it('stays through the next dictation, under its result, until ×', async () => {
    await mount()
    bridge.pill.deliverText.mockResolvedValueOnce({ status: 'failed', reason: 'clipboard-write-failed', text: 'First words.' })
    await dictate()
    await stopWith('First words.')
    expect(toastText()).toContain('Could not type or copy the text')
    await dictate()
    await stopWith('Second words.')
    expect(toastText()).toContain('Typed')
    expect(toast()!.querySelector('.pill-dictation-kept')?.textContent).toBe('First words.')
    // Typed leaves after its time; the kept text does not.
    vi.useFakeTimers()
    const toaster = toast()!.closest('.pill-toaster')!
    await act(async () => { toaster.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    await act(async () => { toaster.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
    await act(async () => { vi.advanceTimersByTime(9_000) })
    expect(button('Undo')).toBeUndefined()
    expect(toast()!.querySelector('.pill-dictation-kept')?.textContent).toBe('First words.')
    vi.useRealTimers()
    await click(button('Dismiss'))
    expect(toast()).toBeNull()
  })
})

describe('the Typed toast', () => {
  it('goes, with its Undo, when another mode takes the pill, and does not come back', async () => {
    await mount()
    await dictate()
    await stopWith('Hello.')
    expect(button('Undo')).toBeTruthy()
    await bridge.action('quick-chat')
    await act(async () => { host.querySelector('.pill-composer-field')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await settle()
    expect(usePillStore.getState().mode).toBe('rest')
    expect(toast()).toBeNull()
    expect(button('Undo')).toBeUndefined()
  })
})
