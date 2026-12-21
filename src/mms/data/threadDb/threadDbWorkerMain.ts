/**
 * Entry of the thread database workers (`threadDbWorker.js`). The write worker answers its requests in order on a
 * message port, counting the answers in a shared flag; the read worker answers requests by id. See `threadDbClient.ts`.
 */
import v8 from 'node:v8'
import { parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { THREAD_DB_WRITE_IDLE_CLOSE_MS, ThreadDbEngine, WRITE_WORKER_MAX_OPEN } from './threadDbEngine'
import { finishRequest, isFence, runOp, takeRequest, toWireError, WORKER_ENDED, WORKER_STAT_ALIVE, WORKER_STAT_HEAP_KB, WORKER_STAT_OPEN } from './threadDbClient'

const data = workerData as ({ role: 'write'; flag: Int32Array; port: MessagePort; idleCloseMs?: number } | { role: 'read' | 'index' | 'maintenance' }) & { stats?: Int32Array }

/**
 * This worker's own stats, where the daemon reads them without asking (the memory monitor): its open connections,
 * its heap after each request, and that it is running. Writing them costs a few microseconds a request.
 */
const stats = data.stats
const onOpenCount = stats ? (count: number) => { Atomics.store(stats, WORKER_STAT_OPEN, count) } : undefined
const noteHeap = (): void => {
  if (stats) Atomics.store(stats, WORKER_STAT_HEAP_KB, Math.round(v8.getHeapStatistics().used_heap_size / 1024))
}
if (stats) {
  // The heap first: a worker read as running always has its heap to show.
  noteHeap()
  Atomics.store(stats, WORKER_STAT_ALIVE, 1)
  process.on('exit', () => {
    Atomics.store(stats, WORKER_STAT_ALIVE, WORKER_ENDED)
    Atomics.store(stats, WORKER_STAT_OPEN, 0)
  })
}

if (data.role === 'write') {
  /** Fences passed: `quiesce` and `closeAll` requests answered so far, counted as the daemon counts them when it sends them. */
  let fence = 0
  const engine = new ThreadDbEngine({
    idleCloseMs: data.idleCloseMs ?? THREAD_DB_WRITE_IDLE_CLOSE_MS,
    checkpointOnClose: false,
    onOpenCount,
    maxOpen: WRITE_WORKER_MAX_OPEN,
    // An idle database is checkpointed by the maintenance worker before this worker closes it (`closeIdle`), so the
    // checkpoint SQLite runs at the last close never copies the WAL here, behind other threads' saves. The notice
    // carries the connection's generation and how many fences (`quiesce`, `closeAll`) this worker had passed, so the
    // daemon drops one a later fence made stale.
    onIdle: (dir, generation) => {
      try { parentPort!.postMessage({ maintenance: 'checkpoint', dir, generation, fence }) } catch { /* closing */ }
    }
  })
  parentPort!.on('message', (request: { id: number; op: string; args: unknown[] }) => {
    let reply: { id: number; ok: boolean; value?: unknown; error?: ReturnType<typeof toWireError> }
    try {
      reply = { id: request.id, ok: true, value: runOp(engine, request.op, request.args) }
    } catch (error) {
      reply = { id: request.id, ok: false, error: toWireError(error) }
    }
    if (isFence(request.op)) fence += 1
    // The answer first, then the doorbell: the daemon matches answers by id and only waits on the doorbell (`threadDbClient`).
    data.port.postMessage(reply)
    Atomics.add(data.flag, 0, 1)
    Atomics.notify(data.flag, 0)
    noteHeap()
  })
} else {
  // Reads and index work open a connection per thread request and close it after, so
  // these workers hold no thread database open between requests.
  const engine = new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false, onOpenCount })
  process.on('exit', () => engine.closeEverything())
  parentPort!.on('message', (request: { id: number; op: string; args: unknown[]; state?: Int32Array }) => {
    // A cancellable request `quiesce` cancelled before this worker took it is skipped: its folder may be moving.
    const taken = request.state === undefined || takeRequest(request.state)
    try {
      if (!taken) {
        parentPort!.postMessage({ id: request.id, ok: true, value: { skipped: true } })
        return
      }
      const value = runOp(engine, request.op, request.args)
      parentPort!.postMessage({ id: request.id, ok: true, value })
    } catch (error) {
      parentPort!.postMessage({ id: request.id, ok: false, error: toWireError(error) })
    } finally {
      engine.closeAll()
      if (taken && request.state) finishRequest(request.state)
      noteHeap()
    }
  })
}
