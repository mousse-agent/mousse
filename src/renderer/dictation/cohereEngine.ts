import { coherePromptTokens, type CohereAsrSttModel } from '../../shared/dictation'
import {
  cohereFeatures,
  detokenizeCohere,
  loadCohereText,
  recognizeCohere,
  type CohereRecognizeOptions,
  type CohereRecognizer
} from './cohereRecognizer'
import type { HearNatively } from './nativeListening'

interface CohereEngineOptions {
  model: CohereAsrSttModel
  readFile: (path: string) => Promise<Uint8Array>
  /** Loads the WebAssembly model. */
  load: () => Promise<CohereRecognizer>
  /** The native engine; null hears on WebAssembly only. */
  hearNatively: HearNatively | null
}

/**
 * Hears with the native engine when there is one, else on WebAssembly. Both get the same features and prompt and
 * their tokens become text the same way. When the native engine fails, the same speech is heard on WebAssembly and
 * the native engine is not asked again, so a broken one costs one retry and never the words.
 */
export function createCohereEngine({ model, readFile, load, hearNatively }: CohereEngineOptions): (samples: Float32Array, options?: CohereRecognizeOptions) => Promise<string> {
  let native = hearNatively
  let text: ReturnType<typeof loadCohereText> | null = null
  return async (samples, options = {}) => {
    if (native) {
      try {
        const { frontend, tokenizer } = await (text ??= loadCohereText(model, readFile))
        const { data, frames, valid } = cohereFeatures(samples, frontend)
        if (valid === 0) return ''
        const prompt = [...coherePromptTokens(model, options)]
        const { eosTokenId, maxTokens } = model
        const tokens = await native({ features: data, bins: frontend.bins, frames, valid, prompt, eosTokenId, maxTokens })
        return detokenizeCohere(tokenizer, tokens)
      } catch (error) {
        native = null
        text = null
        console.warn('[dictation] The native speech engine failed; using WebAssembly from here.', error)
      }
    }
    return recognizeCohere(await load(), samples, options)
  }
}
