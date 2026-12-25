import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import { editDistance, letters, soundKey } from './vocabularyRescoring'

/**
 * Names from the vocabulary that a speech model wrote as another name that sounds the same: "Musaroni" for Mousseroni,
 * "Tail Skill" for Tailscale, "Open Code" for OpenCode. This works on the text, so it helps every model, also one that
 * takes no vocabulary. The model's own capital says that it heard a name, so "house" or "open code" never change.
 */

/** Shorter names sound like too many other words ("Cloud" and Claude): they need a "sounds like" spelling. */
const MIN_SOUND_LETTERS = 8
/** Most words the model may have made of one name. */
const MAX_WORDS = 3

interface Name {
  term: string
  letters: string
  sound: string
}

/** The consonant sounds, without an "r" that only colours the vowel before it: "super" and "supa" are the same. */
const nameSound = (text: string): string => soundKey(text.toLowerCase().replace(/([aeiou])r(?=[^aeiouyr\s]|$)/g, '$1'))
/** The vowel a name ends in is heard, and tells Maria from Mario; a silent "e" is not. */
const lastVowel = (word: string): string => /[aiouy]$/.exec(word)?.[0] ?? ''

function soundsAlike(heard: string, sound: string, name: Name): boolean {
  if (name.letters.length < MIN_SOUND_LETTERS || heard[0] !== name.letters[0] || lastVowel(heard) !== lastVowel(name.letters)) return false
  return sound === name.sound && editDistance(heard, name.letters) <= Math.round(name.letters.length * 0.3)
}

const WORD = /[\p{L}\p{N}]+/gu
const CAPITAL = /^\p{Lu}/u
/** What may stand around a name in a sentence. Anything else is an address, a path or a code name, written on purpose. */
const BEFORE = /(?:^|[\s(["'“‘–—])$/u
const AFTER = /^(?:['’]s)?[,.;:!?)\]"'”’…]*(?:[\s–—]|$)/u
/** German writes every noun with a capital, so there a capital does not say "name". */
const GERMAN = /(?:^|[^\p{L}])(?:und|der|das|ist|nicht|ich|ein|eine|einen|mit|auf|wir|sie|zu)(?=$|[^\p{L}])/u

export function writeSoundAlikeNames(text: string, vocabulary: readonly DictationVocabularyTerm[]): string {
  const listed = new Set(vocabulary.map(({ term }) => letters(term)))
  // Only names: written with a capital, as one word.
  const names = vocabulary.flatMap(({ term }): Name[] => {
    const key = letters(term)
    return /\p{Lu}/u.test(term) && /^[a-z]{4,}$/.test(key) && !/\s/u.test(term) ? [{ term, letters: key, sound: nameSound(key) }] : []
  })
  if (names.length === 0 || GERMAN.test(text)) return text
  const words = Array.from(text.matchAll(WORD), ({ 0: word, index }) => ({ word, start: index, end: index + word.length }))
  const startsSentence = (at: number): boolean => at === 0 || /[.!?…\n:"“]/u.test(text.slice(words[at - 1]!.end, words[at]!.start))
  let out = ''
  let copied = 0
  for (let at = 0; at < words.length; ) {
    let taken = 0
    for (let count = Math.min(MAX_WORDS, words.length - at); count > 0 && !taken; count--) {
      const span = words.slice(at, at + count)
      const { start } = span[0]!
      const { end } = span[count - 1]!
      if (!span.every(({ word }, index) => CAPITAL.test(word) && (index === 0 || text.slice(span[index - 1]!.end, span[index]!.start) === ' '))) continue
      if (!BEFORE.test(text.slice(0, start).slice(-1)) || !AFTER.test(text.slice(end, end + 12))) continue
      // Any first word has a capital: alone it is a name only when somebody is spoken to ("Musaroni, can you ...").
      if (count === 1 && startsSentence(at) && text[end] !== ',') continue
      const heard = letters(text.slice(start, end))
      // A word that is a term already stays, however much it sounds like another one.
      if (count === 1 && listed.has(heard)) continue
      const sound = nameSound(heard)
      // A word that brings the span no nearer to the name is a neighbour: "My" in "My Microsoft".
      const shorter = count > 1 ? [span.slice(1), span.slice(0, -1)].map((part) => letters(part.map(({ word }) => word).join(''))) : []
      const matches = names.filter((name) => name.letters === heard || (soundsAlike(heard, sound, name) &&
        shorter.every((part) => editDistance(part, name.letters) > editDistance(heard, name.letters))))
      if (matches.length !== 1) continue
      out += text.slice(copied, start) + matches[0]!.term
      copied = end
      taken = count
    }
    at += taken || 1
  }
  return out + text.slice(copied)
}
