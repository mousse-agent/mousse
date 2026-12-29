import tinyAsrWasmUrl from './tinyasr/tinyasr.wasm?url'
import { localModelFileUrl } from '../../shared/localModels'
import { serveSttWorker } from './sttWorkerHost'
import { loadTinyAsr, tinyAsrImports, type TinyAsrExports, type TinyAsrRecognizer } from './tinyasrRecognizer'

/** Serves the TinyASR model named in the page's `init` message. */
serveSttWorker(['tinyasr'], (model) => {
  let recognizer: Promise<TinyAsrRecognizer> | null = null

  const readModelFile = async (path: string): Promise<Uint8Array> => {
    const response = await fetch(localModelFileUrl(model, path))
    if (!response.ok) throw new Error(`${model.label} file ${path} is unavailable`)
    return new Uint8Array(await response.arrayBuffer())
  }

  /** Loads the library and the model on the first request and keeps them for the life of the worker. */
  const load = (): Promise<TinyAsrRecognizer> => {
    if (!recognizer) {
      const loading = (async () => {
        // The library is bundled with the app; only the model files come from the downloaded copy.
        const [{ instance }, asr, vad] = await Promise.all([
          fetch(tinyAsrWasmUrl).then(async (response) => {
            if (!response.ok) throw new Error(`Could not load the TinyASR library (HTTP ${response.status})`)
            return WebAssembly.instantiate(await response.arrayBuffer(), tinyAsrImports())
          }),
          readModelFile(model.recognizer),
          readModelFile(model.voiceActivity)
        ])
        return loadTinyAsr(instance.exports as unknown as TinyAsrExports, asr, vad)
      })()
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
    transcribe: async (samples, _vocabulary, options) => (await load()).transcribe(samples, options.language)
  }
})
