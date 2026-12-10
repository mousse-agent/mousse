import * as ort from 'onnxruntime-web'
import type { PhononTtsModel } from '../../shared/readAloud'
import { runLocalTtsWorker } from './localTtsWorker'
import { createPhononSynthesizer } from './phononTts'
import { spokenEnglish } from './spokenEnglish'
import { stretchSpeech } from './timeStretch'

/**
 * Phonon: two fp32 ONNX graphs on the bundled WebAssembly runtime; see `phononTts.ts`. The model
 * has no speed control, so the finished audio is sped up or slowed down, and numbers, currency and
 * symbols are written out in English first, as Phonon's own runtimes do.
 */
runLocalTtsWorker<PhononTtsModel>({
  accepts: (model): model is PhononTtsModel => model.runtime === 'phonon',
  load: async ({ model, readFile }) => {
    const text = async (path: string): Promise<string> => new TextDecoder().decode(await readFile(path))
    const paths = { flowLm: model.flowLm, mimiDecoder: model.mimiDecoder }
    const phonon = await createPhononSynthesizer(ort, {
      config: await text(model.config),
      tokenizer: await text(model.tokenizer),
      readGraph: (graph) => readFile(paths[graph]),
      readVoice: async (voice) => {
        const bytes = await readFile(`${model.voicesDir}/${voice}.bin`)
        return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
      }
    })
    return {
      synthesize: async (segment, voice, speed, cut) => {
        const audio = await phonon.synthesize(spokenEnglish(segment), voice, cut)
        return { samples: stretchSpeech(audio, phonon.sampleRate, speed), sampleRate: phonon.sampleRate }
      }
    }
  }
})
