import { create } from 'zustand'
import { COHERE_LANGUAGES, findLocalSttModel } from '../../shared/dictation'
import { normalizeVocabulary, type DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import type { ReadAloudSelection } from '../../shared/readAloud'
import { voiceOf } from '../../shared/voiceModels'
import { isSpeechSpeed } from '../../shared/settings'
import {
  PHONE_SPEECH_KINDS,
  SPEECH_SPEEDS,
  type NamedSpeechModel,
  type PhoneSpeechKind,
  type SavedSpeechComputer,
  type SpeechComputerNow
} from '../../shared/speechRelay'
import { setLocalDictationOptions, setLocalDictationVocabulary } from '../dictation/localEngine'
import { chooseTinyAsrLanguage } from '../dictation/tinyasrRecognizer'
import type { PostProcessOptions } from '../dictation/postProcess'
import { profilePreferenceKey } from '../lib/profilePreferences'
import { voiceAbility } from '../speechModels/voiceAbility'
import { useAppStore } from '../stores/appStore'
import { NODE_OF } from './speechRoute'

export { SPEECH_SPEEDS }

/** A model of another computer that this one asks for by name, with the label to show. */
export interface RemoteSpeechModel extends NamedSpeechModel {
  label: string
}

/** An online model picked before, which stays in the model menu; with `node`, one that computer is signed in to. */
export interface PickedOnlineModel {
  node?: string
  providerId: string
  modelId: string
}

/** The most online models of a kind the menu keeps. */
const MAX_PICKED = 6

/** How read aloud sounds, how dictation records, and remote speech routing, per profile (Settings, Speech). */
export interface SpeechPreferences {
  /** Read aloud pace; 1 is the model's normal speed. */
  speed: number
  /** Voice chosen for each read aloud model, keyed by `readAloudVoiceKey`. */
  voices: Record<string, string>
  /** Voice chat and meeting recording run the microphone through noise suppression. */
  reduceNoise: boolean
  /** Voice chat keeps the voice of whoever speaks first and turns other people's voices down. */
  isolateVoice: boolean
  /** Dictation on this computer turns other people's voices down. Off by default, for when others talk nearby. */
  dictationIsolateVoice: boolean
  /** Names dictation should write when it hears them. */
  vocabulary: DictationVocabularyTerm[]
  /** Language local dictation listens for: `'auto'` lets the model detect it, else a code from `DICTATION_LANGUAGES`. */
  dictationLanguage: string
  /** Dictation drops English hesitations ("um", "uh") when the language is English or detected. */
  dictationCleanUp: boolean
  /** Whether this computer serves TTS and STT requests from other connected computers and phones. */
  serveRemoteSpeech: boolean
  /** Node id of another computer to run Read aloud (TTS) on, or null to run on this computer. */
  readAloudNode: string | null
  /** Node id of another computer to run Dictation (STT) on, or null to run on this computer. */
  dictationNode: string | null
  /** The model asked for on each other computer, by its node id; without one that computer uses its own choice. */
  remoteModels: Record<string, Partial<Record<PhoneSpeechKind, RemoteSpeechModel>>>
  /** Online models picked before, the last one first. */
  pickedOnline: Partial<Record<PhoneSpeechKind, PickedOnlineModel[]>>
  /** The stable id of each computer named above, by its node id: how one that is paired again is known. */
  devices: Record<string, string>
  /** What each of them was last called, for when it is no longer listed. */
  names: Record<string, string>
  /** The computer that was chosen to run each kind and is no longer paired: chosen again once it is, unless something else was picked. */
  gone: Partial<Record<PhoneSpeechKind, string>>
}

export const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  speed: 1,
  voices: {},
  reduceNoise: true,
  isolateVoice: true,
  dictationIsolateVoice: false,
  vocabulary: [],
  dictationLanguage: 'auto',
  dictationCleanUp: true,
  serveRemoteSpeech: true,
  readAloudNode: null,
  dictationNode: null,
  remoteModels: {},
  pickedOnline: {},
  devices: {},
  names: {},
  gone: {}
}

const PREFERENCE_NAME = 'speech'

/** Language codes dictation can be set to, besides `'auto'`. */
export const DICTATION_LANGUAGES: readonly string[] = COHERE_LANGUAGES.map((entry) => entry.code)

function parseDictationLanguage(value: unknown): string {
  return typeof value === 'string' && DICTATION_LANGUAGES.includes(value) ? value : 'auto'
}

/** A dictation model choice, local or not; only a local one's model is looked up. */
type DictationChoice = { source: string; modelId?: string } | null | undefined

function localModel(selection: DictationChoice) {
  return selection?.source === 'local' && selection.modelId ? findLocalSttModel(selection.modelId) : undefined
}

/** Whether the chosen model takes a spoken language: local Cohere, Whisper and TinyASR models do. */
export function supportsDictationLanguage(selection: DictationChoice): boolean {
  const runtime = localModel(selection)?.runtime
  return runtime === 'cohere-asr' || runtime === 'whisper' || runtime === 'tinyasr'
}

/**
 * The languages the Language setting offers for the chosen model (`null`: Auto-detect and every
 * language in `DICTATION_LANGUAGES`) and the one it shows for the saved `language`. A TinyASR pack
 * cannot detect the language, so it offers only its own and shows the one it will use: the saved
 * one when it has it, else its first. The saved choice is left as it is for other models.
 */
export function dictationLanguageChoice(selection: DictationChoice, language: string): { codes: readonly string[] | null; value: string } {
  const model = localModel(selection)
  if (model?.runtime !== 'tinyasr') return { codes: null, value: language }
  return { codes: model.languages, value: chooseTinyAsrLanguage(model.languages, language === 'auto' ? null : language) }
}

/** Whether the chosen model knows English only, so everything it writes is English. */
export function isEnglishOnlyDictation(selection: DictationChoice): boolean {
  const languages = localModel(selection)?.compare?.languages
  return languages?.count === 1
}

/**
 * How finished dictation text is cleaned up. Fillers go only when the text is surely English: an
 * English-only model, or English chosen. A word such as "er" is real in German and Dutch.
 */
export function dictationPostProcessOptions(
  preferences: Pick<SpeechPreferences, 'vocabulary' | 'dictationLanguage' | 'dictationCleanUp'>,
  selection?: DictationChoice
): PostProcessOptions {
  // The saved language counts only for a model that takes it: Parakeet v3 ignores it and may hear German.
  const english = isEnglishOnlyDictation(selection) || (supportsDictationLanguage(selection) && preferences.dictationLanguage === 'en')
  return { vocabulary: preferences.vocabulary, stripFillers: preferences.dictationCleanUp && english }
}

/** Sends the parts of `preferences` the local speech engine uses to it. */
function syncLocalEngine(preferences: SpeechPreferences): void {
  setLocalDictationVocabulary(preferences.vocabulary)
  setLocalDictationOptions({ language: preferences.dictationLanguage })
}

function parseNodeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseRemoteModel(value: unknown): RemoteSpeechModel | null {
  const { model, label, voice } = (value ?? {}) as { model?: Record<string, unknown>; label?: unknown; voice?: unknown }
  if (typeof model?.modelId !== 'string' || !model.modelId || typeof label !== 'string') return null
  const rest = { label, ...(typeof voice === 'string' && voice ? { voice } : {}) }
  if (model.source === 'local') return { model: { source: 'local', modelId: model.modelId }, ...rest }
  if (model.source !== 'provider' || typeof model.providerId !== 'string' || !model.providerId) return null
  return { model: { source: 'provider', providerId: model.providerId, modelId: model.modelId }, ...rest }
}

function parseRemoteModels(value: unknown): SpeechPreferences['remoteModels'] {
  const byNode: SpeechPreferences['remoteModels'] = {}
  if (!value || typeof value !== 'object') return byNode
  for (const [node, kinds] of Object.entries(value as Record<string, Record<string, unknown> | null>)) {
    for (const kind of PHONE_SPEECH_KINDS) {
      const model = parseRemoteModel(kinds?.[kind])
      if (model) byNode[node] = { ...byNode[node], [kind]: model }
    }
  }
  return byNode
}

function parsePickedOnline(value: unknown): SpeechPreferences['pickedOnline'] {
  const byKind: SpeechPreferences['pickedOnline'] = {}
  for (const kind of PHONE_SPEECH_KINDS) {
    const models = (value as Partial<Record<PhoneSpeechKind, unknown>> | null | undefined)?.[kind]
    if (!Array.isArray(models)) continue
    byKind[kind] = (models as (Partial<Record<keyof PickedOnlineModel, unknown>> | null)[]).slice(0, MAX_PICKED).flatMap((model) => {
      if (typeof model?.providerId !== 'string' || typeof model.modelId !== 'string') return []
      return [{ providerId: model.providerId, modelId: model.modelId, ...(typeof model.node === 'string' ? { node: model.node } : {}) }]
    })
  }
  return byKind
}

function parseNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1])))
}

/** Where a saved computer is now, with its name while it is listed. */
export type NamedSpeechComputer = SpeechComputerNow & { name?: string }

/** Every other computer `preferences` name, with its stable id where that is known. */
export function savedSpeechComputers(preferences: SpeechPreferences): SavedSpeechComputer[] {
  const { readAloudNode, dictationNode, gone, remoteModels, pickedOnline, devices } = preferences
  const picked = Object.values(pickedOnline).flatMap((models) => models.map((model) => model.node))
  const nodes = new Set([readAloudNode, dictationNode, ...Object.values(gone), ...Object.keys(remoteModels), ...picked])
  return [...nodes].flatMap((node) => (node ? [{ node, ...(devices[node] ? { device: devices[node] } : {}) }] : []))
}

/**
 * `preferences` with each saved computer as it is now: one paired again under a new id is followed there, and one that is
 * no longer paired runs nothing until it is paired again: a local model of this computer goes on meanwhile, an online one
 * does not (`speechNode`). One whose place is not known stays.
 */
export function followSpeechComputers(preferences: SpeechPreferences, computers: readonly NamedSpeechComputer[]): SpeechPreferences {
  const next = { ...preferences, remoteModels: { ...preferences.remoteModels }, devices: { ...preferences.devices }, names: { ...preferences.names }, gone: { ...preferences.gone } }
  for (const { node, now, device, name } of computers) {
    if (now && now !== node) {
      const models = next.remoteModels[node]
      if (models) next.remoteModels[now] = { ...models, ...next.remoteModels[now] }
      delete next.remoteModels[node]
      delete next.devices[node]
      delete next.names[node]
      next.pickedOnline = Object.fromEntries(Object.entries(next.pickedOnline).map(([kind, models]) => [kind, models.map((model) => (model.node === node ? { ...model, node: now } : model))]))
    }
    if (device) next.devices[now ?? node] = device
    if (name) next.names[now ?? node] = name
    for (const kind of PHONE_SPEECH_KINDS) {
      if (now === undefined || (next[NODE_OF[kind]] ?? next.gone[kind]) !== node) continue
      next[NODE_OF[kind]] = now
      if (now) delete next.gone[kind]
      else next.gone[kind] = node
    }
  }
  return JSON.stringify(next) === JSON.stringify(preferences) ? preferences : next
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
  const dictationIsolateVoice =
    typeof record.dictationIsolateVoice === 'boolean'
      ? record.dictationIsolateVoice
      : DEFAULT_SPEECH_PREFERENCES.dictationIsolateVoice
  const serveRemoteSpeech =
    typeof record.serveRemoteSpeech === 'boolean' ? record.serveRemoteSpeech : DEFAULT_SPEECH_PREFERENCES.serveRemoteSpeech
  return {
    speed,
    voices,
    reduceNoise,
    isolateVoice,
    dictationIsolateVoice,
    vocabulary: normalizeVocabulary(record.vocabulary),
    dictationLanguage: parseDictationLanguage(record.dictationLanguage),
    dictationCleanUp: typeof record.dictationCleanUp === 'boolean' ? record.dictationCleanUp : DEFAULT_SPEECH_PREFERENCES.dictationCleanUp,
    serveRemoteSpeech,
    readAloudNode: parseNodeId(record.readAloudNode),
    dictationNode: parseNodeId(record.dictationNode),
    remoteModels: parseRemoteModels(record.remoteModels),
    pickedOnline: parsePickedOnline(record.pickedOnline),
    devices: parseNames(record.devices),
    names: parseNames(record.names),
    gone: parseNames(record.gone)
  }
}

export function readAloudVoiceKey(selection: ReadAloudSelection): string {
  return selection.source === 'local' ? `local:${selection.modelId}` : `provider:${selection.providerId}:${selection.modelId}`
}

/** The voice read aloud uses with `selection`: the saved choice when the model still has it, else the default. */
export function voiceFor(preferences: SpeechPreferences, selection: ReadAloudSelection): string | undefined {
  const { speak } = voiceAbility(selection)
  return speak && voiceOf(speak, preferences.voices[readAloudVoiceKey(selection)], selection.source === 'provider' ? selection.providerId : undefined)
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
  setDictationIsolateVoice: (dictationIsolateVoice: boolean) => void
  setVocabulary: (vocabulary: readonly DictationVocabularyTerm[]) => void
  setDictationLanguage: (dictationLanguage: string) => void
  setDictationCleanUp: (dictationCleanUp: boolean) => void
  setServeRemoteSpeech: (serveRemoteSpeech: boolean) => void
  setReadAloudNode: (node: string | null) => void
  setDictationNode: (node: string | null) => void
  setRemoteModel: (node: string, kind: PhoneSpeechKind, model: RemoteSpeechModel | null) => void
  rememberOnline: (kind: PhoneSpeechKind, model: PickedOnlineModel) => void
  /** Takes in where the saved computers are now (`followSpeechComputers`). */
  followComputers: (computers: readonly NamedSpeechComputer[]) => void
}

export const useSpeechPreferences = create<SpeechPreferencesState>((set, get) => {
  const update = (change: Partial<SpeechPreferences>): void => {
    const profileId = useAppStore.getState().profileId
    get().syncProfile(profileId)
    const preferences = { ...get().preferences, ...change }
    save(profileId, preferences)
    set({ preferences })
    syncLocalEngine(preferences)
  }

  /** A computer, or this one, picked by the person: the one that went is not waited for any more. */
  const choose = (kind: PhoneSpeechKind, node: string | null): void =>
    update({ [NODE_OF[kind]]: parseNodeId(node), gone: { ...get().preferences.gone, [kind]: undefined } })

  return {
    profileId: null,
    preferences: { ...DEFAULT_SPEECH_PREFERENCES },
    syncProfile: (profileId) => {
      followSettings()
      if (get().profileId === profileId) return
      const preferences = load(profileId)
      set({ profileId, preferences })
      syncLocalEngine(preferences)
      const revision = speedRevision
      // The speed saved in the profile's settings wins over this window's copy, unless a newer change already arrived.
      void window.mousse?.settings?.get?.()?.then((settings) => {
        if (get().profileId !== profileId || speedRevision !== revision) return
        if (isSpeechSpeed(settings?.speech?.speed)) return takeSettingsSpeed(settings)
        // A speed chosen before it was saved in settings is seeded there once, so the voice settings tools step from it.
        const current = get().preferences.speed
        if (settings && current !== DEFAULT_SPEECH_PREFERENCES.speed && isSpeechSpeed(current))
          void window.mousse?.settings?.set({ speech: { speed: current } })?.catch(() => {})
      }, () => {})
    },
    setSpeed: (speed) => {
      update({ speed })
      // Bumped after update so any syncProfile settings.get() kicked off inside update cannot overwrite this speed.
      speedRevision += 1
      // Saved in the profile's settings too: every window follows it, and the voice settings tools read it.
      if (isSpeechSpeed(speed)) void window.mousse?.settings?.set({ speech: { speed } })?.catch(() => {})
    },
    setVoice: (selection, voice) => update({ voices: { ...get().preferences.voices, [readAloudVoiceKey(selection)]: voice } }),
    setReduceNoise: (reduceNoise) => update({ reduceNoise }),
    setIsolateVoice: (isolateVoice) => update({ isolateVoice }),
    setDictationIsolateVoice: (dictationIsolateVoice) => update({ dictationIsolateVoice }),
    setVocabulary: (vocabulary) => update({ vocabulary: normalizeVocabulary(vocabulary) }),
    setDictationLanguage: (dictationLanguage) => update({ dictationLanguage: parseDictationLanguage(dictationLanguage) }),
    setDictationCleanUp: (dictationCleanUp) => update({ dictationCleanUp }),
    setServeRemoteSpeech: (serveRemoteSpeech) => update({ serveRemoteSpeech }),
    setReadAloudNode: (node) => choose('readAloud', node),
    setDictationNode: (node) => choose('dictation', node),
    followComputers: (computers) => {
      const { preferences } = get()
      const next = followSpeechComputers(preferences, computers)
      if (next !== preferences) update(next)
    },
    setRemoteModel: (node, kind, model) => {
      const { remoteModels } = get().preferences
      update({ remoteModels: { ...remoteModels, [node]: { ...remoteModels[node], [kind]: model ?? undefined } } })
    },
    rememberOnline: (kind, model) => {
      const { pickedOnline } = get().preferences
      const others = (pickedOnline[kind] ?? []).filter((entry) => entry.node !== model.node || entry.providerId !== model.providerId || entry.modelId !== model.modelId)
      update({ pickedOnline: { ...pickedOnline, [kind]: [model, ...others].slice(0, MAX_PICKED) } })
    }
  }
})

// Every window keeps its own copy: take another window's save at once, so turning off the speech
// service (or any other change) holds in a window that serves speech jobs too.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    const { profileId } = useSpeechPreferences.getState()
    if (!profileId || event.key !== profilePreferenceKey(profileId, PREFERENCE_NAME)) return
    speedRevision += 1
    const preferences = load(profileId)
    useSpeechPreferences.setState({ preferences })
    syncLocalEngine(preferences)
  })
}

let followingSettings = false
let speedRevision = 0

/**
 * Takes the read aloud speed from the profile's settings (`speech.speed`) into this window's preferences, so a change
 * made in another window, or by an agent's `voice_settings_set`, applies at the next spoken chunk.
 */
export function takeSettingsSpeed(settings: { speech?: { speed?: unknown } } | null | undefined): void {
  const speed = settings?.speech?.speed
  if (!isSpeechSpeed(speed)) return
  speedRevision += 1
  const state = useSpeechPreferences.getState()
  if (state.preferences.speed === speed) return
  const preferences = { ...state.preferences, speed }
  if (state.profileId) save(state.profileId, preferences)
  useSpeechPreferences.setState({ preferences })
}

/** Listens for settings changes once per window. */
function followSettings(): void {
  if (followingSettings || typeof window === 'undefined') return
  const settings = window.mousse?.settings
  if (!settings?.onChanged) return
  followingSettings = true
  settings.onChanged(takeSettingsSpeed)
}

/** The current profile's preferences, loaded on first use. */
export function currentSpeechPreferences(): SpeechPreferences {
  const store = useSpeechPreferences.getState()
  store.syncProfile(useAppStore.getState().profileId)
  return useSpeechPreferences.getState().preferences
}
