import { createLevelMeter, type AudioLevels } from '../speech/audioLevels'

export type ReadAloudStatus = 'idle' | 'loading' | 'playing' | 'paused'
export type ReadAloudEvent = 'start' | 'ready' | 'pause' | 'resume' | 'stop' | 'end' | 'fail'

const TRANSITIONS: Record<ReadAloudStatus, Partial<Record<ReadAloudEvent, ReadAloudStatus>>> = {
  idle: { start: 'loading' },
  loading: { start: 'loading', ready: 'playing', pause: 'paused', stop: 'idle', end: 'idle', fail: 'idle' },
  playing: { start: 'loading', pause: 'paused', stop: 'idle', end: 'idle', fail: 'idle' },
  paused: { start: 'loading', resume: 'playing', stop: 'idle', end: 'idle', fail: 'idle' }
}

/** Pure playback state transition: invalid transitions are no-ops, so impossible states cannot occur. */
export function transitionReadAloud(status: ReadAloudStatus, event: ReadAloudEvent): ReadAloudStatus {
  return TRANSITIONS[status][event] ?? status
}

/** Pause state shared by the read aloud store and the active playback session. */
export class PauseGate {
  private readonly listeners = new Set<(paused: boolean) => void>()
  private value = false

  get paused(): boolean {
    return this.value
  }

  set(paused: boolean): void {
    if (this.value === paused) return
    this.value = paused
    for (const listener of [...this.listeners]) listener(paused)
  }

  subscribe(listener: (paused: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  whenPlaying(signal: AbortSignal): Promise<void> {
    if (!this.value || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        unsubscribe()
        signal.removeEventListener('abort', done)
        resolve()
      }
      const unsubscribe = this.subscribe((paused) => {
        if (!paused) done()
      })
      signal.addEventListener('abort', done)
    })
  }
}

export interface SpeakOptions {
  signal: AbortSignal
  /** Called once when audio starts coming out of the speakers. */
  onPlaying: () => void
  /** Voice name for the model; the model's default when undefined. */
  voice: string | undefined
  /** Read for each piece of audio, so a change in Settings applies from the next piece. */
  speed: () => number
  pause: PauseGate
  /** Receives the loudness of the audio as it plays, for the sound wave. */
  onLevels: (levels: AudioLevels) => void
}

export interface StreamOutput {
  context: AudioContext
  node: AudioNode
  onStart: () => void
}

/** Samples quieter than this count as silence padding from local TTS models. */
const SILENCE_THRESHOLD = 0.005
const LEAD_SECONDS = 0.04
/** Kept after the last sound so a word's decay and the breath after it are not clipped. */
const TRAIL_SECONDS = 0.14
/** A cut tail fades out over this long, so it ends without a click. */
const FADE_OUT_SECONDS = 0.012
/** Small lead so Web Audio starts cleanly without clipping the first sample. */
const SCHEDULE_LEAD_SECONDS = 0.01

/**
 * Trims leading/trailing model silence padding while keeping short onset/decay cushions. A tail
 * that was cut fades out, in a copy, so the caller's samples are never changed.
 */
export function trimSilence(samples: Float32Array, sampleRate: number): Float32Array {
  let first = 0
  while (first < samples.length && Math.abs(samples[first]) < SILENCE_THRESHOLD) first += 1
  if (first === samples.length) return samples.subarray(0, 0)
  let last = samples.length - 1
  while (last > first && Math.abs(samples[last]) < SILENCE_THRESHOLD) last -= 1
  const start = Math.max(0, first - Math.round(LEAD_SECONDS * sampleRate))
  const end = Math.min(samples.length, last + 1 + Math.round(TRAIL_SECONDS * sampleRate))
  if (end === samples.length) return samples.subarray(start, end)
  const trimmed = samples.slice(start, end)
  const fade = Math.min(trimmed.length, Math.round(FADE_OUT_SECONDS * sampleRate))
  for (let i = 1; i <= fade; i += 1) {
    trimmed[trimmed.length - i] *= 0.5 - 0.5 * Math.cos((Math.PI * (i - 1)) / fade)
  }
  return trimmed
}

/**
 * Single Web Audio lookahead queue shared by batch and streaming local playback. Every clip is
 * scheduled on the AudioContext clock back-to-back with its exact pause hint, so there are zero
 * event-loop gaps between chunks and abort stops every scheduled node at once.
 */
export class AudioQueuePlayer {
  private readonly context: AudioContext
  private readonly destination: AudioNode
  private readonly sources = new Set<AudioBufferSourceNode>()
  private readonly unsubscribePause: () => void
  private nextStart = 0
  private started = false
  private closed = false

  constructor(private readonly options: SpeakOptions) {
    this.context = new AudioContext()
    void (options.pause.paused ? this.context.suspend() : this.context.resume()).catch(() => undefined)
    const meter = createLevelMeter(this.context)
    meter.analyser.connect(this.context.destination)
    this.destination = meter.analyser
    options.onLevels(meter.levels)
    this.unsubscribePause = options.pause.subscribe((paused) => {
      if (this.closed) return
      void (paused ? this.context.suspend() : this.context.resume()).catch(() => undefined)
    })
  }

  get activeCount(): number {
    return this.sources.size
  }

  enqueue(samples: Float32Array, sampleRate: number, pauseAfter: number, onDrain?: () => void): void {
    if (this.closed || this.options.signal.aborted || samples.length === 0) return
    const buffer = this.context.createBuffer(1, samples.length, sampleRate)
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.destination)
    const startAt = Math.max(this.nextStart, this.context.currentTime + SCHEDULE_LEAD_SECONDS)
    this.nextStart = startAt + buffer.duration + Math.max(0, pauseAfter)
    this.sources.add(source)
    source.onended = () => {
      this.sources.delete(source)
      onDrain?.()
    }
    source.start(startAt)
    if (!this.started) {
      this.started = true
      this.options.onPlaying()
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.unsubscribePause()
    for (const source of this.sources) {
      source.onended = null
      try {
        source.stop()
      } catch {
        /* already stopped */
      }
      source.disconnect?.()
    }
    this.sources.clear()
    void this.context.close().catch(() => undefined)
  }
}

type QueueClip = (play: (output: StreamOutput) => Promise<void>) => Promise<void>

/** Shared clip output for provider audio elements; aborts cleanly and tears down the context. */
export async function playClipStream(
  options: SpeakOptions,
  produce: (queueClip: QueueClip, signal: AbortSignal) => Promise<void>
): Promise<void> {
  const { pause, onLevels, onPlaying } = options
  const controller = new AbortController()
  const signal = AbortSignal.any([options.signal, controller.signal])
  if (signal.aborted) return

  let output: StreamOutput | undefined
  let started = false
  let playing = Promise.resolve()
  let playbackFailed!: (error: unknown) => void
  const failed = new Promise<never>((_, reject) => { playbackFailed = reject })
  let onAbort!: () => void
  const aborted = new Promise<void>((resolve) => { onAbort = resolve })
  signal.addEventListener('abort', onAbort, { once: true })

  const queueClip: QueueClip = async (play) => {
    await playing
    await pause.whenPlaying(signal)
    if (signal.aborted) return
    if (!output) {
      const context = new AudioContext()
      void context.resume().catch(() => undefined)
      const meter = createLevelMeter(context)
      meter.analyser.connect(context.destination)
      output = {
        context,
        node: meter.analyser,
        onStart: () => {
          if (started || signal.aborted) return
          started = true
          onPlaying()
        }
      }
      onLevels(meter.levels)
    }
    if (signal.aborted) return
    playing = play(output)
    void playing.catch(playbackFailed)
  }
  try {
    await Promise.race([produce(queueClip, signal).then(() => playing), failed, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
    controller.abort()
    if (output) void output.context.close().catch(() => undefined)
  }
}
