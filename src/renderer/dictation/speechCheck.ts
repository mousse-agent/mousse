import { VAD_FRAME_SAMPLES, type VadWorkerEvent } from '../voice/vad'
import { detectSpeechRange } from './speechGate'

/** Says which parts of a 16 kHz recording hold speech, so an online model is not paid for silence or noise. */
export interface SpeechCheck {
  /** Adds sound as it is recorded, so the answer is ready when a piece ends. */
  push(samples: Float32Array): void
  /** Whether the recording holds speech between two of its samples. */
  hasSpeech(from: number, to: number): Promise<boolean>
  close(): void
}

/** When the voice-activity model cannot run, everything counts as speech. */
export function startSpeechCheck(): SpeechCheck {
  const worker = new Worker(new URL('../voice/vadWorker.ts', import.meta.url), { type: 'module' })
  const probabilities: number[] = []
  /** The answer from the time the model is gone. */
  let settled: boolean | undefined
  let start: () => void = () => undefined
  const ready = new Promise<void>((resolve) => { start = resolve })
  let waiting: Array<() => void> = []
  const wake = (): void => {
    const woken = waiting
    waiting = []
    for (const resume of woken) resume()
  }
  const fail = (message: string): void => {
    console.warn('[dictation] Speech detection is unavailable; every piece is transcribed.', message)
    settled ??= true
    wake()
  }
  worker.addEventListener('message', ({ data }: MessageEvent<VadWorkerEvent>) => {
    if (data.type === 'ready') start()
    else if (data.type === 'error') fail(data.message)
    else {
      probabilities.push(...data.values)
      wake()
    }
  })
  worker.addEventListener('error', ({ message }) => fail(message))
  return {
    push: (samples) => void ready.then(() => worker.postMessage(samples)),
    hasSpeech: async (from, to) => {
      const end = Math.floor(to / VAD_FRAME_SAMPLES)
      while (settled === undefined && probabilities.length < end) await new Promise<void>((resolve) => waiting.push(resolve))
      return settled ?? detectSpeechRange(probabilities.slice(Math.floor(from / VAD_FRAME_SAMPLES), end), VAD_FRAME_SAMPLES, to - from) !== null
    },
    close: () => {
      worker.terminate()
      settled = false
      wake()
    }
  }
}
