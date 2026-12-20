import { describe, expect, it } from 'vitest'
import { linuxGuiLaunchArgs, linuxGuiLaunchEnv } from '../scripts/linux-gui-launch.mjs'

describe('Linux GUI launch arguments', () => {
  it('leaves a Wayland session to run natively on Wayland, and keeps an explicit hint', () => {
    const args = ['dev', '--watch']
    expect(linuxGuiLaunchArgs(args, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })).toBe(args)
    expect(linuxGuiLaunchEnv(args, 'linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' })
    const hinted = ['dev', '--', '--ozone-platform-hint=x11']
    expect(linuxGuiLaunchArgs(hinted, 'linux', { DISPLAY: ':0' })).toBe(hinted)
  })
})

describe('Linux GUI launch environment', () => {
  const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }
  it('starts an X11 Electron without WAYLAND_DISPLAY and keeps it for the app to restore', () => {
    const args = linuxGuiLaunchArgs(['dev', '--watch'], 'linux', env)
    expect(linuxGuiLaunchEnv(args, 'linux', env)).toEqual({ DISPLAY: ':0', MOUSSE_WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' })
    expect(env.WAYLAND_DISPLAY).toBe('wayland-0')
  })
})
