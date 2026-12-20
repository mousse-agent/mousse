import * as ort from 'onnxruntime-web'
import type { KittenTtsModel } from '../../shared/readAloud'
import { KITTEN_SAMPLE_RATE, createKittenSynthesizer } from './kittenTts'
import { runLocalTtsWorker } from './localTtsWorker'
import { splitSpeed, stretchSpeech } from './timeStretch'

/** KittenTTS: one ONNX graph on the bundled WebAssembly runtime; see `kittenTts.ts`. */
runLocalTtsWorker<KittenTtsModel>({
  accepts: (model): model is KittenTtsModel => model.runtime === 'kitten',
  load: async ({ model, readFile }) => {
    const [graph, config, voices] = await Promise.all([readFile(model.model), readFile(model.config), readFile(model.voicesFile)])
    const kitten = await createKittenSynthesizer(ort, { model: graph, config: new TextDecoder().decode(config), voices })
    return {
      // Like Kokoro, Kitten's own speed control drops short words above 1x: voice at <= 1x and stretch the rest.
      synthesize: async (text, voice, speed) => {
        const pace = splitSpeed(speed, 1)
        const samples = await kitten.synthesize(text, voice, pace.model)
        return { samples: stretchSpeech(samples, KITTEN_SAMPLE_RATE, pace.stretch), sampleRate: KITTEN_SAMPLE_RATE }
      }
    }
  }
})
