import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { loadDictationSelection } from '../src/renderer/dictation/selection'
import { profilePreferenceKey } from '../src/renderer/lib/profilePreferences'
import { loadReadAloudSelection } from '../src/renderer/readAloud/selection'
import { parseSpeechPreferences, voiceFor } from '../src/renderer/speech/speechPreferences'
import type { LlmProviderOption } from '../src/shared/settings'
import { onlineVoiceAbility } from '../src/shared/voiceModels'

/**
 * Which online voice models Mousse offers, what each can do, what it sends for one, and that a choice saved earlier
 * still stands. Inputs that change the outcome: the provider, the model's family, a model the user added by id (it has
 * only an id and a label), a voice the model does not have, and a saved choice whose provider is signed out.
 */

let dir: string
let service: ProviderAuthService
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mousse-voice-models-'))
  service = new ProviderAuthService(join(dir, 'auth.json'))
})
afterEach(() => {
  service.stop()
  rmSync(dir, { recursive: true, force: true })
})

const listed = (kind: 'listen' | 'speak', providers: LlmProviderOption[]): string[] =>
  service.voiceModels(providers).filter((model) => model.can[kind]).map((model) => `${model.providerLabel} · ${model.label} (${model.providerId}:${model.modelId})`)
const voicesOf = (providerId: string, modelId: string): string[] => onlineVoiceAbility(providerId, modelId).speak!.voices.map((voice) => voice.id)

const provider = (id: string, label: string, models: string[]): LlmProviderOption =>
  ({ id, label, models: models.map((model) => ({ id: model, label: model.toUpperCase() })) }) as LlmProviderOption

const CATALOG = [
  provider('groq', 'Groq', [
    'llama-3.3-70b-versatile', 'whisper-large-v3', 'whisper-large-v3-turbo', 'distil-whisper-large-v3-en',
    'playai-tts', 'playai-tts-arabic', 'canopylabs/orpheus-v1-english', 'canopylabs/orpheus-arabic-saudi', 'another-tts'
  ]),
  provider('openai', 'OpenAI', [
    'gpt-5', 'whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe-diarize',
    'tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-12-15', 'gpt-realtime'
  ]),
  provider('openrouter', 'OpenRouter', ['openai/whisper-1', 'openai/gpt-4o-mini-tts', 'canopylabs/orpheus-v1-english']),
  provider('local-box', 'My server', ['whisper-1', 'tts-1', 'kokoro-tts'])
]

const NINE = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']

describe('online voice models on offer', () => {
  it('lists the models that listen and the models that speak, in the providers\' order, from OpenAI and Groq only', () => {
    expect(listed('listen', CATALOG)).toEqual([
      'Groq · WHISPER-LARGE-V3 (groq:whisper-large-v3)',
      'Groq · WHISPER-LARGE-V3-TURBO (groq:whisper-large-v3-turbo)',
      'Groq · DISTIL-WHISPER-LARGE-V3-EN (groq:distil-whisper-large-v3-en)',
      'OpenAI · WHISPER-1 (openai:whisper-1)',
      'OpenAI · GPT-4O-TRANSCRIBE (openai:gpt-4o-transcribe)',
      'OpenAI · GPT-4O-MINI-TRANSCRIBE (openai:gpt-4o-mini-transcribe)'
    ])
    expect(listed('speak', CATALOG)).toEqual([
      'Groq · PLAYAI-TTS (groq:playai-tts)',
      'Groq · PLAYAI-TTS-ARABIC (groq:playai-tts-arabic)',
      'Groq · CANOPYLABS/ORPHEUS-V1-ENGLISH (groq:canopylabs/orpheus-v1-english)',
      'Groq · CANOPYLABS/ORPHEUS-ARABIC-SAUDI (groq:canopylabs/orpheus-arabic-saudi)',
      'OpenAI · TTS-1 (openai:tts-1)',
      'OpenAI · TTS-1-HD (openai:tts-1-hd)',
      'OpenAI · GPT-4O-MINI-TTS (openai:gpt-4o-mini-tts)',
      'OpenAI · GPT-4O-MINI-TTS-2025-12-15 (openai:gpt-4o-mini-tts-2025-12-15)'
    ])
  })

  it.each([
    ['openai', 'tts-1', NINE, 4096],
    ['openai', 'tts-1-hd', NINE, 4096],
    ['openai', 'gpt-4o-mini-tts-2025-12-15', [...NINE, 'ballad', 'verse', 'marin', 'cedar'], 4096],
    ['groq', 'playai-tts-arabic', ['Ahmad-PlayAI', 'Amira-PlayAI', 'Khalid-PlayAI', 'Nasser-PlayAI'], 4096],
    ['groq', 'canopylabs/orpheus-v1-english', ['troy', 'autumn', 'diana', 'hannah', 'austin', 'daniel'], 200],
    ['groq', 'canopylabs/orpheus-arabic-saudi', ['troy'], 200]
  ])('%s %s has its own voices and longest text', (providerId, modelId, voices, maxChars) => {
    expect(voicesOf(providerId, modelId)).toEqual(voices)
    expect(onlineVoiceAbility(providerId, modelId).speak!.maxChars).toBe(maxChars)
  })

  it('gives Groq\'s PlayAI model its nineteen voices, the first one by default', () => {
    expect(voicesOf('groq', 'playai-tts')).toHaveLength(19)
    expect(voicesOf('groq', 'playai-tts')[0]).toBe('Fritz-PlayAI')
  })
})

describe('what is sent to the provider', () => {
  let sent: Array<{ url: string; authorization: string; body: unknown }>
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), authorization: (init!.headers as Record<string, string>).Authorization, body: init!.body })
    return String(url).endsWith('/audio/speech') ? new Response(new Uint8Array([1, 2])) : new Response(JSON.stringify({ text: ' Hello. ' }))
  }) as typeof fetch

  beforeEach(async () => {
    sent = []
    await service.setApiKey('openai', 'sk-openai-test')
    await service.setApiKey('groq', 'gsk-groq-test')
  })

  it.each([
    ['openai', 'tts-1', undefined, 'alloy', 'mp3', 'audio/mpeg'],
    ['openai', 'tts-1', 'nova', 'nova', 'mp3', 'audio/mpeg'],
    // A voice only the newer model has: the older one falls back to its default instead of failing.
    ['openai', 'tts-1', 'marin', 'alloy', 'mp3', 'audio/mpeg'],
    ['openai', 'gpt-4o-mini-tts', 'marin', 'marin', 'mp3', 'audio/mpeg'],
    ['groq', 'playai-tts', undefined, 'Fritz-PlayAI', 'mp3', 'audio/mpeg'],
    ['groq', 'canopylabs/orpheus-v1-english', 'diana', 'diana', 'wav', 'audio/wav']
  ])('speaks with %s %s, voice %s', async (providerId, modelId, voice, sentVoice, format, mimeType) => {
    const result = await service.synthesizeSpeech({ providerId, modelId, text: 'Hi', ...(voice ? { voice } : {}) }, fetchImpl)
    expect(result).toEqual({ audio: new Uint8Array([1, 2]), mimeType })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe(providerId === 'openai' ? 'https://api.openai.com/v1/audio/speech' : 'https://api.groq.com/openai/v1/audio/speech')
    expect(sent[0]!.authorization).toBe(providerId === 'openai' ? 'Bearer sk-openai-test' : 'Bearer gsk-groq-test')
    expect(JSON.parse(String(sent[0]!.body))).toEqual({ model: modelId, input: 'Hi', voice: sentVoice, response_format: format })
  })

  it.each([
    ['openai', 'gpt-4o-transcribe', 'audio/webm;codecs=opus', 'recording.webm'],
    ['groq', 'whisper-large-v3', 'audio/wav', 'recording.wav']
  ])('listens with %s %s', async (providerId, modelId, mimeType, filename) => {
    expect(await service.transcribeAudio({ providerId, modelId, audio: new Uint8Array([1, 2, 3]), mimeType }, fetchImpl)).toEqual({ text: 'Hello.' })
    expect(sent[0]!.url).toBe(providerId === 'openai' ? 'https://api.openai.com/v1/audio/transcriptions' : 'https://api.groq.com/openai/v1/audio/transcriptions')
    const form = sent[0]!.body as FormData
    expect([...form.keys()].sort()).toEqual(['file', 'model', 'response_format'])
    expect([form.get('model'), form.get('response_format'), (form.get('file') as File).name]).toEqual([modelId, 'json', filename])
  })

  it.each([
    ['openrouter', 'openai/gpt-4o-mini-tts', 'openai/whisper-1'],
    ['openai', 'gpt-5', 'gpt-4o-transcribe-diarize'],
    ['groq', 'another-tts', 'llama-3.3-70b-versatile']
  ])('sends nothing for %s models it does not offer', async (providerId, speaks, listens) => {
    await service.setApiKey('openrouter', 'sk-or-test')
    await expect(service.synthesizeSpeech({ providerId, modelId: speaks, text: 'Hi' }, fetchImpl)).rejects.toThrow(/no supported text-to-speech voice/)
    await expect(service.transcribeAudio({ providerId, modelId: listens, audio: new Uint8Array([1]), mimeType: 'audio/webm' }, fetchImpl)).rejects.toThrow(/no supported speech-to-text model/)
    expect(sent).toEqual([])
  })

  const speak = (fetch: typeof fetchImpl) => service.synthesizeSpeech({ providerId: 'openai', modelId: 'tts-1', text: 'Hi' }, fetch)
  const listen = (fetch: typeof fetchImpl) => service.transcribeAudio({ providerId: 'openai', modelId: 'whisper-1', audio: new Uint8Array([1]), mimeType: 'audio/webm' }, fetch)

  it.each([['speaking', speak], ['listening', listen]])('says who refused and why when %s fails, briefly and without the key', async (_what, run) => {
    const refusal = JSON.stringify({ error: { message: 'bad '.repeat(200) } })
    const { message } = await run((async () => new Response(refusal, { status: 401 })) as typeof fetch).then(() => new Error('it worked'), (cause: Error) => cause)
    expect(message).toMatch(/^OpenAI .* failed \(HTTP 401\): .*bad bad/)
    expect(message).not.toContain('sk-openai-test')
    expect(message.length).toBeLessThan(320)
  })

  it('does not take an empty answer for words or sound', async () => {
    await expect(speak((async () => new Response(new Uint8Array())) as typeof fetch)).rejects.toThrow('OpenAI returned no audio')
    await expect(listen((async () => new Response('{}')) as typeof fetch)).rejects.toThrow('OpenAI returned no transcript')
  })

  it.each([['speaking', speak], ['listening', listen]])('sends nothing when the provider is signed out (%s)', async (_what, run) => {
    vi.stubEnv('OPENAI_API_KEY', undefined)
    await service.logout('openai')
    await expect(run(fetchImpl)).rejects.toThrow(/not signed in/)
    expect(sent).toEqual([])
    vi.unstubAllEnvs()
  })
})

describe('a choice saved earlier', () => {
  const PROFILE = 'profile-a'
  let saved: Map<string, string>
  beforeEach(() => {
    saved = new Map()
    vi.stubGlobal('localStorage', { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value), removeItem: (key: string) => void saved.delete(key) })
  })
  afterEach(() => vi.unstubAllGlobals())
  const store = (name: string, value: unknown): void => void saved.set(profilePreferenceKey(PROFILE, name), JSON.stringify(value))

  // No provider list is read here, so this is also what a signed-out provider's choice looks like.
  it.each([
    { source: 'local', modelId: 'parakeet-unified-en-0.6b', label: 'Parakeet Unified English' },
    { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' },
    { source: 'provider', providerId: 'groq', modelId: 'whisper-large-v3-turbo', label: 'Groq · Whisper Large V3 Turbo' }
  ])('keeps the dictation model $modelId', (choice) => {
    store('dictationModel', choice)
    expect(loadDictationSelection(PROFILE)).toEqual(choice)
  })

  it.each([
    [{ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' }, { 'local:kokoro-82m': 'bm_george' }, 'bm_george'],
    [{ source: 'provider', providerId: 'openai', modelId: 'gpt-4o-mini-tts', label: 'OpenAI · GPT-4o mini TTS' }, { 'provider:openai:gpt-4o-mini-tts': 'cedar' }, 'cedar'],
    [{ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' }, {}, 'alloy'],
    [{ source: 'provider', providerId: 'groq', modelId: 'playai-tts', label: 'Groq · PlayAI' }, { 'provider:groq:playai-tts': 'Celeste-PlayAI' }, 'Celeste-PlayAI'],
    // A voice the model no longer has gives way to the model's default.
    [{ source: 'provider', providerId: 'groq', modelId: 'canopylabs/orpheus-v1-english', label: 'Groq · Orpheus' }, { 'provider:groq:canopylabs/orpheus-v1-english': 'gone' }, 'troy']
  ])('keeps the read aloud model and voice (%#)', (choice, voices, voice) => {
    store('readAloudModel', choice)
    const selection = loadReadAloudSelection(PROFILE)
    expect(selection).toEqual(choice)
    expect(voiceFor(parseSpeechPreferences({ voices }), selection!)).toBe(voice)
  })

  it.each([
    ['a model of a provider without voice models', { source: 'provider', providerId: 'anthropic', modelId: 'whisper-1', label: 'Whisper' }],
    ['a model without its provider', { source: 'provider', modelId: 'whisper-1' }],
    ['a local model that is gone', { source: 'local', modelId: 'moonshine-huge', label: 'Moonshine Huge' }],
    ['something else', 'whisper-1']
  ])('drops %s, so the person is asked to choose', (_what, choice) => {
    store('dictationModel', choice)
    store('readAloudModel', choice)
    expect(loadDictationSelection(PROFILE)).toBeNull()
    expect(loadReadAloudSelection(PROFILE)).toBeNull()
  })
})
