import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'
import type { MissingSpeech } from '../src/renderer/dictation/missingSpeech'

const transcribeLocalSamples = vi.hoisted(() => vi.fn())
const transcribeWithProvider = vi.hoisted(() => vi.fn())
vi.mock('../src/renderer/dictation/providerEngine', async (original) => ({ ...await original<object>(), transcribeWithProvider }))
/** Loading until a test says the model is ready: passes over the open piece wait for it, final passes do not. */
const engine = vi.hoisted(() => ({ state: 'loading' }))
vi.mock('../src/renderer/dictation/localEngine', () => ({ transcribeLocalSamples, localEngineState: () => engine.state }))

const { startLiveTranscription } = await import('../src/renderer/dictation/liveTranscription')

const RATE = 16_000
const speech = (seconds: number): Float32Array => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => 0.3 * Math.sin(i * 0.2))
const silence = (seconds: number): Float32Array => new Float32Array(Math.round(seconds * RATE))

/** Stands in for the Web Audio capture; a test sends audio when it likes. */
function fakeCapture() {
  const state = { send: (_samples: Float32Array) => undefined as void, flushes: 0, closed: false }
  const capture = vi.fn(async (_stream: MediaStream, _rate: number, onSamples: (samples: Float32Array) => void) => {
    state.send = onSamples
    return {
      flush: async () => {
        state.flushes++
      },
      close: () => {
        state.closed = true
      }
    }
  })
  return { capture, state }
}

const stream = {} as MediaStream
const PARAKEET: DictationSelection = { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' }

beforeEach(() => {
  transcribeLocalSamples.mockReset()
  engine.state = 'loading'
  vi.restoreAllMocks()
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
})

describe('local dictation transcribed while the user speaks', () => {
  it('keeps the next turn when the end falls inside an already received PCM batch', async () => {
    transcribeLocalSamples.mockResolvedValue('')
    const { capture, state } = fakeCapture()
    const live = await startLiveTranscription(PARAKEET, stream, { capture })
    const first = speech(2560 / RATE)
    const second = speech(2048 / RATE)
    const pcm = new Float32Array(first.length + second.length)
    pcm.set(first)
    pcm.set(second, first.length)
    for (let offset = 0; offset < 3072; offset += 1024) state.send(pcm.subarray(offset, offset + 1024))

    await live.flush(first.length)
    for (let offset = 3072; offset < pcm.length; offset += 1024) state.send(pcm.subarray(offset, offset + 1024))
    await live.flush(pcm.length)

    const pieces = transcribeLocalSamples.mock.calls.map(([, samples]) => samples as Float32Array)
    expect(pieces.map((piece) => piece.length)).toEqual([first.length, second.length])
    expect(pieces).toEqual([first, second])
    live.cancel()
  })

  it('flushes sub-three-second turns in order and reports partials per turn', async () => {
    transcribeLocalSamples.mockResolvedValueOnce('First turn.').mockResolvedValueOnce('Second turn.').mockResolvedValueOnce('Last turn.')
    const { capture, state } = fakeCapture()
    const partials: string[] = []
    const live = await startLiveTranscription(PARAKEET, stream, { capture, onWords: (words) => partials.push(words!.settled) })

    state.send(speech(1))
    const first = live.flush()
    state.send(speech(0.5))
    const second = live.flush()

    expect(await first).toBe('First turn.')
    expect(await second).toBe('Second turn.')
    expect(state.closed).toBe(false)
    expect(partials).toEqual(['First turn.', 'Second turn.'])

    state.send(speech(1))
    expect(await live.finish().text).toBe('Last turn.')
    expect(partials).toEqual(['First turn.', 'Second turn.', 'Last turn.'])
  })

  it('transcribes each piece at its pause and only the rest after the stop', async () => {
    transcribeLocalSamples.mockResolvedValueOnce('First sentence.').mockResolvedValueOnce('Second one.')
    const { capture, state } = fakeCapture()
    const partials: string[] = []
    const live = await startLiveTranscription(PARAKEET, stream, { capture, onWords: (words) => partials.push(words!.settled) })
    state.send(speech(11))
    state.send(silence(0.5))
    await vi.waitFor(() => expect(transcribeLocalSamples).toHaveBeenCalledTimes(1))
    expect(partials).toEqual(['First sentence.'])

    state.send(speech(1))
    const { captured, text } = live.finish()
    await captured
    expect(state.flushes).toBe(1)
    expect(state.closed).toBe(true)
    expect(await text).toBe('First sentence. Second one.')
    expect(transcribeLocalSamples).toHaveBeenCalledTimes(2)
    // The second piece is the audio after the cut: the rest of the pause and the last second.
    expect(transcribeLocalSamples.mock.calls[1][1].length / RATE).toBeCloseTo(1.3, 1)
  })

  it('ignores audio that arrives after the stop', async () => {
    transcribeLocalSamples.mockResolvedValue('hello')
    const { capture, state } = fakeCapture()
    const live = await startLiveTranscription(PARAKEET, stream, { capture })
    state.send(speech(1))
    const { captured, text } = live.finish()
    await captured
    state.send(speech(20))
    expect(await text).toBe('hello')
    expect(transcribeLocalSamples).toHaveBeenCalledTimes(1)
  })

  it('reports a failed piece when the recording finishes', async () => {
    transcribeLocalSamples.mockRejectedValueOnce(new Error('The local speech engine was stopped')).mockResolvedValue('')
    const { capture, state } = fakeCapture()
    const live = await startLiveTranscription(PARAKEET, stream, { capture })
    state.send(speech(11))
    state.send(silence(0.5))
    state.send(speech(1))
    await expect(live.finish().text).rejects.toThrow('The local speech engine was stopped')
  })

  it('a piece that could not be heard is not reported as one without words', async () => {
    const { capture, state } = fakeCapture()
    const onWords = vi.fn()
    transcribeLocalSamples.mockRejectedValueOnce(new Error('out of memory')).mockResolvedValue('')
    const live = await startLiveTranscription(PARAKEET, stream, { capture, onWords })
    state.send(speech(1))
    await expect(live.flush()).rejects.toThrow('out of memory')
    expect(onWords).not.toHaveBeenCalled()
    live.cancel()
  })

  it('drops everything when cancelled', async () => {
    let answer!: (text: string) => void
    transcribeLocalSamples.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { capture, state } = fakeCapture()
    const partials: string[] = []
    const live = await startLiveTranscription(PARAKEET, stream, { capture, onWords: (words) => partials.push(words!.settled) })
    state.send(speech(11))
    state.send(silence(0.5))
    await vi.waitFor(() => expect(transcribeLocalSamples).toHaveBeenCalledTimes(1))
    live.cancel()
    answer('too late')
    await Promise.resolve()
    expect(state.closed).toBe(true)
    expect(partials).toEqual([])
  })
})

describe('words while the user speaks', () => {
  type Pass = { seconds: number; answer: (text: string) => Promise<void>; fail: () => Promise<void> }
  /** A dictation whose passes answer when the test says. The sound sent is the clock: 64 ms at a time. */
  async function dictate(options: Parameters<typeof startLiveTranscription>[2] = {}) {
    engine.state = 'ready'
    const passes: Pass[] = []
    transcribeLocalSamples.mockImplementation((_model: string, samples: Float32Array) => {
      const { promise, resolve, reject } = Promise.withResolvers<string>()
      const settle = () => new Promise<void>((done) => setTimeout(done))
      passes.push({
        seconds: samples.length / RATE,
        answer: (text) => { resolve(text); return settle() },
        fail: () => { reject(new Error('The local speech engine was stopped')); return settle() }
      })
      return promise
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { capture, state } = fakeCapture()
    const shown: Array<[settled: string, open: string] | null> = []
    const live = await startLiveTranscription(PARAKEET, stream, {
      capture,
      onWords: (words) => shown.push(words && [words.settled, words.open]),
      ...options
    })
    const hear = (sound: Float32Array): void => {
      for (let at = 0; at < sound.length; at += 1024) state.send(sound.subarray(at, at + 1024))
    }
    return { live, passes, shown, hear }
  }

  type Dictation = Awaited<ReturnType<typeof dictate>>

  it('words two passes agree on are settled, and the final text is the final pass alone', async () => {
    const { live, passes, shown, hear } = await dictate()
    hear(speech(1.1))
    await passes[0]!.answer('ask not what')
    hear(speech(1.1))
    await passes[1]!.answer('Ask not, what your')
    hear(speech(1.1))
    await passes[2]!.answer('Ask not what you are')
    expect(shown).toEqual([['', 'ask not what'], ['Ask not, what', ' your'], ['Ask not what', ' you are']])
    const { text } = live.finish()
    await vi.waitFor(() => expect(passes).toHaveLength(4))
    await passes[3]!.answer('Ask not what your country can do.')
    expect(await text).toBe('Ask not what your country can do.')
    expect(shown.at(-1)).toEqual(['Ask not what your country can do.', ''])
  })

  it('rests after a pass as long as the pass took, and at least until a second after its start', async () => {
    const { passes, hear } = await dictate()
    hear(speech(0.9))
    expect(passes).toHaveLength(0)
    hear(speech(0.2))
    expect(passes).toHaveLength(1)
    hear(speech(3))
    await passes[0]!.answer('one')
    hear(speech(2.8))
    expect(passes).toHaveLength(1)
    hear(speech(0.3))
    expect(passes).toHaveLength(2)
    await passes[1]!.answer('one two')
    hear(speech(0.8))
    expect(passes).toHaveLength(2)
    hear(speech(0.3))
    expect(passes).toHaveLength(3)
  })

  it('the pass at a pause is the final text when only quiet follows', async () => {
    const { live, passes, shown, hear } = await dictate()
    hear(speech(1.5))
    await passes[0]!.answer('Ask not')
    hear(silence(0.8))
    expect(passes).toHaveLength(2)
    const text = live.flush()
    await passes[1]!.answer('Ask not what.')
    expect(await text).toBe('Ask not what.')
    expect(passes).toHaveLength(2)
    expect(shown.at(-1)).toEqual(['Ask not what.', ''])
  })

  it.each([
    // Too quiet to end the pause, yet louder than the pause: it may be a word.
    ['a soft word follows', (test: Dictation) => test.hear(speech(0.3).map((sample) => sample * 0.08))],
    ['the speaker goes on', (test: Dictation) => test.hear(speech(0.5))],
    ['the pass failed', (test: Dictation) => test.passes[1]!.fail()],
    ['the pass heard nothing', (test: Dictation) => test.passes[1]!.answer('')]
  ])('the final text is heard again when %s', async (_when, then) => {
    const test = await dictate()
    const { live, passes, hear } = test
    hear(speech(1.5))
    await passes[0]!.answer('Ask not')
    hear(silence(0.3))
    expect(passes).toHaveLength(2)
    await then(test)
    const text = live.flush()
    await passes[1]!.answer('Ask not what.')
    await vi.waitFor(() => expect(passes).toHaveLength(3))
    await passes[2]!.answer('Ask not what it is.')
    expect(await text).toBe('Ask not what it is.')
  })

  it('a word that starts in the last milliseconds the pass heard is not taken for quiet', async () => {
    const { live, passes, hear } = await dictate()
    // 64 ms at a time, the pass ends 16 ms into the next word, inside a 20 ms window that is not measured yet.
    const sound = new Float32Array(Math.round(1.536 * RATE))
    sound.set(speech(1))
    sound.set(speech(0.336), 1.2 * RATE)
    hear(sound.subarray(0, 1024 * 16))
    await passes[0]!.answer('one')
    hear(sound.subarray(1024 * 16))
    expect(passes[1]!.seconds).toBeCloseTo(1.216)
    const text = live.flush()
    await passes[1]!.answer('one')
    await vi.waitFor(() => expect(passes).toHaveLength(3))
    await passes[2]!.answer('one two')
    expect(await text).toBe('one two')
  })

  it('a turn that ends where its pause pass ended is not heard twice, whatever its last milliseconds hold', async () => {
    const { live, passes, hear } = await dictate()
    const sound = new Float32Array(1.216 * RATE)
    sound.set(speech(1))
    sound.set(speech(0.016), 1.2 * RATE)
    hear(sound.subarray(0, 1024 * 16))
    await passes[0]!.answer('one')
    hear(sound.subarray(1024 * 16))
    const text = live.flush()
    await passes[1]!.answer('one two')
    expect(await Promise.race([text, new Promise((done) => setTimeout(done, 50))])).toBe('one two')
    expect(passes).toHaveLength(2)
  })

  it('a turn cut before the pause does not get the pass over the whole', async () => {
    const { live, passes, hear } = await dictate()
    hear(speech(1.6))
    await passes[0]!.answer('Both')
    hear(silence(0.3))
    const text = live.flush(RATE)
    await passes[1]!.answer('Both halves.')
    await vi.waitFor(() => expect(passes).toHaveLength(3))
    await passes[2]!.answer('The first half.')
    expect(await text).toBe('The first half.')
  })

  it('a turn after a dropped one does not get its pass', async () => {
    const { live, passes, hear } = await dictate()
    hear(speech(1.5))
    await passes[0]!.answer('dropped')
    hear(silence(0.3))
    await passes[1]!.answer('dropped')
    live.discard()
    // No pass of its own, so only the dropped one could stand in.
    engine.state = 'loading'
    hear(speech(1.5))
    hear(silence(0.8))
    const text = live.flush()
    await vi.waitFor(() => expect(passes).toHaveLength(3))
    await passes[2]!.answer('The next turn.')
    expect(await text).toBe('The next turn.')
  })

  it('a cancelled recording is not heard again when its pause pass fails', async () => {
    const { live, passes, hear } = await dictate()
    hear(speech(1.5))
    await passes[0]!.answer('one')
    hear(silence(0.8))
    void live.flush()
    await Promise.resolve()
    live.cancel()
    await passes[1]!.fail()
    expect(passes).toHaveLength(2)
  })

  it('a model too slow for a piece makes no pass over one as long, until it is fast again or a long pause comes', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { live, passes, hear } = await dictate()
    hear(speech(1.1))
    now += 2000
    await passes[0]!.answer('one')
    hear(speech(3))
    hear(silence(0.9))
    expect(passes).toHaveLength(1)
    hear(silence(0.2))
    expect(passes).toHaveLength(2)
    now += 2000
    await passes[1]!.answer('one two')
    expect(await live.flush()).toBe('one two')

    // A turn from a phone is a recording of its own: the model is still known to be slow.
    const next = await dictate()
    next.hear(speech(2))
    expect(next.passes).toHaveLength(0)
    const text = next.live.flush()
    await vi.waitFor(() => expect(next.passes).toHaveLength(1))
    now += 100
    await next.passes[0]!.answer('three')
    expect(await text).toBe('three')
    next.hear(speech(1.5))
    expect(next.passes).toHaveLength(2)
  })

  it('makes no pass once the stop is asked', async () => {
    const { live, passes, hear } = await dictate()
    live.ending()
    hear(speech(5))
    expect(passes).toHaveLength(0)
  })

  it('a pass that fails loses nothing: the finished text stays and the recording goes on', async () => {
    const { live, passes, shown, hear } = await dictate()
    engine.state = 'loading'
    hear(speech(10.5))
    hear(silence(0.5))
    await vi.waitFor(() => expect(passes).toHaveLength(1))
    await passes[0]!.answer('The first piece.')
    engine.state = 'ready'
    hear(speech(1.5))
    await passes[1]!.fail()
    hear(speech(3))
    expect(passes).toHaveLength(2)
    expect(shown.at(-1)).toEqual(['The first piece.', ''])
    const { text } = live.finish()
    await vi.waitFor(() => expect(passes).toHaveLength(3))
    await passes[2]!.answer('The second.')
    expect(await text).toBe('The first piece. The second.')
  })

  it('a final pass that fails keeps the words heard before, and the pieces after it are still transcribed', async () => {
    const { live, passes, shown, hear } = await dictate()
    hear(speech(1.1))
    await passes[0]!.answer('The first')
    engine.state = 'loading'
    hear(speech(10))
    hear(silence(0.5))
    await vi.waitFor(() => expect(passes).toHaveLength(2))
    await passes[1]!.fail()
    hear(speech(1))
    const { text } = live.finish()
    const failed = expect(text).rejects.toThrow('The local speech engine was stopped')
    await vi.waitFor(() => expect(passes).toHaveLength(3))
    await passes[2]!.answer('and the second.')
    await failed
    expect(shown.at(-1)).toEqual(['The first and the second.', ''])
  })
})

describe('an online model, paid for each request', () => {
  const WHISPER: DictationSelection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' }
  /** Loud enough to be more than silence, and no speech. */
  const noise = (seconds: number): Float32Array => speech(seconds).map((sample) => sample / 3)
  /** Stands in for the voice-activity model: loud sound is speech. `broken` is a model that cannot run. */
  class Detector extends EventTarget {
    static broken = false
    private rest: number[] = []
    constructor() {
      super()
      queueMicrotask(() => this.say(Detector.broken ? { type: 'error', message: 'No model' } : { type: 'ready' }))
    }
    postMessage(samples: Float32Array): void {
      this.rest.push(...samples)
      const values: number[] = []
      while (this.rest.length >= 512) values.push(this.rest.splice(0, 512).some((sample) => sample > 0.2) ? 0.9 : 0)
      this.say({ type: 'probabilities', values: Float32Array.from(values) })
    }
    terminate(): void {}
    private say(data: object): void { this.dispatchEvent(new MessageEvent('message', { data })) }
  }
  type Request = { seconds: number; answer: (text: string) => void; fail: (message?: string, details?: object) => void }

  async function dictate(broken = false) {
    Detector.broken = broken
    vi.stubGlobal('Worker', Detector)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    engine.state = 'ready'
    const requests: Request[] = []
    transcribeWithProvider.mockReset().mockImplementation((_provider: string, _model: string, sound: Float32Array) => new Promise((resolve, reject) => {
      requests.push({ seconds: Math.round(sound.length / RATE), answer: resolve, fail: (message = 'Service unavailable', details) => reject({ message, details }) })
    }))
    const { capture, state } = fakeCapture()
    const shown: string[] = []
    const live = await startLiveTranscription(WHISPER, stream, { capture, onWords: (words) => shown.push(words ? words.settled + words.open : '') })
    const hear = async (...sounds: Float32Array[]): Promise<void> => {
      for (const sound of sounds) for (let at = 0; at < sound.length; at += 1024) state.send(sound.subarray(at, at + 1024))
      await new Promise((resolve) => setTimeout(resolve))
    }
    return { live, requests, shown, hear }
  }
  afterEach(() => vi.unstubAllGlobals())

  it('hears each piece once, at its pause and without waiting for the one before, and the text keeps its order', async () => {
    const { live, requests, shown, hear } = await dictate()
    await hear(speech(9))
    expect(requests).toHaveLength(0)
    await hear(speech(3), silence(0.5), speech(11), silence(0.5), speech(2))
    expect(requests.map(({ seconds }) => seconds)).toEqual([12, 12])
    requests[1]!.answer('The second.')
    await hear()
    expect(shown).toEqual([])
    requests[0]!.answer('The first.')
    await vi.waitFor(() => expect(shown).toEqual(['The first.', 'The first. The second.']))
    const { text } = live.finish()
    await vi.waitFor(() => expect(requests).toHaveLength(3))
    requests[2]!.answer('The rest.')
    expect(await text).toBe('The first. The second. The rest.')
  })

  it('sends nothing for a stretch without speech, also when the sound is loud', async () => {
    const { live, requests, hear } = await dictate()
    await hear(noise(30), silence(20))
    expect(await live.finish().text).toBe('')
    expect(requests).toHaveLength(0)
  })

  it('sends every piece when nothing can check for speech', async () => {
    const { live, requests, hear } = await dictate(true)
    await hear(noise(3))
    const { text } = live.finish()
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    requests[0]!.answer('Hello.')
    expect(await text).toBe('Hello.')
  })

  /** Three pieces: the first two end at a pause, the third at the stop. */
  async function threePieces() {
    const dictation = await dictate()
    await dictation.hear(speech(11), silence(0.5), speech(11), silence(0.5), speech(2))
    const { text } = dictation.live.finish()
    text.catch(() => undefined)
    await vi.waitFor(() => expect(dictation.requests).toHaveLength(3))
    return { ...dictation, text }
  }
  const missing = (text: Promise<string>): Promise<MissingSpeech> => text.then(() => { throw new Error('Nothing is missing') }, (error) => error)
  /** Runs `work` with a clock that the test moves. */
  async function onClock(work: () => Promise<void>): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      await work()
    } finally {
      vi.useRealTimers()
    }
  }

  it('sends a piece that failed once again by itself, and only that one', async () => {
    const { requests, text } = await threePieces()
    await onClock(async () => {
      requests[0]!.answer('The first.')
      requests[1]!.fail()
      requests[2]!.answer('The rest.')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(requests).toHaveLength(4)
      expect(requests[3]!.seconds).toBe(requests[1]!.seconds)
      requests[3]!.answer('The second.')
      expect(await text).toBe('The first. The second. The rest.')
    })
  })

  it.each([
    ['the start', 0, 'The second. The rest.'],
    ['the middle', 1, 'The first. The rest.'],
    ['the end', 2, 'The first. The second.']
  ])('gives up on a piece at %s after ten seconds, with the words of the others, and Retry hears only that one', async (_where, lost, heard) => {
    const { requests, text } = await threePieces()
    const said = ['The first.', 'The second.', 'The rest.']
    await onClock(async () => {
      requests.forEach((request, at) => at === lost ? request.fail() : request.answer(said[at]!))
      const failure = missing(text)
      for (let second = 0; second < 30; second++) {
        await vi.advanceTimersByTimeAsync(1_000)
        if (second === 11) expect(requests).toHaveLength(7)
        requests.at(-1)!.fail()
      }
      expect(requests).toHaveLength(7)
      const error = await failure
      expect(error).toMatchObject({ message: 'Service unavailable', heard })

      const again = error.retry()
      await vi.advanceTimersByTimeAsync(0)
      expect(requests).toHaveLength(8)
      expect(requests[7]!.seconds).toBe(requests[lost]!.seconds)
      requests[7]!.answer(said[lost]!)
      expect(await again).toBe('The first. The second. The rest.')
    })
  })

  it('has three requests on their way at once when a long recording comes in one go, and keeps its order', async () => {
    const { live, requests, hear } = await dictate()
    await hear(...Array.from({ length: 5 }, () => [speech(11), silence(0.5)]).flat())
    const { text } = live.finish()
    await hear()
    expect(requests).toHaveLength(3)
    requests[1]!.answer('2.')
    await vi.waitFor(() => expect(requests).toHaveLength(4))
    requests[3]!.fail('Refused', { status: 400 })
    await vi.waitFor(() => expect(requests).toHaveLength(5))
    for (const at of [0, 2, 4]) requests[at]!.answer(`${at + 1}.`)
    expect(await missing(text)).toMatchObject({ heard: '1. 2. 3. 5.' })
  })

  it('waits as long as the service says after "too many requests", with every piece, and loses none', async () => {
    const { live, requests, hear } = await dictate()
    await hear(...Array.from({ length: 5 }, () => [speech(11), silence(0.5)]).flat())
    const { text } = live.finish()
    await hear()
    await onClock(async () => {
      requests[1]!.fail('Too many', { status: 429, retryAfterMs: 40_000 })
      requests[2]!.fail('Too many', { status: 429, retryAfterMs: 38_000 })
      requests[0]!.answer('1.')
      await vi.advanceTimersByTimeAsync(39_000)
      expect(requests).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(requests).toHaveLength(6)
      requests.slice(3).forEach((request) => request.answer('Later.'))
      await vi.advanceTimersByTimeAsync(0)
      expect(requests).toHaveLength(7)
      requests[6]!.answer('Later.')
      expect(await text).toBe('1. Later. Later. Later. Later.')
    })
  })

  it('waits longer each time when the service does not say how long, well past the ten seconds of a failure', async () => {
    const { requests, text } = await threePieces()
    await onClock(async () => {
      requests[0]!.answer('The first.')
      requests[2]!.answer('The rest.')
      const refuse = () => requests.at(-1) === requests[2] ? requests[1]!.fail('Too many', { status: 429 }) : requests.at(-1)!.fail('Too many', { status: 429 })
      for (let second = 0; second < 60; second++) {
        refuse()
        await vi.advanceTimersByTimeAsync(1_000)
      }
      // After 0.5, 1, 2, 4 and 8 seconds, then every ten.
      expect(requests.length).toBeGreaterThanOrEqual(3 + 7)
      expect(requests.length).toBeLessThanOrEqual(3 + 10)
      await vi.advanceTimersByTimeAsync(10_000)
      requests.at(-1)!.answer('The second.')
      expect(await text).toBe('The first. The second. The rest.')
    })
  })

  it.each([
    ['No such key', { status: 401 }],
    ['Request timeout: providers.transcribeAudio', undefined],
    ['Too many today', { status: 429, retryAfterMs: 2 * 3_600_000 }],
    ['No money left', { status: 429, reason: 'out_of_credit' }]
  ])('does not send a piece again by itself after "%s"', async (message, details) => {
    const { requests, text } = await threePieces()
    requests[0]!.answer('The first.')
    requests[1]!.fail(message, details)
    requests[2]!.answer('The rest.')
    expect(await missing(text)).toMatchObject({ message, heard: 'The first. The rest.' })
    expect(requests).toHaveLength(3)
  })

  it('sends nothing again once the recording is dropped', async () => {
    const { live, requests, hear } = await dictate()
    await hear(speech(11), silence(0.5), speech(2))
    await onClock(async () => {
      requests[0]!.fail()
      live.cancel()
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(requests).toHaveLength(1)
  })
})
