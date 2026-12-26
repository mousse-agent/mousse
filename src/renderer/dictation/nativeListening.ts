import type { LocalSttModelId, NativeListenRequest, NativeListenerOpened } from '../../shared/dictation'
import { errorText } from '../lib/errorText'

/**
 * Hearing with the native speech engine (`src/main/dictation/NativeListeners.ts`). A worker cannot reach main, so it
 * asks its page, as for model files (`pageSupport.ts`). A request without speech asks for the model's files.
 */
export interface NativeHearRequest {
  type: 'native-request'
  reqId: number
  speech?: NativeListenRequest
}

/** The worker no longer wants the piece it asked for in `reqId`. */
export interface NativeStopRequest {
  type: 'native-stop'
  reqId: number
}

/** The two files of the model the worker needs itself. */
export type NativeModelFiles = Pick<NativeListenerOpened, 'frontend' | 'tokenizer'>

export interface NativeHearResponse {
  type: 'native-response'
  reqId: number
  answer?: number[] | NativeModelFiles
  error?: string
}

export interface NativeListening {
  /** Whether the model's files were deleted since. The engine then only serves recordings that had already begun. */
  modelDeleted: () => boolean
  end: () => void
}

/**
 * Page side: answers the worker's requests with one engine. It opens at once, not with the first words: from then on
 * the engine has the model, whatever happens to its files.
 */
export function serveNativeListening(worker: Worker, modelId: LocalSttModelId): NativeListening {
  const api = window.mousse.dictation
  const engine = api.nativeOpen(modelId)
  // The worker hears of a failure with its first request.
  engine.catch(() => undefined)
  let closed = false
  /** Why the engine is no longer used; a worker that stopped its piece just then may still ask for the next. */
  let failure: string | null = null
  /** The piece main has or is about to get; the worker sends the next only after its answer. */
  let hearing = 0
  let deleted = false
  const unsubscribe = api.onLocalModelStatus((status) => {
    if (status.modelId === modelId) deleted = status.state.status !== 'downloaded'
  })

  const letGo = (): void => {
    void engine.then(({ id }) => api.nativeClose(id)).catch(() => undefined)
  }
  worker.addEventListener('message', (event: MessageEvent<{ type: string }>) => {
    if (closed) return
    if (event.data.type === 'native-stop') {
      // After the piece it stops, which waits for the same engine.
      if ((event.data as NativeStopRequest).reqId === hearing) void engine.then(({ id }) => api.nativeCancel(id)).catch(() => undefined)
      return
    }
    if (event.data.type !== 'native-request') return
    const { reqId, speech } = event.data as NativeHearRequest
    if (failure !== null) return worker.postMessage({ type: 'native-response', reqId, error: failure } satisfies NativeHearResponse)
    hearing = reqId
    engine
      .then(async ({ id, frontend, tokenizer }): Promise<NativeHearResponse['answer']> => {
        if (!speech || closed) return { frontend, tokenizer }
        const result = await api.nativeListen(id, speech)
        if ('error' in result) throw new Error(result.error)
        // Told to stop is no failure: the engine stays.
        return 'cancelled' in result ? undefined : result.tokens
      })
      .then((answer) => {
        if (!closed) worker.postMessage({ type: 'native-response', reqId, ...(answer ? { answer } : { error: 'Stopped' }) } satisfies NativeHearResponse)
      })
      .catch((error: unknown) => {
        if (closed) return
        // The worker goes on without the engine, so nothing keeps its memory.
        failure = errorText(error)
        letGo()
        worker.postMessage({ type: 'native-response', reqId, error: failure } satisfies NativeHearResponse)
      })
  })
  return {
    modelDeleted: () => deleted,
    end: () => {
      unsubscribe()
      closed = true
      if (failure === null) letGo()
    }
  }
}

/** Worker side of the native engine; both reject when it cannot be used. */
export interface NativeEngine {
  files: () => Promise<NativeModelFiles>
  /** The tokens of one piece of speech; rejects soon after `signal` aborts. */
  hear: (speech: NativeListenRequest, signal?: AbortSignal) => Promise<number[]>
}

export function askPageToHear(post: (message: NativeHearRequest | NativeStopRequest) => void): NativeEngine & { handleMessage: (message: { type: string }) => boolean } {
  const pending = new Map<number, { resolve: (answer: never) => void; reject: (error: Error) => void }>()
  let nextRequest = 1
  const ask = <Answer>(speech?: NativeListenRequest, signal?: AbortSignal): Promise<Answer> =>
    new Promise<Answer>((resolve, reject) => {
      const reqId = nextRequest++
      pending.set(reqId, { resolve, reject })
      post({ type: 'native-request', reqId, speech })
      signal?.addEventListener('abort', () => { if (pending.has(reqId)) post({ type: 'native-stop', reqId }) }, { once: true })
    })
  return {
    files: () => ask<NativeModelFiles>(),
    hear: (speech, signal) => ask<number[]>(speech, signal),
    handleMessage: (message) => {
      if (message.type !== 'native-response') return false
      const { reqId, answer, error } = message as NativeHearResponse
      const request = pending.get(reqId)
      pending.delete(reqId)
      if (answer) request?.resolve(answer as never)
      else request?.reject(new Error(error ?? 'The native speech engine gave no answer'))
      return true
    }
  }
}
