import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'
import { VoiceSession } from '../src/renderer/voice/VoiceSession'
import { CUE_PHRASES, CUE_TIMING } from '../src/renderer/voice/processingCues'
import type { VoiceReply, VoiceTarget } from '../src/renderer/voice/voiceTarget'
import type { StreamingReadOptions } from '../src/renderer/readAloud/readAloudStore'
import { VAD_FRAME_SAMPLES } from '../src/renderer/voice/vad'
import { createThreadVoiceTarget } from '../src/renderer/voice/threadVoiceTarget'
import { createBotVoiceTarget } from '../src/renderer/voice/botVoiceTarget'
import { useAppStore } from '../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../src/renderer/stores/botsStore'
import { message } from './renderer/fakeBotsClient'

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
vi.mock('../src/renderer/readAloud/localEngine', () => ({ holdLocalEngine: mocks.holdLocalEngine }))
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
  const ends = new Set<(turnId: string, error?: string) => void>()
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
    end: (turnId = 'reply', error?: string) => { for (const listener of ends) listener(turnId, error) },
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
let audio: StreamingReadOptions
let mic: { stop: ReturnType<typeof vi.fn>; stream: MediaStream; levels: { value: number }; drain: ReturnType<typeof vi.fn>; setEnabled: (enabled: boolean) => void }
const closePcm = vi.fn()
/** Audio the worklet captured but has not delivered yet. */
const captureBuffer: Float32Array[] = []
const releaseMicrophone = vi.fn(async () => {})
const claimMicrophone = vi.fn(async () => ({ token: 7 }))
const voiceConversation = vi.fn(async () => {})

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
  vi.stubGlobal('window', { mousse: { speech: { claimMicrophone, releaseMicrophone, voiceConversation } } })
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
    return { done, append: appendAudio, abort: abortAudio, setPaused: pauseAudio, finish: finishAudio }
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

async function start(interruptByVoice = false): Promise<VoiceSession> {
  session = new VoiceSession({ target: chat.target, settings: { interruptByVoice }, onChange: vi.fn() })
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

it.each([true, false])('opens the microphone keeping only the first voice when "Ignore other voices" is %s', async (isolateVoice) => {
  mocks.preferences = { isolateVoice }
  await start()
  // The bot's voice plays while the microphone is open, so voice chat keeps the browser's echo cancellation.
  expect(mocks.openMicrophone).toHaveBeenCalledWith({ reduceNoise: true, isolateVoice, browserProcessing: true })
})

it('shows live words, sends a completed turn, and streams and finishes just its reply', async () => {
  const session = await start()
  frames(405, 0.9)
  expect(session.snapshot.state).toBe('hearing')
  await vi.waitFor(() => expect(session.snapshot.partial).toBe('Hello there.'))
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  expect(vi.mocked(chat.target.send).mock.calls[0]?.[0]).toMatch(/^Hello there\./)
  expect(session.snapshot.state).toBe('thinking')
  chat.reply('Here is')
  chat.reply('Here is my answer.')
  expect(appendAudio.mock.calls).toEqual([['Here is'], [' my answer.']])
  audio.onPlaying?.()
  await afterFlush()
  expect(session.snapshot.state).toBe('speaking')
  chat.end()
  await vi.waitFor(() => expect(session.snapshot.state).toBe('listening'))
  expect(finishAudio).toHaveBeenCalledOnce()
})

// Main keeps the replies a voice chat speaks from alerting, by the conversation its claim names.
it.each([
  ['a thread on screen', true],
  ['a Quick chat, whose thread its first spoken message makes', false]
])('tells main the conversation it talks in: %s', async (_case, known) => {
  let threadId: string | null = known ? 'thread' : null
  chat = fakeTarget(() => threadId ? { threadId } : null)
  vi.mocked(chat.target.send).mockImplementation(async () => { threadId = 'thread' })
  await start()
  expect(voiceConversation.mock.calls).toEqual(known ? [[7, { threadId: 'thread' }]] : [])
  frames(405, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(voiceConversation.mock.calls).toEqual([[7, { threadId: 'thread' }]]))
})

it('uses one provider recording on Send now, then accepts a new turn', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  const session = await start()
  frames(5, 0.9)
  expect(mocks.transcribeRecording).not.toHaveBeenCalled()
  session.sendNow()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Provider words', { spoken: true }))
  const recording = mocks.transcribeRecording.mock.calls[0][0] as Blob
  expect(recording.type).toBe('audio/wav')
  expect(recording.size).toBe(44 + 5 * VAD_FRAME_SAMPLES * 2)
  expect(mocks.transcribeLocalSamples).not.toHaveBeenCalled()
  frames(5, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledTimes(2))
})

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

it.each(['thread', 'bot chat'] as const)('sends the spoken option from the session through the %s target', async (kind) => {
  const send = vi.fn(async () => undefined)
  const request = vi.fn(async () => ({ message: message(1, { author: 'owner', text: 'Provider words' }) }))
  Object.assign(window.mousse, { platformRequest: { request } })
  useAppStore.setState({ activeThreadId: 'thread' })
  const target = kind === 'thread'
    ? createThreadVoiceTarget('thread', send)
    : createBotVoiceTarget('bot')
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  session = new VoiceSession({ target, settings: {}, onChange: vi.fn() })
  await expect(session.start()).resolves.toBe(true)
  frames(5, 0.9)
  session.sendNow()
  if (kind === 'thread') {
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('Provider words', { spoken: true }))
  } else {
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('bots.chat.send', expect.objectContaining({
      botId: 'bot', text: 'Provider words', spoken: true
    })))
  }
})

it('speaks a short reply whose message reaches the thread after its turn settled', async () => {
  useAppStore.setState({ activeThreadId: 'thread', messages: [], turnStates: {} })
  session = new VoiceSession({ target: createThreadVoiceTarget('thread', vi.fn(async () => undefined)), settings: {}, onChange: vi.fn() })
  await expect(session.start()).resolves.toBe(true)
  const turn = (phase: 'thinking' | 'completed') => ({ thread: { threadId: 'thread', turnId: 'fast', phase, updatedAt: '2026-01-01T00:00:00.000Z' } })
  useAppStore.setState({ turnStates: turn('thinking') })
  useAppStore.setState({ turnStates: turn('completed') })
  expect(mocks.startStreamingSpeaker).not.toHaveBeenCalled()
  useAppStore.setState({ messages: [{ id: 'answer', turnId: 'fast', role: 'assistant', content: 'Here is a reply.', timestamp: '2026-01-01T00:00:00.000Z' }] })
  expect(mocks.startStreamingSpeaker).toHaveBeenCalledWith('voice:fast', 'thread', expect.anything())
  expect(appendAudio).toHaveBeenCalledWith('Here is a reply.')
  expect(finishAudio).toHaveBeenCalledOnce()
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

it('ignores a short noise during playback, pauses the audio after 250 ms of speech, and stops it once words confirm', async () => {
  const session = await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  await afterFlush()
  frames(7, 0.9)
  frames(25, 0)
  expect(chat.target.send).not.toHaveBeenCalled()
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('speaking')
  frames(7, 0.9)
  expect(abortAudio).not.toHaveBeenCalled()
  frames(1, 0.9)
  expect(pauseAudio).toHaveBeenCalledWith(true)
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('hearing')
  frames(25, 0)
  // "Hello there." is two words: a real interruption.
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalled())
  expect(abortAudio).toHaveBeenCalledOnce()
  chat.reply('An answer. More from the same run.')
  expect(appendAudio).toHaveBeenCalledOnce()
  chat.end()
  chat.reply('A new answer.', 'next')
  expect(mocks.startStreamingSpeaker).toHaveBeenCalledTimes(2)
})

/** Lets the capture buffer flush that playback starts, as it does a few milliseconds in. */
async function afterFlush(): Promise<void> {
  for (let tick = 0; tick < 5; tick++) await Promise.resolve()
}

/** One frame per score; each frame's samples hold `level(index)`, so the recording can be checked. */
function scored(probabilities: number[], level = (_index: number) => 0.25): void {
  probabilities.forEach((probability, index) => {
    const previous = VadWorker.current.pending
    receive(new Float32Array(VAD_FRAME_SAMPLES).fill(level(index)))
    if (VadWorker.current.pending > previous) VadWorker.current.score([probability])
  })
}

it('never shows a squeak while a reply is on its way, plays the reply and sends nothing without words', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  const session = await start()
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  mocks.transcribeRecording.mockResolvedValue('')
  scored([0.59, 0.52, 0.24])
  expect(session.snapshot.state).toBe('thinking')
  frames(25, 0)
  expect(session.snapshot.state).toBe('thinking')
  chat.reply('The answer.')
  expect(appendAudio).toHaveBeenCalledWith('The answer.')
  audio.onPlaying?.()
  await afterFlush()
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('speaking')
  await vi.waitFor(() => expect(mocks.transcribeRecording).toHaveBeenCalledTimes(2))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(chat.target.send).toHaveBeenCalledOnce()
})

it.each([false, true])('holds a reply back for a short word said just before it starts playing (interrupt by voice %s)', async (interruptByVoice) => {
  await start(interruptByVoice)
  chat.reply('An answer.')
  scored([0.9, 0.9, 0.9])
  audio.onPlaying?.()
  await afterFlush()
  await vi.waitFor(() => expect(pauseAudio).toHaveBeenCalledWith(true))
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith(expect.stringMatching(/^Hello there[.]/), { spoken: true }))
  expect(abortAudio).toHaveBeenCalledOnce()
  expect(chat.target.send).toHaveBeenCalledOnce()
})

it('holds a reply back while the user is already talking', async () => {
  const session = await start()
  chat.reply('An answer.')
  scored([0.9, 0.9, 0.9, 0.9, 0.9])
  audio.onPlaying?.()
  await afterFlush()
  expect(pauseAudio).toHaveBeenCalledWith(true)
  expect(session.snapshot.state).toBe('hearing')
  frames(25, 0)
  await vi.waitFor(() => expect(abortAudio).toHaveBeenCalledOnce())
})

// Audio from before playback is late in two places: in the worklet's batch, and waiting for its scores.
it.each([
  ['its scores arrive after playback starts', false],
  ['its scores arrive after playback starts', true],
  ['its audio is still in the capture buffer', false],
  ['its audio is still in the capture buffer', true]
])('holds a reply back for a quick word when %s (interrupt by voice %s)', async (late, interruptByVoice) => {
  await start(interruptByVoice)
  chat.reply('An answer.')
  const word = new Float32Array(2 * VAD_FRAME_SAMPLES).fill(0.25)
  if (late === 'its audio is still in the capture buffer') captureBuffer.push(word)
  else receive(word)
  audio.onPlaying?.()
  await afterFlush()
  expect(track.enabled).toBe(true)
  await vi.waitFor(() => expect(VadWorker.current.pending).toBe(2))
  VadWorker.current.score([0.544, 0.633])
  await vi.waitFor(() => expect(pauseAudio).toHaveBeenCalledWith(true))
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith(expect.stringMatching(/^Hello there[.]/), { spoken: true }))
  expect(abortAudio).toHaveBeenCalledOnce()
})

it.each([false, true])('holds a reply back for a quick word whose last frame playback starts inside (interrupt by voice %s)', async (interruptByVoice) => {
  await start(interruptByVoice)
  chat.reply('An answer.')
  // One and three quarter frames before playback; the rest of the second frame arrives just after.
  receive(new Float32Array(VAD_FRAME_SAMPLES + 384).fill(0.25))
  audio.onPlaying?.()
  await afterFlush()
  VadWorker.current.score([0.544])
  expect(track.enabled).toBe(true)
  receive(new Float32Array(VAD_FRAME_SAMPLES - 384).fill(0.25))
  VadWorker.current.score([0.633])
  expect(pauseAudio).toHaveBeenCalledWith(true)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith(expect.stringMatching(/^Hello there[.]/), { spoken: true }))
  expect(abortAudio).toHaveBeenCalledOnce()
})

it.each([false, true])('never lets sound from the speakers confirm a click made just before playback (interrupt by voice %s)', async (interruptByVoice) => {
  const session = await start(interruptByVoice)
  chat.reply('An answer.')
  scored([0.9])
  audio.onPlaying?.()
  await afterFlush()
  await vi.waitFor(() => expect(track.enabled).toBe(interruptByVoice))
  scored([0.9, 0.9, 0.9, 0.9])
  frames(25, 0)
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('speaking')
  expect(mocks.transcribeLocalSamples).not.toHaveBeenCalled()
})

it('does not let a dropped sound or long borderline sound count towards interrupting playback', async () => {
  await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  await afterFlush()
  scored([0.9, 0.9, ...new Array(25).fill(0.45), 0.9, 0.9, 0.9, 0.9, 0.9, 0.9])
  frames(25, 0)
  scored([0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, ...new Array(300).fill(0.4), 0.9])
  expect(abortAudio).not.toHaveBeenCalled()
  expect(pauseAudio).not.toHaveBeenCalled()
})

it('keeps the next utterance when a sound made during playback is rejected', async () => {
  await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  await afterFlush()
  scored([0.9, 0.9, 0.9, ...new Array(24).fill(0)])
  // The sound's last quiet frame and the next utterance reach the detector before any of their scores return.
  for (let frame = 0; frame < 9; frame++) receive(new Float32Array(VAD_FRAME_SAMPLES).fill(frame ? 0.25 : 0))
  VadWorker.current.score([0, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9])
  expect(pauseAudio).toHaveBeenCalledWith(true)
})

it('keeps a reply that arrives during a short sound, and sends nothing when the sound had no words', async () => {
  const session = await start()
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  mocks.transcribeLocalSamples.mockResolvedValue('')
  scored([0.9, 0.9, 0.9])
  expect(session.snapshot.state).toBe('thinking')
  chat.reply('The answer.')
  expect(appendAudio).toHaveBeenCalledWith('The answer.')
  frames(25, 0)
  audio.onPlaying?.()
  await afterFlush()
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('speaking')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(chat.target.send).toHaveBeenCalledOnce()
})

it('sends one short word that never lasts long enough to confirm', async () => {
  await start()
  scored([0.773, 0.856, 0.974, 0.364, 0.351])
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
})

it('sends a word on Send now before it is confirmed as speech', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  const session = await start()
  scored([0.9, 0.9])
  session.sendNow()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Provider words', { spoken: true }))
  expect((mocks.transcribeRecording.mock.calls[0][0] as Blob).size).toBe(44 + 2 * VAD_FRAME_SAMPLES * 2)
})

it('records a hesitant start from its first frame', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  await start()
  // The longest start the detector allows: a confident frame, then two quiet ones, five times over.
  const onset = [0.9, 0.2, 0.2, 0.9, 0.2, 0.2, 0.9, 0.2, 0.2, 0.9, 0.2, 0.2, 0.9]
  scored([0, 0, ...onset], (index) => (index + 1) / 64)
  frames(25, 0)
  await vi.waitFor(() => expect(mocks.transcribeRecording).toHaveBeenCalledOnce())
  const wav = new DataView(await (mocks.transcribeRecording.mock.calls[0][0] as Blob).arrayBuffer())
  const firstSample = (frame: number): number => wav.getInt16(44 + frame * VAD_FRAME_SAMPLES * 2, true) / 32768
  // Two frames of lead-in, then every frame of the start in order.
  for (let frame = 0; frame < 2 + onset.length; frame++) expect(firstSample(frame)).toBeCloseTo((frame + 1) / 64, 3)
})

it('pauses playback on speech with one borderline frame in it', async () => {
  await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  await afterFlush()
  scored([0.9, 0.9, 0.9, 0.9, 0.45, 0.9, 0.9, 0.9])
  expect(pauseAudio).not.toHaveBeenCalled()
  scored([0.9])
  expect(pauseAudio).toHaveBeenCalledWith(true)
})

it('keeps playing through borderline sound that is not confidently speech', async () => {
  const session = await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  await afterFlush()
  frames(5, 0.9)
  frames(20, 0.4)
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('speaking')
})

describe('a pause while sound over a reply is checked', () => {
  async function overPlayback(transcript: string): Promise<VoiceSession> {
    const session = await start(true)
    chat.reply('An answer.')
    audio.onPlaying?.()
    await afterFlush()
    mocks.transcribeLocalSamples.mockResolvedValue(transcript)
    frames(8, 0.9)
    expect(pauseAudio).toHaveBeenLastCalledWith(true)
    expect(abortAudio).not.toHaveBeenCalled()
    // The paused reply is silent, so the microphone stays open and the session shows it is hearing.
    expect(session.snapshot.state).toBe('hearing')
    expect(track.enabled).toBe(true)
    frames(25, 0)
    await vi.waitFor(() => expect(mocks.transcribeLocalSamples).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return session
  }

  // A sound with no words is how noise that passed the detector ends.
  it.each(['', '  ', 'Uh.', 'hey', 'Hm?'])('resumes the reply and sends nothing when the sound was %j', async (transcript) => {
    const session = await overPlayback(transcript)
    expect(pauseAudio).toHaveBeenLastCalledWith(false)
    expect(abortAudio).not.toHaveBeenCalled()
    expect(chat.target.send).not.toHaveBeenCalled()
    expect(session.snapshot.state).toBe('speaking')
    chat.reply('An answer. And more.')
    expect(appendAudio).toHaveBeenLastCalledWith(' And more.')
  })

  it.each(['Actually, check the tests.', 'wait, check the tests instead'])('stops the reply and sends %j', async (transcript) => {
    await overPlayback(transcript)
    expect(abortAudio).toHaveBeenCalledOnce()
    expect(chat.target.send).toHaveBeenCalledWith(transcript, { spoken: true })
    chat.reply('An answer. More.')
    expect(appendAudio).toHaveBeenCalledOnce()
  })

  it.each(['Stop.', 'wait', 'Hold on!', 'pause', 'Quiet', 'cancel', 'never mind', 'shut up'])('stops the reply on %j alone and sends no message', async (transcript) => {
    await overPlayback(transcript)
    expect(abortAudio).toHaveBeenCalledOnce()
    expect(chat.target.send).not.toHaveBeenCalled()
  })

  it('stops the reply as soon as live words show a real interruption', async () => {
    const session = await start(true)
    chat.reply('An answer.')
    audio.onPlaying?.()
    await afterFlush()
    mocks.transcribeLocalSamples.mockResolvedValue('No, use the other file.')
    frames(405, 0.9)
    await vi.waitFor(() => expect(session.snapshot.partial).toBe('No, use the other file.'))
    expect(abortAudio).toHaveBeenCalledOnce()
    frames(25, 0)
    await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith(expect.stringMatching(/^No, use the other file[.]/), { spoken: true }))
  })

  it('plays a reply that starts during a stray sound once the sound proves to have no words', async () => {
    const session = await start()
    chat.reply('An answer.')
    mocks.transcribeLocalSamples.mockResolvedValue('')
    scored([0.9, 0.9, 0.9, 0.9, 0.9])
    audio.onPlaying?.()
    await afterFlush()
    expect(pauseAudio).toHaveBeenLastCalledWith(true)
    expect(abortAudio).not.toHaveBeenCalled()
    frames(25, 0)
    await vi.waitFor(() => expect(pauseAudio).toHaveBeenLastCalledWith(false))
    expect(abortAudio).not.toHaveBeenCalled()
    expect(chat.target.send).not.toHaveBeenCalled()
    expect(session.snapshot.state).toBe('speaking')
  })

  it('stops a paused reply and sends one word on Send now', async () => {
    const session = await start(true)
    chat.reply('An answer.')
    audio.onPlaying?.()
    await afterFlush()
    mocks.transcribeLocalSamples.mockResolvedValue('Yes.')
    frames(8, 0.9)
    expect(pauseAudio).toHaveBeenLastCalledWith(true)
    session.sendNow()
    expect(abortAudio).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Yes.', { spoken: true }))
  })

  it('stops a paused reply at once on a tap', async () => {
    const session = await start(true)
    chat.reply('An answer.')
    audio.onPlaying?.()
    await afterFlush()
    frames(8, 0.9)
    expect(pauseAudio).toHaveBeenLastCalledWith(true)
    session.interrupt()
    expect(abortAudio).toHaveBeenCalledOnce()
  })
})

it('stops playback at once on a tap with Interrupt by voice on', async () => {
  const session = await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  await afterFlush()
  session.interrupt()
  expect(abortAudio).toHaveBeenCalledOnce()
  expect(pauseAudio).not.toHaveBeenCalled()
})

it('keeps playback out of capture by default until a tap interrupts it', async () => {
  const session = await start()
  chat.reply('Playing through speakers.')
  audio.onPlaying?.()
  await afterFlush()
  frames(40, 0.9)
  expect(abortAudio).not.toHaveBeenCalled()
  expect(mocks.transcribeLocalSamples).not.toHaveBeenCalled()
  session.sendNow()
  expect(abortAudio).toHaveBeenCalledOnce()
  frames(7, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalled())
})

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

it('sends nothing on silence and keeps listening after a refused send', async () => {
  const session = await start()
  frames(100, 0)
  session.sendNow()
  expect(chat.target.send).not.toHaveBeenCalled()
  vi.mocked(chat.target.send).mockRejectedValueOnce(new Error('Send was refused'))
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(session.snapshot.error).toBe('Send was refused'))
  expect(session.snapshot.state).toBe('listening')
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledTimes(2))
})

it('reports a refusal posted after admission and returns to listening', async () => {
  const session = await start()
  frames(6, 0.9)
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  expect(session.snapshot.state).toBe('thinking')
  chat.end('refusal', 'Permission was refused')
  expect(session.snapshot).toMatchObject({ state: 'listening', error: 'Permission was refused' })
})

it('reports a speaker failure and can speak the next reply', async () => {
  const session = await start()
  chat.reply('The first reply.')
  audio.onPlaying?.()
  await afterFlush()
  audio.onError?.('The voice engine stopped unexpectedly')
  abortAudio()
  chat.end()
  await vi.waitFor(() => expect(session.snapshot.state).toBe('listening'))
  expect(session.snapshot.error).toContain('voice engine stopped')
  chat.reply('The next reply.', 'next')
  expect(mocks.startStreamingSpeaker).toHaveBeenCalledTimes(2)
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

it('ends audio, capture and subscriptions, dropping transcription that comes back afterward', async () => {
  mocks.selection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
  const session = await start()
  const transcription = Promise.withResolvers<string>()
  mocks.transcribeRecording.mockReturnValueOnce(transcription.promise)
  frames(6, 0.9)
  frames(25, 0)
  chat.reply('Playing when we leave.')
  audio.onPlaying?.()
  await afterFlush()
  session.end()
  transcription.resolve('Late words')
  await transcription.promise
  expect(session.snapshot.state).toBe('ended')
  expect(abortAudio).toHaveBeenCalledOnce()
  expect(VadWorker.current.terminate).toHaveBeenCalledOnce()
  expect(closePcm).toHaveBeenCalledOnce()
  expect(mic.stop).toHaveBeenCalledOnce()
  expect(releaseMicrophone).toHaveBeenCalledWith(7)
  expect(chat.subscriptions()).toBe(0)
  expect(chat.target.send).not.toHaveBeenCalled()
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

it('keeps a local voice loaded for the whole voice chat and lets it go when the chat ends', async () => {
  const release = vi.fn()
  mocks.holdLocalEngine.mockReturnValue(release)
  mocks.ttsSelection = { source: 'local', modelId: 'kitten-tts-mini', label: 'Kitten' }
  const session = await start()
  expect(mocks.holdLocalEngine).toHaveBeenCalledExactlyOnceWith('kitten-tts-mini', 'warm-voice')
  expect(release).not.toHaveBeenCalled()

  session.end()
  session.end()
  expect(release).toHaveBeenCalledOnce()
})

it('does not load a local voice when replies use a provider voice', async () => {
  mocks.ttsSelection = { source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI' }
  await start()
  expect(mocks.holdLocalEngine).not.toHaveBeenCalled()
})

it('runs on the computer chosen for speech with no models on this one, sending it each turn', async () => {
  mocks.selection = null
  mocks.ttsSelection = null
  mocks.preferences = { dictationNode: 'studio', readAloudNode: 'studio' }
  mocks.transcribeOnRemoteComputer.mockResolvedValue('Remote words')
  const session = await start()
  expect(mocks.sttPicker).not.toHaveBeenCalled()
  expect(mocks.ttsPicker).not.toHaveBeenCalled()
  expect(mocks.holdLocalEngine).not.toHaveBeenCalled()
  frames(5, 0.9)
  session.sendNow()
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledWith('Remote words', { spoken: true }))
  const [node, recording] = mocks.transcribeOnRemoteComputer.mock.calls[0] as [string, Blob]
  expect(node).toBe('studio')
  expect(recording.type).toBe('audio/wav')
  expect(mocks.transcribeRecording).not.toHaveBeenCalled()
  expect(session.snapshot.error).toBeUndefined()
})

it('opens the dictation picker only when neither a model nor a computer is chosen', async () => {
  mocks.selection = null
  session = new VoiceSession({ target: chat.target, settings: {}, onChange: vi.fn() })
  await expect(session.start()).resolves.toBe(false)
  expect(mocks.sttPicker).toHaveBeenCalledOnce()
  expect(mocks.openMicrophone).not.toHaveBeenCalled()
})

describe('processing cues', () => {
  interface Spoken {
    key: string
    options: StreamingReadOptions
    append: ReturnType<typeof vi.fn>
    abort: ReturnType<typeof vi.fn>
    finish: ReturnType<typeof vi.fn>
    end: () => void
  }
  let spoken: Spoken[]
  const cues = () => spoken.filter(({ key }) => key.startsWith('voice-cue:'))
  const replies = () => spoken.filter(({ key }) => key.startsWith('voice:'))
  const phraseOf = (cue: Spoken) => cue.append.mock.calls[0]?.[0] as string
  /** Lets the spoken turn's transcription and admission run, without moving the clock. */
  const settle = async () => {
    for (let tick = 0; tick < 30; tick++) await Promise.resolve()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    spoken = []
    mocks.startStreamingSpeaker.mockImplementation((key: string, _thread, options: StreamingReadOptions) => {
      const { promise: done, resolve } = Promise.withResolvers<void>()
      const entry: Spoken = { key, options, append: vi.fn(), abort: vi.fn(() => resolve()), finish: vi.fn(), end: () => resolve() }
      spoken.push(entry)
      return { done, append: entry.append, abort: entry.abort, finish: entry.finish }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function startWaiting(options: { interruptByVoice?: boolean; processingCues?: boolean } = {}): Promise<VoiceSession> {
    session = new VoiceSession({ target: chat.target, settings: options, onChange: vi.fn() })
    await expect(session.start()).resolves.toBe(true)
    frames(6, 0.9)
    frames(25, 0)
    await settle()
    expect(chat.target.send).toHaveBeenCalledOnce()
    expect(session.snapshot.state).toBe('thinking')
    return session
  }

  it('says nothing when the reply starts within four seconds', async () => {
    await startWaiting()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs - 1)
    chat.reply('Quick answer.')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toEqual([])
    expect(replies()).toHaveLength(1)
  })

  it('speaks a thinking cue after the delay, stops it when the reply’s words arrive, and keeps it out of the conversation', async () => {
    const session = await startWaiting()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(cues()).toHaveLength(1)
    const [cue] = cues()
    expect(CUE_PHRASES.thinking).toContain(phraseOf(cue!))
    expect(cue!.finish).toHaveBeenCalledOnce()
    // A playing cue shows as speaking, so the composer and the pill offer Stop the voice.
    cue!.options.onPlaying?.()
    expect(session.snapshot.state).toBe('speaking')

    chat.reply('The real answer.')
    expect(cue!.abort).toHaveBeenCalledOnce()
    expect(cue!.abort.mock.invocationCallOrder[0]).toBeLessThan(mocks.startStreamingSpeaker.mock.invocationCallOrder.at(-1)!)
    expect(replies()[0]!.append).toHaveBeenCalledWith('The real answer.')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toHaveLength(1)
    expect(chat.target.send).toHaveBeenCalledOnce()
  })

  it('says it is checking once a tool runs, and keeps giving varied updates while the turn works', async () => {
    await startWaiting()
    chat.tool()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    cues().at(-1)!.end()
    await settle()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.followUpMs[0]!)
    expect(cues()).toHaveLength(2)
    const [first, second] = cues().map(phraseOf)
    expect(CUE_PHRASES.checking).toContain(first)
    expect(CUE_PHRASES.working).toContain(second)
  })

  it('finishes the words before a tool, covers the silent tool wait with a matching cue, and speaks the words after it anew', async () => {
    await startWaiting()
    chat.reply('Let me look that up.')
    const [opening] = replies()
    chat.tool('reply', 'reply:tool', 'search')
    // The opening words finish playing; no cue talks over them.
    expect(opening!.finish).toHaveBeenCalledOnce()
    expect(opening!.abort).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs * 2)
    expect(cues()).toEqual([])

    // Once they drained, the tool wait gets its cue.
    opening!.end()
    await settle()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(cues()).toHaveLength(1)
    const [cue] = cues()
    expect(CUE_PHRASES['tool-search']).toContain(phraseOf(cue!))

    // The words after the tool stop the cue and play as a new stretch of the same turn.
    chat.reply('It is sunny today.', 'reply', 'reply:after')
    expect(cue!.abort).toHaveBeenCalledOnce()
    expect(replies()).toHaveLength(2)
    expect(replies()[1]!.key).not.toBe(opening!.key)
    expect(replies()[1]!.append).toHaveBeenCalledWith('It is sunny today.')
    expect(opening!.append).not.toHaveBeenCalledWith('It is sunny today.')
    chat.end()
    expect(replies()[1]!.finish).toHaveBeenCalledOnce()
  })

  it('keeps a cue that is about to play through a short sound with no words', async () => {
    await startWaiting()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(cues()).toHaveLength(1)
    mocks.transcribeLocalSamples.mockResolvedValue('')
    scored([0.9, 0.9, 0.9])
    frames(25, 0)
    await settle()
    expect(cues()[0]!.abort).not.toHaveBeenCalled()
    expect(chat.target.send).toHaveBeenCalledOnce()
  })

  it('does not hear its own cue: the microphone is off while one plays unless Interrupt by voice is on', async () => {
    await startWaiting()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    cues()[0]!.options.onPlaying?.()
    await afterFlush()
    expect(track.enabled).toBe(false)
    cues()[0]!.end()
    await settle()
    expect(track.enabled).toBe(true)
  })

  it('stops on Stop the voice and says nothing more until the next spoken turn, even after speech that sends nothing', async () => {
    const session = await startWaiting()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    cues()[0]!.options.onPlaying?.()
    session.interrupt()
    expect(cues()[0]!.abort).toHaveBeenCalledOnce()
    expect(track.enabled).toBe(true)
    expect(session.snapshot.state).toBe('thinking')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toHaveLength(1)

    mocks.transcribeLocalSamples.mockResolvedValueOnce('  ')
    frames(6, 0.9)
    frames(25, 0)
    await settle()
    expect(chat.target.send).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toHaveLength(1)

    frames(6, 0.9)
    frames(25, 0)
    await settle()
    expect(chat.target.send).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    expect(cues()).toHaveLength(2)
  })

  it('stops when the user speaks over a cue with Interrupt by voice on, and still speaks the reply', async () => {
    const session = await startWaiting({ interruptByVoice: true })
    chat.tool()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    cues()[0]!.options.onPlaying?.()
    mocks.transcribeLocalSamples.mockResolvedValueOnce('  ')
    frames(8, 0.9)
    expect(cues()[0]!.abort).toHaveBeenCalledOnce()
    expect(session.snapshot.state).toBe('hearing')
    frames(25, 0)
    await settle()
    expect(chat.target.send).toHaveBeenCalledOnce()

    chat.reply('The real answer.')
    expect(replies()[0]!.append).toHaveBeenCalledWith('The real answer.')
  })

  it('leaves a message the user is having read aloud playing', async () => {
    await startWaiting()
    mocks.readAloudActiveKey = 'message-1'
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toEqual([])
  })

  it('waits for speech that starts before a cue to finish', async () => {
    const session = await startWaiting()
    frames(6, 0.9)
    expect(session.snapshot.state).toBe('hearing')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toEqual([])
  })

  it.each([
    ['the turn ends without words', () => chat.end()],
    ['the turn fails', () => chat.end('reply', 'The run failed')],
    ['voice chat ends', () => session!.end()]
  ])('stops a playing cue and schedules no more when %s', async (_case, stop) => {
    await startWaiting()
    await vi.advanceTimersByTimeAsync(CUE_TIMING.initialDelayMs)
    stop()
    expect(cues()[0]!.abort).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toHaveLength(1)
  })

  it('stays quiet with the setting off', async () => {
    await startWaiting({ processingCues: false })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(cues()).toEqual([])
  })
})
