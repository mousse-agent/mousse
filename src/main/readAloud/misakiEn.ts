import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * English phonemes as Misaki spells them: the G2P Kokoro v1.0 was trained on. Ported from
 * `hexgrad/misaki` 0.9.4 (Apache-2.0), `misaki/en.py` and `misaki/espeak.py`: the gold lexicon's
 * lookup, its rules for `-s`, `-ed` and `-ing`, its stress and its context (`the`/`to` before a
 * vowel, the stressed form of a word that ends a phrase), and espeak-ng mapped to Misaki's
 * phonemes (`E2M`) for words the lexicon lacks. Misaki tags words with spaCy; this has no
 * tagger, so the few words whose phonemes depend on a part of speech are guessed from their
 * neighbours (`guessTag`). Misaki's silver lexicon and its number reading are left out: numbers
 * and other unknown words are read by espeak-ng, as before.
 */

/** A gold lexicon entry: phonemes, or phonemes by part of speech (`null` spells the word out). */
export type MisakiEntry = string | Readonly<Record<string, string | null>>

export interface MisakiLexicon {
  readonly british: boolean
  readonly gold: ReadonlyMap<string, MisakiEntry>
}

/** espeak-ng's phonemes (IPA, with stress marks) for one word. */
export type SpeakWord = (word: string) => Promise<string>

/** Misaki's gold lexicons ship beside the app (`resources/misaki`). */
export function misakiLexiconDir(app: { isPackaged: boolean; getAppPath(): string }): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'misaki')
    : join(app.getAppPath(), 'resources', 'misaki')
}

/** Reads the American or British gold lexicon, unchanged from Misaki 0.9.4. */
export async function readMisakiLexicon(dir: string, british: boolean): Promise<MisakiLexicon> {
  const text = await readFile(join(dir, `${british ? 'gb' : 'us'}_gold.json`), 'utf8')
  const entries = Object.entries(JSON.parse(text) as Record<string, MisakiEntry>)
  return { british, gold: new Map(entries) }
}

const PRIMARY = 'ˈ'
const SECONDARY = 'ˌ'
const STRESSES = PRIMARY + SECONDARY
const VOWELS = new Set('AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻ')
const CONSONANTS = new Set('bdfhjklmnpstvwzðŋɡɹɾʃʒʤʧθ')
const US_TAUS = new Set('AIOWYiuæɑəɛɪɹʊʌ')
const DIPHTHONGS = new Set('AIOQWYʤʧ')
const NON_QUOTE_PUNCTS = new Set(';:,.!?—…')
/** Characters of a word that are dropped when they stand alone in it. */
const SUBTOKEN_JUNKS = new Set("',-._‘’/")
/** A list of words, space-separated. */
const words = (list: string): string[] => list.split(' ')

const SYMBOLS: Record<string, string> = {
  '%': 'percent',
  '&': 'and',
  '+': 'plus',
  '@': 'at',
  '/': 'slash'
}

interface Context {
  /** Whether the next word starts with a vowel; `null` when a phrase ends first. */
  futureVowel: boolean | null
  futureTo: boolean
}

const hasStress = (ps: string): boolean => ps.includes(PRIMARY) || ps.includes(SECONDARY)
const hasVowel = (ps: string): boolean => [...ps].some((c) => VOWELS.has(c))
const isLower = (word: string): boolean => word === word.toLowerCase()
const isUpper = (word: string): boolean => word === word.toUpperCase()
const isAlpha = (word: string): boolean => /^\p{L}+$/u.test(word)
const capitalize = (word: string): string =>
  word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()

/** Moves each stress mark to just before the next vowel. */
function restress(ps: string): string {
  const chars = [...ps].map((c, i) => ({ at: i, c }))
  for (const item of chars) {
    if (!STRESSES.includes(item.c)) continue
    const vowel = chars.findIndex((other, j) => j >= item.at && VOWELS.has(other.c))
    if (vowel >= 0) item.at = vowel - 0.5
  }
  return chars
    .sort((a, b) => a.at - b.at)
    .map((item) => item.c)
    .join('')
}

/** Misaki's `apply_stress`: below 0 lowers stress, above 0 raises it, `null` leaves it. */
export function applyStress(ps: string, stress: number | null): string {
  if (stress === null) return ps
  if (stress < -1) return ps.replaceAll(PRIMARY, '').replaceAll(SECONDARY, '')
  if (stress === -1 || ((stress === 0 || stress === -0.5) && ps.includes(PRIMARY))) {
    return ps.replaceAll(SECONDARY, '').replaceAll(PRIMARY, SECONDARY)
  }
  if ((stress === 0 || stress === 0.5 || stress === 1) && !hasStress(ps)) {
    return hasVowel(ps) ? restress(SECONDARY + ps) : ps
  }
  if (stress >= 1 && !ps.includes(PRIMARY) && ps.includes(SECONDARY))
    return ps.replaceAll(SECONDARY, PRIMARY)
  if (stress > 1 && !hasStress(ps)) return hasVowel(ps) ? restress(PRIMARY + ps) : ps
  return ps
}

function parentTag(tag: string | null): string | null {
  if (tag === null) return null
  if (tag.startsWith('VB')) return 'VERB'
  if (tag.startsWith('NN')) return 'NOUN'
  if (tag.startsWith('ADV') || tag.startsWith('RB')) return 'ADV'
  if (tag.startsWith('ADJ') || tag.startsWith('JJ')) return 'ADJ'
  return tag
}

class Lexicon {
  constructor(private readonly lexicon: MisakiLexicon) {}

  /** The gold entry, also under the word's other capitalisation as Misaki's `grow_dictionary` adds. */
  private gold(word: string): MisakiEntry | undefined {
    const direct = this.lexicon.gold.get(word)
    if (direct !== undefined || word.length < 2) return direct
    const lower = word.toLowerCase()
    if (word === capitalize(lower) && lower !== word) return this.lexicon.gold.get(lower)
    if (word === lower && capitalize(word) !== word) return this.lexicon.gold.get(capitalize(word))
    return undefined
  }

  /** Whether the gold lexicon has the word, under either capitalisation. */
  has(word: string): boolean {
    return this.gold(word) !== undefined
  }

  private goldString(word: string): string {
    const entry = this.gold(word)
    return typeof entry === 'string' ? entry : (entry?.DEFAULT ?? '')
  }

  /** Spells the word out by its letters, stressing the last. */
  private spelled(word: string): string | null {
    const letters = [...word].filter((c) => /\p{L}/u.test(c)).map((c) => this.gold(c.toUpperCase()))
    if (letters.some((ps) => typeof ps !== 'string')) return null
    const ps = applyStress(letters.join(''), 0)
    const last = ps.lastIndexOf(SECONDARY)
    return last < 0 ? ps : `${ps.slice(0, last)}${PRIMARY}${ps.slice(last + 1)}`
  }

  private specialCase(
    word: string,
    tag: string | null,
    stress: number | null,
    ctx: Context
  ): string | null {
    if (word in SYMBOLS) return this.lookup(SYMBOLS[word], null, null, ctx)
    const stripped = word.replace(/^\.+|\.+$/g, '')
    if (
      stripped.includes('.') &&
      isAlpha(word.replaceAll('.', '')) &&
      Math.max(...word.split('.').map((part) => part.length)) < 3
    ) {
      return this.spelled(word)
    }
    if (word === 'a' || word === 'A') return tag === 'DT' ? 'ɐ' : 'ˈA'
    if (word === 'am' || word === 'Am' || word === 'AM') {
      if (tag?.startsWith('NN')) return this.spelled(word)
      if (ctx.futureVowel === null || word !== 'am' || (stress !== null && stress > 0))
        return this.goldString('am')
      return 'ɐm'
    }
    if (word === 'an' || word === 'An' || word === 'AN') {
      if (word === 'AN' && tag?.startsWith('NN')) return this.spelled(word)
      return 'ɐn'
    }
    if (word === 'I' && tag === 'PRP') return `${SECONDARY}I`
    if ((word === 'by' || word === 'By' || word === 'BY') && parentTag(tag) === 'ADV') return 'bˈI'
    if (word === 'to' || word === 'To' || (word === 'TO' && (tag === 'TO' || tag === 'IN'))) {
      return ctx.futureVowel === null ? this.goldString('to') : ctx.futureVowel ? 'tʊ' : 'tə'
    }
    if (word === 'in' || word === 'In' || (word === 'IN' && tag !== 'NNP')) {
      return `${ctx.futureVowel === null || tag !== 'IN' ? PRIMARY : ''}ɪn`
    }
    if (word === 'the' || word === 'The' || (word === 'THE' && tag === 'DT'))
      return ctx.futureVowel === true ? 'ði' : 'ðə'
    if (tag === 'IN' && /^vs\.?$/i.test(word)) return this.lookup('versus', null, null, ctx)
    if (word === 'used' || word === 'Used' || word === 'USED') {
      const used = this.gold('used')
      const forms = typeof used === 'object' ? used : { DEFAULT: used ?? null }
      return ((tag === 'VBD' || tag === 'JJ') && ctx.futureTo ? forms.VBD : forms.DEFAULT) ?? null
    }
    return null
  }

  private isKnown(word: string): boolean {
    if (this.gold(word) !== undefined || word in SYMBOLS) return true
    if (!isAlpha(word) || !/^[A-Za-z'-]+$/.test(word)) return false
    if (word.length === 1) return true
    if (isUpper(word) && this.gold(word.toLowerCase()) !== undefined) return true
    return word.slice(1) === word.slice(1).toUpperCase()
  }

  private lookup(
    word: string,
    tag: string | null,
    stress: number | null,
    ctx: Context | null
  ): string | null {
    let isProperNoun = false
    if (isUpper(word) && this.gold(word) === undefined) {
      word = word.toLowerCase()
      isProperNoun = tag === 'NNP'
    }
    const entry = this.gold(word)
    let ps: string | null | undefined
    if (entry !== undefined && typeof entry !== 'string') {
      let key = tag
      if (ctx && ctx.futureVowel === null && 'None' in entry) key = 'None'
      else if (key === null || !(key in entry)) key = parentTag(tag)
      ps = key !== null && key in entry ? entry[key] : entry.DEFAULT
    } else {
      ps = entry
    }
    if (ps === undefined || ps === null || (isProperNoun && !ps.includes(PRIMARY))) {
      const spelled = this.spelled(word)
      if (spelled !== null) return spelled
    }
    return ps === undefined || ps === null ? null : applyStress(ps, stress)
  }

  private withS(stem: string | null): string | null {
    if (!stem) return null
    const last = stem.at(-1)!
    if ('ptkfθ'.includes(last)) return `${stem}s`
    if ('szʃʒʧʤ'.includes(last)) return `${stem}${this.lexicon.british ? 'ɪ' : 'ᵻ'}z`
    return `${stem}z`
  }

  private stemS(
    word: string,
    tag: string | null,
    stress: number | null,
    ctx: Context
  ): string | null {
    if (word.length < 3 || !word.endsWith('s')) return null
    let stem: string
    if (!word.endsWith('ss') && this.isKnown(word.slice(0, -1))) stem = word.slice(0, -1)
    else if (
      (word.endsWith("'s") || (word.length > 4 && word.endsWith('es') && !word.endsWith('ies'))) &&
      this.isKnown(word.slice(0, -2))
    ) {
      stem = word.slice(0, -2)
    } else if (word.length > 4 && word.endsWith('ies') && this.isKnown(`${word.slice(0, -3)}y`))
      stem = `${word.slice(0, -3)}y`
    else return null
    return this.withS(this.lookup(stem, tag, stress, ctx))
  }

  private withEd(stem: string | null): string | null {
    if (!stem) return null
    const last = stem.at(-1)!
    if ('pkfθʃsʧ'.includes(last)) return `${stem}t`
    if (last === 'd') return `${stem}${this.lexicon.british ? 'ɪ' : 'ᵻ'}d`
    if (last !== 't') return `${stem}d`
    if (this.lexicon.british || stem.length < 2) return `${stem}ɪd`
    if (US_TAUS.has(stem.at(-2)!)) return `${stem.slice(0, -1)}ɾᵻd`
    return `${stem}ᵻd`
  }

  private stemEd(
    word: string,
    tag: string | null,
    stress: number | null,
    ctx: Context
  ): string | null {
    if (word.length < 4 || !word.endsWith('d')) return null
    let stem: string
    if (!word.endsWith('dd') && this.isKnown(word.slice(0, -1))) stem = word.slice(0, -1)
    else if (
      word.length > 4 &&
      word.endsWith('ed') &&
      !word.endsWith('eed') &&
      this.isKnown(word.slice(0, -2))
    )
      stem = word.slice(0, -2)
    else return null
    return this.withEd(this.lookup(stem, tag, stress, ctx))
  }

  private withIng(stem: string | null): string | null {
    if (!stem) return null
    if (this.lexicon.british) {
      if ('əː'.includes(stem.at(-1)!)) return null
    } else if (stem.length > 1 && stem.at(-1) === 't' && US_TAUS.has(stem.at(-2)!)) {
      return `${stem.slice(0, -1)}ɾɪŋ`
    }
    return `${stem}ɪŋ`
  }

  private stemIng(
    word: string,
    tag: string | null,
    stress: number | null,
    ctx: Context
  ): string | null {
    if (word.length < 5 || !word.endsWith('ing')) return null
    let stem: string
    if (word.length > 5 && this.isKnown(word.slice(0, -3))) stem = word.slice(0, -3)
    else if (this.isKnown(`${word.slice(0, -3)}e`)) stem = `${word.slice(0, -3)}e`
    else if (
      word.length > 5 &&
      /([bcdgklmnprstvxz])\1ing$|cking$/.test(word) &&
      this.isKnown(word.slice(0, -4))
    )
      stem = word.slice(0, -4)
    else return null
    return this.withIng(this.lookup(stem, tag, stress, ctx))
  }

  private getWord(
    word: string,
    tag: string | null,
    stress: number | null,
    ctx: Context
  ): string | null {
    const special = this.specialCase(word, tag, stress, ctx)
    if (special !== null) return special
    const lower = word.toLowerCase()
    if (
      word.length > 1 &&
      isAlpha(word.replaceAll("'", '')) &&
      word !== lower &&
      (tag !== 'NNP' || word.length > 7) &&
      this.gold(word) === undefined &&
      (isUpper(word) || word.slice(1) === word.slice(1).toLowerCase()) &&
      (this.gold(lower) !== undefined ||
        this.stemS(lower, tag, stress, ctx) !== null ||
        this.stemEd(lower, tag, stress, ctx) !== null ||
        this.stemIng(lower, tag, stress, ctx) !== null)
    ) {
      word = lower
    }
    if (this.isKnown(word)) return this.lookup(word, tag, stress, ctx)
    if (word.endsWith("s'") && this.isKnown(`${word.slice(0, -2)}'s`))
      return this.lookup(`${word.slice(0, -2)}'s`, tag, stress, ctx)
    if (word.endsWith("'") && this.isKnown(word.slice(0, -1)))
      return this.lookup(word.slice(0, -1), tag, stress, ctx)
    return (
      this.stemS(word, tag, stress, ctx) ??
      this.stemEd(word, tag, stress, ctx) ??
      this.stemIng(word, tag, stress ?? 0.5, ctx)
    )
  }

  /** Phonemes for one word, or `null` when the lexicon does not know it. */
  word(text: string, tag: string | null, ctx: Context): string | null {
    const word = text.replace(/[‘’]/g, "'").normalize('NFKC')
    const stress = isLower(word) ? null : isUpper(word) ? 2 : 0.5
    return this.getWord(word, tag, stress, ctx)
  }
}

/**
 * Misaki's `EspeakFallback.E2M` for the tie-less IPA of the bundled espeak-ng: its diphthongs and
 * affricates become Misaki's single letters. Longest first, as in Misaki.
 */
const E2M: Array<[RegExp, string]> = [
  [/ʔˌn\u0329/g, 'ʔn'],
  [/ʔn\u0329/g, 'ʔn'],
  [/aɪ/g, 'I'],
  [/aʊ/g, 'W'],
  [/dʒ/g, 'ʤ'],
  [/eɪ/g, 'A'],
  [/tʃ/g, 'ʧ'],
  [/ɔɪ/g, 'Y'],
  // espeak ties only a syllabic l to its schwa (`ə^l`), one with no vowel after it.
  [/əl(?![ˈˌ]?[aeiouæɑɒɔəɛɜɪʊʌᵻɐAIWY])/g, 'ᵊl'],
  [/ʲo/g, 'jo'],
  [/ʲə/g, 'jə'],
  [/e/g, 'A'],
  [/ʲ/g, ''],
  [/ɚ/g, 'əɹ'],
  [/r/g, 'ɹ'],
  [/[xç]/g, 'k'],
  [/ɐ/g, 'ə'],
  [/ɬ/g, 'l'],
  [/\u0303/g, '']
]

/** espeak-ng's phonemes for one word in Misaki's spelling (`EspeakFallback.__call__`). */
export function espeakToMisaki(espeak: string, british: boolean): string {
  // espeak-ng says the `s` of `80s` or `MP3s` as a word of its own (`ˈeɪɾi z`).
  let ps = espeak.trim().replace(/ ([zs]|[ᵻɪ]z)$/, '$1')
  for (const [from, to] of E2M) ps = ps.replace(from, to)
  ps = ps.replace(/(\S)\u0329/g, 'ᵊ$1').replaceAll('\u0329', '')
  if (british) {
    ps = ps.replaceAll('eə', 'ɛː').replaceAll('iə', 'ɪə').replaceAll('əʊ', 'Q')
  } else {
    ps = ps
      .replaceAll('oʊ', 'O')
      .replaceAll('ɜːɹ', 'ɜɹ')
      .replaceAll('ɜː', 'ɜɹ')
      .replaceAll('ɪə', 'iə')
      .replaceAll('ː', '')
  }
  return ps.replaceAll('o', 'ɔ')
}

/**
 * Misaki's `subtokenize`: a word's parts, as camel case, digits and hyphens split it. Tried as a
 * whole first, then part by part.
 */
const SUBTOKEN =
  /^['‘’]+|\p{Lu}(?=\p{Lu}\p{Ll})|(?:^-)?(?:\d?[,.]?\d)+|[-_]+|['‘’]{2,}|\p{L}*?(?:['‘’]\p{L})*?\p{Ll}(?=\p{Lu})|\p{L}+(?:['‘’]\p{L})*|[^-_\p{L}'‘’\d]|['‘’]+$/gu

/** Kokoro has tokens for parentheses only; other brackets are read as them. */
const BRACKETS: Record<string, string> = { '[': '(', ']': ')', '{': '(', '}': ')' }

/**
 * Words (with their apostrophes, hyphens and dotted abbreviations), punctuation, dashes, symbols
 * and spaces. Anything else is dropped.
 */
const TOKEN =
  /(?<word>(?:[A-Za-z]\.){2,}|[\p{L}\p{N}]+(?:['’‘][\p{L}\p{N}]+)*(?:[-_][\p{L}\p{N}]+(?:['’‘][\p{L}\p{N}]+)*)*(?:(?<=s)')?)|(?<ellipsis>\.{3,})|(?<punctuation>[;:,.!?—…“”()[\]{}"])|(?<dash>[-–])|(?<symbol>[%&+@/]|[#*=]+)|(?<space>\s+)/gu

interface Token {
  text: string
  /** Fixed phonemes: punctuation, a dash, or a symbol's word looked up later. */
  phonemes?: string
  isWord: boolean
  tag: string | null
  /** Whether a space follows. */
  space: boolean
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let quoteOpen = false
  for (const match of text.matchAll(TOKEN)) {
    const { word, ellipsis, punctuation, dash, symbol, space } = match.groups!
    if (space !== undefined) {
      if (tokens.length) tokens[tokens.length - 1].space = true
      continue
    }
    const before = tokens.at(-1)
    if (word !== undefined) {
      tokens.push({ text: word, isWord: true, tag: null, space: false })
    } else if (symbol !== undefined) {
      // Read as a word of its own: `50%`, `C++`, `Ctrl/Cmd`, `C#`, `2*3=6`. The lexicon reads
      // `%&+@/`; espeak-ng reads the rest.
      if (before) before.space = true
      tokens.push({ text: symbol, isWord: true, tag: null, space: true })
    } else if (ellipsis !== undefined) {
      // `…` reaches here as three dots (espeakSafeText decomposes it); Kokoro has one token for it.
      tokens.push({ text: ellipsis, phonemes: '…', isWord: false, tag: null, space: false })
    } else if (dash !== undefined) {
      // A dash on its own is a pause; one stuck to a word, as in `-5`, is not read.
      if (!before || before.space)
        tokens.push({ text: dash, phonemes: '—', isWord: false, tag: null, space: false })
    } else if (punctuation === '"') {
      // spaCy tags an opening quote ``` `` ``` and a closing one `''`; Misaki writes them curly.
      quoteOpen = !quoteOpen
      tokens.push({
        text: punctuation,
        phonemes: quoteOpen ? '“' : '”',
        isWord: false,
        tag: null,
        space: false
      })
    } else if (punctuation !== undefined) {
      tokens.push({
        text: punctuation,
        phonemes: BRACKETS[punctuation] ?? punctuation,
        isWord: false,
        tag: null,
        space: false
      })
    }
  }
  return tokens
}

const VERB_AFTER = new Set(
  words(
    "to will would can could shall should may might must do does did don't doesn't didn't won't wouldn't can't cannot couldn't shouldn't let's please i'll you'll we'll they'll he'll she'll it'll i'd you'd we'd they'd"
  )
)
const PARTICIPLE_AFTER = new Set(words("have has had having i've you've we've they've"))
const PRESENT_AFTER = new Set(words('i you we they'))
/**
 * Words before a determiner `that` ("in that tab", "fix that bug"); after other words it starts
 * a clause ("the file that changed", "I think that"), unstressed.
 */
const DETERMINER_THAT_AFTER = new Set(
  words(
    'in on at to from for with of about by into when if just all like find found open opened use used fix fixed close closed try tried run delete deleted remove removed keep kept change changed need want do did undo update updated'
  )
)
/** Particles after a pronoun `that` ("look that up"). */
const PARTICLES = new Set(words('up out down off back over away'))
/** Verbs that take `in` as a particle ("sign in", "goes in"), which keeps its stress. */
const PARTICLE_IN_AFTER = new Set(
  words(
    'sign signs signed signing log logs logged logging go goes went going come comes came coming step steps stepped check checks checked checking zoom opt opted plug plugged fill filled kick kicks kicked built let lets send sends'
  )
)
const NOUN_AFTER = new Set(
  words('the a an this these those my your his her its our their some any no every each another')
)
/** Words that start the object of a verb that opens a sentence, as in "Close the app." */
const OBJECT_START = new Set(words('the a an this that these those it them my your our all some'))

/**
 * The part of speech of the few words whose phonemes depend on it, guessed from the word before
 * and after, in place of spaCy's tagger. `null` takes the lexicon's default.
 */
function guessTag(
  token: Token,
  previous: Token | undefined,
  next: Token | undefined,
  lexicon: Lexicon
): string | null {
  const word = token.text
  const prev = previous?.isWord ? previous.text.replace(/[‘’]/g, "'").toLowerCase() : undefined
  const nextWord = next?.isWord ? next.text.toLowerCase() : undefined
  if (word === 'a') return 'DT'
  if (word === 'A') return nextWord !== undefined && prev === undefined ? 'DT' : 'NN'
  if (word === 'I') return 'PRP'
  if (/^in$/i.test(word)) return prev !== undefined && PARTICLE_IN_AFTER.has(prev) ? 'RP' : 'IN'
  if (/^that(?:'s)?$/i.test(word)) {
    return prev === undefined ||
      nextWord === undefined ||
      DETERMINER_THAT_AFTER.has(prev) ||
      PARTICLES.has(nextWord)
      ? 'DT'
      : null
  }
  if (/^used$/i.test(word) && nextWord === 'to') return 'VBD'
  // An acronym, unless it is a common word in capitals for emphasis ("NOT").
  if (word.length > 1 && /^[A-Z]+$/.test(word))
    return lexicon.has(word) || !lexicon.has(word.toLowerCase()) ? 'NNP' : null
  if (prev !== undefined) {
    if (VERB_AFTER.has(prev)) return 'VB'
    if (PARTICIPLE_AFTER.has(prev)) return 'VBN'
    if (PRESENT_AFTER.has(prev)) return 'VBP'
    if (NOUN_AFTER.has(prev)) return 'NN'
    return null
  }
  return nextWord !== undefined && OBJECT_START.has(nextWord) ? 'VB' : null
}

function tokenContext(ctx: Context, ps: string | null, token: Token): Context {
  let futureVowel = ctx.futureVowel
  for (const c of ps ?? '') {
    if (NON_QUOTE_PUNCTS.has(c)) {
      futureVowel = null
      break
    }
    if (VOWELS.has(c) || CONSONANTS.has(c)) {
      futureVowel = VOWELS.has(c)
      break
    }
  }
  const futureTo =
    token.text === 'to' ||
    token.text === 'To' ||
    (token.text === 'TO' && (token.tag === 'TO' || token.tag === 'IN'))
  return { futureVowel, futureTo }
}

const stressWeight = (ps: string): number =>
  [...ps].reduce((sum, c) => sum + (DIPHTHONGS.has(c) ? 2 : 1), 0)

interface Part {
  text: string
  phonemes: string | null
  /** A space goes before it when the parts are joined. */
  prespace: boolean
}

/** Misaki's `resolve_tokens`: junk parts go silent, and a compound keeps about half its stresses. */
function resolveParts(parts: Part[]): void {
  const text = parts.map((part) => part.text).join('')
  const kinds = new Set(
    [...text]
      .filter((c) => !SUBTOKEN_JUNKS.has(c))
      .map((c) => (/\p{L}/u.test(c) ? 0 : /\d/.test(c) ? 1 : 2))
  )
  const prespace = text.includes(' ') || text.includes('/') || kinds.size > 1
  parts.forEach((part, i) => {
    if (part.phonemes === null) {
      if (i === parts.length - 1 && NON_QUOTE_PUNCTS.has(part.text)) part.phonemes = part.text
      else if ([...part.text].every((c) => SUBTOKEN_JUNKS.has(c))) part.phonemes = ''
    } else if (i > 0) {
      part.prespace = prespace
    }
  })
  if (prespace) return
  const stressed = parts
    .map((part, i) => ({
      primary: part.phonemes!.includes(PRIMARY),
      weight: stressWeight(part.phonemes!),
      i
    }))
    .filter(({ i }) => parts[i].phonemes)
  if (stressed.length === 2 && parts[stressed[0].i].text.length === 1) {
    const part = parts[stressed[1].i]
    part.phonemes = applyStress(part.phonemes!, -0.5)
    return
  }
  if (
    stressed.length < 2 ||
    stressed.filter((s) => s.primary).length <= Math.floor((stressed.length + 1) / 2)
  )
    return
  stressed
    .sort((a, b) => Number(a.primary) - Number(b.primary) || a.weight - b.weight || a.i - b.i)
    .slice(0, Math.floor(stressed.length / 2))
    .forEach(({ i }) => {
      parts[i].phonemes = applyStress(parts[i].phonemes!, -0.5)
    })
}

/**
 * A word of several parts (`well-known`, `GitHub`), as Misaki's G2P loop does it: the longest
 * known run from the right, then the rest. `null` when a part that is not junk is unknown, so
 * the whole word goes to espeak.
 */
function compoundPhonemes(
  lexicon: Lexicon,
  texts: string[],
  tagOf: (left: number, right: number) => string | null,
  ctx: Context
): { phonemes: string | null; ctx: Context } {
  const parts: Part[] = texts.map((text) => ({ text, phonemes: null, prespace: false }))
  let left = 0
  let right = parts.length
  while (left < right) {
    const run = parts.slice(left, right)
    const text = run.map((part) => part.text).join('')
    const tag = tagOf(left, right)
    const ps = run.some((part) => part.phonemes !== null) ? null : lexicon.word(text, tag, ctx)
    if (ps !== null) {
      parts[left].phonemes = ps
      for (const part of parts.slice(left + 1, right)) part.phonemes = ''
      ctx = tokenContext(ctx, ps, { text, isWord: true, tag, space: false })
      right = left
      left = 0
    } else if (left + 1 < right) {
      left += 1
    } else {
      right -= 1
      const part = parts[right]
      if (part.phonemes === null) {
        if (![...part.text].every((c) => SUBTOKEN_JUNKS.has(c))) return { phonemes: null, ctx }
        part.phonemes = ''
      }
      left = 0
    }
  }
  resolveParts(parts)
  let phonemes = ''
  for (const part of parts) {
    if (part.prespace && phonemes && !/\s$/.test(phonemes) && part.phonemes) phonemes += ' '
    phonemes += part.phonemes ?? ''
  }
  return { phonemes, ctx }
}

/**
 * Misaki's phonemes for English `text`, punctuation kept where it stands. Words the gold
 * lexicon does not know are read by `speak` (espeak-ng), one word at a time as Misaki does.
 */
export async function misakiPhonemes(
  text: string,
  lexicon: MisakiLexicon,
  speak: SpeakWord
): Promise<string> {
  const words = new Lexicon(lexicon)
  const tokens = tokenize(text)
  tokens.forEach((token, i) => {
    if (token.isWord) token.tag = guessTag(token, tokens[i - 1], tokens[i + 1], words)
  })
  const parts = tokens.map((token) =>
    token.isWord ? (token.text.match(SUBTOKEN) ?? [token.text]) : []
  )
  // A part of a compound gets its own guess, as spaCy tags each, beside the parts around it.
  const tagOf = (i: number) => (left: number, right: number) => {
    const token = tokens[i]
    const own = parts[i]
    if (left === 0 && right === own.length) return token.tag
    const word = (text: string | undefined): Token | undefined =>
      text === undefined ? undefined : { text, isWord: true, tag: null, space: false }
    const isPart = (text: string) => ![...text].every((c) => SUBTOKEN_JUNKS.has(c))
    const before = own.slice(0, left).filter(isPart).at(-1)
    const after = own.slice(right).find(isPart)
    return guessTag(
      { ...token, text: own.slice(left, right).join('') },
      before === undefined ? tokens[i - 1] : word(before),
      after === undefined ? tokens[i + 1] : word(after),
      words
    )
  }

  // Whether the lexicon knows a word does not depend on its context, so the words it lacks are
  // read by espeak together first.
  const anyContext: Context = { futureVowel: false, futureTo: false }
  const unknown = new Set<string>()
  tokens.forEach((token, i) => {
    if (token.isWord && compoundPhonemes(words, parts[i], tagOf(i), anyContext).phonemes === null)
      unknown.add(token.text)
  })
  const fallback = new Map(
    await Promise.all(
      [...unknown].map(
        async (word) => [word, espeakToMisaki(await speak(word), lexicon.british)] as const
      )
    )
  )

  // Right to left, so each word knows what follows it.
  const phonemes: string[] = new Array(tokens.length)
  let ctx: Context = { futureVowel: null, futureTo: false }
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]
    if (!token.isWord) {
      phonemes[i] = token.phonemes!
      ctx = tokenContext(ctx, phonemes[i], token)
      continue
    }
    const known = fallback.has(token.text) ? null : compoundPhonemes(words, parts[i], tagOf(i), ctx)
    phonemes[i] = known?.phonemes ?? fallback.get(token.text)!
    ctx = tokenContext(known?.ctx ?? ctx, phonemes[i], token)
  }
  return tokens
    .map((token, i) => phonemes[i] + (token.space ? ' ' : ''))
    .join('')
    .replace(/ {2,}/g, ' ')
    .replaceAll('ɾ', 'T')
    .replaceAll('ʔ', 't')
    .trim()
}
