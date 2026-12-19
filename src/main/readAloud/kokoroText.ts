import { phonemize } from 'phonemizer'
import { espeakSafeText } from '../../shared/espeakText'
import type { KokoroTtsModel } from '../../shared/readAloud'
import { misakiPhonemes, type MisakiLexicon } from './misakiEn'

/**
 * Kokoro's text front end: a segment of text to the token ids and style vector the model takes,
 * which the native voice engine then voices. The text normalisation and the tokenizer are ported
 * from kokoro-js 1.2.1 (Apache-2.0, by hexgrad and Xenova); the tokenizer reads the model's
 * `tokenizer.json` the way transformers.js does for this model. The phonemes are Misaki's
 * (`misakiEn.ts`), the English front end Kokoro was trained on, with espeak-ng (`phonemizer`)
 * for the words Misaki's lexicon lacks.
 */

/** The model's input for one segment. */
export interface KokoroInputs {
  inputIds: number[]
  /** The voice's style for this many tokens, 256 values. */
  style: Float32Array
}

export type PhonemizeText = (text: string, language: string) => Promise<string[]>

/** Reads Misaki's American or British lexicon. */
export type ReadLexicon = (british: boolean) => Promise<MisakiLexicon>

export const STYLE_LENGTH = 256
/** Rows in a voice file: one style per token count. */
const VOICE_ROWS = 510
/**
 * The first row a segment uses. The rows for the shortest inputs speak faster and, for some
 * voices, higher: a short reply like "Hey, what's up?" came out up to a third faster than the
 * same words on row 100, where pace and pitch level off for all four voices measured (af_heart,
 * af_bella, am_michael, bf_emma).
 */
export const MIN_STYLE_ROW = 100

/** Times, years, and decimals as kokoro-js reads them. */
function splitNumber(match: string): string {
  if (match.includes('.')) return match
  if (match.includes(':')) {
    const [hours, minutes] = match.split(':').map(Number)
    if (minutes === 0) return `${hours} o'clock`
    return minutes < 10 ? `${hours} oh ${minutes}` : `${hours} ${minutes}`
  }
  const year = parseInt(match.slice(0, 4), 10)
  if (year < 1100 || year % 1000 < 10) return match
  const left = match.slice(0, 2)
  const right = parseInt(match.slice(2, 4), 10)
  const suffix = match.endsWith('s') ? 's' : ''
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return `${left} hundred${suffix}`
    if (right < 10) return `${left} oh ${right}${suffix}`
  }
  return `${left} ${right}${suffix}`
}

function flipMoney(match: string): string {
  const bill = match[0] === '$' ? 'dollar' : 'pound'
  if (isNaN(Number(match.slice(1)))) return `${match.slice(1)} ${bill}s`
  if (!match.includes('.')) {
    const plural = match.slice(1) === '1' ? '' : 's'
    return `${match.slice(1)} ${bill}${plural}`
  }
  const [whole, fraction] = match.slice(1).split('.')
  const cents = parseInt(fraction.padEnd(2, '0'), 10)
  const coins =
    match[0] === '$' ? (cents === 1 ? 'cent' : 'cents') : cents === 1 ? 'penny' : 'pence'
  return `${whole} ${bill}${whole === '1' ? '' : 's'} and ${cents} ${coins}`
}

function pointNumber(match: string): string {
  const [whole, fraction] = match.split('.')
  return `${whole} point ${fraction.split('').join(' ')}`
}

/**
 * kokoro-js's text normalisation, before phonemes, less its fixes for espeak-ng that Misaki's
 * lexicon does better: quotes and parentheses stay, as Kokoro has tokens for them, and words
 * like `yeah`, `APIs` and `e.g.` are left for the lexicon.
 */
export function normalizeKokoroText(text: string): string {
  return (
    text
      .replace(/[‘’]/g, "'")
      .replace(/«/g, '“')
      .replace(/»/g, '”')
      .replace(/、/g, ', ')
      .replace(/。/g, '. ')
      .replace(/！/g, '! ')
      .replace(/，/g, ', ')
      .replace(/：/g, ': ')
      .replace(/；/g, '; ')
      .replace(/？/g, '? ')
      .replace(/[^\S \n]/g, ' ')
      // Only the first run, as in kokoro-js.
      .replace(/  +/, ' ')
      .replace(/(?<=\n) +(?=\n)/g, '')
      .replace(/\bD[Rr]\.(?= [A-Z])/g, 'Doctor')
      .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, 'Mister')
      .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, 'Miss')
      .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, 'Mrs')
      .replace(/\betc\.(?! [A-Z])/gi, 'etc')
      .replace(/\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, splitNumber)
      .replace(/(?<=\d),(?=\d)/g, '')
      .replace(
        /[$£]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$£]\d+\.\d\d?\b/gi,
        flipMoney
      )
      .replace(/\d*\.\d+/g, pointNumber)
      .replace(/(?<=\d)-(?=\d)/g, ' to ')
      .trim()
  )
}

/**
 * Phonemes for `text` in Kokoro's spelling. `language` is the first letter of the voice: `a`
 * American English, `b` British English. The whole segment is phonemized at once, so each word
 * is read in its sentence (`the` before a vowel, a stressed word at the end of a phrase) and the
 * punctuation stays where it is.
 */
export async function kokoroPhonemes(
  text: string,
  language: string,
  lexicon: MisakiLexicon,
  speak: PhonemizeText = phonemize
): Promise<string> {
  // Other scripts and emoji would be read out as Unicode names and codes.
  const normalized = normalizeKokoroText(espeakSafeText(text))
  const voice = language === 'b' ? 'en' : 'en-us'
  return misakiPhonemes(normalized, lexicon, async (word) => (await speak(word, voice)).join(' '))
}

interface TokenizerJson {
  normalizer?: { type?: string; pattern?: { Regex?: string }; content?: string }
  pre_tokenizer?: {
    type?: string
    pattern?: { Regex?: string }
    behavior?: string
    invert?: boolean
  }
  post_processor?: { type?: string; special_tokens?: Record<string, { ids?: number[] }> }
  model?: { vocab?: Record<string, number> }
}

/** Longest input, the two boundary tokens included (`model_max_length` in `tokenizer_config.json`). */
export const MAX_TOKENS = 512

/**
 * Kokoro's tokenizer: characters the vocabulary does not have are dropped, every remaining
 * character is a token, and the boundary token `$` goes at both ends. Like kokoro-js, a longer
 * input is cut to `MAX_TOKENS`, dropping the closing `$`.
 */
export class KokoroTokenizer {
  private constructor(
    private readonly vocab: ReadonlyMap<string, number>,
    private readonly unsupported: RegExp,
    private readonly boundary: number
  ) {}

  /** Throws when the file is not shaped like Kokoro's. */
  static fromJson(json: unknown): KokoroTokenizer {
    const config = json as TokenizerJson
    const vocab = config.model?.vocab
    const pattern = config.normalizer?.pattern?.Regex
    const boundary = config.post_processor?.special_tokens?.$?.ids?.[0]
    const splitsCharacters =
      config.pre_tokenizer?.type === 'Split' &&
      config.pre_tokenizer.pattern?.Regex === '' &&
      config.pre_tokenizer.invert === false
    if (
      !vocab ||
      typeof vocab !== 'object' ||
      config.normalizer?.type !== 'Replace' ||
      typeof pattern !== 'string' ||
      config.normalizer.content !== '' ||
      !splitsCharacters ||
      config.post_processor?.type !== 'TemplateProcessing' ||
      typeof boundary !== 'number'
    ) {
      throw new Error('The voice model has a tokenizer this app does not know')
    }
    return new KokoroTokenizer(new Map(Object.entries(vocab)), new RegExp(pattern, 'gu'), boundary)
  }

  encode(phonemes: string): number[] {
    const ids = [this.boundary]
    for (const character of phonemes.replace(this.unsupported, ''))
      ids.push(this.vocab.get(character) ?? this.boundary)
    ids.push(this.boundary)
    return ids.slice(0, MAX_TOKENS)
  }
}

/**
 * The style for `tokens` input ids: the voice file's row for that many phonemes, and no lower
 * than `MIN_STYLE_ROW`.
 */
export function kokoroStyle(voice: Float32Array, tokens: number): Float32Array {
  const row = Math.min(Math.max(tokens - 2, MIN_STYLE_ROW), VOICE_ROWS - 1)
  const style = voice.slice(row * STYLE_LENGTH, (row + 1) * STYLE_LENGTH)
  if (style.length !== STYLE_LENGTH)
    throw new Error('The voice file is damaged. Download the model again.')
  return style
}

/** A file of the downloaded model; may fetch an optional voice first. */
export type ReadModelFile = (path: string) => Promise<Uint8Array>

/** Voices kept in memory; a read uses one voice, and each is about half a megabyte. */
const CACHED_VOICES = 2

/**
 * Turns segments into model inputs for one downloaded Kokoro model. Its tokenizer, the voices
 * last used and Misaki's lexicon for each accent in use are kept in memory.
 */
export class KokoroFrontEnd {
  private tokenizer: Promise<KokoroTokenizer> | null = null
  private readonly voices = new Map<string, Promise<Float32Array>>()
  private readonly lexicons = new Map<boolean, Promise<MisakiLexicon>>()

  constructor(
    private readonly model: KokoroTtsModel,
    private readonly readFile: ReadModelFile,
    private readonly readLexicon: ReadLexicon,
    private readonly speak: PhonemizeText = phonemize
  ) {}

  /** `voice` falls back to the model's default when the model has no voice of that name. */
  async prepare(text: string, voice: string): Promise<KokoroInputs> {
    const known = this.model.voices.some((entry) => entry.id === voice)
      ? voice
      : this.model.defaultVoice
    const [tokenizer, voiceData, lexicon] = await Promise.all([
      this.loadTokenizer(),
      this.loadVoice(known),
      this.loadLexicon(known[0] === 'b')
    ])
    const phonemes = await kokoroPhonemes(text, known[0], lexicon, this.speak)
    const inputIds = tokenizer.encode(phonemes)
    return { inputIds, style: kokoroStyle(voiceData, inputIds.length) }
  }

  private loadTokenizer(): Promise<KokoroTokenizer> {
    if (this.tokenizer) return this.tokenizer
    const loading = this.readFile('tokenizer.json').then((bytes) =>
      KokoroTokenizer.fromJson(JSON.parse(new TextDecoder().decode(bytes)))
    )
    // A failed read is tried again next time.
    loading.catch(() => {
      if (this.tokenizer === loading) this.tokenizer = null
    })
    this.tokenizer = loading
    return loading
  }

  private loadLexicon(british: boolean): Promise<MisakiLexicon> {
    const cached = this.lexicons.get(british)
    if (cached) return cached
    const loading = this.readLexicon(british)
    // A failed read is tried again next time.
    loading.catch(() => {
      if (this.lexicons.get(british) === loading) this.lexicons.delete(british)
    })
    this.lexicons.set(british, loading)
    return loading
  }

  private loadVoice(voice: string): Promise<Float32Array> {
    const cached = this.voices.get(voice)
    if (cached) {
      this.voices.delete(voice)
      this.voices.set(voice, cached)
      return cached
    }
    const loading = this.readFile(`voices/${voice}.bin`).then((bytes) => {
      if (bytes.byteLength % 4 !== 0)
        throw new Error('The voice file is damaged. Download the model again.')
      return new Float32Array(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      )
    })
    loading.catch(() => {
      if (this.voices.get(voice) === loading) this.voices.delete(voice)
    })
    this.voices.set(voice, loading)
    while (this.voices.size > CACHED_VOICES) this.voices.delete(this.voices.keys().next().value!)
    return loading
  }
}
