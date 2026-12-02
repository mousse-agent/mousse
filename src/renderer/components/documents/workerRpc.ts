/**
 * Minimal typed request/response RPC over a dedicated Web Worker, with Transferable payloads
 * and AbortSignal cancellation so rapid scrolls or zooms drop stale paints cleanly.
 */

export class Transfer<T> {
  constructor(
    readonly value: T,
    readonly transfer: Transferable[]
  ) {}
}

type MethodMap = Record<string, (input: never, signal: AbortSignal) => unknown>

type RequestMessage =
  | { kind: 'call'; id: number; method: string; input: unknown }
  | { kind: 'cancel'; id: number }

type ResponseMessage =
  | { kind: 'ok'; id: number; value: unknown }
  | { kind: 'err'; id: number; message: string }

/** Worker-side handler loop. */
export function serveWorker<M extends MethodMap>(handlers: {
  [K in keyof M]: (
    input: Parameters<M[K]>[0],
    signal: AbortSignal
  ) =>
    | Awaited<ReturnType<M[K]>>
    | Transfer<Awaited<ReturnType<M[K]>>>
    | Promise<Awaited<ReturnType<M[K]>> | Transfer<Awaited<ReturnType<M[K]>>>>
}): void {
  const inflight = new Map<number, AbortController>()
  const post = (message: ResponseMessage, transfer?: Transferable[]) => {
    ;(self as unknown as Worker).postMessage(message, transfer ?? [])
  }
  self.addEventListener('message', (event: MessageEvent<RequestMessage>) => {
    const msg = event.data
    if (!msg) return
    if (msg.kind === 'cancel') {
      inflight.get(msg.id)?.abort()
      inflight.delete(msg.id)
      return
    }
    if (msg.kind !== 'call') return
    const controller = new AbortController()
    inflight.set(msg.id, controller)
    const handler = handlers[msg.method as keyof M]
    if (!handler) {
      inflight.delete(msg.id)
      post({ kind: 'err', id: msg.id, message: `Unknown worker method: ${msg.method}` })
      return
    }
    Promise.resolve()
      .then(() => handler(msg.input as Parameters<M[keyof M]>[0], controller.signal))
      .then((result) => {
        if (controller.signal.aborted) {
          if (result instanceof Transfer) {
            for (const item of result.transfer) {
              if (typeof ImageBitmap !== 'undefined' && item instanceof ImageBitmap) item.close()
            }
          }
          return
        }
        if (result instanceof Transfer) {
          post({ kind: 'ok', id: msg.id, value: result.value }, result.transfer)
        } else {
          post({ kind: 'ok', id: msg.id, value: result })
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        post({ kind: 'err', id: msg.id, message })
      })
      .finally(() => {
        inflight.delete(msg.id)
      })
  })
}

export interface WorkerClient<M extends MethodMap> {
  call<K extends keyof M & string>(
    method: K,
    input: Parameters<M[K]>[0],
    options?: { transfer?: Transferable[]; signal?: AbortSignal }
  ): Promise<Awaited<ReturnType<M[K]>>>
  dispose(): void
}

/** Recursively releases any transferred `ImageBitmap` values carried by a discarded worker reply. */
function closeBitmaps(value: unknown, seen = new Set<unknown>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap) {
    value.close()
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) closeBitmaps(item, seen)
    return
  }
  for (const prop of Object.values(value as Record<string, unknown>)) {
    closeBitmaps(prop, seen)
  }
}

/** Main-thread client for a dedicated worker. */
export function createWorkerClient<M extends MethodMap>(worker: Worker): WorkerClient<M> {
  let nextId = 1
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; cleanup?: () => void }>()

  const onMessage = (event: MessageEvent<ResponseMessage>) => {
    const msg = event.data
    if (!msg) return
    const entry = pending.get(msg.id)
    if (!entry) {
      if (msg.kind === 'ok') closeBitmaps(msg.value)
      return
    }
    pending.delete(msg.id)
    entry.cleanup?.()
    if (msg.kind === 'ok') entry.resolve(msg.value)
    else entry.reject(new Error(msg.message))
  }

  const onError = (event: ErrorEvent) => {
    const err = new Error(event.message || 'Document worker failed')
    for (const [id, entry] of pending) {
      pending.delete(id)
      entry.cleanup?.()
      entry.reject(err)
    }
  }

  worker.addEventListener('message', onMessage)
  worker.addEventListener('error', onError)

  return {
    call(method, input, options) {
      if (options?.signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'))
      }
      const id = nextId++
      return new Promise((resolve, reject) => {
        let cleanup: (() => void) | undefined
        if (options?.signal) {
          const onAbort = () => {
            pending.delete(id)
            worker.postMessage({ kind: 'cancel', id } satisfies RequestMessage)
            reject(new DOMException('Aborted', 'AbortError'))
          }
          options.signal.addEventListener('abort', onAbort, { once: true })
          cleanup = () => options.signal?.removeEventListener('abort', onAbort)
        }
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject, cleanup })
        worker.postMessage({ kind: 'call', id, method, input } satisfies RequestMessage, options?.transfer ?? [])
      })
    },
    dispose() {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      const err = new DOMException('Worker disposed', 'AbortError')
      for (const [id, entry] of pending) {
        pending.delete(id)
        entry.cleanup?.()
        entry.reject(err)
      }
      worker.terminate()
    }
  }
}
