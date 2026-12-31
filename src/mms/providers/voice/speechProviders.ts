import { SPEECH_PROVIDERS, type SpeechProviderId } from '../../../shared/speechProviders'
import { isElevenVoiceId, LISTENS, onlineVoiceAbility, speaks, UNSAID_VOICE_ABILITY, type SpeakAbility, type Voice, type VoiceAbility } from '../../../shared/voiceModels'
import { openAiVoicePlug, post, recordingName } from './openAiVoicePlug'
import type { OpenRouterVoices } from './openRouterVoices'
import { transcribeSoniox } from './soniox'
import type { ListedModel } from './speechModelLists'
import type { VoiceConnection, VoicePlug } from './voicePlug'

interface SpeechService {
  baseUrl: string
  /** Offered whatever the provider lists (`speechModelLists`), under these names. */
  models: ListedModel[]
}

const listen = (id: string, label: string) => ({ id, label, can: LISTENS })
const speak = (id: string, label: string, can: VoiceAbility) => ({ id, label, can })
const elevenVoices = speaks([{ id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George' }, { id: 'hpp4J3VqNfWAUOO0d1Us', name: 'Bella' }])

const services: Record<SpeechProviderId, SpeechService> = {
  'speech-cartesia': {
    baseUrl: 'https://api.cartesia.ai',
    models: [
      listen('ink-whisper', 'Ink Whisper'),
      speak('sonic-3.6', 'Sonic 3.6', speaks([{ id: 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4', name: 'Default' }], { format: 'wav' }))
    ]
  },
  'speech-deepgram': {
    baseUrl: 'https://api.deepgram.com/v1',
    models: [
      listen('nova-3', 'Nova 3'),
      speak('aura-2', 'Aura 2', speaks(['thalia', 'andromeda', 'apollo', 'orion'], { maxChars: 2000 }))
    ]
  },
  'speech-elevenlabs': {
    baseUrl: 'https://api.elevenlabs.io/v1',
    models: [
      listen('scribe_v2', 'Scribe v2'),
      listen('scribe_v3', 'Scribe v3'),
      speak('eleven_multilingual_v2', 'Multilingual v2', elevenVoices),
      speak('eleven_flash_v2_5', 'Flash v2.5', elevenVoices),
      speak('eleven_v3', 'Eleven v3', elevenVoices),
      speak('eleven_v4_turbo', 'v4 Turbo', elevenVoices)
    ]
  },
  'speech-groq': {
    baseUrl: 'https://api.groq.com/openai/v1',
    models: [
      listen('whisper-large-v3-turbo', 'Whisper Large v3 Turbo'),
      listen('whisper-large-v3', 'Whisper Large v3'),
      speak('canopylabs/orpheus-v1-english', 'Orpheus English', onlineVoiceAbility('groq', 'canopylabs/orpheus-v1-english'))
    ]
  },
  'speech-inworld': {
    baseUrl: 'https://api.inworld.ai',
    models: [speak('inworld-tts-2', 'Inworld TTS 2', speaks(['Ashley'], { maxChars: 2000 }))]
  },
  'speech-mistral': {
    baseUrl: 'https://api.mistral.ai/v1',
    models: [
      listen('voxtral-mini-transcribe-3', 'Voxtral Mini Transcribe 3'),
      speak('voxtral-mini-tts-3-0', 'Voxtral Mini TTS 3', speaks([{ id: 'gb_jane_neutral', name: 'Jane' }]))
    ]
  },
  'speech-openai': {
    baseUrl: 'https://api.openai.com/v1',
    models: [listen('gpt-transcribe', 'GPT Transcribe')]
  },
  'speech-openrouter': {
    baseUrl: 'https://openrouter.ai/api/v1',
    // Until the public lists arrive, including when only one of the two requests succeeds.
    models: [
      listen('openai/gpt-transcribe', 'OpenAI: GPT Transcribe'),
      speak('elevenlabs/eleven-flash-v2.5', 'ElevenLabs: Eleven Flash v2.5', speaks(['george', 'bella']))
    ]
  },
  'speech-sarvam': {
    baseUrl: 'https://api.sarvam.ai',
    models: [listen('saaras:v4', 'Saaras v4 · Code-mixed, up to 30s')]
  },
  'speech-soniox': {
    baseUrl: 'wss://stt-rt.soniox.com/transcribe-websocket',
    models: [listen('stt-rt-v6', 'Soniox v6')]
  },
  'speech-together': {
    baseUrl: 'https://api.together.ai/v1',
    models: [
      listen('openai/whisper-large-v3', 'Whisper Large v3'),
      speak('hexgrad/Kokoro-82M', 'Kokoro 82M', speaks(['af_heart', 'af_alloy']))
    ]
  },
  'speech-vercel': {
    baseUrl: 'https://ai-gateway.vercel.sh/v4/ai',
    models: [
      listen('openai/gpt-transcribe', 'OpenAI: GPT Transcribe'),
      listen('elevenlabs/scribe-v2', 'ElevenLabs: Scribe v2'),
      speak('elevenlabs/eleven-flash-v2.5', 'ElevenLabs: Eleven Flash v2.5', elevenVoices)
    ]
  },
  'speech-xai': {
    baseUrl: 'https://api.grok.com/v1',
    models: [
      listen('grok-voice-transcribe-2.0', 'Grok Voice Transcribe 2'),
      speak('grok-tts', 'Grok TTS', speaks(['eve', 'ara', 'rex', 'sal', 'leo']))
    ]
  }
}

export const routerBaseUrl = services['speech-openrouter'].baseUrl

export const builtInIds = (id: SpeechProviderId): ReadonlySet<string> => new Set(services[id].models.map((model) => model.id))

export function speechConnection(id: SpeechProviderId, key: string, fetch: typeof globalThis.fetch): VoiceConnection {
  const headers: Record<string, string> = {}
  if (id === 'speech-elevenlabs') headers['xi-api-key'] = key
  else if (id === 'speech-sarvam') headers['api-subscription-key'] = key
  else headers.Authorization = `${id === 'speech-deepgram' ? 'Token' : id === 'speech-inworld' ? 'Basic' : 'Bearer'} ${key}`
  if (id === 'speech-cartesia') headers['Cartesia-Version'] = '2026-08-14'
  return { label: SPEECH_PROVIDERS[id], baseUrl: services[id].baseUrl, headers, fetch }
}

function vercelHeaders(kind: 'speech' | 'transcription', model: string): Record<string, string> {
  return { 'ai-gateway-protocol-version': '0.0.1', [`ai-${kind}-model-specification-version`]: '4', 'ai-model-id': model }
}

const json = { 'Content-Type': 'application/json' }

/** `known` with other voices. The default stays the one spoken before they came, as long as it is among them. */
function withVoices(known: SpeakAbility, voices: readonly Voice[]): SpeakAbility {
  return { ...known, voices, defaultVoice: (voices.find((voice) => voice.id === known.defaultVoice) ?? voices[0])?.id }
}

/**
 * `built` and then the models only the list has. Where a list leaves out a speaking model's voices, limit or sound file,
 * the built-in one's stand in: they are the same for all of a provider's models.
 */
function withListed(built: readonly ListedModel[], listed: readonly ListedModel[]): ListedModel[] {
  const speaker = built.find(({ can }) => can.speak)?.can.speak
  const join = (own: VoiceAbility, said: VoiceAbility): VoiceAbility => {
    const known = own.speak ?? speaker
    if (!said.speak || !known) return { ...own, ...said }
    return { ...own, ...said, speak: { ...withVoices(known, said.speak.voices.length ? said.speak.voices : known.voices), ...(said.speak.maxChars ? { maxChars: said.speak.maxChars } : {}) } }
  }
  const said = new Map(listed.map((model) => [model.id, model.can]))
  return [
    ...built.map((model) => ({ ...model, can: join(model.can, said.get(model.id) ?? {}) })),
    ...listed.filter(({ id }) => !built.some((model) => model.id === id)).map((model) => ({ ...model, can: join({}, model.can) }))
  ]
}

/** `listed` are the models of the provider's own list, absent when it has none; `account` the voices of an ElevenLabs account. */
export function speechPlug(id: SpeechProviderId, router: OpenRouterVoices, listed?: readonly ListedModel[], account?: VoiceAbility): VoicePlug {
  const models = withListed(services[id].models, listed ?? []).map((model) =>
    account?.speak && model.can.speak ? { ...model, can: { ...model.can, speak: withVoices(model.can.speak, account.speak.voices) } } : model
  )
  const live = id === 'speech-openrouter' ? router.models() : []
  const offered = [...live, ...models.filter(({ can }) => !live.some((row) => can.listen ? row.can.listen : row.can.speak))]
  const abilities = new Map(offered.map((model) => [model.id, model.can]))
  // Keep trying saved speaking choices. Send recordings only to models known to transcribe.
  // ElevenLabs requires a voice ID and shares account voices across its speaking models.
  const speaker = listed && models.find((model) => model.can.speak)?.can.speak
  const unlisted: VoiceAbility = speaker ? { speak: id === 'speech-elevenlabs' ? speaker : UNSAID_VOICE_ABILITY.speak } : {}
  const can = (model: string) => abilities.get(model) ?? (id === 'speech-openrouter' ? router.can(model) : unlisted)
  const standard = openAiVoicePlug(can, () => offered)
  return {
    ...standard,
    async listen(connection, request) {
      if (id === 'speech-soniox') return transcribeSoniox(connection, request)
      const { modelId, audio, mimeType } = request
      const type = mimeType.split(';')[0]!
      let response: Response
      if (id === 'speech-vercel') {
        response = await post(connection, '/transcription-model', 'transcription',
          JSON.stringify({ audio: Buffer.from(audio).toString('base64'), mediaType: type }), { ...json, ...vercelHeaders('transcription', modelId) })
      } else if (id === 'speech-deepgram') {
        response = await post(connection, `/listen?model=${encodeURIComponent(modelId)}&language=multi`, 'transcription', new Blob([audio as BlobPart]), { 'Content-Type': type })
        const result = await response.json() as { results?: { channels?: { alternatives?: { transcript?: string }[] }[] } }
        const text = result.results?.channels?.[0]?.alternatives?.[0]?.transcript
        if (typeof text !== 'string') throw new Error('Deepgram returned no transcript')
        return { text: text.trim() }
      } else if (id === 'speech-elevenlabs' || id === 'speech-xai' || id === 'speech-cartesia' || id === 'speech-mistral' || id === 'speech-sarvam') {
        const form = new FormData()
        form.append(id === 'speech-elevenlabs' ? 'model_id' : 'model', modelId)
        form.append('file', new Blob([audio as BlobPart], { type }), recordingName(type))
        if (id === 'speech-sarvam') {
          form.append('language_code', 'unknown')
          form.append('mode', 'codemix')
        }
        const path = id === 'speech-elevenlabs' || id === 'speech-sarvam' ? '/speech-to-text' : id === 'speech-mistral' ? '/audio/transcriptions' : '/stt'
        response = await post(connection, path, 'transcription', form)
      } else return standard.listen(connection, request)
      const result = await response.json() as { text?: string; transcript?: string }
      const text = id === 'speech-sarvam' ? result.transcript : result.text
      if (typeof text !== 'string') throw new Error(`${connection.label} returned no transcript`)
      return { text: text.trim() }
    },
    async speak(connection, request) {
      const { modelId, text, voice } = request
      const send = (path: string, body: object, headers = {}) => post(connection, path, 'text-to-speech', JSON.stringify(body), { ...json, ...headers })
      let response: Response
      switch (id) {
        case 'speech-elevenlabs':
          if (!isElevenVoiceId(voice)) throw new Error('Choose a valid ElevenLabs voice ID.')
          response = await send(`/text-to-speech/${voice}`, { model_id: modelId, text })
          break
        case 'speech-vercel':
          response = await send('/speech-model', { text, voice, outputFormat: 'mp3' }, vercelHeaders('speech', modelId))
          break
        case 'speech-deepgram':
          response = await send(`/speak?model=${encodeURIComponent(`${modelId}-${voice}-en`)}&encoding=mp3`, { text })
          break
        case 'speech-cartesia':
          response = await send('/tts/bytes', { model_id: modelId, transcript: text, voice, output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 44100 } })
          break
        case 'speech-inworld':
          response = await send('/tts/v1/voice', { text, voiceId: voice, modelId, audioConfig: { audioEncoding: 'MP3' } })
          break
        case 'speech-mistral':
          response = await send('/audio/speech', { model: modelId, input: text, voice_id: voice, response_format: 'mp3' })
          break
        case 'speech-xai':
          response = await send('/tts', { text, voice_id: voice, language: 'auto' })
          break
        default:
          return standard.speak(connection, request)
      }
      let audio: Uint8Array
      if (id === 'speech-vercel' || id === 'speech-mistral' || id === 'speech-inworld') {
        const data = await response.json() as { audio?: string; audio_data?: string; audioContent?: string }
        const encoded = id === 'speech-vercel' ? data.audio : id === 'speech-inworld' ? data.audioContent : data.audio_data
        audio = Buffer.from(encoded ?? '', 'base64')
      } else audio = new Uint8Array(await response.arrayBuffer())
      if (!audio.length) throw new Error(`${connection.label} returned no audio`)
      return { audio, mimeType: id === 'speech-cartesia' ? 'audio/wav' : 'audio/mpeg' }
    }
  }
}
