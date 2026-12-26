import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import { writeSoundAlikeNames } from './soundAlikeNames'

/**
 * Deterministic clean-up of a finished transcript, with no model involved. Each stage is pure and
 * exported on its own; `postProcessTranscript` runs them in order. Running any stage twice gives
 * the same text as running it once.
 */

export interface PostProcessOptions {
  /** Terms whose "sounds like" spellings and casing are written as the term. */
  vocabulary?: readonly DictationVocabularyTerm[]
  /** Drop English hesitations ("um", "uh"). Off by default: only English dictation should. */
  stripFillers?: boolean
}

/** Credits a speech model trained on subtitled video invents for a pause, matched on letters and digits. */
const CREDITS = [
  'Thanks for watching',
  'Thank you for watching',
  'Thank you so much for watching',
  'Thanks for watching and see you next time',
  'Please subscribe',
  'Please like and subscribe',
  'Like and subscribe',
  'Subscribe to my channel',
  'Subtitles by the Amara.org community',
  'Subtitles by Amara.org',
  'Sous-titres réalisés par la communauté d\'Amara.org',
  'Untertitel der Amara.org-Community',
  'Продолжение следует'
]

/** Lower-case runs of letters and digits, joined by one space. */
function creditKey(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')
}

const CREDIT_KEYS = new Set(CREDITS.map(creditKey))

/**
 * Empty when the whole utterance is exactly a known hallucinated credit; otherwise `text`
 * unchanged. The same words inside a longer sentence stay.
 */
export function stripHallucinatedCredits(text: string): string {
  const key = creditKey(text)
  if (!key) return text
  if (CREDIT_KEYS.has(key)) return ''
  return text
}

const FILLERS = ['umm', 'uhh', 'erm', 'um', 'uh', 'er', 'ah']
const joinsWord = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}'’-]/u.test(char)
const isSpace = (char: string | undefined): boolean => char !== undefined && char !== '\n' && /\s/u.test(char)
const isUpper = (char: string): boolean => char !== char.toLowerCase() && char === char.toUpperCase()

function fillerAt(chars: readonly string[], start: number): number | null {
  if (start > 0 && joinsWord(chars[start - 1])) return null
  for (const word of FILLERS) {
    const end = start + word.length
    if (end > chars.length) continue
    let matches = true
    for (let index = 0; index < word.length; index += 1) {
      const char = chars[start + index]
      if (char !== word[index] && !(index === 0 && char === word[index].toUpperCase())) {
        matches = false
        break
      }
    }
    if (matches && !joinsWord(chars[end])) return end
  }
  return null
}

function skipSpaces(chars: readonly string[], index: number): number {
  while (isSpace(chars[index])) index += 1
  return index
}

function afterFiller(chars: readonly string[], end: number): number {
  let index = skipSpaces(chars, end)
  if (chars[index] === ',' || chars[index] === '…') index += 1
  else if (chars[index] === '.' && chars[index + 1] === '.' && chars[index + 2] === '.') index += 3
  return skipSpaces(chars, index)
}

function trimEnd(out: string, also = ''): string {
  let end = out.length
  while (end > 0 && (isSpace(out[end - 1]) || also.includes(out[end - 1]))) end -= 1
  return out.slice(0, end)
}

const sentenceStart = (out: string): boolean => out.length === 0 || '.!?\n'.includes(out[out.length - 1])

function needsSpace(out: string): boolean {
  const last = out[out.length - 1]
  if (last === undefined || '\n([{“‘'.includes(last)) return false
  if (last === '"') return out.length > 1 && !/\s/u.test(out[out.length - 2])
  return true
}

/**
 * Removes standalone English hesitations ("um", "umm", "uh", "uhh", "erm", "er", "ah"), lowercase
 * or with only a first capital, so "umbrella", "uh-huh" and "ER" stay. The comma or ellipsis after
 * a filler goes with it, and a filler that started a sentence hands its capital to the next word.
 */
export function stripFillerWords(text: string): string {
  const chars = Array.from(text)
  let out = ''
  let removed = false
  let capitalize = false
  for (let index = 0; index < chars.length; ) {
    const end = fillerAt(chars, index)
    if (end !== null) {
      out = trimEnd(out)
      if (!removed) capitalize = isUpper(chars[index]) && sentenceStart(out)
      index = afterFiller(chars, end)
      removed = true
      continue
    }
    const char = chars[index]
    index += 1
    if (removed) {
      if (isSpace(char)) continue
      if (char === '\n') {
        removed = false
        capitalize = false
        out += char
        continue
      }
      if ('.!?,'.includes(char) && sentenceStart(out)) continue
      removed = false
      const closing = '.,;:!?)]}”’…'.includes(char) || (char === '"' && !/[\p{L}\p{N}]/u.test(chars[index] ?? ''))
      if (closing) {
        out = trimEnd(out, ',')
        capitalize = false
      } else {
        if (needsSpace(out)) out += ' '
        if (capitalize) {
          capitalize = false
          out += char.toUpperCase()
          continue
        }
      }
    }
    out += char
  }
  return removed ? trimEnd(out, ',') : out
}

const RUN = /[^\s-]+/gu
const LEADING = /^[("'“‘[{¿¡]+/u
const TRAILING = /[)"'”’\]}.,;:!?…]+$/u

/**
 * Lower-case words of `text` with where each starts and ends: runs between spaces and hyphens,
 * without wrapping brackets, quotes or sentence punctuation. Symbols inside or after a word stay,
 * so "C#" and "C++" keep their keys and never match "C".
 */
function wordsOf(text: string): Array<{ key: string; start: number; end: number }> {
  const words: Array<{ key: string; start: number; end: number }> = []
  for (const match of text.matchAll(RUN)) {
    const lead = match[0].match(LEADING)?.[0].length ?? 0
    const core = match[0].slice(lead).replace(TRAILING, '')
    if (!/[\p{L}\p{N}]/u.test(core)) continue
    const start = match.index + lead
    words.push({ key: core.toLowerCase(), start, end: start + core.length })
  }
  return words
}

/**
 * Whether a term's casing is worth writing even without a "sounds like" spelling: capitals inside
 * a word ("PostHog", "iOS"), all capitals ("WSL", "GPU"), or several capitalised words. A plain
 * title-case word ("Effect") is not, so "side effect" stays.
 */
function distinctCasing(term: string): boolean {
  if (/\p{Lu}/u.test(term.slice(1).replace(/\s+\p{Lu}/gu, ' '))) return true
  const letters = term.replace(/[^\p{L}]/gu, '')
  if (letters.length > 0 && /\p{Lu}/u.test(term) && letters === letters.toUpperCase() && term.trim().length > 1) return true
  return /\s/u.test(term.trim()) && /\p{Lu}/u.test(term)
}

/**
 * Writes every "sounds like" spelling of a term as the term, and a term with distinctive casing in
 * its listed casing ("posthog" → "PostHog"), on whole words only, case-insensitively. Words of a
 * phrase may be split by spaces or hyphens. Longer phrases win. Punctuation around a match stays.
 * One pass over the words, so any list size works. `learned` terms come after `vocabulary` and replace their "sounds
 * like" spellings only; `used` gets the place in `learned` of each one written.
 */
export function applyVocabularyReplacements(
  text: string,
  vocabulary: readonly DictationVocabularyTerm[],
  learned: readonly DictationVocabularyTerm[] = [],
  used?: (index: number) => void
): string {
  const byPhrase = new Map<string, { term: string; learned?: number }>()
  let longest = 0
  const add = (phrase: string, term: string, learned?: number): void => {
    const words = wordsOf(phrase).map((word) => word.key)
    if (words.length === 0) return
    const key = words.join(' ')
    if (!byPhrase.has(key)) byPhrase.set(key, { term, learned })
    longest = Math.max(longest, words.length)
  }
  for (const { term, soundsLike } of vocabulary) {
    if (!term.trim()) continue
    for (const phrase of soundsLike) add(phrase, term)
    if (distinctCasing(term)) add(term, term)
  }
  learned.forEach(({ term, soundsLike }, index) => { for (const phrase of soundsLike) add(phrase, term, index) })
  if (byPhrase.size === 0 || !text) return text
  const words = wordsOf(text)
  let out = ''
  let copied = 0
  for (let index = 0; index < words.length; ) {
    let matched = 0
    let key = ''
    for (let count = 1; count <= longest && index + count <= words.length; count += 1) {
      const word = words[index + count - 1]
      if (count > 1 && !/^[\s-]+$/u.test(text.slice(words[index + count - 2].end, word.start))) break
      key = count === 1 ? word.key : `${key} ${word.key}`
      if (byPhrase.has(key)) matched = count
    }
    if (!matched) {
      index += 1
      continue
    }
    const first = words[index]
    const last = words[index + matched - 1]
    const found = byPhrase.get(words.slice(index, index + matched).map((word) => word.key).join(' '))!
    if (found.learned !== undefined) used?.(found.learned)
    out += text.slice(copied, first.start) + found.term
    copied = last.end
    index += matched
  }
  return out + text.slice(copied)
}

/**
 * Joins chunk transcripts with one space. Empty parts drop out, and a part that starts with
 * closing punctuation sticks to the one before it ("hello" + ", world").
 */
export function joinTranscriptParts(parts: readonly string[]): string {
  let out = ''
  for (const raw of parts) {
    const part = raw.replace(/\s+/g, ' ').trim()
    if (!part) continue
    if (!out) out = part
    else if (/^[.,;:!?)\]}…]/u.test(part)) out = out.endsWith(part[0]) && /[.,;:!?]/u.test(part[0]) ? `${out}${part.slice(1)}` : `${out}${part}`
    else out = `${out} ${part}`
  }
  return out
}

/** The full deterministic pass: credits, then fillers (when asked), then vocabulary: listed spellings first, then names that sound alike. */
export function postProcessTranscript(text: string, options: PostProcessOptions = {}): string {
  let out = stripHallucinatedCredits(text)
  if (options.stripFillers) out = stripFillerWords(out)
  if (options.vocabulary?.length) out = writeSoundAlikeNames(applyVocabularyReplacements(out, options.vocabulary), options.vocabulary)
  return out.replace(/[ \t]+/g, ' ').trim()
}
