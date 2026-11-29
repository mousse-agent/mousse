import * as ort from 'onnxruntime-web'
import ortMjsUrl from '@onnxruntime-web-dist/ort-wasm-simd-threaded.mjs?url'
import ortWasmUrl from '@onnxruntime-web-dist/ort-wasm-simd-threaded.wasm?url'
import modelUrl from './models/silero_vad.onnx?url'
// Keep the upstream notice alongside the model in the built assets.
import './models/SILERO-LICENSE.txt?url&no-inline'
import { createVoiceActivityModel, type VadWorkerEvent } from './vad'

const post = (event: VadWorkerEvent, transfer: Transferable[] = []): void => {
  ;(self as unknown as Worker).postMessage(event, transfer)
}

async function start(): Promise<void> {
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  ort.env.wasm.wasmPaths = { mjs: ortMjsUrl, wasm: ortWasmUrl }
  const response = await fetch(modelUrl)
  if (!response.ok) throw new Error(`Could not load the voice-activity model (HTTP ${response.status})`)
  const model = await createVoiceActivityModel(ort, new Uint8Array(await response.arrayBuffer()))
  let pending = Promise.resolve()
  let failed = false
  self.addEventListener('message', (event: MessageEvent<Float32Array>) => {
    pending = pending.then(async () => {
      if (failed) return
      const values = await model.push(event.data)
      if (values.length) post({ type: 'probabilities', values }, [values.buffer])
    }).catch((error) => {
      failed = true
      fail(error)
    })
  })
  post({ type: 'ready' })
}

function fail(error: unknown): void {
  post({ type: 'error', message: error instanceof Error ? error.message : String(error) })
}

void start().catch(fail)
