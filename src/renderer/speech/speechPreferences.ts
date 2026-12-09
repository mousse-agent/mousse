import { create } from 'zustand'
import { normalizeVocabulary, type DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import { findLocalTtsModel, resolveProviderTtsVoice, type ReadAloudSelection } from '../../shared/readAloud'
import { SPEECH_SPEEDS } from '../../shared/speechRelay'
import { setLocalDictationVocabulary } from '../dictation/localEngine'
import { profilePreferenceKey } from '../lib/profilePreferences'
import { useAppStore } from '../stores/appStore'

export { SPEECH_SPEEDS }

/** How read aloud sounds, how dictation records, and remote speech routing, per profile (Settings, Speech). */
export interface SpeechPreferences {
  /** Read aloud pace; 1 is the model's normal speed. */
  speed: number
  /** Voice chosen for each read aloud model, keyed by `readAloudVoiceKey`. */
  voices: Record<string, string>
  /** Voice chat, and dictation on another computer, run the microphone through noise suppression. */
  reduceNoise: boolean
  /** Voice chat keeps the voice of whoever speaks first and turns other people's voices down. */
  isolateVoice: boolean
  /**
   * Dictation on this computer runs the microphone through noise suppression. Off by default: speech-to-text is most
   * accurate on the raw microphone, so this is for noisy rooms. Kept apart from `reduceNoise` so voice chat keeps it.
   */
  dictationReduceNoise: boolean
  /** Dictation on this computer turns other people's voices down. Off by default, for when others talk nearby. */
  dictationIsolateVoice: boolean
  /** Names local dictation should write when it hears them. */
  vocabulary: DictationVocabularyTerm[]
  /** Whether this computer serves TTS and STT requests from other connected computers and phones. */
  serveRemoteSpeech: boolean
  /** Node id of another computer to run Read aloud (TTS) on, or null to run on this computer. */
  readAloudNode: string | null
  /** Node id of another computer to run Dictation (STT) on, or null to run on this computer. */
  dictationNode: string | null
}

export const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  speed: 1,
  voices: {},
  reduceNoise: true,
  isolateVoice: true,
  dictationReduceNoise: false,
  dictationIsolateVoice: false,
  vocabulary: [],
  serveRemoteSpeech: true,
  readAloudNode: null,
  dictationNode: null
}

const PREFERENCE_NAME = 'speech'

function parseNodeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** Fills in defaults and drops values Mousse cannot use. */
export function parseSpeechPreferences(value: unknown): SpeechPreferences {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const speed = SPEECH_SPEEDS.find((option) => option === record.speed) ?? DEFAULT_SPEECH_PREFERENCES.speed
  const voices: Record<string, string> = {}
  if (record.voices && typeof record.voices === 'object') {
    for (const [key, voice] of Object.entries(record.voices as Record<string, unknown>)) {
      if (typeof voice === 'string' && voice) voices[key] = voice
    }
  }
  const reduceNoise = typeof record.reduceNoise === 'boolean' ? record.reduceNoise : DEFAULT_SPEECH_PREFERENCES.reduceNoise
  const isolateVoice = typeof record.isolateVoice === 'boolean' ? record.isolateVoice : DEFAULT_SPEECH_PREFERENCES.isolateVoice
  const flag = (key: 'dictationReduceNoise' | 'dictationIsolateVoice'): boolean =>
    typeof record[key] === 'boolean' ? (record[key] as boolean) : DEFAULT_SPEECH_PREFERENCES[key]
  const serveRemoteSpeech =
    typeof record.serveRemoteSpeech === 'boolean' ? record.serveRemoteSpeech : DEFAULT_SPEECH_PREFERENCES.serveRemoteSpeech
  return {
    speed,
    voices,
    reduceNoise,
    isolateVoice,
    dictationReduceNoise: flag('dictationReduceNoise'),
    dictationIsolateVoice: flag('dictationIsolateVoice'),
    vocabulary: normalizeVocabulary(record.vocabulary),
    serveRemoteSpeech,
    readAloudNode: parseNodeId(record.readAloudNode),
    dictationNode: parseNodeId(record.dictationNode)
  }
}

export function readAloudVoiceKey(selection: ReadAloudSelection): string {
  return selection.source === 'local' ? `local:${selection.modelId}` : `provider:${selection.providerId}:${selection.modelId}`
}

/** The voice read aloud uses with `selection`: the saved choice when the model still has it, else the default. */
export function voiceFor(preferences: SpeechPreferences, selection: ReadAloudSelection): string | undefined {
  const saved = preferences.voices[readAloudVoiceKey(selection)]
  if (selection.source === 'provider') return resolveProviderTtsVoice(selection.providerId, selection.modelId, saved)
  const model = findLocalTtsModel(selection.modelId)
  if (!model) return undefined
  return saved && model.voices.some((voice) => voice.id === saved) ? saved : model.defaultVoice
}

function load(profileId: string): SpeechPreferences {
  try {
    const raw = localStorage.getItem(profilePreferenceKey(profileId, PREFERENCE_NAME))
    return parseSpeechPreferences(raw ? JSON.parse(raw) : null)
  } catch {
    return { ...DEFAULT_SPEECH_PREFERENCES }
  }
}

function save(profileId: string, preferences: SpeechPreferences): void {
  try {
    localStorage.setItem(profilePreferenceKey(profileId, PREFERENCE_NAME), JSON.stringify(preferences))
  } catch {
    /* ignore quota / private mode */
  }
}

interface SpeechPreferencesState {
  profileId: string | null
  preferences: SpeechPreferences
  syncProfile: (profileId: string) => void
  setSpeed: (speed: number) => void
  setVoice: (selection: ReadAloudSelection, voice: string) => void
  setReduceNoise: (reduceNoise: boolean) => void
  setIsolateVoice: (isolateVoice: boolean) => void
  setDictationReduceNoise: (dictationReduceNoise: boolean) => void
  setDictationIsolateVoice: (dictationIsolateVoice: boolean) => void
  setVocabulary: (vocabulary: readonly DictationVocabularyTerm[]) => void
  setServeRemoteSpeech: (serveRemoteSpeech: boolean) => void
  setReadAloudNode: (node: string | null) => void
  setDictationNode: (node: string | null) => void
}

export const useSpeechPreferences = create<SpeechPreferencesState>((set, get) => {
  const update = (change: Partial<SpeechPreferences>): void => {
    const profileId = useAppStore.getState().profileId
    get().syncProfile(profileId)
    const preferences = { ...get().preferences, ...change }
    save(profileId, preferences)
    set({ preferences })
    setLocalDictationVocabulary(preferences.vocabulary)
  }

  return {
    profileId: null,
    preferences: { ...DEFAULT_SPEECH_PREFERENCES },
    syncProfile: (profileId) => {
      if (get().profileId === profileId) return
      const preferences = load(profileId)
      set({ profileId, preferences })
      setLocalDictationVocabulary(preferences.vocabulary)
    },
    setSpeed: (speed) => update({ speed }),
    setVoice: (selection, voice) => update({ voices: { ...get().preferences.voices, [readAloudVoiceKey(selection)]: voice } }),
    setReduceNoise: (reduceNoise) => update({ reduceNoise }),
    setIsolateVoice: (isolateVoice) => update({ isolateVoice }),
    setDictationReduceNoise: (dictationReduceNoise) => update({ dictationReduceNoise }),
    setDictationIsolateVoice: (dictationIsolateVoice) => update({ dictationIsolateVoice }),
    setVocabulary: (vocabulary) => update({ vocabulary: normalizeVocabulary(vocabulary) }),
    setServeRemoteSpeech: (serveRemoteSpeech) => update({ serveRemoteSpeech }),
    setReadAloudNode: (readAloudNode) => update({ readAloudNode: parseNodeId(readAloudNode) }),
    setDictationNode: (dictationNode) => update({ dictationNode: parseNodeId(dictationNode) })
  }
})

// Every window keeps its own copy: take another window's save at once, so turning off the speech
// service (or any other change) holds in a window that serves speech jobs too.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    const { profileId } = useSpeechPreferences.getState()
    if (!profileId || event.key !== profilePreferenceKey(profileId, PREFERENCE_NAME)) return
    const preferences = load(profileId)
    useSpeechPreferences.setState({ preferences })
    setLocalDictationVocabulary(preferences.vocabulary)
  })
}

/** The current profile's preferences, loaded on first use. */
export function currentSpeechPreferences(): SpeechPreferences {
  const store = useSpeechPreferences.getState()
  store.syncProfile(useAppStore.getState().profileId)
  return useSpeechPreferences.getState().preferences
}
