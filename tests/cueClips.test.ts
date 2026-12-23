/**
 * Voice chat's spoken updates (cues) play from kept clips: the voice engine or a paid provider voices each phrase
 * once per voice and speed, and a cue voiced before plays at once. The expensive thing counted is a voicing request.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import type { SpeakOptions } from '../src/renderer/readAloud/playback'
import type { ReadAloudRoute } from '../src/renderer/speech/speechRoute'

const mocks = vi.hoisted(() => ({
  synthesizeWithLocalModel: vi.fn(),
  synthesizeWithProvider: vi.fn(),
  played: [] as Float32Array[],
  /** Whether a clip ends by itself; false keeps it playing until the session stops. */
  ends: true,
  disposed: 0
}))
vi.mock('../src/renderer/readAloud/localEngine', () => ({ synthesizeWithLocalModel: mocks.synthesizeWithLocalModel }))
vi.mock('../src/renderer/speech/remoteSpeechClient', () => ({ speakOnRemoteComputer: vi.fn() }))
vi.mock('../src/renderer/readAloud/playback', () => ({
  AudioQueuePlayer: class {
    activeCount = 0
    constructor(private readonly options: SpeakOptions) {}
    enqueue(samples: Float32Array, _rate: number, _pause: number, onDrain: () => void): void {
      mocks.played.push(samples)
      this.activeCount = 1
      this.options.onPlaying()
      if (mocks.ends) queueMicrotask(onDrain)
    }
    dispose(): void {
      mocks.disposed++
    }
  }
}))

const LOCAL: ReadAloudRoute = { source: 'local', modelId: 'kokoro-82m' }
const PROVIDER: ReadAloudRoute = { source: 'provider', providerId: 'openai', modelId: 'gpt-4o-mini-tts' }
/** Half a second of a 220 Hz tone, as decoded provider audio. */
const TONE = Float32Array.from({ length: 12_000 }, (_, index) => 0.3 * Math.sin((2 * Math.PI * 220 * index) / 24_000))

let cues: typeof import('../src/renderer/voice/cueClips')
let picker: typeof import('../src/renderer/voice/processingCues')

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  mocks.played.length = 0
  mocks.ends = true
  mocks.disposed = 0
  mocks.synthesizeWithLocalModel.mockImplementation(async (_model: string, text: string, { onClip }: { onClip: (samples: Float32Array, rate: number) => void }) => {
    onClip(new Float32Array(text.length * 100).fill(0.2), 24_000)
  })
  mocks.synthesizeWithProvider.mockResolvedValue({ audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg' })
  vi.stubGlobal('window', { mousse: { readAloud: { synthesizeWithProvider: mocks.synthesizeWithProvider } } })
  vi.stubGlobal('OfflineAudioContext', class {
    decodeAudioData = async () => ({ sampleRate: 24_000, getChannelData: () => TONE })
  })
  cues = await import('../src/renderer/voice/cueClips')
  picker = await import('../src/renderer/voice/processingCues')
})

function options(voice: string, speed: number, signal = new AbortController().signal): SpeakOptions {
  return { signal, voice, speed: () => speed, onPlaying: vi.fn(), onLevels: vi.fn(), pause: { paused: false } as SpeakOptions['pause'] }
}

const voicings = () => mocks.synthesizeWithLocalModel.mock.calls.length + mocks.synthesizeWithProvider.mock.calls.length

it.each([
  { name: 'a voice on this computer', route: LOCAL },
  { name: 'a provider voice', route: PROVIDER }
])('with $name, plays a cue voiced before at once and voices it again for another voice or speed', async ({ route }) => {
  const phrase = 'One moment.'
  await cues.playCue(route, phrase, options('a', 1))
  expect(voicings()).toBe(1)
  await cues.playCue(route, phrase, options('a', 1))
  expect(voicings()).toBe(1)
  expect(mocks.played).toHaveLength(2)
  expect(mocks.played[1]).toBe(mocks.played[0])
  await cues.playCue(route, phrase, options('a', 1.5))
  expect(voicings()).toBe(2)
  await cues.playCue(route, phrase, options('b', 1.5))
  expect(voicings()).toBe(3)
})

it('keeps a provider cue at the read-aloud speed, as the provider voice has no speed of its own', async () => {
  await cues.playCue(PROVIDER, 'One moment.', options('a', 1.5))
  // Half a second played half again as fast lasts about a third of a second.
  expect(mocks.played[0]!.length).toBeGreaterThan(7_000)
  expect(mocks.played[0]!.length).toBeLessThan(9_000)
})

it('voices the two shortest first cues ahead, which the first two cues of a wait then pick', async () => {
  expect(cues.WARM_CUE_PHRASES).toHaveLength(2)
  cues.warmCues({ source: 'local', modelId: 'kokoro-82m' }, 'a', 1)
  await vi.waitFor(() => expect(cues.WARM_CUE_PHRASES.every(cues.cueClipReady)).toBe(true))
  expect(mocks.synthesizeWithLocalModel).toHaveBeenCalledTimes(2)
  const pick = picker.createCuePicker(() => 0.99, cues.cueClipReady)
  const first = [pick('thinking'), pick('thinking')]
  expect(first.sort()).toEqual([...cues.WARM_CUE_PHRASES].sort())
  // The warm clips play from memory.
  await cues.playCue(LOCAL, first[0]!, options('a', 1))
  expect(mocks.synthesizeWithLocalModel).toHaveBeenCalledTimes(2)
})

it('voices nothing more once the warm is stopped', async () => {
  const signals: AbortSignal[] = []
  mocks.synthesizeWithLocalModel.mockImplementation((_model: string, _text: string, { signal }: { signal: AbortSignal }) => {
    signals.push(signal)
    return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
  })
  const stop = cues.warmCues({ source: 'local', modelId: 'kokoro-82m' }, 'a', 1)
  await vi.waitFor(() => expect(signals).toHaveLength(1))
  stop()
  expect(signals[0]!.aborted).toBe(true)
  for (let tick = 0; tick < 5; tick++) await Promise.resolve()
  expect(signals).toHaveLength(1)
  expect(cues.WARM_CUE_PHRASES.some(cues.cueClipReady)).toBe(false)
})

it('stops a playing cue at once when its session stops', async () => {
  mocks.ends = false
  const controller = new AbortController()
  const playing = cues.playCue(LOCAL, 'One moment.', options('a', 1, controller.signal))
  await vi.waitFor(() => expect(mocks.played).toHaveLength(1))
  controller.abort()
  await playing
  expect(mocks.disposed).toBe(1)
})
