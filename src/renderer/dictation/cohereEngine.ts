import { coherePromptTokens, type CohereAsrSttModel } from '../../shared/dictation'
import {
  cohereFeatures,
  detokenizeCohere,
  parseCohereText,
  recognizeCohere,
  type CohereRecognizeOptions,
  type CohereRecognizer
} from './cohereRecognizer'
import type { NativeEngine } from './nativeListening'
import { loadedUnlessStopped } from './workerModel'

interface CohereEngineOptions {
  model: CohereAsrSttModel
  /** Loads the WebAssembly model. */
  load: () => Promise<CohereRecognizer>
  /** The native engine; null hears on WebAssembly only. */
  engine: NativeEngine | null
}

/**
 * Hears with the native engine when there is one, else on WebAssembly. Both get the same features and prompt and
 * their tokens become text the same way. When the native engine fails, the same speech is heard on WebAssembly and
 * the native engine is not asked again, so a broken one costs one retry and never the words. Speech that `signal`
 * stopped is heard by neither.
 */
export function createCohereEngine({ model, load, engine }: CohereEngineOptions): (samples: Float32Array, options?: CohereRecognizeOptions, signal?: AbortSignal) => Promise<string> {
  let native = engine
  let text: Promise<ReturnType<typeof parseCohereText>> | null = null
  return async (samples, options = {}, signal) => {
    signal?.throwIfAborted()
    if (native) {
      try {
        const { frontend, tokenizer } = await (text ??= native.files().then((files) => parseCohereText(model, files)))
        signal?.throwIfAborted()
        const { data, frames, valid } = cohereFeatures(samples, frontend)
        if (valid === 0) return ''
        const prompt = [...coherePromptTokens(model, options)]
        const { eosTokenId, maxTokens } = model
        const tokens = await native.hear({ features: data, bins: frontend.bins, frames, valid, prompt, eosTokenId, maxTokens }, signal)
        signal?.throwIfAborted()
        return detokenizeCohere(tokenizer, tokens)
      } catch (error) {
        // Nobody wants these words any more: nothing to hear again, and nothing wrong with the engine.
        signal?.throwIfAborted()
        native = null
        text = null
        console.warn('[dictation] The native speech engine failed; using WebAssembly from here.', error)
      }
    }
    return recognizeCohere(await loadedUnlessStopped(load, signal), samples, options)
  }
}
