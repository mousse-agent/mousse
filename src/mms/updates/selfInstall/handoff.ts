import { spawn, type SpawnOptions } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { resolveRuntimeStatus } from '../../../cli/mmsRuntime'
import { stopRunningDaemon } from '../../../cli/daemonShutdown'
import { installFolderLockPath, takeOverInstallFolderLock } from '../../../main/updates/installFolderLock'
import { runCommand } from '../../startup/run'
import { WINDOWS_TASK_NAME } from '../../startup/windows'
import { fileSha256, readReleaseRecord } from './integrity'
import { childEnvironment, keepUnsettled, lockDirectory, lockFolderOf, messageOf, runProgram, settleSwitch } from './installer'
import { cliArguments } from './linuxInstaller'
import { launcherTarget, readJournal, switchLauncher, writeJournal, type SwitchKind } from './linuxLayout'
import { checkBundle, MacSignature, swapBundle } from './macInstaller'
import { describeSupervisor, type InstallTarget, type Supervisor } from './target'
import { INSTALLED_HANDOFF, installedHandoffScript, psQuote, swapPortable, winArg, WinInstalledInstaller, winSetupAssetName } from './winInstaller'

const POLL_MS = 500
const STOP_TIMEOUT_MS = 90_000
/** How long the handoff waits for the commands that started it (they hold a Windows program's file) to end. */
const CALLERS_WAIT_MS = 60_000
/** The scheduled task a Windows handoff runs in, outside the service and the task that started it. */
export const WINDOWS_HANDOFF_TASK = 'MousseUpdateHandoff'
const LAUNCHD_LABEL = /^[A-Za-z0-9._-]{1,200}$/u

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

/** Waits up to `timeoutMs` for every one of `pids` to end. */
export async function waitForExit(pids: readonly number[], timeoutMs = CALLERS_WAIT_MS, sleep = defaultSleep): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (pids.some((pid) => pid !== process.pid && processAlive(pid)) && Date.now() < deadline) await sleep(POLL_MS)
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

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
  return norm(a) === norm(b)
}

/**
 * The launchd job `label` of this user, when it starts this install's executable (`Contents/MacOS/Mousse` or the old
 * `Contents/Resources/mousse-cli` shim of `target.app`) and runs `pid` now: only then does `launchctl kickstart`
 * start this service again.
 */
export async function launchdJobRuns(
  label: string,
  target: Extract<InstallTarget, { platform: 'darwin' }>,
  pid?: number,
  run: typeof runCommand = runCommand
): Promise<boolean> {
  if (!LAUNCHD_LABEL.test(label)) return false
  const printed = await run('launchctl', ['print', `gui/${userInfo().uid}/${label}`]).catch(() => undefined)
  if (printed?.code !== 0) return false
  return (
    launchdPrintMatches(printed.stdout, join(target.app, 'Contents', 'MacOS', 'Mousse'), pid) ||
    launchdPrintMatches(printed.stdout, join(target.app, 'Contents', 'Resources', 'mousse-cli'), pid)
  )
}

/** Whether `launchctl print` shows a job whose program is `cli` (and, when given, whose pid is `pid`). */
export function launchdPrintMatches(printed: string, cli: string, pid?: number): boolean {
  const program = /^\s*program = (.+)$/mu.exec(printed)?.[1]?.trim()
  const firstArgument = /^\s*arguments = \{\s*\n\s*(.+)$/mu.exec(printed)?.[1]?.trim()
  if (program !== cli && firstArgument !== cli) return false
  return pid === undefined || new RegExp(`^\\s*pid = ${pid}$`, 'mu').test(printed)
}

/** The `MousseMMS` scheduled task: what it runs, the home this user's environment gives it, and who it runs. */
export interface WindowsTask {
  execute: string
  arguments: string
  userHome?: string
  /** Whether the task is running now and its process is the service `servicePid`, or an ancestor of it. */
  runsService?: boolean
}

/**
 * Reads the `MousseMMS` task. With `servicePid`, also whether that service is the task's own: the task is running and
 * its process (`IRunningTask.EnginePID`) is the service or one of its parents (`mousse-cli.cmd` runs it under cmd).
 */
export async function windowsTask(name = WINDOWS_TASK_NAME, servicePid?: number): Promise<WindowsTask | undefined> {
  const script = [
    `$t = Get-ScheduledTask -TaskName ${psQuote(name)} -ErrorAction Stop | Select-Object -First 1`,
    '$a = $t.Actions | Select-Object -First 1',
    "$h = [Environment]::GetEnvironmentVariable('MOUSSE_HOME', 'User')",
    '$owns = $false',
    `$p = ${servicePid && Number.isInteger(servicePid) && servicePid > 0 ? servicePid : 0}`,
    'if ($p -gt 0) { $s = New-Object -ComObject Schedule.Service; $s.Connect(); $path = $t.TaskPath + $t.TaskName',
    '  $engines = @($s.GetRunningTasks(0) | Where-Object { $_.Path -eq $path } | ForEach-Object { [int]$_.EnginePID })',
    '  for ($i = 0; $i -lt 8 -and $p -gt 0; $i++) { if ($engines -contains $p) { $owns = $true; break }; $p = [int](Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId } }',
    'ConvertTo-Json -Compress @{ execute = [string]$a.Execute; arguments = [string]$a.Arguments; userHome = $h; owns = $owns }'
  ].join('\n')
  const out = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).catch(() => undefined)
  if (out?.code !== 0) return undefined
  try {
    const value = JSON.parse(out.stdout.trim()) as { execute?: unknown; arguments?: unknown; userHome?: unknown; owns?: unknown }
    if (typeof value.execute !== 'string' || !value.execute) return undefined
    return {
      execute: value.execute,
      arguments: typeof value.arguments === 'string' ? value.arguments : '',
      ...(typeof value.userHome === 'string' && value.userHome ? { userHome: value.userHome } : {}),
      ...(servicePid ? { runsService: value.owns === true } : {})
    }
  } catch {
    return undefined
  }
}

/** The words of a task's arguments (Task Scheduler passes them as written; quotes group). */
function taskWords(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|(\S+)/gu)].map((m) => (m[1] ?? m[2])!)
}

/**
 * Whether the scheduled task starts this install's service for `home`, and nothing else: its program is the portable
 * file itself, or the installed app's `mousse-cli.cmd`/`mousse-cli.exe` (or `Mousse.exe --cli`) in its folder; its
 * arguments are exactly `service run`, with at most `--home <home>`; and its home (`--home`, else this user's
 * `MOUSSE_HOME`, else `~/.mousse`) is `home`. A task that opens the desktop app, runs another command or another home
 * is someone else's and is never run.
 */
export function taskStartsThis(task: Pick<WindowsTask, 'execute' | 'arguments' | 'userHome'>, target: InstallTarget, home: string, userHome = homedir()): boolean {
  if (target.platform !== 'win32') return false
  const program = task.execute.replace(/^"(.*)"$/u, '$1')
  const name = win32.basename(program).toLowerCase()
  const ours =
    target.shape === 'portable'
      ? sameWindowsPath(program, target.exe)
      : sameWindowsPath(win32.dirname(program), target.installDir) && ['mousse-cli.cmd', 'mousse-cli.exe', 'mousse.exe'].includes(name)
  if (!ours) return false
  let words = taskWords(task.arguments)
  if (target.shape === 'installed' && name === 'mousse.exe') {
    if (words[0] !== '--cli') return false
    words = words.slice(1)
  }
  if (words[0] !== 'service' || words[1] !== 'run') return false
  const rest = words.slice(2)
  let taskHome: string
  if (rest.length === 0) taskHome = task.userHome ?? win32.join(userHome, '.mousse')
  else if (rest.length === 2 && rest[0] === '--home') taskHome = rest[1]!
  else if (rest.length === 1 && rest[0]!.startsWith('--home=')) taskHome = rest[0]!.slice('--home='.length)
  else return false
  return !!taskHome && sameWindowsPath(taskHome, home)
}

function sameWindowsPath(a: string, b: string): boolean {
  return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase()
}

/** Whether the task supervises the service of `home`: it runs exactly that service (`taskStartsThis`) and is running it now. */
export function supervisingTask(task: WindowsTask | undefined, target: InstallTarget, home: string, userHome = homedir()): boolean {
  return !!task?.runsService && taskStartsThis(task, target, home, userHome)
}

/** This service's supervisor, as it knows it from inside; started again by hand, it keeps its arguments and `home`. */
export async function ownSupervisor(home: string, target: InstallTarget, env: NodeJS.ProcessEnv = process.env): Promise<Supervisor> {
  if (process.platform === 'linux' && env.INVOCATION_ID) {
    const unit = await systemdUnitByMainPid(process.pid)
    if (unit) return { kind: 'systemd', unit }
  }
  const label = env.XPC_SERVICE_NAME
  if (process.platform === 'darwin' && target.platform === 'darwin' && label && (await launchdJobRuns(label, target))) return { kind: 'launchd', label }
  if (process.platform === 'win32') {
    // Only the task that started this very service runs it again; otherwise this service restarts itself as it runs.
    if (supervisingTask(await windowsTask(WINDOWS_TASK_NAME, process.pid), target, home)) return { kind: 'task', name: WINDOWS_TASK_NAME }
  }
  const args = serviceArguments()
  return { kind: 'process', args: args.includes('--home') || args.some((arg) => arg.startsWith('--home=')) ? args : [...args, '--home', home] }
}

/**
 * The supervisor of the service of `home`, from outside it (`mousse-cli update rollback`). A service nobody supervises
 * starts again for the same home, named explicitly: its own command line can't be read from outside, since Chromium
 * rewrites what `/proc/<pid>/cmdline` shows.
 */
export async function detectSupervisor(home: string, target?: InstallTarget): Promise<Supervisor> {
  const status = resolveRuntimeStatus(home)
  const pid = status.record?.pid ?? status.owner?.record?.pid
  if (!status.running || !pid) return { kind: 'none' }
  const again: Supervisor = { kind: 'process', args: ['service', 'run', '--home', home] }
  if (process.platform === 'linux') {
    const unit = await systemdUnitByMainPid(pid)
    return unit ? { kind: 'systemd', unit } : again
  }
  if (process.platform === 'darwin' && target?.platform === 'darwin') {
    const listed = await runCommand('launchctl', ['list']).catch(() => undefined)
    const label = listed?.stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/u))
      .find((row) => Number(row[0]) === pid)?.[2]
    if (label && (await launchdJobRuns(label, target, pid))) return { kind: 'launchd', label }
  }
  if (process.platform === 'win32' && target) {
    if (supervisingTask(await windowsTask(WINDOWS_TASK_NAME, pid), target, home)) return { kind: 'task', name: WINDOWS_TASK_NAME }
  }
  return again
}

// ---------------------------------------------------------------------------- what starts

/**
 * Whether what starts the service of `target` now is `version`: the Linux launcher names it; the Mac bundle at its
 * path is the kept bundle of `version` (the same sealed resources); the portable file is the kept copy byte for byte.
 * An installed Windows app is confirmed by its handoff script (`Confirm`).
 */
export async function pointsAt(target: InstallTarget, version: string): Promise<boolean> {
  try {
    switch (target.platform) {
      case 'linux': {
        const text = readFileSync(target.launcher, 'utf8')
        const named = launcherTarget(text)
        return !!named && samePath(named.directory, join(target.root, version))
      }
      case 'darwin': {
        const seal = (app: string) => readFileSync(join(app, 'Contents', '_CodeSignature', 'CodeResources'))
        return seal(target.app).equals(seal(join(target.root, version, 'Mousse.app')))
      }
      case 'win32': {
        if (target.shape !== 'portable') return false
        const record = readReleaseRecord(join(target.root, version))
        return !!record && record.version === version && (await fileSha256(target.exe)) === record.sha256
      }
    }
  } catch {
    return false
  }
}

/** What a launcher (Linux) names now: never pruned while it does. */
export function pointerVersion(target: InstallTarget): string | undefined {
  if (target.platform !== 'linux') return undefined
  try {
    const named = launcherTarget(readFileSync(target.launcher, 'utf8'))
    return named ? basename(named.directory) : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------- stop, switch, start

/** The program that starts the service of `target` (a launcher, the bundle's CLI, the portable or installed program). */
export function serviceProgram(target: InstallTarget): { command: string; prefix: string[] } {
  switch (target.platform) {
    case 'linux':
      // The launcher adds `--cli` for the full package and the display switches itself.
      return { command: target.launcher, prefix: [] }
    case 'darwin':
      return { command: join(target.app, 'Contents', 'Resources', 'mousse-cli'), prefix: [] }
    case 'win32':
      return target.shape === 'portable' ? { command: target.exe, prefix: [] } : { command: join(target.installDir, 'Mousse.exe'), prefix: ['--cli'] }
  }
}

/**
 * Starts a program outside this process and its group, so it outlives this one and its supervisor's stop. Resolves
 * once it started; a program that can't start rejects here instead of failing unseen.
 */
export function startDetached(command: string, args: string[], options: { env: NodeJS.ProcessEnv; log: string }): Promise<number> {
  mkdirSync(dirname(options.log), { recursive: true })
  const fd = openSync(options.log, 'a')
  return new Promise<number>((resolve, reject) => {
    // Its own session elsewhere, so the service's stop does not end it. On Windows a child outlives its parent anyway,
    // and a detached one would have no console, so every console program it starts would open a visible window.
    const spawnOptions: SpawnOptions = { detached: process.platform !== 'win32', stdio: ['ignore', fd, fd], env: options.env, windowsHide: true }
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
      const program = serviceProgram(target)
      await startDetached(program.command, [...program.prefix, ...supervisor.args], {
        env: { ...childEnvironment(env), MOUSSE_HOME: home },
        log: join(home, 'logs', 'daemon.log')
      })
    }
  }
}

/** A switch made by `switchTo`: `commit` once the version came up; `undo` puts back exactly what was there. */
export interface Switched {
  commit(): void
  undo?: () => Promise<void>
}

/**
 * Makes `version` the one that starts (the service must be stopped, except on Linux, where only a launcher changes):
 * the launcher rewritten in one rename; the Mac bundle exchanged in one call with a checked clone of the kept one; the
 * portable file replaced in one rename by its checked kept copy.
 */
export async function switchTo(target: InstallTarget, version: string, env: NodeJS.ProcessEnv): Promise<Switched> {
  switch (target.platform) {
    case 'linux': {
      const before = switchLauncher({ root: target.root, launcher: target.launcher }, version)
      return { commit: () => undefined, ...(before ? { undo: async () => void switchLauncher({ root: target.root, launcher: target.launcher }, before) } : {}) }
    }
    case 'darwin': {
      const signature = new MacSignature(target.app, runProgram, env)
      // The clone about to be swapped in is checked against the record of the bundle prepare checked: no network.
      const check = async (bundle: string) => {
        const record = readReleaseRecord(join(target.root, version))
        if (!record || record.version !== version) throw new Error(`Mousse ${version} in ${target.root} has no record of the bundle that was checked.`)
        await checkBundle(bundle, record, signature)
      }
      return swapBundle(target, version, { env, check })
    }
    case 'win32':
      if (target.shape === 'portable') {
        await swapPortable(target, version)
        return { commit: () => undefined }
      }
      throw new Error('An installed Windows app switches through its setup program (installedHandoffScript).')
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
      if (target.shape === 'portable') return { command: join(target.root, from, basename(target.exe)), prefix: [] }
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
  /** The process that holds the install lock now (the service or the command that asked); the handoff takes it over. */
  lockHolder: number
  /** Commands that started the switch and hold a Windows program's file: waited for before anything is replaced. */
  waitPids?: number[]
  env?: NodeJS.ProcessEnv
}

/** What the handoff reads when it starts from a file (`update handoff --input`), as on Windows. */
export function handoffInputFile(target: InstallTarget): string {
  return join(target.root, 'handoff-input.json')
}

/** The environment a handoff started outside this process needs from this one. */
function passedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env))
    if (value && (key === 'ELECTRON_DISABLE_SANDBOX' || /^MOUSSE_(NET_)?UPDATE_/u.test(key))) out[key] = value
  return out
}

/**
 * Starts the handoff outside the process that asked, so it outlives the service's stop and the command's exit:
 * under systemd a transient user unit (`systemd-run`); on Windows a scheduled task of this user
 * (`MousseUpdateHandoff`: outside the service's process tree and the task that started it) running a PowerShell
 * script in `root`; elsewhere a detached process of its own session.
 */
export async function spawnHandoff(input: HandoffInput): Promise<void> {
  const env = input.env ?? process.env
  const childEnv: NodeJS.ProcessEnv = { ...childEnvironment(env), MOUSSE_HOME: input.home }
  const log = join(input.home, 'logs', 'update-handoff.log')
  const { target } = input
  if (target.platform === 'win32') {
    const script = join(target.root, INSTALLED_HANDOFF.script)
    if (target.shape === 'installed') {
      const setups = new WinInstalledInstaller(target, input.from)
      // A result left from a switch settled before (the journal held none pending when this one was journaled).
      rmSync(join(target.root, INSTALLED_HANDOFF.result), { force: true })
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
          setupToSha256: setups.setupSha256(input.to),
          setupFrom: join(target.root, input.from, winSetupAssetName(input.from, target.arch)),
          setupFromSha256: setups.setupSha256(input.from),
          supervisor: input.supervisor,
          timeoutMs: input.timeoutMs,
          lockPath: installFolderLockPath(lockDirectory(), lockFolderOf(target)),
          lockHolder: input.lockHolder,
          ...(input.waitPids ? { waitPids: input.waitPids } : {}),
          env: passedEnvironment(env)
        })
      )
    } else {
      const program = handoffProgram(target, input.from, env)
      writeFileSync(handoffInputFile(target), JSON.stringify({ ...input, env: undefined, log }))
      writeFileSync(
        script,
        [
          '# mousse: update handoff (portable)',
          ...Object.entries(passedEnvironment(env)).map(([key, value]) => `$env:${key} = ${psQuote(value)}`),
          `$env:MOUSSE_HOME = ${psQuote(input.home)}`,
          // Not waited for: Windows PowerShell's -Wait waits for every process the handoff starts, the service too.
          `Start-Process -FilePath ${psQuote(program.command)} -ArgumentList ${psQuote(['update', 'handoff', '--input', handoffInputFile(target)].map(winArg).join(' '))} -WindowStyle Hidden`,
          ''
        ].join('\r\n')
      )
    }
    await launchOutside(script, childEnv, log)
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
    String(input.lockHolder),
    ...(input.waitPids?.length ? ['--wait-pids', input.waitPids.join(',')] : [])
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
 * Runs `script` from a scheduled task of this user, so it is no child of this process, of the service or of the
 * task that started the service (ending either does not end it). When Task Scheduler refuses, a detached process.
 */
async function launchOutside(script: string, env: NodeJS.ProcessEnv, log: string): Promise<void> {
  const command = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`
  if (command.length <= 261) {
    const created = await runCommand('schtasks', ['/Create', '/F', '/SC', 'ONCE', '/ST', '00:00', '/TN', WINDOWS_HANDOFF_TASK, '/TR', command]).catch(() => undefined)
    if (created?.code === 0) {
      const ran = await runCommand('schtasks', ['/Run', '/TN', WINDOWS_HANDOFF_TASK]).catch(() => undefined)
      if (ran?.code === 0) return
    }
  }
  await startDetached('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], { env, log })
}

/**
 * The handoff. It takes the install lock over from the process that asked (so nothing else switches meanwhile),
 * waits for the commands that asked to end, stops the service cleanly, switches to `to` (Linux switched its launcher
 * already), starts the service the way it ran and waits for it to report ready on `to`. When it does not within
 * `timeoutMs`, it puts `from` back the same way (the bundle swapped out is swapped back). The switch is settled only
 * once what starts is confirmed (`pointsAt`); otherwise it stays pending with the reason and both versions stay.
 */
export async function runHandoff(input: HandoffInput & { switched: boolean; log?: (line: string) => void }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const env = input.env ?? process.env
  const log = input.log ?? ((line: string) => console.log(line))
  const { target } = input
  const root = target.root
  const release = takeOverInstallFolderLock({ folder: lockFolderOf(target), directory: lockDirectory() }, input.lockHolder)
  if (!release) return { ok: false, reason: 'Another update of this install is under way.' }
  const settle = (running: string, reason?: string) => settleSwitch(root, running, reason, [pointerVersion(target)])
  try {
    // The service that comes back settles a switch only once no handoff runs for it (`settleInterruptedSwitch`).
    const journal = readJournal(root)
    if (journal.pending?.from === input.from && journal.pending.to === input.to)
      writeJournal(root, { ...journal, pending: { ...journal.pending, handoff: process.pid } })
    if (input.waitPids?.length) await waitForExit(input.waitPids)
    const running = input.supervisor.kind !== 'none'
    let switched: Switched | undefined
    let reason: string
    try {
      log(`Switching to ${input.to} (${describeSupervisor(input.supervisor)}).`)
      if (running) await stopService(input.home)
      if (!input.switched) switched = await switchTo(target, input.to, env)
      await startService(input.home, target, input.supervisor, env)
      const pid = running ? await waitForVersion(input.home, input.to, input.timeoutMs) : undefined
      if (running ? pid !== undefined : await pointsAt(target, input.to)) {
        switched?.commit()
        settle(input.to)
        log(running ? `Mousse ${input.to} is ready (pid ${pid}).` : `Mousse ${input.to} is installed; the service starts on it next time.`)
        return { ok: true }
      }
      const seen = readyService(input.home)
      reason = !running
        ? `What starts is not Mousse ${input.to} after the switch.`
        : seen
          ? `Mousse ${input.to} did not start; the service reported ${seen.version ?? 'no version'}.`
          : `Mousse ${input.to} did not report ready within ${Math.round(input.timeoutMs / 1000)} s.`
    } catch (error) {
      reason = `The switch failed: ${messageOf(error)}`
    }
    log(`${reason} Putting ${input.from} back.`)
    try {
      if (running) await stopService(input.home).catch(() => undefined)
      if (switched?.undo) await switched.undo()
      else if (!(await pointsAt(target, input.from))) await switchTo(target, input.from, env).then((back) => back.commit())
      await startService(input.home, target, input.supervisor, env)
      if (running && (await waitForVersion(input.home, input.from, input.timeoutMs)) === undefined)
        reason += ` ${input.from} did not come back either; check the service log.`
    } catch (error) {
      reason += ` Putting ${input.from} back failed too: ${messageOf(error)}`
    }
    if (await pointsAt(target, input.from)) settle(input.from, reason)
    else {
      keepUnsettled(root, reason)
      reason += ' Both versions are kept until what starts is confirmed.'
    }
    log(reason)
    return { ok: false, reason }
  } finally {
    release()
  }
}

/** What an installed Windows app's handoff script reported, when it finished. */
export function readHandoffResult(root: string): { from: string; to: string; result: string; reason?: string } | undefined {
  const path = join(root, INSTALLED_HANDOFF.result)
  if (!existsSync(path)) return undefined
  try {
    const value = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/u, '')) as Record<string, unknown>
    if (typeof value.from !== 'string' || typeof value.to !== 'string' || typeof value.result !== 'string') return undefined
    return { from: value.from, to: value.to, result: value.result, ...(typeof value.reason === 'string' && value.reason ? { reason: value.reason } : {}) }
  } catch {
    return undefined
  }
}

/** Whether an installed Windows app's handoff is still armed (its state file is there): it settles the switch itself. */
export function installedHandoffUnderway(root: string): boolean {
  return existsSync(join(root, INSTALLED_HANDOFF.state))
}
