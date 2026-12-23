import type { LocalSttModel } from '../../shared/dictation'

/**
 * Shapes one segment of 16 kHz audio the way local models decode it best, before it goes to the
 * worker. Pure, so it runs in tests.
 */

/** Leading audio kept before the first sound, so the opening phoneme stays whole. */
export const LEAD_IN_SECONDS = 0.1
/**
 * Parakeet clips shorter than this go to the model as recorded. Parakeet normalises its features
 * over the whole clip, so trimming or padding a short clip shifts that normalisation enough to lose
 * the word: on 200 one-word recordings (Google Speech Commands, 1 s each) trimming and padding to
 * 1.5 s returned no text for 19, and the clips as recorded for none.
 */
export const NEMO_SHORT_CLIP_SECONDS = 1.5
/** Silence after the speech, so Parakeet Unified keeps the last word and closing punctuation. */
export const UNIFIED_TAIL_SECONDS = 0.4

/** Sound is measured over windows this long. */
const FRAME_SECONDS = 0.02
/** A window whose loudest sample reaches this is sound; the same level `isSilent` uses. */
const SOUND_LEVEL = 0.002

/**
 * Cuts leading silence down to `keepSeconds` before the first window with any sound. Audio that is
 * silent throughout is returned as is, for the silence checks to handle. May return a view.
 */
export function trimLeadingSilence(samples: Float32Array, sampleRate: number, keepSeconds = LEAD_IN_SECONDS): Float32Array {
  const frame = Math.max(1, Math.round(FRAME_SECONDS * sampleRate))
  for (let start = 0; start < samples.length; start += frame) {
    const end = Math.min(samples.length, start + frame)
    for (let index = start; index < end; index += 1) {
      if (Math.abs(samples[index]) < SOUND_LEVEL) continue
      const from = Math.max(0, start - Math.round(keepSeconds * sampleRate))
      return from === 0 ? samples : samples.subarray(from)
    }
  }
  return samples
}

/**
 * Returns a fresh copy of the segment framed for the model: leading silence trimmed to 100 ms and
 * 400 ms of trailing silence for Parakeet Unified English. A Parakeet clip shorter than 1.5 s is
 * copied as recorded. Padding never makes the clip longer than the model's longest segment.
 */
export function frameAudioForModel(model: LocalSttModel, samples: Float32Array): Float32Array {
  const rate = model.sampleRate
  if (model.runtime === 'nemo-transducer' && samples.length < NEMO_SHORT_CLIP_SECONDS * rate) return samples.slice()
  const speech = trimLeadingSilence(samples, rate)
  let length = speech.length
  if (model.id === 'parakeet-unified-en-0.6b') length += Math.round(UNIFIED_TAIL_SECONDS * rate)
  length = Math.max(speech.length, Math.min(length, Math.floor(model.maxSegmentSeconds * rate)))
  const framed = new Float32Array(length)
  framed.set(speech)
  return framed
}
