// @vitest-environment jsdom
/**
 * How much of a spoken reply was heard, from its markdown to the note for the agent: the real speaker, read-aloud store,
 * engines and players, over voices and speakers that are faked. The fakes keep what really came out of the speakers
 * (`said`), so each stop is placed by that and the note is checked against it.
 *
 * Inputs:
 * - whose voice: a local model, a provider, another computer (its reply whole, or stopped while still being sent)
 * - where it stops: nowhere, in the middle of a sentence, between two, before any sound, while held, at another speed
 * - what the reply holds: sentences, a list, code, a `chat-only` block, a table, an opening said in two pieces
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReadAloudRoute } from '../src/renderer/speech/speechRoute'
import type { SpeechRemoteProgressEvent } from '../src/shared/speechRelay'
import { disposeLocalEngine } from '../src/renderer/readAloud/localEngine'
import { useReadAloudStore } from '../src/renderer/readAloud/readAloudStore'
import { bytesToBase64 } from '../src/renderer/speechRelay/audioEncoding'
import { startStreamingSpeaker, type StreamingSpeaker } from '../src/renderer/voice/streamingSpeaker'
import { heardNote } from '../src/renderer/voice/unheard'
import { useAppStore } from '../src/renderer/stores/appStore'
import { withoutChatOnly } from '../src/shared/chatOnly'

const preferences = vi.hoisted(() => ({ speed: 1, readAloudNode: null as string | null, gone: {} }))
vi.mock('../src/renderer/speech/speechPreferences', () => ({ currentSpeechPreferences: () => preferences, voiceFor: () => undefined }))
vi.mock('../src/renderer/speech/audioLevels', () => ({ createLevelMeter: () => ({ analyser: { connect() {} }, levels: () => [] }) }))

/** A voice says one character in this many seconds at normal speed. */
const CHAR_SECONDS = 0.05
const RATE = 8_000
const STEP = 0.05

/** Every clip voiced, by its number, and how much of it came out of the speakers (0 to 1). */
let clips: Array<{ text: string; played: number }>
/** Runs the audio on by some seconds. */
let speakers: Set<(seconds: number) => void>
let latency: number

const clipOf = (text: string): number => clips.push({ text, played: 0 }) - 1
const said = (): string => clips.map(({ text, played }) => text.slice(0, Math.round(text.length * played))).filter(Boolean).join(' ')

class LocalVoice extends EventTarget {
  postMessage(message: { type: string; id: number; text: string; speed: number }): void {
    if (message.type !== 'speak') return
    const clip = clipOf(message.text)
    const samples = new Float32Array(Math.round((message.text.length * CHAR_SECONDS * RATE) / message.speed)).fill(0.3 + clip / 1000)
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'audio', id: message.id, samples, sampleRate: RATE } })))
  }
  terminate(): void {}
}

class Speakers {
  currentTime = 0
  outputLatency = latency
  destination = {}
  private running = false
  private readonly sources = new Set<{ startAt: number; duration: number; clip: number; node: { onended: (() => void) | null } }>()
  private readonly run = (seconds: number): void => {
    if (!this.running) return
    this.currentTime += seconds
    for (const source of [...this.sources]) {
      // What is on its way to the speakers is not out yet.
      const out = this.currentTime - this.outputLatency - source.startAt
      clips[source.clip]!.played = Math.min(1, Math.max(0, out / source.duration))
      if (out < source.duration) continue
      this.sources.delete(source)
      source.node.onended?.()
    }
  }
  constructor() { speakers.add(this.run) }
  resume = async (): Promise<void> => { this.running = true }
  suspend = async (): Promise<void> => { this.running = false }
  close = async (): Promise<void> => { speakers.delete(this.run) }
  createBuffer = (_channels: number, length: number, rate: number) => {
    const buffer = { duration: length / rate, clip: -1, copyToChannel: (samples: Float32Array) => { buffer.clip = Math.round((samples[samples.length >> 1]! - 0.3) * 1000) } }
    return buffer
  }
  createMediaElementSource = () => ({ connect() {}, disconnect() {} })
  createBufferSource = () => {
    const source = {
      buffer: null as unknown as { duration: number; clip: number },
      onended: null as (() => void) | null,
      connect() {},
      disconnect() {},
      stop: () => { for (const entry of this.sources) if (entry.node === source) this.sources.delete(entry) },
      start: (startAt: number) => { this.sources.add({ startAt, duration: source.buffer.duration, clip: source.buffer.clip, node: source }) }
    }
    return source
  }
}

/** A clip's audio, as long as its text; the length also tells which clip it is. */
const audioOf = (clip: number): Uint8Array => new Uint8Array(clips[clip]!.text.length * 100 + clip)
let lastBlob = 0

class FakeAudio {
  currentTime = 0
  playbackRate = 1
  preservesPitch = true
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  private readonly clip = lastBlob % 100
  readonly duration = clips[this.clip]!.text.length * CHAR_SECONDS
  private readonly run = (seconds: number): void => {
    this.currentTime = Math.min(this.duration, this.currentTime + seconds * this.playbackRate)
    clips[this.clip]!.played = this.currentTime / this.duration
    if (this.currentTime < this.duration) return
    speakers.delete(this.run)
    this.onended?.()
  }
  play = async (): Promise<void> => { speakers.add(this.run) }
  pause = (): void => { speakers.delete(this.run) }
  removeAttribute(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  load(): void {}
}

let progress: ((event: SpeechRemoteProgressEvent) => void) | undefined
/** Another computer stops sending after this many clips, and its answer never comes. */
let sendsOnly: number

/** Another computer voices each sentence as a clip of its own. */
async function otherComputer(method: string, params: { requestId: string; params: { text: string } }): Promise<unknown> {
  if (method !== 'speech.remote.call') return { ok: true }
  const sentences = params.params.text.match(/[^.!?]+[.!?]*\s*/g)!
  for (const [clip, sentence] of sentences.slice(0, sendsOnly).entries()) {
    const data = bytesToBase64(audioOf(clipOf(sentence.trim())))
    progress?.({ requestId: params.requestId, node: 'node_pc', data: { type: 'audio', clip, part: 0, last: true, mimeType: 'audio/wav', rate: 1, data } })
  }
  if (sentences.length > sendsOnly) return new Promise(() => {})
  return { ok: true, clips: sentences.length }
}

const VOICES = ['local', 'provider', 'remote'] as const
type Voice = (typeof VOICES)[number]

function useVoice(voice: Voice): void {
  preferences.readAloudNode = voice === 'remote' ? 'node_pc' : null
  const selection = (voice === 'provider'
    ? { source: 'provider', providerId: 'openai', modelId: 'gpt-4o-mini-tts' }
    : { source: 'local', modelId: LOCAL_MODEL }) as Extract<ReadAloudRoute, { modelId: string }>
  useReadAloudStore.setState({ selection, selectionProfileId: useAppStore.getState().profileId })
}
const LOCAL_MODEL = 'kitten-tts-nano'

const flush = async (): Promise<void> => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)) }

/** Runs the audio on until `until` holds, or for `seconds`. */
async function listen(until: () => boolean, seconds = 120): Promise<void> {
  await flush()
  for (let time = 0; time < seconds && !until(); time += STEP) {
    for (const run of [...speakers]) run(STEP)
    vi.advanceTimersByTime(STEP * 1000)
    await flush()
  }
}

let speaker: StreamingSpeaker
let over: boolean
let turn = 0
function write(markdown: string, finish = true): void {
  over = false
  speaker = startStreamingSpeaker(`voice:${++turn}`, 'thread')!
  void speaker.done.then(() => { over = true })
  for (let at = 0; at < markdown.length; at += 7) speaker.append(markdown.slice(at, at + 7))
  if (finish) speaker.finish()
}
/** Plays the reply until its last words out of the speakers are `words`, then stops it. */
async function stopAfter(words: string): Promise<void> {
  await listen(() => said().includes(words))
  expect(said()).toContain(words)
  expect(over).toBe(false)
  speaker.abort()
}
const note = () => heardNote([speaker.heard()])

beforeEach(() => {
  clips = []
  speakers = new Set()
  latency = 0
  sendsOnly = Infinity
  Object.assign(preferences, { speed: 1, readAloudNode: null })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('Worker', LocalVoice)
  vi.stubGlobal('AudioContext', Speakers)
  vi.stubGlobal('Audio', FakeAudio)
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { lastBlob = (blob as Blob).size; return 'blob:clip' })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  ;(window as unknown as { mousse: unknown }).mousse = {
    readAloud: { synthesizeWithProvider: async ({ text }: { text: string }) => ({ audio: audioOf(clipOf(text)), mimeType: 'audio/mpeg' }) },
    platformRequest: { request: otherComputer },
    speech: { onRemoteProgress: (listener: typeof progress) => { progress = listener; return () => { progress = undefined } } }
  }
})
afterEach(() => {
  speaker?.abort()
  disposeLocalEngine()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const FIRST = 'The build finished about ten minutes ago without a single warning.'
const SECOND = 'The upload took much longer because the network kept dropping out.'
const THIRD = 'You can install the new version whenever it suits you best.'
const REPLY = `${FIRST} ${SECOND} ${THIRD}`

describe.each(VOICES)('a reply read by a %s voice', (voice) => {
  beforeEach(() => useVoice(voice))

  it('heard to its end leaves nothing to tell', async () => {
    write(REPLY)
    await listen(() => over)
    expect(said()).toContain('suits you best.')
    expect(over).toBe(true)
    expect(note()).toEqual([])
  })

  it('stopped in the middle of its second sentence tells what was heard, cut and missed', async () => {
    write(REPLY)
    await stopAfter('because the')
    expect(note()).toEqual([{ heard: FIRST, cut: SECOND, missed: THIRD }])
  })

  it('stopped before any sound of it tells all of it as missed', async () => {
    write(REPLY)
    await flush()
    speaker.abort()
    expect(said()).toBe('')
    expect(note()).toEqual([{ missed: REPLY }])
  })

  it.each([0.5, 2])('is measured by what came out at %s times the speed', async (speed) => {
    preferences.speed = speed
    write(REPLY)
    await stopAfter('new version')
    expect(note()).toEqual([{ heard: SECOND, cut: THIRD }])
  })

  it('counts no more while it is held, and goes on counting after', async () => {
    write(REPLY)
    await listen(() => said().includes('ten minutes'))
    speaker.setPaused(true)
    const held = said()
    await listen(() => false, 20)
    expect(said()).toBe(held)
    speaker.setPaused(false)
    await stopAfter('because the')
    expect(note()).toEqual([{ heard: FIRST, cut: SECOND, missed: THIRD }])
  })

  it('names the items of a list as the chat shows them', async () => {
    write('Here are the three steps for tonight:\n\n1. Close every window in the house\n2. Water the plants on the balcony\n3. Feed the neighbour\'s old cat\n')
    await stopAfter('plants on')
    const [part] = note()
    expect(part!.heard).toContain('Close every window in the house')
    expect(part!.cut).toContain('Water the plants on the balcony')
    expect(part!.missed).toContain('Feed the neighbour\'s old cat')
    expect(JSON.stringify(part)).not.toMatch(/first|second|third/i)
  })
})

describe('what is shown and never voiced', () => {
  beforeEach(() => useVoice('local'))
  const AROUND = ['I wrote the message you asked for this morning.', 'Tell me if the tone is right before I send it.'] as const

  it.each([
    ['code', '```ts\nconst secret = 1\n```'],
    ['an email draft', '```chat-only\nDear Sam, secret plans follow.\n```'],
    ['a table', '| secret | b |\n|---|---|\n' + '| secret | 2 |\n'.repeat(9)]
  ])('%s is never told as heard or missed', async (_what, block) => {
    const reply = withoutChatOnly(`${AROUND[0]}\n\n${block}\n\n${AROUND[1]}`)
    write(reply)
    await listen(() => over)
    expect(note()).toEqual([])

    clips = []
    write(reply)
    await stopAfter('asked for')
    expect(note()).toEqual([{ cut: AROUND[0], missed: AROUND[1] }])
  })
})

describe('where a stop falls', () => {
  beforeEach(() => useVoice('local'))

  it('right at the end of a sentence hears it whole, and the next not at all', async () => {
    write(REPLY)
    await stopAfter('single warning.')
    expect(note()).toEqual([{ heard: FIRST, missed: `${SECOND} ${THIRD}` }])
  })

  it('leaves out what is still on its way to the speakers', async () => {
    latency = 2
    write(REPLY)
    // Two seconds of the second sentence are given to the speakers, and none of it is out.
    await stopAfter('single warning.')
    expect(note()).toEqual([{ heard: FIRST, missed: `${SECOND} ${THIRD}` }])
  })

  it('in the rest of an opening said before its sentence was written is one cut sentence', async () => {
    const opening = 'Well, after looking at all of the logs from last night I think the old cache was simply full, nothing more.'
    write(opening, false)
    await listen(() => said().length > 10)
    speaker.append(` ${SECOND} ${THIRD}`)
    speaker.finish()
    await stopAfter('old cache')
    expect(clips.length).toBeGreaterThan(1)
    expect(note()).toEqual([{ cut: opening, missed: `${SECOND} ${THIRD}` }])
  })

  it('while another computer is still sending claims only what is certain', async () => {
    useVoice('remote')
    sendsOnly = 1
    write(`${FIRST} ${SECOND} ${THIRD}`)
    await stopAfter('ten minutes')
    const [part, ...others] = note()
    expect(others).toEqual([])
    expect(part!.heard).toBeUndefined()
    expect(part!.missed).toContain(THIRD)
  })
})
