/**
 * The daemon's side of the thread database workers.
 *
 * - The write worker runs saves and the small reads a save needs (`callSync`). Its caller waits for the reply
 *   synchronously (`Atomics.wait`), so a save keeps the contract it has always had: when it returns, the change is
 *   on disk, and a failure throws. A save writes only the rows that changed, so the wait does not grow with the
 *   thread. A save nothing waits on (a streaming thread's timed save) is sent with `writeInBackground` instead: the
 *   event loop runs on while the worker commits it, and the save is done once its handle settles. The worker runs
 *   requests in the order they were sent, so every later write or read takes the answers of the ones before it first.
 * - The read worker runs everything whose cost grows with a thread or the profile (`call`): loading a thread, pages,
 *   checks and exports. Nothing waits for it synchronously, and it never delays a save.
 * - Search index work has its own worker, started on first use, so it never delays a page.
 *
 * When the built worker script is not beside this bundle (tests running from source), both run in-process.
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads'
import { THREAD_DB_WRITE_IDLE_CLOSE_MS, ThreadDbEngine, ThreadDbError } from './threadDbEngine'
import { finishAllBackgroundSaves } from '../backgroundSaves'

export type ThreadDbOps = {
  [K in keyof ThreadDbEngine as ThreadDbEngine[K] extends (...args: never[]) => unknown ? K : never]: ThreadDbEngine[K]
}
type Op = keyof ThreadDbOps
type Args<K extends Op> = Parameters<ThreadDbOps[K]>
type Result<K extends Op> = ReturnType<ThreadDbOps[K]>

export interface WireError { name: string; message: string; code?: string }

export function toWireError(error: unknown): WireError {
  const value = error instanceof Error ? error : new Error(String(error))
  return { name: value.name, message: value.message, code: (value as { code?: string }).code }
}

function fromWireError(wire: WireError): Error {
  if (wire.name === 'ThreadDbError') return new ThreadDbError(wire.code as ThreadDbError['code'], wire.message)
  const error = new Error(wire.message)
  error.name = wire.name
  if (wire.code) (error as NodeJS.ErrnoException).code = wire.code
  return error
}

/** Runs one request on an engine; shared by the workers and the in-process mode. */
export function runOp(engine: ThreadDbEngine, op: string, args: unknown[]): unknown {
  const method = (engine as unknown as Record<string, unknown>)[op]
  if (typeof method !== 'function' || op === 'constructor') throw new Error(`Unknown thread database operation: ${op}`)
  return (method as (...a: unknown[]) => unknown).apply(engine, args)
}

/** Runs a read on an in-process engine, on a later turn of the loop, closing its connections after. */
function runInProcess(engine: ThreadDbEngine, op: string, args: unknown[]): Promise<never> {
  return new Promise((resolve, reject) => setImmediate(() => {
    try { resolve(runOp(engine, op, args) as never) } catch (error) { reject(error as Error) } finally { engine.closeAll() }
  }))
}

/** The built worker beside the bundle that runs this code (`out/cli/threadDbWorker.js`, `out/main/threadDbWorker.js`). */
export function threadDbWorkerScript(): string | undefined {
  if (process.env.MOUSSE_THREAD_DB_WORKER === 'inline') return undefined
  if (process.env.MOUSSE_THREAD_DB_WORKER) return process.env.MOUSSE_THREAD_DB_WORKER
  const here = dirname(typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url))
  for (const dir of [here, join(here, '..')]) {
    const script = join(dir, 'threadDbWorker.js')
    const unpacked = script.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    if (unpacked !== script && existsSync(unpacked)) return unpacked
    if (existsSync(script)) return script
  }
  return undefined
}

const SYNC_TIMEOUT_MS = 120_000

/**
 * The read, search index and import workers stop after this long without a request, and start again on the next one. Each
 * idle worker holds about 11 MB (its own V8 heap and the worker bundle), and reads often stop after the first page.
 */
export const IDLE_WORKER_STOP_MS = 2 * 60_000

/**
 * What one worker reports about itself for the memory monitor, in shared memory it writes and the daemon only reads:
 * its open SQLite connections, its heap in KB, and whether it is running. Each worker has its own: a worker that was
 * replaced or ended writes into memory nobody reads any more, and reading never sends it a request.
 */
export const WORKER_STAT_OPEN = 0
export const WORKER_STAT_HEAP_KB = 1
/** 0 while the worker starts, 1 once it runs, `WORKER_ENDED` once it stopped. */
export const WORKER_STAT_ALIVE = 2
/**
 * Requests that fence off idle notices: once the write worker answered one, a notice it sent before is stale. The write
 * worker counts the ones it answered and stamps each notice with that count; the daemon counts the ones it sent.
 */
export function isFence(op: string): boolean {
  return op === 'quiesce' || op === 'closeAll'
}

/** How many times an idle database is checkpointed again after a checkpoint a reader kept from finishing. */
export const IDLE_CHECKPOINT_RETRIES = 3

/** `WORKER_STAT_ALIVE` of a worker that stopped. */
export const WORKER_ENDED = -1

export function newWorkerStats(): Int32Array {
  return new Int32Array(new SharedArrayBuffer(3 * 4))
}

/**
 * A cancellable request's own state, shared with the worker that runs it: queued, then either taken by the worker (and
 * done once it answered) or skipped because `ThreadDbClient.quiesce` cancelled it first. Each side moves it on with one
 * compare-and-swap from queued, so exactly one of them wins, and cancelling one request touches no other.
 */
export const REQUEST_QUEUED = 0
export const REQUEST_TAKEN = 1
export const REQUEST_CANCELLED = 2
export const REQUEST_DONE = 3

export function newRequestState(): Int32Array {
  return new Int32Array(new SharedArrayBuffer(4))
}

/** The worker's side: takes the request unless it was cancelled first. */
export function takeRequest(state: Int32Array): boolean {
  return Atomics.compareExchange(state, 0, REQUEST_QUEUED, REQUEST_TAKEN) === REQUEST_QUEUED
}

/** The worker's side once a taken request is answered: wakes a `quiesce` waiting on it. */
export function finishRequest(state: Int32Array): void {
  Atomics.store(state, 0, REQUEST_DONE)
  Atomics.notify(state, 0)
}

interface CheckpointJob { generation: number; state: Int32Array; promise: Promise<CheckpointOutcome>; stats: Int32Array }

/**
 * What a maintenance checkpoint's answer means: `ran` only when SQLite was not kept from it (`busy` 0) and every WAL frame
 * is in the database (`checkpointed` equals `log`); anything else ran in part, or not at all.
 */
export function checkpointOutcome(result: { skipped?: boolean; busy?: number; log?: number; checkpointed?: number } | undefined): CheckpointOutcome {
  if (result?.skipped) return 'cancelled'
  return result?.busy === 0 && typeof result.log === 'number' && result.log === result.checkpointed ? 'ran' : 'partial'
}

/** How a queued maintenance checkpoint ended. */
export type CheckpointOutcome =
  /** The whole WAL is in the database. */
  | 'ran'
  /** It ran, but a reader kept part of the WAL from the database. */
  | 'partial'
  /** `quiesce` cancelled it, or a later request for the folder replaced it before it started. */
  | 'cancelled'
  /** No maintenance worker can run it now (it is backing off after crashes, or the client is closing). */
  | 'unavailable'
  /** It failed: the folder moved, or the worker stopped. */
  | 'failed'

/** A worker's stats once it stopped: nothing open, not running. */
function markEnded(stats: Int32Array): void {
  Atomics.store(stats, WORKER_STAT_ALIVE, WORKER_ENDED)
  Atomics.store(stats, WORKER_STAT_OPEN, 0)
}

/**
 * A read, index or import worker that stops unexpectedly is started again at once the first time. Each further stop
 * in a row waits longer before the next start: `firstMs`, then twice that each time, up to `maxMs`. A worker that
 * answers a request ends the run. Each start costs about 11 MB and the worker's start-up, and the search index is
 * updated on every save, so a worker that crashes at every start would otherwise be started over and over.
 */
export const WORKER_CRASH_BACKOFF = { firstMs: 1_000, maxMs: 5 * 60_000 }

/** The code of the error an index request gets while its worker backs off: it is skipped, not run. */
export const WORKER_BACKOFF_CODE = 'THREAD_DB_WORKER_BACKOFF'

type AsyncRole = 'read' | 'index' | 'maintenance'

/** Unexpected stops in a row of one worker role, and when it may start again. */
interface CrashRun { crashes: number; delayMs: number; until: number; fellBack?: boolean }

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void }

/**
 * A write sent with `writeInBackground`. `done` resolves once the worker answered (the write is on disk) or rejects
 * with its failure; `wait()` gets the same answer synchronously, for a caller that must have it now. Either way the
 * answer is taken off the worker's port once and kept.
 */
export interface BackgroundWrite<T> {
  readonly done: Promise<T>
  /** The answer once taken off the worker's port, else undefined. */
  settled(): { ok: true; value: T } | { ok: false; error: Error } | undefined
  /** Waits for the answer synchronously, as `callSync` does, and returns it (or throws its failure). */
  wait(): T
}

interface QueuedWrite {
  id: number
  op: string
  args: unknown[]
  answer?: { ok: true; value: unknown } | { ok: false; error: Error }
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

type WriterReply = { id: number; ok: boolean; value?: unknown; error?: WireError }

/** `Atomics.waitAsync`, typed by hand: the project's TypeScript library predates it; Node has had it since 16. */
const waitAsync = (Atomics as unknown as {
  waitAsync: (array: Int32Array, index: number, value: number, timeout: number) => { async: false; value: string } | { async: true; value: Promise<string> }
}).waitAsync

interface AsyncWorkerOptions {
  /** The worker reports when it has had no request for `ms`; `stop` is then called once. */
  idle?: { ms: number; stop: () => void }
  /** Called once when the worker thread ends; `crashed` unless it was ended by `retire` or `terminate`. */
  onExit?: (crashed: boolean) => void
  /** Called on each answer the worker sends: it is working. */
  onAnswer?: () => void
}

/** A worker answering requests by id. It keeps the process alive only while a request is in flight. */
class AsyncWorker {
  private readonly worker: Worker
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  /** What the worker reports about itself (`WORKER_STAT_*`); a new worker starts with its own, all zero. */
  readonly stats = newWorkerStats()
  private idleTimer?: ReturnType<typeof setTimeout>
  private readonly idle?: AsyncWorkerOptions['idle']
  /** Set once the thread has ended: a request then fails at once instead of waiting for an answer that never comes. */
  private exited?: Error
  /** Set when this side ends the worker (`retire`, `terminate`): its exit is not a crash. */
  private ending = false

  constructor(script: string, role: AsyncRole, options: AsyncWorkerOptions = {}) {
    this.idle = options.idle
    this.worker = new Worker(script, { workerData: { role, stats: this.stats }, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    this.worker.on('message', (message: { id: number; ok: boolean; value?: unknown; error?: WireError }) => {
      options.onAnswer?.()
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (!this.pending.size) {
        this.worker.unref()
        this.armIdle()
      }
      if (message.ok) entry.resolve(message.value)
      else entry.reject(fromWireError(message.error!))
    })
    const failAll = (error: Error): void => {
      for (const entry of this.pending.values()) entry.reject(error)
      this.pending.clear()
      this.worker.unref()
    }
    this.worker.on('error', failAll)
    this.worker.on('exit', (code) => {
      markEnded(this.stats)
      this.exited = new Error(`Thread database ${role} worker stopped (${code})`)
      this.clearIdle()
      failAll(this.exited)
      options.onExit?.(!this.ending)
    })
    // After the listeners: adding a message listener refs a worker again.
    this.worker.unref()
    // The reader starts before the first page request and may never receive one.
    if (role === 'read') this.armIdle()
  }

  call(op: string, args: unknown[]): Promise<unknown> {
    if (this.exited) return Promise.reject(this.exited)
    const id = this.nextId++
    this.clearIdle()
    return new Promise((resolve, reject) => {
      if (!this.pending.size) this.worker.ref()
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, op, args })
    })
  }

  /** Sends a request `quiesce` can cancel or wait for, with its own shared state (`newRequestState`). */
  callCancellable(op: string, args: unknown[]): { state: Int32Array; promise: Promise<unknown> } {
    const state = newRequestState()
    if (this.exited) return { state, promise: Promise.reject(this.exited) }
    const id = this.nextId++
    this.clearIdle()
    const promise = new Promise((resolve, reject) => {
      if (!this.pending.size) this.worker.ref()
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, op, args, state })
    })
    return { state, promise }
  }

  private armIdle(): void {
    if (!this.idle) return
    this.clearIdle()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (!this.pending.size) this.idle!.stop()
    }, this.idle.ms)
    this.idleTimer.unref?.()
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  /**
   * Closes what the worker holds open (the search index, any thread database), then ends it. The owner has already
   * stopped sending to it. Requests still in flight are answered first: the worker runs requests one at a time, in
   * the order they were sent.
   */
  async retire(): Promise<void> {
    this.clearIdle()
    if (this.exited) return
    this.ending = true
    try {
      await this.call('closeEverything', [])
    } catch {
      // Ending the worker closes its connections anyway; SQLite recovers an unclosed WAL at the next open.
    }
    this.clearIdle()
    if (!this.exited) await this.worker.terminate()
  }

  terminate(): Promise<number> {
    this.clearIdle()
    this.ending = true
    return this.worker.terminate()
  }
}

export class ThreadDbClient {
  private readonly inlineWrite?: ThreadDbEngine
  private readonly inlineRead?: ThreadDbEngine
  private writer?: Worker
  /** The current write worker's stats; a replaced writer keeps writing only into its own, which is dropped. */
  private writerStats?: Int32Array
  private reader?: AsyncWorker
  private indexer?: AsyncWorker
  private maintenance?: AsyncWorker
  /** The queued or running maintenance checkpoint of each folder, and the write worker's generation it was asked for. */
  /**
   * Every maintenance checkpoint of each folder not answered yet, queued or running, with the write worker's generation
   * it was asked for and the stats of the worker it went to. A newer request does not hide an older one still running.
   */
  private readonly pendingCheckpoints = new Map<string, Set<CheckpointJob>>()
  /** Fences (`isFence`) sent to the current write worker; the fence a bulk `closeAll` set; the one each `quiesce` set. */
  private sentFences = 0
  private bulkFence = 0
  private readonly folderFences = new Map<string, number>()
  /** Checkpoints a reader kept from finishing, by folder, since its idle connection was last closed. */
  private readonly idleRetries = new Map<string, number>()
  /** Set once the write worker had to checkpoint an idle database itself (logged once). */
  private checkpointedOnWriter = false
  private script?: string
  private syncPort?: MessagePort
  /**
   * The write worker's doorbell: it adds one after posting each answer on `syncPort`, and wakes whoever waits. Answers
   * are matched to requests by their id, never by this count: an answer can be taken off the port before the worker
   * counted it. A wait reads the doorbell first, then looks at the port, then waits only while the doorbell is unchanged,
   * so an answer posted in between is never slept through.
   */
  private syncFlag?: Int32Array
  /** Background writes sent and not yet answered, in the order they were sent (the worker's order). */
  private readonly backgroundWrites: QueuedWrite[] = []
  /** The flag an asynchronous wait for the write worker's answers is under way on; a replaced worker's does not count. */
  private pumpingOn?: Int32Array
  private closed = false
  private readonly idleWorkerStopMs: number
  /** Async workers that went idle and are closing; `close` waits for them. */
  private readonly retiring = new Set<Promise<void>>()
  private readonly crashBackoff: { firstMs: number; maxMs: number }
  /** Each worker role's current run of unexpected stops; none while its worker answers. */
  private readonly crashRuns = new Map<AsyncRole, CrashRun>()
  /** Unexpected stops of the read and index workers since the client started (the memory monitor's count). */
  private crashCount = 0
  /** Runs reads in-process while the read worker backs off; made on first use. */
  private fallbackRead?: ThreadDbEngine
  readonly mode: 'worker' | 'inline'

  constructor(options: { script?: string | null; syncTimeoutMs?: number; idleWorkerStopMs?: number; crashBackoff?: { firstMs: number; maxMs: number }; writeIdleCloseMs?: number } = {}) {
    this.syncTimeoutMs = options.syncTimeoutMs ?? SYNC_TIMEOUT_MS
    this.writeIdleCloseMs = options.writeIdleCloseMs
    this.idleWorkerStopMs = options.idleWorkerStopMs ?? IDLE_WORKER_STOP_MS
    this.crashBackoff = options.crashBackoff ?? WORKER_CRASH_BACKOFF
    const script = options.script === null ? undefined : options.script ?? threadDbWorkerScript()
    if (!script) {
      this.mode = 'inline'
      this.inlineWrite = new ThreadDbEngine({ idleCloseMs: THREAD_DB_WRITE_IDLE_CLOSE_MS })
      this.inlineRead = new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
      return
    }
    this.mode = 'worker'
    this.writerScript = script
    this.startWriter()
    this.script = script
    this.reader = this.startIdleWorker('read')
  }

  private writerScript?: string
  /** How long the write worker keeps an idle database open (`THREAD_DB_WRITE_IDLE_CLOSE_MS` unless a test sets it). */
  private readonly writeIdleCloseMs?: number
  private readonly syncTimeoutMs: number
  private nextSyncId = 1

  /** A write worker with its own reply port and flag. A worker that timed out is replaced by a new one. */
  private startWriter(): void {
    const flag = new Int32Array(new SharedArrayBuffer(4))
    const stats = newWorkerStats()
    const { port1, port2 } = new MessageChannel()
    this.writer = new Worker(this.writerScript!, {
      workerData: { role: 'write', flag, port: port2, stats, ...(this.writeIdleCloseMs !== undefined ? { idleCloseMs: this.writeIdleCloseMs } : {}) },
      transferList: [port2],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })
    // A new write worker counts its fences from zero.
    this.sentFences = 0
    this.bulkFence = 0
    this.folderFences.clear()
    const writer = this.writer
    writer.on('message', (message: { maintenance?: string; dir?: string; generation?: number; fence?: number }) => {
      if (this.writer !== writer || message?.maintenance !== 'checkpoint') return
      const { dir, generation, fence } = message
      if (typeof dir !== 'string' || typeof generation !== 'number' || typeof fence !== 'number') return
      // Sent before a `quiesce` of its folder or a `closeAll` the worker has answered since: the folder may be moving.
      if (fence < this.bulkFence || fence < (this.folderFences.get(dir) ?? 0)) return
      void this.checkpointIdle(dir, generation)
    })
    this.writer.once('exit', () => markEnded(stats))
    this.writerStats = stats
    // After the listeners: adding a message listener refs a worker again.
    this.writer.unref()
    // The port is only read synchronously; it must not keep the process alive.
    port1.unref()
    this.syncPort = port1
    this.syncFlag = flag
  }

  /**
   * Sends a write the caller does not wait on: the event loop runs on while the worker commits it. Its handle settles
   * with what `callSync` would have returned or thrown. Every later `callSync` or `wait()` first takes the answers of
   * the writes sent before it, so nothing reads or writes around a write still on its way.
   */
  writeInBackground<K extends Op>(op: K, ...args: Args<K>): BackgroundWrite<Result<K>> {
    let resolve!: (value: unknown) => void
    let reject!: (error: Error) => void
    const done = new Promise<Result<K>>((res, rej) => { resolve = res as (value: unknown) => void; reject = rej })
    // A failure `wait()` already threw needs no other handler.
    done.catch(() => undefined)
    const write: QueuedWrite = { id: this.nextSyncId++, op, args, resolve, reject }
    if (this.closed) this.answer(write, { ok: false, error: new Error('Thread database client is closed') })
    else if (this.inlineWrite) {
      this.backgroundWrites.push(write)
      // In-process mode runs it on a later turn of the loop, as a worker would answer it, unless something takes it first.
      setImmediate(() => this.runInlineWrites(write.id))
    } else {
      this.backgroundWrites.push(write)
      this.noteSent(op, args)
      this.writer!.postMessage({ id: write.id, op, args })
      this.pump()
    }
    return {
      done,
      settled: () => write.answer as ReturnType<BackgroundWrite<Result<K>>['settled']>,
      wait: () => {
        if (!write.answer) this.takeBackgroundAnswers(write.id)
        const answer = write.answer!
        if (!answer.ok) throw answer.error
        return answer.value as Result<K>
      }
    }
  }

  /** Whether background writes are still on their way. */
  get writesInBackground(): number {
    return this.backgroundWrites.length
  }

  private answer(write: QueuedWrite, answer: NonNullable<QueuedWrite['answer']>): void {
    if (write.answer) return
    write.answer = answer
    const at = this.backgroundWrites.indexOf(write)
    if (at >= 0) this.backgroundWrites.splice(at, 1)
    if (answer.ok) write.resolve(answer.value)
    else write.reject(answer.error)
  }

  /** In-process mode: runs the queued background writes up to `throughId` (all of them without one), in order. */
  private runInlineWrites(throughId = Infinity): void {
    while (this.backgroundWrites.length && this.backgroundWrites[0]!.id <= throughId) {
      const write = this.backgroundWrites[0]!
      try { this.answer(write, { ok: true, value: runOp(this.inlineWrite!, write.op, write.args) }) }
      catch (error) { this.answer(write, { ok: false, error: error as Error }) }
    }
  }

  /** Takes the write worker's answers synchronously until the background write `throughId` (or every one) is answered. */
  private takeBackgroundAnswers(throughId = Infinity): void {
    if (this.inlineWrite) return this.runInlineWrites(throughId)
    const deadline = Date.now() + this.syncTimeoutMs
    while (this.backgroundWrites.length && this.backgroundWrites[0]!.id <= throughId) {
      const reply = this.nextReply(deadline)
      if (!reply) return
      this.deliver(reply)
    }
  }

  /** Hands an answer to the background write it belongs to; an answer no write is waiting for is dropped. */
  private deliver(reply: WriterReply): void {
    const write = this.backgroundWrites.find((entry) => entry.id === reply.id)
    if (write) this.answer(write, reply.ok ? { ok: true, value: reply.value } : { ok: false, error: fromWireError(reply.error!) })
  }

  /**
   * The write worker's next answer, waited for synchronously until `deadline`. A worker that does not answer in time is
   * replaced with its port, so a late answer is never taken for a later request's; the background writes it had fail
   * (each either committed or not, and the next save finds out by the sequence), and this returns undefined.
   */
  private nextReply(deadline: number): WriterReply | undefined {
    for (;;) {
      const rung = Atomics.load(this.syncFlag!, 0)
      const message = receiveMessageOnPort(this.syncPort!)
      if (message) return message.message as WriterReply
      const remaining = deadline - Date.now()
      if (remaining <= 0 || Atomics.wait(this.syncFlag!, 0, rung, remaining) === 'timed-out') {
        this.replaceStuckWriter()
        return undefined
      }
    }
  }

  private replaceStuckWriter(): void {
    const stuck = this.writer!
    const lost = this.backgroundWrites.splice(0)
    this.startWriter()
    void stuck.terminate()
    for (const write of lost) this.answer(write, { ok: false, error: new Error(`Thread database ${write.op} did not finish in ${this.syncTimeoutMs / 1000} s`) })
  }

  /**
   * Waits for the write worker's answers without blocking the loop while background writes are on their way: one loop,
   * never a call of itself, that takes every answer on the port and waits on the doorbell only when there was none.
   */
  private pump(): void {
    if (this.inlineWrite || this.pumpingOn === this.syncFlag) return
    const flag = this.syncFlag!
    const port = this.syncPort!
    this.pumpingOn = flag
    void (async () => {
      try {
        // A replaced worker's flag ends the loop: its writes were already failed.
        while (!this.closed && flag === this.syncFlag && this.backgroundWrites.length) {
          const rung = Atomics.load(flag, 0)
          let answered = false
          let message
          while ((message = receiveMessageOnPort(port))) {
            answered = true
            this.deliver(message.message as WriterReply)
          }
          if (answered) continue
          const waiting = waitAsync(flag, 0, rung, this.syncTimeoutMs)
          const result = waiting.async ? await waiting.value : waiting.value
          if (result === 'timed-out' && !this.closed && flag === this.syncFlag && this.backgroundWrites.length) {
            this.replaceStuckWriter()
            return
          }
        }
      } finally {
        if (this.pumpingOn === flag) this.pumpingOn = undefined
      }
    })()
  }

  /** A save or a small read, finished when this returns. */
  callSync<K extends Op>(op: K, ...args: Args<K>): Result<K> {
    return this.callSyncNow(op, ...args)
  }

  private callSyncNow<K extends Op>(op: K, ...args: Args<K>): Result<K> {
    if (this.closed) throw new Error('Thread database client is closed')
    // The background writes sent before this are answered first, so nothing is read or written around them.
    this.takeBackgroundAnswers()
    if (this.inlineWrite) return runOp(this.inlineWrite, op, args) as Result<K>
    const id = this.nextSyncId++
    this.noteSent(op, args)
    this.writer!.postMessage({ id, op, args })
    const deadline = Date.now() + this.syncTimeoutMs
    for (;;) {
      // A worker that does not answer in time is replaced with its port, so a late answer is never taken for the next
      // request's. A save it was running either committed or not; the next save finds out by the sequence.
      const reply = this.nextReply(deadline)
      if (!reply) throw new Error(`Thread database ${op} did not finish in ${this.syncTimeoutMs / 1000} s`)
      if (reply.id === id) {
        if (!reply.ok) throw fromWireError(reply.error!)
        return reply.value as Result<K>
      }
      // Only a background write sent before this one can be answered first; anything else is dropped, never taken.
      this.deliver(reply)
    }
  }

  /**
   * Work that grows with a thread or the profile, off the event loop. While the read worker backs off after crashing
   * (`WORKER_CRASH_BACKOFF`), reads run in-process instead, as they do without workers: slower for the loop, but a
   * thread still opens.
   */
  call<K extends Op>(op: K, ...args: Args<K>): Promise<Result<K>> {
    if (this.closed) return Promise.reject(new Error('Thread database client is closed'))
    if (this.inlineRead) return runInProcess(this.inlineRead, op, args)
    if (!this.reader) {
      const run = this.backingOff('read')
      if (run) {
        if (!run.fellBack) {
          run.fellBack = true
          console.warn('thread database reads run in-process while the read worker backs off', { crashes: run.crashes, restartInMs: Math.max(0, run.until - Date.now()) })
        }
        this.fallbackRead ??= new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
        return runInProcess(this.fallbackRead, op, args)
      }
      this.reader = this.startIdleWorker('read')
    }
    return this.reader.call(op, args) as Promise<Result<K>>
  }

  /**
   * Search index work, in a worker of its own (started on first use): indexing a long thread can take seconds, and
   * must never hold up a page a person is waiting for. In-process mode runs it on the read engine. While the worker
   * backs off after crashing, a request fails at once with `WORKER_BACKOFF_CODE`: an update is caught up by the
   * index sweep, and a search reads the transcripts instead.
   */
  callIndex<K extends Op>(op: K, ...args: Args<K>): Promise<Result<K>> {
    if (this.closed) return Promise.reject(new Error('Thread database client is closed'))
    if (this.inlineRead) return this.call(op, ...args)
    if (!this.indexer) {
      const run = this.backingOff('index')
      if (run) {
        const error = new Error(`Thread database index worker is backing off after ${run.crashes} crashes`) as NodeJS.ErrnoException
        error.code = WORKER_BACKOFF_CODE
        return Promise.reject(error)
      }
      this.indexer = this.startIdleWorker('index')
    }
    return this.indexer.call(op, args) as Promise<Result<K>>
  }

  /** The role's run of crashes while it may not start a worker yet, else undefined. */
  private backingOff(role: AsyncRole): CrashRun | undefined {
    const run = this.crashRuns.get(role)
    return run && run.until > Date.now() ? run : undefined
  }

  /** A worker stopped unexpectedly: the next start of its role waits `WORKER_CRASH_BACKOFF`. */
  private noteCrash(role: AsyncRole): void {
    if (this.closed) return
    const previous = this.crashRuns.get(role)
    const crashes = (previous?.crashes ?? 0) + 1
    const { firstMs, maxMs } = this.crashBackoff
    const delayMs = crashes < 2 ? 0 : Math.min(maxMs, firstMs * 2 ** (crashes - 2))
    this.crashRuns.set(role, { crashes, delayMs, until: Date.now() + delayMs })
    this.crashCount += 1
    console.warn(`thread database ${role} worker stopped unexpectedly`, { crashes, restartInMs: delayMs })
  }

  /** The worker answered: a run of crashes is over. */
  private noteAnswer(role: AsyncRole): void {
    if (!this.crashRuns.has(role)) return
    this.crashRuns.delete(role)
    console.warn(`thread database ${role} worker recovered`)
  }

  /** Each role's current run of crashes and how long until it may start again (for tests and diagnostics). */
  workerCrashRuns(): Partial<Record<AsyncRole, { crashes: number; delayMs: number; restartInMs: number }>> {
    const out: Partial<Record<AsyncRole, { crashes: number; delayMs: number; restartInMs: number }>> = {}
    for (const [role, run] of this.crashRuns) out[role] = { crashes: run.crashes, delayMs: run.delayMs, restartInMs: Math.max(0, run.until - Date.now()) }
    return out
  }

  /** Counts a fence sent to the write worker, and what it fences off: one folder (`quiesce`) or every one (`closeAll`). */
  private noteSent(op: string, args: readonly unknown[]): void {
    if (!isFence(op)) return
    this.sentFences += 1
    if (op === 'closeAll') {
      this.bulkFence = this.sentFences
      this.folderFences.clear()
    } else if (typeof args[0] === 'string') this.folderFences.set(args[0], this.sentFences)
  }

  /**
   * An idle database the write worker reported at `generation`: checkpointed on the maintenance worker, then closed by
   * the write worker, which SQLite would otherwise make checkpoint the whole WAL as the last connection. The write worker
   * closes only if nothing used the connection since (the checkpoint then left nothing to copy). A checkpoint a reader
   * kept from finishing is tried again after another idle time, a few times; then the connection closes anyway. With no
   * maintenance worker to run it, the write worker closes and checkpoints itself. Either is logged once.
   */
  private async checkpointIdle(dir: string, generation: number): Promise<void> {
    const outcome = await this.scheduleCheckpoint(dir, generation)
    if (this.closed) return
    if (outcome === 'partial') {
      const tries = (this.idleRetries.get(dir) ?? 0) + 1
      if (tries <= IDLE_CHECKPOINT_RETRIES) {
        this.idleRetries.set(dir, tries)
        this.writeInBackground('rearmIdle', dir, generation)
        return
      }
      // Tried enough: the connection is not kept open for good. It closes, and SQLite checkpoints what it can as it does.
    }
    this.idleRetries.delete(dir)
    if (outcome === 'cancelled') return
    if (outcome !== 'ran' && !this.checkpointedOnWriter) {
      this.checkpointedOnWriter = true
      console.warn('thread database maintenance checkpoint did not run; the write worker checkpoints an idle database as it closes it', { outcome })
    }
    this.writeInBackground('closeIdle', dir, generation)
  }

  /**
   * Queues a passive WAL checkpoint and incremental vacuum of the folder's database on the maintenance worker, for the
   * write worker's `generation` of it. A request for an older generation not started yet is cancelled; one for the same
   * generation is shared.
   */
  scheduleCheckpoint(dir: string, generation = 0): Promise<CheckpointOutcome> {
    if (this.closed || this.inlineWrite) return Promise.resolve('unavailable')
    const jobs = this.pendingCheckpoints.get(dir)
    for (const job of jobs ?? []) {
      if (job.generation === generation) return job.promise
      // An older generation's checkpoint not started yet is not needed any more; one already running stays tracked.
      Atomics.compareExchange(job.state, 0, REQUEST_QUEUED, REQUEST_CANCELLED)
    }
    if (!this.maintenance) {
      if (this.backingOff('maintenance')) return Promise.resolve('unavailable')
      this.maintenance = this.startIdleWorker('maintenance')
    }
    const worker = this.maintenance
    const { state, promise } = worker.callCancellable('checkpoint', [dir])
    const job: CheckpointJob = {
      generation,
      state,
      stats: worker.stats,
      promise: promise.then(
        (value) => checkpointOutcome(value as Parameters<typeof checkpointOutcome>[0]),
        (): CheckpointOutcome => 'failed'
      ).finally(() => {
        const left = this.pendingCheckpoints.get(dir)
        left?.delete(job)
        if (left?.size === 0) this.pendingCheckpoints.delete(dir)
      })
    }
    this.pendingCheckpoints.set(dir, (jobs ?? new Set()).add(job))
    return job.promise
  }

  /**
   * An asynchronous worker that ends itself once idle. It is forgotten first, so a request that comes while it
   * closes starts a new worker instead of reaching this one.
   */
  private startIdleWorker(role: AsyncRole): AsyncWorker {
    const slot = role === 'read' ? 'reader' : role === 'index' ? 'indexer' : 'maintenance'
    const forget = (): boolean => {
      if (this[slot] !== worker) return false
      this[slot] = undefined
      return true
    }
    const worker: AsyncWorker = new AsyncWorker(this.script!, role, {
      idle: {
        ms: this.idleWorkerStopMs,
        stop: () => {
          if (!forget()) return
          const done: Promise<void> = worker.retire().catch(() => undefined).finally(() => this.retiring.delete(done))
          this.retiring.add(done)
        }
      },
      // A worker that died is forgotten, so the next request starts a new one (after its backoff).
      onExit: (crashed) => {
        forget()
        if (crashed) this.noteCrash(role)
      },
      onAnswer: () => this.noteAnswer(role)
    })
    return worker
  }

  /** Workers running now, by role, for tests and diagnostics. */
  workerRoles(): string[] {
    if (this.mode === 'inline') return []
    return [this.writer && 'write', this.reader && 'read', this.indexer && 'index', this.maintenance && 'maintenance'].filter((role): role is string => Boolean(role))
  }

  /** Closes the write worker's connection (checkpointing it) and drains any active maintenance checkpoint before its folder moves. */
  quiesce(dir: string): void {
    if (this.closed) return
    this.settleCheckpoint(dir)
    this.idleRetries.delete(dir)
    this.callSync('quiesce', dir)
    if (this.inlineRead) this.inlineRead.quiesce(dir)
  }

  /**
   * Cancels each of the folder's maintenance checkpoints the worker has not taken yet, and waits for each it has until it
   * is answered or its worker stopped (`quiesce`, `quiesceAll`).
   */
  private settleCheckpoint(dir: string): void {
    const jobs = this.pendingCheckpoints.get(dir)
    if (!jobs) return
    this.pendingCheckpoints.delete(dir)
    for (const job of jobs) {
      // Cancel each unless the worker took it already: one compare-and-swap decides. A worker still starting, busy with
      // another folder, or never started (it failed) has not taken it, and is not waited for.
      if (Atomics.compareExchange(job.state, 0, REQUEST_QUEUED, REQUEST_CANCELLED) !== REQUEST_TAKEN) continue
      // Running now: wait until it is answered, or its worker stopped.
      const deadline = Date.now() + this.syncTimeoutMs
      while (Atomics.load(job.state, 0) === REQUEST_TAKEN) {
        if (Atomics.load(job.stats, WORKER_STAT_ALIVE) === WORKER_ENDED) break
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        Atomics.wait(job.state, 0, REQUEST_TAKEN, Math.min(remaining, 100))
      }
    }
  }

  /**
   * `quiesce` for every thread database at once (before folders are moved or purged in bulk): cancels or waits for each
   * queued maintenance checkpoint, then closes the write worker's connections with a checkpoint.
   */
  quiesceAll(): void {
    if (this.closed) return
    for (const dir of [...this.pendingCheckpoints.keys()]) this.settleCheckpoint(dir)
    this.idleRetries.clear()
    // Through `callSync` in every mode: the writes already admitted are made first.
    this.callSync('closeAll', true)
    this.inlineRead?.closeAll()
  }

  /**
   * The memory monitor's counts: running worker threads, the SQLite connections they hold, and each one's heap in
   * bytes, read only from the stats each worker writes itself. It sends no request, so it never keeps a worker
   * alive, restarts one that ended, or waits on a busy one. A worker this client no longer holds is not counted.
   * `workerCrashes` counts the read and index workers that stopped unexpectedly since the client started.
   */
  async diagnostics(): Promise<{ workers: number; connections: number | null; workerHeaps: number[]; workerCrashes: number }> {
    if (this.closed) return { workers: 0, connections: 0, workerHeaps: [], workerCrashes: this.crashCount }
    if (this.inlineWrite) {
      return { workers: 0, connections: this.inlineWrite.openCount() + (this.inlineRead?.openCount() ?? 0), workerHeaps: [], workerCrashes: 0 }
    }
    const held = [this.writerStats, this.reader?.stats, this.indexer?.stats, this.maintenance?.stats]
    let workers = 0
    let connections = 0
    const workerHeaps: number[] = []
    for (const stats of held) {
      if (!stats || Atomics.load(stats, WORKER_STAT_ALIVE) !== 1) continue
      workers += 1
      connections += Atomics.load(stats, WORKER_STAT_OPEN)
      const heapKb = Atomics.load(stats, WORKER_STAT_HEAP_KB)
      if (heapKb > 0) workerHeaps.push(heapKb * 1024)
    }
    return { workers, connections: connections + (this.fallbackRead?.openCount() ?? 0), workerHeaps, workerCrashes: this.crashCount }
  }

  /** True when the client has workers to stop. */
  get usesWorkers(): boolean {
    return this.mode === 'worker'
  }

  /**
   * Closes the search index after the worker answers requests already sent to it.
   * Called when a profile closes. Otherwise the index worker keeps `thread-index.db` open until it has been idle for
   * `idleWorkerStopMs`, and on Windows an open file blocks moving or removing the profile's folder. The next index request starts a new worker.
   */
  async closeIndex(): Promise<void> {
    if (this.closed) return
    this.inlineRead?.closeEverything()
    const worker = this.indexer
    this.indexer = undefined
    const maint = this.maintenance
    this.maintenance = undefined
    await Promise.all([
      worker?.retire().catch(() => undefined),
      maint?.retire().catch(() => undefined),
      ...this.retiring
    ])
  }

  async close(): Promise<void> {
    if (this.closed) return
    // Background saves first: each takes its answer into memory and gives its thread's lock back.
    finishAllBackgroundSaves()
    try {
      if (this.inlineWrite) this.inlineWrite.closeAll(true)
      else this.callSync('closeAll', true)
    } catch {
      // Closing is best effort; SQLite recovers an unclosed WAL at the next open.
    }
    this.closed = true
    const maint = this.maintenance
    this.maintenance = undefined
    this.inlineRead?.closeEverything()
    this.fallbackRead?.closeEverything()
    await Promise.all([
      maint?.retire().catch(() => undefined),
      this.writer?.terminate(),
      this.reader?.terminate(),
      this.indexer?.terminate(),
      ...this.retiring
    ])
  }
}

let shared: ThreadDbClient | undefined

/** The process's thread database client, started on first use. */
export function sharedThreadDbClient(): ThreadDbClient {
  if (!shared) shared = new ThreadDbClient()
  return shared
}

/** The process's client when one was started; nothing is started by asking. */
export function existingThreadDbClient(): ThreadDbClient | undefined {
  return shared
}

export async function closeSharedThreadDbClient(): Promise<void> {
  const client = shared
  shared = undefined
  await client?.close()
}
