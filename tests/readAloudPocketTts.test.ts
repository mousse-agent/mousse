import { describe, expect, it } from 'vitest'
import { preparePocketText } from '../src/renderer/readAloud/pocketText'
import { parsePocketBundle, parseVoicesBin, type StateEntry } from '../src/renderer/readAloud/pocketTts'

const FLOW_STATE: StateEntry[] = [
  { index: 0, module: 'layer.0', key: 'offset', input_name: 'state_0', output_name: 'next_state_0', shape: [1], dtype: 'int64', fill: 'zeros' },
  { index: 1, module: 'layer.0', key: 'cache', input_name: 'state_1', output_name: 'next_state_1', shape: [2, 1, 6, 2, 2], dtype: 'float32', fill: 'zeros' }
]
const MIMI_STATE: StateEntry[] = [
  { index: 0, module: 'decoder', key: 'first', input_name: 'state_0', output_name: 'next_state_0', shape: [1], dtype: 'bool', fill: 'ones' },
  { index: 1, module: 'decoder', key: 'previous', input_name: 'state_1', output_name: 'next_state_1', shape: [1, 4, 0], dtype: 'float32', fill: 'zeros' }
]

function bundleJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 3,
    temperature: 0.3,
    sampler_decode_steps: 1,
    noise_clamp: null,
    eos_threshold: -4,
    min_frames_before_eos: 2,
    sample_rate: 24000,
    samples_per_frame: 1920,
    latent_dim: 3,
    conditioning_dim: 4,
    max_token_per_chunk: 50,
    predefined_voices: ['alba', 'jean'],
    flow_lm_state_manifest: FLOW_STATE,
    mimi_state_manifest: MIMI_STATE,
    replace_characters: {},
    append_terminal_punctuation: true,
    capitalize_first_letter: true,
    remove_semicolons: false,
    pad_with_spaces_for_short_inputs: false,
    model_recommended_frames_after_eos: null,
    ...overrides
  })
}

/** `PTVB1` voices file with the given voices, each a list of [key, dtype code, shape, bytes]. */
function voicesBin(voices: Record<string, Array<[string, number, number[], Uint8Array]>>): Uint8Array {
  const parts: number[] = [...new TextEncoder().encode('PTVB1')]
  const u = (value: number, size: number): void => {
    for (let index = 0; index < size; index += 1) parts.push((value >> (8 * index)) & 0xff)
  }
  const names = Object.keys(voices)
  u(names.length, 4)
  for (const name of names) {
    const encoded = new TextEncoder().encode(name)
    u(encoded.length, 2)
    parts.push(...encoded)
    u(voices[name].length, 2)
    for (const [key, code, shape, bytes] of voices[name]) {
      const keyBytes = new TextEncoder().encode(key)
      u(keyBytes.length, 2)
      parts.push(...keyBytes)
      u(code, 1)
      u(shape.length, 1)
      for (const dim of shape) u(dim, 4)
      u(bytes.length, 4)
      parts.push(...bytes)
    }
  }
  return Uint8Array.from(parts)
}

const floats = (...values: number[]): Uint8Array => new Uint8Array(Float32Array.from(values).buffer)
const int64 = (value: bigint): Uint8Array => new Uint8Array(BigInt64Array.of(value).buffer)

describe('parsePocketBundle', () => {
  it('rejects another schema or a missing field', () => {
    expect(() => parsePocketBundle(bundleJson({ schema_version: 2 }))).toThrow('schema 2')
    expect(() => parsePocketBundle(bundleJson({ latent_dim: undefined }))).toThrow('latent_dim')
    expect(() => parsePocketBundle(bundleJson({ mimi_state_manifest: undefined }))).toThrow('mimi_state_manifest')
  })

  it('turns an em dash into a comma only for the packages whose tokenizer has no em dash', () => {
    // From each package's tokenizer.json at the pinned revision: en, es, it and pt have `—`; de, fr and nl do not.
    const rows: Array<[string, string]> = [['en', 'Gut — ja.'], ['es', 'Gut — ja.'], ['de', 'Gut, ja.'], ['fr', 'Gut, ja.'], ['nl', 'Gut, ja.']]
    for (const [language, expected] of rows) {
      const text = parsePocketBundle(bundleJson({ language, replace_characters: { '"': '' } })).text
      expect(preparePocketText('Gut — "ja".', text).text, language).toBe(expected)
    }
  })
})

describe('parseVoicesBin', () => {
  it('reads each voice with its float, integer and bool tensors', () => {
    const file = voicesBin({
      alba: [
        ['layer.0/cache', 0, [1, 2], floats(1.5, -2)],
        ['layer.0/offset', 1, [1], int64(126n)],
        ['decoder/first', 2, [1], Uint8Array.of(1)]
      ],
      jean: [['layer.0/cache', 0, [1, 1], floats(9)]]
    })
    const voices = parseVoicesBin(file)
    expect([...voices.keys()]).toEqual(['alba', 'jean'])
    const alba = voices.get('alba')!
    expect(alba['layer.0/cache']).toMatchObject({ dtype: 'float32', shape: [1, 2] })
    expect(Array.from(alba['layer.0/cache'].data as Float32Array)).toEqual([1.5, -2])
    expect(alba['layer.0/offset'].data).toEqual(BigInt64Array.of(126n))
    expect(Array.from(alba['decoder/first'].data as Uint8Array)).toEqual([1])
    expect(Array.from(voices.get('jean')!['layer.0/cache'].data as Float32Array)).toEqual([9])
  })

  it('rejects a file that is not a voices file or is cut short', () => {
    expect(() => parseVoicesBin(new TextEncoder().encode('PTVB2....'))).toThrow('voices file')
    const file = voicesBin({ alba: [['k/cache', 0, [2], floats(1, 2)]] })
    expect(() => parseVoicesBin(file.subarray(0, file.length - 3))).toThrow('truncated')
  })
})
