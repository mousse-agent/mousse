import { normalizeVocabulary, type DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import type { LiveWords } from '../dictation/liveWords'
import { applyVocabularyReplacements } from '../dictation/postProcess'
import { writeSoundAlikeNames } from '../dictation/soundAlikeNames'
import { currentSpeechPreferences } from '../speech/speechPreferences'
import { learnedNames } from './learnedNames'

/**
 * The names a voice turn may write: the person's own list, then `learned`, names found in earlier voice turns. The own
 * list wins where both have a name or a spelling. Dictation never uses `learned`.
 */
export function voiceNames(learned: readonly DictationVocabularyTerm[] = []): DictationVocabularyTerm[] {
  const own = currentSpeechPreferences().vocabulary
  const taken = new Set(own.flatMap(({ term, soundsLike }) => [term, ...soundsLike]).map((spelling) => spelling.toLowerCase()))
  const more = learned.map(({ term, soundsLike }) => ({ term, soundsLike: soundsLike.filter((spelling) => !taken.has(spelling.toLowerCase())) }))
  return normalizeVocabulary([...own, ...more])
}

/**
 * A voice turn's text with those names. Nothing else changes: it is what the person said, not a dictated text. Only the
 * person's own names also replace names that sound the same; a learned one replaces just the spellings it was learned from.
 */
export function writeVoiceNames(text: string, learned: readonly DictationVocabularyTerm[] = learnedNames()): string {
  return writeSoundAlikeNames(applyVocabularyReplacements(text, voiceNames(learned)), voiceNames())
}

/** The words so far with the same names, so they do not change once more when the turn ends. */
export function writeVoiceWords(words: LiveWords): LiveWords {
  const text = writeVoiceNames(words.settled + words.open)
  const settled = writeVoiceNames(words.settled)
  // A name half settled is still open.
  return text.startsWith(settled) ? { settled, open: text.slice(settled.length) } : { settled: '', open: text }
}
