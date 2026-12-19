import type * as Ort from 'onnxruntime-web'
import { UnigramTokenizer, splitPocketChunks, type PocketCut, type PocketTextOptions } from './pocketText'
import { gaussian, maxFramesFor } from './pocketTts'

/**
 * Phonon 31M (Gradium) inference over the fp32 ONNX export `onnx-community/phonon-31m-en-ONNX`,
 * following the loop on its model card. Phonon is a smaller sibling of Pocket TTS: the flow
 * language model is prompted once with the voice, then with each chunk of text, and then emits
 * one 32-value latent per 80 ms frame from its previous latent and some noise, with an end of
 * speech signal; the Mimi decoder turns a chunk's latents into 24 kHz audio. Both graphs carry
 * their state as `past*` inputs that come back as `present*` outputs.
 */

export interface PhononConfig {
  sampleRate: number
  frameRate: number
  latentDim: number
  /** Rows of a voice: a voice file is float32 `[1, voiceDim, frames]`. */
  voiceDim: number
  eosThreshold: number
  temperature: number
  /** Index of the default `num_speakers` value, the one the original runtime uses. */
  numSpeakers: number
  durationDelta: number
  flowLm: { numLayers: number; numHeads: number; headDim: number }
  mimi: { numLayers: number; numHeads: number; headDim: number; convStates: Record<string, number[]> }
}

/** Reads the `phonon` section of `config.json`. */
export function parsePhononConfig(json: string): PhononConfig {
  const raw = (JSON.parse(json) as { phonon?: Record<string, unknown> }).phonon
  if (!raw) throw new Error('Phonon config has no phonon section')
  const num = (value: unknown, name: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Phonon config has no ${name}`)
    return value
  }
  const layers = (value: unknown, name: string): { numLayers: number; numHeads: number; headDim: number } => {
    const entry = (value ?? {}) as Record<string, unknown>
    return { numLayers: num(entry.num_layers, `${name}.num_layers`), numHeads: num(entry.num_heads, `${name}.num_heads`), headDim: num(entry.head_dim, `${name}.head_dim`) }
  }
  const conditions = (raw.conditions ?? {}) as { num_speakers?: { values?: string[]; default?: string }; duration_delta?: { default?: number } }
  const speakers = conditions.num_speakers
  const mimi = (raw.mimi_decoder ?? {}) as { conv_states?: Record<string, number[]> }
  if (!mimi.conv_states) throw new Error('Phonon config has no mimi_decoder.conv_states')
  return {
    sampleRate: num(raw.sample_rate, 'sample_rate'),
    frameRate: num(raw.frame_rate, 'frame_rate'),
    latentDim: num(raw.latent_dim, 'latent_dim'),
    voiceDim: num(raw.voice_dim, 'voice_dim'),
    eosThreshold: num(raw.eos_threshold, 'eos_threshold'),
    temperature: num(raw.temperature, 'temperature'),
    numSpeakers: Math.max(0, speakers?.values?.indexOf(speakers.default ?? '1') ?? 1),
    durationDelta: conditions.duration_delta?.default ?? 0,
    flowLm: layers(raw.flow_lm, 'flow_lm'),
    mimi: { ...layers(raw.mimi_decoder, 'mimi_decoder'), convStates: mimi.conv_states }
  }
}

/**
 * How text is prepared, as the card's loop and the Python runtime do: capitalized, ending in
 * sentence punctuation, and read at most about 50 tokens at a time. The tokenizer's normalizer
 * turns an em dash into a plain space, so it becomes a comma first to keep its pause.
 */
export const PHONON_TEXT: PocketTextOptions = {
  removeSemicolons: false,
  appendTerminalPunctuation: true,
  capitalizeFirstLetter: true,
  padWithSpacesForShortInputs: false,
  replaceCharacters: { ' — ': ', ', '—': ',' },
  maxTokensPerChunk: 50
}

/** The voice's state after the flow model heard it and the state after it read the text. */
type State = Record<string, Ort.Tensor>

/** Outputs under their `present` names, renamed to the `past` inputs they feed on the next call. */
export function nextState(outputs: Record<string, Ort.Tensor>): State {
  const state: State = {}
  for (const [name, value] of Object.entries(outputs)) {
    if (name.startsWith('present.')) state[name.replace('present.', 'past_key_values.')] = value
    else if (name.startsWith('present_')) state[name.replace('present_', 'past_')] = value
  }
  return state
}

export interface PhononFiles {
  /** `config.json` as text. */
  config: string
  /** `tokenizer.json` as text. */
  tokenizer: string
  /** The bytes of one ONNX graph; read one at a time. */
  readGraph: (graph: 'flowLm' | 'mimiDecoder') => Promise<Uint8Array>
  /** A voice as float32 `[1, voiceDim, frames]` data. */
  readVoice: (voice: string) => Promise<Float32Array>
}

export interface PhononSynthesizer {
  sampleRate: number
  /** Voices one piece of text; `cut` says whether it starts or ends partway through a sentence. */
  synthesize: (text: string, voice: string, cut?: PocketCut) => Promise<Float32Array>
}

/** Loads the two graphs. `ort` is onnxruntime-web in the worker; tests may pass another build. */
export async function createPhononSynthesizer(
  ort: typeof Ort,
  files: PhononFiles,
  options: { executionProviders?: string[]; random?: () => number } = {}
): Promise<PhononSynthesizer> {
  const config = parsePhononConfig(files.config)
  const tokenizer = new UnigramTokenizer(files.tokenizer)
  const sessionOptions = { executionProviders: options.executionProviders ?? ['wasm'] }
  const flowLm = await ort.InferenceSession.create(await files.readGraph('flowLm'), sessionOptions)
  const mimiDecoder = await ort.InferenceSession.create(await files.readGraph('mimiDecoder'), sessionOptions)

  const f32 = (dims: number[], data?: Float32Array): Ort.Tensor =>
    new ort.Tensor('float32', data ?? new Float32Array(dims.reduce((total, size) => total * size, 1)), dims)
  const i64 = (values: readonly number[], dims: number[]): Ort.Tensor => new ort.Tensor('int64', BigInt64Array.from(values, BigInt), dims)
  const emptyCache = ({ numLayers, numHeads, headDim }: PhononConfig['flowLm']): State => {
    const state: State = {}
    for (let layer = 0; layer < numLayers; layer += 1) {
      for (const kind of ['key', 'value']) state[`past_key_values.${layer}.${kind}`] = f32([1, numHeads, 0, headDim])
    }
    return state
  }
  const numSpeakers = i64([config.numSpeakers], [1])
  const durationDelta = f32([1], Float32Array.of(config.durationDelta))
  const runFlow = async (
    past: State,
    { text = [], voice, latent, noise }: { text?: number[]; voice?: Ort.Tensor; latent?: Ort.Tensor; noise?: Ort.Tensor }
  ): Promise<Record<string, Ort.Tensor>> =>
    flowLm.run({
      text_ids: i64(text, [1, text.length]),
      voice_latents: voice ?? f32([1, config.voiceDim, 0]),
      latent: latent ?? f32([1, 0, config.latentDim]),
      noise: noise ?? f32([1, config.latentDim]),
      num_speakers: numSpeakers,
      duration_delta: durationDelta,
      ...past
    })

  /** The flow model's state after it heard each voice; every chunk starts from it. */
  const voiceStates = new Map<string, Promise<State>>()
  const voiceState = (voice: string): Promise<State> => {
    let state = voiceStates.get(voice)
    if (!state) {
      state = files.readVoice(voice).then(async (data) => {
        if (data.length === 0 || data.length % config.voiceDim !== 0) throw new Error(`Phonon voice ${voice} has the wrong size`)
        return nextState(await runFlow(emptyCache(config.flowLm), { voice: f32([1, config.voiceDim, data.length / config.voiceDim], data) }))
      })
      state.catch(() => voiceStates.delete(voice))
      voiceStates.set(voice, state)
    }
    return state
  }

  /** The latent frames of one chunk, until a few frames after the end of speech signal. */
  const generateLatents = async (ids: number[], framesAfterEos: number, voice: State): Promise<Float32Array[]> => {
    let state = nextState(await runFlow(voice, { text: ids }))
    let latent = f32([1, 1, config.latentDim], new Float32Array(config.latentDim).fill(NaN))
    const latents: Float32Array[] = []
    const std = Math.sqrt(config.temperature)
    let countdown: number | null = null
    const maxFrames = maxFramesFor(ids.length)
    for (let frame = 0; frame < maxFrames; frame += 1) {
      const noise = f32([1, config.latentDim], gaussian(config.latentDim, std, options.random))
      const step = await runFlow(state, { latent, noise })
      state = nextState(step)
      latent = step.latent_out
      latents.push(Float32Array.from(latent.data as Float32Array))
      if (countdown === null && (step.eos_logit.data as Float32Array)[0] > config.eosThreshold) countdown = framesAfterEos
      if (countdown !== null && countdown-- === 0) break
    }
    return latents
  }

  /** Decodes a chunk's latents in one call from an empty decoder state, so chunks join cleanly. */
  const decode = async (latents: Float32Array[]): Promise<Float32Array> => {
    if (latents.length === 0) return new Float32Array(0)
    const flat = new Float32Array(latents.length * config.latentDim)
    latents.forEach((latent, frame) => flat.set(latent, frame * config.latentDim))
    const codec: State = { past_offset: i64([0], [1]), ...emptyCache(config.mimi) }
    for (const [name, dims] of Object.entries(config.mimi.convStates)) codec[name] = f32(dims)
    const result = await mimiDecoder.run({ latent: f32([1, latents.length, config.latentDim], flat), ...codec })
    return Float32Array.from(result.audio.data as Float32Array)
  }

  return {
    sampleRate: config.sampleRate,
    synthesize: async (text, voice, cut) => {
      const start = await voiceState(voice)
      const parts: Float32Array[] = []
      for (const chunk of splitPocketChunks(text, tokenizer, PHONON_TEXT, cut, 0)) {
        const ids = tokenizer.encode(tokenizer.normalize(chunk.text))
        if (ids.length === 0) continue
        parts.push(await decode(await generateLatents(ids, chunk.framesAfterEos, start)))
      }
      const out = new Float32Array(parts.reduce((total, part) => total + part.length, 0))
      let offset = 0
      for (const part of parts) {
        out.set(part, offset)
        offset += part.length
      }
      return out
    }
  }
}
