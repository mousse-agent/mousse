import { FrameAnalyzer } from './primarySpeaker'

/**
 * Says whether a whole turn of voice chat was spoken by the person who spoke first. The primary speaker gate has to decide
 * within a tenth of a second, which only tells very different voices apart; over a turn, the average shape of a voice
 * tells most people apart. What is not clearly the first person is not theirs.
 *
 * Kept in memory until voice chat ends, as averages only.
 */

const FRAME = 512
const HOP = 256
const CEPSTRA = 12
/** Frames quieter than the loudest of their turn by more than this are the room, not the voice. */
const QUIET_BELOW_DB = 25
/** Fewer voiced frames than this (0.13 s) say nothing about who spoke. */
const MIN_FRAMES = 8
/** How far one person's average strays from one sentence to another, for each cepstrum: measured on synthetic voices through the browser's noise suppression. */
const SPREAD = [1.1, 0.843, 0.546, 0.593, 0.53, 0.478, 0.383, 0.298, 0.226, 0.278, 0.217, 0.205]
/** Pitch differs by this many semitones within one person's speech; each one more counts `PITCH_WEIGHT` (squared). */
const PITCH_ALLOWANCE = 2
const PITCH_WEIGHT = 0.5
/**
 * How far a turn may be from the first voice: less the more voiced frames there are of it and of the first voice. Chosen so
 * that the first person is taken for somebody else in about one turn of twenty.
 */
const LIMIT = 0.3
const LIMIT_PER_FRAME = 289
const LIMIT_PER_KNOWN_FRAME = 80
/** However little was heard, a voice further away than this is another one. */
const LIMIT_MAX = 2.5

interface Average {
  frames: number
  mean: Float64Array
  semitones: number
}

export class FirstVoice {
  private readonly analyzer = new FrameAnalyzer()
  private readonly frame = new Float32Array(FRAME)
  private filled = 0
  private turn: Array<{ energyDb: number; semitones: number; mfcc: Float64Array }> = []
  private known: Average | null = null

  /** 16 kHz sound of the turn being said. */
  hear(samples: Float32Array): void {
    for (let offset = 0; offset < samples.length;) {
      const take = Math.min(FRAME - this.filled, samples.length - offset)
      this.frame.set(samples.subarray(offset, offset + take), this.filled)
      this.filled += take
      offset += take
      if (this.filled < FRAME) return
      const { voiced, energyDb, semitones, mfcc } = this.analyzer.analyze(this.frame)
      if (voiced) this.turn.push({ energyDb, semitones, mfcc: Float64Array.from(mfcc) })
      this.frame.copyWithin(0, HOP)
      this.filled = FRAME - HOP
    }
  }

  /** Forgets the turn being said, and gives what tells whose it was. */
  end(): VoiceTurnSound {
    const sound = this.sofar()
    this.turn = []
    this.filled = 0
    return sound
  }

  /** What tells whose the turn being said is, as far as it was heard. */
  sofar(): VoiceTurnSound {
    const loudest = this.turn.reduce((most, { energyDb }) => Math.max(most, energyDb), -Infinity)
    const voice = this.turn.filter(({ energyDb }) => energyDb > loudest - QUIET_BELOW_DB)
    if (!voice.length) return null
    const mean = new Float64Array(CEPSTRA)
    for (const { mfcc } of voice) for (let k = 0; k < CEPSTRA; k++) mean[k]! += mfcc[k]! / voice.length
    const pitches = voice.map(({ semitones }) => semitones).sort((a, b) => a - b)
    return { frames: voice.length, mean, semitones: pitches[pitches.length >> 1]! }
  }

  /**
   * Whether the first person said it. Until somebody is known everyone is, also with too little voice to know them by (a
   * whisper); after that, a turn that is not clearly theirs is not.
   */
  isFirst(sound: VoiceTurnSound): boolean {
    return !this.known || this.distance(sound) <= 1
  }

  /** The words of a turn were taken. The first one says whose voice it is, until voice chat ends. */
  took(sound: VoiceTurnSound): void {
    if (sound && sound.frames >= MIN_FRAMES) this.known ??= sound
  }

  /** How far a turn is from the known voice; 1 is as far as it may be. */
  private distance(sound: VoiceTurnSound): number {
    if (!this.known || !sound || sound.frames < MIN_FRAMES) return Infinity
    let squares = 0
    for (let k = 0; k < CEPSTRA; k++) squares += ((sound.mean[k]! - this.known.mean[k]!) / SPREAD[k]!) ** 2
    const pitch = Math.max(0, Math.abs(sound.semitones - this.known.semitones) - PITCH_ALLOWANCE)
    const limit = Math.min(LIMIT_MAX ** 2, LIMIT + LIMIT_PER_FRAME / sound.frames + LIMIT_PER_KNOWN_FRAME / this.known.frames)
    return Math.sqrt((squares / CEPSTRA + PITCH_WEIGHT * pitch ** 2) / limit)
  }
}

/** What a turn sounded like; null when nothing in it was voiced. */
export type VoiceTurnSound = Average | null
