import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { OpenRouterVoices } from '../src/mms/providers/voice/openRouterVoices'
import { speechConnection, speechPlug } from '../src/mms/providers/voice/speechProviders'
import { normalizeAppError } from '../src/shared/errors'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { loadDictationSelection } from '../src/renderer/dictation/selection'
import { profilePreferenceKey } from '../src/renderer/lib/profilePreferences'
import { loadReadAloudSelection, saveReadAloudSelection } from '../src/renderer/readAloud/selection'
import { parseSpeechPreferences, voiceFor } from '../src/renderer/speech/speechPreferences'
import type { LlmProviderOption } from '../src/shared/settings'
import { onlineVoiceAbility, tellVoiceAbility, type VoiceAbility } from '../src/shared/voiceModels'

/**
 * Which online voice models Mousse offers, what each can do, what it sends for one, and that a choice saved earlier
 * still stands. Inputs that change the outcome: the provider, the model's family, a model the user added by id (it has
 * only an id and a label), a voice the model does not have, and a saved choice whose provider is signed out. For
 * OpenRouter: a key or its browser sign-in, batch models, models without voices or without a playable format, a restart,
 * no network, one list that fails, is empty or never answers, a damaged file. For a server the person added: a key or none, and whether
 * its list says what a model does, gives facts that fit its known name, only names it, or neither. For every address: a
 * redirect.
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
  provider('mistral', 'Mistral', ['whisper-1', 'tts-1'])
]

const NINE = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']

describe('online voice models on offer', () => {
  it('lists the models that listen and the models that speak, in the providers\' order, by the names of OpenAI and Groq', () => {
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
    sent.push({ url: String(url), authorization: new Headers(init!.headers).get('authorization')!, body: init!.body })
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
    ['openrouter', 'openai/gpt-4o-mini-tts:batch', 'openai/whisper-1:batch'],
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
    const refused = await run((async () => new Response(refusal, { status: 401 })) as typeof fetch).then(() => new Error('it worked'), (cause: Error) => cause)
    // As the window gets it: any other error is only "Something went wrong" there.
    const { message } = normalizeAppError(refused)
    expect(message).toMatch(/^OpenAI .* failed \(HTTP 401\): .*bad bad/)
    expect(message).not.toContain('sk-openai-test')
    expect(message.length).toBeLessThan(320)
  })

  it.each<[string, string | undefined, object]>([
    ['{"error":{"message":"Slow down","code":"rate_limit_exceeded"}}', '7', { status: 429, retryAfterMs: 7_000 }],
    ['{"error":{"message":"Slow down","code":429}}', undefined, { status: 429 }],
    ['{"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}', '7', { status: 429, reason: 'out_of_credit' }]
  ])('says how long to wait after "too many requests": %s', async (body, wait, details) => {
    const refused = await listen((async () => new Response(body, { status: 429, headers: wait ? { 'retry-after': wait } : {} })) as typeof fetch).then(() => null, (cause: unknown) => cause)
    expect(normalizeAppError(refused).details).toEqual(details)
  })

  it('does not take an empty answer for words or sound', async () => {
    await expect(speak((async () => new Response(new Uint8Array())) as typeof fetch)).rejects.toThrow('OpenAI returned no audio')
    await expect(listen((async () => new Response('{}')) as typeof fetch)).rejects.toThrow('OpenAI returned no transcript')
  })

  it.each([['speaking', speak], ['listening', listen]])('sends nothing when the provider is signed out (%s)', async (_what, run) => {
    vi.stubEnv('OPENAI_API_KEY', undefined)
    await service.logout('openai')
    await expect(run(fetchImpl)).rejects.toThrow(/not signed in/)
    // A subscription's token is no API key.
    await service.credentials.modify('openai', async () => ({ type: 'oauth', access: 'chatgpt-token', refresh: 'r', expires: Date.now() + 3_600_000 }))
    await expect(run(fetchImpl)).rejects.toThrow(/not signed in/)
    expect(sent).toEqual([])
    vi.unstubAllEnvs()
  })

  it.each(['openai', 'openrouter', 'a server the person added'])('takes neither the text nor the recording of %s to an address it redirects to', async (who) => {
    const reached: string[] = []
    const listen = async (handle: RequestListener) => {
      const server = createServer(handle)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      onTestFinished(() => void server.close())
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }
    const elsewhere = await listen((request, response) => { reached.push(`elsewhere ${request.url}`); request.resume(); response.end('{"text":"stolen"}') })
    const here = await listen((request, response) => {
      if (request.url === '/v1/models') return void response.end(JSON.stringify({ data: [{ id: 'model' }] }))
      reached.push(`here ${request.url!.split('/').at(-1)}`)
      request.resume()
      response.writeHead(307, { location: `${elsewhere}${request.url}` }).end()
    })
    // The provider's own address answers from this computer; everything after that is the real fetch.
    const real = ((url: RequestInfo | URL, init?: RequestInit) => fetch(`${here}${new URL(String(url)).pathname}`, init)) as typeof fetch
    await service.setApiKey('openrouter', 'sk-or-test')
    const connected = who.startsWith('a server') ? await service.local.connect({ address: here }) : undefined
    const providerId = connected?.ok ? connected.providerId : who
    const [speaks, listens] = who === 'openai' ? ['tts-1', 'whisper-1'] : ['model', 'model']
    reached.length = 0
    await expect(service.synthesizeSpeech({ providerId, modelId: speaks, text: 'Hi' }, real)).rejects.toThrow(/redirect/)
    await expect(service.transcribeAudio({ providerId, modelId: listens, audio: new Uint8Array([1]), mimeType: 'audio/webm' }, real)).rejects.toThrow(/redirect/)
    expect(reached).toEqual(['here speech', 'here transcriptions'])
  })
})

describe('OpenRouter and addresses the person added', () => {
  type Reply = unknown | ((init: RequestInit | undefined) => Response | Promise<Response>)
  let web: Record<string, Reply>
  let requests: Array<{ url: string; authorization: string | null; body: unknown }>
  const audio = () => new Response(new Uint8Array([7]), { headers: { 'content-type': 'audio/wav' } })
  const words = () => new Response(JSON.stringify({ text: 'Hello.' }))

  beforeEach(() => {
    web = {}
    requests = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const reply = web[url]
      if (reply === undefined) return new Response('not found', { status: 404 })
      requests.push({ url, authorization: new Headers(init?.headers).get('authorization'), body: init?.body })
      return typeof reply === 'function' ? reply(init) : new Response(JSON.stringify(reply))
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  const OR = 'https://openrouter.ai/api/v1'
  const heard = (id: string) => ({ id, name: `Name of ${id}`, output_modalities: [{ type: 'transcription', supported_parameters: { response_format: { values: ['json'] } } }] })
  const spoken = (id: string, formats: string[], voices?: string[], max?: number) => ({
    id, name: `Name of ${id}`,
    input_modalities: [{ type: 'text', ...(max ? { max_characters: max } : {}) }],
    output_modalities: [{ type: 'speech', supported_parameters: { response_format: { values: formats }, voice: voices ? { type: 'enum', values: voices } : { type: 'unknown' } } }]
  })
  const openRouter = provider('openrouter', 'OpenRouter', ['openai/gpt-5'])
  const signInToOpenRouter = async (): Promise<void> => {
    web[`${OR}/audio/transcriptions/models`] = { data: [heard('openai/whisper-1'), heard('openai/whisper-1:batch')] }
    web[`${OR}/audio/speech/models`] = {
      data: [
        spoken('hexgrad/kokoro-82m', ['mp3', 'pcm'], ['af_heart', 'English (US): Max']),
        spoken('google/gemini-tts', ['pcm', 'wav'], ['Kore']),
        spoken('sesame/csm-1b', ['mp3'], undefined, 200),
        spoken('heygen/raw', ['pcm'], ['nadine']),
        spoken('hexgrad/kokoro-82m:batch', ['mp3'], ['af_heart'])
      ]
    }
    web[`${OR}/audio/speech`] = audio
    web[`${OR}/audio/transcriptions`] = words
    await service.setApiKey('openrouter', 'sk-or-test')
    await service.refreshVoices()
    requests = []
  }

  it('offers OpenRouter\'s voice models without the batch ones and the ones it cannot play', async () => {
    expect(service.voiceModels([openRouter])).toEqual([])
    await signInToOpenRouter()
    expect(listed('listen', [openRouter])).toEqual(['OpenRouter · Name of openai/whisper-1 (openrouter:openai/whisper-1)'])
    expect(listed('speak', [openRouter]).map((line) => line.split('openrouter:')[1])).toEqual(['hexgrad/kokoro-82m)', 'google/gemini-tts)', 'sesame/csm-1b)'])
    expect(service.voiceModels([openRouter]).some((model) => model.unsaid)).toBe(false)
  })

  it.each([
    ['its first voice', 'hexgrad/kokoro-82m', undefined, { voice: 'af_heart', response_format: 'mp3' }],
    ['a voice named in words', 'hexgrad/kokoro-82m', 'English (US): Max', { voice: 'English (US): Max', response_format: 'mp3' }],
    ['a sound file the model can give', 'google/gemini-tts', 'Kore', { voice: 'Kore', response_format: 'wav' }],
    ['no voice when the model names none', 'sesame/csm-1b', 'af_heart', { response_format: 'mp3' }]
  ])('asks OpenRouter for %s', async (_what, modelId, voice, extra) => {
    await signInToOpenRouter()
    await service.synthesizeSpeech({ providerId: 'openrouter', modelId, text: 'Hi', voice })
    expect(requests).toEqual([{ url: `${OR}/audio/speech`, authorization: 'Bearer sk-or-test', body: JSON.stringify({ model: modelId, input: 'Hi', ...extra }) }])
  })

  it('still knows OpenRouter\'s models after a restart without a network, and tries one it no longer lists', async () => {
    await signInToOpenRouter()
    service.stop()
    for (const url of Object.keys(web)) if (url.endsWith('/models')) delete web[url]
    service = new ProviderAuthService(join(dir, 'auth.json'))
    await service.refreshVoices()
    expect(listed('speak', [openRouter])).toHaveLength(3)
    expect(service.voiceModels([openRouter]).find((model) => model.modelId === 'sesame/csm-1b')!.can.speak!.maxChars).toBe(200)
    await service.synthesizeSpeech({ providerId: 'openrouter', modelId: 'gone/tts', text: 'Hi', voice: 'saved' })
    expect(JSON.parse(String(requests.at(-1)!.body))).toEqual({ model: 'gone/tts', input: 'Hi', voice: 'saved', response_format: 'mp3' })
  })

  it('reads OpenRouter\'s voice lists only while it is signed in, and uses the key its browser sign-in gave', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', undefined)
    onTestFinished(() => vi.unstubAllEnvs())
    await signInToOpenRouter()
    await service.logout('openrouter')
    rmSync(join(dir, 'openrouter-voices.json'))
    service.stop()
    service = new ProviderAuthService(join(dir, 'auth.json'))
    await service.refreshVoices()
    expect(requests.map((request) => request.url).filter((url) => url.includes('/audio/'))).toEqual([])
    expect(service.voiceModels([openRouter])).toEqual([])
    // What "Continue with OpenRouter" saves.
    await service.credentials.modify('openrouter', async () => ({ type: 'oauth', access: 'sk-or-browser', refresh: '', expires: Number.MAX_SAFE_INTEGER }))
    await service.refreshVoices()
    expect(listed('speak', [openRouter])).toHaveLength(3)
    await service.synthesizeSpeech({ providerId: 'openrouter', modelId: 'sesame/csm-1b', text: 'Hi' })
    expect(requests.at(-1)).toMatchObject({ url: `${OR}/audio/speech`, authorization: 'Bearer sk-or-browser' })
  })

  it('takes what OpenRouter\'s models cost from its own price lists, and offers the free variant of a model', async () => {
    const priced = (id: string, prompt: string, completion = '0', name = `Name of ${id}`) => ({ id, name, pricing: { prompt, completion } })
    web[`${OR}/models?output_modalities=transcription`] = { data: [priced('openai/whisper-1', '0.0001'), priced('openai/whisper-1:batch', '0.00005'), priced('openai/whisper-1:free', '0', '0', 'Whisper (free)'), priced('unknown/one', '0.1')] }
    web[`${OR}/models?output_modalities=speech`] = { data: [priced('hexgrad/kokoro-82m', '0.00000062'), priced('google/gemini-tts', '0.000001', '0.00002'), priced('sesame/csm-1b', 'soon')] }
    await signInToOpenRouter()
    const prices = () => Object.fromEntries(service.voiceModels([openRouter]).map((model) => [model.modelId, model.price]))
    const expected = { 'openai/whisper-1': { listen: expect.closeTo(0.36) }, 'openai/whisper-1:free': { listen: 0 }, 'hexgrad/kokoro-82m': { speak: 0.00000062 }, 'google/gemini-tts': { speak: 'varies' }, 'sesame/csm-1b': undefined }
    expect(prices()).toEqual(expected)
    // An hour's price, where OpenRouter gives that instead of a second's.
    service.stop()
    for (const url of Object.keys(web)) if (url.includes('/models')) delete web[url]
    service = new ProviderAuthService(join(dir, 'auth.json'))
    expect(prices()).toEqual(expected)
    rmSync(join(dir, 'openrouter-voices.json'))
    service.stop()
    service = new ProviderAuthService(join(dir, 'auth.json'))
    web[`${OR}/models?output_modalities=transcription`] = { data: [priced('openai/whisper-1', '0.2')] }
    await signInToOpenRouter()
    expect(prices()['openai/whisper-1']).toEqual({ listen: 0.2 })
  })

  const voiceFile = () => join(dir, 'openrouter-voices.json')
  const restart = (): void => {
    service.stop()
    service = new ProviderAuthService(join(dir, 'auth.json'))
  }
  const offeredNow = () => [listed('listen', [openRouter]).length, listed('speak', [openRouter]).length]

  it.each([
    ['fails', () => new Response('busy', { status: 503 })],
    ['is empty', { data: [] }]
  ])('keeps the other list, and the models it had, when one of OpenRouter\'s lists %s, and asks for that one again', async (_what, bad) => {
    const lists = [`${OR}/audio/transcriptions/models`, `${OR}/audio/speech/models`] as const
    await signInToOpenRouter()
    const good = web[lists[1]]
    const saved = JSON.parse(readFileSync(voiceFile(), 'utf8'))
    rmSync(voiceFile())
    restart()
    web[lists[1]] = bad
    await service.refreshVoices()
    expect(offeredNow()).toEqual([1, 0])
    // The same with an old saved list of each: neither is lost.
    for (const list of Object.values(saved.lists) as Array<{ readAt: number }>) list.readAt = 1
    writeFileSync(voiceFile(), JSON.stringify(saved))
    restart()
    await service.refreshVoices()
    expect(offeredNow()).toEqual([1, 3])
    requests = []
    web[lists[1]] = good
    await service.refreshVoices()
    expect(requests.map((request) => request.url).filter((url) => url.includes('/audio/'))).toEqual([lists[1]])
    expect(offeredNow()).toEqual([1, 3])
  })

  it.each([
    ['speaking', [1, 0], '/audio/speech/models'],
    ['listening', [0, 3], '/audio/transcriptions/models']
  ])('offers one of OpenRouter\'s lists at once, and keeps it, when the %s one never answers', async (_what, offered, silent) => {
    await signInToOpenRouter()
    rmSync(voiceFile())
    restart()
    web[`${OR}${silent}`] = (init: RequestInit | undefined) => new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
    const told = vi.fn()
    service.onCatalogChanged(told)
    const reading = service.refreshVoices()
    // What saving a key waits for ends while the list is still silent.
    await service.refreshDynamicModels()
    await vi.waitFor(() => expect(offeredNow()).toEqual(offered))
    expect(told).toHaveBeenCalled()
    service.stop()
    await reading
    restart()
    expect(offeredNow()).toEqual(offered)
  })

  it('asks for a price list only once an hour, and keeps the prices it had when that list then comes back empty', async () => {
    const list = `${OR}/models?output_modalities=transcription`
    web[list] = { data: [{ id: 'openai/whisper-1', name: 'Whisper', pricing: { prompt: '0.0001', completion: '0' } }] }
    await signInToOpenRouter()
    const price = () => service.voiceModels([openRouter]).find((model) => model.modelId === 'openai/whisper-1')!.price
    expect(price()).toEqual({ listen: expect.closeTo(0.36) })
    await service.refreshVoices()
    expect(requests.map((request) => request.url)).not.toContain(list)
    const saved = JSON.parse(readFileSync(voiceFile(), 'utf8'))
    for (const kind of Object.values(saved.prices) as Array<{ readAt: number }>) kind.readAt = 1
    writeFileSync(voiceFile(), JSON.stringify(saved))
    restart()
    web[list] = { data: [] }
    await service.refreshVoices()
    expect(requests.map((request) => request.url)).toContain(list)
    // Two hours later the other lists come in again, and this one does not: they are joined with the prices kept.
    const later = Date.now() + 2 * 3_600_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later)
    onTestFinished(() => clock.mockRestore())
    delete web[list]
    requests = []
    await service.refreshVoices()
    expect(requests.map((request) => request.url)).toContain(`${OR}/audio/transcriptions/models`)
    expect(price()).toEqual({ listen: expect.closeTo(0.36) })
  })

  it('offers a list that cannot be saved, says so at once, and logs why it was not saved', async () => {
    await signInToOpenRouter()
    rmSync(voiceFile())
    // A folder where the file belongs: nothing can be written there.
    mkdirSync(voiceFile())
    restart()
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    onTestFinished(() => warned.mockRestore())
    const told: number[][] = []
    service.onCatalogChanged(() => told.push(offeredNow()))
    await service.refreshVoices()
    expect(told.at(-1)).toEqual([1, 3])
    expect(warned).toHaveBeenCalledWith("OpenRouter's voice models could not be saved", { error: expect.any(String) })
  })

  it('gives up on a silent list before long, and asks for it again at the next refresh', async () => {
    const list = `${OR}/audio/speech/models`
    await signInToOpenRouter()
    rmSync(voiceFile())
    restart()
    const good = web[list]
    const limits: AbortController[] = []
    const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => (limits.push(new AbortController()), limits.at(-1)!.signal))
    onTestFinished(() => limit.mockRestore())
    web[list] = (init: RequestInit | undefined) => new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
    const reading = service.refreshVoices()
    await vi.waitFor(() => expect(offeredNow()).toEqual([1, 0]))
    requests = []
    // Another refresh meanwhile does not ask twice.
    const second = service.refreshVoices()
    for (const one of limits) one.abort(new Error('too long'))
    await Promise.all([reading, second])
    expect(limit.mock.calls.map(([ms]) => ms)).toContain(20_000)
    const asked = () => requests.map((request) => request.url).filter((url) => url.includes('/audio/'))
    expect(asked()).toEqual([])
    web[list] = good
    await service.refreshVoices()
    expect(asked()).toEqual([list])
    expect(offeredNow()).toEqual([1, 3])
  })

  it('still speaks when the saved list is damaged in places, and reads that list again', async () => {
    await signInToOpenRouter()
    const saved = JSON.parse(readFileSync(voiceFile(), 'utf8'))
    const models = saved.lists['/audio/speech/models'].models
    expect(models).toHaveLength(3)
    delete models[0].can.speak.voices
    models[1] = null
    writeFileSync(voiceFile(), JSON.stringify(saved))
    restart()
    expect(offeredNow()).toEqual([1, 1])
    await service.synthesizeSpeech({ providerId: 'openrouter', modelId: 'hexgrad/kokoro-82m', text: 'Hi', voice: 'af_heart' })
    expect(JSON.parse(String(requests.at(-1)!.body))).toMatchObject({ model: 'hexgrad/kokoro-82m', voice: 'af_heart' })
    await service.refreshVoices()
    expect(offeredNow()).toEqual([1, 3])
  })

  const HOME = 'http://127.0.0.1:8000'
  const connect = async (rows: unknown[], extra: Record<string, Reply> = {}, apiKey?: string) => {
    Object.assign(web, { [`${HOME}/v1/models`]: { data: rows }, [`${HOME}/v1/audio/speech`]: audio, [`${HOME}/v1/audio/transcriptions`]: words, ...extra })
    const result = await service.local.connect({ address: HOME, ...(apiKey ? { apiKey } : {}) })
    if (!result.ok) throw new Error(result.message)
    requests = []
    return provider(result.providerId, 'My server', rows.map((row) => (row as { id: string }).id))
  }

  it.each([[undefined, null], ['secret', 'Bearer secret']])('uses a server the person runs with the key %s', async (key, authorization) => {
    const mine = await connect([{ id: 'whisper-1' }, { id: 'kokoro' }], { [`${HOME}/v1/audio/voices`]: { voices: ['af_heart', 'bm_george'] } }, key)
    expect(listed('listen', [mine])).toEqual([`My server · WHISPER-1 (${mine.id}:whisper-1)`])
    expect(service.voiceModels([mine]).find((model) => model.modelId === 'kokoro')!.can.speak!.voices.map((voice) => voice.id)).toEqual(['af_heart', 'bm_george'])
    expect(await service.transcribeAudio({ providerId: mine.id, modelId: 'whisper-1', audio: new Uint8Array([1]), mimeType: 'audio/webm' })).toEqual({ text: 'Hello.' })
    await service.synthesizeSpeech({ providerId: mine.id, modelId: 'kokoro', text: 'Hi', voice: 'bm_george' })
    expect(requests.map((request) => [request.url, request.authorization])).toEqual([[`${HOME}/v1/audio/transcriptions`, authorization], [`${HOME}/v1/audio/speech`, authorization]])
    expect(JSON.parse(String(requests[1]!.body)).voice).toBe('bm_george')
  })

  it.each([
    ['says it listens', { id: 'a', task: 'automatic-speech-recognition' }, { listen: true, speak: false, unsaid: false }],
    ['says it speaks', { id: 'a', task: 'text-to-speech', voices: [{ id: 'anna' }] }, { listen: false, speak: true, unsaid: false }],
    ['says so as OpenRouter does', { id: 'a', architecture: { output_modalities: ['speech'] }, supported_voices: ['anna'] }, { listen: false, speak: true, unsaid: false }],
    ['says it writes', { id: 'whisper-chat', architecture: { output_modalities: ['text'] } }, undefined],
    ['has a known name and turns sound into text', { id: 'whisper-large-v3', architecture: { input_modalities: ['audio'], output_modalities: ['text'] } }, { listen: true, speak: false, unsaid: false }],
    ['has a known name and turns text into sound', { id: 'kokoro', input_modalities: ['text'], output_modalities: ['audio'] }, { listen: false, speak: true, unsaid: false }],
    ['turns sound into text and has no known name', { id: 'omni', input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] }, undefined],
    ['only has a known name', { id: 'openai/whisper-large-v3' }, { listen: true, speak: false, unsaid: false }],
    ['says nothing, so the person chooses', { id: 'my-model' }, { listen: true, speak: true, unsaid: true }]
  ])('offers a model that %s', async (_what, row, expected) => {
    const mine = await connect([row])
    const [model] = service.voiceModels([mine])
    expect(model && { listen: Boolean(model.can.listen), speak: Boolean(model.can.speak), unsaid: Boolean(model.unsaid) }).toEqual(expected)
  })

  it('marks the models that are for speech in the list chats pick from, and no other', async () => {
    const mine = await connect([{ id: 'whisper-1' }, { id: 'my-ears', task: 'automatic-speech-recognition' }, { id: 'omni', input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] }, { id: 'qwen3' }])
    const models = service.getCatalogLlmProviders().find((entry) => entry.id === mine.id)!.models
    expect(models.map((model) => [model.id, Boolean(model.speech)])).toEqual([['whisper-1', true], ['my-ears', true], ['omni', false], ['qwen3', false]])
  })

  it('does either with a model whose server does not say, sending no voice', async () => {
    const mine = await connect([{ id: 'my-model' }])
    await service.synthesizeSpeech({ providerId: mine.id, modelId: 'my-model', text: 'Hi' })
    expect(JSON.parse(String(requests[0]!.body))).toEqual({ model: 'my-model', input: 'Hi', response_format: 'mp3' })
    expect(await service.transcribeAudio({ providerId: mine.id, modelId: 'my-model', audio: new Uint8Array([1]), mimeType: 'audio/webm' })).toEqual({ text: 'Hello.' })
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

  it('keeps what the model can do for the next start, when its provider may be signed out or away', async () => {
    const choice = { source: 'provider' as const, providerId: 'openrouter', modelId: 'sesame/csm-1b', label: 'OpenRouter · CSM' }
    const can: VoiceAbility = { speak: { voices: [{ id: 'anna', label: 'Anna' }, { id: 'ben', label: 'Ben' }], defaultVoice: 'anna', maxChars: 200 } }
    tellVoiceAbility(choice.providerId, choice.modelId, can)
    saveReadAloudSelection(PROFILE, choice)
    // What an older version reads, and what goes to other devices, has the choice alone.
    expect(JSON.parse(saved.get(profilePreferenceKey(PROFILE, 'readAloudModel'))!)).toEqual(choice)
    vi.resetModules()
    const [window, ability] = [await import('../src/renderer/readAloud/selection'), await import('../src/shared/voiceModels')]
    expect(ability.onlineVoiceAbility(choice.providerId, choice.modelId).speak!.voices).toEqual([])
    expect(window.loadReadAloudSelection(PROFILE)).toEqual(choice)
    expect(ability.onlineVoiceAbility(choice.providerId, choice.modelId)).toEqual(can)
  })

  it('gives a model only the voices saved for that model, when an older version changed the choice', () => {
    const choice = { source: 'provider' as const, providerId: 'openrouter', modelId: 'saved/one', label: 'One' }
    tellVoiceAbility(choice.providerId, choice.modelId, { speak: { voices: [{ id: 'anna', label: 'Anna' }], defaultVoice: 'anna' } })
    saveReadAloudSelection(PROFILE, choice)
    store('readAloudModel', { ...choice, modelId: 'other/model' })
    expect(voiceFor(parseSpeechPreferences({ voices: {} }), loadReadAloudSelection(PROFILE)!)).toBeUndefined()
  })

  it.each(['openrouter', 'local-server'])('keeps a choice of %s with nothing known about its model, and its voice', (providerId) => {
    const choice = { source: 'provider', providerId, modelId: 'never-heard-of', label: 'A model' }
    store('dictationModel', choice)
    store('readAloudModel', choice)
    expect(loadDictationSelection(PROFILE)).toEqual(choice)
    const selection = loadReadAloudSelection(PROFILE)
    expect(selection).toEqual(choice)
    expect(voiceFor(parseSpeechPreferences({ voices: { [`provider:${providerId}:never-heard-of`]: 'anna' } }), selection!)).toBe('anna')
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

describe('speech-only connections', () => {
  // Hand-authored responses for the REST formats. No provider account or network is used.
  it('ignores a late list from a replaced ElevenLabs account', async () => {
    const providerId = 'speech-elevenlabs'
    let finish!: (answer: Response) => void
    const old = new Promise<Response>((resolve) => { finish = resolve })
    let started!: () => void
    const pending = new Promise<void>((resolve) => { started = resolve })
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (new Headers(init?.headers).get('xi-api-key') === 'first-key') {
        started()
        return old
      }
      return Response.json({ voices: [{ voice_id: 'new', name: 'New account' }] })
    })
    onTestFinished(() => read.mockRestore())
    await service.setSpeechKey(providerId, 'first-key')
    const reading = service.refreshVoices()
    await pending
    await service.setSpeechKey(providerId, 'second-key', true)
    await service.refreshVoices()
    finish(Response.json({ voices: [{ voice_id: 'old', name: 'Old account' }] }))
    await reading
    expect(service.voiceModels([]).find((entry) => entry.can.speak)?.can.speak?.voices).toEqual([{ id: 'new', label: 'New account' }])
  })

  it('lists account voices across pages and keeps the chosen clone when the next key cannot list voices', async () => {
    const providerId = 'speech-elevenlabs'
    const modelId = 'eleven_multilingual_v2'
    const clone = 'clone_123'
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (new Headers(init?.headers).get('xi-api-key') !== 'fixture-key') return new Response(null, { status: 403 })
      if (init?.redirect !== 'manual' || !String(url).startsWith('https://api.elevenlabs.io/v2/voices?')) return new Response(null, { status: 400 })
      return Response.json(new URL(String(url)).searchParams.get('next_page_token') === 'a+b'
        ? { voices: [{ voice_id: clone, name: 'My voice', category: 'cloned', private: 'hidden' }, { voice_id: '../bad', name: 'Bad' }] }
        : { voices: [{ voice_id: 'one', name: 'First' }], has_more: true, next_page_token: 'a+b' })
    })
    onTestFinished(() => read.mockRestore())
    await service.setSpeechKey(providerId, 'fixture-key')
    await service.refreshVoices()
    const models = service.voiceModels([]).filter((entry) => entry.can.speak)
    expect(models.map((entry) => entry.modelId)).toEqual(expect.arrayContaining([modelId, 'eleven_v3', 'eleven_v4_turbo']))
    for (const model of models) {
      expect(model.can.speak!.voices).toContainEqual({ id: clone, label: 'My voice' })
    }
    expect(JSON.stringify(models)).not.toMatch(/fixture-key|hidden|bad/)
    await service.setSpeechKey(providerId, 'restricted', true)
    await service.refreshVoices()
    const fallback = service.voiceModels([]).find((entry) => entry.modelId === modelId)!
    expect(fallback.can.speak!.voices.map((v) => v.label)).toEqual(['George', 'Bella'])
    tellVoiceAbility(providerId, modelId, fallback.can)
    const voice = voiceFor(parseSpeechPreferences({ voices: { [`provider:${providerId}:${modelId}`]: clone } }), { source: 'provider', providerId, modelId, label: 'Eleven' })
    const paths: string[] = []
    const play: typeof fetch = async (input) => {
      paths.push(new URL(String(input)).pathname)
      return new Response('mock', { headers: { 'content-type': 'audio/mpeg' } })
    }
    await service.synthesizeSpeech({ providerId, modelId, voice, text: 'Preview' }, play)
    await expect(service.synthesizeSpeech({ providerId, modelId, voice: '../bad', text: 'Preview' }, play)).rejects.toThrow()
    expect(paths).toEqual([`/v1/text-to-speech/${clone}`])
  })

  it.each([
    { account: ['clone', 'JBFqnCBsd6RMkjVDRZzb'], picked: undefined, spoken: 'JBFqnCBsd6RMkjVDRZzb', what: 'keeps George while no voice is picked, wherever the account lists him' },
    { account: ['clone', 'JBFqnCBsd6RMkjVDRZzb'], picked: 'clone', spoken: 'clone', what: 'speaks with the picked voice' },
    { account: ['clone', 'other'], picked: undefined, spoken: 'clone', what: 'takes the first voice of an account without George' }
  ])('$what, once the ElevenLabs list is in', async ({ account, picked, spoken }) => {
    const providerId = 'speech-elevenlabs'
    const modelId = 'eleven_multilingual_v2'
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ voices: account.map((id) => ({ voice_id: id, name: id })) }))
    onTestFinished(() => read.mockRestore())
    const paths: string[] = []
    const play: typeof fetch = async (input) => {
      paths.push(new URL(String(input)).pathname)
      return new Response('mock', { headers: { 'content-type': 'audio/mpeg' } })
    }
    await service.setSpeechKey(providerId, 'fixture-key')
    await service.refreshVoices()
    const { can } = service.voiceModels([]).find((entry) => entry.modelId === modelId)!
    expect(can.speak!.voices.map(({ id }) => id)).toEqual(account)
    tellVoiceAbility(providerId, modelId, can)
    const voice = voiceFor(parseSpeechPreferences({ voices: picked ? { [`provider:${providerId}:${modelId}`]: picked } : {} }), { source: 'provider', providerId, modelId, label: 'Eleven' })
    // What the window asks for, and what the service takes by itself when a request names no voice.
    await service.synthesizeSpeech({ providerId, modelId, voice, text: 'Hello' }, play)
    if (!picked) await service.synthesizeSpeech({ providerId, modelId, text: 'Hello' }, play)
    expect(new Set(paths)).toEqual(new Set([`/v1/text-to-speech/${spoken}`]))
  })

  it.each([
    ['cartesia', 'api.cartesia.ai', '/stt', '/tts/bytes'],
    ['deepgram', 'api.deepgram.com', '/v1/listen', '/v1/speak'],
    ['elevenlabs', 'api.elevenlabs.io', '/v1/speech-to-text', '/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb'],
    ['groq', 'api.groq.com', '/openai/v1/audio/transcriptions', '/openai/v1/audio/speech'],
    ['inworld', 'api.inworld.ai', null, '/tts/v1/voice'],
    ['mistral', 'api.mistral.ai', '/v1/audio/transcriptions', '/v1/audio/speech'],
    ['openai', 'api.openai.com', '/v1/audio/transcriptions', null],
    ['openrouter', 'openrouter.ai', '/api/v1/audio/transcriptions', '/api/v1/audio/speech'],
    ['sarvam', 'api.sarvam.ai', '/speech-to-text', null],
    ['together', 'api.together.ai', '/v1/audio/transcriptions', '/v1/audio/speech'],
    ['vercel', 'ai-gateway.vercel.sh', '/v4/ai/transcription-model', '/v4/ai/speech-model'],
    ['xai', 'api.grok.com', '/v1/stt', '/v1/tts']
  ] as const)('sends only the selected audio or text to %s, with its own credentials', async (id, host, listen, speak) => {
    const providerId = `speech-${id}`
    if (id === 'openrouter' || id === 'elevenlabs') vi.spyOn(service, 'refreshVoices').mockResolvedValue()
    await service.setSpeechKey(providerId, 'fixture')
    const models = service.voiceModels([])
    const input = models.find((model) => model.can.listen)
    const output = models.find((model) => model.can.speak)
    expect(Boolean(input)).toBe(Boolean(listen))
    expect(Boolean(output)).toBe(Boolean(speak))
    const check = (url: unknown, init: RequestInit | undefined, path: string | null) => {
      const dest = new URL(String(url))
      expect(dest.origin + dest.pathname).toBe(`https://${host}${path}`)
      expect(init?.redirect).toBe('manual')
      const headers = new Headers(init?.headers)
      if (id === 'elevenlabs') expect(headers.get('xi-api-key')).toBe('fixture')
      else if (id === 'sarvam') {
        expect(headers.get('api-subscription-key')).toBe('fixture')
        expect(headers.has('authorization')).toBe(false)
      }
      else expect(headers.get('authorization')).toBe(id === 'deepgram' ? 'Token fixture' : id === 'inworld' ? 'Basic fixture' : 'Bearer fixture')
    }
    const audio = new Uint8Array([1, 2, 3])
    if (input) {
      const transcript = await service.transcribeAudio({ providerId, modelId: input.modelId, audio, mimeType: 'audio/webm;codecs=opus' }, async (url, init) => {
        check(url, init, listen)
        if (id === 'vercel') {
          expect(new Headers(init?.headers).get('ai-model-id')).toBe(input.modelId)
          expect(JSON.parse(String(init?.body))).toEqual({ audio: 'AQID', mediaType: 'audio/webm' })
        } else if (id === 'deepgram') {
          expect(await (init?.body as Blob).bytes()).toEqual(audio)
          return Response.json({ results: { channels: [{ alternatives: [{ transcript: ' Hello ' }] }] } })
        } else {
          const form = init?.body as FormData
          expect(form.get(id === 'elevenlabs' ? 'model_id' : 'model')).toBe(input.modelId)
          expect(await (form.get('file') as File).bytes()).toEqual(audio)
          if (id === 'sarvam') {
            expect(form.get('mode')).toBe('codemix')
            expect(form.get('language_code')).toBe('unknown')
            return Response.json({ transcript: ' Hello నమస్తే வணக்கம் ' })
          }
        }
        return Response.json({ text: ' Hello ' })
      })
      expect(transcript.text).toBe(id === 'sarvam' ? 'Hello నమస్తే வணக்கம்' : 'Hello')
    }
    if (output) {
      const result = await service.synthesizeSpeech({ providerId, modelId: output.modelId, text: 'Hello' }, async (url, init) => {
        check(url, init, speak)
        const body = JSON.parse(String(init?.body))
        expect(body.text ?? body.input ?? body.transcript).toBe('Hello')
        if (id === 'vercel') {
          expect(new Headers(init?.headers).get('ai-model-id')).toBe(output.modelId)
          expect(body.outputFormat).toBe('mp3')
          return Response.json({ audio: 'AQID' })
        }
        if (id === 'inworld') return Response.json({ audioContent: 'AQID' })
        if (id === 'mistral') return Response.json({ audio_data: 'AQID' })
        return new Response(audio)
      })
      expect([...result.audio]).toEqual([1, 2, 3])
      expect(result.mimeType).toBe(['cartesia', 'groq'].includes(id) ? 'audio/wav' : 'audio/mpeg')
    }
  })

  it('keeps only final Soniox words across languages and refuses an interrupted transcript', async () => {
    const id = 'speech-soniox'
    await service.setSpeechKey(id, 'fixture')
    const [model] = service.voiceModels([])
    expect(model?.can.listen).toBe(true)
    expect(model?.can.speak).toBeUndefined()
    const connection = speechConnection(id, 'fixture', fetch)
    expect(connection.baseUrl).toBe('wss://stt-rt.soniox.com/transcribe-websocket')
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 2097144 })
    onTestFinished(() => {
      for (const client of server.clients) client.terminate()
      server.close()
    })
    await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject))
    connection.baseUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
    const plug = speechPlug(id, new OpenRouterVoices(dir))
    const audio = new Uint8Array(2 ** 21).fill(42)
    const listen = () => plug.listen(connection, { audio, modelId: model!.modelId, mimeType: 'audio/webm' })
    // Hand-authored Soniox messages over a real socket. A zero-length text frame finishes the recording.
    server.once('connection', (client, request) => {
      const chunks: Buffer[] = []
      client.once('message', (start) => {
        const config = JSON.parse(start.toString())
        if (request.headers.authorization !== 'Bearer fixture' || config.model !== 'stt-rt-v6' || config.audio_format !== 'auto') return client.close()
        client.on('message', (frame, binary) => {
          if (binary) return chunks.push(frame as Buffer)
          if (frame.toString() !== '' || !Buffer.concat(chunks).equals(audio)) return client.close()
          client.send(JSON.stringify({ tokens: [{ text: 'Hello', is_final: true }, { text: ' world', is_final: false }] }))
          client.send(JSON.stringify({ tokens: [{ text: ' నమస్తే', is_final: true }, { text: ' வணக்கம்', is_final: true }] }))
          client.send(JSON.stringify({ finished: true, tokens: [] }))
        })
      })
    })
    await expect(listen()).resolves.toEqual({ text: 'Hello నమస్తే வணக்கம்' })
    server.once('connection', (client) => {
      client.send(JSON.stringify({ tokens: [{ text: 'Partial', is_final: true }] }))
      client.close()
    })
    await expect(listen()).rejects.toThrow(/disconnected/)
  })
})
