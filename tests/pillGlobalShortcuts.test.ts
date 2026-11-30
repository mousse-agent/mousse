import { expect, it, vi } from 'vitest'
import { PillGlobalShortcuts } from '../src/main/pill/globalShortcuts'

function desktop(
  platform: NodeJS.Platform = 'win32',
  env: NodeJS.ProcessEnv = {},
  build = { isPackaged: false, execPath: '/checkout/node_modules/electron/dist/electron' }
) {
  const callbacks = new Map<string, () => void>()
  const register = vi.fn((chord: string, action: () => void) => {
    if (chord === 'Ctrl+Alt+W') return false
    callbacks.set(chord, action)
    return true
  })
  const unregisterAll = vi.fn(() => callbacks.clear())
  const dispatch = vi.fn()
  const changed = vi.fn()
  const shortcuts = new PillGlobalShortcuts({ register, unregisterAll }, { platform, env, ...build }, dispatch, changed)
  return { shortcuts, register, unregisterAll, callbacks, dispatch, changed }
}

it('reserves no keys until enabled and dispatches one action for each default chord', () => {
  const { shortcuts, register, callbacks, dispatch } = desktop()
  shortcuts.update({})
  expect(register).not.toHaveBeenCalled()
  shortcuts.update({ enabled: true })
  expect(callbacks.size).toBe(4)
  callbacks.get('Ctrl+Alt+Space')?.()
  callbacks.get('Ctrl+Alt+V')?.()
  callbacks.get('Ctrl+Shift+Space')?.()
  callbacks.get('Ctrl+Alt+P')?.()
  expect(dispatch.mock.calls).toEqual([
    ['quick-chat', 'Ctrl+Alt+Space'], ['voice-chat', 'Ctrl+Alt+V'],
    ['dictate', 'Ctrl+Shift+Space'], ['toggle-pill', 'Ctrl+Alt+P']
  ])
})

it('replaces changed and cleared chords, reports a taken chord, and releases the keys when turned off', () => {
  const { shortcuts, register, callbacks, dispatch, changed, unregisterAll } = desktop()
  shortcuts.update({ enabled: true })
  register.mockClear()
  shortcuts.update({ enabled: true, restOpacity: 0.5 })
  expect(register).not.toHaveBeenCalled()
  expect(unregisterAll).not.toHaveBeenCalled()

  shortcuts.update({ enabled: true, shortcuts: {
    'pill.quickChat': 'Ctrl+Alt+W', 'pill.voiceChat': null, 'pill.meetingNotes': 'Ctrl+Alt+M',
    'pill.toggle': 'CommandOrControl+Shift+Space'
  } })
  expect(callbacks.has('Ctrl+Alt+Space')).toBe(false)
  expect(callbacks.has('Ctrl+Alt+V')).toBe(false)
  expect(shortcuts.getStatus().bindings).toMatchObject({
    'pill.quickChat': 'in-use', 'pill.meetingNotes': 'registered', 'pill.toggle': 'duplicate'
  })
  expect(changed).toHaveBeenLastCalledWith(shortcuts.getStatus())
  callbacks.get('Ctrl+Alt+M')?.()
  expect(dispatch).toHaveBeenCalledExactlyOnceWith('meeting-notes', 'Ctrl+Alt+M')

  shortcuts.update({ enabled: false })
  expect(callbacks.size).toBe(0)
  expect(changed).toHaveBeenLastCalledWith({
    waylandFallback: false, launchCommand: { command: 'npx electron .', isDevelopment: true }, bindings: {}
  })
})

it('leaves shortcuts to the compositor in a Wayland session, including under Xwayland', () => {
  const { shortcuts, register } = desktop('linux', { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' })
  shortcuts.update({ enabled: true })
  expect(register).not.toHaveBeenCalled()
  expect(shortcuts.getStatus()).toMatchObject({ waylandFallback: true, bindings: {} })
})

it.each([
  {
    name: 'a packaged AppImage with spaces and an apostrophe in its path',
    env: { APPIMAGE: "/home/me/My Apps/Mousse's build.AppImage" },
    build: { isPackaged: true, execPath: '/tmp/.mount_Mousse/mousse' },
    launchCommand: { command: "'/home/me/My Apps/Mousse'\\''s build.AppImage'", isDevelopment: false }
  },
  {
    name: 'a packaged application',
    env: {},
    build: { isPackaged: true, execPath: '/opt/Mousse Desktop/mousse' },
    launchCommand: { command: "'/opt/Mousse Desktop/mousse'", isDevelopment: false }
  },
  {
    name: 'a development build with an inherited AppImage environment',
    env: { APPIMAGE: '/opt/Mousse.AppImage' },
    build: { isPackaged: false, execPath: '/checkout/node_modules/electron/dist/electron' },
    launchCommand: { command: 'npx electron .', isDevelopment: true }
  }
])('reports the launch command for $name', ({ env, build, launchCommand }) => {
  const { shortcuts } = desktop('linux', { ...env, XDG_SESSION_TYPE: 'wayland' }, build)
  expect(shortcuts.getStatus().launchCommand).toEqual(launchCommand)
})
