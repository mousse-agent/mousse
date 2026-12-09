import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'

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
  'Subtitles by',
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
 * Empty when the whole utterance is a known hallucinated credit; otherwise `text` unchanged. A
 * "Subtitles by <name>" line counts too. The same words inside a longer sentence stay.
 */
export function stripHallucinatedCredits(text: string): string {
  const key = creditKey(text)
  if (!key) return text
  if (CREDIT_KEYS.has(key)) return ''
  if (/^subtitles by [\p{L}\p{N} ]{1,40}$/u.test(key) && key.split(' ').length <= 6) return ''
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

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Writes every "sounds like" spelling of a term as the term, and a term with capitals in its
 * listed casing ("posthog" → "PostHog"), on whole words only, case-insensitively. Longer phrases
 * win over shorter ones. Punctuation around a match stays.
 */
export function applyVocabularyReplacements(text: string, vocabulary: readonly DictationVocabularyTerm[]): string {
  const rules: Array<{ phrase: string; term: string }> = []
  for (const { term, soundsLike } of vocabulary) {
    if (!term.trim()) continue
    for (const phrase of soundsLike) if (phrase.trim()) rules.push({ phrase: phrase.trim(), term })
    if (/\p{Lu}/u.test(term)) rules.push({ phrase: term.trim(), term })
  }
  if (rules.length === 0 || !text) return text
  rules.sort((a, b) => b.phrase.length - a.phrase.length)
  const byPhrase = new Map<string, string>()
  for (const rule of rules) {
    const key = rule.phrase.toLowerCase().replace(/[\s-]+/g, ' ')
    if (!byPhrase.has(key)) byPhrase.set(key, rule.term)
  }
  const pattern = [...byPhrase.keys()].map((key) => key.split(' ').map(escapeRegExp).join('[\\s-]+')).join('|')
  const matcher = new RegExp(`(?<![\\p{L}\\p{N}'’])(?:${pattern})(?![\\p{L}\\p{N}]|['’]\\p{L})`, 'giu')
  return text.replace(matcher, (match) => byPhrase.get(match.toLowerCase().replace(/[\s-]+/g, ' ')) ?? match)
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
    else if (/^[.,;:!?)\]}…]/u.test(part)) out = `${out}${part}`.replace(/([.,;:!?])\1+/g, '$1')
    else out = `${out} ${part}`
  }
  return out
}

/** The full deterministic pass: credits, then fillers (when asked), then vocabulary. */
export function postProcessTranscript(text: string, options: PostProcessOptions = {}): string {
  let out = stripHallucinatedCredits(text)
  if (options.stripFillers) out = stripFillerWords(out)
  if (options.vocabulary?.length) out = applyVocabularyReplacements(out, options.vocabulary)
  return out.replace(/[ \t]+/g, ' ').trim()
}
