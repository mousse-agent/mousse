import { VAD_FRAME_SAMPLES, type VadWorkerEvent } from '../voice/vad'
import { detectSpeechRange } from './speechGate'

/** Says whether each piece of a 16 kHz recording holds speech, so an online model is not paid for silence or noise. */
export interface SpeechCheck {
  hasSpeech(samples: Float32Array): Promise<boolean>
  close(): void
}

/** Loads the voice-activity model at once, so the first piece does not wait for it. When it cannot run, every piece counts as speech. */
export function startSpeechCheck(): SpeechCheck {
  const worker = new Worker(new URL('../voice/vadWorker.ts', import.meta.url), { type: 'module' })
  const answers: Array<(speech: boolean) => void> = []
  /** The answer for every piece once the model is gone. */
  let settled: boolean | undefined
  let start: () => void = () => undefined
  const ready = new Promise<void>((resolve) => { start = resolve })
  const settle = (speech: boolean): void => {
    settled = speech
    start()
    for (const answer of answers.splice(0)) answer(speech)
  }
  const fail = (message: string): void => {
    console.warn('[dictation] Speech detection is unavailable; every piece is transcribed.', message)
    settle(true)
  }
  worker.addEventListener('message', ({ data }: MessageEvent<VadWorkerEvent>) => {
    if (data.type === 'ready') start()
    else if (data.type === 'error') fail(data.message)
    else answers.shift()?.(detectSpeechRange(data.values, VAD_FRAME_SAMPLES, data.values.length * VAD_FRAME_SAMPLES) !== null)
  })
  worker.addEventListener('error', ({ message }) => fail(message))
  return {
    hasSpeech: async (samples) => {
      await ready
      if (settled !== undefined) return settled
      return new Promise((resolve) => {
        answers.push(resolve)
        worker.postMessage(samples)
      })
    },
    close: () => {
      worker.terminate()
      settle(false)
    }
  }
}
