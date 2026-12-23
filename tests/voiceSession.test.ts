import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'
import type { MousseSettings } from '../src/shared/settings'
import { VoiceSession } from '../src/renderer/voice/VoiceSession'
import type { SpeechAttachments } from '../src/renderer/readAloud/speechText'
import type { VoiceReply, VoiceTarget } from '../src/renderer/voice/voiceTarget'
import type { StreamingReadOptions } from '../src/renderer/readAloud/readAloudStore'
import { VAD_FRAME_SAMPLES } from '../src/renderer/voice/vad'
import { useAppStore } from '../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../src/renderer/stores/botsStore'

const mocks = vi.hoisted(() => ({
  openMicrophone: vi.fn(),
  capturePcm: vi.fn(),
  transcribeLocalSamples: vi.fn(),
  transcribeRecording: vi.fn(),
  transcribeOnRemoteComputer: vi.fn(),
  preferences: {} as Record<string, unknown>,
  startStreamingSpeaker: vi.fn(),
  selection: null as DictationSelection | null,
  ttsSelection: true as unknown,
  readAloudActiveKey: null as string | null,
  holdLocalEngine: vi.fn(),
  synthesizeWithLocalModel: vi.fn(),
  synthesizeWithProvider: vi.fn(),
  sttPicker: vi.fn(),
  ttsPicker: vi.fn()
}))
vi.mock('../src/renderer/dictation/dictationStore', () => ({
  useDictationStore: { getState: () => ({ selection: mocks.selection, syncProfile() {}, openPicker: mocks.sttPicker }) }
}))
vi.mock('../src/renderer/dictation/microphone', () => ({ openMicrophone: mocks.openMicrophone }))
vi.mock('../src/renderer/dictation/pcmCapture', () => ({ capturePcm: mocks.capturePcm }))
vi.mock('../src/renderer/dictation/localEngine', () => ({ transcribeLocalSamples: mocks.transcribeLocalSamples, warmLocalEngine() {} }))
vi.mock('../src/renderer/dictation/transcribe', () => ({ transcribeRecording: mocks.transcribeRecording }))
vi.mock('../src/renderer/speech/remoteSpeechClient', () => ({ transcribeOnRemoteComputer: mocks.transcribeOnRemoteComputer }))
vi.mock('../src/renderer/voice/streamingSpeaker', () => ({ startStreamingSpeaker: mocks.startStreamingSpeaker }))
vi.mock('../src/renderer/readAloud/readAloudStore', () => ({
  useReadAloudStore: { getState: () => ({ selection: mocks.ttsSelection, activeKey: mocks.readAloudActiveKey, syncProfile() {}, openPicker: mocks.ttsPicker }) }
}))
vi.mock('../src/renderer/readAloud/localEngine', () => ({ holdLocalEngine: mocks.holdLocalEngine, synthesizeWithLocalModel: mocks.synthesizeWithLocalModel }))
vi.mock('../src/renderer/speech/speechPreferences', () => ({
  currentSpeechPreferences: () => ({ reduceNoise: true, ...mocks.preferences }),
  voiceFor: () => 'warm-voice'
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
  const target: VoiceTarget = {
    send: vi.fn(async () => {}),
    onReply: (listener) => { replies.add(listener); return () => { replies.delete(listener) } },
    onTurnEnd: (listener) => { ends.add(listener); return () => { ends.delete(listener) } },
    conversation
  }
  return {
    target,
    reply: (text: string, turnId = 'reply', rowId = turnId) => {
      for (const listener of replies) listener({ turnId, rowId, text, threadId: 'thread' })
    },
    tool: (turnId = 'reply', rowId = `${turnId}:tool`, toolCategory?: VoiceReply['toolCategory']) => {
      for (const listener of replies) listener({ turnId, rowId, text: '', kind: 'tool', threadId: 'thread', ...(toolCategory ? { toolCategory } : {}) })
    },
    end: (turnId = 'reply', error?: string, attachments?: SpeechAttachments) => {
      for (const listener of ends) listener(turnId, error, attachments)
    },
    subscriptions: () => replies.size + ends.size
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
let audio: StreamingReadOptions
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
let voiceEndListeners = new Set<(conversation: { threadId: string } | { botId: string }) => void>()
const onVoiceEnd = vi.fn((cb: (conversation: { threadId: string } | { botId: string }) => void) => {
  voiceEndListeners.add(cb)
  return () => { voiceEndListeners.delete(cb) }
})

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
  mocks.ttsSelection = true
  mocks.preferences = {}
  mocks.readAloudActiveKey = null
  claimMicrophone.mockResolvedValue({ token: 7 })
  voiceEndListeners = new Set()
  settingsListeners = new Set()
  vi.stubGlobal('window', { mousse: { speech: { claimMicrophone, releaseMicrophone, voiceConversation, onVoiceEnd }, readAloud: { synthesizeWithProvider: mocks.synthesizeWithProvider }, settings: {
    onChanged: (listener: (settings: MousseSettings) => void) => {
      settingsListeners.add(listener)
      return () => { settingsListeners.delete(listener) }
    }
  } } })
  vi.stubGlobal('Worker', VadWorker)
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
  mocks.transcribeRecording.mockResolvedValue('Provider words')
  mocks.startStreamingSpeaker.mockImplementation((_key, _thread, options) => {
    audio = options
    const { promise: done, resolve } = Promise.withResolvers<void>()
    abortAudio = vi.fn(() => resolve())
    finishAudio = vi.fn(() => resolve())
    appendAudio = vi.fn()
    pauseAudio = vi.fn()
    setHighlightKeyAudio = vi.fn()
    return { done, append: appendAudio, setHighlightKey: setHighlightKeyAudio, abort: abortAudio, setPaused: pauseAudio, finish: finishAudio }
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
  expect(mocks.transcribeRecording).not.toHaveBeenCalled()
  drained.resolve()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Provider words', { spoken: true }))
  const recording = mocks.transcribeRecording.mock.calls[0][0] as Blob
  expect(recording.size).toBeGreaterThan(44 + 5 * VAD_FRAME_SAMPLES * 2)
})

it('keeps waiting for a new message’s reply when an earlier turn’s late reply ends that turn again', async () => {
  const session = await start()
  chat.end('a')
  frames(5, 0.9)
  session.sendNow()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalled())
  await vi.waitFor(() => expect(session.snapshot.state).toBe('thinking'))
  chat.reply('Late answer.', 'a')
  chat.end('a')
  expect(finishAudio).toHaveBeenCalledOnce()
  await afterFlush()
  expect(session.snapshot.state).toBe('thinking')
})

/** Lets the capture buffer flush that playback starts, as it does a few milliseconds in. */
async function afterFlush(): Promise<void> {
  for (let tick = 0; tick < 5; tick++) await Promise.resolve()
}

it('mutes the track, discards buffered speech and ignores VAD results already on the way', async () => {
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
  expect(chat.target.send).not.toHaveBeenCalled()
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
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

it('drops a pending transcription even if the microphone is unmuted before it resolves', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  const session = await start()
  const transcription = Promise.withResolvers<string>()
  mocks.transcribeRecording.mockReturnValueOnce(transcription.promise)
  frames(6, 0.9)
  frames(25, 0)
  expect(mocks.transcribeRecording).toHaveBeenCalledOnce()
  session.setMuted(true)
  session.setMuted(false)
  transcription.resolve('Discard these words')

  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Provider words', { spoken: true }))
  expect(chat.target.send).toHaveBeenCalledOnce()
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

it('voices the first cues ahead only with a voice on this computer, and stops the moment a reply needs the voice', async () => {
  const signals: AbortSignal[] = []
  mocks.synthesizeWithLocalModel.mockImplementation((_model, _text, { signal }: { signal: AbortSignal }) => {
    signals.push(signal)
    return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
  })
  mocks.ttsSelection = { source: 'provider', providerId: 'openai', modelId: 'gpt-4o-mini-tts' }
  await start()
  session!.end()
  // A provider voice is paid per request: nothing is voiced ahead.
  expect(mocks.synthesizeWithProvider).not.toHaveBeenCalled()
  expect(mocks.synthesizeWithLocalModel).not.toHaveBeenCalled()

  mocks.ttsSelection = { source: 'local', modelId: 'kokoro-82m' }
  await start()
  await vi.waitFor(() => expect(mocks.synthesizeWithLocalModel).toHaveBeenCalledOnce())
  expect(signals[0]!.aborted).toBe(false)
  chat.reply('The answer.')
  expect(signals[0]!.aborted).toBe(true)
  await afterFlush()
  // The second warm cue never starts once the reply has the voice.
  expect(mocks.synthesizeWithLocalModel).toHaveBeenCalledOnce()
})

it('closes after the closing reply finishes playing when voice.end targets this conversation, and ignores others', async () => {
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
    return { done, append: appendAudio, setHighlightKey: setHighlightKeyAudio, abort: abortAudio, setPaused: pauseAudio, finish: finishAudio }
  })
  const snapshots: string[] = []
  session = new VoiceSession({ target: chat.target, onChange: (snap) => snapshots.push(snap.state), endGraceMs: 0 })
  await expect(session.start()).resolves.toBe(true)

  // Another conversation's close event leaves this session open.
  for (const listener of voiceEndListeners) listener({ threadId: 'other-thread' })
  for (const listener of voiceEndListeners) listener({ botId: 'other-bot' })
  expect(session.snapshot.state).toBe('listening')

  // Simulate a turn in progress, then voice.end arrives before the closing reply finishes.
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  for (const listener of voiceEndListeners) listener({ threadId: 'thread' })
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
  for (const listener of voiceEndListeners) listener({ threadId: 'thread' })
  chat.end('turn-2')
  await vi.waitFor(() => expect(session!.snapshot.state).toBe('ended'))
  expect(session.snapshot.error).toBeUndefined()
  expect(releaseMicrophone).toHaveBeenCalledWith(7)
})
