/** Speech connections have their own ids so a saved choice never switches to a chat key. */
export const SPEECH_PROVIDERS = {
  'speech-cartesia': 'Cartesia',
  'speech-deepgram': 'Deepgram',
  'speech-elevenlabs': 'ElevenLabs',
  'speech-groq': 'Groq',
  'speech-inworld': 'Inworld',
  'speech-mistral': 'Mistral',
  'speech-openai': 'OpenAI',
  'speech-openrouter': 'OpenRouter',
  'speech-sarvam': 'Sarvam',
  'speech-soniox': 'Soniox',
  'speech-together': 'Together AI',
  'speech-vercel': 'Vercel AI Gateway',
  'speech-xai': 'xAI'
}

export type SpeechProviderId = keyof typeof SPEECH_PROVIDERS

export function isSpeechProvider(id: string): id is SpeechProviderId {
  return Object.hasOwn(SPEECH_PROVIDERS, id)
}

export type SpeechUse = 'listen' | 'speak' | 'both'

/** A provider a computer can use for speech, as its Settings, Speech lists it. Never says anything of a key. */
export interface SpeechConnection {
  id: string
  label: string
  use: SpeechUse
  /** It has a key of its own for speech, changed in Settings, Speech. Without this it is set up in Settings, Providers. */
  own?: true
  /** How the last read of its list of speech models went (`VoiceModel.list`). */
  list?: 'ok' | 'denied' | 'failed'
}

/** `providers.speechConnections`. `version` differs whenever the models of one of them do. */
export interface SpeechConnections {
  connections: SpeechConnection[]
  version: string
}

export function speechUse(id: SpeechProviderId): SpeechUse {
  if (id === 'speech-openai' || id === 'speech-sarvam' || id === 'speech-soniox') return 'listen'
  return id === 'speech-inworld' ? 'speak' : 'both'
}
