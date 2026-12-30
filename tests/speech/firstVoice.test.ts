import { expect, it } from 'vitest'
import { FirstVoice } from '../../src/renderer/speech/firstVoice'

// Voices are synthesized: harmonics of a pitch shaped by the formants of a vowel per syllable. People differ by the length of
// their vocal tract (all formants scaled together) more than by their pitch.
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

const RATE = 16_000
const FIRST: VoiceSpec = { f0: 120, formants: 1, levelDb: -22, seed: 1 }
const OTHER: VoiceSpec = { f0: 125, formants: 1.15, levelDb: -22, seed: 2 }
/** Somebody whose voice a few words are enough to tell from the first person's. */
const DISTINCT: VoiceSpec = { ...OTHER, f0: 210 }

const said = (voices: FirstVoice, who: VoiceSpec, seconds: number) => {
  voices.hear(speak(who, seconds, RATE))
  return voices.end()
}

it.each([
  ['a sentence', 2, OTHER],
  // Two words tell less: somebody with nearly the same voice may pass for the first person.
  ['two words', 0.6, DISTINCT]
])('knows the first person again, louder, softer or higher, and nobody else, after %s of them', (_much, seconds, other) => {
  const voices = new FirstVoice()
  const first = said(voices, FIRST, seconds)
  expect(voices.isFirst(first)).toBe(true)
  voices.took(first)
  for (const levelDb of [-34, -22, -12]) {
    expect(voices.isFirst(said(voices, { ...FIRST, levelDb, seed: 6 }, 2)), `first at ${levelDb} dB`).toBe(true)
    expect(voices.isFirst(said(voices, { ...other, levelDb }, 2)), `other at ${levelDb} dB`).toBe(false)
  }
  expect(voices.isFirst(said(voices, { ...FIRST, f0: 132, seed: 6 }, 2))).toBe(true)
})

it('takes sound without a voice, or next to none, for nobody once the first person is known', () => {
  const voices = new FirstVoice()
  const hiss = () => {
    voices.hear(Float32Array.from({ length: RATE }, (_, i) => 0.1 * Math.sin(i * i)))
    return voices.end()
  }
  expect(voices.isFirst(hiss())).toBe(true)
  voices.took(said(voices, FIRST, 2))
  expect(voices.isFirst(hiss())).toBe(false)
  expect(voices.isFirst(said(voices, FIRST, 0.05))).toBe(false)
  expect(voices.isFirst(null)).toBe(false)
})

it('keeps the first person, whoever is taken after', () => {
  const voices = new FirstVoice()
  voices.took(said(voices, FIRST, 2))
  for (let turn = 0; turn < 5; turn++) voices.took(said(voices, OTHER, 2))
  expect(voices.isFirst(said(voices, { ...FIRST, seed: 6 }, 2))).toBe(true)
  expect(voices.isFirst(said(voices, OTHER, 2))).toBe(false)
})

it.each([
  ['after', [FIRST, DISTINCT]],
  ['before', [DISTINCT, FIRST]],
  ['in the middle of', [FIRST, DISTINCT, FIRST]]
])('takes a long turn of the first person with a few words of somebody else %s it for nobody', (_when, parts) => {
  const voices = new FirstVoice()
  voices.took(said(voices, FIRST, 2))
  for (const who of parts) voices.hear(speak({ ...who, seed: 6 }, who === FIRST ? 6 : 1, RATE))
  expect(voices.isFirst(voices.end())).toBe(false)
  expect(voices.isFirst(said(voices, { ...FIRST, seed: 6 }, 7))).toBe(true)
})

it('is not misled by a microphone that colors every voice', () => {
  const voices = new FirstVoice()
  /** A dull microphone: less and less of the higher sounds. */
  const dull = (who: VoiceSpec) => {
    let last = 0
    voices.hear(speak(who, 2, RATE).map((sample) => (last += 0.3 * (sample - last))))
    return voices.end()
  }
  voices.took(dull(FIRST))
  expect(voices.isFirst(dull({ ...FIRST, seed: 6 }))).toBe(true)
  expect(voices.isFirst(dull(OTHER))).toBe(false)
})

it('says while they talk that it is somebody else only when that is clear, and never of the first person', () => {
  const voices = new FirstVoice()
  /** Whether it was ever called somebody else's, asked every tenth of a second. */
  const everOther = (who: VoiceSpec, seconds: number) => {
    const sound = speak(who, seconds, RATE)
    let other = false
    for (let at = 0; at < sound.length; at += RATE / 10) {
      voices.hear(sound.subarray(at, at + RATE / 10))
      other ||= voices.othersTalk()
    }
    voices.end()
    return other
  }
  expect(everOther(DISTINCT, 2)).toBe(false)
  voices.took(said(voices, FIRST, 2))
  for (const seed of [2, 3, 4, 5, 6, 7]) expect(everOther({ ...FIRST, seed }, 2), `first, sentence ${seed}`).toBe(false)
  expect(everOther(DISTINCT, 2)).toBe(true)
  expect(everOther(DISTINCT, 0.2)).toBe(false)
})

it('makes up its mind about a doubtful voice once, within seconds, and not again', () => {
  // Between the first person's voice and somebody else's in every small step: some are close to each limit.
  for (let f0 = 122; f0 <= 200; f0 += 3) {
    const voices = new FirstVoice()
    voices.took(said(voices, FIRST, 2))
    const sound = speak({ ...OTHER, f0 }, 6, RATE)
    const asked: boolean[] = []
    for (let at = 0; at < sound.length; at += RATE / 5) {
      voices.hear(sound.subarray(at, at + RATE / 5))
      asked.push(voices.othersTalk())
    }
    expect(asked.filter((others, at) => others !== (asked[at - 1] ?? false)).length, `changes at ${f0} Hz`).toBeLessThanOrEqual(1)
    expect(asked.at(-1), `at ${f0} Hz`).toBe(!voices.isFirst(voices.end()))
  }
})

it('starts every turn without a judgement', () => {
  const voices = new FirstVoice()
  voices.took(said(voices, FIRST, 2))
  voices.hear(speak(DISTINCT, 2, RATE))
  expect(voices.othersTalk()).toBe(true)
  voices.end()
  voices.hear(speak({ ...DISTINCT, seed: 4 }, 0.2, RATE))
  expect(voices.othersTalk()).toBe(false)
})
