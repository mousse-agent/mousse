import { findLocalSttModel, type LocalSttModel } from '../../shared/dictation'

/**
 * The loaded model, unless nobody wants the words any more by then: a model that began cannot be stopped. WebAssembly
 * blocks the worker while it runs, so a cancel sent during the piece before is still unread here; it is let in first.
 */
export async function loadedUnlessStopped<Loaded>(load: () => Promise<Loaded>, signal?: AbortSignal): Promise<Loaded> {
  const loaded = await load()
  await new Promise((resolve) => setTimeout(resolve, 0))
  signal?.throwIfAborted()
  return loaded
}

/**
 * The model a speech-to-text worker was asked to serve. Each worker handles one runtime, and the
 * page names the model in its `init` message, so a worker given a model of another runtime (or an
 * unknown id) fails loudly instead of loading the wrong files.
 */
export function resolveWorkerModel<Runtime extends LocalSttModel['runtime']>(
  modelId: string,
  runtimes: readonly Runtime[]
): Extract<LocalSttModel, { runtime: Runtime }> {
  const model = findLocalSttModel(modelId)
  if (!model) throw new Error(`Unknown local dictation model: ${modelId}`)
  if (!(runtimes as readonly string[]).includes(model.runtime)) {
    throw new Error(`${model.label} does not run in this speech engine`)
  }
  return model as Extract<LocalSttModel, { runtime: Runtime }>
}
