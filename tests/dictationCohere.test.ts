import { describe, expect, it } from 'vitest'
import type { CohereAsrSttModel } from '../src/shared/dictation'
import {
  cohereFeatures,
  cohereRepetitionCut,
  detokenizeCohere,
  greedyCohereDecode,
  parseCohereFrontend,
  parseCohereTokenizer,
  recognizeCohere,
  type CohereRecognizer,
  type OrtRuntime
} from '../src/renderer/dictation/cohereRecognizer'

const SPECTRUM_BINS = 257

/** Feature tables whose "mel" rows are single FFT bins, so a tone lands in a known row. */
function identityFrontend(): Uint8Array {
  const values = new Float32Array(400 + SPECTRUM_BINS * SPECTRUM_BINS)
  for (let index = 0; index < 400; index += 1) values[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / 399)
  for (let bin = 0; bin < SPECTRUM_BINS; bin += 1) values[400 + bin * SPECTRUM_BINS + bin] = 1
  return new Uint8Array(values.buffer)
}

function tone(hz: number, seconds: number): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * 16000) }, (_, index) => 0.3 * Math.sin((2 * Math.PI * hz * index) / 16000))
}

describe('cohereFeatures', () => {
  const frontend = parseCohereFrontend(identityFrontend(), SPECTRUM_BINS)

  it('rejects feature tables of the wrong size', () => {
    expect(() => parseCohereFrontend(new Uint8Array(400 * 4), 128)).toThrow(/feature tables/)
  })

  it('puts each tone in its frequency bin and normalizes every bin over the valid frames', () => {
    // 1 kHz for half a second, then 2 kHz: FFT bins 32 and 64 at 31.25 Hz per bin.
    const first = tone(1000, 0.5)
    const samples = new Float32Array(16000)
    samples.set(first)
    samples.set(tone(2000, 0.5), first.length)
    const { data, frames, valid } = cohereFeatures(samples, frontend)
    expect(valid).toBe(100)
    expect(frames).toBe(101)
    const at = (frame: number, bin: number): number => data[frame * SPECTRUM_BINS + bin]
    // Away from the switch, each tone is loud in its own bin and quiet in the other's.
    for (const frame of [10, 40]) expect(at(frame, 32)).toBeGreaterThan(at(frame, 64))
    for (const frame of [60, 90]) expect(at(frame, 64)).toBeGreaterThan(at(frame, 32))
    for (const bin of [32, 64]) {
      const column = Array.from({ length: valid }, (_, frame) => at(frame, bin))
      const mean = column.reduce((sum, value) => sum + value, 0) / valid
      const variance = column.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (valid - 1)
      expect(mean).toBeCloseTo(0, 4)
      expect(Math.sqrt(variance)).toBeCloseTo(1, 3)
    }
    // The extra frame is padding: zero, and masked out by the caller.
    expect(data.subarray(valid * SPECTRUM_BINS).every((value) => value === 0)).toBe(true)
  })

  it('centres each frame’s window on its hop: a click is loudest in the frame at its sample', () => {
    const samples = new Float32Array(16000)
    samples[8000] = 1
    const { data, valid } = cohereFeatures(samples, frontend)
    for (const bin of [10, 100, 200]) {
      let loudest = 0
      for (let frame = 1; frame < valid; frame += 1) if (data[frame * SPECTRUM_BINS + bin] > data[loudest * SPECTRUM_BINS + bin]) loudest = frame
      // Frame 50 is centred on sample 50 × 160 = 8000.
      expect(loudest).toBe(50)
    }
  })

  it('has no valid frame for less than one hop of audio', () => {
    expect(cohereFeatures(new Float32Array(100), frontend)).toMatchObject({ frames: 1, valid: 0 })
  })
})

describe('detokenizeCohere', () => {
  const tokenizer = parseCohereTokenizer(
    JSON.stringify({
      model: { vocab: { '<|endoftext|>': 0, '<|en|>': 1, '▁Hello': 2, ',': 3, '▁caf': 4, '<0xC3>': 5, '<0xA9>': 6, '▁world': 7 } },
      added_tokens: [
        { id: 0, content: '<|endoftext|>', special: true },
        { id: 1, content: '<|en|>', special: true }
      ]
    })
  )

  it('joins pieces on their word marks, drops control tokens and the leading space', () => {
    expect(detokenizeCohere(tokenizer, [1, 2, 3, 7, 0])).toBe('Hello, world')
  })

  it('reassembles UTF-8 characters split into byte pieces', () => {
    expect(detokenizeCohere(tokenizer, [4, 5, 6])).toBe('café')
  })
})

describe('greedyCohereDecode', () => {
  it('feeds the prompt one token at a time, then the best token, and stops before the end token', async () => {
    const fed: number[] = []
    // After the prompt, the best scores spell 7, 8, then the end token (3).
    const next = [7, 8, 3]
    const ids = await greedyCohereDecode({
      prompt: [10, 11],
      eosTokenId: 3,
      maxTokens: 50,
      step: async (token) => {
        fed.push(token)
        const scores = new Float32Array(12)
        scores[fed.length >= 2 ? next[fed.length - 2] : 0] = 1
        return scores
      }
    })
    expect(ids).toEqual([7, 8])
    expect(fed).toEqual([10, 11, 7, 8])
  })

  it('stops at the token limit when the end token never comes', async () => {
    const ids = await greedyCohereDecode({ prompt: [1, 2], eosTokenId: 3, maxTokens: 5, step: async () => Float32Array.from([0, 0, 0, 0, 1]) })
    expect(ids).toEqual([4, 4, 4])
  })

  it('stops as soon as a loop forms instead of running to the token limit, and cuts the loop', async () => {
    // Says 7 8, then loops on 9 10 11 forever.
    const script = [7, 8, ...Array.from({ length: 600 }, (_, index) => [9, 10, 11][index % 3])]
    let generatedSteps = 0
    const ids = await greedyCohereDecode({
      prompt: [1, 2],
      eosTokenId: 3,
      maxTokens: 512,
      step: async () => {
        const scores = new Float32Array(12)
        // The step for the last prompt token scores the first generated one.
        scores[script[Math.max(generatedSteps - 1, 0)]] = 1
        generatedSteps += 1
        return scores
      }
    })
    expect(ids).toEqual([7, 8, 9, 10, 11])
    // Six copies of the cycle after the prefix, not 510 tokens.
    expect(generatedSteps).toBeLessThan(25)
  })
})

describe('greedyCohereDecode with emphatic speech', () => {
  it('keeps "I know I know I know I know, wait." whole', async () => {
    const script = [50, 51, 50, 51, 50, 51, 50, 51, 52, 53, 54, 3]
    let steps = 0
    const ids = await greedyCohereDecode({
      prompt: [1, 2],
      eosTokenId: 3,
      maxTokens: 512,
      step: async () => {
        const scores = new Float32Array(60)
        scores[script[Math.max(steps - 1, 0)]] = 1
        steps += 1
        return scores
      }
    })
    expect(ids).toEqual(script.slice(0, -1))
  })
})

describe('cohereRepetitionCut', () => {
  const loop = (prefix: number[], cycle: number[], copies: number) => [...prefix, ...Array.from({ length: copies }, () => cycle).flat()]

  it.each([
    ['one token 8 times', loop([1, 2], [5], 8), 3],
    ['one token many times', loop([1], [5], 40), 2],
    ['two tokens 6 times', loop([1, 2, 3], [5, 6], 6), 5],
    ['two tokens 6 times with no prefix', loop([], [5, 6], 6), 2],
    ['two tokens 9 times with no prefix', loop([], [5, 6], 9), 2],
    ['three tokens 6 times', loop([1], [5, 6, 7], 6), 4],
    ['twelve tokens 6 times', loop([9], [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31], 6), 13],
    ['a loop that starts mid-cycle', [1, 6, ...loop([], [5, 6], 6)], 3]
  ])('cuts %s down to the prefix and one copy', (_name, tokens, keep) => {
    expect(cohereRepetitionCut(tokens)).toBe(keep)
  })

  it.each([
    ['"very very good"', [1, 40, 40, 41]],
    ['"no no"', [1, 42, 42]],
    ['"that that"', [43, 43, 44]],
    ['"ha ha ha ha ha ha ha" (one token 7 times)', loop([1], [45], 7)],
    ['"no no no" as a two-token cycle 3 times', loop([1], [42, 46], 3)],
    ['"I know I know I know I know, wait."', [...loop([], [50, 51], 4), 52, 53, 54]],
    ['"I know I know I know I know" before the comma', loop([], [50, 51], 4)],
    ['a three-token phrase 5 times', loop([1], [5, 6, 7], 5)],
    ['an ending that repeats once', [1, 2, 3, 4, 1, 2, 3, 4]],
    ['no tokens', []]
  ])('keeps %s', (_name, tokens) => {
    expect(cohereRepetitionCut(tokens)).toBeNull()
  })
})

/** The parts of onnxruntime-web the recognizer uses: tensors that keep what they were given. */
class FakeTensor {
  constructor(
    readonly type: string,
    readonly data: ArrayLike<unknown>,
    readonly dims: readonly number[]
  ) {}
}
const fakeOrt = { Tensor: FakeTensor } as unknown as OrtRuntime

type Feeds = Record<string, FakeTensor>
const session = (inputNames: string[], run: (feeds: Feeds) => Record<string, unknown>) => ({ inputNames, run: async (feeds: Feeds) => run(feeds) })

describe('recognizeCohere', () => {
  it('feeds the decoder the prompt for the language and style asked for', async () => {
    const model = { label: 'Test', featureSize: SPECTRUM_BINS, prompt: [13764, 7, 4, 5, 222, 21], eosTokenId: 3, maxTokens: 20, decoderHeads: 2, headSize: 4 } as unknown as CohereAsrSttModel
    const fed: number[] = []
    const logits = new Float32Array(8)
    logits[3] = 1
    const recognizer = {
      model,
      ort: fakeOrt,
      frontend: parseCohereFrontend(identityFrontend(), SPECTRUM_BINS),
      tokenizer: parseCohereTokenizer(JSON.stringify({ model: { vocab: {} } })),
      encoder: session([], () => ({ last_hidden_state: new FakeTensor('float32', [], [1, 13, 8]), 'output.attention_mask': new FakeTensor('int32', [], [1, 13]) })),
      cacheInit: session([], () => ({})),
      decoder: session(['decoder_input_ids', 'encoder_outputs.attention_mask'], (feeds) => {
        fed.push(Number((feeds.decoder_input_ids.data as BigInt64Array)[0]))
        return { logits: new FakeTensor('float32', logits, [1, 1, 8]) }
      })
    } as unknown as CohereRecognizer

    expect(await recognizeCohere(recognizer, tone(500, 0.1), { language: 'de', style: 'verbatim' })).toBe('')
    expect(fed).toEqual([13764, 7, 4, 5, 221, 76])
  })

  it('feeds the cross-attention cache from cache_init and carries each step’s self-attention cache to the next', async () => {
    const model = { label: 'Test', featureSize: SPECTRUM_BINS, prompt: [100, 101], eosTokenId: 3, maxTokens: 20, decoderHeads: 2, headSize: 4 } as unknown as CohereAsrSttModel
    const hidden = new FakeTensor('float32', [], [1, 13, 8])
    const encoderMask = new FakeTensor('int32', [], [1, 13])
    const crossKeys = new FakeTensor('float32', [], [1, 2, 13, 4])
    const steps: Feeds[] = []
    const decoder = session(
      ['decoder_input_ids', 'encoder_outputs.attention_mask', 'input.cache.self_attention_cache.layers.0.keys', 'input.cache.cross_attention_cache.layers.0.keys'],
      (feeds) => {
        steps.push(feeds)
        const step = steps.length
        // Generates token 5 after the prompt, then ends.
        const best = step === 2 ? 5 : step === 3 ? 3 : 0
        const logits = new Float32Array(8)
        logits[best] = 1
        return {
          logits: new FakeTensor('float32', logits, [1, 1, 8]),
          'output.cache.self_attention_cache.layers.0.keys': new FakeTensor('float32', [step], [1, 2, step, 4])
        }
      }
    )
    const recognizer = {
      model,
      ort: fakeOrt,
      frontend: parseCohereFrontend(identityFrontend(), SPECTRUM_BINS),
      tokenizer: parseCohereTokenizer(JSON.stringify({ model: { vocab: { '▁ok': 5 } } })),
      encoder: session([], (feeds) => {
        expect(feeds.input_features.dims).toEqual([1, 11, SPECTRUM_BINS])
        // Ten valid frames for 1600 samples, and the padding frame masked out.
        expect(Array.from(feeds['input.attention_mask'].data as Uint8Array)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0])
        return { last_hidden_state: hidden, 'output.attention_mask': encoderMask }
      }),
      cacheInit: session([], (feeds) => {
        expect(feeds['encoder_outputs.last_hidden_state']).toBe(hidden)
        return { 'cache.cross_attention_cache.layers.0.keys': crossKeys }
      }),
      decoder
    } as unknown as CohereRecognizer

    expect(await recognizeCohere(recognizer, tone(500, 0.1))).toBe('ok')
    expect(steps.map((feeds) => Number((feeds.decoder_input_ids.data as BigInt64Array)[0]))).toEqual([100, 101, 5])
    for (const feeds of steps) {
      expect(feeds['input.cache.cross_attention_cache.layers.0.keys']).toBe(crossKeys)
      expect(feeds['encoder_outputs.attention_mask']).toBe(encoderMask)
    }
    // Empty before the first token, then whatever the previous step returned.
    expect(steps.map((feeds) => feeds['input.cache.self_attention_cache.layers.0.keys'].dims[2])).toEqual([0, 1, 2])
  })
})
