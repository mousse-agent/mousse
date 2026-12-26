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
  let deleted = false
  const unsubscribe = api.onLocalModelStatus((status) => {
    if (status.modelId === modelId) deleted = status.state.status !== 'downloaded'
  })

  const close = (): void => {
    closed = true
    void engine.then(({ id }) => api.nativeClose(id)).catch(() => undefined)
  }
  worker.addEventListener('message', (event: MessageEvent<{ type: string }>) => {
    if (event.data.type !== 'native-request' || closed) return
    const { reqId, speech } = event.data as NativeHearRequest
    engine
      .then(async ({ id, frontend, tokenizer }): Promise<NativeHearResponse['answer']> => {
        if (!speech || closed) return { frontend, tokenizer }
        const result = await api.nativeListen(id, speech)
        if ('error' in result) throw new Error(result.error)
        return result.tokens
      })
      .then((answer) => {
        if (!closed) worker.postMessage({ type: 'native-response', reqId, answer } satisfies NativeHearResponse)
      })
      .catch((error: unknown) => {
        if (closed) return
        // The worker goes on without the engine, so nothing keeps its memory.
        close()
        worker.postMessage({ type: 'native-response', reqId, error: errorText(error) } satisfies NativeHearResponse)
      })
  })
  return {
    modelDeleted: () => deleted,
    end: () => {
      unsubscribe()
      if (!closed) close()
    }
  }
}

/** Worker side of the native engine; both reject when it cannot be used. */
export interface NativeEngine {
  files: () => Promise<NativeModelFiles>
  /** The tokens of one piece of speech. */
  hear: (speech: NativeListenRequest) => Promise<number[]>
}

export function askPageToHear(post: (message: NativeHearRequest) => void): NativeEngine & { handleMessage: (message: { type: string }) => boolean } {
  const pending = new Map<number, { resolve: (answer: never) => void; reject: (error: Error) => void }>()
  let nextRequest = 1
  const ask = <Answer>(speech?: NativeListenRequest): Promise<Answer> =>
    new Promise<Answer>((resolve, reject) => {
      const reqId = nextRequest++
      pending.set(reqId, { resolve, reject })
      post({ type: 'native-request', reqId, speech })
    })
  return {
    files: () => ask<NativeModelFiles>(),
    hear: (speech) => ask<number[]>(speech),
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
