import { VAD_FRAME_SAMPLES, VAD_SAMPLE_RATE, type VadWorkerEvent } from './vad'

const DEFAULT_END_OF_TURN_MS = 800
const START_PROBABILITY = 0.5
const END_PROBABILITY = 0.35

export interface TurnDetectorEvent {
  type: 'speech-started' | 'speech-ended'
  /** Position at the end of the frame that caused the event, in 16 kHz samples since start. */
  sample: number
}

/** Decides turns on the audio clock, independent of how PCM is batched or when the worker replies. */
export class TurnDetector {
  private readonly endOfTurnSamples: number
  private sample = 0
  private speaking = false
  private quietSamples = 0

  constructor(endOfTurnMs: number = DEFAULT_END_OF_TURN_MS) {
    const ms = Number.isFinite(endOfTurnMs) ? Math.min(1500, Math.max(500, endOfTurnMs)) : DEFAULT_END_OF_TURN_MS
    this.endOfTurnSamples = (ms * VAD_SAMPLE_RATE) / 1000
  }

  reset(): void {
    this.speaking = false
    this.quietSamples = 0
  }

  push(probability: number): TurnDetectorEvent | undefined {
    this.sample += VAD_FRAME_SAMPLES
    if (!this.speaking) {
      if (probability < START_PROBABILITY) return
      this.speaking = true
      return { type: 'speech-started', sample: this.sample }
    }

    // A lower threshold after speech starts keeps borderline frames from cutting a word short.
    this.quietSamples = probability < END_PROBABILITY ? this.quietSamples + VAD_FRAME_SAMPLES : 0
    if (this.quietSamples < this.endOfTurnSamples) return
    this.speaking = false
    this.quietSamples = 0
    return { type: 'speech-ended', sample: this.sample }
  }
}

export interface TurnDetectorOptions {
  endOfTurnMs?: number
  onEvent?: (event: TurnDetectorEvent) => void
  /** Called in capture order, including on frames that do not change the turn. */
  onFrame?: (probability: number, event: TurnDetectorEvent | undefined) => void
  onError: (error: Error) => void
  signal?: AbortSignal
}

export interface ListeningTurnDetector {
  /** Adds mono 16 kHz PCM in capture order. The caller keeps ownership of the samples. */
  push: (samples: Float32Array) => void
  /** Disregards pending frames and starts a fresh turn at the next frame boundary. */
  reset: () => void
  /** Ends listening and frees the worker and its model. */
  close: () => void
}

/** Starts a session-owned worker. Importing the module leaves the model unloaded. */
export async function startTurnDetector({
  endOfTurnMs,
  onEvent,
  onFrame,
  onError,
  signal
}: TurnDetectorOptions): Promise<ListeningTurnDetector> {
  signal?.throwIfAborted()
  const detector = new TurnDetector(endOfTurnMs)
  const worker = new Worker(new URL('./vadWorker.ts', import.meta.url), { type: 'module' })
  let closed = false
  let ready = false
  let submitted = 0
  let processed = 0
  let discardThrough = 0

  return new Promise((resolve, reject) => {
    const close = (): void => {
      if (closed) return
      closed = true
      worker.terminate()
      signal?.removeEventListener('abort', abort)
    }
    const abort = (): void => {
      close()
      if (!ready) reject(signal?.reason)
    }
    const fail = (error: Error): void => {
      if (closed) return
      close()
      if (ready) onError(error)
      else reject(error)
    }
    const push = (samples: Float32Array): void => {
      if (closed || !samples.length) return
      submitted += samples.length
      worker.postMessage(samples)
    }
    const reset = (): void => {
      discardThrough = Math.ceil(submitted / VAD_FRAME_SAMPLES) * VAD_FRAME_SAMPLES
      detector.reset()
    }

    worker.addEventListener('message', ({ data }: MessageEvent<VadWorkerEvent>) => {
      if (closed) return
      if (data.type === 'ready') {
        ready = true
        resolve({ push, reset, close })
      } else if (data.type === 'error') {
        fail(new Error(data.message))
      } else {
        for (const probability of data.values) {
          if (closed) break
          processed += VAD_FRAME_SAMPLES
          if (processed <= discardThrough) {
            detector.push(0)
            continue
          }
          const event = detector.push(probability)
          onFrame?.(probability, event)
          if (event) onEvent?.(event)
        }
      }
    })
    worker.addEventListener('error', (event) => fail(new Error(event.message || 'The voice-activity worker stopped')))
    signal?.addEventListener('abort', abort, { once: true })
  })
}
