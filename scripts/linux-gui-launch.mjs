/** Electron must receive its display backend before GTK initializes. */
export function linuxGuiLaunchArgs(args, platform = process.platform, env = process.env) {
  if (platform !== 'linux' || !env.DISPLAY || args.some(arg => /^--ozone-platform(?:=|$)/.test(arg))) return args
  return [...args, ...(args.includes('--') ? [] : ['--']), '--ozone-platform=x11']
}

/** The environment for Electron started with `args`. An X11 Electron starts without `WAYLAND_DISPLAY`,
 * kept in `MOUSSE_WAYLAND_DISPLAY`, as the packaged app's own relaunch does (src/main/linuxRendering.ts):
 * otherwise Chromium's GPU process opens Wayland EGL displays on X11 and crashes. The app restores it. */
export function linuxGuiLaunchEnv(args, platform = process.platform, env = process.env) {
  const ozone = args.filter(arg => arg.startsWith('--ozone-platform=')).at(-1)
  if (platform !== 'linux' || ozone !== '--ozone-platform=x11' || !env.WAYLAND_DISPLAY || env.MOUSSE_WAYLAND_DISPLAY !== undefined) return env
  const { WAYLAND_DISPLAY, ...rest } = env
  return { ...rest, MOUSSE_WAYLAND_DISPLAY: WAYLAND_DISPLAY }
}
