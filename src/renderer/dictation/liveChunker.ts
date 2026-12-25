import { CUT_SEARCH_SECONDS, CUT_WINDOW_SECONDS, findQuietCut } from './audio'

/**
 * Cuts audio that arrives while the user speaks into pieces a local model transcribes on its own,
 * so stopping only waits for the last piece. A piece ends at a pause once it holds `minSeconds`;
 * without a pause it ends at `maxSeconds`, at its quietest moment. Pure, so it runs in tests.
 */
export interface LiveChunkOptions {
  sampleRate: number
  /** Audio a piece holds before a pause may end it; shorter pieces lose context the model uses. */
  minSeconds: number
  /** Silence this long counts as a pause. */
  pauseSeconds: number
  /** Longest piece, cut even without a pause. */
  maxSeconds: number
  /** Once a piece holds this much audio, a shorter pause (`longPauseSeconds`) may end it. */
  longAfterSeconds?: number
  /** Pause that ends a piece past `longAfterSeconds`, so long speech still breaks at a sentence. */
  longPauseSeconds?: number
}

/** The pieces meeting notes use (issue #513). */
export const LIVE_CHUNKS = { minSeconds: 3, pauseSeconds: 0.3, maxSeconds: 12 } as const

/**
 * The pieces dictation uses: anything under 10 s is transcribed in one pass; longer speech is cut
 * only at pauses of 400 ms, or 300 ms once a piece passes 18 s, and at 28 s without any pause.
 */
export const DICTATION_CHUNKS = {
  minSeconds: 10,
  pauseSeconds: 0.4,
  maxSeconds: 28,
  longAfterSeconds: 18,
  longPauseSeconds: 0.3
} as const

/**
 * Voice chat from a phone with Cohere Transcribe: a pause may end a piece after 5 s, so less is left to hear at the end of
 * the turn. On 119 phone recordings Cohere's words were as right as with 10 s; Parakeet's got slightly worse and it is
 * fast enough without.
 */
export const COHERE_VOICE_CHUNKS = { ...DICTATION_CHUNKS, minSeconds: 5 } as const

/** Loudness is measured over windows this long. */
export const FRAME_SECONDS = 0.02
/** A window quieter than this (RMS) is silence however quiet the speech is. */
export const SILENCE_FLOOR = 0.003
/** A window this much quieter than the loudest one of the piece (-20 dB) is silence. */
const SILENCE_RATIO = 0.1

export class LiveChunker {
  private buffer: Float32Array
  private length = 0
  /** Loudness (RMS) of each complete window of the buffer. */
  private frames: number[] = []
  private loudest = 0
  private readonly frameSamples: number
  private readonly minFrames: number
  private readonly pauseFrames: number
  private readonly maxSamples: number
  private readonly longAfterFrames: number
  private readonly longPauseFrames: number

  constructor(private readonly options: LiveChunkOptions) {
    this.frameSamples = Math.max(1, Math.round(FRAME_SECONDS * options.sampleRate))
    this.minFrames = Math.ceil(options.minSeconds / FRAME_SECONDS)
    this.pauseFrames = Math.max(1, Math.ceil(options.pauseSeconds / FRAME_SECONDS))
    this.maxSamples = Math.max(1, Math.floor(options.maxSeconds * options.sampleRate))
    this.longAfterFrames = options.longAfterSeconds === undefined ? Infinity : Math.ceil(options.longAfterSeconds / FRAME_SECONDS)
    this.longPauseFrames =
      options.longPauseSeconds === undefined ? this.pauseFrames : Math.max(1, Math.ceil(options.longPauseSeconds / FRAME_SECONDS))
    this.buffer = new Float32Array(this.maxSamples * 2)
  }

  /** Audio held that has not been handed out yet. */
  get pendingSamples(): number {
    return this.length
  }

  /** Where the last sound of the held audio ends; 0 while it holds nothing but silence. */
  get soundEnd(): number {
    if (this.loudest <= SILENCE_FLOOR) return 0
    const { silence } = this
    let frames = this.frames.length
    while (frames > 0 && this.frames[frames - 1] < silence) frames -= 1
    return frames * this.frameSamples
  }

  /** A copy of the held audio, which stays held. */
  peek(): Float32Array {
    return this.buffer.slice(0, this.length)
  }

  /** Adds audio; returns the pieces it completes, oldest first. */
  push(samples: Float32Array): Float32Array[] {
    const pieces: Float32Array[] = []
    let offset = 0
    while (offset < samples.length) {
      // Never hold more than one longest piece, so the buffer never grows.
      const room = this.maxSamples - this.length
      const take = Math.min(room, samples.length - offset)
      this.append(samples.subarray(offset, offset + take))
      offset += take
      for (let piece = this.nextPiece(); piece; piece = this.nextPiece()) pieces.push(piece)
    }
    return pieces
  }

  /** Hands out the requested prefix of pending audio, or everything when the recording ends. */
  finish(samples = this.length): Float32Array {
    return this.take(samples)
  }

  /** A window quieter than this is silence in the held audio. */
  private get silence(): number {
    return Math.max(SILENCE_FLOOR, this.loudest * SILENCE_RATIO)
  }

  private append(samples: Float32Array): void {
    this.buffer.set(samples, this.length)
    this.length += samples.length
    this.measureFrames()
  }

  private measureFrames(): void {
    for (let frame = this.frames.length; (frame + 1) * this.frameSamples <= this.length; frame += 1) {
      let energy = 0
      for (let index = frame * this.frameSamples; index < (frame + 1) * this.frameSamples; index += 1) {
        energy += this.buffer[index] * this.buffer[index]
      }
      const rms = Math.sqrt(energy / this.frameSamples)
      this.frames.push(rms)
      if (rms > this.loudest) this.loudest = rms
    }
  }

  private nextPiece(): Float32Array | null {
    const cut = this.pauseCut() ?? (this.length >= this.maxSamples ? this.forcedCut() : null)
    return cut === null ? null : this.take(cut)
  }

  private take(samples: number): Float32Array {
    const piece = this.buffer.slice(0, samples)
    this.buffer.copyWithin(0, samples, this.length)
    this.length -= samples
    this.frames = []
    this.loudest = 0
    this.measureFrames()
    return piece
  }

  /** The middle of the first pause that ends a piece of at least `minSeconds`, if there is one. */
  private pauseCut(): number | null {
    if (this.frames.length < this.minFrames) return null
    // A piece of nothing but silence is left to grow: there is no speech to send yet.
    if (this.loudest <= SILENCE_FLOOR) return null
    const { silence } = this
    let quiet = 0
    for (let frame = 0; frame < this.frames.length; frame += 1) {
      quiet = this.frames[frame] < silence ? quiet + 1 : 0
      // Past `longAfterSeconds` a shorter pause is enough.
      const pauseFrames = frame + 1 >= this.longAfterFrames ? Math.min(this.pauseFrames, this.longPauseFrames) : this.pauseFrames
      if (quiet < pauseFrames) continue
      const middle = frame + 1 - Math.ceil(pauseFrames / 2)
      if (middle >= this.minFrames) return middle * this.frameSamples
    }
    return null
  }

  /** The quietest moment in the last seconds of a piece that reached `maxSeconds`. */
  private forcedCut(): number {
    const search = Math.min(Math.floor(CUT_SEARCH_SECONDS * this.options.sampleRate), Math.floor(this.maxSamples / 2))
    const window = Math.max(1, Math.floor(CUT_WINDOW_SECONDS * this.options.sampleRate))
    return findQuietCut(this.buffer, this.maxSamples - search, this.maxSamples, window)
  }
}
