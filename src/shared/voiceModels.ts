import { PROVIDER_STT_MAX_BYTES } from './dictation'

/**
 * The one description of a voice model that dictation, read aloud and voice chat use, whoever makes the model and
 * wherever it runs. The service lists the online ones (`SettingsOptions.voiceModels`) and runs them through a plug
 * (`mms/providers/voice`); the window runs the local ones and asks `renderer/speechModels/voiceAbility` about any.
 */

export interface Voice {
  /** The model's own name for the voice, as it is sent. */
  id: string
  label: string
}

/** A model that turns sound into words. */
export interface ListenAbility {
  /** It gives words while the person still speaks; otherwise only once the recording has ended. */
  live: boolean
  /** Largest recording it takes, in bytes; absent when there is no limit. */
  maxBytes?: number
}

/** A model that turns text into sound. */
export interface SpeakAbility {
  voices: readonly Voice[]
  /** The voice used until the person picks one; absent when the model names no voices. */
  defaultVoice?: string
  /** Longest text it takes at once, in characters; absent when there is no limit. */
  maxChars?: number
  /** The sound file to ask an online model for. */
  format?: 'mp3' | 'wav'
}

/** What a voice model can do. */
export interface VoiceAbility {
  listen?: ListenAbility
  speak?: SpeakAbility
}

/** One online voice model on offer. */
export interface VoiceModel {
  providerId: string
  providerLabel: string
  modelId: string
  label: string
  can: VoiceAbility
}

/** `asked` when the model has that voice, otherwise its default. */
export function voiceOf(speak: SpeakAbility, asked: string | undefined): string | undefined {
  return asked && speak.voices.some((voice) => voice.id === asked) ? asked : speak.defaultVoice
}

/** OpenAI's `/audio/speech` input limit; longer text is sent in several requests. */
export const PROVIDER_TTS_MAX_CHARS = 4096

const LISTENS: VoiceAbility = { listen: { live: false, maxBytes: PROVIDER_STT_MAX_BYTES } }

const speaks = (names: readonly string[], limits: Pick<SpeakAbility, 'maxChars' | 'format'> = {}): VoiceAbility => ({
  speak: {
    voices: names.map((id) => {
      const name = id.replace(/-PlayAI$/, '')
      return { id, label: name.charAt(0).toUpperCase() + name.slice(1) }
    }),
    defaultVoice: names[0],
    maxChars: PROVIDER_TTS_MAX_CHARS,
    format: 'mp3',
    ...limits
  }
})

const OPENAI_VOICES = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']
const PLAYAI_VOICES = ['Fritz', 'Arista', 'Atlas', 'Basil', 'Briggs', 'Calum', 'Celeste', 'Cheyenne', 'Chip', 'Cillian', 'Deedee', 'Gail', 'Indigo', 'Mamaw', 'Mason', 'Mikail', 'Mitch', 'Quinn', 'Thunder']
/** Groq's Orpheus takes 200 characters at a time and answers only in WAV. */
const ORPHEUS = { maxChars: 200, format: 'wav' } as const

/** `whisper-1`, `gpt-4o-transcribe`, `whisper-large-v3-turbo`, ... */
const LISTENS_BY_NAME: readonly [RegExp, VoiceAbility] = [/(^|[/_.-])(whisper|transcribe($|[/_.-]))/i, LISTENS]

/**
 * What a server's own model list leaves out, by provider and model id (the first match counts): these servers name
 * their models but not which of them listen or speak, nor their voices and limits.
 */
const UNSAID: Readonly<Record<string, ReadonlyArray<readonly [RegExp, VoiceAbility]>>> = {
  openai: [
    // Models that tell speakers apart need extra request fields.
    [/diariz/i, {}],
    LISTENS_BY_NAME,
    [/^gpt-4o-mini-tts/, speaks([...OPENAI_VOICES, 'ballad', 'verse', 'marin', 'cedar'])],
    [/(^|[/_.-])tts($|[/_.-]|\d)/i, speaks(OPENAI_VOICES)]
  ],
  groq: [
    [/diariz/i, {}],
    LISTENS_BY_NAME,
    [/^playai-tts-arabic/, speaks(['Ahmad-PlayAI', 'Amira-PlayAI', 'Khalid-PlayAI', 'Nasser-PlayAI'])],
    [/^playai-tts/, speaks(PLAYAI_VOICES.map((name) => `${name}-PlayAI`))],
    [/^canopylabs\/orpheus-v1-english/, speaks(['troy', 'autumn', 'diana', 'hannah', 'austin', 'daniel'], ORPHEUS)],
    [/^canopylabs\/orpheus/, speaks(['troy'], ORPHEUS)]
  ]
}

/** What an online model can do; empty for one that is not a voice model Mousse can use. Needs no sign-in or network. */
export function onlineVoiceAbility(providerId: string, modelId: string): VoiceAbility {
  const known = Object.hasOwn(UNSAID, providerId) ? UNSAID[providerId]! : []
  return known.find(([name]) => name.test(modelId))?.[1] ?? {}
}
