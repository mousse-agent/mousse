import { readFileSync, realpathSync } from 'node:fs'
import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { OWNER_BUSY_EXIT_CODE } from '../../cli/mmsRuntime'
import { atomicWriteFileSync } from '../data/AtomicFs'
import { StartupCommandError, formatManualCommand, runCommand } from './run'

export const SYSTEMD_SERVICE_NAME = 'mousse-mms'
export const SYSTEMD_UNIT_FILENAME = `${SYSTEMD_SERVICE_NAME}.service`

export function getSystemdUnitPath(homeDir: string): string {
  return path.posix.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_FILENAME)
}

const PLAIN_WORD = /^[A-Za-z0-9._/@+=:,-]+$/u

/**
 * One word of a unit's command line or `Environment=` setting, as systemd reads it back: as it is when it is plain,
 * else in double quotes with `\` and `"` escaped and `%` doubled (a specifier otherwise). A `$`, a control character
 * or a newline is refused: systemd would expand or split it.
 */
export function systemdWord(value: string): string {
  if (PLAIN_WORD.test(value)) return value
  if (/[$\u0000-\u001f\u007f]/u.test(value)) throw new Error(`A systemd unit can't hold ${JSON.stringify(value)}.`)
  return `"${value.replace(/[\\"]/gu, '\\$&').replace(/%/gu, '%%')}"`
}

/**
 * The first word of `ExecStart=`'s value and what surrounds it: its prefixes (`-`, `@`, `:`, `+`, `!`, `|`), the
 * program (unquoted, unescaped and with `%%` read as `%`, as systemd does) and the rest of the line as written.
 */
export function parseExecStart(value: string): { prefix: string; program: string; rest: string } | undefined {
  const prefix = /^[-@:+!|]*/u.exec(value)![0]
  let i = prefix.length
  let program = ''
  const quote = value[i] === '"' || value[i] === "'" ? value[i] : undefined
  if (quote) i++
  for (; i < value.length; i++) {
    const c = value[i]!
    if (quote ? c === quote : /\s/u.test(c)) {
      if (quote) i++
      break
    }
    if (c === '\\' && i + 1 < value.length) {
      const next = value[++i]!
      if (next === 'x' && /^[0-9A-Fa-f]{2}$/u.test(value.slice(i + 1, i + 3))) {
        program += String.fromCharCode(parseInt(value.slice(i + 1, i + 3), 16))
        i += 2
      } else program += next === 's' ? ' ' : next === 't' ? '\t' : next
      continue
    }
    if (c === '%' && value[i + 1] === '%') i++
    program += c
  }
  if (quote && value[i - 1] !== quote) return undefined
  return program ? { prefix, program, rest: value.slice(i) } : undefined
}

/**
 * For a service that runs from an AppImage: systemd stops only the service, which ends its agents and commands itself.
 * By default it stops the program that serves the AppImage's mount too, and the service crashes as its own files go, or
 * the mount stays behind dead. That program ends by itself. What a service that dies hard leaves, the next one ends
 * (`endLeftBehind`).
 */
const KILL_MODE = 'KillMode=process\n'

/**
 * Started again after a crash, but not when another service runs the home. `environment` adds
 * `Environment=` lines, e.g. the sandbox opt-out a headless Electron CLI needs. `appImage`: see `KILL_MODE`.
 */
export function buildSystemdUnitContent(
  cliPath: string,
  homeDir: string,
  environment: Record<string, string> = {},
  execArguments: readonly string[] = [],
  appImage = false
): string {
  const extra = Object.entries(environment)
    .map(([key, value]) => `Environment=${systemdWord(`${key}=${value}`)}
`)
    .join('')
  return `[Unit]
Description=Mousse Main Service
After=network.target

[Service]
ExecStart=${systemdWord(cliPath)} service run${execArguments.map((arg) => ` ${systemdWord(arg)}`).join('')}
Restart=on-failure
RestartPreventExitStatus=${OWNER_BUSY_EXIT_CODE}
${appImage ? KILL_MODE : ''}Environment=${systemdWord(`MOUSSE_HOME=${homeDir}`)}
${extra}
[Install]
WantedBy=default.target
`
}

export function buildSystemctlDaemonReloadArgs(): string[] {
  return ['--user', 'daemon-reload']
}

export function buildSystemctlEnableNowArgs(): string[] {
  return ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME]
}

export function buildSystemctlDisableArgs(): string[] {
  return ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME]
}

export function buildSystemctlIsEnabledArgs(): string[] {
  return ['--user', 'is-enabled', SYSTEMD_SERVICE_NAME]
}

export function buildSystemctlIsActiveArgs(): string[] {
  return ['--user', 'is-active', SYSTEMD_SERVICE_NAME]
}

export function buildSystemctlVersionArgs(): string[] {
  return ['--version']
}

async function assertSystemdAvailable(): Promise<void> {
  const versionResult = await runCommand('systemctl', buildSystemctlVersionArgs())
  if (versionResult.code !== 0) {
    const manual = formatManualCommand('systemctl', buildSystemctlVersionArgs())
    throw new StartupCommandError(
      'systemd is not available on this system (systemctl --version failed). Linux startup requires systemd user units.',
      `Verify systemd is installed:\n  ${manual}`
    )
  }
}

/**
 * `homeDir` is Mousse's data directory (it goes into `MOUSSE_HOME`). The unit file belongs under the
 * user's own home, where `systemctl --user` looks and where status and uninstall read it.
 */
export async function installLinuxSystemdStartup(
  cliPath: string,
  homeDir: string,
  environment: Record<string, string> = {},
  userHome: string = os.homedir(),
  execArguments: readonly string[] = []
): Promise<void> {
  await assertSystemdAvailable()

  const unitPath = getSystemdUnitPath(userHome)
  const unitDir = path.posix.dirname(unitPath)
  await fs.mkdir(unitDir, { recursive: true })
  await fs.writeFile(unitPath, buildSystemdUnitContent(cliPath, homeDir, environment, execArguments, Boolean(process.env.APPIMAGE)), 'utf8')

  const reloadArgs = buildSystemctlDaemonReloadArgs()
  const reloadResult = await runCommand('systemctl', reloadArgs)
  if (reloadResult.code !== 0) {
    throw new StartupCommandError(
      `Wrote ${unitPath} but systemctl daemon-reload failed: ${reloadResult.stderr.trim() || 'unknown error'}`,
      formatManualCommand('systemctl', reloadArgs)
    )
  }

  const enableArgs = buildSystemctlEnableNowArgs()
  const enableResult = await runCommand('systemctl', enableArgs)
  if (enableResult.code !== 0) {
    throw new StartupCommandError(
      `Wrote ${unitPath} but systemctl enable --now failed: ${enableResult.stderr.trim() || 'unknown error'}`,
      formatManualCommand('systemctl', enableArgs)
    )
  }
}

/**
 * Whether the installed user unit runs the service of `homeDir`: its `Environment=` names that home, as
 * `buildSystemdUnitContent` writes it. `userHome` is where `systemctl --user` reads the unit from.
 */
export function systemdUnitRunsHome(homeDir: string, userHome: string = os.homedir()): boolean {
  let text: string
  try {
    text = readFileSync(getSystemdUnitPath(userHome), 'utf8')
  } catch {
    return false
  }
  const want = path.posix.resolve(homeDir)
  return text.split(/\r?\n/u).some((entry) => {
    const line = entry.trim()
    if (!line.startsWith('Environment=')) return false
    const setting = unquoteSystemdWord(line.slice('Environment='.length))
    return setting?.startsWith('MOUSSE_HOME=') === true && path.posix.resolve(setting.slice('MOUSSE_HOME='.length)) === want
  })
}

/** One `Environment=` setting as `systemdWord` wrote it: as it is when plain, else unquoted and unescaped. */
function unquoteSystemdWord(value: string): string | undefined {
  if (!value.startsWith('"')) return /\s/u.test(value) ? undefined : value
  if (value.length < 2 || !value.endsWith('"')) return undefined
  return value.slice(1, -1).replace(/\\([\\"])/gu, '$1').replace(/%%/gu, '%')
}

/**
 * Adds `KILL_MODE` to a unit from before it was written there. A `KillMode=` of the person's own stands, in the unit or
 * in a drop-in, which systemd reads after it.
 */
export function addKillMode(userHome: string = os.homedir()): void {
  try {
    const unitPath = realpathSync(getSystemdUnitPath(userHome))
    const text = readFileSync(unitPath, 'utf8')
    if (/^\s*KillMode\s*=/mu.test(text)) return
    const added = text.replace(/^\[Service\]\s*?\n/mu, `$&${KILL_MODE}`)
    if (added !== text) atomicWriteFileSync(unitPath, added)
  } catch {
    // Kept somewhere Mousse can't write: the unit runs as it is.
  }
}

/**
 * Starts the user unit, as the desktop app does when no service runs and the unit runs its home: the service then
 * starts the way it always does (the unit's environment, its restarts), and never as a second copy of the app's own
 * beside the unit's. The unit is read again first, and one that stopped after failing too often is let start again. False when `systemctl`
 * refused or is missing.
 */
export async function startLinuxSystemdService(
  run: typeof runCommand = runCommand
): Promise<{ ok: boolean; detail?: string }> {
  if (process.env.APPIMAGE) addKillMode()
  try {
    // An update may have pointed the unit at another program: systemd starts what it last loaded until a reload.
    await run('systemctl', buildSystemctlDaemonReloadArgs()).catch(() => undefined)
    await run('systemctl', ['--user', 'reset-failed', SYSTEMD_SERVICE_NAME]).catch(() => undefined)
    const result = await run('systemctl', ['--user', 'start', SYSTEMD_SERVICE_NAME])
    return result.code === 0 ? { ok: true } : { ok: false, detail: result.stderr.trim() || `exit ${result.code}` }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The same start for an app that is about to quit: one program of its own does all of it. It gets no window and no
 * answer, so whoever needs the service still starts it as above, which changes nothing once it runs.
 */
export function startLinuxSystemdServiceDetached(env: NodeJS.ProcessEnv): void {
  addKillMode()
  const steps = [buildSystemctlDaemonReloadArgs(), ['--user', 'reset-failed', SYSTEMD_SERVICE_NAME], ['--user', 'start', SYSTEMD_SERVICE_NAME]]
  // eslint-disable-next-line mousse/no-console-window -- Linux only.
  const child = spawn('/bin/sh', ['-c', steps.map((args) => `systemctl ${args.join(' ')}`).join('; ')], { detached: true, stdio: 'ignore', env })
  child.on('error', () => undefined)
  child.unref()
}

export async function uninstallLinuxSystemdStartup(homeDir: string): Promise<void> {
  await assertSystemdAvailable()

  const disableArgs = buildSystemctlDisableArgs()
  await runCommand('systemctl', disableArgs)

  const unitPath = getSystemdUnitPath(homeDir)
  try {
    await fs.unlink(unitPath)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code !== 'ENOENT') {
      throw error
    }
  }

  const reloadArgs = buildSystemctlDaemonReloadArgs()
  const reloadResult = await runCommand('systemctl', reloadArgs)
  if (reloadResult.code !== 0) {
    throw new StartupCommandError(
      `Removed unit file but systemctl daemon-reload failed: ${reloadResult.stderr.trim() || 'unknown error'}`,
      formatManualCommand('systemctl', reloadArgs)
    )
  }
}

export async function linuxSystemdStartupStatus(homeDir: string): Promise<{
  installed: boolean
  detail: string
}> {
  const unitPath = getSystemdUnitPath(homeDir)
  let unitExists = false
  try {
    await fs.access(unitPath)
    unitExists = true
  } catch {
    unitExists = false
  }

  const versionResult = await runCommand('systemctl', buildSystemctlVersionArgs())
  if (versionResult.code !== 0) {
    return {
      installed: unitExists,
      detail: unitExists
        ? `Unit file exists at ${unitPath}, but systemd is unavailable`
        : 'systemd is not available on this system'
    }
  }

  const [enabledResult, activeResult] = await Promise.all([
    runCommand('systemctl', buildSystemctlIsEnabledArgs()),
    runCommand('systemctl', buildSystemctlIsActiveArgs())
  ])

  const enabled = enabledResult.code === 0
  const active = activeResult.code === 0
  const installed = unitExists && enabled

  if (installed) {
    const activeDetail = active ? 'active' : 'inactive'
    return {
      installed: true,
      detail: `systemd user unit ${SYSTEMD_SERVICE_NAME} is enabled (${activeDetail}); unit file at ${unitPath}`
    }
  }

  if (unitExists) {
    return {
      installed: false,
      detail: `Unit file exists at ${unitPath} but service is not enabled`
    }
  }

  return {
    installed: false,
    detail: `Not installed (no unit file at ${unitPath})`
  }
}
