import type { DictationSelection } from '../../shared/dictation'
import type { ReadAloudSelection } from '../../shared/readAloud'
import type { PhoneSpeechKind } from '../../shared/speechRelay'
import type { SpeechPreferences } from './speechPreferences'

/** Speech that runs on another connected computer: a model picked there. */
export interface RemoteSpeech {
  source: 'remote'
  node: string
}

/** Where dictation runs: a model on this computer or a provider, or another computer. */
export type DictationRoute = DictationSelection | RemoteSpeech

/** Where read aloud runs: a model on this computer or a provider, or another computer. */
export type ReadAloudRoute = ReadAloudSelection | RemoteSpeech

export const NODE_OF = { readAloud: 'readAloudNode', dictation: 'dictationNode' } as const satisfies Record<PhoneSpeechKind, keyof SpeechPreferences>

/** Why nothing runs while the picked computer is no longer paired. */
export const goneText = (name: string | undefined): string => `${name ?? 'That computer'} is no longer connected. Choose another model.`

export type SpeechComputers = Pick<SpeechPreferences, 'readAloudNode' | 'dictationNode' | 'gone'>

/**
 * The computer the choice is about: the one picked, or one picked that is no longer paired while this computer has no
 * local model to go on with. An online model from before that computer was picked is no choice for now: the voice or the
 * text would go to a service nobody picked for it.
 */
export function speechNode(kind: PhoneSpeechKind, preferences: SpeechComputers, selection: DictationSelection | ReadAloudSelection | null): string | null {
  return preferences[NODE_OF[kind]] ?? (selection?.source === 'local' ? null : (preferences.gone[kind] ?? null))
}

/**
 * Where speech runs, or null when a model has to be picked first. A chosen computer wins over this computer's model:
 * with one chosen, this computer needs no model of its own.
 */
export function speechRoute<T extends DictationSelection | ReadAloudSelection>(kind: PhoneSpeechKind, preferences: SpeechComputers, selection: T | null): T | RemoteSpeech | null {
  const node = preferences[NODE_OF[kind]]
  if (node) return { source: 'remote', node }
  return speechNode(kind, preferences, selection) ? null : selection
}
