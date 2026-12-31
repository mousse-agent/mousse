import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { speechCapabilitiesFor } from '../src/renderer/readAloud/speechText'
import { DEFAULT_SPEECH_PREFERENCES, voiceFor } from '../src/renderer/speech/speechPreferences'
import { runPhoneSpeechJob, type PhoneSpeechDeps } from '../src/renderer/speechRelay/phoneSpeechJobs'
import { SPEECH_PROVIDERS, type SpeechProviderId } from '../src/shared/speechProviders'
import { tellVoiceAbility, type VoiceModel } from '../src/shared/voiceModels'

/**
 * The speech models a connected provider lists for its key. Inputs that change the outcome: the provider's own shape of
 * list and what a row says or leaves out, whose key read it, its age, a refusal, no network, an empty or damaged answer,
 * a restart, a key replaced while its list is on the way, and a damaged file. Answers are written by hand after each
 * provider's documentation; no provider account, paid request or network is used.
 */

let dir: string
let service: ProviderAuthService
let network: MockInstance<typeof fetch>
/** What each address answers; any other is unreachable. */
let answers: Record<string, (key: string) => Response | Promise<Response>>

const reopen = () => new ProviderAuthService(join(dir, 'auth.json'))
const offline = () => { answers = {} }
/** Every address asked, but for the published list of chat models each start reads. */
const asked = () => network.mock.calls.map(([url]) => String(url)).filter((url) => !url.startsWith('https://registry.npmjs.org/'))
const models = (from = service): VoiceModel[] => from.voiceModels([])
const ids = (from = service) => models(from).map((model) => model.modelId)
const state = () => models()[0]?.list
const ELEVEN = 'https://api.elevenlabs.io/v1/models'
const eleven = (...rows: object[]) => () => Response.json(rows)
const talks = (model_id: string, more: object = {}) => ({ model_id, name: model_id.toUpperCase(), can_do_text_to_speech: true, ...more })

/** Connects without the read that starts by itself, so each test says when a list is asked for. */
async function connect(id: SpeechProviderId = 'speech-elevenlabs', key = 'fixture-key', replace = false): Promise<void> {
  const refresh = vi.spyOn(service, 'refreshVoices').mockResolvedValue()
  await service.setSpeechKey(id, key, replace)
  refresh.mockRestore()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  dir = mkdtempSync(join(tmpdir(), 'mousse-speech-lists-'))
  service = reopen()
  offline()
  network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method && init.method !== 'GET') throw new Error('A list is only read')
    const headers = new Headers(init?.headers)
    const answer = answers[String(url)]
    if (!answer) throw new TypeError('fetch failed')
    return answer(headers.get('xi-api-key') ?? headers.get('authorization') ?? '')
  })
})
afterEach(() => {
  service.stop()
  network.mockRestore()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('what a provider’s own list adds', () => {
  const VOICES = { eleven: ['George', 'Bella'], openai: 9 }
  it.each<[SpeechProviderId, string, unknown, [id: string, label: string, does: 'listen' | string[] | number][]]>([
    ['speech-elevenlabs', ELEVEN, [
      talks('eleven_multilingual_v2'), talks('eleven_v9', { name: 'Eleven v9' }),
      // Alpha only, another job, and rows that leave out or garble the flag.
      talks('eleven_alpha', { requires_alpha_access: true }), { model_id: 'eleven_sts_v3', can_do_text_to_speech: false, can_do_voice_conversion: true },
      { model_id: 'scribe_v9', name: 'Scribe v9' }, { model_id: 'eleven_odd', can_do_text_to_speech: 'true' }, { can_do_text_to_speech: true }, null
    ], [['eleven_v9', 'Eleven v9', VOICES.eleven]]],
    ['speech-cartesia', 'https://api.cartesia.ai/models', { data: [
      { id: 'sonic-3.6', capability: 'tts' }, { id: 'sonic-9', capability: 'tts' }, { id: 'ink-9', capability: 'stt', modes: ['batch', 'streaming'] },
      { id: 'ink-live', capability: 'stt', modes: ['streaming'] }, { id: 'ink-unclear', capability: 'stt' }, { id: 'other', capability: 'voice-changer' }
    ] }, [['sonic-9', 'Sonic 9', ['Default']], ['ink-9', 'Ink 9', 'listen']]],
    ['speech-deepgram', 'https://api.deepgram.com/v1/models', {
      stt: [
        { canonical_name: 'nova-3-general', batch: true, multilingual: true }, { canonical_name: 'nova-9-general', batch: true, multilingual: false }, { canonical_name: 'nova-9-general', batch: true, multilingual: true },
        { canonical_name: 'nova-9-live', batch: false, multilingual: true }, { canonical_name: 'nova-9-atc', batch: true, multilingual: false }
      ],
      tts: [
        { architecture: 'aura-9', canonical_name: 'aura-9-luna-en' }, { architecture: 'aura-9', canonical_name: 'aura-9-zeus-en' }, { architecture: 'aura-9', canonical_name: 'aura-9-agathe-fr' }, { canonical_name: 'aura-9-nobody-en' }
      ]
    }, [['nova-9', 'Nova 9', 'listen'], ['aura-9', 'Aura 9', ['Luna', 'Zeus']]]],
    ['speech-mistral', 'https://api.mistral.ai/v1/models', { data: [
      { id: 'voxtral-9', name: 'voxtral-9', capabilities: { audio_transcription: true } }, { id: 'voxtral-latest', name: 'voxtral-9', capabilities: { audio_transcription: true } },
      { id: 'voxtral-mini-transcribe-26', name: 'voxtral-mini-transcribe-26', aliases: ['voxtral-mini-transcribe-3'], capabilities: { audio_transcription: true } },
      { id: 'voxtral-tts-9', name: 'voxtral-tts-9', capabilities: { audio_speech: true } }, { id: 'voxtral-old', archived: true, capabilities: { audio_speech: true } },
      { id: 'voxtral-live', capabilities: { audio_transcription: false, audio_transcription_realtime: true } }, { id: 'voxtral-chat', capabilities: { audio: true } }, { id: 'bare' }
    ] }, [['voxtral-9', 'Voxtral 9', 'listen'], ['voxtral-tts-9', 'Voxtral TTS 9', ['Jane']]]],
    ['speech-soniox', 'https://api.soniox.com/v1/models', { models: [
      { id: 'stt-rt-v9', name: 'Soniox v9', aliased_model_id: null, transcription_mode: 'real_time' }, { id: 'stt-rt-preview', aliased_model_id: 'stt-rt-v9', transcription_mode: 'real_time' }, { id: 'stt-async-v9', transcription_mode: 'async' }
    ] }, [['stt-rt-v9', 'Soniox v9', 'listen']]],
    ['speech-together', 'https://api.together.ai/v1/voices', { data: [
      { model: 'maker/Talk-9', voices: [{ id: '1', name: 'anna' }, { name: 'bert' }] }, { model: 'maker/no-voices', voices: [] }
    ] }, [['maker/Talk-9', 'Talk 9', ['Anna', 'Bert']]]],
    ['speech-vercel', 'https://ai-gateway.vercel.sh/v1/models', { data: [
      { id: 'elevenlabs/scribe-v3', name: 'Scribe v3', type: 'transcription' }, { id: 'elevenlabs/scribe-v3-live', type: 'transcription', tags: ['websocket-transcription'] },
      { id: 'elevenlabs/eleven-v9', name: 'Eleven v9', type: 'speech', tags: ['websocket-speech'] }, { id: 'elevenlabs/music-v9', type: 'speech', tags: ['music'] },
      // Its voices are not in the list, and Mousse does not know them.
      { id: 'maker/tts-9', name: 'TTS-9', type: 'speech' }, { id: 'openai/tts-1-hd', name: 'TTS-1 HD', type: 'speech' }, { id: 'openai/gpt-9', type: 'language' }
    ] }, [['elevenlabs/scribe-v3', 'ElevenLabs: Scribe v3', 'listen'], ['elevenlabs/eleven-v9', 'ElevenLabs: Eleven v9', VOICES.eleven], ['openai/tts-1-hd', 'OpenAI: TTS-1 HD', VOICES.openai]]]
  ])('%s: only models its rows say it can use, after the ones it always had', async (id, url, body, added) => {
    await connect(id)
    const before = models()
    answers[url] = () => Response.json(body)
    await service.refreshSpeechModels(id)
    expect(asked().filter((address) => address !== url && !address.startsWith('https://api.elevenlabs.io/v2/voices'))).toEqual([])
    const after = models()
    expect(after.slice(0, before.length).map(({ modelId, label }) => [modelId, label])).toEqual(before.map(({ modelId, label }) => [modelId, label]))
    expect(after.slice(before.length).map(({ modelId, label, can }) => {
      const voices = can.speak?.voices.map((voice) => voice.label)
      const wanted = added.find(([model]) => model === modelId)?.[2]
      return [modelId, label, can.listen && voices ? 'both' : can.listen ? 'listen' : typeof wanted === 'number' ? voices!.length : voices]
    })).toEqual(added)
  })

  it('offers both Scribe recording models in order and sends the chosen v3 ID to ElevenLabs', async () => {
    const providerId = 'speech-elevenlabs'
    await connect(providerId)
    expect(models().filter((model) => model.can.listen).map(({ modelId, label }) => [modelId, label])).toEqual([
      ['scribe_v2', 'Scribe v2'], ['scribe_v3', 'Scribe v3']
    ])
    const audio = new Uint8Array([1, 2, 3])
    const result = await service.transcribeAudio({ providerId, modelId: 'scribe_v3', audio, mimeType: 'audio/wav' }, async (url, init) => {
      expect(String(url)).toBe('https://api.elevenlabs.io/v1/speech-to-text')
      expect(init?.method).toBe('POST')
      const form = init?.body as FormData
      expect(form.get('model_id')).toBe('scribe_v3')
      expect(new Uint8Array(await (form.get('file') as File).arrayBuffer())).toEqual(audio)
      return Response.json({ text: 'Hello' })
    })
    expect(result.text).toBe('Hello')
  })

  it('keeps a model’s name and default voice when its list names it with other voices', async () => {
    await connect('speech-together')
    answers['https://api.together.ai/v1/voices'] = () => Response.json({ data: [{ model: 'hexgrad/Kokoro-82M', voices: [{ name: 'zf_new' }, { name: 'af_heart' }] }] })
    await service.refreshSpeechModels('speech-together')
    const kokoro = models().find((model) => model.modelId === 'hexgrad/Kokoro-82M')!
    expect([kokoro.label, kokoro.can.speak!.defaultVoice, kokoro.can.speak!.voices.map((voice) => voice.id)]).toEqual(['Kokoro 82M', 'af_heart', ['zf_new', 'af_heart']])
  })

  it.each(['speech-groq', 'speech-inworld', 'speech-openai', 'speech-sarvam', 'speech-xai'] as const)('%s lists nothing Mousse can go by: it is never asked, and offers no refresh', async (id) => {
    await connect(id)
    await service.refreshVoices()
    await expect(service.refreshSpeechModels(id)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(asked()).toEqual([])
    expect(models().length).toBeGreaterThan(0)
    expect(state()).toBeUndefined()
  })
})

describe('a model Mousse has never heard of', () => {
  const choice = { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_v9_dream', label: 'ElevenLabs · Eleven v9 Dream' } as const

  it('is offered, kept, spoken with and sent to a phone by its id alone, also without a network after a restart', async () => {
    await connect()
    answers[ELEVEN] = eleven(talks('eleven_v9_dream', { name: 'Eleven v9 Dream', maximum_text_length_per_request: 900, can_use_style: true }))
    await service.refreshVoices()
    service.stop()
    offline()
    service = reopen()
    const offered = models().find((model) => model.modelId === 'eleven_v9_dream')!
    expect(offered).toMatchObject({ label: 'Eleven v9 Dream', can: { speak: { maxChars: 900, defaultVoice: 'JBFqnCBsd6RMkjVDRZzb' } } })
    // Nothing says it transcribes or acts, so it does neither.
    expect(offered.can.listen).toBeUndefined()
    expect(speechCapabilitiesFor(choice)).toEqual({})
    await expect(service.transcribeAudio({ providerId: choice.providerId, modelId: choice.modelId, audio: new Uint8Array([1]), mimeType: 'audio/wav' })).rejects.toThrow(/no supported speech-to-text/)

    const played: [string, unknown][] = []
    network.mockImplementation(async (url, init) => {
      played.push([String(url), JSON.parse(String(init?.body))])
      return new Response(new Uint8Array([7]))
    })
    const context = { mms: { providerAccess: service }, connection: { clientType: 'gui' } } as unknown as HandlerContext
    const synthesize = async (request: object) => {
      const { audioBase64, mimeType } = await dispatchMethod(context, 'providers.synthesizeSpeech', request) as { audioBase64: string; mimeType: string }
      return { audio: new Uint8Array(Buffer.from(audioBase64, 'base64')), mimeType }
    }
    // As the window and a phone's request run it: the model named by id, its limits and voices from the list.
    tellVoiceAbility(offered.providerId, offered.modelId, offered.can)
    const preferences = { ...DEFAULT_SPEECH_PREFERENCES, serveRemoteSpeech: true }
    const deps = { profileId: () => 'p', preferences: () => preferences, readAloudSelection: () => null, onlineModels: async () => models().filter((model) => model.can.speak), voiceFor, synthesizeProvider: synthesize } as unknown as PhoneSpeechDeps
    const text = `${'A sentence to read. '.repeat(70)}😂`
    const clips: unknown[] = []
    const answer = await runPhoneSpeechJob({ id: 'sj_1', op: 'speak', kind: 'readAloud', params: { text, model: { source: 'provider', providerId: choice.providerId, modelId: choice.modelId } } }, deps, { signal: new AbortController().signal, progress: async (data: unknown) => (clips.push(data), true) } as never)
    expect(answer).toMatchObject({ ok: true })
    expect(clips.length).toBeGreaterThan(0)
    expect(played.length).toBeGreaterThan(1)
    for (const [url, body] of played) {
      const { model_id, text: sent } = body as { model_id: string; text: string }
      expect([url, model_id]).toEqual(['https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb', 'eleven_v9_dream'])
      expect(sent.length).toBeLessThanOrEqual(900)
      expect(sent).not.toContain('[')
    }
  })

  it.each([
    [undefined, 'JBFqnCBsd6RMkjVDRZzb'],
    ['my_clone', 'my_clone']
  ])('retries a removed ElevenLabs model after restart with the saved voice %s', async (voice, expected) => {
    await connect()
    answers[ELEVEN] = eleven(talks('eleven_v9_dream'))
    await service.refreshSpeechModels('speech-elevenlabs')
    answers[ELEVEN] = eleven(talks('eleven_v10'))
    await service.refreshSpeechModels('speech-elevenlabs')
    service.stop()
    offline()
    service = reopen()
    expect(ids()).not.toContain(choice.modelId)
    let body: unknown
    await service.synthesizeSpeech({ providerId: choice.providerId, modelId: choice.modelId, voice, text: 'Hi' }, async (url, init) => {
      expect(String(url)).toBe(`https://api.elevenlabs.io/v1/text-to-speech/${expected}`)
      body = JSON.parse(String(init?.body))
      return new Response(new Uint8Array([1]))
    })
    expect(body).toMatchObject({ model_id: 'eleven_v9_dream' })
  })

  it.each(['eleven_v9_dream', 'never_seen'])('rejects transcription for unlisted %s', async (modelId) => {
    await connect()
    answers[ELEVEN] = eleven(talks(choice.modelId))
    await service.refreshSpeechModels(choice.providerId)
    expect(ids()).toContain(choice.modelId)
    answers[ELEVEN] = eleven(talks('eleven_v10'))
    await service.refreshSpeechModels(choice.providerId)
    expect(ids()).not.toContain(modelId)
    await expect(service.transcribeAudio({ providerId: choice.providerId, modelId, audio: new Uint8Array([1]), mimeType: 'audio/wav' })).rejects.toThrow(/no supported speech-to-text/)
  })

  it('goes into a Deepgram address without changing the rest of it', async () => {
    await connect('speech-deepgram')
    answers['https://api.deepgram.com/v1/models'] = () => Response.json({
      stt: [{ canonical_name: 'nova-9+multi', batch: true, multilingual: true }], tts: []
    })
    await service.refreshSpeechModels('speech-deepgram')
    const urls: URL[] = []
    const send: typeof fetch = async (url) => {
      urls.push(new URL(String(url)))
      return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'Hello' }] }] } })
    }
    await service.transcribeAudio({ providerId: 'speech-deepgram', modelId: 'nova-9+multi', audio: new Uint8Array([1]), mimeType: 'audio/wav' }, send)
    expect([...urls[0]!.searchParams]).toEqual([['model', 'nova-9+multi'], ['language', 'multi']])
  })
})

describe('when a list is read', () => {
  const DAY = 24 * 60 * 60_000
  const reads = () => asked().filter((url) => url === ELEVEN).length

  it('on connecting, once a day, and at once when asked; one on its way is not asked for twice', async () => {
    answers[ELEVEN] = eleven(talks('eleven_v9'))
    await service.setSpeechKey('speech-elevenlabs', 'fixture-key')
    await vi.waitFor(() => expect(ids()).toContain('eleven_v9'))
    expect(reads()).toBe(1)
    await service.refreshVoices()
    expect(reads()).toBe(1)
    await Promise.all([service.refreshSpeechModels('speech-elevenlabs'), service.refreshSpeechModels('speech-elevenlabs')])
    expect(reads()).toBe(2)
    vi.setSystemTime(Date.now() + DAY + 1)
    await service.refreshVoices()
    expect(reads()).toBe(3)
  })

  it.each<[string, () => Response, VoiceModel['list'], askedAgain: boolean]>([
    ['a key without the permission', () => Response.json({ detail: { status: 'missing_permissions' } }, { status: 401 }), 'denied', false],
    ['too many requests', () => new Response(null, { status: 429 }), 'failed', true],
    ['a server error', () => new Response('<html>', { status: 503 }), 'failed', true],
    ['no network', () => { throw new TypeError('fetch failed') }, 'failed', true],
    ['an answer that is no list', () => Response.json({ detail: 'moved' }), 'failed', true],
    ['an empty list', () => Response.json([]), 'failed', true]
  ])('%s keeps the models read before and says so', async (_what, answer, said, askedAgain) => {
    await connect()
    answers[ELEVEN] = eleven(talks('eleven_v9'))
    await service.refreshSpeechModels('speech-elevenlabs')
    expect(state()).toBe('ok')
    const noticed = vi.fn()
    service.onCatalogChanged(noticed)
    answers[ELEVEN] = answer
    await service.refreshSpeechModels('speech-elevenlabs')
    expect(state()).toBe(said)
    expect(noticed).toHaveBeenCalled()
    expect(ids()).toContain('eleven_v9')
    const before = reads()
    await service.refreshVoices()
    expect(reads() - before).toBe(askedAgain ? 1 : 0)
    // The person allowed it meanwhile.
    answers[ELEVEN] = eleven(talks('eleven_v10'))
    await service.refreshSpeechModels('speech-elevenlabs')
    expect(state()).toBe('ok')
    expect(ids()).toContain('eleven_v10')
  })

  it('reads OpenRouter’s lists at once when asked, and says when they do not come', async () => {
    const at = (path: string) => `https://openrouter.ai/api/v1${path}`
    const list = (id: string) => () => Response.json({ data: [{ id, name: id, architecture: { output_modalities: ['speech'] } }] })
    await connect('speech-openrouter')
    answers[at('/audio/speech/models')] = list('maker/one')
    answers[at('/audio/transcriptions/models')] = () => Response.json({ data: [{ id: 'maker/ear', architecture: { output_modalities: ['transcription'] } }] })
    await service.refreshSpeechModels('speech-openrouter')
    expect([state(), ids()]).toEqual(['ok', expect.arrayContaining(['maker/one', 'maker/ear'])])
    answers[at('/audio/speech/models')] = list('maker/two')
    await service.refreshVoices()
    expect(ids()).not.toContain('maker/two')
    await service.refreshSpeechModels('speech-openrouter')
    expect(ids()).toContain('maker/two')
    offline()
    await service.refreshSpeechModels('speech-openrouter')
    expect([state(), ids()]).toEqual(['failed', expect.arrayContaining(['maker/two'])])
  })
})

describe('whose list it is', () => {
  const byKey = (key: string) => Response.json([talks(key === 'first-key' ? 'eleven_first' : 'eleven_second')])

  it('is used only with the key that read it, and deleted with that key', async () => {
    await connect('speech-elevenlabs', 'first-key')
    answers[ELEVEN] = byKey
    await service.refreshSpeechModels('speech-elevenlabs')
    const file = () => readFileSync(join(dir, 'speech-models.json'), 'utf8')
    expect(file()).toContain('eleven_first')
    expect(file()).not.toContain('first-key')
    offline()
    await connect('speech-elevenlabs', 'second-key', true)
    expect(ids()).not.toContain('eleven_first')
    expect(file()).not.toContain('eleven_first')
    answers[ELEVEN] = byKey
    await service.refreshVoices()
    expect(ids()).toContain('eleven_second')
    await service.setSpeechKey('speech-elevenlabs', null)
    expect(models()).toEqual([])
    expect(file()).not.toContain('eleven_second')
  })

  it('takes nothing from a list that comes after its key was replaced', async () => {
    await connect('speech-elevenlabs', 'first-key')
    let finish!: () => void
    const held = new Promise<void>((resolve) => { finish = resolve })
    answers[ELEVEN] = async (key) => {
      if (key === 'first-key') await held
      return byKey(key)
    }
    const old = service.refreshSpeechModels('speech-elevenlabs')
    await vi.waitFor(() => expect(asked()).toContain(ELEVEN))
    await connect('speech-elevenlabs', 'second-key', true)
    await service.refreshSpeechModels('speech-elevenlabs')
    finish()
    await old
    expect(ids()).toContain('eleven_second')
    expect(ids()).not.toContain('eleven_first')
  })

  it('leaves out rows that carry the key or an id no address can hold', async () => {
    await connect()
    answers[ELEVEN] = eleven(talks('eleven_v9', { name: 'for fixture-key' }), talks('fixture-key'), talks('../v2/voices?x= '), talks('x'.repeat(257)), talks('eleven_v9'))
    await service.refreshSpeechModels('speech-elevenlabs')
    const added = models().slice(-1)[0]!
    expect([added.modelId, added.label]).toEqual(['eleven_v9', 'Eleven V9'])
    expect(JSON.stringify(models())).not.toMatch(/fixture-key|\.\.|xxx/)
  })

  it('survives a damaged file, keeping what is whole and reading it again', async () => {
    await connect()
    answers[ELEVEN] = eleven(talks('eleven_v9'), talks('eleven_v10'))
    await service.refreshSpeechModels('speech-elevenlabs')
    service.stop()
    const path = join(dir, 'speech-models.json')
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    saved.providers['speech-elevenlabs'].models[0] = { id: 9 }
    writeFileSync(path, JSON.stringify(saved))
    service = reopen()
    expect(ids()).toContain('eleven_v10')
    expect(ids()).not.toContain('eleven_v9')
    await service.refreshVoices()
    expect(ids()).toContain('eleven_v9')
    writeFileSync(path, '{')
    const broken = reopen()
    expect(ids(broken).length).toBeGreaterThan(0)
    broken.stop()
  })
})

it('refuses another device that asks to read a list, and names every speech provider it knows', async () => {
  const from = (clientType: string) => dispatchMethod({ mms: { providerAuth: service }, connection: { clientType } } as unknown as HandlerContext, 'providers.refreshSpeechModels', { providerId: 'speech-elevenlabs' })
  await connect()
  await expect(from('bridge')).rejects.toMatchObject({ code: 'forbidden' })
  expect(asked()).toEqual([])
  answers[ELEVEN] = eleven(talks('eleven_v9'))
  await from('gui')
  expect(ids()).toContain('eleven_v9')
  expect(Object.keys(SPEECH_PROVIDERS)).toContain(models()[0]!.providerId)
})
