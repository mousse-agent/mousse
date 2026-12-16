import { describe, expect, it, vi } from 'vitest'
import { linuxDisplayBackend, configureLinuxGpuEnvironment, configureLinuxGraphics, configureLinuxVsync, configureLinuxWindowing, GPU_LAUNCHER_WITHOUT_WAYLAND, HIDDEN_WAYLAND_DISPLAY, linuxTransparencyOptions, noDisplayCliArgs, restoreWaylandDisplay, startCliWithoutDisplay } from '../src/main/linuxRendering'

describe('Linux native transparency', () => {
  it('creates an alpha-capable surface for acrylic and runtime toggles', () => {
    expect(linuxTransparencyOptions('linux')).toEqual({ transparent: true, roundedCorners: true })
  })

  it.each(['win32', 'darwin'] as const)('preserves native %s window options', (platform) => {
    expect(linuxTransparencyOptions(platform)).toEqual({})
  })
})

describe('Linux display backend', () => {
  const session = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }
  it('runs natively on Wayland in a Wayland session, as Electron chooses', () => {
    expect(linuxDisplayBackend('linux', session, ['electron', '.'])).toBe('wayland')
    expect(linuxDisplayBackend('linux', { XDG_SESSION_TYPE: 'wayland' }, [])).toBe('wayland')
  })
  it('keeps explicit backends and hints, last one winning, read before --', () => {
    expect(linuxDisplayBackend('linux', session, ['--ozone-platform=x11'])).toBe('x11')
    expect(linuxDisplayBackend('linux', session, ['--ozone-platform-hint=x11'])).toBe('x11')
    expect(linuxDisplayBackend('linux', session, ['--ozone-platform=headless'])).toBe('other')
    expect(linuxDisplayBackend('linux', session, ['--ozone-platform=x11', '--ozone-platform=wayland'])).toBe('wayland')
    expect(linuxDisplayBackend('linux', { DISPLAY: ':0' }, ['--ozone-platform-hint=x11', '--ozone-platform=wayland'])).toBe('wayland')
    expect(linuxDisplayBackend('linux', session, ['.', '--', '--ozone-platform=x11'])).toBe('wayland')
  })
  it('uses X11 outside a Wayland session, and nothing with no display or off Linux', () => {
    // Electron ignores WAYLAND_DISPLAY when choosing; only XDG_SESSION_TYPE decides.
    expect(linuxDisplayBackend('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, [])).toBe('x11')
    expect(linuxDisplayBackend('linux', { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, [])).toBe('x11')
    expect(linuxDisplayBackend('linux', {}, [])).toBeUndefined()
    expect(linuxDisplayBackend('darwin', session, [])).toBeUndefined()
  })
})

describe('Linux client-side window controls', () => {
  it('leaves a Wayland session on native Wayland, with no relaunch and the Wayland socket kept', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const env: NodeJS.ProcessEnv = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }
    expect(configureLinuxWindowing(app, 'linux', env, ['electron', '.', '--profile=work'])).toBe(false)
    expect(env).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })
    expect(app.relaunch).not.toHaveBeenCalled(); expect(app.exit).not.toHaveBeenCalled()
  })
  it('still relaunches an explicit X11 start in a Wayland session without the Wayland socket', () => {
    const app = { relaunch: vi.fn(), exit: vi.fn() }
    const env: NodeJS.ProcessEnv = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }
    expect(configureLinuxWindowing(app, 'linux', env, ['electron', '.', '--ozone-platform=x11'])).toBe(true)
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['.', '--ozone-platform=x11'] })
    expect(env.WAYLAND_DISPLAY).toBeUndefined()
    expect(configureLinuxVsync({ commandLine: { getSwitchValue: () => '', appendSwitch: vi.fn() } }, 'linux', { ...env, WAYLAND_DISPLAY: 'wayland-0' }, ['electron', '.', '--ozone-platform=x11'])).toBe(true)
  })
  it('skips the Xwayland workarounds on auto-selected native Wayland', () => {
    const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }
    const commandLine = { getSwitchValue: () => '', appendSwitch: vi.fn() }
    expect(configureLinuxVsync({ commandLine }, 'linux', env, ['electron', '.'])).toBe(false)
    expect(configureLinuxGpuEnvironment({ commandLine }, 'linux', env, ['electron', '.'], () => true)).toBe(false)
  })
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

describe('CLI with no display', () => {
  const headless = ['--ozone-platform=headless', '--disable-gpu']
  // Inputs: platform; DISPLAY and WAYLAND_DISPLAY each set, empty or unset; a platform the caller named (before or after
  // `--`); the packaged binary and the dev `electron .` form.
  it.each([
    ['packaged, neither variable', 'linux', {}, ['/app/mousse', '--cli', '--version'], ['/app/mousse', '--cli', '--version', ...headless]],
    ['dev electron, neither variable', 'linux', {}, ['/e/electron', '.', '--cli', 'service', 'run'], ['/e/electron', '.', '--cli', 'service', 'run', ...headless]],
    ['both variables empty', 'linux', { DISPLAY: '', WAYLAND_DISPLAY: '' }, ['/app/mousse', '--cli', '--help'], ['/app/mousse', '--cli', '--help', ...headless]],
    ['a platform named only after --', 'linux', {}, ['/app/mousse', '--cli', '--', '--ozone-platform=x11'], ['/app/mousse', '--cli', ...headless, '--', '--ozone-platform=x11']],
    ['an X11 display', 'linux', { DISPLAY: ':0' }, ['/app/mousse', '--cli', '--version'], undefined],
    ['a Wayland display', 'linux', { WAYLAND_DISPLAY: 'wayland-0' }, ['/app/mousse', '--cli', '--version'], undefined],
    ['already headless (the restarted process)', 'linux', {}, ['/app/mousse', '--cli', '--version', ...headless], undefined],
    ['a platform the caller named', 'linux', {}, ['/app/mousse', '--ozone-platform=x11', '--cli'], undefined],
    ['macOS', 'darwin', {}, ['/app/Mousse', '--cli', '--version'], undefined],
    ['Windows', 'win32', {}, ['C:\\Mousse.exe', '--cli', '--version'], undefined]
  ] as const)('%s', (_name, platform, env, argv, expected) => {
    expect(noDisplayCliArgs(platform, env, argv)).toEqual(expected)
  })

  it('becomes the same program with the headless switches, in the same environment', () => {
    const app = { exit: vi.fn() }
    const env: NodeJS.ProcessEnv = { HOME: '/home/me', MOUSSE_CLI: '1', APPIMAGE: '/home/me/Mousse.AppImage' }
    const execve = vi.fn<(file: string, args: string[], env: NodeJS.ProcessEnv) => never>()
    startCliWithoutDisplay(app, 'linux', env, ['/tmp/.mount_x/mousse', '--cli', '--version'], '/tmp/.mount_x/mousse', execve, () => {})
    expect(execve).toHaveBeenCalledWith('/tmp/.mount_x/mousse', ['/tmp/.mount_x/mousse', '--cli', '--version', ...headless], env)
  })

  it('exits 1 with the switches to use when the new start fails, instead of aborting', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      // No execve in this runtime, and one that throws on its arguments.
      for (const execve of [null, () => { throw new Error('bad argument') }]) {
        const app = { exit: vi.fn() }
        expect(startCliWithoutDisplay(app, 'linux', {}, ['/app/mousse', '--cli'], '/app/mousse', execve as never, () => {})).toBe(true)
        expect(app.exit).toHaveBeenCalledWith(1)
      }
      // A program that is gone: Node would abort inside execve, so it is never called (the real access check).
      const app = { exit: vi.fn() }
      const execve = vi.fn()
      expect(startCliWithoutDisplay(app, 'linux', {}, ['/gone/mousse', '--cli'], '/gone/mousse', execve as never)).toBe(true)
      expect(execve).not.toHaveBeenCalled()
      expect(app.exit).toHaveBeenCalledWith(1)
      expect(String(stderr.mock.calls.at(-1)?.[0])).toContain('/gone/mousse')
      expect(String(stderr.mock.calls.at(-1)?.[0])).toContain('--ozone-platform=headless --disable-gpu')
    } finally {
      stderr.mockRestore()
    }
  })

  it('does nothing where there is a display', () => {
    const app = { exit: vi.fn() }
    const execve = vi.fn()
    expect(startCliWithoutDisplay(app, 'linux', { DISPLAY: ':0' }, ['/app/mousse', '--cli'], '/app/mousse', execve as never)).toBe(false)
    expect(execve).not.toHaveBeenCalled()
    expect(app.exit).not.toHaveBeenCalled()
  })
})
