import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'
import { VoiceSession } from '../src/renderer/voice/VoiceSession'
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
  useReadAloudStore: { getState: () => ({ selection: mocks.ttsSelection, syncProfile() {}, openPicker: mocks.ttsPicker }) }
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
    reply: (text: string, turnId = 'reply') => {
      for (const listener of replies) listener({ turnId, rowId: turnId, text, threadId: 'thread' })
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
let audio: StreamingReadOptions
let mic: { stop: ReturnType<typeof vi.fn>; stream: MediaStream; levels: { value: number } }
const closePcm = vi.fn()
const releaseMicrophone = vi.fn(async () => {})
const claimMicrophone = vi.fn(async () => ({ token: 7 }))
const voiceConversation = vi.fn(async () => {})

beforeEach(() => {
  vi.resetAllMocks()
  useAppStore.setState({ profileId: 'profile' })
  chat = fakeTarget()
  track = { enabled: true }
  mic = { stream: { getAudioTracks: () => [track] } as unknown as MediaStream, stop: vi.fn(), levels: { value: 0 } }
  mocks.selection = { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' }
  mocks.ttsSelection = true
  mocks.preferences = {}
  claimMicrophone.mockResolvedValue({ token: 7 })
  vi.stubGlobal('window', { mousse: { speech: { claimMicrophone, releaseMicrophone, voiceConversation } } })
  vi.stubGlobal('Worker', VadWorker)
  mocks.openMicrophone.mockResolvedValue(mic)
  mocks.capturePcm.mockImplementation(async (_stream, _rate, onSamples) => {
    receive = onSamples
    return { close: closePcm }
  })
  mocks.transcribeLocalSamples.mockResolvedValue('  Hello there. ')
  mocks.transcribeRecording.mockResolvedValue('Provider words')
  mocks.startStreamingSpeaker.mockImplementation((_key, _thread, options) => {
    audio = options
    const { promise: done, resolve } = Promise.withResolvers<void>()
    abortAudio = vi.fn(() => resolve())
    finishAudio = vi.fn(() => resolve())
    appendAudio = vi.fn()
    return { done, append: appendAudio, abort: abortAudio, finish: finishAudio }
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

it('shows live words, sends a completed turn, and streams and finishes just its reply', async () => {
  const session = await start()
  frames(405, 0.9)
  expect(session.snapshot.state).toBe('hearing')
  await vi.waitFor(() => expect(session.snapshot.partial).toBe('  Hello there. '))
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalledOnce())
  expect(vi.mocked(chat.target.send).mock.calls[0]?.[0]).toMatch(/^Hello there\./)
  expect(session.snapshot.state).toBe('thinking')
  chat.reply('Here is')
  chat.reply('Here is my answer.')
  expect(appendAudio.mock.calls).toEqual([['Here is'], [' my answer.']])
  audio.onPlaying?.()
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

it('ignores a short noise during playback, then interrupts only the audio after 250 ms of speech', async () => {
  const session = await start(true)
  chat.reply('An answer.')
  audio.onPlaying?.()
  frames(7, 0.9)
  frames(25, 0)
  expect(chat.target.send).not.toHaveBeenCalled()
  expect(abortAudio).not.toHaveBeenCalled()
  expect(session.snapshot.state).toBe('speaking')
  frames(7, 0.9)
  expect(abortAudio).not.toHaveBeenCalled()
  frames(1, 0.9)
  expect(abortAudio).toHaveBeenCalledOnce()
  expect(session.snapshot.state).toBe('hearing')
  chat.reply('An answer. More from the same run.')
  expect(appendAudio).toHaveBeenCalledOnce()
  frames(25, 0)
  await vi.waitFor(() => expect(chat.target.send).toHaveBeenCalled())
  chat.end()
  chat.reply('A new answer.', 'next')
  expect(mocks.startStreamingSpeaker).toHaveBeenCalledTimes(2)
})

it('keeps playback out of capture by default until a tap interrupts it', async () => {
  const session = await start()
  chat.reply('Playing through speakers.')
  audio.onPlaying?.()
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
