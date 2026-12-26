import type { CoherePromptStyle, LocalSttModel } from '../../shared/dictation'
import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import { speechModelThreads } from '../speechModels/threads'
import { setupLocalModelWorker } from '../speechModels/workerSupport'
import { askPageToHear, type NativeEngine } from './nativeListening'
import { createSileroSpeechGate, gatedTranscribe, type SpeechGate, type SpeechGateOutcome } from './speechGate'
import { resolveWorkerModel } from './workerModel'
import type { LocalSttWorkerEvent, LocalSttWorkerRequest } from './workerProtocol'

/** What a speech-to-text worker does with its model. */
export interface SttEngine {
  /** Loads the model, and may run it once so the first real transcription starts quickly. */
  warm: () => Promise<void>
  /** `vocabulary` is the user's terms; models that cannot use it, or `options`, ignore them. Rejects early on `signal` where the engine can stop. */
  transcribe: (
    samples: Float32Array,
    vocabulary: readonly DictationVocabularyTerm[],
    options: { language?: string | null; cohereStyle?: CoherePromptStyle; signal?: AbortSignal }
  ) => Promise<string>
}

/**
 * Message handling shared by the local speech-to-text workers. The page's `init` message names the
 * model; the host checks it belongs to this worker's runtime, points the ONNX runtime and file
 * requests at the downloaded copy, and asks the worker for its engine. Warm-ups and transcriptions
 * then run one at a time, and a failure of any step is answered on the request that needed it.
 */
export function serveSttWorker<Runtime extends LocalSttModel['runtime']>(
  runtimes: readonly Runtime[],
  start: (model: Extract<LocalSttModel, { runtime: Runtime }>, native: NativeEngine | null) => SttEngine,
  gate: SpeechGate | null = createSileroSpeechGate()
): void {
  const post = (event: LocalSttWorkerEvent): void => {
    ;(self as unknown as Worker).postMessage(event)
  }

  let engine: SttEngine | null = null
  let engineModel: LocalSttModel | null = null
  let handleFileResponse: ((message: { type: string }) => boolean) | null = null
  let startError: Error = new Error('The speech engine was not started with a model')
  let queue: Promise<void> = Promise.resolve()
  const page = askPageToHear(post)
  /** Transcriptions queued or running, by request id. */
  const stops = new Map<number, AbortController>()

  const init = (modelId: string, native: boolean): void => {
    try {
      const model = resolveWorkerModel(modelId, runtimes)
      // Also points onnxruntime-web, which transformers.js shares, at the bundled WebAssembly files,
      // with as many threads as the window allows (see `enableBlinkFeatures` in src/main/index.ts).
      const threads = speechModelThreads(navigator.hardwareConcurrency, typeof SharedArrayBuffer === 'function')
      handleFileResponse = setupLocalModelWorker({ repo: model.repo, files: model.files, post, threads }).handleMessage
      engine = start(model, native ? page : null)
      engineModel = model
    } catch (error) {
      startError = error instanceof Error ? error : new Error(String(error))
    }
  }

  const run = async (id: number, work: (engine: SttEngine) => Promise<{ text: string; gate?: SpeechGateOutcome }>): Promise<void> => {
    try {
      if (!engine) throw startError
      const { text, gate } = await work(engine)
      post({ type: 'result', id, text: text.trim(), ...(gate ? { gate } : {}) })
    } catch (error) {
      post({ type: 'error', id, message: error instanceof Error ? error.message : String(error) })
    }
  }

  self.addEventListener('message', (event: MessageEvent<LocalSttWorkerRequest>) => {
    const message = event.data
    if (message.type === 'init') init(message.modelId, message.native === true)
    else if (message.type === 'warm') {
      queue = queue.then(() =>
        run(message.id, async (ready) => {
          await ready.warm()
          return { text: '' }
        })
      )
    }
    else if (message.type === 'transcribe') {
      const { id, samples, vocabulary = [], language, cohereStyle } = message
      const stop = new AbortController()
      stops.set(id, stop)
      queue = queue
        .then(() =>
          run(id, (ready) => {
            stop.signal.throwIfAborted()
            return gatedTranscribe(ready, engineModel?.sampleRate === 16_000 ? gate : null, engineModel!, samples, vocabulary, { language, cohereStyle, signal: stop.signal })
          })
        )
        .finally(() => stops.delete(id))
    } else if (message.type === 'cancel') stops.get(message.id)?.abort()
    else if (!page.handleMessage(message)) handleFileResponse?.(message)
  })
}
