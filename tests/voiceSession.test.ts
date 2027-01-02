import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'
import type { MousseSettings } from '../src/shared/settings'
import type { ChatMessage } from '../src/shared/types'
import type { MissingSpeech } from '../src/renderer/dictation/missingSpeech'
import { VoiceSession } from '../src/renderer/voice/VoiceSession'
import type { SpeechAttachments } from '../src/renderer/readAloud/speechText'
import type { SpokenSentence } from '../src/renderer/voice/unheard'
import { createThreadVoiceTarget } from '../src/renderer/voice/threadVoiceTarget'
import type { VoiceReply, VoiceTarget, VoiceTargetStatus } from '../src/renderer/voice/voiceTarget'
import type { StreamingReadOptions } from '../src/renderer/readAloud/readAloudStore'
import { VAD_FRAME_SAMPLES } from '../src/renderer/voice/vad'
import { useAppStore } from '../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../src/renderer/stores/botsStore'
import { AT } from './renderer/fakeBotsClient'

const mocks = vi.hoisted(() => ({
  openMicrophone: vi.fn(),
  capturePcm: vi.fn(),
  transcribeLocalSamples: vi.fn(),
  /** `ready`: speech to text also hears what is still being said, about once a second. */
  engine: 'loading' as 'loading' | 'ready',
  transcribeWithProvider: vi.fn(),
  transcribeOnRemoteComputer: vi.fn(),
  preferences: {} as Record<string, unknown>,
  startStreamingSpeaker: vi.fn(),
  selection: null as DictationSelection | null,
  ttsSelection: true as unknown,
  readAloudActiveKey: null as string | null,
  /** Whether a message the person chose is read aloud, and what follows it. */
  readAloudStatus: 'idle',
  readAloudChanged: (_now: { status: string }, _before: { status: string }) => {},
  holdLocalEngine: vi.fn(),
  /** Who speaks, as far as their voice tells: `null` for nobody can say. The real one is in tests/speech/firstVoice.test.ts. */
  speaker: 'first' as string | null,
  /** The waiting sound: how often it began, and whether it goes on. */
  waits: { begun: 0, on: false },
  sttPicker: vi.fn(),
  ttsPicker: vi.fn()
}))
vi.mock('../src/renderer/dictation/dictationStore', () => ({
  useDictationStore: { getState: () => ({ selection: mocks.selection, syncProfile() {}, openPicker: mocks.sttPicker }) }
}))
vi.mock('../src/renderer/dictation/microphone', () => ({ openMicrophone: mocks.openMicrophone }))
vi.mock('../src/renderer/dictation/pcmCapture', () => ({ capturePcm: mocks.capturePcm }))
vi.mock('../src/renderer/dictation/localEngine', () => ({ transcribeLocalSamples: mocks.transcribeLocalSamples, localEngineState: () => mocks.engine, warmLocalEngine() {} }))
vi.mock('../src/renderer/dictation/providerEngine', async (original) => ({ ...await original<object>(), transcribeWithProvider: mocks.transcribeWithProvider }))
vi.mock('../src/renderer/speech/remoteSpeechClient', () => ({ transcribeOnRemoteComputer: mocks.transcribeOnRemoteComputer }))
vi.mock('../src/renderer/speech/firstVoice', () => ({
  FirstVoice: class {
    known: string | null = null
    hear() {}
    end() { return mocks.speaker }
    isFirst(who: string | null) { return !this.known || who === this.known }
    othersTalk() { return Boolean(this.known && mocks.speaker && mocks.speaker !== this.known) }
    took(who: string | null) { this.known ??= who }
  }
}))
vi.mock('../src/renderer/voice/waitingSound', () => ({
  playWaitingSound: () => {
    Object.assign(mocks.waits, { begun: mocks.waits.begun + 1, on: true })
    return () => { mocks.waits.on = false }
  }
}))
vi.mock('../src/renderer/voice/streamingSpeaker', () => ({ startStreamingSpeaker: mocks.startStreamingSpeaker }))
vi.mock('../src/renderer/readAloud/readAloudStore', () => ({
  useReadAloudStore: {
    getState: () => ({ selection: mocks.ttsSelection, activeKey: mocks.readAloudActiveKey, status: mocks.readAloudStatus, syncProfile() {}, openPicker: mocks.ttsPicker }),
    subscribe: (listener: typeof mocks.readAloudChanged) => { mocks.readAloudChanged = listener; return () => { mocks.readAloudChanged = () => {} } }
  }
}))
vi.mock('../src/renderer/readAloud/localEngine', () => ({ holdLocalEngine: mocks.holdLocalEngine }))
vi.mock('../src/renderer/speech/speechPreferences', () => ({
  currentSpeechPreferences: () => ({ reduceNoise: true, gone: {}, vocabulary: [], ...mocks.preferences }),
  voiceFor: () => 'warm-voice',
  takeSettingsSpeed: (settings: MousseSettings) => { Object.assign(mocks.preferences, settings.speech) }
}))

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
    expect(probabilities.length).toBeLessThanOrEqual(this.pending)
    this.pending -= probabilities.length
    this.emit({ type: 'probabilities', values: Float32Array.from(probabilities) })
  }

  private emit(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

function fakeTarget(conversation: () => ReturnType<VoiceTarget['conversation']> = () => null) {
  const replies = new Set<(value: VoiceReply) => void>()
  const ends = new Set<(turnId: string, error?: string, attachments?: SpeechAttachments) => void>()
  const statuses = new Set<() => void>()
  const finals = new Set<(rowId: string, final: true | 'end') => void>()
  let status: VoiceTargetStatus = { card: false, awaiting: false }
  const setStatus = (next: Partial<VoiceTargetStatus>): void => {
    status = { ...status, ...next }
    for (const listener of statuses) listener()
  }
  const target: VoiceTarget = {
    send: vi.fn(async () => { status = { ...status, awaiting: true } }),
    noteHeard: vi.fn(async () => {}),
    onReply: (listener) => { replies.add(listener); return () => { replies.delete(listener) } },
    onRowFinal: (listener) => { finals.add(listener); return () => { finals.delete(listener) } },
    onTurnEnd: (listener) => { ends.add(listener); return () => { ends.delete(listener) } },
    status: () => status,
    onStatus: (listener) => { statuses.add(listener); return () => { statuses.delete(listener) } },
    conversation
  }
  return {
    target,
    setStatus,
    reply: (text: string, turnId = 'reply', rowId = turnId) => {
      for (const listener of replies) listener({ turnId, rowId, text, threadId: 'thread' })
    },
    /** The row as it was posted: nothing more of it comes. */
    posted: (text: string, turnId = 'reply', rowId = turnId) => {
      for (const listener of replies) listener({ turnId, rowId, text, final: 'end', threadId: 'thread' })
      for (const listener of finals) listener(rowId, 'end')
    },
    tool: (turnId = 'reply', rowId = `${turnId}:tool`) => {
      for (const listener of replies) listener({ turnId, rowId, text: '', kind: 'tool', threadId: 'thread' })
    },
    end: (turnId = 'reply', error?: string, attachments?: SpeechAttachments) => {
      status = { ...status, awaiting: false }
      for (const listener of ends) listener(turnId, error, attachments)
    }
  }
}

let chat: ReturnType<typeof fakeTarget>
let session: VoiceSession | undefined
let receive: (samples: Float32Array) => void
let track: { enabled: boolean }
let abortAudio: ReturnType<typeof vi.fn>
let finishAudio: ReturnType<typeof vi.fn>
let appendAudio: ReturnType<typeof vi.fn>
let pauseAudio: ReturnType<typeof vi.fn>
let setHighlightKeyAudio: ReturnType<typeof vi.fn>
/** What came out of the speakers of the reply being said (`StreamingSpeaker.heard`). */
let heardAudio: SpokenSentence[]
let audio: StreamingReadOptions
/** Every notice said aloud, in order. */
let notices: Array<{ line: string; finish: () => void }>
let mic: { stop: ReturnType<typeof vi.fn>; stream: MediaStream; levels: { value: number }; drain: ReturnType<typeof vi.fn>; setEnabled: (enabled: boolean) => void }
const closePcm = vi.fn()
/** Audio the worklet captured but has not delivered yet. */
const captureBuffer: Float32Array[] = []
const releaseMicrophone = vi.fn(async () => {})
const claimMicrophone = vi.fn(async () => ({ token: 7 }))
const voiceConversation = vi.fn(async () => {})
/** Windows hear a changed setting here (`settings.onChanged`). */
let settingsListeners = new Set<(settings: MousseSettings) => void>()
const changePause = (endOfTurnMs: number) => {
  for (const listener of settingsListeners) listener({ pill: { voice: { endOfTurnMs } } } as MousseSettings)
}
/** What this computer has saved, as the service keeps it. */
let saved: MousseSettings
const saveSettings = vi.fn<(patch: { speech?: object; pill?: { voice?: object } }) => Promise<MousseSettings>>()
/** What an agent's voice tool asks reaches the window here, and its answers go out here. */
let voiceAskListeners = new Set<(ask: unknown) => void>()
const onVoiceAsk = (cb: (ask: unknown) => void) => {
  voiceAskListeners.add(cb)
  return () => { voiceAskListeners.delete(cb) }
}
const askVoiceChat = (ask: object) => { for (const listener of voiceAskListeners) listener({ askId: 'ask-1', ...ask }) }
const request = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  captureBuffer.length = 0
  useAppStore.setState({ profileId: 'profile' })
  chat = fakeTarget()
  track = { enabled: true }
  mic = {
    stream: { getAudioTracks: () => [track] } as unknown as MediaStream,
    stop: vi.fn(),
    levels: { value: 0 },
    drain: vi.fn(async () => {}),
    // The real microphone also turns off the device that feeds its processing (tests/speech/microphoneIsolation.test.ts).
    setEnabled: (enabled) => { track.enabled = enabled }
  }
  mocks.selection = { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' }
  mocks.engine = 'loading'
  mocks.speaker = 'first'
  mocks.ttsSelection = true
  mocks.preferences = {}
  mocks.readAloudActiveKey = null
  mocks.readAloudStatus = 'idle'
  claimMicrophone.mockResolvedValue({ token: 7 })
  voiceAskListeners = new Set()
  saved = { pill: { enabled: false, voice: { endOfTurnMs: 800, processingCues: true } } } as MousseSettings
  saveSettings.mockImplementation(async ({ speech, pill }) => {
    saved = { ...saved, speech: { ...saved.speech, ...speech }, pill: { ...saved.pill, voice: { ...saved.pill?.voice, ...pill?.voice } } } as MousseSettings
    return saved
  })
  request.mockResolvedValue({ taken: true })
  settingsListeners = new Set()
  vi.stubGlobal('window', { mousse: { speech: { claimMicrophone, releaseMicrophone, voiceConversation, onVoiceAsk }, platformRequest: { request }, settings: {
    set: saveSettings,
    onChanged: (listener: (settings: MousseSettings) => void) => {
      settingsListeners.add(listener)
      return () => { settingsListeners.delete(listener) }
    }
  } } })
  vi.stubGlobal('Worker', VadWorker)
  vi.stubGlobal('AudioContext', class { close = async () => {} })
  mocks.openMicrophone.mockResolvedValue(mic)
  mocks.capturePcm.mockImplementation(async (_stream, _rate, onSamples) => {
    receive = onSamples
    // Delivers audio still in the capture buffer, as the worklet does on a flush.
    return {
      close: closePcm,
      flush: async () => {
        const batch = captureBuffer.splice(0)
        for (const samples of batch) onSamples(samples)
      }
    }
  })
  mocks.transcribeLocalSamples.mockResolvedValue('  Hello there. ')
  mocks.transcribeWithProvider.mockReset().mockResolvedValue('Provider words')
  heardAudio = []
  notices = []
  Object.assign(mocks.waits, { begun: 0, on: false })
  mocks.startStreamingSpeaker.mockImplementation((key, _thread, options) => {
    const { promise: done, resolve } = Promise.withResolvers<void>()
    if (key === 'voice-notice') {
      queueMicrotask(() => options.onPlaying())
      return { done, abort: resolve, append: (line: string) => { notices.push({ line, finish: resolve }) }, finish: () => {} }
    }
    audio = options
    abortAudio = vi.fn(() => resolve())
    finishAudio = vi.fn(() => resolve())
    appendAudio = vi.fn()
    pauseAudio = vi.fn()
    setHighlightKeyAudio = vi.fn()
    return { done, whole: () => true, signal: new AbortController().signal, append: appendAudio, setHighlightKey: setHighlightKeyAudio, abort: abortAudio, setPaused: pauseAudio, finish: finishAudio, heard: () => heardAudio }
  })
})

afterEach(() => {
  session?.end()
  session = undefined
  setBotsClient(null)
  useAppStore.setState(useAppStore.getInitialState(), true)
  useBotsStore.setState(useBotsStore.getInitialState(), true)
  vi.unstubAllGlobals()
})

async function start(): Promise<VoiceSession> {
  session = new VoiceSession({ target: chat.target, onChange: vi.fn() })
  await expect(session.start()).resolves.toBe(true)
  return session
}

function frames(count: number, probability: number, level = probability ? 0.25 : 0): void {
  for (let offset = 0; offset < count; offset += 2) {
    const pcm = new Float32Array(Math.min(count - offset, 2) * VAD_FRAME_SAMPLES).fill(level)
    const previous = VadWorker.current.pending
    receive(pcm)
    const accepted = VadWorker.current.pending - previous
    if (accepted) VadWorker.current.score(new Array(accepted).fill(probability))
  }
}

it('waits on Send now for the microphone to let out the end of the turn, which the turn keeps', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  const drained = Promise.withResolvers<void>()
  mic.drain.mockReturnValueOnce(drained.promise)
  const session = await start()
  frames(5, 0.9)
  session.sendNow()
  // What arrives while the microphone drains is the end of this turn, not the start of the next.
  frames(2, 0.9)
  frames(25, 0)
  expect(mocks.transcribeWithProvider).not.toHaveBeenCalled()
  drained.resolve()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Provider words', { spoken: true, requestId: expect.any(String) }))
  expect(mocks.transcribeWithProvider).toHaveBeenCalledWith('openai', 'whisper-1', expect.anything(), 16_000)
  expect(mocks.transcribeWithProvider.mock.calls[0][2].length).toBeGreaterThan(5 * VAD_FRAME_SAMPLES)
})

/** Lets the capture buffer flush that playback starts, as it does a few milliseconds in. */
async function afterFlush(): Promise<void> {
  for (let tick = 0; tick < 5; tick++) await Promise.resolve()
}

it.each([
  ['listening', { gone: { dictation: 'node_gone' } }, mocks.sttPicker, mocks.ttsPicker],
  ['speaking', { gone: { readAloud: 'node_gone' } }, mocks.ttsPicker, mocks.sttPicker]
])('asks for a model instead of using the online one left from before a computer that is gone did the %s', async (_kind, left, asks, other) => {
  asks.mockClear()
  other.mockClear()
  mocks.preferences = left
  mocks.selection = { source: 'provider', providerId: 'openrouter', modelId: 'scribe', label: 'Scribe' }
  mocks.ttsSelection = { source: 'provider', providerId: 'openrouter', modelId: 'kokoro', label: 'Kokoro' }
  mocks.openMicrophone.mockClear()
  try {
    const refused = new VoiceSession({ target: chat.target, onChange: () => undefined })
    expect(await refused.start()).toBe(false)
    expect(asks).toHaveBeenCalledTimes(1)
    expect(other).not.toHaveBeenCalled()
    expect(mocks.openMicrophone).not.toHaveBeenCalled()
  } finally {
    mocks.preferences = {}
  }
})

it('mutes the track at once, sends what was already said, and ignores VAD results already on the way', async () => {
  const session = await start()
  frames(5, 0.9)
  receive(new Float32Array(VAD_FRAME_SAMPLES).fill(0.2))
  session.setMuted(true)
  expect(track.enabled).toBe(false)
  expect(session.snapshot.state).toBe('muted')
  session.setMuted(false)
  expect(track.enabled).toBe(true)
  VadWorker.current.score([0.9])
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledTimes(2))
})

// A frame is 32 ms, so the default pause (800 ms) is 25 quiet frames, 500 ms is 16 and 1500 ms is 47.
it.each([
  { change: 'a longer pause before the person speaks', before: () => changePause(1500), during: () => {}, quiet: 46 },
  { change: 'a longer pause during the silence itself', before: () => {}, during: () => changePause(1500), quiet: 46 },
  { change: 'a shorter pause before the person speaks', before: () => changePause(500), during: () => {}, quiet: 15 },
  { change: 'a shorter pause during the silence itself', before: () => {}, during: () => changePause(500), quiet: 15 }
])('ends the turn after the pause chosen while voice chat is open: $change', async ({ before, during, quiet }) => {
  const session = await start()
  before()
  frames(6, 0.9)
  frames(10, 0)
  during()
  frames(quiet - 10, 0)
  // Still the person's turn one frame before the chosen pause is over.
  expect(session.snapshot.state).toBe('hearing')
  frames(1, 0)
  expect(session.snapshot.state).toBe('thinking')
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
})

it('uses a pause changed while voice chat was still opening, and stops following it once voice chat ends', async () => {
  session = new VoiceSession({ target: chat.target, settings: { endOfTurnMs: 800 }, onChange: vi.fn() })
  const opened = Promise.withResolvers<typeof mic>()
  mocks.openMicrophone.mockReturnValueOnce(opened.promise)
  const started = session.start()
  changePause(1500)
  opened.resolve(mic)
  await expect(started).resolves.toBe(true)
  frames(6, 0.9)
  frames(46, 0)
  expect(session.snapshot.state).toBe('hearing')
  frames(1, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  session.end()
  expect(settingsListeners.size).toBe(0)
})

it('ends and says why when its microphone is gone for good, and still sends what was said before', async () => {
  const session = await start()
  mocks.transcribeLocalSamples.mockResolvedValueOnce('The last thing')
  frames(12, 0.9)
  mocks.openMicrophone.mock.lastCall![0].onLost(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
  expect(session.snapshot).toMatchObject({ state: 'ended', error: expect.any(String) })
  expect(mic.stop).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('The last thing', expect.anything()))
})

describe('what the agent asks of the voice chat', () => {
  const inThread = async () => {
    chat = fakeTarget(() => ({ threadId: 'thread' }))
    mocks.preferences = { speed: 1 }
    return start()
  }
  const answers = () => request.mock.calls.map(([method, params]) => [method, params.askId, params.values])

  it('answers with how this device is set, changing nothing', async () => {
    await inThread()
    askVoiceChat({ threadId: 'thread' })
    await vi.waitFor(() => expect(answers()).toEqual([['threads.voiceAnswer', 'ask-1', { speed: 1, processingCues: true, endOfTurnMs: 800 }]]))
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('keeps a new speed and pause here, uses them in the open chat, and answers with what was saved', async () => {
    const session = await inThread()
    askVoiceChat({ threadId: 'thread', set: { speed: 2, endOfTurnMs: 1500 } })
    await vi.waitFor(() => expect(answers()).toEqual([['threads.voiceAnswer', 'ask-1', { speed: 2, processingCues: true, endOfTurnMs: 1500 }]]))
    expect(saved).toMatchObject({ speech: { speed: 2 }, pill: { voice: { endOfTurnMs: 1500, processingCues: true } } })
    frames(6, 0.9)
    frames(46, 0)
    expect(session.snapshot.state).toBe('hearing')
    frames(1, 0)
    expect(session.snapshot.state).toBe('thinking')
  })

  it.each([
    ['what cannot be saved', () => saveSettings.mockRejectedValueOnce(new Error('disk full')), { speed: 2 }],
    ['a value it does not have', () => {}, { speed: 9 }]
  ])('does not answer %s', async (_what, before, set) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await inThread()
    before()
    askVoiceChat({ threadId: 'thread', set })
    askVoiceChat({ threadId: 'thread', askId: 'ask-2' })
    await vi.waitFor(() => expect(answers()).toEqual([['threads.voiceAnswer', 'ask-2', { speed: 1, processingCues: true, endOfTurnMs: 800 }]]))
  })

  it('turns the waiting sound off and on while a reply is awaited', async () => {
    await inThread()
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    expect(mocks.waits.on).toBe(true)
    askVoiceChat({ threadId: 'thread', set: { processingCues: false } })
    await vi.waitFor(() => expect(answers()).toHaveLength(1))
    expect(mocks.waits.on).toBe(false)
    askVoiceChat({ threadId: 'thread', askId: 'ask-2', set: { processingCues: true } })
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expect(mocks.waits.on).toBe(true)
  })
})

it('keeps the claim until a device that opens after End has stopped', async () => {
  session = new VoiceSession({ target: chat.target, onChange: vi.fn() })
  const opened = Promise.withResolvers<typeof mic>()
  mocks.openMicrophone.mockReturnValueOnce(opened.promise)
  const started = session.start()
  await vi.waitFor(() => expect(mocks.openMicrophone).toHaveBeenCalledOnce())
  session.end()
  expect(releaseMicrophone).not.toHaveBeenCalled()
  opened.resolve(mic)
  await expect(started).resolves.toBe(false)
  expect(mic.stop).toHaveBeenCalledOnce()
  expect(releaseMicrophone).toHaveBeenCalledWith(7)
  expect(mocks.capturePcm).not.toHaveBeenCalled()
})

it.each([
  { heard: 'Wait, one more thing.', stops: true },
  { heard: '', stops: false }
])('pauses a reply for speech over it with nothing to turn on, then stops it only for real words ($heard)', async ({ heard, stops }) => {
  mocks.transcribeLocalSamples.mockResolvedValue(heard)
  await start()
  chat.reply('Here is the answer, and it goes on for a while.')
  audio.onPlaying?.()
  await afterFlush()
  // The microphone stays open over the reply: echo cancellation keeps the reply's own voice out.
  expect(track.enabled).toBe(true)
  frames(12, 0.9)
  expect(pauseAudio).toHaveBeenCalledWith(true)
  frames(25, 0)
  if (stops) {
    await vi.waitFor(() => expect(abortAudio).toHaveBeenCalled())
  } else {
    await vi.waitFor(() => expect(pauseAudio).toHaveBeenLastCalledWith(false))
    expect(abortAudio).not.toHaveBeenCalled()
  }
})

it.each([
  { from: 'a model on this computer', selection: { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' } },
  { from: 'an online model', selection: { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' } }
])('sends a turn with the names the person listed ($from)', async ({ selection }) => {
  mocks.selection = selection
  mocks.preferences = { vocabulary: [{ term: 'Tailscale', soundsLike: [] }] }
  mocks.transcribeLocalSamples.mockResolvedValue('Connect through Tailskill, um, first.')
  mocks.transcribeWithProvider.mockResolvedValue('Connect through Tailskill, um, first.')
  await start()
  frames(12, 0.9)
  frames(25, 0)
  // Only the name changes: a voice turn keeps the words as they were said.
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Connect through Tailscale, um, first.', expect.anything()))
})

it.each([
  { heard: 'Okay.', does: 'lets the reply go on' },
  { heard: 'Wait.', does: 'stops the reply' }
])('"$heard" over a reply $does, also when a listed name has that spelling, and is never sent', async ({ heard }) => {
  mocks.preferences = { vocabulary: [{ term: 'Okta', soundsLike: ['okay'] }, { term: 'Wade', soundsLike: ['wait'] }] }
  mocks.transcribeLocalSamples.mockResolvedValue(heard)
  await start()
  chat.reply('Here is the answer, and it goes on for a while.')
  audio.onPlaying?.()
  await afterFlush()
  frames(12, 0.9)
  frames(25, 0)
  if (heard === 'Wait.') await vi.waitFor(() => expect(abortAudio).toHaveBeenCalled())
  else await vi.waitFor(() => expect(pauseAudio).toHaveBeenLastCalledWith(false))
  expect(chat.target.send).not.toHaveBeenCalled()
})

it.each([
  { heard: 'Okay, okay.', shown: 'Okta, Okta.', stops: false },
  { heard: 'Wait.', shown: 'Wade.', stops: true }
])('words still being said count as heard while the listed names are shown ($heard)', async ({ heard, shown, stops }) => {
  mocks.preferences = { vocabulary: [{ term: 'Okta', soundsLike: ['okay'] }, { term: 'Wade', soundsLike: ['wait'] }] }
  mocks.transcribeLocalSamples.mockResolvedValue(heard)
  await start()
  chat.reply('Here is the answer, and it goes on for a while.')
  audio.onPlaying?.()
  await afterFlush()
  // Long enough for a first piece, then a pause that ends the piece but not the turn.
  frames(110, 0.9)
  frames(12, 0)
  await vi.waitFor(() => expect(session!.snapshot.words?.settled).toBe(shown))
  expect(abortAudio.mock.calls.length > 0).toBe(stops)
  expect(chat.target.send).not.toHaveBeenCalled()
})

it('closes after the closing reply finishes playing when its agent ends voice chat, and ignores the ones of other conversations', async () => {
  chat = fakeTarget(() => ({ threadId: 'thread' }))
  let finishSpeaker!: () => void
  mocks.startStreamingSpeaker.mockImplementationOnce((_key, _thread, options) => {
    audio = options
    const { promise: done, resolve } = Promise.withResolvers<void>()
    finishSpeaker = resolve
    abortAudio = vi.fn(() => resolve())
    finishAudio = vi.fn()
    appendAudio = vi.fn()
    pauseAudio = vi.fn()
    setHighlightKeyAudio = vi.fn()
    return { done, whole: () => true, signal: new AbortController().signal, append: appendAudio, setHighlightKey: setHighlightKeyAudio, abort: abortAudio, setPaused: pauseAudio, finish: finishAudio, heard: () => heardAudio }
  })
  const snapshots: string[] = []
  session = new VoiceSession({ target: chat.target, onChange: (snap) => snapshots.push(snap.state), endGraceMs: 0 })
  await expect(session.start()).resolves.toBe(true)

  // Another conversation's agent changes nothing here, and is not answered.
  askVoiceChat({ threadId: 'other-thread', end: true })
  askVoiceChat({ botId: 'other-bot', set: { speed: 2 } })
  await turned()
  expect(session.snapshot.state).toBe('listening')
  expect(saveSettings).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()

  // Simulate a turn in progress, then the ask arrives before the closing reply finishes.
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  askVoiceChat({ threadId: 'thread', end: true })
  expect(track.enabled).toBe(false)

  chat.reply('Closing voice mode.', 'turn-2')
  audio.onPlaying?.()
  chat.end('turn-2')
  expect(finishAudio).toHaveBeenCalledOnce()
  // Still speaking the closing words; has not ended yet.
  expect(session.snapshot.state).toBe('speaking')
  expect(releaseMicrophone).not.toHaveBeenCalled()

  finishSpeaker()
  await vi.waitFor(() => expect(session!.snapshot.state).toBe('ended'))
  expect(session.snapshot.error).toBeUndefined()
  expect(mic.stop).toHaveBeenCalledOnce()
  expect(releaseMicrophone).toHaveBeenCalledWith(7)
})

it('speaks unmentioned end-of-turn attachments on both prose and attachment-only turns, and skips mentioned ones', async () => {
  await start()
  // Prose turn with unmentioned file attachment appends ref before finishing.
  chat.reply('Here is the summary.', 't1')
  chat.end('t1', undefined, { files: 1 })
  expect(appendAudio).toHaveBeenLastCalledWith("There's a file attached in chat for your reference.", 'synthetic')
  expect(finishAudio).toHaveBeenCalledTimes(1)

  // Attachment-only turn opens a fresh speaker and speaks the reference.
  mocks.startStreamingSpeaker.mockClear()
  chat.end('t2', undefined, { applets: ['Timer'] })
  expect(mocks.startStreamingSpeaker).toHaveBeenCalledOnce()
  expect(appendAudio).toHaveBeenLastCalledWith('The Timer applet is in chat for your reference.', 'synthetic')
  expect(finishAudio).toHaveBeenCalledTimes(1)

  // Already-mentioned attachment is skipped.
  mocks.startStreamingSpeaker.mockClear()
  chat.reply("I've attached the report file below.", 't3')
  chat.end('t3', undefined, { files: 1 })
  expect(appendAudio).toHaveBeenLastCalledWith("I've attached the report file below.")
})

it('never gives the voice a chat-only block, wherever the reply is cut or a tool falls, and says no reference for it', async () => {
  await start()
  const reply = "I've put the email in chat.\n\n````Chat-Only\nsecret\n\n```sh\nsecret\n```\n\nsecret\n````\n\nAnything else?"
  const given: string[] = []
  const speaker = mocks.startStreamingSpeaker.getMockImplementation()!
  mocks.startStreamingSpeaker.mockImplementation((...args) => {
    const started = speaker(...args)
    started.append.mockImplementation((text: string, kind?: string) => { if (!kind) given.push(text) })
    return started
  })
  for (let cut = 0; cut <= reply.length; cut++) {
    given.length = 0
    const turn = `t${cut}`
    chat.reply(reply.slice(0, cut), turn)
    // A tool between the two parts pauses or ends the speaker; the row then grows with the block already open.
    if (cut % 2) chat.tool(turn)
    chat.reply(reply, turn)
    chat.end(turn)
    const words = given.join('').replace(/<!--.*?-->/g, '').replace(/\s+/g, ' ').trim()
    expect(words, `cut at ${cut}`).toBe("I've put the email in chat. Anything else?")
  }

  // A reply that is only a block opens no voice at all.
  mocks.startStreamingSpeaker.mockClear()
  chat.reply('```chat-only\nsecret\n```', 'only')
  chat.end('only')
  expect(mocks.startStreamingSpeaker).not.toHaveBeenCalled()
})

it('a message posted otherwise than it was written: what was not said of it is said, and its last sentence needs no more to come', async () => {
  await start()
  chat.reply('Two flats fit. The first is', 't1', 'r1')
  chat.tool('t1')
  heardAudio = [{ text: 'Two flats fit.', heard: 'whole' }]
  chat.posted('Two flats fit.\n\nWhich one do you want', 't1', 'r1')
  expect(appendAudio.mock.calls.flat().join(' ')).toContain('Which one do you want')
  expect(appendAudio.mock.calls.flat().join(' ')).not.toContain('Two flats fit')
  expect(finishAudio).toHaveBeenCalled()
})

it('switches highlight key when a new row initially arrives empty and later receives text', async () => {
  await start()
  chat.reply('First row.', 't1', 'r1')
  expect(audio.highlightKey).toBe('message:r1')
  chat.reply('', 't1', 'r2')
  expect(setHighlightKeyAudio).not.toHaveBeenCalled()
  chat.reply('Second row.', 't1', 'r2')
  expect(appendAudio).toHaveBeenCalledWith('', 'tool')
  expect(setHighlightKeyAudio).toHaveBeenCalledWith('message:r2')
  expect(appendAudio).toHaveBeenLastCalledWith('Second row.')
})

it('still ends cleanly when a closing turn finishes with no spoken reply', async () => {
  chat = fakeTarget(() => ({ threadId: 'thread' }))
  session = new VoiceSession({ target: chat.target, onChange: vi.fn(), endGraceMs: 0 })
  await expect(session.start()).resolves.toBe(true)
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  askVoiceChat({ threadId: 'thread', end: true })
  chat.end('turn-2')
  await vi.waitFor(() => expect(session!.snapshot.state).toBe('ended'))
  expect(session.snapshot.error).toBeUndefined()
  expect(releaseMicrophone).toHaveBeenCalledWith(7)
})

/** One utterance: speech, then the pause that ends it. */
function say(words: string | Promise<string>): void {
  mocks.transcribeLocalSamples.mockReturnValueOnce(Promise.resolve(words))
  frames(12, 0.9)
  frames(25, 0)
}
const sentWords = () => vi.mocked(chat.target.send).mock.calls.map(([words]) => words)
/** A reply comes out of the speakers. */
async function playing(text = 'Here is the answer, and it goes on for a while.'): Promise<void> {
  chat.reply(text)
  audio.onPlaying?.()
  await afterFlush()
}
const turned = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('what is said over a reply', () => {
  it.each(['No.', 'Yes.', 'Maria', 'And tomorrow?'])('"%s" is for the agent: the reply stops for good and the words are sent once', async (words) => {
    await start()
    await playing()
    say(words)
    expect(session!.snapshot.state).toBe('thinking')
    await vi.waitFor(() => expect(sentWords()).toEqual([words]))
    expect(abortAudio).toHaveBeenCalled()
    chat.reply('Here is the answer, and it goes on for a while. More of the old one.')
    expect(mocks.startStreamingSpeaker).toHaveBeenCalledOnce()
  })

  it.each(['Okay.', 'Mhm', 'uh huh', '[music]', ''])('"%s" lets it carry on and sends nothing', async (words) => {
    await start()
    await playing()
    say(words)
    await vi.waitFor(() => expect(pauseAudio).toHaveBeenLastCalledWith(false))
    expect(abortAudio).not.toHaveBeenCalled()
    expect(sentWords()).toEqual([])
    expect(session!.snapshot.state).toBe('speaking')
  })

  it('a reply whose next words are still to come is not being said, until they are', async () => {
    const session = await start()
    chat.setStatus({ awaiting: true })
    await playing('Let me look.')
    audio.onIdle?.()
    // The usual gap between two pieces of its audio.
    expect(session.snapshot.state).toBe('speaking')
    await vi.waitFor(() => expect(session.snapshot.state).toBe('thinking'))
    audio.onPlaying?.()
    expect(session.snapshot.state).toBe('speaking')
    expect(abortAudio).not.toHaveBeenCalled()
  })

  it('noise that stops it again and again, also before its first sound, never costs it or the rest that is still being written', async () => {
    const session = await start()
    chat.setStatus({ awaiting: true })
    chat.reply('Here is the answer,')
    const voice = { abort: abortAudio, append: appendAudio, pause: pauseAudio }
    const heard = Promise.withResolvers<string>()
    mocks.transcribeLocalSamples.mockReturnValueOnce(heard.promise)
    // A creak: too short to be shown as speech, but it may be a word.
    frames(3, 0.6)
    frames(25, 0)
    audio.onPlaying?.()
    await turned()
    expect(voice.pause.mock.calls).toEqual([[true]])
    chat.reply('Here is the answer, and it goes on for a while.')
    heard.resolve('')
    await vi.waitFor(() => expect(session.snapshot.state).toBe('speaking'))
    for (let stop = 0; stop < 2; stop++) {
      say('')
      expect(session.snapshot.state).toBe('thinking')
      await vi.waitFor(() => expect(session.snapshot.state).toBe('speaking'))
    }
    expect(voice.pause.mock.calls.flat()).toEqual([true, false, true, false, true, false])
    expect(voice.append.mock.calls.flat()).toEqual(['Here is the answer,', ' and it goes on for a while.'])
    expect(voice.abort).not.toHaveBeenCalled()
    expect(mocks.startStreamingSpeaker).toHaveBeenCalledOnce()
    expect(sentWords()).toEqual([])
  })

  it.each([
    ['by a tap', (session: VoiceSession) => session.interrupt()],
    ['by End', (session: VoiceSession) => session.end()]
  ])('noise decided after the reply was stopped (%s) does not bring it back', async (_what, stop) => {
    const session = await start()
    await playing()
    const heard = Promise.withResolvers<string>()
    say(heard.promise)
    stop(session)
    pauseAudio.mockClear()
    heard.resolve('')
    await turned()
    expect(abortAudio).toHaveBeenCalled()
    expect(pauseAudio).not.toHaveBeenCalledWith(false)
    expect(session.snapshot.state).not.toBe('speaking')
  })

  describe('a sound that goes on, such as people talking far away', () => {
    beforeEach(() => { mocks.engine = 'ready' })
    /** About `seconds` of it, with time for speech to text to hear each part. */
    const sounds = async (seconds: number) => {
      for (let part = 0; part < seconds * 4; part++) {
        frames(8, 0.9)
        await turned()
      }
    }

    it.each([
      ['in the middle of the reply', false],
      ['from before its first sound', true]
    ])('%s: with no words in it, the reply plays on under it and is not paused again', async (_when, before) => {
      const session = await start()
      mocks.transcribeLocalSamples.mockResolvedValue('')
      if (before) await sounds(0.5)
      await playing()
      if (!before) await sounds(0.5)
      expect(session.snapshot.state).toBe('hearing')
      expect(pauseAudio.mock.calls).toEqual([[true]])
      await sounds(8)
      expect(session.snapshot.state).toBe('speaking')
      frames(25, 0)
      await turned()
      expect(pauseAudio.mock.calls).toEqual([[true], [false]])
      expect(session.snapshot.state).toBe('speaking')
      expect(abortAudio).not.toHaveBeenCalled()
      expect(sentWords()).toEqual([])
    })

    it('words said after a while of it pause the reply at once, stop it and are sent once', async () => {
      const session = await start()
      mocks.transcribeLocalSamples.mockResolvedValue('')
      await playing()
      await sounds(3)
      expect(session.snapshot.state).toBe('speaking')
      mocks.transcribeLocalSamples.mockResolvedValue('Can you check tomorrow')
      while (pauseAudio.mock.lastCall![0] === false) await sounds(0.25)
      expect(session.snapshot.state).toBe('hearing')
      frames(25, 0)
      await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
      expect(sentWords()[0]).toContain('Can you check tomorrow')
      expect(abortAudio).toHaveBeenCalled()
      expect(session.snapshot.state).toBe('thinking')
    })

    it.each(['Okay.', 'Stop.'])('"%s" said over the reply is still no message, though the reply plays on under it', async (words) => {
      const session = await start()
      chat.setStatus({ awaiting: true })
      await playing()
      mocks.transcribeLocalSamples.mockResolvedValue(words)
      await sounds(3)
      frames(25, 0)
      await turned()
      expect(sentWords()).toEqual([])
      expect(abortAudio).toHaveBeenCalledTimes(words === 'Stop.' ? 1 : 0)
      expect(session.snapshot.state).toBe(words === 'Stop.' ? 'listening' : 'speaking')
    })

    it.each(['', 'Okay.'])('a reply that ends under it ("%s") leaves voice chat listening, with nothing sent', async (words) => {
      const session = await start()
      mocks.transcribeLocalSamples.mockResolvedValue(words)
      await playing()
      await sounds(3)
      chat.end()
      await turned()
      frames(25, 0)
      await turned()
      expect(sentWords()).toEqual([])
      expect(session.snapshot.state).toBe('listening')
    })
  })

  describe('speech to text that gives no answer for a long time', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
      mocks.transcribeWithProvider.mockRejectedValue({ details: { status: 429 } })
    })
    afterEach(() => { vi.useRealTimers() })

    /** Something said over a reply, and the service refusing it as one request too many. */
    const refused = async () => {
      const session = await start()
      await playing()
      // Its last sentence plays for the whole test.
      finishAudio.mockImplementation(() => {})
      frames(12, 0.9)
      frames(25, 0)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(session.snapshot.state).toBe('thinking')
      expect(pauseAudio.mock.calls).toEqual([[true]])
      await vi.advanceTimersByTimeAsync(6_000)
      return session
    }

    it.each([
      ['words stop it after all, and are sent once', 'Can you check tomorrow', 1],
      ['no words leave it playing', '', 0]
    ])('does not keep the reply silent meanwhile; once it answers, %s', async (_what, words, sent) => {
      const session = await refused()
      expect(session.snapshot.state).toBe('speaking')
      expect(pauseAudio.mock.calls).toEqual([[true], [false]])
      expect(abortAudio).not.toHaveBeenCalled()
      mocks.transcribeWithProvider.mockResolvedValue(words)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(sentWords()).toEqual(sent ? [words] : [])
      expect(abortAudio).toHaveBeenCalledTimes(sent)
      expect(pauseAudio.mock.calls).toEqual([[true], [false]])
    })

    it.each([
      ['before the ten seconds are over', 6_000],
      ['after them', 11_000]
    ])('does not hold a reply for good whose first sound comes %s', async (_when, wait) => {
      const session = await start()
      chat.setStatus({ awaiting: true })
      chat.reply('Here is the answer, and it goes on for a while.')
      finishAudio.mockImplementation(() => {})
      frames(12, 0.9)
      frames(25, 0)
      await vi.advanceTimersByTimeAsync(wait)
      audio.onPlaying?.()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(session.snapshot.state).toBe('speaking')
      expect(pauseAudio.mock.lastCall).toEqual([false])
    })

    it('keeps it paused while the person speaks again', async () => {
      const session = await start()
      await playing()
      // Its last sentence plays for the whole test.
      finishAudio.mockImplementation(() => {})
      frames(12, 0.9)
      frames(25, 0)
      await vi.advanceTimersByTimeAsync(5_000)
      frames(12, 0.9)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(session.snapshot.state).toBe('hearing')
      expect(pauseAudio.mock.calls).toEqual([[true]])
    })
  })

  it('a bare "stop" silences the rest of the reply and sends nothing, while the turn goes on; said with nothing to hear it is a message', async () => {
    const session = await start()
    chat.setStatus({ awaiting: true })
    await playing()
    say('Stop.')
    await vi.waitFor(() => expect(abortAudio).toHaveBeenCalled())
    await turned()
    expect(sentWords()).toEqual([])
    expect(session.snapshot.state).toBe('listening')
    chat.reply('Here is the answer, and it goes on for a while. And on.')
    expect(mocks.startStreamingSpeaker).toHaveBeenCalledOnce()
    chat.end()

    say('Stop.')
    await vi.waitFor(() => expect(sentWords()).toEqual(['Stop.']))
  })
})

describe('only the first person to speak is listened to', () => {
  /** Voice chat in which the first person has said something, which was sent. */
  const begun = async () => {
    const session = new VoiceSession({ target: chat.target, onChange: vi.fn() })
    mocks.preferences = { isolateVoice: true }
    await expect(session.start()).resolves.toBe(true)
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?']))
    await turned()
    return session
  }
  let running: VoiceSession | undefined
  afterEach(() => { running?.end() })

  it.each([
    ['somebody else', 'second', 'And tomorrow?'],
    ['somebody else, who says stop', 'second', 'Stop.'],
    ['nobody can say who', null, 'And tomorrow?']
  ])('%s: the reply pauses at once, goes on, and nothing is sent', async (_who, speaker, words) => {
    running = await begun()
    await playing()
    mocks.speaker = speaker
    say(words)
    expect(pauseAudio.mock.calls).toEqual([[true]])
    await vi.waitFor(() => expect(running!.snapshot.state).toBe('speaking'))
    expect(pauseAudio.mock.calls).toEqual([[true], [false]])
    expect(abortAudio).not.toHaveBeenCalled()
    expect(sentWords()).toEqual(['What is on?'])
    expect(running.snapshot.error).toBeUndefined()

    // The first person is still heard, however often others spoke, and after a mute.
    running.setMuted(true)
    running.setMuted(false)
    mocks.speaker = 'first'
    say('And the day after?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?', 'And the day after?']))
    expect(abortAudio).toHaveBeenCalled()
  })

  it('somebody else who goes on talking does not hold up the reply, and their words are not shown', async () => {
    running = await begun()
    await playing()
    mocks.engine = 'ready'
    mocks.speaker = 'second'
    mocks.transcribeLocalSamples.mockResolvedValue('And then she said that we should go')
    for (let part = 0; part < 12; part++) {
      frames(8, 0.9)
      await turned()
      expect(running.snapshot.words).toBeNull()
    }
    expect(running.snapshot.state).toBe('speaking')
    expect(pauseAudio.mock.calls).toEqual([[true], [false]])
    expect(abortAudio).not.toHaveBeenCalled()
  })

  it('is whoever said the first words that were sent, not a noise before them', async () => {
    mocks.preferences = { isolateVoice: true }
    running = new VoiceSession({ target: chat.target, onChange: vi.fn() })
    await running.start()
    mocks.speaker = 'noise'
    say('')
    await turned()
    mocks.speaker = 'first'
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?']))
  })

  it('the reply stays paused while nobody can say yet who is talking, and the first person is sent whole', async () => {
    running = await begun()
    await playing()
    mocks.engine = 'ready'
    mocks.speaker = null
    mocks.transcribeLocalSamples.mockResolvedValue('Wait, that is not what I meant')
    for (let part = 0; part < 12; part++) {
      frames(8, 0.9)
      await turned()
      expect(running.snapshot.state).toBe('hearing')
    }
    mocks.speaker = 'first'
    frames(25, 0)
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?', 'Wait, that is not what I meant']))
    expect(pauseAudio.mock.calls).toEqual([[true]])
  })

  it('a turn that sounded like the first person at first, but was not, leaves the reply to go on', async () => {
    running = await begun()
    await playing()
    mocks.engine = 'ready'
    mocks.transcribeLocalSamples.mockResolvedValue('Wait, listen to this')
    for (let part = 0; part < 12; part++) {
      frames(8, 0.9)
      await turned()
    }
    expect(running.snapshot.state).toBe('hearing')
    mocks.speaker = 'second'
    frames(25, 0)
    await vi.waitFor(() => expect(running!.snapshot.state).toBe('speaking'))
    expect(abortAudio).not.toHaveBeenCalled()
    expect(pauseAudio.mock.calls).toEqual([[true], [false]])
    expect(sentWords()).toEqual(['What is on?'])
  })

  it('is not somebody whose words were refused', async () => {
    mocks.preferences = { isolateVoice: true }
    running = new VoiceSession({ target: chat.target, onChange: vi.fn() })
    await running.start()
    vi.mocked(chat.target.send).mockRejectedValueOnce(new Error('offline'))
    mocks.speaker = 'second'
    say('Hello')
    await vi.waitFor(() => expect(running!.snapshot.error).toBe('offline'))
    mocks.speaker = 'first'
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['Hello', 'What is on?']))
    await turned()
    mocks.speaker = 'second'
    say('And tomorrow?')
    await turned()
    expect(sentWords()).toEqual(['Hello', 'What is on?'])
  })

  it.each([
    ['somebody else', 'second', 0],
    ['the first person', 'first', 1]
  ])('words of %s that could not be transcribed are offered again %s: %i time(s)', async (_who, speaker, times) => {
    const onMissing = vi.fn()
    mocks.preferences = { isolateVoice: true }
    running = new VoiceSession({ target: chat.target, onChange: vi.fn(), onMissing })
    await running.start()
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?']))
    await turned()
    await playing()
    mocks.speaker = speaker
    say(Promise.reject(new Error('Service unavailable')) as Promise<string>)
    await vi.waitFor(() => expect(running!.snapshot.state).toBe('speaking'))
    expect(onMissing).toHaveBeenCalledTimes(times)
    expect(running.snapshot.error).toBeUndefined()
  })

  it('Send now sends what was heard, whoever it was: the person pressed it', async () => {
    running = await begun()
    mocks.speaker = null
    mocks.transcribeLocalSamples.mockResolvedValueOnce('Yes')
    frames(12, 0.9)
    running.sendNow()
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?', 'Yes']))
  })

  it('what somebody else said as voice chat ends is not sent either', async () => {
    running = await begun()
    mocks.speaker = 'second'
    mocks.transcribeLocalSamples.mockResolvedValueOnce('Are you coming')
    frames(12, 0.9)
    running.end()
    await turned()
    expect(sentWords()).toEqual(['What is on?'])
  })
})

/** The agent is told what of its reply was not heard, before the words that need it. */
describe('what was not heard of a reply', () => {
  const heard = (text: string): SpokenSentence => ({ text, heard: 'whole' })
  const cut = (text: string): SpokenSentence => ({ text, heard: 'cut' })
  const missed = (text: string): SpokenSentence => ({ text, heard: 'none' })
  const told = () => vi.mocked(chat.target.noteHeard).mock.calls.map(([parts]) => parts)
  /** A turn runs and its reply is heard as far as `sentences` say; `finish` ends its audio. */
  const reading = async (turnId: string, ...sentences: SpokenSentence[]) => {
    chat.setStatus({ awaiting: true })
    chat.reply(sentences.map(({ text }) => text).join(' '), turnId)
    const finish = finishSpeaker
    audio.onPlaying?.()
    await afterFlush()
    heardAudio = sentences
    return finish
  }
  /** A voice chat whose words go once what they wait for is there, as `observeVoiceTarget` sends them. */
  const begin = async () => {
    session = new VoiceSession({
      target: { ...chat.target, send: async (text, { after, ...options } = {}) => { await after; await chat.target.send(text, options) } },
      onChange: vi.fn()
    })
    await expect(session.start()).resolves.toBe(true)
    return session
  }
  /** Ends the audio of the speaker opened last. */
  let finishSpeaker: () => void

  beforeEach(() => {
    const speaker = mocks.startStreamingSpeaker.getMockImplementation()!
    mocks.startStreamingSpeaker.mockImplementation((...args) => {
      const started = speaker(...args)
      finishSpeaker = started.abort
      // What it wrote still plays after its turn is over; each reply keeps what was heard of it.
      return { ...started, finish: vi.fn(), heard: () => heardAudio }
    })
  })

  it('goes out before the words said over it, which wait for it', async () => {
    await begin()
    const noted = Promise.withResolvers<void>()
    vi.mocked(chat.target.noteHeard).mockReturnValueOnce(noted.promise)
    await reading('t1', heard('One.'), cut('Two.'), missed('Three.'))
    say('And tomorrow?')
    await vi.waitFor(() => expect(told()).toEqual([[{ heard: 'One.', cut: 'Two.', missed: 'Three.', more: true }]]))
    await turned()
    expect(sentWords()).toEqual([])
    noted.resolve()
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']))
  })

  it('of a reply written to its end but not heard goes to the turn the words start', async () => {
    await begin()
    await reading('t1', missed('One.'), missed('Two.'))
    chat.end('t1')
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']))
    // It wrote all of it: nothing more is on its way.
    expect(told()).toEqual([[{ missed: 'One. Two.' }]])
  })

  it.each([
    ['refused, as by a computer on an older version', () => Promise.reject(new Error('Unknown method'))],
    ['never answered', () => new Promise<void>(() => {})]
  ])('that is %s costs only itself: the words still go', async (_what, answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await begin()
    vi.mocked(chat.target.noteHeard).mockImplementationOnce(answer)
    await reading('t1', cut('One.'))
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']), { timeout: 5_000 })
  })

  it('that never gets its answer holds back only the words it was made for', async () => {
    await begin()
    vi.mocked(chat.target.noteHeard).mockReturnValue(new Promise<void>(() => {}))
    await reading('t1', cut('One.'), missed('Two.'))
    say('Stop.')
    await vi.waitFor(() => expect(told()).toHaveLength(1))
    say('And tomorrow?')
    // Far less than the wait for a note.
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']), { timeout: 500 })
    expect(told()).toHaveLength(1)
  })

  describe('in a thread, as the thread itself tells what its agent read and wrote', () => {
    const said = (id: string, content: string, turnId: string): ChatMessage => ({ id, turnId, role: 'user', content, timestamp: AT })
    const answer = (id: string, content: string, turnId: string): ChatMessage => ({ id, turnId, role: 'assistant', content, timestamp: AT })
    const running = (turnId: string, phase = 'streaming') => useAppStore.setState({ turnStates: { thread: { turnId, phase } } as never })
    const send = vi.fn<VoiceTarget['send']>()
    const noteHeard = vi.fn<VoiceTarget['noteHeard']>()
    const sent = () => send.mock.calls.map(([words]) => words)

    /** `first` was said, and its turn `t1` runs. */
    const opened = async (first: string) => {
      useAppStore.setState({ profileId: 'profile', activeThreadId: 'thread', messages: [], turnStates: {}, threadActivity: {} })
      send.mockResolvedValue(undefined)
      session = new VoiceSession({ target: { ...createThreadVoiceTarget(useAppStore, 'thread', send), noteHeard }, onChange: vi.fn() })
      await expect(session.start()).resolves.toBe(true)
      say(first)
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
      running('t1')
      useAppStore.setState({ messages: [said('u1', first, 't1')] })
      return session
    }
    const settled = async () => { for (let i = 0; i < 5; i++) await turned() }

    it('goes first, while no older answer starts to be read any more', async () => {
      const noted = Promise.withResolvers<void>()
      noteHeard.mockReturnValue(noted.promise)
      await opened('Book the ferry.')
      const first = said('u1', 'Book the ferry.', 't1')
      // They change their mind in the same words as before: the old message is not taken for the new one.
      say('Book the ferry.')
      await vi.waitFor(() => expect(noteHeard).toHaveBeenCalledOnce())
      useAppStore.setState({ messages: [first, answer('a1', 'The ferry is booked.', 't1')] })
      await afterFlush()
      expect(mocks.startStreamingSpeaker).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledOnce()

      noted.resolve()
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      expect(send.mock.lastCall![1]).toEqual({ spoken: true, requestId: expect.any(String) })
      running('t2')
      useAppStore.setState({ messages: [first, answer('a1', 'The ferry is booked.', 't1'), said('u2', 'Book the ferry.', 't2'), answer('a2', 'Once is enough.', 't2')] })
      await vi.waitFor(() => expect(appendAudio).toHaveBeenCalledWith('Once is enough.'))
      expect(mocks.startStreamingSpeaker).toHaveBeenCalledOnce()
    })

    it.each([
      { what: 'an answer they held back is read out when they are refused', begun: false },
      { what: 'an answer they were said over stays stopped when they are refused', begun: true }
    ])('$what, though its turn ended meanwhile', async ({ begun }) => {
      const noted = Promise.withResolvers<void>()
      noteHeard.mockReturnValue(noted.promise)
      const open = await opened('One.')
      const first = said('u1', 'One.', 't1')
      if (begun) {
        useAppStore.setState({ messages: [first, answer('a1', 'The first', 't1')] })
        audio.onPlaying?.()
        await afterFlush()
      }
      say('Two.')
      await vi.waitFor(() => expect(noteHeard).toHaveBeenCalledOnce())
      useAppStore.setState({ messages: [first, answer('a1', 'The first answer.', 't1')] })
      running('t1', 'completed')
      await settled()
      expect(mocks.startStreamingSpeaker).toHaveBeenCalledTimes(begun ? 1 : 0)

      send.mockRejectedValueOnce(new Error('The thread is busy'))
      noted.resolve()
      await vi.waitFor(() => expect(open.snapshot.error).toBe('The thread is busy'))
      expect(sent()).toEqual(['One.', 'Two.'])
      expect(mocks.startStreamingSpeaker).toHaveBeenCalledOnce()
      if (begun) return
      expect(appendAudio.mock.calls).toEqual([['The first answer.']])
      audio.onPlaying?.()
      expect(open.snapshot).toMatchObject({ state: 'speaking', error: 'The thread is busy' })
    })

    describe('while a note gets no answer', () => {
      beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
      afterEach(() => { vi.useRealTimers() })

      /** "Two.", "Three." and "Four." are said while the note made for "Two." is open. */
      const three = async () => {
        const noted = Promise.withResolvers<void>()
        noteHeard.mockReturnValue(noted.promise)
        const open = await opened('One.')
        for (const words of ['Two.', 'Three.', 'Four.']) {
          say(words)
          await vi.advanceTimersByTimeAsync(100)
        }
        expect(sent()).toEqual(['One.'])
        return { open, noted }
      }

      it.each([
        { what: 'never', answered: undefined },
        { what: 'before the wait is over', answered: 700 },
        { what: 'after the wait is over', answered: 1_600 }
      ])('all that is said goes after one wait, once and in order, and one note tells it: answered $what', async ({ answered }) => {
        const { noted } = await three()
        const until = Math.min(answered ?? 1_500, 1_500)
        await vi.advanceTimersByTimeAsync(until - 300 - 1)
        expect(sent()).toEqual(['One.'])
        if (until === answered) noted.resolve()
        await vi.advanceTimersByTimeAsync(1)
        await settled()
        expect(sent()).toEqual(['One.', 'Two.', 'Three.', 'Four.'])
        noted.resolve()
        await vi.advanceTimersByTimeAsync(5_000)
        expect(sent()).toHaveLength(4)
        expect(noteHeard.mock.calls).toEqual([[[{ more: true }]]])
      })

      it.each([
        ['a tap', (open: VoiceSession) => open.interrupt()],
        ['End', (open: VoiceSession) => open.end()]
      ])('%s during the wait loses and repeats nothing', async (_how, act) => {
        const { open } = await three()
        act(open)
        await vi.advanceTimersByTimeAsync(1_200)
        await settled()
        expect(sent()).toEqual(['One.', 'Two.', 'Three.', 'Four.'])
        expect(noteHeard).toHaveBeenCalledOnce()
      })

      it('words refused after the wait leave the next ones to go at once, with the answer they let go not told of twice', async () => {
        const { open } = await three()
        // The answer they let go is stopped by the next words before any of it sounds.
        heardAudio = [missed('The first answer.')]
        useAppStore.setState({ messages: [said('u1', 'One.', 't1'), answer('a1', 'The first answer.', 't1')] })
        running('t1', 'completed')
        send.mockRejectedValueOnce(new Error('The thread is busy'))
        await vi.advanceTimersByTimeAsync(1_200)
        await settled()
        expect(sent()).toEqual(['One.', 'Two.', 'Three.', 'Four.'])
        expect(noteHeard).toHaveBeenCalledOnce()
        audio.onPlaying?.()
        expect(open.snapshot.state).toBe('thinking')
      })

      it('words said once the wait is over have a note of their own', async () => {
        await three()
        await vi.advanceTimersByTimeAsync(1_200)
        await settled()
        say('Five.')
        await settled()
        expect(noteHeard).toHaveBeenCalledTimes(2)
        expect(sent()).toHaveLength(4)
        await vi.advanceTimersByTimeAsync(1_500)
        await settled()
        expect(sent()).toEqual(['One.', 'Two.', 'Three.', 'Four.', 'Five.'])
      })
    })
  })

  it('is told once for each of two interruptions in a row', async () => {
    await begin()
    await reading('t1', cut('One.'), missed('Two.'))
    chat.end('t1')
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    await turned()
    await reading('t2', heard('Three.'), cut('Four.'))
    chat.end('t2')
    say('And on Friday?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(2))
    expect(told()).toEqual([[{ cut: 'One.', missed: 'Two.' }], [{ heard: 'Three.', cut: 'Four.' }]])
  })

  it('is told at a bare "stop", and not again with the next words', async () => {
    await begin()
    await reading('t1', cut('One.'), missed('Two.'))
    say('Stop.')
    await vi.waitFor(() => expect(told()).toEqual([[{ cut: 'One.', missed: 'Two.', more: true }]]))
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']))
    expect(told()).toHaveLength(1)
  })

  it.each([
    ['a tap', (open: VoiceSession) => open.interrupt()],
    ['End', (open: VoiceSession) => open.end()]
  ])('is told when %s stops the reply, with no words after it', async (_how, stop) => {
    const open = await begin()
    await reading('t1', heard('One.'), cut('Two.'))
    chat.end('t1')
    stop(open)
    await turned()
    expect(told()).toEqual([[{ heard: 'One.', cut: 'Two.' }]])
    expect(sentWords()).toEqual([])
  })

  it('is nothing when the reply plays to its end, muted or not, or goes on after an "okay"', async () => {
    const open = await begin()
    const finish = await reading('t1', cut('One.'))
    say('Okay.')
    await vi.waitFor(() => expect(pauseAudio).toHaveBeenLastCalledWith(false))
    open.setMuted(true)
    await turned()
    expect(abortAudio).not.toHaveBeenCalled()
    chat.end('t1')
    heardAudio = [heard('One.')]
    finish()
    await turned()
    open.setMuted(false)
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']))
    expect(told()).toEqual([])
  })

  it('is told of a reply its voice failed to say, once its turn is over', async () => {
    await begin()
    const finish = await reading('t1', heard('One.'), missed('Two.'))
    audio.onError?.('The voice stopped')
    finish()
    await turned()
    expect(told()).toEqual([])
    chat.end('t1')
    expect(told()).toEqual([[{ heard: 'One.', missed: 'Two.' }]])
  })

  it('says so too when the turn is over and its words are still on their way', async () => {
    await begin()
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['What is on?']))
    chat.setStatus({ awaiting: false })
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(2))
    expect(told()).toEqual([[{ more: true }]])
  })

  it('says that whatever the agent wrote before reading the words went unheard, when no reply was read yet', async () => {
    await begin()
    chat.setStatus({ awaiting: true })
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toEqual(['And tomorrow?']))
    expect(told()).toEqual([[{ more: true }]])
  })
})

describe('no word is lost', () => {
  it('words that wait for the ones before them to be taken are written with the names known when they go', async () => {
    mocks.preferences = { vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }] }
    await start()
    const taken = Promise.withResolvers<void>()
    vi.mocked(chat.target.send).mockReturnValueOnce(taken.promise)
    say('First')
    await vi.waitFor(() => expect(sentWords()).toEqual(['First']))
    say('Open moose')
    await turned()
    // Transcribed by now, and only waiting for the first message.
    await new Promise((resolve) => setTimeout(resolve, 50))
    mocks.preferences = { vocabulary: [] }
    taken.resolve()
    await vi.waitFor(() => expect(sentWords()).toEqual(['First', 'Open moose']))
  })

  it('two quick utterances arrive in the order they were said, whichever is transcribed first', async () => {
    await start()
    const first = Promise.withResolvers<string>()
    say(first.promise)
    say('Second')
    await turned()
    expect(sentWords()).toEqual([])
    first.resolve('First')
    await vi.waitFor(() => expect(sentWords()).toEqual(['First', 'Second']))
    const ids = vi.mocked(chat.target.send).mock.calls.map(([, options]) => options!.requestId)
    expect(new Set(ids).size).toBe(2)
  })

  it.each([
    { how: 'Mute', act: (session: VoiceSession) => session.setMuted(true), state: 'muted' },
    { how: 'End', act: (session: VoiceSession) => session.end(), state: 'ended' }
  ])('$how in the middle of speech still sends what was said', async ({ act, state }) => {
    const session = await start()
    mocks.transcribeLocalSamples.mockResolvedValueOnce('The last thing')
    frames(12, 0.9)
    act(session)
    expect(session.snapshot.state).toBe(state)
    if (state === 'ended') expect(mic.stop).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(sentWords()).toEqual(['The last thing']))
  })

  it.each([
    { how: 'Mute', act: (session: VoiceSession) => session.setMuted(true) },
    { how: 'End', act: (session: VoiceSession) => session.end() }
  ])('$how while the words are still being transcribed sends them once', async ({ act }) => {
    const session = await start()
    const words = Promise.withResolvers<string>()
    say(words.promise)
    act(session)
    words.resolve('Almost missed')
    await vi.waitFor(() => expect(sentWords()).toEqual(['Almost missed']))
    await turned()
    expect(chat.target.send).toHaveBeenCalledOnce()
  })

  it('a refused send says why and listens again; one refused after End still says why', async () => {
    const onUnsentAfterEnd = vi.fn()
    session = new VoiceSession({ target: chat.target, onChange: vi.fn(), onUnsentAfterEnd })
    await session.start()
    vi.mocked(chat.target.send).mockRejectedValueOnce(new Error('The thread was deleted'))
    say('Hello')
    await vi.waitFor(() => expect(session!.snapshot.error).toBe('The thread was deleted'))
    expect(session.snapshot.state).toBe('listening')

    const refused = Promise.withResolvers<void>()
    vi.mocked(chat.target.send).mockReturnValueOnce(refused.promise)
    say('Bye')
    await vi.waitFor(() => expect(sentWords()).toEqual(['Hello', 'Bye']))
    session.end()
    refused.reject(new Error('No connection'))
    await vi.waitFor(() => expect(onUnsentAfterEnd).toHaveBeenCalledWith('No connection'))
  })
})

describe('a turn with a part that could not be heard', () => {
  it.each([
    ['while voice chat goes on', false],
    ['after End', true]
  ])('%s: none of it is sent, and its owner gets the sound to hear again', async (_when, ended) => {
    mocks.preferences = { vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }] }
    const onMissing = vi.fn<(missing: MissingSpeech) => void>()
    session = new VoiceSession({ target: chat.target, onChange: vi.fn(), onMissing })
    await session.start()
    const turn = Promise.withResolvers<string>()
    say(turn.promise)
    say('And this')
    if (ended) session.end()
    turn.reject(new Error('Service unavailable'))
    await vi.waitFor(() => expect(sentWords()).toEqual(['And this']))
    expect(onMissing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Service unavailable', heard: '' }))
    expect(session.snapshot.error).toBeUndefined()
    mocks.transcribeLocalSamples.mockResolvedValueOnce('All of it, moose')
    expect(await onMissing.mock.calls[0]![0].retry()).toBe('All of it, Mousse')
  })
})

describe('waiting', () => {
  const lines = () => notices.map(({ line }) => line)

  it('says once that a question waits on screen, takes words meanwhile, and goes back to waiting once the last card is gone', async () => {
    session = new VoiceSession({ target: chat.target, settings: { endOfTurnMs: 800, processingCues: false }, onChange: vi.fn() })
    await session.start()
    chat.setStatus({ card: true, awaiting: true })
    expect(session.snapshot.state).toBe('needs-you')
    expect(lines()).toEqual(["There's a question waiting on your screen."])
    notices[0]!.finish()
    await turned()

    say('Also check the parking')
    await vi.waitFor(() => expect(sentWords()).toEqual(['Also check the parking']))
    await vi.waitFor(() => expect(session!.snapshot.state).toBe('needs-you'))
    chat.setStatus({ card: true })
    expect(lines()).toHaveLength(1)

    chat.setStatus({ card: false })
    expect(session.snapshot.state).toBe('thinking')
    await playing()
    expect(session.snapshot.state).toBe('speaking')
  })

  it.each([
    ['paused', 'usage limit'], ['queued', 'queue'], ['offline', 'offline']
  ] as const)('%s: says so once, listens again, and still reads the answer when it comes', async (stalled, said) => {
    session = new VoiceSession({ target: chat.target, settings: { endOfTurnMs: 800, processingCues: false }, onChange: vi.fn() })
    await session.start()
    say('What is on?')
    await vi.waitFor(() => expect(session!.snapshot.state).toBe('thinking'))
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    await turned()
    chat.setStatus({ stalled })
    expect(lines()).toEqual([expect.stringContaining(said)])
    notices[0]!.finish()
    await turned()
    chat.setStatus({ stalled })
    expect(lines()).toHaveLength(1)
    expect(session.snapshot.state).toBe('listening')

    chat.setStatus({ stalled: undefined })
    await playing('The dentist at nine.')
    expect(session.snapshot.state).toBe('speaking')
    expect(appendAudio).toHaveBeenCalledWith('The dentist at nine.')
  })

  it.each([
    ['a question', { card: true }, 'question', 'needs-you'],
    ['a usage limit', { stalled: 'paused' }, 'usage limit', 'listening']
  ] as const)('%s in the middle of a reply: what was written is heard, then why it stopped, and the rest later', async (_what, status, said, state) => {
    session = new VoiceSession({ target: chat.target, settings: { endOfTurnMs: 800, processingCues: false }, onChange: vi.fn() })
    await session.start()
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    await playing('The dentist at')
    const finishFirst = finishAudio
    chat.setStatus(status)
    expect(finishFirst).toHaveBeenCalled()
    await turned()
    expect(lines()).toEqual([expect.stringContaining(said)])
    notices[0]!.finish()
    await turned()
    expect(session.snapshot.state).toBe(state)

    chat.setStatus({ card: false, stalled: undefined })
    await playing('The dentist at nine.')
    expect(appendAudio).toHaveBeenCalledExactlyOnceWith(' nine.')
    expect(session.snapshot.state).toBe('speaking')
  })

  it('a turn that ends with nothing to say goes back to listening', async () => {
    const session = await start()
    say('Turn on the lights')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    await turned()
    expect(session.snapshot.state).toBe('thinking')
    chat.end('silent')
    chat.setStatus({ awaiting: false })
    expect(session.snapshot.state).toBe('listening')
  })
})

const readAloud = (status: string): void => {
  const before = { status: mocks.readAloudStatus }
  mocks.readAloudStatus = status
  mocks.readAloudChanged({ status }, before)
}

describe('the waiting sound', () => {
  it('goes from the end of what is said until the reply is heard, and never while the person speaks', async () => {
    await start()
    say('What is on?')
    expect(session!.snapshot.state).toBe('thinking')
    expect(mocks.waits).toEqual({ begun: 1, on: true })
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    await turned()
    // One wait, not a new one for each step of it.
    expect(mocks.waits).toEqual({ begun: 1, on: true })
    frames(12, 0.9)
    expect(session!.snapshot.state).toBe('hearing')
    expect(mocks.waits.on).toBe(false)
    frames(25, 0)
    await vi.waitFor(() => expect(sentWords()).toHaveLength(2))
    await turned()
    expect(mocks.waits).toEqual({ begun: 2, on: true })

    // The words are there, but not heard yet: a slow voice is waited for too.
    chat.reply('The dentist at nine.')
    expect(mocks.waits.on).toBe(true)
    audio.onPlaying?.()
    expect(mocks.waits.on).toBe(false)
    // A tool in the middle of the reply is no new wait.
    chat.tool()
    await turned()
    expect(session!.snapshot.state).toBe('thinking')
    expect(mocks.waits).toEqual({ begun: 2, on: false })

    // New words over the reply are waited for again, while the same run goes on.
    say('And tomorrow?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(3))
    await turned()
    expect(mocks.waits).toEqual({ begun: 3, on: true })
    session!.end()
    expect(mocks.waits.on).toBe(false)
  })

  it('is quiet while a reply waits under what was said over it', async () => {
    await start()
    await playing()
    const words = Promise.withResolvers<string>()
    say(words.promise)
    await turned()
    expect(session!.snapshot.state).toBe('thinking')
    expect(mocks.waits.on).toBe(false)
    words.resolve('Okay.')
    await vi.waitFor(() => expect(session!.snapshot.state).toBe('speaking'))
  })

  it.each([
    ['a question waits on screen', () => chat.setStatus({ card: true }), () => chat.setStatus({ card: false })],
    ['a usage limit paused it', () => chat.setStatus({ stalled: 'paused' }), undefined],
    ['another message is read aloud', () => readAloud('playing'), () => readAloud('idle')],
    ['the agent closes voice chat', () => session!.requestEnd(), undefined]
  ])('is quiet once %s', async (_what, stop, goOn) => {
    await start()
    say('What is on?')
    await vi.waitFor(() => expect(sentWords()).toHaveLength(1))
    await turned()
    expect(mocks.waits.on).toBe(true)
    stop()
    expect(mocks.waits.on).toBe(false)
    if (!goOn) return
    notices[0]?.finish()
    await turned()
    goOn()
    expect(mocks.waits.on).toBe(true)
  })
})

describe('speech that began over a reply that then went quiet', () => {
  async function askFirst(): Promise<VoiceSession> {
    const s = await start()
    mocks.transcribeLocalSamples.mockResolvedValueOnce('First question.')
    frames(12, 0.9)
    frames(25, 0)
    await vi.waitFor(() => expect(sentWords()).toEqual(['First question.']))
    await turned()
    expect(s.snapshot.state).toBe('thinking')
    return s
  }

  async function replyPlays(s: VoiceSession): Promise<void> {
    chat.reply('Let me look at that right now.', 'reply-1')
    audio.onPlaying?.()
    await afterFlush()
    expect(s.snapshot.state).toBe('speaking')
  }

  it('is heard and sent once when the reply goes quiet before the speech is long enough to interrupt it', async () => {
    const s = await askFirst()
    await replyPlays(s)
    mocks.transcribeLocalSamples.mockResolvedValueOnce('Not that one.')
    // Confirmed as speech (5 frames), but short of the quarter second that interrupts a playing reply.
    frames(5, 0.9)
    expect(s.snapshot.state).toBe('speaking')
    audio.onIdle?.()
    await vi.waitFor(() => expect(s.snapshot.state).toBe('hearing'), { timeout: 2_000 })
    frames(25, 0)
    await vi.waitFor(() => expect(sentWords()).toEqual(['First question.', 'Not that one.']), { timeout: 1_500 })
    // The reply it was said over does not play again: no new voice, and nothing more for the old one.
    const speakers = mocks.startStreamingSpeaker.mock.calls.length
    const given = appendAudio.mock.calls.length
    chat.reply('Let me look at that right now. More of it.', 'reply-1')
    expect(mocks.startStreamingSpeaker.mock.calls.length).toBe(speakers)
    expect(appendAudio.mock.calls.length).toBe(given)
  })

  it.each(['quiet', 'ended'] as const)('only stops the reply on a bare "Stop" said over it, also once it went quiet (%s first)', async (order) => {
    const s = await askFirst()
    await replyPlays(s)
    mocks.transcribeLocalSamples.mockResolvedValueOnce('Stop.')
    frames(5, 0.9)
    if (order === 'quiet') {
      audio.onIdle?.()
      await vi.waitFor(() => expect(s.snapshot.state).toBe('hearing'), { timeout: 2_000 })
    } else s.interrupt()
    frames(25, 0)
    await turned()
    await vi.waitFor(() => expect(mocks.transcribeLocalSamples).toHaveBeenCalledTimes(2))
    await turned()
    expect(sentWords()).toEqual(['First question.'])
    const given = appendAudio.mock.calls.length
    chat.reply('Let me look at that right now. More of it.', 'reply-1')
    expect(appendAudio.mock.calls.length).toBe(given)
  })

  it('still drops a sound too short to be speech that began over the reply (the speakers\' own echo)', async () => {
    const s = await askFirst()
    await replyPlays(s)
    mocks.transcribeLocalSamples.mockResolvedValueOnce('No.')
    frames(3, 0.9)
    audio.onIdle?.()
    await vi.waitFor(() => expect(s.snapshot.state).toBe('thinking'), { timeout: 2_000 })
    frames(25, 0)
    await turned()
    expect(sentWords()).toEqual(['First question.'])
  })

  it('sends nothing when muted before the reply went quiet', async () => {
    const s = await askFirst()
    await replyPlays(s)
    mocks.transcribeLocalSamples.mockResolvedValueOnce('Should not send.')
    frames(5, 0.9)
    s.setMuted(true)
    audio.onIdle?.()
    await turned()
    frames(25, 0)
    await turned()
    expect(s.snapshot.state).toBe('muted')
    expect(track.enabled).toBe(false)
    expect(sentWords()).toEqual(['First question.'])
  })

  it('is heard and sent once when a spoken notice ends under it', async () => {
    const s = await askFirst()
    chat.setStatus({ stalled: 'paused' })
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    await turned()
    mocks.transcribeLocalSamples.mockResolvedValueOnce('Use the backup option.')
    frames(5, 0.9)
    notices[0]!.finish()
    await vi.waitFor(() => expect(s.snapshot.state).toBe('hearing'), { timeout: 2_000 })
    frames(25, 0)
    await vi.waitFor(() => expect(sentWords()).toEqual(['First question.', 'Use the backup option.']), { timeout: 1_500 })
  })
})
