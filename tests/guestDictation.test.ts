/**
 * Whose names a recording from another device is written with: the owner's own Speech list for their devices, never for
 * anybody else's or an unknown one. Looked at in both places it is used: what the model is told, and the text and the words
 * on the way. Made-up names.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import type { DictationSelection } from '../src/shared/dictation'
import type { SpeechJobInput } from '../src/shared/speechRelay'

const told = vi.hoisted(() => [] as unknown[])
vi.mock('../src/renderer/dictation/listen', () => ({ prepareToListen: vi.fn() }))
vi.mock('../src/renderer/dictation/localEngine', () => ({
  localEngineState: () => 'ready',
  holdForRecording: () => () => undefined, onlyForBegunRecordings: () => false,
  transcribeLocalSamples: async (_model: string, _samples: Float32Array, names: boolean) => (told.push(names), 'ask zorblat, um, about it')
}))
vi.mock('../src/renderer/speech/speechPreferences', () => ({
  currentSpeechPreferences: () => ({ vocabulary: [{ term: 'Xorblatt', soundsLike: ['zorblat'] }], remoteModels: {} }),
  dictationPostProcessOptions: (preferences: { vocabulary: unknown }) => ({ vocabulary: preferences.vocabulary, stripFillers: true })
}))
vi.stubGlobal('MediaStream', class {})
const { listenDictation } = await import('../src/renderer/speechRelay/listenDictation')
const { runPhoneSpeechJob } = await import('../src/renderer/speechRelay/phoneSpeechJobs')
const { pcmOfSamples, bytesToBase64 } = await import('../src/renderer/speechRelay/audioEncoding')

const MODEL = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }
beforeEach(() => { told.length = 0 })

async function dictate(from: SpeechJobInput['from']) {
  const local: DictationSelection = { source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' }
  const sound = bytesToBase64(pcmOfSamples(new Float32Array(32_000).fill(0.4)))
  const words: unknown[] = []
  const deps = {
    profileId: () => 'a', dictationSelection: () => MODEL, localModels: async () => [],
    onlineModels: async () => [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper' }],
    preferences: () => ({ serveRemoteSpeech: true, dictationNode: null, gone: {}, remoteModels: {} }),
    listen: (_selection: unknown, ...rest: [string, never, boolean]) => listenDictation(local, ...rest)
  }
  const io = { signal: new AbortController().signal, progress: async (data: unknown) => (words.push(data), true), audio: async () => ({ pieces: [sound], end: true }) }
  const job = { id: 'sj_test_job_1', op: 'listen', kind: 'dictation', params: { mimeType: 'audio/pcm;rate=16000' }, from } as SpeechJobInput
  return { result: await runPhoneSpeechJob(job, deps as never, io as never), words }
}

it.each([
  ['the owner’s phone', { node: 'nod_mine', computer: false, owner: true }, 'ask Xorblatt, about it'],
  ['a guest’s phone', { node: 'nod_guest', computer: false }, 'ask zorblat, about it'],
  ['a guest’s computer', { node: 'nod_guest', computer: true }, 'ask zorblat, about it'],
  ['a caller nobody named', undefined, 'ask zorblat, about it']
] as const)('writes for %s', async (_who, from, text) => {
  const { result, words } = await dictate(from as SpeechJobInput['from'])
  expect(result).toEqual({ ok: true, text })
  const own = text.includes('Xorblatt')
  expect(told.length).toBeGreaterThan(0)
  expect(told.every((names) => names === own)).toBe(true)
  if (!own) expect(JSON.stringify(words)).not.toContain('Xorblatt')
})
