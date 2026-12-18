import { afterEach, describe, expect, it, vi } from 'vitest'
import { linuxUsesX11, x11WindowId } from '../src/main/linuxBlurBehind'

afterEach(() => vi.useRealTimers())

describe('KDE blur behind', () => {
  it('only targets X11 windows, including Xwayland', () => {
    expect(linuxUsesX11('linux', { DISPLAY: ':0' }, ['electron', '--ozone-platform=x11'])).toBe(true)
    expect(linuxUsesX11('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, [])).toBe(true)
    expect(linuxUsesX11('linux', { DISPLAY: ':0' }, ['--ozone-platform=wayland'])).toBe(false)
    // Auto-selected native Wayland never uses the X11 hint, even with Xwayland's DISPLAY set.
    const session = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }
    expect(linuxUsesX11('linux', session, ['electron', '.'])).toBe(false)
    expect(linuxUsesX11('linux', session, ['electron', '--ozone-platform-hint=wayland'])).toBe(false)
    // An explicit X11 start in a Wayland session keeps KDE blur through Xwayland.
    expect(linuxUsesX11('linux', session, ['electron', '--ozone-platform=x11'])).toBe(true)
    expect(linuxUsesX11('linux', session, ['electron', '--ozone-platform-hint=x11'])).toBe(true)
    expect(linuxUsesX11('linux', session, ['electron', '--ozone-platform=headless'])).toBe(false)
    expect(linuxUsesX11('linux', { WAYLAND_DISPLAY: 'wayland-0' }, [])).toBe(false)
    expect(linuxUsesX11('darwin', { DISPLAY: ':0' }, [])).toBe(false)
  })

  it('reads the X11 window id from 4- and 8-byte native handles', () => {
    const short = Buffer.alloc(4)
    short.writeUInt32LE(0x4a00007)
    const long = Buffer.alloc(8)
    long.writeBigUInt64LE(0x4a00007n)
    expect(x11WindowId(short)).toBe('0x4a00007')
    expect(x11WindowId(long)).toBe('0x4a00007')
    expect(x11WindowId(Buffer.alloc(8))).toBeNull()
    expect(x11WindowId(Buffer.alloc(0))).toBeNull()
  })
})
