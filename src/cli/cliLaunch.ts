import { existsSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { HEADLESS_DISPLAY_SWITCHES } from '../shared/headlessSwitches'
import { managedLauncherFor } from '../mms/updates/selfInstall/linuxLayout'

/**
 * The runnable CLI script for code in `moduleUrl`: the `index.js` beside it. The CLI bundle is split into chunks next
 * to `index.js`, and a chunk run on its own does nothing. Outside the bundle (sources), the module itself.
 */
export function cliEntryScript(moduleUrl: string): string {
  const here = fileURLToPath(moduleUrl)
  const entry = join(dirname(here), 'index.js')
  return existsSync(entry) ? entry : here
}

/** True when this process should run headless mousse-cli (not the GUI). */
export function detectCliMode(argv: string[] = process.argv): boolean {
  if (process.env.MOUSSE_CLI === '1' || process.env.MOUSSE_CLI === 'true') {
    return true
  }
  if (argv.includes('--cli')) {
    return true
  }
  const base = basename(process.execPath).toLowerCase()
  return base === 'mousse-cli' || base === 'mousse-cli.exe'
}

const HEADLESS_SWITCHES: readonly string[] = HEADLESS_DISPLAY_SWITCHES

/** V8 young-generation cap passed to Linux GUI-launched Electron daemons (`daemonCommand`). */
export const LINUX_ELECTRON_DAEMON_JS_FLAGS = '--js-flags=--max-semi-space-size=8'

/**
 * Strip the dual-mode flag, the display switches, and the daemon's own Linux `--js-flags` prefix
 * so parseArgs only sees CLI arguments. Electron has already read the switches; left in,
 * `--disable-gpu` would swallow the next word as its value. The daemon `--js-flags` value is only
 * stripped from the leading `--cli` prefix so an identical user-provided prompt or option value is
 * never altered.
 */
export function stripCliModeArgs(argv: string[]): string[] {
  let prefixEnd = 0
  let hasCliInPrefix = false
  while (prefixEnd < argv.length) {
    const arg = argv[prefixEnd]
    if (arg === '--cli') {
      hasCliInPrefix = true
      prefixEnd++
    } else if (arg === LINUX_ELECTRON_DAEMON_JS_FLAGS || HEADLESS_SWITCHES.includes(arg)) {
      prefixEnd++
    } else {
      break
    }
  }
  return argv.filter((arg, index) => {
    if (arg === '--cli' || HEADLESS_SWITCHES.includes(arg)) return false
    if (hasCliInPrefix && index < prefixEnd && arg === LINUX_ELECTRON_DAEMON_JS_FLAGS) return false
    return true
  })
}

/** The display switches this process was started with, for a daemon it starts. */
export function headlessSwitchesIn(argv: string[] = process.argv): string[] {
  return HEADLESS_DISPLAY_SWITCHES.filter((arg) => argv.includes(arg))
}

/**
 * Whether we are running inside Electron's main process (not ELECTRON_RUN_AS_NODE).
 * Packaged desktop CLI uses dual-mode: Mousse.exe --cli …
 */
export function isElectronMainProcess(): boolean {
  return Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE !== '1'
}

/**
 * Packaged launcher next to the app binary (mousse-cli.cmd / mousse-cli).
 * Preferred for PATH, Task Scheduler, and service install.
 */
export function resolvePackagedCliLauncher(): string | null {
  const dir = dirname(process.execPath)
  const name = process.platform === 'win32' ? 'mousse-cli.cmd' : 'mousse-cli'
  const candidate = join(dir, name)
  return existsSync(candidate) ? candidate : null
}

/** `Mousse.app/Contents/Resources/mousse-cli` for an executable in `Mousse.app/Contents/MacOS`, when it is there. */
export function macCliLauncher(execPath: string): string | null {
  const macos = dirname(execPath)
  if (basename(macos) !== 'MacOS') return null
  const candidate = join(dirname(macos), 'Resources', 'mousse-cli')
  return existsSync(candidate) ? candidate : null
}

/**
 * Path suitable for startup install / documentation (single executable path).
 * Prefer the packaged launcher; fall back to the current script or execPath.
 */
export function resolveCliPathForInstall(
  scriptPath?: string,
  host: { execPath?: string; platform?: NodeJS.Platform } = {}
): string {
  // A versioned Linux install starts through its launcher, which an update switches; the program itself is one version.
  if ((host.platform ?? process.platform) === 'linux' && process.env.MOUSSE_VERSION) {
    const managed = managedLauncherFor(host.execPath ?? process.execPath, process.env.MOUSSE_VERSION, homedir())
    if (managed) return managed
  }
  const launcher = resolvePackagedCliLauncher()
  if (launcher) return launcher
  // A macOS app keeps its launcher in Contents/Resources, beside Contents/MacOS/Mousse: without it the entry would
  // start `Mousse service run`, which opens the app instead of running the service.
  if ((host.platform ?? process.platform) === 'darwin') {
    const macLauncher = macCliLauncher(host.execPath ?? process.execPath)
    if (macLauncher) return macLauncher
  }

  if (scriptPath && existsSync(scriptPath) && !isElectronMainProcess()) {
    return scriptPath
  }

  return process.execPath
}

/**
 * The program the service runs as on Windows: `Mousse.exe` beside `mousse-cli.exe` when this is the console copy, else
 * `execPath` itself. The service owns every socket the LAN reaches (`netEngine/helper/front.ts`), and Windows Defender
 * Firewall keeps its rule per program path: one program, whether the app, the CLI or the login entry started it, means
 * one ask on the first LAN opt-in and one rule that every later start and update keeps.
 */
export function windowsServiceExe(
  execPath: string,
  exists: (path: string) => boolean = existsSync
): string {
  if (basename(execPath).toLowerCase() !== 'mousse-cli.exe') return execPath
  const app = join(dirname(execPath), 'Mousse.exe')
  return exists(app) ? app : execPath
}

/**
 * How to re-invoke mousse-cli as a child process (service start, etc.).
 */
export function resolveCliInvocation(scriptPath?: string): {
  command: string
  argsPrefix: string[]
  env: NodeJS.ProcessEnv
} {
  // Re-enter packaged Electron directly. The .cmd PATH shim creates an
  // intermediate cmd.exe whose pid and exit status do not belong to the daemon.
  if (isElectronMainProcess()) {
    const defaultApp = Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp)
    const appEntry = defaultApp ? process.argv[1] : undefined
    return {
      command:
        process.platform === 'win32' ? windowsServiceExe(process.execPath) : process.execPath,
      // A daemon started from a display-less CLI has no display either.
      argsPrefix: appEntry
        ? [appEntry, '--cli', ...headlessSwitchesIn()]
        : ['--cli', ...headlessSwitchesIn()],
      env: { ...process.env, MOUSSE_CLI: '1' }
    }
  }

  const launcher = resolvePackagedCliLauncher()
  if (launcher) {
    // .cmd needs shell on Windows when not using cmd.exe explicitly
    if (process.platform === 'win32' && launcher.toLowerCase().endsWith('.cmd')) {
      return {
        command: process.env.ComSpec || 'cmd.exe',
        argsPrefix: ['/d', '/s', '/c', launcher],
        env: { ...process.env, MOUSSE_CLI: '1' }
      }
    }
    return {
      command: launcher,
      argsPrefix: [],
      env: { ...process.env, MOUSSE_CLI: '1' }
    }
  }

  const script = scriptPath ?? process.argv[1]
  return {
    command: process.execPath,
    argsPrefix: script ? [script] : [],
    env: { ...process.env }
  }
}
