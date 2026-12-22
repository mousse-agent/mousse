import { closeWindowsForQuit, type QuitWindow } from './trayQuit'

/**
 * Relaunch argument of a restart that also restarts the background service: `--restart-service=<identity>`, naming
 * the daemon to replace (`daemonIdentity`), as the app that asked for the restart found it. The relaunched app reads it
 * (`attachServiceHandover`): the old app never stops the service itself, so a restart that cannot finish (a window
 * kept open by unsaved edits, or a new app that fails to launch) leaves the service running, and a flag that arrives
 * late (a second launch, a launch that started a fresh service meanwhile) cannot stop a newer daemon.
 */
export const RESTART_SERVICE_ARG = '--restart-service'

/** The daemon a launch's arguments ask to replace, if any. */
export function serviceRestartIn(argv: readonly string[]): string | null {
  const prefix = `${RESTART_SERVICE_ARG}=`
  for (const arg of argv) {
    if (!arg.startsWith(prefix)) continue
    const identity = arg.slice(prefix.length)
    if (/^[0-9a-f]{32}$/u.test(identity)) return identity
  }
  return null
}

/** Stop reason of the service the relaunched app stops: a requested stop, so eligible turns resume (#3613). */
export const SERVICE_RESTART_REASON = 'requested-local-network-restart'

export interface AppRestartHost {
  /** Every open window: each closes as the person closing it would, so unsaved edits keep it open. */
  windows(): QuitWindow[]
  /** This app's arguments (`process.argv.slice(1)`). */
  argv(): readonly string[]
  /** The daemon that runs the service now (`currentDaemonIdentity`), if one does: the one a service restart replaces. */
  serviceIdentity(): string | null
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
 * quit. A service restart only passes `RESTART_SERVICE_ARG` on, naming the daemon running now: the new app stops that
 * daemon and starts the next. With no daemon running there is nothing to replace, and the new app starts one anyway.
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
      const args = host.argv().filter((arg) => !arg.startsWith('--pill=') && !arg.startsWith(RESTART_SERVICE_ARG))
      const identity = opts.service ? host.serviceIdentity() : null
      host.relaunch(identity ? [...args, `${RESTART_SERVICE_ARG}=${identity}`] : args)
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
  restartService(reason: string, identity: string): Promise<boolean>
}

export interface ServiceHandover {
  /** The connection now exists: a restart asked for before runs now. */
  connect(service: RestartableService): void
}

/**
 * The service handover of a service restart, run by the main process whatever happens to a window: the daemon the
 * restart named is asked to stop and the next one started, with retries (`GuiMmsController.restartService`). Read from
 * this launch's arguments and from every second launch's (`second-instance`: a launch from the Dock may win the race
 * to start), before or after the connection exists. Each daemon is replaced once, however many launches name it; a
 * daemon already gone, or one that is not the one named, is left alone.
 */
export function attachServiceHandover(opts: {
  app: { on(event: 'second-instance', listener: (event: unknown, argv: string[]) => void): unknown }
  argv: readonly string[]
  /** False while this app quits: a restart is not taken then. */
  accepting?: () => boolean
  log?: (message: string) => void
}): ServiceHandover {
  const log = opts.log ?? ((message: string) => console.error(message))
  const named = new Set<string>()
  const waiting: string[] = []
  let service: RestartableService | null = null
  const run = (identity: string): void => {
    void service!.restartService(SERVICE_RESTART_REASON, identity).catch((error: unknown) => {
      log(`The service could not be restarted: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  const request = (argv: readonly string[]): void => {
    const identity = serviceRestartIn(argv)
    if (!identity || named.has(identity) || opts.accepting?.() === false) return
    named.add(identity)
    if (service) run(identity)
    else waiting.push(identity)
  }
  request(opts.argv)
  opts.app.on('second-instance', (_event, argv) => request(argv))
  return {
    connect: (next) => {
      service = next
      for (const identity of waiting.splice(0)) run(identity)
    }
  }
}
