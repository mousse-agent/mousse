import { sendDaemonStop } from '../cli/daemonShutdown'
import { canonicalizeHome } from '../cli/mmsRuntime'
import { closeWindowsForQuit, type QuitWindow } from './trayQuit'

/**
 * Relaunch argument of a restart that also restarts the background service. The relaunched app reads it
 * (`stopServiceAfterRelaunch`): the old app never stops the service itself, so a restart that cannot finish (a window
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

/**
 * The app relaunched by a service restart asks the service it finds to stop, before it connects. The connection then
 * waits for that service to leave and starts the next one (`GuiMmsController.ensureDaemonReady`). Says whether it asked.
 */
export async function stopServiceAfterRelaunch(homeDir: string, argv: readonly string[]): Promise<boolean> {
  if (!argv.includes(RESTART_SERVICE_ARG)) return false
  const target = await sendDaemonStop(canonicalizeHome(homeDir), { reason: SERVICE_RESTART_REASON })
  return target.kind === 'running'
}
