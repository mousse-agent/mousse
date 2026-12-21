import { statSync } from 'node:fs'
import { Worker, type WorkerOptions } from 'node:worker_threads'
import { logWarn } from '../log/diag'

/** A WAL this big gets a checkpoint on the next tick. */
export const WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024
/** A WAL this big is logged once, with what keeps it from being checkpointed. Writes go on. */
export const WAL_LARGE_BYTES = 32 * 1024 * 1024
/** After a checkpoint empties the WAL, the next commit trims the file to this size (`PRAGMA journal_size_limit`). */
export const WAL_SIZE_LIMIT_BYTES = 2 * 1024 * 1024
/** Worker failures in a row after which the owner's connection checkpoints on its own (PASSIVE, never waiting). */
export const WAL_WORKER_FAILURES_BEFORE_FOREGROUND = 3
const DEFAULT_INTERVAL_MS = 15_000
const FAILURE_LOG_INTERVAL_MS = 60_000

/** What `PRAGMA wal_checkpoint` returned: `log` frames in the WAL, `checkpointed` of them copied, `busy` when it stopped early. */
export interface WalCheckpointResult {
  busy: number
  log: number
  checkpointed: number
}

export interface WalCheckpointStatus {
  walBytes: number
  /** Worker runs that failed to start, threw, or exited without a reply, ever and in a row. */
  workerFailures: number
  consecutiveWorkerFailures: number
  lastWorkerError?: string
  foregroundCheckpoints: number
  foregroundFailures: number
  last?: WalCheckpointResult & { at: number; where: 'worker' | 'foreground' }
}

export interface WalCheckpointerOptions {
  /** Module name in log lines (`run-db`, `net-db`). */
  label: string
  databasePath: string
  now: () => number
  /** 0 disables the timer; `tick()` still works. */
  intervalMs?: number
  /**
   * Runs `PRAGMA wal_checkpoint(PASSIVE)` on the owner's connection with `busy_timeout=0`, or returns `undefined` when it
   * cannot run now (closed, or inside a transaction). Throws what SQLite threw.
   */
  foregroundPassive: () => WalCheckpointResult | undefined
  /**
   * A checkpoint failed, in the worker or on the owner's connection. The owner records storage errors here (an IO error
   * asks for `quick_check`). A worker's SQLite error arrives as an `Error` with its `errcode`.
   */
  onCheckpointError?: (error: unknown) => void
  /** Starts the checkpoint worker; tests pass one that throws. */
  createWorker?: (source: string, options: WorkerOptions) => Worker
}

/**
 * Plain JS run in a one-shot worker. PASSIVE only: it never takes the write lock and never waits on readers, so a
 * main-thread writer is never held up by it (RESTART and TRUNCATE take the write lock and wait for readers).
 */
const PASSIVE_CHECKPOINT_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
let db
try {
  db = new DatabaseSync(workerData.path)
  db.exec('PRAGMA busy_timeout=1000')
  const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() || {}
  parentPort.postMessage({ ok: true, busy: Number(row.busy || 0), log: Number(row.log || 0), checkpointed: Number(row.checkpointed || 0) })
} catch (error) {
  parentPort.postMessage({ ok: false, error: String((error && error.message) || error), errcode: error && error.errcode })
} finally {
  try { db && db.close() } catch {}
}
`

/**
 * Keeps a WAL-mode database's WAL in check with `wal_autocheckpoint=0` on the owner's connection, so no commit on the
 * main thread stops to checkpoint. Each tick, a WAL past `WAL_CHECKPOINT_THRESHOLD_BYTES` gets a PASSIVE checkpoint in a
 * one-shot worker. When workers keep failing, the owner's connection runs the same PASSIVE checkpoint with
 * `busy_timeout=0`, so the WAL still gets copied back. Nothing here takes the write lock: a reader holding an old snapshot
 * lets the WAL grow, and past `WAL_LARGE_BYTES` that is logged once with what holds it, while writes go on.
 */
export class WalCheckpointer {
  private readonly walPath: string
  private timer?: ReturnType<typeof setInterval>
  private worker?: Worker
  private running?: Promise<void>
  private stopped = false
  private largeLogged = false
  private lastFailureLogAt = 0
  private readonly state: Omit<WalCheckpointStatus, 'walBytes'> = {
    workerFailures: 0,
    consecutiveWorkerFailures: 0,
    foregroundCheckpoints: 0,
    foregroundFailures: 0
  }

  constructor(private readonly options: WalCheckpointerOptions) {
    this.walPath = `${options.databasePath}-wal`
  }

  start(): void {
    const intervalMs = this.options.intervalMs ?? DEFAULT_INTERVAL_MS
    if (intervalMs <= 0 || this.timer || this.stopped) return
    this.timer = setInterval(() => void this.tick(), intervalMs)
    this.timer.unref?.()
  }

  status(): WalCheckpointStatus {
    return { walBytes: this.walBytes(), ...this.state, ...(this.state.last ? { last: { ...this.state.last } } : {}) }
  }

  /** One timer tick: checkpoints a WAL past the threshold. Resolves when that checkpoint is done. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.running) return this.running
    if (this.walBytes() < WAL_CHECKPOINT_THRESHOLD_BYTES) {
      this.largeLogged = false
      return Promise.resolve()
    }
    const run = this.checkpoint().finally(() => {
      if (this.running === run) this.running = undefined
    })
    this.running = run
    return run
  }

  /** Stops the timer and the worker. The owner closes its connection after this. */
  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    const worker = this.worker
    this.worker = undefined
    if (worker) void worker.terminate().catch(() => undefined)
  }

  private walBytes(): number {
    try {
      return statSync(this.walPath).size
    } catch {
      return 0
    }
  }

  private async checkpoint(): Promise<void> {
    const fromWorker = await this.runWorker()
    if (this.stopped) return
    if (fromWorker) {
      this.record(fromWorker, 'worker')
    } else if (this.state.consecutiveWorkerFailures >= WAL_WORKER_FAILURES_BEFORE_FOREGROUND) {
      this.runForeground()
    }
    this.logIfLarge()
  }

  private record(result: WalCheckpointResult, where: 'worker' | 'foreground'): void {
    this.state.last = { ...result, at: this.options.now(), where }
  }

  private runForeground(): void {
    try {
      const result = this.options.foregroundPassive()
      if (!result) return
      this.state.foregroundCheckpoints += 1
      this.record(result, 'foreground')
    } catch (error) {
      this.state.foregroundFailures += 1
      logWarn(this.options.label, 'Foreground WAL checkpoint failed', error, {
        foregroundFailures: this.state.foregroundFailures
      })
      this.reportError(error)
    }
  }

  private reportError(error: unknown): void {
    try {
      this.options.onCheckpointError?.(error)
    } catch {
      /* The owner's bookkeeping must not break the tick. */
    }
  }

  /** A WAL past `WAL_LARGE_BYTES` is logged once per crossing, with what keeps the checkpoint from catching up. */
  private logIfLarge(): void {
    const walBytes = this.walBytes()
    if (walBytes < WAL_LARGE_BYTES) {
      this.largeLogged = false
      return
    }
    if (this.largeLogged) return
    this.largeLogged = true
    const last = this.state.last
    const heldBy =
      this.state.consecutiveWorkerFailures > 0 && last?.where !== 'foreground'
        ? 'checkpoint worker failing'
        : last && last.checkpointed < last.log
          ? 'a reader holding an old snapshot'
          : 'writes outpacing checkpoints'
    logWarn(this.options.label, 'WAL is large; writes continue', undefined, {
      walBytes,
      heldBy,
      lastCheckpoint: last ? { where: last.where, log: last.log, checkpointed: last.checkpointed, busy: last.busy } : null,
      workerFailures: this.state.workerFailures,
      consecutiveWorkerFailures: this.state.consecutiveWorkerFailures,
      lastWorkerError: this.state.lastWorkerError ?? null
    })
  }

  private noteWorkerFailure(error: unknown): void {
    this.state.workerFailures += 1
    this.state.consecutiveWorkerFailures += 1
    this.state.lastWorkerError = error instanceof Error ? error.message : String(error)
    const now = this.options.now()
    if (this.state.consecutiveWorkerFailures > 1 && now - this.lastFailureLogAt < FAILURE_LOG_INTERVAL_MS) return
    this.lastFailureLogAt = now
    logWarn(this.options.label, 'WAL checkpoint worker failed', undefined, {
      error: this.state.lastWorkerError,
      workerFailures: this.state.workerFailures,
      consecutiveWorkerFailures: this.state.consecutiveWorkerFailures
    })
  }

  /** The worker's result, or `undefined` when it could not start, failed, or exited without a reply. Never throws. */
  private runWorker(): Promise<WalCheckpointResult | undefined> {
    return new Promise((resolveRun) => {
      let worker: Worker
      try {
        const create = this.options.createWorker ?? ((source, options) => new Worker(source, options))
        worker = create(PASSIVE_CHECKPOINT_WORKER_SOURCE, {
          eval: true,
          workerData: { path: this.options.databasePath },
          resourceLimits: { maxOldGenerationSizeMb: 32 }
        })
      } catch (error) {
        this.noteWorkerFailure(error)
        resolveRun(undefined)
        return
      }
      this.worker = worker
      let reply:
        | { ok?: boolean; busy?: number; log?: number; checkpointed?: number; error?: string; errcode?: number }
        | undefined
      let failure: unknown
      worker.on('message', (message) => {
        reply = message
        // SQLite failed inside the worker: recorded now, as the reply arrives, so an owner that closes before the
        // worker exits still has it. The owner sees the same error it would have seen on its own connection.
        if (reply && !reply.ok)
          this.reportError(Object.assign(new Error(reply.error ?? 'WAL checkpoint failed'), { errcode: reply.errcode }))
      })
      worker.once('error', (error) => {
        failure = error
      })
      worker.once('exit', () => {
        if (this.worker === worker) this.worker = undefined
        if (this.stopped) return resolveRun(undefined)
        if (reply?.ok) {
          this.state.consecutiveWorkerFailures = 0
          return resolveRun({ busy: reply.busy ?? 0, log: reply.log ?? 0, checkpointed: reply.checkpointed ?? 0 })
        }
        this.noteWorkerFailure(failure ?? reply?.error ?? 'exited without a reply')
        resolveRun(undefined)
      })
      worker.unref()
    })
  }
}
