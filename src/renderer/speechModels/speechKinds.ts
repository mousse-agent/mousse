import { LOCAL_STT_MODELS, RECOMMENDED_STT_MODEL_ID, type DictationSelection, type LocalSttModelId } from '../../shared/dictation'
import type { LocalModelManifest, LocalModelStatus } from '../../shared/localModels'
import { LOCAL_TTS_MODELS, RECOMMENDED_TTS_MODEL_ID, type LocalTtsModelId, type ReadAloudSelection } from '../../shared/readAloud'
import type { PhoneSpeechKind } from '../../shared/speechRelay'
import type { VoiceAbility } from '../../shared/voiceModels'
import { useDictationStore } from '../dictation/dictationStore'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { useSpeechPreferences } from '../speech/speechPreferences'

export type SpeechSelection = DictationSelection | ReadAloudSelection

/** This computer's downloadable models of one kind. */
export interface LocalModelApi {
  list(): Promise<LocalModelStatus[]>
  download(modelId: string): Promise<LocalModelStatus>
  cancelDownload(modelId: string): Promise<unknown>
  /** Deletes the files, stops an engine that uses them, and clears the choice when it was this model. */
  remove(modelId: string): Promise<LocalModelStatus>
  onStatus(listener: (status: LocalModelStatus) => void): () => void
}

/** All that listening and speaking do not share, for the page and the model window that serve both. */
export interface SpeechKindParts {
  what: keyof VoiceAbility
  manifests: readonly LocalModelManifest[]
  recommended: string
  api: LocalModelApi
  /** The model of this computer or a provider; another computer's comes from the speech preferences. */
  selection(): SpeechSelection | null
  select(selection: SpeechSelection): void
  setNode(node: string | null): void
  /** Whether a recording or a message waits for a model to be chosen. */
  waiting(): boolean
  openWindow(): void
  closeWindow(): void
  /** Closes the window and goes on with what waited for a choice. */
  chosen(): void
}

export const SPEECH_KINDS: Record<PhoneSpeechKind, SpeechKindParts> = {
  dictation: {
    what: 'listen',
    manifests: LOCAL_STT_MODELS,
    recommended: RECOMMENDED_STT_MODEL_ID,
    api: {
      list: () => window.mousse.dictation.localModels(),
      download: (modelId) => window.mousse.dictation.downloadLocalModel(modelId as LocalSttModelId),
      cancelDownload: (modelId) => window.mousse.dictation.cancelLocalModelDownload(modelId as LocalSttModelId),
      remove: (modelId) => useDictationStore.getState().deleteLocalModel(modelId as LocalSttModelId),
      onStatus: (listener) => window.mousse.dictation.onLocalModelStatus(listener)
    },
    selection: () => useDictationStore.getState().selection,
    select: (selection) => useDictationStore.getState().setSelection(selection as DictationSelection),
    setNode: (node) => useSpeechPreferences.getState().setDictationNode(node),
    waiting: () => useDictationStore.getState().onConfirmed !== null,
    openWindow: () => useDictationStore.getState().openPicker(),
    closeWindow: () => useDictationStore.getState().closePicker(),
    chosen: () => useDictationStore.getState().confirmPicker()
  },
  readAloud: {
    what: 'speak',
    manifests: LOCAL_TTS_MODELS,
    recommended: RECOMMENDED_TTS_MODEL_ID,
    api: {
      list: () => window.mousse.readAloud.localModels(),
      download: (modelId) => window.mousse.readAloud.downloadLocalModel(modelId as LocalTtsModelId),
      cancelDownload: (modelId) => window.mousse.readAloud.cancelLocalModelDownload(modelId as LocalTtsModelId),
      remove: (modelId) => useReadAloudStore.getState().deleteLocalModel(modelId as LocalTtsModelId),
      onStatus: (listener) => window.mousse.readAloud.onLocalModelStatus(listener)
    },
    selection: () => useReadAloudStore.getState().selection,
    select: (selection) => useReadAloudStore.getState().setSelection(selection as ReadAloudSelection),
    setNode: (node) => useSpeechPreferences.getState().setReadAloudNode(node),
    waiting: () => useReadAloudStore.getState().pending !== null,
    openWindow: () => useReadAloudStore.getState().openPicker(),
    closeWindow: () => useReadAloudStore.getState().closePicker(),
    chosen: () => useReadAloudStore.getState().confirmPicker()
  }
}
