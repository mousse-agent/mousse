import { createLevelMeter, type AudioLevels } from '../speech/audioLevels'

/** Pause state shared by the read aloud store and the engine that is playing. */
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

  /** Calls `listener` on every change; returns the unsubscribe function. */
  subscribe(listener: (paused: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Resolves when playback is not paused (at once if it is not), or when `signal` aborts. */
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

type QueueClip = (play: (output: StreamOutput) => Promise<void>) => Promise<void>

/**
 * One output for a reply. A producer can voice the next clip as soon as the current one
 * starts, and waits for its turn before handing over that clip.
 */
export async function playClipStream(
  options: SpeakOptions,
  produce: (queueClip: QueueClip, signal: AbortSignal) => Promise<void>,
  engineFailure?: Promise<never>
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
    const settled = [produce(queueClip, signal).then(() => playing), failed, aborted]
    if (engineFailure) settled.push(engineFailure)
    await Promise.race(settled)
  } finally {
    signal.removeEventListener('abort', onAbort)
    controller.abort()
    if (output) void output.context.close().catch(() => undefined)
  }
}
