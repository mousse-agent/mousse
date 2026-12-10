import { describe, expect, it } from 'vitest'
import { createPhononSynthesizer, nextState, parsePhononConfig } from '../src/renderer/readAloud/phononTts'
import { PHONON_31M_EN, findLocalTtsModel } from '../src/shared/readAloud'

/**
 * The Phonon loop against a scripted runtime (hand-authored, not the real graphs): which inputs
 * each call gets, where the state comes from, and when generation stops. The real graphs were run
 * by hand for the pull request.
 */

const MARK = '▁'
const LATENT = 2
const VOICE_DIM = 3

function configJson(): string {
  return JSON.stringify({
    phonon: {
      sample_rate: 24000,
      frame_rate: 12.5,
      latent_dim: LATENT,
      voice_dim: VOICE_DIM,
      eos_threshold: 4,
      temperature: 0.3,
      conditions: { num_speakers: { values: ['0', '1', '2'], default: '1' }, duration_delta: { default: 0 } },
      flow_lm: { num_layers: 1, num_heads: 1, head_dim: 2 },
      mimi_decoder: { num_layers: 1, num_heads: 1, head_dim: 2, conv_states: { 'past_conv.up0': [1, 2, 3] } }
    }
  })
}

function tokenizerJson(): string {
  const vocab: Array<[string, number]> = [['<unk>', 0]]
  for (let byte = 0; byte < 256; byte += 1) vocab.push([`<0x${byte.toString(16).toUpperCase().padStart(2, '0')}>`, 0])
  for (const piece of [MARK, `${MARK}Hi`, `${MARK}there`, `${MARK}one`, `${MARK}two`, `${MARK}three`, `${MARK}four`, `${MARK}five`, '.', ',']) vocab.push([piece, -1])
  const normalizer = {
    type: 'Sequence',
    normalizers: [
      { type: 'Replace', pattern: { Regex: '^h' }, content: 'H' },
      { type: 'Prepend', prepend: MARK }
    ]
  }
  return JSON.stringify({ normalizer, model: { type: 'Unigram', unk_id: 0, byte_fallback: true, vocab } })
}

interface Call {
  graph: 'flow' | 'mimi'
  feeds: Record<string, { type: string; data: ArrayLike<number | bigint>; dims: number[] }>
}

/** A runtime whose flow graph signals the end of speech on step `eosAt` of each text (counted from 0). */
function scriptedRuntime(eosAt: number) {
  const calls: Call[] = []
  class Tensor {
    constructor(
      public type: string,
      public data: ArrayLike<number | bigint>,
      public dims: number[]
    ) {}
  }
  let step = 0
  let past = 0
  const flow = {
    outputNames: ['latent_out', 'eos_logit', 'present.0.key', 'present.0.value'],
    run: async (feeds: Call['feeds']) => {
      calls.push({ graph: 'flow' as const, feeds })
      const textLength = feeds.text_ids.dims[1]
      const prompt = feeds.voice_latents.dims[2] > 0 || textLength > 0
      if (prompt) step = 0
      past += 1
      const latent = new Tensor('float32', Float32Array.of(past, past), [1, 1, LATENT])
      const eos = new Tensor('float32', Float32Array.of(!prompt && step++ === eosAt ? 9 : 0), [1])
      const cache = new Tensor('float32', Float32Array.of(past), [1, 1, past, 1])
      return { latent_out: latent, eos_logit: eos, 'present.0.key': cache, 'present.0.value': cache }
    }
  }
  const mimi = {
    outputNames: ['audio'],
    run: async (feeds: Call['feeds']) => {
      calls.push({ graph: 'mimi' as const, feeds })
      return { audio: new Tensor('float32', new Float32Array(feeds.latent.dims[1] * 4).fill(0.5), [1, 1, feeds.latent.dims[1] * 4]) }
    }
  }
  const sessions = [flow, mimi]
  const ort = { Tensor, InferenceSession: { create: async () => sessions.shift() } } as never
  return { ort, calls }
}

const VOICE = Float32Array.from({ length: VOICE_DIM * 2 }, (_, index) => index)

function files(reads: string[] = []) {
  return {
    config: configJson(),
    tokenizer: tokenizerJson(),
    readGraph: async (graph: 'flowLm' | 'mimiDecoder') => {
      reads.push(graph)
      return new Uint8Array()
    },
    readVoice: async (voice: string) => {
      reads.push(`voice:${voice}`)
      return VOICE
    }
  }
}

describe('parsePhononConfig', () => {
  it('reads the sampling settings, the default speaker index and the state layout', () => {
    const config = parsePhononConfig(configJson())
    expect(config).toMatchObject({ sampleRate: 24000, latentDim: LATENT, voiceDim: VOICE_DIM, eosThreshold: 4, temperature: 0.3, numSpeakers: 1 })
    expect(config.mimi.convStates).toEqual({ 'past_conv.up0': [1, 2, 3] })
  })

  it('rejects a config without the phonon section or a figure', () => {
    expect(() => parsePhononConfig('{}')).toThrow('phonon')
    expect(() => parsePhononConfig(JSON.stringify({ phonon: { sample_rate: 24000 } }))).toThrow()
  })
})

describe('nextState', () => {
  it('feeds every present output back under its past name and drops the rest', () => {
    const tensor = {} as never
    expect(Object.keys(nextState({ 'present.3.key': tensor, present_offset: tensor, 'present_conv.up0': tensor, audio: tensor, latent_out: tensor }))).toEqual([
      'past_key_values.3.key',
      'past_offset',
      'past_conv.up0'
    ])
  })
})

describe('createPhononSynthesizer', () => {
  it('prompts the voice once, reads the text from that state, then steps from an empty first frame until after the end signal', async () => {
    const { ort, calls } = scriptedRuntime(2)
    const reads: string[] = []
    const phonon = await createPhononSynthesizer(ort, files(reads), { random: () => 0.5 })
    expect(reads).toEqual(['flowLm', 'mimiDecoder'])

    const audio = await phonon.synthesize('hi there', 'default')
    const flow = calls.filter((call) => call.graph === 'flow')
    // The voice prompt gets the voice as [1, voiceDim, frames] and an empty cache.
    expect(flow[0].feeds.voice_latents.dims).toEqual([1, VOICE_DIM, 2])
    expect(flow[0].feeds['past_key_values.0.key'].dims).toEqual([1, 1, 0, 2])
    expect(flow[0].feeds.num_speakers.data).toEqual(BigInt64Array.of(1n))
    // The text, normalized and with a final period, continues from the voice's cache.
    expect(flow[1].feeds.text_ids.dims).toEqual([1, 3])
    expect(flow[1].feeds['past_key_values.0.key'].data).toEqual(Float32Array.of(1))
    // The first frame starts from NaN; each later one from the latent before it, with fresh noise.
    expect(Array.from(flow[2].feeds.latent.data as Float32Array).every(Number.isNaN)).toBe(true)
    expect(flow[3].feeds.latent.data).toEqual(Float32Array.of(3, 3))
    expect(flow[2].feeds.noise.dims).toEqual([1, LATENT])
    // Two words or fewer: three more frames after the frame with the end signal.
    const steps = flow.slice(2)
    expect(steps).toHaveLength(3 + 3)

    const [decode] = calls.filter((call) => call.graph === 'mimi')
    expect(decode.feeds.latent.dims).toEqual([1, 6, LATENT])
    expect(decode.feeds.past_offset.data).toEqual(BigInt64Array.of(0n))
    expect(decode.feeds['past_key_values.0.key'].dims).toEqual([1, 1, 0, 2])
    expect(decode.feeds['past_conv.up0'].dims).toEqual([1, 2, 3])
    expect(audio).toHaveLength(6 * 4)
    expect(phonon.sampleRate).toBe(24000)
  })

  it('stops one frame after the end signal for a longer text', async () => {
    const { ort, calls } = scriptedRuntime(0)
    const phonon = await createPhononSynthesizer(ort, files(), { random: () => 0.5 })
    await phonon.synthesize('one two three four five', 'default')
    expect(calls.filter((call) => call.graph === 'flow').slice(2)).toHaveLength(2)
  })

  it('reuses the voice prompt for the next text and reads another voice when asked', async () => {
    const { ort, calls } = scriptedRuntime(0)
    const reads: string[] = []
    const phonon = await createPhononSynthesizer(ort, files(reads), { random: () => 0.5 })
    await phonon.synthesize('hi', 'default')
    await phonon.synthesize('there', 'default')
    await phonon.synthesize('hi', 'other')
    expect(reads.filter((read) => read.startsWith('voice:'))).toEqual(['voice:default', 'voice:other'])
    expect(calls.filter((call) => call.graph === 'flow' && call.feeds.voice_latents.dims[2] > 0)).toHaveLength(2)
  })

  it('rejects a voice file whose size does not fit the voice rows', async () => {
    const { ort } = scriptedRuntime(0)
    const phonon = await createPhononSynthesizer(ort, { ...files(), readVoice: async () => new Float32Array(VOICE_DIM + 1) })
    await expect(phonon.synthesize('hi', 'default')).rejects.toThrow('wrong size')
  })
})

describe('PHONON_31M_EN', () => {
  it('is in the catalogue with its default voice listed and downloaded with the model', () => {
    expect(findLocalTtsModel('phonon-31m-en')).toBe(PHONON_31M_EN)
    expect(PHONON_31M_EN.voices.map((voice) => voice.id)).toContain(PHONON_31M_EN.defaultVoice)
    const required = PHONON_31M_EN.files.filter((file) => !file.optional).map((file) => file.path)
    expect(required).toContain(`${PHONON_31M_EN.voicesDir}/${PHONON_31M_EN.defaultVoice}.bin`)
    // Every voice in the picker has a file to read.
    const paths = new Set(PHONON_31M_EN.files.map((file) => file.path))
    expect(PHONON_31M_EN.voices.filter((voice) => !paths.has(`${PHONON_31M_EN.voicesDir}/${voice.id}.bin`))).toEqual([])
  })
})
