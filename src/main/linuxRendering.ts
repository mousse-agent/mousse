import { accessSync, constants, existsSync } from 'node:fs'
import { addToSwitchList, type SwitchCommandLine } from '../shared/chromiumSwitches'
import { startAfterExit } from './updates/appImageInstall'

interface LinuxAppLauncher { relaunch(options: { args: string[] }): void; exit(code: number): void }

/** Chromium reads switches only before a `--` argument. */
function switchArgs(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf('--')
  return end === -1 ? argv : argv.slice(0, end)
}

/** The `--ozone-platform=<name>` Chromium uses: it reads only this form, and the last one wins. */
function ozonePlatform(argv: readonly string[]): string | undefined {
  return switchArgs(argv).filter(arg => arg.startsWith('--ozone-platform=')).at(-1)?.slice('--ozone-platform='.length)
}

/** The last `--ozone-platform-hint=<name>`, Electron's softer form of the same choice. */
function ozonePlatformHint(argv: readonly string[]): string | undefined {
  return switchArgs(argv).filter(arg => arg.startsWith('--ozone-platform-hint=')).at(-1)?.slice('--ozone-platform-hint='.length)
}

/**
 * The display backend Chromium uses on Linux. An explicit `--ozone-platform` wins, then an `x11` or `wayland` hint.
 * Otherwise Electron picks native Wayland when `XDG_SESSION_TYPE` is `wayland` (checked on Electron 43 and 44; it ignores
 * `WAYLAND_DISPLAY` for this), else X11 when there is a `DISPLAY`. `other` is an explicit backend such as headless.
 * If a Wayland session has no reachable compositor, Chromium falls back to X11; callers then treat it as Wayland,
 * which only skips X11-only extras such as the KDE blur hint.
 */
export function linuxDisplayBackend(
  platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv
): 'wayland' | 'x11' | 'other' | undefined {
  if (platform !== 'linux') return undefined
  const ozone = ozonePlatform(argv)
  if (ozone !== undefined) return ozone === 'wayland' || ozone === 'x11' ? ozone : 'other'
  const hint = ozonePlatformHint(argv)
  if (hint === 'wayland' || hint === 'x11') return hint
  if (env.XDG_SESSION_TYPE === 'wayland') return 'wayland'
  return env.DISPLAY ? 'x11' : undefined
}

/** A Wayland session runs natively on Wayland by default, Electron's own choice there. An X11 Chromium (an X11 session, or an explicit `--ozone-platform=x11`) relaunches once with that
 * argument and without the Wayland socket. Explicit backends are kept. */
export function configureLinuxWindowing(
  app: LinuxAppLauncher, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv,
  startAppImage: typeof startAfterExit = startAfterExit
): boolean {
  if (!env.DISPLAY || linuxDisplayBackend(platform, env, argv) !== 'x11') return false
  const ozone = ozonePlatform(argv)
  // Chromium starts its zygotes, which fork the GPU process, before main JS runs, so an X11 Chromium that
  // can see the Wayland socket relaunches once without it (see configureLinuxGpuEnvironment). This also
  // covers explicit X11 launches and Mousse's own restarts, which pass the restored variable on.
  // restoreWaylandDisplay gives it back to Mousse's own environment; the hidden copy stops a second relaunch.
  if (ozone === 'x11' && (!env.WAYLAND_DISPLAY || env[HIDDEN_WAYLAND_DISPLAY] !== undefined)) return false
  if (env.WAYLAND_DISPLAY) {
    env[HIDDEN_WAYLAND_DISPLAY] = env.WAYLAND_DISPLAY
    delete env.WAYLAND_DISPLAY
  }
  // GTK chooses its backend before main JS runs. Relaunch with a real argument;
  // changing commandLine here would mix Wayland GTK with X11 Chromium surfaces.
  const args = argv.slice(1)
  if (ozone !== 'x11') args.splice(switchArgs(args).length, 0, '--ozone-platform=x11')
  // A packaged AppImage cannot use app.relaunch: it re-runs the binary inside the AppImage's private mount, which the
  // runtime removes once this process exits, and relaunching the AppImage file fails too, as Chromium starts the copy
  // with no_new_privs and the setuid fusermount then cannot mount it. Start the AppImage file the way an update does,
  // from Node, once this process has exited; the copy inherits `env` without the old mount.
  if (env.APPIMAGE) startAppImage(process.pid, env.APPIMAGE, args, env)
  else app.relaunch({ args })
  app.exit(0)
  return true
}

/**
 * The switches a CLI command with no display starts again with: the display ones of HEADLESS_DISPLAY_SWITCHES. Not its
 * `--password-store`, which would override the keyring recorded for the vault (usePasswordStore).
 */
export const NO_DISPLAY_CLI_SWITCHES = ['--ozone-platform=headless', '--disable-gpu'] as const

/** The arguments a CLI process must start again with because Linux has no display for it, or undefined when it has one
 * or names its platform itself. Chromium sets up X11 or Wayland right after main JS runs, and with neither it aborts
 * with SIGTRAP and a core dump; switches appended now come too late, so only a new start with them helps. */
export function noDisplayCliArgs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[]): string[] | undefined {
  if (platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY || ozonePlatform(argv) !== undefined) return undefined
  // After the arguments, before any `--`: a dev run reads its app path and CLI arguments by position.
  const args = [...argv]
  args.splice(switchArgs(args).length, 0, ...NO_DISPLAY_CLI_SWITCHES)
  return args
}

type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never

/**
 * Linux, CLI mode with no display (over SSH, or a shell without the desktop's variables): this process becomes the same
 * program started with the headless switches. `execve` keeps the process: the same PID for whoever waits on it, the
 * same terminal and signals, and an AppImage's mount stays for as long as it runs. Call while main JS first runs, before
 * anything else. Answers true when the caller must not go on: the start failed, and the process is exiting with a message.
 */
export function startCliWithoutDisplay(
  app: { exit(code: number): void },
  platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv,
  execPath: string = process.execPath,
  execve: Execve | null = (process as { execve?: Execve }).execve?.bind(process) ?? null,
  canExecute: (path: string) => void = (path) => accessSync(path, constants.X_OK)
): boolean {
  const args = noDisplayCliArgs(platform, env, argv)
  if (!args) return false
  let reason = 'this runtime cannot start a program in its place'
  if (execve) {
    try {
      // Node aborts the process (SIGABRT) when the execve call itself fails, so check the program first: a missing or
      // unrunnable one gets the message below instead.
      canExecute(execPath)
      execve(execPath, args, env)
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
  }
  process.stderr.write(`mousse-cli: there is no display (DISPLAY and WAYLAND_DISPLAY are unset), and starting again headless failed: ${reason}. Run it with ${NO_DISPLAY_CLI_SWITCHES.join(' ')}.\n`)
  app.exit(1)
  return true
}

/** Holds `WAYLAND_DISPLAY` across the Xwayland relaunch, while Chromium starts without it. */
export const HIDDEN_WAYLAND_DISPLAY = 'MOUSSE_WAYLAND_DISPLAY'

/** Puts back the `WAYLAND_DISPLAY` that configureLinuxWindowing hid for the relaunch, so the terminals,
 * agents and Wayland tools Mousse starts still reach the compositor. Chromium's zygotes, and the GPU
 * and renderer processes they fork, keep the environment they started with. Call before anything
 * reads the variable. */
export function restoreWaylandDisplay(env: NodeJS.ProcessEnv): boolean {
  const display = env[HIDDEN_WAYLAND_DISPLAY]
  if (display === undefined) return false
  delete env[HIDDEN_WAYLAND_DISPLAY]
  if (!env.WAYLAND_DISPLAY) env.WAYLAND_DISPLAY = display
  return true
}

/** Alpha support is fixed at creation; retain it when acrylic is toggled off. */
export function linuxTransparencyOptions(platform: NodeJS.Platform): { transparent?: boolean; roundedCorners?: boolean } {
  return platform === 'linux' ? { transparent: true, roundedCorners: true } : {}
}

/** Software rendering is an explicit diagnostic fallback. Keep acceleration
 * enabled by default: CPU composition makes masked transcript scrolling costly. */
export function configureLinuxGraphics(
  app: { disableHardwareAcceleration(): void }, platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv
): boolean {
  if (platform !== 'linux' || env.MOUSSE_SOFTWARE_RENDERING !== '1') return false
  if (argv.some(arg => /^--(?:use-gl|use-angle|ozone-platform)(?:=|$)/.test(arg) &&
    (arg.startsWith('--use-') || arg === '--ozone-platform=wayland'))) return false
  const ozoneIndex = argv.indexOf('--ozone-platform')
  if (ozoneIndex >= 0 && argv[ozoneIndex + 1] === 'wayland') return false
  app.disableHardwareAcceleration()
  return true
}

/**
 * Draws page content on the CPU, off the one GPU thread every page shares. An applet with heavy SVG held that thread for
 * up to 390 ms as it scrolled into view, and the whole window stood still. Windows are still put together on the GPU, and
 * WebGL, canvases and video still use it. Chromium has no such switch for one page. `--enable-gpu-rasterization` keeps
 * the GPU drawing.
 */
export function configureLinuxRaster(app: { commandLine: Pick<Electron.CommandLine, 'hasSwitch' | 'appendSwitch'> }, platform: NodeJS.Platform): boolean {
  if (platform !== 'linux' || app.commandLine.hasSwitch('enable-gpu-rasterization')) return false
  app.commandLine.appendSwitch('disable-gpu-rasterization')
  return true
}

/** True for an X11 Chromium in a Wayland session; configureLinuxWindowing has chosen the platform by now. */
function runsOnXwayland(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (platform !== 'linux' || !env.DISPLAY || !env.WAYLAND_DISPLAY) return false
  return ozonePlatform(argv) === 'x11'
}

/** Xwayland may advertise GLX_OML_sync_control but fail its timing queries.
 * Disable that ANGLE extension, keeping accelerated composition and rendering. */
export function configureLinuxVsync(
  app: { commandLine: SwitchCommandLine },
  platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv
): boolean {
  if (!runsOnXwayland(platform, env, argv)) return false
  const feature = 'disableSyncControlSupport'
  const disabled = app.commandLine.getSwitchValue('disable-angle-features').split(',')
  if (disabled.includes(feature)) return false
  addToSwitchList(app.commandLine, 'enable-angle-features', feature)
  return true
}

/** Starts only the GPU process without `WAYLAND_DISPLAY`; Mousse and everything it runs keep it. */
export const GPU_LAUNCHER_WITHOUT_WAYLAND = '/usr/bin/env -u WAYLAND_DISPLAY'

/** On Xwayland, ANGLE in Chromium 150 (Electron 43) opens some EGL displays, such as one a page's video
 * needs, as Wayland displays because `WAYLAND_DISPLAY` is set, and hands Mesa the X11 display. Mesa then
 * crashes the GPU process (SIGSEGV in `wl_proxy_create_wrapper`); after three crashes Chromium turns
 * acceleration off for the session. A GPU process that cannot see the variable chooses X11.
 *
 * With the GPU sandbox on, the GPU process is forked from Chromium's unsandboxed zygote and this
 * launcher is not run: there the relaunch in configureLinuxWindowing hides the variable. The launcher
 * covers a GPU process started on its own (the GPU sandbox off), which would see the restored variable.
 * An existing `--gpu-launcher` is kept, and nothing changes where `/usr/bin/env` is missing. */
export function configureLinuxGpuEnvironment(
  app: { commandLine: SwitchCommandLine },
  platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv,
  fileExists: (path: string) => boolean = existsSync
): boolean {
  if (!runsOnXwayland(platform, env, argv)) return false
  if (app.commandLine.getSwitchValue('gpu-launcher') || !fileExists('/usr/bin/env')) return false
  app.commandLine.appendSwitch('gpu-launcher', GPU_LAUNCHER_WITHOUT_WAYLAND)
  return true
}
