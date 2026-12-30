import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GATE_DELAY_SECONDS } from '../../src/renderer/speech/primarySpeaker'

// "Use my voice" on the real audio-thread processor: a voice that spoke first (a television) is the one kept until the
// person gives a sample. Voices are synthesized: harmonics of a pitch shaped by the formants of a vowel per syllable.
/** Formant frequencies and bandwidths (Hz) of five vowels for an adult male vocal tract. */
const VOWELS: ReadonlyArray<readonly [number, number, number]> = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [300, 870, 2240],
  [530, 1840, 2480],
  [570, 840, 2410]
]
const BANDWIDTHS = [90, 110, 170] as const

interface VoiceSpec {
  /** Average pitch, Hz. */
  f0: number
  /** Vocal tract: 1 for the table above; larger values are shorter tracts (higher formants). */
  formants: number
  /** RMS level of voiced speech, dBFS. */
  levelDb: number
  /** Changes the vowel order, intonation and fricatives. */
  seed: number
  /** Room echo relative to the direct sound, for someone away from the microphone. */
  room?: number
  /** One long held vowel instead of syllables. */
  held?: boolean
}

const SYLLABLE_SECONDS = 0.2
const VOICED_SECONDS = 0.15

function prng(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0 || 1
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return ((state >>> 0) / 4294967296) * 2 - 1
  }
}

/** `seconds` of syllables (150 ms voiced, 50 ms pause) spoken by `spec`, at `rate`. */
function speak(spec: VoiceSpec, seconds: number, rate: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate))
  const noise = prng(spec.seed + 101)
  const syllableSamples = spec.held ? out.length : Math.round(SYLLABLE_SECONDS * rate)
  const voicedSamples = spec.held ? out.length : Math.round(VOICED_SECONDS * rate)
  const block = Math.round(0.005 * rate)
  let phase = 0
  let sumSquares = 0
  let voicedCount = 0
  const amplitudes: number[] = []
  for (let start = 0; start < out.length; start += block) {
    const syllable = Math.floor(start / syllableSamples)
    const vowel = VOWELS[(syllable * 3 + spec.seed) % VOWELS.length]
    const t = start / rate
    const semitones = 1.5 * Math.sin(2 * Math.PI * 0.6 * t + spec.seed) + ((syllable * 7 + spec.seed) % 3) - 1
    const f0 = spec.f0 * 2 ** (semitones / 12)
    amplitudes.length = 0
    for (let k = 1; k * f0 < 7000; k++) {
      const f = k * f0
      let gain = 1 / k
      for (let j = 0; j < 3; j++) {
        const formant = vowel[j] * spec.formants
        const bandwidth = BANDWIDTHS[j] * spec.formants
        gain *= (formant * formant) / Math.sqrt((formant * formant - f * f) ** 2 + (bandwidth * f) ** 2)
      }
      amplitudes.push(gain)
    }
    for (let n = start; n < Math.min(out.length, start + block); n++) {
      phase += (2 * Math.PI * f0) / rate
      const within = n - syllable * syllableSamples
      if (within >= voicedSamples) continue
      const envelope = spec.held ? 1 : Math.sin((Math.PI * within) / voicedSamples) ** 0.5
      let x = 0
      for (let k = 0; k < amplitudes.length; k++) x += amplitudes[k] * Math.sin((k + 1) * phase)
      out[n] = x * envelope
      sumSquares += out[n] * out[n]
      voicedCount++
    }
  }
  const scale = 10 ** (spec.levelDb / 20) / Math.sqrt(sumSquares / Math.max(1, voicedCount))
  let last = 0
  for (let n = 0; n < out.length; n++) {
    out[n] *= scale
    // A short "s" before every third syllable: unvoiced, so pitch says nothing about it.
    const syllable = Math.floor(n / syllableSamples)
    const within = n - syllable * syllableSamples
    if (!spec.held && (syllable + spec.seed) % 3 === 0 && within < 0.03 * rate) {
      const white = noise()
      out[n] += (white - last) * 0.3 * 10 ** (spec.levelDb / 20)
      last = white
    }
  }
  return out
}

const RATE = 48_000
const OWNER: VoiceSpec = { f0: 120, formants: 1, levelDb: -20, seed: 1 }
const TELEVISION: VoiceSpec = { f0: 210, formants: 1.17, levelDb: -24, seed: 2 }

interface Processor {
  port: { onmessage: ((event: { data: string }) => void) | null; postMessage: (message: unknown) => void }
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
}
let processor: Processor
let told: Array<{ type: string; learned?: boolean }>

beforeEach(async () => {
  told = []
  vi.resetModules()
  vi.stubGlobal('sampleRate', RATE)
  vi.stubGlobal('AudioWorkletProcessor', class { port = { onmessage: null, postMessage: (message: { type: string }) => { told.push(message) } } })
  vi.stubGlobal('registerProcessor', (_name: string, Made: new () => Processor) => { processor = new Made() })
  await import('../../src/renderer/speech/primarySpeakerWorklet')
})
afterEach(() => { vi.unstubAllGlobals() })

/** Sends sound through, as the audio thread does, and returns the share of its energy that comes out. */
function hears(sound: Float32Array): number {
  const delay = Math.ceil(GATE_DELAY_SECONDS * RATE)
  const blocks = Math.ceil((sound.length + delay) / 128)
  const out = new Float32Array(blocks * 128)
  for (let block = 0; block < blocks; block++) {
    const input = new Float32Array(128)
    input.set(sound.subarray(block * 128, (block + 1) * 128))
    for (let n = 0; n < 128; n++) input[n]! += 1e-4 * Math.sin(block * 128 + n * n)
    processor.process([[input]], [[out.subarray(block * 128, (block + 1) * 128)]])
  }
  const energy = (samples: Float32Array): number => samples.reduce((sum, value) => sum + value * value, 0)
  return energy(out) / energy(sound)
}
const pause = (seconds: number): number => hears(new Float32Array(Math.round(seconds * RATE)).fill(1e-9))
const says = (who: VoiceSpec, seconds: number, seed = who.seed): number => hears(speak({ ...who, seed }, seconds, RATE))
const sampled = () => told.filter(({ type }) => type === 'sampled')
const ask = (what: 'learn' | 'forget'): void => processor.port.onmessage!({ data: what })

it('listens to the person who gave a sample, no longer to the voice that spoke first', () => {
  says(TELEVISION, 3)
  pause(0.6)
  expect(says(OWNER, 2)).toBeLessThan(0.02)
  pause(0.6)

  ask('learn')
  says(OWNER, 3, 4)
  // Known as soon as it is learned, whether or not they stop talking.
  expect(sampled()).toEqual([{ type: 'sampled', learned: true }])
  ask('forget')
  expect(sampled()).toHaveLength(1)

  pause(0.6)
  expect(says(OWNER, 3, 8)).toBeGreaterThan(0.95)
  pause(0.6)
  expect(says(TELEVISION, 3, 5)).toBeLessThan(0.02)
})

it.each([
  ['with a voice learned before', 3],
  ['before any voice was learned', 0]
])('a sample given up %s changes nothing, however long somebody else goes on talking', (_when, before) => {
  if (before) {
    says(OWNER, before)
    pause(0.6)
  }
  ask('learn')
  says(TELEVISION, 0.9)
  ask('forget')
  expect(sampled()).toEqual([{ type: 'sampled', learned: false }])
  if (before) says(TELEVISION, 4)
  pause(1)
  expect(says(OWNER, 3, 8)).toBeGreaterThan(0.95)
  pause(0.6)
  expect(says(TELEVISION, 3, 5)).toBeLessThan(0.02)
})
