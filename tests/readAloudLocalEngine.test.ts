import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpeakOptions } from '../src/renderer/readAloud/playback'
import type { LocalTtsModelId, NativeSpeechResult } from '../src/shared/readAloud'
import { PauseGate } from '../src/renderer/readAloud/playback'

vi.mock('../src/renderer/speech/audioLevels', () => ({
  createLevelMeter: () => ({ analyser: { connect: () => undefined }, levels: () => [] })
}))

type Engine = typeof import('../src/renderer/readAloud/localEngine')

const SAMPLE_RATE = 24_000

/** One segment, so one worker. */
const SHORT = 'Hello there, this is the first message.'
/** Two segments, so two WebAssembly workers; Kokoro's native engine uses one slot for any length. */
const LONG =
  'The quick brown fox jumps over the dog. ' +
  'Meanwhile the river runs past the old stone bridge.'

const loud = (): Float32Array => new Float32Array(2400).fill(0.3)

interface SpeakRequest {
  type: 'speak'
  id?: number
  text: string
  voice: string
  cut?: { startsMidSentence: boolean; endsMidSentence: boolean }
}

/** A worker or a native slot as the tests see it, in the order the engine created them. */
interface FakeEngine {
  terminated: number
  speakRequests(): SpeakRequest[]
  /** Sends loud audio for every request that has not been answered. Returns true if it answered any. */
  answerPending(): boolean
  /** The engine stops unexpectedly. */
  fail(message: string): void
}

let engines: FakeEngine[] = []

/** Stands in for a WebAssembly worker: records what the page sends and lets a test answer or fail it. */
class FakeWorker extends EventTarget implements FakeEngine {
  readonly posted: Array<{ type: string; id?: number }> = []
  readonly answered = new Set<number>()
  terminated = 0

  constructor(
    readonly url: URL,
    readonly options?: WorkerOptions
  ) {
    super()
    engines.push(this)
  }

  postMessage(message: { type: string; id?: number }): void {
    this.posted.push(message)
  }

  terminate(): void {
    this.terminated++
  }

  speakRequests(): SpeakRequest[] {
    return this.posted.filter((message): message is SpeakRequest => message.type === 'speak')
  }

  reply(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  fail(message: string): void {
    this.dispatchEvent(Object.assign(new Event('error'), { message }))
  }

  answerPending(): boolean {
    let answered = false
    for (const request of this.speakRequests()) {
      if (this.answered.has(request.id!)) continue
      this.answered.add(request.id!)
      this.reply({ type: 'audio', id: request.id, samples: loud(), sampleRate: SAMPLE_RATE })
      answered = true
    }
    return answered
  }
}

interface NativeRequest extends SpeakRequest {
  resolve: (result: NativeSpeechResult) => void
  reject: (error: Error) => void
  answered: boolean
}

/** Stands in for a native slot behind `window.mousse.readAloud.native*`. */
class FakeSlot implements FakeEngine {
  static exitListeners = new Set<(slotId: number) => void>()
  static next = 1
  readonly id = FakeSlot.next++
  readonly requests: NativeRequest[] = []
  terminated = 0
  cancelled = 0

  constructor(readonly modelId: string) {
    engines.push(this)
  }

  speakRequests(): SpeakRequest[] {
    return this.requests
  }

  answerPending(): boolean {
    let answered = false
    for (const request of this.requests) {
      if (request.answered) continue
      request.answered = true
      request.resolve({ samples: loud(), sampleRate: SAMPLE_RATE })
      answered = true
    }
    return answered
  }

  /** Main stops the slot's segment; it answers as cancelled. */
  cancel(): void {
    this.cancelled++
    for (const request of this.requests) {
      if (!request.answered) request.resolve({ error: 'The segment was cancelled' })
      request.answered = true
    }
  }

  close(error: Error): void {
    for (const request of this.requests) {
      if (!request.answered) request.reject(error)
      request.answered = true
    }
  }

  fail(): void {
    this.close(new Error('The voice engine stopped unexpectedly'))
    for (const listener of FakeSlot.exitListeners) listener(this.id)
  }
}

const slots = new Map<number, FakeSlot>()

function fakeNative() {
  return {
    nativeOpen: vi.fn(async (modelId: string) => {
      const slot = new FakeSlot(modelId)
      slots.set(slot.id, slot)
      return slot.id
    }),
    nativeSpeak: vi.fn(
      (slotId: number, text: string, voice: string) =>
        new Promise<NativeSpeechResult>((resolve, reject) => {
          slots.get(slotId)!.requests.push({ type: 'speak', text, voice, resolve, reject, answered: false })
        })
    ),
    nativeCancel: vi.fn(async (slotId: number) => slots.get(slotId)!.cancel()),
    nativeClose: vi.fn(async (slotId: number) => {
      const slot = slots.get(slotId)!
      slot.terminated++
      slot.close(new Error('The voice engine was stopped'))
    }),
    onNativeSlotExit: vi.fn((listener: (slotId: number) => void) => {
      FakeSlot.exitListeners.add(listener)
      return () => FakeSlot.exitListeners.delete(listener)
    })
  }
}

/** Lets promise callbacks (native slot replies, `onClip`) run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Answers every request, including the ones the answers lead to. */
async function answerAll(): Promise<void> {
  await flush()
  while (engines.some((engine) => engine.answerPending())) await flush()
}

interface FakeSource {
  onended: (() => void) | null
  stop: ReturnType<typeof vi.fn>
  /** When the clip was scheduled to play, in seconds. */
  startedAt?: number
}

class FakeAudioContext {
  static sources: FakeSource[] = []
  static current: FakeAudioContext
  onerror: (() => void) | null = null
  constructor() { FakeAudioContext.current = this }
  readonly currentTime = 0
  readonly sampleRate = SAMPLE_RATE
  readonly destination = {}
  suspend = async (): Promise<void> => undefined
  resume = async (): Promise<void> => undefined
  close = async (): Promise<void> => undefined
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, copyToChannel: () => undefined }
  }
  createBufferSource(): FakeSource & { connect: () => void; disconnect: () => void; start: (at: number) => void } {
    const source: FakeSource & { connect: () => void; disconnect: () => void; start: (at: number) => void } = {
      onended: null,
      connect: () => undefined,
      disconnect: () => undefined,
      start: (at: number) => {
        source.startedAt = at
      },
      stop: vi.fn()
    }
    FakeAudioContext.sources.push(source)
    return source
  }
}

interface Read {
  done: Promise<void>
  controller: AbortController
  onPlaying: ReturnType<typeof vi.fn>
}

let engine: Engine
let native: ReturnType<typeof fakeNative>

function startRead(text: string, controller = new AbortController(), modelId: LocalTtsModelId = 'kokoro-82m'): Read {
  const onPlaying = vi.fn()
  const options: SpeakOptions = {
    signal: controller.signal,
    onPlaying,
    voice: undefined,
    speed: () => 1,
    pause: new PauseGate(),
    onLevels: () => undefined
  }
  return { done: engine.speakWithLocalModel(modelId, text, options), controller, onPlaying }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  engines = []
  slots.clear()
  FakeSlot.exitListeners.clear()
  FakeAudioContext.sources = []
  native = fakeNative()
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  // 8 cores with shared memory: a budget of 4 threads per model.
  vi.stubGlobal('navigator', { hardwareConcurrency: 8 })
  vi.stubGlobal('window', { addEventListener: vi.fn(), mousse: { readAloud: { readLocalModelFile: vi.fn(async () => new Uint8Array()), ...native } } })
  // The engine keeps its worker pool, timer and request ids at module level.
  vi.resetModules()
  engine = await import('../src/renderer/readAloud/localEngine')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('local synthesis for a phone', () => {
  const synthesize = (text: string, onClip: (samples: Float32Array, rate: number) => void | Promise<void>, controller = new AbortController()) =>
    engine.synthesizeWithLocalModel('kokoro-82m', text, { signal: controller.signal, voice: undefined, speed: 1, onClip })

  it('keeps a slot the phone still holds when a desktop read on it stops, and the phone job completes', async () => {
    const text = Array.from({ length: 6 }, () => LONG).join('\n\n')
    const gates: Array<() => void> = []
    const phone = synthesize(text, () => new Promise<void>((resolve) => gates.push(resolve)))
    // Both slots voice the phone's first two segments; the phone is busy receiving the first.
    await answerAll()
    expect(gates).toHaveLength(1)

    // A desktop read on the same pool sends a segment to a slot the phone holds, then stops.
    const read = startRead(SHORT)
    await flush()
    read.controller.abort()
    await read.done
    await flush()

    expect(engines).toHaveLength(1)
    expect(engines.map((entry) => entry.terminated)).toEqual([0])
    while (gates.length > 0) {
      gates.shift()!()
      await answerAll()
    }
    await phone
    expect(engines.map((entry) => entry.terminated)).toEqual([0])
    // The stopped segment reached the shared slot, which stopped it; it made no sound.
    expect(engines.flatMap((entry) => entry.speakRequests().map((request) => request.text))).toContain(SHORT)
    expect(native.nativeCancel).toHaveBeenCalledTimes(1)
    expect(FakeAudioContext.sources).toHaveLength(0)
  })
})

describe('warming a model before voice mode reads', () => {
  it('loads the model once, and the read that follows uses it', async () => {
    engine.warmLocalEngine('kokoro-82m', 'bm_george')
    engine.warmLocalEngine('kokoro-82m', 'bm_george')
    await answerAll()
    expect(engines).toHaveLength(1)
    expect(engines[0].speakRequests().map((request) => [request.text, request.voice])).toEqual([['Hi.', 'bm_george']])

    const read = startRead(SHORT)
    await answerAll()
    for (const source of FakeAudioContext.sources) source.onended?.()
    await read.done
    expect(engines).toHaveLength(1)
    expect(engines[0].terminated).toBe(0)
  })

  it('never replaces the model a read is using', async () => {
    const read = startRead(SHORT)
    await flush()
    engine.warmLocalEngine('supertonic-3')
    await answerAll()
    for (const source of FakeAudioContext.sources) source.onended?.()
    await read.done
    expect(engines).toHaveLength(1)
    expect(engines[0].terminated).toBe(0)
    expect(FakeAudioContext.sources).toHaveLength(1)
  })
})

describe('how long a voice stays loaded', () => {
  const MINUTE = 60_000

  it('is five minutes after voice chat ends, and a new voice chat meanwhile reuses it', async () => {
    const end = engine.holdLocalEngine('kokoro-82m')
    await answerAll()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    end()
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    const endAgain = engine.holdLocalEngine('kokoro-82m')
    await answerAll()
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(engines.map((entry) => entry.terminated)).toEqual([0])
    endAgain()
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1)
    expect(engines[0].terminated).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(engines[0].terminated).toBe(1)
  })

  /** A voice chat's reply that stays open, on a voice that cannot stop a segment it computes. */
  const reply = (controller: AbortController, voice: LocalTtsModelId = 'supertonic-3') =>
    engine.speakWithLocalStream(voice, (async function* () {
      yield { text: SHORT }
      await new Promise(() => undefined)
    })(), { signal: controller.signal, onPlaying: vi.fn(), voice: undefined, speed: () => 1, pause: new PauseGate(), onLevels: () => undefined })

  it('starts again on a fresh, warmed voice when voice chat ends in the middle of a sentence, so the next one never waits for that', async () => {
    const end = engine.holdLocalEngine('supertonic-3')
    await answerAll()
    const stop = new AbortController()
    const spoken = reply(stop)
    await flush()
    const old = engines.filter((entry) => entry.speakRequests().some((request) => request.text !== 'Hi.'))
    expect(old).toHaveLength(1)
    stop.abort()
    await spoken
    expect(old[0].terminated).toBe(0)
    end()
    expect(old[0].terminated).toBe(1)
    const live = engines.filter((entry) => !entry.terminated)
    expect(live).toHaveLength(engines.length - 1)
    expect(live.length).toBeGreaterThan(0)
    expect(live.every((entry) => entry.speakRequests()[0]?.text === 'Hi.')).toBe(true)
    await answerAll()
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1)
    expect(live.map((entry) => entry.terminated)).toEqual(live.map(() => 0))
    await vi.advanceTimersByTimeAsync(1)
    expect(live.map((entry) => entry.terminated)).toEqual(live.map(() => 1))
  })

  it('is not spent on a reply whose speakers are gone: the reply says so, and the loaded voice stays for the next', async () => {
    const end = engine.holdLocalEngine('kokoro-82m')
    await answerAll()
    const spoken = reply(new AbortController(), 'kokoro-82m')
    const failed = expect(spoken).rejects.toThrow('could not be played')
    await answerAll()
    const speakers = FakeAudioContext.current
    for (let failure = 0; failure < 4; failure++) {
      speakers.onerror?.()
      await vi.advanceTimersByTimeAsync(5_000)
    }
    await failed
    expect(engines.map((entry) => entry.terminated)).toEqual([0])
    end()
  })

  it('leaves the voice alone that was loaded after this one was dropped', async () => {
    const end = engine.holdLocalEngine('kokoro-82m', 'af_heart')
    await answerAll()
    engine.disposeLocalEngine()
    const endNew = engine.holdLocalEngine('kokoro-82m', 'bm_george')
    await answerAll()
    end()
    await answerAll()
    expect(engines).toHaveLength(2)
    expect(engines[1].speakRequests().map((request) => request.voice)).toEqual(['bm_george'])
    endNew()
  })

  it('keeps the voice when a reply was interrupted but the voice has read on since', async () => {
    const end = engine.holdLocalEngine('supertonic-3')
    await answerAll()
    const stop = new AbortController()
    const spoken = reply(stop)
    await flush()
    stop.abort()
    await spoken
    const next = new AbortController()
    const after = reply(next)
    await answerAll()
    next.abort()
    await after
    end()
    expect(engines.map((entry) => entry.terminated)).toEqual(engines.map(() => 0))
  })

  it('is five minutes after the last warm-up from a phone', async () => {
    engine.warmLocalEngine('kokoro-82m')
    await answerAll()
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    engine.warmLocalEngine('kokoro-82m')
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(engines.map((entry) => entry.terminated)).toEqual([0])
    await vi.advanceTimersByTimeAsync(MINUTE + 1)
    expect(engines[0].terminated).toBe(1)
  })

  it('ends at once when another voice model is wanted, so two never stay loaded', async () => {
    const end = engine.holdLocalEngine('kokoro-82m')
    await answerAll()
    end()
    engine.warmLocalEngine('supertonic-3')
    await flush()
    expect(engines[0].terminated).toBe(1)
  })
})

describe('playback speed and pause scaling', () => {
  it('scales inter-chunk pauses down when speaking above 1x', async () => {
    const runAt = async (speed: number): Promise<number> => {
      FakeAudioContext.sources = []
      const controller = new AbortController()
      const done = engine.speakWithLocalModel('kokoro-82m', LONG, {
        signal: controller.signal,
        onPlaying: vi.fn(),
        voice: undefined,
        speed: () => speed,
        pause: new PauseGate(),
        onLevels: () => undefined
      })
      await answerAll()
      const [first, second] = FakeAudioContext.sources
      const gap = second!.startedAt! - first!.startedAt!
      for (const source of FakeAudioContext.sources) source.onended?.()
      await done
      return gap
    }
    const normalGap = await runAt(1)
    const fastGap = await runAt(3)
    expect(fastGap).toBeLessThan(normalGap)
  })
})
