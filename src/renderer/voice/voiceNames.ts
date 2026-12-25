import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import type { LiveWords } from '../dictation/liveWords'
import { applyVocabularyReplacements } from '../dictation/postProcess'
import { writeSoundAlikeNames } from '../dictation/soundAlikeNames'
import { letters } from '../dictation/vocabularyRescoring'
import { currentSpeechPreferences } from '../speech/speechPreferences'
import { learnedNames } from './learnedNames'

/**
 * A voice turn's text with the names the person listed, then with `learned` ones, found in earlier voice turns. Nothing
 * else changes: it is what the person said, not a dictated text. A learned name replaces only the spellings it was learned
 * from, and none that the person's own list has, as a name or as a spelling. Dictation never uses `learned`.
 * `used` gets the learned names written in it.
 */
export function writeVoiceNames(text: string, learned: readonly DictationVocabularyTerm[] = learnedNames(), used?: Set<DictationVocabularyTerm>): string {
  const own = currentSpeechPreferences().vocabulary
  const taken = new Set(own.flatMap(({ term, soundsLike }) => [term, ...soundsLike]).map(letters))
  const more = learned.map(({ term, soundsLike }) => ({ term, soundsLike: soundsLike.filter((spelling) => !taken.has(letters(spelling))) }))
  return writeSoundAlikeNames(applyVocabularyReplacements(text, own, more, (index) => used?.add(learned[index])), own)
}

/** The words so far with the same names, so they do not change once more when the turn ends. */
export function writeVoiceWords(words: LiveWords, learned: readonly DictationVocabularyTerm[] = learnedNames(), used?: Set<DictationVocabularyTerm>): LiveWords {
  const text = writeVoiceNames(words.settled + words.open, learned, used)
  // Not `used`: these words are the start of `text`, or are not sent.
  const settled = writeVoiceNames(words.settled, learned)
  // A name half settled is still open.
  return text.startsWith(settled) ? { settled, open: text.slice(settled.length) } : { settled: '', open: text }
}
