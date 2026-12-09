import { describe, expect, it } from 'vitest'
import { findLocalSttModel, type LocalSttModel } from '../src/shared/dictation'
import { frameAudioForModel, trimLeadingSilence } from '../src/renderer/dictation/audioFraming'

const RATE = 16_000
const speech = (seconds: number, level = 0.3): Float32Array =>
  Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => level * Math.sin(i * 0.2))
const silence = (seconds: number): Float32Array => new Float32Array(Math.round(seconds * RATE))
const join = (...parts: Float32Array[]): Float32Array => {
  const out = new Float32Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}
const seconds = (samples: Float32Array): number => samples.length / RATE
const model = (id: string): LocalSttModel => {
  const found = findLocalSttModel(id as never)
  if (!found) throw new Error(`missing model ${id}`)
  return found
}

describe('trimming leading silence', () => {
  it('cuts a long silence before speech down to 100 ms', () => {
    const trimmed = trimLeadingSilence(join(silence(2), speech(1)), RATE)
    expect(seconds(trimmed)).toBeCloseTo(1.1, 2)
  })

  it('keeps a short lead-in as it is', () => {
    const audio = join(silence(0.05), speech(1))
    expect(trimLeadingSilence(audio, RATE)).toBe(audio)
  })

  it('keeps quiet speech that starts soon after the silence', () => {
    const trimmed = trimLeadingSilence(join(silence(1), speech(0.5, 0.004), speech(1)), RATE)
    expect(seconds(trimmed)).toBeCloseTo(1.6, 2)
  })

  it('returns audio that is silent throughout unchanged', () => {
    const audio = silence(3)
    expect(trimLeadingSilence(audio, RATE)).toBe(audio)
  })
})

describe('framing audio for a model', () => {
  const unified = model('parakeet-unified-en-0.6b')
  const moonshine = model('moonshine-base')
  const tdt = model('parakeet-tdt-0.6b-v2')

  it('adds 400 ms of silence after Parakeet Unified speech', () => {
    const framed = frameAudioForModel(unified, speech(3))
    expect(seconds(framed)).toBeCloseTo(3.4, 3)
    expect(Array.from(framed.subarray(3 * RATE)).every((sample) => sample === 0)).toBe(true)
  })

  it('pads a short Parakeet clip to 1.5 s', () => {
    expect(seconds(frameAudioForModel(unified, speech(0.5)))).toBeCloseTo(1.5, 3)
    expect(seconds(frameAudioForModel(tdt, speech(0.5)))).toBeCloseTo(1.5, 3)
    // Only Parakeet Unified gets the 400 ms tail.
    expect(seconds(frameAudioForModel(tdt, speech(3)))).toBeCloseTo(3, 3)
  })

  it('trims leading silence before padding', () => {
    expect(seconds(frameAudioForModel(unified, join(silence(2), speech(2))))).toBeCloseTo(2.5, 2)
  })

  it('leaves other models unpadded', () => {
    const framed = frameAudioForModel(moonshine, speech(0.5))
    expect(seconds(framed)).toBeCloseTo(0.5, 3)
  })

  it('never pads past the model’s longest segment', () => {
    const framed = frameAudioForModel(unified, speech(unified.maxSegmentSeconds - 0.1))
    expect(seconds(framed)).toBeCloseTo(unified.maxSegmentSeconds, 3)
    const capped = frameAudioForModel({ ...unified, maxSegmentSeconds: 1 }, speech(0.5))
    expect(seconds(capped)).toBeCloseTo(1, 3)
  })

  it('returns a copy that does not share the input buffer', () => {
    const input = speech(2)
    const framed = frameAudioForModel(moonshine, input.subarray(0, RATE))
    expect(framed.buffer).not.toBe(input.buffer)
  })
})
