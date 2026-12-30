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
/**
 * What tells voices apart, measured on 24 synthetic ones through the browser's noise suppression, in quiet, next to a fan and
 * in an echoing room. A voice is its average cepstra and its median pitch in semitones. Along each axis, which do not depend on
 * each other: how much people differ from one another, how much one person differs between turns and rooms, and how much more
 * they do in a turn of a single voiced frame (all as variances).
 */
const AXES: ReadonlyArray<{ weights: readonly number[]; people: number; turns: number; frames: number }> = [
  { weights: [-0.0475, 0.0379, 0.232, -0.0976, 0.239, 0.113, 0.617, 0.765, 0.399, 0.258, 0.266, 0.956, 0.908], people: 17.3, turns: 0.221, frames: 46.8 },
  { weights: [0.282, 0.54, 0.253, 0.377, 0.809, 1.38, 1.61, 1.33, -0.0116, 0.0035, 0.195, -0.42, 0.00445], people: 7.4, turns: 0.563, frames: 26.2 },
  { weights: [-0.285, -0.465, 0.67, 0.0478, 0.385, 1.07, -0.984, 0.222, 0.662, 0.926, 0.75, -0.299, 0.0792], people: 4.93, turns: 0.607, frames: 23.6 },
  { weights: [0.0199, 0.39, 0.00598, 0.201, 0.773, -0.925, -0.244, 0.15, 0.283, 2.7, 0.209, -0.106, -0.082], people: 4.12, turns: 0.371, frames: 37.7 },
  { weights: [0.077, -0.434, -0.126, 0.836, 0.496, 0.424, 0.262, -1.79, 0.429, 0.827, 0.496, -0.322, 0.223], people: 3.12, turns: 0.148, frames: 51.1 },
  { weights: [0.168, 0.027, -0.185, 0.476, -0.0333, 0.393, -0.062, -0.235, 0.0982, -0.711, -1.51, 2.67, -0.145], people: 2.43, turns: 0.284, frames: 42.9 },
  { weights: [0.365, 0.338, -0.12, 0.561, -0.295, 0.0824, -0.58, 0.32, 0.562, 0.881, -1.15, -1.23, 0.146], people: 1.71, turns: 0.398, frames: 36.1 },
  { weights: [0.255, 0.356, 0.453, 0.252, 0.845, -0.0107, -1.02, -0.624, -0.766, -1.05, 0.855, 0.328, 0.0502], people: 1.5, turns: 0.347, frames: 39.2 },
  { weights: [0.205, 0.0883, -0.202, 0.181, -0.731, 0.0117, 0.0451, 0.13, -0.0873, 0.645, 2.58, 1.15, 0.0988], people: 1.05, turns: 0.581, frames: 25.1 },
  { weights: [-0.0301, -0.58, -0.478, 0.479, 0.255, 0.0776, 0.339, 0.303, -1.85, 0.33, -0.254, 0.0277, 0.0396], people: 0.856, turns: 0.242, frames: 45.5 },
  { weights: [0.256, -0.542, -0.13, 0.336, 0.264, -0.342, -0.276, 0.778, 1.53, -0.00153, 0.584, -0.145, 0.00143], people: 0.839, turns: 0.434, frames: 34.0 },
  { weights: [-0.282, 0.081, -0.145, 0.52, -0.0477, -0.329, -0.117, 0.377, 0.463, -0.547, -0.0195, -0.0631, 0.0216], people: 0.407, turns: 0.553, frames: 26.8 },
  { weights: [-0.0704, -0.00777, -0.667, -0.162, 0.324, 0.154, -0.26, -0.0262, 0.124, 0.258, 0.271, -0.188, -0.0205], people: 0.251, turns: 0.237, frames: 45.8 }
]
/** A turn further apart (`apart`) than this from the first voice is somebody else's. Both limits are chosen so that the first person is heard in 95 turns of 100. */
const TURN_LIMIT = -1
/** Two people within one turn: no stretch of it (0.6 s of voice, looked at every 0.2 s) may be further than this. */
const STRETCH_LIMIT = 8
const STRETCH_FRAMES = 35
const STRETCH_HOP = 11
/** While a turn is still being said: this much of it (in voiced frames), this far from the first voice, is somebody else for sure. */
const OTHER_FRAMES = 25
const OTHER_LIMIT = 8
/** With this much voice (2 s), one that is still not the first person's is somebody else's: no doubt holds up a reply for longer. */
const UNSURE_FRAMES = 125

interface Frame {
  energyDb: number
  semitones: number
  mfcc: Float64Array
}

/** A voice: where its average is along each of `AXES`. */
interface Average {
  frames: number
  at: number[]
}

function averageOf(frames: Frame[]): Average {
  const voice = new Array<number>(CEPSTRA + 1).fill(0)
  for (const { mfcc } of frames) for (let k = 0; k < CEPSTRA; k++) voice[k]! += mfcc[k]! / frames.length
  voice[CEPSTRA] = frames.map(({ semitones }) => semitones).sort((a, b) => a - b)[frames.length >> 1]!
  return { frames: frames.length, at: AXES.map(({ weights }) => weights.reduce((sum, weight, k) => sum + weight * voice[k]!, 0)) }
}

/**
 * How much more likely two averages are of two people than of one (natural logarithm). Only the difference
 * between them counts: what a microphone does to every voice cancels out.
 */
function apart(a: Average, b: Average): number {
  return AXES.reduce((sum, { people, turns, frames }, axis) => {
    const one = 2 * turns + frames * (1 / a.frames + 1 / b.frames)
    const two = one + 2 * people
    return sum + ((a.at[axis]! - b.at[axis]!) ** 2 * (1 / one - 1 / two) + Math.log(one / two)) / 2
  }, 0)
}

export class FirstVoice {
  private readonly analyzer = new FrameAnalyzer()
  private readonly frame = new Float32Array(FRAME)
  private filled = 0
  private turn: Frame[] = []
  private known: Average | null = null
  private others = false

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
    this.others = false
    return sound
  }

  /** What tells whose the turn being said is, as far as it was heard. */
  sofar(): VoiceTurnSound {
    const loudest = this.turn.reduce((most, { energyDb }) => Math.max(most, energyDb), -Infinity)
    const voice = this.turn.filter(({ energyDb }) => energyDb > loudest - QUIET_BELOW_DB)
    if (!voice.length) return null
    const stretches: Average[] = []
    for (let from = 0; from + STRETCH_FRAMES <= voice.length; from += STRETCH_HOP) stretches.push(averageOf(voice.slice(from, from + STRETCH_FRAMES)))
    return { ...averageOf(voice), stretches }
  }

  /**
   * Whether the first person said it. Until somebody is known everyone is, also with too little voice to know them by (a
   * whisper); after that, a turn that is not clearly theirs is not, nor one that somebody else said a part of.
   */
  isFirst(sound: VoiceTurnSound): boolean {
    const { known } = this
    if (!known) return true
    if (!sound || sound.frames < MIN_FRAMES) return false
    return apart(known, sound) <= TURN_LIMIT && sound.stretches.every((stretch) => apart(known, stretch) <= STRETCH_LIMIT)
  }

  /**
   * Whether somebody else is saying the turn being said, asked again and again meanwhile. Not sure yet is no, for the first
   * seconds. Once yes, it stays yes until the voice is known for the first person's, so that a doubtful one does not go
   * back and forth.
   */
  othersTalk(): boolean {
    const { known } = this
    const sound = this.sofar()
    if (!known || !sound) return false
    if (this.isFirst(sound)) this.others = false
    else if (sound.frames >= UNSURE_FRAMES || (sound.frames >= OTHER_FRAMES && apart(known, sound) > OTHER_LIMIT)) this.others = true
    return this.others
  }

  /** The words of a turn were taken. The first one says whose voice it is, until voice chat ends. */
  took(sound: VoiceTurnSound): void {
    if (sound && sound.frames >= MIN_FRAMES) this.known ??= sound
  }
}

/** What a turn sounded like, as a whole and in each stretch of it; null when nothing in it was voiced. */
export type VoiceTurnSound = (Average & { stretches: Average[] }) | null
