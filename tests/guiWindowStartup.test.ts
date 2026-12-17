import { expect, it, vi } from 'vitest'
import { readStartupAppearanceArgument } from '../src/shared/startupAppearance'
import type { ShortcutOverrides } from '../src/shared/commands'
import { MmsProtocolError } from '../src/mms/protocol/client'

const startup = vi.hoisted(() => {
  let ready!: (value: unknown) => void
  const pending = new Promise(done => { ready = done })
  // A feature someone passed on the command line, which the app must keep.
  const switches = new Map([['enable-features', 'FeatureFromCommandLine']])
  return {
    pending, ready, ipc: false, chrome: false, windows: [] as Array<any>, controller: null as any, controllers: [] as Array<any>, ipcDeps: null as any, failLoads: 0, switches, featuresWhenReady: undefined as string | undefined,
    // The notification-area icon main makes on Windows.
    tray: { enabled: false, made: [] as Array<{ destroyed: boolean; template: Array<{ label?: string; click?: () => void }> }> },
    stopServiceForQuit: null as any,
    readSettings: undefined as (() => Promise<unknown>) | undefined,
    meetingActive: false,
    registerShortcut: vi.fn((_binding: string, _callback: () => void) => true), unregisterShortcuts: vi.fn(),
    appShortcuts: {} as ShortcutOverrides
  }
})

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const app = Object.assign(new EventEmitter(), {
    whenReady: () => { startup.featuresWhenReady ??= startup.switches.get('enable-features'); return Promise.resolve() },
    requestSingleInstanceLock: () => true,
    quit: vi.fn(), relaunch: vi.fn(), isPackaged: false, name: 'Mousse', getVersion: () => 'test',
    // The warm start file's folder: none, so the window opens without one.
    getPath: (name: string) => `${process.env.TMP ?? '/tmp'}/mousse-startup-test-${name}-missing`,
    commandLine: {
      hasSwitch: (name: string) => startup.switches.has(name),
      getSwitchValue: (name: string) => startup.switches.get(name) ?? '',
      appendSwitch: (name: string, value = '') => { startup.switches.set(name, value) }
    }
  })
  class BrowserWindow extends EventEmitter {
    readonly #webContents = Object.assign(new EventEmitter(), {
      id: 123, setWindowOpenHandler: vi.fn(), isDestroyed: () => false,
      send: vi.fn(), isLoadingMainFrame: () => false, getZoomFactor: () => 1
    })
    // As in Electron: a destroyed window's webContents cannot be read, also not in its own `closed`.
    get webContents() {
      if (this.destroyed) throw new TypeError('Object has been destroyed')
      return this.#webContents
    }
    readonly close = vi.fn(() => {
      setTimeout(() => { this.destroyed = true; this.emit('closed') }, 1)
    })
    readonly destroy = vi.fn(() => {
      this.destroyed = true
      this.emit('closed')
    })
    readonly loadURL = vi.fn(async (url: string) => {
      if (startup.failLoads > 0) { startup.failLoads--; throw new Error('load failed') }
      expect(startup.ipc).toBe(true)
      expect(startup.chrome).toBe(true)
      expect(url).not.toMatch(/^data:/)
      this.emit('ready-to-show')
      this.#webContents.emit('did-finish-load')
    })
    readonly loadFile = vi.fn(async () => {
      if (startup.failLoads > 0) { startup.failLoads--; throw new Error('load failed') }
      expect(startup.ipc).toBe(true)
      expect(startup.chrome).toBe(true)
      this.emit('ready-to-show')
      this.#webContents.emit('did-finish-load')
    })
    readonly show = vi.fn()
    readonly showInactive = vi.fn(() => { this.visible = true; this.emit('show') })
    readonly hide = vi.fn(() => { this.visible = false; this.emit('hide') })
    readonly focus = vi.fn()
    // Linux window shaping reads bounds and state on attach.
    readonly getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 })
    readonly setShape = vi.fn()
    readonly setIgnoreMouseEvents = vi.fn()
    readonly setBounds = vi.fn()
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    removeMenu() {}
    setFocusable() {}
    setSkipTaskbar() {}
    private visible = false
    isVisible() { return this.visible }
    readonly isFocused = vi.fn(() => false)
    isMaximized() { return false }
    isMinimized() { return false }
    isFullScreen() { return false }
    constructor(readonly options: unknown) { super(); startup.windows.push(this) }
    destroyed = false
    isDestroyed() { return this.destroyed }
    static getAllWindows() { return startup.windows }
  }
  class Tray {
    destroyed = false
    template: Array<{ label?: string; click?: () => void }> = []
    constructor() { startup.tray.made.push(this) }
    setToolTip() {}
    setContextMenu(menu: { template: Array<{ label?: string; click?: () => void }> }) { this.template = menu.template }
    on() {}
    destroy() { this.destroyed = true }
  }
  const workArea = { x: 0, y: 0, width: 1200, height: 800 }
  return {
    app, BrowserWindow, Tray, Menu: { buildFromTemplate: (template: unknown) => ({ template }) }, ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }),
    nativeTheme: { shouldUseDarkColors: true },
    screen: Object.assign(new EventEmitter(), {
      getAllDisplays: () => [{ bounds: workArea, workArea, scaleFactor: 1 }], getPrimaryDisplay: () => ({ workArea })
    }),
    globalShortcut: { register: startup.registerShortcut, unregisterAll: startup.unregisterShortcuts },
    powerSaveBlocker: { start: () => 0, stop: () => undefined },
    dialog: { showErrorBox: vi.fn() }, shell: { openExternal: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    session: { fromPartition: () => ({ getUserAgent: () => 'test', setUserAgent: vi.fn(), getPreloadScripts: () => [], registerPreloadScript: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }) }
  }
})
vi.mock('../src/cli/cliLaunch', () => ({ detectCliMode: () => false, stripCliModeArgs: (args: unknown) => args }))
vi.mock('../src/cli/electronContext', () => ({ configureElectronContext: vi.fn() }))
vi.mock('../src/mms/config/MousseConfigStore', () => ({ MousseConfigStore: { load: () => ({}) } }))
vi.mock('../src/main/startupAppearance', () => ({ readStartupAppearance: (_home: string, fallback: unknown) => fallback }))
vi.mock('../src/mms/settings/SettingsStore', async () => {
  const { getDefaultSettings } = await import('../src/shared/settings')
  return { SettingsStore: class { get() { return getDefaultSettings() }; set() {} } }
})
vi.mock('../src/main/mms/GuiMmsController', () => ({ GuiMmsController: class {
  start = vi.fn(() => startup.pending)
  prepareWindow = vi.fn(() => startup.pending)
  request = vi.fn(async (method: string) => method === 'meetings.active'
    ? { active: startup.meetingActive }
    : startup.readSettings?.() ?? { settings: {} })
  runWithSender = (_sender: unknown, run: () => unknown) => run()
  stop = vi.fn(async () => {})
  on = vi.fn()
  setAttachedBrowserHost = vi.fn()
  setExtensionPanelSink = vi.fn()
  setConnectionLog = vi.fn()
  getWindowBindingForSender = vi.fn(() => null)
  getBaseBinding = vi.fn(() => ({ profileId: 'default' }))
  constructor() { startup.controller = this; startup.controllers.push(this) }
} }))
// The real log would write under the home this test resolves, which is not a test folder.
vi.mock(import('../src/main/mms/guiConnectionLog'), async (importOriginal) => ({ ...await importOriginal(), GuiConnectionLog: class {
  write = vi.fn()
  undeliverable = vi.fn()
  flushSync = vi.fn()
} }))
vi.mock('../src/main/ipc/registerGuiIpc', () => ({
  registerGuiIpc: (deps: unknown) => { startup.ipc = true; startup.ipcDeps = deps },
  getWindowShortcuts: () => startup.appShortcuts,
  attachWindowListeners: () => { startup.chrome = true }
}))
vi.mock('../src/main/fonts/registerFontIpc', () => ({ registerFontIpc: vi.fn() }))
vi.mock('../src/main/browser/BrowserViewManager', () => ({ BrowserViewManager: class {} }))
vi.mock('../src/main/browser/AttachedBrowserHost', () => ({ AttachedBrowserHost: class {} }))
vi.mock('../src/main/appIcon', () => ({ applyAppIcon: vi.fn(), getAppIconPath: () => startup.tray.enabled ? 'icon.png' : undefined }))
vi.mock('../src/main/serviceTray', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/serviceTray')>(),
  usesServiceTray: () => startup.tray.enabled
}))
// Never asks a real service to stop: the home this test resolves is not a test folder.
vi.mock('../src/main/mms/stopServiceForQuit', () => ({ stopServiceForQuit: vi.fn(async () => { startup.stopServiceForQuit?.() }) }))
vi.mock('../src/main/windowsChrome', () => ({ refreshWindowChrome: vi.fn() }))
vi.mock('../src/main/windowResume', () => ({
  mainWindowLoadTarget: () => ({}), registerWindowForResumeRecovery: vi.fn(),
  attachWindowResumeRecovery: vi.fn(), attachWindowWebContentsRecovery: vi.fn()
}))
vi.mock('../src/main/contextMenu', () => ({ attachContextMenu: vi.fn() }))
vi.mock('../src/main/applicationMenu', () => ({ setupApplicationMenu: vi.fn() }))
vi.mock('../src/main/zoomShortcuts', () => ({ attachZoomShortcuts: vi.fn() }))
vi.mock('../src/main/devgui/devGuiMain', () => ({ isDevGuiMainEnabled: () => false }))
vi.mock('../src/main/devgui/devGuiPoller', () => ({ startDevGuiPoller: vi.fn() }))
vi.mock('../src/main/linuxRendering', () => ({ configureLinuxGpuEnvironment: () => false, configureLinuxGraphics: () => false, configureLinuxVsync: () => false, configureLinuxWindowing: () => false, linuxTransparencyOptions: () => ({}), restoreWaylandDisplay: () => false }))

/**
 * Imports the main process afresh and waits for its own service controller: startup awaits disk work before it builds
 * one, and until then `startup.controller` is still the previous import's.
 */
async function startMain(): Promise<void> {
  const before = startup.controllers.length
  await import('../src/main/index')
  await vi.waitFor(() => expect(startup.controllers.length).toBeGreaterThan(before))
}

it('loads and shows only the real main window while MMS readiness remains withheld', async () => {
  await import('../src/main/index')
  await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
  const window = startup.windows[0]
  await vi.waitFor(() => expect(startup.controller.start).toHaveBeenCalledTimes(1))
  expect(window.options).toMatchObject({ width: 1400, height: 900, title: 'Mousse', show: false })
  expect(readStartupAppearanceArgument(window.options.webPreferences.additionalArguments)).toMatchObject({ theme: 'blacksphere-plus' })
  expect(window.options.webPreferences.additionalArguments.includes('--js-flags=--memory-saver-mode')).toBe(process.platform === 'linux')
  // The local speech models' threads need it; only this window gets it, never its webviews.
  expect(window.options.webPreferences.enableBlinkFeatures).toBe('SharedArrayBuffer')
  if (process.platform === 'win32') {
    expect(window.options).toMatchObject({ backgroundMaterial: 'mica' })
    expect(window.options.backgroundColor).toMatch(/^#[0-9a-f]{6}$/)
  }
  expect(window.show).toHaveBeenCalled()
  expect(window.loadFile.mock.calls.length + window.loadURL.mock.calls.length).toBe(1)
  expect(startup.controller.prepareWindow).not.toHaveBeenCalled()
  expect(startup.controller.request).not.toHaveBeenCalled()
  startup.ready({ instanceId: 'ready' })
  await vi.waitFor(() => expect(startup.controller.request).toHaveBeenCalledWith('settings.get'))
  // Compiled WebGL programs (the bot face shader) are kept on disk. Chromium reads the switch only
  // before `ready`, and a feature already on the command line stays.
  expect(startup.featuresWhenReady).toBe('FeatureFromCommandLine,ANGLEPerContextBlobCache')
})

it('a webview drawing its first frame later does not show the main window again, so it never takes focus from another app', () => {
  const window = startup.windows[0]
  const shows = window.show.mock.calls.length
  // Electron re-emits each <webview> guest's `ready-to-show` on its embedder's window (an applet mounting, a browser
  // tab loading). `show()` activates the window on Windows: Mousse would jump in front of the app the person is using.
  window.emit('ready-to-show')
  window.emit('ready-to-show')
  expect(window.show).toHaveBeenCalledTimes(shows)
})

it('a startup retry after the first window fails keeps the one service connection IPC uses', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.controllers.length = 0
  startup.ipcDeps = null
  startup.failLoads = 1
  const { app } = await import('electron') as unknown as { app: import('node:events').EventEmitter }
  await import('../src/main/index')
  await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
  await vi.waitFor(() => expect(startup.failLoads).toBe(0))
  expect(startup.controllers).toHaveLength(1)
  // The failed window is closed; activating the app runs startup again.
  startup.windows[0].destroyed = true
  startup.windows.length = 0
  app.emit('activate')
  await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
  await vi.waitFor(() => expect(startup.controllers.filter(c => c.start.mock.calls.length > 0)).toHaveLength(1))
  expect(startup.controllers).toHaveLength(1)
  expect(startup.ipcDeps.guiMms).toBe(startup.controllers[0])
  expect(startup.ipcDeps.guiMms.start).toHaveBeenCalledTimes(1)
})

it("the tray's Quit closes the window, removes the tray and quits, stopping the background service", async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.controllers.length = 0
  startup.tray.enabled = true
  const quitStops = vi.fn()
  startup.stopServiceForQuit = quitStops
  const { app } = await import('electron') as unknown as { app: { quit: ReturnType<typeof vi.fn> } }
  app.quit.mockClear()
  await import('../src/main/index')
  await vi.waitFor(() => expect(startup.tray.made).toHaveLength(1))
  const window = startup.windows[0]
  const tray = startup.tray.made[0]
  const quit = tray.template.find((item) => item.label === 'Quit Mousse and stop background work')
  quit!.click!()
  await vi.waitFor(() => expect(app.quit).toHaveBeenCalled())
  expect(window.close).toHaveBeenCalled()
  expect(window.isDestroyed()).toBe(true)
  expect(tray.destroyed).toBe(true)
  expect(quitStops).toHaveBeenCalledTimes(1)
})

it('leaves explicit V8 flags alone when creating the main window', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.switches.set('js-flags', '--trace-gc')
  try {
    await startMain()
    await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
    const args: string[] = startup.windows[0].options.webPreferences.additionalArguments
    expect(args.some(arg => arg.startsWith('--js-flags='))).toBe(false)
    expect(startup.switches.get('js-flags')).toBe('--trace-gc')
  } finally {
    startup.switches.delete('js-flags')
  }
})

it('recreates the main window through the pill’s Open Mousse callback', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.enabled = false
  await startMain()
  await vi.waitFor(() => expect(startup.controller.start).toHaveBeenCalledOnce())
  const original = startup.windows[0]
  original.close()
  await vi.waitFor(() => expect(original.isDestroyed()).toBe(true))

  const reopened = await startup.ipcDeps.pill.openMousse()
  expect(startup.windows.filter(window => !window.isDestroyed())).toEqual([reopened])
  expect(reopened).not.toBe(original)
  expect(reopened.show).toHaveBeenCalled()
})

it('delivers a second launch to the pill once settings arrive, leaves the main window alone, and unregisters on quit', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.enabled = false
  startup.registerShortcut.mockClear()
  startup.unregisterShortcuts.mockClear()
  const { app } = await import('electron') as unknown as { app: import('node:events').EventEmitter }
  app.removeAllListeners('second-instance')
  app.removeAllListeners('before-quit')
  const snapshot = Promise.withResolvers<unknown>()
  startup.readSettings = () => snapshot.promise
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  try {
    await startMain()
    await vi.waitFor(() => expect(startup.controller.request).toHaveBeenCalledWith('settings.get'))
    const main = startup.windows[0]
    app.emit('second-instance', {}, ['mousse', '--pill=quick-chat'])
    expect(main.focus).not.toHaveBeenCalled()
    expect(startup.windows).toHaveLength(1)
    snapshot.resolve({ settings: { pill: { enabled: true } } })
    await vi.waitFor(() => expect(startup.windows).toHaveLength(2))
    const pill = startup.windows[1]
    expect(pill.webContents.send).toHaveBeenCalledExactlyOnceWith('pill:action', 'quick-chat')
    expect(main.webContents.send).not.toHaveBeenCalledWith('pill:action', 'quick-chat')
    expect(pill.focus).not.toHaveBeenCalled()
    expect(startup.registerShortcut).toHaveBeenCalledTimes(4)
    app.emit('before-quit', { preventDefault: vi.fn() })
    expect(startup.unregisterShortcuts).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllEnvs()
    startup.readSettings = undefined
  }
})

it('restarts from Settings without replaying a cold pill launch', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.enabled = false
  const argv = process.argv
  process.argv = [argv[0]!, '.', '--pill=toggle-pill', '--ozone-platform=x11', '--pill=dictate']
  const { app } = await import('electron')
  try {
    const previous = startup.ipcDeps
    await import('../src/main/index')
    expect(startup.windows).toHaveLength(0)
    // This start's own IPC, once it has set it up (startup awaits disk work first), not the previous import's.
    await vi.waitFor(() => expect(startup.ipcDeps).not.toBe(previous))
    await startup.ipcDeps.requestAppRestart()
    expect(app.relaunch).toHaveBeenCalledExactlyOnceWith({ args: ['.', '--ozone-platform=x11'] })
  } finally {
    process.argv = argv
  }
})

it('keeps the tray label in sync with the pill and only writes settings when turning it on', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.made.length = 0
  startup.tray.enabled = true
  const { app } = await import('electron') as unknown as { app: import('node:events').EventEmitter }
  app.removeAllListeners('second-instance')
  await startMain()
  startup.ready({ instanceId: 'ready' })
  await vi.waitFor(() => expect(startup.controller.request).toHaveBeenCalledWith('settings.get'))
  const tray = startup.tray.made[0]!
  const toggleItem = () => tray.template.find(({ label }) => label === 'Show the pill' || label === 'Hide the pill')!

  expect(toggleItem().label).toBe('Show the pill')
  toggleItem().click!()
  expect(startup.controller.request).toHaveBeenCalledWith('settings.set', { partial: { pill: { enabled: true } } })
  const settingsListener = startup.controller.on.mock.calls.find(([name]: [string]) => name === 'event')[1]
  settingsListener({ type: 'settings.changed', profileId: 'default', data: { settings: { pill: { enabled: true } } } })
  const pill = startup.windows[1]
  expect(toggleItem().label).toBe('Hide the pill')

  app.emit('second-instance', {}, ['mousse', '--pill=toggle-pill'])
  await vi.waitFor(() => expect(pill.isVisible()).toBe(false))
  expect(toggleItem().label).toBe('Show the pill')
  toggleItem().click!()
  expect(pill.isVisible()).toBe(true)
  expect(toggleItem().label).toBe('Hide the pill')
  toggleItem().click!()
  await vi.waitFor(() => expect(pill.isVisible()).toBe(false))
  expect(toggleItem().label).toBe('Show the pill')
  expect(startup.controller.request.mock.calls.filter(([method]: [string]) => method === 'settings.set')).toHaveLength(1)
  expect(pill.isDestroyed()).toBe(false)

  await startup.ipcDeps.pill.hide()
  expect(startup.controller.request).toHaveBeenLastCalledWith('settings.set', { partial: { pill: { enabled: false } } })
  settingsListener({ type: 'settings.changed', profileId: 'default', data: { settings: { pill: { enabled: false } } } })
  expect(pill.isDestroyed()).toBe(true)
  expect(toggleItem().label).toBe('Show the pill')
})

it('keeps the pill visible on the tray, shortcut, and launch-command routes while a meeting records', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.made.length = 0
  startup.tray.enabled = true
  startup.registerShortcut.mockClear()
  startup.readSettings = async () => ({ settings: { pill: { enabled: true } } })
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  const { app } = await import('electron') as unknown as { app: import('node:events').EventEmitter }
  app.removeAllListeners('second-instance')
  try {
    await startMain()
    startup.ready({ instanceId: 'ready' })
    await vi.waitFor(() => expect(startup.registerShortcut).toHaveBeenCalledTimes(4))
    const pill = startup.windows[1]
    const tray = startup.tray.made[0]!
    const toggleInTray = () => tray.template.find(({ label }) => label === 'Hide the pill')!.click!()
    const toggleFromCommand = () => app.emit('second-instance', {}, ['mousse', '--pill=toggle-pill'])
    const toggleShortcut = startup.registerShortcut.mock.calls.find(([binding]) => /\+(?:Alt|Option)\+P$/i.test(binding))![1]
    for (const toggle of [toggleInTray, toggleShortcut, toggleFromCommand]) {
      startup.meetingActive = true
      pill.webContents.send.mockClear()
      toggle()
      await vi.waitFor(() => expect(pill.webContents.send).toHaveBeenCalledWith('pill:hideRefused', 'Stop the meeting recording first'))
      expect(pill.isVisible()).toBe(true)
      expect(pill.webContents.send).not.toHaveBeenCalledWith('pill:action', 'toggle-pill')

      startup.meetingActive = false
      toggle()
      await vi.waitFor(() => expect(pill.isVisible()).toBe(false))
      toggleFromCommand()
      expect(pill.isVisible()).toBe(true)
    }
    pill.webContents.send.mockClear()
    toggleShortcut()
    toggleFromCommand()
    await vi.waitFor(() => expect(pill.webContents.send.mock.calls).toEqual([
      ['pill:action', 'toggle-pill'], ['pill:action', 'toggle-pill']
    ]))
    expect(pill.isVisible()).toBe(true)

    for (const error of [new Error('Connection closed'), new MmsProtocolError('method_not_allowed', 'Method not allowed: meetings.active')]) {
      startup.controller.request.mockRejectedValueOnce(error)
      pill.webContents.send.mockClear()
      toggleFromCommand()
      await vi.waitFor(() => expect(pill.webContents.send).toHaveBeenCalledWith(
        'pill:hideRefused', 'Could not check whether a meeting is recording. You can still quit Mousse.'
      ))
      expect(pill.isVisible()).toBe(true)
    }
  } finally {
    startup.meetingActive = false
    startup.readSettings = undefined
    vi.unstubAllEnvs()
  }
})

it('routes a captured desktop chord to the focused main window when its profile uses the same chord', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.enabled = false
  startup.registerShortcut.mockClear()
  startup.readSettings = async () => ({ settings: { pill: { enabled: true } } })
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  try {
    await startMain()
    startup.ready({ instanceId: 'ready' })
    await vi.waitFor(() => expect(startup.registerShortcut).toHaveBeenCalledTimes(4))
    const [main, pill] = startup.windows
    const binding = process.platform === 'darwin' ? 'Cmd+Shift+Space' : 'Ctrl+Shift+Space'
    const press = startup.registerShortcut.mock.calls.find(([chord]) => chord === binding)![1]

    main.isFocused.mockReturnValue(true)
    press()
    expect(main.webContents.send).toHaveBeenCalledWith('commands:run', { binding, source: 'key' })
    expect(pill.webContents.send).not.toHaveBeenCalledWith('pill:action', 'dictate')

    startup.appShortcuts = { 'composer.dictate': null }
    press()
    expect(pill.webContents.send).toHaveBeenCalledExactlyOnceWith('pill:action', 'dictate')

    startup.appShortcuts = {}
    main.isFocused.mockReturnValue(false)
    press()
    expect(pill.webContents.send).toHaveBeenNthCalledWith(2, 'pill:action', 'dictate')
  } finally {
    vi.unstubAllEnvs()
    startup.readSettings = undefined
    startup.appShortcuts = {}
  }
})
