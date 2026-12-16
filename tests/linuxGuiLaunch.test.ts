import { describe, expect, it } from 'vitest'
import { linuxGuiLaunchArgs, linuxGuiLaunchEnv } from '../scripts/linux-gui-launch.mjs'

describe('Linux GUI launch arguments', () => {
  it('passes the X11 flag through electron-vite before Electron starts', () => {
    expect(linuxGuiLaunchArgs(['dev', '--watch'], 'linux', { DISPLAY: ':0' })).toEqual(['dev', '--watch', '--', '--ozone-platform=x11'])
    expect(linuxGuiLaunchArgs(['preview', '--', '--inspect'], 'linux', { DISPLAY: ':0' })).toEqual(['preview', '--', '--inspect', '--ozone-platform=x11'])
  })
  it('leaves a Wayland session to run natively on Wayland, and keeps an explicit hint', () => {
    const args = ['dev', '--watch']
    expect(linuxGuiLaunchArgs(args, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })).toBe(args)
    expect(linuxGuiLaunchEnv(args, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })
    const hinted = ['dev', '--', '--ozone-platform-hint=x11']
    expect(linuxGuiLaunchArgs(hinted, 'linux', { DISPLAY: ':0' })).toBe(hinted)
  })
  it('preserves explicit Wayland/X11 and does not touch CLI-only, other-platform or display-less launch arguments', () => {
    for (const args of [['dev', '--', '--ozone-platform=wayland'], ['preview', '--', '--ozone-platform', 'x11']]) expect(linuxGuiLaunchArgs(args, 'linux', { DISPLAY: ':0' })).toBe(args)
    const args = ['dev']
    expect(linuxGuiLaunchArgs(args, 'linux', {})).toBe(args)
    for (const platform of ['win32', 'darwin']) expect(linuxGuiLaunchArgs(args, platform, { DISPLAY: ':0' })).toBe(args)
  })
})

describe('Linux GUI launch environment', () => {
  const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }
  it('starts an X11 Electron without WAYLAND_DISPLAY and keeps it for the app to restore', () => {
    const args = linuxGuiLaunchArgs(['dev', '--watch'], 'linux', env)
    expect(linuxGuiLaunchEnv(args, 'linux', env)).toEqual({ DISPLAY: ':0', MOUSSE_WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' })
    expect(env.WAYLAND_DISPLAY).toBe('wayland-0')
  })
  it('leaves Wayland, X11-only, already hidden and other-platform launches alone', () => {
    for (const args of [['dev', '--', '--ozone-platform=wayland'], ['dev']]) expect(linuxGuiLaunchEnv(args, 'linux', env)).toBe(env)
    const x11 = ['dev', '--', '--ozone-platform=x11']
    const x11Only = { DISPLAY: ':0' }
    expect(linuxGuiLaunchEnv(x11, 'linux', x11Only)).toBe(x11Only)
    const hidden = { ...env, MOUSSE_WAYLAND_DISPLAY: 'wayland-0' }
    expect(linuxGuiLaunchEnv(x11, 'linux', hidden)).toBe(hidden)
    for (const platform of ['win32', 'darwin']) expect(linuxGuiLaunchEnv(x11, platform, env)).toBe(env)
  })
})
