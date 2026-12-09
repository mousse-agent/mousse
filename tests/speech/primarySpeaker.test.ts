import { describe, expect, it } from 'vitest'
import { GATE_DELAY_SECONDS, OTHER_VOICE_GAIN, PrimarySpeakerGate } from '../../src/renderer/speech/primarySpeaker'

/**
 * Voices are synthesized with the source-filter model of speech: a harmonic glottal source at a pitch that rises and
 * falls, shaped by the formants of a vowel that changes every syllable, with a fricative burst before some
 * syllables and a quiet noise floor throughout. A second person differs the way people do: pitch (F0), vocal tract
 * length (all formants scaled together) and distance from the microphone (level). All of it is deterministic.
 */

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

/** A room's echo: four feedback comb filters (Schroeder), about 0.6 s to die away. */
function inRoom(dry: Float32Array, rate: number, wet: number): Float32Array {
  const lines = [1557, 1617, 1491, 1422].map((samples) => ({ buffer: new Float32Array(Math.round((samples * rate) / 44_100)), index: 0 }))
  const out = new Float32Array(dry.length)
  for (let n = 0; n < dry.length; n++) {
    let echo = 0
    for (const line of lines) {
      const delayed = line.buffer[line.index]
      line.buffer[line.index] = dry[n] + delayed * 0.84
      line.index = (line.index + 1) % line.buffer.length
      echo += delayed
    }
    out[n] = dry[n] + (wet * echo) / lines.length
  }
  return out
}

const voice = (spec: VoiceSpec, seconds: number, rate: number): Float32Array =>
  spec.room ? inRoom(speak(spec, seconds, rate), rate, spec.room) : speak(spec, seconds, rate)

const silence = (seconds: number, rate: number): Float32Array => new Float32Array(Math.round(seconds * rate))

/** An unvoiced "sss": white noise with the low frequencies taken out, at `levelDb` RMS. */
function hiss(seconds: number, rate: number, levelDb: number, seed: number): Float32Array {
  const noise = prng(seed)
  const out = new Float32Array(Math.round(seconds * rate))
  let last = 0
  for (let n = 0; n < out.length; n++) {
    const white = noise()
    out[n] = (white - last) * 10 ** (levelDb / 20)
    last = white
  }
  return out
}

/** Joins pieces end to end and adds a -70 dBFS noise floor, as a quiet room gives. */
function scene(rate: number, ...pieces: Float32Array[]): { audio: Float32Array; starts: number[] } {
  const starts: number[] = []
  let length = 0
  for (const piece of pieces) {
    starts.push(length)
    length += piece.length
  }
  const audio = new Float32Array(length)
  pieces.forEach((piece, index) => audio.set(piece, starts[index]))
  const noise = prng(7)
  for (let n = 0; n < length; n++) audio[n] += noise() * 10 ** (-70 / 20) * Math.sqrt(3)
  return { audio, starts }
}

/** Runs the gate over `audio` in blocks of `block` samples, as an AudioWorklet does with 128. */
function gate(audio: Float32Array, rate: number, block = 128): { output: Float32Array; gate: PrimarySpeakerGate } {
  const speakerGate = new PrimarySpeakerGate(rate)
  const output = new Float32Array(audio.length)
  for (let start = 0; start < audio.length; start += block) {
    const end = Math.min(audio.length, start + block)
    speakerGate.process(audio.subarray(start, end), output.subarray(start, end))
  }
  return { output, gate: speakerGate }
}

const energy = (samples: Float32Array, from: number, to: number): number => {
  let sum = 0
  for (let n = Math.max(0, from); n < Math.min(samples.length, to); n++) sum += samples[n] * samples[n]
  return sum
}

/** Share of `source`'s energy in `[from, to)` that comes out of the gate (which runs `delay` samples behind). */
function kept(output: Float32Array, source: Float32Array, from: number, to: number, rate: number): number {
  const delay = Math.ceil(GATE_DELAY_SECONDS * rate)
  // The last `delay` samples of the input are still inside the gate when the audio ends.
  const end = Math.min(to, output.length - delay)
  return energy(output, from + delay, end + delay) / energy(source, from, end)
}

const RATE = 48_000
const PRIMARY: VoiceSpec = { f0: 120, formants: 1, levelDb: -20, seed: 1 }

describe('primary speaker isolation', () => {
  it('passes a lone speaker through untouched, only delayed', () => {
    const { audio } = scene(RATE, silence(0.3, RATE), speak(PRIMARY, 6, RATE), silence(0.5, RATE))
    const { output, gate: result } = gate(audio, RATE)
    const delay = Math.ceil(GATE_DELAY_SECONDS * RATE)
    expect(result.status).toEqual({ enrolled: true, otherVoiceHops: 0 })
    expect(output.subarray(delay)).toEqual(audio.subarray(0, audio.length - delay))
  })

  // Each row is the primary speaker later in the session, saying other syllables.
  const laterSelves: ReadonlyArray<[string, VoiceSpec, number]> = [
    ['softer and a little lower', { ...PRIMARY, f0: 112, levelDb: -26, seed: 4 }, 0.99],
    ['9 dB softer', { ...PRIMARY, levelDb: -29, seed: 4 }, 0.99],
    ['speaking up: higher and louder', { ...PRIMARY, f0: 160, levelDb: -16, seed: 4 }, 0.95]
  ]
  it.each(laterSelves)('keeps the primary speaker %s', (_name, later, share) => {
    const { audio, starts } = scene(RATE, speak(PRIMARY, 2, RATE), silence(0.6, RATE), speak(later, 4, RATE))
    const { output } = gate(audio, RATE)
    expect(kept(output, audio, starts[2], audio.length, RATE)).toBeGreaterThan(share)
  })

  // Each row is another person who talks after the primary speaker has paused, then the primary speaker answers.
  const others: ReadonlyArray<[string, VoiceSpec]> = [
    ['a higher voice across the room', { f0: 210, formants: 1.17, levelDb: -30, seed: 2, room: 1.5 }],
    ['a voice of the same pitch across the room', { f0: 125, formants: 1.15, levelDb: -32, seed: 3, room: 1.5 }],
    ['a deeper voice across the room', { f0: 85, formants: 0.88, levelDb: -30, seed: 6, room: 1.5 }],
    ['a higher voice close by, as loud as the primary speaker', { f0: 200, formants: 1.15, levelDb: -20, seed: 5 }]
  ]
  it.each(others)('turns down %s and lets the primary speaker back in', (_name, other) => {
    const second = voice(other, 3, RATE)
    const back = speak({ ...PRIMARY, seed: 8 }, 3, RATE)
    const { audio, starts } = scene(RATE, speak(PRIMARY, 2.5, RATE), silence(0.5, RATE), second, silence(0.5, RATE), back)
    const { output, gate: result } = gate(audio, RATE)
    expect(kept(output, audio, starts[2], starts[3], RATE)).toBeLessThan(0.02)
    expect(kept(output, audio, starts[4], audio.length, RATE)).toBeGreaterThan(0.97)
    expect(result.status.otherVoiceHops).toBeGreaterThan(0)
  })

  it('turns down another voice that cuts in without a pause', () => {
    const second = speak({ f0: 205, formants: 1.17, levelDb: -26, seed: 2 }, 3, RATE)
    const { audio, starts } = scene(RATE, speak(PRIMARY, 3, RATE), second, speak({ ...PRIMARY, seed: 9 }, 2, RATE))
    const { output } = gate(audio, RATE)
    // The first syllable of the switch may be judged on a window that still holds the primary speaker.
    expect(kept(output, audio, starts[1], starts[2], RATE)).toBeLessThan(0.1)
    expect(kept(output, audio, starts[2] + 0.3 * RATE, audio.length, RATE)).toBeGreaterThan(0.95)
  })

  it('keeps the primary speaker when a quieter voice talks underneath them', () => {
    const first = speak(PRIMARY, 2, RATE)
    const together = speak({ ...PRIMARY, seed: 10 }, 3, RATE)
    const under = speak({ f0: 210, formants: 1.17, levelDb: -34, seed: 2 }, 3, RATE)
    for (let n = 0; n < together.length; n++) together[n] += under[n]
    const { audio, starts } = scene(RATE, first, silence(0.4, RATE), together)
    const { output } = gate(audio, RATE)
    expect(kept(output, audio, starts[2], audio.length, RATE)).toBeGreaterThan(0.97)
  })

  it('makes the first person to speak the primary speaker', () => {
    const other: VoiceSpec = { f0: 210, formants: 1.17, levelDb: -22, seed: 2 }
    const later = speak(PRIMARY, 3, RATE)
    const { audio, starts } = scene(RATE, speak(other, 2.5, RATE), silence(0.5, RATE), later)
    const { output } = gate(audio, RATE)
    expect(kept(output, audio, starts[2], audio.length, RATE)).toBeLessThan(0.02)
  })

  it('does not let a second person who talks after a short first "yes" into the profile', () => {
    // The first speaker says 0.4 s; the second, close by and as loud, talks next, before the profile is complete.
    const other: VoiceSpec = { f0: 200, formants: 1.15, levelDb: -20, seed: 5 }
    const { audio, starts } = scene(
      RATE,
      speak(PRIMARY, 0.4, RATE), silence(0.5, RATE),
      speak(other, 2.5, RATE), silence(0.5, RATE),
      speak({ ...PRIMARY, seed: 8 }, 2.5, RATE), silence(0.5, RATE),
      speak({ ...other, seed: 6 }, 2, RATE)
    )
    const { output, gate: result } = gate(audio, RATE)
    // Judged on pitch alone while provisional, most of the second voice is already turned down.
    expect(kept(output, audio, starts[2], starts[3], RATE)).toBeLessThan(0.2)
    expect(kept(output, audio, starts[4], starts[5], RATE)).toBeGreaterThan(0.97)
    expect(result.status.enrolled).toBe(true)
    // The profile is the first speaker's alone: once complete, the second voice is turned down in full.
    expect(kept(output, audio, starts[6], audio.length, RATE)).toBeLessThan(0.02)
  })

  it('learns a primary speaker whose voice is already sounding when the microphone opens', () => {
    const { audio } = scene(RATE, speak({ ...PRIMARY, held: true }, 1.6, RATE))
    expect(gate(audio, RATE).gate.status.enrolled).toBe(true)
  })

  it('keeps turning down another voice that goes on with a long "s" after a short pause', () => {
    const other: VoiceSpec = { f0: 210, formants: 1.17, levelDb: -30, seed: 2, room: 1.5 }
    const onset = hiss(0.15, RATE, -34, 3)
    const { audio, starts } = scene(RATE, speak(PRIMARY, 2.5, RATE), silence(0.5, RATE), voice(other, 1.5, RATE), silence(0.4, RATE), onset, voice({ ...other, seed: 4 }, 1, RATE))
    const { output } = gate(audio, RATE)
    expect(kept(output, audio, starts[4], starts[5], RATE)).toBeLessThan(0.05)
    expect(kept(output, audio, starts[5], audio.length, RATE)).toBeLessThan(0.02)
  })

  it.each([16_000, 44_100])('works at %i Hz', (rate) => {
    const second = speak({ f0: 210, formants: 1.17, levelDb: -30, seed: 2 }, 3, rate)
    const { audio, starts } = scene(rate, speak(PRIMARY, 2.5, rate), silence(0.5, rate), second, silence(0.5, rate), speak(PRIMARY, 2, rate))
    const { output } = gate(audio, rate)
    expect(kept(output, audio, starts[2], starts[3], rate)).toBeLessThan(0.02)
    expect(kept(output, audio, starts[4], audio.length, rate)).toBeGreaterThan(0.97)
  })

  it('gives the same output whatever size the blocks of audio arrive in', () => {
    const { audio } = scene(RATE, speak(PRIMARY, 2, RATE), silence(0.3, RATE), speak({ f0: 210, formants: 1.17, levelDb: -30, seed: 2 }, 1, RATE))
    expect(gate(audio, RATE, 128).output).toEqual(gate(audio, RATE, 1000).output)
  })

  it('turns another voice down to the stated gain, not to silence', () => {
    const second = speak({ f0: 210, formants: 1.17, levelDb: -30, seed: 2 }, 2, RATE)
    const { audio, starts } = scene(RATE, speak(PRIMARY, 2.5, RATE), silence(0.5, RATE), second)
    const { output } = gate(audio, RATE)
    const ratio = kept(output, audio, starts[2] + 0.5 * RATE, starts[2] + 1.5 * RATE, RATE)
    expect(ratio).toBeGreaterThan(OTHER_VOICE_GAIN ** 2 / 2)
    expect(ratio).toBeLessThan(OTHER_VOICE_GAIN ** 2 * 2)
  })
})

describe('primary speaker isolation keeps natural inflection', () => {
  // The same person asking a question (pitch up 6–8 semitones at the same loudness) or trailing off (12–14 dB softer).
  const inflections: ReadonlyArray<[string, VoiceSpec]> = [
    ['asking a question, 6 semitones higher', { ...PRIMARY, f0: 120 * 2 ** (6 / 12), seed: 4 }],
    ['asking a question, 8 semitones higher', { ...PRIMARY, f0: 120 * 2 ** (8 / 12), seed: 4 }],
    ['trailing off, 12 dB softer', { ...PRIMARY, levelDb: -32, seed: 4 }],
    ['trailing off, 14 dB softer', { ...PRIMARY, levelDb: -34, seed: 4 }]
  ]
  it.each(inflections)('keeps the primary speaker %s', (_name, later) => {
    const { audio, starts } = scene(RATE, speak(PRIMARY, 2.5, RATE), silence(0.4, RATE), speak(later, 2, RATE))
    const { output, gate: result } = gate(audio, RATE)
    expect(kept(output, audio, starts[2], audio.length, RATE)).toBeGreaterThan(0.95)
    expect(result.status.otherVoiceHops).toBe(0)
  })
})
