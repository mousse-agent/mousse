import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const decodeRecording = vi.hoisted(() => vi.fn())

vi.mock('../src/renderer/dictation/audio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/dictation/audio')>()),
  decodeRecording
}))
vi.mock('../src/renderer/speechModels/pageSupport', () => ({ serveModelFiles: () => undefined }))
vi.mock('../src/renderer/speech/remoteSpeechClient', () => ({}))
vi.mock('../src/renderer/dictation/liveTranscription', () => ({}))
vi.mock('../src/renderer/dictation/providerEngine', () => ({}))

type Engine = typeof import('../src/renderer/dictation/localEngine')

const SAMPLE_RATE = 16_000

/** Stands in for the transcription worker; a test answers each request when it likes. */
class FakeWorker extends EventTarget {
  static all: FakeWorker[] = []
  readonly requests: Array<{ id: number }> = []
  readonly warms: Array<{ id: number }> = []
  /** The type of every message, in order. */
  readonly sent: string[] = []
  /** The samples of every transcribe request, in order. */
  readonly samples: Float32Array[] = []
  /** Every transcribe request as sent, for its options. */
  readonly transcribes: Array<Record<string, unknown>> = []
  terminated = false
  /** Whether the page told it to use the native engine. */
  native = false
  constructor() {
    super()
    FakeWorker.all.push(this)
  }
  postMessage(message: { type: string; id: number; samples?: Float32Array; native?: boolean }): void {
    if (message.type === 'init') this.native = message.native === true
    this.sent.push(message.type)
    if (message.samples) this.samples.push(message.samples)
    if (message.type === 'transcribe') {
      this.requests.push({ id: message.id })
      this.transcribes.push(message)
    }
    if (message.type === 'warm') this.warms.push({ id: message.id })
  }
  terminate(): void {
    this.terminated = true
  }
  answer(index: number, text: string, gate?: string): void {
    this.dispatchEvent(new MessageEvent('message', { data: { type: 'result', id: this.requests[index].id, text, gate } }))
  }
  finishWarm(index: number, failure?: string): void {
    const id = this.warms[index].id
    const data = failure ? { type: 'error', id, message: failure } : { type: 'result', id, text: '' }
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

let engine: Engine

beforeEach(async () => {
  FakeWorker.all = []
  decodeRecording.mockReset()
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('window', { mousse: { dictation: { readLocalModelFile: vi.fn() } } })
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.resetModules()
  engine = await import('../src/renderer/dictation/localEngine')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('disposing a meeting worker leaves the shared dictation worker running', async () => {
  const meeting = engine.createLocalEngine()
  const samples = new Float32Array(SAMPLE_RATE)
  const meetingText = expect(meeting.transcribeLocalSamples('moonshine-base', samples)).rejects.toThrow('engine was stopped')
  const dictationText = engine.transcribeLocalSamples('moonshine-base', samples)
  expect(FakeWorker.all).toHaveLength(2)
  const [meetingWorker, dictationWorker] = FakeWorker.all
  meeting.disposeLocalEngine()
  await meetingText
  expect(meetingWorker.terminated).toBe(true)
  expect(dictationWorker.terminated).toBe(false)
  dictationWorker.answer(0, 'dictated while the meeting drained')
  await expect(dictationText).resolves.toBe('dictated while the meeting drained')
  engine.disposeLocalEngine()
})

it.each([[true, 1], [false, 0]])('a Cohere worker reaches the native engine only when that is on (%s), and lets go of it when it ends', async (nativeListening, opened) => {
  const dictation = { nativeListening, nativeOpen: vi.fn(async () => ({ id: 5 })), nativeListen: vi.fn(async () => ({ tokens: [1] })), nativeClose: vi.fn(async () => undefined), readLocalModelFile: vi.fn(), onLocalModelStatus: () => () => undefined }
  vi.stubGlobal('window', { mousse: { dictation } })
  const text = engine.transcribeLocalSamples('cohere-transcribe-2-nano', new Float32Array(SAMPLE_RATE))
  const [worker] = FakeWorker.all
  expect(worker.native).toBe(nativeListening)
  worker.dispatchEvent(new MessageEvent('message', { data: { type: 'native-request', reqId: 1, speech: {} } }))
  await vi.waitFor(() => expect(worker.sent.filter((type) => type === 'native-response')).toHaveLength(opened))
  worker.answer(0, 'heard')
  await text
  engine.disposeLocalEngine()
  await vi.waitFor(() => expect(dictation.nativeClose).toHaveBeenCalledTimes(opened))
  expect(dictation.nativeOpen).toHaveBeenCalledTimes(opened)
})

it('starts no recording on a model that was deleted while loaded, lets one that had begun go on, and starts again once it is back', async () => {
  const listeners = new Set<(status: unknown) => void>()
  const status = (state: string, modelId = 'cohere-transcribe-2-nano') => { for (const listener of listeners) listener({ modelId, state: { status: state } }) }
  vi.stubGlobal('window', { mousse: { dictation: { nativeListening: true, nativeOpen: async () => ({ id: 5 }), nativeClose: async () => undefined, readLocalModelFile: vi.fn(), onLocalModelStatus: (listener: (status: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener) } } } })
  const { prepareToListen } = await import('../src/renderer/dictation/listen')
  const cohere = { source: 'local', modelId: 'cohere-transcribe-2-nano', label: 'Cohere' } as const
  prepareToListen(cohere)
  const [worker] = FakeWorker.all
  worker.finishWarm(0)
  status('not-downloaded', 'moonshine-base')
  prepareToListen(cohere)

  status('not-downloaded')
  expect(() => prepareToListen(cohere)).toThrow('Cohere is not downloaded')
  const begun = engine.transcribeLocalSamples('cohere-transcribe-2-nano', new Float32Array(SAMPLE_RATE))
  worker.answer(0, 'the last words')
  await expect(begun).resolves.toBe('the last words')
  expect(worker.terminated).toBe(false)

  status('downloaded')
  prepareToListen(cohere)
  engine.disposeLocalEngine()
  expect(listeners.size).toBe(0)
})

it('tells the worker about a stopped piece only, and leaves nothing behind for the ones that were answered', async () => {
  const stop = new AbortController()
  const added = vi.spyOn(stop.signal, 'addEventListener')
  const removed = vi.spyOn(stop.signal, 'removeEventListener')
  const pieces = [1, 2, 3].map(() => engine.transcribeLocalSamples('moonshine-base', new Float32Array(SAMPLE_RATE), true, stop.signal))
  const [worker] = FakeWorker.all
  worker.answer(0, 'one')
  worker.answer(1, 'two')
  expect(await Promise.all(pieces.slice(0, 2))).toEqual(['one', 'two'])
  expect([added.mock.calls.length, removed.mock.calls.length]).toEqual([3, 2])
  stop.abort()
  expect(worker.sent.filter((type) => type === 'cancel')).toHaveLength(1)
  worker.answer(2, 'three')
  await pieces[2]
  engine.disposeLocalEngine()
})

it('nothing takes the model of a running recording away: no warm-up or use of another model, and no deletion here', async () => {
  vi.stubGlobal('window', { mousse: { dictation: { nativeListening: true, nativeOpen: async () => ({ id: 5 }), nativeClose: async () => undefined, readLocalModelFile: vi.fn(), onLocalModelStatus: () => () => undefined } } })
  const samples = () => new Float32Array(SAMPLE_RATE)
  engine.warmLocalEngine('cohere-transcribe-2-nano')
  const [recording] = FakeWorker.all
  const release = engine.holdForRecording('cohere-transcribe-2-nano')
  recording.finishWarm(0)
  // Another device gets its model ready: later, as this one is in use.
  engine.warmLocalEngine('moonshine-base')
  expect(FakeWorker.all).toHaveLength(1)
  // It is needed now: it gets a worker beside this one, and each answers its own.
  const theirs = engine.transcribeLocalSamples('moonshine-base', samples())
  const other = FakeWorker.all[1]
  const ours = engine.transcribeLocalSamples('cohere-transcribe-2-nano', samples())
  other.answer(0, 'theirs')
  recording.answer(0, 'ours')
  expect(await Promise.all([theirs, ours])).toEqual(['theirs', 'ours'])
  engine.unloadIdle()
  expect([recording.terminated, other.terminated]).toEqual([false, true])
  expect(engine.localEngineState('cohere-transcribe-2-nano')).toBe('ready')
  release()
  expect(recording.terminated).toBe(true)

  // Without a set-aside model a deletion spares the held one too, and disposing ends everything.
  engine.warmLocalEngine('cohere-transcribe-2-nano')
  engine.holdForRecording('cohere-transcribe-2-nano')
  engine.unloadIdle()
  expect(FakeWorker.all[2].terminated).toBe(false)
  engine.disposeLocalEngine()
  expect(FakeWorker.all[2].terminated).toBe(true)
})

it.each([[true, false], [false, true]])('with the native engine on (%s), a long silence unloads the model of a running recording: %s', async (nativeListening, unloaded) => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { mousse: { dictation: { nativeListening, nativeOpen: async () => ({ id: 5 }), nativeClose: async () => undefined, readLocalModelFile: vi.fn(), onLocalModelStatus: () => () => undefined } } })
  engine.warmLocalEngine('cohere-transcribe-2-nano')
  const [worker] = FakeWorker.all
  const release = engine.holdForRecording('cohere-transcribe-2-nano')
  worker.finishWarm(0)
  await vi.advanceTimersByTimeAsync(3 * engine.IDLE_DISPOSE_MS)
  expect(worker.terminated).toBe(unloaded)
  // Ended twice counts once: a finish and a cancel may both say so.
  const other = engine.holdForRecording('cohere-transcribe-2-nano')
  release()
  release()
  await vi.advanceTimersByTimeAsync(3 * engine.IDLE_DISPOSE_MS)
  expect(worker.terminated).toBe(unloaded)
  other()
  await vi.advanceTimersByTimeAsync(engine.IDLE_DISPOSE_MS)
  expect(worker.terminated).toBe(true)
})

describe('warming a model up for a phone', () => {
  const samples = () => new Float32Array(SAMPLE_RATE)

  it('leaves another model alone while it transcribes, and replaces it once it is done', async () => {
    const text = engine.transcribeLocalSamples('moonshine-base', samples())
    const [transcribing] = FakeWorker.all
    engine.warmLocalEngine('parakeet-unified-en-0.6b')
    expect(transcribing.terminated).toBe(false)
    transcribing.answer(0, 'kept')
    await expect(text).resolves.toBe('kept')

    engine.warmLocalEngine('parakeet-unified-en-0.6b')
    expect(transcribing.terminated).toBe(true)
    expect(FakeWorker.all[1].warms).toHaveLength(1)
    engine.disposeLocalEngine()
  })

  it('replaces a model that is only being warmed, so the last choice wins', () => {
    engine.warmLocalEngine('moonshine-base')
    engine.warmLocalEngine('parakeet-unified-en-0.6b')
    expect(FakeWorker.all.map((worker) => worker.terminated)).toEqual([true, false])
    engine.disposeLocalEngine()
  })

  it('keeps the model for five minutes after the last warm-up, then unloads it', async () => {
    vi.useFakeTimers()
    engine.warmLocalEngine('moonshine-base')
    const [loaded] = FakeWorker.all
    loaded.finishWarm(0)
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    engine.warmLocalEngine('moonshine-base')
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(loaded.terminated).toBe(false)
    expect(loaded.warms).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(loaded.terminated).toBe(true)
  })
})

describe('local dictation that the phone cancels', () => {
  it('stops sending segments to the worker once aborted', async () => {
    // 61 seconds at 30 seconds a segment is three segments of speech-like noise.
    decodeRecording.mockResolvedValue(new Float32Array(61 * SAMPLE_RATE).fill(0.2))
    const abort = new AbortController()
    const partials: string[] = []
    const done = engine.transcribeWithLocalModel(
      'moonshine-base',
      new Blob([new Uint8Array([1])]),
      (text) => {
        partials.push(text)
        abort.abort()
      },
      abort.signal
    )
    const outcome = expect(done).rejects.toThrow()
    await vi.waitFor(() => expect(FakeWorker.all[0]?.requests).toHaveLength(1))
    FakeWorker.all[0].answer(0, 'first')
    await outcome
    expect(FakeWorker.all[0].requests).toHaveLength(1)
    expect(partials).toEqual(['first'])
  })

  it('transcribes every segment when nothing cancels it', async () => {
    decodeRecording.mockResolvedValue(new Float32Array(61 * SAMPLE_RATE).fill(0.2))
    const done = engine.transcribeWithLocalModel('moonshine-base', new Blob([new Uint8Array([1])]))
    for (let index = 0; index < 3; index += 1) {
      await vi.waitFor(() => expect(FakeWorker.all[0]?.requests).toHaveLength(index + 1))
      FakeWorker.all[0].answer(index, `part${index}`)
    }
    expect(await done).toBe('part0 part1 part2')
  })
})

describe('short recordings on Parakeet', () => {
  // A real spoken phrase ("Can you hear me?", 0.74 s) after 0.4 s of quiet room noise, below the
  // level trimming treats as sound, and 0.1 s after it.
  const pcm = readFileSync(new URL('./voiceTurnDetector/speech.s16le', import.meta.url))
  const speech = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768)
  function recording(leadSeconds: number): Float32Array {
    const clip = new Float32Array(Math.round((leadSeconds + 0.1) * SAMPLE_RATE) + speech.length)
    for (let i = 0; i < clip.length; i += 1) clip[i] = i % 2 ? 0.001 : -0.001
    clip.set(speech, Math.round(leadSeconds * SAMPLE_RATE))
    return clip
  }

  it('sends a clip under 1.5 s to the model as recorded, and still trims and pads a longer one', async () => {
    // Trimming or padding a short clip loses the word on Parakeet (19 of 200 one-word recordings).
    const short = recording(0.4) // 1.24 s
    const long = recording(1) // 1.84 s
    for (const clip of [short, long]) {
      decodeRecording.mockResolvedValueOnce(clip)
      const done = engine.transcribeWithLocalModel('parakeet-unified-en-0.6b', new Blob([new Uint8Array([1])]))
      const index = clip === short ? 0 : 1
      await vi.waitFor(() => expect(FakeWorker.all[0]?.requests).toHaveLength(index + 1))
      FakeWorker.all[0].answer(index, 'Can you hear me?')
      await done
    }
    const [sentShort, sentLong] = FakeWorker.all[0].samples
    expect(Array.from(sentShort)).toEqual(Array.from(short))
    // The long clip keeps about 100 ms of its 1 s lead and gains 0.4 s of silence at the end.
    expect(sentLong.length).toBeLessThan(long.length - 0.4 * SAMPLE_RATE)
    expect(sentLong.subarray(-0.4 * SAMPLE_RATE).every((sample) => sample === 0)).toBe(true)
  })

  it('logs one line with the duration, loudness, gate result and model when no text comes back', async () => {
    const log = vi.mocked(console.info)
    decodeRecording.mockResolvedValueOnce(recording(0.4))
    const done = engine.transcribeWithLocalModel('parakeet-unified-en-0.6b', new Blob([new Uint8Array([1])]))
    await vi.waitFor(() => expect(FakeWorker.all[0]?.requests).toHaveLength(1))
    FakeWorker.all[0].answer(0, '', 'none')
    expect(await done).toBe('')
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('no text'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/parakeet-unified-en-0\.6b: no text from 1\.2 s of audio, peak RMS 0\.\d{4}, speech gate none/)
  })

  it("tells the model the person's names, and none for somebody else's words", async () => {
    engine.setLocalDictationVocabulary([{ term: 'Xorblatt', soundsLike: ['zorblat'] }])
    const worker = () => FakeWorker.all.at(-1)!
    // One worker serves both in turn.
    for (const [index, names] of [true, false, true].entries()) {
      const heard = engine.transcribeLocalSamples('moonshine-base', new Float32Array(SAMPLE_RATE), names)
      await vi.waitFor(() => expect(worker().transcribes).toHaveLength(index + 1))
      worker().answer(index, 'text')
      await heard
    }
    expect(worker().transcribes.map(({ vocabulary }) => vocabulary)).toEqual([[{ term: 'Xorblatt', soundsLike: ['zorblat'] }], [], [{ term: 'Xorblatt', soundsLike: ['zorblat'] }]])
  })
})
