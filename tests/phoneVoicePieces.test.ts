import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'

/** What reached the speech model: how many seconds, and whether the phone was still recording. */
const engine = vi.hoisted(() => ({ heard: [] as Array<{ seconds: number; early: boolean; samples: Float32Array }>, recording: false, answer: (_piece: number): Promise<string> => Promise.resolve('') }))
const hear = vi.hoisted(() => (samples: Float32Array) => {
  engine.heard.push({ seconds: samples.length / 16_000, early: engine.recording, samples })
  return engine.answer(engine.heard.length)
})
vi.mock('../src/renderer/dictation/localEngine', () => ({
  // Loading: no passes over a piece still being spoken, so each call here is a finished piece.
  localEngineState: () => 'loading',
  warmLocalEngine: () => undefined,
  transcribeLocalSamples: (_model: string, samples: Float32Array) => hear(samples)
}))
vi.mock('../src/renderer/dictation/providerEngine', () => ({ transcribeWithProvider: async (_provider: string, _model: string, wav: Blob) => hear(new Float32Array((wav.size - 44) / 2)) }))
vi.mock('../src/renderer/dictation/transcribe', () => ({ postProcessDictation: (text: string) => text, postProcessWords: (words: unknown) => words }))
vi.stubGlobal('MediaStream', class {})
const { runPhoneSpeechJob } = await import('../src/renderer/speechRelay/phoneSpeechJobs')
const { listenDictation } = await import('../src/renderer/speechRelay/listenDictation')
const { pcmOfSamples, bytesToBase64 } = await import('../src/renderer/speechRelay/audioEncoding')
const { DEFAULT_SPEECH_PREFERENCES } = await import('../src/renderer/speech/speechPreferences')

const RATE = 16_000
const COHERE: DictationSelection = { source: 'local', modelId: 'cohere-transcribe-2-nano', label: 'Cohere' }
const PARAKEET: DictationSelection = { source: 'local', modelId: 'parakeet-unified-en-0.6b', label: 'Parakeet' }
const ONLINE: DictationSelection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }

/** 6 s of a tone, a pause of half a second, 3 s of a tone: only a 5 s minimum may cut it at the pause. */
const sound = new Float32Array(9.5 * RATE)
for (let at = 0; at < sound.length; at++) sound[at] = at < 6 * RATE || at >= 6.5 * RATE ? 0.3 * Math.sin(at * 0.2) : 0
const settle = () => new Promise<void>((done) => setTimeout(done))

/** The phone's recording as the service hands it over, a quarter of a second at a time. */
async function record(selection: DictationSelection, params: Record<string, unknown>, { signal = new AbortController().signal, at = (_second: number): void => undefined } = {}) {
  engine.heard.length = 0
  engine.recording = true
  const step = RATE / 4
  const deps = {
    profileId: () => 'profile-a',
    preferences: () => ({ ...DEFAULT_SPEECH_PREFERENCES }),
    dictationSelection: () => selection,
    localModels: async () => [{ modelId: selection.source === 'local' ? selection.modelId : '', state: { status: 'downloaded' } }],
    onlineModels: async () => [],
    listen: listenDictation
  } as unknown as Parameters<typeof runPhoneSpeechJob>[1]
  const audio = async (from: number) => {
    await settle()
    at(from / 4)
    if (from * step < sound.length) return { pieces: [bytesToBase64(pcmOfSamples(sound.slice(from * step, (from + 1) * step)))], end: false }
    engine.recording = false
    return { pieces: [], end: true }
  }
  const job = { id: 'sj_test_job_1', op: 'listen', kind: 'dictation', params: { mimeType: 'audio/pcm;rate=16000', ...params } } as Parameters<typeof runPhoneSpeechJob>[0]
  const answer = await runPhoneSpeechJob(job, deps, { signal, progress: async () => true, audio })
  await settle()
  return { answer, early: engine.heard.filter((piece) => piece.early).map((piece) => piece.seconds), all: engine.heard.map((piece) => piece.seconds) }
}

beforeEach(() => {
  engine.answer = async (piece) => ['', 'The first half', 'and the rest.'][piece]!
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
})

describe('a recording from a phone reaches the speech model in pieces', () => {
  it('voice chat with Cohere: the first piece while the phone still records, and every sample once and in order', async () => {
    const { answer, early, all } = await record(COHERE, { voice: true })
    expect(early).toEqual([expect.closeTo(6.2, 1)])
    expect(all).toHaveLength(2)
    expect(answer).toEqual({ ok: true, text: 'The first half and the rest.' })
    const whole = Float32Array.from(engine.heard.flatMap((piece) => [...piece.samples]))
    expect(whole.length).toBe(sound.length)
    expect(whole.findIndex((sample, at) => Math.abs(sample - sound[at]!) > 0.001)).toBe(-1)
  })

  it.each<[what: string, selection: DictationSelection, params: Record<string, unknown>]>([
    ['dictation with Cohere, or a phone that does not say what it records', COHERE, {}],
    ['voice chat with Parakeet', PARAKEET, { voice: true }],
    ['voice chat with an online model', ONLINE, { voice: true }]
  ])('%s: all of it in one piece, after the end', async (_what, selection, params) => {
    const { early, all } = await record(selection, params)
    expect(early).toEqual([])
    expect(all).toEqual([9.5])
  })

  it('voice chat passed on to another computer goes there without the mark, and nothing is heard here', async () => {
    engine.heard.length = 0
    const listen = vi.fn((_node: string, _about: unknown) => ({ add: () => undefined, finish: async () => 'heard there', cancel: () => undefined }))
    const deps = { profileId: () => 'profile-a', preferences: () => ({ ...DEFAULT_SPEECH_PREFERENCES, dictationNode: 'nod_mac' }), dictationSelection: () => COHERE, listen: listenDictation, route: { listen, name: () => 'Studio Mac' } } as unknown as Parameters<typeof runPhoneSpeechJob>[1]
    const job = { id: 'sj_test_job_1', op: 'listen', kind: 'dictation', params: { mimeType: 'audio/webm', voice: true }, from: { node: 'nod_phone', owner: true } } as unknown as Parameters<typeof runPhoneSpeechJob>[0]
    expect(await runPhoneSpeechJob(job, deps, { signal: new AbortController().signal, progress: async () => true, audio: async () => ({ pieces: [], end: true }) })).toEqual({ ok: true, text: 'heard there' })
    expect(listen.mock.calls[0]!.slice(0, 2)).toEqual(['nod_mac', { mimeType: 'audio/webm' }])
    expect(engine.heard).toEqual([])
  })

  it('dictation right after voice chat, with the same model, is not cut earlier', async () => {
    expect((await record(COHERE, { voice: true })).early).toHaveLength(1)
    expect((await record(COHERE, {})).early).toEqual([])
  })

  it('a recording ended by lost access after its first piece gives no text, and the rest is never heard', async () => {
    const access = new AbortController()
    const { answer, all } = await record(COHERE, { voice: true }, { signal: access.signal, at: (second) => { if (second === 8) access.abort() } })
    expect(answer).toEqual({ ok: false, code: 'failed', error: 'The request was cancelled.' })
    expect(all).toHaveLength(1)
  })

  it('an early piece that fails fails the turn, instead of leaving its words out', async () => {
    engine.answer = async (piece) => { if (piece === 1) throw new Error('The local speech engine was stopped'); return 'and the rest.' }
    const { answer, all } = await record(COHERE, { voice: true })
    expect(all).toHaveLength(2)
    expect(answer).toMatchObject({ ok: false, code: 'failed', error: expect.stringContaining('The local speech engine was stopped') })
  })
})
