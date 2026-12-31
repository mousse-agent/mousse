import type { RootContent, TableCell } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import {
  GROQ_ORPHEUS_ENGLISH_DIRECTIONS,
  VOCAL_ACTS,
  type LocalTtsModel,
  type ReadAloudSelection,
  type VocalAct
} from '../../shared/readAloud'
import type { ReadAloudRoute } from '../speech/speechRoute'

/** Where a spoken chunk sits inside its sentence. */
export interface SentenceCut {
  startsMidSentence: boolean
  endsMidSentence: boolean
}

/** A single active sentence highlight cue delivered to the renderer DOM highlighter. */
export interface SpeechHighlightCue {
  id: number
  text: string
  /** Optional target element key override when one streaming speaker spans multiple message rows. */
  targetKey?: string
}

/** One weighted slice of a spoken chunk or piece mapped back to a sentence (or synthetic reference when `text` is null). */
export interface SpeechHighlightSpan {
  id: number
  /** Visible display text to highlight, or `null` for synthetic references that must clear the highlight. */
  text: string | null
  weight: number
  /** Optional target element key override when one streaming speaker spans multiple message rows. */
  targetKey?: string
}

/** One speakable chunk emitted by the pure markdown-to-speech pipeline. */
export interface SpeechChunk extends SentenceCut {
  text: string
  /** Natural pause after this chunk, in seconds. */
  pauseAfter: number
  /** Weighted sentence spans inside this chunk for synchronized sentence highlighting. */
  spans?: readonly SpeechHighlightSpan[]
}

/** A piece of a streamed reply passed into an engine. */
export interface SpeechPiece {
  text: string
  continues?: boolean
  pauseAfter?: number
  /** Weighted sentence spans inside this piece for synchronized sentence highlighting. */
  spans?: readonly SpeechHighlightSpan[]
}

export type SpeechSurface = 'chat' | 'document'

export interface SpeechAttachments {
  applets?: readonly string[]
  images?: number
  files?: number
}

export interface SpeechCapabilities {
  explicitLaugh?: boolean
  preserveParentheses?: boolean
  preserveBracketDirections?: readonly string[]
  /** How this voice is asked for each act. */
  acts?: Readonly<Record<VocalAct, string>> | 'as written'
}

export interface SpeechPipelineOptions {
  /** Hold back an incomplete trailing word/sentence while markdown is still streaming. */
  streaming?: boolean
  /** Max characters per chunk. Defaults to the local model sweet spot (220). */
  maxChars?: number
  /** Split the very first chunk shorter so audio starts fast. Defaults to true. */
  fastStart?: boolean
  /** Pack consecutive Markdown blocks into one chunk up to `maxChars` (used for cloud TTS providers). */
  packAcrossBlocks?: boolean
  /** Spell out numbers/dates/units/short forms for English text. Auto-detected when omitted. */
  english?: boolean
  /** Where the content is shown, for natural spoken references. Defaults to 'chat'. */
  surface?: SpeechSurface
  /** Non-markdown items shown alongside the text (applets, images, handed files). */
  attachments?: SpeechAttachments
  /** Engine-specific formatting/tags to keep intact instead of stripping or flattening. */
  capabilities?: SpeechCapabilities
  /** Last human-written prose spoken before this chunk, for streaming reference deduplication. */
  previousSpokenText?: string
  /** A numbered list came before this text, or may have: one starting at 2 goes on with it. */
  listContinues?: boolean
}

/** True when `attachments` carries any applet, image, or file reference to speak. */
export function hasSpeechAttachments(attachments: SpeechAttachments | undefined): boolean {
  if (!attachments) return false
  return Boolean((attachments.applets && attachments.applets.length > 0) || (attachments.images ?? 0) > 0 || (attachments.files ?? 0) > 0)
}

const ELEVEN_DIRECTIONS = ['laughs', 'sighs', 'inhales', 'whispers', 'excited', 'sad']
/**
 * The ElevenLabs models documented to act, under ElevenLabs' own ids and a gateway's (`elevenlabs/eleven-v3`). The others
 * read a direction aloud and no model list says which ones act, so a model not named here gets none.
 */
const ELEVEN_ACTS = /^(elevenlabs\/)?eleven[-_]v(3|3[-_]conversational|4|4[-_]turbo)$/

/** Union of expression capabilities kept before forwarding to a remote host (which applies its own model's filter). */
const REMOTE_SPEECH_CAPABILITIES: SpeechCapabilities = {
  explicitLaugh: true,
  preserveParentheses: true,
  preserveBracketDirections: [...GROQ_ORPHEUS_ENGLISH_DIRECTIONS, ...ELEVEN_DIRECTIONS],
  acts: 'as written'
}

/** Resolves text-cleaning capabilities for a local model, selection, or read-aloud route. */
export function speechCapabilitiesFor(target: ReadAloudRoute | ReadAloudSelection | LocalTtsModel | null | undefined): SpeechCapabilities {
  if (!target) return {}
  if ('runtime' in target) {
    if (target.runtime === 'supertonic' && target.id === 'supertonic-3') return { explicitLaugh: true }
    if (target.runtime === 'kokoro') return { preserveParentheses: true }
    return {}
  }
  if (target.source === 'remote') return REMOTE_SPEECH_CAPABILITIES
  if (target.source === 'local') {
    if (target.modelId === 'supertonic-3') return { explicitLaugh: true }
    if (target.modelId === 'kokoro-82m') return { preserveParentheses: true }
    return {}
  }
  // Exact match only: do not enable English bracket directions for Arabic Orpheus.
  if (target.source === 'provider' && ['groq', 'speech-groq'].includes(target.providerId) && target.modelId === 'canopylabs/orpheus-v1-english') {
    return { preserveBracketDirections: GROQ_ORPHEUS_ENGLISH_DIRECTIONS, acts: { laugh: '[laugh]', sigh: '[sigh]', excited: '[excited]', sad: '[sad]' } }
  }
  if (ELEVEN_ACTS.test(target.modelId)) return { preserveBracketDirections: ELEVEN_DIRECTIONS, acts: { laugh: '[laughs]', sigh: '[sighs]', excited: '[excited]', sad: '[sad]' } }
  return {}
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
/** By case, unlike `UNITS`: 5G and 4K are names. */
const EVERYDAY_UNITS: Record<string, readonly [one: string, more: string]> = {
  k: ['thousand', 'thousand'], g: ['gram', 'grams'], l: ['liter', 'liters'], L: ['liter', 'liters'],
  sec: ['second', 'seconds'], secs: ['second', 'seconds'], min: ['minute', 'minutes'], mins: ['minute', 'minutes'],
  hr: ['hour', 'hours'], hrs: ['hour', 'hours'], cal: ['calorie', 'calories'], kcal: ['calorie', 'calories'],
  lb: ['pound', 'pounds'], lbs: ['pound', 'pounds'], mm: ['millimeter', 'millimeters'], cm: ['centimeter', 'centimeters']
}
/** A sound of thought. A voice spells it out or moans it, so it is left to the screen. "10 mm" is a length. */
const HUM_RE = /(?<![\p{L}\p{N}'’-]|\d\s*)(?:h+m+|m{2,}|mm-?hmm|mhm)(?![\p{L}\p{N}'’-])[,.!…—-]*\s*/giu
/** What follows a fraction that is an amount: "9/8 of a cup", "3/5 mile". */
const AMOUNT_RE = /^\s+(?:of|cups?|inch(?:es)?|miles?|teaspoons?|tablespoons?|tsp|tbsp)\b/i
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
  let text = input.replace(HUM_RE, '')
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
  // Month + day: Dec 28 -> December twenty-eighth
  text = text.replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?\s+(3[01]|[12]\d|0?[1-9])\b(?![:.]\d)/g, (_m, mo, d) =>
    `${MONTHS.find((month) => month.startsWith(mo.slice(0, 3)))} ${ordinalWords(Number(d))}`)
  // Compact durations: 3h3m59s, 2m30s, 45s
  text = text.replace(/\b(?=\d+[hms])(\d+h)?(\d+m)?(\d+s)?\b/gi, (match) => (match.length >= 2 && /[hm]/i.test(match) ? durationToWords(match) : match))
  // Dimensions: 1280×720 or 1280x720
  text = text.replace(/\b(\d+)\s*[×x]\s*(\d+)\b/gi, (_m, a, b) => `${numberToWords(Number(a))} by ${numberToWords(Number(b))}`)
  // A range of times: 10:30-11:00 -> ten thirty to eleven o'clock
  text = text.replace(/\b(\d{1,2}:\d{2}(?:\s*[ap]m)?)\s*[-–—]\s*(?=\d{1,2}:\d{2}\b)/gi, '$1 to ')
  // Times: 10:30, 3:05 pm, 7:00, 9.30am. The space after a time without am or pm belongs to the next word.
  text = text.replace(/\b(\d{1,2})(?::(\d{2})(?::\d{2})?(?:\s*([ap]m))?|\.([0-5]\d)\s*([ap]m))\b/gi, (_m, h, colonMin, colonAp, dotMin, dotAp) => {
    const min = colonMin ?? dotMin
    const ap = colonAp ?? dotAp
    const hour = numberToWords(Number(h))
    const m = Number(min)
    const tail = ap ? ` ${ap.toLowerCase()}` : ''
    if (m === 0) return ap ? `${hour}${tail}` : `${hour} o'clock`
    return `${hour} ${m < 10 ? `oh ${numberToWords(m)}` : numberToWords(m)}${tail}`
  })
  // Rates: ₹1,500/month, 60 km/hour
  text = text.replace(/(?<=\d\s?[a-z]*)\s*\/\s*(second|minute|hour|day|night|week|month|year|person|serving)\b/gi, ' per $1')
  text = text.replace(/(?<![a-zA-Z\d.])(\d+(?:\.\d+)?)\s?(k|g|l|L|secs?|mins?|hrs?|k?cal|lbs?|[cm]m)(?![a-zA-Z\d])/g, (_m, n, unit) => `${n} ${EVERYDAY_UNITS[unit][n === '1' ? 0 : 1]}`)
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
  text = text.replace(/\b(\d+)\s*\/\s*(\d+)\b/g, (m, n, d, at: number, whole: string) => {
    const num = Number(n)
    const den = Number(d)
    if (den === 0) return m
    if (num === 24 && den === 7) return 'twenty-four seven'
    const amount = AMOUNT_RE.test(whole.slice(at + m.length))
    // A score or a count (7/10, 12/15, 5/5), not a fraction. A larger first number is neither: a date, a ratio.
    if (num > den && den > 4 && !amount) return `${numberToWords(num)} ${numberToWords(den)}`
    if (num === den || (!amount && (den > 8 || den === 5))) return `${numberToWords(num)} out of ${numberToWords(den)}`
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
    .replace(/[^\p{L}\p{M}\p{Number}\s.,;:!?'"‘’“”„«»()[\]{}\-–—…&%$€£¥₹₩₿°×+#/]/gu, ' ')
    // Replace leftover slashes not part of a numeric fraction.
    .replace(/(?<!\d)\s*\/\s*(?!\d)/g, ' ')
    // A dash between two whole numbers is a range (`2—3`, `665–884`, `5 - 9`), read as "to" later.
    // Any other em dash, en dash or spaced hyphen (`0.5 - 1.5`, `10:30 - 11:00`) is a spoken break,
    // kept as one spaced em dash.
    .replace(/(?<![\d.:,\-–/])(\d+)\s*(?:[—–]|\s-\s)\s*(?=\d+(?![\d\-–/]|[.,:]\d))/g, '$1–')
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
function flattenBrackets(text: string, preserveParentheses = false): string {
  const stack: Array<{ open: string; buf: string }> = [{ open: '', buf: '' }]
  const openToClose: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  for (const ch of text) {
    if (ch in openToClose) {
      stack.push({ open: ch, buf: '' })
    } else if ((ch === ')' || ch === ']' || ch === '}') && stack.length > 1) {
      const frame = stack.pop()!
      const inner = tidyPunctuation(frame.buf)
      // Drop pure empty/metadata brackets and fold real asides as comma pauses (or keep parens when the engine handles them).
      if (inner && hasSpokenContent(inner)) {
        stack[stack.length - 1].buf += preserveParentheses && frame.open === '(' ? ` (${inner}) ` : `, ${inner}, `
      } else {
        stack[stack.length - 1].buf += ' '
      }
    } else if (ch === ')' || ch === ']' || ch === '}') {
      stack[stack.length - 1].buf += ' '
    } else {
      stack[stack.length - 1].buf += ch
    }
  }
  while (stack.length > 1) {
    const frame = stack.pop()!
    const inner = tidyPunctuation(frame.buf)
    if (inner && hasSpokenContent(inner)) {
      stack[stack.length - 1].buf += preserveParentheses && frame.open === '(' ? ` (${inner}` : `, ${inner}`
    }
  }
  return stack[0].buf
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
    .replace(/"([^"]*)"/g, (pair, inner: string) => (hasSpokenContent(inner) ? pair : ' '))
    .replace(/^\s*[,:;.\-–—…]+\s*/, '')
    .replace(/\s*[,:;\-–—]+\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Whether there are words to say. A direction like `[laughs]` is none: a voice refuses one sent on its own. */
export function hasSpokenContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text.replace(DIRECTION_ONLY, ' '))
}

interface TagProtector {
  text: string
  restore: (input: string) => string
  restoreDisplay: (input: string) => string
}

const DIRECTION_ONLY = new RegExp(`<laugh>|\\[(?:${[...ELEVEN_DIRECTIONS, ...GROQ_ORPHEUS_ENGLISH_DIRECTIONS].join('|')})\\]`, 'gi')

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const ACT_BY_EMOJI = new Map(Object.entries(VOCAL_ACTS).flatMap(([act, emojis]) => emojis.map((emoji) => [emoji as string, act as VocalAct])))
const ACT_EMOJI = `(?:${[...ACT_BY_EMOJI.keys()].join('|')})`
/** A run of them (`😂😂😂`) is one act, the first. */
const ACT_RE = new RegExp(`(${ACT_EMOJI})(?:\\s*${ACT_EMOJI})*`, 'gu')

/**
 * Replaces allowlisted vocal directions and acted emoji outside code spans and fences with ASCII word
 * sentinels before Remark parses, so Remark and text cleaning leave them intact.
 */
function protectEngineTags(markdown: string, capabilities: SpeechCapabilities | undefined): TagProtector {
  const bracketDirs = capabilities?.preserveBracketDirections?.filter(Boolean) ?? []
  const acts = capabilities?.acts
  if (!acts && bracketDirs.length === 0 && !markdown.includes('[') && !markdown.includes('<')) {
    return { text: markdown, restore: (input) => input, restoreDisplay: (input) => input }
  }
  let prefix = 'ZZQTAG'
  while (markdown.includes(prefix)) prefix += 'X'
  const values: Array<{ spoken: string; display: string }> = []
  const stash = (display: string, spoken: string): string => `${prefix}${values.push({ spoken, display }) - 1}ZZQ`
  const directions = [...new Set([...bracketDirs, ...ELEVEN_DIRECTIONS, 'laugh', 'sigh'])]
  const bracketRe = new RegExp(String.raw`(?<![\\\w!])\[(${directions.map(escapeRe).join('|')})\](?![\w([:])`, 'gi')
  const protectProse = (segment: string): string => {
    // Only standalone directions in prose. Keep links, identifiers, escapes and code as ordinary text.
    let out = segment.replace(bracketRe, (match, name: string) =>
      bracketDirs.includes(name.toLowerCase()) ? stash(match, match.toLowerCase()) : ' ')
    // Supertonic may only pause for this. Never infer a tag from an emoji on this engine.
    out = out.replace(/<laugh>/gi, (tag) => capabilities?.explicitLaugh ? stash(tag, '<laugh>') : ' ')
    if (acts) {
      out = out.replace(ACT_RE, (match, emoji: string, at: number, whole: string) => {
        const said = acts === 'as written' ? emoji : acts[ACT_BY_EMOJI.get(emoji)!]
        // An emoji may touch the words around it; the sentinel must not become part of them.
        const before = /[\p{L}\p{N}.,!?;:…)"”’]$/u.test(whole.slice(0, at)) ? ' ' : ''
        const after = /^[\p{L}\p{N}]/u.test(whole.slice(at + match.length)) ? ' ' : ''
        return `${before}${stash(match, said)}${after}`
      })
    }
    return out
  }
  const replaceOutsideInlineCode = (line: string): string =>
    line.split(/(`+[^`]*`+)/).map((part, idx) => (idx % 2 === 1 ? part : protectProse(part))).join('')

  let fence: string | null = null
  const lines = markdown.split('\n').map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) {
        fence = null
      }
      return line
    }
    if (marker) {
      fence = marker
      return line
    }
    return replaceOutsideInlineCode(line)
  })
  const restoreRe = values.length > 0 ? new RegExp(`${prefix}(\\d+)ZZQ`, 'g') : null
  return {
    text: lines.join('\n'),
    restore: (input) => (restoreRe ? input.replace(restoreRe, (_m, idx) => values[Number(idx)]?.spoken ?? '') : input),
    restoreDisplay: (input) =>
      restoreRe
        ? input.replace(restoreRe, (_m, idx) => values[Number(idx)]?.display ?? '').replace(/\s+/g, ' ').trim()
        : input
  }
}

function finalizeSpokenText(raw: string, english: boolean, capabilities?: SpeechCapabilities, restore?: (input: string) => string): string {
  let text = flattenBrackets(cleanRawText(raw), Boolean(capabilities?.preserveParentheses))
  text = tidyPunctuation(text)
  if (english && text) {
    text = tidyPunctuation(expandEnglishPhrasing(text))
  } else {
    text = text.replace(/#/g, ' ').replace(/\s*\/\s*/g, ' ')
  }
  if (restore) text = restore(text)
  return hasSpokenContent(text) ? text : ''
}

// ---------------------------------------------------------------------------------------------
// Smart spoken references (code, diagrams, large tables, applets, images, files, formulas, links)
// ---------------------------------------------------------------------------------------------

type ReferenceKind = 'code' | 'diagram' | 'table' | 'applet' | 'image' | 'file' | 'formula' | 'link'

interface SpokenReference {
  kind: ReferenceKind
  count: number
  titles?: string[]
}

type RawBlockItem =
  | { kind: 'prose'; text: string; displayText?: string; pauseAfter: number }
  | { kind: 'ref'; ref: SpokenReference }

interface SpokenBlock {
  text: string
  displayText?: string
  pauseAfter: number
  synthetic?: true
}

const REFERENCE_NOUNS: Record<ReferenceKind, string> = {
  code: '(?:codes?|snippets?|scripts?|commands?|diffs?|patch(?:es)?|implementations?)',
  diagram: '(?:diagrams?|charts?|flowcharts?|graphs?|mermaid)',
  table: '(?:tables?|comparisons?|matrix|matrices|breakdowns?)',
  applet: '(?:applets?|widgets?|interactives?|mini apps?)',
  image: '(?:images?|pictures?|photos?|screenshots?|visuals?|figures?)',
  file: '(?:files?|attachments?|documents?|pdfs?|reports?|exports?|logs?)',
  formula: '(?:formulas?|equations?|expressions?|math)',
  link: '(?:links?|urls?|sources?|pages?|references?)'
}
const REFERENCE_KINDS = Object.keys(REFERENCE_NOUNS) as ReferenceKind[]
const REFERENCE_NOUN_RES: Record<ReferenceKind, RegExp> = {
  code: new RegExp(`\\b${REFERENCE_NOUNS.code}\\b`, 'i'),
  diagram: new RegExp(`\\b${REFERENCE_NOUNS.diagram}\\b`, 'i'),
  table: new RegExp(`\\b${REFERENCE_NOUNS.table}\\b`, 'i'),
  applet: new RegExp(`\\b${REFERENCE_NOUNS.applet}\\b`, 'i'),
  image: new RegExp(`\\b${REFERENCE_NOUNS.image}\\b`, 'i'),
  file: new RegExp(`\\b${REFERENCE_NOUNS.file}\\b`, 'i'),
  formula: new RegExp(`\\b${REFERENCE_NOUNS.formula}\\b`, 'i'),
  link: new RegExp(`\\b${REFERENCE_NOUNS.link}\\b`, 'i')
}
const GLOBAL_REFERENCE_POINTER_RE = /\b(?:in chat|in the chat|in the document|for your reference)\b/i
const LOCATION_POINTER = '(?:below|above|see|check|shown|listed|attached)'
const REFERENCE_POINTER_RES: Record<ReferenceKind, RegExp> = {
  code: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.code}\\b|\\b${REFERENCE_NOUNS.code}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  diagram: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.diagram}\\b|\\b${REFERENCE_NOUNS.diagram}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  table: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.table}\\b|\\b${REFERENCE_NOUNS.table}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  applet: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.applet}\\b|\\b${REFERENCE_NOUNS.applet}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  image: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.image}\\b|\\b${REFERENCE_NOUNS.image}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  file: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.file}\\b|\\b${REFERENCE_NOUNS.file}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  formula: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.formula}\\b|\\b${REFERENCE_NOUNS.formula}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i'),
  link: new RegExp(`(?:\\b${LOCATION_POINTER}\\b[\\s\\S]{0,40}\\b${REFERENCE_NOUNS.link}\\b|\\b${REFERENCE_NOUNS.link}\\b[\\s\\S]{0,40}\\b(?:below|above|shown|listed|attached)\\b)`, 'i')
}
const TINY_TABLE_MAX_ROWS = 3
const TINY_TABLE_MAX_COLS = 3
const TINY_TABLE_MAX_CHARS = 180
const COMPLEX_LATEX_RE = /\\(?:begin\{|frac\{|sum\b|int\b|prod\b|sqrt\{|matrix\b|pmatrix\b|bmatrix\b)/
const BARE_URL_RE = /^(?:https?:\/\/|www\.)\S+$/i

function normalizeUrlForCompare(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '')
}

function rawParagraphText(nodes: readonly RootContent[]): string {
  let out = ''
  for (const node of nodes as readonly unknown[] as Array<Record<string, unknown>>) {
    const type = node.type as string
    if (type === 'text' || type === 'inlineCode') out += String(node.value ?? '')
    else if (type === 'break') out += '\n'
    else if (Array.isArray(node.children)) out += rawParagraphText(node.children as RootContent[])
  }
  return out
}

const isIgnorableInline = (child: RootContent): boolean =>
  child.type === 'break' || (child.type === 'text' && !child.value.trim())

function isPureImageParagraph(children: readonly RootContent[]): number {
  const meaningful = children.filter((child) => !isIgnorableInline(child))
  if (meaningful.length === 0) return 0
  let count = 0
  for (const child of meaningful) {
    if (child.type === 'image') {
      count += 1
    } else if (child.type === 'link') {
      const inner = child.children.filter((c) => !isIgnorableInline(c))
      if (inner.length === 0 || !inner.every((c) => c.type === 'image')) return 0
      count += inner.length
    } else {
      return 0
    }
  }
  return count
}

function isPureBareLinkParagraph(children: readonly RootContent[]): number {
  const meaningful = children.filter((child) => !isIgnorableInline(child))
  if (meaningful.length === 0) return 0
  let count = 0
  for (const child of meaningful) {
    if (child.type === 'text') {
      const tokens = child.value.trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 0 || !tokens.every((tok) => BARE_URL_RE.test(tok))) return 0
      count += tokens.length
    } else if (child.type === 'link') {
      const text = rawParagraphText(child.children as unknown as RootContent[]).trim()
      if (!text || normalizeUrlForCompare(text) !== normalizeUrlForCompare(child.url)) return 0
      count += 1
    } else {
      return 0
    }
  }
  return count
}

function isPureFormulaParagraph(children: readonly RootContent[], rawSource?: string): boolean {
  const raw = (rawSource ?? rawParagraphText(children)).trim()
  if (!raw) return false
  // Match one single display-math block without spanning across two separate blocks.
  if (/^\$\$(?:(?!\$\$).)+\$\$$/s.test(raw) || /^\\\[(?:(?!\\\]).)+\\\]$/s.test(raw)) return true
  if (!COMPLEX_LATEX_RE.test(raw)) return false
  // Strip LaTeX commands, delimiters, and math tokens; skip reference only if meaningful prose words remain.
  const remainder = raw
    .replace(/\$\$|\\\[|\\\]|\\\(|\\\)|\$/g, ' ')
    .replace(/\\(?:begin|end)\{[^}]*\}/g, ' ')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}()[\]^_+=*/<>|\\&.,;:!?0-9-]/g, ' ')
  return !/\b\p{L}{2,}\b/u.test(remainder)
}

function extractAppletTitle(source: string): string | undefined {
  try {
    const parsed = JSON.parse(source) as { title?: unknown }
    if (typeof parsed?.title === 'string' && parsed.title.trim()) return parsed.title.trim()
  } catch {
    return undefined
  }
  return undefined
}

function formatTitleList(titles: readonly string[]): string {
  if (titles.length === 1) return titles[0]!
  if (titles.length === 2) return `${titles[0]} and ${titles[1]}`
  return `${titles.slice(0, -1).join(', ')}, and ${titles.at(-1)}`
}

function formatReference(ref: SpokenReference, surface: SpeechSurface): string {
  const place = surface === 'document' ? 'in the document' : 'in chat'
  const many = ref.count !== 1
  const num = numberToWords(ref.count)
  if (ref.kind === 'applet') {
    const titles = ref.titles?.filter(Boolean) ?? []
    if (titles.length === ref.count && titles.length > 0) {
      return many
        ? `The ${formatTitleList(titles)} applets are ${place} for your reference.`
        : `The ${titles[0]} applet is ${place} for your reference.`
    }
    return many
      ? `There are ${num} applets ${place} for your reference.`
      : `There's an applet ${place} for your reference.`
  }
  if (ref.kind === 'file') {
    return many
      ? `There are ${num} files attached ${place} for your reference.`
      : `There's a file attached ${place} for your reference.`
  }
  const labels: Record<Exclude<ReferenceKind, 'applet' | 'file'>, [string, string]> = {
    code: ['a code snippet', 'code snippets'],
    diagram: ['a diagram', 'diagrams'],
    table: ['a table', 'tables'],
    image: ['an image', 'images'],
    formula: ['a formula', 'formulas'],
    link: ['a link', 'links']
  }
  const [one, plural] = labels[ref.kind]
  return many
    ? `There are ${num} ${plural} ${place} for your reference.`
    : `There's ${one} ${place} for your reference.`
}

function isReferenceMentioned(ref: SpokenReference, lastHumanProse: string): boolean {
  if (!lastHumanProse) return false
  // Exclude "for your reference" so the word "reference" never matches as a link noun.
  const prose = lastHumanProse.replace(/\bfor your reference\b/gi, ' ')
  if (ref.kind === 'applet' && ref.titles && ref.titles.length > 0) {
    const lower = prose.toLowerCase()
    const hasAppletWordOrPointer = /\bapplets?\b/i.test(prose) || new RegExp(`\\b${LOCATION_POINTER}\\b`, 'i').test(prose)
    if (hasAppletWordOrPointer && ref.titles.every((title) => lower.includes(title.toLowerCase()))) return true
  }
  if (REFERENCE_POINTER_RES[ref.kind].test(prose)) return true
  if (GLOBAL_REFERENCE_POINTER_RE.test(lastHumanProse)) {
    const mentionedKinds = REFERENCE_KINDS.filter((kind) => REFERENCE_NOUN_RES[kind].test(prose))
    if (mentionedKinds.length === 0 || mentionedKinds.includes(ref.kind)) return true
  }
  return false
}

function appendAttachmentRefs(
  attachments: SpeechAttachments | undefined,
  seenAppletTitles: Set<string>,
  out: RawBlockItem[]
): void {
  if (!attachments) return
  for (const rawTitle of attachments.applets ?? []) {
    const title = rawTitle.trim()
    const key = title.toLowerCase()
    if (title && seenAppletTitles.has(key)) continue
    if (title) seenAppletTitles.add(key)
    out.push({ kind: 'ref', ref: { kind: 'applet', count: 1, ...(title ? { titles: [title] } : {}) } })
  }
  if ((attachments.images ?? 0) > 0) {
    out.push({ kind: 'ref', ref: { kind: 'image', count: attachments.images! } })
  }
  if ((attachments.files ?? 0) > 0) {
    out.push({ kind: 'ref', ref: { kind: 'file', count: attachments.files! } })
  }
}

function groupConsecutiveRefs(items: readonly RawBlockItem[]): RawBlockItem[] {
  const out: RawBlockItem[] = []
  for (const item of items) {
    const prev = out.at(-1)
    if (item.kind === 'ref' && prev?.kind === 'ref' && prev.ref.kind === item.ref.kind) {
      prev.ref.count += item.ref.count
      if (item.ref.titles?.length) {
        const merged = [...(prev.ref.titles ?? [])]
        for (const title of item.ref.titles) {
          if (!merged.some((existing) => existing.toLowerCase() === title.toLowerCase())) merged.push(title)
        }
        prev.ref.titles = merged
      }
      continue
    }
    out.push(item.kind === 'ref'
      ? { kind: 'ref', ref: { kind: item.ref.kind, count: item.ref.count, ...(item.ref.titles ? { titles: [...item.ref.titles] } : {}) } }
      : item)
  }
  return out
}

function resolveRawItems(
  items: readonly RawBlockItem[],
  surface: SpeechSurface,
  previousSpokenText: string | undefined
): SpokenBlock[] {
  const blocks: SpokenBlock[] = []
  let lastHumanProse = previousSpokenText?.trim() ?? ''
  for (const item of groupConsecutiveRefs(items)) {
    if (item.kind === 'prose') {
      blocks.push({
        text: item.text,
        pauseAfter: item.pauseAfter,
        ...(item.displayText ? { displayText: item.displayText } : {})
      })
      lastHumanProse = item.text
      continue
    }
    if (isReferenceMentioned(item.ref, lastHumanProse)) continue
    blocks.push({ text: formatReference(item.ref, surface), pauseAfter: PAUSE_PARAGRAPH, synthetic: true })
  }
  return blocks
}

/** Renders attachment references not already covered by `markdown`'s own human prose or applet fences. */
export function unmentionedAttachmentReferences(
  markdown: string,
  attachments: SpeechAttachments | undefined,
  surface: SpeechSurface = 'chat'
): string {
  if (!hasSpeechAttachments(attachments)) return ''
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const seenAppletTitles = new Set<string>()
  let lastHumanProse = ''
  if (normalized.trim()) {
    const items: RawBlockItem[] = []
    const tree = mdParser.parse(normalized)
    collectBlocks(tree.children as RootContent[], normalized, looksEnglish(normalized), undefined, (input) => input, (input) => input, seenAppletTitles, { seen: false, nested: false }, items)
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i]!
      if (item.kind === 'prose') {
        lastHumanProse = item.text
        break
      }
    }
  }
  const refItems: RawBlockItem[] = []
  appendAttachmentRefs(attachments, seenAppletTitles, refItems)
  return resolveRawItems(refItems, surface, lastHumanProse)
    .map((block) => block.text)
    .join(' ')
    .trim()
}

// ---------------------------------------------------------------------------------------------
// Single-pass AST walk: blocks -> clean prose -> spoken chunks with pause hints
// ---------------------------------------------------------------------------------------------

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

function plainDisplayText(nodes: readonly RootContent[]): string {
  let out = ''
  for (const node of nodes as readonly unknown[] as Array<Record<string, unknown>>) {
    const type = node.type as string
    if (type === 'text' || type === 'inlineCode') {
      out += String(node.value ?? '')
    } else if (type === 'link') {
      out += plainDisplayText((node.children as RootContent[]) ?? [])
    } else if (type === 'image' || type === 'html' || type === 'footnoteReference') {
      continue
    } else if (type === 'break') {
      out += ' '
    } else if (Array.isArray(node.children)) {
      out += plainDisplayText(node.children as RootContent[])
    }
  }
  return out.replace(/\s+/g, ' ').trim()
}

function normalizeQuotesForSplit(text: string): string {
  return text.replace(/[“”«»„]/g, '"').replace(/[‘’]/g, "'")
}

function tableCellText(cell: TableCell | undefined, preserveParentheses: boolean): string {
  return cell ? tidyPunctuation(flattenBrackets(inlineText(cell.children as unknown as RootContent[]), preserveParentheses)) : ''
}

/** What the walk knows about numbered lists. */
interface ListWalk {
  /** A numbered list came earlier in the reply, so one starting at 2 goes on with it (code between two steps ends a list). */
  seen: boolean
  /** Inside a numbered item, where a second "first, second" would be mistaken for the outer one. */
  nested: boolean
}

/** A list going on from an earlier one starts at most here: anything above is a number the reply says, such as a year. */
const MAX_CONTINUED_START = 20

/** An item's text with its place said first, unless it says it itself. */
function withPlace(text: string, place: number): string {
  const word = ordinalWords(place)
  if (new RegExp(`^${word}\\b`, 'i').test(text)) return text
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}, ${text}`
}

function collectBlocks(
  nodes: readonly RootContent[],
  source: string,
  english: boolean,
  capabilities: SpeechCapabilities | undefined,
  restore: (input: string) => string,
  restoreDisplay: (input: string) => string,
  seenAppletTitles: Set<string>,
  lists: ListWalk,
  out: RawBlockItem[]
): void {
  const preserveParens = Boolean(capabilities?.preserveParentheses)
  for (const node of nodes) {
    if (node.type === 'thematicBreak' || node.type === 'html' || node.type === 'yaml' || node.type === 'definition') {
      continue
    }
    if (node.type === 'code') {
      const lang = node.lang?.trim().toLowerCase() ?? ''
      if (lang === 'mousse-applet') {
        const title = extractAppletTitle(node.value)
        if (title) seenAppletTitles.add(title.toLowerCase())
        out.push({ kind: 'ref', ref: { kind: 'applet', count: 1, ...(title ? { titles: [title] } : {}) } })
      } else if (lang === 'mermaid') {
        out.push({ kind: 'ref', ref: { kind: 'diagram', count: 1 } })
      } else {
        out.push({ kind: 'ref', ref: { kind: 'code', count: 1 } })
      }
      continue
    }
    if (node.type === 'heading') {
      const text = finalizeSpokenText(inlineText(node.children as unknown as RootContent[]), english, capabilities, restore)
      if (text) {
        const displayText = restoreDisplay(plainDisplayText(node.children as unknown as RootContent[]))
        out.push({ kind: 'prose', text, ...(displayText ? { displayText } : {}), pauseAfter: PAUSE_PARAGRAPH })
      }
      continue
    }
    if (node.type === 'paragraph') {
      const imageCount = isPureImageParagraph(node.children)
      if (imageCount > 0) {
        out.push({ kind: 'ref', ref: { kind: 'image', count: imageCount } })
        continue
      }
      const linkCount = isPureBareLinkParagraph(node.children)
      if (linkCount > 0) {
        out.push({ kind: 'ref', ref: { kind: 'link', count: linkCount } })
        continue
      }
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      const rawSlice = start !== undefined && end !== undefined ? source.slice(start, end) : undefined
      if (isPureFormulaParagraph(node.children, rawSlice)) {
        out.push({ kind: 'ref', ref: { kind: 'formula', count: 1 } })
        continue
      }
      const text = finalizeSpokenText(inlineText(node.children as unknown as RootContent[]), english, capabilities, restore)
      if (text) {
        const displayText = restoreDisplay(plainDisplayText(node.children as unknown as RootContent[]))
        out.push({ kind: 'prose', text, ...(displayText ? { displayText } : {}), pauseAfter: PAUSE_PARAGRAPH })
      }
      continue
    }
    if (node.type === 'blockquote') {
      collectBlocks(node.children, source, english, capabilities, restore, restoreDisplay, seenAppletTitles, lists, out)
      continue
    }
    if (node.type === 'list') {
      const start = node.ordered && !lists.nested ? node.start ?? 1 : undefined
      // Markdown makes a list of any line that starts with a number and a dot: "42. Want another one?" answers with 42.
      const isNumber = start !== undefined && start > 1 && !(lists.seen && start <= MAX_CONTINUED_START)
      if (start !== undefined) lists.seen = true
      for (const [index, item] of node.children.entries()) {
        const place = start === undefined ? undefined : start + index
        if (place !== undefined && (isNumber || item.children.length === 0)) {
          out.push({ kind: 'prose', text: finalizeSpokenText(String(place), english, capabilities, restore), pauseAfter: PAUSE_SENTENCE })
        }
        const before = out.length
        const inside = place === undefined ? lists : { seen: true, nested: true }
        collectBlocks(item.children, source, english, capabilities, restore, restoreDisplay, seenAppletTitles, inside, out)
        const first = out[before]
        if (english && place !== undefined && !isNumber && first?.kind === 'prose') first.text = withPlace(first.text, place)
        const last = out.at(-1)
        if (out.length > before && last?.kind === 'prose') last.pauseAfter = PAUSE_LIST_ITEM
      }
      const last = out.at(-1)
      if (last?.kind === 'prose') last.pauseAfter = PAUSE_PARAGRAPH
      continue
    }
    if (node.type === 'table') {
      const [header, ...rows] = node.children
      const headers = header ? header.children.map((cell) => tableCellText(cell, preserveParens)) : []
      const rowCells = rows.map((row) => row.children.map((cell) => tableCellText(cell, preserveParens)))
      const colCount = Math.max(headers.length, ...rowCells.map((cells) => cells.length), 0)
      const totalChars =
        headers.reduce((sum, cell) => sum + cell.length, 0) +
        rowCells.reduce((sum, cells) => sum + cells.reduce((rowSum, cell) => rowSum + cell.length, 0), 0)
      if (rows.length > TINY_TABLE_MAX_ROWS || colCount > TINY_TABLE_MAX_COLS || totalChars > TINY_TABLE_MAX_CHARS) {
        out.push({ kind: 'ref', ref: { kind: 'table', count: 1 } })
        continue
      }
      for (const row of rows) {
        const cells = row.children.map((cell) => tableCellText(cell, preserveParens))
        const parts: string[] = []
        for (let i = 0; i < cells.length; i++) {
          if (!cells[i]) continue
          parts.push(i > 0 && headers[i] && headers[i].length <= 24 ? `${headers[i]} ${cells[i]}` : cells[i])
        }
        const text = finalizeSpokenText(parts.join(', '), english, capabilities, restore)
        if (text) {
          // Join raw cell values with spaces so DOM word-token matching crosses <td> boundaries.
          const displayText = restoreDisplay(
            row.children
              .map((cell) => plainDisplayText(cell.children as unknown as RootContent[]))
              .filter(Boolean)
              .join(' ')
          )
          out.push({ kind: 'prose', text, ...(displayText ? { displayText } : {}), pauseAfter: PAUSE_LIST_ITEM })
        }
      }
      const last = out.at(-1)
      if (last?.kind === 'prose') last.pauseAfter = PAUSE_PARAGRAPH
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

/** The sentences of `text`, an emoji or direction left over after the last one counted with it. */
function wholeSentences(text: string): string[] {
  const parts: string[] = []
  for (const part of splitSentences(text)) {
    if (parts.length > 0 && !hasSpokenContent(part)) parts.push(`${parts.pop()} ${part}`)
    else parts.push(part)
  }
  return parts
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
  return /[.!?…]"?( \[[a-z]+\])*$/.test(t) ? t : `${t}.`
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
  /** Visible display text corresponding to this sentence, omitted for synthetic references. */
  displayText?: string
  pauseAfter: number
  /** Last sentence of its paragraph, heading, list item or table row. */
  endsBlock: boolean
  /** True when generated as a reference to code, a table, an applet, etc. */
  synthetic?: true
}

function blockSentences(blocks: readonly SpokenBlock[]): SpeechSentence[] {
  const sentences: SpeechSentence[] = []
  for (const block of blocks) {
    const parts = wholeSentences(block.text)
    const displayParts = !block.synthetic && block.displayText
      ? wholeSentences(normalizeQuotesForSplit(block.displayText))
      : []
    const aligned = displayParts.length === parts.length
    parts.forEach((part, idx) => {
      const last = idx === parts.length - 1
      const displayText = block.synthetic ? undefined : (aligned ? displayParts[idx] : undefined)
      sentences.push({
        text: ensureEndMark(part, false),
        ...(displayText ? { displayText } : {}),
        endsBlock: last,
        pauseAfter: last ? block.pauseAfter : PAUSE_SENTENCE,
        ...(block.synthetic ? { synthetic: true } : {})
      })
    })
  }
  return sentences
}

function sentenceSpan(sentence: SpeechSentence & { id: number }, weight: number): SpeechHighlightSpan {
  return {
    id: sentence.id,
    text: sentence.synthetic ? null : (sentence.displayText ?? sentence.text),
    weight: Math.max(1, weight)
  }
}

function chunkBlocks(blocks: readonly SpokenBlock[], { maxChars = MAX_SEGMENT_CHARS, fastStart = true, packAcrossBlocks = false }: SpeechPipelineOptions): SpeechChunk[] {
  let nextSentenceId = 1
  const sentences = blockSentences(blocks).map((sentence) => ({ ...sentence, id: nextSentenceId++ }))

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
    const spans: SpeechHighlightSpan[] = []

    while (i < sentences.length) {
      const candidate = body ? `${body} ${sentences[i].text}` : sentences[i].text
      if (candidate.length > limit) break
      body = candidate
      pauseAfter = sentences[i].pauseAfter
      spans.push(sentenceSpan(sentences[i], sentences[i].text.length))
      const brokeBlock = sentences[i].endsBlock
      i++
      if (brokeBlock && !packAcrossBlocks && (!isFirst || body.length >= 24)) break
      if (isFirst && body.length >= 24) break
    }

    if (!body && i < sentences.length) {
      const s = sentences[i]
      const cut = bestCut(s.text, target, limit)
      if (cut !== null) {
        body = s.text.slice(0, cut).trim()
        const rest = s.text.slice(cut).trim()
        spans.push(sentenceSpan(s, body.length))
        sentences[i] = { ...s, text: rest }
        endsMid = true
        pauseAfter = clausePause(body)
      } else if (s.text.length > maxChars) {
        // Hard ceiling (e.g. Groq Orpheus 200-char limit): ignore the number-word guard or hard-slice a giant token.
        const lastSpace = s.text.lastIndexOf(' ', maxChars)
        let hardCut = lastSpace > 0 ? lastSpace : maxChars
        if (lastSpace <= 0 && hardCut > 1) {
          const code = s.text.charCodeAt(hardCut - 1)
          if (code >= 0xd800 && code <= 0xdbff) hardCut -= 1
        }
        body = s.text.slice(0, hardCut).trim()
        const rest = s.text.slice(lastSpace > 0 ? lastSpace + 1 : hardCut).trim()
        spans.push(sentenceSpan(s, body.length))
        if (rest) {
          sentences[i] = { ...s, text: rest }
          endsMid = true
          pauseAfter = clausePause(body)
        } else {
          pauseAfter = s.pauseAfter
          i++
        }
      } else {
        body = s.text
        pauseAfter = s.pauseAfter
        spans.push(sentenceSpan(s, body.length))
        i++
      }
    } else if (body && isFirst && body.length < 24 && i < sentences.length) {
      // Pack a tiny opener ("Yes.", "You're right.") with the start of the next sentence so chunk 1 never stalls.
      const next = sentences[i]
      if (body.length + 1 + next.text.length <= limit) {
        body = `${body} ${next.text}`
        pauseAfter = next.pauseAfter
        spans.push(sentenceSpan(next, next.text.length))
        i++
      } else {
        const room = limit - body.length - 1
        const cut = bestCut(next.text, Math.max(14, FIRST_CHUNK_TARGET - body.length - 1), room)
        if (cut !== null) {
          const head = next.text.slice(0, cut).trim()
          body = `${body} ${head}`
          spans.push(sentenceSpan(next, head.length))
          sentences[i] = { ...next, text: next.text.slice(cut).trim() }
          endsMid = true
          pauseAfter = clausePause(body)
        }
      }
    }

    if (chunks.length > 0 && chunks.at(-1)!.endsMidSentence) startsMid = true
    const cleaned = body.trim()
    if (cleaned && hasSpokenContent(cleaned)) {
      chunks.push({
        text: cleaned,
        pauseAfter,
        startsMidSentence: startsMid,
        endsMidSentence: endsMid,
        ...(spans.length > 0 ? { spans } : {})
      })
      if (chunks.length === 1) rampBase = Math.max(cleaned.length, MIN_RAMP_BASE)
    }
  }
  return chunks
}

/**
 * Single pure pipeline: parses markdown structure once, drops/humanizes non-spoken artifacts
 * (code, paths, URLs, IDs, emojis, nested brackets, colons, math), emits spoken references for
 * rich blocks/attachments, and outputs chunks with natural pause hints.
 */
export function markdownToSpeechChunks(markdown: string, options: SpeechPipelineOptions = {}): SpeechChunk[] {
  const blocks = spokenBlocks(markdown, options)
  return blocks.length === 0 ? [] : chunkBlocks(blocks, options)
}

/** The spoken sentences of `markdown` in order, each with its pause, for a reply that is still streaming. */
export function markdownToSpeechSentences(markdown: string, options: SpeechPipelineOptions = {}): SpeechSentence[] {
  return blockSentences(spokenBlocks(markdown, options))
}

function spokenBlocks(markdown: string, options: SpeechPipelineOptions): SpokenBlock[] {
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const hasAttachments = hasSpeechAttachments(options.attachments)
  if (!normalized.trim() && !hasAttachments) return []
  const items: RawBlockItem[] = []
  const seenAppletTitles = new Set<string>()
  if (normalized.trim()) {
    const english = options.english ?? looksEnglish(normalized)
    const protectedDoc = protectEngineTags(normalized, options.capabilities)
    const tree = mdParser.parse(protectedDoc.text)
    collectBlocks(tree.children as RootContent[], protectedDoc.text, english, options.capabilities, protectedDoc.restore, protectedDoc.restoreDisplay, seenAppletTitles, { seen: options.listContinues ?? false, nested: false }, items)
  }
  appendAttachmentRefs(options.attachments, seenAppletTitles, items)
  return resolveRawItems(items, options.surface ?? 'chat', options.previousSpokenText)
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

/** Projects weighted `spans` proportionally across ordered sub-text lengths; a span's weights still add up to its own. */
export function projectSpansAcrossParts(
  spans: readonly SpeechHighlightSpan[] | undefined,
  partLengths: readonly number[]
): Array<SpeechHighlightSpan[] | undefined> {
  if (!spans || spans.length === 0) return partLengths.map(() => undefined)
  if (partLengths.length <= 1) return [spans.map((span) => ({ ...span }))]
  const totalSpanWeight = spans.reduce((sum, span) => sum + Math.max(0, span.weight), 0)
  const totalPartLen = partLengths.reduce((sum, len) => sum + Math.max(0, len), 0)
  if (totalSpanWeight <= 0 || totalPartLen <= 0) return partLengths.map(() => undefined)

  const ranges: Array<{ span: SpeechHighlightSpan; start: number; end: number }> = []
  let spanCursor = 0
  for (const span of spans) {
    const w = Math.max(0, span.weight)
    const start = spanCursor / totalSpanWeight
    spanCursor += w
    const end = spanCursor / totalSpanWeight
    if (w > 0) ranges.push({ span, start, end })
  }

  const out: Array<SpeechHighlightSpan[] | undefined> = []
  let partCursor = 0
  for (const len of partLengths) {
    const w = Math.max(0, len)
    const pStart = partCursor / totalPartLen
    partCursor += w
    const pEnd = partCursor / totalPartLen
    const partSpans: SpeechHighlightSpan[] = []
    if (w > 0) {
      for (const r of ranges) {
        const overlap = Math.min(pEnd, r.end) - Math.max(pStart, r.start)
        if (overlap > 1e-9) {
          partSpans.push({
            id: r.span.id,
            text: r.span.text,
            weight: overlap * totalSpanWeight,
            ...(r.span.targetKey ? { targetKey: r.span.targetKey } : {})
          })
        }
      }
    }
    out.push(partSpans.length > 0 ? partSpans : undefined)
  }
  return out
}

/** Splits already-cleaned text into chunks of at most `maxChars`, projecting `spans` proportionally when present. */
export function splitSpeechChunksWithSpans(
  text: string,
  maxChars: number,
  spans?: readonly SpeechHighlightSpan[]
): Array<{ text: string; spans?: readonly SpeechHighlightSpan[] }> {
  const parts = splitSpeechChunks(text, maxChars)
  if (parts.length === 0) return []
  const projected = projectSpansAcrossParts(spans, parts.map((part) => part.length))
  return parts.map((part, index) => {
    const partSpans = projected[index]
    return partSpans ? { text: part, spans: partSpans } : { text: part }
  })
}

/**
 * Splits a streaming sentence piece into speakable chunks. Short opening clauses go out right away
 * so audio starts while the reply is still arriving.
 */
export function createStreamSegmenter(): (piece: SpeechPiece) => SpeechChunk[] {
  let midSentence = false
  return ({ text, continues = false, pauseAfter, spans }) => {
    const cleaned = text.replace(/\s+/g, ' ').trim()
    if (!cleaned || !hasSpokenContent(cleaned)) return []
    const limit = MAX_SEGMENT_CHARS
    const target = MAX_SEGMENT_CHARS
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
      }
      rest = cut !== null ? rest.slice(cut).trim() : ''
    }
    if (spans && spans.length > 0 && out.length > 0) {
      const projected = projectSpansAcrossParts(spans, out.map((chunk) => chunk.text.length))
      out.forEach((chunk, index) => {
        if (projected[index]) chunk.spans = projected[index]
      })
    }
    return out
  }
}
