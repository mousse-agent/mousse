import type { RootContent, TableCell } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

/** Where a spoken chunk sits inside its sentence. */
export interface SentenceCut {
  startsMidSentence: boolean
  endsMidSentence: boolean
}

/** One speakable chunk emitted by the pure markdown-to-speech pipeline. */
export interface SpeechChunk extends SentenceCut {
  text: string
  /** Natural pause after this chunk, in seconds. */
  pauseAfter: number
}

/** A piece of a streamed reply passed into an engine. */
export interface SpeechPiece {
  text: string
  continues?: boolean
  pauseAfter?: number
}

export interface SpeechPipelineOptions {
  /** Hold back an incomplete trailing word/sentence while markdown is still streaming. */
  streaming?: boolean
  /** Max characters per chunk. Defaults to the local model sweet spot (220). */
  maxChars?: number
  /** Split the very first chunk shorter so audio starts fast. Defaults to true. */
  fastStart?: boolean
  /** Spell out numbers/dates/units/short forms for English text. Auto-detected when omitted. */
  english?: boolean
}

export const FIRST_CHUNK_TARGET = 40
export const FIRST_CHUNK_MAX = 60
export const MAX_SEGMENT_CHARS = 220
/** Ramp later chunks by at most 1.5x per step so RTF ~0.55 synthesis always finishes before playback drains. */
export const MIN_RAMP_BASE = 40
export const RAMP_GROWTH = 1.5

/** Silence after a chunk, in seconds, close to the pauses of someone talking. */
const PAUSE_PARAGRAPH = 0.75
const PAUSE_LIST_ITEM = 0.4
const PAUSE_SENTENCE = 0.5
/** After an em dash, colon or semicolon. */
const PAUSE_CLAUSE = 0.36
const PAUSE_COMMA = 0.2

const mdParser = unified().use(remarkParse).use(remarkGfm)

// ---------------------------------------------------------------------------------------------
// Number, date, unit & short-form phrasing (single English table)
// ---------------------------------------------------------------------------------------------

const ONES = [
  '', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
  'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'
]
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion']
const DIGITS = ['zero', ...ONES.slice(1, 10)]
const MONTHS = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
]
const CURRENCY: Record<string, string> = { $: 'dollar', '€': 'euro', '£': 'pound', '¥': 'yen', '₹': 'rupee', '₩': 'won', '₿': 'bitcoin' }
const SCALE_WORDS: Record<string, string> = { K: 'thousand', M: 'million', B: 'billion', T: 'trillion' }
const UNITS: Record<string, string> = {
  km: 'kilometers', kg: 'kilograms', mg: 'milligrams', ml: 'milliliters', gb: 'gigabytes', mb: 'megabytes', kb: 'kilobytes',
  tb: 'terabytes', mib: 'mebibytes', gib: 'gibibytes', hz: 'hertz', khz: 'kilohertz', mhz: 'megahertz', ghz: 'gigahertz',
  mph: 'miles per hour', kph: 'kilometers per hour', fps: 'frames per second', ms: 'milliseconds', ns: 'nanoseconds',
  'µs': 'microseconds', s: 'seconds', '°c': 'degrees Celsius', '°f': 'degrees Fahrenheit'
}
const SHORT_FORMS: Record<string, string> = {
  idk: "I don't know", imo: 'in my opinion', imho: 'in my humble opinion', tbh: 'to be honest', btw: 'by the way',
  fyi: 'for your information', afaik: 'as far as I know', asap: 'as soon as possible', lgtm: 'looks good to me',
  wip: 'work in progress', 'tl;dr': 'T L D R', tldr: 'T L D R', 'e.g.': 'for example', 'i.e.': 'that is',
  'etc.': 'et cetera', e2e: 'end to end', i18n: 'internationalization', l10n: 'localization', a11y: 'accessibility',
  k8s: 'Kubernetes', ctrl: 'control', stdin: 'standard in', stdout: 'standard out', stderr: 'standard error',
  'w/': 'with', 'w/o': 'without'
}
const ENGLISH_WORDS = new Set([
  'the', 'and', 'is', 'are', 'was', 'were', 'to', 'of', 'that', 'it', 'for', 'you', 'with', 'this', 'be', 'not',
  'have', 'has', 'had', 'we', 'but', 'what', 'can', 'will', 'if', 'or', 'there', 'from', 'by', 'my', 'your',
  "it's", "don't", 'they', 'at', 'in', 'on', 'no', 'yes', 'all', 'into', 'out', 'now', 'just', 'only', 'also',
  'more', 'than', 'then', 'when', 'where', 'how', 'why', 'fixed', 'passed', 'failed', 'merged', 'resets'
])
const INTEGER = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`
const NUMBER = `${INTEGER}(?:\\.\\d+)?`
const SHORT_FORM_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_/\\\\.])(?:${Object.keys(SHORT_FORMS)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join('|')})(?![\\p{L}\\p{N}_/\\\\]|\\.[\\p{L}\\p{N}])`,
  'giu'
)
const ORDINAL_EXCEPTIONS: Record<string, string> = {
  one: 'first', two: 'second', three: 'third', four: 'fourth', five: 'fifth', six: 'sixth',
  seven: 'seventh', eight: 'eighth', nine: 'ninth', twelve: 'twelfth'
}

export function looksEnglish(text: string): boolean {
  const words = text.toLowerCase().match(/\p{L}+(?:['’]\p{L}+)?/gu) ?? []
  if (words.length < 8) return !/[^\p{Script=Latin}\p{Number}\p{Punctuation}\p{Symbol}\s]/u.test(text)
  const hits = words.filter((w) => ENGLISH_WORDS.has(w.replace('’', "'"))).length
  if (hits > 0 && hits >= words.length * 0.08) return true
  return false
}

function threeDigits(n: number): string {
  const parts: string[] = []
  const h = Math.floor(n / 100)
  const r = n % 100
  if (h) parts.push(`${ONES[h]} hundred`)
  if (r < 20) {
    if (r) parts.push(ONES[r])
  } else {
    parts.push(ONES[r % 10] ? `${TENS[Math.floor(r / 10)]}-${ONES[r % 10]}` : TENS[Math.floor(r / 10)])
  }
  return parts.join(' ')
}

function numberToWords(value: number): string {
  let n = Math.trunc(value)
  if (!Number.isFinite(n)) return ''
  if (n === 0) return 'zero'
  if (n < 0) return `negative ${numberToWords(-n)}`
  if (n >= 1e15) return Array.from(String(BigInt(n)), (d) => DIGITS[Number(d)]).join(' ')
  const parts: string[] = []
  for (const scale of SCALES) {
    const chunk = n % 1000
    if (chunk) parts.push(scale ? `${threeDigits(chunk)} ${scale}` : threeDigits(chunk))
    n = Math.floor(n / 1000)
    if (n === 0) break
  }
  return parts.reverse().join(' ')
}

function yearToWords(year: number): string {
  if (year >= 2000 && year <= 2009) return `two thousand${year === 2000 ? '' : ` ${ONES[year - 2000]}`}`
  if (year >= 1100 && year <= 2099) {
    const hi = Math.floor(year / 100)
    const lo = year % 100
    if (lo === 0) return `${numberToWords(hi)} hundred`
    return `${numberToWords(hi)} ${lo < 10 ? `oh ${ONES[lo]}` : numberToWords(lo)}`
  }
  return numberToWords(year)
}

function decimalToWords(text: string): string {
  const negative = text.startsWith('-')
  const [whole, frac] = (negative ? text.slice(1) : text).split('.')
  const words = frac === undefined
    ? numberToWords(Number(whole))
    : `${whole ? numberToWords(Number(whole)) : 'zero'} point ${Array.from(frac, (d) => DIGITS[Number(d)]).join(' ')}`
  return negative ? `negative ${words}` : words
}

function numWords(raw: string): string {
  const clean = raw.replace(/,/g, '')
  return clean.includes('.') ? decimalToWords(clean) : numberToWords(Number(clean))
}

function ordinalWords(n: number): string {
  const w = numberToWords(n)
  const cut = Math.max(w.lastIndexOf('-'), w.lastIndexOf(' '))
  const last = w.slice(cut + 1)
  const ord = ORDINAL_EXCEPTIONS[last]
    ?? (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : last.endsWith('t') ? `${last}h` : last.endsWith('e') ? `${last.slice(0, -1)}th` : `${last}th`)
  return (cut >= 0 ? w.slice(0, cut + 1) : '') + ord
}

function durationToWords(raw: string): string {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(raw)
  if (!m || (!m[1] && !m[2] && !m[3])) return raw
  const parts: string[] = []
  const add = (n: number, one: string, many: string) => parts.push(`${numberToWords(n)} ${n === 1 ? one : many}`)
  if (m[1]) add(Number(m[1]), 'hour', 'hours')
  if (m[2]) add(Number(m[2]), 'minute', 'minutes')
  if (m[3]) add(Number(m[3]), 'second', 'seconds')
  if (parts.length === 1) return parts[0]
  return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`
}

function expandEnglishPhrasing(input: string): string {
  let text = input
  // ISO dates before generic ranges/numbers: 2026-11-12 -> November twelfth, twenty twenty-six
  text = text.replace(/\b(20\d{2}|19\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/g, (_m, y, mo, d) => {
    const month = MONTHS[Number(mo)]
    return month ? `${month} ${ordinalWords(Number(d))}, ${yearToWords(Number(y))}` : _m
  })
  // Day + month abbreviation: 13 Dec -> thirteenth of December
  text = text.replace(/\b(3[01]|[12]\d|0?[1-9])\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b\.?/gi, (_m, d, mo) => {
    const names: Record<string, string> = {
      jan: 'January', feb: 'February', mar: 'March', apr: 'April', may: 'May', jun: 'June',
      jul: 'July', aug: 'August', sep: 'September', sept: 'September', oct: 'October', nov: 'November', dec: 'December'
    }
    const month = names[mo.toLowerCase()]
    return month ? `${month} ${ordinalWords(Number(d))}` : _m
  })
  // Compact durations: 3h3m59s, 2m30s, 45s
  text = text.replace(/\b(?=\d+[hms])(\d+h)?(\d+m)?(\d+s)?\b/gi, (match) => (match.length >= 2 && /[hm]/i.test(match) ? durationToWords(match) : match))
  // Dimensions: 1280×720 or 1280x720
  text = text.replace(/\b(\d+)\s*[×x]\s*(\d+)\b/gi, (_m, a, b) => `${numberToWords(Number(a))} by ${numberToWords(Number(b))}`)
  // Times: 10:30, 3:05 pm, 7:00
  text = text.replace(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?\b/gi, (_m, h, min, ap) => {
    const hour = numberToWords(Number(h))
    const m = Number(min)
    const tail = ap ? ` ${ap.toLowerCase()}` : ''
    if (m === 0) return ap ? `${hour}${tail}` : `${hour} o'clock`
    return `${hour} ${m < 10 ? `oh ${numberToWords(m)}` : numberToWords(m)}${tail}`
  })
  // Currency: $5.50, $1,000,000, £1.01
  text = text.replace(new RegExp(String.raw`([$€£¥₹₩₿])\s*(${NUMBER})\s*([KMBT])?(?![a-zA-Z\d])`, 'g'), (_m, sym, amt, sfx) => {
    const unit = CURRENCY[sym] ?? ''
    if (sfx) return `${numWords(amt)} ${SCALE_WORDS[sfx]} ${unit}s`.trim()
    const clean = amt.replace(/,/g, '')
    if (clean.includes('.')) {
      const [w, f] = clean.split('.')
      const cents = Number(f.slice(0, 2).padEnd(2, '0'))
      const wn = Number(w)
      return `${numberToWords(wn)} ${unit}${wn === 1 ? '' : 's'}${cents ? ` and ${numberToWords(cents)} cent${cents === 1 ? '' : 's'}` : ''}`
    }
    const v = Number(clean)
    return `${numberToWords(v)} ${unit}${v === 1 ? '' : 's'}`
  })
  // Units after numbers (and numeric ranges like 665–884 ms): expand unit first so range keeps both.
  text = text.replace(
    /(\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(km|kg|mg|ml|gb|mb|kb|tb|mib|gib|hz|khz|mhz|ghz|mph|kph|fps|°[cf]|ms|ns|µs|s)\b/gi,
    (_m, numPart, unit) => `${numPart} ${UNITS[unit.toLowerCase()] ?? unit}`
  )
  // Ranges before percentages/currency so `87–94%` becomes `eighty-seven to ninety-four percent`.
  text = text.replace(/\b(\d+)\s*[-–]\s*(\d+)\b/g, (_m, lo, hi) => `${numberToWords(Number(lo))} to ${numberToWords(Number(hi))}`)
  // Percentages & fractions
  text = text.replace(new RegExp(String.raw`(-?${NUMBER})\s*%`, 'g'), (_m, n) => `${numWords(n)} percent`)
  text = text.replace(/\b(\d+)\s*\/\s*(\d+)\b/g, (m, n, d) => {
    const num = Number(n)
    const den = Number(d)
    if (den === 0) return m
    if (den === 2) return `${numberToWords(num)} ${num === 1 ? 'half' : 'halves'}`
    if (den === 4) return `${numberToWords(num)} ${num === 1 ? 'quarter' : 'quarters'}`
    return `${numberToWords(num)} ${ordinalWords(den)}${num === 1 ? '' : 's'}`
  })
  // Issue/PR numbers: #3378 -> number 3378 (never split as 33 78)
  text = text.replace(/(?<!\w)#(\d+)\b/g, (_m, n) => `number ${numberToWords(Number(n))}`)
  // Remove any leftover standalone # marks.
  text = text.replace(/#/g, ' ')
  // Ordinals: 95th, 1st, 2nd
  text = text.replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, (_m, n) => ordinalWords(Number(n)))
  // Short forms & common Latin abbreviations
  text = text.replace(SHORT_FORM_RE, (m) => SHORT_FORMS[m.toLowerCase()] ?? m)
  text = text.replace(/(?<![\p{L}\p{N}_])vs\.?(?=\s+[a-z0-9])/giu, 'versus')
  // Bare numbers (keep semantic version dots like 0.5.0 natural)
  text = text.replace(/\b(\d+)\.(\d+)\.(\d+)\b/g, (_m, a, b, c) => `${numberToWords(Number(a))} point ${numberToWords(Number(b))} point ${numberToWords(Number(c))}`)
  // Plain 4-digit years preceded by preposition ("in 1999", "since 2024") read as years
  text = text.replace(/\b(in|since|from|until|by|before|after)\s+(19\d{2}|20\d{2})\b/gi, (_m, prep, y) => `${prep} ${yearToWords(Number(y))}`)
  // Remaining standalone numbers (skip model/code tokens like SC117, k8v4, UD-IQ4).
  text = text.replace(new RegExp(String.raw`(?<![a-zA-Z\d])(?<!\d\.)(?<!\.)(${NUMBER})(?![a-zA-Z\d])`, 'g'), (m) => numWords(m))
  // Replace standalone ampersand with "and".
  text = text.replace(/\s+&\s+/g, ' and ')
  // Strip trailing prepositions left dangling when an inline code SHA/link was dropped (e.g. "passed on." -> "passed.").
  text = text.replace(/\b(passed|committed|pushed|tested|built|checked|merged|running|verified)\s+(?:on|at|from)(?=\s*(?:[.,!?]|$))/gi, '$1')
  return text
}

// ---------------------------------------------------------------------------------------------
// Cleaning tokens, paths, IDs, symbols, and nested brackets into natural speech
// ---------------------------------------------------------------------------------------------

function humanizeIdentifier(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanPathToken(raw: string): string {
  const trailing = /[.,;:!?]+$/.exec(raw)?.[0] ?? ''
  const withoutLine = raw.slice(0, raw.length - trailing.length).replace(/:\d+(?::\d+)?$/, '')
  // Temporary/attachment/UUID paths add zero spoken value.
  if (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(withoutLine)) return trailing
  if (/^\/(?:var\/)?tmp\//.test(withoutLine) && /[0-9a-f]{6,}/i.test(withoutLine)) return trailing
  const parts = withoutLine.split('/').filter(Boolean)
  const base = parts.at(-1) ?? ''
  if (!base || /^[0-9a-f]{7,}$/i.test(base)) return trailing
  // Strip random suffix like group-review-RMktoeMq / group-review.RMktoeMq and code extensions.
  const cleaned = base
    .replace(/[.-][A-Za-z0-9]{6,10}$/, (suffix) => (/[A-Z]/.test(suffix) && /[a-z]/.test(suffix) ? '' : suffix))
    .replace(/\.(?:tsx?|jsx?|mjs|cjs|json|md|css|html|webp|png|jpe?g|gif|sqlite|db|log|yml|yaml|toml|sh|rs|py|go)$/i, '')
  const spoken = humanizeIdentifier(cleaned)
  return spoken ? `${spoken}${trailing}` : trailing
}

function isOpaqueId(token: string): boolean {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return true
  if (/^[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}$/i.test(token)) return true
  // Git SHAs / hashes: 7-40 hex chars with at least one digit and one letter, or >= 10 hex chars.
  if (/^[0-9a-f]{7,40}$/i.test(token) && (token.length >= 10 || (/\d/.test(token) && /[a-f]/i.test(token)))) return true
  return false
}

function cleanInlineCode(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^(?:https?|mousse|file|wss?|mailto):\/\//i.test(trimmed)) return ''
  // CLI flags like `--vram-reserve-mib 1536` or `--kv k8v4`
  if (/^--[a-z0-9-]+(?:\s+\S+)?$/i.test(trimmed)) return ''
  if (isOpaqueId(trimmed)) return ''
  if (/^(?:~|\/|\.\.?\/)/.test(trimmed) || /^(?:src|tests|docs|scripts|apps|packages)\/[\w./:-]+/.test(trimmed)) {
    return cleanPathToken(trimmed)
  }
  // Model quantization/code tokens like UD-IQ4_XS stay readable without raw underscores.
  if (/^[A-Za-z0-9._-]+$/.test(trimmed)) return humanizeIdentifier(trimmed.replace(/\./g, ' '))
  return cleanRawText(trimmed)
}

function cleanRawText(input: string): string {
  return input
    // Strip internal tags and HTML remnants (e.g. <mousse_notice ...>, <br>).
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    // Strip display/complex LaTeX math.
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\\[a-zA-Z]+\{[^}]*\}/g, ' ')
    // Strip URLs (including custom schemes like mousse://thread/...).
    .replace(/\b(?:https?|mousse|file|wss?):\/\/[^\s)>\]]+/gi, ' ')
    // Strip CLI flags outside backticks.
    .replace(/(?<!\S)--[a-z0-9-]+(?:\s+[a-z0-9._/-]+)?/gi, ' ')
    // Drop bracketed attachment metadata lines like "[Attached files: image-1.webp (/tmp/...)]".
    .replace(/\[Attached files:[\s\S]*?\]/gi, ' ')
    // Humanize or drop filesystem paths (before stripping slashes/UUIDs).
    .replace(/(?:^|(?<=[\s([{"'“]))((?:~|\/(?:home|var|tmp|Users|opt|etc|usr|src)|src|tests|docs|scripts)\/[^\s),;:\]]+)/g, (_m, p) => cleanPathToken(p))
    // Strip UUIDs, commit ranges, and git SHAs.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\b[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}\b/gi, ' ')
    .replace(/\b[0-9a-f]{7,40}\b/gi, (tok) => (isOpaqueId(tok) ? ' ' : tok))
    // Replace slashes between words (tunnel / tailscale -> tunnel or tailscale) before stripping stray symbols.
    .replace(/(\p{L}+)\s*\/\s*(\p{L}+)/gu, '$1 or $2')
    // Replace arrows and math symbols with spoken phrasing.
    .replace(/\s*(?:→|⇒|->|=>)\s*/g, ' to ')
    .replace(/\s*(?:←|<-)\s*/g, ' from ')
    .replace(/\s*↔\s*/g, ' and ')
    .replace(/≤/g, ' at most ')
    .replace(/≥/g, ' at least ')
    .replace(/≠/g, ' not equal to ')
    .replace(/≈/g, ' about ')
    .replace(/±/g, ' plus or minus ')
    .replace(/÷/g, ' divided by ')
    // Turn ~ before a digit into "about " before stripping decorative symbols.
    .replace(/~(?=\d)/g, ' about ')
    // Strip emojis, pictographs, and decorative symbols while keeping all Unicode letters/marks (for multilingual voices),
    // digits, punctuation, #, /, ×, currency, and °. Espeak-only voices run espeakSafeText downstream.
    .replace(/[\u2100-\u214F]/g, ' ')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .replace(/[^\p{L}\p{M}\p{Number}\s.,;:!?'"‘’“”«»()[\]{}\-–—…&%$€£¥₹₩₿°×+#/]/gu, ' ')
    // Replace leftover slashes not part of a numeric fraction.
    .replace(/(?<!\d)\s*\/\s*(?!\d)/g, ' ')
    // A dash between two numbers is a range (`2—3`, `665–884`, `5 - 9`), read as "to" later. Any
    // other em dash, en dash or spaced hyphen is a spoken break, kept as one spaced em dash.
    .replace(/(\d)\s*(?:[—–]|\s-\s)\s*(?=\d)/g, '$1–')
    .replace(/\s*—\s*|(?<!\d)\s*–\s*|\s*–\s*(?!\d)|\s+-\s+/g, ' — ')
    // Quotes: one straight double quote, which every voice's vocabulary has; apostrophes stay inside
    // words, and wrapping single quotes go.
    .replace(/[“”«»„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/(?<!\p{L})'|'(?!\p{L})/gu, '')
    // Drop lone markdown decorators.
    .replace(/[*_~`^|\\]/g, ' ')
}

/** Flattens balanced ( ), [ ], { } recursively so nested brackets become smooth comma pauses and empty asides vanish. */
function flattenBrackets(text: string): string {
  const stack: string[] = ['']
  const openToClose: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  const expected: string[] = []
  for (const ch of text) {
    if (ch in openToClose) {
      stack.push('')
      expected.push(openToClose[ch])
    } else if ((ch === ')' || ch === ']' || ch === '}') && stack.length > 1) {
      const inner = tidyPunctuation(stack.pop()!)
      expected.pop()
      // Drop pure empty/metadata brackets and fold real asides as comma pauses.
      if (inner && hasSpokenContent(inner)) {
        stack[stack.length - 1] += `, ${inner}, `
      } else {
        stack[stack.length - 1] += ' '
      }
    } else if (ch === ')' || ch === ']' || ch === '}') {
      stack[stack.length - 1] += ' '
    } else {
      stack[stack.length - 1] += ch
    }
  }
  while (stack.length > 1) {
    const inner = tidyPunctuation(stack.pop()!)
    if (inner && hasSpokenContent(inner)) stack[stack.length - 1] += `, ${inner}`
  }
  return stack[0]
}

function tidyPunctuation(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    // Colons and semicolons stay for their pause; a word after one gets its space (not times like 10:30).
    .replace(/(?<!\d)([:;])(?=\p{L})|([;])(?=\d)/gu, '$1$2 ')
    // One spaced em dash, never next to a comma, colon or another dash, nor right before a sentence end.
    .replace(/[\s,;:]*—[\s,;:—]*/g, ' — ')
    .replace(/ — ([.!?…])/g, '$1')
    .replace(/([.!?…]) — /g, '$1 ')
    .replace(/\s+([.,!?:;…])/g, '$1')
    .replace(/([.,!?:;…])(?:\s*[,;:])+/g, '$1')
    .replace(/,(\s*[.!?…])/g, '$1')
    // A quoted part keeps its quotes only when it has something to say.
    .replace(/"([^"]*)"/g, (_m, inner: string) => (hasSpokenContent(inner) ? `"${inner.trim()}"` : ' '))
    .replace(/^\s*[,:;.\-–—…]+\s*/, '')
    .replace(/\s*[,:;\-–—]+\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function hasSpokenContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

function finalizeSpokenText(raw: string, english: boolean): string {
  let text = flattenBrackets(cleanRawText(raw))
  text = tidyPunctuation(text)
  if (english && text) {
    text = tidyPunctuation(expandEnglishPhrasing(text))
  } else {
    // Some non-English voices have no em dash in their vocabulary; a comma keeps the pause.
    text = tidyPunctuation(text.replace(/#/g, ' ').replace(/\s*\/\s*/g, ' ').replace(/ — /g, ', '))
  }
  return hasSpokenContent(text) ? text : ''
}

// ---------------------------------------------------------------------------------------------
// Single-pass AST walk: blocks -> clean prose -> spoken chunks with pause hints
// ---------------------------------------------------------------------------------------------

interface SpokenBlock {
  text: string
  pauseAfter: number
}

function inlineText(nodes: readonly RootContent[]): string {
  let out = ''
  for (const node of nodes as readonly unknown[] as Array<Record<string, unknown>>) {
    const type = node.type as string
    if (type === 'text') {
      out += cleanRawText(String(node.value ?? ''))
    } else if (type === 'inlineCode') {
      const spoken = cleanInlineCode(String(node.value ?? ''))
      if (spoken) out += spoken
    } else if (type === 'link') {
      const label = inlineText((node.children as RootContent[]) ?? [])
      if (label.trim()) out += label
    } else if (type === 'image' || type === 'html' || type === 'footnoteReference') {
      continue
    } else if (type === 'break') {
      out += ', '
    } else if (Array.isArray(node.children)) {
      out += inlineText(node.children as RootContent[])
    }
  }
  return out
}

function tableCellText(cell: TableCell | undefined): string {
  return cell ? tidyPunctuation(flattenBrackets(inlineText(cell.children as unknown as RootContent[]))) : ''
}

function collectBlocks(nodes: readonly RootContent[], english: boolean, out: SpokenBlock[]): void {
  for (const node of nodes) {
    if (node.type === 'code' || node.type === 'thematicBreak' || node.type === 'html' || node.type === 'yaml' || node.type === 'definition') {
      continue
    }
    if (node.type === 'heading') {
      const text = finalizeSpokenText(inlineText(node.children as unknown as RootContent[]), english)
      if (text) out.push({ text, pauseAfter: PAUSE_PARAGRAPH })
      continue
    }
    if (node.type === 'paragraph') {
      const text = finalizeSpokenText(inlineText(node.children as unknown as RootContent[]), english)
      if (text) out.push({ text, pauseAfter: PAUSE_PARAGRAPH })
      continue
    }
    if (node.type === 'blockquote') {
      collectBlocks(node.children, english, out)
      continue
    }
    if (node.type === 'list') {
      for (const item of node.children) {
        const before = out.length
        collectBlocks(item.children, english, out)
        if (out.length > before) out[out.length - 1].pauseAfter = PAUSE_LIST_ITEM
      }
      if (out.length > 0) out[out.length - 1].pauseAfter = PAUSE_PARAGRAPH
      continue
    }
    if (node.type === 'table') {
      const [header, ...rows] = node.children
      const headers = header ? header.children.map(tableCellText) : []
      for (const row of rows) {
        const cells = row.children.map(tableCellText)
        const parts: string[] = []
        for (let i = 0; i < cells.length; i++) {
          if (!cells[i]) continue
          parts.push(i > 0 && headers[i] && headers[i].length <= 24 ? `${headers[i]} ${cells[i]}` : cells[i])
        }
        const text = finalizeSpokenText(parts.join(', '), english)
        if (text) out.push({ text, pauseAfter: PAUSE_LIST_ITEM })
      }
      if (out.length > 0) out[out.length - 1].pauseAfter = PAUSE_PARAGRAPH
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Sentence & natural phrase chunking with pause hints
// ---------------------------------------------------------------------------------------------

const ABBREVIATIONS = new Set(['e.g', 'i.e', 'vs', 'cf', 'approx'])
const TITLES = new Set(['Mr', 'Mrs', 'Ms', 'Dr', 'Prof'])
/** A sentence end, with a closing quote after it when there is one. */
const SENTENCE_MARK = /[.!?…]+"?(?=\s|$)/g
const CLAUSE_BREAK = /[,;:—](?=\s)|\s(?=(?:and|but|or|so|because|which|while|when|where|although|though|unless|until|since|if)\s)/gi

function endsSentence(text: string, at: number, mark: string, completeOnly: boolean): boolean {
  if (!mark.startsWith('.') || mark.startsWith('..')) return true
  const word = /([A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)$/.exec(text.slice(0, at))?.[1]
  if (!word) return true
  if (ABBREVIATIONS.has(word.toLowerCase()) || TITLES.has(word)) return false
  if (word.toLowerCase() !== 'etc' && !word.includes('.')) return true
  const next = text.slice(at + mark.length).trimStart()
  return next === '' ? !completeOnly : /^[A-Z]/.test(next)
}

export function splitSentences(text: string, completeOnly = false): string[] {
  const sentences: string[] = []
  let start = 0
  for (const match of text.matchAll(SENTENCE_MARK)) {
    const end = match.index + match[0].length
    if (completeOnly && end === text.length) continue
    if (!endsSentence(text, match.index, match[0], completeOnly)) continue
    const s = text.slice(start, end).trim()
    if (s) sentences.push(s)
    start = end
  }
  const rest = text.slice(start).trim()
  if (rest && !completeOnly) sentences.push(rest)
  return sentences
}

function clausePause(text: string): number {
  const last = text.trimEnd().replace(/"$/, '').at(-1)
  if (!last) return 0
  if (/[.!?…]/.test(last)) return PAUSE_SENTENCE
  if (last === ',') return PAUSE_COMMA
  if (last === '—' || last === ':' || last === ';') return PAUSE_CLAUSE
  return 0
}

function ensureEndMark(text: string, endsMidSentence: boolean): string {
  const t = text.trim()
  if (!t || endsMidSentence) return t
  return /[.!?…]"?$/.test(t) ? t : `${t}.`
}

const NUMBER_WORDS = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty',
  'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'million', 'billion', 'trillion', 'point', 'by'
])

function bestCut(sentence: string, target: number, max: number): number | null {
  const minSide = 14
  const candidates: number[] = []
  for (const m of sentence.matchAll(CLAUSE_BREAK)) {
    const at = m.index + (m[0] === ' ' ? 0 : m[0].length)
    const head = sentence.slice(0, at).trim().length
    const tail = sentence.slice(at).trim().length
    if (head >= minSide && head <= max && tail >= minSide) candidates.push(at)
  }
  if (candidates.length > 0) {
    return candidates.reduce((best, at) =>
      Math.abs(sentence.slice(0, at).trim().length - target) < Math.abs(sentence.slice(0, best).trim().length - target) ? at : best
    )
  }
  // Fallback: only cut on a word boundary when the sentence exceeds `max`, never inside a number phrase.
  if (sentence.length <= max) return null
  const spaces = [...sentence.matchAll(/\s+/g)]
    .map((m) => m.index)
    .filter((at) => {
      if (at < minSide || at > max || sentence.length - at < 8) return false
      const prev = sentence.slice(0, at).split(/\s+/).at(-1)?.toLowerCase().replace(/[^a-z-]/g, '').split('-')[0] ?? ''
      const next = sentence.slice(at + 1).split(/\s+/)[0]?.toLowerCase().replace(/[^a-z-]/g, '').split('-')[0] ?? ''
      return !(NUMBER_WORDS.has(prev) && NUMBER_WORDS.has(next))
    })
  if (spaces.length === 0) return null
  return spaces.reduce((best, at) => (Math.abs(at - target) < Math.abs(best - target) ? at : best))
}

/** One spoken sentence and the pause after it. */
export interface SpeechSentence {
  text: string
  pauseAfter: number
  /** Last sentence of its paragraph, heading, list item or table row. */
  endsBlock: boolean
}

function blockSentences(blocks: readonly SpokenBlock[]): SpeechSentence[] {
  const sentences: SpeechSentence[] = []
  for (const block of blocks) {
    const parts = splitSentences(block.text)
    parts.forEach((part, idx) => {
      const last = idx === parts.length - 1
      sentences.push({ text: ensureEndMark(part, false), endsBlock: last, pauseAfter: last ? block.pauseAfter : PAUSE_SENTENCE })
    })
  }
  return sentences
}

function chunkBlocks(blocks: readonly SpokenBlock[], { maxChars = MAX_SEGMENT_CHARS, fastStart = true }: SpeechPipelineOptions): SpeechChunk[] {
  const sentences = blockSentences(blocks)

  const chunks: SpeechChunk[] = []
  let rampBase = MIN_RAMP_BASE
  let i = 0
  while (i < sentences.length) {
    const isFirst = chunks.length === 0 && fastStart
    const rampedMax = fastStart ? Math.floor(Math.min(maxChars, rampBase * RAMP_GROWTH ** chunks.length)) : maxChars
    const target = isFirst ? FIRST_CHUNK_TARGET : rampedMax
    const limit = isFirst ? FIRST_CHUNK_MAX : rampedMax
    let body = ''
    let pauseAfter = PAUSE_SENTENCE
    let startsMid = false
    let endsMid = false

    while (i < sentences.length) {
      const candidate = body ? `${body} ${sentences[i].text}` : sentences[i].text
      if (candidate.length > limit) break
      body = candidate
      pauseAfter = sentences[i].pauseAfter
      const brokeBlock = sentences[i].endsBlock
      i++
      if (brokeBlock && (!isFirst || body.length >= 24)) break
      if (isFirst && body.length >= 24) break
    }

    if (!body && i < sentences.length) {
      const s = sentences[i]
      const cut = bestCut(s.text, target, limit)
      if (cut !== null) {
        body = s.text.slice(0, cut).trim()
        const rest = s.text.slice(cut).trim()
        sentences[i] = { ...s, text: rest }
        endsMid = true
        pauseAfter = clausePause(body)
      } else {
        body = s.text
        pauseAfter = s.pauseAfter
        i++
      }
    } else if (body && isFirst && body.length < 24 && i < sentences.length) {
      // Pack a tiny opener ("Yes.", "You're right.") with the start of the next sentence so chunk 1 never stalls.
      const next = sentences[i]
      if (body.length + 1 + next.text.length <= limit) {
        body = `${body} ${next.text}`
        pauseAfter = next.pauseAfter
        i++
      } else {
        const room = limit - body.length - 1
        const cut = bestCut(next.text, Math.max(14, FIRST_CHUNK_TARGET - body.length - 1), room)
        if (cut !== null) {
          body = `${body} ${next.text.slice(0, cut).trim()}`
          sentences[i] = { ...next, text: next.text.slice(cut).trim() }
          endsMid = true
          pauseAfter = clausePause(body)
        }
      }
    }

    if (chunks.length > 0 && chunks.at(-1)!.endsMidSentence) startsMid = true
    const cleaned = body.trim()
    if (cleaned && hasSpokenContent(cleaned)) {
      chunks.push({ text: cleaned, pauseAfter, startsMidSentence: startsMid, endsMidSentence: endsMid })
      if (chunks.length === 1) rampBase = Math.max(cleaned.length, MIN_RAMP_BASE)
    }
  }
  return chunks
}

/**
 * Single pure pipeline: parses markdown structure once, drops/humanizes non-spoken artifacts
 * (code, paths, URLs, IDs, emojis, nested brackets, colons, math), and emits spoken chunks with
 * natural pause hints.
 */
export function markdownToSpeechChunks(markdown: string, options: SpeechPipelineOptions = {}): SpeechChunk[] {
  const blocks = spokenBlocks(markdown, options.english)
  return blocks.length === 0 ? [] : chunkBlocks(blocks, options)
}

/** The spoken sentences of `markdown` in order, each with its pause, for a reply that is still streaming. */
export function markdownToSpeechSentences(markdown: string, english?: boolean): SpeechSentence[] {
  return blockSentences(spokenBlocks(markdown, english))
}

function spokenBlocks(markdown: string, english: boolean | undefined): SpokenBlock[] {
  const normalized = markdown.replace(/\r\n?/g, '\n')
  if (!normalized.trim()) return []
  const tree = mdParser.parse(normalized)
  const blocks: SpokenBlock[] = []
  collectBlocks(tree.children as RootContent[], english ?? looksEnglish(normalized), blocks)
  return blocks
}

/** Plain spoken text for preview/remote speech. Returns '' when nothing is speakable. */
export function markdownToSpeechText(markdown: string, options: Omit<SpeechPipelineOptions, 'fastStart'> = {}): string {
  return markdownToSpeechChunks(markdown, { ...options, fastStart: false })
    .map((chunk) => chunk.text)
    .join(' ')
    .trim()
}

/** Splits already-cleaned text into chunks of at most `maxChars` (for provider TTS limits). */
export function splitSpeechChunks(text: string, maxChars: number): string[] {
  const limit = Math.max(1, Math.floor(maxChars))
  if (text.length <= limit) return text.trim() ? [text.trim()] : []
  const blocks: SpokenBlock[] = text.split(/\n{2,}/).map((t) => ({ text: t.trim(), pauseAfter: PAUSE_PARAGRAPH })).filter((b) => b.text)
  return chunkBlocks(blocks, { maxChars: limit, fastStart: false }).map((c) => c.text)
}

/**
 * Splits a streaming sentence piece into speakable chunks. Short opening clauses go out right away
 * so audio starts while the reply is still arriving.
 */
export function createStreamSegmenter(): (piece: SpeechPiece) => SpeechChunk[] {
  let count = 0
  let midSentence = false
  return ({ text, continues = false, pauseAfter }) => {
    const cleaned = text.replace(/\s+/g, ' ').trim()
    if (!cleaned || !hasSpokenContent(cleaned)) return []
    const isFirst = count === 0
    const limit = isFirst ? FIRST_CHUNK_MAX : MAX_SEGMENT_CHARS
    const target = isFirst ? FIRST_CHUNK_TARGET : MAX_SEGMENT_CHARS
    const out: SpeechChunk[] = []
    let rest = cleaned
    while (rest) {
      const cut = rest.length > limit ? bestCut(rest, target, limit) : null
      const body = cut !== null ? rest.slice(0, cut).trim() : rest
      const endsMid = cut !== null || continues
      if (hasSpokenContent(body)) {
        out.push({
          text: body,
          pauseAfter: cut !== null ? clausePause(body) : (pauseAfter ?? (continues ? 0 : PAUSE_SENTENCE)),
          startsMidSentence: midSentence,
          endsMidSentence: endsMid
        })
        midSentence = endsMid
        count++
      }
      rest = cut !== null ? rest.slice(cut).trim() : ''
    }
    return out
  }
}
