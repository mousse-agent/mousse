import { existsSync } from 'node:fs'
import { dropForeignAppImageMounts } from '../cli/appImageMounts'
import { addToSwitchList, type SwitchCommandLine } from '../shared/chromiumSwitches'

interface LinuxAppLauncher { relaunch(options: { args: string[]; execPath?: string }): void; exit(code: number): void }

/** Chromium reads switches only before a `--` argument. */
function switchArgs(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf('--')
  return end === -1 ? argv : argv.slice(0, end)
}

/** The `--ozone-platform=<name>` Chromium uses: it reads only this form, and the last one wins. */
function ozonePlatform(argv: readonly string[]): string | undefined {
  return switchArgs(argv).filter(arg => arg.startsWith('--ozone-platform=')).at(-1)?.slice('--ozone-platform='.length)
}

/** Client-side resizing needs global cursor/bounds support, which Wayland denies.
 * Use the Xwayland display when available; retain explicit backend overrides. */
export function configureLinuxWindowing(app: LinuxAppLauncher, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[] = process.argv): boolean {
  if (platform !== 'linux' || !env.DISPLAY) return false
  const ozone = ozonePlatform(argv)
  if (ozone !== undefined && ozone !== 'x11') return false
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
  app.relaunch(relaunchOptions(env, args))
  app.exit(0)
  return true
}

/** A packaged AppImage runs Mousse from a private mount that its runtime removes once this process exits, so a copy
 * relaunched from `process.execPath` starts from a dead mount and crashes before it can log anything. Relaunch the
 * AppImage file itself: its runtime mounts it again and sets the variables removed here, and the old mount leaves the
 * search paths (as in daemonCommand). The relaunched copy inherits `env`. */
function relaunchOptions(env: NodeJS.ProcessEnv, args: string[]): { args: string[]; execPath?: string } {
  const appImage = env.APPIMAGE
  if (!appImage) return { args }
  for (const name of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']) delete env[name]
  // Without APPDIR, every mount is foreign, this copy's own included.
  dropForeignAppImageMounts(env, 'linux')
  return { args, execPath: appImage }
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
