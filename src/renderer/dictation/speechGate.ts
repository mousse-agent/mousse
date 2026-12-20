import type * as Ort from 'onnxruntime-web'
import type { LocalSttModel } from '../../shared/dictation'
import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import type { SttEngine } from './sttWorkerHost'

/** Silero works on 16 kHz audio in 32 ms frames. */
export const SPEECH_GATE_SAMPLE_RATE = 16_000
export const SPEECH_GATE_FRAME_SAMPLES = 512
const CONTEXT_SAMPLES = 64

/**
 * Speech probability that counts as speech. Silero's default of 0.5 misses a quiet whisper; 0.4
 * hears it and still rejects room silence.
 */
export const SPEECH_THRESHOLD = 0.4
/** Speech shorter than this (two 32 ms frames) is ignored: it keeps a short "hi" or "ok" and rejects single-frame clicks. */
export const MIN_SPEECH_MS = 64
/** Audio kept on each side of the speech when a clip is trimmed for Whisper. */
export const SPEECH_MARGIN_SECONDS = 0.5
/**
 * Audio kept on each side of the speech when a clip is trimmed for Moonshine. Wider margins leave
 * enough leading or trailing silence/noise for Moonshine Tiny to return an empty transcript (15 of
 * 84 short clips at 0.5 s, 5 at 0.3 s, 0 at 0.2 s), while 0.2 s covers Silero's late onset on
 * quiet speech.
 */
export const MOONSHINE_SPEECH_MARGIN_SECONDS = 0.2

export interface SpeechRange {
  startSample: number
  endSample: number
}

export interface SpeechGateResult {
  hasSpeech: boolean
  /** First and last speech sample, or null when unknown (no speech, or the detector was unavailable). */
  range: SpeechRange | null
}

export interface SpeechGate {
  analyze: (samples: Float32Array, sampleRate: number) => Promise<SpeechGateResult>
}

/**
 * The speech span of a clip from per-frame probabilities: from the first to the last run of at
 * least `minSpeechMs` of consecutive frames at or above `threshold`. Shorter runs (a click, a
 * single noisy frame) do not count. Null when no run is long enough.
 */
export function detectSpeechRange(
  frameProbs: readonly number[] | Float32Array,
  frameSamples: number,
  totalSamples: number,
  options: { threshold?: number; minSpeechMs?: number; sampleRate?: number } = {}
): SpeechRange | null {
  const threshold = options.threshold ?? SPEECH_THRESHOLD
  const sampleRate = options.sampleRate ?? SPEECH_GATE_SAMPLE_RATE
  const minFrames = Math.max(1, Math.ceil(((options.minSpeechMs ?? MIN_SPEECH_MS) / 1000) * sampleRate / frameSamples))
  let first = -1
  let last = -1
  let runStart = -1
  for (let i = 0; i <= frameProbs.length; i++) {
    const speech = i < frameProbs.length && frameProbs[i] >= threshold
    if (speech) {
      if (runStart < 0) runStart = i
      continue
    }
    if (runStart >= 0 && i - runStart >= minFrames) {
      if (first < 0) first = runStart
      last = i
    }
    runStart = -1
  }
  if (first < 0) return null
  return { startSample: Math.min(totalSamples, first * frameSamples), endSample: Math.min(totalSamples, last * frameSamples) }
}

/** `samples` cut to `range` plus `marginSeconds` of audio on each side, clamped to the clip. */
export function trimSamplesToSpeech(
  samples: Float32Array,
  sampleRate: number,
  range: SpeechRange,
  marginSeconds = SPEECH_MARGIN_SECONDS
): Float32Array {
  const margin = Math.round(marginSeconds * sampleRate)
  const start = Math.max(0, range.startSample - margin)
  const end = Math.min(samples.length, range.endSample + margin)
  if (start === 0 && end === samples.length) return samples
  return samples.slice(start, Math.max(start, end))
}

type OrtModule = Pick<typeof Ort, 'InferenceSession' | 'Tensor'>

const failOpen: SpeechGateResult = { hasSpeech: true, range: null }

/**
 * A Silero speech gate. The ONNX session is made on first use and reused; each clip starts from a
 * fresh recurrent state. If the model cannot load or run, the gate fails open (every clip counts
 * as speech) and warns once, so dictation keeps working without it.
 */
export function createSileroSpeechGate(
  loadOrt: () => Promise<OrtModule> = () => import('onnxruntime-web'),
  loadModel: () => Promise<Uint8Array> = defaultModel
): SpeechGate {
  let session: Promise<{ ort: OrtModule; session: Ort.InferenceSession }> | null = null
  let warned = false
  const warn = (error: unknown): void => {
    if (warned) return
    warned = true
    console.warn('Speech detection is unavailable; transcribing every clip', error)
  }

  return {
    analyze: async (samples, sampleRate) => {
      if (sampleRate !== SPEECH_GATE_SAMPLE_RATE || samples.length === 0) return failOpen
      try {
        session ??= (async () => {
          const ort = await loadOrt()
          const model = await loadModel()
          return { ort, session: await ort.InferenceSession.create(model, { executionProviders: ['wasm'] }) }
        })()
        const ready = await session
        const probs = await frameProbabilities(ready.ort, ready.session, samples)
        const range = detectSpeechRange(probs, SPEECH_GATE_FRAME_SAMPLES, samples.length)
        return { hasSpeech: range !== null, range }
      } catch (error) {
        warn(error)
        return failOpen
      }
    }
  }
}

async function frameProbabilities(ort: OrtModule, session: Ort.InferenceSession, samples: Float32Array): Promise<Float32Array> {
  const frames = Math.ceil(samples.length / SPEECH_GATE_FRAME_SAMPLES)
  const probs = new Float32Array(frames)
  const input = new Float32Array(CONTEXT_SAMPLES + SPEECH_GATE_FRAME_SAMPLES)
  const frame = input.subarray(CONTEXT_SAMPLES)
  const audio = new ort.Tensor('float32', input, [1, input.length])
  const sr = new ort.Tensor('int64', BigInt64Array.of(BigInt(SPEECH_GATE_SAMPLE_RATE)), [])
  let state = new ort.Tensor('float32', new Float32Array(256), [2, 1, 128])
  for (let i = 0; i < frames; i++) {
    const chunk = samples.subarray(i * SPEECH_GATE_FRAME_SAMPLES, (i + 1) * SPEECH_GATE_FRAME_SAMPLES)
    frame.fill(0)
    frame.set(chunk)
    const result = await session.run({ input: audio, state, sr })
    state = result.stateN as Ort.TypedTensor<'float32'>
    probs[i] = Number(result.output.data[0])
    input.copyWithin(0, SPEECH_GATE_FRAME_SAMPLES)
  }
  return probs
}

async function defaultModel(): Promise<Uint8Array> {
  const { default: url } = await import('../voice/models/silero_vad.onnx?url')
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Could not load the voice-activity model (HTTP ${response.status})`)
  return new Uint8Array(await response.arrayBuffer())
}

/**
 * What the speech gate decided for a clip: `speech`, `none` (the model was not run), or `off` (no
 * gate for this model, or the detector could not run, so the whole clip went to the model).
 */
export type SpeechGateOutcome = 'speech' | 'none' | 'off'

/**
 * Runs the speech gate before the model: a clip with no speech returns '' without reaching the
 * model (which would invent text for room noise), Whisper gets the clip cut to the speech plus
 * half a second on each side, and Moonshine gets the clip cut to the speech plus 0.2 s on each
 * side. A gate that throws is ignored and the whole clip is transcribed.
 */
export async function gatedTranscribe(
  engine: Pick<SttEngine, 'transcribe'>,
  gate: SpeechGate | null,
  model: Pick<LocalSttModel, 'runtime' | 'sampleRate'>,
  samples: Float32Array,
  vocabulary: readonly DictationVocabularyTerm[],
  options: Parameters<SttEngine['transcribe']>[2]
): Promise<{ text: string; gate: SpeechGateOutcome }> {
  let audio = samples
  let outcome: SpeechGateOutcome = 'off'
  if (gate) {
    try {
      const result = await gate.analyze(samples, model.sampleRate)
      if (!result.hasSpeech) return { text: '', gate: 'none' }
      // A detector that could not run fails open without a range.
      if (result.range) outcome = 'speech'
      if (result.range) {
        if (model.runtime === 'whisper') {
          audio = trimSamplesToSpeech(samples, model.sampleRate, result.range, SPEECH_MARGIN_SECONDS)
        } else if (model.runtime === 'moonshine') {
          audio = trimSamplesToSpeech(samples, model.sampleRate, result.range, MOONSHINE_SPEECH_MARGIN_SECONDS)
        }
      }
    } catch (error) {
      console.warn('Speech detection failed; transcribing the whole clip', error)
    }
  }
  return { text: await engine.transcribe(audio, vocabulary, options), gate: outcome }
}
