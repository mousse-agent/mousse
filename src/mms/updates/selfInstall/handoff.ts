import { spawn, type SpawnOptions } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveRuntimeStatus } from '../../../cli/mmsRuntime'
import { stopRunningDaemon } from '../../../cli/daemonShutdown'
import { installFolderLockPath, takeOverInstallFolderLock } from '../../../main/updates/installFolderLock'
import { runCommand } from '../../startup/run'
import { MACOS_LABEL } from '../../startup/macos'
import { WINDOWS_TASK_NAME } from '../../startup/windows'
import { childEnvironment, messageOf, settleSwitch } from './installer'
import { cliArguments } from './linuxInstaller'
import { readJournal, switchLauncher, writeJournal, type SwitchKind } from './linuxLayout'
import { swapBundle } from './macInstaller'
import { describeSupervisor, type InstallTarget, type Supervisor } from './target'
import { installedHandoffScript, swapPortable, winSetupAssetName } from './winInstaller'

const POLL_MS = 500
const STOP_TIMEOUT_MS = 90_000

// ---------------------------------------------------------------------------- the service now

/** The pid of the ready service of `home` and its version; undefined while none is ready. */
export function readyService(home: string): { pid: number; version?: string } | undefined {
  const status = resolveRuntimeStatus(home)
  if (!status.running || !status.record) return undefined
  return { pid: status.record.pid, version: status.owner?.record?.version ?? status.record.version }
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

/** The systemd user unit process `pid` runs in (any name), from its cgroup. */
export function systemdUnitOf(pid: number | 'self'): string | undefined {
  try {
    const cgroup = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    const match = /\/user@\d+\.service\/(?:[^/\n]+\.slice\/)*([^/\n]+\.service)$/mu.exec(cgroup)
    return match?.[1]
  } catch {
    return undefined
  }
}

/**
 * The systemd user unit whose main process is `pid`, whatever its name. The cgroup alone can't tell: the full package's
 * Electron moves itself into a scope of its own (`app-mousse-<pid>.scope`), while its unit still counts it as main.
 */
export async function systemdUnitByMainPid(pid: number): Promise<string | undefined> {
  const inCgroup = systemdUnitOf(pid)
  if (inCgroup) return inCgroup
  const listed = await runCommand('systemctl', ['--user', 'list-units', '--type=service', '--state=running', '--plain', '--no-legend', '--no-pager']).catch(() => undefined)
  const units = (listed?.code === 0 ? listed.stdout : '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/u)[0] ?? '')
    .filter((unit) => /^[A-Za-z0-9@._:-]+\.service$/u.test(unit))
  if (!units.length) return undefined
  const shown = await runCommand('systemctl', ['--user', 'show', '-p', 'Id', '-p', 'MainPID', ...units]).catch(() => undefined)
  if (shown?.code !== 0) return undefined
  for (const block of shown.stdout.split(/\n\s*\n/u)) {
    const id = /^Id=(.+)$/mu.exec(block)?.[1]?.trim()
    const main = Number(/^MainPID=(\d+)$/mu.exec(block)?.[1])
    if (id && main === pid) return id
  }
  return undefined
}

/** The service's own arguments from `service` on, to start it again the same way when nothing supervises it. */
export function serviceArguments(argv: readonly string[] = process.argv): string[] {
  const at = argv.indexOf('service')
  return at === -1 ? ['service', 'run'] : argv.slice(at).filter((arg) => arg !== '--cli' && !arg.startsWith('--ozone-platform') && arg !== '--disable-gpu' && !arg.startsWith('--password-store'))
}

/** This service's supervisor, as it knows it from inside; started again by hand, it keeps its arguments and `home`. */
export async function ownSupervisor(home: string, env: NodeJS.ProcessEnv = process.env): Promise<Supervisor> {
  if (process.platform === 'linux' && env.INVOCATION_ID) {
    const unit = await systemdUnitByMainPid(process.pid)
    if (unit) return { kind: 'systemd', unit }
  }
  if (process.platform === 'darwin' && env.XPC_SERVICE_NAME === MACOS_LABEL) return { kind: 'launchd', label: MACOS_LABEL }
  if (process.platform === 'win32' && (await windowsTaskExists())) return { kind: 'task', name: WINDOWS_TASK_NAME }
  const args = serviceArguments()
  return { kind: 'process', args: args.includes('--home') || args.some((arg) => arg.startsWith('--home=')) ? args : [...args, '--home', home] }
}

async function windowsTaskExists(): Promise<boolean> {
  const result = await runCommand('schtasks', ['/Query', '/TN', WINDOWS_TASK_NAME]).catch(() => undefined)
  return result?.code === 0
}

/**
 * The supervisor of the service of `home`, from outside it (`mousse-cli update rollback`). A service nobody supervises
 * starts again for the same home, named explicitly: its own command line can't be read from outside, since Chromium
 * rewrites what `/proc/<pid>/cmdline` shows.
 */
export async function detectSupervisor(home: string): Promise<Supervisor> {
  const status = resolveRuntimeStatus(home)
  const pid = status.record?.pid ?? status.owner?.record?.pid
  if (!status.running || !pid) return { kind: 'none' }
  const again: Supervisor = { kind: 'process', args: ['service', 'run', '--home', home] }
  if (process.platform === 'linux') {
    const unit = await systemdUnitByMainPid(pid)
    return unit ? { kind: 'systemd', unit } : again
  }
  if (process.platform === 'darwin') {
    const printed = await runCommand('launchctl', ['print', `gui/${userInfo().uid}/${MACOS_LABEL}`]).catch(() => undefined)
    if (printed?.code === 0 && new RegExp(`^\\s*pid = ${pid}$`, 'mu').test(printed.stdout)) return { kind: 'launchd', label: MACOS_LABEL }
  }
  if (process.platform === 'win32' && (await windowsTaskExists())) return { kind: 'task', name: WINDOWS_TASK_NAME }
  return again
}

// ---------------------------------------------------------------------------- stop, switch, start

/** The program that starts the service of `target` (a launcher, the bundle's CLI, the portable or installed program). */
export function serviceProgram(target: InstallTarget, env: NodeJS.ProcessEnv): { command: string; prefix: string[] } {
  switch (target.platform) {
    case 'linux':
      // The launcher adds `--cli` for the full package and the display switches itself.
      return { command: target.launcher, prefix: [] }
    case 'darwin':
      return { command: join(target.app, 'Contents', 'Resources', 'mousse-cli'), prefix: [] }
    case 'win32':
      return target.shape === 'portable'
        ? { command: target.exe, prefix: [] }
        : { command: join(target.installDir, 'Mousse.exe'), prefix: ['--cli'] }
  }
  void env
}

/**
 * Starts a program outside this process and its group, so it outlives this one and its supervisor's stop. Resolves
 * once it started; a program that can't start rejects here instead of failing unseen.
 */
export function startDetached(command: string, args: string[], options: { env: NodeJS.ProcessEnv; log: string }): Promise<number> {
  mkdirSync(dirname(options.log), { recursive: true })
  const fd = openSync(options.log, 'a')
  return new Promise<number>((resolve, reject) => {
    const spawnOptions: SpawnOptions = { detached: true, stdio: ['ignore', fd, fd], env: options.env, windowsHide: true }
    const child = spawn(command, args, spawnOptions)
    child.once('error', (error) => reject(new Error(`${command} could not start: ${error.message}`)))
    child.once('spawn', () => {
      child.unref()
      resolve(child.pid ?? 0)
    })
  }).finally(() => closeSync(fd))
}

/** Stops the service of `home` cleanly (it exits successfully, so no supervisor restarts it on its own). */
export async function stopService(home: string): Promise<void> {
  const stopped = await stopRunningDaemon(home, { reason: 'self-update', timeoutMs: STOP_TIMEOUT_MS, intervalMs: POLL_MS })
  if (stopped.kind === 'timeout') throw new Error(`The service (pid ${stopped.pid}) did not stop within ${STOP_TIMEOUT_MS / 1000} s.`)
  if (stopped.kind === 'unreadable') throw new Error('The service holds the home but its owner cannot be read.')
}

/** Starts the service of `home` again the way it ran. */
export async function startService(home: string, target: InstallTarget, supervisor: Supervisor, env: NodeJS.ProcessEnv): Promise<void> {
  switch (supervisor.kind) {
    case 'none':
      return
    case 'systemd': {
      // The unit may have been pointed at the launcher (`pointUnitAtLauncher`).
      await runCommand('systemctl', ['--user', 'daemon-reload']).catch(() => undefined)
      const result = await runCommand('systemctl', ['--user', 'start', supervisor.unit])
      if (result.code !== 0) throw new Error(`systemctl --user start ${supervisor.unit} failed: ${result.stderr.trim() || `exit ${result.code}`}`)
      return
    }
    case 'launchd': {
      const result = await runCommand('launchctl', ['kickstart', `gui/${userInfo().uid}/${supervisor.label}`])
      if (result.code !== 0) throw new Error(`launchctl kickstart ${supervisor.label} failed: ${result.stderr.trim() || `exit ${result.code}`}`)
      return
    }
    case 'task': {
      const result = await runCommand('schtasks', ['/Run', '/TN', supervisor.name])
      if (result.code !== 0) throw new Error(`schtasks /Run ${supervisor.name} failed: ${result.stderr.trim() || `exit ${result.code}`}`)
      return
    }
    case 'process': {
      const program = serviceProgram(target, env)
      await startDetached(program.command, [...program.prefix, ...supervisor.args], {
        env: { ...childEnvironment(env), MOUSSE_HOME: home },
        log: join(home, 'logs', 'daemon.log')
      })
    }
  }
}

/** Makes `version` the one that starts (the service must be stopped, except on Linux, where only a launcher changes). */
export async function switchTo(target: InstallTarget, version: string, env: NodeJS.ProcessEnv): Promise<void> {
  switch (target.platform) {
    case 'linux':
      switchLauncher({ root: target.root, launcher: target.launcher }, version)
      return
    case 'darwin':
      await swapBundle(target, version, env)
      return
    case 'win32':
      if (target.shape === 'portable') await swapPortable(target, version)
      else throw new Error('An installed Windows app switches through its setup program (installedHandoffScript).')
  }
}

// ---------------------------------------------------------------------------- the handoff

/** The program and arguments of `update handoff`, run from the version switched away from (never one it replaces). */
export function handoffProgram(target: InstallTarget, from: string, env: NodeJS.ProcessEnv): { command: string; prefix: string[] } {
  switch (target.platform) {
    case 'linux':
      return { command: join(target.root, from, 'squashfs-root', target.exe), prefix: cliArguments(target.flavor, env) }
    case 'darwin':
      return { command: join(target.root, from, 'Mousse.app', 'Contents', 'Resources', 'mousse-cli'), prefix: [] }
    case 'win32':
      if (target.shape === 'portable') return { command: join(target.root, from, target.exe.split(/[\\/]/u).pop()!), prefix: [] }
      throw new Error('An installed Windows app hands off to a PowerShell script.')
  }
}

export interface HandoffInput {
  home: string
  target: InstallTarget
  from: string
  to: string
  kind: SwitchKind
  supervisor: Supervisor
  timeoutMs: number
  /** The process that holds the install lock now (the service that asked); the handoff takes it over. */
  lockHolder: number
  env?: NodeJS.ProcessEnv
}

/**
 * Starts the handoff outside this service, so it outlives the service's stop: under systemd a transient user unit
 * (`systemd-run`), elsewhere a detached process (its own session on macOS, so the login agent's stop does not end it),
 * and for an installed Windows app a PowerShell script beside the kept setup programs.
 */
export async function spawnHandoff(input: HandoffInput): Promise<void> {
  const env = input.env ?? process.env
  const childEnv: NodeJS.ProcessEnv = { ...childEnvironment(env), MOUSSE_HOME: input.home }
  const log = join(input.home, 'logs', 'update-handoff.log')
  const { target } = input
  if (target.platform === 'win32' && target.shape === 'installed') {
    const script = join(target.root, `handoff-${Date.now().toString(36)}.ps1`)
    rmSync(join(target.root, 'handoff-result.json'), { force: true })
    writeFileSync(
      script,
      installedHandoffScript({
        home: input.home,
        root: target.root,
        installDir: target.installDir,
        from: input.from,
        to: input.to,
        kind: input.kind,
        setupTo: join(target.root, input.to, winSetupAssetName(input.to, target.arch)),
        setupFrom: join(target.root, input.from, winSetupAssetName(input.from, target.arch)),
        supervisor: input.supervisor,
        timeoutMs: input.timeoutMs,
        lockPath: installFolderLockPath(tmpdir(), target.root),
        lockHolder: input.lockHolder
      })
    )
    await startDetached('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], { env: childEnv, log })
    return
  }
  const program = handoffProgram(target, input.from, env)
  const args = [
    ...program.prefix,
    'update',
    'handoff',
    '--home',
    input.home,
    '--target',
    JSON.stringify(target),
    '--from',
    input.from,
    '--to',
    input.to,
    '--kind',
    input.kind,
    '--supervisor',
    JSON.stringify(input.supervisor),
    '--lock-holder',
    String(input.lockHolder)
  ]
  if (input.supervisor.kind === 'systemd') {
    const unit = `mousse-update-${Date.now().toString(36)}`
    // A transient unit starts with the user manager's environment, not this one: what the handoff reads is passed on.
    const setenv = Object.keys(childEnv)
      .filter((key) => ['MOUSSE_HOME', 'ELECTRON_DISABLE_SANDBOX', 'HOME', 'PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].includes(key) || /^MOUSSE_(NET_)?UPDATE_/u.test(key))
      .filter((key) => childEnv[key])
      .map((key) => `--setenv=${key}=${childEnv[key]}`)
    const result = await runCommand('systemd-run', ['--user', '--collect', '--quiet', `--unit=${unit}`, ...setenv, '--', program.command, ...args])
    if (result.code !== 0) throw new Error(`systemd-run failed: ${result.stderr.trim() || `exit ${result.code}`}`)
    return
  }
  await startDetached(program.command, args, { env: childEnv, log })
}

/**
 * The handoff. It takes the install lock over from the process that asked (so nothing else switches meanwhile), stops
 * the service cleanly, switches to `to` (Linux switched its launcher already), starts the service the way it ran and
 * waits for it to report ready on `to`. When it does not within `timeoutMs`, it puts `from` back the same way. The
 * journal records the result, and the lock is let go last.
 */
export async function runHandoff(input: HandoffInput & { switched: boolean; log?: (line: string) => void }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const env = input.env ?? process.env
  const log = input.log ?? ((line: string) => console.log(line))
  const root = input.target.root
  const release = takeOverInstallFolderLock({ folder: root, directory: tmpdir() }, input.lockHolder)
  if (!release) return { ok: false, reason: 'Another update of this install is under way.' }
  try {
    // The service that comes back settles a switch only once no handoff runs for it (`settleInterruptedSwitch`).
    const journal = readJournal(root)
    if (journal.pending?.from === input.from && journal.pending.to === input.to)
      writeJournal(root, { ...journal, pending: { ...journal.pending, handoff: process.pid } })
    const running = input.supervisor.kind !== 'none'
    let reason: string
    try {
      log(`Switching to ${input.to} (${describeSupervisor(input.supervisor)}).`)
      if (running) await stopService(input.home)
      if (!input.switched) await switchTo(input.target, input.to, env)
      await startService(input.home, input.target, input.supervisor, env)
      if (!running) {
        settleSwitch(root, input.to)
        return { ok: true }
      }
      const pid = await waitForVersion(input.home, input.to, input.timeoutMs)
      if (pid !== undefined) {
        settleSwitch(root, input.to)
        log(`Mousse ${input.to} is ready (pid ${pid}).`)
        return { ok: true }
      }
      const seen = readyService(input.home)
      reason = seen
        ? `Mousse ${input.to} did not start; the service reported ${seen.version ?? 'no version'}.`
        : `Mousse ${input.to} did not report ready within ${Math.round(input.timeoutMs / 1000)} s.`
    } catch (error) {
      reason = `The switch failed: ${messageOf(error)}`
    }
    log(`${reason} Putting ${input.from} back.`)
    try {
      if (running) await stopService(input.home).catch(() => undefined)
      await switchTo(input.target, input.from, env)
      await startService(input.home, input.target, input.supervisor, env)
      if (running && (await waitForVersion(input.home, input.from, input.timeoutMs)) === undefined)
        reason += ` ${input.from} did not come back either; check the service log.`
    } catch (error) {
      reason += ` Putting ${input.from} back failed too: ${messageOf(error)}`
    }
    settleSwitch(root, input.from, reason)
    log(reason)
    return { ok: false, reason }
  } finally {
    release()
  }
}

/** What an installed Windows app's handoff script reported, when it finished. */
export function readHandoffResult(root: string): { from: string; to: string; result: string; reason?: string } | undefined {
  const path = join(root, 'handoff-result.json')
  if (!existsSync(path)) return undefined
  try {
    const value = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/u, '')) as Record<string, unknown>
    if (typeof value.from !== 'string' || typeof value.to !== 'string' || typeof value.result !== 'string') return undefined
    return { from: value.from, to: value.to, result: value.result, ...(typeof value.reason === 'string' && value.reason ? { reason: value.reason } : {}) }
  } catch {
    return undefined
  }
}
