/**
 * Entry of the thread database workers (`threadDbWorker.js`). The write worker answers its requests in order on a
 * message port, counting the answers in a shared flag; the read worker answers requests by id. See `threadDbClient.ts`.
 */
import v8 from 'node:v8'
import { parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { THREAD_DB_WRITE_IDLE_CLOSE_MS, ThreadDbEngine } from './threadDbEngine'
import { claimRequest, runOp, toWireError, WORKER_ENDED, WORKER_STAT_ALIVE, WORKER_STAT_COMPLETED_ID, WORKER_STAT_HEAP_KB, WORKER_STAT_OPEN } from './threadDbClient'

const data = workerData as ({ role: 'write'; flag: Int32Array; port: MessagePort } | { role: 'read' | 'index' | 'maintenance' }) & { stats?: Int32Array }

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
  const engine = new ThreadDbEngine({
    idleCloseMs: THREAD_DB_WRITE_IDLE_CLOSE_MS,
    checkpointOnClose: false,
    onOpenCount,
    // Hand idle WAL truncation and vacuum to the maintenance worker so the write worker never stalls behind them.
    onIdleClose: (dir) => {
      try { parentPort!.postMessage({ maintenance: 'checkpoint', dir }) } catch { /* closing */ }
    }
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
  const engine = new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false, onOpenCount })
  process.on('exit', () => engine.closeEverything())
  parentPort!.on('message', (request: { id: number; op: string; args: unknown[] }) => {
    try {
      // A request `quiesce` fenced off before this worker took it up is skipped: its folder may be moving.
      if (stats && !claimRequest(stats, request.id)) {
        parentPort!.postMessage({ id: request.id, ok: true, value: { skipped: true } })
        return
      }
      const value = runOp(engine, request.op, request.args)
      parentPort!.postMessage({ id: request.id, ok: true, value })
    } catch (error) {
      parentPort!.postMessage({ id: request.id, ok: false, error: toWireError(error) })
    } finally {
      engine.closeAll()
      if (stats) {
        Atomics.store(stats, WORKER_STAT_COMPLETED_ID, request.id)
        Atomics.notify(stats, WORKER_STAT_COMPLETED_ID)
      }
      noteHeap()
    }
  })
}
