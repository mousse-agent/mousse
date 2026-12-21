/**
 * Process-wide rules for a CLI command, set by every CLI entry (`Mousse --cli`, the CLI executable and
 * `out/cli/index.js`) before anything runs:
 *
 * - Output that closes ends the command quietly. A write to a closed stdout or stderr (EPIPE, or EOF on Windows: the
 *   reader went away, as `| head` does) fails as an `error` event on the stream, and nothing else listens for it.
 *   A command that prints until it is stopped (`bridge attach`, `spaces tail --follow`, `workflow watch`) says so
 *   with `readerMayLeave`: its reader leaving is how it normally ends, so it ends with its own exit code (0), after
 *   its `stop` winds it down when it gives one. Any other command's output was cut short: it exits at once with
 *   `OUTPUT_CLOSED_EXIT_CODE`, the code a program stopped by SIGPIPE reports.
 * - An uncaught error prints to stderr, when stderr is still open, and exits 1. Electron's main process shows a GUI
 *   dialog for an uncaught error, and keeps running, whenever nothing else listens for one: this listener is that
 *   something, so a CLI command never opens one.
 *
 * The daemon (`service run`) has crash handling of its own and calls `leaveCliProcessGuard` when it sets it up.
 */

/** 128 + SIGPIPE: how a shell reports a program its closed pipe stopped. */
export const OUTPUT_CLOSED_EXIT_CODE = 141
/** The longest a command that was told its reader left may take to wind down before it is ended. */
export const READER_LEFT_WIND_DOWN_MS = 5_000
/** The longest an uncaught error's message may take to reach stderr before the process exits without it. */
const CRASH_MESSAGE_WAIT_MS = 1_000

interface GuardedStream {
  readonly destroyed?: boolean
  readonly writable?: boolean
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
  write(text: string, callback?: (error?: Error | null) => void): unknown
}

export interface CliProcess {
  readonly stdout: GuardedStream
  readonly stderr: GuardedStream
  exitCode?: string | number | null
  on(event: 'uncaughtException', listener: (error: unknown) => void): unknown
  off(event: 'uncaughtException', listener: (error: unknown) => void): unknown
}

interface ReaderLeftHandler {
  stop?: () => void
}

const readerLeftHandlers = new Set<ReaderLeftHandler>()
let activeGuard: (() => void) | undefined

/**
 * Declares that the running command prints until it is stopped, so its reader leaving is a normal end. With `stop`,
 * the command is told (as Ctrl+C would tell it) and ends with its own exit code; without, the process exits 0 at once.
 * Returns the function that takes the declaration back.
 */
export function readerMayLeave(stop?: () => void): () => void {
  const handler: ReaderLeftHandler = { stop }
  readerLeftHandlers.add(handler)
  return () => {
    readerLeftHandlers.delete(handler)
  }
}

/** Sets the rules above for this process. `exit` ends it (`app.exit` in Electron). Returns the function that removes them. */
export function guardCliProcess(exit: (code: number) => void, proc: CliProcess = process): () => void {
  if (activeGuard) return activeGuard
  let exited = false
  const exitOnce = (code: number): void => {
    if (exited) return
    exited = true
    exit(code)
  }

  let outputClosed = false
  const onOutputError = (): void => {
    if (outputClosed) return
    outputClosed = true
    const handlers = [...readerLeftHandlers]
    if (!handlers.length) {
      exitOnce(OUTPUT_CLOSED_EXIT_CODE)
      return
    }
    const stops = handlers.flatMap((handler) => (handler.stop ? [handler.stop] : []))
    if (!stops.length) {
      exitOnce(0)
      return
    }
    for (const stop of stops) {
      try {
        stop()
      } catch {
        // Winding down is best effort; the timer below still ends the process.
      }
    }
    // Ends a wind-down that hangs. Unref'd: a command that finishes in time exits on its own.
    setTimeout(() => exitOnce(Number(proc.exitCode) || 0), READER_LEFT_WIND_DOWN_MS).unref?.()
  }

  const onUncaught = (error: unknown): void => {
    proc.exitCode = 1
    const stderr = proc.stderr
    if (stderr.destroyed || stderr.writable === false) {
      exitOnce(1)
      return
    }
    const text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error)
    try {
      stderr.write(`${text}\n`, () => exitOnce(1))
    } catch {
      exitOnce(1)
      return
    }
    setTimeout(() => exitOnce(1), CRASH_MESSAGE_WAIT_MS).unref?.()
  }

  proc.stdout.on('error', onOutputError)
  proc.stderr.on('error', onOutputError)
  proc.on('uncaughtException', onUncaught)
  const dispose = (): void => {
    proc.stdout.off('error', onOutputError)
    proc.stderr.off('error', onOutputError)
    proc.off('uncaughtException', onUncaught)
    if (activeGuard === dispose) activeGuard = undefined
  }
  activeGuard = dispose
  return dispose
}

/** For a process that handles its own failures from here on (the daemon): removes the rules above. */
export function leaveCliProcessGuard(): void {
  activeGuard?.()
}
