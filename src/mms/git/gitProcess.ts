import { StringDecoder } from 'node:string_decoder'
import { cancelQueuedGit, gitChildSpawned, spawnGit, stopWindowsGit, windowsGitAlreadyExited } from './gitSpawn'
import { mousseGitEnv } from './gitEnv'
import { timeGitChild } from '../diagnostics/turnBoundary'
import { gitEnvFor, gitFile } from './gitExecutable'

/** After a stopped process is asked to end, how long it has before its whole process group is killed. */
const KILL_GRACE_MS = 2_000
/** After a stopped process is asked to end, how long to wait for its output pipes to close. */
const KILL_SETTLE_MS = 5_000
/** With `failsAtExit`, how long what a failed process left running may still print. */
const LEFTOVERS_MS = 1_000
/** Output kept per stream for classifying a failure; the end is kept because Git prints its verdict last. */
const RETAINED_BYTES = 1024 * 1024
/** A physical line longer than this is passed on as its first this-many characters; the rest of it is dropped. */
const MAX_PARTIAL_LINE = 4096

export interface GitRun {
  ok: boolean
  /** Exit status; null when the process was stopped or never reported one. */
  code: number | null
  /** Stopped because it printed nothing for `silenceMs`. */
  stalled: boolean
  /** Stopped because the caller's signal aborted. */
  cancelled: boolean
  /** The process has ended and its pipes are closed; false only when a stopped process outlasted the wait for it. */
  exited: boolean
  /** stdout; only its last `stdoutBytes` when `truncated`. */
  stdout: string
  /** stdout was longer than `stdoutBytes` and lost its beginning: never a complete answer, even when `ok`. */
  truncated: boolean
  /** stdout then stderr, for messages and classification. */
  output: string
}

export interface GitLine {
  text: string
  /** Ended with a carriage return: a progress line the next one overwrites. */
  transient: boolean
}

export interface GitRunOptions {
  env?: Record<string, string>
  /** Stop the process when it prints nothing for this long. */
  silenceMs?: number
  /** Stop the process, and everything it started, when this aborts. */
  signal?: AbortSignal
  /** Called for every line either stream prints, as it arrives. */
  onLine?: (line: GitLine) => void
  /** Bytes of stdout kept (its end, past this); 1 MiB when not given. */
  stdoutBytes?: number
  /** Written to Git's standard input, which is then closed; without it Git reads nothing. */
  input?: string
  /** Runs synchronously right before Git starts, with nothing awaited in between; what it throws rejects the run. */
  beforeStart?: () => void
  /**
   * A failure is final when the process itself exits: what it left running and holding its output is ended after
   * `LEFTOVERS_MS`. A failed `git clone` leaves `ssh` waiting for GitHub for many seconds. No effect on Windows.
   */
  failsAtExit?: boolean
}

/**
 * Git's own messages in English, so failures can be classified. Only the message
 * locale is forced: hooks and credential helpers keep the user's locale, except where
 * the user set `LC_ALL`, which would otherwise win over `LC_MESSAGES`.
 */
export function englishMessagesEnv(): Record<string, string> {
  return { LC_MESSAGES: 'C', LANGUAGE: 'C', ...(process.env.LC_ALL ? { LC_ALL: 'C' } : {}) }
}

/** Keeps the last `limit` bytes of a stream. */
class TailBuffer {
  private chunks: Buffer[] = []
  private size = 0
  /** Something was dropped from the start. */
  cut = false
  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.size += chunk.length
    if (this.size > this.limit) this.cut = true
    while (this.size > this.limit && this.chunks.length > 0) {
      const excess = this.size - this.limit
      const first = this.chunks[0]
      if (first.length <= excess) {
        this.chunks.shift()
        this.size -= first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.size -= excess
      }
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

/** Splits a stream into lines. `\r`, `\n` and `\r\n` all end one; empty lines are dropped. */
class LineSplitter {
  private readonly decoder = new StringDecoder('utf8')
  private partial = ''
  /** The current line was too long and has been passed on; what follows it up to the next line break is dropped. */
  private discarding = false
  constructor(private readonly emit: (line: GitLine) => void) {}

  /**
   * An overlong line is never cut into several lines: a secret that straddles a cut would reach the
   * consumer as two halves that neither look like a credential. Only its head is kept, and the consumer
   * redacts that head as a whole.
   */
  write(chunk: Buffer): void {
    let text = this.partial + this.decoder.write(chunk)
    this.partial = ''
    if (this.discarding) {
      const end = text.search(/[\r\n]/)
      if (end === -1) return
      this.discarding = false
      text = text.slice(end)
    }
    const pattern = /\r\n|\n|\r/g
    let start = 0
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      this.line(text.slice(start, match.index), match[0] === '\r')
      start = match.index + match[0].length
    }
    this.partial = text.slice(start)
    if (this.partial.length > MAX_PARTIAL_LINE) {
      this.line(this.partial.slice(0, MAX_PARTIAL_LINE), false)
      this.partial = ''
      this.discarding = true
    }
  }

  end(): void {
    if (!this.discarding) this.line(this.partial + this.decoder.end(), false)
    this.partial = ''
  }

  private line(text: string, transient: boolean): void {
    if (text.trim() === '') return
    try {
      this.emit({ text, transient })
    } catch {
      /* a consumer's failure must not stop Git's output from being read */
    }
  }
}

/**
 * Runs Git and reports its exit status. Unlike simple-git, a non-zero exit with an empty stderr
 * (a hook that exits 1 quietly, a merge that stops on conflicts) is a failure here, output is
 * streamed line by line instead of buffered whole, and a process that goes silent or whose
 * signal aborts is stopped together with everything it started (hooks, credential helpers, ssh)
 * before the result is returned. The result settles only after the process has closed, so Git
 * no longer holds the repository when the caller restores state and releases its lease.
 *
 * The process tree ends with the process group on POSIX. On Windows its Job Object must be empty.
 */
export function runGit(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitRun> {
  return runFollowed(gitFile(), args, { ...options, cwd, env: gitEnvFor(mousseGitEnv({ ...process.env, ...englishMessagesEnv(), ...options.env })) })
}

/** `runGit` for any program that runs Git itself (`gh repo clone`): `env` is its whole environment. */
export function runFollowed(file: string, args: readonly string[], options: Omit<GitRunOptions, 'env'> & { cwd: string; env: NodeJS.ProcessEnv }): Promise<GitRun> {
  return new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) {
      resolvePromise({ ok: false, code: null, stalled: false, cancelled: true, exited: true, stdout: '', truncated: false, output: '' })
      return
    }
    const child = timeGitChild(() => spawnGit(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      beforeStart: options.beforeStart,
      // Leads its own process group on POSIX, so a stop reaches hooks and helpers too.
      detached: process.platform !== 'win32'
    }))
    if (child.stdin) {
      // A process that exits before reading all of its input closes the pipe; its exit status is the answer.
      child.stdin.on('error', () => undefined)
      child.stdin.end(options.input)
    }
    const stdout = new TailBuffer(options.stdoutBytes ?? RETAINED_BYTES)
    const stderr = new TailBuffer(RETAINED_BYTES)
    const onLine = options.onLine
    const splitters = onLine ? [new LineSplitter(onLine), new LineSplitter(onLine)] : []
    let stalled = false
    let cancelled = false
    let stopping = false
    let settled = false
    let silence: NodeJS.Timeout | undefined
    let fallback: NodeJS.Timeout | undefined
    let escalate: NodeJS.Timeout | undefined
    let leftovers: NodeJS.Timeout | undefined
    let treeKilled: Promise<void> | undefined

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, signal)
      } catch {
        /* the group is already gone */
      }
    }
    const clearTimers = (): void => {
      if (silence) clearTimeout(silence)
      if (fallback) clearTimeout(fallback)
      if (escalate) clearTimeout(escalate)
      if (leftovers) clearTimeout(leftovers)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const finish = (code: number | null, exited = true): void => {
      if (settled) return
      settled = true
      clearTimers()
      // A run that finished on its own just as the stop arrived succeeded; a forced stop never exits 0.
      const succeeded = code === 0 && !(stopping && process.platform === 'win32')
      // Nothing a stopped process started may outlive the result.
      if (stopping && process.platform !== 'win32') killGroup('SIGKILL')
      for (const splitter of splitters) splitter.end()
      const out = stdout.text()
      const err = stderr.text()
      resolvePromise({
        ok: succeeded,
        code: stopping && process.platform === 'win32' ? null : code,
        stalled: stalled && !succeeded,
        cancelled: cancelled && !succeeded,
        exited,
        stdout: out,
        truncated: stdout.cut,
        output: [out, err].filter(Boolean).join('\n')
      })
    }
    const stop = (): void => {
      if (stopping || windowsGitAlreadyExited(child)) return
      stopping = true
      if (silence) clearTimeout(silence)
      if (cancelQueuedGit(child)) return
      // The process may still be starting on the Git worker: its pid is known once it has.
      const started = gitChildSpawned(child)
      if (process.platform === 'win32') {
        treeKilled = stopWindowsGit(child)
        // A process outside the tree may still hold a pipe. The lease can go only after the tree is confirmed gone.
        void treeKilled.then(() => {
          if (!settled) fallback = setTimeout(() => finish(null, false), KILL_SETTLE_MS)
        })
      } else {
        void started.then(() => {
          if (settled) return
          killGroup('SIGTERM')
          escalate = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
          fallback = setTimeout(() => finish(null, false), KILL_SETTLE_MS)
        })
      }
    }
    function onAbort(): void {
      cancelled = true
      stop()
    }
    const arm = (): void => {
      if (options.silenceMs === undefined || stopping) return
      if (silence) clearTimeout(silence)
      silence = setTimeout(() => {
        stalled = true
        stop()
      }, options.silenceMs)
    }

    child.stdout!.on('data', (chunk: Buffer) => {
      stdout.push(chunk)
      splitters[0]?.write(chunk)
      arm()
    })
    child.stderr!.on('data', (chunk: Buffer) => {
      stderr.push(chunk)
      splitters[1]?.write(chunk)
      arm()
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimers()
      reject(error)
    })
    if (options.failsAtExit && process.platform !== 'win32') child.on('exit', (code) => {
      if (!code || stopping || settled) return
      leftovers = setTimeout(() => killGroup('SIGTERM'), LEFTOVERS_MS)
    })
    child.on('close', (code) => {
      // On Windows a child can close its pipes before the processes it started have gone.
      if (treeKilled) void treeKilled.then(() => finish(code))
      else finish(code)
    })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) onAbort()
    void gitChildSpawned(child).then(() => { if (!settled) arm() })
  })
}
