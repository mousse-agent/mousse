// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PhoneSpeechAudioPart, SpeechRemoteProgressEvent } from '../../src/shared/speechRelay'
import { PauseGate, type SpeakOptions } from '../../src/renderer/readAloud/playback'
import { playChunks, speakWithProviderStream } from '../../src/renderer/readAloud/providerEngine'
import { speakOnRemoteComputer, speakPiecesOnRemoteComputer } from '../../src/renderer/speech/remoteSpeechClient'
import type { SpeechPiece } from '../../src/renderer/readAloud/speechText'
import { bytesToBase64 } from '../../src/renderer/speechRelay/audioEncoding'

const NODE = 'node_pc'
let progress: ((event: SpeechRemoteProgressEvent) => void) | null = null
const request = vi.fn()
/** Byte length of each clip, in the order the speakers got them. */
let played: number[] = []

/** The audio parts the other computer sends for clips of these byte lengths, cut into `partBytes` pieces. */
function partsFor(clipBytes: number[], partBytes: number): PhoneSpeechAudioPart[] {
  const parts: PhoneSpeechAudioPart[] = []
  clipBytes.forEach((bytes, clip) => {
    const count = Math.ceil(bytes / partBytes)
    for (let part = 0; part < count; part++) {
      const size = Math.min(partBytes, bytes - part * partBytes)
      parts.push({ type: 'audio', clip, part, last: part === count - 1, mimeType: 'audio/wav', rate: 1, data: bytesToBase64(new Uint8Array(size)) })
    }
  })
  return parts
}

function options(signal = new AbortController().signal, speed = 1): SpeakOptions {
  return { signal, onPlaying: vi.fn(), voice: undefined, speed: () => speed, pause: new PauseGate(), onLevels: vi.fn() }
}

beforeEach(() => {
  played = []
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    speech: {
      onRemoteProgress: (cb: (event: SpeechRemoteProgressEvent) => void) => {
        progress = cb
        return () => { progress = null }
      }
    }
  }
  ;(globalThis as unknown as { AudioContext: unknown }).AudioContext = class {
    destination = {}
    createAnalyser() {
      return { fftSize: 0, smoothingTimeConstant: 0, frequencyBinCount: 4, connect: vi.fn(), getByteTimeDomainData: vi.fn() }
    }
    createMediaElementSource() {
      return { connect: vi.fn(), disconnect: vi.fn() }
    }
    close = vi.fn(async () => undefined)
  }
  let lastBlob = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    lastBlob = (blob as Blob).size
    return 'blob:clip'
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  ;(globalThis as unknown as { Audio: unknown }).Audio = class {
    preservesPitch = true
    playbackRate = 1
    onended: (() => void) | null = null
    onerror: (() => void) | null = null
    private readonly bytes = lastBlob
    pause = vi.fn()
    removeAttribute = vi.fn()
    load = vi.fn()
    play() {
      played.push(this.bytes)
      setTimeout(() => this.onended?.(), 0)
      return Promise.resolve()
    }
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  request.mockReset()
})

/** Answers `speech.speak` by sending `parts` as progress, then `{ ok: true, clips }`. */
function serve(parts: PhoneSpeechAudioPart[], clips: number): void {
  request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method !== 'speech.remote.call') return { ok: true }
    for (const data of parts) progress?.({ requestId: String(params.requestId), node: NODE, data })
    return { ok: true, clips }
  })
}

describe('read aloud on another computer', () => {
  it('plays every clip of a reply, in order, when long clips come in many parts', async () => {
    // The reply that stopped after "out of your inbox": three segments, the last one long.
    const clips = [120_000, 115_000, 290_000]
    serve(partsFor(clips, 30 * 1024), clips.length)
    await speakOnRemoteComputer(
      NODE,
      `I'm setting up a Gmail filter that keeps the Mousse CI emails out of your inbox and marks them as read. They'll go under a "Mousse CI" label, so nothing gets deleted.`,
      options()
    )
    expect(request).toHaveBeenCalledWith('speech.remote.call', expect.objectContaining({ method: 'speech.speak', params: { text: expect.stringContaining('nothing gets deleted.'), speed: 1 } }))
    expect(played).toEqual(clips)
  })

  it('sends the requested speed and falls back cleanly when an older remote host rejects speed with bad_request', async () => {
    const clips = [40_000]
    const sentParams: Array<Record<string, unknown>> = []
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      const p = params.params as Record<string, unknown>
      sentParams.push({ ...p })
      if ('speed' in p) {
        // Real PlatformRequestError shape from src/preload/index.ts (plain object, not Error instance).
        throw { name: 'PlatformRequestError', code: 'bad_request', message: 'The request is malformed.' }
      }
      for (const data of partsFor(clips, 30 * 1024)) progress?.({ requestId: String(params.requestId), node: NODE, data })
      return { ok: true, clips: 1 }
    })
    await speakOnRemoteComputer(NODE, 'Hello at fast speed.', options(new AbortController().signal, 2.5), { retryDelays: [0] })
    expect(sentParams).toEqual([
      { text: 'Hello at fast speed.', speed: 2.5 },
      { text: 'Hello at fast speed.' }
    ])
    expect(played).toEqual(clips)
  })

  it('tries a part again when a piece of it is lost, and plays each clip once', async () => {
    const clips = [60_000, 60_000, 290_000]
    const parts = partsFor(clips, 30 * 1024)
    let tries = 0
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      tries += 1
      // The first try loses one piece of the long last clip on the way.
      const sent = tries === 1 ? parts.filter((part) => !(part.clip === 2 && part.part === 8)) : parts
      for (const data of sent) progress?.({ requestId: String(params.requestId), node: NODE, data })
      return { ok: true, clips: clips.length }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(speakOnRemoteComputer(NODE, 'One. Two. Three.', options(), { retryDelays: [0, 0] })).resolves.toBeUndefined()
    expect(tries).toBe(2)
    expect(played).toEqual(clips)
    expect(warn).toHaveBeenCalled()
  })

  it('skips a part that keeps failing and reads the rest, in order', async () => {
    const text = ['First paragraph.', 'Second paragraph.', 'Third paragraph.'].map((p) => p.padEnd(900, ' x')).join('\n\n')
    const calls: string[] = []
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      const said = String((params.params as { text: string }).text)
      calls.push(said.slice(0, 5))
      if (said.startsWith('Second')) throw new Error('Speech computer is offline.')
      const bytes = said.startsWith('First') ? 1_000 : 3_000
      for (const data of partsFor([bytes], 30 * 1024)) progress?.({ requestId: String(params.requestId), node: NODE, data })
      return { ok: true, clips: 1 }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(speakOnRemoteComputer(NODE, text, options(), { retryDelays: [0, 0] })).resolves.toBeUndefined()
    expect(played).toEqual([1_000, 3_000])
    // One try for the first and third parts, three for the second.
    expect(calls).toEqual(['First', 'Secon', 'Secon', 'Secon', 'Third'])
  })
})

describe('reading a streamed reply with another computer\'s voice', () => {
  /** Byte length of the one clip the other computer returns for each piece, so the speakers show which piece played. */
  const BYTES: Record<string, number> = { One: 100, Two: 200, Three: 300 }
  /** `speech.speak` requests in the order they were sent; each is answered only when the test says so. */
  let asked: Array<{ text: string; requestId: string; answer: () => void }>
  let cancelled: string[]
  /** Clips that started playing and have not ended; the test ends them. */
  let playing: Array<{ end: () => void; pause: ReturnType<typeof vi.fn> }>
  let contexts: Array<{ close: ReturnType<typeof vi.fn> }>

  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  async function* stream(pieces: SpeechPiece[]): AsyncGenerator<SpeechPiece> {
    for (const piece of pieces) yield piece
  }
  const texts = (): string[] => asked.map((entry) => entry.text)
  const answer = async (text: string): Promise<void> => {
    asked.find((entry) => entry.text === text)!.answer()
    await flush()
  }
  const endClip = async (): Promise<void> => {
    playing.shift()!.end()
    await flush()
  }

  beforeEach(() => {
    asked = []
    cancelled = []
    playing = []
    contexts = []
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      const requestId = String(params.requestId)
      if (method === 'speech.remote.cancel') {
        cancelled.push(requestId)
        return Promise.resolve({ ok: true })
      }
      const text = String((params.params as { text: string }).text)
      return new Promise((resolve) => {
        asked.push({
          text,
          requestId,
          answer: () => {
            for (const data of partsFor([BYTES[text]!], 30 * 1024)) progress?.({ requestId, node: NODE, data })
            resolve({ ok: true, clips: 1 })
          }
        })
      })
    })
    const Base = (globalThis as unknown as { AudioContext: new () => { close: ReturnType<typeof vi.fn> } }).AudioContext
    ;(globalThis as unknown as { AudioContext: unknown }).AudioContext = class extends Base {
      constructor() {
        super()
        contexts.push(this)
      }
    }
    let lastBlob = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      lastBlob = (blob as Blob).size
      return 'blob:clip'
    })
    ;(globalThis as unknown as { Audio: unknown }).Audio = class {
      preservesPitch = true
      playbackRate = 1
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      private readonly bytes = lastBlob
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
      play() {
        played.push(this.bytes)
        playing.push({ end: () => this.onended?.(), pause: this.pause })
        return Promise.resolve()
      }
    }
  })

  it('asks for the next piece while one plays, never two ahead, and plays them in order through one audio output', async () => {
    const reading = speakPiecesOnRemoteComputer(NODE, stream([{ text: 'One' }, { text: 'Two' }, { text: 'Three' }]), options())
    await flush()
    expect(texts()).toEqual(['One'])
    await answer('One')
    // "One" plays while "Two" is fetched.
    expect(played).toEqual([100])
    expect(texts()).toEqual(['One', 'Two'])
    await answer('Two')
    // "Two" arrived, but "Three" waits until "Two" is the one playing.
    expect(texts()).toEqual(['One', 'Two'])
    await endClip()
    expect(played).toEqual([100, 200])
    expect(texts()).toEqual(['One', 'Two', 'Three'])
    await answer('Three')
    await endClip()
    await endClip()
    await reading
    expect(played).toEqual([100, 200, 300])
    expect(contexts).toHaveLength(1)
    expect(contexts[0]!.close).toHaveBeenCalledTimes(1)
  })

  it("keeps each piece's pause as silence before the next one", async () => {
    const waits: Array<{ ms: number; done: () => void }> = []
    const wait = (ms: number): Promise<void> => new Promise((resolve) => waits.push({ ms, done: resolve }))
    const reading = speakPiecesOnRemoteComputer(
      NODE,
      stream([{ text: 'One', pauseAfter: 0.4 }, { text: 'Two' }, { text: 'Three' }]),
      options(),
      { wait }
    )
    await flush()
    await answer('One')
    await answer('Two')
    await endClip()
    // "Two" is here, but the pause after "One" has not ended.
    expect(waits.map((entry) => entry.ms)).toEqual([400])
    expect(played).toEqual([100])
    waits[0]!.done()
    await flush()
    expect(played).toEqual([100, 200])
    await answer('Three')
    await endClip()
    // No pause where a piece has none.
    expect(played).toEqual([100, 200, 300])
    await endClip()
    await reading
    expect(waits).toHaveLength(1)
  })

  it("scales each piece's pause by speed when speed > 1", async () => {
    const waits: Array<{ ms: number; done: () => void }> = []
    const wait = (ms: number): Promise<void> => new Promise((resolve) => waits.push({ ms, done: resolve }))
    const reading = speakPiecesOnRemoteComputer(
      NODE,
      stream([{ text: 'One', pauseAfter: 0.5 }, { text: 'Two' }]),
      options(new AbortController().signal, 2.5),
      { wait }
    )
    await flush()
    await answer('One')
    await answer('Two')
    await endClip()
    expect(waits.map((entry) => entry.ms)).toEqual([200])
    waits[0]!.done()
    await flush()
    await endClip()
    await reading
  })

  it('stops the clip playing and cancels the piece being fetched on Stop', async () => {
    const stop = new AbortController()
    const reading = speakPiecesOnRemoteComputer(NODE, stream([{ text: 'One' }, { text: 'Two' }]), options(stop.signal))
    await flush()
    await answer('One')
    expect(texts()).toEqual(['One', 'Two'])
    const clip = playing[0]!
    stop.abort()
    await reading
    await flush()
    expect(clip.pause).toHaveBeenCalled()
    expect(cancelled).toEqual([asked[1]!.requestId])
    expect(contexts[0]!.close).toHaveBeenCalledTimes(1)
  })

  it('keeps highlight cues alive across multiple clips of one streamed piece and clears only after the last clip', async () => {
    const cues: Array<{ id: number; text: string } | null> = []
    const clipControls: Array<{ end: () => void }> = []
    const multiRequest = vi.fn((method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return Promise.resolve({ ok: true })
      const requestId = String(params.requestId)
      const text = String((params.params as { text: string }).text)
      const clipBytes = text.startsWith('Single') ? [100, 120, 140] : [100, 120]
      for (const data of partsFor(clipBytes, 30 * 1024)) progress?.({ requestId, node: NODE, data })
      return Promise.resolve({ ok: true, clips: clipBytes.length })
    })
    request.mockImplementation(multiRequest)

    vi.stubGlobal('Audio', class {
      preservesPitch = true
      playbackRate = 1
      paused = true
      ended = false
      duration = 1
      currentTime = 0
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      private readonly listeners = new Map<string, Set<() => void>>()
      pause = vi.fn(() => { this.paused = true })
      removeAttribute = vi.fn()
      load = vi.fn()
      addEventListener(event: string, fn: () => void) {
        const set = this.listeners.get(event) ?? new Set()
        set.add(fn)
        this.listeners.set(event, set)
      }
      removeEventListener(event: string, fn: () => void) {
        this.listeners.get(event)?.delete(fn)
      }
      private emit(event: string) {
        for (const fn of this.listeners.get(event) ?? []) fn()
      }
      play() {
        this.paused = false
        this.emit('play')
        clipControls.push({
          end: () => {
            this.ended = true
            this.emit('ended')
            this.onended?.()
          }
        })
        return Promise.resolve()
      }
    })

    const speakOpts: SpeakOptions = {
      ...options(),
      onActiveCue: (cue) => cues.push(cue ? { id: cue.id, text: cue.text } : null)
    }

    const reading = speakPiecesOnRemoteComputer(NODE, stream([
      { text: 'Single long sentence split across three clips.', spans: [{ id: 1, text: 'Single long sentence split across three clips.', weight: 46 }] },
      { text: 'First. Second.', spans: [{ id: 2, text: 'First.', weight: 6 }, { id: 3, text: 'Second.', weight: 7 }] }
    ]), speakOpts)

    // Single-span piece across 3 clips stays highlighted without clearing between clips.
    await vi.waitFor(() => expect(clipControls).toHaveLength(1))
    expect(cues.at(-1)).toEqual({ id: 1, text: 'Single long sentence split across three clips.' })
    clipControls.shift()!.end()
    await vi.waitFor(() => expect(clipControls).toHaveLength(1))
    expect(cues.at(-1)).toEqual({ id: 1, text: 'Single long sentence split across three clips.' })
    clipControls.shift()!.end()
    await vi.waitFor(() => expect(clipControls).toHaveLength(1))
    expect(cues.at(-1)).toEqual({ id: 1, text: 'Single long sentence split across three clips.' })
    clipControls.shift()!.end()

    // Multi-span piece does not prematurely race sentence 2 across clip 0; stays cleanly unhighlighted.
    await vi.waitFor(() => expect(clipControls).toHaveLength(1))
    expect(cues.at(-1)).toBeNull()
    expect(cues.some((cue) => cue?.id === 2 || cue?.id === 3)).toBe(false)
    clipControls.shift()!.end()
    await vi.waitFor(() => expect(clipControls).toHaveLength(1))
    expect(cues.some((cue) => cue?.id === 2 || cue?.id === 3)).toBe(false)
    clipControls.shift()!.end()
    await reading
    expect(cues.at(-1)).toBeNull()
  })
})

describe('speakers that go away in the middle of a clip', () => {
  const clip = { audio: new Uint8Array(100), mimeType: 'audio/wav' }
  const paths: Array<[string, (options: SpeakOptions) => Promise<void>]> = [
    ['a message in an online voice', (options) => playChunks(['Hello there.'], async () => clip, options)],
    ['a reply in an online voice', (options) => speakWithProviderStream('openai', 'tts-1', (async function* () { yield { text: 'Hello there.' } })(), options)],
    ['another computer\'s voice', (options) => speakOnRemoteComputer(NODE, 'Hello there.', options)]
  ]
  let output: { state: string; onerror?: () => void }

  beforeEach(() => {
    vi.useFakeTimers()
    serve(partsFor([100], 100), 1)
    Object.assign(window.mousse, { readAloud: { synthesizeWithProvider: async () => clip } })
    const Speakers = globalThis.AudioContext as unknown as new () => object
    vi.stubGlobal('AudioContext', class extends Speakers {
      state = 'running'
      onerror?: () => void
      currentTime = 0
      // It opens no output again.
      resume = async () => undefined
      constructor() {
        super()
        output = this
      }
    })
    const Clip = globalThis.Audio as unknown as new () => object
    vi.stubGlobal('Audio', class extends Clip {
      addEventListener() {}
      removeEventListener() {}
      play = async () => undefined
    })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each(paths)('%s: says so when they stay away, and just ends when it is stopped', async (_voice, read) => {
    const lose = (): void => {
      output.state = 'suspended'
      output.onerror!()
    }
    const lost = expect(read(options())).rejects.toThrow('could not be played')
    await vi.advanceTimersByTimeAsync(0)
    lose()
    await vi.advanceTimersByTimeAsync(20_000)
    await lost

    const stop = new AbortController()
    const stopped = read(options(stop.signal))
    await vi.advanceTimersByTimeAsync(0)
    lose()
    stop.abort()
    await expect(stopped).resolves.toBeUndefined()
  })
})
