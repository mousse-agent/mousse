import { pipeline } from '@huggingface/transformers'
import { serveSttWorker } from './sttWorkerHost'
import { loadedUnlessStopped } from './workerModel'

type Recognizer = (
  audio: Float32Array,
  options?: { max_new_tokens?: number }
) => Promise<{ text: string } | Array<{ text: string }>>

/** Serves the Moonshine model named in the page's `init` message. */
serveSttWorker(['moonshine'], (model) => {
  let recognizer: Promise<Recognizer> | null = null

  /** Loads the model on the first request and keeps it for the life of the worker. */
  const load = (): Promise<Recognizer> => {
    if (!recognizer) {
      const loading = pipeline('automatic-speech-recognition', model.repo, {
        dtype: model.dtype,
        device: 'wasm'
      }) as unknown as Promise<Recognizer>
      loading.catch(() => {
        if (recognizer === loading) recognizer = null
      })
      recognizer = loading
    }
    return recognizer
  }

  return {
    warm: async () => {
      await load()
    },
    transcribe: async (samples, _vocabulary, { signal }) => {
      // transformers.js sets max_new_tokens to floor(seconds) * 6, which is 0 under 1 s and cuts off short phrases.
      const max_new_tokens = Math.max(6, Math.floor(samples.length / model.sampleRate) * 6)
      const output = await (await loadedUnlessStopped(load, signal))(samples, { max_new_tokens })
      return Array.isArray(output) ? output.map((part) => part.text).join(' ') : output.text
    }
  }
})
