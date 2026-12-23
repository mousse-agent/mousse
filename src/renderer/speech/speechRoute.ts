import type { DictationSelection } from '../../shared/dictation'
import type { ReadAloudSelection } from '../../shared/readAloud'

/** Speech that runs on another connected computer: the "Run on" choice in Settings, Speech. */
export interface RemoteSpeech {
  source: 'remote'
  node: string
  /** Uses that computer's own choice, also when this one asks it for another model (`remoteModels`). */
  ownChoice?: true
}

/** Where dictation runs: a model on this computer or a provider, or another computer. */
export type DictationRoute = DictationSelection | RemoteSpeech

/** Where read aloud runs: a model on this computer or a provider, or another computer. */
export type ReadAloudRoute = ReadAloudSelection | RemoteSpeech

/**
 * Where speech runs, or null when nothing is chosen yet. A chosen computer wins over this computer's model:
 * with one chosen, this computer needs no model of its own.
 */
export function speechRoute<T extends DictationSelection | ReadAloudSelection>(
  node: string | null | undefined,
  selection: T | null
): T | RemoteSpeech | null {
  return node ? { source: 'remote', node } : selection
}
