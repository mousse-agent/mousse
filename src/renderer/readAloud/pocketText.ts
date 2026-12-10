/**
 * Text handling for Pocket TTS, following kyutai-labs/pocket-tts at commit 3dbee45 (the 3.3.0
 * release, MIT): `Tokenizer` (a SentencePiece unigram model in Hugging Face `tokenizer.json`
 * form), `prepare_text_prompt` and `split_into_best_sentences` in `models/text_chunking.py`.
 */

export interface PocketTextOptions {
  removeSemicolons: boolean
  appendTerminalPunctuation: boolean
  capitalizeFirstLetter: boolean
  padWithSpacesForShortInputs: boolean
  replaceCharacters: Record<string, string>
  /** Most tokens the model reads in one chunk. */
  maxTokensPerChunk: number
}

// ---------------------------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------------------------

const SPACE_MARK = '▁'

interface NormalizerJson {
  type?: string
  prepend?: string
  normalizers?: NormalizerJson[]
  pattern?: { String?: string; Regex?: string }
  content?: string
  strip_left?: boolean
  strip_right?: boolean
}

/**
 * One step of a Hugging Face normalizer: a `Replace` of a string or a regular expression (every
 * match), or a `Strip` of surrounding whitespace. The tokenizers of these models write their
 * expressions so they also compile in JavaScript.
 */
function normalizerStep(step: NormalizerJson): (text: string) => string {
  if (step.type === 'Replace' && step.pattern?.String !== undefined) {
    const from = step.pattern.String
    const to = step.content ?? ''
    return (text) => text.replaceAll(from, () => to)
  }
  if (step.type === 'Replace' && step.pattern?.Regex !== undefined) {
    const pattern = new RegExp(step.pattern.Regex, 'gu')
    const to = step.content ?? ''
    return (text) => text.replace(pattern, () => to)
  }
  if (step.type === 'Strip') {
    const left = step.strip_left !== false
    const right = step.strip_right !== false
    return (text) => (left && right ? text.trim() : left ? text.trimStart() : right ? text.trimEnd() : text)
  }
  throw new Error('Unsupported tokenizer normalizer')
}

interface UnigramJson {
  normalizer?: NormalizerJson
  model: { type: string; unk_id: number; vocab: Array<[string, number]>; byte_fallback?: boolean }
}

/**
 * The unigram tokenizer of `tokenizer.json`: a prepended space mark, spaces turned into marks that
 * start each word, then the best-scoring split of every word into vocabulary pieces. A character
 * the vocabulary lacks becomes its UTF-8 bytes (`<0xNN>` pieces) when the model has byte fallback.
 * The normalizer must end with that `Prepend`; any `Replace` and `Strip` steps before it are
 * applied by `normalize`, which `encode` leaves to the caller so text can be split first.
 */
export class UnigramTokenizer {
  private readonly ids = new Map<string, number>()
  private readonly scores = new Map<string, number>()
  private readonly pieces: string[]
  private readonly unk: number
  private readonly byteFallback: boolean
  private readonly unkScore: number
  private readonly longest: number
  private readonly steps: ReadonlyArray<(text: string) => string>

  constructor(json: string) {
    const raw = JSON.parse(json) as UnigramJson
    if (raw.model?.type !== 'Unigram') throw new Error('Pocket TTS needs a unigram tokenizer')
    // A `Prepend` of the space mark, alone or as the last step of a `Sequence`.
    const steps = (raw.normalizer?.type === 'Sequence' ? raw.normalizer.normalizers : raw.normalizer ? [raw.normalizer] : []) ?? []
    const last = steps[steps.length - 1]
    if (last?.type !== 'Prepend' || last.prepend !== SPACE_MARK) throw new Error('Unsupported tokenizer normalizer')
    this.steps = steps.slice(0, -1).map(normalizerStep)
    this.pieces = raw.model.vocab.map(([piece]) => piece)
    let lowest = Infinity
    let longest = 1
    raw.model.vocab.forEach(([piece, score], id) => {
      this.ids.set(piece, id)
      this.scores.set(piece, score)
      if (id !== raw.model.unk_id) lowest = Math.min(lowest, score)
      longest = Math.max(longest, Array.from(piece).length)
    })
    this.unk = raw.model.unk_id
    this.byteFallback = raw.model.byte_fallback === true
    // Like Hugging Face tokenizers, an unknown character scores well below every real piece.
    this.unkScore = lowest - 10
    this.longest = longest
  }

  /** `text` after the normalizer's steps before its space mark, such as folding quotes and accents. */
  normalize(text: string): string {
    return this.steps.reduce((current, step) => step(current), text)
  }

  /** Token ids for `text`, which `normalize` has already prepared when the tokenizer has steps. */
  encode(text: string): number[] {
    const marked = (SPACE_MARK + text).replaceAll(' ', SPACE_MARK)
    const out: number[] = []
    for (const word of marked.split(new RegExp(`(?=${SPACE_MARK})`, 'u'))) {
      if (word) out.push(...this.encodeWord(Array.from(word)))
    }
    return out
  }

  private encodeWord(chars: string[]): number[] {
    const n = chars.length
    const best = new Array<number>(n + 1).fill(-Infinity)
    const from = new Array<number>(n + 1).fill(0)
    best[0] = 0
    for (let end = 1; end <= n; end += 1) {
      for (let start = Math.max(0, end - this.longest); start < end; start += 1) {
        const score = this.scores.get(chars.slice(start, end).join(''))
        if (score !== undefined && best[start] + score > best[end]) {
          best[end] = best[start] + score
          from[end] = start
        }
      }
      if (best[end - 1] + this.unkScore > best[end]) {
        best[end] = best[end - 1] + this.unkScore
        from[end] = end - 1
      }
    }
    const ids: number[] = []
    for (let end = n; end > 0; end = from[end]) {
      const piece = chars.slice(from[end], end).join('')
      const id = this.ids.get(piece)
      if (id !== undefined && !(end - from[end] === 1 && id === this.unk)) {
        ids.push(id)
        continue
      }
      // A piece that is not in the vocabulary is a single unknown character.
      const bytes = this.byteFallback ? Array.from(new TextEncoder().encode(piece), (byte) => this.ids.get(`<0x${byte.toString(16).toUpperCase().padStart(2, '0')}>`)) : []
      if (bytes.length > 0 && bytes.every((byte) => byte !== undefined)) ids.push(...(bytes as number[]).reverse())
      else ids.push(this.unk)
    }
    return ids.reverse()
  }

  /** Whether the piece `id` starts a word (begins with the space mark). */
  startsWord(id: number): boolean {
    return this.pieces[id]?.startsWith(SPACE_MARK) ?? false
  }

  /** Text for `ids`, with the leading space mark dropped. */
  decode(ids: readonly number[]): string {
    const bytes: number[] = []
    let text = ''
    const flush = (): void => {
      if (bytes.length > 0) text += new TextDecoder().decode(Uint8Array.from(bytes))
      bytes.length = 0
    }
    for (const id of ids) {
      const piece = this.pieces[id] ?? ''
      const match = /^<0x([0-9A-F]{2})>$/.exec(piece)
      if (match) {
        bytes.push(parseInt(match[1], 16))
      } else {
        flush()
        text += piece
      }
    }
    flush()
    return text.replaceAll(SPACE_MARK, ' ').replace(/^ /, '')
  }
}

// ---------------------------------------------------------------------------------------------
// Prompt preparation and chunking
// ---------------------------------------------------------------------------------------------

const TERMINAL_PUNCTUATION = '.!?…'
const WEAK_PUNCTUATION = ',;:-–—'
const CLOSERS = '"\'”’)]»'

function stripEnd(text: string, characters: string): string {
  let end = text.length
  while (end > 0 && characters.includes(text[end - 1])) end -= 1
  return text.slice(0, end)
}

/** Makes the prompt end with sentence punctuation, which the model needs to finish the last word cleanly. */
function ensureTerminalPunctuation(text: string): string {
  const core = stripEnd(text, `${CLOSERS} `)
  const closers = text.slice(core.length).trim()
  if (!core || TERMINAL_PUNCTUATION.includes(core[core.length - 1])) return text
  if (WEAK_PUNCTUATION.includes(core[core.length - 1])) return `${stripEnd(core, `${WEAK_PUNCTUATION} `)}.${closers}`
  return `${text}.`
}

/** Makes a part that stops partway through a sentence end with a comma or the punctuation it has. */
function ensureClausePunctuation(text: string): string {
  const core = stripEnd(text, `${CLOSERS} `)
  if (!core || TERMINAL_PUNCTUATION.includes(core[core.length - 1]) || WEAK_PUNCTUATION.includes(core[core.length - 1])) return text
  return `${text},`
}

const isUpper = (character: string): boolean => character !== character.toLowerCase() && character === character.toUpperCase()

/** Whether a piece of text starts or ends partway through a sentence. Read aloud cuts long sentences. */
export interface PocketCut {
  startsMidSentence?: boolean
  endsMidSentence?: boolean
}

/**
 * The text as the model should read it, and how many frames to keep generating after it signals
 * the end. A piece that starts partway through a sentence is not capitalized, and one that ends
 * partway keeps its comma instead of getting a period, so the two read as one sentence.
 */
export function preparePocketText(input: string, options: PocketTextOptions, cut: PocketCut = {}): { text: string; framesAfterEos: number } {
  let text = input.trim()
  const replacements = Object.entries(options.replaceCharacters)
  if (replacements.length > 0) {
    for (const [from, to] of replacements) text = text.replaceAll(from, to)
    text = text.split(/\s+/).filter(Boolean).join(' ')
    text = text.replace(/([.!?…])\s*[,;:]/g, '$1')
  }
  if (text === '') throw new Error('Text prompt cannot be empty')
  text = text.replaceAll('\n', ' ').replaceAll('\r', ' ').replaceAll('  ', ' ')
  if (options.removeSemicolons) text = text.replaceAll(';', ',')
  const words = text.split(/\s+/).filter(Boolean).length
  const framesAfterEos = words <= 4 ? 3 : 1
  if (options.capitalizeFirstLetter && !cut.startsMidSentence && !isUpper(text[0])) text = text[0].toUpperCase() + text.slice(1)
  if (options.appendTerminalPunctuation) text = cut.endsMidSentence ? ensureClausePunctuation(text) : ensureTerminalPunctuation(text)
  if (options.padWithSpacesForShortInputs && words < 5) text = ' '.repeat(8) + text
  return { text, framesAfterEos }
}

/** Segment boundaries: indices where a run of boundary tokens ends and a new segment starts. */
function boundaryIndices(
  tokens: readonly number[],
  boundaries: ReadonlySet<number>,
  skipDecimalPeriods: (index: number) => boolean = () => false
): number[] {
  const indices = [0]
  let previousWasBoundary = false
  tokens.forEach((token, index) => {
    if (boundaries.has(token)) {
      previousWasBoundary = true
      return
    }
    if (previousWasBoundary && !skipDecimalPeriods(index)) indices.push(index)
    previousWasBoundary = false
  })
  indices.push(tokens.length)
  return indices
}

function segmentsFrom(tokens: readonly number[], indices: readonly number[], tokenizer: UnigramTokenizer): Array<{ tokens: number; text: string }> {
  const segments: Array<{ tokens: number; text: string }> = []
  for (let i = 0; i + 1 < indices.length; i += 1) {
    segments.push({ tokens: indices[i + 1] - indices[i], text: tokenizer.decode(tokens.slice(indices[i], indices[i + 1])) })
  }
  return segments
}

/**
 * Cuts a part that is still over `limit` tokens at word starts, as many words as fit in each
 * piece. A single word longer than `limit` stands alone.
 */
function splitAtWords(part: { tokens: number; text: string }, tokenizer: UnigramTokenizer, limit: number): Array<{ tokens: number; text: string }> {
  if (part.tokens <= limit) return [part]
  const ids = tokenizer.encode(part.text.trim())
  const indices = [0]
  let start = 0
  let wordStart = 0
  for (let end = 1; end <= ids.length; end += 1) {
    if (end < ids.length && !tokenizer.startsWord(ids[end])) continue
    // The word [wordStart, end) does not fit after the piece so far: cut before it.
    if (end - start > limit && wordStart > start) indices.push((start = wordStart))
    // A word longer than the limit stands alone.
    if (end - start > limit && end < ids.length) indices.push((start = end))
    wordStart = end
  }
  indices.push(ids.length)
  return segmentsFrom(ids, indices, tokenizer)
}

/**
 * Splits text into chunks of at most `maxTokensPerChunk` tokens at sentence ends, then at commas,
 * semicolons and colons inside sentences that are too long, then between words when a part still
 * has no break short enough, and regroups short sentences. A chunk
 * that ends inside a sentence keeps its comma rather than getting a period, and the chunk after it
 * is not capitalized; `cut` says whether the whole input starts or ends inside a sentence.
 */
export function splitPocketChunks(
  input: string,
  tokenizer: UnigramTokenizer,
  options: PocketTextOptions,
  cut: PocketCut = {},
  extraFramesAfterEos = 2
): Array<{ text: string; framesAfterEos: number }> {
  const prepared = preparePocketText(input, options, cut).text.trim()
  const tokens = tokenizer.encode(prepared)
  const [, ...sentenceEnds] = tokenizer.encode('.!...?')
  const isDecimalPeriod = (index: number): boolean => {
    const prefix = tokenizer.decode(tokens.slice(0, index))
    const suffix = tokenizer.decode(tokens.slice(index))
    return prefix.length >= 2 && prefix.endsWith('.') && /\d/.test(prefix[prefix.length - 2]) && suffix.length > 0 && /\d/.test(suffix[0])
  }
  const sentences = segmentsFrom(tokens, boundaryIndices(tokens, new Set(sentenceEnds), isDecimalPeriod), tokenizer)

  const [, ...weakEnds] = tokenizer.encode(',;:')
  // `ends` is true for a part that ends a sentence.
  const refined: Array<{ tokens: number; text: string; ends: boolean }> = []
  sentences.forEach((sentence, index) => {
    const ends = index < sentences.length - 1 || !cut.endsMidSentence
    if (sentence.tokens <= options.maxTokensPerChunk) {
      refined.push({ ...sentence, ends })
      return
    }
    const subTokens = tokenizer.encode(sentence.text.trim())
    const clauses = segmentsFrom(subTokens, boundaryIndices(subTokens, new Set(weakEnds)), tokenizer)
    // One token is left for the comma a piece cut between words gets when it is prepared.
    const parts = clauses.flatMap((clause) => splitAtWords(clause, tokenizer, options.maxTokensPerChunk - 1))
    refined.push(...parts.map((part, at) => ({ ...part, ends: at === parts.length - 1 && ends })))
  })

  const chunks: Array<{ text: string; ends: boolean }> = []
  let current = ''
  let currentTokens = 0
  let currentEnds = true
  for (const { tokens: count, text, ends } of refined) {
    if (current !== '' && currentTokens + count > options.maxTokensPerChunk) {
      chunks.push({ text: current.trim(), ends: currentEnds })
      current = ''
      currentTokens = 0
    }
    current = current === '' ? text : `${current} ${text}`
    currentTokens += count
    currentEnds = ends
  }
  if (current !== '') chunks.push({ text: current.trim(), ends: currentEnds })

  // Each chunk is prepared again, as the model's own loop does, and by default waits two frames longer after the end signal.
  return chunks.map((chunk, index) => {
    const startsMidSentence = index === 0 ? cut.startsMidSentence : !chunks[index - 1].ends
    const { text, framesAfterEos } = preparePocketText(chunk.text, options, { startsMidSentence, endsMidSentence: !chunk.ends })
    return { text, framesAfterEos: framesAfterEos + extraFramesAfterEos }
  })
}
