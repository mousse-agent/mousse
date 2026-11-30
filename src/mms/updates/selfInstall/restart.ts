import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveRuntimeStatus } from '../../../cli/mmsRuntime'
import { stopRunningDaemon } from '../../../cli/daemonShutdown'
import { clearGoneInstallFolderLock } from '../../../main/updates/installFolderLock'
import { runCommand } from '../../startup/run'
import { SYSTEMD_SERVICE_NAME } from '../../startup/linuxSystemd'
import { childEnvironment, cliArguments, messageOf, settleSwitch } from './linuxInstaller'
import { readJournal, switchLauncher, writeJournal, type LinuxInstall, type SwitchKind } from './linuxLayout'

/**
 * Who keeps this home's service running: its systemd user unit, or nobody (a `service run` or `service start`
 * started it), or it is not running at all.
 */
export type Supervisor = 'systemd' | 'process' | 'none'

const POLL_MS = 500
const STOP_TIMEOUT_MS = 60_000

/** The pid of the ready service of `home` and its version; undefined while none is ready. */
export function readyService(home: string): { pid: number; version?: string } | undefined {
  const status = resolveRuntimeStatus(home)
  if (!status.running || !status.record) return undefined
  return { pid: status.record.pid, version: status.owner?.record?.version ?? status.record.version }
}

/** The supervisor of the service of `home` now: the systemd unit when its main process is that service. */
export async function detectSupervisor(home: string): Promise<Supervisor> {
  const status = resolveRuntimeStatus(home)
  const pid = status.record?.pid ?? status.owner?.record?.pid
  if (!status.running || !pid) return 'none'
  const main = await runCommand('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', SYSTEMD_SERVICE_NAME]).catch(() => undefined)
  return main?.code === 0 && Number(main.stdout.trim()) === pid ? 'systemd' : 'process'
}

/** Whether this process runs as the systemd user unit (a stop of the unit ends every process it started). */
export function runsInSystemdUnit(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.INVOCATION_ID) return false
  try {
    return readFileSync('/proc/self/cgroup', 'utf8').includes(`/${SYSTEMD_SERVICE_NAME}.service`)
  } catch {
    return false
  }
}

/**
 * Waits until the service of `home` is ready on `version`; undefined when it is not by `timeoutMs`, or once `until`
 * says there is nothing more to wait for.
 */
export async function waitForVersion(
  home: string,
  version: string,
  timeoutMs: number,
  options: { until?: () => boolean; sleep?: (ms: number) => Promise<void> } = {}
): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ready = readyService(home)
    if (ready?.version === version) return ready.pid
    if (Date.now() >= deadline || options.until?.()) return undefined
    await (options.sleep ?? defaultSleep)(POLL_MS)
  }
}

/** Whether process `pid` still runs. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Restarts the service of `home` through the launcher, which now starts the version it was switched to. Under
 * systemd the unit restarts; otherwise the service is asked to stop cleanly and started again, detached, with the
 * same home. Resolves once the restart was asked for; `waitForVersion` observes the result.
 */
export async function restartService(input: {
  home: string
  install: Pick<LinuxInstall, 'launcher' | 'flavor'>
  supervisor: Supervisor
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  const env = input.env ?? process.env
  if (input.supervisor === 'none') return
  if (input.supervisor === 'systemd') {
    // The unit may have been pointed at the launcher (`pointUnitAtLauncher`).
    await runCommand('systemctl', ['--user', 'daemon-reload']).catch(() => undefined)
    const result = await runCommand('systemctl', ['--user', 'restart', SYSTEMD_SERVICE_NAME])
    if (result.code !== 0) throw new Error(`systemctl --user restart ${SYSTEMD_SERVICE_NAME} failed: ${result.stderr.trim() || `exit ${result.code}`}`)
    return
  }
  const stopped = await stopRunningDaemon(input.home, { reason: 'self-update', timeoutMs: STOP_TIMEOUT_MS, intervalMs: POLL_MS })
  if (stopped.kind === 'timeout') throw new Error(`The service (pid ${stopped.pid}) did not stop within ${STOP_TIMEOUT_MS / 1000} s.`)
  if (stopped.kind === 'unreadable') throw new Error('The service holds the home but its owner cannot be read.')
  startDetached(input.home, input.install, env)
}

/** Starts `launcher service run` for `home`, outside this process, with its output in the service's log. */
function startDetached(home: string, install: Pick<LinuxInstall, 'launcher' | 'flavor'>, env: NodeJS.ProcessEnv): void {
  const log = join(home, 'logs', 'daemon.log')
  mkdirSync(dirname(log), { recursive: true })
  const fd = openSync(log, 'a')
  try {
    // The launcher adds `--cli` for the full package and the display switches itself.
    const child = spawn(install.launcher, ['service', 'run'], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...childEnvironment(env), MOUSSE_HOME: home }
    })
    child.unref()
  } finally {
    closeSync(fd)
  }
}

/**
 * Starts the handoff outside this service, so it outlives the service's stop: under systemd a transient user unit
 * (`systemd-run`), otherwise a detached process. It runs this same program (the version switched away from, still on
 * disk) as `update handoff`.
 */
export async function spawnHandoff(input: {
  home: string
  install: LinuxInstall
  from: string
  to: string
  kind: SwitchKind
  supervisor: Supervisor
  execPath?: string
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  const env = input.env ?? process.env
  const execPath = input.execPath ?? process.execPath
  const args = [
    ...cliArguments(input.install.flavor, env),
    'update',
    'handoff',
    '--home',
    input.home,
    '--root',
    input.install.root,
    '--launcher',
    input.install.launcher,
    '--exe',
    input.install.exe,
    '--from',
    input.from,
    '--to',
    input.to,
    '--kind',
    input.kind,
    '--supervisor',
    input.supervisor
  ]
  const childEnv: NodeJS.ProcessEnv = { ...childEnvironment(env), MOUSSE_HOME: input.home }
  if (input.supervisor === 'systemd') {
    const unit = `mousse-update-${Date.now().toString(36)}`
    // A transient unit starts with the user manager's environment, not this one: what the handoff reads is passed on.
    const setenv = Object.keys(childEnv)
      .filter((key) => ['MOUSSE_HOME', 'ELECTRON_DISABLE_SANDBOX', 'HOME', 'PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].includes(key) || /^MOUSSE_(NET_)?UPDATE_/u.test(key))
      .filter((key) => childEnv[key])
      .map((key) => `--setenv=${key}=${childEnv[key]}`)
    const result = await runCommand('systemd-run', ['--user', '--collect', '--quiet', `--unit=${unit}`, ...setenv, '--', execPath, ...args])
    if (result.code !== 0) throw new Error(`systemd-run failed: ${result.stderr.trim() || `exit ${result.code}`}`)
    return
  }
  const log = join(input.home, 'logs', 'update-handoff.log')
  mkdirSync(dirname(log), { recursive: true })
  const fd = openSync(log, 'a')
  try {
    const child = spawn(execPath, args, { detached: true, stdio: ['ignore', fd, fd], env: childEnv })
    child.unref()
  } finally {
    closeSync(fd)
  }
}

/**
 * The handoff: restarts the service on the version the launcher was switched to and waits for it to report ready on
 * that version. When it does not within `timeoutMs`, the launcher goes back to `from`, the service restarts again and
 * the journal says why. Either way the install lock is let go. Returns the reason when it rolled back.
 */
export async function runHandoff(input: {
  home: string
  install: LinuxInstall
  from: string
  to: string
  kind: SwitchKind
  supervisor: Supervisor
  timeoutMs: number
  log?: (line: string) => void
  env?: NodeJS.ProcessEnv
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const log = input.log ?? ((line: string) => console.log(line))
  // The service that comes back settles a switch only once no handoff runs for it (`settleInterruptedSwitch`).
  const journal = readJournal(input.install.root)
  if (journal.pending?.from === input.from && journal.pending.to === input.to)
    writeJournal(input.install.root, { ...journal, pending: { ...journal.pending, handoff: process.pid } })
  let reason: string
  try {
    log(`Restarting the service on ${input.to} (${input.supervisor}).`)
    await restartService(input)
    if (input.supervisor === 'none') {
      settleSwitch(input.install, input.to)
      return { ok: true }
    }
    const pid = await waitForVersion(input.home, input.to, input.timeoutMs)
    if (pid !== undefined) {
      settleSwitch(input.install, input.to)
      log(`Mousse ${input.to} is ready (pid ${pid}).`)
      return { ok: true }
    }
    const seen = readyService(input.home)
    reason = seen
      ? `Mousse ${input.to} did not start; the service reported ${seen.version ?? 'no version'}.`
      : `Mousse ${input.to} did not report ready within ${Math.round(input.timeoutMs / 1000)} s.`
  } catch (error) {
    reason = `The restart failed: ${messageOf(error)}`
  } finally {
    clearGoneInstallFolderLock({ folder: input.install.root, directory: tmpdir() })
  }
  log(`${reason} Putting ${input.from} back.`)
  try {
    switchLauncher(input.install, input.from)
    await restartService(input)
    const pid = input.supervisor === 'none' ? undefined : await waitForVersion(input.home, input.from, input.timeoutMs)
    if (input.supervisor !== 'none' && pid === undefined) reason += ` ${input.from} did not come back either; check the service log.`
  } catch (error) {
    reason += ` Putting ${input.from} back failed too: ${messageOf(error)}`
  }
  settleSwitch(input.install, input.from, reason)
  log(reason)
  return { ok: false, reason }
}
