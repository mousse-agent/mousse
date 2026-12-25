import type { DictationVocabularyTerm } from './dictationVocabulary'

/**
 * Voice Learning (Settings, Labs): once a day what the person said in voice chat goes, as text, to the model they chose,
 * which finds words the recognizer got wrong. Typed and dictated messages and agents' replies are never sent. What it learns is written in place of the misheard words in voice chat only; dictation
 * and the person's own vocabulary never see it. No audio is read, kept or sent.
 */
export interface VoiceLearningModel {
  /** The provider entry (`instanceId`). */
  providerId: string
  modelId: string
  label: string
}

export interface VoiceLearningModelOption extends VoiceLearningModel {
  providerLabel: string
}

/** What `speech.learning` answers: the same on this computer's windows and on a paired phone. */
export interface VoiceLearningState {
  enabled: boolean
  /** Null until the person picks one. Nothing runs then, and no other model ever stands in for a chosen one. */
  model: VoiceLearningModel | null
  models: VoiceLearningModelOption[]
  /** Grows with every change, across restarts. */
  revision: number
}

/** A word Voice Learning writes, with the misheard spellings it replaces. */
export type LearnedTerm = DictationVocabularyTerm

/** `speech.setLearning`: `revision` is the one the person saw, so a late retry never undoes a newer choice. */
export interface VoiceLearningChange {
  revision: number
  enabled?: boolean
  model?: { providerId: string; modelId: string }
}
