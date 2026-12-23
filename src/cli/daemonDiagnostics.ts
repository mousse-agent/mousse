import { join } from 'path'
import { leaveCliProcessGuard } from './cliProcessGuard'
import { setErrorReferenceSink, type ErrorReferenceEntry } from '../shared/errors'
import { setDiagSink } from '../mms/log/diag'
import { RotatingFileLog } from '../mms/log/rotatingFileLog'
import { ResourceLifecycleError } from '../mms/lifecycle/ResourceLifecycleStore'

export const DAEMON_LOG_RELATIVE_PATH = join('logs', 'daemon.log')
const UNCAUGHT_SHUTDOWN_TIMEOUT_MS = 5000

export interface ProcessFailureHandlerDeps {
  /** Writes a fully formatted line (with stack) to the persistent log. */
  logLine: (line: string) => void
  /** Attempts the existing graceful shutdown path. */
  shutdown: (reason: string, exitCode: number) => Promise<void>
  /** Flush persistent logs synchronously before exit. */
  flushSync: () => void
  exit: (code: number) => void
  shutdownTimeoutMs?: number
}

export interface ProcessFailureHandlers {
  onUnhandledRejection: (reason: unknown) => void
  onUncaughtException: (error: unknown) => void
}

function describeFailure(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`
  try {
    return typeof error === 'string' ? error : JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * A child program's output pipe that failed to start reading (`read ENOTCONN`, seen on Windows while the service
 * starts several programs at once). Node raises it on the pipe with no listener, so it lands here; the program's own
 * call still ends (it closes or fails), so the service only logs it instead of shutting down.
 */
export function isChildPipeReadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { code, syscall } = error as NodeJS.ErrnoException
  return code === 'ENOTCONN' && syscall === 'read' && /\bcreateSocket\b[\s\S]*\bChildProcess\.spawn\b/.test(error.stack ?? '')
}

/** The shutdown reason of an uncaught failure that came from a full disk (`daemonStopCauseOf` reads it as `storage_full`). */
export const STORAGE_FULL_SHUTDOWN_REASON = 'storage_full'
/** The shutdown reason of any other uncaught failure (a crash). */
export const CRASH_SHUTDOWN_REASON = 'uncaughtException'
/** The shutdown reason of a start that failed after the service was built (a crash, unless the disk was full). */
export const STARTUP_FAILED_SHUTDOWN_REASON = 'startup-failed'

const SQLITE_FULL = 13

/**
 * Whether a failure came from a full disk: SQLite's "database or disk is full" (`SQLITE_FULL`), or a file write's
 * `ENOSPC` / `EDQUOT`, on the error or a cause behind it. A disk I/O error (`SQLITE_IOERR`) is not: it is a failing disk
 * or file, so it stays a crash.
 */
export function isStorageFullError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const { errcode, code, message } = current as { errcode?: unknown; code?: unknown; message?: unknown }
    if (typeof errcode === 'number' && (errcode & 255) === SQLITE_FULL) return true
    if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'SQLITE_FULL') return true
    if (typeof message === 'string' && /database or disk is full|no space left on device|\bENOSPC\b/i.test(message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/** Why the daemon went down, as its run engines record it (`DaemonEndCause`). */
export type DaemonStopCause = 'requested' | 'update' | 'quit' | 'crash' | 'storage_full'

/** Stop reasons that are a person quitting Mousse: the tray's Quit, and `mousse service stop`. */
const QUIT_REASONS: ReadonlySet<string> = new Set(['gui-quit', 'service-stop'])
/** Stop reasons that are an update installing. */
const UPDATE_REASONS: ReadonlySet<string> = new Set(['update', 'self-update'])

/**
 * Why the daemon is going down, from its shutdown reason: an uncaught failure is a crash (or a full disk, when it came
 * from one); a person quitting Mousse is a quit and an update is an update (the next boot carries on cut-off work after
 * every cause but a quit, SPEC §12.9); every other reason (a signal, a restart, a stop request that names no reason) is
 * a stop someone asked for.
 */
export function daemonStopCauseOf(reason: string): DaemonStopCause {
  if (reason === STORAGE_FULL_SHUTDOWN_REASON) return 'storage_full'
  if (reason === CRASH_SHUTDOWN_REASON || reason === STARTUP_FAILED_SHUTDOWN_REASON) return 'crash'
  if (QUIT_REASONS.has(reason)) return 'quit'
  if (UPDATE_REASONS.has(reason)) return 'update'
  return 'requested'
}

/**
 * Records why the daemon is going down on every open profile (`MousseMainService.noteStopCause`), from its shutdown
 * reason, before anything drains. Never throws: recording why is best effort, and the stop goes on.
 */
export function noteDaemonStopCause(state: { mms: { noteStopCause(cause: DaemonStopCause): void } | null }, reason: string): void {
  try {
    state.mms?.noteStopCause(daemonStopCauseOf(reason))
  } catch {
    // The stop itself goes on.
  }
}

/**
 * A failure of one thread's lifecycle gate or admission (`ResourceLifecycleError`): it belongs to that thread's work,
 * which it already stopped, so the service logs it and keeps running. Shutting down for it would only meet it again
 * after the restart, and cut off every other thread's turn each time.
 */
export function isThreadScopedFailure(error: unknown): boolean {
  return error instanceof ResourceLifecycleError
}

export function createProcessFailureHandlers(deps: ProcessFailureHandlerDeps): ProcessFailureHandlers {
  let crashing = false
  return {
    onUnhandledRejection(reason) {
      deps.logLine(`[error:daemon] unhandledRejection: ${describeFailure(reason)}`)
    },
    onUncaughtException(error) {
      if (isChildPipeReadFailure(error)) {
        deps.logLine(`[warn:daemon] child program pipe failed, kept running: ${describeFailure(error)}`)
        return
      }
      if (isThreadScopedFailure(error)) {
        deps.logLine(`[warn:daemon] a thread's lifecycle gate failed, kept running: ${describeFailure(error)}`)
        return
      }
      deps.logLine(`[error:daemon] uncaughtException: ${describeFailure(error)}`)
      if (crashing) return
      crashing = true
      const timeoutMs = deps.shutdownTimeoutMs ?? UNCAUGHT_SHUTDOWN_TIMEOUT_MS
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
      void Promise.race([
        // Why it went down is recorded as the shutdown starts: a full disk, or a crash.
        deps.shutdown(isStorageFullError(error) ? STORAGE_FULL_SHUTDOWN_REASON : CRASH_SHUTDOWN_REASON, 1).catch(() => undefined),
        timeout
      ]).finally(() => {
        if (timer) clearTimeout(timer)
        deps.flushSync()
        deps.exit(1)
      })
    }
  }
}

/**
 * The daemon.log line for a generic failure's `Reference: <id>`, so the id a person reports can be found: the id,
 * the error code, the method and the redacted causes (`errorCauseText`), never a secret.
 */
export function errorReferenceLine(entry: ErrorReferenceEntry): string {
  const fields = JSON.stringify({ code: entry.code, ...(entry.operation ? { operation: entry.operation } : {}) })
  return `[error:reference] ${entry.reference} ${fields}${entry.cause ? ` :: ${entry.cause}` : ''}`
}

export interface DaemonDiagnostics {
  log: RotatingFileLog
  dispose: () => void
}

/**
 * Daemon-process-only wiring: persists diag output to <home>/logs/daemon.log
 * and registers crash handlers. Never call from library modules or tests.
 */
export function installDaemonDiagnostics(opts: {
  homeDir: string
  shutdown: (reason: string, exitCode: number) => Promise<void>
}): DaemonDiagnostics {
  const log = new RotatingFileLog({ path: join(opts.homeDir, DAEMON_LOG_RELATIVE_PATH) })
  const stamp = (line: string): string => `${new Date().toISOString()} ${line}`
  setDiagSink((_level, line) => log.write(stamp(line)))
  setErrorReferenceSink((entry) => {
    const line = errorReferenceLine(entry)
    console.error(line)
    log.write(stamp(line))
  })

  const handlers = createProcessFailureHandlers({
    logLine: (line) => {
      console.error(line)
      log.write(stamp(line))
    },
    shutdown: opts.shutdown,
    flushSync: () => log.flushSync(),
    exit: (code) => process.exit(code)
  })
  // The CLI's own rule (exit on any uncaught error or closed output) gives way to the daemon's.
  leaveCliProcessGuard()
  process.on('unhandledRejection', handlers.onUnhandledRejection)
  process.on('uncaughtException', handlers.onUncaughtException)
  const onExit = (): void => log.flushSync()
  process.on('exit', onExit)

  return {
    log,
    dispose: () => {
      process.off('unhandledRejection', handlers.onUnhandledRejection)
      process.off('uncaughtException', handlers.onUncaughtException)
      process.off('exit', onExit)
      setDiagSink(null)
      setErrorReferenceSink(null)
      log.flushSync()
    }
  }
}
