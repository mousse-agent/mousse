import type { Api, Model, Models, ThinkingLevel } from '@earendil-works/pi-ai'
import { harnessAppError } from '../../../../shared/harness/types'
import { providerTakesImage } from '../../../../shared/imageLimits'
import { parseListedModelId } from '../../../../shared/modelVariants'
import { customModelDefinition } from '../../catalog'
import { piThinkingLevel } from '../../pi/launch'
import { ONE_SHOT_TASK_TEXT, type OneShotSpec } from '../../driver'
import { assertAssistantResponseSucceeded, consumeAssistantStream, getCacheSessionId, getReasoningStreamOptions } from './stream'

/** What a pi one-shot reads of the profile's pi-ai models: the catalogue, credentials and transport. */
export type PiOneShotModels = Pick<Models, 'getModel' | 'getModels' | 'getAuth' | 'stream' | 'streamSimple'>

/**
 * The model APIs whose single requests run in Pi's worker (`pi:worker`, `workerOneShot.ts`), never in Mousse's process:
 * Bedrock's. pi-ai builds its AWS client with no `maxAttempts` and takes no per-call setting, so the AWS SDK would retry
 * below Mousse here; the worker's launch holds it to one attempt.
 */
export const PI_WORKER_APIS: ReadonlySet<string> = new Set(['bedrock-converse-stream'])

/**
 * The pi-ai model a single request on `spec.model` runs: the provider's catalogue model, or the user's custom model on
 * the transport of the provider's first listed model; and the effort the id names.
 */
export function piOneShotModel(models: Pick<PiOneShotModels, 'getModel' | 'getModels'>, providerId: string, spec: Pick<OneShotSpec, 'model' | 'customModel'>): { model: Model<Api>; effort: string | undefined } {
  // An id the provider lists exactly is that model (`phi3:medium` on Ollama), never a model at an effort.
  const { baseId, effort } = parseListedModelId(spec.model, (id) => models.getModel(providerId, id) !== undefined)
  const model = models.getModel(providerId, baseId) ?? customModel(models, providerId, spec)
  if (!model)
    throw harnessAppError({ code: 'model_unavailable', message: `${baseId} is not a model of this provider. Refresh models or choose another one.` })
  return { model, effort }
}

/** The API a model id runs on, from the cached catalogue only: a model the provider does not list runs on its first one's. */
export function piModelApi(models: Pick<PiOneShotModels, 'getModel' | 'getModels'>, providerId: string, modelId: string): string | undefined {
  const { baseId } = parseListedModelId(modelId, (id) => models.getModel(providerId, id) !== undefined)
  return (models.getModel(providerId, baseId) ?? models.getModels(providerId)[0])?.api
}

/**
 * One pi-ai request with no tools, in Mousse's process (a chat title): the provider's catalogue model
 * (or the user's custom model on the provider's transport), its credentials as `ProviderAuthService`
 * keeps and refreshes them, and the reply's text. Not a loop: one request, no retry.
 */
export async function runPiOneShot(models: PiOneShotModels, providerId: string, spec: OneShotSpec, signal: AbortSignal): Promise<{ text: string }> {
  const { model, effort } = piOneShotModel(models, providerId, spec)
  // Bedrock's AWS SDK would retry below Mousse in this process: its requests run in the worker.
  if (PI_WORKER_APIS.has(model.api))
    throw harnessAppError({ code: 'unsupported', reason: 'not_admitted', message: `Bedrock models ${ONE_SHOT_TASK_TEXT[spec.task ?? 'title']} in a worker of their own, never in Mousse's process.` })
  // Reading the credentials may refresh a sign-in over the network: the timeout and a stop bound it too.
  if (!(await untilAborted(() => models.getAuth(model), signal)))
    throw harnessAppError({ code: 'signed_out', message: 'This provider is not signed in. Sign in or choose another model.' })
  const images = Array.isArray(model.input) && model.input.includes('image')
    ? (spec.images ?? []).filter(providerTakesImage)
    : []
  const content = images.length
    ? [{ type: 'text' as const, text: spec.prompt }, ...images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))]
    : spec.prompt
  const context = {
    systemPrompt: spec.system,
    messages: [{ role: 'user' as const, content, timestamp: Date.now() }]
  }
  const reasoning = piThinkingLevel(spec.effort ?? effort) as ThinkingLevel
  // One request on the wire: no retry in the provider's SDK client, and Codex over plain HTTP (its WebSocket transport
  // sends again, or falls back to HTTP, after a failure before any output).
  const options = { ...getReasoningStreamOptions(model.api, reasoning, signal, getCacheSessionId(spec.sessionKey), providerId), maxRetries: 0, transport: 'sse' as const }
  spec.beforeSend?.()
  spec.onActivity()
  const stream = models.streamSimple(model, context, options as { reasoning: ThinkingLevel })
  // Each new part of the text as it streams: the events carry each block's text so far.
  const seen = new Map<number, number>()
  const onText = spec.onText
    ? (event: { phase: string; content: string; contentIndex: number }) => {
        if (event.phase !== 'delta') return
        const before = seen.get(event.contentIndex) ?? 0
        seen.set(event.contentIndex, event.content.length)
        if (event.content.length > before) spec.onText!(event.content.slice(before))
      }
    : undefined
  const message = await consumeAssistantStream(stream, onText ? { onText } : {}, { signal, onProgress: () => spec.onActivity() })
  assertAssistantResponseSucceeded(message)
  return { text: message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('') }
}

/**
 * `start()`, or an `AbortError` as soon as `signal` aborts. Nothing starts once `signal` has aborted,
 * and a started promise always has a handler, so a failure after the abort is never unhandled.
 */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    let promise: Promise<T>
    try {
      promise = start()
    } catch (error) {
      signal.removeEventListener('abort', onAbort)
      reject(error)
      return
    }
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** A custom model added to the provider runs with the transport of the provider's first listed model. */
function customModel(models: Pick<PiOneShotModels, 'getModels'>, providerId: string, spec: Pick<OneShotSpec, 'customModel'>): Model<Api> | undefined {
  const template = spec.customModel ? models.getModels(providerId)[0] : undefined
  return spec.customModel && template ? customModelDefinition(template, spec.customModel) : undefined
}
