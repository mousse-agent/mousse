// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PhoneSpeechAudioPart, SpeechRemoteProgressEvent } from '../../src/shared/speechRelay'
import { PauseGate, type SpeakOptions } from '../../src/renderer/readAloud/playback'
import { speakOnRemoteComputer, splitRemoteSpeechParts } from '../../src/renderer/speech/remoteSpeechClient'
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

function options(signal = new AbortController().signal): SpeakOptions {
  return { signal, onPlaying: vi.fn(), voice: undefined, speed: () => 1, pause: new PauseGate(), onLevels: vi.fn() }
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
      return { connect: vi.fn() }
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
    expect(request).toHaveBeenCalledWith('speech.remote.call', expect.objectContaining({ method: 'speech.speak', params: { text: expect.stringContaining('nothing gets deleted.') } }))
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

  it('fetches only the part after the one playing, while it plays', async () => {
    const text = ['First paragraph.', 'Second paragraph.', 'Third paragraph.'].map((p) => p.padEnd(900, ' x')).join('\n\n')
    const sizes: Record<string, number> = { First: 1_000, Secon: 2_000, Third: 3_000 }
    const events: string[] = []
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      const said = String((params.params as { text: string }).text).slice(0, 5)
      events.push(`fetch ${said}`)
      for (const data of partsFor([sizes[said]!], 30 * 1024)) progress?.({ requestId: String(params.requestId), node: NODE, data })
      return { ok: true, clips: 1 }
    })
    type FakeAudio = { bytes: number; onended: (() => void) | null }
    const audio = (globalThis as unknown as { Audio: { prototype: { play: () => Promise<void> } } }).Audio.prototype
    vi.spyOn(audio, 'play').mockImplementation(function (this: FakeAudio) {
      played.push(this.bytes)
      // Each clip plays for a while, long enough for a fetch to start before it ends.
      setTimeout(() => {
        events.push(`end ${this.bytes}`)
        this.onended?.()
      }, 20)
      return Promise.resolve()
    })
    await speakOnRemoteComputer(NODE, text, options())
    expect(events).toEqual(['fetch First', 'fetch Secon', 'end 1000', 'fetch Third', 'end 2000', 'end 3000'])
    expect(played).toEqual([1_000, 2_000, 3_000])
  })

  it('fetches nothing more once a reading that could not start has ended', async () => {
    const text = ['First paragraph.', 'Second paragraph.', 'Third paragraph.'].map((p) => p.padEnd(900, ' x')).join('\n\n')
    const calls: string[] = []
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      calls.push(String((params.params as { text: string }).text).slice(0, 5))
      throw new Error('Speech computer is offline.')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(speakOnRemoteComputer(NODE, text, options(), { retryDelays: [0] })).rejects.toThrow('offline')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toEqual(['First', 'First'])
  })

  it('skips a failing first part, without ending, once an earlier call of the reading has played', async () => {
    const text = ['First paragraph.', 'Second paragraph.'].map((p) => p.padEnd(900, ' x')).join('\n\n')
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'speech.remote.call') return { ok: true }
      if (String((params.params as { text: string }).text).startsWith('First')) throw new Error('Speech computer is offline.')
      for (const data of partsFor([2_000], 30 * 1024)) progress?.({ requestId: String(params.requestId), node: NODE, data })
      return { ok: true, clips: 1 }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(speakOnRemoteComputer(NODE, text, options(), { retryDelays: [0], alreadyPlaying: true })).resolves.toBeUndefined()
    expect(played).toEqual([2_000])
  })

  it('does not start when no clip can be played', async () => {
    serve(partsFor([1_000, 1_000], 30 * 1024), 2)
    const audio = (globalThis as unknown as { Audio: { prototype: { play: () => Promise<void> } } }).Audio.prototype
    vi.spyOn(audio, 'play').mockRejectedValue(new Error('play() was blocked'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(speakOnRemoteComputer(NODE, 'One. Two.', options())).rejects.toThrow('blocked')
  })

  it('does not start, after a few tries, when the first part cannot be read', async () => {
    let tries = 0
    request.mockImplementation(async () => {
      tries += 1
      throw new Error('Speech computer is offline.')
    })
    const opts = options()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(speakOnRemoteComputer(NODE, 'One. Two.', opts, { retryDelays: [0, 0, 0] })).rejects.toThrow('offline')
    expect(tries).toBe(4)
    expect(played).toEqual([])
    expect(opts.onPlaying).not.toHaveBeenCalled()
  })

  it('does not try again when the other computer has no voice chosen', async () => {
    let tries = 0
    request.mockImplementation(async () => {
      tries += 1
      return { ok: false, code: 'no_model', error: 'Choose a voice first.' }
    })
    await expect(speakOnRemoteComputer(NODE, 'One.', options(), { retryDelays: [0, 0, 0] })).rejects.toThrow('Choose a voice first.')
    expect(tries).toBe(1)
  })

  it('cuts a reply into paragraph parts and keeps a code block whole', () => {
    const short = 'word '.repeat(100).trim()
    const long = 'word '.repeat(240).trim()
    // Larger than one part, with a blank line inside: still read as one part.
    const code = `\`\`\`\n${'c '.repeat(400)}\n\n${'d '.repeat(400)}\n\`\`\``
    const markdown = [short, short, long, code, long].join('\n\n')
    const parts = splitRemoteSpeechParts(markdown, 1500)
    expect(parts).toEqual([`${short}\n\n${short}`, long, code, long])
    expect(parts.join('\n\n')).toBe(markdown)
  })

  it('ends without an error when stopped', async () => {
    const controller = new AbortController()
    request.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      for (const data of partsFor([60_000], 30 * 1024)) progress?.({ requestId: String(params.requestId), node: NODE, data })
      controller.abort()
      return { ok: true, clips: 3 }
    })
    await expect(speakOnRemoteComputer(NODE, 'One. Two. Three.', options(controller.signal))).resolves.toBeUndefined()
  })
})
