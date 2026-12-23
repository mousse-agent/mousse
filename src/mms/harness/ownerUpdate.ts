import { accessSync, constants, existsSync, realpathSync } from 'node:fs'
import { basename, delimiter, dirname, extname, join } from 'node:path'
import type { InstanceBinary } from '../../shared/harness/status'
import { resolveNpm } from './agents/install'
import { realPathOf } from './driver'
import { cliLaunch, type CliLaunch } from './cliConfig'
import { resolveCommand, searchFolders, withEnforced, type InstanceEnv } from './env'
import { runHarness } from './spawn'
import { terminalLines } from '../terminals/terminalText'

/** An update by the CLI's own installer can download a whole release; npm and brew may build. */
export const OWNER_UPDATE_TIMEOUT_MS = 10 * 60_000

/**
 * Whether an update leaves alone the file a running chat runs. On Linux and macOS a CLI's own installer
 * can keep each version in its own file and point the link on PATH at the new one (Claude Code's
 * `~/.local/bin/claude` -> `~/.local/share/claude/versions/2.1.300`): a running process keeps its file,
 * and the next one starts the new version. Anything else may be replaced in place under a running chat
 * (a package manager's folder), and on Windows a running program cannot be replaced at all.
 */
export function keepsRunningCopies(
  binary: Pick<InstanceBinary, 'path' | 'version' | 'owner'> | undefined,
  platform: NodeJS.Platform = process.platform,
  realpath: (path: string) => string | undefined = realPathOf
): boolean {
  if (platform === 'win32' || binary?.owner !== 'standalone' || !binary.path || !binary.version) return false
  const target = realpath(binary.path)
  return target !== undefined && target !== binary.path && target.split(/[\\/]/).includes(binary.version)
}

/** The program name without a Windows extension (`claude.exe` -> `claude`). */
function stem(path: string): string {
  const name = basename(path)
  return /^\.(exe|cmd|bat)$/i.test(extname(name)) ? name.slice(0, -extname(name).length) : name
}

/**
 * How to run an owner's update command (`HarnessDriver.updateCommand`): a fixed command line of
 * plain words. Its first word naming the CLI itself (`claude update`) runs the very executable the
 * instance runs, never another copy found on PATH; npm runs from the Node the executable's npm shim sits
 * beside on Windows (a version manager's Node: its global folder is the one to update), elsewhere
 * from the Node of the global prefix the executable is installed under (`<prefix>/lib/node_modules`),
 * else the way Mousse runs npm; anything else (brew) is looked up on the instance's PATH. `prefix` is
 * that global prefix, when npm runs from it.
 */
export function ownerUpdateLaunch(
  command: string,
  binary: Pick<InstanceBinary, 'path'> | undefined,
  env: Pick<InstanceEnv, 'env' | 'searchPath'>,
  platform: NodeJS.Platform = process.platform
): { launch: CliLaunch; args: string[]; prefix?: string } | undefined {
  const [program, ...args] = command.trim().split(/\s+/)
  if (!program) return undefined
  const own = binary?.path && stem(binary.path).toLowerCase() === program.toLowerCase() ? cliLaunch(binary.path) : undefined
  if (!own && program === 'scoop' && platform === 'win32') {
    const scoop = scoopLaunch(binary?.path, env, platform)
    return scoop ? { launch: scoop, args } : undefined
  }
  if (!own && program === 'npm') {
    const paired = npmOfPrefix(binary?.path, platform)
    if (paired) return { ...paired, args }
  }
  const launch = own ?? (program === 'npm' ? (npmBeside(binary?.path, platform) ?? resolveNpm(env, platform)) : resolveCommand(program, env, platform))
  return launch ? { launch, args } : undefined
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * npm of the global prefix the executable is installed under, run by that prefix's own Node: the
 * executable's path, or the file its link points to, sits in `<prefix>/lib/node_modules/…` (the
 * outermost one, for a package's nested vendor copy). Not on Windows, whose layout differs.
 */
function npmOfPrefix(path: string | undefined, platform: NodeJS.Platform): { launch: CliLaunch; prefix: string } | undefined {
  if (platform === 'win32' || !path) return undefined
  let real: string | undefined
  try {
    real = realpathSync(path)
  } catch {
    real = undefined
  }
  for (const candidate of [path, real]) {
    const at = candidate?.indexOf('/lib/node_modules/') ?? -1
    if (!candidate || at <= 0) continue
    const prefix = candidate.slice(0, at)
    const node = join(prefix, 'bin', 'node')
    const cli = join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (isExecutable(node) && existsSync(cli)) return { launch: { path: cli, command: node, args: [cli] }, prefix }
  }
  return undefined
}

/**
 * The command's environment: its PATH is the inherited one, then the login-shell folders Mousse
 * searched (so a `#!/usr/bin/env node` script finds its Node), with an npm prefix's `bin` first and
 * that prefix set for npm, so npm and the scripts it runs use the Node and global folder it updates.
 */
export function updateProcessEnv(env: InstanceEnv, prefix: string | undefined, platform: NodeJS.Platform = process.platform): InstanceEnv {
  const pathKey = Object.keys(env.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  const folders = searchFolders(env, platform)
  const path = (prefix ? [join(prefix, 'bin'), ...folders.filter((folder) => folder !== join(prefix, 'bin'))] : folders).join(platform === 'win32' ? ';' : delimiter)
  const vars = { ...env.env, [pathKey]: path }
  if (prefix) {
    for (const key of Object.keys(vars)) if (key.toLowerCase() === 'npm_config_prefix') delete vars[key]
    vars.npm_config_prefix = prefix
  }
  return { ...env, env: vars }
}

/**
 * npm as the Node it was installed with runs it: `node.exe` and its `node_modules\npm` beside the
 * executable's shim, as in the folder of an fnm, nvm-windows or plain Node install. Windows only.
 */
function npmBeside(path: string | undefined, platform: NodeJS.Platform): CliLaunch | undefined {
  if (platform !== 'win32' || !path) return undefined
  const folder = dirname(path)
  const node = join(folder, 'node.exe')
  const cli = join(folder, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return existsSync(node) && existsSync(cli) ? { path: cli, command: node, args: [cli] } : undefined
}

/**
 * Scoop's own script, run by PowerShell: `scoop.cmd` on PATH is no shim Mousse can read. Scoop's
 * folder is the one the executable sits in, else `SCOOP`, else `~/scoop`.
 */
function scoopLaunch(path: string | undefined, env: Pick<InstanceEnv, 'env' | 'searchPath'>, platform: NodeJS.Platform): CliLaunch | undefined {
  const fromPath = path ? /^(.*?[\\/]scoop)[\\/](?:shims|apps)[\\/]/i.exec(path)?.[1] : undefined
  const home = env.env.USERPROFILE ?? env.env.HOME
  const roots = [fromPath, env.env.SCOOP, home ? join(home, 'scoop') : undefined].filter((root): root is string => Boolean(root))
  const script = roots.map((root) => join(root, 'apps', 'scoop', 'current', 'bin', 'scoop.ps1')).find((candidate) => existsSync(candidate))
  const powershell = script ? resolveCommand('powershell', env, platform) : undefined
  return script && powershell ? { ...powershell, args: [...powershell.args, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script] } : undefined
}

/** The entry's environment with `overrides` set over it, also over the variables it enforces. */
export function withUpdateEnv(env: InstanceEnv, overrides: Record<string, string> | undefined): InstanceEnv {
  const names = Object.keys(overrides ?? {})
  if (!overrides || !names.length) return env
  const upper = new Set(names.map((name) => name.toUpperCase()))
  const enforced = env.enforced ? Object.fromEntries(Object.entries(env.enforced).filter(([name]) => !upper.has(name.toUpperCase()))) : undefined
  return { ...env, env: withEnforced(env.env, overrides), ...(enforced ? { enforced } : {}) }
}

/** WinGet's exit code when the package is not installed (`APPINSTALLER_CLI_ERROR_NO_APPLICATIONS_FOUND`). */
const WINGET_NOT_INSTALLED = [0x8a150014, 0x8a150014 - 0x1_0000_0000]

/** WinGet has no such package installed (removed since Mousse last checked): its update cannot run. */
export function wingetNotInstalled(command: string, code: number | null, output: string): boolean {
  if (!/^winget\s/i.test(command.trim())) return false
  return (code !== null && WINGET_NOT_INSTALLED.includes(code)) || /no installed package found matching input criteria/i.test(output)
}

/** WinGet's exit code when it has no newer version of the package yet (`APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE`). */
const WINGET_NO_UPGRADE = [0x8a15002b, 0x8a15002b - 0x1_0000_0000]

/** WinGet found no newer version, though Mousse's version check did: its package lags the release. */
export function wingetHasNoUpgrade(command: string, code: number | null, output: string): boolean {
  if (!/^winget\s/i.test(command.trim())) return false
  return (code !== null && WINGET_NO_UPGRADE.includes(code)) || /no (applicable|available) upgrade found|no newer package versions are available/i.test(output)
}

/**
 * The file an update could not replace because a program still had it open: WinGet's "remove:
 * Access is denied.: "<path>"", or npm's `EBUSY` on a path. Undefined for any other failure.
 */
export function lockedFile(output: string): string | undefined {
  const winget = /access is denied\.?:?\s*"([^"\r\n]+)"/i.exec(output)?.[1]
  const npm = /\bEBUSY\b[^\r\n]*?'([^'\r\n]+)'/.exec(output)?.[1]
  const path = winget ?? npm
  return path ? (path.split(/[\\/]/).pop() || undefined) : undefined
}

/**
 * The end of what the command printed, as plain lines: a terminal-style installer's colors and
 * redrawn spinners as the screen would show them, without blank lines or bare `│` gutters.
 */
function lastLines(text: string, max = 600): string {
  const trimmed = terminalLines(text).filter((line) => !/^[\s|│]*$/.test(line)).join('\n').trim()
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed
}

/**
 * Runs the owner's update command for an install Mousse did not make, and throws with what the
 * command printed when it fails. The caller checks the CLI again afterwards for its new version.
 */
export async function runOwnerUpdate(input: {
  command: string
  binary: Pick<InstanceBinary, 'path' | 'version'> | undefined
  env: InstanceEnv
  /** Variables the command needs over the entry's environment (`HarnessDriver.updateEnv`). */
  updateEnv?: Record<string, string>
  signal: AbortSignal
  onProgress: (message: string) => void
  timeoutMs?: number
  /** The CLI's name for messages ("Codex"). */
  label?: string
}): Promise<void> {
  const env = withUpdateEnv(input.env, input.updateEnv)
  const resolved = ownerUpdateLaunch(input.command, input.binary, env)
  const program = input.command.trim().split(/\s+/)[0]
  if (!resolved) throw new Error(`Mousse could not find ${program} to update with. Run this in a terminal: ${input.command}`)
  input.onProgress(`Running ${input.command}`)
  const result = await runHarness(updateProcessEnv(env, resolved.prefix), 'update', resolved.launch.command, [...resolved.launch.args, ...resolved.args], {
    timeoutMs: input.timeoutMs ?? OWNER_UPDATE_TIMEOUT_MS,
    signal: input.signal,
    maxBytes: 64 * 1024
  })
  if (result.spawnError === 'aborted') throw new Error('Update cancelled.')
  if (result.spawnError) throw new Error(`Could not start ${program}: ${result.spawnError}. Run this in a terminal: ${input.command}`)
  if (result.timedOut) throw new Error(`${input.command} did not finish in time. Run it in a terminal to see why.`)
  if (wingetNotInstalled(input.command, result.code, `${result.stdout}\n${result.stderr}`))
    throw new Error(`WinGet no longer has ${input.label ?? 'this program'} installed. Check again to find the copy Mousse runs now.`)
  if (wingetHasNoUpgrade(input.command, result.code, `${result.stdout}\n${result.stderr}`))
    throw new Error(`WinGet has no version newer than ${input.binary?.version ?? 'this one'} yet. Try again later.`)
  if (result.code !== 0) {
    const locked = lockedFile(`${result.stdout}\n${result.stderr}`)
    if (locked) throw new Error(`Close ${input.label ?? 'the program'} first: ${locked} is still running and can't be replaced.`)
    const output = lastLines(result.stderr) || lastLines(result.stdout)
    throw new Error(`${input.command} failed (exit ${result.code})${output ? `: ${output}` : '.'}`)
  }
}
