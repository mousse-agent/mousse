/**
 * Entry of the thread database workers (`threadDbWorker.js`). The write worker answers its requests in order on a
 * message port, counting the answers in a shared flag; the read worker answers requests by id. See `threadDbClient.ts`.
 */
import v8 from 'node:v8'
import { parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { THREAD_DB_WRITE_IDLE_CLOSE_MS, ThreadDbEngine, WRITE_WORKER_MAX_OPEN } from './threadDbEngine'
import { finishRequest, REQUEST_ABANDONED, runOp, takeRequest, toWireError, WORKER_ENDED, WORKER_STAT_ALIVE, WORKER_STAT_HEAP_KB, WORKER_STAT_OPEN } from './threadDbClient'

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
  // No checkpoint of its own as a database closes (only `quiesce` and `closeAll(true)` ask for one): the maintenance
  // worker checkpoints each database soon after its saves, so SQLite's checkpoint at the last close has (almost)
  // nothing left to copy here, behind other threads' saves.
  const engine = new ThreadDbEngine({
    idleCloseMs: data.idleCloseMs ?? THREAD_DB_WRITE_IDLE_CLOSE_MS,
    checkpointOnClose: false,
    onOpenCount,
    maxOpen: WRITE_WORKER_MAX_OPEN
  })
  parentPort!.on('message', (request: { id: number; op: string; args: unknown[] }) => {
    let reply: { id: number; ok: boolean; value?: unknown; error?: ReturnType<typeof toWireError> }
    try {
      reply = { id: request.id, ok: true, value: runOp(engine, request.op, request.args) }
    } catch (error) {
      reply = { id: request.id, ok: false, error: toWireError(error) }
    }
    // The answer first, then the doorbell: the daemon matches answers by id and only waits on the doorbell (`threadDbClient`).
    data.port.postMessage(reply)
    Atomics.add(data.flag, 0, 1)
    Atomics.notify(data.flag, 0)
    noteHeap()
  })
} else {
  // Reads and index work open a connection per thread request and close it after, so
  // these workers hold no thread database open between requests.
  // The maintenance worker only checkpoints databases that exist: it never creates one.
  const engine = new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false, onOpenCount, noCreate: data.role === 'maintenance' })
  process.on('exit', () => engine.closeEverything())
  parentPort!.on('message', (request: { id: number; op: string; args: unknown[]; state?: Int32Array }) => {
    // A cancellable request `quiesce` cancelled before this worker took it is skipped: its folder may be moving.
    const taken = request.state === undefined || takeRequest(request.state)
    try {
      if (!taken) {
        parentPort!.postMessage({ id: request.id, ok: true, value: { skipped: true } })
        return
      }
      // A checkpoint also stops if `quiesce` gave up waiting for it before it reached the database.
      const state = request.state
      const args = request.op === 'checkpoint' && state ? [request.args[0], request.args[1], () => Atomics.load(state, 0) === REQUEST_ABANDONED] : request.args
      const value = runOp(engine, request.op, args)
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
