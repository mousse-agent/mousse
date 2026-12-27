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

export function speechUse(id: SpeechProviderId): 'listen' | 'speak' | 'both' {
  if (id === 'speech-openai' || id === 'speech-sarvam' || id === 'speech-soniox') return 'listen'
  return id === 'speech-inworld' ? 'speak' : 'both'
}
