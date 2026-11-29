import type * as Ort from 'onnxruntime-web'

export const VAD_SAMPLE_RATE = 16_000
export const VAD_FRAME_SAMPLES = 512
const CONTEXT_SAMPLES = 64

export interface VoiceActivityModel {
  /** Returns one speech probability per complete frame, retaining any leftover samples. */
  push: (samples: Float32Array) => Promise<Float32Array>
}

/**
 * Silero v6.2 uses 32 ms frames, the last 4 ms of audio and a recurrent state from the previous
 * frame. One model instance takes one stream, with calls to push made in order.
 */
export async function createVoiceActivityModel(
  ort: Pick<typeof Ort, 'InferenceSession' | 'Tensor'>,
  model: Uint8Array
): Promise<VoiceActivityModel> {
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] })
  const input = new Float32Array(CONTEXT_SAMPLES + VAD_FRAME_SAMPLES)
  const frame = input.subarray(CONTEXT_SAMPLES)
  const audio = new ort.Tensor('float32', input, [1, input.length])
  const sr = new ort.Tensor('int64', BigInt64Array.of(BigInt(VAD_SAMPLE_RATE)), [])
  let state = new ort.Tensor('float32', new Float32Array(256), [2, 1, 128])
  let filled = 0

  return {
    push: async (samples) => {
      const probabilities = new Float32Array(Math.floor((filled + samples.length) / frame.length))
      let offset = 0
      let frames = 0
      while (offset < samples.length) {
        const take = Math.min(frame.length - filled, samples.length - offset)
        frame.set(samples.subarray(offset, offset + take), filled)
        offset += take
        filled += take
        if (filled < frame.length) continue

        const result = await session.run({ input: audio, state, sr })
        state = result.stateN as Ort.TypedTensor<'float32'>
        probabilities[frames++] = Number(result.output.data[0])
        input.copyWithin(0, frame.length)
        filled = 0
      }
      return probabilities
    }
  }
}

export type VadWorkerEvent =
  | { type: 'ready' }
  | { type: 'probabilities'; values: Float32Array }
  | { type: 'error'; message: string }
