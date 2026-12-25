/**
 * The last arguments of every Electron a test starts: on Linux it draws on no display, so nothing reaches the desktop
 * of whoever runs the tests. It has to be an argument: a switch the script sets itself comes too late, and with
 * `DISPLAY` and `WAYLAND_DISPLAY` unset Electron still finds Wayland's default socket.
 */
export const OFF_THE_DESKTOP = process.platform === 'linux' ? ['--ozone-platform=headless', '--ozone-override-screen-size=1280,900'] : []

/** The same for the whole app, which GTK may end without a display: it draws on `xvfb-run`'s private one when the tests run in that. */
export const APP_OFF_THE_DESKTOP = process.env.XAUTHORITY?.includes('xvfb-run.') ? ['--ozone-platform=x11'] : OFF_THE_DESKTOP
