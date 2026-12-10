import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpeakOptions } from '../src/renderer/readAloud/playback'
import type { LocalTtsModelId, NativeSpeechResult } from '../src/shared/readAloud'
import { PauseGate } from '../src/renderer/readAloud/playback'
import { CLIP_GAP_SECONDS, COMMA_GAP_SECONDS, PARAGRAPH_GAP_SECONDS } from '../src/renderer/readAloud/localPlayback'
import { splitSpeechSegments } from '../src/renderer/readAloud/speechText'

vi.mock('../src/renderer/speech/audioLevels', () => ({
  createLevelMeter: () => ({ analyser: { connect: () => undefined }, levels: () => [] })
}))

type Engine = typeof import('../src/renderer/readAloud/localEngine')

const IDLE_MS = 5 * 60_000
const SAMPLE_RATE = 24_000

/** One segment, so one worker. */
const SHORT = 'Hello there, this is the first message.'
const OTHER_SHORT = 'And this is the next paragraph.'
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

/** Voices every segment, plays every clip to its end and waits for the read to resolve. */
async function finishRead(read: Read): Promise<void> {
  await answerAll()
  for (const source of [...FakeAudioContext.sources]) source.onended?.()
  await read.done
}

const workers = (): FakeWorker[] => engines.filter((entry): entry is FakeWorker => entry instanceof FakeWorker)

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

const streamOptions = (controller: AbortController): SpeakOptions => ({
  signal: controller.signal,
  voice: undefined,
  speed: () => 1,
  pause: new PauseGate(),
  onPlaying: vi.fn(),
  onLevels: () => undefined
})

it('voices streamed sentences ahead of playback on every worker, plays one clip at a time and unloads the voice when stopped', async () => {
  const controller = new AbortController()
  const longSentence = 'The first part is long enough to cut, and the middle goes on with lots of words, while the final part of this long sentence carries on until well after the beginning.'
  async function* pieces() {
    yield { text: longSentence }
    yield { text: 'Later sentence.' }
  }
  const done = engine.speakWithLocalStream('kitten-tts-micro', pieces(), streamOptions(controller))
  await flush()
  // Both workers start at once, before any audio exists.
  expect(workers()).toHaveLength(2)
  expect(workers().map((worker) => worker.speakRequests().length)).toEqual([1, 1])
  await answerAll()

  const voiced = workers().flatMap((worker) => worker.speakRequests()).map(({ text }) => text)
  expect(voiced.length).toBeGreaterThan(3)
  expect(voiced).toContain('Later sentence.')
  expect(FakeAudioContext.sources).toHaveLength(1)
  controller.abort()
  await done
  expect(FakeAudioContext.sources[0].stop).toHaveBeenCalledOnce()
  expect(FakeAudioContext.sources).toHaveLength(1)
  expect(workers().every((worker) => worker.terminated === 1)).toBe(true)
})

it('voices a sentence that arrives while the first clip is still being voiced, without waiting for it', async () => {
  const controller = new AbortController()
  let next!: (piece: { text: string }) => void
  let end!: () => void
  async function* pieces() {
    yield { text: 'Sure.' }
    yield await new Promise<{ text: string }>((resolve) => { next = resolve })
    await new Promise<void>((resolve) => { end = resolve })
  }
  const done = engine.speakWithLocalStream('kitten-tts-micro', pieces(), streamOptions(controller))
  await flush()
  next({ text: 'Paris is the capital of France.' })
  await flush()

  // "Sure." is not voiced yet, and the next sentence already went to the second worker.
  expect(workers().map((worker) => worker.speakRequests().map(({ text }) => text))).toEqual([['Sure.'], ['Paris is the capital of France.']])
  await answerAll()
  expect(FakeAudioContext.sources).toHaveLength(1)
  FakeAudioContext.sources[0].onended?.()
  await flush()
  expect(FakeAudioContext.sources).toHaveLength(2)
  end()
  FakeAudioContext.sources[1].onended?.()
  await done
})

it('voices the opening clause on its own and keeps the rest of the sentence connected', async () => {
  const { useReadAloudStore } = await import('../src/renderer/readAloud/readAloudStore')
  const { startStreamingSpeaker } = await import('../src/renderer/voice/streamingSpeaker')
  useReadAloudStore.getState().setSelection({ source: 'local', modelId: 'kitten-tts-micro', label: 'Kitten' })
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('The river keeps rising, so the rangers will close the trail until the water falls.\nNext')
  await flush()

  await answerAll()
  const requests = workers().flatMap((worker) => worker.speakRequests())
  expect(requests.find(({ text }) => text === 'The river keeps rising,')?.cut).toEqual({
    startsMidSentence: false,
    endsMidSentence: true
  })
  expect(requests.find(({ text }) => text.startsWith('so the rangers'))?.cut?.startsMidSentence).toBe(true)
  speaker.abort()
  await speaker.done
})

it('ends a streamed reply when Kokoro exits between synthesis jobs', async () => {
  const { useReadAloudStore } = await import('../src/renderer/readAloud/readAloudStore')
  const { startStreamingSpeaker } = await import('../src/renderer/voice/streamingSpeaker')
  useReadAloudStore.getState().setSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' })
  const speaker = startStreamingSpeaker('reply', 'thread')!
  const settled = vi.fn()
  void speaker.done.then(settled)
  speaker.append('Here is the first sentence. Next')
  await answerAll()
  expect(FakeAudioContext.sources).toHaveLength(1)

  ;(engines[0] as FakeSlot).fail()
  await flush()
  expect(settled).toHaveBeenCalledOnce()
  expect(useReadAloudStore.getState().error?.message).toContain('voice engine stopped')
  expect(FakeAudioContext.sources[0].stop).toHaveBeenCalledOnce()
})

it('keeps the slot through a five-minute gap between streamed sentences', async () => {
  const { useReadAloudStore } = await import('../src/renderer/readAloud/readAloudStore')
  const { startStreamingSpeaker } = await import('../src/renderer/voice/streamingSpeaker')
  useReadAloudStore.getState().setSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' })
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Here is the first sentence. Next')
  await answerAll()
  FakeAudioContext.sources[0].onended?.()
  await vi.advanceTimersByTimeAsync(IDLE_MS)

  speaker.append(' comes the second sentence.')
  speaker.finish()
  await answerAll()
  expect(engines).toHaveLength(1)
  expect(FakeAudioContext.sources).toHaveLength(2)
  FakeAudioContext.sources[1].onended?.()
  await speaker.done
  expect(engines[0].terminated).toBe(1)
})

it('closes the stream-owned slot when the replacement reply ends', async () => {
  const { useReadAloudStore } = await import('../src/renderer/readAloud/readAloudStore')
  const { startStreamingSpeaker } = await import('../src/renderer/voice/streamingSpeaker')
  useReadAloudStore.getState().setSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' })
  const first = startStreamingSpeaker('first', 'thread')!
  first.append('Here is the first sentence. Next')
  await answerAll()
  FakeAudioContext.sources[0].onended?.()

  const replacement = startStreamingSpeaker('replacement', 'thread')!
  replacement.append('A different reply. Next')
  await answerAll()
  await first.done
  expect(engines).toHaveLength(1)
  expect(FakeAudioContext.sources).toHaveLength(2)
  replacement.abort()
  await replacement.done
  expect(engines[0].terminated).toBe(1)
})

describe('local read aloud keeps the model loaded between reads', () => {
  it('keeps the warm Read aloud slot when an empty streamed reply stops', async () => {
    await finishRead(startRead(SHORT))
    const { useReadAloudStore } = await import('../src/renderer/readAloud/readAloudStore')
    const { startStreamingSpeaker } = await import('../src/renderer/voice/streamingSpeaker')
    useReadAloudStore.getState().setSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' })
    const speaker = startStreamingSpeaker('reply', 'thread')!
    await flush()
    speaker.abort()
    await speaker.done
    await finishRead(startRead(OTHER_SHORT))

    expect(engines).toHaveLength(1)
    expect(engines[0].speakRequests()).toHaveLength(2)
  })

  it('reuses the loaded slot when the next message starts well after the previous one ended', async () => {
    await finishRead(startRead(SHORT))
    const [slot] = engines
    expect(engines).toHaveLength(1)

    // Moving on to another paragraph takes longer than the old 15 second delay.
    await vi.advanceTimersByTimeAsync(30_000)
    const next = startRead(OTHER_SHORT)
    await flush()

    expect(engines).toHaveLength(1)
    expect(slot.terminated).toBe(0)
    expect(slot.speakRequests()).toHaveLength(2)
    await finishRead(next)
    expect(next.onPlaying).toHaveBeenCalledTimes(1)
  })

  it('drops every worker exactly five minutes after the last read ended, and the next read starts fresh', async () => {
    expect(splitSpeechSegments(LONG)).toHaveLength(2)
    await finishRead(startRead(LONG, new AbortController(), 'kitten-tts-micro'))
    expect(engines).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(engines.map((entry) => entry.terminated)).toEqual([0, 0])

    await vi.advanceTimersByTimeAsync(1)
    expect(engines.map((entry) => entry.terminated)).toEqual([1, 1])

    await finishRead(startRead(SHORT, new AbortController(), 'kitten-tts-micro'))
    expect(engines).toHaveLength(3)
  })

  it('closes the native slot five minutes after the last read ended', async () => {
    await finishRead(startRead(LONG))
    expect(engines).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(engines[0].terminated).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(engines[0].terminated).toBe(1)
  })

  it('keeps the workers for as long as a read is still playing', async () => {
    const read = startRead(LONG, new AbortController(), 'kitten-tts-micro')
    await vi.advanceTimersByTimeAsync(2 * IDLE_MS)
    expect(engines.map((entry) => entry.terminated)).toEqual([0, 0])

    await finishRead(read)
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(engines.map((entry) => entry.terminated)).toEqual([0, 0])
  })

  it('counts the delay from the end of the latest read, not from an earlier one', async () => {
    await finishRead(startRead(SHORT))
    await vi.advanceTimersByTimeAsync(4 * 60_000)

    const second = startRead(OTHER_SHORT)
    // The first read's deadline passes while the second is still being voiced.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const [slot] = engines
    expect(slot.terminated).toBe(0)

    await finishRead(second)
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(slot.terminated).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(slot.terminated).toBe(1)
  })
})

describe('local read aloud when a read is cut short', () => {
  it('stops the segment of a stopped read in its native slot, which the next read uses at once', async () => {
    const read = startRead(SHORT)
    await flush()
    const [slot] = engines as FakeSlot[]
    expect(slot.speakRequests()).toHaveLength(1)

    read.controller.abort()
    await read.done
    await flush()

    expect(slot.cancelled).toBe(1)
    expect(slot.terminated).toBe(0)
    expect(native.nativeOpen).toHaveBeenCalledTimes(1)
    // The stopped segment started no sound.
    expect(FakeAudioContext.sources).toHaveLength(0)

    const next = startRead(OTHER_SHORT)
    await flush()
    expect(engines).toHaveLength(1)
    expect(slot.speakRequests()).toMatchObject([{ text: SHORT }, { text: OTHER_SHORT }])
    await finishRead(next)
    expect(next.onPlaying).toHaveBeenCalledTimes(1)
  })

  it('uses one native slot for Kokoro, and two WebAssembly workers once its engine could not start', async () => {
    await finishRead(startRead(LONG))
    expect(engines).toHaveLength(1)
    engine.disposeLocalEngine()

    native.nativeOpen.mockRejectedValueOnce(new Error('The native voice engine is not part of this build'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // The slot hands this read to a WebAssembly worker.
    const read = startRead(LONG)
    await flush()
    expect(workers()).toHaveLength(1)
    await finishRead(read)
    engine.disposeLocalEngine()

    await finishRead(startRead(LONG))
    expect(workers()).toHaveLength(3)
    expect(workers().every((worker) => worker.url.pathname.endsWith('kokoroWorker.ts'))).toBe(true)
    warn.mockRestore()
  })

  it('replaces a stopped WebAssembly worker too, and tells the replacement which model to load', async () => {
    const read = startRead(SHORT, new AbortController(), 'kitten-tts-micro')
    read.controller.abort()
    await read.done

    const [stopped, replacement] = workers()
    expect(stopped.terminated).toBe(1)
    expect(replacement.posted).toEqual([{ type: 'init', modelId: 'kitten-tts-micro', threads: 2 }])
  })

  it('keeps an idle slot that had nothing in flight when the read stopped', async () => {
    await finishRead(startRead(SHORT))
    const next = startRead(OTHER_SHORT)
    await answerAll()
    // Voiced and playing: nothing is in flight any more.
    next.controller.abort()
    await next.done
    expect(engines).toHaveLength(1)
    expect(engines[0].terminated).toBe(0)
  })

  it('starts no worker for empty text or a read that was already stopped', async () => {
    await startRead('   ').done
    const stopped = new AbortController()
    stopped.abort()
    await startRead(SHORT, stopped).done

    expect(engines).toHaveLength(0)
  })

  it('drops the workers at once when a worker fails, and the next read starts fresh', async () => {
    const read = startRead(SHORT, new AbortController(), 'kitten-tts-micro')
    const [worker] = workers()
    const outcome = expect(read.done).rejects.toThrow('boom')

    worker.fail('boom')
    await outcome

    expect(worker.terminated).toBe(1)
    // The failed worker is not replaced while the pool is dropped.
    expect(engines).toHaveLength(1)
    await finishRead(startRead(OTHER_SHORT, new AbortController(), 'kitten-tts-micro'))
    expect(engines).toHaveLength(2)
  })

  it('drops the slots when a slot that already voiced stops unexpectedly', async () => {
    await finishRead(startRead(SHORT))
    const read = startRead(OTHER_SHORT)
    await flush()
    const outcome = expect(read.done).rejects.toThrow('stopped unexpectedly')

    engines[0].fail('gone')
    await outcome

    expect(engines[0].terminated).toBe(1)
    expect(engines).toHaveLength(1)
  })

  it('drops the slots at once when the model is removed, without waiting for the delay', async () => {
    await finishRead(startRead(SHORT))
    const [slot] = engines

    engine.disposeLocalEngine()
    expect(slot.terminated).toBe(1)

    await finishRead(startRead(OTHER_SHORT))
    expect(engines).toHaveLength(2)
  })

  it('replaces nothing while the model is removed during a read', async () => {
    const read = startRead(LONG)
    await flush()
    const outcome = expect(read.done).rejects.toThrow('unloaded')

    engine.disposeLocalEngine()
    await outcome
    await flush()

    expect(engines.map((entry) => entry.terminated)).toEqual([1])
    expect(native.nativeOpen).toHaveBeenCalledTimes(1)
  })
})

describe('local synthesis for a phone', () => {
  const synthesize = (text: string, onClip: (samples: Float32Array, rate: number) => void | Promise<void>, controller = new AbortController()) =>
    engine.synthesizeWithLocalModel('kokoro-82m', text, { signal: controller.signal, voice: undefined, speed: 1, onClip })

  it('ends every clip but the last with the pause after its segment, so a paragraph break is heard', async () => {
    const clips: Float32Array[] = []
    const done = synthesize('Done.\n\nNext step.', (samples) => { clips.push(samples) })
    await answerAll()
    await done
    expect(clips).toHaveLength(2)
    const rate = 24000
    expect(clips[0].length - clips[1].length).toBe(Math.round(PARAGRAPH_GAP_SECONDS * rate))
    expect(clips[0].subarray(clips[1].length).every((value) => value === 0)).toBe(true)
  })

  it('hands over the next clip only after the receiver finished the one before', async () => {
    expect(splitSpeechSegments(LONG)).toHaveLength(2)
    const gates: Array<() => void> = []
    const done = synthesize(LONG, () => new Promise<void>((resolve) => gates.push(resolve)))
    await answerAll()
    // Both segments are voiced, but the second waits for the receiver of the first.
    expect(gates).toHaveLength(1)
    gates[0]()
    await flush()
    expect(gates).toHaveLength(2)
    gates[1]()
    await done
  })

  it('keeps voicing within the lookahead of what the receiver took', async () => {
    const text = Array.from({ length: 60 }, () => LONG).join('\n\n')
    const total = splitSpeechSegments(text).length
    expect(total).toBeGreaterThan(30)
    const gates: Array<() => void> = []
    const controller = new AbortController()
    const done = synthesize(text, () => new Promise<void>((resolve) => gates.push(resolve)), controller)
    await answerAll()
    await answerAll()
    const requested = engines.reduce((count, entry) => count + entry.speakRequests().length, 0)
    expect(gates).toHaveLength(1)
    // Eight segments ahead of the one being received, and a little slack for the pool.
    expect(requested).toBeLessThanOrEqual(12)
    controller.abort()
    await done
  })

  it('fails when the receiver fails', async () => {
    const done = synthesize(SHORT, () => Promise.reject(new Error('phone gone')))
    const outcome = expect(done).rejects.toThrow('phone gone')
    await answerAll()
    await outcome
  })

  it('stops handing over clips once aborted while the receiver is busy', async () => {
    const gates: Array<() => void> = []
    const controller = new AbortController()
    const onClip = vi.fn(() => new Promise<void>((resolve) => gates.push(resolve)))
    const done = synthesize(LONG, onClip, controller)
    await answerAll()
    controller.abort()
    gates[0]()
    await done
    await flush()
    expect(onClip).toHaveBeenCalledTimes(1)
  })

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

describe('local read aloud with more than one model', () => {
  it('starts the worker of the model family and tells it which model to run', async () => {
    await finishRead(startRead(SHORT, new AbortController(), 'kitten-tts-micro'))
    await finishRead(startRead(OTHER_SHORT))

    const [kitten] = workers()
    expect(kitten.url.pathname).toMatch(/kittenWorker\.ts$/)
    expect(kitten.posted[0]).toEqual({ type: 'init', modelId: 'kitten-tts-micro', threads: 2 })
    // Kokoro runs on a native slot instead of a worker.
    expect(workers()).toHaveLength(1)
    expect(native.nativeOpen).toHaveBeenCalledWith('kokoro-82m')
  })

  it('replaces the workers when another model is read, and keeps them for the same model', async () => {
    await finishRead(startRead(SHORT, new AbortController(), 'kitten-tts-nano'))
    await finishRead(startRead(OTHER_SHORT, new AbortController(), 'kitten-tts-nano'))
    expect(engines).toHaveLength(1)

    await finishRead(startRead(SHORT, new AbortController(), 'kitten-tts-mini'))
    expect(engines).toHaveLength(2)
    expect(engines[0].terminated).toBe(1)
    expect(engines[1].terminated).toBe(0)
  })

  it('starts the Supertonic worker for Supertonic', async () => {
    await finishRead(startRead(SHORT, new AbortController(), 'supertonic-3'))
    const [worker] = workers()
    expect(worker.url.pathname).toMatch(/supertonicWorker\.ts$/)
    expect(worker.posted[0]).toEqual({ type: 'init', modelId: 'supertonic-3', threads: 4 })
    expect(worker.speakRequests()[0]).toMatchObject({ voice: 'F1' })
  })

  it('runs Supertonic on one worker even for a long message, since one loaded copy is large', async () => {
    expect(splitSpeechSegments(LONG)).toHaveLength(2)
    await finishRead(startRead(LONG, new AbortController(), 'supertonic-3'))
    expect(engines).toHaveLength(1)
  })

  it("starts the Pocket worker for a Pocket language, with that language's default voice", async () => {
    await finishRead(startRead(SHORT, new AbortController(), 'pocket-tts-fr'))
    const [worker] = workers()
    expect(worker.url.pathname).toMatch(/pocketWorker\.ts$/)
    expect(worker.posted[0]).toEqual({ type: 'init', modelId: 'pocket-tts-fr', threads: 2 })
    expect(worker.speakRequests()[0]).toMatchObject({ voice: 'alba' })
  })

  it('starts the Phonon worker for Phonon, with its default voice', async () => {
    await finishRead(startRead(SHORT, new AbortController(), 'phonon-31m-en'))
    const [worker] = workers()
    expect(worker.url.pathname).toMatch(/phononWorker\.ts$/)
    expect(worker.posted[0]).toEqual({ type: 'init', modelId: 'phonon-31m-en', threads: 4 })
    expect(worker.speakRequests()[0]).toMatchObject({ voice: 'default' })
  })

  it('runs Phonon on one worker even for a long message, since one copy keeps up', async () => {
    expect(splitSpeechSegments(LONG)).toHaveLength(2)
    await finishRead(startRead(LONG, new AbortController(), 'phonon-31m-en'))
    expect(engines).toHaveLength(1)
  })

  it('asks for the default voice of the chosen model', async () => {
    const read = startRead(SHORT, new AbortController(), 'kitten-tts-micro')
    expect(workers()[0].speakRequests()[0]).toMatchObject({ voice: 'Bella' })
    await finishRead(read)

    const kokoro = startRead(SHORT)
    await flush()
    expect(engines.at(-1)!.speakRequests()[0]).toMatchObject({ voice: 'af_heart' })
    await finishRead(kokoro)
  })

  it('fails the read for a model that no longer exists', async () => {
    await expect(startRead(SHORT, new AbortController(), 'gone' as LocalTtsModelId).done).rejects.toThrow('not available')
    expect(engines).toHaveLength(0)
  })

  it('ends a read when a phone starts another model, instead of leaving it waiting on stopped slots', async () => {
    const read = startRead(LONG)
    const outcome = expect(read.done).rejects.toThrow('another voice model')
    const kokoro = [...engines]
    const phone = engine.synthesizeWithLocalModel('pocket-tts-fr', SHORT, { signal: new AbortController().signal, voice: undefined, speed: 1, onClip: () => undefined })

    await outcome
    await flush()
    expect(kokoro.map((entry) => entry.terminated)).toEqual([1])
    // No replacement is started for the dropped model.
    expect(native.nativeOpen).toHaveBeenCalledTimes(1)
    await answerAll()
    await phone

    // Neither job is left counted as running, so the Pocket worker is still dropped when idle.
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(engines.at(-1)?.terminated).toBe(1)
  })

  it('runs Supertonic on one worker for a phone too', async () => {
    expect(splitSpeechSegments(LONG)).toHaveLength(2)
    const onClip = vi.fn()
    const done = engine.synthesizeWithLocalModel('supertonic-3', LONG, { signal: new AbortController().signal, voice: undefined, speed: 1, onClip })
    expect(engines).toHaveLength(1)
    await answerAll()
    await done
    expect(onClip).toHaveBeenCalledTimes(2)
    expect(engines).toHaveLength(1)
  })
})

describe('what local read aloud hands the voice', () => {
  it('writes short forms out for English voices and leaves them for other languages', async () => {
    // Kokoro reads through espeak, which says "PR" right as written.
    await finishRead(startRead('IDK, the PR is fine.'))
    expect(engines[0].speakRequests().map((request) => request.text)).toEqual(["I don't know, the PR is fine."])

    await finishRead(startRead('IDK, the PR is fine.', new AbortController(), 'supertonic-3'))
    expect(workers()[0].speakRequests().map((request) => request.text)).toEqual(["I don't know, the P R is fine."])

    await finishRead(startRead('IDK, the PR is fine.', new AbortController(), 'pocket-tts-fr'))
    expect(workers()[1].speakRequests().map((request) => request.text)).toEqual(['IDK, the PR is fine.'])
  })

  it('drops other scripts and emoji for the English espeak voices and keeps them for Supertonic', async () => {
    await finishRead(startRead('తెలుగు. Read नमस्ते 😀 now.', new AbortController(), 'kitten-tts-micro'))
    expect(workers()[0].speakRequests().map((request) => request.text)).toEqual(['Read now.'])

    await finishRead(startRead('Read नमस्ते now.', new AbortController(), 'supertonic-3'))
    expect(workers()[1].speakRequests().map((request) => request.text)).toEqual(['Read नमस्ते now.'])
  })

  it('voices nothing for text with nothing an English espeak voice can say', async () => {
    const read = startRead('తెలుగు 你好 😀.', new AbortController(), 'kitten-tts-micro')
    await answerAll()
    await read.done
    expect(workers().flatMap((worker) => worker.speakRequests())).toEqual([])
  })

  it('tells the voice where a sentence was cut and joins its parts with a comma pause, not a sentence pause', async () => {
    const read = startRead('When the model is ready, the first part plays at once. Then the next sentence is read.', new AbortController(), 'kitten-tts-micro')
    await answerAll()
    await vi.runAllTimersAsync()
    const requests = workers().flatMap((worker) => worker.speakRequests())
    expect(requests.sort((a, b) => a.id! - b.id!).map((request) => request.cut)).toEqual([
      { startsMidSentence: false, endsMidSentence: true },
      { startsMidSentence: true, endsMidSentence: false },
      { startsMidSentence: false, endsMidSentence: false }
    ])
    const [first, second, third] = FakeAudioContext.sources.map((source) => source.startedAt!)
    // Each clip is 0.1 s of speech. The parts of one sentence, cut at a comma, get a comma's pause;
    // the next sentence comes after a sentence's pause.
    expect(second - first).toBeCloseTo(0.1 + COMMA_GAP_SECONDS)
    expect(third - second).toBeCloseTo(0.1 + CLIP_GAP_SECONDS)
    for (const source of [...FakeAudioContext.sources]) source.onended?.()
    await read.done
  })
})

describe('holdLocalEngine', () => {
  it('starts every worker with a warm-up word and keeps them for later replies until released', async () => {
    const release = engine.holdLocalEngine('kitten-tts-micro')
    expect(workers()).toHaveLength(2)
    expect(workers().map((worker) => worker.speakRequests().length)).toEqual([1, 1])
    await answerAll()

    for (const sentence of ['First reply.', 'Second reply.']) {
      const controller = new AbortController()
      async function* pieces() {
        yield { text: sentence }
      }
      const done = engine.speakWithLocalStream('kitten-tts-micro', pieces(), streamOptions(controller))
      await answerAll()
      FakeAudioContext.sources.at(-1)?.onended?.()
      await done
      // The reply ended, and the voice stays loaded for the next one.
      expect(workers().every((worker) => worker.terminated === 0)).toBe(true)
    }
    expect(workers()).toHaveLength(2)
    vi.advanceTimersByTime(IDLE_MS)
    expect(workers().every((worker) => worker.terminated === 0)).toBe(true)

    release()
    release()
    expect(workers().every((worker) => worker.terminated === 1)).toBe(true)
  })

  it('leaves a voice that was already loaded to unload after the idle time', async () => {
    const read = startRead(SHORT, undefined, 'kitten-tts-micro')
    await finishRead(read)
    const release = engine.holdLocalEngine('kitten-tts-micro')
    release()
    expect(workers().every((worker) => worker.terminated === 0)).toBe(true)
    vi.advanceTimersByTime(IDLE_MS)
    expect(workers().every((worker) => worker.terminated === 1)).toBe(true)
  })
})
