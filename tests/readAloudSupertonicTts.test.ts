import { describe, expect, it } from 'vitest'
import { parseSupertonicConfig, parseSupertonicVoice } from '../src/renderer/readAloud/supertonicTts'

describe('parseSupertonicConfig', () => {
  it('rejects an incomplete config', () => {
    expect(() => parseSupertonicConfig('{"ae":{"sample_rate":44100}}')).toThrow('incomplete')
  })
})

describe('parseSupertonicVoice', () => {
  const style = (dims: number[], data: unknown) => ({ dims, data, type: 'float32' })

  it('rejects a style whose data does not fit its shape or that is missing', () => {
    expect(() => parseSupertonicVoice(JSON.stringify({ style_ttl: style([1, 2, 2], [[[1, 2]]]), style_dp: style([1], [[1]]) }))).toThrow('shape')
    expect(() => parseSupertonicVoice(JSON.stringify({ style_ttl: style([1], [1]) }))).toThrow('style_dp')
  })
})
