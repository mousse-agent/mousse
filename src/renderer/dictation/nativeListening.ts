import type { LocalSttModelId, NativeListenRequest } from '../../shared/dictation'
import { errorText } from '../lib/errorText'

/**
 * Hearing with the native speech engine (`src/main/dictation/NativeListeners.ts`). A worker cannot reach main, so it
 * asks its page, as for model files (`pageSupport.ts`). A request without speech only loads the model.
 */
export interface NativeHearRequest {
  type: 'native-request'
  reqId: number
  speech?: NativeListenRequest
}

export interface NativeHearResponse {
  type: 'native-response'
  reqId: number
  tokens?: number[]
  error?: string
}

/** Page side: answers the worker's requests with one engine, opened by the first. Returns what ends that engine. */
export function serveNativeListening(worker: Worker, modelId: LocalSttModelId): () => void {
  const api = window.mousse.dictation
  let engine: Promise<number> | null = null
  let closed = false

  const close = (): void => {
    closed = true
    void engine?.then((id) => api.nativeClose(id)).catch(() => undefined)
  }
  worker.addEventListener('message', (event: MessageEvent<{ type: string }>) => {
    if (event.data.type !== 'native-request' || closed) return
    const { reqId, speech } = event.data as NativeHearRequest
    engine ??= api.nativeOpen(modelId)
    engine
      .then((id) => (speech && !closed ? api.nativeListen(id, speech) : { tokens: [] }))
      .then((result) => {
        if (closed) return
        if ('error' in result) throw new Error(result.error)
        worker.postMessage({ type: 'native-response', reqId, tokens: result.tokens } satisfies NativeHearResponse)
      })
      .catch((error: unknown) => {
        if (closed) return
        // The worker goes on without the engine, so nothing keeps its memory.
        close()
        worker.postMessage({ type: 'native-response', reqId, error: errorText(error) } satisfies NativeHearResponse)
      })
  })
  return close
}

/** Worker side: tokens for one piece of speech from the native engine; rejects when it cannot hear it. */
export type HearNatively = (speech?: NativeListenRequest) => Promise<number[]>

export function askPageToHear(post: (message: NativeHearRequest) => void): { hear: HearNatively; handleMessage: (message: { type: string }) => boolean } {
  const pending = new Map<number, { resolve: (tokens: number[]) => void; reject: (error: Error) => void }>()
  let nextRequest = 1
  return {
    hear: (speech) =>
      new Promise((resolve, reject) => {
        const reqId = nextRequest++
        pending.set(reqId, { resolve, reject })
        post({ type: 'native-request', reqId, speech })
      }),
    handleMessage: (message) => {
      if (message.type !== 'native-response') return false
      const { reqId, tokens, error } = message as NativeHearResponse
      const request = pending.get(reqId)
      pending.delete(reqId)
      if (tokens) request?.resolve(tokens)
      else request?.reject(new Error(error ?? 'The native speech engine gave no answer'))
      return true
    }
  }
}
