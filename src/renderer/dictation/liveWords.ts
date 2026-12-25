import type { SentWords } from '../../shared/recordingSender'

/**
 * The words of a recording while the person still speaks. `settled + open` is the whole text so far, spaces included:
 * `settled` is drawn as text, `open` may still become other words and is drawn dimmed.
 */
export type LiveWords = SentWords

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

/** The words with where each starts, lower case and without punctuation: "Hello," and "hello" are the same word. */
function wordsOf(text: string): Array<{ word: string; index: number }> {
  return Array.from(words.segment(text)).filter(({ isWordLike }) => isWordLike).map(({ segment, index }) => ({ word: segment.toLowerCase(), index }))
}

/** How much of `now`, from its start, says the same words as `before`: what two hearings of the same speech agree on. */
export function agreedLength(before: string, now: string): number {
  const earlier = wordsOf(before)
  return wordsOf(now).find(({ word }, position) => word !== earlier[position]?.word)?.index ?? now.length
}
