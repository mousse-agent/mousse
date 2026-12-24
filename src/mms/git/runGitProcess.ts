import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, rmSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { GIT_END_WAIT_MS, StoppedGitTree } from './stoppedGitTree'
import { timeGitChild, timeGitRun } from '../diagnostics/turnBoundary'
import { gitEnvFor, gitFile } from './gitExecutable'
import { activeCheckoutSlot } from '../worktree/checkoutSlotProcess'
import { cancelQueuedGit, gitChildSpawned, gitChildStartedAt, spawnGit, stopWindowsGit } from './gitSpawn'
export { gitStopProbe, StoppedGitTree } from './stoppedGitTree'

/** What a Git process left: as `spawnSync` reports it. */
export interface GitProcess {
  status: number | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
  /** `stdout` as the bytes Git wrote, for output that is not text (`cat-file --batch`). */
  stdoutBytes: Buffer
}

/** The output limit `spawnSync` and `execFileSync` use when none is given. */
const DEFAULT_MAX_BUFFER = 1024 * 1024

/** Processes a stopped command left, and the watch that settles once they are gone. */
export interface GitSurvivors {
  pids(): number[]
  gone: Promise<void>
}
interface GitCancellation {
  signal: AbortSignal
  /** One per stopped command whose processes were not all gone in time. */
  survivors: GitSurvivors[]
}
const cancellation = new AsyncLocalStorage<GitCancellation>()

/**
 * Work whose Git commands (run through {@link runGitProcess}) end with `signal`: a command not yet started then fails
 * at once, and one running is stopped with everything it started. A command that writes a ref is left to finish (it is
 * quick, and a stopped one can leave the ref's lock file behind).
 *
 * A stopped command's run ends once its processes are confirmed gone, or {@link GIT_STOP_TIMING}`.exitWaitMs` after the
 * stop when some are still there (one stuck in the file system can outlive a kill, and one that escaped the kill can
 * hold its output open), whether or not its output was closed. The work then ends, and
 * {@link GitCancellationScope.survivorsGone} settles once they are gone: the caller keeps the repository's lock until then.
 */
export interface GitCancellationScope {
  run<T>(work: () => Promise<T>): Promise<T>
  /** Settles once every process a stopped command left is gone; undefined when none was left. */
  survivorsGone(): Promise<void> | undefined
  /** The pids of what stopped commands left, while it is there. */
  survivorPids(): number[]
}

export function gitCancellationScope(signal: AbortSignal): GitCancellationScope {
  const scope: GitCancellation = { signal, survivors: [] }
  return {
    run: (work) => cancellation.run(scope, work),
    survivorsGone: () => scope.survivors.length ? Promise.all(scope.survivors.map((left) => left.gone)).then(() => undefined) : undefined,
    survivorPids: () => scope.survivors.flatMap((left) => left.pids())
  }
}

/** Whether the Git work running here was stopped (see {@link gitCancellationScope}). */
export function gitWorkCancelled(): boolean {
  return cancellation.getStore()?.signal.aborted === true
}

/** Git commands a cancellation leaves to finish: they write refs, whose lock files Git does not clear after a stop. */
const REF_WRITERS = new Set(['update-ref', 'symbolic-ref', 'pack-refs', 'branch', 'tag', 'commit'])

/**
 * After a stop: how long a Git that may hold lock files (`GitProcessObserver.locks`) has to end by itself before it is
 * killed (`endWaitMs`, only off Windows), how long its processes are waited for before the run ends anyway (`exitWaitMs`, from the stop), how
 * often they are looked at meanwhile (`pollMs`) and after (`slowPollMs`, until they are gone, however long), and after
 * how long what is left is logged as an error (`survivorLimitMs`). Tests shorten them.
 */
export const GIT_STOP_TIMING = { endWaitMs: GIT_END_WAIT_MS, exitWaitMs: 5_000, pollMs: 50, slowPollMs: 5_000, survivorLimitMs: 10 * 60_000 }

function sleep(ms: number): Promise<void> {
  return new Promise((done) => { setTimeout(done, ms).unref() })
}

/**
 * True once no member of the stopped POSIX group is left, false when something still is at `deadline`.
 */
async function goneBy(tree: StoppedGitTree, deadline: number): Promise<boolean> {
  for (;;) {
    if (!(await tree.alive())) return true
    if (Date.now() >= deadline) return false
    await sleep(Math.min(GIT_STOP_TIMING.pollMs, Math.max(0, deadline - Date.now())))
  }
}

/**
 * Looks at what a stopped command left until none of it is there, however long that takes; past
 * {@link GIT_STOP_TIMING}`.survivorLimitMs` it says so in the log once, and keeps looking.
 */
async function watchSurvivors(tree: StoppedGitTree, describe: () => Record<string, unknown>): Promise<void> {
  const since = Date.now()
  let logged = false
  for (;;) {
    await sleep(GIT_STOP_TIMING.slowPollMs)
    if (!(await tree.alive())) return
    if (!logged && Date.now() - since >= GIT_STOP_TIMING.survivorLimitMs) {
      logged = true
      console.error('[git] a stopped Git command is still running; its repository stays locked until it ends or Mousse restarts', { pids: tree.pids(), ...describe() })
    }
  }
}

/**
 * The output limit for a read whose output grows with the repository: its index, a tree, its refs, changed or untracked
 * paths. A big repository lists far more than 1 MiB of them, and output past a limit fails the read; it is never cut off.
 */
export const LISTING_MAX_BUFFER = 256 * 1024 * 1024

export interface GitProcessObserver {
  beforeSpawn(): void
  spawned(pid: number, at: number): void
  /**
   * The lock files this Git may take. With them, a stop first asks Git to end, which removes the locks it holds: one that
   * is there afterwards is somebody else's and stays. A Git that has to be killed leaves its locks behind. Its checkout
   * slot then removes them itself; without a slot, `killing` is called right before the kill, while Git still holds them.
   */
  locks?: readonly string[]
  killing?(): void
  /** Git was stopped, by its checkout slot or its cancellation, and Git and every process it started have exited. */
  stopped?(): void
}

/**
 * Runs `git argv` without blocking and reports it as `spawnSync` would: output past `maxBuffer` (on either stream)
 * or a run past `timeout` stops Git and is an `ENOBUFS` or `ETIMEDOUT` error, with the output read so far.
 * `inputFile` streams a file to Git's input instead of `input` (a pack for `index-pack --stdin`), however large.
 * `beforeStart` runs synchronously right before Git starts, with nothing awaited in between; what it throws rejects the
 * run, and Git never starts.
 */
export function runGitProcess(argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv; input?: string; inputFile?: string; maxBuffer?: number; timeout?: number; beforeStart?: () => void; observer?: GitProcessObserver; preserveIndexLock?: boolean }): Promise<GitProcess> {
  const limit = options.maxBuffer ?? DEFAULT_MAX_BUFFER
  const scope = cancellation.getStore()
  const signal = scope?.signal
  const slot = activeCheckoutSlot(options.cwd, argv)
  if (slot) {
    return Promise.resolve().then(async () => {
      options.beforeStart?.()
      signal?.throwIfAborted()
      options.observer?.beforeSpawn()
      // Record the slot owner before it can start Git. It stays alive through the writer's exit.
      options.observer?.spawned(slot.pid, slot.startedAt)
      const file = gitFile()
      const { status, stdoutBytes, stderr, failure } = await timeGitRun(() => slot.run({
        file, argv, cwd: options.cwd, env: gitEnvFor(options.env), input: options.input, limit, locks: options.observer?.locks ?? []
      }, signal, () => options.observer?.stopped?.()))
      signal?.throwIfAborted()
      const error = failure && Object.assign(new Error(failure.message), { code: failure.code })
      return { status, stdoutBytes, stdout: stdoutBytes.toString('utf8'), stderr, ...(error ? { error } : {}) }
    })
  }
  return new Promise((settle) => {
    if (signal?.aborted) {
      settle({ status: null, stdout: '', stdoutBytes: Buffer.alloc(0), stderr: '', error: Object.assign(new Error('git was not started: the work was stopped'), { code: 'ABORT_ERR' }) })
      return
    }
    // A command that may be stopped leads a process group of its own off Windows, so stopping it reaches what it started.
    const ownGroup = (scope !== undefined || options.timeout !== undefined || options.observer !== undefined) && process.platform !== 'win32'
    // The lock of the private index the command works on, and whether it was already there before the command started:
    // only a lock that was not, and was made since, can be the stopped command's.
    const startedAt = Date.now()
    const indexLock = signal && !options.preserveIndexLock && options.env.GIT_INDEX_FILE ? `${resolve(options.cwd, options.env.GIT_INDEX_FILE)}.lock` : undefined
    const lockedBefore = indexLock !== undefined && existsSync(indexLock)
    // When the command was started: its creation time must match this, so a pid reused later is never taken for it.
    options.observer?.beforeSpawn()
    const spawnedAt = Date.now()
    const child = timeGitChild(() => spawnGit(gitFile(), argv, {
      cwd: options.cwd, env: gitEnvFor(options.env), windowsHide: true, detached: ownGroup, stdio: [options.input !== undefined || options.inputFile !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      beforeStart: options.beforeStart,
      ...(options.inputFile !== undefined ? { inputFile: options.inputFile, onInputFileError: (readError: Error) => { error ??= readError } } : {})
    }))
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outSize = 0
    let errSize = 0
    let error: NodeJS.ErrnoException | undefined
    // The process may still be starting on the Git worker: its pid, and when it really started, are known once it has.
    // Until then the observer's record says the writer is starting, which keeps recovery from taking it for gone.
    if (options.observer) {
      const observer = options.observer
      void gitChildSpawned(child).then(() => {
        if (!child.pid || settled) return
        try { observer.spawned(child.pid, gitChildStartedAt(child, spawnedAt)) } catch (failure) {
          error ??= failure as NodeJS.ErrnoException
          child.kill()
        }
      })
    }
    // The time limit counts from when Git started: background Git may first wait for its disk (see `spawnGit`).
    let timer: NodeJS.Timeout | undefined
    const timeLimit = options.timeout
    if (timeLimit) void gitChildSpawned(child).then(() => { if (!settled) timer = setTimeout(() => stop('ETIMEDOUT'), timeLimit) })
    // A command stopped part way may leave the lock of the private index it was writing. Only a lock that was not there
    // when it started, and was made since, is removed, and only once nothing of the command is left: under the
    // repository's lease nothing else writes that index meanwhile.
    const cleanLock = (): void => {
      if (!indexLock || lockedBefore) return
      try { if (statSync(indexLock).mtimeMs >= startedAt - 2_000) rmSync(indexLock, { force: true }) } catch { /* not there */ }
    }
    let settled = false
    let exitCode: number | null = null
    child.on('exit', (code) => { exitCode = code })
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // As `spawnSync`: the exit code even when the output was cut off; none for a process that was killed or never started.
      const started = !error || error.code === 'ENOBUFS' || error.code === 'ETIMEDOUT' || error.code === 'ABORT_ERR'
      const bytes = Buffer.concat(out)
      settle({ status: started ? code : null, stdout: bytes.toString('utf8'), stdoutBytes: bytes, stderr: Buffer.concat(err).toString('utf8'), ...(error ? { error } : {}) })
    }
    let stoppingTree = false
    const stop = (code: 'ENOBUFS' | 'ETIMEDOUT' | 'ABORT_ERR'): void => {
      if (settled || error) return
      error = Object.assign(new Error(`spawnSync git ${code}`), { code, syscall: 'spawnSync git' })
      if (cancelQueuedGit(child)) return
      if (process.platform === 'win32') {
        stoppingTree = true
        void gitChildSpawned(child).then(() => {
          if (child.exitCode === null && child.signalCode === null) options.observer?.killing?.()
          return stopWindowsGit(child)
        }).then(() => {
          cleanLock()
          if (child.pid) options.observer?.stopped?.()
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy()
          finish(exitCode)
        })
        return
      }
      if (!scope && code !== 'ETIMEDOUT') { child.kill(); return }
      stoppingTree = true
      // From the stop, not from when the output closes: something that escaped the kill may hold it open for good. The
      // run ends at this deadline whatever the kill or a look at the process list is still doing.
      const deadline = Date.now() + GIT_STOP_TIMING.exitWaitMs
      // Kills once and notes what the command had; then only watches. Never rejects.
      // The process may still be starting on the Git worker: it is known (pid, and when it really started) once it has.
      const stopping = gitChildSpawned(child).then(() => child.pid ? StoppedGitTree.stop(child, gitChildStartedAt(child, spawnedAt), options.observer?.locks && { waitMs: GIT_STOP_TIMING.endWaitMs, killing: () => options.observer?.killing?.() }).then(async (tree) => ({ tree, gone: await goneBy(tree, deadline) })) : undefined)
      const atDeadline = sleep(GIT_STOP_TIMING.exitWaitMs).then(() => 'deadline' as const)
      void (async () => {
        let watched: StoppedGitTree | undefined
        const waitForSurvivors = async (): Promise<void> => {
          const stopped = await stopping
          if (stopped && !stopped.gone) {
            watched = stopped.tree
            await watchSurvivors(stopped.tree, () => ({ command: argv.slice(0, 4).join(' '), cwd: options.cwd }))
          }
          cleanLock()
          if (stopped) options.observer?.stopped?.()
        }
        if (!scope) {
          // Timeouts outside a cancellation scope have no deferred lease release. Wait here for the process tree.
          await waitForSurvivors()
        } else {
          const first = await Promise.race([stopping, atDeadline])
          if (first !== 'deadline' && (!first || first.gone)) {
            cleanLock()
            if (first) options.observer?.stopped?.()
          } else {
            // End the run now. A surviving process keeps the repository locked until the watch sees it gone.
            scope.survivors.push({
              pids: () => watched?.pids() ?? (child.pid ? [child.pid] : []),
              gone: waitForSurvivors()
            })
          }
        }
        // The output is not waited for: a process that escaped the kill may hold it open.
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy()
        child.unref()
        finish(exitCode)
      })()
    }
    const onAbort = (): void => { if (!argv.some((arg) => REF_WRITERS.has(arg))) stop('ABORT_ERR') }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    child.stdout!.on('data', (chunk: Buffer) => { outSize += chunk.length; if (outSize > limit) stop('ENOBUFS'); else out.push(chunk) })
    child.stderr!.on('data', (chunk: Buffer) => { errSize += chunk.length; if (errSize > limit) stop('ENOBUFS'); else err.push(chunk) })
    child.on('error', (spawnError) => { error ??= spawnError })
    // A stopped command's run is ended by its stop (above), not by its output closing.
    child.on('close', (code) => { if (!stoppingTree) finish(code) })
    if (options.input !== undefined) {
      // Git may stop reading early (a refusal); what it did not read is dropped, as with `spawnSync`.
      child.stdin!.on('error', () => undefined)
      child.stdin!.end(options.input)
    } else if (options.inputFile !== undefined) {
      // Streamed by whatever started Git (spawnGit); a read failure closes Git's input, kills it, and is the run's error.
      child.stdin!.on('error', () => undefined)
    }
  })
}

/**
 * The error `execFileSync` throws for a Git run that failed: the message names the command and Git's own output, and it
 * carries `status`, `stdout` and `stderr` (and the cause when Git was stopped or never started).
 */
export function gitRunError(argv: readonly string[], ran: GitProcess): Error & { status: number | null; stdout: string; stderr: string } {
  return Object.assign(new Error(`Command failed: git ${argv.join(' ')}${ran.stderr ? `\n${ran.stderr}` : ''}`, ran.error ? { cause: ran.error } : undefined), { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, ...(ran.error?.code ? { code: ran.error.code } : {}) })
}
