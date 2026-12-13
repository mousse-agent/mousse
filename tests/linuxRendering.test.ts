import { describe, expect, it, vi } from 'vitest'
import { configureLinuxGpuEnvironment, configureLinuxGraphics, configureLinuxVsync, configureLinuxWindowing, GPU_LAUNCHER_WITHOUT_WAYLAND, HIDDEN_WAYLAND_DISPLAY, linuxTransparencyOptions, restoreWaylandDisplay } from '../src/main/linuxRendering'

describe('Linux native transparency', () => {
  it('creates an alpha-capable surface for acrylic and runtime toggles', () => {
    expect(linuxTransparencyOptions('linux')).toEqual({ transparent: true, roundedCorners: true })
  })

  it.each(['win32', 'darwin'] as const)('preserves native %s window options', (platform) => {
    expect(linuxTransparencyOptions(platform)).toEqual({})
  })
})

describe('Linux client-side window controls', () => {
  it('relaunches an implicit backend with a startup argument before any windows or daemon connection', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    expect(configureLinuxWindowing(app, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, ['electron', '.', '--profile=work'])).toBe(true)
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['.', '--profile=work', '--ozone-platform=x11'] })
    expect(app.exit).toHaveBeenCalledWith(0)
  })
  it('relaunches Chromium without WAYLAND_DISPLAY and gives it back to Mousse after the relaunch', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const env: NodeJS.ProcessEnv = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1' }
    let envAtRelaunch: NodeJS.ProcessEnv = {}
    app.relaunch.mockImplementation(() => { envAtRelaunch = { ...env } })
    configureLinuxWindowing(app, 'linux', env, ['electron', '.'])
    // The relaunched process, and the zygotes Chromium starts in it, inherit this environment.
    expect(envAtRelaunch).toEqual({ DISPLAY: ':0', [HIDDEN_WAYLAND_DISPLAY]: 'wayland-1' })
    expect(restoreWaylandDisplay(envAtRelaunch)).toBe(true)
    expect(envAtRelaunch).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1' })
  })
  it('leaves an X11-only environment alone', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const env: NodeJS.ProcessEnv = { DISPLAY: ':0' }
    configureLinuxWindowing(app, 'linux', env, ['electron', '.'])
    expect(env).toEqual({ DISPLAY: ':0' })
    expect(restoreWaylandDisplay(env)).toBe(false)
  })
  it('relaunches an explicit X11 launch or an in-app restart that can see WAYLAND_DISPLAY, once', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    // A restart passes on process.argv, with the X11 flag, and the restored variable.
    const env: NodeJS.ProcessEnv = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }
    expect(configureLinuxWindowing(app, 'linux', env, ['electron', '.', '--ozone-platform=x11'])).toBe(true)
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['.', '--ozone-platform=x11'] })
    expect(env).toEqual({ DISPLAY: ':0', [HIDDEN_WAYLAND_DISPLAY]: 'wayland-0' })
    // The relaunched process does not relaunch again, even if something set the variable before main JS.
    expect(configureLinuxWindowing(app, 'linux', { ...env }, ['electron', '.', '--ozone-platform=x11'])).toBe(false)
    expect(configureLinuxWindowing(app, 'linux', { ...env, WAYLAND_DISPLAY: 'wayland-0' }, ['electron', '.', '--ozone-platform=x11'])).toBe(false)
    expect(app.relaunch).toHaveBeenCalledOnce()
  })
  it('starts a packaged AppImage again through the AppImage file, never app.relaunch, once this copy exits', () => {
    // app.relaunch would re-run the binary in the AppImage's mount, gone once this copy exits, or start the AppImage
    // with no_new_privs, which stops fusermount from mounting it. Either way the window never opens.
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const startAppImage = vi.fn()
    const env: NodeJS.ProcessEnv = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', APPIMAGE: '/home/u/Applications/Mousse.AppImage', APPDIR: '/tmp/.mount_MousseAbc' }
    let envAtStart: NodeJS.ProcessEnv = {}
    startAppImage.mockImplementation((_pid, _appImage, _args, passed: NodeJS.ProcessEnv) => { envAtStart = { ...passed } })
    // The desktop launcher's own command line: the AppImage with an explicit X11 switch.
    expect(configureLinuxWindowing(app, 'linux', env, ['/tmp/.mount_MousseAbc/mousse', '--ozone-platform=x11'], startAppImage)).toBe(true)
    expect(startAppImage).toHaveBeenCalledWith(process.pid, '/home/u/Applications/Mousse.AppImage', ['--ozone-platform=x11'], expect.anything())
    expect(envAtStart.WAYLAND_DISPLAY).toBeUndefined()
    expect(envAtStart[HIDDEN_WAYLAND_DISPLAY]).toBe('wayland-0')
    expect(app.relaunch).not.toHaveBeenCalled()
    expect(app.exit).toHaveBeenCalledWith(0)
  })
  it('keeps a WAYLAND_DISPLAY set after the relaunch and still drops the hidden copy', () => {
    const env: NodeJS.ProcessEnv = { [HIDDEN_WAYLAND_DISPLAY]: 'wayland-0', WAYLAND_DISPLAY: 'wayland-2' }
    expect(restoreWaylandDisplay(env)).toBe(true)
    expect(env).toEqual({ WAYLAND_DISPLAY: 'wayland-2' })
  })
  it('reads switches only before --, and adds the X11 switch there', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }
    expect(configureLinuxWindowing(app, 'linux', { ...env }, ['electron', '--ozone-platform=wayland', '--', '--ozone-platform=x11'])).toBe(false)
    expect(configureLinuxWindowing(app, 'linux', { DISPLAY: ':0' }, ['electron', '.', '--', 'file.txt'])).toBe(true)
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['.', '--ozone-platform=x11', '--', 'file.txt'] })
    expect(configureLinuxGpuEnvironment({ commandLine: { getSwitchValue: () => '', appendSwitch: vi.fn() } }, 'linux', env, ['--', '--ozone-platform=x11'], () => true)).toBe(false)
  })
  it('retains explicit backend selection and does not configure display-less or other-platform processes', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }
    for (const argv of [['--ozone-platform=wayland'], ['--ozone-platform=headless'], ['--ozone-platform=x11', '--ozone-platform=wayland']]) {
      expect(configureLinuxWindowing(app, 'linux', { ...env }, argv)).toBe(false)
    }
    expect(configureLinuxWindowing(app, 'linux', { DISPLAY: ':0' }, ['--ozone-platform=x11'])).toBe(false)
    expect(configureLinuxWindowing(app, 'linux', {}, [])).toBe(false)
    for (const platform of ['win32', 'darwin'] as const) expect(configureLinuxWindowing(app, platform, { DISPLAY: ':0' }, [])).toBe(false)
    expect(app.relaunch).not.toHaveBeenCalled(); expect(app.exit).not.toHaveBeenCalled()
  })
})

describe('Xwayland graphics compatibility', () => {
  it('uses software painting only when explicitly requested', () => {
    const app = { disableHardwareAcceleration: vi.fn() }
    expect(configureLinuxGraphics(app, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', MOUSSE_SOFTWARE_RENDERING: '1' }, ['--ozone-platform=x11'])).toBe(true)
    expect(app.disableHardwareAcceleration).toHaveBeenCalledOnce()
  })
  it('preserves native X11, other platforms, and explicitly selected graphics backends', () => {
    const app = { disableHardwareAcceleration: vi.fn() }
    const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', MOUSSE_SOFTWARE_RENDERING: '1' }
    for (const argv of [['--use-angle=vulkan'], ['--use-gl', 'angle'], ['--ozone-platform=wayland'], ['--ozone-platform', 'wayland']]) {
      expect(configureLinuxGraphics(app, 'linux', env, argv)).toBe(false)
    }
    expect(configureLinuxGraphics(app, 'linux', { DISPLAY: ':0' }, [])).toBe(false)
    expect(configureLinuxGraphics(app, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, ['--ozone-platform=x11'])).toBe(false)
    for (const platform of ['win32', 'darwin'] as const) expect(configureLinuxGraphics(app, platform, env, [])).toBe(false)
    expect(app.disableHardwareAcceleration).not.toHaveBeenCalled()
  })
})

describe('Xwayland timing workaround', () => {
  const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }
  it('preserves existing ANGLE features and adds the timing workaround once', () => {
    const values = new Map([['enable-angle-features', 'existingFeature']])
    const appendSwitch = vi.fn((key, value) => values.set(key, value))
    const app = { commandLine: { getSwitchValue: (key: string) => values.get(key) ?? '', appendSwitch } }
    expect(configureLinuxVsync(app, 'linux', env, ['--ozone-platform=x11'])).toBe(true)
    expect(appendSwitch).toHaveBeenCalledWith('enable-angle-features', 'existingFeature,disableSyncControlSupport')
    configureLinuxVsync(app, 'linux', env, ['--ozone-platform=x11'])
    expect(appendSwitch).toHaveBeenCalledOnce()
  })
  it('preserves other platforms, native Wayland, and an explicit feature opt-out', () => {
    const appendSwitch = vi.fn()
    const app = { commandLine: { getSwitchValue: () => '', appendSwitch } }
    const x11 = ['--ozone-platform=x11']
    for (const platform of ['darwin', 'win32'] as const) expect(configureLinuxVsync(app, platform, env, x11)).toBe(false)
    expect(configureLinuxVsync(app, 'linux', { DISPLAY: ':0' }, x11)).toBe(false)
    expect(configureLinuxVsync(app, 'linux', env, ['--ozone-platform=wayland'])).toBe(false)
    expect(configureLinuxVsync(app, 'linux', env, ['--ozone-platform=x11', '--ozone-platform=wayland'])).toBe(false)
    expect(configureLinuxVsync(app, 'linux', env, ['--ozone-platform=headless'])).toBe(false)
    app.commandLine.getSwitchValue = () => 'disableSyncControlSupport'
    expect(configureLinuxVsync(app, 'linux', env, x11)).toBe(false)
    expect(appendSwitch).not.toHaveBeenCalled()
  })
})

describe('Xwayland GPU process environment', () => {
  const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }
  const commandLine = (existing = '') => {
    const values = new Map(existing ? [['gpu-launcher', existing]] : [])
    return { getSwitchValue: (key: string) => values.get(key) ?? '', appendSwitch: vi.fn((key: string, value?: string) => values.set(key, value ?? '')) }
  }
  it('starts the GPU process without WAYLAND_DISPLAY on Xwayland', () => {
    for (const argv of [['--ozone-platform=x11'], ['--ozone-platform=wayland', '--ozone-platform=x11']]) {
      const app = { commandLine: commandLine() }
      expect(configureLinuxGpuEnvironment(app, 'linux', env, argv, () => true)).toBe(true)
      expect(app.commandLine.appendSwitch).toHaveBeenCalledWith('gpu-launcher', GPU_LAUNCHER_WITHOUT_WAYLAND)
    }
    expect(GPU_LAUNCHER_WITHOUT_WAYLAND).toBe('/usr/bin/env -u WAYLAND_DISPLAY')
    // The launcher only wraps the GPU process; Mousse's own environment keeps the variable.
    expect(env.WAYLAND_DISPLAY).toBe('wayland-0')
  })
  it('leaves native Wayland, plain X11, other platforms, an existing launcher and a missing env alone', () => {
    const app = { commandLine: commandLine() }
    expect(configureLinuxGpuEnvironment(app, 'linux', env, ['--ozone-platform=wayland'], () => true)).toBe(false)
    expect(configureLinuxGpuEnvironment(app, 'linux', env, ['--ozone-platform=headless'], () => true)).toBe(false)
    const x11 = ['--ozone-platform=x11']
    expect(configureLinuxGpuEnvironment(app, 'linux', { DISPLAY: ':0' }, x11, () => true)).toBe(false)
    for (const platform of ['darwin', 'win32'] as const) expect(configureLinuxGpuEnvironment(app, platform, env, x11, () => true)).toBe(false)
    expect(configureLinuxGpuEnvironment(app, 'linux', env, x11, () => false)).toBe(false)
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled()
    const debugging = { commandLine: commandLine('xterm -e gdb --args') }
    expect(configureLinuxGpuEnvironment(debugging, 'linux', env, ['--ozone-platform=x11'], () => true)).toBe(false)
    expect(debugging.commandLine.appendSwitch).not.toHaveBeenCalled()
  })
})
