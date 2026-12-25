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

/** A window's own methods. The phone has only `VOICE_LEARNING_REMOTE_METHODS`: what was learned stays on the computer. */
export const VOICE_LEARNING_METHODS = ['voiceLearning.get', 'voiceLearning.set', 'voiceLearning.terms', 'voiceLearning.remove', 'voiceLearning.reset'] as const
export type VoiceLearningMethod = (typeof VOICE_LEARNING_METHODS)[number]

export const VOICE_LEARNING_REMOTE_METHODS = { get: 'speech.learning', set: 'speech.setLearning' } as const

/** `voiceLearning.terms`: `active` is what voice chat writes now (empty while off); `learned` is everything kept. */
export interface VoiceLearningTerms {
  active: LearnedTerm[]
  learned: LearnedTerm[]
}

/** What a phone is answered: the state, or a refusal with the state that holds now. */
export type VoiceLearningAnswer =
  | ({ ok: true } & VoiceLearningState)
  | { ok: false; code: 'conflict' | 'invalid'; error: string; data?: { state: VoiceLearningState } }
