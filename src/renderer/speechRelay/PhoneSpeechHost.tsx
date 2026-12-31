import { useEffect } from 'react'
import type { DictationSelection, LocalSttModelId } from '../../shared/dictation'
import { DEFAULT_PILL_SETTINGS } from '../../shared/pill'
import type { LocalTtsModelId, ReadAloudSelection } from '../../shared/readAloud'
import type { PhoneSpeechKind } from '../../shared/speechRelay'
import { useDictationStore } from '../dictation/dictationStore'
import { warmLocalEngine as warmLocalDictation } from '../dictation/localEngine'
import { dictationWasChosen } from '../dictation/selection'
import { useComputersStore } from '../lib/computers'
import { synthesizeWithLocalModel, warmLocalEngine as warmLocalReadAloud } from '../readAloud/localEngine'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { remoteSpeechCall, sendRecording } from '../speech/remoteSpeechClient'
import { keepSpeechComputers } from '../speech/speechComputers'
import { currentSpeechPreferences, useSpeechPreferences, voiceFor } from '../speech/speechPreferences'
import { learnedNames } from '../voice/learnedNames'
import { writeVoiceNames, writeVoiceWords } from '../voice/voiceNames'
import { onlineVoiceModels } from '../speechModels/onlineVoiceModels'
import { useAppStore } from '../stores/appStore'
import { listenDictation } from './listenDictation'
import type { PhoneSpeechDeps } from './phoneSpeechJobs'
import { startPhoneSpeechHost, type SpeechHostRequest } from './startPhoneSpeechHost'

/** Keeps the online model used until now, and the one chosen instead, in this computer's own menu. */
function remember(kind: PhoneSpeechKind, ...selections: (DictationSelection | ReadAloudSelection | null)[]): void {
  for (const selection of selections)
    if (selection?.source === 'provider') useSpeechPreferences.getState().rememberOnline(kind, { providerId: selection.providerId, modelId: selection.modelId })
}

/** This window's models, choices and preferences, read fresh for every phone request. */
const windowDeps: PhoneSpeechDeps = {
  profileId: () => useAppStore.getState().profileId,
  dictationSelection: () => {
    const store = useDictationStore.getState()
    store.syncProfile(useAppStore.getState().profileId)
    return useDictationStore.getState().selection
  },
  // A model chosen on this computer runs on it, as one picked in its Settings does: no other computer runs speech for it then.
  setDictationSelection: (selection) => {
    remember('dictation', useDictationStore.getState().selection, selection)
    useDictationStore.getState().setSelection(selection)
    useSpeechPreferences.getState().setDictationNode(null)
  },
  dictationWasChosen: () => dictationWasChosen(useAppStore.getState().profileId),
  readAloudSelection: () => {
    const store = useReadAloudStore.getState()
    store.syncProfile(useAppStore.getState().profileId)
    return useReadAloudStore.getState().selection
  },
  setReadAloudSelection: (selection) => {
    remember('readAloud', useReadAloudStore.getState().selection, selection)
    useReadAloudStore.getState().setSelection(selection)
    useSpeechPreferences.getState().setReadAloudNode(null)
  },
  preferences: currentSpeechPreferences,
  voiceFor,
  // A device picks among models known to do this; which of the others do is decided on this computer.
  onlineModels: async (kind) => (await onlineVoiceModels(kind === 'dictation' ? 'listen' : 'speak')).filter((model) => !model.unsaid),
  localModels: (kind) => (kind === 'dictation' ? window.mousse.dictation.localModels() : window.mousse.readAloud.localModels()),
  download: (kind, modelId) =>
    kind === 'dictation'
      ? window.mousse.dictation.downloadLocalModel(modelId as LocalSttModelId)
      : window.mousse.readAloud.downloadLocalModel(modelId as LocalTtsModelId),
  cancelDownload: (kind, modelId) =>
    kind === 'dictation'
      ? window.mousse.dictation.cancelLocalModelDownload(modelId as LocalSttModelId)
      : window.mousse.readAloud.cancelLocalModelDownload(modelId as LocalTtsModelId),
  deleteModel: (kind, modelId) =>
    kind === 'dictation'
      ? useDictationStore.getState().deleteLocalModel(modelId as LocalSttModelId)
      : useReadAloudStore.getState().deleteLocalModel(modelId as LocalTtsModelId),
  setSpeed: (speed) => useSpeechPreferences.getState().setSpeed(speed),
  setDictationLanguage: (language) => useSpeechPreferences.getState().setDictationLanguage(language),
  setVoice: (selection, voice) => useSpeechPreferences.getState().setVoice(selection, voice),
  setRemoteModel: (node, kind, model) => useSpeechPreferences.getState().setRemoteModel(node, kind, model),
  // Read for every request, so a phone hears of the switch as soon as it is flipped here.
  processingCues: async () => (await window.mousse.settings.get()).pill?.voice?.processingCues ?? DEFAULT_PILL_SETTINGS.voice.processingCues,
  onLocalStatus: (kind, listener) =>
    kind === 'dictation' ? window.mousse.dictation.onLocalModelStatus(listener) : window.mousse.readAloud.onLocalModelStatus(listener),
  listen: (...args) => {
    // Loads this profile's preferences, so a phone's dictation uses the vocabulary too.
    currentSpeechPreferences()
    return listenDictation(...args)
  },
  voiceNames: { learned: learnedNames, text: writeVoiceNames, words: writeVoiceWords },
  synthesizeLocal: synthesizeWithLocalModel,
  synthesizeProvider: (request) => window.mousse.readAloud.synthesizeWithProvider(request),
  warmLocal: (kind, modelId, voice) =>
    kind === 'dictation' ? warmLocalDictation(modelId as LocalSttModelId) : warmLocalReadAloud(modelId as LocalTtsModelId, voice),
  // A phone uses the computer this window runs speech on ("Run on"), as this window does.
  route: {
    call: (node, method, params, options) => remoteSpeechCall(node, method, params, options),
    listen: (node, about, onWords) => sendRecording(node, about, onWords),
    name: (node) => useComputersStore.getState().byNode[node]?.name ?? 'the computer chosen to run speech'
  }
}

const request: SpeechHostRequest = (method, params) => window.mousse.platformRequest.request(method, params ?? {})

/** Keeps this window at normal priority while it works for another device, even when it is hidden. */
const working = (busy: boolean): void => {
  void window.mousse.speech.setWorking(busy).catch(() => undefined)
}

/**
 * Mounted once at the app root: lets paired phones dictate and hear messages with this window's
 * speech models, and keeps the computers chosen to run speech here right. Restarts when the window switches profile.
 */
export function PhoneSpeechHost() {
  const profileId = useAppStore((state) => state.profileId)
  useEffect(() => startPhoneSpeechHost(request, windowDeps, working), [profileId])
  useEffect(() => keepSpeechComputers(), [profileId])
  // Known before the first voice turn, here or from a phone.
  useEffect(() => { learnedNames() }, [])
  return null
}
