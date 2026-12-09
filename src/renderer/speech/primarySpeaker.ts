/**
 * Primary speaker isolation for voice chat and dictation, built from classical signal processing only: no trained
 * model, no randomness, the same output for the same input.
 *
 * The first person to speak once the microphone opens becomes the primary speaker. Their first 1.2 s of voiced
 * speech is the enrollment. From it the gate learns:
 * - their pitch: the fundamental frequency (F0) of each 32 ms frame, from its autocorrelation;
 * - the shape of their voice: mel-frequency cepstral coefficients, the spectral envelope their vocal tract gives
 *   every sound (independent of loudness, so automatic gain control does not move it), kept as a codebook;
 * - how loud they are at the microphone: the person at the microphone is louder than someone across the room;
 * - how clean their voice is (harmonicity): a room's echo blurs the voice of someone further away.
 *
 * After that, each stretch of speech (a segment, from one pause to the next) is compared with the profile, using the
 * last eight voiced frames so one odd frame does not decide. Speech that does not match is turned down by 40 dB, the
 * way noise suppression removes a fan, so it never reaches voice activity detection or the speech-to-text model.
 *
 * Unvoiced sounds (s, f, t) carry no pitch, so they follow the decision of the voiced speech around them. The output
 * runs 96 ms behind the input so a decision also covers the start of a word heard before enough of it was voiced to
 * judge, and a switch to the other voice is cut where it started rather than where it was confirmed. Silence and
 * noise pass through unchanged. When two people talk at once, the louder, closer voice decides, which is nearly
 * always the person at the microphone; the quieter voice underneath is not removed.
 */

/** Analysis runs at 16 kHz whatever the microphone's rate, so every threshold below means the same thing. */
export const ANALYSIS_RATE = 16_000
/** 32 ms analysis frames, one every 16 ms. */
const FRAME = 512
const HOP = 256
/** Twice the frame, so the autocorrelation computed through the FFT does not wrap around. */
const FFT_SIZE = 1024
/** Hops a decision may reach back over, beyond the frame itself. */
const LOOKAHEAD_HOPS = 4
/** How far the output runs behind the input. */
export const GATE_DELAY_SECONDS = (FRAME + LOOKAHEAD_HOPS * HOP) / ANALYSIS_RATE

const MEL_BANDS = 26
const MEL_LOW_HZ = 80
const MEL_HIGH_HZ = 7_600
const CEPSTRA = 12
/** Lowest and highest voice pitch looked for. */
const MIN_F0_HZ = 70
const MAX_F0_HZ = 400
/** Normalized autocorrelation at the pitch period above which a frame is voiced. */
const VOICING_THRESHOLD = 0.55
/** A frame is speech when it is this far above the noise floor and above an absolute floor. */
const SPEECH_ABOVE_FLOOR_DB = 9
const SPEECH_MIN_DB = -65
/** The noise floor follows quieter frames quickly and rises by this much per hop (6 dB/s) otherwise. */
const FLOOR_RISE_DB = 0.1
const FLOOR_FALL = 0.3
/** The floor never starts above this, so a microphone that opens mid-word still hears that word as speech. */
const FLOOR_START_MAX_DB = -50

/** 1.2 s of voiced speech make the enrollment. */
const ENROLL_VOICED_HOPS = 75
/**
 * Once the first speaker has this much voicing (128 ms), a provisional profile of their pitch, loudness and
 * harmonicity judges the speech that follows a pause, and only speech that matches joins the enrollment. A second
 * person who talks after a short first "yes" is turned down instead of becoming part of the profile.
 */
const PROVISIONAL_VOICED_HOPS = 8
/** A segment is judged on its last eight voiced frames (128 ms of voicing), once it has three. */
const WINDOW_VOICED_HOPS = 8
const MIN_VOICED_TO_JUDGE = 3
/** 192 ms without speech ends a segment; the next speech is judged afresh. */
const SEGMENT_GAP_HOPS = 12
/** Leaving the primary voice takes four mismatched voiced frames; coming back takes two, so the gate leans open. */
const CLOSE_AFTER_HOPS = 4
const OPEN_AFTER_HOPS = 2
/** A score above this is another voice. Once a segment is another voice, only a clear match (below the second) reopens it. */
const OTHER_ABOVE = 1
const PRIMARY_AGAIN_BELOW = 0.6
/**
 * Speech not judged yet when it leaves the delay (a long "s" before the first vowel) passes, unless another voice
 * was turned down less than a second before: then it is most likely that voice going on.
 */
const RECENT_OTHER_HOPS = 62
/** How far another voice is turned down: 40 dB. */
export const OTHER_VOICE_GAIN = 0.01
/** Confidently matched frames move the profile this much, to follow a voice that tires or warms up. */
const ADAPT_RATE = 0.005
/** Only frames whose pitch, loudness and harmonicity points stay below this teach the profile, including new sounds. */
const CONFIDENT_BELOW = 0.25
/** Gain changes ease in over about 4 ms, so a cut never clicks. */
const GAIN_SMOOTHING_SECONDS = 0.004

/** Pitch within this many semitones of the profile (or 2.5 of its standard deviations, within these bounds) matches. */
const PITCH_ALLOWANCE_MIN = 3.5
const PITCH_ALLOWANCE_MAX = 7
const PITCH_SEMITONES_PER_POINT = 3
/** While the profile is provisional, pitch is the main cue, so it counts for more. */
const PROVISIONAL_PITCH_SEMITONES_PER_POINT = 2
/** Speaking up raises the pitch: each dB louder than the profile allows half a semitone more upward, up to three. */
const PITCH_ALLOWANCE_PER_LOUDER_DB = 0.5
const PITCH_ALLOWANCE_LOUDER_MAX = 3
/** A voice this many dB quieter than the primary speaker starts to count against it. */
const LEVEL_ALLOWANCE_DB = 8
const LEVEL_DB_PER_POINT = 5
/** Harmonicity this far below the primary speaker's starts to count: a voice blurred by the room is further away. */
const HARMONICITY_ALLOWANCE = 0.08
const HARMONICITY_PER_POINT = 0.1
/** Codebook distance below which any voice matches, so a very steady enrollment does not make the gate brittle. */
const MIN_SPECTRAL_REFERENCE = 0.35
/**
 * Voice shape alone never decides: an enrollment that heard few sounds (one held vowel) would otherwise reject the
 * primary speaker's other sounds. Pitch, loudness or room echo has to agree.
 */
const SPECTRAL_POINTS_MAX = 0.8
const SPECTRAL_REFERENCE_MARGIN = 1.6
const MIN_CEPSTRAL_DEVIATION = 0.3
/**
 * The primary speaker's voice shape is a codebook of their frames (vector quantization, as in classic text-independent
 * speaker verification): each new frame is compared with the nearest one, so an "ee" is measured against their "ee"
 * and not against an average of every sound. Matched frames are added as the session goes on, up to 5 s of them.
 */
const CODEBOOK_MAX = 300
const LEARN_EVERY_HOPS = 4
/** Enrollment frames this close in time are the same syllable, left out when measuring how far the voice strays. */
const SAME_SYLLABLE_HOPS = 8
const MIN_PITCH_DEVIATION = 1
/**
 * A window whose voice shape is this close to the codebook (as a share of the spectral reference) is the primary
 * speaker's vocal tract: their pitch and loudness points count at `INFLECTION_WEIGHT`, so a question's 6–8 semitone
 * rise or a 12–14 dB trail-off is not taken for someone else. Between this and the reference the weight rises to 1.
 */
const SHAPE_MATCH_BELOW = 0.95
const INFLECTION_WEIGHT = 0.35

/** Hop labels: what the gate decided for the 16 ms of audio at the middle of a frame. */
const OPEN = 0
const PRIMARY = 1
const OTHER = 2
/** Speech in a segment that is not judged yet. */
const PENDING = 3
const LABEL_RING = 128

/** In-place radix-2 FFT. */
class Fft {
  private readonly cos: Float64Array
  private readonly sin: Float64Array
  private readonly reversed: Uint32Array

  constructor(private readonly size: number) {
    this.cos = new Float64Array(size / 2)
    this.sin = new Float64Array(size / 2)
    for (let k = 0; k < size / 2; k++) {
      this.cos[k] = Math.cos((2 * Math.PI * k) / size)
      this.sin[k] = Math.sin((2 * Math.PI * k) / size)
    }
    this.reversed = new Uint32Array(size)
    const bits = Math.log2(size)
    for (let i = 0; i < size; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1)
      this.reversed[i] = r
    }
  }

  transform(re: Float64Array, im: Float64Array): void {
    const n = this.size
    for (let i = 0; i < n; i++) {
      const j = this.reversed[i]
      if (j <= i) continue
      let t = re[i]; re[i] = re[j]; re[j] = t
      t = im[i]; im[i] = im[j]; im[j] = t
    }
    for (let length = 2; length <= n; length <<= 1) {
      const half = length >> 1
      const step = n / length
      for (let start = 0; start < n; start += length) {
        for (let j = 0; j < half; j++) {
          const c = this.cos[j * step]
          const s = this.sin[j * step]
          const a = start + j
          const b = a + half
          const tr = re[b] * c + im[b] * s
          const ti = im[b] * c - re[b] * s
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
        }
      }
    }
  }
}

const hzToMel = (hz: number): number => 2595 * Math.log10(1 + hz / 700)
const melToHz = (mel: number): number => 700 * (10 ** (mel / 2595) - 1)

/** What one analysis frame says about the voice in it. */
interface FrameFeatures {
  energyDb: number
  voiced: boolean
  /** Pitch in semitones (12 per octave), when voiced. */
  semitones: number
  /** Normalized autocorrelation at the pitch period: near 1 for a close voice, lower once a room's echo blurs it. */
  harmonicity: number
  mfcc: Float64Array
}

/** Energy, pitch and cepstrum of 32 ms frames at 16 kHz. */
class FrameAnalyzer {
  private readonly fft = new Fft(FFT_SIZE)
  private readonly window = new Float64Array(FRAME)
  private readonly windowCorrelation = new Float64Array(FRAME)
  private readonly re = new Float64Array(FFT_SIZE)
  private readonly im = new Float64Array(FFT_SIZE)
  private readonly power = new Float64Array(FFT_SIZE / 2 + 1)
  private readonly melStart: Uint16Array
  private readonly melWeights: Float64Array[]
  private readonly logMel = new Float64Array(MEL_BANDS)
  private readonly dct: Float64Array
  private readonly minLag = Math.floor(ANALYSIS_RATE / MAX_F0_HZ)
  private readonly maxLag = Math.ceil(ANALYSIS_RATE / MIN_F0_HZ)
  readonly features: FrameFeatures = { energyDb: -120, voiced: false, semitones: 0, harmonicity: 0, mfcc: new Float64Array(CEPSTRA) }

  constructor() {
    let energy = 0
    for (let i = 0; i < FRAME; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME)
      energy += this.window[i] ** 2
    }
    // The Hann window's own autocorrelation, so a periodic frame scores near 1 at every lag, not less at long ones.
    for (let lag = 0; lag < FRAME; lag++) {
      let sum = 0
      for (let i = 0; i + lag < FRAME; i++) sum += this.window[i] * this.window[i + lag]
      this.windowCorrelation[lag] = sum / energy
    }
    const binHz = ANALYSIS_RATE / FFT_SIZE
    const low = hzToMel(MEL_LOW_HZ)
    const high = hzToMel(MEL_HIGH_HZ)
    const edges = Array.from({ length: MEL_BANDS + 2 }, (_, i) => melToHz(low + ((high - low) * i) / (MEL_BANDS + 1)) / binHz)
    this.melStart = new Uint16Array(MEL_BANDS)
    this.melWeights = []
    for (let band = 0; band < MEL_BANDS; band++) {
      const [left, centre, right] = [edges[band], edges[band + 1], edges[band + 2]]
      const first = Math.ceil(left)
      const last = Math.floor(right)
      const weights = new Float64Array(Math.max(0, last - first + 1))
      for (let bin = first; bin <= last; bin++) {
        weights[bin - first] = bin <= centre ? (bin - left) / (centre - left) : (right - bin) / (right - centre)
      }
      this.melStart[band] = first
      this.melWeights.push(weights)
    }
    this.dct = new Float64Array(CEPSTRA * MEL_BANDS)
    for (let k = 1; k <= CEPSTRA; k++) {
      for (let m = 0; m < MEL_BANDS; m++) {
        this.dct[(k - 1) * MEL_BANDS + m] = Math.sqrt(2 / MEL_BANDS) * Math.cos((Math.PI * k * (m + 0.5)) / MEL_BANDS)
      }
    }
  }

  analyze(frame: Float32Array): FrameFeatures {
    const { re, im, power, features } = this
    let energy = 0
    for (let i = 0; i < FRAME; i++) {
      energy += frame[i] * frame[i]
      re[i] = frame[i] * this.window[i]
      im[i] = 0
    }
    re.fill(0, FRAME)
    im.fill(0, FRAME)
    features.energyDb = 10 * Math.log10(energy / FRAME + 1e-12)
    this.fft.transform(re, im)
    for (let k = 0; k < FFT_SIZE; k++) {
      const p = re[k] * re[k] + im[k] * im[k]
      if (k <= FFT_SIZE / 2) power[k] = p
      re[k] = p
      im[k] = 0
    }

    // Spectral envelope: log mel energies, then a DCT. Dropping c0 drops overall loudness.
    for (let band = 0; band < MEL_BANDS; band++) {
      const weights = this.melWeights[band]
      const start = this.melStart[band]
      let sum = 0
      for (let i = 0; i < weights.length; i++) sum += weights[i] * power[start + i]
      this.logMel[band] = Math.log(sum + 1e-10)
    }
    for (let k = 0; k < CEPSTRA; k++) {
      let sum = 0
      for (let m = 0; m < MEL_BANDS; m++) sum += this.dct[k * MEL_BANDS + m] * this.logMel[m]
      features.mfcc[k] = sum
    }

    // Pitch: the autocorrelation is the transform of the power spectrum (Wiener-Khinchin).
    this.fft.transform(re, im)
    const zero = re[0]
    features.voiced = false
    if (zero <= 0) return features
    const correlation = (lag: number): number => re[lag] / zero / this.windowCorrelation[lag]
    let best = -Infinity
    for (let lag = this.minLag; lag <= this.maxLag; lag++) best = Math.max(best, correlation(lag))
    if (best < VOICING_THRESHOLD) return features
    // The shortest period close to the best one, so a peak at twice the period does not halve the pitch.
    for (let lag = this.minLag; lag <= this.maxLag; lag++) {
      const value = correlation(lag)
      if (value < 0.9 * best) continue
      if (lag > this.minLag && correlation(lag - 1) > value) continue
      if (lag < this.maxLag && correlation(lag + 1) > value) continue
      const before = correlation(lag - 1)
      const after = correlation(lag + 1)
      const curve = before - 2 * value + after
      const offset = curve < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (before - after)) / curve)) : 0
      features.voiced = true
      features.harmonicity = Math.min(1, best)
      features.semitones = 12 * Math.log2(ANALYSIS_RATE / (lag + offset))
      break
    }
    return features
  }
}

/** Second-order low-pass section (RBJ cookbook). */
class Biquad {
  private readonly b0: number
  private readonly b1: number
  private readonly b2: number
  private readonly a1: number
  private readonly a2: number
  private x1 = 0
  private x2 = 0
  private y1 = 0
  private y2 = 0

  constructor(sampleRate: number, cutoffHz: number, q: number) {
    const w = (2 * Math.PI * cutoffHz) / sampleRate
    const alpha = Math.sin(w) / (2 * q)
    const cos = Math.cos(w)
    const a0 = 1 + alpha
    this.b0 = (1 - cos) / 2 / a0
    this.b1 = (1 - cos) / a0
    this.b2 = this.b0
    this.a1 = (-2 * cos) / a0
    this.a2 = (1 - alpha) / a0
  }

  next(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1
    this.x1 = x
    this.y2 = this.y1
    this.y1 = y
    return y
  }
}

/** The primary speaker, as enrollment measured them. */
interface SpeakerProfile {
  /** Cepstra are compared after subtracting this mean and dividing by this deviation, both from enrollment. */
  mfccMean: Float64Array
  mfccDeviation: Float64Array
  codebook: Float64Array
  codebookSize: number
  /** Entries before this are enrollment frames and stay; later ones are learned and replaced in turn. */
  enrolledSize: number
  nextLearned: number
  semitones: number
  semitoneDeviation: number
  levelDb: number
  harmonicity: number
  /** Mean codebook distance a window of n voiced frames of the primary speaker stays under, indexed by n. */
  spectralReference: Float64Array
  /** Built from the first utterance only: voice shape is not judged yet, and matching speech joins the enrollment. */
  provisional: boolean
}

interface Enrollment {
  semitones: number[]
  levels: number[]
  harmonicity: number[]
  mfcc: Float64Array[]
}

/** How the gate stands, for logs and tests. */
export interface PrimarySpeakerStatus {
  enrolled: boolean
  /** Hops of speech judged to be another voice and turned down. */
  otherVoiceHops: number
}

const median = (values: Float64Array, count: number, scratch: Float64Array): number => {
  for (let i = 0; i < count; i++) {
    const value = values[i]
    let j = i - 1
    while (j >= 0 && scratch[j] > value) {
      scratch[j + 1] = scratch[j]
      j--
    }
    scratch[j + 1] = value
  }
  return count % 2 ? scratch[(count - 1) / 2] : (scratch[count / 2 - 1] + scratch[count / 2]) / 2
}

const quantile = (values: number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
}

/**
 * Passes the primary speaker's voice and turns other voices down, sample by sample at the microphone's rate. The
 * output is the input delayed by `GATE_DELAY_SECONDS`, with each stretch of another person's speech at
 * `OTHER_VOICE_GAIN`. One gate serves one stream for its whole life: its first speaker stays the primary one.
 */
export class PrimarySpeakerGate {
  private readonly analyzer = new FrameAnalyzer()
  /** Native rate to 16 kHz: a fourth-order low-pass at 7 kHz, then linear interpolation. */
  private readonly lowPass: [Biquad, Biquad] | null
  private readonly step: number
  private nextOutput = 0
  private previous = 0
  private readonly frame = new Float32Array(FRAME)
  private filled = 0
  private hop = 0

  private readonly delay: Float32Array
  private delayIndex = 0
  private inputIndex = 0
  private gain = 1
  private readonly smoothing: number
  private readonly labels = new Uint8Array(LABEL_RING)
  private readonly labelHops = new Int32Array(LABEL_RING).fill(-1)

  private floorDb = 0
  private floorReady = false

  private readonly enrollment: Enrollment = { semitones: [], levels: [], harmonicity: [], mfcc: [] }
  private profile: SpeakerProfile | null = null

  private segmentActive = false
  private segmentState = OPEN
  private lastSegmentState = OPEN
  private lastSegmentEnd = -Infinity
  private pendingGain = 1
  private segmentStart = 0
  private quietHops = 0
  private streak = 0
  private streakStart = 0
  private windowCount = 0
  private windowIndex = 0
  private readonly windowSemitones = new Float64Array(WINDOW_VOICED_HOPS)
  private readonly windowLevels = new Float64Array(WINDOW_VOICED_HOPS)
  private readonly windowHarmonicity = new Float64Array(WINDOW_VOICED_HOPS)
  private readonly windowDistance = new Float64Array(WINDOW_VOICED_HOPS)
  private readonly normalized = new Float64Array(CEPSTRA)
  private confidentHops = 0
  /** Points the latest score gave for pitch, loudness and harmonicity, without voice shape. */
  private cuePoints = 0
  private readonly scratch = new Float64Array(WINDOW_VOICED_HOPS)
  private otherVoiceHops = 0

  constructor(sampleRate: number) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8_000) throw new RangeError(`Unsupported sample rate: ${sampleRate}`)
    this.step = sampleRate / ANALYSIS_RATE
    this.lowPass = sampleRate > ANALYSIS_RATE ? [new Biquad(sampleRate, 7_000, 0.5412), new Biquad(sampleRate, 7_000, 1.3066)] : null
    this.delay = new Float32Array(Math.ceil(GATE_DELAY_SECONDS * sampleRate))
    this.smoothing = 1 - Math.exp(-1 / (GAIN_SMOOTHING_SECONDS * sampleRate))
  }

  get status(): PrimarySpeakerStatus {
    return { enrolled: this.profile !== null && !this.profile.provisional, otherVoiceHops: this.otherVoiceHops }
  }

  /** How many samples the output runs behind the input. */
  get delaySamples(): number {
    return this.delay.length
  }

  /** Writes `input` delayed and gated to `output`, which may be the same array. */
  process(input: Float32Array, output: Float32Array): void {
    const length = Math.min(input.length, output.length)
    for (let i = 0; i < length; i++) {
      const x = input[i]
      this.downsample(x)
      const delayed = this.delay[this.delayIndex]
      this.delay[this.delayIndex] = x
      this.delayIndex = this.delayIndex + 1 === this.delay.length ? 0 : this.delayIndex + 1
      const outputIndex = this.inputIndex - this.delay.length
      this.inputIndex++
      const target = outputIndex < 0 ? 1 : this.gainAt(outputIndex / this.step)
      this.gain += (target - this.gain) * this.smoothing
      output[i] = delayed * this.gain
    }
  }

  private downsample(x: number): void {
    const y = this.lowPass ? this.lowPass[1].next(this.lowPass[0].next(x)) : x
    // Analysis samples fall at native positions k * step; `nextOutput` is the next one, relative to this sample.
    while (this.nextOutput <= 0) {
      this.receive(this.previous + (y - this.previous) * (this.nextOutput + 1))
      this.nextOutput += this.step
    }
    this.nextOutput -= 1
    this.previous = y
  }

  private receive(sample: number): void {
    this.frame[this.filled++] = sample
    if (this.filled < FRAME) return
    this.judge(this.hop, this.analyzer.analyze(this.frame))
    this.hop++
    this.frame.copyWithin(0, HOP)
    this.filled = FRAME - HOP
  }

  /** The gain for audio at `time` (in analysis samples): the label of the hop at the middle of a frame. */
  private gainAt(time: number): number {
    const hop = Math.floor((time - (FRAME - HOP) / 2) / HOP)
    if (hop < 0) return 1
    const slot = hop % LABEL_RING
    if (this.labelHops[slot] !== hop) return 1
    const label = this.labels[slot]
    return label === OTHER ? OTHER_VOICE_GAIN : label === PENDING ? this.pendingGain : 1
  }

  private label(hop: number, label: number): void {
    const slot = hop % LABEL_RING
    if (label === OTHER && !(this.labelHops[slot] === hop && this.labels[slot] === OTHER)) this.otherVoiceHops++
    if (label !== OTHER && this.labelHops[slot] === hop && this.labels[slot] === OTHER) this.otherVoiceHops--
    this.labelHops[slot] = hop
    this.labels[slot] = label
  }

  /** Labels every hop from `from` through `to` (reaching back no further than the ring holds). */
  private relabel(from: number, to: number, label: number): void {
    for (let hop = Math.max(from, to - LABEL_RING + 1); hop <= to; hop++) this.label(hop, label)
  }

  private judge(hop: number, features: FrameFeatures): void {
    const { energyDb, voiced } = features
    const speech = this.floorReady && energyDb > this.floorDb + SPEECH_ABOVE_FLOOR_DB && energyDb > SPEECH_MIN_DB
    this.trackFloor(energyDb)

    if (!speech) {
      if (this.segmentActive && ++this.quietHops >= SEGMENT_GAP_HOPS) {
        this.segmentActive = false
        this.lastSegmentState = this.segmentState
        this.lastSegmentEnd = hop
      }
      this.label(hop, this.segmentActive && this.segmentState === OTHER ? OTHER : OPEN)
      return
    }
    if (!this.segmentActive) {
      this.segmentActive = true
      this.segmentState = OPEN
      this.segmentStart = hop
      this.streak = 0
      this.windowCount = 0
      this.windowIndex = 0
      this.pendingGain = this.lastSegmentState === OTHER && hop - this.lastSegmentEnd <= RECENT_OTHER_HOPS ? OTHER_VOICE_GAIN : 1
      if (!this.profile && this.enrollment.mfcc.length >= PROVISIONAL_VOICED_HOPS) this.profile = buildProfile(this.enrollment, true)
    }
    this.quietHops = 0
    if (voiced) this.remember(features)

    if (!this.profile) {
      this.label(hop, PRIMARY)
      if (voiced) this.enroll(features)
      return
    }
    if (this.segmentState === OPEN) {
      // Not judged yet: unvoiced and early hops wait, and take the segment's first decision.
      if (!voiced || this.windowCount < MIN_VOICED_TO_JUDGE) {
        this.label(hop, PENDING)
        return
      }
      this.segmentState = this.score(this.profile) <= OTHER_ABOVE ? PRIMARY : OTHER
      this.relabel(this.segmentStart, hop, this.segmentState)
      if (this.segmentState === PRIMARY && this.profile.provisional && this.cuePoints < CONFIDENT_BELOW) this.enroll(features)
      return
    }
    if (!voiced) {
      this.label(hop, this.segmentState)
      return
    }
    const score = this.score(this.profile)
    const primary = this.segmentState === PRIMARY ? score <= OTHER_ABOVE : score < PRIMARY_AGAIN_BELOW
    this.label(hop, this.segmentState)
    if (primary === (this.segmentState === PRIMARY)) {
      this.streak = 0
      // Only a clear match teaches the profile, so a second voice that passes cannot reshape it.
      if (primary && this.cuePoints < CONFIDENT_BELOW) {
        if (this.profile.provisional) this.enroll(features)
        else this.adapt(this.profile, features)
      }
      return
    }
    if (this.streak++ === 0) this.streakStart = hop
    if (this.streak < (this.segmentState === PRIMARY ? CLOSE_AFTER_HOPS : OPEN_AFTER_HOPS)) return
    // Confirmed: the switch happened where the mismatch began, which the delayed output has not played yet.
    this.segmentState = primary ? PRIMARY : OTHER
    this.relabel(this.streakStart, hop, this.segmentState)
    this.streak = 0
  }

  private trackFloor(energyDb: number): void {
    if (!this.floorReady) {
      this.floorDb = Math.min(energyDb, FLOOR_START_MAX_DB)
      this.floorReady = true
    } else if (energyDb < this.floorDb) {
      this.floorDb += (energyDb - this.floorDb) * FLOOR_FALL
    } else {
      this.floorDb += FLOOR_RISE_DB
    }
  }

  private remember(features: FrameFeatures): void {
    const slot = this.windowIndex
    this.windowSemitones[slot] = features.semitones
    this.windowLevels[slot] = features.energyDb
    this.windowHarmonicity[slot] = features.harmonicity
    this.windowDistance[slot] = this.profile ? nearestDistance(this.profile, normalize(this.profile, features.mfcc, this.normalized)) : 0
    this.windowIndex = (slot + 1) % WINDOW_VOICED_HOPS
    this.windowCount = Math.min(WINDOW_VOICED_HOPS, this.windowCount + 1)
  }

  /** 0 for the primary speaker; above 1 for another voice. Pitch, voice shape, loudness and harmonicity each add points. */
  private score(profile: SpeakerProfile): number {
    const count = this.windowCount
    let level = 0
    let harmonicity = 0
    for (let i = 0; i < count; i++) {
      level += this.windowLevels[i]
      harmonicity += this.windowHarmonicity[i]
    }
    level /= count
    harmonicity /= count

    const pitch = median(this.windowSemitones, count, this.scratch)
    // Not while provisional: then a higher, louder voice is more likely a second person than the first one speaking up.
    const louder = profile.provisional ? 0 : Math.min(PITCH_ALLOWANCE_LOUDER_MAX, Math.max(0, level - profile.levelDb) * PITCH_ALLOWANCE_PER_LOUDER_DB)
    const allowance = Math.min(PITCH_ALLOWANCE_MAX, Math.max(PITCH_ALLOWANCE_MIN, 2.5 * profile.semitoneDeviation))
    const offset = pitch - profile.semitones
    let distance = 0
    for (let i = 0; i < count; i++) distance += this.windowDistance[i]
    distance /= count
    const reference = profile.spectralReference[count]
    const spectralPoints = Math.min(SPECTRAL_POINTS_MAX, Math.max(0, distance - reference) / reference)
    // The same voice shape is the same vocal tract: from it, a question's rise in pitch or a trailing-off drop in
    // loudness is the primary speaker's own inflection, so those two cues count for less the closer the shape is.
    // A lower pitch is not discounted: a deeper voice than the one enrolled is another person, not a question.
    const shape = Number.isFinite(reference) ? Math.min(1, distance / reference) : 1
    const inflection = INFLECTION_WEIGHT + (1 - INFLECTION_WEIGHT) * Math.max(0, shape - SHAPE_MATCH_BELOW) / (1 - SHAPE_MATCH_BELOW)
    const pitchPoints = (Math.max(0, Math.abs(offset) - allowance - (offset > 0 ? louder : 0)) /
      (profile.provisional ? PROVISIONAL_PITCH_SEMITONES_PER_POINT : PITCH_SEMITONES_PER_POINT)) * (offset > 0 ? inflection : 1)
    const levelPoints = (Math.max(0, profile.levelDb - level - LEVEL_ALLOWANCE_DB) / LEVEL_DB_PER_POINT) * inflection
    const harmonicityPoints = Math.max(0, profile.harmonicity - harmonicity - HARMONICITY_ALLOWANCE) / HARMONICITY_PER_POINT
    this.cuePoints = pitchPoints + levelPoints + harmonicityPoints
    return this.cuePoints + spectralPoints
  }

  private adapt(profile: SpeakerProfile, features: FrameFeatures): void {
    if (++this.confidentHops % LEARN_EVERY_HOPS === 0) {
      const slot = profile.codebookSize < CODEBOOK_MAX ? profile.codebookSize++ : profile.nextLearned
      profile.codebook.set(normalize(profile, features.mfcc, this.normalized), slot * CEPSTRA)
      if (slot === profile.nextLearned) profile.nextLearned = slot + 1 < CODEBOOK_MAX ? slot + 1 : profile.enrolledSize
    }
    profile.semitones += (features.semitones - profile.semitones) * ADAPT_RATE
    profile.levelDb += (features.energyDb - profile.levelDb) * ADAPT_RATE
  }

  private enroll(features: FrameFeatures): void {
    const { enrollment } = this
    enrollment.semitones.push(features.semitones)
    enrollment.levels.push(features.energyDb)
    enrollment.harmonicity.push(features.harmonicity)
    enrollment.mfcc.push(Float64Array.from(features.mfcc))
    if (enrollment.mfcc.length < ENROLL_VOICED_HOPS) return
    this.profile = buildProfile(enrollment, false)
    enrollment.semitones = []
    enrollment.levels = []
    enrollment.harmonicity = []
    enrollment.mfcc = []
  }
}

/** Writes the cepstrum `mfcc` in the profile's units to `into`. */
function normalize(profile: Pick<SpeakerProfile, 'mfccMean' | 'mfccDeviation'>, mfcc: Float64Array, into: Float64Array): Float64Array {
  for (let k = 0; k < CEPSTRA; k++) into[k] = (mfcc[k] - profile.mfccMean[k]) / profile.mfccDeviation[k]
  return into
}

/** Root mean square distance from a normalized cepstrum to the nearest codebook entry, skipping `skip`'s entries. */
function nearestDistance(profile: Pick<SpeakerProfile, 'codebook' | 'codebookSize'>, frame: Float64Array, skip?: (entry: number) => boolean): number {
  let best = Infinity
  for (let entry = 0; entry < profile.codebookSize; entry++) {
    if (skip?.(entry)) continue
    let sum = 0
    const offset = entry * CEPSTRA
    for (let k = 0; k < CEPSTRA && sum < best; k++) {
      const d = frame[k] - profile.codebook[offset + k]
      sum += d * d
    }
    if (sum < best) best = sum
  }
  return Math.sqrt(best / CEPSTRA)
}

function buildProfile({ semitones, levels, harmonicity, mfcc }: Enrollment, provisional: boolean): SpeakerProfile {
  const count = mfcc.length
  const mfccMean = new Float64Array(CEPSTRA)
  const mfccDeviation = new Float64Array(CEPSTRA)
  for (const frame of mfcc) for (let k = 0; k < CEPSTRA; k++) mfccMean[k] += frame[k] / count
  for (const frame of mfcc) for (let k = 0; k < CEPSTRA; k++) mfccDeviation[k] += (frame[k] - mfccMean[k]) ** 2 / count
  for (let k = 0; k < CEPSTRA; k++) mfccDeviation[k] = Math.max(MIN_CEPSTRAL_DEVIATION, Math.sqrt(mfccDeviation[k]))
  const codebook = new Float64Array(CODEBOOK_MAX * CEPSTRA)
  mfcc.forEach((frame, index) => codebook.set(normalize({ mfccMean, mfccDeviation }, frame, new Float64Array(CEPSTRA)), index * CEPSTRA))

  // Median and median absolute deviation, so a frame whose pitch was read an octave off does not move them.
  const pitch = quantile(semitones, 0.5)
  const semitoneDeviation = Math.max(MIN_PITCH_DEVIATION, 1.4826 * quantile(semitones.map((value) => Math.abs(value - pitch)), 0.5))

  // How far the primary speaker's own frames stray from the rest of the enrollment, for each window size judged.
  const own = { codebook, codebookSize: count }
  const distances = mfcc.map((_, index) =>
    nearestDistance(own, codebook.subarray(index * CEPSTRA, (index + 1) * CEPSTRA), (entry) => Math.abs(entry - index) <= SAME_SYLLABLE_HOPS)
  )
  const spectralReference = new Float64Array(WINDOW_VOICED_HOPS + 1)
  for (let size = MIN_VOICED_TO_JUDGE; size <= WINDOW_VOICED_HOPS; size++) {
    const means: number[] = []
    for (let start = 0; start + size <= count; start++) {
      let sum = 0
      for (let i = start; i < start + size; i++) sum += distances[i]
      means.push(sum / size)
    }
    // A provisional profile has too few frames to say how far the voice strays, so voice shape does not count yet.
    spectralReference[size] = provisional ? Infinity : Math.max(MIN_SPECTRAL_REFERENCE, quantile(means, 0.5) * SPECTRAL_REFERENCE_MARGIN)
  }
  return {
    mfccMean,
    mfccDeviation,
    codebook,
    codebookSize: count,
    enrolledSize: count,
    nextLearned: count,
    semitones: pitch,
    semitoneDeviation,
    levelDb: quantile(levels, 0.5),
    harmonicity: quantile(harmonicity, 0.5),
    spectralReference,
    provisional
  }
}
