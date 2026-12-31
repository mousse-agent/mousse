import { isSpeechProvider } from './speechProviders'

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
  /** It turns sound into words. */
  listen?: true
  speak?: SpeakAbility
}

/**
 * What a model costs in US dollars, as its provider's own list says: `listen` per hour of sound, `speak` per character.
 * `varies` when it charges by what comes out, which nobody knows before. Absent where the list says nothing.
 */
export interface VoicePrices {
  listen?: number | 'varies'
  speak?: number | 'varies'
}

/** One online voice model on offer. */
export interface VoiceModel {
  providerId: string
  providerLabel: string
  modelId: string
  label: string
  can: VoiceAbility
  price?: VoicePrices
  /** Its server does not say what the model does, so `can` allows both and the person decides. */
  unsaid?: true
  /**
   * How the last read of its provider's list of speech models went: `denied` when the provider refused the key its list,
   * `failed` when no list came. Absent for a provider without such a list.
   */
  list?: 'ok' | 'denied' | 'failed'
}

export function isElevenVoiceId(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('sk_') && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

/** `asked` when the model has that voice, otherwise its default. */
export function voiceOf(speak: SpeakAbility, asked: string | undefined, providerId?: string): string | undefined {
  // The speech key may synthesize a saved clone without permission to list it.
  if (providerId === 'speech-elevenlabs' && asked !== undefined) return asked
  // With nothing known about the model, a voice saved while it was known still goes with the request.
  if (speak === UNSAID_VOICE_ABILITY.speak) return asked
  return asked && speak.voices.some((voice) => voice.id === asked) ? asked : speak.defaultVoice
}

/** OpenAI's `/audio/speech` input limit; longer text is sent in several requests. */
export const PROVIDER_TTS_MAX_CHARS = 4096

export const LISTENS: VoiceAbility = { listen: true }

/** A voice as a model list names it: the name it is asked for by, with a readable one where the list gives that too. */
export type VoiceName = string | { id: string; name: string }

/** Turns text into sound with these voices, the first one by default; no names when the model names none. */
export const speaks = (names: readonly VoiceName[], limits: Pick<SpeakAbility, 'maxChars' | 'format'> = {}): VoiceAbility => ({
  speak: {
    voices: names.map((voice) => {
      if (typeof voice !== 'string') return { id: voice.id, label: voice.name }
      const name = voice.replace(/-PlayAI$/, '')
      return { id: voice, label: /^[a-z]+$/.test(name) ? name.charAt(0).toUpperCase() + name.slice(1) : name }
    }),
    ...(names[0] ? { defaultVoice: typeof names[0] === 'string' ? names[0] : names[0].id } : {}),
    maxChars: PROVIDER_TTS_MAX_CHARS,
    format: 'mp3',
    ...limits
  }
})

/** A model nothing is known about: it may do either, and names no voices. */
export const UNSAID_VOICE_ABILITY: VoiceAbility = { ...LISTENS, ...speaks([]) }

/** An ability read back from disk: what is damaged in it is left out, so a damaged file never stops a request. */
export function savedVoiceAbility(value: unknown): VoiceAbility {
  const { listen, speak } = (value ?? {}) as { listen?: unknown; speak?: Partial<Record<keyof NonNullable<VoiceAbility['speak']>, unknown>> | null }
  if (!Array.isArray(speak?.voices)) return listen ? LISTENS : {}
  const voices = (speak.voices as (Partial<Voice> | null)[]).flatMap((voice) =>
    typeof voice?.id === 'string' ? [{ ...voice, id: voice.id, label: typeof voice.label === 'string' ? voice.label : voice.id }] : []
  )
  const defaultVoice = voices.find((voice) => voice.id === speak.defaultVoice)?.id ?? voices[0]?.id
  return {
    ...(listen ? LISTENS : {}),
    speak: {
      voices,
      ...(defaultVoice ? { defaultVoice } : {}),
      ...(typeof speak.maxChars === 'number' && speak.maxChars >= 1 ? { maxChars: speak.maxChars } : {}),
      ...(speak.format === 'wav' || speak.format === 'mp3' ? { format: speak.format } : {})
    }
  }
}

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

/** What the usual names of voice models mean on a server that lists only names; undefined for any other name. */
export function voiceAbilityByName(modelId: string): VoiceAbility | undefined {
  if (LISTENS_BY_NAME[0].test(modelId)) return LISTENS
  // OpenAI's own model names, which its imitators answer to as well.
  const openAi = /^(tts-1|gpt-4o-mini-tts)/.test(modelId) ? UNSAID.openai!.find(([name]) => name.test(modelId)) : undefined
  return openAi?.[1] ?? (/(^|[/_.-])(tts($|[/_.-]|\d)|kokoro|orpheus|piper)/i.test(modelId) ? speaks([]) : undefined)
}

/** Whether a listed model is known to be for speech (it only listens or speaks), by its server's list or its name. */
export const isSpeechModel = (model: { id: string; speech?: true }): boolean => Boolean(model.speech || voiceAbilityByName(model.id))

/** The first model a chat may start on by itself: not one known to be for speech, which can still be picked by hand. */
export function firstChatModel<T extends { id: string; speech?: true }>(models: readonly T[]): T | undefined {
  return models.find((model) => !isSpeechModel(model))
}

/** Providers whose own list says what each model does: OpenRouter, and every address the person added. */
export function listsItsVoiceModels(providerId: string): boolean {
  return isSpeechProvider(providerId) || providerId === 'openrouter' || providerId.startsWith('local-')
}

const told = new Map<string, VoiceAbility>()
const toldKey = (providerId: string, modelId: string): string => `${providerId}\n${modelId}`

/** Keeps what a provider's list said about a model, for `onlineVoiceAbility` in this window. */
export function tellVoiceAbility(providerId: string, modelId: string, can: VoiceAbility): void {
  if (listsItsVoiceModels(providerId)) told.set(toldKey(providerId, modelId), can)
}

/**
 * What an online model can do; empty for one that is not a voice model Mousse can use. Needs no sign-in or network: a
 * model of a provider that says so itself, not heard of yet in this window, may do either.
 */
export function onlineVoiceAbility(providerId: string, modelId: string): VoiceAbility {
  if (listsItsVoiceModels(providerId)) return told.get(toldKey(providerId, modelId)) ?? UNSAID_VOICE_ABILITY
  const known = Object.hasOwn(UNSAID, providerId) ? UNSAID[providerId]! : []
  return known.find(([name]) => name.test(modelId))?.[1] ?? {}
}
