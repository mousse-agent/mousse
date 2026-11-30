// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeetingAudioChunk, MeetingDetail, MeetingRecord, MeetingSource, MeetingState } from '../../src/mms/meetings/types'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { resetPillMeeting } from '../../src/renderer/pill/pillMeeting'
import { resetPillStore, usePillStore } from '../../src/renderer/pill/pillStore'
import { resetPillVoice } from '../../src/renderer/pill/pillVoice'
import { resetQuickChat } from '../../src/renderer/pill/quickChatStore'
import { startPill } from '../../src/renderer/pill/startPill'
import { profilePreferenceKey } from '../../src/renderer/lib/profilePreferences'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { DictationSelection } from '../../src/shared/dictation'
import type { MicrophoneClaim } from '../../src/shared/microphone'
import type { PillAction, PillContentBounds, PillSizeRequest, SystemAudioAvailability } from '../../src/shared/pill'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Meeting notes in the pill, mounted with its wiring (`startPill`) and the real meeting recorder. Only what touches
 * devices is faked (the microphone, its PCM, the local speech model) and the daemon's meeting calls, which keep a
 * record's state as the daemon does. The bridge is main as the pill sees it.
 */
const mocks = vi.hoisted(() => ({
  openMicrophone: vi.fn(),
  capturePcm: vi.fn(),
  transcribe: vi.fn<(modelId: string, samples: Float32Array) => Promise<string>>(),
  /** The meeting runtime (the recorder, the speech stores) was imported. It loads once per file. */
  runtimeLoaded: vi.fn()
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({ openMicrophone: mocks.openMicrophone }))
vi.mock('../../src/renderer/dictation/pcmCapture', () => ({ capturePcm: mocks.capturePcm }))
vi.mock('../../src/renderer/dictation/localEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/dictation/localEngine')>()),
  createLocalEngine: () => ({ warmLocalEngine() {}, disposeLocalEngine() {}, transcribeLocalSamples: mocks.transcribe })
}))
vi.mock('../../src/renderer/pill/pillMeetingRuntime', async (importOriginal) => {
  mocks.runtimeLoaded()
  return importOriginal()
})

const PROFILE = 'p1'
const LOCAL: DictationSelection = { source: 'local', modelId: 'parakeet-unified-en-0.6b', label: 'Parakeet' }
const chooseSpeech = (selection: DictationSelection | null) => {
  const key = profilePreferenceKey(PROFILE, 'dictationModel')
  if (selection) localStorage.setItem(key, JSON.stringify(selection))
  else localStorage.removeItem(key)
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

/** The daemon's meeting records, kept as `MeetingStore` keeps them, with the notes thread `finish` makes. */
function meetingsBridge(computerAudio: SystemAudioAvailability) {
  const records = new Map<string, MeetingDetail>()
  const waiting = new Map<string, MeetingAudioChunk>()
  let count = 0
  const move = (id: string, state: MeetingState, extra: Partial<MeetingRecord> = {}): MeetingRecord => {
    const record = records.get(id)
    if (!record) throw new Error('No such meeting')
    Object.assign(record, { state }, extra)
    const { segments: _segments, ...summary } = record
    return { ...summary }
  }
  const bridge = {
    records,
    /** What main says of computer audio; a test changes it to take the output away. */
    availability: computerAudio,
    systemAudioAvailability: vi.fn(async () => bridge.availability),
    start: vi.fn(async (_profileId: string, _token: number, sources: MeetingSource[]) => {
      const id = `00000000-0000-4000-8000-00000000000${++count}`
      records.set(id, { id, sources, state: 'recording', startedAt: `2026-11-30T10:0${count}:00.000Z`, segments: [] })
      return move(id, 'recording')
    }),
    append: vi.fn(async (_profileId: string, id: string, segment: MeetingDetail['segments'][number]) => {
      records.get(id)!.segments.push(segment)
    }),
    pause: vi.fn(async (_profileId: string, id: string) => move(id, 'paused')),
    resume: vi.fn(async (_profileId: string, id: string) => move(id, 'recording')),
    transcribe: vi.fn(async (_profileId: string, id: string) => move(id, 'transcribing')),
    interrupt: vi.fn(async (_profileId: string, id: string) => move(id, 'interrupted')),
    finish: vi.fn(async (_profileId: string, id: string) => move(id, 'done', { notesThreadId: `notes-${id.slice(-1)}` })),
    get: vi.fn(async (_profileId: string, id: string) => structuredClone(records.get(id)!)),
    list: vi.fn(async () => [...records.values()].map(({ segments: _segments, ...summary }) => summary)),
    disarmComputerAudio: vi.fn(async () => undefined),
    // Sound waiting to be transcribed, as the daemon keeps it in a file until it is read and deleted.
    appendAudio: vi.fn(async (_profileId: string, id: string, index: number, chunk: MeetingAudioChunk) => {
      waiting.set(`${id}:${index}`, { ...chunk, samples: chunk.samples.slice() })
    }),
    readAudio: vi.fn(async (_profileId: string, id: string, index: number) => waiting.get(`${id}:${index}`)!),
    deleteAudio: vi.fn(async (_profileId: string, id: string, index: number) => { waiting.delete(`${id}:${index}`) }),
    active: vi.fn(async () => [...records.values()].some((record) => record.state === 'recording' || record.state === 'paused')),
    onActiveChanged: () => () => undefined
  }
  return bridge
}
let current: ReturnType<typeof meetingsBridge>

function mockBridge(options: { computerAudio?: SystemAudioAvailability; before?: (meetings: ReturnType<typeof meetingsBridge>) => void } = {}) {
  const settings: MousseSettings = { ...getDefaultSettings(), pill: { enabled: true, botId: null, meeting: { sources: ['microphone', 'computerAudio'] } } }
  const action = channel<PillAction>()
  const hideRefused = channel<string>()
  const pill = {
    resize: vi.fn(async (size: PillSizeRequest): Promise<PillContentBounds> => {
      if (size.height === size.beadSize) return { width: size.width, height: size.height, beadX: 0, beadY: 0 }
      return { width: size.width, height: size.height, beadX: 0, beadY: size.height - size.beadSize, menuSide: 'above' }
    }),
    focusForTyping: vi.fn(async (typing: boolean) => typing),
    setCurrentThread: vi.fn(async () => undefined),
    openThread: vi.fn(async () => undefined),
    openMousse: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    quit: vi.fn(async () => undefined),
    onAction: action.on,
    onHideRefused: hideRefused.on
  }
  current = meetingsBridge(options.computerAudio ?? { available: true, reason: null })
  options.before?.(current)
  const speech = {
    claimMicrophone: vi.fn(async (): Promise<MicrophoneClaim> => ({ token: 7 })),
    releaseMicrophone: vi.fn(async () => undefined)
  }
  ;(window as { mousse?: unknown }).mousse = {
    platform: 'win32',
    pill,
    speech,
    meetings: current,
    threads: { create: vi.fn(), archive: vi.fn(), delete: vi.fn() },
    orchestrator: {
      sendToThread: vi.fn(),
      onThreadMessages: () => () => undefined,
      onThreadMessage: () => () => undefined,
      onThreadMessageUpdated: () => () => undefined,
      onTurnState: () => () => undefined,
      onQuestionsPending: () => () => undefined,
      onQuestionsCleared: () => () => undefined
    },
    profiles: { status: vi.fn(async () => ({ defaultProfileId: PROFILE, activeCount: 1, binding: { profileId: PROFILE, epoch: 1 } })) },
    settings: { get: vi.fn(async () => settings), set: vi.fn(async () => settings), onChanged: () => () => undefined },
    personalBots: { onChanged: () => () => undefined }
  }
  return {
    pill,
    speech,
    meetings: current,
    action: (name: PillAction) => action.emit(name),
    hideRefused: (message: string) => hideRefused.emit(message)
  }
}

let host: HTMLDivElement
let root: Root
let stop: () => void
let bridge: ReturnType<typeof mockBridge>
let receive: ((samples: Float32Array) => void) | undefined
let mic: { stop: ReturnType<typeof vi.fn>; stream: MediaStream }
/** Computer audio as Chromium gives it to the pill: one live audio track from the screen capture request. */
let computerTrack: EventTarget & { kind: string; readyState: string; stop: ReturnType<typeof vi.fn> }

beforeEach(() => {
  resetPillStore()
  resetQuickChat()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  chooseSpeech(LOCAL)
  receive = undefined
  mic = { stream: {} as MediaStream, stop: vi.fn() }
  mocks.openMicrophone.mockResolvedValue(mic)
  computerTrack = Object.assign(new EventTarget(), { kind: 'audio', readyState: 'live', stop: vi.fn() })
  const computerStream = { getTracks: () => [computerTrack] }
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { enumerateDevices: async () => [{ kind: 'audiooutput' }], getDisplayMedia: vi.fn(async () => computerStream) }
  })
  // The microphone's PCM is what the tests speak into; computer audio stays quiet.
  mocks.capturePcm.mockImplementation(async (stream: unknown, _rate: number, onSamples: (samples: Float32Array) => void) => {
    if (stream === mic.stream) receive = onSamples
    return { flush: async () => {}, close: () => { if (stream === mic.stream) receive = undefined } }
  })
  mocks.transcribe.mockResolvedValue('We agreed to ship on Friday.')
})

afterEach(() => {
  act(() => root.unmount())
  stop()
  resetPillMeeting()
  resetPillVoice()
  document.body.replaceChildren()
  useAppStore.setState({ profileId: 'default' })
  localStorage.clear()
  delete (navigator as { mediaDevices?: unknown }).mediaDevices
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

async function mount(options?: Parameters<typeof mockBridge>[0]) {
  bridge = mockBridge(options)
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
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
})
const card = () => host.querySelector<HTMLElement>('[role="dialog"][aria-label="Meeting notes"]')
const bar = () => host.querySelector<HTMLElement>('.pill-meeting')
const barStatus = () => bar()?.querySelector('[role="status"]')
const notice = () => host.querySelector<HTMLElement>('.pill-toast')
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name)
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
const cardReady = () => vi.waitFor(() => expect(button('Start recording')?.disabled).toBe(false))
const openCard = async () => {
  await bridge.action('meeting-notes')
  await vi.waitFor(() => expect(card()?.textContent).toContain('Tell the others you are recording.'))
}
const startRecording = async () => {
  await openCard()
  await cardReady()
  await click(button('Start recording'))
  await vi.waitFor(() => expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: recording'))
}
/** One second of speech from the microphone. */
const speak = () => act(async () => { receive?.(new Float32Array(16_000).fill(0.25)) })

describe('at rest', () => {
  it('loads nothing of meeting notes until the card opens (rule 11)', async () => {
    await mount()
    expect(mocks.runtimeLoaded).not.toHaveBeenCalled()
    expect(bridge.meetings.systemAudioAvailability).not.toHaveBeenCalled()
    await openCard()
    expect(mocks.runtimeLoaded).toHaveBeenCalled()
  })
})

describe('the start card', () => {
  it('takes the place of an open Quick chat, which gives focus back and opens again after Cancel', async () => {
    await mount()
    const composer = () => host.querySelector('.pill-composer-field')
    await bridge.action('quick-chat')
    expect(composer()).not.toBeNull()
    await openCard()
    expect(composer()).toBeNull()
    expect(bridge.pill.focusForTyping.mock.calls).toEqual([[true], [false]])
    await click(button('Cancel'))
    await bridge.action('quick-chat')
    expect(composer()).not.toBeNull()
    expect(bridge.pill.focusForTyping.mock.calls).toEqual([[true], [false], [true]])
  })

  it('opens from More and shows what is recorded, where speech goes and the line to tell the others, recording nothing', async () => {
    await mount()
    await act(async () => usePillStore.getState().setHovered(true))
    await settle()
    await click(button('More'))
    await click([...host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === 'Meeting notes…'))
    await cardReady()
    const text = card()!.textContent
    expect(text).toContain('Microphone')
    expect(text).toContain('Computer audio')
    expect(text).toContain('Speech is turned into text on this computer.')
    // Settings ask for computer audio, and it can be captured here: the switch is on.
    expect(card()!.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true')
    // Rule 8: nothing records before Start.
    expect(bridge.speech.claimMicrophone).not.toHaveBeenCalled()
    expect(bridge.meetings.start).not.toHaveBeenCalled()
    expect(mocks.openMicrophone).not.toHaveBeenCalled()
  })

  it('says when computer audio cannot be captured, and records the microphone only', async () => {
    await mount({ computerAudio: { available: false, reason: 'No audio output device is available for computer audio.' } })
    await openCard()
    await cardReady()
    expect(card()!.textContent).toContain('No audio output device is available for computer audio. Only the microphone is recorded.')
    expect(card()!.querySelector('[role="switch"]')).toBeNull()
    await click(button('Start recording'))
    await vi.waitFor(() => expect(bridge.meetings.start).toHaveBeenCalledWith(PROFILE, 7, ['microphone']))
  })

  it('records the microphone only when the switch is turned off', async () => {
    await mount()
    await openCard()
    await cardReady()
    await click(card()!.querySelector('[role="switch"]'))
    await click(button('Start recording'))
    await vi.waitFor(() => expect(bridge.meetings.start).toHaveBeenCalledWith(PROFILE, 7, ['microphone']))
  })

  it('names the provider that turns speech into text', async () => {
    chooseSpeech({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' })
    await mount()
    await openCard()
    await vi.waitFor(() => expect(card()!.textContent).toContain('Speech is sent to OpenAI to be turned into text.'))
  })

  it('without a dictation model, cannot start and offers Open Mousse', async () => {
    chooseSpeech(null)
    await mount()
    await openCard()
    await vi.waitFor(() => expect(card()!.textContent).toContain('Choose a dictation model in Mousse under Settings › Speech'))
    expect(button('Start recording')?.disabled).toBe(true)
    await click(button('Open Mousse'))
    expect(bridge.pill.openMousse).toHaveBeenCalled()
    expect(card()).toBeNull()
  })

  it('closes with Cancel or Esc, having recorded nothing', async () => {
    await mount()
    await openCard()
    await click(button('Cancel'))
    expect(card()).toBeNull()
    await openCard()
    await act(async () => { card()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(card()).toBeNull()
    expect(usePillStore.getState().mode).toBe('rest')
    expect(bridge.speech.claimMicrophone).not.toHaveBeenCalled()
    expect(bridge.meetings.start).not.toHaveBeenCalled()
  })

  it('asks again when confirmed computer audio went away before Start', async () => {
    await mount()
    await openCard()
    await cardReady()
    // The output goes after the card was read: the recorder's own check refuses Start.
    bridge.meetings.availability = { available: false, reason: 'No audio output device is available for computer audio.' }
    await click(button('Start recording'))
    await vi.waitFor(() => expect(card()?.querySelector('[role="alert"]')?.textContent).toBe('No audio output device is available for computer audio.'))
    expect(card()!.textContent).toContain('Only the microphone is recorded.')
    expect(bridge.meetings.start).not.toHaveBeenCalled()
    expect(mocks.openMicrophone).not.toHaveBeenCalled()
  })
})

describe('recording', () => {
  it('shows the recording, pauses, resumes, and after Stop the progress, then Notes ready with Open in Mousse', async () => {
    await mount()
    await startRecording()
    expect(bridge.meetings.start).toHaveBeenCalledWith(PROFILE, 7, ['microphone', 'computerAudio'])
    expect(bar()!.textContent).toContain('0:00')
    expect(bar()!.textContent).toContain('Recording')
    expect(host.querySelector('.pill-root')?.getAttribute('data-faded')).toBeNull()

    // A first piece is heard and turned into text when Pause closes it.
    await speak()
    await click(button('Pause'))
    await vi.waitFor(() => expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: paused'))
    expect(bridge.meetings.pause).toHaveBeenCalledTimes(1)
    expect(bar()!.textContent).toContain('Paused')
    await click(button('Resume'))
    await vi.waitFor(() => expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: recording'))
    expect(bridge.meetings.resume).toHaveBeenCalledTimes(1)

    // The last piece is still being turned into text when Stop is pressed. Every share shown after Stop is kept: it
    // counts that last piece from the start, so it never steps back.
    const { promise: heard, resolve: hear } = Promise.withResolvers<string>()
    mocks.transcribe.mockReturnValueOnce(heard)
    await speak()
    const shares: string[] = []
    const watch = new MutationObserver(() => {
      const share = host.querySelector('.pill-meeting-percent')?.textContent
      if (share && shares.at(-1) !== share) shares.push(share)
    })
    watch.observe(host, { subtree: true, childList: true, characterData: true })
    await click(button('Stop'))
    await vi.waitFor(() => expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: transcribing'))
    expect(bar()!.textContent).toContain('Transcribing')
    await vi.waitFor(() => expect(bar()!.textContent).toContain('50%'))
    expect(button('Stop')).toBeUndefined()

    await act(async () => hear('We agreed to ship on Friday.'))
    await vi.waitFor(() => expect(notice()?.textContent).toContain('Notes ready'))
    watch.disconnect()
    expect(shares).toEqual(['50%', '100%'])
    expect(bar()).toBeNull()
    const [record] = bridge.meetings.records.values()
    expect(record!.segments.map((segment) => [segment.source, segment.text])).toEqual([
      ['You', 'We agreed to ship on Friday.'],
      ['You', 'We agreed to ship on Friday.']
    ])
    expect(bridge.meetings.finish).toHaveBeenCalledWith(PROFILE, record!.id)

    await click(button('Open in Mousse'))
    expect(bridge.pill.openThread).toHaveBeenCalledWith('notes-1')
    expect(notice()).toBeNull()
  })

  it('keeps the recording sign after Stop until the microphone is closed (rule 8)', async () => {
    const { promise: closed, resolve: close } = Promise.withResolvers<void>()
    mocks.capturePcm.mockImplementation(async (stream: unknown, _rate: number, onSamples: (samples: Float32Array) => void) => {
      if (stream === mic.stream) receive = onSamples
      // The microphone's last samples are still on their way when Stop is pressed.
      return { flush: () => (stream === mic.stream ? closed : Promise.resolve()), close: () => undefined }
    })
    await mount()
    await startRecording()
    await click(button('Stop'))
    await vi.waitFor(() => expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: transcribing'))
    expect(bar()!.querySelector('[role="img"]')?.getAttribute('aria-label')).toContain('recording')
    expect(usePillStore.getState().signs.recording).toBe(true)

    await act(async () => close())
    await vi.waitFor(() => expect(notice()?.textContent).toContain('Notes ready'))
    expect(usePillStore.getState().signs.recording).toBe(false)
    expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
  })

  it('leaves a recording alone when Meeting notes is chosen again', async () => {
    await mount()
    await startRecording()
    await bridge.action('meeting-notes')
    expect(card()).toBeNull()
    expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: recording')
    expect(bridge.meetings.start).toHaveBeenCalledTimes(1)
    expect(bridge.speech.claimMicrophone).toHaveBeenCalledTimes(1)
  })

  it('shows main\'s refusal to hide the pill while recording', async () => {
    await mount()
    await startRecording()
    await bridge.hideRefused('Stop the meeting recording first')
    expect(notice()?.getAttribute('role')).toBe('alert')
    expect(notice()?.textContent).toContain('Stop the meeting recording first.')
    // The recording carries on and still shows.
    expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: recording')
  })

  it('keeps the recording on screen: Quick chat, voice chat and dictation say to stop it first', async () => {
    await mount()
    await startRecording()
    await bridge.action('voice-chat')
    expect(notice()?.textContent).toContain('Stop the meeting recording to use voice chat.')
    await bridge.action('quick-chat')
    expect(notice()?.textContent).toContain('Stop the meeting recording to use Quick chat.')
    await bridge.action('dictate')
    expect(notice()?.textContent).toContain('Stop the meeting recording to use dictation.')
    expect(usePillStore.getState().mode).toBe('meeting')
    expect(bridge.speech.claimMicrophone).toHaveBeenCalledTimes(1)
  })
})

describe('the microphone held by another use (rule 7)', () => {
  it('names the holder on the card and starts nothing', async () => {
    await mount()
    bridge.speech.claimMicrophone.mockResolvedValueOnce({ holder: 'dictation' })
    await openCard()
    await cardReady()
    await click(button('Start recording'))
    await vi.waitFor(() => expect(card()?.querySelector('[role="alert"]')?.textContent).toBe('Dictation is using the microphone. End it to record the meeting.'))
    expect(bridge.meetings.start).not.toHaveBeenCalled()
    expect(mocks.openMicrophone).not.toHaveBeenCalled()
  })

  it('says voice chat in the pill is running instead of opening the card', async () => {
    await mount()
    await act(async () => usePillStore.getState().setMode('voice'))
    await bridge.action('meeting-notes')
    expect(card()).toBeNull()
    expect(notice()?.textContent).toContain('Voice chat is using the microphone. End it to record a meeting.')
  })
})

describe('a meeting that stopped early', () => {
  const interrupted = (segments: MeetingDetail['segments']) => (meetings: ReturnType<typeof meetingsBridge>) => {
    const id = '00000000-0000-4000-8000-0000000000a9'
    meetings.records.set(id, { id, sources: ['microphone'], state: 'interrupted', startedAt: '2026-11-30T09:00:00.000Z', segments })
  }

  it('is offered even when a newer one that stopped with nothing heard came after it', async () => {
    await mount({
      before: (meetings) => {
        interrupted([{ start: 0, end: 4000, source: 'You', text: 'Let us start.' }])(meetings)
        // A Start that failed later leaves an empty interrupted record.
        const empty = '00000000-0000-4000-8000-0000000000b1'
        meetings.records.set(empty, { id: empty, sources: ['microphone'], state: 'interrupted', startedAt: '2026-11-30T11:00:00.000Z', segments: [] })
      }
    })
    await vi.waitFor(() => expect(notice()?.textContent).toContain('A meeting recording stopped early'))
    await click(button('Make notes from what was recorded'))
    expect(bridge.meetings.finish).toHaveBeenCalledWith(PROFILE, '00000000-0000-4000-8000-0000000000a9')
  })

  it('is offered when the pill opens, and Make notes finishes it into Notes ready', async () => {
    await mount({ before: interrupted([{ start: 0, end: 4000, source: 'You', text: 'Let us start.' }]) })
    await vi.waitFor(() => expect(notice()?.textContent).toContain('A meeting recording stopped early'))
    await click(button('Make notes from what was recorded'))
    expect(bridge.meetings.finish).toHaveBeenCalledWith(PROFILE, '00000000-0000-4000-8000-0000000000a9')
    await vi.waitFor(() => expect(notice()?.textContent).toContain('Notes ready'))
    await click(button('Open in Mousse'))
    expect(bridge.pill.openThread).toHaveBeenCalledWith('notes-9')
  })

  it('is not offered when nothing was heard, nor again once dismissed', async () => {
    await mount({ before: interrupted([]) })
    expect(notice()).toBeNull()
    act(() => root.unmount())
    stop()

    await mount({ before: interrupted([{ start: 0, end: 4000, source: 'You', text: 'Let us start.' }]) })
    await vi.waitFor(() => expect(notice()).not.toBeNull())
    await click(button('Dismiss'))
    act(() => root.unmount())
    stop()

    await mount({ before: interrupted([{ start: 0, end: 4000, source: 'You', text: 'Let us start.' }]) })
    expect(notice()).toBeNull()
    expect(bridge.meetings.finish).not.toHaveBeenCalled()
  })

  it('offers notes when the recording stops by itself, keeping what was heard', async () => {
    await mount()
    await startRecording()
    // A first piece is heard and saved when Pause closes it.
    await speak()
    await click(button('Pause'))
    await click(button('Resume'))
    await vi.waitFor(() => expect(barStatus()?.getAttribute('aria-label')).toBe('Meeting: recording'))
    // Then the recorder fails while it runs: the daemon could not take the next piece.
    bridge.meetings.append.mockRejectedValueOnce(new Error('The disk is full.'))
    await speak()
    await click(button('Pause'))
    await vi.waitFor(() => expect(notice()?.textContent).toContain('A meeting recording stopped early'))
    expect(notice()?.textContent).toContain('The disk is full.')
    expect(button('Make notes from what was recorded')).toBeTruthy()
    expect(bar()).toBeNull()
    expect(bridge.speech.releaseMicrophone).toHaveBeenCalledWith(7)
  })

  it('says why the recording stopped, without offering notes, when nothing was heard', async () => {
    await mount()
    await startRecording()
    bridge.meetings.append.mockRejectedValueOnce(new Error('The disk is full.'))
    await speak()
    await click(button('Pause'))
    await vi.waitFor(() => expect(notice()?.textContent).toContain('The disk is full.'))
    expect(notice()?.getAttribute('role')).toBe('alert')
    expect(button('Make notes from what was recorded')).toBeUndefined()
    expect(bar()).toBeNull()
  })
})
