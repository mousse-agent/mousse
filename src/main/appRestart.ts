import { closeWindowsForQuit, type QuitWindow } from './trayQuit'

/**
 * Relaunch argument of a restart that also restarts the background service. The relaunched app reads it
 * (`createServiceHandover`): the old app never stops the service itself, so a restart that cannot finish (a window
 * kept open by unsaved edits, or a new app that fails to launch) leaves the service running.
 */
export const RESTART_SERVICE_ARG = '--restart-service'

/** Stop reason of the service the relaunched app stops: a requested stop, so eligible turns resume (#3613). */
export const SERVICE_RESTART_REASON = 'requested-local-network-restart'

export interface AppRestartHost {
  /** Every open window: each closes as the person closing it would, so unsaved edits keep it open. */
  windows(): QuitWindow[]
  /** This app's arguments (`process.argv.slice(1)`). */
  argv(): readonly string[]
  /** Schedules the new app, started once this one quits (`app.relaunch`). */
  relaunch(args: string[]): void
  /** Disconnects this app from the service, never stopping it (`coordinatedShutdown`). */
  shutdown(): Promise<void>
  /** Quits this app; nothing can hold it back once every window has closed (`app.quit`). */
  quit(): void
}

export interface AppRestart {
  /** Restarts the app, and with `service` the background service too. False when a window stayed open. */
  (opts?: { service?: boolean }): Promise<{ ok: boolean }>
  /** True while the windows are closing, before the restart is decided. */
  readonly closing: boolean
}

/**
 * The app's restart. Windows close first: one kept open by unsaved edits ends the restart there, with the app still
 * connected and nothing stopped. Only once they have all closed is the new app scheduled, this app disconnected and
 * quit. A service restart only passes `RESTART_SERVICE_ARG` on: the new app stops the old service and starts the next.
 */
export function createAppRestart(host: AppRestartHost): AppRestart {
  let pending: Promise<{ ok: boolean }> | null = null
  let closing = false
  const restart = (opts: { service?: boolean } = {}): Promise<{ ok: boolean }> => {
    if (pending) return pending
    closing = true
    pending = (async () => {
      try {
        if (!(await closeWindowsForQuit(host.windows()))) return { ok: false }
      } finally {
        closing = false
      }
      const args = host.argv().filter((arg) => !arg.startsWith('--pill=') && arg !== RESTART_SERVICE_ARG)
      host.relaunch(opts.service ? [...args, RESTART_SERVICE_ARG] : args)
      await host.shutdown()
      host.quit()
      return { ok: true }
    })()
    void pending.then((result) => {
      if (!result.ok) pending = null
    }, () => {
      pending = null
    })
    return pending
  }
  return Object.defineProperty(restart, 'closing', { get: () => closing }) as AppRestart
}

/** The connection to the service, as far as the service handover needs it (`GuiMmsController`). */
export interface RestartableService {
  restartService(reason: string): Promise<void>
}

export interface ServiceHandover {
  /** A launch's arguments: this app's own, or a second launch's (`second-instance`). Restarts on `RESTART_SERVICE_ARG`. */
  fromArgv(argv: readonly string[]): void
  /** The connection now exists: a restart asked for before it runs now. */
  ready(): void
}

/**
 * The service handover of a service restart, run by the main process whatever happens to a window: the old service is
 * asked to stop and the next one started, with retries (`GuiMmsController.restartService`). Asked for by this app's
 * own launch or by a second launch that found this app already running (a launch from the Dock may win the race to
 * start), before or after the connection exists.
 */
export function createServiceHandover(
  service: () => RestartableService | null,
  log: (message: string) => void = (message) => console.error(message)
): ServiceHandover {
  let pending = false
  const run = (): void => {
    const target = service()
    if (!target) {
      pending = true
      return
    }
    pending = false
    void target.restartService(SERVICE_RESTART_REASON).catch((error: unknown) => {
      log(`The service could not be restarted: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  return {
    fromArgv: (argv) => {
      if (argv.includes(RESTART_SERVICE_ARG)) run()
    },
    ready: () => {
      if (pending) run()
    }
  }
}
