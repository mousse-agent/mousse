import type * as OrtWeb from 'onnxruntime-web'
import { coherePromptTokens, type CohereAsrSttModel, type CoherePromptStyle } from '../../shared/dictation'

/**
 * Cohere Transcribe runs as three ONNX graphs: the Conformer encoder turns log-mel features into
 * hidden states, `cache_init` projects them once into every decoder layer's cross-attention keys and
 * values, and the decoder takes one token at a time with its growing self-attention cache. The
 * prompt (start, language and transcript-mode tokens) goes in token by token, then decoding is
 * greedy until the end token. The ONNX runtime is passed in so the same code runs in the worker
 * (onnxruntime-web) and in Node scripts.
 */

export type OrtRuntime = typeof OrtWeb

const HOP = 160
const WINDOW = 400
const FFT_SIZE = 512
const SPECTRUM_BINS = FFT_SIZE / 2 + 1
const PREEMPHASIS = 0.97
const LOG_GUARD = 2 ** -24
const STD_GUARD = 1e-5

/** The export's feature tables: the analysis window and the mel filters. */
export interface CohereFrontend {
  window: Float32Array
  /** `bins` rows of `SPECTRUM_BINS` weights. */
  mel: Float32Array
  bins: number
  /** First and one-past-last nonzero weight of each mel row, so the sums skip the zeros. */
  ranges: Array<[number, number]>
}

export function parseCohereFrontend(bytes: Uint8Array, bins: number): CohereFrontend {
  const expected = (WINDOW + bins * SPECTRUM_BINS) * 4
  if (bytes.byteLength !== expected) throw new Error(`The feature tables hold ${bytes.byteLength} bytes, not ${expected}`)
  const values = new Float32Array(bytes.slice().buffer)
  const window = values.subarray(0, WINDOW)
  const mel = values.subarray(WINDOW)
  const ranges: Array<[number, number]> = []
  for (let bin = 0; bin < bins; bin += 1) {
    const row = mel.subarray(bin * SPECTRUM_BINS, (bin + 1) * SPECTRUM_BINS)
    let first = row.findIndex((weight) => weight !== 0)
    if (first < 0) first = 0
    let last = SPECTRUM_BINS
    while (last > first && row[last - 1] === 0) last -= 1
    ranges.push([first, last])
  }
  return { window, mel, bins, ranges }
}

/** In-place radix-2 FFT of `real` + i·`imag` (length a power of two). */
function fft(real: Float64Array, imag: Float64Array): void {
  const size = real.length
  for (let index = 1, swap = 0; index < size; index += 1) {
    let bit = size >> 1
    for (; swap & bit; bit >>= 1) swap ^= bit
    swap ^= bit
    if (index < swap) {
      ;[real[index], real[swap]] = [real[swap], real[index]]
      ;[imag[index], imag[swap]] = [imag[swap], imag[index]]
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const half = length / 2
    const angle = (-2 * Math.PI) / length
    for (let k = 0; k < half; k += 1) {
      const cos = Math.cos(angle * k)
      const sin = Math.sin(angle * k)
      for (let start = 0; start < size; start += length) {
        const a = start + k
        const b = a + half
        const re = real[b] * cos - imag[b] * sin
        const im = real[b] * sin + imag[b] * cos
        real[b] = real[a] - re
        imag[b] = imag[a] - im
        real[a] += re
        imag[a] += im
      }
    }
  }
}

export interface CohereFeatures {
  /** [frames, bins], row-major. */
  data: Float32Array
  /** One more than `valid`: the extra frame is zero and masked out. */
  frames: number
  valid: number
}

/**
 * The model's log-mel features, as its export describes them: 0.97 pre-emphasis, a 400-sample window
 * centred every 160 samples inside a 512-point FFT, the power spectrum through the mel filters,
 * log(energy + 2^-24), and each bin normalized by its mean and sample standard deviation over the
 * valid frames. The reference adds faint dither (1e-5); Cohere's NeMo reference does not, and
 * neither does this.
 */
export function cohereFeatures(samples: Float32Array, frontend: CohereFrontend): CohereFeatures {
  const { window, mel, bins, ranges } = frontend
  const count = samples.length
  const valid = Math.floor(count / HOP)
  const frames = valid + 1
  const data = new Float32Array(frames * bins)
  if (valid === 0) return { data, frames, valid }

  const emphasized = new Float32Array(count)
  emphasized[0] = samples[0]
  for (let index = 1; index < count; index += 1) emphasized[index] = samples[index] - PREEMPHASIS * samples[index - 1]

  const real = new Float64Array(FFT_SIZE)
  const imag = new Float64Array(FFT_SIZE)
  const power = new Float64Array(SPECTRUM_BINS)
  const padding = (FFT_SIZE - WINDOW) / 2
  for (let frame = 0; frame < valid; frame += 1) {
    real.fill(0)
    imag.fill(0)
    const start = frame * HOP - WINDOW / 2
    for (let offset = 0; offset < WINDOW; offset += 1) {
      const at = start + offset
      if (at >= 0 && at < count) real[padding + offset] = emphasized[at] * window[offset]
    }
    fft(real, imag)
    for (let k = 0; k < SPECTRUM_BINS; k += 1) power[k] = real[k] * real[k] + imag[k] * imag[k]
    for (let bin = 0; bin < bins; bin += 1) {
      const [first, last] = ranges[bin]
      const row = bin * SPECTRUM_BINS
      let energy = 0
      for (let k = first; k < last; k += 1) energy += mel[row + k] * power[k]
      data[frame * bins + bin] = Math.log(energy + LOG_GUARD)
    }
  }

  for (let bin = 0; bin < bins; bin += 1) {
    let sum = 0
    for (let frame = 0; frame < valid; frame += 1) sum += data[frame * bins + bin]
    const mean = sum / valid
    let squares = 0
    for (let frame = 0; frame < valid; frame += 1) squares += (data[frame * bins + bin] - mean) ** 2
    const deviation = Math.sqrt(squares / Math.max(valid - 1, 1)) + STD_GUARD
    for (let frame = 0; frame < valid; frame += 1) data[frame * bins + bin] = (data[frame * bins + bin] - mean) / deviation
  }
  return { data, frames, valid }
}

export interface CohereTokenizer {
  pieces: string[]
  /** Control tokens (language, mode, end, ...), which never reach the text. */
  special: Set<number>
}

/** Reads the vocabulary of a Hugging Face `tokenizer.json` (SentencePiece BPE with byte fallback). */
export function parseCohereTokenizer(json: string): CohereTokenizer {
  const parsed = JSON.parse(json) as {
    model: { vocab: Record<string, number> }
    added_tokens?: Array<{ id: number; content: string; special?: boolean }>
  }
  const pieces: string[] = []
  for (const [piece, id] of Object.entries(parsed.model.vocab)) pieces[id] = piece
  const special = new Set<number>()
  for (const token of parsed.added_tokens ?? []) {
    pieces[token.id] = token.content
    if (token.special) special.add(token.id)
  }
  return { pieces, special }
}

const BYTE_PIECE = /^<0x([0-9A-Fa-f]{2})>$/

/** Token ids to text: `▁` is a space, `<0xNN>` pieces are UTF-8 bytes, the leading space goes. */
export function detokenizeCohere(tokenizer: CohereTokenizer, ids: readonly number[]): string {
  const encoder = new TextEncoder()
  const bytes: number[] = []
  for (const id of ids) {
    if (tokenizer.special.has(id)) continue
    const piece = tokenizer.pieces[id]
    if (piece === undefined) continue
    const byte = BYTE_PIECE.exec(piece)
    if (byte) bytes.push(Number.parseInt(byte[1], 16))
    else for (const value of encoder.encode(piece.replaceAll('▁', ' '))) bytes.push(value)
  }
  return new TextDecoder().decode(new Uint8Array(bytes)).replace(/^ /, '')
}

/** The longest token cycle the loop guard looks for. */
const MAX_LOOP_CYCLE = 12
/**
 * Copies in a row that make a loop: 8 for a single token, 6 for longer cycles, so emphatic speech
 * such as "I know I know I know I know" is kept while a runaway loop still stops in under 80 tokens.
 */
const loopCopies = (cycle: number): number => (cycle === 1 ? 8 : 6)

/**
 * Whether `tokens` ends in a decoding loop: a cycle of 1 to 12 tokens repeated back to back (8 times
 * for one token, 6 times for longer cycles). Returns how many tokens to keep: everything before the
 * loop plus one copy of the cycle, which was most likely said. `null` when there is no loop, so
 * ordinary repeats ("very very good", "no no", "ha ha ha") stay. Hexium's transcription engine
 * stops a looping decoder the same way and keeps the text before the loop.
 */
export function cohereRepetitionCut(tokens: readonly number[]): number | null {
  const length = tokens.length
  for (let cycle = 1; cycle <= MAX_LOOP_CYCLE; cycle += 1) {
    const span = cycle * loopCopies(cycle)
    if (length < span) break
    let looping = true
    for (let offset = 1; offset <= span - cycle && looping; offset += 1) looping = tokens[length - offset] === tokens[length - offset - cycle]
    if (!looping) continue
    let start = length - span
    while (start > 0 && tokens[start - 1] === tokens[start - 1 + cycle]) start -= 1
    return start + cycle
  }
  return null
}

export interface GreedyDecodeOptions {
  prompt: readonly number[]
  eosTokenId: number
  /** Most prompt and generated tokens together. */
  maxTokens: number
  /** Feeds one token to the decoder and returns the scores for the next. */
  step: (token: number) => Promise<ArrayLike<number>>
}

/**
 * Feeds the prompt one token at a time, then the best-scoring token each step, until the end token.
 * A decoder that starts looping (see `cohereRepetitionCut`) stops there, and the loop is cut.
 */
export async function greedyCohereDecode({ prompt, eosTokenId, maxTokens, step }: GreedyDecodeOptions): Promise<number[]> {
  const generated: number[] = []
  let next = -1
  for (let position = 0; position < maxTokens; position += 1) {
    const token = position < prompt.length ? prompt[position] : next
    if (position >= prompt.length) {
      if (token === eosTokenId) break
      generated.push(token)
      const keep = cohereRepetitionCut(generated)
      if (keep !== null) return generated.slice(0, keep)
    }
    const scores = await step(token)
    let best = 0
    for (let index = 1; index < scores.length; index += 1) if (scores[index] > scores[best]) best = index
    next = best
  }
  return generated
}

export interface CohereRecognizer {
  model: CohereAsrSttModel
  ort: OrtRuntime
  frontend: CohereFrontend
  tokenizer: CohereTokenizer
  encoder: OrtWeb.InferenceSession
  cacheInit: OrtWeb.InferenceSession
  decoder: OrtWeb.InferenceSession
}

/** What turns samples into features and tokens into text; small files, needed whichever engine hears. */
export function parseCohereText(model: CohereAsrSttModel, { frontend, tokenizer }: { frontend: Uint8Array; tokenizer: Uint8Array }): Pick<CohereRecognizer, 'frontend' | 'tokenizer'> {
  return { frontend: parseCohereFrontend(frontend, model.featureSize), tokenizer: parseCohereTokenizer(new TextDecoder().decode(tokenizer)) }
}

export async function loadCohereRecognizer(
  model: CohereAsrSttModel,
  ort: OrtRuntime,
  readFile: (path: string) => Promise<Uint8Array>
): Promise<CohereRecognizer> {
  // Each graph names its weights by its own file name, `model.onnx.data` for all three. The runtime
  // registers external weights by that name while it creates a session, so creating the sessions
  // at the same time mixes them up: they are created one after another.
  const session = async (path: string): Promise<OrtWeb.InferenceSession> => {
    const [graph, weights] = await Promise.all([readFile(path), readFile(`${path}.data`)])
    const name = `${path.slice(path.lastIndexOf('/') + 1)}.data`
    return ort.InferenceSession.create(graph, { executionProviders: ['wasm'], externalData: [{ path: name, data: weights }] })
  }
  const [frontend, tokenizer] = await Promise.all([readFile(model.frontend), readFile(model.tokenizer)])
  const text = parseCohereText(model, { frontend, tokenizer })
  const encoder = await session(model.encoder)
  const cacheInit = await session(model.cacheInit)
  const decoder = await session(model.decoder)
  return {
    model,
    ort,
    ...text,
    encoder,
    cacheInit,
    decoder
  }
}

const SELF_CACHE = 'cache.self_attention_cache.'
const CROSS_CACHE = 'cache.cross_attention_cache.'

/** A decoder cache name without its `input.` or `output.` prefix, which pairs inputs with outputs. */
const cacheKey = (name: string): string => name.replace(/^(input|output)\./, '')

export interface CohereRecognizeOptions {
  /** ISO code of the spoken language; missing, `null` or unsupported lets the model detect it. */
  language?: string | null
  style?: CoherePromptStyle
}

export async function recognizeCohere(recognizer: CohereRecognizer, samples: Float32Array, options: CohereRecognizeOptions = {}): Promise<string> {
  const { model, ort, frontend, tokenizer, encoder, cacheInit, decoder } = recognizer
  const { data, frames, valid } = cohereFeatures(samples, frontend)
  if (valid === 0) return ''
  const mask = new Uint8Array(frames).fill(1, 0, valid)
  const encoded = await encoder.run({
    input_features: new ort.Tensor('float32', data, [1, frames, frontend.bins]),
    'input.attention_mask': new ort.Tensor('bool', mask, [1, frames])
  })
  const encoderMask = encoded['output.attention_mask']
  const cross = await cacheInit.run({
    'encoder_outputs.last_hidden_state': encoded.last_hidden_state,
    'encoder_outputs.attention_mask': encoderMask
  })
  const crossByKey = new Map(Object.entries(cross).map(([name, tensor]) => [cacheKey(name), tensor]))

  const feeds: Record<string, OrtWeb.Tensor> = { 'encoder_outputs.attention_mask': encoderMask }
  const emptySelf = new ort.Tensor('float32', new Float32Array(0), [1, model.decoderHeads, 0, model.headSize])
  for (const name of decoder.inputNames) {
    const key = cacheKey(name)
    if (key.startsWith(SELF_CACHE)) feeds[name] = emptySelf
    else if (key.startsWith(CROSS_CACHE)) {
      const tensor = crossByKey.get(key)
      if (!tensor) throw new Error(`${model.label} has no cross-attention cache for ${name}`)
      feeds[name] = tensor
    }
  }
  const selfInputs = new Map(decoder.inputNames.filter((name) => cacheKey(name).startsWith(SELF_CACHE)).map((name) => [cacheKey(name), name]))

  const ids = await greedyCohereDecode({
    prompt: coherePromptTokens(model, options),
    eosTokenId: model.eosTokenId,
    maxTokens: model.maxTokens,
    step: async (token) => {
      const result = await decoder.run({ ...feeds, decoder_input_ids: new ort.Tensor('int64', BigInt64Array.from([BigInt(token)]), [1, 1]) })
      for (const [name, tensor] of Object.entries(result)) {
        const input = selfInputs.get(cacheKey(name))
        if (input) feeds[input] = tensor
      }
      return result.logits.data as Float32Array
    }
  })
  return detokenizeCohere(tokenizer, ids)
}
