import * as ort from 'onnxruntime-web'
import { localModelFileUrl } from '../../shared/localModels'
import { createCohereEngine } from './cohereEngine'
import { loadCohereRecognizer, type CohereRecognizer } from './cohereRecognizer'
import { serveSttWorker } from './sttWorkerHost'

/** One second of a faint tone, quieter than any speech the model would transcribe. */
function warmUpAudio(sampleRate: number): Float32Array {
  return Float32Array.from({ length: sampleRate }, (_, index) => 0.001 * Math.sin(index * 0.3))
}

/** Serves the Cohere Transcribe model named in the page's `init` message. */
serveSttWorker(['cohere-asr'], (model, hearNatively) => {
  let recognizer: Promise<CohereRecognizer> | null = null

  const readModelFile = async (path: string): Promise<Uint8Array> => {
    const response = await fetch(localModelFileUrl(model, path))
    if (!response.ok) throw new Error(`${model.label} file ${path} is unavailable`)
    return new Uint8Array(await response.arrayBuffer())
  }

  /** Loads the model on the first request and keeps it for the life of the worker. */
  const load = (): Promise<CohereRecognizer> => {
    if (!recognizer) {
      const loading = loadCohereRecognizer(model, ort, readModelFile)
      loading.catch(() => {
        if (recognizer === loading) recognizer = null
      })
      recognizer = loading
    }
    return recognizer
  }

  const recognize = createCohereEngine({ model, readFile: readModelFile, load, hearNatively })

  return {
    // One pass after loading: the first run of each ONNX session allocates its buffers. On a faint
    // tone the decoder ends after the prompt, so the pass is short.
    warm: async () => {
      await recognize(warmUpAudio(model.sampleRate))
    },
    // The model takes no vocabulary; the language and style pick its prompt.
    transcribe: async (samples, _vocabulary, { language, cohereStyle }) =>
      recognize(samples, { language, style: cohereStyle })
  }
})
